import { useCallback, useEffect, useRef, useState } from 'react';
import { DEMO_DATASET_ID } from '../engine/context';
import { dbClient } from '../engine/dbClient';
import {
  deleteStoredDataset,
  formatStorageError,
  importAndPersistDataset,
  initializeDatasetLifecycle,
  listAllDatasets,
  switchActiveDataset,
  type ImportDatasetCommitParams,
} from '../engine/datasetService';
import { indexedDbStore } from '../engine/indexedDbStore';
import { runAllInAppSelfTests } from '../engine/selfTestRunner';
import type {
  DatasetId,
  DatasetRecord,
  SchemaContext,
  SeedReport,
  TestCaseResult,
} from '../types';

export interface DatabaseLifecycleState {
  isLoading: boolean;
  isSwitchingDataset: boolean;
  errorMessage: string | null;
  storageWarning: string | null;
  storageError: string | null;
  seedReport: SeedReport | null;
  schemaContext: SchemaContext | null;
  datasets: DatasetRecord[];
  activeDatasetId: DatasetId;
  activeDataset: DatasetRecord | null;
  testResults: TestCaseResult[];
  initializeOrResetWorker: (isReset?: boolean) => Promise<void>;
  handleRerunSelfTests: () => Promise<void>;
  switchDataset: (datasetId: DatasetId) => Promise<void>;
  importDataset: (params: ImportDatasetCommitParams) => Promise<DatasetRecord>;
  deleteDataset: (datasetId: DatasetId) => Promise<void>;
  refreshDatasets: () => Promise<void>;
  clearStorageError: () => void;
}

/**
 * Manages SQLite Web Worker (`dbClient`) initialization, IndexedDB dataset
 * catalog persistence, startup restoration, active-dataset switching, and
 * demo self-test verification lifecycle.
 */
export function useDatabaseLifecycle(): DatabaseLifecycleState {
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSwitchingDataset, setIsSwitchingDataset] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [seedReport, setSeedReport] = useState<SeedReport | null>(null);
  const [schemaContext, setSchemaContext] = useState<SchemaContext | null>(
    null
  );
  const [datasets, setDatasets] = useState<DatasetRecord[]>([]);
  const [activeDatasetId, setActiveDatasetId] =
    useState<DatasetId>(DEMO_DATASET_ID);
  const [testResults, setTestResults] = useState<TestCaseResult[]>([]);

  const initSequenceRef = useRef<number>(0);

  const initializeOrResetWorker = useCallback(async (isReset = false) => {
    const currentSeq = ++initSequenceRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    setStorageError(null);
    if (isReset) {
      setSchemaContext(null);
      setSeedReport(null);
    }
    try {
      const startup = await initializeDatasetLifecycle(
        dbClient,
        indexedDbStore,
        isReset
      );
      if (initSequenceRef.current !== currentSeq) {
        return;
      }

      setActiveDatasetId(startup.activeDatasetId);
      setSchemaContext(startup.schemaContext);
      setSeedReport(startup.seedReport);
      setDatasets(startup.datasets);
      setStorageWarning(startup.storageWarning);
      setStorageError(startup.storageError);

      if (startup.activeDatasetId === DEMO_DATASET_ID && startup.seedReport) {
        const results = await runAllInAppSelfTests(
          dbClient,
          startup.seedReport,
          startup.schemaContext
        );
        if (initSequenceRef.current === currentSeq) {
          setTestResults(results);
        }
      }
    } catch (err) {
      if (initSequenceRef.current !== currentSeq) {
        return;
      }
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to initialize SQLite Web Worker.';
      setErrorMessage(msg);
      setSchemaContext(null);
      setSeedReport(null);
    } finally {
      if (initSequenceRef.current === currentSeq) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void initializeOrResetWorker(false);
  }, [initializeOrResetWorker]);

  const refreshDatasets = useCallback(async () => {
    const res = await listAllDatasets(
      indexedDbStore,
      activeDatasetId === DEMO_DATASET_ID ? schemaContext : null
    );
    setDatasets(res.datasets);
    setStorageWarning(res.storageWarning);
  }, [activeDatasetId, schemaContext]);

  const switchDataset = useCallback(
    async (targetId: DatasetId) => {
      const currentSeq = ++initSequenceRef.current;
      setIsSwitchingDataset(true);
      setStorageError(null);
      setErrorMessage(null);
      try {
        const switched = await switchActiveDataset(
          dbClient,
          indexedDbStore,
          targetId
        );
        if (initSequenceRef.current !== currentSeq) return;
        setActiveDatasetId(switched.activeDatasetId);
        setSchemaContext(switched.schemaContext);
        setSeedReport(switched.seedReport);
        setDatasets(switched.datasets);
        setStorageWarning(switched.storageWarning);
        if (switched.activeDatasetId === DEMO_DATASET_ID && switched.seedReport) {
          const results = await runAllInAppSelfTests(
            dbClient,
            switched.seedReport,
            switched.schemaContext
          );
          if (initSequenceRef.current === currentSeq) {
            setTestResults(results);
          }
        }
      } catch (err) {
        if (initSequenceRef.current !== currentSeq) return;
        const msg = formatStorageError(err);
        setStorageError(msg);
        throw err;
      } finally {
        if (initSequenceRef.current === currentSeq) {
          setIsSwitchingDataset(false);
        }
      }
    },
    []
  );

  const importDataset = useCallback(
    async (params: ImportDatasetCommitParams): Promise<DatasetRecord> => {
      const currentSeq = ++initSequenceRef.current;
      setIsSwitchingDataset(true);
      setStorageError(null);
      setErrorMessage(null);
      try {
        const committed = await importAndPersistDataset(
          dbClient,
          indexedDbStore,
          params
        );
        if (initSequenceRef.current === currentSeq) {
          setActiveDatasetId(committed.record.id);
          setSchemaContext(committed.schemaContext);
          setSeedReport(null);
          setDatasets(committed.datasets);
          setStorageWarning(null);
        }
        return committed.record;
      } catch (err) {
        const msg = formatStorageError(err);
        if (initSequenceRef.current === currentSeq) {
          setStorageError(msg);
        }
        throw err;
      } finally {
        if (initSequenceRef.current === currentSeq) {
          setIsSwitchingDataset(false);
        }
      }
    },
    []
  );

  const deleteDataset = useCallback(
    async (datasetId: DatasetId) => {
      const currentSeq = ++initSequenceRef.current;
      setIsSwitchingDataset(true);
      setStorageError(null);
      try {
        const res = await deleteStoredDataset(
          dbClient,
          indexedDbStore,
          datasetId,
          activeDatasetId
        );
        if (initSequenceRef.current !== currentSeq) return;
        setDatasets(res.datasets);
        if (res.switchedToDemo && res.schemaContext) {
          setActiveDatasetId(DEMO_DATASET_ID);
          setSchemaContext(res.schemaContext);
          setSeedReport(res.seedReport);
          if (res.seedReport) {
            const results = await runAllInAppSelfTests(
              dbClient,
              res.seedReport,
              res.schemaContext
            );
            if (initSequenceRef.current === currentSeq) {
              setTestResults(results);
            }
          }
        }
      } catch (err) {
        if (initSequenceRef.current === currentSeq) {
          setStorageError(formatStorageError(err));
        }
        throw err;
      } finally {
        if (initSequenceRef.current === currentSeq) {
          setIsSwitchingDataset(false);
        }
      }
    },
    [activeDatasetId]
  );

  const handleRerunSelfTests = useCallback(async () => {
    if (activeDatasetId !== DEMO_DATASET_ID || !seedReport || !schemaContext) {
      await initializeOrResetWorker(activeDatasetId !== DEMO_DATASET_ID);
      return;
    }
    const currentSeq = ++initSequenceRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const refreshedSchema = await dbClient.getSchemaContext();
      if (initSequenceRef.current !== currentSeq) return;
      setSchemaContext(refreshedSchema);
      const results = await runAllInAppSelfTests(
        dbClient,
        seedReport,
        refreshedSchema
      );
      if (initSequenceRef.current === currentSeq) {
        setTestResults(results);
      }
    } catch (err) {
      if (initSequenceRef.current !== currentSeq) return;
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (initSequenceRef.current === currentSeq) {
        setIsLoading(false);
      }
    }
  }, [activeDatasetId, seedReport, schemaContext, initializeOrResetWorker]);

  const activeDataset =
    datasets.find((d) => d.id === activeDatasetId) ?? null;

  return {
    isLoading,
    isSwitchingDataset,
    errorMessage,
    storageWarning,
    storageError,
    seedReport,
    schemaContext,
    datasets,
    activeDatasetId,
    activeDataset,
    testResults,
    initializeOrResetWorker,
    handleRerunSelfTests,
    switchDataset,
    importDataset,
    deleteDataset,
    refreshDatasets,
    clearStorageError: () => setStorageError(null),
  };
}
