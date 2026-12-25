import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Check, ClipboardCopy, Eye, EyeOff, Hash, PenLine, Play, Save, Send } from 'lucide-react';
import { PageHeader } from '../../components/PageHeader';
import { apiFetch } from '../../context/AuthContext';
import { ALL_ADVERTISERS_ID, useAdvertiserContext } from '../../context/AdvertiserContext';
import { blogDailyApi, notifyDailyUnseenChanged, type DailyPlan, type DailyPlanInput, type DailyPost } from './blogDailyApi';
import { BlogScheduleCard } from './BlogScheduleCard';
import { blocksToHtml, copyPlain, copyRich, tagsLine } from './blogCopy';

const LENGTHS: { value: DailyPlan['length']; label: string }[] = [
  { value: 'short', label: '짧게 (700~900자)' },
  { value: 'medium', label: '보통 (1,100~1,500자)' },
  { value: 'long', label: '길게 (1,800~2,400자)' },
];

type Form = { industry: string; keyword: string; region: string; perDay: number; hourKst: number; length: DailyPlan['length']; topicsText: string; enabled: boolean };
const emptyForm = (industry = ''): Form => ({ industry, keyword: '', region: '', perDay: 1, hourKst: 7, length: 'medium', topicsText: '', enabled: true });

function planToForm(p: DailyPlan): Form {
  return { industry: p.industry, keyword: p.keyword, region: p.region, perDay: p.perDay, hourKst: p.hourKst, length: p.length, topicsText: p.customTopics.join('\n'), enabled: p.enabled };
}
function lastRunText(p: DailyPlan): string {
  const r = p.lastRun;
  if (!r) return p.enabled ? `매일 오전 ${p.hourKst}시에 처음 만들어요.` : '꺼져 있어요.';
  const when = new Date(r.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  if (r.stopped) return `${when}: ${r.message}`;
  if (r.failed && !r.complete) return `${when}: ${r.message || '만들지 못했어요.'}${p.enabled && (r.attempts || 0) < 3 ? ' 1시간 뒤 다시 시도해요(하루 3번까지).' : ''}`;
  return `${when}: 새 글 ${r.created}편을 만들었어요.`;
}
function statusChip(post: DailyPost) {
  if (post.status === 'published' || post.publishedUrl) return <span className="content-status" style={{ background: '#dcfce7', color: '#166534' }}>발행 완료</span>;
  if (!post.seenAt) return <span className="content-status" style={{ background: '#ede9fe', color: '#5b21b6' }}>새 글</span>;
  return <span className="content-status">확인함</span>;
}

export function BlogDailyPage() {
  const { advertisers, selectedId, selected, isAdvertiserAccount } = useAdvertiserContext();
  const advertiserId = selectedId !== ALL_ADVERTISERS_ID ? selectedId : '';
  const [plans, setPlans] = useState<DailyPlan[]>([]);
  const [generationConfigured, setGenerationConfigured] = useState(true);
  const [hours, setHours] = useState({ min: 5, max: 12 });
  const [maxPerDay, setMaxPerDay] = useState(3);
  const [form, setForm] = useState<Form>(emptyForm());
  const [posts, setPosts] = useState<DailyPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [paidOnly, setPaidOnly] = useState('');
  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const [openPreview, setOpenPreview] = useState<string>('');
  const [publishUrl, setPublishUrl] = useState<Record<string, string>>({});

  const plan = useMemo(() => plans.find(p => p.advertiserId === advertiserId) || null, [plans, advertiserId]);
  const showToast = (message: string, tone: 'ok' | 'error' = 'ok') => setToast({ message, tone });
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), toast.tone === 'ok' ? 2200 : 5000); return () => clearTimeout(t); }, [toast]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [p, list] = await Promise.all([blogDailyApi.plans(), blogDailyApi.posts(advertiserId || undefined)]);
      setPlans(p.items); setGenerationConfigured(p.generationConfigured); setHours(p.hours); setMaxPerDay(p.maxPerDay);
      setPosts(list);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '불러오지 못했어요.', 'error');
    } finally { setLoading(false); }
  }, [advertiserId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    setPaidOnly('');
    setForm(plan ? planToForm(plan) : emptyForm(selected?.industry || ''));
  }, [plan, selected?.industry, advertiserId]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm(f => ({ ...f, [key]: value }));
  const toInput = (): DailyPlanInput => ({
    industry: form.industry.trim(), keyword: form.keyword.trim(), region: form.region.trim(),
    perDay: form.perDay, hourKst: form.hourKst, length: form.length, enabled: form.enabled,
    customTopics: form.topicsText.split('\n').map(t => t.trim()).filter(Boolean),
  });
  const handleError = (e: unknown) => {
    const err = e as Error & { code?: string };
    if (err?.code === 'automation_plan_required') setPaidOnly(err.message);
    showToast(err instanceof Error ? err.message : '처리하지 못했어요.', 'error');
  };

  const save = async () => {
    if (!advertiserId) return;
    setSaving(true);
    try {
      const saved = await blogDailyApi.savePlan(advertiserId, toInput());
      setPlans(list => [...list.filter(p => p.advertiserId !== advertiserId), saved]);
      showToast(saved.enabled ? `저장했어요. 매일 오전 ${saved.hourKst}시에 ${saved.perDay}편씩 준비해요.` : '저장했어요. 자동 준비는 꺼져 있어요.');
    } catch (e) { handleError(e); } finally { setSaving(false); }
  };
  const runNow = async () => {
    if (!advertiserId || !plan) return;
    const extra = plan.todayCount >= plan.perDay;
    if (extra && !window.confirm('오늘 몫은 이미 만들었어요. 1편을 더 만들까요? 블로그 월 한도에서 1편이 빠져요.')) return;
    setRunning(true);
    try {
      const out = await blogDailyApi.runNow(advertiserId, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      setPlans(list => [...list.filter(p => p.advertiserId !== advertiserId), out.plan]);
      if (out.created) showToast(`새 글 ${out.created}편을 만들었어요.`);
      else showToast(out.message || '새로 만든 글이 없어요.', out.stopped || out.failed ? 'error' : 'ok');
      setPosts(await blogDailyApi.posts(advertiserId));
      notifyDailyUnseenChanged();
    } catch (e) { handleError(e); } finally { setRunning(false); }
  };

  const markSeen = async (post: DailyPost) => {
    if (post.seenAt) return;
    try {
      await blogDailyApi.markSeen(post.projectId);
      setPosts(list => list.map(p => p.projectId === post.projectId ? { ...p, seenAt: new Date().toISOString() } : p));
      notifyDailyUnseenChanged();
    } catch { /* 표시만 못 바꾼 것이라 넘어갑니다 */ }
  };
  const doCopy = async (post: DailyPost, what: 'title' | 'body' | 'tags') => {
    try {
      if (what === 'title') await copyPlain(post.title);
      if (what === 'body') await copyRich(blocksToHtml(post.blocks));
      if (what === 'tags') await copyPlain(tagsLine(post.tags, post.tagsText));
      showToast(what === 'title' ? '제목을 복사했어요.' : what === 'body' ? '본문을 복사했어요. 네이버 블로그 본문에 붙여넣으세요.' : '태그를 복사했어요.');
      void markSeen(post);
    } catch (e) { showToast(e instanceof Error ? e.message : '복사하지 못했어요.', 'error'); }
  };
  const markPublished = async (post: DailyPost) => {
    const url = (publishUrl[post.projectId] || '').trim();
    if (url && !/^https?:\/\//.test(url)) { showToast('발행 주소는 https://로 시작해야 해요.', 'error'); return; }
    try {
      await apiFetch(`/api/blog/projects/${encodeURIComponent(post.projectId)}`, { method: 'PATCH', body: JSON.stringify({ status: 'published', ...(url ? { publishedUrl: url } : {}) }) });
      setPosts(list => list.map(p => p.projectId === post.projectId ? { ...p, status: 'published', publishedUrl: url || p.publishedUrl, seenAt: p.seenAt || new Date().toISOString() } : p));
      void markSeen(post);
      showToast('발행 완료로 표시했어요.');
    } catch (e) { showToast(e instanceof Error ? e.message : '표시하지 못했어요.', 'error'); }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, DailyPost[]>();
    for (const p of posts) map.set(p.date || p.createdAt.slice(0, 10), [...(map.get(p.date || p.createdAt.slice(0, 10)) || []), p]);
    return [...map.entries()];
  }, [posts]);
  const advName = (id: string) => advertisers.find(a => a.id === id)?.name || '';

  return (
    <div className="content-system-page">
      <PageHeader title="매일 자동 글" description="광고주별로 업종과 하루 글 수를 정해 두면, 매일 정한 시각에 주제를 바꿔 가며 블로그 글을 미리 만들어 둬요. 네이버 블로그에는 복사해서 붙여넣어 발행하세요." />

      {!generationConfigured && <div className="content-notice"><AlertTriangle size={15} /> 블로그 글 생성 API가 연결되어 있지 않아 지금은 글을 만들 수 없어요.</div>}
      {paidOnly && <div className="content-notice"><AlertTriangle size={15} /> {paidOnly}</div>}

      <BlogScheduleCard advertiserId={advertiserId} />

      <section className="content-section">
        <div className="content-section-head"><h3>설정</h3></div>
        {!advertiserId ? (
          <div>
            <p className="content-empty small">위쪽에서 광고주를 고르면 그 광고주의 설정을 바꿀 수 있어요.</p>
            {plans.length > 0 && (
              <table className="ad26-list-table" style={{ width: '100%' }}>
                <thead><tr><th>광고주</th><th>키워드</th><th>하루</th><th>시각</th><th>상태</th><th>최근 실행</th></tr></thead>
                <tbody>{plans.map(p => (
                  <tr key={p.planId}>
                    <td>{p.advertiserName || advName(p.advertiserId)}</td><td>{p.region ? `${p.region} ` : ''}{p.keyword}</td>
                    <td>{p.perDay}편</td><td>오전 {p.hourKst}시</td><td>{p.enabled ? '켜짐' : '꺼짐'}</td><td style={{ fontSize: 12 }}>{lastRunText(p)}</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </div>
        ) : (
          <div>
            <div className="content-form-grid">
              <label>업종<input value={form.industry} onChange={e => set('industry', e.target.value)} placeholder={selected?.industry || '예: 포장이사'} /></label>
              <label>메인 키워드<input value={form.keyword} onChange={e => set('keyword', e.target.value)} placeholder="예: 포장이사 (비우면 업종을 씀)" /></label>
              <label>지역 (선택)<input value={form.region} onChange={e => set('region', e.target.value)} placeholder="예: 송파" /></label>
              <label>하루 글 수<select value={form.perDay} onChange={e => set('perDay', Number(e.target.value))}>{Array.from({ length: maxPerDay }, (_, i) => i + 1).map(n => <option key={n} value={n}>{n}편</option>)}</select></label>
              <label>준비 시각<select value={form.hourKst} onChange={e => set('hourKst', Number(e.target.value))}>{Array.from({ length: hours.max - hours.min + 1 }, (_, i) => hours.min + i).map(h => <option key={h} value={h}>{h < 12 ? `오전 ${h}시` : '낮 12시'}</option>)}</select></label>
              <label>글 길이<select value={form.length} onChange={e => set('length', e.target.value as DailyPlan['length'])}>{LENGTHS.map(l => <option key={l.value} value={l.value}>{l.label}</option>)}</select></label>
            </div>
            <details style={{ margin: '10px 0' }}>
              <summary style={{ cursor: 'pointer', fontSize: 13 }}>쓰고 싶은 주제 직접 넣기 (선택, 한 줄에 하나)</summary>
              <textarea rows={4} style={{ width: '100%', marginTop: 6 }} value={form.topicsText} onChange={e => set('topicsText', e.target.value)} placeholder={'예: 겨울 포장이사 할인 이벤트 안내\n예: 송파 아파트 이사 후기 없이 준비 과정 소개'} />
              <p className="blog26-field-note">직접 넣은 주제를 먼저 쓰고, 그다음 기본 주제를 차례로 써요.</p>
            </details>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14 }}>
              <input type="checkbox" checked={form.enabled} onChange={e => set('enabled', e.target.checked)} /> 매일 자동으로 만들기
            </label>
            <div className="content-card-actions" style={{ marginTop: 12 }}>
              <button className="btn primary" onClick={() => void save()} disabled={saving}><Save size={15} /> {saving ? '저장 중...' : '저장'}</button>
              {plan && <button className="btn secondary" onClick={() => void runNow()} disabled={running || !generationConfigured}>
                <Play size={15} /> {running ? '만드는 중... (1~2분)' : plan.todayCount >= plan.perDay ? '1편 더 만들기' : '오늘 글 지금 만들기'}
              </button>}
            </div>
            {plan && (
              <div className="blog26-usage-box" style={{ marginTop: 12, fontSize: 13 }}>
                <p style={{ margin: '0 0 6px' }}>{lastRunText(plan)} 지금까지 {plan.madeCount}편, 오늘 {plan.todayCount}/{plan.perDay}편.</p>
                <p style={{ margin: '0 0 4px', fontWeight: 600 }}>다음 주제 ({plan.totalTopics}개를 돌아가며 써요)</p>
                <ol style={{ margin: 0, paddingLeft: 18 }}>{plan.nextTopics.map((t, i) => <li key={i}>{t.label} <span style={{ color: '#6b7280' }}>· {t.keyword}</span></li>)}</ol>
              </div>
            )}
            <p className="blog26-field-note" style={{ marginTop: 8 }}>
              글 1편마다 블로그 월 한도와 오토포스트 Pro 제공량을 1편씩 써요. 제공량을 넘으면 초과 과금에 동의하지 않고 그날은 멈춰요.
              글에는 확인되지 않은 가격·수치나 고객 후기를 넣지 말라고 지시하지만, 발행 전에 한 번 읽어 봐 주세요.
            </p>
          </div>
        )}
      </section>

      <section className="content-section">
        <div className="content-section-head"><h3>준비된 글{advertiserId ? '' : ' (전체 광고주)'}</h3></div>
        {loading ? <p className="content-empty">불러오는 중...</p>
          : !posts.length ? <p className="content-empty">아직 준비된 글이 없어요.</p>
          : grouped.map(([date, list]) => (
            <div key={date} style={{ marginBottom: 18 }}>
              <h3 style={{ fontSize: 14, margin: '6px 0' }}>{date}</h3>
              {list.map(post => (
                <div key={post.projectId} className="cs-card" style={{ padding: 14, marginBottom: 10 }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    {statusChip(post)}
                    {!advertiserId && <span style={{ fontSize: 12, color: '#6b7280' }}>{post.advertiserName}</span>}
                    <span style={{ fontSize: 12, color: '#6b7280' }}>{post.topicLabel} · {post.keyword}</span>
                  </div>
                  <p style={{ fontWeight: 700, margin: '8px 0' }}>{post.title || '(제목 없음)'}</p>
                  <div className="content-card-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
                    <button className="btn secondary" onClick={() => void doCopy(post, 'title')}><ClipboardCopy size={14} /> 제목 복사</button>
                    <button className="btn primary" onClick={() => void doCopy(post, 'body')}><ClipboardCopy size={14} /> 본문 복사</button>
                    <button className="btn secondary" onClick={() => void doCopy(post, 'tags')} disabled={!post.tags.length && !post.tagsText}><Hash size={14} /> 태그 복사</button>
                    <button className="btn secondary" onClick={() => { setOpenPreview(openPreview === post.projectId ? '' : post.projectId); void markSeen(post); }}>
                      {openPreview === post.projectId ? <EyeOff size={14} /> : <Eye size={14} />} {openPreview === post.projectId ? '접기' : '미리 보기'}
                    </button>
                    <Link className="btn secondary" to={`/production/blog?project=${encodeURIComponent(post.projectId)}`}><PenLine size={14} /> 고치기</Link>
                  </div>
                  {openPreview === post.projectId && (
                    <div className="blog26-html-preview" style={{ marginTop: 10, maxHeight: 420, overflow: 'auto', border: '1px solid #e5e7eb', borderRadius: 8, padding: 12 }}
                      dangerouslySetInnerHTML={{ __html: blocksToHtml(post.blocks) }} />
                  )}
                  {post.status === 'published' || post.publishedUrl ? (
                    <p style={{ fontSize: 12, margin: '8px 0 0', color: '#166534' }}><Check size={13} /> 발행 완료{post.publishedUrl ? <> · <a href={post.publishedUrl} target="_blank" rel="noreferrer">{post.publishedUrl}</a></> : ''}</p>
                  ) : (
                    <div className="blog26-url-row" style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                      <input style={{ flex: 1 }} value={publishUrl[post.projectId] || ''} onChange={e => setPublishUrl(m => ({ ...m, [post.projectId]: e.target.value }))} placeholder="발행한 글 주소 (선택)" />
                      <button className="btn secondary" onClick={() => void markPublished(post)}><Send size={14} /> 발행 완료</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
        {isAdvertiserAccount && <p className="blog26-field-note">발행은 네이버 블로그에서 직접 해 주세요. 네이버는 외부 자동 발행을 지원하지 않아요.</p>}
      </section>

      {toast && <div className={`blog26-toast ${toast.tone}`} role="status" aria-live="polite">{toast.tone === 'ok' ? <Check size={16} /> : <AlertTriangle size={16} />}<span>{toast.message}</span></div>}
    </div>
  );
}
