/**
 * Schema Inference, Safe Identifier Normalization & Heuristic PII Review
 * (/src/engine/schemaInference.ts)
 *
 * Transforms raw header/row matrices into validated `DatasetTableInput` and
 * isolated `SemanticProfile` objects without exposing raw row values to logs or AI.
 */

import type {
  DatasetId,
  DatasetTableInput,
  SemanticProfile,
  SqlBindValue,
} from '../types';
import { DEFAULT_IMPORT_LIMITS, type ImportLimitsConfig } from './importLimits';

export const SQLITE_RESERVED_KEYWORDS: ReadonlySet<string> = new Set([
  'abort', 'action', 'add', 'after', 'all', 'alter', 'always', 'analyze', 'and',
  'as', 'asc', 'attach', 'autoincrement', 'before', 'begin', 'between', 'by',
  'cascade', 'case', 'cast', 'check', 'collate', 'column', 'commit', 'conflict',
  'constraint', 'create', 'cross', 'current', 'current_date', 'current_time',
  'current_timestamp', 'database', 'default', 'deferrable', 'deferred', 'delete',
  'desc', 'detach', 'distinct', 'do', 'drop', 'each', 'else', 'end', 'escape',
  'except', 'exclude', 'exclusive', 'exists', 'explain', 'fail', 'filter',
  'first', 'following', 'for', 'foreign', 'from', 'full', 'generated', 'glob',
  'group', 'groups', 'having', 'if', 'ignore', 'immediate', 'in', 'index',
  'indexed', 'initially', 'inner', 'insert', 'instead', 'intersect', 'into',
  'is', 'isnull', 'join', 'key', 'last', 'left', 'like', 'limit', 'match',
  'materialized', 'natural', 'no', 'not', 'nothing', 'notnull', 'null', 'nulls',
  'of', 'offset', 'on', 'or', 'order', 'others', 'outer', 'over', 'partition',
  'plan', 'pragma', 'preceding', 'primary', 'query', 'raise', 'range',
  'recursive', 'references', 'regexp', 'reindex', 'release', 'rename', 'replace',
  'restrict', 'returning', 'right', 'rollback', 'row', 'rows', 'savepoint',
  'select', 'set', 'table', 'temp', 'temporary', 'then', 'ties', 'to',
  'transaction', 'trigger', 'unbounded', 'union', 'unique', 'update', 'using',
  'vacuum', 'values', 'view', 'virtual', 'when', 'where', 'window', 'with',
  'without',
]);

interface HeuristicPiiPattern {
  regex: RegExp;
  reason: string;
}

const HEURISTIC_PII_PATTERNS: readonly HeuristicPiiPattern[] = [
  { regex: /\b(e[-_ ]?mail|email_address)\b/i, reason: 'Header resembles an email address column' },
  { regex: /\b(ssn|social[-_ ]?security|tax[-_ ]?id|tin|nin|aadhaar|aadhar|pan[-_ ]?(?:no|num|number|id)?)\b/i, reason: 'Header resembles a government or tax ID' },
  { regex: /\b(passport|driver[-_ ]?licen[sc]e|national[-_ ]?id)\b/i, reason: 'Header resembles an identity document number' },
  { regex: /\b(phone|mobile|cell|telephone|whatsapp|fax|contact[-_ ]?(?:no|num|number))\b/i, reason: 'Header resembles a phone or contact number' },
  { regex: /\b(credit[-_ ]?card|card[-_ ]?(?:no|num|number)|cvv|cvc|iban|swift|routing[-_ ]?(?:no|num|number)|bank[-_ ]?account|account[-_ ]?(?:no|num|number))\b/i, reason: 'Header resembles payment or bank account details' },
  { regex: /\b(password|passwd|pwd|secret|api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|private[-_ ]?key)\b/i, reason: 'Header resembles a credential or secret' },
  { regex: /\b(salary|wage|compensation|payroll|bonus|net[-_ ]?pay|gross[-_ ]?pay|income)\b/i, reason: 'Header resembles personal compensation data' },
  { regex: /\b(dob|date[-_ ]?of[-_ ]?birth|birth[-_ ]?date|birthday)\b/i, reason: 'Header resembles a date of birth' },
  { regex: /\b(home[-_ ]?address|street[-_ ]?address|postal[-_ ]?address|mailing[-_ ]?address|zip[-_ ]?code)\b/i, reason: 'Header resembles a personal mailing address' },
  { regex: /\b(ip[-_ ]?address|ipv4|ipv6|mac[-_ ]?address|device[-_ ]?id)\b/i, reason: 'Header resembles a network or device identifier' },
];

export type InferredColumnType = 'INTEGER' | 'REAL' | 'TEXT';

export interface ColumnImportPlan {
  index: number;
  originalName: string;
  normalizedName: string;
  displayName: string;
  inferredType: InferredColumnType;
  nullCount: number;
  nonNullCount: number;
  heuristicSensitive: boolean;
  sensitiveReason: string | null;
  warnings: string[];
}

export interface DatasetImportPreview {
  datasetName: string;
  tableName: string;
  source: 'csv' | 'xlsx';
  fileName: string;
  sheetName?: string;
  columns: ColumnImportPlan[];
  sampleRows: SqlBindValue[][];
  allRows: SqlBindValue[][];
  rowCount: number;
  columnCount: number;
  totalCells: number;
  warnings: string[];
}

export interface HeuristicPiiDetection {
  flagged: boolean;
  reason: string | null;
}

export function detectHeuristicSensitiveColumn(
  originalName: string,
  normalizedName: string
): HeuristicPiiDetection {
  const candidates = [
    originalName.replace(/[_-]+/g, ' '),
    normalizedName.replace(/[_-]+/g, ' '),
  ];
  for (const candidate of candidates) {
    for (const pattern of HEURISTIC_PII_PATTERNS) {
      if (pattern.regex.test(candidate)) {
        return { flagged: true, reason: pattern.reason };
      }
    }
  }
  return { flagged: false, reason: null };
}

/**
 * Normalizes an arbitrary header/file string into a safe ASCII SQLite identifier
 * (<= maxLength chars, no sqlite_ prefix, no reserved SQL keyword collision, no leading digit).
 */
export function normalizeIdentifierBase(
  raw: string,
  fallbackPrefix: string,
  index: number,
  maxLength = DEFAULT_IMPORT_LIMITS.maxIdentifierLength
): { base: string; warnings: string[] } {
  const warnings: string[] = [];
  const trimmed = String(raw ?? '').trim();

  if (!trimmed) {
    return {
      base: `${fallbackPrefix}_${index + 1}`,
      warnings: [`Empty header at column ${index + 1} renamed to '${fallbackPrefix}_${index + 1}'.`],
    };
  }

  // Transliterate common diacritics where possible, replace non-ASCII/punctuation with underscores
  const decomposed = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

  let cleaned = decomposed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  const hadNonAscii = /[^\x20-\x7e]/.test(trimmed);
  if (!cleaned) {
    cleaned = `${fallbackPrefix}_${index + 1}`;
    warnings.push(
      `Unicode or symbol-only header '${trimmed}' mapped to safe identifier '${cleaned}'.`
    );
  } else if (hadNonAscii) {
    warnings.push(
      `Unicode characters in '${trimmed}' normalized to '${cleaned}'.`
    );
  }

  if (/^[0-9]/.test(cleaned)) {
    cleaned = `${fallbackPrefix}_${cleaned}`;
    warnings.push(`Header starting with a digit ('${trimmed}') prefixed as '${cleaned}'.`);
  }

  if (cleaned.startsWith('sqlite_')) {
    cleaned = `${fallbackPrefix}_${cleaned}`;
    warnings.push(`Reserved 'sqlite_' prefix in '${trimmed}' renamed to '${cleaned}'.`);
  }

  if (SQLITE_RESERVED_KEYWORDS.has(cleaned)) {
    const suffix = fallbackPrefix === 'tbl' ? '_tbl' : '_col';
    cleaned = `${cleaned}${suffix}`;
    warnings.push(`SQL keyword '${trimmed}' renamed to '${cleaned}'.`);
  }

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/_+$/g, '') || `${fallbackPrefix}_${index + 1}`;
    warnings.push(`Long identifier '${trimmed}' truncated to ${cleaned.length} characters.`);
  }

  return { base: cleaned, warnings };
}

export function normalizeTableName(
  rawName: string,
  maxLength = DEFAULT_IMPORT_LIMITS.maxIdentifierLength
): string {
  const withoutExt = rawName.replace(/\.(csv|xlsx)$/i, '');
  const { base } = normalizeIdentifierBase(withoutExt, 'tbl', 0, maxLength);
  return base === 'tbl_1' ? 'dataset_table' : base;
}

export function normalizeColumnHeaders(
  rawHeaders: string[],
  maxLength = DEFAULT_IMPORT_LIMITS.maxIdentifierLength
): Array<{
  index: number;
  originalName: string;
  normalizedName: string;
  displayName: string;
  warnings: string[];
}> {
  const usedNames = new Set<string>();
  return rawHeaders.map((raw, index) => {
    const trimmed = String(raw ?? '').trim();
    const displayName = trimmed || `Column ${index + 1}`;
    const { base, warnings } = normalizeIdentifierBase(trimmed, 'col', index, maxLength);

    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      const suffixStr = `_${suffix}`;
      const truncatedBase = base
        .slice(0, Math.max(1, maxLength - suffixStr.length))
        .replace(/_+$/g, '');
      candidate = `${truncatedBase}${suffixStr}`;
      suffix += 1;
    }

    if (candidate !== base) {
      warnings.push(
        `Duplicate or case-colliding header '${displayName}' disambiguated as '${candidate}'.`
      );
    }

    usedNames.add(candidate.toLowerCase());
    return {
      index,
      originalName: trimmed,
      normalizedName: candidate,
      displayName,
      warnings,
    };
  });
}

const INTEGER_RE = /^[+-]?\d+$/;
const REAL_RE = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/;

function isEmptyCell(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string' && val.trim() === '') return true;
  return false;
}

function formatDateYmd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function coerceCellToRawStringOrScalar(val: unknown): string | number | null {
  if (isEmptyCell(val)) return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'boolean') {
    return val ? 'true' : 'false';
  }
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return formatDateYmd(val);
  }
  if (typeof val === 'string') {
    return val;
  }
  return String(val);
}

export function inferColumnType(values: unknown[]): {
  type: InferredColumnType;
  nullCount: number;
  nonNullCount: number;
} {
  let nullCount = 0;
  let nonNullCount = 0;
  let canBeInteger = true;
  let canBeReal = true;

  for (const raw of values) {
    if (isEmptyCell(raw)) {
      nullCount += 1;
      continue;
    }

    nonNullCount += 1;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) {
        canBeInteger = false;
        canBeReal = false;
      } else if (!Number.isSafeInteger(raw)) {
        canBeInteger = false;
      }
      continue;
    }

    if (typeof raw === 'boolean' || raw instanceof Date) {
      canBeInteger = false;
      canBeReal = false;
      continue;
    }

    const str = String(raw).trim();
    if (INTEGER_RE.test(str)) {
      const parsed = Number(str);
      if (!Number.isSafeInteger(parsed)) {
        canBeInteger = false;
        if (!Number.isFinite(parsed)) {
          canBeReal = false;
        }
      }
      // Preserve leading-zero identifiers like postal codes / ZIP codes ("01234") as TEXT
      if (/^[+-]?0\d+$/.test(str)) {
        canBeInteger = false;
        canBeReal = false;
      }
      continue;
    }

    if (REAL_RE.test(str)) {
      canBeInteger = false;
      const parsed = Number(str);
      if (!Number.isFinite(parsed)) {
        canBeReal = false;
      }
      continue;
    }

    canBeInteger = false;
    canBeReal = false;
  }

  if (nonNullCount === 0) {
    return { type: 'TEXT', nullCount, nonNullCount };
  }
  if (canBeInteger) return { type: 'INTEGER', nullCount, nonNullCount };
  if (canBeReal) return { type: 'REAL', nullCount, nonNullCount };
  return { type: 'TEXT', nullCount, nonNullCount };
}

function convertValueForType(raw: unknown, type: InferredColumnType): SqlBindValue {
  const scalar = coerceCellToRawStringOrScalar(raw);
  if (scalar === null) return null;

  if (type === 'INTEGER') {
    if (typeof scalar === 'number' && Number.isSafeInteger(scalar)) return scalar;
    const n = Number(String(scalar).trim());
    return Number.isSafeInteger(n) ? n : String(scalar);
  }
  if (type === 'REAL') {
    if (typeof scalar === 'number' && Number.isFinite(scalar)) return scalar;
    const n = Number(String(scalar).trim());
    return Number.isFinite(n) ? n : String(scalar);
  }
  return typeof scalar === 'string' ? scalar : String(scalar);
}

/**
 * Validates matrix bounds and produces a full preview + normalized dataset plan.
 */
export function buildDatasetImportPreview(options: {
  fileName: string;
  source: 'csv' | 'xlsx';
  sheetName?: string;
  datasetName?: string;
  headers: string[];
  rows: unknown[][];
  initialWarnings?: string[];
  limits?: ImportLimitsConfig;
}): DatasetImportPreview {
  const limits = options.limits ?? DEFAULT_IMPORT_LIMITS;
  const warnings: string[] = [...(options.initialWarnings ?? [])];

  if (options.headers.length === 0) {
    throw new Error('Uploaded sheet contains no header columns.');
  }
  if (options.headers.length > limits.maxColumns) {
    throw new Error(
      `Column count (${options.headers.length}) exceeds maximum allowed limit of ${limits.maxColumns}.`
    );
  }
  if (options.rows.length > limits.maxRows) {
    throw new Error(
      `Row count (${options.rows.length.toLocaleString()}) exceeds maximum allowed limit of ${limits.maxRows.toLocaleString()}.`
    );
  }

  const totalCells = options.rows.length * options.headers.length;
  if (totalCells > limits.maxCells) {
    throw new Error(
      `Cell count (${totalCells.toLocaleString()}) exceeds maximum allowed limit of ${limits.maxCells.toLocaleString()}.`
    );
  }

  const normalizedHeaders = normalizeColumnHeaders(options.headers, limits.maxIdentifierLength);
  const tableNameSource = options.sheetName
    ? `${options.fileName.replace(/\.(csv|xlsx)$/i, '')}_${options.sheetName}`
    : options.fileName;
  const tableName = normalizeTableName(tableNameSource, limits.maxIdentifierLength);

  const columns: ColumnImportPlan[] = normalizedHeaders.map((hdr) => {
    const colValues = options.rows.map((r) => (hdr.index < r.length ? r[hdr.index] : null));
    const { type, nullCount, nonNullCount } = inferColumnType(colValues);
    const pii = detectHeuristicSensitiveColumn(hdr.originalName, hdr.normalizedName);
    if (hdr.warnings.length > 0) {
      warnings.push(...hdr.warnings);
    }
    return {
      index: hdr.index,
      originalName: hdr.originalName,
      normalizedName: hdr.normalizedName,
      displayName: hdr.displayName,
      inferredType: type,
      nullCount,
      nonNullCount,
      heuristicSensitive: pii.flagged,
      sensitiveReason: pii.reason,
      warnings: hdr.warnings,
    };
  });

  const allRows: SqlBindValue[][] = options.rows.map((row) =>
    columns.map((col) => convertValueForType(col.index < row.length ? row[col.index] : null, col.inferredType))
  );

  const sampleRows = allRows.slice(0, limits.maxPreviewRows);
  const defaultDatasetName =
    options.datasetName?.trim() ||
    (options.sheetName
      ? `${options.fileName.replace(/\.(csv|xlsx)$/i, '')} (${options.sheetName})`
      : options.fileName.replace(/\.(csv|xlsx)$/i, ''));

  return {
    datasetName: defaultDatasetName || tableName,
    tableName,
    source: options.source,
    fileName: options.fileName,
    ...(options.sheetName ? { sheetName: options.sheetName } : {}),
    columns,
    sampleRows,
    allRows,
    rowCount: allRows.length,
    columnCount: columns.length,
    totalCells,
    warnings,
  };
}

/**
 * Converts a reviewed preview + user-confirmed sensitive column flags into the
 * authorized `DatasetTableInput` and isolated `SemanticProfile` expected by Gate 2.
 */
export function buildTableInputAndSemanticProfile(
  preview: DatasetImportPreview,
  sensitiveColumnNames: ReadonlySet<string>,
  datasetId: DatasetId,
  customDatasetName?: string
): {
  datasetName: string;
  tableInput: DatasetTableInput;
  semanticProfile: SemanticProfile;
} {
  const tableInput: DatasetTableInput = {
    name: preview.tableName,
    columns: preview.columns.map((c) => ({
      name: c.normalizedName,
      type: c.inferredType,
      notNull: false,
      isPrimaryKey: false,
    })),
    rows: preview.allRows,
  };

  const displayNames: Record<string, string> = {};
  const columnDescriptions: Record<string, string> = {};
  const sensitiveColumns: string[] = [];
  const sensitiveColumnMetadata: SemanticProfile['sensitiveColumnMetadata'] = [];

  for (const col of preview.columns) {
    const qualified = `${preview.tableName}.${col.normalizedName}`;
    displayNames[qualified] = col.displayName;
    if (sensitiveColumnNames.has(col.normalizedName)) {
      sensitiveColumns.push(qualified);
      sensitiveColumnMetadata.push({
        table: preview.tableName,
        column: col.normalizedName,
        reason: col.sensitiveReason ?? 'Marked sensitive during import review',
      });
      columnDescriptions[qualified] =
        'RESTRICTED SENSITIVE COLUMN: Blocked from analytical queries by Step 7.';
    } else if (col.displayName !== col.normalizedName) {
      columnDescriptions[qualified] = `Imported from '${col.displayName}'.`;
    }
  }

  const semanticProfile: SemanticProfile = {
    datasetId,
    tableDescriptions: {
      [preview.tableName]: `Imported from ${preview.source.toUpperCase()} file '${preview.fileName}'${
        preview.sheetName ? ` (worksheet: ${preview.sheetName})` : ''
      }.`,
    },
    columnDescriptions,
    displayNames,
    enumValues: {},
    freeFormColumns: [],
    sensitiveColumns,
    sensitiveColumnMetadata,
    joinHints: [],
    glossary: [],
    relationships: [],
    updatedAt: new Date().toISOString(),
  };

  return {
    datasetName: customDatasetName?.trim() || preview.datasetName,
    tableInput,
    semanticProfile,
  };
}
