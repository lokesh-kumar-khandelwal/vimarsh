/**
 * Typed Database Client (/src/engine/dbClient.ts)
 *
 * Manages the SQLite Web Worker lifecycle and typed request/response protocol:
 * - Unique request IDs and worker epoch counters
 * - Explicit init state ('uninitialized' | 'initializing' | 'ready' | 'error')
 * - Rejects all pending requests when the worker is terminated
 * - Ignores stale responses from previous epochs or unknown request IDs
 * - Stage 2:
 *   - dryRun(sql: ValidatedSql): runs EXPLAIN QUERY PLAN in Worker (Step 9)
 *   - execute(sql: ValidatedSql): executes query in Worker with 1000-row cap and 5-second timeout (Step 10).
 *     On timeout, terminates the worker, re-creates it with a fresh deterministic seed, and reports "Query timed out".
 */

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
  WorkerRequest,
  WorkerRequestType,
  WorkerResponse,
} from '../types';
import { DEMO_DATASET_ID } from './context';

export type DbClientState = 'uninitialized' | 'initializing' | 'ready' | 'error';

export const WORKER_QUERY_TIMEOUT_MS = 5000;

interface PendingRequest {
  requestId: string;
  epoch: number;
  type: WorkerRequestType;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
}

export type TimeoutRecoveryHandler = (
  datasetId: DatasetId
) => Promise<DatasetLoadSuccessPayload | null>;

const TIMEOUT_SENTINEL = '__VIMARSH_WORKER_TIMEOUT__';

export class DbClient {
  private worker: Worker | null = null;
  private state: DbClientState = 'uninitialized';
  private lastError: string | null = null;
  private recoveryError: string | null = null;
  private epoch = 0;
  private requestCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private lastInitPayload: InitSuccessPayload | null = null;
  private lastNowIsoLocal: string | undefined = undefined;
  private activeDatasetId: DatasetId = DEMO_DATASET_ID;
  private activeSemanticProfile: SemanticProfile | undefined = undefined;
  private timeoutRecoveryHandler: TimeoutRecoveryHandler | null = null;
  private readonly workerFactory?: () => Worker;
  private initPromise: Promise<InitSuccessPayload> | null = null;

  constructor(workerFactory?: () => Worker) {
    this.workerFactory = workerFactory;
  }

  public getState(): DbClientState {
    return this.state;
  }

  public isReady(): boolean {
    return this.state === 'ready';
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public getLastInitPayload(): InitSuccessPayload | null {
    return this.lastInitPayload;
  }

  public getActiveDatasetId(): DatasetId {
    return this.activeDatasetId;
  }

  public getActiveSemanticProfile(): SemanticProfile | undefined {
    return this.activeSemanticProfile;
  }

  public getRecoveryError(): string | null {
    return this.recoveryError;
  }

  public setTimeoutRecoveryHandler(handler: TimeoutRecoveryHandler | null): void {
    this.timeoutRecoveryHandler = handler;
  }

  public getEpoch(): number {
    return this.epoch;
  }

  private spawnWorker(): Worker {
    if (!this.workerFactory && typeof Worker === 'undefined') {
      this.state = 'error';
      this.lastError =
        'Web Workers are not supported in this environment. Query execution is disabled (no main-thread fallback is permitted).';
      throw new Error(this.lastError);
    }

    this.epoch += 1;
    const currentEpoch = this.epoch;

    const worker = this.workerFactory
      ? this.workerFactory()
      : new Worker(new URL('./dbWorker.ts', import.meta.url), {
          type: 'module',
        });

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (!msg || typeof msg.requestId !== 'string') {
        return;
      }

      // Ignore stale responses from an older worker epoch
      if (msg.epoch !== currentEpoch) {
        return;
      }

      const entry = this.pending.get(msg.requestId);
      if (!entry) {
        // Ignore stale or unknown requestId
        return;
      }

      this.pending.delete(msg.requestId);
      if (entry.timeoutId !== undefined) {
        clearTimeout(entry.timeoutId);
      }

      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error));
      }
    };

    worker.onerror = (errEvent: ErrorEvent) => {
      const errMsg =
        errEvent.message || 'Web Worker encountered an unexpected runtime error.';
      if (this.epoch === currentEpoch) {
        this.state = 'error';
        this.lastError = errMsg;
      }
      this.rejectAllPending(new Error(errMsg));
    };

    this.worker = worker;
    return worker;
  }

  private rejectAllPending(reason: Error): void {
    for (const [, entry] of this.pending.entries()) {
      if (entry.timeoutId !== undefined) {
        clearTimeout(entry.timeoutId);
      }
      entry.reject(reason);
    }
    this.pending.clear();
  }

  /**
   * Terminates the current Web Worker and immediately rejects all pending requests.
   */
  public terminate(reasonMessage = 'Worker terminated'): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.epoch += 1;
    this.rejectAllPending(new Error(reasonMessage));
    this.initPromise = null;
    this.state = 'uninitialized';
  }

  private sendRequest<T>(
    type: WorkerRequestType,
    payload?: WorkerRequest['payload'],
    timeoutMs = 15000
  ): Promise<T> {
    if (!this.worker) {
      this.spawnWorker();
    }

    const worker = this.worker!;
    const currentEpoch = this.epoch;
    this.requestCounter += 1;
    const requestId = `req_${currentEpoch}_${this.requestCounter}`;

    return new Promise<T>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          reject(new Error(TIMEOUT_SENTINEL));
        }
      }, timeoutMs);

      this.pending.set(requestId, {
        requestId,
        epoch: currentEpoch,
        type,
        resolve: resolve as (value: unknown) => void,
        reject,
        timeoutId,
      });

      const req: WorkerRequest = {
        requestId,
        epoch: currentEpoch,
        type,
        ...(payload ? { payload } : {}),
      };

      worker.postMessage(req);
    });
  }

  /**
   * Initializes the Worker database, runs the connection setup sequence,
   * seeds deterministic data, validates all seed guarantees, and loads the schema.
   * If an initialization is already actively in flight, reuses that promise to prevent
   * racing worker lifecycles.
   */
  public async init(nowIsoLocal?: string): Promise<InitSuccessPayload> {
    if (this.state === 'initializing' && this.initPromise) {
      return this.initPromise;
    }
    return this.performInit(nowIsoLocal, false);
  }

  /**
   * Resets the database by terminating the existing worker, spawning a fresh worker,
   * and re-running the full connection setup sequence. Always forces a clean restart.
   */
  public async reset(nowIsoLocal?: string): Promise<InitSuccessPayload> {
    return this.performInit(nowIsoLocal ?? this.lastNowIsoLocal, true);
  }

  private async performInit(nowIsoLocal?: string, force = false): Promise<InitSuccessPayload> {
    if (!force && this.state === 'initializing' && this.initPromise) {
      return this.initPromise;
    }

    this.lastNowIsoLocal = nowIsoLocal;

    // Terminate existing worker and reject older pending requests
    this.terminate(force ? 'Resetting database worker' : 'Re-initializing database worker');
    this.state = 'initializing';
    this.lastError = null;

    const attemptEpoch = this.epoch + 1;

    const doInit = async (): Promise<InitSuccessPayload> => {
      try {
        this.spawnWorker();

        const result = await this.sendRequest<InitSuccessPayload>(
          'INIT',
          nowIsoLocal ? { nowIsoLocal } : undefined
        );

        if (this.epoch === attemptEpoch) {
          this.lastInitPayload = result;
          this.activeDatasetId = result.datasetId ?? DEMO_DATASET_ID;
          this.activeSemanticProfile = result.schemaContext.semanticProfile;
          this.recoveryError = null;
          this.state = 'ready';
          this.lastError = null;
        }
        return result;
      } catch (err) {
        if (this.epoch === attemptEpoch) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const userMsg =
            rawMsg === TIMEOUT_SENTINEL
              ? 'Database initialization timed out waiting for SQLite Web Worker (sql.js WASM). Please check your connection or retry.'
              : rawMsg;
          this.state = 'error';
          this.lastError = userMsg;
          throw new Error(userMsg, { cause: err });
        }
        throw err;
      } finally {
        if (this.epoch === attemptEpoch) {
          this.initPromise = null;
        }
      }
    };

    this.initPromise = doInit();
    return this.initPromise;
  }

  /**
   * Retrieves the current SchemaContext from the Worker.
   */
  public async getSchemaContext(): Promise<SchemaContext> {
    if (this.state !== 'ready') {
      throw new Error('Database is not ready. Call init() before getSchemaContext().');
    }
    const schema = await this.sendRequest<SchemaContext>('GET_SCHEMA_CONTEXT');
    if (this.lastInitPayload) {
      this.lastInitPayload = {
        ...this.lastInitPayload,
        schemaContext: schema,
      };
    }
    return schema;
  }

  /**
   * MODE A (authorized setup/import): Imports structured table definitions and rows
   * into a fresh SQLite database inside the Worker, locked to read-only mode.
   */
  public async importDatasetTables(
    datasetId: DatasetId,
    tables: DatasetTableInput[],
    semanticProfile?: SemanticProfile,
    timeoutMs = 30000
  ): Promise<DatasetLoadSuccessPayload> {
    if (!this.worker) {
      this.spawnWorker();
    }
    const result = await this.sendRequest<DatasetLoadSuccessPayload>(
      'IMPORT_DATASET_TABLES',
      {
        datasetId,
        tables,
        ...(semanticProfile ? { semanticProfile } : {}),
      },
      timeoutMs
    );
    this.activeDatasetId = result.datasetId;
    this.activeSemanticProfile = result.schemaContext.semanticProfile ?? semanticProfile;
    this.recoveryError = null;
    this.state = 'ready';
    this.lastError = null;
    if (this.lastInitPayload) {
      this.lastInitPayload = {
        ...this.lastInitPayload,
        datasetId: result.datasetId,
        mode: result.mode,
        schemaContext: result.schemaContext,
      };
    }
    return result;
  }

  /**
   * MODE A (authorized setup/load): Restores a persisted SQLite binary snapshot
   * into a fresh Worker database instance locked to read-only mode.
   */
  public async loadDatasetSnapshot(
    datasetId: DatasetId,
    snapshot: Uint8Array,
    semanticProfile?: SemanticProfile,
    timeoutMs = 30000
  ): Promise<DatasetLoadSuccessPayload> {
    if (!this.worker) {
      this.spawnWorker();
    }
    const result = await this.sendRequest<DatasetLoadSuccessPayload>(
      'LOAD_DATASET_SNAPSHOT',
      {
        datasetId,
        snapshot: snapshot.slice(),
        ...(semanticProfile ? { semanticProfile } : {}),
      },
      timeoutMs
    );
    if (result.mode !== 'READ_ONLY' || result.schemaContext.pragmaQueryOnly !== true) {
      this.state = 'error';
      this.activeDatasetId = '';
      this.activeSemanticProfile = undefined;
      this.lastError = `Dataset '${datasetId}' could not be locked into read-only mode (PRAGMA query_only != 1).`;
      this.recoveryError = this.lastError;
      throw new Error(this.lastError);
    }
    this.activeDatasetId = result.datasetId;
    this.activeSemanticProfile = result.schemaContext.semanticProfile ?? semanticProfile;
    this.recoveryError = null;
    this.state = 'ready';
    this.lastError = null;
    if (this.lastInitPayload) {
      this.lastInitPayload = {
        ...this.lastInitPayload,
        datasetId: result.datasetId,
        mode: result.mode,
        schemaContext: result.schemaContext,
      };
    }
    return result;
  }

  /**
   * MODE B (read-only): Exports the active SQLite database bytes for IndexedDB persistence.
   */
  public async exportSnapshot(timeoutMs = 15000): Promise<SnapshotExportPayload> {
    if (this.state !== 'ready') {
      throw new Error('Database is not ready. Call init() before exportSnapshot().');
    }
    return this.sendRequest<SnapshotExportPayload>('EXPORT_SNAPSHOT', undefined, timeoutMs);
  }

  private async recoverAfterTimeout(cause: unknown): Promise<never> {
    const timedOutDatasetId = this.activeDatasetId || DEMO_DATASET_ID;
    this.terminate('Query timed out');

    if (timedOutDatasetId === DEMO_DATASET_ID) {
      try {
        await this.init(this.lastNowIsoLocal);
      } catch {
        // State is already recorded as 'error' by init()
      }
      throw new Error('Query timed out', { cause });
    }

    // Custom dataset: NEVER silently fall back to demo_ecommerce.
    if (!this.timeoutRecoveryHandler) {
      const msg = `Query timed out. Dataset '${timedOutDatasetId}' could not be restored because no snapshot recovery handler is configured.`;
      this.state = 'error';
      this.activeDatasetId = '';
      this.activeSemanticProfile = undefined;
      this.lastInitPayload = null;
      this.lastError = msg;
      this.recoveryError = msg;
      throw new Error(msg, { cause });
    }

    try {
      const restored = await this.timeoutRecoveryHandler(timedOutDatasetId);
      if (
        !restored ||
        restored.datasetId !== timedOutDatasetId ||
        restored.mode !== 'READ_ONLY' ||
        restored.schemaContext.pragmaQueryOnly !== true
      ) {
        const detail = !restored
          ? 'persisted snapshot was not found'
          : restored.datasetId !== timedOutDatasetId
            ? `restored dataset '${restored.datasetId}' did not match '${timedOutDatasetId}'`
            : 'restored database could not verify PRAGMA query_only = 1';
        throw new Error(detail);
      }
      this.activeDatasetId = restored.datasetId;
      this.activeSemanticProfile = restored.schemaContext.semanticProfile;
      this.state = 'ready';
      this.lastError = null;
      this.recoveryError = null;
    } catch (restoreErr) {
      const reason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      const msg = `Query timed out. Failed to restore dataset '${timedOutDatasetId}': ${reason}. Select a dataset to continue.`;
      this.terminate(msg);
      this.state = 'error';
      this.activeDatasetId = '';
      this.activeSemanticProfile = undefined;
      this.lastInitPayload = null;
      this.lastError = msg;
      this.recoveryError = msg;
      throw new Error(msg, { cause: restoreErr });
    }

    throw new Error('Query timed out', { cause });
  }

  /**
   * Step 9: Runs EXPLAIN QUERY PLAN in the Worker.
   * Accepts ONLY the branded type ValidatedSql.
   * On timeout: terminates worker, restores active dataset (demo OR persisted custom snapshot),
   * and throws "Query timed out" (or an explicit recovery failure without substituting demo).
   */
  public async dryRun(
    sql: ValidatedSql,
    timeoutMs: number = WORKER_QUERY_TIMEOUT_MS,
    params?: ReadonlyArray<SqlBindValue>
  ): Promise<DryRunResult> {
    if (this.state !== 'ready') {
      throw new Error('Database is not ready. Call init() before dryRun().');
    }
    const payload: WorkerRequest['payload'] =
      params !== undefined ? { sql, params: [...params] } : { sql };
    try {
      return await this.sendRequest<DryRunResult>('DRY_RUN', payload, timeoutMs);
    } catch (err) {
      if (err instanceof Error && err.message === TIMEOUT_SENTINEL) {
        return await this.recoverAfterTimeout(err);
      }
      throw err;
    }
  }

  /**
   * Step 10: Executes a ValidatedSql query in the Worker (reading at most 1000 rows while stepping).
   * Accepts ONLY the branded type ValidatedSql.
   * On timeout: terminates worker, restores active dataset (demo OR persisted custom snapshot),
   * and throws "Query timed out" (or an explicit recovery failure without substituting demo).
   */
  public async execute(
    sql: ValidatedSql,
    timeoutMs: number = WORKER_QUERY_TIMEOUT_MS,
    params?: ReadonlyArray<SqlBindValue>
  ): Promise<QueryExecutionResult> {
    if (this.state !== 'ready') {
      throw new Error('Database is not ready. Call init() before execute().');
    }
    const payload: WorkerRequest['payload'] =
      params !== undefined ? { sql, params: [...params] } : { sql };
    try {
      return await this.sendRequest<QueryExecutionResult>('EXECUTE', payload, timeoutMs);
    } catch (err) {
      if (err instanceof Error && err.message === TIMEOUT_SENTINEL) {
        return await this.recoverAfterTimeout(err);
      }
      throw err;
    }
  }
}

export const dbClient = new DbClient();
