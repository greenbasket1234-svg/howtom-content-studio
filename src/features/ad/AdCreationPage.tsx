import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowLeft, Check, Copy, FilePlus2, Image as ImageIcon, List, Plus, RefreshCw, Save, Search,
  Sparkles, Trash2, Video
} from 'lucide-react';
import { PageHeader } from '../../components/PageHeader';
import { useAdvertiserContext } from '../../context/AdvertiserContext';
import { apiFetch } from '../../context/AuthContext';
import { adApi } from './adApi';
import type { AdCopyVariant, AdProject, AdProjectStatus, AdSource, AdSourceCreative } from './adTypes';

const AD_CHANNELS = ['메타','네이버 GFA','네이버 검색','구글 검색','유튜브','당근','카카오','틱톡'];
const OBJECTIVES = ['DB 수집','구매','트래픽','상담 신청','브랜드 인지도','앱 전환'];
const CREATIVE_TYPES = ['정사각형 이미지','세로 이미지','카드뉴스','세로 영상','가로 영상','검색광고 문구','배너'];
const CTA_OPTIONS = ['더 알아보기','상담 신청','무료 상담','견적 받기','구매하기','예약하기','다운로드'];
const STATUS_LABEL: Record<AdProjectStatus,string> = {
  draft:'초안','in-progress':'제작 중',review:'검토 요청',completed:'제작 완료',archived:'보관'
};
const STATUS_TONE: Record<AdProjectStatus,string> = {
  draft:'neutral','in-progress':'neutral',review:'warning',completed:'success',archived:'muted'
};
const REQUEST_EXAMPLES = ['가격 강조로','후기 느낌으로','첫 문장을 질문으로','더 짧고 강하게'];

const uid = (prefix:string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
const now = () => new Date().toISOString();
const fmt = (value:string) => new Date(value).toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
const won = (n:number) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const emptyVariant = (label:string):AdCopyVariant => ({ variantId:uid('variant'), label, headline:'', description:'', body:'', cta:'더 알아보기' });
const hasCopy = (v:AdCopyVariant) => !!(v.headline || v.description || v.body);

function charLimit(channel:string, field:'headline'|'description') {
  if (channel === '네이버 GFA') return field === 'headline' ? 65 : 28;
  if (channel === '메타') return 40;
  if (channel.includes('검색')) return field === 'headline' ? 30 : 90;
  return undefined;
}

function Count({ value, max }: { value:string; max?:number }) {
  return <small className={max && value.length > max ? 'ad26-count over' : 'ad26-count'}>{value.length}{max ? ` / ${max}자` : '자'}</small>;
}

function matchCta(cta:string) {
  const c = (cta || '').trim();
  if (!c) return '더 알아보기';
  const map: Record<string,string> = { LEARN_MORE:'더 알아보기', SIGN_UP:'상담 신청', CONTACT_US:'상담 신청', APPLY_NOW:'상담 신청', GET_QUOTE:'견적 받기', SHOP_NOW:'구매하기', BUY_NOW:'구매하기', ORDER_NOW:'구매하기', BOOK_TRAVEL:'예약하기', BOOK_NOW:'예약하기', DOWNLOAD:'다운로드', INSTALL_MOBILE_APP:'다운로드' };
  return map[c.toUpperCase()] || c;
}

function blankProject(advertiserId = '', advertiserName = '', extra?: Partial<AdProject>): AdProject {
  const stamp = now();
  const variants = [emptyVariant('A안'),emptyVariant('B안'),emptyVariant('C안')];
  return {
    projectId:'', title:'새 광고 제작', advertiserId, advertiserName, channel:'메타', objective:'DB 수집',
    creativeType:'정사각형 이미지', representativeKpi:'DB당 비용', target:'', keyBenefit:'', price:'', mandatoryText:'',
    prohibitedText:'', landingUrl:'', format:'1:1', hookType:'', hooks:['','',''],
    copyVariants:variants, selectedVariantId:variants[0].variantId, source:null, aiRequest:'',
    imagePlan:{visualType:'실사',subject:'',background:'',mainText:'',subText:'',ratio:'1:1',textRatio:'30% 이하'},
    videoPlan:{length:'30초',style:'UGC / 후기',hook3s:'',scenes:'',endingCta:'더 알아보기'},
    referenceIds:[], resultAssetIds:[], status:'draft', createdAt:stamp, updatedAt:stamp,
    ...extra,
  };
}

function SourceMetrics({ s }: { s: { spend:number; clicks:number; impressions:number; conversions:number } }) {
  const parts: string[] = [];
  if (s.conversions > 0) parts.push(`전환당 ${won(s.spend / s.conversions)}`, `전환 ${s.conversions.toLocaleString('ko-KR')}`);
  else if (s.impressions > 0) parts.push(`CTR ${((s.clicks / s.impressions) * 100).toFixed(2)}%`, `클릭 ${s.clicks.toLocaleString('ko-KR')}`);
  if (s.spend > 0) parts.push(`광고비 ${won(s.spend)}`);
  if (!parts.length) return null;
  return <small className="ad27-metrics">{parts.join(' · ')}</small>;
}

export function AdCreationPage() {
  const { advertisers, selectedId: globalAdvertiserId, isAllSelected } = useAdvertiserContext();
  const [params,setParams] = useSearchParams();
  const projectId = params.get('project') || '';
  const [projects,setProjects] = useState<AdProject[]>([]);
  // HOWTOM Universe의 인사이트(소재 분석·후킹 CTA 분석)에서 "이 패턴으로 제작"을 누르면
  // 별도 로그인 없이 이 화면으로 바로 넘어오면서 광고주명·추천 후킹·핵심 소구점을 URL
  // 파라미터로 함께 전달합니다(도메인이 달라 localStorage로는 못 넘기므로 URL로 전달).
  // 유니버스 경쟁사 광고 보드의 "제작소로 보내기"는 참고 광고와 "그대로 따라 하지 말 것"을 patternRequest로 함께 보냅니다(2026-12-31).
  const patternStart = !!(params.get('patternTitle') || params.get('patternHook') || params.get('patternBenefit') || params.get('patternRequest'));
  const [draft,setDraft] = useState<AdProject>(() => {
    if (!patternStart) return blankProject();
    const patternHook = params.get('patternHook') || '';
    const patternChannel = params.get('patternChannel') || '';
    return blankProject('', '', {
      title: params.get('patternTitle') || '새 광고 제작',
      hookType: patternHook,
      hooks: patternHook ? [patternHook, '', ''] : ['','',''],
      keyBenefit: params.get('patternBenefit') || '',
      channel: AD_CHANNELS.includes(patternChannel) ? patternChannel : '메타',
      aiRequest: (params.get('patternRequest') || '').slice(0, 500) || (patternHook ? `${patternHook} 후킹으로` : ''),
    });
  });
  // pick: 출발점 고르기, edit: 채우고 다듬기
  const [stage,setStage] = useState<'pick'|'edit'>(() => (projectId || patternStart) ? 'edit' : 'pick');
  const [pickTab,setPickTab] = useState<'creative'|'project'>('creative');
  const [viewMode,setViewMode] = useState<'editor'|'list'>('editor');
  const [loading,setLoading] = useState(true);
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState('');
  const [query,setQuery] = useState('');
  const [statusFilter,setStatusFilter] = useState<'all'|AdProjectStatus>('all');
  const [sources,setSources] = useState<AdSourceCreative[]>([]);
  const [sourcesLoading,setSourcesLoading] = useState(false);
  const [sourcesNote,setSourcesNote] = useState('');
  const [aiLoading,setAiLoading] = useState(false);
  // 생성 시도별 idempotency key - 같은 시도의 재시도에서 동일 키를 유지하고, 성공하면 비웁니다.
  const [adIdempotencyKey, setAdIdempotencyKey] = useState<string>('');
  const ensureAdIdempotencyKey = () => {
    if (adIdempotencyKey) return adIdempotencyKey;
    const k = `ad-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    setAdIdempotencyKey(k);
    return k;
  };

  const scopeAdvertiser = isAllSelected ? null : advertisers.find(a=>a.id===globalAdvertiserId) || null;
  const inScope = (p:AdProject) => isAllSelected || p.advertiserId === globalAdvertiserId;

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects.filter(p => {
      const inStatus = statusFilter === 'all' || p.status === statusFilter;
      const inQuery = !q || [p.title,p.advertiserName,p.channel,p.objective,p.creativeType,p.target,p.keyBenefit].join(' ').toLowerCase().includes(q);
      return inScope(p) && inStatus && inQuery;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects,query,statusFilter,isAllSelected,globalAdvertiserId]);

  const counts = useMemo(() => {
    const mine = projects.filter(inScope);
    return { total: mine.length, draft: mine.filter(p=>p.status==='draft').length, review: mine.filter(p=>p.status==='review').length, completed: mine.filter(p=>p.status==='completed').length };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[projects,isAllSelected,globalAdvertiserId]);

  const pickableProjects = useMemo(() => projects.filter(p => draft.advertiserId ? p.advertiserId === draft.advertiserId : inScope(p)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [projects,draft.advertiserId,isAllSelected,globalAdvertiserId]);

  // 목록은 항상 새로 불러오고, 주소에 프로젝트가 있으면 그 프로젝트를 엽니다.
  // 새 광고(주소에 프로젝트 없음)일 때는 작성 중인 내용을 건드리지 않습니다.
  const reload = async () => {
    setLoading(true);
    try {
      const rows = await adApi.projects();
      setProjects(rows);
      if (projectId) {
        const current = rows.find(x=>x.projectId===projectId) || await adApi.getProject(projectId);
        setDraft({ ...current, selectedVariantId: current.selectedVariantId || current.copyVariants[0]?.variantId || '' });
        setStage('edit');
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '광고 제작 데이터를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(()=>{ void reload(); setAdIdempotencyKey(''); /* eslint-disable-next-line react-hooks/exhaustive-deps */ },[projectId]);

  // 새 광고에는 상단에서 고른 광고주(또는 유니버스에서 넘어온 광고주)를 넣어 둡니다.
  useEffect(()=>{
    if (projectId || draft.projectId) return;
    const patternAdvertiser = params.get('patternAdvertiser');
    if (patternAdvertiser) {
      const byName = advertisers.find(a=>a.name===patternAdvertiser);
      if (byName) { setDraft(prev=>({...prev,advertiserId:byName.id,advertiserName:byName.name})); return; }
    }
    if (isAllSelected) {
      if (!draft.advertiserId && advertisers.length === 1) setDraft(prev=>({...prev,advertiserId:advertisers[0].id,advertiserName:advertisers[0].name}));
      return;
    }
    const adv = advertisers.find(a=>a.id===globalAdvertiserId);
    if (adv) setDraft(prev=>({...prev,advertiserId:adv.id,advertiserName:adv.name}));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[globalAdvertiserId,isAllSelected,advertisers,projectId,draft.projectId,params]);

  // 출발점 고르기 화면에서 광고주가 정해지면 유니버스의 성과 좋은 소재를 불러옵니다.
  useEffect(()=>{
    if (stage !== 'pick' || viewMode !== 'editor') return;
    if (!draft.advertiserId) { setSources([]); setSourcesNote(''); return; }
    let cancelled = false;
    setSourcesLoading(true); setSourcesNote('');
    adApi.sources(draft.advertiserId).then(r => {
      if (cancelled) return;
      setSources(r.items || []);
      setSourcesNote(r.unavailable ? '유니버스 소재 데이터를 지금 불러올 수 없습니다.' : '');
    }).catch(e => { if (!cancelled) { setSources([]); setSourcesNote(e instanceof Error ? e.message : '소재를 불러오지 못했습니다.'); } })
      .finally(() => { if (!cancelled) setSourcesLoading(false); });
    return () => { cancelled = true; };
  },[stage,viewMode,draft.advertiserId]);

  const patch = <K extends keyof AdProject>(key:K,value:AdProject[K]) => {
    setDraft(prev=>{
      const next = {...prev,[key]:value,updatedAt:now()};
      if (key === 'advertiserId') next.advertiserName = advertisers.find(a=>a.id===String(value))?.name || '';
      return next;
    });
  };
  const patchVariant = (index:number, field:keyof AdCopyVariant, value:string) => {
    setDraft(prev=>({...prev,copyVariants:prev.copyVariants.map((v,i)=>i===index?{...v,[field]:value}:v),updatedAt:now()}));
  };

  const freshDraft = (extra?: Partial<AdProject>) => {
    const advId = draft.advertiserId || scopeAdvertiser?.id || '';
    const advName = advertisers.find(a=>a.id===advId)?.name || '';
    return blankProject(advId, advName, extra);
  };

  const goPick = () => {
    if (projectId) setParams({});
    setDraft(freshDraft());
    setAdIdempotencyKey('');
    setViewMode('editor');
    setStage('pick');
    setNotice('');
  };

  const startFromCreative = (c:AdSourceCreative) => {
    const isVideo = /video|영상/i.test(c.mediaType);
    const source: AdSource = { kind:'creative', id:c.id, channel:c.channel, name:c.name, headline:c.headline, description:c.description, body:c.body, cta:c.cta, thumbnailUrl:c.thumbnailUrl, spend:c.spend, clicks:c.clicks, impressions:c.impressions, conversions:c.conversions };
    const d = freshDraft({
      title: `${c.name || '소재'} 다시 만들기`,
      channel: AD_CHANNELS.includes(c.channel) ? c.channel : '메타',
      creativeType: isVideo ? '세로 영상' : (c.channel.includes('검색') ? '검색광고 문구' : '정사각형 이미지'),
      source,
    });
    d.copyVariants[0] = { ...d.copyVariants[0], headline:c.headline, description:c.description, body:c.body, cta:matchCta(c.cta) };
    setDraft(d); setAdIdempotencyKey(''); setStage('edit');
    setNotice('원본 문구를 A안에 불러왔어요. 한 줄 요청을 적고 AI로 3안을 만들어 보세요.');
  };

  const startFromProject = (p:AdProject) => {
    const chosen = p.copyVariants.find(v=>v.variantId===p.selectedVariantId) || p.copyVariants.find(hasCopy) || p.copyVariants[0];
    const variants = p.copyVariants.map(v=>({...v,variantId:uid('variant')}));
    const source: AdSource = { kind:'project', id:p.projectId, channel:p.channel, name:p.title, headline:chosen?.headline || '', description:chosen?.description || '', body:chosen?.body || '', cta:chosen?.cta || '', thumbnailUrl:'', spend:0, clicks:0, impressions:0, conversions:0 };
    const stamp = now();
    if (projectId) setParams({});
    setDraft({ ...p, projectId:'', title:`${p.title || '광고 제작'} 다시 만들기`, status:'draft', createdAt:stamp, updatedAt:stamp, copyVariants:variants, selectedVariantId:variants[0]?.variantId || '', source, aiRequest:'' });
    setAdIdempotencyKey(''); setStage('edit'); setViewMode('editor');
    setNotice('지난 제작 내용을 불러왔어요. 한 줄 요청을 적고 AI로 새 3안을 만들어 보세요.');
  };

  const startBlank = () => {
    setDraft(freshDraft()); setAdIdempotencyKey(''); setStage('edit');
    setNotice('');
  };

  const generateWithAi = async () => {
    if (!draft.advertiserId) { setNotice('광고주를 선택한 뒤 AI 생성을 실행해주세요.'); return; }
    setAiLoading(true);
    try {
      const iKey = ensureAdIdempotencyKey();
      const result = await apiFetch<{hooks:string[];copyVariants:AdCopyVariant[]}>('/api/ad/generate', { method:'POST', body: JSON.stringify({
        advertiserId: draft.advertiserId, advertiserName: draft.advertiserName, idempotencyKey: iKey,
        channel: draft.channel, objective: draft.objective, target: draft.target, keyBenefit: draft.keyBenefit, hookType: draft.hookType,
        price: draft.price, mandatoryText: draft.mandatoryText, prohibitedText: draft.prohibitedText,
        source: draft.source || undefined, request: draft.aiRequest || '',
      }) });
      setDraft(prev => {
        const variants = result.copyVariants?.length
          ? result.copyVariants.slice(0,3).map((v,i) => ({ variantId: prev.copyVariants[i]?.variantId || uid('variant'), label: `${String.fromCharCode(65+i)}안`, headline: v.headline || '', description: v.description || '', body: v.body || '', cta: matchCta(v.cta) }))
          : prev.copyVariants;
        while (variants.length < 3) variants.push(emptyVariant(`${String.fromCharCode(65+variants.length)}안`));
        return { ...prev, hooks: result.hooks?.length ? result.hooks : prev.hooks, copyVariants: variants, selectedVariantId: variants[0].variantId, updatedAt: now() };
      });
      setAdIdempotencyKey('');
      setNotice('AI가 3안을 만들었어요. 쓸 안을 고르고 필요한 부분만 고쳐서 저장하세요.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'AI 생성에 실패했습니다.');
    } finally {
      setAiLoading(false);
    }
  };

  const save = async () => {
    if (!draft.advertiserId) { setNotice('광고주를 먼저 선택하세요.'); return null; }
    setSaving(true);
    try {
      const payload = {...draft,updatedAt:now()};
      const row = draft.projectId ? await adApi.patchProject(draft.projectId,payload) : await adApi.createProject(payload);
      setDraft(row);
      setProjects(prev=>prev.some(p=>p.projectId===row.projectId)?prev.map(p=>p.projectId===row.projectId?row:p):[row,...prev]);
      setParams({project:row.projectId});
      setNotice(`${STATUS_LABEL[row.status]} 상태로 저장했습니다.`);
      return row;
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '저장하지 못했습니다.');
      return null;
    } finally { setSaving(false); }
  };

  const removeById = async (id: string, title: string) => {
    if (!window.confirm(`"${title || '제목 미정'}" 프로젝트를 삭제할까요? 되돌릴 수 없습니다.`)) return;
    try {
      await adApi.deleteProject(id);
      setProjects(prev=>prev.filter(p=>p.projectId!==id));
      if (draft.projectId === id) { setParams({}); setDraft(freshDraft()); setStage('pick'); }
      setNotice('광고 제작 프로젝트를 삭제했습니다.');
    } catch(e) { setNotice(e instanceof Error?e.message:'삭제하지 못했습니다.'); }
  };

  const headlineMax = charLimit(draft.channel,'headline');
  const descriptionMax = charLimit(draft.channel,'description');
  const isVideo = draft.creativeType.includes('영상');
  const scopeName = isAllSelected ? '전체 광고주' : scopeAdvertiser?.name || '-';
  const needsAdvertiserPick = !draft.projectId && (isAllSelected || !draft.advertiserId);

  const advertiserSelect = <label className="ad27-field">광고주<select value={draft.advertiserId} onChange={e=>patch('advertiserId',e.target.value)}><option value="">광고주 선택</option>{advertisers.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>;

  return <div className="ad26-page ad27-page">
    <PageHeader title="광고 제작" description="잘된 광고나 지난 제작을 불러와 AI로 다시 쓰고, 고른 안을 저장합니다." action={<div className="ad26-header-actions"><button className="btn secondary" onClick={()=>setViewMode(viewMode==='list'?'editor':'list')}>{viewMode==='list'?<><ArrowLeft size={15}/> 제작 화면</>:<><List size={15}/> 목록</>}</button><button className="btn secondary" onClick={goPick}><Plus size={15}/> 새 광고</button></div>} />
    <p className="ad27-summary">{scopeName} · 제작 {counts.total} · 초안 {counts.draft} · 검토 요청 {counts.review} · 제작 완료 {counts.completed}</p>
    {notice && <div className="ad26-notice">{notice}</div>}

    {viewMode==='list' ? (
      <section className="card ad26-section">
        <div className="ad26-section-head">
          <div><h3>광고 프로젝트 목록</h3><p>{filteredProjects.length}개</p></div>
          <div className="ad26-inline-actions">
            <div className="ad26-search"><Search size={14}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="프로젝트 검색"/></div>
            <select value={statusFilter} onChange={e=>setStatusFilter(e.target.value as 'all'|AdProjectStatus)}><option value="all">전체 상태</option>{Object.entries(STATUS_LABEL).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
          </div>
        </div>
        {loading && <p className="ad26-empty">불러오는 중...</p>}
        {!loading && !filteredProjects.length && <p className="ad26-empty">저장된 광고 제작 프로젝트가 없습니다.</p>}
        {!loading && filteredProjects.length > 0 && <div className="ad27-project-rows">
          {filteredProjects.map(p=>(
            <article key={p.projectId}>
              <div><span className={`ad26-status ${STATUS_TONE[p.status]}`}>{STATUS_LABEL[p.status]}</span><b>{p.title || '제목 미정'}</b><small>{p.advertiserName} · {p.channel} · {fmt(p.updatedAt)}</small></div>
              <div className="ad27-row-actions">
                <button className="btn mini" onClick={()=>{setParams({project:p.projectId});setViewMode('editor');}}>열기</button>
                <button className="btn mini" onClick={()=>startFromProject(p)}><Copy size={13}/> 다시 만들기</button>
                <button className="btn mini danger" aria-label="삭제" onClick={()=>void removeById(p.projectId,p.title)}><Trash2 size={13}/></button>
              </div>
            </article>
          ))}
        </div>}
      </section>
    ) : stage==='pick' ? (
      <section className="card ad26-section ad27-pick">
        <div className="ad26-section-head"><div><span>1단계</span><h3>무엇을 바탕으로 만들까요?</h3><p>하나를 고르면 문구가 채워지고, AI로 다시 쓸 수 있어요.</p></div></div>
        {needsAdvertiserPick && advertisers.length > 1 && <div className="ad27-adv-row">{advertiserSelect}</div>}
        <div className="ad27-tabs">
          <button className={pickTab==='creative'?'active':''} onClick={()=>setPickTab('creative')}>성과 좋은 소재</button>
          <button className={pickTab==='project'?'active':''} onClick={()=>setPickTab('project')}>지난 제작 {pickableProjects.length ? pickableProjects.length : ''}</button>
          <button className="ad27-blank" onClick={startBlank}><FilePlus2 size={14}/> 빈 화면에서 시작</button>
        </div>

        {pickTab==='creative' && <>
          {!draft.advertiserId && <p className="ad26-empty">광고주를 고르면 최근 30일 광고를 불러와요.</p>}
          {draft.advertiserId && sourcesLoading && <p className="ad26-empty">유니버스에서 광고를 불러오는 중...</p>}
          {draft.advertiserId && !sourcesLoading && !sources.length && <p className="ad26-empty">{sourcesNote || '최근 30일 동안 문구가 남아 있는 광고가 없어요. 지난 제작이나 빈 화면에서 시작해 주세요.'}</p>}
          {draft.advertiserId && !sourcesLoading && sources.length > 0 && <>
            <p className="ad27-hint">최근 30일 · 전환당 비용이 낮은 순 (전환이 없으면 클릭률 순)</p>
            <div className="ad27-cards">
              {sources.map(c=>(
                <button key={c.id} className="ad27-card" onClick={()=>startFromCreative(c)}>
                  {c.thumbnailUrl ? <img src={c.thumbnailUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={e=>{(e.currentTarget as HTMLImageElement).style.display='none';}}/> : <span className="ad27-thumb-empty">{/video|영상/i.test(c.mediaType)?<Video size={18}/>:<ImageIcon size={18}/>}</span>}
                  <span className="ad27-card-body">
                    <small className="ad27-chip">{c.channel}</small>
                    <b>{c.headline || c.name}</b>
                    {(c.body || c.description) && <span className="ad27-clamp">{c.body || c.description}</span>}
                    <SourceMetrics s={c}/>
                  </span>
                  <span className="ad27-card-cta"><RefreshCw size={13}/> 이걸로 다시 만들기</span>
                </button>
              ))}
            </div>
          </>}
        </>}

        {pickTab==='project' && <>
          {loading && <p className="ad26-empty">불러오는 중...</p>}
          {!loading && !pickableProjects.length && <p className="ad26-empty">저장된 광고 제작이 아직 없어요.</p>}
          {!loading && pickableProjects.length > 0 && <div className="ad27-cards">
            {pickableProjects.map(p=>{
              const v = p.copyVariants.find(x=>x.variantId===p.selectedVariantId) || p.copyVariants.find(hasCopy) || p.copyVariants[0];
              return <button key={p.projectId} className="ad27-card" onClick={()=>startFromProject(p)}>
                <span className="ad27-card-body">
                  <span className="ad27-card-top"><small className="ad27-chip">{p.channel}</small><span className={`ad26-status ${STATUS_TONE[p.status]}`}>{STATUS_LABEL[p.status]}</span></span>
                  <b>{p.title || '제목 미정'}</b>
                  {v && (v.headline || v.body) && <span className="ad27-clamp">{v.headline || v.body}</span>}
                  <small className="ad27-metrics">{fmt(p.updatedAt)}</small>
                </span>
                <span className="ad27-card-cta"><RefreshCw size={13}/> 이걸로 다시 만들기</span>
              </button>;
            })}
          </div>}
        </>}
      </section>
    ) : (
      <div className="ad27-editor">
        <section className="card ad26-section">
          <div className="ad27-edit-top">
            {!draft.projectId && <button className="btn mini" onClick={goPick}><ArrowLeft size={13}/> 다시 고르기</button>}
            <input className="ad27-title" value={draft.title} onChange={e=>patch('title',e.target.value)} placeholder="광고 제목"/>
          </div>
          {draft.source && (draft.source.headline || draft.source.body || draft.source.description) && <div className="ad27-source">
            {draft.source.thumbnailUrl && <img src={draft.source.thumbnailUrl} alt="" referrerPolicy="no-referrer" onError={e=>{(e.currentTarget as HTMLImageElement).style.display='none';}}/>}
            <div>
              <small>{draft.source.kind==='creative'?'원본 광고':'불러온 제작'} · {draft.source.channel}</small>
              {draft.source.headline && <b>{draft.source.headline}</b>}
              {(draft.source.body || draft.source.description) && <span className="ad27-clamp">{draft.source.body || draft.source.description}</span>}
              {draft.source.kind==='creative' && <SourceMetrics s={draft.source}/>}
            </div>
          </div>}
          <div className="ad27-quick">
            {needsAdvertiserPick && advertiserSelect}
            <label className="ad27-field">매체<select value={draft.channel} onChange={e=>patch('channel',e.target.value)}>{(AD_CHANNELS.includes(draft.channel)?AD_CHANNELS:[draft.channel,...AD_CHANNELS]).map(v=><option key={v}>{v}</option>)}</select></label>
            <label className="ad27-field">목적<select value={draft.objective} onChange={e=>patch('objective',e.target.value)}>{OBJECTIVES.map(v=><option key={v}>{v}</option>)}</select></label>
          </div>
        </section>

        <section className="card ad26-section">
          <div className="ad26-section-head"><div><span>2단계</span><h3>AI에게 한 줄 요청</h3><p>{draft.source ? '불러온 문구의 사실은 지키고 표현만 새로 써요.' : '세부 설정에 적은 혜택·타겟을 바탕으로 써요.'}</p></div></div>
          <div className="ad27-ai">
            <input value={draft.aiRequest || ''} onChange={e=>patch('aiRequest',e.target.value)} onKeyDown={e=>{ if (e.key==='Enter' && !aiLoading) void generateWithAi(); }} placeholder="예: 가격 강조로, 30대 직장인 대상으로"/>
            <button className="btn primary" onClick={()=>void generateWithAi()} disabled={aiLoading}><Sparkles size={14}/> {aiLoading?'만드는 중...':'AI로 3안 만들기'}</button>
          </div>
          <div className="ad27-examples">{REQUEST_EXAMPLES.map(x=><button key={x} onClick={()=>patch('aiRequest',x)}>{x}</button>)}</div>
        </section>

        <section className="card ad26-section">
          <div className="ad26-section-head"><div><span>3단계</span><h3>쓸 안을 고르고 다듬기</h3><p>{draft.channel} 기준으로 제목·설명 글자 수를 확인해요.</p></div></div>
          <div className="ad26-copy-grid">{draft.copyVariants.map((variant,index)=>{
            const selected = draft.selectedVariantId === variant.variantId;
            return <article key={variant.variantId} className={selected?'ad27-selected':''}>
              <header><b>{variant.label}</b><button className={selected?'ad27-use active':'ad27-use'} onClick={()=>patch('selectedVariantId',variant.variantId)}>{selected?<><Check size={13}/> 이 안 사용</>:'이 안 사용'}</button></header>
              <label>제목<input value={variant.headline} onChange={e=>patchVariant(index,'headline',e.target.value)}/><Count value={variant.headline} max={headlineMax}/></label>
              <label>설명<input value={variant.description} onChange={e=>patchVariant(index,'description',e.target.value)}/><Count value={variant.description} max={descriptionMax}/></label>
              <label>본문<textarea rows={5} value={variant.body} onChange={e=>patchVariant(index,'body',e.target.value)}/><Count value={variant.body}/></label>
              <label>CTA<select value={variant.cta} onChange={e=>patchVariant(index,'cta',e.target.value)}>{(CTA_OPTIONS.includes(variant.cta)?CTA_OPTIONS:[variant.cta,...CTA_OPTIONS]).map(v=><option key={v}>{v}</option>)}</select></label>
            </article>;
          })}</div>
        </section>

        <details className="card ad27-more">
          <summary>세부 설정 <small>타겟·혜택·가격·랜딩·필수/금지 문구</small></summary>
          <div className="ad26-form-grid">
            {!needsAdvertiserPick && <label>광고주<select value={draft.advertiserId} onChange={e=>patch('advertiserId',e.target.value)}><option value="">광고주 선택</option>{advertisers.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}
            <label>소재 유형<select value={draft.creativeType} onChange={e=>patch('creativeType',e.target.value)}>{CREATIVE_TYPES.map(v=><option key={v}>{v}</option>)}</select></label>
            <label>대표 KPI<input value={draft.representativeKpi} onChange={e=>patch('representativeKpi',e.target.value)} placeholder="DB당 비용, CTR, ROAS 등"/></label>
            <label className="span2">타겟<input value={draft.target} onChange={e=>patch('target',e.target.value)} placeholder="예: 30~50대 수입차 장기렌트 관심 고객"/></label>
            <label>핵심 혜택<input value={draft.keyBenefit} onChange={e=>patch('keyBenefit',e.target.value)} placeholder="예: 초기비용 없음"/></label>
            <label>가격/조건<input value={draft.price} onChange={e=>patch('price',e.target.value)} placeholder="예: 월 39만원대"/></label>
            <label className="span2">랜딩 URL<input value={draft.landingUrl} onChange={e=>patch('landingUrl',e.target.value)} placeholder="https://"/></label>
            <label className="span2">필수 문구<textarea rows={2} value={draft.mandatoryText} onChange={e=>patch('mandatoryText',e.target.value)} placeholder="광고에 반드시 들어가야 하는 문구"/></label>
            <label className="span2">금지 문구<textarea rows={2} value={draft.prohibitedText} onChange={e=>patch('prohibitedText',e.target.value)} placeholder="사용하지 말아야 하는 표현"/></label>
          </div>
        </details>

        <details className="card ad27-more">
          <summary>{isVideo?'영상 기획':'이미지 기획'} <small>{draft.creativeType}</small></summary>
          {!isVideo ? <div className="ad26-form-grid">
            <label>비주얼 유형<input value={draft.imagePlan.visualType} onChange={e=>patch('imagePlan',{...draft.imagePlan,visualType:e.target.value})}/></label>
            <label>비율<input value={draft.imagePlan.ratio} onChange={e=>patch('imagePlan',{...draft.imagePlan,ratio:e.target.value})}/></label>
            <label className="span2">주요 피사체<input value={draft.imagePlan.subject} onChange={e=>patch('imagePlan',{...draft.imagePlan,subject:e.target.value})} placeholder="인물, 자동차, 제품 등"/></label>
            <label className="span2">배경/분위기<input value={draft.imagePlan.background} onChange={e=>patch('imagePlan',{...draft.imagePlan,background:e.target.value})}/></label>
            <label>메인 문구<input value={draft.imagePlan.mainText} onChange={e=>patch('imagePlan',{...draft.imagePlan,mainText:e.target.value})}/></label>
            <label>서브 문구<input value={draft.imagePlan.subText} onChange={e=>patch('imagePlan',{...draft.imagePlan,subText:e.target.value})}/></label>
            <label>텍스트 비율<input value={draft.imagePlan.textRatio} onChange={e=>patch('imagePlan',{...draft.imagePlan,textRatio:e.target.value})}/></label>
          </div> : <div className="ad26-form-grid">
            <label>영상 길이<input value={draft.videoPlan.length} onChange={e=>patch('videoPlan',{...draft.videoPlan,length:e.target.value})}/></label>
            <label>스타일<input value={draft.videoPlan.style} onChange={e=>patch('videoPlan',{...draft.videoPlan,style:e.target.value})}/></label>
            <label className="span2">첫 3초 후킹<input value={draft.videoPlan.hook3s} onChange={e=>patch('videoPlan',{...draft.videoPlan,hook3s:e.target.value})}/></label>
            <label className="span2">씬 구성<textarea rows={6} value={draft.videoPlan.scenes} onChange={e=>patch('videoPlan',{...draft.videoPlan,scenes:e.target.value})} placeholder={'0~3초: 후킹\n3~10초: 문제/공감\n10~20초: 혜택\n마지막: CTA'}/></label>
            <label className="span2">엔딩 CTA<input value={draft.videoPlan.endingCta} onChange={e=>patch('videoPlan',{...draft.videoPlan,endingCta:e.target.value})}/></label>
          </div>}
        </details>

        <div className="ad27-savebar">
          <select value={draft.status} onChange={e=>patch('status',e.target.value as AdProjectStatus)} aria-label="상태">{Object.entries(STATUS_LABEL).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
          {draft.projectId && <button className="btn mini danger" aria-label="삭제" onClick={()=>void removeById(draft.projectId,draft.title)}><Trash2 size={14}/></button>}
          <button className="btn primary" disabled={saving} onClick={()=>void save()}><Save size={15}/> {saving?'저장 중...':'저장'}</button>
        </div>
      </div>
    )}
  </div>;
}
