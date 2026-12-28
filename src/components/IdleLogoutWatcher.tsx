import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken, useAuth } from '../context/AuthContext';
import { createPortal } from 'react-dom';
import {
  IDLE_LOGOUT_REASON, LAST_ACTIVITY_KEY, decodeTokenClaims, idlePhase, readIdleSeconds, readLastActivity,
  recordActivity, secondsUntilLogout, shouldRefreshToken,
} from '../utils/sessionIdle';

const ACTIVITY_EVENTS = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
/** 마우스 이동처럼 잦은 조작은 5초에 한 번만 기록합니다. */
const ACTIVITY_WRITE_INTERVAL_MS = 5000;
/** 여러 탭이 동시에 연장 요청을 보내지 않도록 잠깐 잡아두는 시간. */
const REFRESH_LOCK_KEY = 'cs_refresh_lock';
const REFRESH_LOCK_MS = 15000;

/** 미사용 시간을 읽기 쉬운 말로: 하루 이상이면 '7일', 아니면 '30분'. */
function idleLengthLabel(seconds: number) {
  return seconds >= 86400 ? `${Math.round(seconds / 86400)}일` : `${Math.round(seconds / 60)}분`;
}

function storedToken() {
  try { return getToken(); } catch { return null; }
}

/**
 * 로그인한 동안 화면 조작을 지켜보다가, 모든 탭에서 정해진 시간(기본 30분) 동안 조작이 없으면
 * 1분 전에 경고를 띄우고 자동으로 로그아웃합니다. 조작이 있으면 1분에 한 번쯤 로그인을 연장합니다.
 */
export function IdleLogoutWatcher() {
  const { logout, refreshSession } = useAuth();
  const [remaining, setRemaining] = useState<number | null>(null);
  const lastWrite = useRef(0);
  const refreshing = useRef(false);
  const loggedOut = useRef(false);

  const doLogout = useCallback(() => {
    if (loggedOut.current) return;
    loggedOut.current = true;
    logout(IDLE_LOGOUT_REASON);
  }, [logout]);

  const maybeRefresh = useCallback((now: number, last: number) => {
    if (refreshing.current) return;
    if (!shouldRefreshToken(now, decodeTokenClaims(storedToken()), last)) return;
    try {
      const lock = Number(localStorage.getItem(REFRESH_LOCK_KEY));
      if (Number.isFinite(lock) && now - lock < REFRESH_LOCK_MS) return;
      localStorage.setItem(REFRESH_LOCK_KEY, String(now));
    } catch { /* ignore */ }
    refreshing.current = true;
    void refreshSession().finally(() => { refreshing.current = false; });
  }, [refreshSession]);

  const tick = useCallback(() => {
    if (loggedOut.current) return;
    const now = Date.now();
    let last = readLastActivity();
    if (last === null) { recordActivity(now); last = now; }
    const idleSeconds = readIdleSeconds();
    const phase = idlePhase(now, last, idleSeconds);
    if (phase === 'expired') { doLogout(); return; }
    setRemaining(phase === 'warning' ? secondsUntilLogout(now, last, idleSeconds) : null);
    if (phase === 'active') maybeRefresh(now, last);
  }, [doLogout, maybeRefresh]);

  useEffect(() => {
    const onActivity = () => {
      const now = Date.now();
      const last = readLastActivity();
      // 잠든 탭을 깨운 첫 조작이 이미 지난 시간을 되살리지 않도록, 기록 전에 만료부터 확인합니다.
      if (last !== null && idlePhase(now, last, readIdleSeconds()) === 'expired') { doLogout(); return; }
      if (now - lastWrite.current < ACTIVITY_WRITE_INTERVAL_MS) return;
      lastWrite.current = now;
      recordActivity(now);
      tick();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    ACTIVITY_EVENTS.forEach(ev => window.addEventListener(ev, onActivity, { passive: true, capture: true }));
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', tick);
    // 다른 탭에서 조작하면 이 탭의 경고 창도 바로 닫히도록 합니다.
    const onStorage = (e: StorageEvent) => { if (e.key === LAST_ACTIVITY_KEY) tick(); };
    window.addEventListener('storage', onStorage);
    const timer = window.setInterval(tick, 1000);
    tick();
    return () => {
      ACTIVITY_EVENTS.forEach(ev => window.removeEventListener(ev, onActivity, { capture: true }));
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', tick);
      window.removeEventListener('storage', onStorage);
      window.clearInterval(timer);
    };
  }, [tick, doLogout]);

  if (remaining === null) return null;

  const keepUsing = () => {
    const now = Date.now();
    lastWrite.current = now;
    recordActivity(now);
    setRemaining(null);
    maybeRefresh(now, now);
  };

  return createPortal(
      <div className="modal-backdrop" style={{ zIndex: 5000 }} role="alertdialog" aria-modal="true" aria-labelledby="idle-logout-title">
        <div className="modal-card" style={{ width: 'min(400px, 100%)' }}>
          <h3 id="idle-logout-title" style={{ margin: '0 0 10px' }}>곧 자동으로 로그아웃됩니다</h3>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            {idleLengthLabel(readIdleSeconds())} 동안 사용하지 않아 <b>{remaining}초</b> 뒤 로그아웃됩니다.
          </p>
          <div className="modal-actions">
            <button type="button" className="btn secondary" onClick={doLogout}>지금 로그아웃</button>
            <button type="button" className="btn primary" onClick={keepUsing} autoFocus>계속 사용</button>
          </div>
        </div>
      </div>,
    document.body,
  );
}
