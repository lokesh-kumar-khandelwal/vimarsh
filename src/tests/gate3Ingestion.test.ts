import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import { describe, expect, it, vi } from 'vitest';
import { DEMO_DATASET_ID } from '../engine/context';
import { parseCsvText } from '../engine/csvImportParser';
import {
  importDatasetTablesIntoNewDb,
  loadDatasetSnapshotIntoNewDb,
} from '../engine/datasetEngine';
import {
  deleteStoredDataset,
  importAndPersistDataset,
  initializeDatasetLifecycle,
  switchActiveDataset,
} from '../engine/datasetService';
import { DbClient } from '../engine/dbClient';
import {
  DEFAULT_IMPORT_LIMITS,
  formatByteSize,
  validateUploadFile,
} from '../engine/importLimits';
import {
  IndexedDbStore,
  STORE_DASHBOARDS,
  STORE_DATASETS,
  STORE_META,
  STORE_SNAPSHOTS,
} from '../engine/indexedDbStore';
import {
  buildDatasetImportPreview,
  buildTableInputAndSemanticProfile,
  detectHeuristicSensitiveColumn,
  inferColumnType,
  normalizeColumnHeaders,
  normalizeTableName,
} from '../engine/schemaInference';
import { loadSchemaContextFromDb } from '../engine/schemaLoader';
import { createAndSeedDatabase } from '../engine/seedDatabase';
import { validateSqlStatic } from '../engine/sqlValidator';
import { inspectXlsxZipArchive } from '../engine/xlsxZipGuard';
import type {
  DatasetId,
  DatasetLoadSuccessPayload,
  DatasetTableInput,
  SchemaContext,
  SemanticProfile,
  ValidatedSql,
  WorkerRequest,
  WorkerResponse,
} from '../types';

function makeMockSchemaContext(overrides: Partial<SchemaContext> = {}): SchemaContext {
  return {
    dialect: 'SQLite',
    tables: [],
    sensitiveColumns: [],
    enumValues: {},
    freeFormColumns: [],
    joinHints: [],
    glossary: [],
    pragmaQueryOnly: true,
    pragmaForeignKeys: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helpers: Minimal In-Memory IDBFactory & Real sql.js Fake Worker
// ---------------------------------------------------------------------------

interface MockStoreData {
  keyPath: string;
  records: Map<string, unknown>;
}

interface MockIdbControl {
  factory: IDBFactory;
  failNextPutError: Error | null;
}

function createMockIdbFactory(): MockIdbControl {
  const storeDefs = new Map<string, MockStoreData>();
  const control: MockIdbControl = {
    factory: undefined as unknown as IDBFactory,
    failNextPutError: null,
  };

  function makeReq<T>(run: () => T, onDone?: (ok: boolean, err?: Error) => void): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;

    queueMicrotask(() => {
      try {
        (req as unknown as { result: T }).result = run();
        req.onsuccess?.call(req, new Event('success'));
        onDone?.(true);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        (req as unknown as { error: DOMException }).error = e as DOMException;
        req.onerror?.call(req, new Event('error'));
        onDone?.(false, e);
      }
    });
    return req;
  }

  function ensureStore(name: string, keyPath: string) {
    if (!storeDefs.has(name)) {
      storeDefs.set(name, { keyPath, records: new Map() });
    }
    return storeDefs.get(name)!;
  }

  control.factory = {
    open(_name: string, _version?: number) {
      const openReq = {
        result: undefined as unknown as IDBDatabase,
        error: null as DOMException | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onupgradeneeded: null as
          | ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown)
          | null,
      } as unknown as IDBOpenDBRequest;

      const dbApi = {
        objectStoreNames: {
          contains: (name: string) => storeDefs.has(name),
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          ensureStore(name, opts?.keyPath ?? 'id');
          return { createIndex: () => ({}) } as unknown as IDBObjectStore;
        },
        close: () => undefined,
        transaction: (_names: string | string[], _mode?: IDBTransactionMode) => {
          let pendingOps = 0;
          let txFailed = false;
          let txError: Error | null = null;
          let scheduled = false;

          const txObj = {
            error: null as DOMException | null,
            oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            abort() {
              txFailed = true;
              queueMicrotask(() => txObj.onabort?.call(txObj, new Event('abort')));
            },
            objectStore(storeName: string) {
              const def = storeDefs.get(storeName);
              if (!def) {
                throw new Error(`Missing mock store: ${storeName}`);
              }
              const track = <T,>(fn: () => T) => {
                pendingOps += 1;
                return makeReq(fn, (ok, err) => {
                  pendingOps -= 1;
                  if (!ok) {
                    txFailed = true;
                    txError = err ?? new Error('IDB op failed');
                    (txObj as unknown as { error: Error }).error = txError;
                  }
                  if (pendingOps === 0 && !scheduled) {
                    scheduled = true;
                    queueMicrotask(() => {
                      if (txFailed) {
                        txObj.onabort?.call(txObj, new Event('abort'));
                      } else {
                        txObj.oncomplete?.call(txObj, new Event('complete'));
                      }
                    });
                  }
                });
              };
              return {
                put: (value: Record<string, unknown>) =>
                  track(() => {
                    if (control.failNextPutError) {
                      const err = control.failNextPutError;
                      control.failNextPutError = null;
                      throw err;
                    }
                    const key = String(value[def.keyPath]);
                    def.records.set(key, structuredClone(value));
                    return key as IDBValidKey;
                  }),
                get: (key: IDBValidKey) =>
                  track(() => {
                    const raw = def.records.get(String(key));
                    return raw !== undefined ? structuredClone(raw) : undefined;
                  }),
                getAll: () =>
                  track(() =>
                    Array.from(def.records.values()).map((v) => structuredClone(v))
                  ),
                delete: (key: IDBValidKey) =>
                  track(() => {
                    def.records.delete(String(key));
                    return undefined;
                  }),
                clear: () =>
                  track(() => {
                    def.records.clear();
                    return undefined;
                  }),
                index: () => ({
                  getAll: () => track(() => []),
                }),
              } as unknown as IDBObjectStore;
            },
          } as unknown as IDBTransaction;
          return txObj;
        },
      } as unknown as IDBDatabase;

      queueMicrotask(() => {
        (openReq as unknown as { result: IDBDatabase }).result = dbApi;
        const needsUpgrade =
          !storeDefs.has(STORE_DATASETS) ||
          !storeDefs.has(STORE_SNAPSHOTS) ||
          !storeDefs.has(STORE_DASHBOARDS) ||
          !storeDefs.has(STORE_META);
        if (needsUpgrade) {
          openReq.onupgradeneeded?.call(
            openReq,
            new Event('upgradeneeded') as IDBVersionChangeEvent
          );
        }
        openReq.onsuccess?.call(openReq, new Event('success'));
      });

      return openReq;
    },
  } as unknown as IDBFactory;

  return control;
}

function createRealSqlWorkerFactory(SQL: SqlJsStatic): () => Worker {
  return () => {
    let activeDb: Database | null = null;
    let activeDatasetId: DatasetId = DEMO_DATASET_ID;
    let activeProfile: SemanticProfile | undefined = undefined;
    let terminated = false;

    const worker = {
      onmessage: null as ((ev: MessageEvent<WorkerResponse>) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      terminate() {
        terminated = true;
        activeDb?.close();
        activeDb = null;
      },
      postMessage(req: WorkerRequest) {
        if (terminated) return;
        queueMicrotask(() => {
          if (terminated) return;
          const send = (res: WorkerResponse) => {
            worker.onmessage?.({ data: res } as MessageEvent<WorkerResponse>);
          };
          try {
            if (req.type === 'INIT') {
              activeDb?.close();
              const seeded = createAndSeedDatabase(SQL);
              activeDb = seeded.db;
              activeDatasetId = DEMO_DATASET_ID;
              activeProfile = undefined;
              const schemaContext = loadSchemaContextFromDb(activeDb);
              send({
                requestId: req.requestId,
                epoch: req.epoch,
                type: req.type,
                ok: true,
                data: {
                  seedReport: seeded.initPayload.seedReport,
                  schemaContext,
                  datasetId: DEMO_DATASET_ID,
                  mode: 'READ_ONLY',
                },
              });
              return;
            }
            if (req.type === 'GET_SCHEMA_CONTEXT') {
              if (!activeDb) throw new Error('DB not ready');
              const schemaContext = loadSchemaContextFromDb(activeDb, {
                datasetId: activeDatasetId,
                semanticProfile: activeProfile,
              });
              send({
                requestId: req.requestId,
                epoch: req.epoch,
                type: req.type,
                ok: true,
                data: schemaContext,
              });
              return;
            }
            if (req.type === 'IMPORT_DATASET_TABLES') {
              activeDb?.close();
              const tables = req.payload?.tables as DatasetTableInput[];
              const dsId = req.payload?.datasetId ?? 'custom';
              const profile = req.payload?.semanticProfile;
              const loaded = importDatasetTablesIntoNewDb(SQL, dsId, tables, profile);
              activeDb = loaded.db;
              activeDatasetId = dsId;
              activeProfile = profile;
              send({
                requestId: req.requestId,
                epoch: req.epoch,
                type: req.type,
                ok: true,
                data: {
                  datasetId: dsId,
                  mode: 'READ_ONLY',
                  schemaContext: loaded.schemaContext,
                },
              });
              return;
            }
            if (req.type === 'LOAD_DATASET_SNAPSHOT') {
              activeDb?.close();
              const dsId = req.payload?.datasetId ?? 'custom';
              const snap = req.payload?.snapshot as Uint8Array;
              const profile = req.payload?.semanticProfile;
              const loaded = loadDatasetSnapshotIntoNewDb(SQL, dsId, snap, profile);
              activeDb = loaded.db;
              activeDatasetId = dsId;
              activeProfile = profile;
              send({
                requestId: req.requestId,
                epoch: req.epoch,
                type: req.type,
                ok: true,
                data: {
                  datasetId: dsId,
                  mode: 'READ_ONLY',
                  schemaContext: loaded.schemaContext,
                },
              });
              return;
            }
            if (req.type === 'EXPORT_SNAPSHOT') {
              if (!activeDb) throw new Error('DB not ready');
              const snapshot = activeDb.export();
              send({
                requestId: req.requestId,
                epoch: req.epoch,
                type: req.type,
                ok: true,
                data: {
                  datasetId: activeDatasetId,
                  snapshot,
                  byteLength: snapshot.byteLength,
                },
              });
              return;
            }
            send({
              requestId: req.requestId,
              epoch: req.epoch,
              type: req.type,
              ok: false,
              error: `Unsupported mock worker op: ${req.type}`,
            });
          } catch (err) {
            send({
              requestId: req.requestId,
              epoch: req.epoch,
              type: req.type,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
      },
    };
    return worker as unknown as Worker;
  };
}

// ---------------------------------------------------------------------------
// Helper: Pure-TS Minimal Stored ZIP Builder (Zero Extra Dependencies)
// ---------------------------------------------------------------------------

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntrySpec {
  name: string;
  content: string | Uint8Array;
  method?: number;
  flags?: number;
  overrideCompressedSize?: number;
  overrideUncompressedSize?: number;
}

function buildStoredZip(entries: ZipEntrySpec[], overrideTotalEntries?: number): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const dataBytes = typeof e.content === 'string' ? enc.encode(e.content) : e.content;
    const sum = crc32(dataBytes);
    const flags = e.flags ?? 0;
    const method = e.method ?? 0;
    const compSize = e.overrideCompressedSize ?? dataBytes.byteLength;
    const uncompSize = e.overrideUncompressedSize ?? dataBytes.byteLength;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, dataBytes);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.byteLength + dataBytes.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  const count = overrideTotalEntries ?? entries.length;
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const total = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

const VALID_MINIMAL_OOXML_ENTRIES: ZipEntrySpec[] = [
  { name: '[Content_Types].xml', content: '<Types/>' },
  { name: 'xl/workbook.xml', content: '<workbook/>' },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Gate 3: Custom-dataset timeout recovery in DbClient', () => {
  function makeHangingWorker(
    onRequest?: (req: WorkerRequest, respond: (res: WorkerResponse) => void) => void
  ) {
    const worker = {
      onmessage: null as ((ev: MessageEvent<WorkerResponse>) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      terminated: false,
      terminate() {
        worker.terminated = true;
      },
      postMessage(req: WorkerRequest) {
        onRequest?.(req, (res) =>
          worker.onmessage?.({ data: res } as MessageEvent<WorkerResponse>)
        );
      },
    };
    return worker;
  }

  it('restores active custom dataset snapshot on timeout without substituting demo_ecommerce', async () => {
    const customId = 'csv_custom_timeout_1';
    const customProfile: SemanticProfile = {
      datasetId: customId,
      tableDescriptions: { sales: 'Custom sales' },
      columnDescriptions: {},
      displayNames: {},
      enumValues: {},
      freeFormColumns: [],
      sensitiveColumns: ['sales.email'],
      joinHints: [],
      glossary: [],
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const requestsSeen: string[] = [];
    const client = new DbClient(() =>
      makeHangingWorker((req, respond) => {
        requestsSeen.push(req.type);
        if (req.type === 'IMPORT_DATASET_TABLES') {
          respond({
            requestId: req.requestId,
            epoch: req.epoch,
            type: req.type,
            ok: true,
            data: {
              datasetId: customId,
              mode: 'READ_ONLY',
              schemaContext: makeMockSchemaContext({
                sensitiveColumns: ['sales.email'],
                pragmaQueryOnly: true,
                semanticProfile: customProfile,
              }),
            },
          });
        }
        // Intentionally hang on EXECUTE to trigger timeout
      }) as unknown as Worker
    );

    const recoveryHandler = vi.fn(async (id: string): Promise<DatasetLoadSuccessPayload> => ({
      datasetId: id,
      mode: 'READ_ONLY',
      schemaContext: makeMockSchemaContext({
        sensitiveColumns: ['sales.email'],
        pragmaQueryOnly: true,
        semanticProfile: customProfile,
      }),
    }));
    client.setTimeoutRecoveryHandler(recoveryHandler);

    await client.importDatasetTables(customId, [], customProfile);
    expect(client.getActiveDatasetId()).toBe(customId);

    await expect(
      client.execute('SELECT 1' as ValidatedSql, 25)
    ).rejects.toThrow('Query timed out');

    expect(recoveryHandler).toHaveBeenCalledTimes(1);
    expect(recoveryHandler).toHaveBeenCalledWith(customId);
    expect(requestsSeen).not.toContain('INIT');
    expect(client.getActiveDatasetId()).toBe(customId);
    expect(client.getActiveSemanticProfile()?.sensitiveColumns).toEqual(['sales.email']);
    expect(client.getState()).toBe('ready');
    expect(client.getRecoveryError()).toBeNull();
  });

  it('clears active dataset identity and errors explicitly when custom snapshot recovery fails', async () => {
    const customId = 'csv_custom_missing_snap';
    const client = new DbClient(() =>
      makeHangingWorker((req, respond) => {
        if (req.type === 'IMPORT_DATASET_TABLES') {
          respond({
            requestId: req.requestId,
            epoch: req.epoch,
            type: req.type,
            ok: true,
            data: {
              datasetId: customId,
              mode: 'READ_ONLY',
              schemaContext: makeMockSchemaContext(),
            },
          });
        }
      }) as unknown as Worker
    );
    client.setTimeoutRecoveryHandler(async () => null);

    await client.importDatasetTables(customId, []);

    await expect(
      client.dryRun('SELECT 1' as ValidatedSql, 25)
    ).rejects.toThrow(/Failed to restore dataset/);

    expect(client.getState()).toBe('error');
    expect(client.getActiveDatasetId()).toBe('');
    expect(client.getRecoveryError()).toMatch(/persisted snapshot was not found/);
  });

  it('rejects recovery when restored database cannot confirm PRAGMA query_only = 1', async () => {
    const customId = 'csv_custom_ro_fail';
    const client = new DbClient(() =>
      makeHangingWorker((req, respond) => {
        if (req.type === 'IMPORT_DATASET_TABLES') {
          respond({
            requestId: req.requestId,
            epoch: req.epoch,
            type: req.type,
            ok: true,
            data: {
              datasetId: customId,
              mode: 'READ_ONLY',
              schemaContext: makeMockSchemaContext(),
            },
          });
        }
      }) as unknown as Worker
    );
    client.setTimeoutRecoveryHandler(async (id) => ({
      datasetId: id,
      mode: 'READ_ONLY',
      schemaContext: makeMockSchemaContext({ pragmaQueryOnly: false }),
    }));

    await client.importDatasetTables(customId, []);
    await expect(client.execute('SELECT 1' as ValidatedSql, 25)).rejects.toThrow(
      /PRAGMA query_only/
    );
    expect(client.getActiveDatasetId()).toBe('');
    expect(client.getState()).toBe('error');
  });

  it('continues re-initializing demo_ecommerce on demo query timeout', async () => {
    const calls: string[] = [];
    const client = new DbClient(() =>
      makeHangingWorker((req, respond) => {
        calls.push(req.type);
        if (req.type === 'INIT') {
          respond({
            requestId: req.requestId,
            epoch: req.epoch,
            type: req.type,
            ok: true,
            data: {
              datasetId: DEMO_DATASET_ID,
              mode: 'READ_ONLY',
              seedReport: {
                databaseSeeded: true,
                rowCounts: {},
                dateRange: { minOrderDate: '', maxOrderDate: '' },
                validationChecks: [],
                allPassed: true,
              },
              schemaContext: makeMockSchemaContext({
                sensitiveColumns: ['customers.email'],
              }),
            },
          });
        }
      }) as unknown as Worker
    );
    const customRecovery = vi.fn();
    client.setTimeoutRecoveryHandler(customRecovery);

    await client.init();
    await expect(client.execute('SELECT 1' as ValidatedSql, 25)).rejects.toThrow(
      'Query timed out'
    );
    expect(customRecovery).not.toHaveBeenCalled();
    expect(calls.filter((c) => c === 'INIT').length).toBe(2);
    expect(client.getActiveDatasetId()).toBe(DEMO_DATASET_ID);
  });
});

describe('Gate 3: File validation & centralized limits', () => {
  it('accepts valid .csv and .xlsx files and rejects .xls, unsupported, empty, or oversized files', () => {
    expect(validateUploadFile({ name: 'sales.csv', size: 1024 })).toEqual({
      ok: true,
      format: 'csv',
      warnings: [],
    });
    expect(validateUploadFile({ name: 'report.XLSX', size: 2048 }).format).toBe('xlsx');
    expect(validateUploadFile({ name: 'legacy.xls', size: 2048 }).ok).toBe(false);
    expect(validateUploadFile({ name: 'notes.txt', size: 100 }).ok).toBe(false);
    expect(validateUploadFile({ name: 'empty.csv', size: 0 }).ok).toBe(false);
    expect(
      validateUploadFile({ name: 'huge.csv', size: DEFAULT_IMPORT_LIMITS.fileMaxBytes + 1 }).ok
    ).toBe(false);

    const warnRes = validateUploadFile({
      name: 'large.csv',
      size: DEFAULT_IMPORT_LIMITS.fileWarnBytes + 10,
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings.length).toBe(1);
    expect(formatByteSize(1536)).toBe('1.5 KB');
  });
});

describe('Gate 3: Strict RFC 4180 CSV parser', () => {
  it('parses BOM, CRLF/CR/LF, quotes, escaped quotes, and embedded newlines', () => {
    const csv = '\uFEFFid,name,note\r\n1,"Alice, A.","said ""hello""\nline2"\r2,Bob,ok\n';
    const parsed = parseCsvText(csv);
    expect(parsed.headers).toEqual(['id', 'name', 'note']);
    expect(parsed.rows).toEqual([
      ['1', 'Alice, A.', 'said "hello"\nline2'],
      ['2', 'Bob', 'ok'],
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it('pads jagged rows with a warning and rejects unclosed quotes without leaking cell contents', () => {
    const jagged = parseCsvText('a,b,c\n1,2\n3,4,5,6\n');
    expect(jagged.rows).toEqual([
      ['1', '2', ''],
      ['3', '4', '5'],
    ]);
    expect(jagged.warnings.length).toBe(1);

    expect(() => parseCsvText('a,b\n1,"secret_value_never_echoed')).toThrow(
      /unclosed quoted field/i
    );
    try {
      parseCsvText('a,b\n1,"secret_value_never_echoed');
    } catch (err) {
      expect(String(err)).not.toContain('secret_value_never_echoed');
    }
  });

  it('enforces row, column, and cell caps', () => {
    const tight = { ...DEFAULT_IMPORT_LIMITS, maxRows: 2, maxColumns: 2, maxCells: 3 };
    expect(() => parseCsvText('a,b,c\n1,2,3', tight)).toThrow(/column limit/i);
    expect(() => parseCsvText('a,b\n1,2\n3,4\n5,6', tight)).toThrow(/row limit/i);
    expect(() => parseCsvText('a,b\n1,2\n3,4', tight)).toThrow(/cell count/i);
  });
});

describe('Gate 3: XLSX ZIP central-directory guard', () => {
  it('accepts a valid minimal OOXML archive with explicit runtime-ceiling warning', () => {
    const zip = buildStoredZip(VALID_MINIMAL_OOXML_ENTRIES);
    const res = inspectXlsxZipArchive(zip);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.entryCount).toBe(2);
      expect(res.warnings[0]).toMatch(/does not enforce a hard runtime decompressed-byte ceiling/i);
    }
  });

  it('rejects OLE2 .xls header, non-ZIP garbage, ZIP64, encryption, unsupported method, and path traversal', () => {
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    expect(inspectXlsxZipArchive(ole2).ok).toBe(false);

    expect(inspectXlsxZipArchive(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2])).ok).toBe(false);

    const zip64 = buildStoredZip(VALID_MINIMAL_OOXML_ENTRIES, 0xffff);
    expect(inspectXlsxZipArchive(zip64).ok).toBe(false);

    const encrypted = buildStoredZip([
      { name: '[Content_Types].xml', content: '<Types/>', flags: 0x01 },
      { name: 'xl/workbook.xml', content: '<workbook/>' },
    ]);
    expect(inspectXlsxZipArchive(encrypted).ok).toBe(false);

    const badMethod = buildStoredZip([
      { name: '[Content_Types].xml', content: '<Types/>', method: 99 },
      { name: 'xl/workbook.xml', content: '<workbook/>' },
    ]);
    expect(inspectXlsxZipArchive(badMethod).ok).toBe(false);

    const traversal = buildStoredZip([
      { name: '../evil.xml', content: '<x/>' },
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'xl/workbook.xml', content: '<workbook/>' },
    ]);
    expect(inspectXlsxZipArchive(traversal).ok).toBe(false);
  });

  it('rejects excessive entry count, excessive declared size, excessive compression ratio, and missing OOXML parts', () => {
    const manyEntries = buildStoredZip([
      ...VALID_MINIMAL_OOXML_ENTRIES,
      { name: 'a.xml', content: '1' },
      { name: 'b.xml', content: '2' },
    ]);
    expect(
      inspectXlsxZipArchive(manyEntries, { ...DEFAULT_IMPORT_LIMITS, xlsxMaxArchiveEntries: 3 }).ok
    ).toBe(false);

    const hugeDeclared = buildStoredZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      {
        name: 'xl/workbook.xml',
        content: '<workbook/>',
        overrideCompressedSize: 100,
        overrideUncompressedSize: 60 * 1024 * 1024,
      },
    ]);
    expect(inspectXlsxZipArchive(hugeDeclared).ok).toBe(false);

    const zipBombRatio = buildStoredZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      {
        name: 'xl/workbook.xml',
        content: '<workbook/>',
        overrideCompressedSize: 100,
        overrideUncompressedSize: 2 * 1024 * 1024,
      },
    ]);
    expect(inspectXlsxZipArchive(zipBombRatio).ok).toBe(false);

    const missingParts = buildStoredZip([{ name: 'hello.txt', content: 'hi' }]);
    expect(inspectXlsxZipArchive(missingParts).ok).toBe(false);
  });
});

describe('Gate 3: Schema inference, identifier normalization & heuristic PII review', () => {
  it('safely normalizes empty, duplicate, case-colliding, Unicode, digit-leading, sqlite_, keyword, and long identifiers', () => {
    const longHeader = 'a'.repeat(90);
    const cols = normalizeColumnHeaders([
      '',
      'Sales Amount',
      'sales amount',
      'Café',
      '2025 Revenue',
      'sqlite_master',
      'select',
      longHeader,
    ]);
    const names = cols.map((c) => c.normalizedName);
    expect(new Set(names).size).toBe(names.length);
    expect(names[0]).toBe('col_1');
    expect(names[1]).toBe('sales_amount');
    expect(names[2]).toBe('sales_amount_2');
    expect(names[3]).toBe('cafe');
    expect(names[4]).toBe('col_2025_revenue');
    expect(names[5].startsWith('sqlite_')).toBe(false);
    expect(names[6]).toBe('select_col');
    expect(names[7].length).toBeLessThanOrEqual(64);
    expect(normalizeTableName('Select.csv')).toBe('select_tbl');
  });

  it('infers INTEGER, REAL, TEXT, preserves leading-zero codes as TEXT, and counts nulls accurately', () => {
    expect(inferColumnType(['1', '2', '', null, '-3'])).toEqual({
      type: 'INTEGER',
      nullCount: 2,
      nonNullCount: 3,
    });
    expect(inferColumnType(['1.5', '2', null])).toEqual({
      type: 'REAL',
      nullCount: 1,
      nonNullCount: 2,
    });
    expect(inferColumnType(['01234', '02138'])).toEqual({
      type: 'TEXT',
      nullCount: 0,
      nonNullCount: 2,
    });
  });

  it('flags obvious PII column headers heuristically without claiming exhaustiveness', () => {
    expect(detectHeuristicSensitiveColumn('Customer Email', 'customer_email').flagged).toBe(true);
    expect(detectHeuristicSensitiveColumn('Salary', 'salary').flagged).toBe(true);
    expect(detectHeuristicSensitiveColumn('SSN', 'ssn').flagged).toBe(true);
    expect(detectHeuristicSensitiveColumn('Product Category', 'product_category').flagged).toBe(
      false
    );
  });
});

describe('Gate 3: datasetService end-to-end with real sql.js + IndexedDB mock', () => {
  it('imports CSV dataset, persists to IndexedDB, enforces Step 7 PII, switches, restores, and deletes cleanly', async () => {
    const SQL = await initSqlJs();
    const idb = createMockIdbFactory();
    const store = new IndexedDbStore({ indexedDBFactory: idb.factory });
    const client = new DbClient(createRealSqlWorkerFactory(SQL));

    const startup = await initializeDatasetLifecycle(client, store);
    expect(startup.activeDatasetId).toBe(DEMO_DATASET_ID);
    expect(startup.datasets.length).toBe(1);

    const parsed = parseCsvText('Employee,Email,Salary,Dept\nAlice,a@example.com,90000,Eng\nBob,b@example.com,85000,Ops');
    const preview = buildDatasetImportPreview({
      fileName: 'team.csv',
      source: 'csv',
      headers: parsed.headers,
      rows: parsed.rows,
    });
    const flagged = new Set(
      preview.columns.filter((c) => c.heuristicSensitive).map((c) => c.normalizedName)
    );
    expect(flagged.has('email')).toBe(true);
    expect(flagged.has('salary')).toBe(true);

    const prepared = buildTableInputAndSemanticProfile(preview, flagged, 'csv_team_1', 'Team');
    const imported = await importAndPersistDataset(client, store, {
      datasetId: 'csv_team_1',
      datasetName: prepared.datasetName,
      source: 'csv',
      fileName: 'team.csv',
      tableInput: prepared.tableInput,
      semanticProfile: prepared.semanticProfile,
    });

    expect(imported.persisted).toBe(true);
    expect(imported.schemaContext.sensitiveColumns).toContain('team.email');
    expect(imported.schemaContext.sensitiveColumns).toContain('team.salary');

    // Step 7 SQL validator blocks sensitive column and allows safe columns
    const blocked = validateSqlStatic('SELECT email FROM team LIMIT 10', imported.schemaContext);
    expect(blocked.valid).toBe(false);
    if (!blocked.valid) {
      expect(blocked.error).toMatch(/sensitive|restricted|protected|email/i);
    }
    const allowed = validateSqlStatic('SELECT employee, dept FROM team LIMIT 10', imported.schemaContext);
    expect(allowed.valid).toBe(true);

    // Simulated reload restores persisted custom dataset
    const reloadedClient = new DbClient(createRealSqlWorkerFactory(SQL));
    const reloaded = await initializeDatasetLifecycle(reloadedClient, store);
    expect(reloaded.activeDatasetId).toBe('csv_team_1');
    expect(reloaded.schemaContext.tables[0]?.name).toBe('team');
    expect(reloaded.schemaContext.sensitiveColumns).toContain('team.email');

    // Switch back to demo
    const backToDemo = await switchActiveDataset(reloadedClient, store, DEMO_DATASET_ID);
    expect(backToDemo.activeDatasetId).toBe(DEMO_DATASET_ID);

    // Switch back to custom
    const backToCustom = await switchActiveDataset(reloadedClient, store, 'csv_team_1');
    expect(backToCustom.activeDatasetId).toBe('csv_team_1');

    // Delete active custom dataset -> returns cleanly to demo
    const deleted = await deleteStoredDataset(reloadedClient, store, 'csv_team_1', 'csv_team_1');
    expect(deleted.switchedToDemo).toBe(true);
    expect(deleted.activeDatasetId).toBe(DEMO_DATASET_ID);
    expect(deleted.datasets.map((d) => d.id)).toEqual([DEMO_DATASET_ID]);
  });

  it('rolls back active worker dataset and rejects when IndexedDB quota write fails', async () => {
    const SQL = await initSqlJs();
    const idb = createMockIdbFactory();
    const store = new IndexedDbStore({ indexedDBFactory: idb.factory });
    const client = new DbClient(createRealSqlWorkerFactory(SQL));
    await initializeDatasetLifecycle(client, store);

    const preview = buildDatasetImportPreview({
      fileName: 'quota.csv',
      source: 'csv',
      headers: ['item', 'qty'],
      rows: [['Widget', '5']],
    });
    const prepared = buildTableInputAndSemanticProfile(preview, new Set(), 'csv_quota_1', 'Quota Test');

    const quotaErr = new Error('QuotaExceededError: storage full');
    quotaErr.name = 'QuotaExceededError';
    idb.failNextPutError = quotaErr;

    await expect(
      importAndPersistDataset(client, store, {
        datasetId: 'csv_quota_1',
        datasetName: prepared.datasetName,
        source: 'csv',
        fileName: 'quota.csv',
        tableInput: prepared.tableInput,
        semanticProfile: prepared.semanticProfile,
      })
    ).rejects.toThrow();

    expect(client.getActiveDatasetId()).toBe(DEMO_DATASET_ID);
    expect(await store.listDatasetRecords()).toEqual([]);
  });

  it('surfaces explicit warning when IndexedDB is unavailable', async () => {
    const SQL = await initSqlJs();
    vi.stubGlobal('indexedDB', undefined);
    try {
      const store = new IndexedDbStore();
      const client = new DbClient(createRealSqlWorkerFactory(SQL));

      const res = await initializeDatasetLifecycle(client, store);
      expect(res.activeDatasetId).toBe(DEMO_DATASET_ID);
      expect(res.storageWarning).toMatch(/IndexedDB is unavailable/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
