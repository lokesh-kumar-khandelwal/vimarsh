import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  EyeOff,
  FileSpreadsheet,
  Loader2,
  ShieldAlert,
  Upload,
  X,
} from 'lucide-react';
import { parseCsvText } from '../../engine/csvImportParser';
import {
  generateCustomDatasetId,
  type ImportDatasetCommitParams,
} from '../../engine/datasetService';
import {
  DEFAULT_IMPORT_LIMITS,
  formatByteSize,
  validateUploadFile,
} from '../../engine/importLimits';
import {
  buildDatasetImportPreview,
  buildTableInputAndSemanticProfile,
  type DatasetImportPreview,
} from '../../engine/schemaInference';
import {
  parseXlsxFile,
  type ParsedXlsxWorkbook,
} from '../../engine/xlsxImportParser';

interface DatasetImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirmImport: (params: ImportDatasetCommitParams) => Promise<void>;
}

type ImportStep = 'select_file' | 'select_sheet' | 'review';

export const DatasetImportModal: React.FC<DatasetImportModalProps> = ({
  isOpen,
  onClose,
  onConfirmImport,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [step, setStep] = useState<ImportStep>('select_file');
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string>('');
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);
  const [workbook, setWorkbook] = useState<ParsedXlsxWorkbook | null>(null);
  const [selectedSheetName, setSelectedSheetName] = useState<string>('');
  const [preview, setPreview] = useState<DatasetImportPreview | null>(null);
  const [datasetName, setDatasetName] = useState<string>('');
  const [sensitiveSet, setSensitiveSet] = useState<Set<string>>(new Set());

  if (!isOpen) return null;

  const resetModal = () => {
    setStep('select_file');
    setIsProcessing(false);
    setErrorText(null);
    setSelectedFileName('');
    setFileWarnings([]);
    setWorkbook(null);
    setSelectedSheetName('');
    setPreview(null);
    setDatasetName('');
    setSensitiveSet(new Set());
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleCancel = () => {
    resetModal();
    onClose();
  };

  const preparePreviewFromSheet = (
    fileName: string,
    source: 'csv' | 'xlsx',
    headers: string[],
    rows: unknown[][],
    initialWarnings: string[],
    sheetName?: string
  ) => {
    const built = buildDatasetImportPreview({
      fileName,
      source,
      headers,
      rows,
      sheetName,
      initialWarnings,
    });
    const flagged = new Set<string>(
      built.columns
        .filter((c) => c.heuristicSensitive)
        .map((c) => c.normalizedName)
    );
    setPreview(built);
    setDatasetName(built.datasetName);
    setSensitiveSet(flagged);
    setStep('review');
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setErrorText(null);
    setFileWarnings([]);

    const check = validateUploadFile(file);
    if (!check.ok || !check.format) {
      setErrorText(check.error ?? 'Unsupported file.');
      return;
    }

    setSelectedFileName(file.name);
    setFileWarnings(check.warnings);
    setIsProcessing(true);

    try {
      if (check.format === 'csv') {
        const text = await file.text();
        const parsed = parseCsvText(text);
        preparePreviewFromSheet(
          file.name,
          'csv',
          parsed.headers,
          parsed.rows,
          [...check.warnings, ...parsed.warnings]
        );
      } else {
        const parsedWb = await parseXlsxFile(file);
        setWorkbook(parsedWb);
        const nonEmptySheets = parsedWb.sheets.filter((s) => s.headers.length > 0);
        if (nonEmptySheets.length === 0) {
          throw new Error('The uploaded Excel workbook has no non-empty worksheets.');
        }
        if (parsedWb.sheets.length === 1) {
          const single = parsedWb.sheets[0];
          setSelectedSheetName(single.name);
          preparePreviewFromSheet(
            file.name,
            'xlsx',
            single.headers,
            single.rows,
            [...check.warnings, ...parsedWb.warnings, ...single.warnings],
            single.name
          );
        } else {
          setSelectedSheetName(nonEmptySheets[0].name);
          setFileWarnings([...check.warnings, ...parsedWb.warnings]);
          setStep('select_sheet');
        }
      }
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : 'Could not read the selected file.'
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const handleConfirmSheet = () => {
    if (!workbook || !selectedSheetName) return;
    const sheet = workbook.sheets.find((s) => s.name === selectedSheetName);
    if (!sheet) {
      setErrorText('Selected worksheet was not found.');
      return;
    }
    if (sheet.headers.length === 0) {
      setErrorText(`Worksheet '${sheet.name}' is empty.`);
      return;
    }
    setErrorText(null);
    try {
      preparePreviewFromSheet(
        selectedFileName,
        'xlsx',
        sheet.headers,
        sheet.rows,
        [...fileWarnings, ...sheet.warnings],
        sheet.name
      );
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleSensitiveColumn = (normalizedName: string) => {
    setSensitiveSet((prev) => {
      const next = new Set(prev);
      if (next.has(normalizedName)) {
        next.delete(normalizedName);
      } else {
        next.add(normalizedName);
      }
      return next;
    });
  };

  const handleCommit = async () => {
    if (!preview) return;
    setErrorText(null);
    setIsProcessing(true);
    try {
      const datasetId = generateCustomDatasetId(preview.source);
      const prepared = buildTableInputAndSemanticProfile(
        preview,
        sensitiveSet,
        datasetId,
        datasetName
      );
      await onConfirmImport({
        datasetId,
        datasetName: prepared.datasetName,
        source: preview.source,
        fileName: preview.fileName,
        ...(preview.sheetName ? { sheetName: preview.sheetName } : {}),
        tableInput: prepared.tableInput,
        semanticProfile: prepared.semanticProfile,
      });
      resetModal();
      onClose();
    } catch (err) {
      setErrorText(
        err instanceof Error
          ? err.message
          : 'Import failed. Your previous active dataset was preserved.'
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const flaggedCount = preview
    ? preview.columns.filter((c) => c.heuristicSensitive).length
    : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Import CSV or Excel Dataset"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-none border border-[#e4e4e7]/40 bg-[#121216] text-[#e4e4e7]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#e4e4e7]/15 bg-[#0c0c0e] flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h2 className="font-syne text-lg font-bold text-[#e4e4e7] truncate">
              Import Dataset
            </h2>
            <p className="text-xs font-mono text-[#e4e4e7]/65 mt-0.5">
              {step === 'select_file'
                ? 'Step 1 of 2 · Select CSV or XLSX file'
                : step === 'select_sheet'
                  ? `Step 2 of 3 · Choose worksheet from ${selectedFileName}`
                  : `Review schema and sensitive columns · ${preview?.fileName ?? ''}`}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={isProcessing}
            aria-label="Cancel import"
            className="p-2 rounded-none border border-[#e4e4e7]/25 text-[#e4e4e7]/80 hover:text-[#e4e4e7] hover:border-[#38bdf8] disabled:opacity-50 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-5">
          {errorText && (
            <div
              role="alert"
              className="p-3.5 rounded-none border border-[#f87171]/60 bg-[#f87171]/10 flex items-start gap-2.5 text-xs text-[#f87171]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="break-words">{errorText}</div>
            </div>
          )}

          {step === 'select_file' && (
            <div className="space-y-4">
              <label
                htmlFor="dataset-file-upload-input"
                className="block border border-dashed border-[#e4e4e7]/35 bg-[#0c0c0e] p-8 text-center hover:border-[#38bdf8] transition-colors cursor-pointer"
              >
                <div className="flex flex-col items-center gap-3">
                  {isProcessing ? (
                    <Loader2 className="w-7 h-7 text-[#38bdf8] animate-spin" />
                  ) : (
                    <Upload className="w-7 h-7 text-[#38bdf8]" />
                  )}
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-[#e4e4e7]">
                      {isProcessing
                        ? 'Validating and reading file locally...'
                        : 'Choose a CSV or Excel (.xlsx) file'}
                    </p>
                    <p className="text-xs font-mono text-[#e4e4e7]/60">
                      Warn above {formatByteSize(DEFAULT_IMPORT_LIMITS.fileWarnBytes)} · Hard limit{' '}
                      {formatByteSize(DEFAULT_IMPORT_LIMITS.fileMaxBytes)} · Up to{' '}
                      {DEFAULT_IMPORT_LIMITS.maxRows.toLocaleString()} rows ·{' '}
                      {DEFAULT_IMPORT_LIMITS.maxColumns} columns
                    </p>
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  id="dataset-file-upload-input"
                  data-testid="dataset-file-input"
                  type="file"
                  accept=".csv,.xlsx"
                  disabled={isProcessing}
                  onChange={(e) => void handleFileSelected(e.target.files?.[0])}
                  className="sr-only"
                />
              </label>

              <div className="p-3.5 border border-[#e4e4e7]/15 bg-[#0c0c0e] text-xs text-[#e4e4e7]/75 space-y-1.5">
                <p className="font-medium text-[#e4e4e7]">
                  Local-first storage &amp; privacy
                </p>
                <p>
                  Files are parsed in your browser and imported into a local SQLite database
                  saved in IndexedDB. Raw uploaded files and raw row data are never sent to
                  Gemini by default. IndexedDB is unencrypted browser storage — do not store
                  credentials or secrets in uploaded files.
                </p>
              </div>
            </div>
          )}

          {step === 'select_sheet' && workbook && (
            <div className="space-y-4">
              <p className="text-xs text-[#e4e4e7]/80">
                Select the worksheet to import from <span className="font-mono text-[#e4e4e7]">{selectedFileName}</span>.
              </p>

              <div className="space-y-2" role="radiogroup" aria-label="Select Excel Worksheet">
                {workbook.sheets.map((sheet) => {
                  const isEmpty = sheet.headers.length === 0;
                  const isSelected = selectedSheetName === sheet.name;
                  return (
                    <button
                      key={sheet.name}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isEmpty}
                      onClick={() => setSelectedSheetName(sheet.name)}
                      className={`w-full px-4 py-3 border text-left flex items-center justify-between gap-4 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isSelected
                          ? 'border-[#38bdf8] bg-[#38bdf8]/10 text-[#e4e4e7]'
                          : 'border-[#e4e4e7]/20 bg-[#0c0c0e] text-[#e4e4e7]/80 hover:border-[#e4e4e7]/50'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 font-mono text-xs font-bold min-w-0 truncate">
                        <FileSpreadsheet className="w-4 h-4 text-[#38bdf8] shrink-0" />
                        <span className="truncate">{sheet.name}</span>
                      </span>
                      <span className="font-mono text-[11px] text-[#e4e4e7]/65 tabular-nums whitespace-nowrap shrink-0">
                        {isEmpty
                          ? 'Empty'
                          : `${sheet.rowCount.toLocaleString()} rows · ${sheet.columnCount} cols`}
                      </span>
                    </button>
                  );
                })}
              </div>

              {fileWarnings.length > 0 && (
                <div className="p-3 border border-[#fbbf24]/35 bg-[#fbbf24]/[0.06] text-xs text-[#fbbf24] space-y-1">
                  {fileWarnings.map((w, idx) => (
                    <p key={idx}>{w}</p>
                  ))}
                </div>
              )}
            </div>
          )}

          {step === 'review' && preview && (
            <div className="space-y-5">
              {/* Dataset Name & Summary */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                <div className="space-y-1.5">
                  <label
                    htmlFor="dataset-display-name-input"
                    className="block text-xs font-medium text-[#e4e4e7]/85"
                  >
                    Dataset Name
                  </label>
                  <input
                    id="dataset-display-name-input"
                    data-testid="dataset-name-input"
                    type="text"
                    value={datasetName}
                    onChange={(e) => setDatasetName(e.target.value)}
                    maxLength={80}
                    className="w-full px-3 py-2 text-sm font-mono rounded-none border border-[#e4e4e7]/30 bg-[#0c0c0e] text-[#e4e4e7] focus:outline-none focus:border-[#38bdf8]"
                  />
                </div>
                <div className="text-xs font-mono text-[#e4e4e7]/75 tabular-nums pb-2">
                  Table <span className="text-[#38bdf8]">{preview.tableName}</span>
                  {' · '}
                  {preview.rowCount.toLocaleString()} rows
                  {' · '}
                  {preview.columnCount} columns
                  {' · '}
                  {preview.totalCells.toLocaleString()} cells
                  {preview.sheetName ? ` · Sheet: ${preview.sheetName}` : ''}
                </div>
              </div>

              {/* Warnings */}
              {preview.warnings.length > 0 && (
                <div className="p-3.5 border border-[#fbbf24]/35 bg-[#fbbf24]/[0.06] text-xs text-[#fbbf24] space-y-1">
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Import notices ({preview.warnings.length})</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[#e4e4e7]/80">
                    {preview.warnings.slice(0, 8).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                    {preview.warnings.length > 8 && (
                      <li>…and {preview.warnings.length - 8} more notices.</li>
                    )}
                  </ul>
                </div>
              )}

              {/* Sensitive Data Review Notice */}
              <div className="p-3.5 border border-[#e4e4e7]/20 bg-[#0c0c0e] space-y-1.5 text-xs">
                <div className="flex items-center gap-2 font-medium text-[#e4e4e7]">
                  <ShieldAlert className="w-4 h-4 text-[#fbbf24] shrink-0" />
                  <span>
                    Sensitive-column review ({sensitiveSet.size} protected
                    {flaggedCount > 0 ? `, ${flaggedCount} heuristically flagged` : ''})
                  </span>
                </div>
                <p className="text-[#e4e4e7]/70">
                  Checked columns are blocked from all SQL queries by Validator Step 7.
                  Detection is header-based and heuristic only — it is not guaranteed or
                  complete, so review every column before importing.
                </p>
              </div>

              {/* Column Schema & Sensitivity Mapping Table */}
              <div className="border border-[#e4e4e7]/15 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#0c0c0e] border-b border-[#e4e4e7]/15 font-mono text-[11px] text-[#e4e4e7]/70">
                      <th className="py-2.5 px-3 font-medium">Protect (Step 7)</th>
                      <th className="py-2.5 px-3 font-medium">Original Header</th>
                      <th className="py-2.5 px-3 font-medium">SQLite Column</th>
                      <th className="py-2.5 px-3 font-medium">Type</th>
                      <th className="py-2.5 px-3 font-medium text-right">Nulls</th>
                      <th className="py-2.5 px-3 font-medium">Heuristic Flag</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.columns.map((col) => {
                      const isProtected = sensitiveSet.has(col.normalizedName);
                      return (
                        <tr
                          key={col.normalizedName}
                          className="border-b border-[#e4e4e7]/10 last:border-b-0 hover:bg-[#e4e4e7]/[0.03]"
                        >
                          <td className="py-2 px-3">
                            <label className="inline-flex items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={isProtected}
                                onChange={() => toggleSensitiveColumn(col.normalizedName)}
                                data-testid={`sensitive-toggle-${col.normalizedName}`}
                                className="accent-[#fbbf24]"
                              />
                              <span className="font-mono text-[11px] text-[#e4e4e7]/80">
                                {isProtected ? 'Blocked' : 'Allow'}
                              </span>
                            </label>
                          </td>
                          <td className="py-2 px-3 text-[#e4e4e7] break-words">
                            {col.displayName}
                          </td>
                          <td className="py-2 px-3 font-mono text-[#38bdf8]">
                            {col.normalizedName}
                          </td>
                          <td className="py-2 px-3 font-mono text-[#e4e4e7]/80">
                            {col.inferredType}
                          </td>
                          <td className="py-2 px-3 font-mono text-[#e4e4e7]/70 text-right tabular-nums">
                            {col.nullCount.toLocaleString()}
                          </td>
                          <td className="py-2 px-3 text-[11px]">
                            {col.heuristicSensitive ? (
                              <span className="inline-flex items-center gap-1 text-[#fbbf24]">
                                <EyeOff className="w-3 h-3 shrink-0" />
                                <span>{col.sensitiveReason}</span>
                              </span>
                            ) : (
                              <span className="text-[#e4e4e7]/45">None detected</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Sample Rows Preview */}
              <div className="space-y-2">
                <div className="text-xs font-medium text-[#e4e4e7]/85">
                  Sample preview (first {preview.sampleRows.length} of{' '}
                  {preview.rowCount.toLocaleString()} rows)
                </div>
                <div className="border border-[#e4e4e7]/15 overflow-x-auto max-h-60">
                  <table className="w-full text-left border-collapse text-xs font-mono">
                    <thead className="sticky top-0 bg-[#0c0c0e] border-b border-[#e4e4e7]/15">
                      <tr>
                        {preview.columns.map((col) => (
                          <th
                            key={col.normalizedName}
                            className="py-2 px-3 text-[11px] text-[#e4e4e7]/75 whitespace-nowrap font-medium"
                          >
                            {col.displayName}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {preview.sampleRows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="border-b border-[#e4e4e7]/10 last:border-b-0"
                        >
                          {row.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              className="py-1.5 px-3 text-[#e4e4e7]/85 whitespace-nowrap max-w-[220px] truncate tabular-nums"
                            >
                              {cell === null ? (
                                <span className="text-[#e4e4e7]/35">NULL</span>
                              ) : (
                                String(cell)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 border-t border-[#e4e4e7]/15 bg-[#0c0c0e] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] font-mono text-[#e4e4e7]/55">
            {step === 'review'
              ? 'Imports run inside a SQLite transaction and lock read-only mode.'
              : 'No data is persisted until you confirm import.'}
          </div>
          <div className="flex items-center gap-2">
            {step === 'review' && workbook && workbook.sheets.length > 1 && (
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => setStep('select_sheet')}
                className="px-3.5 py-2 text-xs font-mono uppercase tracking-wider rounded-none border border-[#e4e4e7]/25 bg-transparent text-[#e4e4e7]/80 hover:border-[#e4e4e7] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Change Sheet
              </button>
            )}
            <button
              type="button"
              onClick={handleCancel}
              disabled={isProcessing}
              data-testid="import-cancel-button"
              className="px-3.5 py-2 text-xs font-mono uppercase tracking-wider rounded-none border border-[#e4e4e7]/30 bg-[#121216] text-[#e4e4e7] hover:border-[#e4e4e7] disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Cancel
            </button>
            {step === 'select_sheet' && (
              <button
                type="button"
                onClick={handleConfirmSheet}
                disabled={isProcessing || !selectedSheetName}
                data-testid="import-sheet-next-button"
                className="px-4 py-2 text-xs font-mono font-bold uppercase tracking-wider rounded-none bg-[#38bdf8] text-[#0c0c0e] hover:bg-[#38bdf8]/90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Preview Worksheet
              </button>
            )}
            {step === 'review' && (
              <button
                type="button"
                onClick={() => void handleCommit()}
                disabled={isProcessing || !datasetName.trim()}
                data-testid="import-confirm-button"
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-mono font-bold uppercase tracking-wider rounded-none bg-[#38bdf8] text-[#0c0c0e] hover:bg-[#38bdf8]/90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isProcessing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Confirm Import</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
