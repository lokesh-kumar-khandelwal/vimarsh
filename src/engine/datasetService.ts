/**
 * Dataset Catalog & Lifecycle Orchestrator (/src/engine/datasetService.ts)
 *
 * Bridges `DbClient` (Web Worker), `IndexedDbStore` (transaction-verified local
 * persistence), and schema/catalog metadata while strictly preserving:
 * - built-in `demo_ecommerce` dataset metadata
 * - authorized MODE A import (`importDatasetTables` / `loadDatasetSnapshot`)
 * - verified `PRAGMA query_only = ON` read-only execution
 * - explicit error reporting when IndexedDB is unavailable, corrupted, or full
 */

import type {
  DatasetId,
  DatasetLoadSuccessPayload,
  DatasetRecord,
  DatasetTableInput,
  InitSuccessPayload,
  SchemaContext,
  SeedReport,
  SemanticProfile,
} from '../types';
import { DEMO_DATASET_ID } from './context';
import { buildDatasetRecordFromSchema, buildDemoDatasetRecord } from './datasetEngine';
import type { DbClient } from './dbClient';
import { IndexedDbError, type IndexedDbStore } from './indexedDbStore';

export interface StartupDatasetResult {
  activeDatasetId: DatasetId;
  schemaContext: SchemaContext;
  seedReport: SeedReport | null;
  datasets: DatasetRecord[];
  storageWarning: string | null;
  storageError: string | null;
}

export interface ImportDatasetCommitParams {
  datasetId: DatasetId;
  datasetName: string;
  source: 'csv' | 'xlsx';
  fileName: string;
  sheetName?: string;
  tableInput: DatasetTableInput;
  semanticProfile: SemanticProfile;
}

export interface ImportDatasetCommitResult {
  record: DatasetRecord;
  schemaContext: SchemaContext;
  datasets: DatasetRecord[];
  persisted: true;
}

export function generateCustomDatasetId(prefix: 'csv' | 'xlsx'): DatasetId {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`;
}

export function formatStorageError(err: unknown): string {
  if (err instanceof IndexedDbError) {
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Registers the active-dataset snapshot recovery handler on `DbClient` so query
 * timeouts on custom datasets restore the correct dataset from IndexedDB instead
 * of silently replacing it with `demo_ecommerce`.
 */
export function registerCustomDatasetRecovery(
  client: DbClient,
  store: IndexedDbStore
): void {
  client.setTimeoutRecoveryHandler(async (datasetId: DatasetId) => {
    if (datasetId === DEMO_DATASET_ID) {
      return null;
    }
    const [record, snapshot] = await Promise.all([
      store.loadDatasetRecord(datasetId),
      store.loadDatasetSnapshot(datasetId),
    ]);
    if (!record || !snapshot) {
      return null;
    }
    const loaded = await client.loadDatasetSnapshot(
      datasetId,
      snapshot,
      record.semanticProfile
    );
    return loaded;
  });
}

export async function listAllDatasets(
  store: IndexedDbStore,
  demoSchemaContext?: SchemaContext | null
): Promise<{ datasets: DatasetRecord[]; storageWarning: string | null }> {
  const demoEntry = demoSchemaContext
    ? buildDemoDatasetRecord(demoSchemaContext)
    : buildPlaceholderDemoRecord();

  if (!store.isAvailable()) {
    return {
      datasets: [demoEntry],
      storageWarning:
        'IndexedDB is unavailable in this browser. Imported datasets cannot be persisted across reloads.',
    };
  }

  try {
    const saved = await store.listDatasetRecords();
    const custom = saved
      .filter((r) => r.id !== DEMO_DATASET_ID)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { datasets: [demoEntry, ...custom], storageWarning: null };
  } catch (err) {
    return {
      datasets: [demoEntry],
      storageWarning: formatStorageError(err),
    };
  }
}

function buildPlaceholderDemoRecord(): DatasetRecord {
  const now = new Date().toISOString();
  return {
    id: DEMO_DATASET_ID,
    name: 'E-Commerce Demo',
    source: 'demo',
    rowCount: 0,
    columnCount: 0,
    tableCount: 5,
    schemaMetadata: { tables: [], relationships: [] },
    semanticProfile: {
      datasetId: DEMO_DATASET_ID,
      tableDescriptions: {},
      columnDescriptions: {},
      displayNames: {},
      enumValues: {},
      freeFormColumns: [],
      sensitiveColumns: ['customers.email'],
      joinHints: [],
      glossary: [],
      updatedAt: now,
    },
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Initializes the SQLite Worker on startup, checks IndexedDB for a persisted
 * active dataset, and restores it cleanly when available. Never silently claims
 * a missing/corrupted custom dataset is active.
 */
export async function initializeDatasetLifecycle(
  client: DbClient,
  store: IndexedDbStore,
  forceDemoReset = false
): Promise<StartupDatasetResult> {
  registerCustomDatasetRecovery(client, store);

  let storageWarning: string | null = null;
  let storageError: string | null = null;
  let preferredId: DatasetId = DEMO_DATASET_ID;
  let savedCustom: DatasetRecord[] = [];

  if (!store.isAvailable()) {
    storageWarning =
      'IndexedDB is unavailable in this browser. Only the in-memory e-commerce demo is available until storage is enabled.';
  } else if (!forceDemoReset) {
    try {
      const [activeId, records] = await Promise.all([
        store.getActiveDatasetId(),
        store.listDatasetRecords(),
      ]);
      savedCustom = records
        .filter((r) => r.id !== DEMO_DATASET_ID)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (activeId) {
        preferredId = activeId;
      }
    } catch (err) {
      storageError = `Could not read saved datasets from IndexedDB: ${formatStorageError(err)}`;
    }
  } else {
    try {
      const records = await store.listDatasetRecords();
      savedCustom = records
        .filter((r) => r.id !== DEMO_DATASET_ID)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      await store.setActiveDatasetId(DEMO_DATASET_ID);
    } catch (err) {
      storageWarning = `Failed to persist active demo preference: ${formatStorageError(err)}`;
    }
  }

  // Always seed demo first when reset or demo active so seedReport stays fresh
  if (preferredId === DEMO_DATASET_ID || forceDemoReset) {
    const initPayload: InitSuccessPayload = forceDemoReset
      ? await client.reset()
      : await client.init();
    const freshSchema = await client.getSchemaContext();
    const demoRecord = buildDemoDatasetRecord(freshSchema);
    return {
      activeDatasetId: DEMO_DATASET_ID,
      schemaContext: freshSchema,
      seedReport: initPayload.seedReport,
      datasets: [demoRecord, ...savedCustom],
      storageWarning,
      storageError,
    };
  }

  // Attempt to restore persisted custom dataset snapshot
  try {
    const [record, snapshot] = await Promise.all([
      store.loadDatasetRecord(preferredId),
      store.loadDatasetSnapshot(preferredId),
    ]);
    if (!record || !snapshot) {
      throw new Error(
        `Saved dataset '${preferredId}' is missing its metadata or SQLite snapshot in IndexedDB.`
      );
    }
    const loaded: DatasetLoadSuccessPayload = await client.loadDatasetSnapshot(
      preferredId,
      snapshot,
      record.semanticProfile
    );
    const refreshedSchema = await client.getSchemaContext();
    const demoEntry = buildPlaceholderDemoRecord();
    return {
      activeDatasetId: loaded.datasetId,
      schemaContext: refreshedSchema,
      seedReport: null,
      datasets: [demoEntry, ...savedCustom],
      storageWarning,
      storageError,
    };
  } catch (restoreErr) {
    const reason = formatStorageError(restoreErr);
    storageError = `Failed to restore saved dataset '${preferredId}': ${reason} Falling back to the built-in e-commerce demo.`;
    // Reset persisted active ID so next reload does not loop on a broken snapshot
    try {
      await store.setActiveDatasetId(DEMO_DATASET_ID);
    } catch {
      // ignore secondary storage write failure
    }
    const initPayload = await client.init();
    const freshSchema = await client.getSchemaContext();
    const demoRecord = buildDemoDatasetRecord(freshSchema);
    return {
      activeDatasetId: DEMO_DATASET_ID,
      schemaContext: freshSchema,
      seedReport: initPayload.seedReport,
      datasets: [demoRecord, ...savedCustom],
      storageWarning,
      storageError,
    };
  }
}

/**
 * Authorized MODE A dataset import + transaction-verified IndexedDB persistence.
 * Never claims persistence succeeded if IndexedDB throws or aborts.
 */
export async function importAndPersistDataset(
  client: DbClient,
  store: IndexedDbStore,
  params: ImportDatasetCommitParams
): Promise<ImportDatasetCommitResult> {
  if (!store.isAvailable()) {
    throw new IndexedDbError(
      'UNAVAILABLE',
      'IndexedDB is unavailable in this browser. Cannot persist imported dataset safely.'
    );
  }

  const prevDatasetId = client.getActiveDatasetId();
  const prevProfile = client.getActiveSemanticProfile();

  // 1. Authorized transactional import into fresh read-only locked SQLite DB
  const loaded = await client.importDatasetTables(
    params.datasetId,
    [params.tableInput],
    params.semanticProfile
  );

  // 2. Export exact SQLite binary snapshot for IndexedDB persistence
  let record: DatasetRecord;
  try {
    const exported = await client.exportSnapshot();
    record = buildDatasetRecordFromSchema(loaded.schemaContext, {
      id: params.datasetId,
      name: params.datasetName,
      source: params.source,
      fileName: params.fileName,
      ...(params.sheetName ? { sheetName: params.sheetName } : {}),
    });

    // 3. Transaction-verified write (resolves only on IDBTransaction.oncomplete)
    await store.saveDatasetWithSnapshot(record, exported.snapshot);
    await store.setActiveDatasetId(params.datasetId);
  } catch (persistErr) {
    // Attempt to restore previous active dataset so UI and worker remain consistent
    try {
      if (prevDatasetId === DEMO_DATASET_ID) {
        await client.init();
      } else if (prevDatasetId) {
        const snap = await store.loadDatasetSnapshot(prevDatasetId);
        if (snap) {
          await client.loadDatasetSnapshot(prevDatasetId, snap, prevProfile);
        }
      }
    } catch {
      // leave explicit error surfaced
    }
    throw persistErr;
  }

  const { datasets } = await listAllDatasets(store);
  return {
    record,
    schemaContext: loaded.schemaContext,
    datasets,
    persisted: true,
  };
}

/**
 * Switches cleanly between `demo_ecommerce` and any persisted custom dataset.
 */
export async function switchActiveDataset(
  client: DbClient,
  store: IndexedDbStore,
  targetDatasetId: DatasetId
): Promise<{
  activeDatasetId: DatasetId;
  schemaContext: SchemaContext;
  seedReport: SeedReport | null;
  datasets: DatasetRecord[];
  storageWarning: string | null;
}> {
  let storageWarning: string | null = null;

  if (targetDatasetId === DEMO_DATASET_ID) {
    const initPayload = await client.init();
    const freshSchema = await client.getSchemaContext();
    if (store.isAvailable()) {
      try {
        await store.setActiveDatasetId(DEMO_DATASET_ID);
      } catch (err) {
        storageWarning = `Switched to demo, but could not save preference: ${formatStorageError(err)}`;
      }
    }
    const listRes = await listAllDatasets(store, freshSchema);
    return {
      activeDatasetId: DEMO_DATASET_ID,
      schemaContext: freshSchema,
      seedReport: initPayload.seedReport,
      datasets: listRes.datasets,
      storageWarning: storageWarning ?? listRes.storageWarning,
    };
  }

  if (!store.isAvailable()) {
    throw new IndexedDbError(
      'UNAVAILABLE',
      'IndexedDB is unavailable. Cannot load saved custom datasets.'
    );
  }

  const [record, snapshot] = await Promise.all([
    store.loadDatasetRecord(targetDatasetId),
    store.loadDatasetSnapshot(targetDatasetId),
  ]);
  if (!record || !snapshot) {
    throw new IndexedDbError(
      'NOT_FOUND',
      `Saved dataset '${targetDatasetId}' could not be found or its SQLite snapshot is missing.`
    );
  }

  await client.loadDatasetSnapshot(targetDatasetId, snapshot, record.semanticProfile);
  const freshSchema = await client.getSchemaContext();
  await store.setActiveDatasetId(targetDatasetId);
  const listRes = await listAllDatasets(store);

  return {
    activeDatasetId: targetDatasetId,
    schemaContext: freshSchema,
    seedReport: null,
    datasets: listRes.datasets,
    storageWarning: listRes.storageWarning,
  };
}

/**
 * Deletes an imported dataset (never allows deleting `demo_ecommerce`).
 * If the deleted dataset was active, cleanly switches back to `demo_ecommerce`.
 */
export async function deleteStoredDataset(
  client: DbClient,
  store: IndexedDbStore,
  datasetId: DatasetId,
  currentActiveDatasetId: DatasetId
): Promise<{
  activeDatasetId: DatasetId;
  schemaContext: SchemaContext | null;
  seedReport: SeedReport | null;
  datasets: DatasetRecord[];
  switchedToDemo: boolean;
}> {
  if (datasetId === DEMO_DATASET_ID) {
    throw new Error('The built-in e-commerce demo dataset cannot be deleted.');
  }
  if (!store.isAvailable()) {
    throw new IndexedDbError(
      'UNAVAILABLE',
      'IndexedDB is unavailable. Cannot delete saved dataset.'
    );
  }

  await store.deleteDataset(datasetId);

  if (currentActiveDatasetId === datasetId) {
    const switched = await switchActiveDataset(client, store, DEMO_DATASET_ID);
    return {
      activeDatasetId: switched.activeDatasetId,
      schemaContext: switched.schemaContext,
      seedReport: switched.seedReport,
      datasets: switched.datasets,
      switchedToDemo: true,
    };
  }

  const listRes = await listAllDatasets(store);
  return {
    activeDatasetId: currentActiveDatasetId,
    schemaContext: null,
    seedReport: null,
    datasets: listRes.datasets,
    switchedToDemo: false,
  };
}
