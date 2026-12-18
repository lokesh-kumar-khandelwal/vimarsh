/**
 * XLSX ZIP Central-Directory Security Guard (/src/engine/xlsxZipGuard.ts)
 *
 * Pre-parse structural validator for `.xlsx` (OOXML ZIP) archives.
 * Checks archive signatures, encryption flags, compression methods, path safety,
 * entry counts, declared uncompressed sizes, expansion ratios, and required OOXML parts.
 *
 * IMPORTANT SECURITY LIMITATION:
 * Declared sizes in the ZIP central directory are untrusted metadata and do NOT
 * mathematically prove the actual decompressed output size of a malicious stream.
 * `read-excel-file/browser` does not expose a hard runtime decompressed-byte abort
 * callback during decompression. Treat this guard as a conservative pre-parse
 * rejection layer alongside the 15 MB raw-file limit and row/column/cell caps.
 */

import {
  DEFAULT_IMPORT_LIMITS,
  formatByteSize,
  type ImportLimitsConfig,
} from './importLimits';

const SIG_EOCD = 0x06054b50;
const SIG_CD_HEADER = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;
const EOCD_MIN_LEN = 22;
const EOCD_MAX_COMMENT = 65535;
const CD_HEADER_MIN_LEN = 46;

const ALLOWED_COMPRESSION_METHODS = new Set([0, 8]); // STORE, DEFLATE

export interface XlsxZipInspectionResult {
  ok: true;
  entryCount: number;
  totalCompressedBytes: number;
  totalDeclaredUncompressedBytes: number;
  entries: string[];
  warnings: string[];
}

export interface XlsxZipInspectionFailure {
  ok: false;
  error: string;
}

function isOle2LegacyExcel(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

function isUnsafeEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return true;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(entryName)) return true;
  const segments = entryName.split(/[\\/]/);
  return segments.some((seg) => seg === '..');
}

function findEocdOffset(view: DataView, byteLength: number): number {
  const minOffset = Math.max(0, byteLength - EOCD_MIN_LEN - EOCD_MAX_COMMENT);
  for (let offset = byteLength - EOCD_MIN_LEN; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + EOCD_MIN_LEN + commentLen === byteLength) {
        return offset;
      }
    }
  }
  return -1;
}

export function inspectXlsxZipArchive(
  bytes: Uint8Array,
  limits: ImportLimitsConfig = DEFAULT_IMPORT_LIMITS
): XlsxZipInspectionResult | XlsxZipInspectionFailure {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { ok: false, error: 'XLSX file is empty.' };
  }

  if (bytes.byteLength > limits.fileMaxBytes) {
    return {
      ok: false,
      error: `XLSX file size (${formatByteSize(bytes.byteLength)}) exceeds maximum allowed limit of ${formatByteSize(limits.fileMaxBytes)}.`,
    };
  }

  // Detect OLE2 container (legacy .xls or password-encrypted .xlsx wrapper)
  if (isOle2LegacyExcel(bytes)) {
    return {
      ok: false,
      error:
        'This file is an encrypted workbook or legacy binary Excel (.xls) file. Save an unencrypted .xlsx or .csv copy and retry.',
    };
  }

  if (bytes.byteLength < EOCD_MIN_LEN) {
    return { ok: false, error: 'Malformed XLSX archive: file is too small to be a valid ZIP container.' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Check local header signature at offset 0 (reject non-ZIP payloads cleanly)
  if (view.getUint32(0, true) !== SIG_LOCAL_HEADER) {
    return {
      ok: false,
      error: 'Malformed XLSX archive: missing valid ZIP header signature.',
    };
  }

  const eocdOffset = findEocdOffset(view, bytes.byteLength);
  if (eocdOffset < 0) {
    return {
      ok: false,
      error: 'Malformed XLSX archive: missing End of Central Directory record.',
    };
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  // Reject multi-disk archives and ZIP64 sentinel headers
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    return { ok: false, error: 'Unsupported XLSX archive: multi-disk ZIP archives are not allowed.' };
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, error: 'Unsupported XLSX archive: ZIP64 archives are rejected for safety.' };
  }

  if (totalEntries === 0) {
    return { ok: false, error: 'Malformed XLSX archive: archive contains no entries.' };
  }
  if (totalEntries > limits.xlsxMaxArchiveEntries) {
    return {
      ok: false,
      error: `XLSX archive contains ${totalEntries} entries, exceeding the maximum allowed limit of ${limits.xlsxMaxArchiveEntries}.`,
    };
  }

  if (cdOffset + cdSize > eocdOffset) {
    return {
      ok: false,
      error: 'Malformed XLSX archive: central directory bounds exceed archive size.',
    };
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries: string[] = [];
  const lowerEntrySet = new Set<string>();
  let totalCompressedBytes = 0;
  let totalDeclaredUncompressedBytes = 0;
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + CD_HEADER_MIN_LEN > cdOffset + cdSize) {
      return {
        ok: false,
        error: 'Malformed XLSX archive: truncated central directory entry.',
      };
    }

    if (view.getUint32(cursor, true) !== SIG_CD_HEADER) {
      return {
        ok: false,
        error: 'Malformed XLSX archive: invalid central directory entry signature.',
      };
    }

    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const entryEnd = cursor + CD_HEADER_MIN_LEN + fileNameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) {
      return {
        ok: false,
        error: 'Malformed XLSX archive: entry metadata extends beyond central directory.',
      };
    }

    if ((flags & 0x01) !== 0) {
      return {
        ok: false,
        error: 'Encrypted XLSX workbooks are not supported. Remove password protection and retry.',
      };
    }

    if (!ALLOWED_COMPRESSION_METHODS.has(method)) {
      return {
        ok: false,
        error: `Unsupported compression method (${method}) in XLSX archive.`,
      };
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return {
        ok: false,
        error: 'Unsupported XLSX archive: ZIP64 entry metadata is rejected for safety.',
      };
    }

    if (localHeaderOffset + 30 > bytes.byteLength) {
      return {
        ok: false,
        error: 'Malformed XLSX archive: entry local header offset is out of bounds.',
      };
    }

    const nameBytes = bytes.subarray(cursor + CD_HEADER_MIN_LEN, cursor + CD_HEADER_MIN_LEN + fileNameLen);
    const entryName = decoder.decode(nameBytes);

    if (isUnsafeEntryPath(entryName)) {
      return {
        ok: false,
        error: 'Malformed XLSX archive: unsafe entry path detected.',
      };
    }

    if (uncompressedSize > limits.xlsxMaxSingleEntryBytes) {
      return {
        ok: false,
        error: `XLSX entry '${entryName}' declares an uncompressed size (${formatByteSize(uncompressedSize)}) exceeding the ${formatByteSize(limits.xlsxMaxSingleEntryBytes)} limit.`,
      };
    }

    totalCompressedBytes += compressedSize;
    totalDeclaredUncompressedBytes += uncompressedSize;

    if (totalDeclaredUncompressedBytes > limits.xlsxMaxDeclaredUncompressedBytes) {
      return {
        ok: false,
        error: `XLSX declared uncompressed size exceeds the ${formatByteSize(limits.xlsxMaxDeclaredUncompressedBytes)} safety ceiling.`,
      };
    }

    if (
      uncompressedSize >= limits.xlsxRatioCheckMinBytes &&
      (compressedSize === 0 || uncompressedSize / compressedSize > limits.xlsxMaxExpansionRatio)
    ) {
      return {
        ok: false,
        error: `XLSX entry '${entryName}' has an excessive compression ratio and was rejected as a precaution.`,
      };
    }

    entries.push(entryName);
    lowerEntrySet.add(entryName.toLowerCase());
    cursor = entryEnd;
  }

  // Reject OOXML encryption streams if wrapped inside a ZIP
  if (lowerEntrySet.has('encryptioninfo') || lowerEntrySet.has('encryptedpackage')) {
    return {
      ok: false,
      error: 'Encrypted XLSX workbooks are not supported. Remove password protection and retry.',
    };
  }

  if (!lowerEntrySet.has('[content_types].xml') || !lowerEntrySet.has('xl/workbook.xml')) {
    return {
      ok: false,
      error: 'Unsupported archive: missing required Excel workbook files ([Content_Types].xml or xl/workbook.xml).',
    };
  }

  const warnings: string[] = [
    `Archive pre-check passed (${totalEntries} entries, ${formatByteSize(totalDeclaredUncompressedBytes)} declared uncompressed). Note: declared ZIP sizes are checked before parsing; the parser does not enforce a hard runtime decompressed-byte ceiling.`,
  ];

  return {
    ok: true,
    entryCount: totalEntries,
    totalCompressedBytes,
    totalDeclaredUncompressedBytes,
    entries,
    warnings,
  };
}
