import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  Archive, Bot, CalendarDays, Eye, FileText, FolderOpen, Home, Layers, LayoutGrid,
  LogOut, Megaphone, PenLine, Search, SlidersHorizontal, Sunrise, Video, type LucideIcon,
} from 'lucide-react';
import { AppSwitcher } from './AppSwitcher';
import { useAuth } from '../context/AuthContext';
import { ALL_ADVERTISERS_ID, useAdvertiserContext } from '../context/AdvertiserContext';
import { blogDailyApi, DAILY_UNSEEN_EVENT } from '../features/blog/blogDailyApi';

type NavItem = {
  to: string;
  label: string;
  icon: LucideIcon;
  /** 이 경로로 시작하는 주소에서도 활성 표시 (예: /assets/images, /assets/videos) */
  matchPrefix?: string;
  /** 내부 운영 메뉴: 광고주 계정에는 숨깁니다. */
  adminOnly?: boolean;
  /** 새 글 수 배지를 붙일 메뉴 */
  badge?: 'dailyUnseen';
};

// 2026-12 메뉴 정리: 17개 → 12개.
// - '이미지 제작'(아직 준비 중인 화면)은 메뉴에서 숨김. 주소(/production/image)는 그대로 남아 있습니다.
// - 자산 '이미지/영상/문서' 3개 메뉴 → '자산' 1개로 합치고, 화면 안의 탭으로 전환합니다.
// - '수집 설정'과 '오토포스트 Pro 관리'는 맨 아래 '설정'으로 모았습니다.
const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  { label: '', items: [{ to: '/', label: '홈', icon: Home }] },
  { label: '레퍼런스', items: [
    { to: '/references', label: '레퍼런스 탐색', icon: Search },
    { to: '/references/competitors', label: '경쟁사 모니터링', icon: Eye },
    { to: '/references/boards', label: '레퍼런스 보드', icon: LayoutGrid },
  ] },
  { label: '제작', items: [
    { to: '/production/blog', label: '블로그 제작', icon: PenLine },
    { to: '/production/blog-daily', label: '매일 자동 글', icon: Sunrise, badge: 'dailyUnseen' },
    { to: '/production/ad', label: '광고 제작', icon: Megaphone },
    { to: '/production/video-script', label: '영상 대본', icon: Video },
    { to: '/production/document', label: '문서 작성', icon: FileText },
  ] },
  { label: '보관·일정', items: [
    { to: '/library', label: '제작물 보관함', icon: Archive },
    { to: '/calendar', label: '콘텐츠 캘린더', icon: CalendarDays },
    { to: '/templates', label: '템플릿', icon: Layers },
    { to: '/assets/images', label: '자산', icon: FolderOpen, matchPrefix: '/assets' },
  ] },
  { label: '설정', items: [
    { to: '/references/settings', label: '레퍼런스 수집 설정', icon: SlidersHorizontal },
    { to: '/admin/autopost-pro', label: '오토포스트 Pro', icon: Bot, adminOnly: true },
  ] },
];

function Brand() {
  return (
    <div className="cs-brand">
      <span className="cs-brand-mark" aria-hidden="true">S</span>
      <span className="cs-brand-text">
        <b>HOWTOM</b>
        <small>Studio · 콘텐츠 제작소</small>
      </span>
    </div>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const { advertisers, selectedId, setSelectedId, loading, isAdvertiserAccount, selected } = useAdvertiserContext();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // '매일 자동 글'에 아직 안 본 새 글 수를 표시합니다(5분마다, 화면을 옮길 때, 글을 확인했을 때 다시 셉니다).
  const [dailyUnseen, setDailyUnseen] = useState(0);
  useEffect(() => {
    let alive = true;
    const refresh = () => { blogDailyApi.unseen().then(n => { if (alive) setDailyUnseen(n); }).catch(() => {}); };
    refresh();
    const timer = setInterval(refresh, 5 * 60_000);
    window.addEventListener(DAILY_UNSEEN_EVENT, refresh);
    return () => { alive = false; clearInterval(timer); window.removeEventListener(DAILY_UNSEEN_EVENT, refresh); };
  }, [pathname]);

  // 광고주 계정은 내부 운영 메뉴(adminOnly)만 빼고 나머지는 모두 표시합니다.
  const navGroups = NAV_GROUPS
    .map(g => ({ ...g, items: g.items.filter(item => !(item.adminOnly && user?.isAdvertiserAccount)) }))
    .filter(g => g.items.length > 0);

  const nav = (
    <nav className="cs-nav">
      {navGroups.map((group, i) => (
        <div key={i}>
          {group.label && <div className="cs-nav-group-label">{group.label}</div>}
          {group.items.map(item => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) => (isActive || (item.matchPrefix && pathname.startsWith(item.matchPrefix)) ? 'active' : '')}
              >
                <Icon size={17} strokeWidth={1.9} aria-hidden="true" />
                <span>{item.label}</span>
                {item.badge === 'dailyUnseen' && dailyUnseen > 0 && (
                  <span aria-label={`새 글 ${dailyUnseen}편`} style={{ marginLeft: 'auto', background: '#7c3aed', color: '#fff', borderRadius: 999, fontSize: 11, fontWeight: 700, padding: '1px 7px' }}>{dailyUnseen}</span>
                )}
              </NavLink>
            );
          })}
        </div>
      ))}
    </nav>
  );

  const account = (
    <div className="cs-sidebar-account">
      <span className="cs-avatar" aria-hidden="true">{(user?.name || '관').slice(0, 1)}</span>
      <span className="cs-account-text"><b>{user?.name || '관리자'}</b><small>{user?.email}</small></span>
      <button type="button" className="cs-icon-btn" onClick={() => { logout(); navigate('/login'); }} aria-label="로그아웃" title="로그아웃">
        <LogOut size={16} />
      </button>
    </div>
  );

  return (
    <div className="cs-shell">
      <aside className="cs-sidebar">
        <Brand />
        {nav}
        {account}
      </aside>

      {mobileNavOpen && (
        <div className="cs-mobile-nav-backdrop" onClick={() => setMobileNavOpen(false)}>
          <aside className="cs-mobile-nav" onClick={e => e.stopPropagation()}>
            <div className="cs-mobile-nav-head">
              <Brand />
              <button type="button" onClick={() => setMobileNavOpen(false)} aria-label="메뉴 닫기">×</button>
            </div>
            {nav}
            {account}
          </aside>
        </div>
      )}

      <div className="cs-main">
        <header className="cs-topbar">
          <div className="cs-topbar-left">
            <button className="cs-mobile-menu-btn" type="button" onClick={() => setMobileNavOpen(true)} aria-label="메뉴 열기">☰</button>
            <AppSwitcher />
          </div>
          <div className="cs-topbar-actions">
            {isAdvertiserAccount
              ? <span className="cs-advertiser-badge">{selected?.name || '내 광고주'}</span>
              : <select className="cs-select" value={selectedId} onChange={e => setSelectedId(e.target.value)} disabled={loading} aria-label="광고주 선택">
                  <option value={ALL_ADVERTISERS_ID}>{loading ? '전체 보기 · 불러오는 중...' : `전체 보기${advertisers.length ? ` (${advertisers.length})` : ''}`}</option>
                  {advertisers.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
            }
            <button className="cs-btn cs-topbar-logout" onClick={() => { logout(); navigate('/login'); }}>로그아웃</button>
          </div>
        </header>
        <main className="cs-content">{children}</main>
      </div>
    </div>
  );
}
