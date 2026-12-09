import { Link } from 'react-router-dom';
import { Archive, ArrowRight, Megaphone, PenLine, Search, Sparkles, Video } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useAdvertiserContext } from '../context/AdvertiserContext';

const QUICK = [
  { to: '/references', icon: Search, title: '레퍼런스 찾기', desc: 'Meta 광고 라이브러리·인스타그램·유튜브에서 잘 되는 광고를 모읍니다.' },
  { to: '/production/blog', icon: PenLine, title: '블로그 만들기', desc: '업종에 맞는 블로그 원고 초안을 AI가 씁니다.' },
  { to: '/production/ad', icon: Megaphone, title: '광고 만들기', desc: '레퍼런스를 바탕으로 광고 문구와 소재를 기획합니다.' },
  { to: '/production/video-script', icon: Video, title: '영상 대본 만들기', desc: '릴스·쇼츠용 영상 대본을 만듭니다.' },
];

const FLOW = ['레퍼런스 수집', 'AI 분석', '제작', '보관·일정 관리'];

export function HomePage() {
  const { user } = useAuth();
  const { selected, isAllSelected, advertisers } = useAdvertiserContext();

  const scope = isAllSelected
    ? `전체 광고주${advertisers.length ? ` ${advertisers.length}곳` : ''}`
    : selected
      ? selected.name
      : '등록된 광고주 없음';

  return (
    <div className="cs-home">
      <section className="cs-home-hero">
        <div>
          <div className="cs-home-eyebrow"><Sparkles size={14} /> HOWTOM Studio · 콘텐츠 제작소</div>
          <h1>안녕하세요, {user?.name || '관리자'}님!</h1>
          <p>잘 되는 광고를 찾고, AI로 바로 만듭니다.</p>
        </div>
        <div className="cs-home-scope"><span>현재 범위</span><b>{scope}</b></div>
      </section>

      <h2 className="cs-home-title">무엇을 만들까요?</h2>
      <div className="cs-quick-grid">
        {QUICK.map(({ to, icon: Icon, title, desc }) => (
          <Link key={to} className="cs-quick-btn" to={to}>
            <span className="cs-quick-icon"><Icon size={20} /></span>
            <b>{title}</b>
            <small>{desc}</small>
            <span className="cs-quick-go">시작하기 <ArrowRight size={14} /></span>
          </Link>
        ))}
      </div>

      <section className="cs-card cs-home-flow">
        <div>
          <h2>Studio 작업 흐름</h2>
          <p>만든 결과물은 모두 제작물 보관함에 쌓이고, 콘텐츠 캘린더에서 일정을 관리합니다.</p>
        </div>
        <ol>
          {FLOW.map((step, i) => <li key={step}><em>{String(i + 1).padStart(2, '0')}</em>{step}</li>)}
        </ol>
        <Link className="cs-btn" to="/library"><Archive size={15} /> 제작물 보관함 열기</Link>
      </section>
    </div>
  );
}
