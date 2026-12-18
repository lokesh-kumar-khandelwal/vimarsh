/**
 * Trusted Worker SQL Executor (/src/engine/sqlExecutor.ts)
 *
 * Implements Step 9 (Dry Run EXPLAIN QUERY PLAN) and Step 10 (Execute with 1000-row cap)
 * on an sql.js Database instance with optional positional `?` parameter binding via `stmt.bind(params)`.
 *
 * CRITICAL CONTRACT (spec v6.3 + Gate 2):
 * - Both functions accept ONLY the branded type `ValidatedSql`.
 * - Step 9 runs `EXPLAIN QUERY PLAN` only to confirm SQLite accepts the statement and NEVER parses its output.
 * - Step 10 prepares the exact `ValidatedSql` string without editing the SQL text, binds validated positional
 *   parameters if provided, steps at most 1000 rows, always frees the statement in `finally`,
 *   and treats 0 rows as a valid result with `emptyMessage: "No rows matched"`.
 */

import type { Database } from 'sql.js';
import type {
  DryRunResult,
  QueryExecutionResult,
  SqlBindValue,
  SqlCellValue,
  ValidatedSql,
} from '../types';

export const MAX_EXECUTION_ROWS = 1000;

export interface ExecutionOptions {
  requireReadOnly?: boolean;
}

/**
 * Counts positional `?` placeholders outside SQL comments, string literals,
 * and quoted identifiers (defense-in-depth inside the Worker executor).
 */
export function countUnquotedSqlPlaceholders(sql: string): number {
  let count = 0;
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (sql[i] === '*' && i + 1 < n && sql[i + 1] === '/') {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          i++;
          if (i < n && sql[i] === "'") {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          i++;
          if (i < n && sql[i] === '"') {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < n) {
        if (sql[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '[') {
      i++;
      while (i < n) {
        if (sql[i] === ']') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '?') {
      count += 1;
    }
    i++;
  }

  return count;
}

/**
 * Validates bind parameter types and verifies strict placeholder count parity.
 */
export function validateAndNormalizeBindParams(
  sql: string,
  params?: ReadonlyArray<SqlBindValue>
): SqlBindValue[] {
  const placeholderCount = countUnquotedSqlPlaceholders(sql);

  if (params === undefined) {
    if (placeholderCount > 0) {
      throw new Error(
        `SQL contains ${placeholderCount} '?' placeholder(s), but no bind parameters were supplied.`
      );
    }
    return [];
  }

  if (!Array.isArray(params)) {
    throw new Error('SQL bind parameters must be provided as an array.');
  }

  if (placeholderCount !== params.length) {
    throw new Error(
      `Bind parameter count mismatch: SQL contains ${placeholderCount} '?' placeholder(s), but ${params.length} parameter(s) were supplied.`
    );
  }

  const normalized: SqlBindValue[] = [];
  for (let idx = 0; idx < params.length; idx++) {
    const val: unknown = params[idx];
    if (val === null) {
      normalized.push(null);
    } else if (typeof val === 'string') {
      normalized.push(val);
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error(
          `Bind parameter at index ${idx} must be a finite number (received ${String(val)}).`
        );
      }
      normalized.push(val);
    } else {
      throw new Error(
        `Bind parameter at index ${idx} has unsupported type '${typeof val}'. Only string, finite number, or null are permitted.`
      );
    }
  }

  return normalized;
}

/**
 * Verifies that the active SQLite connection currently enforces `PRAGMA query_only = ON`.
 */
export function assertReadOnlyConnection(db: Database): void {
  const res = db.exec('PRAGMA query_only;');
  const flag = res.length > 0 && res[0].values.length > 0 ? Number(res[0].values[0][0] ?? 0) : 0;
  if (flag !== 1) {
    throw new Error(
      'Read-only safety violation: analytical query refused because PRAGMA query_only is not enabled.'
    );
  }
}

/**
 * Step 9: Dry run EXPLAIN QUERY PLAN on the SQLite database.
 * Confirms SQLite accepts the query (and any bound parameters) without parsing the query plan output.
 */
export function runDryRunOnDb(
  db: Database,
  sql: ValidatedSql,
  params?: ReadonlyArray<SqlBindValue>,
  options: ExecutionOptions = {}
): DryRunResult {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new Error('Dry run requires a non-empty ValidatedSql string.');
  }
  if (options.requireReadOnly) {
    assertReadOnlyConnection(db);
  }

  const boundParams = validateAndNormalizeBindParams(sql, params);
  const t0 = performance.now();
  const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    if (boundParams.length > 0) {
      stmt.bind(boundParams);
    }
    while (stmt.step()) {
      // Intentionally do not read or parse EXPLAIN QUERY PLAN rows.
    }
  } finally {
    stmt.free();
  }

  return {
    ok: true,
    durationMs: Math.max(0.1, Number((performance.now() - t0).toFixed(2))),
  };
}

/**
 * Step 10: Execute a ValidatedSql query on the SQLite database, binding positional parameters
 * via `stmt.bind(params)` when supplied, reading at most 1000 rows while stepping,
 * and never editing the SQL text.
 */
export function runExecuteOnDb(
  db: Database,
  sql: ValidatedSql,
  params?: ReadonlyArray<SqlBindValue>,
  options: ExecutionOptions = {}
): QueryExecutionResult {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new Error('Execute requires a non-empty ValidatedSql string.');
  }
  if (options.requireReadOnly) {
    assertReadOnlyConnection(db);
  }

  const boundParams = validateAndNormalizeBindParams(sql, params);
  const t0 = performance.now();
  const stmt = db.prepare(sql);
  const rows: SqlCellValue[][] = [];
  let columns: string[];
  let truncated = false;

  try {
    if (boundParams.length > 0) {
      stmt.bind(boundParams);
    }
    columns = stmt.getColumnNames();

    while (stmt.step()) {
      if (rows.length < MAX_EXECUTION_ROWS) {
        const rawRow = stmt.get();
        const mappedRow: SqlCellValue[] = rawRow.map((val) => {
          if (val === null || val === undefined) return null;
          if (typeof val === 'number' || typeof val === 'string') return val;
          return String(val);
        });
        rows.push(mappedRow);
      } else {
        // 1001st row reached: cap at 1000 rows without reading further
        truncated = true;
        break;
      }
    }
  } finally {
    stmt.free();
  }

  const isEmpty = rows.length === 0;

  return {
    columns,
    rows,
    rowCount: rows.length,
    truncated,
    isEmpty,
    emptyMessage: isEmpty ? 'No rows matched' : null,
    executionTimeMs: Math.max(0.1, Number((performance.now() - t0).toFixed(2))),
  };
}
