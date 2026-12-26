/**
 * 허브 요약 API 서명(유니버스 ↔ 서비스). 유니버스가 서비스의 GET /api/hub-summary 를 부를 때 씁니다.
 * - 비밀값: 1단계 로그인용 서비스 비밀값(서비스 HUB_CLIENT_SECRET = 유니버스 HUB_CLIENT_<서비스>_SECRET)
 * - 머리글: X-Hub-Timestamp(초), X-Hub-Signature = HMAC-SHA256(비밀값, "<초>\nGET\n<경로+쿼리>") 16진수
 * - 5분보다 오래됐거나 미래인 요청은 거절합니다(가로챈 요청을 다시 쓰지 못하게).
 * 같은 내용의 파일이 유니버스(lib/hub/summarySign.mjs)·자사몰·콘텐츠제작소(lib/hubSummarySign.mjs)에 있어요.
 */
import crypto from 'node:crypto';

export const SUMMARY_PATH = '/api/hub-summary';
export const SUMMARY_MAX_SKEW_SECONDS = 300;
const MIN_SECRET = 32;

export function summarySignature(secret, timestamp, pathWithQuery, method = 'GET') {
  return crypto.createHmac('sha256', String(secret)).update(`${timestamp}\n${method}\n${pathWithQuery}`).digest('hex');
}
export function signSummaryRequest(secret, pathWithQuery, nowSeconds = Math.floor(Date.now() / 1000)) {
  return { 'X-Hub-Timestamp': String(nowSeconds), 'X-Hub-Signature': summarySignature(secret, nowSeconds, pathWithQuery) };
}
/** 반환: { ok: true } | { ok: false, status, error } */
export function verifySummaryRequest({ secret, headers, method, pathWithQuery, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!secret || String(secret).length < MIN_SECRET) return { ok: false, status: 503, error: '허브 연결 비밀값이 설정되지 않았습니다.' };
  if (method !== 'GET') return { ok: false, status: 405, error: '지원하지 않는 요청입니다.' };
  const ts = Number(headers['x-hub-timestamp']);
  const sig = String(headers['x-hub-signature'] || '');
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > SUMMARY_MAX_SKEW_SECONDS) return { ok: false, status: 401, error: '요청 시각이 맞지 않습니다.' };
  const want = summarySignature(secret, ts, pathWithQuery);
  const a = Buffer.from(sig); const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, status: 401, error: '서명이 맞지 않습니다.' };
  return { ok: true };
}
/** 기간 쿼리(from·to 'YYYY-MM-DD', 최대 366일) */
export function summaryRange(searchParams) {
  const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
  const from = searchParams.get('from'); const to = searchParams.get('to');
  if (!valid(from) || !valid(to) || from > to) return null;
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 366) return null;
  return { from, to };
}
