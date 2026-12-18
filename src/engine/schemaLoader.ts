import type { Database } from 'sql.js';
import type {
  ColumnSchema,
  DatasetId,
  ForeignKeyInfo,
  SchemaContext,
  SemanticProfile,
  TableSchema,
} from '../types';
import {
  buildDemoEcommerceSemanticProfile,
  DB_DIALECT,
  DEMO_DATASET_ID,
} from './context';

export interface LoadSchemaOptions {
  datasetId?: DatasetId;
  semanticProfile?: SemanticProfile;
}

export function quoteSqliteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function queryScalarNumber(db: Database, sql: string): number {
  const res = db.exec(sql);
  if (!res.length || !res[0].values.length) return 0;
  return Number(res[0].values[0][0] ?? 0);
}

function buildEmptySemanticProfile(datasetId: DatasetId): SemanticProfile {
  return {
    datasetId,
    tableDescriptions: {},
    columnDescriptions: {},
    displayNames: {},
    enumValues: {},
    freeFormColumns: [],
    sensitiveColumns: [],
    sensitiveColumnMetadata: [],
    joinHints: [],
    glossary: [],
    relationships: [],
    updatedAt: new Date().toISOString(),
  };
}

function normalizeQualified(value: string): string {
  return value.trim().toLowerCase();
}

export function loadSchemaContextFromDb(
  db: Database,
  options: LoadSchemaOptions = {}
): SchemaContext {
  const datasetId = options.datasetId ?? DEMO_DATASET_ID;
  const isDemoDefault =
    datasetId === DEMO_DATASET_ID && options.semanticProfile === undefined;
  const profile: SemanticProfile = options.semanticProfile
    ? options.semanticProfile
    : isDemoDefault
      ? buildDemoEcommerceSemanticProfile()
      : buildEmptySemanticProfile(datasetId);

  const sensitiveQualifiedSet = new Set<string>();
  const sensitiveNameSet = new Set<string>();
  for (const entry of profile.sensitiveColumns) {
    const norm = normalizeQualified(entry);
    if (!norm) continue;
    if (norm.includes('.')) {
      sensitiveQualifiedSet.add(norm);
      const parts = norm.split('.');
      const col = parts[parts.length - 1];
      if (col) sensitiveNameSet.add(col);
    } else {
      sensitiveNameSet.add(norm);
    }
  }
  for (const meta of profile.sensitiveColumnMetadata ?? []) {
    const tbl = normalizeQualified(meta.table);
    const col = normalizeQualified(meta.column);
    if (tbl && col) {
      sensitiveQualifiedSet.add(`${tbl}.${col}`);
      sensitiveNameSet.add(col);
    }
  }

  const freeFormSet = new Set<string>(
    profile.freeFormColumns.map((col) => normalizeQualified(col))
  );

  const enumLookup = new Map<string, readonly string[]>();
  for (const [key, vals] of Object.entries(profile.enumValues)) {
    enumLookup.set(normalizeQualified(key), vals);
  }

  const tableDescLookup = new Map<string, string>();
  for (const [key, desc] of Object.entries(profile.tableDescriptions)) {
    tableDescLookup.set(normalizeQualified(key), desc);
  }

  const colDescLookup = new Map<string, string>();
  for (const [key, desc] of Object.entries(profile.columnDescriptions)) {
    colDescLookup.set(normalizeQualified(key), desc);
  }

  const displayNameLookup = new Map<string, string>();
  for (const [key, label] of Object.entries(profile.displayNames ?? {})) {
    displayNameLookup.set(normalizeQualified(key), label);
  }

  const masterRes = db.exec(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid ASC;"
  );

  const tableNames: string[] =
    masterRes.length > 0
      ? masterRes[0].values.map((row) => String(row[0]))
      : [];

  const tables: TableSchema[] = tableNames.map((tableName) => {
    const quotedTable = quoteSqliteIdentifier(tableName);
    const fkRes = db.exec(`PRAGMA foreign_key_list(${quotedTable});`);
    const foreignKeys: ForeignKeyInfo[] =
      fkRes.length > 0
        ? fkRes[0].values.map((row) => ({
            id: Number(row[0]),
            seq: Number(row[1]),
            toTable: String(row[2]),
            fromColumn: String(row[3]),
            toColumn: String(row[4]),
            onUpdate: String(row[5]),
            onDelete: String(row[6]),
          }))
        : [];

    const fkByColumn = new Map<string, { toTable: string; toColumn: string }>();
    for (const fk of foreignKeys) {
      fkByColumn.set(fk.fromColumn, { toTable: fk.toTable, toColumn: fk.toColumn });
    }

    const colRes = db.exec(`PRAGMA table_info(${quotedTable});`);
    const columns: ColumnSchema[] =
      colRes.length > 0
        ? colRes[0].values.map((row) => {
            const cid = Number(row[0]);
            const name = String(row[1]);
            const type = String(row[2]);
            const notNull = Number(row[3]) === 1;
            const defaultValue = row[4] === null || row[4] === undefined ? null : String(row[4]);
            const isPrimaryKey = Number(row[5]) > 0;
            const qualified = `${tableName}.${name}`;
            const qualifiedNorm = normalizeQualified(qualified);
            const colNorm = normalizeQualified(name);
            const enumValues = enumLookup.get(qualifiedNorm);
            const isFreeFormText = freeFormSet.has(qualifiedNorm);
            const isSensitive =
              sensitiveQualifiedSet.has(qualifiedNorm) ||
              sensitiveNameSet.has(colNorm);
            const displayName = displayNameLookup.get(qualifiedNorm);
            const fk = fkByColumn.get(name);

            return {
              cid,
              name,
              type,
              notNull,
              defaultValue,
              isPrimaryKey,
              description: colDescLookup.get(qualifiedNorm) ?? '',
              isSensitive,
              ...(displayName ? { displayName } : {}),
              ...(enumValues ? { enumValues } : {}),
              ...(isFreeFormText ? { isFreeFormText: true } : {}),
              ...(fk ? { foreignKey: fk } : {}),
            };
          })
        : [];

    const rowCount = queryScalarNumber(db, `SELECT COUNT(*) FROM ${quotedTable};`);

    return {
      name: tableName,
      description: tableDescLookup.get(normalizeQualified(tableName)) ?? '',
      rowCount,
      columns,
      foreignKeys,
    };
  });

  const pragmaForeignKeys = queryScalarNumber(db, 'PRAGMA foreign_keys;') === 1;
  const pragmaQueryOnly = queryScalarNumber(db, 'PRAGMA query_only;') === 1;

  return {
    dialect: DB_DIALECT,
    datasetId,
    tables,
    joinHints: profile.joinHints,
    enumValues: profile.enumValues,
    freeFormColumns: profile.freeFormColumns,
    glossary: profile.glossary,
    sensitiveColumns: profile.sensitiveColumns,
    sensitiveColumnNames: Array.from(sensitiveNameSet),
    displayNames: profile.displayNames ?? {},
    semanticProfile: profile,
    pragmaQueryOnly,
    pragmaForeignKeys,
  };
}
