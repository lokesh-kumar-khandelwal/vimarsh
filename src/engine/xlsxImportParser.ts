/**
 * Browser XLSX Import Parser (/src/engine/xlsxImportParser.ts)
 *
 * Uses dynamic import of `read-excel-file/browser` (with `{ worker: true }`)
 * so XLSX parsing code stays out of the initial application bundle and executes
 * extraction off the main thread.
 *
 * Runs `inspectXlsxZipArchive()` BEFORE invoking the parser.
 * Never echoes raw cell values in error messages.
 */

import { DEFAULT_IMPORT_LIMITS, type ImportLimitsConfig } from './importLimits';
import { inspectXlsxZipArchive } from './xlsxZipGuard';

export interface ParsedXlsxSheet {
  name: string;
  headers: string[];
  rows: unknown[][];
  rowCount: number;
  columnCount: number;
  warnings: string[];
}

export interface ParsedXlsxWorkbook {
  sheets: ParsedXlsxSheet[];
  warnings: string[];
}

function formatHeaderCell(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date && !Number.isNaN(cell.getTime())) {
    const y = cell.getUTCFullYear();
    const m = String(cell.getUTCMonth() + 1).padStart(2, '0');
    const d = String(cell.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(cell).trim();
}

/**
 * Validates the ZIP container first, then dynamically imports `read-excel-file/browser`
 * using Web Worker parsing (`worker: true`).
 */
export async function parseXlsxFile(
  file: File | Blob,
  limits: ImportLimitsConfig = DEFAULT_IMPORT_LIMITS
): Promise<ParsedXlsxWorkbook> {
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  const inspection = inspectXlsxZipArchive(bytes, limits);
  if (!inspection.ok) {
    throw new Error(inspection.error);
  }

  // Dynamic import keeps read-excel-file out of the initial Vite entry chunk.
  const { default: readXlsxFile } = await import('read-excel-file/browser');

  let rawSheets: Array<{ sheet: string; data: unknown[][] }>;
  try {
    rawSheets = (await readXlsxFile(arrayBuffer, { worker: true })) as Array<{
      sheet: string;
      data: unknown[][];
    }>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse XLSX workbook: ${msg}`, { cause: err });
  }

  if (!Array.isArray(rawSheets) || rawSheets.length === 0) {
    throw new Error('XLSX workbook contains no readable worksheets.');
  }

  const sheets: ParsedXlsxSheet[] = rawSheets.map((rawSheet) => {
    const sheetWarnings: string[] = [];
    const dataRows = Array.isArray(rawSheet.data) ? rawSheet.data : [];

    // Trim completely empty leading rows only if the entire sheet has data later
    let firstNonEmptyIdx = -1;
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      if (Array.isArray(row) && row.some((c) => c !== null && c !== undefined && String(c).trim() !== '')) {
        firstNonEmptyIdx = i;
        break;
      }
    }

    if (firstNonEmptyIdx < 0) {
      return {
        name: rawSheet.sheet,
        headers: [],
        rows: [],
        rowCount: 0,
        columnCount: 0,
        warnings: ['Worksheet is empty.'],
      };
    }

    if (firstNonEmptyIdx > 0) {
      sheetWarnings.push(`Skipped ${firstNonEmptyIdx} blank row(s) before the header row.`);
    }

    const headerRow = dataRows[firstNonEmptyIdx] ?? [];
    let maxColCount = headerRow.length;
    const bodyRowsRaw = dataRows.slice(firstNonEmptyIdx + 1).filter((r) =>
      Array.isArray(r) && r.some((c) => c !== null && c !== undefined && String(c).trim() !== '')
    );

    for (const r of bodyRowsRaw) {
      if (r.length > maxColCount) {
        maxColCount = r.length;
      }
    }

    if (maxColCount > limits.maxColumns) {
      sheetWarnings.push(
        `Worksheet '${rawSheet.sheet}' has ${maxColCount} columns (exceeds ${limits.maxColumns} column limit).`
      );
    }

    const headers: string[] = [];
    for (let c = 0; c < maxColCount; c++) {
      headers.push(formatHeaderCell(headerRow[c]));
    }

    return {
      name: rawSheet.sheet,
      headers,
      rows: bodyRowsRaw,
      rowCount: bodyRowsRaw.length,
      columnCount: headers.length,
      warnings: sheetWarnings,
    };
  });

  return {
    sheets,
    warnings: inspection.warnings,
  };
}
