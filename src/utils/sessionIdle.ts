/**
 * 미사용 자동 로그아웃 - 브라우저 쪽 계산 로직입니다.
 *
 * 마지막 조작 시각을 localStorage에 두어 같은 브라우저의 모든 탭이 함께 씁니다.
 * 한 탭에서라도 계속 작업하면 다른 탭도 로그아웃되지 않고, 모든 탭에서 조작이 없으면
 * 서버가 정한 시간(기본 30분)이 지났을 때 모든 탭이 함께 로그아웃됩니다.
 * 자동 새로고침(폴링) 같은 API 요청은 "조작"으로 치지 않습니다.
 */

export const LAST_ACTIVITY_KEY = 'cs_last_activity';
export const IDLE_SECONDS_KEY = 'cs_idle_seconds';
export const LOGOUT_REASON_KEY = 'cs_logout_reason';
export const IDLE_LOGOUT_REASON = 'idle';

/** 서버 설정을 아직 못 받았을 때 쓰는 기본값(서버 기본값과 같은 30분). */
export const DEFAULT_IDLE_SECONDS = 30 * 60;
/** 로그아웃 전에 경고 창을 띄우는 시간. */
export const WARNING_SECONDS = 60;
/** 사용 중일 때 토큰을 연장하는 최소 간격. */
export const REFRESH_MIN_AGE_SECONDS = 60;

export type IdlePhase = 'active' | 'warning' | 'expired';

export function idlePhase(nowMs: number, lastActivityMs: number, idleSeconds: number, warningSeconds = WARNING_SECONDS): IdlePhase {
  const idleMs = nowMs - lastActivityMs;
  if (idleMs >= idleSeconds * 1000) return 'expired';
  if (idleMs >= Math.max(0, idleSeconds - warningSeconds) * 1000) return 'warning';
  return 'active';
}

/** 로그아웃까지 남은 초(0 이상). */
export function secondsUntilLogout(nowMs: number, lastActivityMs: number, idleSeconds: number): number {
  return Math.max(0, Math.ceil((lastActivityMs + idleSeconds * 1000 - nowMs) / 1000));
}

export type TokenClaims = { sub?: string | number; email?: string; iat?: number; exp?: number; auth_time?: number };

export function decodeTokenClaims(token: string | null | undefined): TokenClaims | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(part.length + ((4 - (part.length % 4)) % 4), '=');
    const json = decodeURIComponent(Array.from(atob(b64), c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
    const claims = JSON.parse(json) as TokenClaims;
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

/**
 * 토큰을 연장할지: 토큰을 받은 뒤 사용자가 실제로 조작했고, 받은 지 1분이 지났을 때만.
 * 조작이 없으면 연장하지 않으므로 서버 토큰은 미사용 시간 + 2분 뒤 스스로 만료됩니다.
 */
export function shouldRefreshToken(nowMs: number, claims: TokenClaims | null, lastActivityMs: number, minAgeSeconds = REFRESH_MIN_AGE_SECONDS): boolean {
  if (!claims || typeof claims.iat !== 'number') return false;
  if (typeof claims.exp === 'number' && claims.exp * 1000 <= nowMs) return false;
  const issuedMs = claims.iat * 1000;
  return lastActivityMs > issuedMs && nowMs - issuedMs >= minAgeSeconds * 1000;
}

/** 다른 탭에서 저장된 토큰이 바뀌었을 때, 같은 사람의 연장인지(새로고침 불필요) 확인합니다. */
export function isSameUserToken(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = decodeTokenClaims(a);
  const cb = decodeTokenClaims(b);
  // 콘텐츠 제작소의 관리자·광고주 계정 토큰에는 sub가 없어 이메일로 사람을 구분합니다.
  const ida = ca?.sub ?? ca?.email;
  const idb = cb?.sub ?? cb?.email;
  if (!ca || !cb || ida === undefined || idb === undefined) return false;
  return String(ida) === String(idb) && ca.auth_time !== undefined && ca.auth_time === cb.auth_time;
}

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

export function readLastActivity(): number | null {
  const n = Number(read(LAST_ACTIVITY_KEY));
  return Number.isFinite(n) && n > 0 ? n : null;
}
export function recordActivity(nowMs = Date.now()) { write(LAST_ACTIVITY_KEY, String(nowMs)); }

export function readIdleSeconds(): number {
  const n = Number(read(IDLE_SECONDS_KEY));
  return Number.isFinite(n) && n >= 60 ? n : DEFAULT_IDLE_SECONDS;
}
export function storeIdleSeconds(seconds: unknown) {
  const n = Number(seconds);
  if (Number.isFinite(n) && n >= 60) write(IDLE_SECONDS_KEY, String(Math.round(n)));
}

/** 저장된 마지막 조작 시각 기준으로 이미 미사용 시간이 지났는지(앱을 새로 열었을 때 확인). */
export function storedSessionIdleExpired(nowMs = Date.now()): boolean {
  const last = readLastActivity();
  if (last === null) return false;
  return idlePhase(nowMs, last, readIdleSeconds()) === 'expired';
}

export function setLogoutReason(reason: string) { write(LOGOUT_REASON_KEY, reason); }
export function takeLogoutReason(): string | null {
  const r = read(LOGOUT_REASON_KEY);
  try { localStorage.removeItem(LOGOUT_REASON_KEY); } catch { /* ignore */ }
  return r;
}
export function clearSessionActivity() {
  try { localStorage.removeItem(LAST_ACTIVITY_KEY); } catch { /* ignore */ }
}
