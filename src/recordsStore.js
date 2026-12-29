/** 기록 리스트의 로컬 저장·정리 규칙 */

export const STORAGE_KEY = 'trading-auto:records:v1';

/** 예전 서버 동기화 기능이 남긴 저장 키 */
const LEGACY_SYNC_KEYS = [
    'trading-auto:outbox:v1',
    'trading-auto:syncKey',
    'trading-auto:migrated:v1',
];

/** 이 건수를 넘으면 마지막 활동일(최신화일 또는 생성일)이 오래된 기록부터 자동 삭제 */
export const MAX_RECORDS = 500;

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

export function clearSyncLeftovers() {
    try {
        LEGACY_SYNC_KEYS.forEach((key) => localStorage.removeItem(key));
    } catch (err) {
        console.error(err);
    }
}
