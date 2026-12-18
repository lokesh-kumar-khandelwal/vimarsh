import initSqlJs from 'sql.js';
import { describe, expect, it } from 'vitest';
import { DEMO_DATASET_ID } from '../engine/context';
import {
  buildDemoDatasetRecord,
  importDatasetTablesIntoNewDb,
  loadDatasetSnapshotIntoNewDb,
  lockDatabaseReadOnly,
  queryPragmaFlag,
  validateDatasetTableInputs,
} from '../engine/datasetEngine';
import { DbClient } from '../engine/dbClient';
import {
  IndexedDbError,
  IndexedDbStore,
  STORE_DASHBOARDS,
  STORE_DATASETS,
  STORE_META,
  STORE_SNAPSHOTS,
} from '../engine/indexedDbStore';
import { loadSchemaContextFromDb } from '../engine/schemaLoader';
import { createAndSeedDatabase } from '../engine/seedDatabase';
import {
  countUnquotedSqlPlaceholders,
  runDryRunOnDb,
  runExecuteOnDb,
} from '../engine/sqlExecutor';
import {
  countSqlPlaceholders,
  validateSqlBindParams,
  validateSqlStatic,
  validateSqlStaticWithParams,
} from '../engine/sqlValidator';
import type {
  DatasetRecord,
  DatasetTableInput,
  SavedDashboardRecord,
  SemanticProfile,
  ValidatedSql,
  WorkerRequest,
  WorkerResponse,
} from '../types';

interface MockIndexDef {
  name: string;
  keyPath: string;
}

interface MockStoreData {
  keyPath: string;
  records: Map<string, unknown>;
  indexes: MockIndexDef[];
}

interface MockIdbControl {
  factory: IDBFactory;
  delayComplete: boolean;
  pendingCompletes: Array<() => void>;
  abortNextWrite: boolean;
  failNextWriteError: Error | null;
  flushCompletes: () => void;
}

function createMockIdbFactory(): MockIdbControl {
  const storeDefs = new Map<string, MockStoreData>();
  const control: MockIdbControl = {
    factory: undefined as unknown as IDBFactory,
    delayComplete: false,
    pendingCompletes: [],
    abortNextWrite: false,
    failNextWriteError: null,
    flushCompletes() {
      const list = control.pendingCompletes.splice(0, control.pendingCompletes.length);
      for (const fn of list) fn();
    },
  };

  function makeRequest<T>(executor: () => T, onDone?: () => void): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;

    queueMicrotask(() => {
      try {
        (req as unknown as { result: T }).result = executor();
        req.onsuccess?.call(req, new Event('success'));
        onDone?.();
      } catch (err) {
        (req as unknown as { error: DOMException }).error = err as DOMException;
        req.onerror?.call(req, new Event('error'));
        onDone?.();
      }
    });
    return req;
  }

  function makeObjectStore(def: MockStoreData, txObj: IDBTransaction): IDBObjectStore {
    const recordError = (err: Error) => {
      (txObj as unknown as { error: DOMException }).error = err as DOMException;
    };

    const storeApi = {
      put(value: Record<string, unknown>) {
        return makeRequest(() => {
          if (control.failNextWriteError) {
            const err = control.failNextWriteError;
            control.failNextWriteError = null;
            recordError(err);
            throw err;
          }
          const key = String(value[def.keyPath]);
          def.records.set(key, structuredClone(value));
          return key as IDBValidKey;
        });
      },
      get(key: IDBValidKey) {
        return makeRequest(() => {
          const raw = def.records.get(String(key));
          return raw !== undefined ? structuredClone(raw) : undefined;
        });
      },
      getAll() {
        return makeRequest(() =>
          Array.from(def.records.values()).map((v) => structuredClone(v))
        );
      },
      delete(key: IDBValidKey) {
        return makeRequest(() => {
          def.records.delete(String(key));
          return undefined;
        });
      },
      clear() {
        return makeRequest(() => {
          def.records.clear();
          return undefined;
        });
      },
      createIndex(name: string, keyPath: string) {
        def.indexes.push({ name, keyPath });
        return {} as IDBIndex;
      },
      index(name: string) {
        const idx = def.indexes.find((i) => i.name === name);
        return {
          getAll(query: IDBValidKey) {
            return makeRequest(() => {
              if (!idx) return [];
              const target = String(query);
              return Array.from(def.records.values())
                .filter((v) => {
                  const rec = v as Record<string, unknown>;
                  return String(rec[idx.keyPath]) === target;
                })
                .map((v) => structuredClone(v));
            });
          },
        } as unknown as IDBIndex;
      },
    };
    return storeApi as unknown as IDBObjectStore;
  }

  const dbApi = {
    objectStoreNames: {
      contains(name: string) {
        return storeDefs.has(name);
      },
    },
    createObjectStore(name: string, options?: IDBObjectStoreParameters) {
      const def: MockStoreData = {
        keyPath: String(options?.keyPath ?? 'id'),
        records: new Map(),
        indexes: [],
      };
      storeDefs.set(name, def);
      return makeObjectStore(def, {} as IDBTransaction);
    },
    close() {
      // no-op
    },
    transaction(storeNames: string | string[], mode: IDBTransactionMode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const snapshotBackup =
        mode === 'readwrite'
          ? new Map(
              names.map((n) => [
                n,
                new Map(
                  Array.from(storeDefs.get(n)?.records.entries() ?? []).map(([k, v]) => [
                    k,
                    structuredClone(v),
                  ])
                ),
              ])
            )
          : null;

      let aborted = false;
      const txObj = {
        error: null as DOMException | null,
        oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        abort() {
          aborted = true;
          if (snapshotBackup) {
            for (const [n, map] of snapshotBackup.entries()) {
              const target = storeDefs.get(n);
              if (target) target.records = map;
            }
          }
          queueMicrotask(() => {
            txObj.onabort?.call(txObj as unknown as IDBTransaction, new Event('abort'));
          });
        },
        objectStore(name: string) {
          const def = storeDefs.get(name);
          if (!def) {
            throw new Error(`Object store '${name}' not found.`);
          }
          return makeObjectStore(def, txObj as unknown as IDBTransaction);
        },
      };

      if (mode === 'readwrite') {
        const finalize = () => {
          if (aborted) return;
          if (control.abortNextWrite) {
            control.abortNextWrite = false;
            txObj.abort();
            return;
          }
          if (txObj.error) {
            if (snapshotBackup) {
              for (const [n, map] of snapshotBackup.entries()) {
                const target = storeDefs.get(n);
                if (target) target.records = map;
              }
            }
            txObj.onerror?.call(txObj as unknown as IDBTransaction, new Event('error'));
            return;
          }
          txObj.oncomplete?.call(txObj as unknown as IDBTransaction, new Event('complete'));
        };

        queueMicrotask(() => {
          queueMicrotask(() => {
            if (control.delayComplete) {
              control.pendingCompletes.push(finalize);
            } else {
              finalize();
            }
          });
        });
      }

      return txObj as unknown as IDBTransaction;
    },
  };

  control.factory = {
    open() {
      const openReq = {
        result: dbApi as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => unknown) | null,
        onsuccess: null as ((ev: Event) => unknown) | null,
        onerror: null as ((ev: Event) => unknown) | null,
        onblocked: null as ((ev: Event) => unknown) | null,
      } as unknown as IDBOpenDBRequest;

      queueMicrotask(() => {
        if (storeDefs.size === 0) {
          openReq.onupgradeneeded?.(new Event('upgradeneeded') as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.(new Event('success'));
      });
      return openReq;
    },
  } as unknown as IDBFactory;

  return control;
}

const HR_TABLES: DatasetTableInput[] = [
  {
    name: 'departments',
    columns: [
      { name: 'dept_id', type: 'INTEGER', isPrimaryKey: true },
      { name: 'dept_name', type: 'TEXT', notNull: true },
      { name: 'region', type: 'TEXT', notNull: true },
    ],
    rows: [
      [1, 'Engineering', 'North'],
      [2, 'Finance', 'West'],
      [3, 'Sales', 'East'],
    ],
  },
  {
    name: 'employees',
    columns: [
      { name: 'emp_id', type: 'INTEGER', isPrimaryKey: true },
      { name: 'full_name', type: 'TEXT', notNull: true },
      { name: 'dept_id', type: 'INTEGER', notNull: true },
      { name: 'salary', type: 'REAL', notNull: true },
      { name: 'ssn', type: 'TEXT' },
      { name: 'hire_year', type: 'INTEGER', notNull: true },
    ],
    rows: [
      [101, 'Asha Nair', 1, 145000, '111-11-1111', 2022],
      [102, 'Rohan Verma', 1, 132000, '222-22-2222', 2023],
      [103, 'Meera Joshi', 2, 118000, '333-33-3333', 2021],
      [104, 'Kabir Shah', 3, 98000, '444-44-4444', 2024],
    ],
  },
];

const HR_PROFILE: SemanticProfile = {
  datasetId: 'hr_dataset_1',
  tableDescriptions: {
    departments: 'Company departments by region.',
    employees: 'Employee directory and hire metadata.',
  },
  columnDescriptions: {
    'employees.salary': 'Restricted compensation figure.',
    'employees.ssn': 'Restricted government identifier.',
  },
  displayNames: {
    'employees.full_name': 'Employee Name',
  },
  enumValues: {
    'departments.region': ['North', 'West', 'East'],
  },
  freeFormColumns: ['employees.full_name'],
  sensitiveColumns: ['employees.salary', 'employees.ssn'],
  sensitiveColumnMetadata: [
    { table: 'employees', column: 'salary', reason: 'Compensation PII' },
    { table: 'employees', column: 'ssn', reason: 'Government ID PII' },
  ],
  joinHints: [
    {
      leftTable: 'employees',
      leftColumn: 'dept_id',
      rightTable: 'departments',
      rightColumn: 'dept_id',
      expression: 'employees.dept_id = departments.dept_id',
      description: 'Link employee to department.',
    },
  ],
  glossary: [
    {
      term: 'headcount',
      category: 'metric',
      definition: 'Total count of employees.',
      formulaOrRule: 'COUNT(employees.emp_id)',
    },
  ],
  updatedAt: '2026-12-18T00:00:00.000Z',
};

describe('Gate 2 — Dynamic Dataset Engine, IndexedDB Store, Step 7 Sensitivity, and Bound SQL', () => {
  it('isolates custom SchemaContext/SemanticProfile without leaking demo e-commerce metadata', async () => {
    const SQL = await initSqlJs();
    const { db, schemaContext, datasetId } = importDatasetTablesIntoNewDb(
      SQL,
      'hr_dataset_1',
      HR_TABLES,
      HR_PROFILE
    );

    try {
      expect(datasetId).toBe('hr_dataset_1');
      expect(schemaContext.datasetId).toBe('hr_dataset_1');
      expect(schemaContext.pragmaQueryOnly).toBe(true);
      expect(schemaContext.tables.map((t) => t.name)).toEqual(['departments', 'employees']);
      expect(schemaContext.sensitiveColumns).toEqual(['employees.salary', 'employees.ssn']);
      expect(schemaContext.sensitiveColumns).not.toContain('customers.email');
      expect(schemaContext.glossary.map((g) => g.term)).toEqual(['headcount']);
      expect(Object.keys(schemaContext.enumValues)).toEqual(['departments.region']);
      expect(schemaContext.displayNames?.['employees.full_name']).toBe('Employee Name');

      const empTable = schemaContext.tables.find((t) => t.name === 'employees');
      expect(empTable?.columns.find((c) => c.name === 'salary')?.isSensitive).toBe(true);
      expect(empTable?.columns.find((c) => c.name === 'ssn')?.isSensitive).toBe(true);
      expect(empTable?.columns.find((c) => c.name === 'full_name')?.isSensitive).toBe(false);
      expect(empTable?.columns.find((c) => c.name === 'full_name')?.displayName).toBe(
        'Employee Name'
      );
    } finally {
      db.close();
    }
  });

  it('preserves the built-in demo_ecommerce dataset and demo catalog descriptor unchanged', async () => {
    const SQL = await initSqlJs();
    const { db, initPayload } = createAndSeedDatabase(
      SQL,
      new Date(2026, 9, 28, 12, 0, 0),
      'node-local'
    );

    try {
      const schema = loadSchemaContextFromDb(db);
      expect(schema.datasetId).toBe(DEMO_DATASET_ID);
      expect(schema.sensitiveColumns).toEqual(['customers.email']);
      expect(initPayload.seedReport.allPassed).toBe(true);

      const record = buildDemoDatasetRecord(schema);
      expect(record.id).toBe(DEMO_DATASET_ID);
      expect(record.source).toBe('demo');
      expect(record.tableCount).toBe(5);
      expect(record.rowCount).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('enforces generalized Step 7 sensitive-column blocking on custom dataset across clauses and aliases', async () => {
    const SQL = await initSqlJs();
    const { db, schemaContext } = importDatasetTablesIntoNewDb(
      SQL,
      'hr_dataset_1',
      HR_TABLES,
      HR_PROFILE
    );

    try {
      const blockedQueries = [
        'SELECT emp_id, salary FROM employees LIMIT 10',
        'SELECT emp_id, full_name FROM employees WHERE salary > 100000 LIMIT 10',
        'SELECT e.emp_id, e.salary FROM employees e LIMIT 10',
        'SELECT emp_id, full_name FROM employees GROUP BY salary LIMIT 10',
        'SELECT emp_id, full_name FROM employees ORDER BY ssn LIMIT 10',
        'SELECT full_name AS salary FROM employees LIMIT 10',
        'SELECT "EMPLOYEES"."SALARY" FROM employees LIMIT 10',
        'WITH cte AS (SELECT emp_id, ssn FROM employees) SELECT emp_id FROM cte LIMIT 10',
        'SELECT dept_name FROM departments WHERE dept_id IN (SELECT dept_id FROM employees WHERE salary > 120000) LIMIT 10',
      ];

      for (const sql of blockedQueries) {
        const res = validateSqlStatic(sql, schemaContext);
        expect(res.valid, `Expected Step 7 rejection for: ${sql}`).toBe(false);
        if (!res.valid) {
          expect(res.failedStep, `Expected failedStep=7 for: ${sql}`).toBe(7);
          expect(res.error.toLowerCase()).toContain('sensitive column');
        }
      }

      const safeSql =
        'SELECT d.dept_name, COUNT(e.emp_id) AS headcount FROM departments d JOIN employees e ON e.dept_id = d.dept_id GROUP BY d.dept_name ORDER BY headcount DESC LIMIT 10';
      const safeRes = validateSqlStatic(safeSql, schemaContext);
      expect(safeRes.valid, safeRes.valid ? '' : safeRes.error).toBe(true);
      if (safeRes.valid) {
        const exec = runExecuteOnDb(db, safeRes.validatedSql, [], { requireReadOnly: true });
        expect(exec.rowCount).toBe(3);
      }
    } finally {
      db.close();
    }
  });

  it('does not falsely block non-sensitive columns named email in custom datasets without email marked sensitive', async () => {
    const SQL = await initSqlJs();
    const { db, schemaContext } = importDatasetTablesIntoNewDb(SQL, 'support_dir', [
      {
        name: 'contacts',
        columns: [
          { name: 'id', type: 'INTEGER', isPrimaryKey: true },
          { name: 'team_name', type: 'TEXT' },
          { name: 'email', type: 'TEXT' },
        ],
        rows: [[1, 'Support', 'support@example.org']],
      },
    ]);

    try {
      const res = validateSqlStatic(
        'SELECT team_name, email FROM contacts LIMIT 10',
        schemaContext
      );
      expect(res.valid, res.valid ? '' : res.error).toBe(true);
      if (res.valid) {
        const exec = runExecuteOnDb(db, res.validatedSql, undefined, { requireReadOnly: true });
        expect(exec.rows).toEqual([['Support', 'support@example.org']]);
      }
    } finally {
      db.close();
    }
  });

  it('executes parameterized queries with stmt.bind() and blocks SQL injection and invalid bind params', async () => {
    const SQL = await initSqlJs();
    const { db, schemaContext } = importDatasetTablesIntoNewDb(
      SQL,
      'hr_dataset_1',
      HR_TABLES,
      HR_PROFILE
    );

    try {
      const sqlEq = 'SELECT emp_id, full_name FROM employees WHERE full_name = ? LIMIT 10';
      const valEq = validateSqlStaticWithParams(sqlEq, schemaContext, ['Asha Nair']);
      expect(valEq.valid, valEq.valid ? '' : valEq.error).toBe(true);
      if (valEq.valid) {
        expect(valEq.placeholderCount).toBe(1);
        const dry = runDryRunOnDb(db, valEq.validatedSql, valEq.boundParams, {
          requireReadOnly: true,
        });
        expect(dry.ok).toBe(true);
        const exec = runExecuteOnDb(db, valEq.validatedSql, valEq.boundParams, {
          requireReadOnly: true,
        });
        expect(exec.rows).toEqual([[101, 'Asha Nair']]);
      }

      const sqlRange =
        'SELECT emp_id, full_name FROM employees WHERE dept_id IN (?, ?) AND hire_year >= ? AND hire_year <= ? ORDER BY emp_id ASC LIMIT 10';
      const valRange = validateSqlStaticWithParams(sqlRange, schemaContext, [1, 2, 2022, 2023]);
      expect(valRange.valid, valRange.valid ? '' : valRange.error).toBe(true);
      if (valRange.valid) {
        const exec = runExecuteOnDb(db, valRange.validatedSql, valRange.boundParams, {
          requireReadOnly: true,
        });
        expect(exec.rows).toEqual([
          [101, 'Asha Nair'],
          [102, 'Rohan Verma'],
        ]);
      }

      // Injection payload treated strictly as a literal string
      const injectionPayload = "Asha Nair' OR '1'='1; DROP TABLE employees; --";
      const valInj = validateSqlStaticWithParams(sqlEq, schemaContext, [injectionPayload]);
      expect(valInj.valid).toBe(true);
      if (valInj.valid) {
        const exec = runExecuteOnDb(db, valInj.validatedSql, valInj.boundParams, {
          requireReadOnly: true,
        });
        expect(exec.isEmpty).toBe(true);
        expect(exec.rowCount).toBe(0);
      }

      // Verify employees table still has all 4 rows intact
      const countCheck = validateSqlStatic('SELECT COUNT(*) AS cnt FROM employees LIMIT 1', schemaContext);
      expect(countCheck.valid).toBe(true);
      if (countCheck.valid) {
        const exec = runExecuteOnDb(db, countCheck.validatedSql);
        expect(exec.rows).toEqual([[4]]);
      }

      // '?' inside string literal or comment must NOT be counted as placeholder
      const literalQuestion = "SELECT full_name FROM employees WHERE full_name <> 'who? -- ?' LIMIT 10 /* ? */";
      expect(countSqlPlaceholders(literalQuestion)).toBe(0);
      expect(countUnquotedSqlPlaceholders(literalQuestion)).toBe(0);

      // Mismatched count & invalid param types rejected
      expect(validateSqlBindParams(sqlEq, []).ok).toBe(false);
      expect(validateSqlBindParams(sqlEq, ['a', 'b']).ok).toBe(false);
      expect(validateSqlBindParams(sqlEq, [Number.NaN]).ok).toBe(false);
      expect(validateSqlBindParams(sqlEq, [Number.POSITIVE_INFINITY]).ok).toBe(false);
      expect(
        validateSqlBindParams(sqlEq, [true as unknown as string]).ok
      ).toBe(false);
      expect(
        validateSqlBindParams(sqlEq, [undefined as unknown as string]).ok
      ).toBe(false);
      expect(
        validateSqlBindParams(sqlEq, [{ bad: 1 } as unknown as string]).ok
      ).toBe(false);

      expect(() =>
        runExecuteOnDb(db, sqlEq as ValidatedSql, ['a', 'b'], { requireReadOnly: true })
      ).toThrow(/mismatch/i);
      expect(() =>
        runExecuteOnDb(db, sqlEq as ValidatedSql, undefined, { requireReadOnly: true })
      ).toThrow(/no bind parameters/i);
    } finally {
      db.close();
    }
  });

  it('enforces PRAGMA query_only = ON after import/snapshot load and rejects invalid setup payloads', async () => {
    const SQL = await initSqlJs();
    const { db, schemaContext } = importDatasetTablesIntoNewDb(
      SQL,
      'hr_dataset_1',
      HR_TABLES,
      HR_PROFILE
    );

    try {
      expect(queryPragmaFlag(db, 'query_only')).toBe(1);
      expect(() => db.run("INSERT INTO departments VALUES (9, 'Rogue', 'South');")).toThrow(
        /readonly/i
      );
      expect(() => db.run('DROP TABLE employees;')).toThrow(/readonly/i);

      // Snapshot round-trip preserves rows and stays read-only
      const snapshot = db.export();
      const restored = loadDatasetSnapshotIntoNewDb(
        SQL,
        'hr_dataset_1',
        snapshot,
        HR_PROFILE
      );
      try {
        expect(queryPragmaFlag(restored.db, 'query_only')).toBe(1);
        expect(restored.schemaContext.tables.map((t) => t.name)).toEqual(
          schemaContext.tables.map((t) => t.name)
        );
        expect(restored.schemaContext.tables[1].rowCount).toBe(4);
        expect(() => restored.db.run('DELETE FROM departments;')).toThrow(/readonly/i);
      } finally {
        restored.db.close();
      }
    } finally {
      db.close();
    }

    // Refuse execution when requireReadOnly is set on unlocked DB
    const unlockedDb = new SQL.Database();
    try {
      unlockedDb.run('CREATE TABLE t (id INTEGER);');
      expect(() =>
        runExecuteOnDb(
          unlockedDb,
          'SELECT id FROM t LIMIT 1' as ValidatedSql,
          undefined,
          { requireReadOnly: true }
        )
      ).toThrow(/query_only/i);
      lockDatabaseReadOnly(unlockedDb);
      expect(
        runExecuteOnDb(
          unlockedDb,
          'SELECT id FROM t LIMIT 1' as ValidatedSql,
          undefined,
          { requireReadOnly: true }
        ).isEmpty
      ).toBe(true);
    } finally {
      unlockedDb.close();
    }

    // Reject reserved sqlite_ identifiers, duplicate columns, bad types, non-finite values
    expect(() =>
      validateDatasetTableInputs([
        {
          name: 'sqlite_evil',
          columns: [{ name: 'id', type: 'INTEGER' }],
          rows: [],
        },
      ])
    ).toThrow(/sqlite_/i);
    expect(() =>
      validateDatasetTableInputs([
        {
          name: 'dup_cols',
          columns: [
            { name: 'id', type: 'INTEGER' },
            { name: 'ID', type: 'TEXT' },
          ],
          rows: [],
        },
      ])
    ).toThrow(/duplicate column/i);
    expect(() =>
      validateDatasetTableInputs([
        {
          name: 'bad_type',
          columns: [{ name: 'id', type: 'VARCHAR; DROP TABLE x' as 'TEXT' }],
          rows: [],
        },
      ])
    ).toThrow(/unsupported column type/i);
    expect(() =>
      importDatasetTablesIntoNewDb(SQL, 'bad_row', [
        {
          name: 'items',
          columns: [{ name: 'id', type: 'INTEGER', isPrimaryKey: true }],
          rows: [[1], [1]],
        },
      ])
    ).toThrow();
    expect(() =>
      loadDatasetSnapshotIntoNewDb(SQL, 'corrupt', new Uint8Array([1, 2, 3, 4]))
    ).toThrow();
  });

  it('verifies IndexedDbStore waits for transaction oncomplete and explicitly surfaces errors', async () => {
    const unavailableStore = new IndexedDbStore({
      indexedDBFactory: undefined,
      dbName: 'test_missing',
    });
    // Force unavailable check via a store whose global indexedDB is undefined
    const origIdb = globalThis.indexedDB;
    Object.defineProperty(globalThis, 'indexedDB', {
      value: undefined,
      configurable: true,
    });
    try {
      expect(unavailableStore.isAvailable()).toBe(false);
      await expect(unavailableStore.listDatasetRecords()).rejects.toMatchObject({
        name: 'IndexedDbError',
        code: 'UNAVAILABLE',
      });
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: origIdb,
        configurable: true,
      });
    }

    const mock = createMockIdbFactory();
    const store = new IndexedDbStore({
      dbName: 'vimarsh_gate2_test',
      version: 1,
      indexedDBFactory: mock.factory,
    });

    const record: DatasetRecord = {
      id: 'ds_sales',
      name: 'Sales Q4',
      source: 'csv',
      fileName: 'sales.csv',
      rowCount: 2,
      columnCount: 2,
      tableCount: 1,
      schemaMetadata: {
        tables: [
          {
            name: 'sales',
            originalName: 'sales',
            rowCount: 2,
            columns: [
              {
                name: 'id',
                originalName: 'id',
                displayName: 'ID',
                type: 'INTEGER',
                notNull: true,
                isPrimaryKey: true,
                isSensitive: false,
              },
              {
                name: 'amount',
                originalName: 'amount',
                displayName: 'Amount',
                type: 'REAL',
                notNull: true,
                isPrimaryKey: false,
                isSensitive: false,
              },
            ],
          },
        ],
        relationships: [],
      },
      semanticProfile: { ...HR_PROFILE, datasetId: 'ds_sales' },
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    };

    const bytes = new Uint8Array([83, 81, 76, 105, 116, 101]);

    // 1. Verify promise stays pending until tx.oncomplete fires
    mock.delayComplete = true;
    let settled = false;
    const savePromise = store.saveDatasetWithSnapshot(record, bytes).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    mock.flushCompletes();
    await savePromise;
    expect(settled).toBe(true);
    mock.delayComplete = false;

    // 2. Round-trip read
    const loadedRec = await store.loadDatasetRecord('ds_sales');
    expect(loadedRec?.name).toBe('Sales Q4');
    expect(loadedRec?.snapshotByteLength).toBe(bytes.byteLength);
    const loadedSnap = await store.loadDatasetSnapshot('ds_sales');
    expect(Array.from(loadedSnap ?? [])).toEqual(Array.from(bytes));

    // 3. Abort rejects explicitly with TRANSACTION_ABORTED
    mock.abortNextWrite = true;
    await expect(store.setActiveDatasetId('ds_sales')).rejects.toMatchObject({
      code: 'TRANSACTION_ABORTED',
    });

    // 4. QuotaExceededError classified cleanly
    const quotaErr = new Error('Quota exceeded');
    quotaErr.name = 'QuotaExceededError';
    mock.failNextWriteError = quotaErr;
    try {
      await store.setActiveDatasetId('ds_sales');
      expect.fail('Expected IndexedDbError');
    } catch (err) {
      expect(err).toBeInstanceOf(IndexedDbError);
      expect((err as IndexedDbError).code).toBe('QUOTA_EXCEEDED');
    }

    // 5. Active dataset ID & dashboard CRUD + cascading delete
    await store.setActiveDatasetId('ds_sales');
    expect(await store.getActiveDatasetId()).toBe('ds_sales');

    const dash: SavedDashboardRecord = {
      id: 'dash_1',
      datasetId: 'ds_sales',
      name: 'Executive Overview',
      widgets: [],
      filters: [],
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    };
    await store.saveDashboard(dash);
    expect((await store.listDashboards('ds_sales')).map((d) => d.id)).toEqual(['dash_1']);

    await store.deleteDataset('ds_sales');
    expect(await store.loadDatasetRecord('ds_sales')).toBeNull();
    expect(await store.loadDatasetSnapshot('ds_sales')).toBeNull();
    expect(await store.listDashboards('ds_sales')).toEqual([]);

    // Confirm exported store constants match schema
    expect([STORE_DATASETS, STORE_SNAPSHOTS, STORE_DASHBOARDS, STORE_META]).toEqual([
      'datasets',
      'snapshots',
      'dashboards',
      'meta',
    ]);

    await store.clearAllAppData();
    await store.close();
  });

  it('sends Gate 2 dataset import, snapshot load/export, and bound params through DbClient', async () => {
    const received: WorkerRequest[] = [];
    const mockWorker = {
      onmessage: null as ((event: MessageEvent<WorkerResponse>) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      terminate() {
        // no-op
      },
      postMessage(req: WorkerRequest) {
        received.push(req);
        queueMicrotask(() => {
          let data: unknown = {};
          if (req.type === 'IMPORT_DATASET_TABLES') {
            data = {
              datasetId: req.payload?.datasetId,
              mode: 'READ_ONLY',
              schemaContext: {
                dialect: 'SQLite',
                datasetId: req.payload?.datasetId,
                tables: [],
                joinHints: [],
                enumValues: {},
                freeFormColumns: [],
                glossary: [],
                sensitiveColumns: [],
                pragmaQueryOnly: true,
                pragmaForeignKeys: true,
              },
            };
          } else if (req.type === 'DRY_RUN') {
            data = { ok: true, durationMs: 0.5 };
          } else if (req.type === 'EXECUTE') {
            data = {
              columns: ['id'],
              rows: [[1]],
              rowCount: 1,
              truncated: false,
              isEmpty: false,
              emptyMessage: null,
              executionTimeMs: 0.6,
            };
          } else if (req.type === 'EXPORT_SNAPSHOT') {
            data = { datasetId: 'hr_dataset_1', snapshot: new Uint8Array([1, 2, 3]) };
          } else if (req.type === 'LOAD_DATASET_SNAPSHOT') {
            data = {
              datasetId: req.payload?.datasetId,
              mode: 'READ_ONLY',
              schemaContext: {
                dialect: 'SQLite',
                datasetId: req.payload?.datasetId,
                tables: [],
                joinHints: [],
                enumValues: {},
                freeFormColumns: [],
                glossary: [],
                sensitiveColumns: [],
                pragmaQueryOnly: true,
                pragmaForeignKeys: true,
              },
            };
          }

          mockWorker.onmessage?.({
            data: {
              requestId: req.requestId,
              epoch: req.epoch,
              ok: true,
              type: req.type,
              data,
            },
          } as MessageEvent<WorkerResponse>);
        });
      },
    };

    const client = new DbClient(() => mockWorker as unknown as Worker);
    const imported = await client.importDatasetTables('hr_dataset_1', HR_TABLES, HR_PROFILE);
    expect(imported.mode).toBe('READ_ONLY');
    expect(client.getActiveDatasetId()).toBe('hr_dataset_1');

    const dry = await client.dryRun(
      'SELECT emp_id FROM employees WHERE dept_id = ? LIMIT 10' as ValidatedSql,
      5000,
      [1]
    );
    expect(dry.ok).toBe(true);

    const exec = await client.execute(
      'SELECT emp_id FROM employees WHERE dept_id = ? LIMIT 10' as ValidatedSql,
      5000,
      [1]
    );
    expect(exec.rowCount).toBe(1);

    const exported = await client.exportSnapshot();
    expect(Array.from(exported.snapshot)).toEqual([1, 2, 3]);

    const reloaded = await client.loadDatasetSnapshot(
      'hr_dataset_1',
      exported.snapshot,
      HR_PROFILE
    );
    expect(reloaded.mode).toBe('READ_ONLY');

    expect(received.map((r) => r.type)).toEqual([
      'IMPORT_DATASET_TABLES',
      'DRY_RUN',
      'EXECUTE',
      'EXPORT_SNAPSHOT',
      'LOAD_DATASET_SNAPSHOT',
    ]);
    expect(received[1].payload?.params).toEqual([1]);
    expect(received[2].payload?.params).toEqual([1]);
  });
});
