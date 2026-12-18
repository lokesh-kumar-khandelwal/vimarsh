/**
 * Strict RFC 4180 Browser CSV Parser (/src/engine/csvImportParser.ts)
 *
 * Zero-dependency CSV parser enforcing centralized row, column, and cell caps.
 * Never logs or echoes raw cell contents inside error messages.
 */

import { DEFAULT_IMPORT_LIMITS, type ImportLimitsConfig } from './importLimits';

export interface ParsedTabularSheet {
  headers: string[];
  rows: string[][];
  warnings: string[];
}

export function parseCsvText(
  rawText: string,
  limits: ImportLimitsConfig = DEFAULT_IMPORT_LIMITS
): ParsedTabularSheet {
  const warnings: string[] = [];
  // Strip optional UTF-8 BOM
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  if (!text.trim()) {
    throw new Error('CSV file contains no readable data.');
  }

  const allRows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let i = 0;
  const n = text.length;

  const pushRow = () => {
    currentRow.push(currentField);
    currentField = '';
    // Skip trailing/completely blank lines only when not inside quotes
    const isCompletelyBlank =
      currentRow.length === 1 && currentRow[0].trim() === '';
    if (!isCompletelyBlank) {
      if (currentRow.length > limits.maxColumns) {
        throw new Error(
          `CSV exceeds maximum allowed column limit of ${limits.maxColumns}.`
        );
      }
      allRows.push(currentRow);
      // allRows[0] is header; data rows start at index 1
      const dataRowCount = allRows.length - 1;
      if (dataRowCount > limits.maxRows) {
        throw new Error(
          `CSV exceeds maximum allowed row limit of ${limits.maxRows.toLocaleString()}.`
        );
      }
    }
    currentRow = [];
  };

  while (i < n) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < n && text[i + 1] === '"') {
          currentField += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      currentField += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (currentField.length === 0) {
        inQuotes = true;
        i += 1;
        continue;
      }
      throw new Error(`Malformed CSV near row ${allRows.length + 1}: unexpected quote character inside unquoted field.`);
    }

    if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
      if (currentRow.length >= limits.maxColumns) {
        throw new Error(
          `CSV exceeds maximum allowed column limit of ${limits.maxColumns}.`
        );
      }
      i += 1;
      continue;
    }

    if (ch === '\r') {
      if (i + 1 < n && text[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      pushRow();
      continue;
    }

    if (ch === '\n') {
      i += 1;
      pushRow();
      continue;
    }

    currentField += ch;
    i += 1;
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: unclosed quoted field at end of file.');
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    pushRow();
  }

  if (allRows.length === 0) {
    throw new Error('CSV file contains no header row.');
  }

  const headers = allRows[0];
  const dataRows = allRows.slice(1);
  const expectedCols = headers.length;
  let jaggedRowCount = 0;

  const normalizedRows = dataRows.map((row) => {
    if (row.length !== expectedCols) {
      jaggedRowCount += 1;
      if (row.length < expectedCols) {
        return [...row, ...Array<string>(expectedCols - row.length).fill('')];
      }
      return row.slice(0, expectedCols);
    }
    return row;
  });

  if (jaggedRowCount > 0) {
    warnings.push(
      `${jaggedRowCount.toLocaleString()} row(s) had a different column count than the header row and were padded or trimmed to ${expectedCols} columns.`
    );
  }

  if (normalizedRows.length * expectedCols > limits.maxCells) {
    throw new Error(
      `CSV cell count (${(normalizedRows.length * expectedCols).toLocaleString()}) exceeds maximum allowed limit of ${limits.maxCells.toLocaleString()}.`
    );
  }

  return {
    headers,
    rows: normalizedRows,
    warnings,
  };
}
