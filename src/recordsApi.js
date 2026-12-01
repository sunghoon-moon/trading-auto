/** 기록 동기화 서버(Netlify Function) 호출 */

export const ENDPOINT = '/.netlify/functions/records';

/**
 * code
 *  - AUTH: 비밀번호 없음/틀림 (401)
 *  - NO_PASSWORD: 서버에 SYNC_PASSWORD 환경변수가 없음 (503)
 *  - UNAVAILABLE: 서버 함수가 없거나 응답이 이상함 (예: 로컬 개발 서버)
 *  - OFFLINE: 네트워크 연결 실패
 */
export class SyncError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

async function call(method, key, body) {
    let res;
    try {
        res = await fetch(ENDPOINT, {
            method,
            headers: {
                'content-type': 'application/json',
                'x-sync-key': key || '',
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    } catch (err) {
        throw new SyncError('OFFLINE');
    }

    if (res.status === 401) throw new SyncError('AUTH');
    if (res.status === 503) throw new SyncError('NO_PASSWORD');
    if (!res.ok) throw new SyncError('UNAVAILABLE');

    // 로컬 개발 서버는 없는 경로에도 index.html(200)을 돌려주므로 JSON 여부로 구분
    let data;
    try {
        data = await res.json();
    } catch (err) {
        throw new SyncError('UNAVAILABLE');
    }
    if (!data || !Array.isArray(data.records)) throw new SyncError('UNAVAILABLE');
    return data.records;
}

export function fetchRecords(key) {
    return call('GET', key);
}

/** 변경분 전송: { upsert?: Record[], remove?: string[] } -> 서버가 적용한 최신 목록 */
export function sendOps(key, ops) {
    return call('POST', key, ops);
}
