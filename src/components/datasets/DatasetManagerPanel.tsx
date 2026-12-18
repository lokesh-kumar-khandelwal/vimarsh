import React, { useState } from 'react';
import {
  AlertTriangle,
  Database,
  EyeOff,
  Loader2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { DEMO_DATASET_ID } from '../../engine/context';
import type { ImportDatasetCommitParams } from '../../engine/datasetService';
import { formatByteSize } from '../../engine/importLimits';
import type { DatasetId, DatasetRecord } from '../../types';
import { DatasetImportModal } from './DatasetImportModal';

interface DatasetManagerPanelProps {
  datasets: DatasetRecord[];
  activeDatasetId: DatasetId;
  isBusy: boolean;
  storageWarning: string | null;
  storageError: string | null;
  onDismissStorageError: () => void;
  onSwitchDataset: (datasetId: DatasetId) => Promise<void>;
  onImportDataset: (params: ImportDatasetCommitParams) => Promise<DatasetRecord>;
  onDeleteDataset: (datasetId: DatasetId) => Promise<void>;
  onClose?: () => void;
}

export const DatasetManagerPanel: React.FC<DatasetManagerPanelProps> = ({
  datasets,
  activeDatasetId,
  isBusy,
  storageWarning,
  storageError,
  onDismissStorageError,
  onSwitchDataset,
  onImportDataset,
  onDeleteDataset,
  onClose,
}) => {
  const [isImportOpen, setIsImportOpen] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<DatasetId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleSwitch = async (id: DatasetId) => {
    setActionError(null);
    try {
      await onSwitchDataset(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (id: DatasetId) => {
    setActionError(null);
    try {
      await onDeleteDataset(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmImport = async (params: ImportDatasetCommitParams) => {
    await onImportDataset(params);
  };

  const datasetPendingDelete = confirmDeleteId
    ? datasets.find((d) => d.id === confirmDeleteId) ?? null
    : null;

  return (
    <section
      aria-label="Dataset Management"
      className="w-full rounded-none border border-[#e4e4e7]/15 bg-[#121216] overflow-hidden"
    >
      {/* Header */}
      <div className="px-4 py-3.5 border-b border-[#e4e4e7]/15 bg-[#0c0c0e] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Database className="w-4 h-4 text-[#38bdf8] shrink-0" />
          <div className="min-w-0">
            <h2 className="text-sm font-syne font-bold text-[#e4e4e7]">
              Datasets ({datasets.length})
            </h2>
            <p className="text-xs text-[#e4e4e7]/60">
              Switch between the built-in demo and locally imported CSV/XLSX datasets.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              setActionError(null);
              setIsImportOpen(true);
            }}
            data-testid="open-dataset-import-button"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-mono font-bold uppercase tracking-wider rounded-none bg-[#38bdf8] text-[#0c0c0e] hover:bg-[#38bdf8]/90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Import CSV / XLSX</span>
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Dataset Manager"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-mono uppercase tracking-wider rounded-none border border-[#e4e4e7]/30 bg-[#121216] text-[#e4e4e7] hover:border-[#38bdf8] whitespace-nowrap shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>Close</span>
            </button>
          )}
        </div>
      </div>

      {/* Warnings / Errors */}
      {(storageError || actionError) && (
        <div
          role="alert"
          className="px-4 py-3 border-b border-[#f87171]/40 bg-[#f87171]/10 flex items-start justify-between gap-3 text-xs text-[#f87171]"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="break-words">{actionError ?? storageError}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              onDismissStorageError();
            }}
            className="text-[#f87171] hover:text-[#e4e4e7] shrink-0 cursor-pointer"
            aria-label="Dismiss storage error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {storageWarning && (
        <div
          role="status"
          className="px-4 py-2.5 border-b border-[#fbbf24]/30 bg-[#fbbf24]/[0.06] flex items-start gap-2 text-xs text-[#fbbf24]"
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{storageWarning}</span>
        </div>
      )}

      {/* Explicit Delete Confirmation Banner */}
      {datasetPendingDelete && (
        <div
          role="alert"
          aria-label="Confirm Dataset Deletion"
          className="px-4 py-3.5 border-b border-[#f87171]/60 bg-[#f87171]/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
        >
          <div className="space-y-0.5 text-[#f87171]">
            <p className="font-mono font-bold uppercase tracking-wider">
              Delete &ldquo;{datasetPendingDelete.name}&rdquo;?
            </p>
            <p className="text-[#e4e4e7]/80">
              This permanently removes its metadata and SQLite snapshot from local IndexedDB
              storage.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setConfirmDeleteId(null)}
              className="px-3 py-1.5 font-mono uppercase tracking-wider rounded-none border border-[#e4e4e7]/30 bg-[#0c0c0e] text-[#e4e4e7] hover:border-[#e4e4e7] whitespace-nowrap cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isBusy}
              data-testid="confirm-delete-dataset-button"
              onClick={() => void handleDelete(datasetPendingDelete.id)}
              className="px-3 py-1.5 font-mono font-bold uppercase tracking-wider rounded-none bg-[#f87171] text-[#0c0c0e] hover:bg-[#f87171]/90 whitespace-nowrap cursor-pointer"
            >
              Delete Dataset
            </button>
          </div>
        </div>
      )}

      {/* Dataset List */}
      <div className="divide-y divide-[#e4e4e7]/10">
        {datasets.map((ds) => {
          const isActive = ds.id === activeDatasetId;
          const isDemo = ds.id === DEMO_DATASET_ID;
          const tableNames = ds.schemaMetadata.tables.map((t) => t.name);
          const sensitiveCount = ds.semanticProfile.sensitiveColumns.length;

          return (
            <div
              key={ds.id}
              data-testid={`dataset-row-${ds.id}`}
              className={`px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                isActive ? 'bg-[#38bdf8]/[0.06]' : 'hover:bg-[#e4e4e7]/[0.02]'
              }`}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium text-[#e4e4e7] truncate">
                    {ds.name}
                  </span>
                  {isActive && (
                    <span className="text-[11px] font-mono font-bold text-[#38bdf8]">
                      Active
                    </span>
                  )}
                  <span className="text-[11px] font-mono text-[#e4e4e7]/50">
                    {isDemo ? 'Built-in Demo' : ds.source.toUpperCase()}
                  </span>
                </div>

                <div className="text-xs font-mono text-[#e4e4e7]/65 tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span>
                    {ds.tableCount} {ds.tableCount === 1 ? 'table' : 'tables'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {isDemo && ds.rowCount === 0
                      ? 'Built-in sample'
                      : `${ds.rowCount.toLocaleString()} rows`}
                  </span>
                  {!(isDemo && ds.rowCount === 0) && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{ds.columnCount} columns</span>
                    </>
                  )}
                  {ds.fileName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="truncate max-w-[220px]">{ds.fileName}</span>
                    </>
                  )}
                  {ds.sheetName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Sheet: {ds.sheetName}</span>
                    </>
                  )}
                  {ds.snapshotByteLength ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatByteSize(ds.snapshotByteLength)}</span>
                    </>
                  ) : null}
                  {sensitiveCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 text-[#fbbf24]">
                        <EyeOff className="w-3 h-3 shrink-0" />
                        <span>{sensitiveCount} protected</span>
                      </span>
                    </>
                  )}
                </div>

                {tableNames.length > 0 && (
                  <p className="text-[11px] font-mono text-[#e4e4e7]/45 truncate">
                    Tables: {tableNames.join(', ')}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!isActive && (
                  <button
                    type="button"
                    disabled={isBusy}
                    data-testid={`switch-dataset-${ds.id}`}
                    onClick={() => void handleSwitch(ds.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono uppercase tracking-wider rounded-none border border-[#e4e4e7]/35 bg-[#0c0c0e] text-[#e4e4e7] hover:border-[#38bdf8] hover:text-[#38bdf8] disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    {isBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                    <span>Use Dataset</span>
                  </button>
                )}

                {!isDemo && (
                  <button
                    type="button"
                    disabled={isBusy}
                    data-testid={`delete-dataset-${ds.id}`}
                    onClick={() => setConfirmDeleteId(ds.id)}
                    aria-label={`Delete dataset ${ds.name}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono uppercase tracking-wider rounded-none border border-[#f87171]/40 bg-transparent text-[#f87171] hover:bg-[#f87171]/10 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Footer Privacy Notice */}
      <div className="px-4 py-2.5 border-t border-[#e4e4e7]/10 bg-[#0c0c0e] text-[11px] text-[#e4e4e7]/55">
        Stored locally in unencrypted browser IndexedDB. Raw files and row contents are not sent to Gemini by default.
      </div>

      <DatasetImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        onConfirmImport={handleConfirmImport}
      />
    </section>
  );
};
