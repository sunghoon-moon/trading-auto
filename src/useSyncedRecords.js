import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchRecords, sendOps, SyncError } from './recordsApi';
import {
    getSavedSyncKey,
    isMigrated,
    loadLocalRecords,
    loadOutbox,
    markMigrated,
    normalizeRecords,
    saveLocalRecords,
    saveOutbox,
    saveSyncKey,
} from './recordsStore';

const PULL_MIN_INTERVAL_MS = 5000;

function askKey() {
    const input = window.prompt('동기화 비밀번호를 입력하세요. (Netlify 환경변수 SYNC_PASSWORD 에 설정한 값)');
    return input ? input.trim() : '';
}

/** 상태 표시 문구 */
export function describeSync(sync) {
    switch (sync.state) {
        case 'syncing':
            return '동기화 중…';
        case 'ok': {
            const t = sync.at
                ? sync.at.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
                : '';
            return `동기화됨 (${t})`;
        }
        case 'offline':
            return '서버에 연결할 수 없어 이 기기에만 저장 중입니다. 연결되면 자동으로 반영됩니다.';
        case 'auth':
            return '비밀번호가 필요하거나 맞지 않습니다. “지금 동기화”를 눌러 다시 입력하세요.';
        case 'nopass':
            return '서버에 SYNC_PASSWORD 환경변수가 설정되지 않았습니다. Netlify에서 설정 후 다시 배포하세요.';
        default:
            return '동기화 꺼짐';
    }
}

/**
 * 기록 리스트 + 여러 기기 동기화.
 *  - 화면에는 기기에 저장된 값을 먼저 보여주고, 서버 목록으로 갱신한다.
 *  - 변경은 즉시 기기에 반영하고, 서버로 보낼 변경분(outbox)에 쌓아 순서대로 전송한다.
 *    (오프라인이어도 변경분이 남아 있다가 연결되면 반영되므로, 서버 목록이 로컬 변경을 덮어쓰지 않는다.)
 */
export default function useSyncedRecords() {
    const [records, setRecords] = useState(loadLocalRecords);
    const [sync, setSync] = useState({ state: 'off', at: null });

    const recordsRef = useRef(records);
    const outboxRef = useRef(loadOutbox());
    const flushRef = useRef(null);
    const pullingRef = useRef(false);
    const lastPullRef = useRef(0);

    const applyLocal = useCallback((next) => {
        const normalized = normalizeRecords(next);
        recordsRef.current = normalized;
        setRecords(normalized);
        saveLocalRecords(normalized);
    }, []);

    const handleSyncError = useCallback((err) => {
        const code = err instanceof SyncError ? err.code : 'UNAVAILABLE';
        if (code === 'AUTH') {
            saveSyncKey(''); // 틀린 비밀번호는 지워서 다시 입력받는다
            setSync({ state: 'auth', at: null });
        } else if (code === 'NO_PASSWORD') {
            setSync({ state: 'nopass', at: null });
        } else {
            setSync({ state: 'offline', at: null });
        }
    }, []);

    /** outbox에 쌓인 변경분을 순서대로 전송 (진행 중이면 같은 작업에 합류) */
    const flush = useCallback(() => {
        if (flushRef.current) return flushRef.current;

        const run = async () => {
            while (outboxRef.current.length > 0) {
                await sendOps(getSavedSyncKey(), outboxRef.current[0]);
                outboxRef.current = outboxRef.current.slice(1);
                saveOutbox(outboxRef.current);
            }
        };
        flushRef.current = run().finally(() => {
            flushRef.current = null;
        });
        return flushRef.current;
    }, []);

    const enqueue = useCallback(
        (op) => {
            outboxRef.current = [...outboxRef.current, op];
            saveOutbox(outboxRef.current);
            setSync((prev) => ({ ...prev, state: 'syncing' }));
            flush()
                .then(() => setSync({ state: 'ok', at: new Date() }))
                .catch(handleSyncError);
        },
        [flush, handleSyncError]
    );

    /** 서버 목록 조회. 비밀번호가 필요하면(interactive일 때만) 입력받아 저장한다. */
    const negotiate = useCallback(async (interactive) => {
        try {
            return await fetchRecords(getSavedSyncKey());
        } catch (err) {
            if (!(err instanceof SyncError) || err.code !== 'AUTH' || !interactive) throw err;
        }

        const entered = askKey();
        if (!entered) throw new SyncError('AUTH');
        const remote = await fetchRecords(entered); // 틀리면 AUTH가 그대로 전달됨
        saveSyncKey(entered);
        return remote;
    }, []);

    const pull = useCallback(
        async ({ interactive = false } = {}) => {
            if (pullingRef.current) return;
            pullingRef.current = true;
            lastPullRef.current = Date.now();
            setSync((prev) => ({ ...prev, state: 'syncing' }));

            try {
                let remote = await negotiate(interactive);

                // 이 기기에서 처음 동기화할 때: 서버에 없는 이 기기의 기존 기록을 올린다
                if (!isMigrated()) {
                    const remoteIds = new Set(remote.map((r) => r.id));
                    const localOnly = recordsRef.current.filter((r) => !remoteIds.has(r.id));
                    if (localOnly.length > 0) {
                        remote = await sendOps(getSavedSyncKey(), { upsert: localOnly });
                    }
                    markMigrated();
                }

                // 아직 못 보낸 변경분이 있으면 먼저 보내고 최신 목록을 다시 받는다
                if (outboxRef.current.length > 0) {
                    await flush();
                    remote = await fetchRecords(getSavedSyncKey());
                }

                // 그 사이 새 변경이 생겼다면 서버 목록으로 덮어쓰지 않는다 (다음 동기화 때 반영)
                if (outboxRef.current.length === 0) {
                    applyLocal(remote);
                }
                setSync({ state: 'ok', at: new Date() });
            } catch (err) {
                handleSyncError(err);
            } finally {
                pullingRef.current = false;
            }
        },
        [applyLocal, flush, handleSyncError, negotiate]
    );

    useEffect(() => {
        pull({ interactive: true });

        const maybePull = () => {
            if (Date.now() - lastPullRef.current < PULL_MIN_INTERVAL_MS) return;
            pull({ interactive: false });
        };
        const onVisible = () => {
            if (document.visibilityState === 'visible') maybePull();
        };

        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('online', maybePull);
        return () => {
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('online', maybePull);
        };
    }, [pull]);

    const addRecords = useCallback(
        (list) => {
            applyLocal([...list, ...recordsRef.current]);
            enqueue({ upsert: list });
        },
        [applyLocal, enqueue]
    );

    const updateRecord = useCallback(
        (id, patch) => {
            const current = recordsRef.current.find((r) => r.id === id);
            if (!current) return;
            const next = { ...current, ...patch };
            applyLocal(recordsRef.current.map((r) => (r.id === id ? next : r)));
            enqueue({ upsert: [next] });
        },
        [applyLocal, enqueue]
    );

    const removeRecord = useCallback(
        (id) => {
            applyLocal(recordsRef.current.filter((r) => r.id !== id));
            enqueue({ remove: [id] });
        },
        [applyLocal, enqueue]
    );

    /** 같은 id는 가져온 값으로 덮어쓴다 */
    const importRecords = useCallback(
        (list) => {
            const map = new Map(recordsRef.current.map((r) => [r.id, r]));
            list.forEach((r) => map.set(r.id, r));
            applyLocal([...map.values()]);
            enqueue({ upsert: list });
        },
        [applyLocal, enqueue]
    );

    const syncNow = useCallback(() => pull({ interactive: true }), [pull]);

    return { records, sync, addRecords, updateRecord, removeRecord, importRecords, syncNow };
}
