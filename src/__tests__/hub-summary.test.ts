// 유니버스 통합 대시보드 요약 API 서명 확인
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { signSummaryRequest, summaryRange, verifySummaryRequest } from '../../lib/hubSummarySign.mjs';

const secret = 's'.repeat(48);
const path = '/api/hub-summary?from=2026-12-01&to=2026-12-26';
const lower = h => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

test('맞는 서명은 통과', () => {
  const now = 1_800_000_000;
  const h = lower(signSummaryRequest(secret, path, now));
  assert.deepEqual(verifySummaryRequest({ secret, headers: h, method: 'GET', pathWithQuery: path, nowSeconds: now + 10 }), { ok: true });
});
test('비밀값·경로·시각이 틀리면 거절', () => {
  const now = 1_800_000_000;
  const h = lower(signSummaryRequest(secret, path, now));
  assert.equal(verifySummaryRequest({ secret: 'x'.repeat(48), headers: h, method: 'GET', pathWithQuery: path, nowSeconds: now }).status, 401);
  assert.equal(verifySummaryRequest({ secret, headers: h, method: 'GET', pathWithQuery: path.replace('26', '27'), nowSeconds: now }).status, 401);
  assert.equal(verifySummaryRequest({ secret, headers: h, method: 'GET', pathWithQuery: path, nowSeconds: now + 301 }).status, 401);
  assert.equal(verifySummaryRequest({ secret, headers: {}, method: 'GET', pathWithQuery: path, nowSeconds: now }).status, 401);
  assert.equal(verifySummaryRequest({ secret, headers: h, method: 'POST', pathWithQuery: path, nowSeconds: now }).status, 405);
  assert.equal(verifySummaryRequest({ secret: '', headers: h, method: 'GET', pathWithQuery: path, nowSeconds: now }).status, 503);
});
test('기간 확인', () => {
  assert.deepEqual(summaryRange(new URLSearchParams('from=2026-12-01&to=2026-12-26')), { from: '2026-12-01', to: '2026-12-26' });
  assert.equal(summaryRange(new URLSearchParams('from=2026-12-26&to=2026-12-01')), null);
  assert.equal(summaryRange(new URLSearchParams('from=2024-01-01&to=2026-12-01')), null);
  assert.equal(summaryRange(new URLSearchParams('from=x&to=2026-12-01')), null);
});
