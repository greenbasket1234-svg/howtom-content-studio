// ============================================================
// 로그인 세션 정책 (미사용 자동 로그아웃)
// ------------------------------------------------------------
// - 일정 시간(기본 30분) 아무 조작이 없으면 로그아웃됩니다.
//   시간은 Railway 환경변수 SESSION_IDLE_MINUTES 하나로 바꿀 수 있습니다.
// - 서버가 발급하는 토큰은 "미사용 시간 + 여유 2분"만 유효합니다. 화면을 실제로 쓰는
//   동안에만 브라우저가 /api/auth/refresh로 토큰을 새로 받아 연장하므로, 탭을 열어둔 채
//   자리를 비우거나 토큰이 유출돼도 미사용 시간이 지나면 서버에서 거부됩니다.
// - 계속 사용 중이어도 처음 로그인한 지 SESSION_MAX_SECONDS(7일)가 지나면 다시 로그인합니다.
// - HOWTOM Universe(lib/sessionPolicy.mjs)와 같은 정책·같은 계산입니다. 두 앱의 동작이
//   달라지지 않도록 한쪽을 고치면 다른 쪽도 같이 고쳐 주세요.
// - 회사 직원(대표 포함, 광고주 계정이 아닌 계정)은 미사용 시간 대신 로그인한 뒤 7일 동안 유지됩니다
//   (토큰에 st:1 표시). 유니버스에서 로그아웃·사용 중지·퇴사 처리하면 지금처럼 바로 끊깁니다.
// ============================================================

export const DEFAULT_IDLE_MINUTES = 30;
/** 서버 토큰이 브라우저의 자동 로그아웃보다 조금 더 오래 살아 있도록 주는 여유 시간입니다. */
export const SERVER_GRACE_SECONDS = 120;
/** 계속 사용 중이어도 다시 로그인해야 하는 최대 세션 길이(기존 토큰 유효기간과 같은 7일). */
export const SESSION_MAX_SECONDS = 7 * 24 * 60 * 60;
/** 서버 내부 작업용 짧은 토큰(5분)도 받아들이도록 남겨 둔 값입니다(Universe와 같음). */
export const INTERNAL_TOKEN_SECONDS = 300;

/** SESSION_IDLE_MINUTES 값을 초 단위로 바꿉니다. 비었거나 이상하면 기본 30분, 5분~24시간으로 제한합니다. */
export function resolveIdleSeconds(raw) {
  const minutes = Number(raw);
  if (raw === undefined || raw === null || String(raw).trim() === '' || !Number.isFinite(minutes)) return DEFAULT_IDLE_MINUTES * 60;
  return Math.round(Math.min(24 * 60, Math.max(5, minutes)) * 60);
}

/** 회사 직원 계정의 로그인 유지 시간: 최대 세션 길이와 같은 7일. */
export const STAFF_SESSION_SECONDS = SESSION_MAX_SECONDS;
/** 직원 토큰 표시(st)를 받을 수 있는 계정인지: 광고주(·하우투카 업체) 계정이 아니면 직원입니다. */
export function isStaffAccount(user) {
  if (!user) return false;
  // 콘텐츠제작소의 인증 결과는 type('owner'|'staff'|'advertiser')으로, 유니버스는 isOwner·isAdvertiserAccount로 구분합니다.
  if (typeof user.type === 'string') return user.type === 'owner' || user.type === 'staff';
  return Boolean(user.isOwner || (!user.isAdvertiserAccount && !user.rentcarPartnerId));
}
/** 이 사람에게 쓸 미사용 시간(초): 직원은 7일, 그 밖에는 SESSION_IDLE_MINUTES. */
export function idleSecondsFor(user, idleSeconds) {
  return isStaffAccount(user) ? STAFF_SESSION_SECONDS : idleSeconds;
}
/** 직원이면 토큰에 st:1을 붙이고, 아니면 떼어 냅니다. */
export function withStaffMark(base, user) {
  const { st, ...rest } = base || {};
  return isStaffAccount(user) ? { ...rest, st: 1 } : rest;
}

/** 새 세션 토큰에 넣을 시간 정보를 만듭니다. authTime은 처음 로그인한 시각(연장해도 그대로 유지). */
export function sessionClaims(base, nowSeconds, idleSeconds, authTime = nowSeconds) {
  const exp = Math.min(nowSeconds + idleSeconds + SERVER_GRACE_SECONDS, authTime + SESSION_MAX_SECONDS);
  return { ...base, iat: nowSeconds, exp, auth_time: authTime };
}

/**
 * 토큰 수명이 현재 정책보다 긴지 확인합니다. 이 변경 전에 발급된 7일짜리 토큰은 여기서 걸러져
 * 한 번 다시 로그인하게 됩니다.
 */
export function tokenLifetimeAllowed(payload, idleSeconds) {
  if (!payload || typeof payload.exp !== 'number') return false;
  if (typeof payload.iat !== 'number') return false;
  const base = payload.st === 1 ? Math.max(idleSeconds, STAFF_SESSION_SECONDS) : idleSeconds;
  const allowed = Math.max(base + SERVER_GRACE_SECONDS, INTERNAL_TOKEN_SECONDS) + 60;
  return payload.exp - payload.iat <= allowed;
}

/** 이 토큰으로 연장(refresh)할 수 있는지: 최초 로그인 시각이 있고 최대 세션 길이를 넘지 않았는지. */
export function canRefreshSession(payload, nowSeconds) {
  if (!payload || typeof payload.auth_time !== 'number') return false;
  return nowSeconds - payload.auth_time < SESSION_MAX_SECONDS;
}

/** 로그인/연장/내 정보 응답에 함께 실어 보내는, 브라우저가 쓸 세션 설정입니다. */
export function sessionInfo(idleSeconds) {
  return { idleTimeoutSeconds: idleSeconds };
}
