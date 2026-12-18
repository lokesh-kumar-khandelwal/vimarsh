/**
 * IndexedDB Persistence Store (/src/engine/indexedDbStore.ts)
 *
 * Local-first browser persistence for Vimarsh 2.0 (unencrypted client-side storage;
 * never store API keys, tokens, or credentials here).
 *
 * CRITICAL CONTRACT:
 * - Every write resolves ONLY inside `IDBTransaction.oncomplete`.
 * - Storage unavailability, quota exhaustion, and aborted transactions throw typed
 *   `IndexedDbError` instances instead of silently falling back to memory.
 */

import type {
  DatasetId,
  DatasetRecord,
  SavedDashboardRecord,
  SemanticProfile,
} from '../types';

export const VIMARSH_IDB_NAME = 'vimarsh_2_db';
export const VIMARSH_IDB_VERSION = 1;

export const STORE_DATASETS = 'datasets';
export const STORE_SNAPSHOTS = 'snapshots';
export const STORE_DASHBOARDS = 'dashboards';
export const STORE_META = 'meta';

const META_ACTIVE_DATASET_KEY = 'activeDatasetId';

export type IndexedDbErrorCode =
  | 'UNAVAILABLE'
  | 'QUOTA_EXCEEDED'
  | 'TRANSACTION_ABORTED'
  | 'NOT_FOUND'
  | 'IO_ERROR';

export class IndexedDbError extends Error {
  public readonly code: IndexedDbErrorCode;

  constructor(code: IndexedDbErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'IndexedDbError';
    this.code = code;
  }
}

interface SnapshotEntry {
  datasetId: DatasetId;
  data: ArrayBuffer;
  byteLength: number;
  updatedAt: string;
}

interface MetaEntry {
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface IndexedDbStoreOptions {
  dbName?: string;
  version?: number;
  indexedDBFactory?: IDBFactory;
}

export interface StorageEstimateInfo {
  supported: boolean;
  usageBytes: number | null;
  quotaBytes: number | null;
}

function classifyDomError(err: unknown, fallbackCode: IndexedDbErrorCode, context: string): IndexedDbError {
  if (err instanceof IndexedDbError) {
    return err;
  }
  const errName =
    err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  const errMsg = err instanceof Error ? err.message : String(err ?? 'Unknown storage error');

  if (errName === 'QuotaExceededError' || /quota/i.test(errMsg)) {
    return new IndexedDbError(
      'QUOTA_EXCEEDED',
      `${context}: browser storage quota exceeded. Free space or remove old datasets.`,
      err
    );
  }
  if (errName === 'AbortError' || fallbackCode === 'TRANSACTION_ABORTED') {
    return new IndexedDbError(
      'TRANSACTION_ABORTED',
      `${context}: IndexedDB transaction aborted (${errMsg}).`,
      err
    );
  }
  return new IndexedDbError(fallbackCode, `${context}: ${errMsg}`, err);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export class IndexedDbStore {
  private readonly dbName: string;
  private readonly version: number;
  private readonly factoryProvider: () => IDBFactory | undefined;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: IndexedDbStoreOptions = {}) {
    this.dbName = options.dbName ?? VIMARSH_IDB_NAME;
    this.version = options.version ?? VIMARSH_IDB_VERSION;
    if (options.indexedDBFactory) {
      const injected = options.indexedDBFactory;
      this.factoryProvider = () => injected;
    } else {
      this.factoryProvider = () =>
        typeof globalThis !== 'undefined' && 'indexedDB' in globalThis
          ? globalThis.indexedDB
          : undefined;
    }
  }

  public isAvailable(): boolean {
    return Boolean(this.factoryProvider());
  }

  public async getStorageEstimateSafe(): Promise<StorageEstimateInfo> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.estimate !== 'function'
    ) {
      return { supported: false, usageBytes: null, quotaBytes: null };
    }
    try {
      const est = await navigator.storage.estimate();
      return {
        supported: true,
        usageBytes: typeof est.usage === 'number' ? est.usage : null,
        quotaBytes: typeof est.quota === 'number' ? est.quota : null,
      };
    } catch {
      return { supported: false, usageBytes: null, quotaBytes: null };
    }
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) {
      return this.dbPromise;
    }

    const factory = this.factoryProvider();
    if (!factory) {
      return Promise.reject(
        new IndexedDbError(
          'UNAVAILABLE',
          'IndexedDB is not available in this browser environment. Persistence is disabled.'
        )
      );
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let openReq: IDBOpenDBRequest;
      try {
        openReq = factory.open(this.dbName, this.version);
      } catch (err) {
        this.dbPromise = null;
        reject(classifyDomError(err, 'UNAVAILABLE', 'Failed to open IndexedDB'));
        return;
      }

      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(STORE_DATASETS)) {
          db.createObjectStore(STORE_DATASETS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'datasetId' });
        }
        if (!db.objectStoreNames.contains(STORE_DASHBOARDS)) {
          const dashboardStore = db.createObjectStore(STORE_DASHBOARDS, { keyPath: 'id' });
          dashboardStore.createIndex('by_datasetId', 'datasetId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
      };

      openReq.onsuccess = () => {
        const db = openReq.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        resolve(db);
      };

      openReq.onerror = () => {
        this.dbPromise = null;
        reject(classifyDomError(openReq.error, 'IO_ERROR', 'Failed to open IndexedDB'));
      };

      openReq.onblocked = () => {
        this.dbPromise = null;
        reject(
          new IndexedDbError(
            'IO_ERROR',
            'IndexedDB upgrade is blocked by another open tab. Close other tabs and retry.'
          )
        );
      };
    });

    return this.dbPromise;
  }

  public async close(): Promise<void> {
    if (!this.dbPromise) return;
    try {
      const db = await this.dbPromise;
      db.close();
    } finally {
      this.dbPromise = null;
    }
  }

  private async runWriteTransaction(
    storeNames: string[],
    context: string,
    operations: (stores: Record<string, IDBObjectStore>) => void
  ): Promise<void> {
    const db = await this.openDb();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: IndexedDbError) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      let tx: IDBTransaction;
      try {
        tx = db.transaction(storeNames, 'readwrite');
      } catch (err) {
        fail(classifyDomError(err, 'IO_ERROR', context));
        return;
      }

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      tx.onerror = () => {
        fail(classifyDomError(tx.error, 'IO_ERROR', context));
      };

      tx.onabort = () => {
        fail(classifyDomError(tx.error, 'TRANSACTION_ABORTED', context));
      };

      try {
        const storeMap: Record<string, IDBObjectStore> = {};
        for (const name of storeNames) {
          storeMap[name] = tx.objectStore(name);
        }
        operations(storeMap);
      } catch (err) {
        try {
          tx.abort();
        } catch {
          // ignore abort failure if transaction already inactive
        }
        fail(classifyDomError(err, 'IO_ERROR', context));
      }
    });
  }

  private async runReadRequest<T>(
    storeName: string,
    context: string,
    execute: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.openDb();

    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction([storeName], 'readonly');
      } catch (err) {
        reject(classifyDomError(err, 'IO_ERROR', context));
        return;
      }

      let req: IDBRequest<T>;
      try {
        req = execute(tx.objectStore(storeName));
      } catch (err) {
        reject(classifyDomError(err, 'IO_ERROR', context));
        return;
      }

      req.onsuccess = () => {
        resolve(req.result);
      };

      req.onerror = () => {
        reject(classifyDomError(req.error, 'IO_ERROR', context));
      };

      tx.onerror = () => {
        reject(classifyDomError(tx.error, 'IO_ERROR', context));
      };

      tx.onabort = () => {
        reject(classifyDomError(tx.error, 'TRANSACTION_ABORTED', context));
      };
    });
  }

  /**
   * Atomically saves a dataset metadata record and its SQLite binary snapshot.
   * Resolves ONLY when `IDBTransaction.oncomplete` fires.
   */
  public async saveDatasetWithSnapshot(
    record: DatasetRecord,
    snapshot: Uint8Array
  ): Promise<void> {
    const buffer = toArrayBuffer(snapshot);
    const nowIso = new Date().toISOString();
    const recordToSave: DatasetRecord = {
      ...record,
      snapshotByteLength: buffer.byteLength,
      updatedAt: nowIso,
    };
    const snapshotEntry: SnapshotEntry = {
      datasetId: record.id,
      data: buffer,
      byteLength: buffer.byteLength,
      updatedAt: nowIso,
    };

    await this.runWriteTransaction(
      [STORE_DATASETS, STORE_SNAPSHOTS],
      `Saving dataset '${record.id}'`,
      (stores) => {
        stores[STORE_DATASETS].put(recordToSave);
        stores[STORE_SNAPSHOTS].put(snapshotEntry);
      }
    );
  }

  public async saveDatasetRecord(record: DatasetRecord): Promise<void> {
    const recordToSave: DatasetRecord = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
    await this.runWriteTransaction(
      [STORE_DATASETS],
      `Saving dataset metadata '${record.id}'`,
      (stores) => {
        stores[STORE_DATASETS].put(recordToSave);
      }
    );
  }

  public async loadDatasetRecord(datasetId: DatasetId): Promise<DatasetRecord | null> {
    const result = await this.runReadRequest<DatasetRecord | undefined>(
      STORE_DATASETS,
      `Loading dataset '${datasetId}'`,
      (store) => store.get(datasetId)
    );
    return result ?? null;
  }

  public async loadDatasetSnapshot(datasetId: DatasetId): Promise<Uint8Array | null> {
    const entry = await this.runReadRequest<SnapshotEntry | undefined>(
      STORE_SNAPSHOTS,
      `Loading snapshot for dataset '${datasetId}'`,
      (store) => store.get(datasetId)
    );
    if (!entry || !entry.data) {
      return null;
    }
    return new Uint8Array(entry.data.slice(0));
  }

  public async listDatasetRecords(): Promise<DatasetRecord[]> {
    const records = await this.runReadRequest<DatasetRecord[]>(
      STORE_DATASETS,
      'Listing stored datasets',
      (store) => store.getAll()
    );
    return Array.isArray(records) ? records : [];
  }

  public async updateSemanticProfile(
    datasetId: DatasetId,
    semanticProfile: SemanticProfile
  ): Promise<DatasetRecord> {
    const existing = await this.loadDatasetRecord(datasetId);
    if (!existing) {
      throw new IndexedDbError(
        'NOT_FOUND',
        `Dataset '${datasetId}' was not found in local storage.`
      );
    }
    const updated: DatasetRecord = {
      ...existing,
      semanticProfile: {
        ...semanticProfile,
        datasetId,
        updatedAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };
    await this.saveDatasetRecord(updated);
    return updated;
  }

  public async deleteDataset(datasetId: DatasetId): Promise<void> {
    const existingDashboards = await this.listDashboards(datasetId);
    await this.runWriteTransaction(
      [STORE_DATASETS, STORE_SNAPSHOTS, STORE_DASHBOARDS],
      `Deleting dataset '${datasetId}'`,
      (stores) => {
        stores[STORE_DATASETS].delete(datasetId);
        stores[STORE_SNAPSHOTS].delete(datasetId);
        for (const dash of existingDashboards) {
          stores[STORE_DASHBOARDS].delete(dash.id);
        }
      }
    );
  }

  public async getActiveDatasetId(): Promise<DatasetId | null> {
    const entry = await this.runReadRequest<MetaEntry | undefined>(
      STORE_META,
      'Reading active dataset preference',
      (store) => store.get(META_ACTIVE_DATASET_KEY)
    );
    return typeof entry?.value === 'string' && entry.value.length > 0
      ? entry.value
      : null;
  }

  public async setActiveDatasetId(datasetId: DatasetId): Promise<void> {
    const entry: MetaEntry = {
      key: META_ACTIVE_DATASET_KEY,
      value: datasetId,
      updatedAt: new Date().toISOString(),
    };
    await this.runWriteTransaction(
      [STORE_META],
      'Saving active dataset preference',
      (stores) => {
        stores[STORE_META].put(entry);
      }
    );
  }

  public async saveDashboard(dashboard: SavedDashboardRecord): Promise<void> {
    const toSave: SavedDashboardRecord = {
      ...dashboard,
      updatedAt: new Date().toISOString(),
    };
    await this.runWriteTransaction(
      [STORE_DASHBOARDS],
      `Saving dashboard '${dashboard.id}'`,
      (stores) => {
        stores[STORE_DASHBOARDS].put(toSave);
      }
    );
  }

  public async loadDashboard(dashboardId: string): Promise<SavedDashboardRecord | null> {
    const result = await this.runReadRequest<SavedDashboardRecord | undefined>(
      STORE_DASHBOARDS,
      `Loading dashboard '${dashboardId}'`,
      (store) => store.get(dashboardId)
    );
    return result ?? null;
  }

  public async listDashboards(datasetId?: DatasetId): Promise<SavedDashboardRecord[]> {
    if (datasetId) {
      const result = await this.runReadRequest<SavedDashboardRecord[]>(
        STORE_DASHBOARDS,
        `Listing dashboards for dataset '${datasetId}'`,
        (store) => store.index('by_datasetId').getAll(datasetId)
      );
      return Array.isArray(result) ? result : [];
    }
    const result = await this.runReadRequest<SavedDashboardRecord[]>(
      STORE_DASHBOARDS,
      'Listing all dashboards',
      (store) => store.getAll()
    );
    return Array.isArray(result) ? result : [];
  }

  public async deleteDashboard(dashboardId: string): Promise<void> {
    await this.runWriteTransaction(
      [STORE_DASHBOARDS],
      `Deleting dashboard '${dashboardId}'`,
      (stores) => {
        stores[STORE_DASHBOARDS].delete(dashboardId);
      }
    );
  }

  public async clearAllAppData(): Promise<void> {
    await this.runWriteTransaction(
      [STORE_DATASETS, STORE_SNAPSHOTS, STORE_DASHBOARDS, STORE_META],
      'Clearing all local Vimarsh data',
      (stores) => {
        stores[STORE_DATASETS].clear();
        stores[STORE_SNAPSHOTS].clear();
        stores[STORE_DASHBOARDS].clear();
        stores[STORE_META].clear();
      }
    );
  }
}

export const indexedDbStore = new IndexedDbStore();
