/**
 * Centralized Dataset Ingestion Limits (/src/engine/importLimits.ts)
 *
 * Single source of truth for CSV and XLSX upload validation thresholds.
 * Note: For XLSX files, `xlsxMaxDeclaredUncompressedBytes` validates the ZIP
 * central-directory declared size metadata before parsing. Because
 * `read-excel-file/browser` does not expose a hard streaming decompressed-byte
 * abort hook, declared sizes are treated as a pre-parse heuristic guard rather
 * than a cryptographic guarantee against crafted archives.
 */

export interface ImportLimitsConfig {
  fileWarnBytes: number;
  fileMaxBytes: number;
  maxRows: number;
  maxColumns: number;
  maxCells: number;
  maxPreviewRows: number;
  maxIdentifierLength: number;
  xlsxMaxDeclaredUncompressedBytes: number;
  xlsxMaxSingleEntryBytes: number;
  xlsxMaxArchiveEntries: number;
  xlsxMaxExpansionRatio: number;
  xlsxRatioCheckMinBytes: number;
}

export const DEFAULT_IMPORT_LIMITS: Readonly<ImportLimitsConfig> = {
  fileWarnBytes: 5 * 1024 * 1024, // 5 MB warning threshold
  fileMaxBytes: 15 * 1024 * 1024, // 15 MB hard raw-file limit
  maxRows: 100_000,
  maxColumns: 100,
  maxCells: 1_500_000,
  maxPreviewRows: 20,
  maxIdentifierLength: 64,
  xlsxMaxDeclaredUncompressedBytes: 50 * 1024 * 1024, // 50 MB declared central-directory threshold
  xlsxMaxSingleEntryBytes: 50 * 1024 * 1024,
  xlsxMaxArchiveEntries: 256,
  xlsxMaxExpansionRatio: 100,
  xlsxRatioCheckMinBytes: 1 * 1024 * 1024, // Only flag ratio for entries > 1 MB uncompressed
};

export type SupportedUploadFormat = 'csv' | 'xlsx';

export interface FileValidationResult {
  ok: boolean;
  format?: SupportedUploadFormat;
  warnings: string[];
  error?: string;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateUploadFile(
  file: { name: string; size: number },
  limits: ImportLimitsConfig = DEFAULT_IMPORT_LIMITS
): FileValidationResult {
  const warnings: string[] = [];
  const rawName = (file.name ?? '').trim();
  if (!rawName) {
    return { ok: false, warnings, error: 'Selected file has no filename.' };
  }

  const lower = rawName.toLowerCase();
  let format: SupportedUploadFormat | undefined;
  if (lower.endsWith('.csv')) {
    format = 'csv';
  } else if (lower.endsWith('.xlsx')) {
    format = 'xlsx';
  } else if (lower.endsWith('.xls')) {
    return {
      ok: false,
      warnings,
      error: 'Legacy binary Excel (.xls) files are not supported. Save the file as .xlsx or .csv and retry.',
    };
  } else {
    return {
      ok: false,
      warnings,
      error: 'Unsupported file type. Upload a .csv or .xlsx file.',
    };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, format, warnings, error: 'Selected file is empty (0 bytes).' };
  }

  if (file.size > limits.fileMaxBytes) {
    return {
      ok: false,
      format,
      warnings,
      error: `File size (${formatByteSize(file.size)}) exceeds the maximum allowed limit of ${formatByteSize(limits.fileMaxBytes)}.`,
    };
  }

  if (file.size > limits.fileWarnBytes) {
    warnings.push(
      `Large file (${formatByteSize(file.size)}). Parsing and local persistence may take longer and use additional browser memory.`
    );
  }

  return { ok: true, format, warnings };
}
