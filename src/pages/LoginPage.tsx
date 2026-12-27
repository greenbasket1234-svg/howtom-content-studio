import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { IDLE_LOGOUT_REASON, LOGOUT_REASON_KEY } from '../utils/sessionIdle';

const SSO_ERRORS: Record<string, string> = {
  state: '로그인 요청이 만료됐어요. 다시 눌러 주세요.',
  access_denied: '콘텐츠제작소 사용 권한이 없는 계정이에요. 담당자에게 문의해 주세요.',
  no_plan: '콘텐츠제작소 이용권이 없는 계정이에요. 담당자에게 문의해 주세요.',
  disabled: '유니버스 로그인이 아직 준비되지 않았어요. 이메일·비밀번호로 로그인해 주세요.',
  failed: '유니버스 로그인을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.',
};

export function LoginPage() {
  const { login, finishSso } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // 같은 사이트 안의 경로만 허용합니다(외부 주소로 튕기는 오픈 리다이렉트 방지).
  const rawNext = params.get('next') || '';
  const nextPath = rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/\\') ? rawNext : '/';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // 미사용 자동 로그아웃으로 이 화면에 왔으면 안내를 띄웁니다(로그인에 성공하면 지워집니다).
  const [idleNotice] = useState(() => { try { return localStorage.getItem(LOGOUT_REASON_KEY) === IDLE_LOGOUT_REASON; } catch { return false; } });
  // 유니버스 계정으로 로그인(통합 1단계): 서버에 설정이 있을 때만 버튼을 보여 줍니다.
  const [ssoEnabled, setSsoEnabled] = useState(false);
  const ssoHandled = useRef(false);
  useEffect(() => { fetch('/api/sso/config').then(r => r.json()).then((d: { enabled?: boolean }) => setSsoEnabled(Boolean(d.enabled))).catch(() => {}); }, []);
  useEffect(() => {
    if (ssoHandled.current) return;
    ssoHandled.current = true;
    const ticket = params.get('sso_ticket');
    const reason = params.get('sso_error');
    if (reason) setError(SSO_ERRORS[reason] || SSO_ERRORS.failed);
    if (!ticket) return;
    window.history.replaceState(null, '', '/login');
    setLoading(true);
    finishSso(ticket)
      .then(() => navigate(nextPath, { replace: true }))
      .catch(err => setError(err instanceof Error ? err.message : SSO_ERRORS.failed))
      .finally(() => setLoading(false));
  }, [finishSso, navigate, nextPath, params]);
  const ssoHref = `/sso/start?next=${encodeURIComponent(nextPath)}`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true); setError('');
    try {
      await login(email, password);
      navigate(nextPath, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setLoading(false);
  };

  return (
    <div className="cs-login-wrap">
      <div className="cs-login-shell">
        <section className="cs-login-brand" aria-hidden="false">
          <div className="cs-login-logo">HOWTOM <span>Studio</span></div>
          <div className="cs-login-badge"><i className="cs-login-dot" />AI 콘텐츠 제작소</div>
          <h2>잘 되는 광고를 찾고,<br/><em>AI로 바로 만듭니다</em></h2>
          <p>레퍼런스 수집과 AI 분석, 블로그 원고, 소재 기획까지 한 곳에서.</p>
          <div className="cs-login-chips">
            <span>레퍼런스 수집</span><span>AI 레퍼런스 분석</span><span>블로그 AI 원고</span><span>소재 기획</span>
          </div>
        </section>

        <form className="cs-login-card" onSubmit={submit}>
          <div className="cs-login-eyebrow">HOWTOM Studio · 콘텐츠 제작소</div>
          <h1>로그인</h1>
          <p>발급받은 이메일과 비밀번호로 로그인해 주세요.</p>
          {idleNotice && !error && (
            <div className="cs-error" role="status" style={{ background: 'rgba(59,130,246,.14)', borderColor: 'rgba(147,197,253,.35)', color: '#BFDBFE' }}>
              한동안 사용하지 않아 자동으로 로그아웃되었습니다. 다시 로그인해 주세요.
            </div>
          )}
          {error && <div className="cs-error">{error}</div>}
          <label>이메일<input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="name@company.com" autoComplete="email" required/></label>
          <label>비밀번호<input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="비밀번호" autoComplete="current-password" required/></label>
          <button className="cs-btn cs-btn-primary cs-login-submit" disabled={loading}>{loading ? '로그인 중...' : '로그인'}</button>
          {ssoEnabled && <>
            <div className="cs-login-divider">또는</div>
            <a className="cs-btn cs-login-alt" href={ssoHref}>유니버스 계정으로 바로 로그인</a>
          </>}
          <div className="cs-login-foot">
            <a href="https://howtom.co.kr">howtom.co.kr</a>
            <span>HOWTOM Universe와 같은 계정을 써요</span>
          </div>
        </form>
      </div>
    </div>
  );
}
