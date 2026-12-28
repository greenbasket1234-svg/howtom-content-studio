/**
 * 미사용 자동 로그아웃 테스트
 *  - 서버: 토큰 수명 정책, 연장 가능 여부, 환경변수 해석
 *  - 브라우저: 경고/만료 판정, 연장 조건, 다른 탭 토큰 비교
 */
import { describe, it, expect } from 'vitest';
import {
  resolveIdleSeconds, sessionClaims, tokenLifetimeAllowed, canRefreshSession,
  SERVER_GRACE_SECONDS, SESSION_MAX_SECONDS, INTERNAL_TOKEN_SECONDS,
  STAFF_SESSION_SECONDS, isStaffAccount, idleSecondsFor, withStaffMark,
} from '../../lib/sessionPolicy.mjs';
import { idlePhase, secondsUntilLogout, shouldRefreshToken, decodeTokenClaims, isSameUserToken } from '../utils/sessionIdle';

const IDLE = 30 * 60;
const NOW = 1_800_000_000;

function fakeToken(payload: Record<string, unknown>) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

describe('resolveIdleSeconds (SESSION_IDLE_MINUTES)', () => {
  it('비어 있으면 기본 30분', () => {
    expect(resolveIdleSeconds(undefined)).toBe(1800);
    expect(resolveIdleSeconds('')).toBe(1800);
    expect(resolveIdleSeconds('abc')).toBe(1800);
  });
  it('분 단위 값을 초로 바꿈', () => expect(resolveIdleSeconds('60')).toBe(3600));
  it('5분 미만·24시간 초과는 범위 안으로', () => {
    expect(resolveIdleSeconds('1')).toBe(300);
    expect(resolveIdleSeconds('100000')).toBe(24 * 3600);
  });
});

describe('sessionClaims', () => {
  it('미사용 시간 + 여유 2분 뒤 만료, 최초 로그인 시각 기록', () => {
    const c = sessionClaims({ sub: 'u1' }, NOW, IDLE);
    expect(c.exp).toBe(NOW + IDLE + SERVER_GRACE_SECONDS);
    expect(c.auth_time).toBe(NOW);
    expect(c.sub).toBe('u1');
  });
  it('연장해도 최초 로그인 시각은 유지되고 7일을 넘지 않음', () => {
    const authTime = NOW - SESSION_MAX_SECONDS + 60;
    const c = sessionClaims({ sub: 'u1' }, NOW, IDLE, authTime);
    expect(c.auth_time).toBe(authTime);
    expect(c.exp).toBe(authTime + SESSION_MAX_SECONDS);
  });
});

describe('tokenLifetimeAllowed', () => {
  it('새 세션 토큰은 허용', () => expect(tokenLifetimeAllowed(sessionClaims({}, NOW, IDLE), IDLE)).toBe(true));
  it('예전 7일짜리 토큰은 거부', () => expect(tokenLifetimeAllowed({ iat: NOW, exp: NOW + 7 * 86400 }, IDLE)).toBe(false));
  it('5분짜리 짧은 토큰은 허용 - 미사용 시간을 짧게 잡아도', () => {
    expect(tokenLifetimeAllowed({ iat: NOW, exp: NOW + INTERNAL_TOKEN_SECONDS }, IDLE)).toBe(true);
    expect(tokenLifetimeAllowed({ iat: NOW, exp: NOW + INTERNAL_TOKEN_SECONDS }, 300)).toBe(true);
  });
  it('iat/exp 없는 토큰은 거부', () => {
    expect(tokenLifetimeAllowed({ exp: NOW + 10 }, IDLE)).toBe(false);
    expect(tokenLifetimeAllowed({ iat: NOW }, IDLE)).toBe(false);
  });
});

describe('canRefreshSession', () => {
  it('최초 로그인 7일 이내면 연장 가능', () => expect(canRefreshSession({ auth_time: NOW - 86400 }, NOW)).toBe(true));
  it('7일 지나면 다시 로그인', () => expect(canRefreshSession({ auth_time: NOW - SESSION_MAX_SECONDS }, NOW)).toBe(false));
  it('auth_time 없는 토큰(내부·예전 토큰)은 연장 불가', () => expect(canRefreshSession({ iat: NOW }, NOW)).toBe(false));
});

describe('idlePhase / secondsUntilLogout', () => {
  const last = NOW * 1000;
  it('29분 미만은 사용 중', () => expect(idlePhase(last + 28 * 60_000, last, IDLE)).toBe('active'));
  it('마지막 1분은 경고', () => {
    expect(idlePhase(last + 29 * 60_000, last, IDLE)).toBe('warning');
    expect(secondsUntilLogout(last + 29 * 60_000 + 15_000, last, IDLE)).toBe(45);
  });
  it('30분이 지나면 만료', () => expect(idlePhase(last + 30 * 60_000, last, IDLE)).toBe('expired'));
});

describe('shouldRefreshToken', () => {
  const iat = NOW;
  const claims = { iat, exp: iat + IDLE + SERVER_GRACE_SECONDS };
  it('토큰을 받은 뒤 조작이 있었고 1분 지났으면 연장', () => {
    expect(shouldRefreshToken((iat + 90) * 1000, claims, (iat + 80) * 1000)).toBe(true);
  });
  it('조작이 없으면 연장하지 않음(폴링으로는 연장 안 됨)', () => {
    expect(shouldRefreshToken((iat + 600) * 1000, claims, (iat - 5) * 1000)).toBe(false);
  });
  it('받은 지 1분이 안 됐으면 아직 연장하지 않음', () => {
    expect(shouldRefreshToken((iat + 30) * 1000, claims, (iat + 20) * 1000)).toBe(false);
  });
  it('이미 만료된 토큰은 연장 시도 안 함', () => {
    expect(shouldRefreshToken((claims.exp + 1) * 1000, claims, claims.exp * 1000)).toBe(false);
  });
});

describe('토큰 해석과 다른 탭 비교', () => {
  it('토큰 내용을 읽음', () => {
    expect(decodeTokenClaims(fakeToken({ sub: 'u1', iat: 5, auth_time: 5 }))).toMatchObject({ sub: 'u1', iat: 5 });
    expect(decodeTokenClaims('broken')).toBeNull();
  });
  it('같은 로그인의 연장 토큰은 같은 사용자로 봄', () => {
    expect(isSameUserToken(fakeToken({ sub: 'u1', iat: 1, auth_time: 1 }), fakeToken({ sub: 'u1', iat: 70, auth_time: 1 }))).toBe(true);
  });
  it('sub가 없는 관리자·광고주 토큰은 이메일로 구분', () => {
    expect(isSameUserToken(fakeToken({ email: 'a@x.kr', iat: 1, auth_time: 1 }), fakeToken({ email: 'a@x.kr', iat: 70, auth_time: 1 }))).toBe(true);
    expect(isSameUserToken(fakeToken({ email: 'a@x.kr', iat: 1, auth_time: 1 }), fakeToken({ email: 'b@x.kr', iat: 70, auth_time: 1 }))).toBe(false);
  });
  it('다른 계정이나 새 로그인은 다르게 봄(그 탭은 새로고침)', () => {
    expect(isSameUserToken(fakeToken({ sub: 'u1', iat: 1, auth_time: 1 }), fakeToken({ sub: 'u2', iat: 70, auth_time: 1 }))).toBe(false);
    expect(isSameUserToken(fakeToken({ sub: 'u1', iat: 1, auth_time: 1 }), fakeToken({ sub: 'u1', iat: 70, auth_time: 70 }))).toBe(false);
  });
});

describe('회사 직원 계정 7일 유지', () => {
  it('대표·직원은 직원, 광고주는 아님', () => {
    expect(isStaffAccount({ type: 'owner' })).toBe(true);
    expect(isStaffAccount({ type: 'staff' })).toBe(true);
    expect(isStaffAccount({ type: 'advertiser' })).toBe(false);
    expect(isStaffAccount({ isOwner: false, isAdvertiserAccount: true })).toBe(false);
    expect(isStaffAccount(null)).toBe(false);
  });
  it('직원 토큰은 처음 로그인 뒤 7일에 끝나고, 서버가 받아 줌', () => {
    const c = sessionClaims(withStaffMark({ sub: 'u1' }, { type: 'staff' }), NOW, idleSecondsFor({ type: 'staff' }, IDLE));
    expect(c.st).toBe(1);
    expect(c.exp).toBe(NOW + SESSION_MAX_SECONDS);
    expect(tokenLifetimeAllowed(c, IDLE)).toBe(true);
  });
  it('연장해도 처음 로그인 뒤 7일을 넘지 않음', () => {
    const authTime = NOW - 3 * 86400;
    const c = sessionClaims(withStaffMark({ email: 'a' }, { type: 'owner' }), NOW, STAFF_SESSION_SECONDS, authTime);
    expect(c.exp).toBe(authTime + SESSION_MAX_SECONDS);
  });
  it('광고주 토큰에는 st가 붙지 않고 30분 그대로', () => {
    const base = withStaffMark({ email: 'a', st: 1 }, { type: 'advertiser' });
    expect('st' in base).toBe(false);
    expect(sessionClaims(base, NOW, idleSecondsFor({ type: 'advertiser' }, IDLE)).exp).toBe(NOW + IDLE + SERVER_GRACE_SECONDS);
    expect(tokenLifetimeAllowed({ iat: NOW, exp: NOW + SESSION_MAX_SECONDS }, IDLE)).toBe(false);
  });
});
