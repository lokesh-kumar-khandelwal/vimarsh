/**
 * Dynamic Dataset Engine (/src/engine/datasetEngine.ts)
 *
 * Strictly separates authorized database setup/import operations (MODE A)
 * from read-only analytical execution (MODE B).
 *
 * CRITICAL SAFETY INVARIANTS:
 * - Arbitrary user/LLM SQL is NEVER used to create, drop, or modify tables.
 * - Imports run against a fresh SQLite database instance inside an explicit transaction
 *   using prepared parameterized INSERT statements (`stmt.bind(row)`), with ROLLBACK and
 *   database close on any failure.
 * - Every newly created or restored database is locked with `PRAGMA query_only = ON`
 *   and verified (`query_only === 1`) before being exposed for analytical queries.
 */

import type { Database, SqlJsStatic } from 'sql.js';
import type {
  DatasetColumnMetadata,
  DatasetId,
  DatasetRecord,
  DatasetTableInput,
  DatasetTableMetadata,
  SchemaContext,
  SemanticProfile,
  SqlBindValue,
} from '../types';
import { buildDemoEcommerceSemanticProfile, DEMO_DATASET_ID } from './context';
import { loadSchemaContextFromDb, quoteSqliteIdentifier } from './schemaLoader';

export const ALLOWED_SQLITE_COLUMN_TYPES: ReadonlySet<string> = new Set([
  'TEXT',
  'INTEGER',
  'REAL',
  'NUMERIC',
  'BLOB',
]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function queryPragmaFlag(db: Database, pragmaName: 'query_only' | 'foreign_keys'): number {
  const res = db.exec(`PRAGMA ${pragmaName};`);
  if (!res.length || !res[0].values.length) return 0;
  return Number(res[0].values[0][0] ?? 0);
}

/**
 * Enables `PRAGMA query_only = ON` and verifies SQLite reports `1`.
 * Throws a fatal error if read-only enforcement cannot be verified.
 */
export function lockDatabaseReadOnly(db: Database): void {
  db.run('PRAGMA query_only = ON;');
  const flag = queryPragmaFlag(db, 'query_only');
  if (flag !== 1) {
    throw new Error('Fatal safety error: failed to enable and verify PRAGMA query_only = ON.');
  }
}

/**
 * Asserts that an open SQLite database currently enforces `PRAGMA query_only = ON`.
 */
export function assertDatabaseReadOnly(db: Database): void {
  const flag = queryPragmaFlag(db, 'query_only');
  if (flag !== 1) {
    throw new Error(
      'Read-only safety violation: operation refused because PRAGMA query_only is not enabled.'
    );
  }
}

export function validateDatasetId(datasetId: string): DatasetId {
  if (typeof datasetId !== 'string') {
    throw new Error('Dataset ID must be a non-empty string.');
  }
  const trimmed = datasetId.trim();
  if (!trimmed || trimmed.length > 128 || hasControlChars(trimmed)) {
    throw new Error('Dataset ID must be 1-128 printable characters.');
  }
  return trimmed;
}

function validateSqliteObjectName(name: string, kind: 'table' | 'column'): string {
  if (typeof name !== 'string') {
    throw new Error(`Invalid ${kind} name: expected string.`);
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 128 || hasControlChars(trimmed)) {
    throw new Error(`Invalid ${kind} name '${name}': must be 1-128 printable characters.`);
  }
  if (trimmed.toLowerCase().startsWith('sqlite_')) {
    throw new Error(`Invalid ${kind} name '${trimmed}': reserved 'sqlite_' prefix is prohibited.`);
  }
  return trimmed;
}

function validateRowValue(value: unknown, tableName: string, rowIdx: number, colIdx: number): SqlBindValue {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(
        `Invalid numeric value at ${tableName}[${rowIdx}][${colIdx}]: must be finite.`
      );
    }
    return value;
  }
  throw new Error(
    `Invalid value type '${typeof value}' at ${tableName}[${rowIdx}][${colIdx}]: expected string, finite number, or null.`
  );
}

/**
 * Validates structural safety of authorized dataset table import payloads.
 */
export function validateDatasetTableInputs(tables: readonly DatasetTableInput[]): void {
  if (!Array.isArray(tables) || tables.length === 0) {
    throw new Error('Dataset import requires at least one table definition.');
  }

  const seenTables = new Set<string>();
  for (const table of tables) {
    const tblName = validateSqliteObjectName(table.name, 'table');
    const tblKey = tblName.toLowerCase();
    if (seenTables.has(tblKey)) {
      throw new Error(`Duplicate table name '${tblName}' in dataset import.`);
    }
    seenTables.add(tblKey);

    if (!Array.isArray(table.columns) || table.columns.length === 0) {
      throw new Error(`Table '${tblName}' must define at least one column.`);
    }

    const seenCols = new Set<string>();
    for (const col of table.columns) {
      const colName = validateSqliteObjectName(col.name, 'column');
      const colKey = colName.toLowerCase();
      if (seenCols.has(colKey)) {
        throw new Error(`Duplicate column name '${colName}' in table '${tblName}'.`);
      }
      seenCols.add(colKey);

      const upperType = String(col.type ?? 'TEXT').toUpperCase();
      if (!ALLOWED_SQLITE_COLUMN_TYPES.has(upperType)) {
        throw new Error(
          `Unsupported column type '${col.type}' on '${tblName}.${colName}'. Allowed types: ${Array.from(
            ALLOWED_SQLITE_COLUMN_TYPES
          ).join(', ')}.`
        );
      }
    }

    if (!Array.isArray(table.rows)) {
      throw new Error(`Table '${tblName}' rows must be an array.`);
    }

    for (let r = 0; r < table.rows.length; r++) {
      const row = table.rows[r];
      if (!Array.isArray(row) || row.length !== table.columns.length) {
        throw new Error(
          `Row ${r} in table '${tblName}' has ${Array.isArray(row) ? row.length : 'invalid'} column(s); expected ${table.columns.length}.`
        );
      }
      for (let c = 0; c < row.length; c++) {
        validateRowValue(row[c], tblName, r, c);
      }
    }
  }
}

/**
 * MODE A (authorized setup/import only):
 * Imports validated table definitions and rows into a fresh SQLite WASM database inside
 * a transaction using parameterized INSERT statements, locks `PRAGMA query_only = ON`,
 * verifies it, and returns the locked DB plus its isolated `SchemaContext`.
 */
export function importDatasetTablesIntoNewDb(
  SQL: SqlJsStatic,
  rawDatasetId: string,
  tables: readonly DatasetTableInput[],
  semanticProfile?: SemanticProfile
): { db: Database; schemaContext: SchemaContext; datasetId: DatasetId } {
  const datasetId = validateDatasetId(rawDatasetId);
  validateDatasetTableInputs(tables);

  const db = new SQL.Database();
  try {
    db.run('PRAGMA foreign_keys = ON;');
    db.run('BEGIN TRANSACTION;');

    try {
      for (const table of tables) {
        const tblName = table.name.trim();
        const quotedTbl = quoteSqliteIdentifier(tblName);

        const colDefs = table.columns.map((col) => {
          const colName = col.name.trim();
          const colType = String(col.type ?? 'TEXT').toUpperCase();
          const constraints: string[] = [];
          if (col.isPrimaryKey) constraints.push('PRIMARY KEY');
          if (col.notNull) constraints.push('NOT NULL');
          return `${quoteSqliteIdentifier(colName)} ${colType}${constraints.length ? ` ${constraints.join(' ')}` : ''}`;
        });

        db.run(`CREATE TABLE ${quotedTbl} (${colDefs.join(', ')});`);

        if (table.rows.length > 0) {
          const colNamesQuoted = table.columns
            .map((col) => quoteSqliteIdentifier(col.name.trim()))
            .join(', ');
          const placeholders = table.columns.map(() => '?').join(', ');
          const insertStmt = db.prepare(
            `INSERT INTO ${quotedTbl} (${colNamesQuoted}) VALUES (${placeholders});`
          );
          try {
            for (let r = 0; r < table.rows.length; r++) {
              const validatedRow = table.rows[r].map((val, c) =>
                validateRowValue(val, tblName, r, c)
              );
              insertStmt.bind(validatedRow);
              insertStmt.step();
              insertStmt.reset();
            }
          } finally {
            insertStmt.free();
          }
        }
      }

      db.run('COMMIT;');
    } catch (txErr) {
      try {
        db.run('ROLLBACK;');
      } catch {
        // ignore rollback error if SQLite already aborted transaction
      }
      throw txErr;
    }

    lockDatabaseReadOnly(db);

    const profileForDb: SemanticProfile | undefined = semanticProfile
      ? { ...semanticProfile, datasetId }
      : undefined;
    const schemaContext = loadSchemaContextFromDb(db, {
      datasetId,
      semanticProfile: profileForDb,
    });

    return { db, schemaContext, datasetId };
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close errors on failed import database
    }
    throw err;
  }
}

/**
 * MODE A (authorized setup/load only):
 * Opens a persisted SQLite binary snapshot into a fresh Database instance,
 * enables `PRAGMA foreign_keys = ON`, locks & verifies `PRAGMA query_only = ON`,
 * and returns the locked DB plus its isolated `SchemaContext`.
 */
export function loadDatasetSnapshotIntoNewDb(
  SQL: SqlJsStatic,
  rawDatasetId: string,
  snapshot: Uint8Array,
  semanticProfile?: SemanticProfile
): { db: Database; schemaContext: SchemaContext; datasetId: DatasetId } {
  const datasetId = validateDatasetId(rawDatasetId);
  if (!(snapshot instanceof Uint8Array) || snapshot.byteLength === 0) {
    throw new Error('Dataset snapshot must be a non-empty Uint8Array.');
  }

  const db = new SQL.Database(snapshot.slice());
  try {
    db.run('PRAGMA foreign_keys = ON;');
    lockDatabaseReadOnly(db);

    const profileForDb: SemanticProfile | undefined = semanticProfile
      ? { ...semanticProfile, datasetId }
      : undefined;
    const schemaContext = loadSchemaContextFromDb(db, {
      datasetId,
      semanticProfile: profileForDb,
    });

    // Smoke-verify sqlite_master is readable (rejects corrupted/non-SQLite bytes immediately)
    if (schemaContext.tables.length === 0) {
      db.exec("SELECT name FROM sqlite_master WHERE type = 'table' LIMIT 1;");
    }

    return { db, schemaContext, datasetId };
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close errors on failed snapshot database
    }
    throw err;
  }
}

function normalizeColumnType(rawType: string): DatasetColumnMetadata['type'] {
  const upper = rawType.trim().toUpperCase();
  if (upper.includes('INT')) return 'INTEGER';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'REAL';
  if (upper.includes('NUM') || upper.includes('DEC')) return 'NUMERIC';
  if (upper.includes('BLOB')) return 'BLOB';
  return 'TEXT';
}

/**
 * Builds a `DatasetRecord` descriptor from a loaded `SchemaContext`.
 */
export function buildDatasetRecordFromSchema(
  schemaContext: SchemaContext,
  meta: {
    id: DatasetId;
    name: string;
    source: 'demo' | 'csv' | 'xlsx';
    fileName?: string;
    sheetName?: string;
    createdAt?: string;
  }
): DatasetRecord {
  const nowIso = new Date().toISOString();
  const tables: DatasetTableMetadata[] = schemaContext.tables.map((t) => ({
    name: t.name,
    originalName: t.name,
    rowCount: t.rowCount,
    columns: t.columns.map((c) => ({
      name: c.name,
      originalName: c.name,
      displayName: c.displayName ?? c.name,
      type: normalizeColumnType(c.type),
      notNull: c.notNull,
      isPrimaryKey: c.isPrimaryKey,
      isSensitive: c.isSensitive,
      ...(c.description ? { description: c.description } : {}),
    })),
  }));

  const rowCount = tables.reduce((acc, t) => acc + t.rowCount, 0);
  const columnCount = tables.reduce((acc, t) => acc + t.columns.length, 0);

  const semanticProfile: SemanticProfile = schemaContext.semanticProfile
    ? { ...schemaContext.semanticProfile, datasetId: meta.id }
    : meta.id === DEMO_DATASET_ID
      ? buildDemoEcommerceSemanticProfile()
      : {
          datasetId: meta.id,
          tableDescriptions: {},
          columnDescriptions: {},
          displayNames: schemaContext.displayNames ?? {},
          enumValues: schemaContext.enumValues,
          freeFormColumns: schemaContext.freeFormColumns,
          sensitiveColumns: schemaContext.sensitiveColumns,
          joinHints: schemaContext.joinHints,
          glossary: schemaContext.glossary,
          relationships: [],
          updatedAt: nowIso,
        };

  return {
    id: meta.id,
    name: meta.name,
    source: meta.source,
    ...(meta.fileName ? { fileName: meta.fileName } : {}),
    ...(meta.sheetName ? { sheetName: meta.sheetName } : {}),
    rowCount,
    columnCount,
    tableCount: tables.length,
    schemaMetadata: {
      tables,
      relationships: semanticProfile.relationships ?? [],
    },
    semanticProfile,
    createdAt: meta.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
}

export function buildDemoDatasetRecord(schemaContext: SchemaContext): DatasetRecord {
  return buildDatasetRecordFromSchema(schemaContext, {
    id: DEMO_DATASET_ID,
    name: 'E-Commerce Demo',
    source: 'demo',
  });
}
