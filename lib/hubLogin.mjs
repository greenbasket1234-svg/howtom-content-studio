/**
 * lib/hubLogin.mjs – '유니버스 계정으로 로그인'(허브 SSO) 콘텐츠제작소 쪽
 *
 * 1) GET /sso/start      : 무작위 state·PKCE 값을 서명 쿠키(5분)에 두고 유니버스 /sso/authorize 로 보냅니다.
 * 2) GET /sso/callback   : 쿠키의 state와 맞는지 보고, 서버끼리 유니버스 /api/hub/sso/token 에 코드를 바꿔 사용자 정보를 받습니다.
 *                          그 사용자로 스튜디오 자기 토큰을 만들고 1회용 입장권(60초)을 붙여 / 로 보냅니다.
 * 3) POST /api/sso/finish: 화면이 입장권을 토큰으로 바꿉니다(일반 로그인 응답과 같은 모양).
 * 유니버스 쪽 규칙은 howtomuniverse 의 lib/hub/sso.mjs 와 같습니다.
 */
import crypto from 'node:crypto';

export const SSO_COOKIE = 'cs_sso';
export const SSO_COOKIE_SECONDS = 300;
export const SSO_TICKET_SECONDS = 60;
export const SSO_CLIENT_ID = 'studio';
const CLIENT_SECRET_MIN = 32;

const b64u = buf => Buffer.from(buf).toString('base64url');
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(`howtom:studio-sso:${text}`).digest('base64url');
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? '')); const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Railway 변수에서 SSO 설정을 읽습니다. 비밀값이 없으면 꺼져 있습니다(일반 로그인만). */
export function hubLoginConfig(env = process.env) {
  const secret = String(env.HUB_CLIENT_SECRET || '');
  const publicUrl = String(env.HUB_PUBLIC_URL || 'https://app.howtom.co.kr').replace(/\/+$/, '');
  const internalUrl = String(env.HUB_INTERNAL_URL || publicUrl).replace(/\/+$/, '');
  const selfUrl = String(env.STUDIO_PUBLIC_URL || 'https://studio.howtom.co.kr').replace(/\/+$/, '');
  return { enabled: secret.length >= CLIENT_SECRET_MIN, secret, publicUrl, internalUrl, selfUrl, redirectUri: `${selfUrl}/sso/callback` };
}

/** 같은 사이트 안의 경로만(외부 주소로 튕기는 오픈 리다이렉트 방지) */
export function safeNextPath(raw) {
  const s = String(raw || '');
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') && s.length <= 300 ? s : '/';
}

/** /sso/start: 유니버스로 보낼 주소와 쿠키 값 */
export function startLogin(config, signSecret, next, nowSeconds = Math.floor(Date.now() / 1000)) {
  const state = b64u(crypto.randomBytes(24));
  const verifier = b64u(crypto.randomBytes(48));
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const body = b64u(JSON.stringify({ s: state, v: verifier, n: safeNextPath(next), e: nowSeconds + SSO_COOKIE_SECONDS }));
  const cookieValue = `${body}.${hmac(signSecret, body)}`;
  const u = new URL(`${config.publicUrl}/sso/authorize`);
  u.searchParams.set('client_id', SSO_CLIENT_ID);
  u.searchParams.set('redirect_uri', config.redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return { location: u.toString(), cookieValue };
}

/** 쿠키를 읽어 서명·시간·state를 확인합니다. 맞지 않으면 null. */
export function readLoginCookie(cookieValue, signSecret, state, nowSeconds = Math.floor(Date.now() / 1000)) {
  const [body, sig, extra] = String(cookieValue || '').split('.');
  if (!body || !sig || extra !== undefined || !safeEqual(sig, hmac(signSecret, body))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || typeof data.e !== 'number' || data.e < nowSeconds) return null;
  if (!state || !safeEqual(String(data.s), String(state))) return null;
  return { verifier: String(data.v), next: safeNextPath(data.n) };
}

export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
export function loginCookieHeader(value, secure, maxAge = SSO_COOKIE_SECONDS) {
  return `${SSO_COOKIE}=${encodeURIComponent(value)}; Path=/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** 유니버스에 코드를 사용자 정보로 바꿉니다(서버끼리). */
export async function exchangeCode(config, { code, verifier }, fetchImpl = fetch) {
  const res = await fetchImpl(`${config.internalUrl}/api/hub/sso/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: SSO_CLIENT_ID, client_secret: config.secret, code, code_verifier: verifier, redirect_uri: config.redirectUri }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.user?.sub) return { error: data?.error || `hub_${res.status}` };
  return { user: data.user };
}

/** hub_sid: 넘겨준 유니버스 로그인 번호. 유니버스에서 로그아웃하면 이 번호로 스튜디오 로그인도 끊깁니다. */
export function hubSidClaim(user) {
  return typeof user.sid === 'string' && user.sid ? { hub_sid: user.sid.slice(0, 100) } : {};
}

/** 유니버스 사용자 → 스튜디오 토큰에 넣을 값. 대표 비상 계정은 hub_owner(스튜디오 자기 비밀키로 서명된 것만 인정). */
export function studioClaimsFromHubUser(user) {
  const sid = hubSidClaim(user);
  if (user.is_owner) return { hub_owner: true, email: user.email || '', name: user.name || '', aud: 'studio', via: 'hub', ...sid };
  return { sub: String(user.sub), email: user.email || '', name: user.name || '', isAdvertiserAccount: false, aud: 'studio', via: 'hub', ...sid };
}

/** 1회용 입장권(메모리, 60초). 스튜디오는 서버 1대라 메모리로 충분합니다. */
export function createTicketStore(seconds = SSO_TICKET_SECONDS) {
  const tickets = new Map();
  const sweep = now => { for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k); };
  return {
    put(value, now = Date.now()) {
      sweep(now);
      const ticket = b64u(crypto.randomBytes(24));
      tickets.set(ticket, { value, exp: now + seconds * 1000 });
      return ticket;
    },
    take(ticket, now = Date.now()) {
      sweep(now);
      const hit = tickets.get(String(ticket || ''));
      if (!hit) return null;
      tickets.delete(String(ticket));
      return hit.value;
    },
  };
}

/** 로그인 화면에 보여 줄 실패 이유 */
export const SSO_ERROR_MESSAGE = {
  state: '로그인 요청이 만료됐어요. 다시 눌러 주세요.',
  access_denied: '콘텐츠제작소 사용 권한이 없는 계정이에요. 담당자에게 문의해 주세요.',
  no_plan: '콘텐츠제작소 이용권이 없는 계정이에요. 담당자에게 문의해 주세요.',
  disabled: '유니버스 로그인이 아직 준비되지 않았어요. 이메일·비밀번호로 로그인해 주세요.',
  failed: '유니버스 로그인을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.',
};
