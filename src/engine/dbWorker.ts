/**
 * SQLite Web Worker (/src/engine/dbWorker.ts)
 *
 * Runs sql.js inside a dedicated Web Worker with strict separation between:
 * - MODE A (`SETUP_IMPORT`): internal authorized dataset seeding, table import, or snapshot load.
 * - MODE B (`READ_ONLY`): analytical schema reads, dry runs, parameterized query execution, and snapshot export.
 *
 * Initializes sql.js with locateFile pointing to:
 *   https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.15.2/<file>
 * with automatic fallback to local /<file> (/public/sql-wasm.wasm).
 *
 * Every analytical query verifies `workerMode === 'READ_ONLY'` and `PRAGMA query_only === 1`.
 */

import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import { getSqlWasmCdnUrl, getSqlWasmFallbackUrl } from '../config';
import type {
  DatasetId,
  DatasetLoadSuccessPayload,
  DatasetTableInput,
  DryRunResult,
  InitSuccessPayload,
  QueryExecutionResult,
  SchemaContext,
  SemanticProfile,
  SnapshotExportPayload,
  SqlBindValue,
  ValidatedSql,
  WorkerMode,
  WorkerRequest,
  WorkerResponse,
} from '../types';
import { DEMO_DATASET_ID } from './context';
import {
  assertDatabaseReadOnly,
  importDatasetTablesIntoNewDb,
  loadDatasetSnapshotIntoNewDb,
  lockDatabaseReadOnly,
} from './datasetEngine';
import { parseLocalYMD } from './dateHelpers';
import { loadSchemaContextFromDb } from './schemaLoader';
import { createAndSeedDatabase } from './seedDatabase';
import { runDryRunOnDb, runExecuteOnDb } from './sqlExecutor';

let sqlEngine: SqlJsStatic | null = null;
let wasmSourceUsed: 'cdn' | 'public-fallback' = 'cdn';
let activeDb: Database | null = null;
let cachedInitPayload: InitSuccessPayload | null = null;
let workerMode: WorkerMode = 'IDLE';
let activeDatasetId: DatasetId = DEMO_DATASET_ID;
let activeSemanticProfile: SemanticProfile | undefined = undefined;

async function ensureSqlEngine(): Promise<{
  SQL: SqlJsStatic;
  wasmSource: 'cdn' | 'public-fallback';
}> {
  if (sqlEngine) {
    return { SQL: sqlEngine, wasmSource: wasmSourceUsed };
  }

  try {
    const SQL = await initSqlJs({
      locateFile: (file: string) => getSqlWasmCdnUrl(file),
    });
    sqlEngine = SQL;
    wasmSourceUsed = 'cdn';
    return { SQL, wasmSource: 'cdn' };
  } catch (cdnErr) {
    try {
      const SQL = await initSqlJs({
        locateFile: (file: string) => getSqlWasmFallbackUrl(file),
      });
      sqlEngine = SQL;
      wasmSourceUsed = 'public-fallback';
      return { SQL, wasmSource: 'public-fallback' };
    } catch (fallbackErr) {
      const cdnMsg = cdnErr instanceof Error ? cdnErr.message : String(cdnErr);
      const fallbackMsg =
        fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      throw new Error(
        `Failed to initialize SQLite WebAssembly engine (CDN error: ${cdnMsg}; Local fallback error: ${fallbackMsg})`,
        { cause: fallbackErr }
      );
    }
  }
}

function resolveNowDate(nowIsoLocal?: string): Date {
  if (nowIsoLocal) {
    const { year, monthIndex, day } = parseLocalYMD(nowIsoLocal);
    return new Date(year, monthIndex, day, 12, 0, 0, 0);
  }
  return new Date();
}

function safeCloseDb(db: Database | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // ignore close errors on old instance
  }
}

function requireReadOnlyDb(): Database {
  if (!activeDb) {
    throw new Error('Database is not initialized. Call init() first.');
  }
  if (workerMode !== 'READ_ONLY') {
    throw new Error(
      `Read-only safety violation: analytical operation refused while worker is in '${workerMode}' mode.`
    );
  }
  assertDatabaseReadOnly(activeDb);
  return activeDb;
}

/**
 * MODE A: Initialize or reset the built-in e-commerce demo dataset.
 */
async function handleInitOrReset(nowIsoLocal?: string): Promise<InitSuccessPayload> {
  const { SQL, wasmSource } = await ensureSqlEngine();
  workerMode = 'SETUP_IMPORT';

  try {
    const now = resolveNowDate(nowIsoLocal);
    const { db, initPayload } = createAndSeedDatabase(SQL, now, wasmSource);
    lockDatabaseReadOnly(db);

    const oldDb = activeDb;
    activeDb = db;
    activeDatasetId = DEMO_DATASET_ID;
    activeSemanticProfile = undefined;

    const enrichedPayload: InitSuccessPayload = {
      ...initPayload,
      datasetId: DEMO_DATASET_ID,
      mode: 'READ_ONLY',
      schemaContext: {
        ...initPayload.schemaContext,
        datasetId: DEMO_DATASET_ID,
        pragmaQueryOnly: true,
      },
    };
    cachedInitPayload = enrichedPayload;
    workerMode = 'READ_ONLY';
    safeCloseDb(oldDb);
    return enrichedPayload;
  } catch (err) {
    if (activeDb) {
      lockDatabaseReadOnly(activeDb);
      workerMode = 'READ_ONLY';
    } else {
      workerMode = 'IDLE';
    }
    throw err;
  }
}

/**
 * MODE A: Atomically import authorized dataset tables into a fresh SQLite DB,
 * lock it to read-only, and swap it in without disturbing the prior DB on failure.
 */
async function handleImportDatasetTables(
  datasetId?: DatasetId,
  tables?: DatasetTableInput[],
  semanticProfile?: SemanticProfile
): Promise<DatasetLoadSuccessPayload> {
  if (!datasetId) {
    throw new Error('IMPORT_DATASET_TABLES requires a datasetId.');
  }
  if (!tables || tables.length === 0) {
    throw new Error('IMPORT_DATASET_TABLES requires at least one table.');
  }

  const { SQL } = await ensureSqlEngine();
  const previousMode = workerMode;
  workerMode = 'SETUP_IMPORT';

  try {
    const imported = importDatasetTablesIntoNewDb(SQL, datasetId, tables, semanticProfile);
    const oldDb = activeDb;

    activeDb = imported.db;
    activeDatasetId = imported.datasetId;
    activeSemanticProfile = semanticProfile
      ? { ...semanticProfile, datasetId: imported.datasetId }
      : undefined;
    workerMode = 'READ_ONLY';
    safeCloseDb(oldDb);

    return {
      datasetId: imported.datasetId,
      schemaContext: imported.schemaContext,
      mode: 'READ_ONLY',
    };
  } catch (err) {
    if (activeDb && previousMode === 'READ_ONLY') {
      lockDatabaseReadOnly(activeDb);
      workerMode = 'READ_ONLY';
    } else {
      workerMode = activeDb ? 'READ_ONLY' : 'IDLE';
    }
    throw err;
  }
}

/**
 * MODE A: Load a persisted SQLite binary snapshot into a fresh SQLite DB,
 * lock it to read-only, and swap it in without disturbing the prior DB on failure.
 */
async function handleLoadDatasetSnapshot(
  datasetId?: DatasetId,
  snapshot?: Uint8Array,
  semanticProfile?: SemanticProfile
): Promise<DatasetLoadSuccessPayload> {
  if (!datasetId) {
    throw new Error('LOAD_DATASET_SNAPSHOT requires a datasetId.');
  }
  if (!snapshot || !(snapshot instanceof Uint8Array) || snapshot.byteLength === 0) {
    throw new Error('LOAD_DATASET_SNAPSHOT requires a non-empty Uint8Array snapshot.');
  }

  const { SQL } = await ensureSqlEngine();
  const previousMode = workerMode;
  workerMode = 'SETUP_IMPORT';

  try {
    const loaded = loadDatasetSnapshotIntoNewDb(SQL, datasetId, snapshot, semanticProfile);
    const oldDb = activeDb;

    activeDb = loaded.db;
    activeDatasetId = loaded.datasetId;
    activeSemanticProfile = semanticProfile
      ? { ...semanticProfile, datasetId: loaded.datasetId }
      : undefined;
    workerMode = 'READ_ONLY';
    safeCloseDb(oldDb);

    return {
      datasetId: loaded.datasetId,
      schemaContext: loaded.schemaContext,
      mode: 'READ_ONLY',
    };
  } catch (err) {
    if (activeDb && previousMode === 'READ_ONLY') {
      lockDatabaseReadOnly(activeDb);
      workerMode = 'READ_ONLY';
    } else {
      workerMode = activeDb ? 'READ_ONLY' : 'IDLE';
    }
    throw err;
  }
}

/**
 * MODE B: Read-only schema introspection scoped to the active dataset.
 */
function handleGetSchemaContext(): SchemaContext {
  const db = requireReadOnlyDb();
  if (activeDatasetId === DEMO_DATASET_ID && !activeSemanticProfile && !cachedInitPayload) {
    throw new Error('Database is not initialized. Call init() first.');
  }
  return loadSchemaContextFromDb(db, {
    datasetId: activeDatasetId,
    semanticProfile: activeSemanticProfile,
  });
}

/**
 * MODE B: Read-only dry run (EXPLAIN QUERY PLAN) with optional positional bind params.
 */
function handleDryRun(sql?: ValidatedSql, params?: SqlBindValue[]): DryRunResult {
  const db = requireReadOnlyDb();
  if (!sql) {
    throw new Error('DRY_RUN requires a ValidatedSql payload.');
  }
  return runDryRunOnDb(db, sql, params, { requireReadOnly: true });
}

/**
 * MODE B: Read-only analytical execution with 1000-row cap and optional positional bind params.
 */
function handleExecute(sql?: ValidatedSql, params?: SqlBindValue[]): QueryExecutionResult {
  const db = requireReadOnlyDb();
  if (!sql) {
    throw new Error('EXECUTE requires a ValidatedSql payload.');
  }
  return runExecuteOnDb(db, sql, params, { requireReadOnly: true });
}

/**
 * MODE B: Export the active SQLite database bytes for IndexedDB persistence.
 */
function handleExportSnapshot(): SnapshotExportPayload {
  const db = requireReadOnlyDb();
  const snapshot = db.export();
  return {
    datasetId: activeDatasetId,
    snapshot,
  };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  if (!req || typeof req.requestId !== 'string') {
    return;
  }

  const { requestId, epoch, type, payload } = req;

  try {
    switch (type) {
      case 'INIT':
      case 'RESET': {
        const initData = await handleInitOrReset(payload?.nowIsoLocal);
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: initData,
        };
        self.postMessage(res);
        break;
      }

      case 'IMPORT_DATASET_TABLES': {
        const importData = await handleImportDatasetTables(
          payload?.datasetId,
          payload?.tables,
          payload?.semanticProfile
        );
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: importData,
        };
        self.postMessage(res);
        break;
      }

      case 'LOAD_DATASET_SNAPSHOT': {
        const loadData = await handleLoadDatasetSnapshot(
          payload?.datasetId,
          payload?.snapshot,
          payload?.semanticProfile
        );
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: loadData,
        };
        self.postMessage(res);
        break;
      }

      case 'EXPORT_SNAPSHOT': {
        const snapshotData = handleExportSnapshot();
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: snapshotData,
        };
        self.postMessage(res);
        break;
      }

      case 'GET_SCHEMA_CONTEXT': {
        const schema = handleGetSchemaContext();
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: schema,
        };
        self.postMessage(res);
        break;
      }

      case 'DRY_RUN': {
        const dryRunData = handleDryRun(payload?.sql, payload?.params);
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: dryRunData,
        };
        self.postMessage(res);
        break;
      }

      case 'EXECUTE': {
        const execData = handleExecute(payload?.sql, payload?.params);
        const res: WorkerResponse = {
          requestId,
          epoch,
          ok: true,
          type,
          data: execData,
        };
        self.postMessage(res);
        break;
      }

      default: {
        throw new Error(`Unsupported worker request type: ${String(type)}`);
      }
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const res: WorkerResponse = {
      requestId,
      epoch,
      ok: false,
      type,
      error: errorMsg,
    };
    self.postMessage(res);
  }
};
