// 유니버스 계정으로 로그인(lib/hubLogin.mjs) 시험
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { createTicketStore, exchangeCode, hubLoginConfig, hubSidClaim, loginCookieHeader, readCookie, readLoginCookie, safeNextPath, startLogin, studioClaimsFromHubUser } from '../../lib/hubLogin.mjs';

const secret = 'k'.repeat(40);
const config = hubLoginConfig({ HUB_CLIENT_SECRET: 'c'.repeat(40), HUB_PUBLIC_URL: 'https://app.howtom.co.kr', STUDIO_PUBLIC_URL: 'https://studio.howtom.co.kr' });

describe('유니버스 로그인 시작·돌아오기', () => {
  it('비밀값이 32자보다 짧으면 꺼짐', () => {
    expect(hubLoginConfig({}).enabled).toBe(false);
    expect(hubLoginConfig({ HUB_CLIENT_SECRET: 'short' }).enabled).toBe(false);
    expect(config.enabled).toBe(true);
    expect(config.redirectUri).toBe('https://studio.howtom.co.kr/sso/callback');
    expect(config.internalUrl).toBe('https://app.howtom.co.kr');
  });
  it('유니버스로 보내는 주소에 PKCE(S256)와 state가 있고, 쿠키로 다시 확인됨', () => {
    const { location, cookieValue } = startLogin(config, secret, '/production/blog', 1000);
    const u = new URL(location);
    expect(u.origin + u.pathname).toBe('https://app.howtom.co.kr/sso/authorize');
    expect(u.searchParams.get('client_id')).toBe('studio');
    expect(u.searchParams.get('redirect_uri')).toBe('https://studio.howtom.co.kr/sso/callback');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    const state = u.searchParams.get('state') as string;
    const saved = readLoginCookie(cookieValue, secret, state, 1100);
    expect(saved?.next).toBe('/production/blog');
    expect(crypto.createHash('sha256').update(saved!.verifier).digest('base64url')).toBe(u.searchParams.get('code_challenge'));
  });
  it('state가 다르거나, 5분이 지났거나, 서명이 바뀐 쿠키는 거절', () => {
    const { location, cookieValue } = startLogin(config, secret, '/', 1000);
    const state = new URL(location).searchParams.get('state') as string;
    expect(readLoginCookie(cookieValue, secret, 'other', 1100)).toBeNull();
    expect(readLoginCookie(cookieValue, secret, state, 1000 + 301)).toBeNull();
    expect(readLoginCookie(cookieValue, 'x'.repeat(40), state, 1100)).toBeNull();
    expect(readLoginCookie(`${cookieValue}x`, secret, state, 1100)).toBeNull();
    expect(readLoginCookie('', secret, state, 1100)).toBeNull();
  });
  it('돌아갈 화면은 같은 사이트 경로만', () => {
    expect(safeNextPath('/a?b=1')).toBe('/a?b=1');
    expect(safeNextPath('//evil.example')).toBe('/');
    expect(safeNextPath('https://evil.example')).toBe('/');
    expect(safeNextPath('/\\evil')).toBe('/');
  });
  it('쿠키는 HttpOnly·SameSite=Lax·/sso 경로만, https면 Secure', () => {
    expect(loginCookieHeader('v', true)).toMatch(/HttpOnly; SameSite=Lax; Max-Age=300; Secure$/);
    expect(loginCookieHeader('v', false)).not.toMatch(/Secure/);
    expect(loginCookieHeader('v', true)).toContain('Path=/sso');
    expect(readCookie('a=1; cs_sso=abc%2E; b=2', 'cs_sso')).toBe('abc.');
  });
});

describe('코드 교환과 스튜디오 토큰 내용', () => {
  it('유니버스에 비밀값·PKCE·주소를 보내고 사용자 정보를 받음', async () => {
    let sent: { url: string; body: Record<string, string> } | null = null;
    const fake = async (url: string, init: { body: string }) => { sent = { url, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ user: { sub: 'u1', email: 'a@b.c', name: '홍', is_owner: false } }), { status: 200 }); };
    const r = await exchangeCode(config, { code: 'C', verifier: 'V' }, fake as unknown as typeof fetch);
    expect(r.user.sub).toBe('u1');
    expect(sent!.url).toBe('https://app.howtom.co.kr/api/hub/sso/token');
    expect(sent!.body).toEqual({ client_id: 'studio', client_secret: 'c'.repeat(40), code: 'C', code_verifier: 'V', redirect_uri: 'https://studio.howtom.co.kr/sso/callback' });
  });
  it('거절되면 이유만 돌려줌', async () => {
    const fake = async () => new Response(JSON.stringify({ error: 'access_denied' }), { status: 403 });
    expect(await exchangeCode(config, { code: 'C', verifier: 'V' }, fake as unknown as typeof fetch)).toEqual({ error: 'access_denied' });
  });
  it('직원은 sub, 대표 비상 계정은 hub_owner(둘 다 aud=studio)', () => {
    expect(studioClaimsFromHubUser({ sub: 'u1', email: 'a@b.c', name: '홍', is_owner: false })).toEqual({ sub: 'u1', email: 'a@b.c', name: '홍', isAdvertiserAccount: false, aud: 'studio', via: 'hub' });
    expect(studioClaimsFromHubUser({ sub: 'u1', email: 'a@b.c', name: '홍', is_owner: false, sid: 'S1' })).toMatchObject({ sub: 'u1', hub_sid: 'S1' });
    expect(studioClaimsFromHubUser({ sub: 'owner', email: 'o@x', name: '대표', is_owner: true, sid: 'S2' })).toMatchObject({ hub_owner: true, hub_sid: 'S2' });
    const o = studioClaimsFromHubUser({ sub: 'owner', email: 'o@x', name: '대표', is_owner: true });
    expect(o).toMatchObject({ hub_owner: true, aud: 'studio' });
    expect('sub' in o).toBe(false);
  });
  it('광고주 토큰에도 유니버스 로그인 번호를 적어 함께 로그아웃됨', () => {
    expect(hubSidClaim({ sub: 'u1', sid: 'S1' })).toEqual({ hub_sid: 'S1' });
    expect(hubSidClaim({ sub: 'u1' })).toEqual({});
  });
  it('입장권은 한 번만, 60초 안에만', () => {
    const store = createTicketStore(60);
    const t = store.put({ token: 'T' }, 0);
    expect(store.take(t, 1000)).toEqual({ token: 'T' });
    expect(store.take(t, 1000)).toBeNull();
    const t2 = store.put({ token: 'T2' }, 0);
    expect(store.take(t2, 61_000)).toBeNull();
  });
});
