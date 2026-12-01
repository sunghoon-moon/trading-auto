import { getStore } from '@netlify/blobs';
import { timingSafeEqual } from 'crypto';

/**
 * 기록 리스트 동기화 API (Netlify Function + Netlify Blobs)
 *
 *   GET  /.netlify/functions/records            -> { records: [...] }
 *   POST /.netlify/functions/records            -> body { upsert?: Record[], remove?: string[] }
 *                                                  서버가 최신 목록에 적용한 뒤 { records: [...] } 반환
 *
 * 모든 요청은 x-sync-key 헤더가 환경변수 SYNC_PASSWORD와 같아야 한다.
 * 기기마다 들고 있는 목록이 달라도 덮어쓰지 않도록, 통째 저장이 아니라 변경분(upsert/remove)만 받는다.
 */

const STORE_NAME = 'trading-records';
const BLOB_KEY = 'records';
const MAX_RECORDS = 500; // 클라이언트(src/recordsStore.js)와 같은 값으로 유지

function json(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        },
    });
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

function isValidRecord(r) {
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

async function readRecords(store) {
    const data = await store.get(BLOB_KEY, { type: 'json' });
    return Array.isArray(data) ? data : [];
}

/** 요청 처리 (저장소와 비밀번호를 주입받아 테스트 가능) */
export async function handle(req, { store, password }) {
    if (!password) {
        return json(503, { error: 'NO_PASSWORD' });
    }
    if (!safeEqual(req.headers.get('x-sync-key') || '', password)) {
        return json(401, { error: 'UNAUTHORIZED' });
    }

    if (req.method === 'GET') {
        const records = normalizeRecords(await readRecords(store));
        return json(200, { records });
    }

    if (req.method === 'POST') {
        let body;
        try {
            body = await req.json();
        } catch (err) {
            return json(400, { error: 'BAD_JSON' });
        }

        const upsert = Array.isArray(body && body.upsert) ? body.upsert.filter(isValidRecord) : [];
        const remove = Array.isArray(body && body.remove)
            ? body.remove.filter((id) => typeof id === 'string')
            : [];

        const map = new Map((await readRecords(store)).map((r) => [r.id, r]));
        remove.forEach((id) => map.delete(id));
        upsert.forEach((r) => map.set(r.id, r));

        const records = normalizeRecords([...map.values()]);
        await store.setJSON(BLOB_KEY, records);
        return json(200, { records });
    }

    return json(405, { error: 'METHOD_NOT_ALLOWED' });
}

export default async (req) => {
    const store = getStore({ name: STORE_NAME, consistency: 'strong' });
    return handle(req, { store, password: process.env.SYNC_PASSWORD });
};
