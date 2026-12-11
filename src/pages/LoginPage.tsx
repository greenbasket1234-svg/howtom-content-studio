import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // 같은 사이트 안의 경로만 허용합니다(외부 주소로 튕기는 오픈 리다이렉트 방지).
  const rawNext = params.get('next') || '';
  const nextPath = rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/\\') ? rawNext : '/';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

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
          <p>유니버스와 같은 관리자 계정으로 로그인합니다.</p>
          {error && <div className="cs-error">{error}</div>}
          <label>이메일<input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="name@howtom.co.kr" autoComplete="email" required/></label>
          <label>비밀번호<input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="비밀번호" autoComplete="current-password" required/></label>
          <button className="cs-btn cs-btn-primary cs-login-submit" disabled={loading}>{loading ? '로그인 중...' : '로그인'}</button>
          <div className="cs-login-foot">
            <a href="https://howtom.co.kr">howtom.co.kr</a>
            <span>HOWTOM Universe와 계정 공유</span>
          </div>
        </form>
      </div>
    </div>
  );
}
