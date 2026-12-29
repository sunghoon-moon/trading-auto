import { useCallback, useRef, useState } from 'react';
import {
    clearSyncLeftovers,
    loadLocalRecords,
    normalizeRecords,
    saveLocalRecords,
} from './recordsStore';

function initRecords() {
    clearSyncLeftovers();
    return loadLocalRecords();
}

/** 기록 리스트를 이 기기(브라우저)에만 저장한다. */
export default function useLocalRecords() {
    const [records, setRecords] = useState(initRecords);
    const recordsRef = useRef(records);

    const applyLocal = useCallback((next) => {
        const normalized = normalizeRecords(next);
        recordsRef.current = normalized;
        setRecords(normalized);
        saveLocalRecords(normalized);
    }, []);

    const addRecords = useCallback(
        (list) => {
            applyLocal([...list, ...recordsRef.current]);
        },
        [applyLocal]
    );

    const updateRecord = useCallback(
        (id, patch) => {
            const current = recordsRef.current.find((r) => r.id === id);
            if (!current) return;
            const next = { ...current, ...patch };
            applyLocal(recordsRef.current.map((r) => (r.id === id ? next : r)));
        },
        [applyLocal]
    );

    const removeRecord = useCallback(
        (id) => {
            applyLocal(recordsRef.current.filter((r) => r.id !== id));
        },
        [applyLocal]
    );

    return { records, addRecords, updateRecord, removeRecord };
}
