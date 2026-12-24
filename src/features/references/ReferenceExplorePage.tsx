import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, FolderPlus, Link2, Save, Search, Sparkles, Trash2, Trophy } from 'lucide-react';
import { PageHeader } from '../../components/PageHeader';
import { useAdvertiserContext } from '../../context/AdvertiserContext';
import { adLibraryUrl } from './adLibraryUrl';
import { MetaAdLinkModal } from './MetaAdLinkModal';
import { referencesApi } from './referencesApi';
import type { ReferenceBoard, SavedReference, SearchResult } from './referenceTypes';

const fmt = (v?: string | null) => { if (!v) return '-'; const d = new Date(v); return Number.isNaN(d.getTime()) ? '-' : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`; };
type Platform = 'meta' | 'youtube' | 'instagram' | 'tiktok' | 'threads';
// 탭 순서: 실제로 검색되는 YouTube를 맨 앞(기본)으로 둡니다.
const PLATFORM_LABEL: Record<Platform, string> = { youtube: 'YouTube 영상', instagram: 'Instagram', meta: 'Meta 광고', tiktok: 'TikTok', threads: 'Threads' };
// Meta 광고는 API 검색 대신 광고 라이브러리 웹사이트에서 찾아 링크로 저장합니다.
// (Meta API는 EU 밖 광고 중 사회 이슈·정치 광고만 돌려줘서, 한국 업종 광고는 API로 볼 수 없습니다.)
const LINK_ONLY: Platform[] = ['meta'];

export function ReferenceExplorePage() {
  const navigate = useNavigate();
  const { advertisers, selected } = useAdvertiserContext();
  const selectedId = selected?.id; // '전체 보기'면 undefined
  const [connectorStatus, setConnectorStatus] = useState<{ meta: boolean; youtube: boolean; instagram: boolean; tiktok: boolean; threads: boolean } | null>(null);
  const [platform, setPlatform] = useState<Platform>('youtube');
  const [keyword, setKeyword] = useState('');
  // Instagram: 하우투엠 비즈니스 계정(서버 INSTAGRAM_BUSINESS_ACCOUNT_ID)으로 조회합니다.
  // account = 다른 비즈니스 계정의 최근 게시물, hashtag = 해시태그 인기 게시물
  const [igMode, setIgMode] = useState<'account' | 'hashtag'>('account');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [searchError, setSearchError] = useState('');
  const [saved, setSaved] = useState<SavedReference[]>([]);
  const [boards, setBoards] = useState<ReferenceBoard[]>([]);
  const [boardPickerFor, setBoardPickerFor] = useState('');
  const [notice, setNotice] = useState('');
  const [analyzingId, setAnalyzingId] = useState('');
  const [linkOpen, setLinkOpen] = useState(false);

  useEffect(() => { referencesApi.connectorStatus().then(setConnectorStatus).catch(() => setConnectorStatus({ meta: false, youtube: false, instagram: false, tiktok: false, threads: false })); }, []);
  const loadSaved = () => { referencesApi.list(selectedId).then(setSaved).catch(() => setSaved([])); };
  useEffect(() => { loadSaved(); referencesApi.boards().then(setBoards).catch(() => setBoards([])); }, [selectedId]);
  const platformConfigured = connectorStatus?.[platform];
  const notYetSupported = platform === 'tiktok' || platform === 'threads';
  const linkOnly = LINK_ONLY.includes(platform);
  const openAdLibrary = () => window.open(adLibraryUrl(keyword.trim()), '_blank', 'noopener,noreferrer');

  const runSearch = async () => {
    if (!keyword.trim()) { setSearchError('검색어를 입력하세요.'); return; }
    setSearching(true); setSearchError(''); setResults(null);
    try {
      const res = await referencesApi.search({ platform, keyword: keyword.trim(), mode: platform === 'instagram' ? igMode : undefined });
      if (res.status === 'error') setSearchError(res.error || '검색에 실패했습니다.');
      else setResults(res.results || []);
    } catch (e) { setSearchError(e instanceof Error ? e.message : '검색에 실패했습니다.'); }
    setSearching(false);
  };

  const saveResult = async (r: SearchResult) => {
    const adv = advertisers.find(a => a.id === selectedId);
    try {
      await referencesApi.save({
        advertiserId: adv?.id, platform, externalId: r.externalId, pageName: r.pageName,
        body: r.body, headline: r.headline, description: r.description, cta: r.cta,
        thumbnailUrl: r.thumbnailUrl || undefined, adSnapshotUrl: r.adSnapshotUrl || undefined, startDate: r.startDate || undefined,
        isActive: r.isActive, flightDays: r.flightDays ?? undefined, viewCount: r.viewCount ?? undefined, likeCount: r.likeCount ?? undefined,
      });
      setNotice('저장했습니다.'); loadSaved();
    } catch (e) { setNotice(e instanceof Error ? e.message : '저장하지 못했습니다.'); }
  };
  const removeSaved = async (id: string) => {
    if (!confirm('이 레퍼런스를 삭제할까요?')) return;
    try { await referencesApi.remove(id); loadSaved(); } catch (e) { setNotice(e instanceof Error ? e.message : '삭제하지 못했습니다.'); }
  };
  const addToBoard = async (refId: string, boardId: string) => {
    try { await referencesApi.addToBoard(boardId, refId); setNotice('보드에 담았습니다.'); referencesApi.boards().then(setBoards); }
    catch (e) { setNotice(e instanceof Error ? e.message : '보드에 담지 못했습니다.'); }
    setBoardPickerFor('');
  };
  const runAnalysis = async (r: SavedReference) => {
    setAnalyzingId(r.id);
    try {
      const res = await referencesApi.analyze(r.id);
      setSaved(rows => rows.map(row => row.id === r.id ? { ...row, aiAnalysis: res.analysis } : row));
    } catch (e) { setNotice(e instanceof Error ? e.message : 'AI 분석에 실패했습니다.'); }
    setAnalyzingId('');
  };
  const useForProduction = (ref: SavedReference | SearchResult, route: string) => {
    const params = new URLSearchParams({
      refBody: ref.body || '', refHeadline: ref.headline || '', refDescription: ref.description || '', refCta: ref.cta || '',
    });
    navigate(`${route}?${params.toString()}`);
  };

  return (
    <div className="content-system-page">
      <PageHeader title="레퍼런스 탐색" description="YouTube 영상과 Instagram 게시물을 검색해 저장하고, Meta 광고는 광고 라이브러리에서 찾아 링크로 저장합니다." />
      {notice && <div className="content-notice">{notice}</div>}

      <div className="content-quick-tabs">
        {(Object.keys(PLATFORM_LABEL) as Platform[]).map(p => <button key={p} className={platform === p ? 'active' : ''} onClick={() => { setPlatform(p); setResults(null); setSearchError(''); }}>{PLATFORM_LABEL[p]}{(p === 'tiktok' || p === 'threads') && ' (연동 필요)'}</button>)}
      </div>

      {notYetSupported ? (
        <div className="content-notice" style={{ background: '#f1f5f9', color: 'var(--text-secondary)' }}>
          {platform === 'threads'
            ? 'Threads는 Meta 공식 keyword_search API가 존재하지만, HOWTOM 커넥터가 아직 준비되지 않았습니다(연동 필요). 플랫폼 자체가 불가능한 것은 아닙니다.'
            : 'TikTok Commercial Content API는 현재 EU 지역 데이터만 제공하고 연구자 승인제로 운영되어, 한국 상업 광고주 대상인 HOWTOM에서 바로 사용하기 어렵습니다(연동 필요, 자격·지역 요건 재확인 필요).'}
        </div>
      ) : linkOnly ? (
        <div className="content-notice" style={{ background: '#EEF0FF', color: '#3730A3' }}>
          키워드로 <b>광고 라이브러리에서 보기</b>를 누르면 한국에 게재 중인 Facebook·Instagram 광고가 새 탭에 열립니다.
          마음에 드는 광고는 글을 통째로 복사해 <b>링크로 저장</b>에 붙여 넣으세요.
        </div>
      ) : connectorStatus && platformConfigured === false && (
        <div className="content-notice" style={{ background: '#fef2f2', color: '#b91c1c' }}>
          {platform === 'meta' && <>Meta 광고 라이브러리 연동이 아직 설정되지 않았습니다. 관리자가 신원 확인을 마친 계정의 <code>META_AD_LIBRARY_ACCESS_TOKEN</code>을 등록해야 검색이 가능합니다.</>}
          {platform === 'youtube' && <>YouTube 연동이 아직 설정되지 않았습니다. 관리자가 <code>YOUTUBE_API_KEY</code>(YouTube Data API v3)를 등록해야 검색이 가능합니다.</>}
          {platform === 'instagram' && <>Instagram 연동이 아직 설정되지 않았습니다. 관리자가 <code>META_ACCESS_TOKEN</code>과 <code>INSTAGRAM_BUSINESS_ACCOUNT_ID</code>(하우투엠 비즈니스 계정)를 등록해야 검색이 가능합니다.</>}
        </div>
      )}

      {!notYetSupported && (
        <section className="cs-card content-toolbar">
          {platform === 'instagram' && (
            <div className="cs-tabs" style={{ marginBottom: 0 }} role="tablist" aria-label="Instagram 검색 방식">
              <a href="#" className={igMode === 'account' ? 'active' : ''} onClick={e => { e.preventDefault(); setIgMode('account'); setResults(null); setSearchError(''); }}>계정</a>
              <a href="#" className={igMode === 'hashtag' ? 'active' : ''} onClick={e => { e.preventDefault(); setIgMode('hashtag'); setResults(null); setSearchError(''); }}>해시태그</a>
            </div>
          )}
          <div className="content-search" style={{ flex: 1 }}><Search size={16} /><input value={keyword} onChange={e => setKeyword(e.target.value)} onKeyDown={e => e.key === 'Enter' && (linkOnly ? openAdLibrary() : runSearch())} placeholder={platform === 'instagram' ? (igMode === 'account' ? '비즈니스 계정 아이디 (예: @brand_official)' : '해시태그 (예: 다이어트보조제)') : '검색할 키워드 (예: 다이어트 보조제)'} /></div>
          {linkOnly ? (
            <>
            <a className="cs-btn cs-btn-primary" href={adLibraryUrl(keyword.trim())} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={15} /> 광고 라이브러리에서 보기
            </a>
            <button className="cs-btn" onClick={() => setLinkOpen(true)}><Link2 size={15} /> 링크로 저장</button>
            </>
          ) : (
            <button className="cs-btn cs-btn-primary" onClick={runSearch} disabled={searching || platformConfigured === false}>{searching ? '검색 중...' : '검색'}</button>
          )}
        </section>
      )}
      {searchError && <div className="content-notice" style={{ background: '#fef2f2', color: '#b91c1c' }}>{searchError}</div>}

      {results && (
        <section>
          <h3 style={{ fontSize: 14, margin: '4px 0 10px' }}>검색 결과 {results.length}건</h3>
          <div className="content-reference-grid">
            {results.map(r => (
              <article key={r.externalId} className="cs-card content-reference-card">
                <div className="content-reference-preview" style={{ cursor: 'default' }}>
                  {r.thumbnailUrl ? (
                    <a href={r.adSnapshotUrl || undefined} target="_blank" rel="noreferrer"><img src={r.thumbnailUrl} alt={r.headline} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /></a>
                  ) : r.adSnapshotUrl ? (
                    <a href={r.adSnapshotUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12.5, color: 'var(--accent)', padding: 16, textAlign: 'center' }}><ExternalLink size={22} style={{ marginBottom: 6 }} /><br />원본 보기</a>
                  ) : <span>미리보기 없음</span>}
                </div>
                <div className="content-reference-body">
                  {r.isLongRunning && <span className="content-status good" style={{ alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: 4 }}><Trophy size={12} /> 장기 게재 · {r.flightDays}일째</span>}
                  <b style={{ fontSize: 13 }}>{r.pageName}</b>
                  {r.headline && <p style={{ fontWeight: 650 }}>{r.headline}</p>}
                  <p>{r.body || r.description || '본문 텍스트가 제공되지 않았습니다.'}</p>
                  <small style={{ color: 'var(--text-muted)' }}>
                    {platform === 'youtube'
                      ? <>{r.startDate ? `게시일 ${fmt(r.startDate)}` : ''}{r.viewCount !== null && r.viewCount !== undefined ? ` · 조회수 ${r.viewCount.toLocaleString()}` : ''}{r.likeCount !== null && r.likeCount !== undefined ? ` · 좋아요 ${r.likeCount.toLocaleString()}` : ''}</>
                      : platform === 'instagram'
                      ? <>{r.startDate ? `게시일 ${fmt(r.startDate)}` : ''}{r.likeCount !== null && r.likeCount !== undefined ? ` · 좋아요 ${r.likeCount.toLocaleString()}` : ''}</>
                      : <>{r.startDate ? `시작일 ${fmt(r.startDate)}` : ''} {r.isActive ? '· 게재 중' : '· 종료됨'}{r.flightDays !== null ? ` · ${r.flightDays}일 게재` : ''}</>}
                  </small>
                  <div className="content-card-actions">
                    <button onClick={() => saveResult(r)}><Save size={13} /> 저장</button>
                  </div>
                </div>
              </article>
            ))}
            {!results.length && <div className="content-empty">검색 결과가 없습니다.</div>}
          </div>
        </section>
      )}

      <section>
        <h3 style={{ fontSize: 14, margin: '18px 0 10px' }}>저장한 레퍼런스 {saved.length}건</h3>
        <div className="content-reference-grid">
          {saved.map(r => (
            <article key={r.id} className="cs-card content-reference-card">
              <div className="content-reference-preview" style={{ cursor: 'default' }}>
                {r.thumbnailUrl ? (
                  <a href={r.adSnapshotUrl || undefined} target="_blank" rel="noreferrer"><img src={r.thumbnailUrl} alt={r.headline || ''} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /></a>
                ) : r.adSnapshotUrl ? (
                  <a href={r.adSnapshotUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12.5, color: 'var(--accent)', padding: 16, textAlign: 'center' }}><ExternalLink size={22} style={{ marginBottom: 6 }} /><br />원본 보기</a>
                ) : <span>미리보기 없음</span>}
              </div>
              <div className="content-reference-body">
                {r.flightDays !== null && r.flightDays >= 30 && r.isActive && <span className="content-status good" style={{ alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: 4 }}><Trophy size={12} /> 장기 게재 · {r.platform === 'meta' ? `저장 당시 ${r.flightDays}일째` : `${r.flightDays}일째`}</span>}
                <b style={{ fontSize: 13 }}>{r.pageName || r.advertiserName || '레퍼런스'}</b>
                {r.headline && <p style={{ fontWeight: 650 }}>{r.headline}</p>}
                <p>{r.body || r.description || '-'}</p>
                {r.platform === 'youtube' && r.viewCount !== null && <small style={{ color: 'var(--text-muted)' }}>조회수 {Number(r.viewCount).toLocaleString()}{r.likeCount !== null ? ` · 좋아요 ${Number(r.likeCount).toLocaleString()}` : ''}</small>}
                {r.aiAnalysis && (
                  <div style={{ background: '#f8fafc', borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                    <b style={{ color: 'var(--accent)' }}>후킹: {r.aiAnalysis.hookType}</b>
                    <span>{r.aiAnalysis.keyMessage}</span>
                    <span style={{ color: 'var(--text-muted)' }}>CTA: {r.aiAnalysis.ctaAssessment}</span>
                    {r.aiAnalysis.suggestions.length > 0 && <ul style={{ margin: '2px 0 0', paddingLeft: 16 }}>{r.aiAnalysis.suggestions.map((s, i) => <li key={i}>{s}</li>)}</ul>}
                  </div>
                )}
                {r.boards.length > 0 && <div className="content-tag-row">{r.boards.map(b => <span key={b.boardId}>{b.boardName}</span>)}</div>}
                <div className="content-card-actions" style={{ flexWrap: 'wrap', position: 'relative' }}>
                  <button onClick={() => runAnalysis(r)} disabled={analyzingId === r.id}><Sparkles size={13} /> {analyzingId === r.id ? '분석 중...' : r.aiAnalysis ? '다시 분석' : 'AI 분석'}</button>
                  <button onClick={() => setBoardPickerFor(boardPickerFor === r.id ? '' : r.id)}><FolderPlus size={13} /> 보드에 담기</button>
                  {boardPickerFor === r.id && (
                    <div className="content-ref-picker-pop" style={{ position: 'absolute', top: '100%', left: 0, zIndex: 10, background: '#fff', width: 200 }}>
                      {boards.length ? boards.map(b => <label key={b.id} onClick={() => addToBoard(r.id, b.id)} style={{ cursor: 'pointer' }}>{b.name}</label>) : <small style={{ color: 'var(--text-muted)' }}>보드가 없습니다. "레퍼런스 보드"에서 먼저 만들어주세요.</small>}
                    </div>
                  )}
                  <button onClick={() => useForProduction(r, '/production/ad')}>광고 문구 만들기</button>
                  <button onClick={() => useForProduction(r, '/production/blog')}>블로그 만들기</button>
                  <button onClick={() => useForProduction(r, '/production/video-script')}>영상 대본 만들기</button>
                  <button className="danger" onClick={() => removeSaved(r.id)}><Trash2 size={13} /></button>
                </div>
              </div>
            </article>
          ))}
          {!saved.length && <div className="content-empty">아직 저장한 레퍼런스가 없습니다. 위에서 검색 후 저장해보세요.</div>}
        </div>
      </section>

      {linkOpen && (
        <MetaAdLinkModal
          advertiserId={selectedId}
          advertiserName={selected?.name}
          onClose={() => setLinkOpen(false)}
          onSaved={() => { setLinkOpen(false); setNotice('저장했습니다.'); loadSaved(); }}
        />
      )}
    </div>
  );
}
