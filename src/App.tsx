import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { useAuth } from './context/AuthContext';
import { AdvertiserProvider } from './context/AdvertiserContext';
import { Layout } from './components/Layout';
import { IdleLogoutWatcher } from './components/IdleLogoutWatcher';
import { HomePage } from './pages/HomePage';
import { LoginPage } from './pages/LoginPage';
import { StubPage } from './pages/stub/StubPage';
import { BlogProductionPage } from './features/blog/BlogProductionPage';
import { AutopostProAdminPage } from './features/blog/AutopostProAdminPage';
import { BlogDailyPage } from './features/blog/BlogDailyPage';
import { AdCreationPage } from './features/ad/AdCreationPage';
import { TemplatesPage } from './features/templates/TemplatesPage';
import { DocumentWritingPage } from './features/document/DocumentWritingPage';
import { VideoScriptPage } from './features/videoscript/VideoScriptPage';
import { ProductionLibraryPage } from './features/library/ProductionLibraryPage';
import { ContentCalendarPage } from './features/calendar/ContentCalendarPage';
import { AssetsPage } from './features/assets/AssetsPage';
import { ReferenceExplorePage } from './features/references/ReferenceExplorePage';
import { CompetitorMonitoringPage } from './features/references/CompetitorMonitoringPage';
import { ReferenceBoardsPage } from './features/references/ReferenceBoardsPage';
import { ReferenceSettingsPage } from './features/references/ReferenceSettingsPage';

function RequireAuth({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();
  // 로그인 후 원래 가려던 화면(예: 유니버스 자동화 현황 '관리' → 특정 블로그 글)으로 돌아가도록 경로를 넘깁니다.
  if (!user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={next && next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login'} replace />;
  }
  return (
    <AdvertiserProvider>
      <Layout>{children}</Layout>
    </AdvertiserProvider>
  );
}

function Stub({ title, phase }: { title: string; phase: string }) {
  return <RequireAuth><StubPage title={title} phase={phase} /></RequireAuth>;
}

export default function App() {
  const { user } = useAuth();
  return (
    <>
    {/* 로그인한 동안 화면 조작을 지켜보다가 정해진 시간(기본 30분) 동안 쓰지 않으면 자동 로그아웃합니다. */}
    {user && <IdleLogoutWatcher />}
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<RequireAuth><HomePage /></RequireAuth>} />

      {/* PHASE 2B: 블로그 + 광고 제작만 실제 기능으로 이전. 나머지는 승인 전까지 Stub 유지. */}
      <Route path="/references" element={<RequireAuth><ReferenceExplorePage /></RequireAuth>} />
      <Route path="/references/competitors" element={<RequireAuth><CompetitorMonitoringPage /></RequireAuth>} />
      <Route path="/references/boards" element={<RequireAuth><ReferenceBoardsPage /></RequireAuth>} />
      <Route path="/references/settings" element={<RequireAuth><ReferenceSettingsPage /></RequireAuth>} />

      <Route path="/production/ad" element={<RequireAuth><AdCreationPage /></RequireAuth>} />
      <Route path="/production/blog" element={<RequireAuth><BlogProductionPage /></RequireAuth>} />
      <Route path="/production/blog-daily" element={<RequireAuth><BlogDailyPage /></RequireAuth>} />
      <Route path="/production/image" element={<Stub title="이미지 제작" phase="PHASE 2" />} />
      <Route path="/production/video-script" element={<RequireAuth><VideoScriptPage /></RequireAuth>} />
      <Route path="/production/document" element={<RequireAuth><DocumentWritingPage /></RequireAuth>} />

      <Route path="/library" element={<RequireAuth><ProductionLibraryPage /></RequireAuth>} />
      <Route path="/calendar" element={<RequireAuth><ContentCalendarPage /></RequireAuth>} />
      <Route path="/templates" element={<RequireAuth><TemplatesPage /></RequireAuth>} />

      <Route path="/assets/images" element={<RequireAuth><AssetsPage assetType="image" /></RequireAuth>} />
      <Route path="/assets/videos" element={<RequireAuth><AssetsPage assetType="video" /></RequireAuth>} />
      <Route path="/assets/documents" element={<RequireAuth><AssetsPage assetType="document" /></RequireAuth>} />

      <Route path="/admin/autopost-pro" element={<RequireAuth><AutopostProAdminPage /></RequireAuth>} />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </>
  );
}
