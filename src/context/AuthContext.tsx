import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  LOGOUT_REASON_KEY, clearSessionActivity, isSameUserToken, readLastActivity, recordActivity,
  setLogoutReason, storeIdleSeconds, storedSessionIdleExpired,
} from '../utils/sessionIdle';

const TOKEN_KEY = 'cs_token';
const USER_KEY = 'cs_user';

type User = { email: string; name: string; isAdvertiserAccount?: boolean; advertiserId?: string | null };
type SessionInfo = { idleTimeoutSeconds?: number };
type AuthValue = {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  /** 유니버스 계정으로 로그인한 뒤 받은 1회용 입장권을 토큰으로 바꿉니다. */
  finishSso: (ticket: string) => Promise<void>;
  /** reason='idle'이면 로그인 화면에 "사용하지 않아 로그아웃되었습니다" 안내를 띄웁니다. */
  logout: (reason?: unknown) => void;
  /** 사용 중일 때 서버에서 토큰을 새로 받아 로그인을 연장합니다(미사용 자동 로그아웃용). */
  refreshSession: () => Promise<void>;
};

const Ctx = createContext<AuthValue | null>(null);

function clearStoredLogin() {
  try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch { /* ignore */ }
  clearSessionActivity();
}

function initialUser(): User | null {
  let saved: User | null = null;
  try { saved = JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { saved = null; }
  if (!saved) return null;
  // 브라우저를 닫아 둔 사이에 미사용 시간이 지났으면 화면을 열자마자 로그아웃합니다.
  if (storedSessionIdleExpired()) {
    clearStoredLogin();
    setLogoutReason('idle');
    return null;
  }
  if (readLastActivity() === null) recordActivity();
  return saved;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(initialUser);
  const [loading] = useState(false);

  const signIn = useCallback(async (url: string, payload: unknown) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json() as { token?: string; user?: User; error?: string; session?: SessionInfo };
    if (!res.ok || !data.token || !data.user) throw new Error(data.error || '로그인에 실패했습니다.');
    storeIdleSeconds(data.session?.idleTimeoutSeconds);
    recordActivity();
    try { localStorage.removeItem(LOGOUT_REASON_KEY); } catch { /* ignore */ }
    localStorage.setItem(TOKEN_KEY, data.token);
    localStorage.setItem(USER_KEY, JSON.stringify(data.user));
    setUser(data.user);
  }, []);
  const login = useCallback((email: string, password: string) => signIn('/api/login', { email, password }), [signIn]);
  const finishSso = useCallback((ticket: string) => signIn('/api/sso/finish', { ticket }), [signIn]);

  const logout = useCallback((reason?: unknown) => {
    // 버튼의 onClick={logout}처럼 이벤트가 들어올 수 있어 문자열일 때만 사유로 씁니다.
    if (reason === 'idle') setLogoutReason('idle');
    clearStoredLogin();
    setUser(null);
  }, []);

  const refreshSession = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    let res: Response;
    try {
      res = await fetch('/api/auth/refresh', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    } catch { return; } // 네트워크 오류는 다음 조작 때 다시 시도합니다.
    if (res.status === 401) {
      // 그 사이 다른 탭이 이미 연장했다면 그 토큰을 그대로 씁니다.
      if (getToken() !== token) return;
      logout();
      return;
    }
    if (!res.ok) return;
    const data = await res.json().catch(() => null) as { token?: string; session?: SessionInfo } | null;
    if (!data?.token) return;
    if (getToken() !== token) return; // 로그아웃했거나 다른 탭이 먼저 바꿨으면 덮어쓰지 않습니다.
    storeIdleSeconds(data.session?.idleTimeoutSeconds);
    localStorage.setItem(TOKEN_KEY, data.token);
  }, [logout]);

  // 다른 탭에서 로그아웃하거나 다른 계정으로 로그인하면 이 탭도 따라갑니다.
  // 같은 로그인을 연장(토큰 재발급)한 경우는 그대로 둡니다(요청마다 저장된 토큰을 읽습니다).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== TOKEN_KEY) return;
      const next = e.key === null ? getToken() : e.newValue;
      if (!next) { setUser(null); return; }
      if (e.oldValue && isSameUserToken(e.oldValue, next)) return;
      window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return <Ctx.Provider value={{ user, loading, login, finishSso, logout, refreshSession }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('AuthProvider가 필요합니다.');
  return v;
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/** 인증 토큰을 자동으로 포함하는 fetch 헬퍼 - Universe의 apiFetch와 같은 역할을 합니다. */
export async function apiFetch<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers ?? {}) },
  });
  if (res.status === 401) {
    // 요청하는 사이 다른 탭이 토큰을 연장했다면 로그아웃하지 않습니다.
    if (getToken() === token) { clearStoredLogin(); window.location.reload(); }
    throw new Error('인증이 만료되었습니다.');
  }
  const data = await res.json() as T & { error?: string; code?: string };
  if (!res.ok) {
    const err = new Error((data as { error?: string }).error ?? res.statusText) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = (data as { code?: string }).code;
    throw err;
  }
  return data;
}
