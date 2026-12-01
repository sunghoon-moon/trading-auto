/** 기록 리스트의 로컬 저장·정리 규칙 (서버 netlify/functions/records.mjs 와 같은 규칙 유지) */

export const STORAGE_KEY = 'trading-auto:records:v1';
export const OUTBOX_KEY = 'trading-auto:outbox:v1';
export const SYNC_KEY_STORAGE = 'trading-auto:syncKey';
export const MIGRATED_KEY = 'trading-auto:migrated:v1';

/** 이 건수를 넘으면 마지막 활동일(최신화일 또는 생성일)이 오래된 기록부터 자동 삭제 */
export const MAX_RECORDS = 500;

/** 아직 서버로 못 보낸 변경분을 최대 몇 개까지 들고 있을지 (서버가 없는 개발 환경 대비) */
const MAX_OUTBOX = 300;

export function isValidRecord(r) {
    return Boolean(
        r &&
            typeof r.id === 'string' &&
            typeof r.coinName === 'string' &&
            typeof r.ticker === 'string' &&
            Number.isFinite(r.buyPrice) &&
            Number.isFinite(r.buyAmount) &&
            Number.isFinite(r.holdings)
    );
}

function activityTime(r) {
    const t = new Date(r.updatedAt || r.createdAt).getTime();
    return Number.isNaN(t) ? 0 : t;
}

/** 생성일 최신순 정렬 + 최대 건수 초과분은 마지막 활동일이 오래된 기록부터 제거 */
export function normalizeRecords(list) {
    const sorted = [...list].sort((a, b) =>
        String(b.createdAt).localeCompare(String(a.createdAt))
    );
    if (sorted.length <= MAX_RECORDS) return sorted;

    const keep = new Set(
        [...sorted]
            .sort((a, b) => activityTime(b) - activityTime(a))
            .slice(0, MAX_RECORDS)
            .map((r) => r.id)
    );
    return sorted.filter((r) => keep.has(r.id));
}

function readJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (err) {
        console.error(err);
        return fallback;
    }
}

function writeJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
        console.error(err);
    }
}

export function loadLocalRecords() {
    const parsed = readJson(STORAGE_KEY, []);
    return Array.isArray(parsed) ? normalizeRecords(parsed.filter(isValidRecord)) : [];
}

export function saveLocalRecords(records) {
    writeJson(STORAGE_KEY, records);
}

export function loadOutbox() {
    const parsed = readJson(OUTBOX_KEY, []);
    return Array.isArray(parsed) ? parsed : [];
}

export function saveOutbox(ops) {
    writeJson(OUTBOX_KEY, ops.slice(-MAX_OUTBOX));
}

export function getSavedSyncKey() {
    try {
        return localStorage.getItem(SYNC_KEY_STORAGE) || '';
    } catch (err) {
        return '';
    }
}

export function saveSyncKey(key) {
    try {
        if (key) localStorage.setItem(SYNC_KEY_STORAGE, key);
        else localStorage.removeItem(SYNC_KEY_STORAGE);
    } catch (err) {
        console.error(err);
    }
}

export function isMigrated() {
    try {
        return localStorage.getItem(MIGRATED_KEY) === '1';
    } catch (err) {
        return false;
    }
}

export function markMigrated() {
    try {
        localStorage.setItem(MIGRATED_KEY, '1');
    } catch (err) {
        console.error(err);
    }
}
