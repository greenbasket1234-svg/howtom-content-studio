import DOMPurify from 'dompurify';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, Archive, CalendarDays, Check, ChevronLeft, ClipboardCopy, ExternalLink, FileDown, FileText,
  Image as ImageIcon, Link2, Lock, Plus, RefreshCw, Save, Search, Settings2, ShieldCheck, Sparkles, Trash2, Unlock, Wand2
} from 'lucide-react';
import { PageHeader } from '../../components/PageHeader';
import { useAdvertisers } from '../../hooks/useAdvertisers';
import { apiFetch } from '../../context/AuthContext';
import { useAdvertiserContext } from '../../context/AdvertiserContext';
import { useAuth } from '../../context/AuthContext';
import { blogApi, OverageConfirmRequiredError, type AiStatus } from './blogApi';
import { BlogDraftCompareModal, DRAFT_LABEL, snapshotDraft } from './BlogDraftCompare';
import { assetsApi, type ContentAsset } from '../assets/assetsApi';
import { analyzeBlogSeo } from './blogSeoEngine';
import { analyzeCompliance, isMedicalIndustry } from './complianceEngine';
import type { BlogAsset, BlogBlock, BlogBlockType, BlogDraftEngine, BlogProject, BlogStyleProfile } from './blogTypes';
import { frontendBlogProviderAdapter, getAdvertiserBlogIntegration, upsertBlogIntegration, type BlogIntegration, type BlogIntegrationMode } from '../../utils/blogIntegrationStore';

type AutopostIndustry = { code: string; label: string; org_label?: string };
// 오토포스트와 무관한 일반 업종 (항상 표시)
const GENERAL_INDUSTRIES = ['일반 서비스업', '부동산', '법률'];
// 오토포스트 업종 fallback (API 미연결 시)
const AUTOPOST_CODES=['medical','tax','academy','vet','restaurant','shop','moving','rental'];
const AUTOPOST_INDUSTRY_KEYWORDS:[string,string[]][]=[
  ['vet',['동물병원','수의','동물의료','펫병원']],
  ['tax',['세무','회계','택스']],
  ['academy',['학원','교습','교육','과외','어학']],
  ['moving',['이삿짐','이사','포장이사','용달']],
  ['rental',['렌터카','렌트카','렌트','자동차대여','리스','카셰어']],
  ['shop',['쇼핑','온라인몰','이커머스','커머스','스토어','쇼핑몰']],
  ['restaurant',['식당','요식','음식','카페','베이커리','식품','외식','맛집']],
  ['medical',['병원','의료','의원','치과','한의','클리닉','피부과','성형','안과','정형외과','내과']],
];
const normalizeIndustryText=(v:string)=>String(v||'').toLowerCase().replace(/[\s·•ㆍ・/,()[\]\-_.]+/g,'');
function industryTextToAutopostCode(text:string|null|undefined,apiIndustries:{code:string;label:string}[]=[]):string{
  const raw=String(text||'').trim();if(!raw)return '';
  const lower=raw.toLowerCase();
  if(AUTOPOST_CODES.includes(lower)||apiIndustries.some(i=>i.code===lower))return lower;
  const n=normalizeIndustryText(raw);
  const api=apiIndustries.find(i=>normalizeIndustryText(i.label)===n);if(api)return api.code;
  for(const [code,words] of AUTOPOST_INDUSTRY_KEYWORDS){if(words.some(w=>n.includes(normalizeIndustryText(w))))return code;}
  return '';
}
function resolveAutopostCode(adv:{industry?:string;autopost_pro_industry?:string|null},apiIndustries:{code:string;label:string}[]):string{
  return industryTextToAutopostCode(adv.autopost_pro_industry,apiIndustries)||industryTextToAutopostCode(adv.industry,apiIndustries)||String(adv.autopost_pro_industry||'').trim();
}
const AUTOPOST_INDUSTRIES_FALLBACK = ['병원·의료기관','치과','한의원','동물병원','세무사·세무법인','학원·교육','이삿짐센터·이사업체','식당(식품)','렌터카·자동차대여','온라인 쇼핑몰'];
const STATUS_LABEL:Record<string,string>={draft:'초안',writing:'작성 중',review:'검토 요청',revision:'수정 필요',approved:'승인 완료','publish-ready':'발행 대기',published:'발행 완료',archived:'보관'};
const REVIEW_LABEL:Record<string,string>={'not-reviewed':'검토 전','check-needed':'확인 필요',preparing:'심의 준비',submitted:'심의 중','revision-requested':'수정 요청',approved:'심의 완료','not-required':'심의 불필요 확인'};
const BLOCK_LABEL:Record<BlogBlockType,string>={paragraph:'본문',h2:'소제목',h3:'소제목 2',image:'사진',list:'목록',quote:'인용문',faq:'FAQ',cta:'CTA',divider:'구분선',html:'외부 생성 본문(HTML)'};
const uid=(p:string)=>`${p}-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
const emptyStyle=(advertiserId:string):BlogStyleProfile=>({advertiserId,tone:'',rules:[],preferredPhrases:[],prohibitedPhrases:[],cta:'',sourceTexts:[]});
const split=(value:string)=>value.split(/[,\n]/).map(x=>x.trim()).filter(Boolean);
const fmt=(value:string)=>new Date(value).toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
// 오토포스트 Pro가 실제로 받는 길이는 이 4개뿐입니다(짧게 700~900 / 보통 1,100~1,500 /
// 길게 1,800~2,400 / 자동). 화면에는 이 4개만 보여주고, 대표 글자수는 표시용입니다.
const LENGTH_OPTIONS:{value:'short'|'medium'|'long'|'auto';label:string;targetLength:number}[]=[
  {value:'short',label:'짧게 · 700~900자',targetLength:800},
  {value:'medium',label:'보통 · 1,100~1,500자',targetLength:1300},
  {value:'long',label:'길게 · 1,800~2,400자',targetLength:2100},
  {value:'auto',label:'자동',targetLength:0},
];
/** 간단한 HTML 새니타이즈 - 스크립트·이벤트 핸들러·javascript: 링크를 제거합니다.
 * 오토포스트 Pro가 만든 HTML을 화면에 그대로 렌더링하기 전에 거칩니다. */
/** dangerouslySetInnerHTML로 렌더링하기 전에 거치는 새니타이즈입니다. 정규식만으로는
 * 우회 가능한 패턴이 많아, 검증된 라이브러리(DOMPurify)를 씁니다. */
function sanitizeHtml(html:string):string{
  return DOMPurify.sanitize(html,{ADD_ATTR:['target']});
}
/** "전체 복사"용 - 제목과 모든 블록을 하나의 완성된 HTML 문서로 만듭니다. 'html'
 * 타입 블록(오토포스트 Pro 원문)은 이미 HTML이라 그대로 쓰고, 나머지 수동 블록
 * 타입(소제목·목록·인용문 등)은 각각에 맞는 태그로 감쌉니다. 이스케이프 처리로
 * 사용자가 입력한 텍스트에 있는 <, > 같은 문자가 태그로 오해되지 않게 합니다.
 */
function escapeHtml(text:string):string{
  return text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function buildBlogHtml(project:BlogProject):string{
  const titleHtml=`<h1>${escapeHtml(project.selectedTitle||'')}</h1>`;
  const blocksHtml=project.blocks.map(b=>{
    const text=b.text||'';
    switch(b.type){
      case 'html': return text; // 이미 완성된 HTML이므로 그대로 사용합니다.
      case 'h2': return `<h2>${escapeHtml(b.title||text)}</h2>`;
      case 'h3': return `<h3>${escapeHtml(b.title||text)}</h3>`;
      case 'quote': return `<blockquote>${escapeHtml(text)}</blockquote>`;
      case 'list': return `<ul>${text.split('\n').filter(Boolean).map(line=>`<li>${escapeHtml(line)}</li>`).join('')}</ul>`;
      case 'faq': return `<p><strong>${escapeHtml(b.title||'')}</strong><br>${escapeHtml(text)}</p>`;
      case 'cta': return `<p><strong>${escapeHtml(text)}</strong></p>`;
      case 'divider': return '<hr>';
      case 'image': return text?`<figure><img src="${text}" alt=""/></figure>`:'';
      default: return text?`<p>${escapeHtml(text).replace(/\n/g,'<br>')}</p>`:'';
    }
  }).filter(Boolean).join('\n');
  return sanitizeHtml(`${titleHtml}\n${blocksHtml}`);
}
/** 네이버 블로그 등 서식을 지원하는 에디터에 붙여넣었을 때 굵은 글씨·소제목 같은
 * 서식이 그대로 살아있도록, HTML과 순수 텍스트 두 형식을 함께 클립보드에 담습니다.
 * ClipboardItem을 지원 안 하는 브라우저(일부 모바일)에서는 텍스트만으로 대체합니다. */
async function copyRich(htmlString:string):Promise<void>{
  // innerText는 화면에 붙어 있는 요소에서만 줄바꿈을 제대로 계산하므로 잠깐 문서에 붙였다 뗍니다.
  const container=document.createElement('div');
  container.innerHTML=htmlString;
  container.style.cssText='position:fixed;left:-99999px;top:0;white-space:pre-wrap';
  document.body.appendChild(container);
  const text=(container.innerText||container.textContent||'').replace(/\n{3,}/g,'\n\n').trim();
  try{
    if(window.isSecureContext&&navigator.clipboard&&typeof ClipboardItem!=='undefined'){
      try{
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([htmlString],{type:'text/html'}),
          'text/plain': new Blob([text],{type:'text/plain'}),
        })]);
        return;
      }catch{/* 아래 대체 방식으로 진행 */}
    }
    // 대체 1: 화면 밖 요소를 선택해 execCommand('copy') - 서식(HTML)도 함께 복사됩니다.
    const sel=window.getSelection();
    if(sel){
      const range=document.createRange();range.selectNodeContents(container);
      sel.removeAllRanges();sel.addRange(range);
      const ok=document.execCommand('copy');
      sel.removeAllRanges();
      if(ok)return;
    }
    // 대체 2: 순수 텍스트만이라도 복사합니다.
    if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);return;}
    throw new Error('이 브라우저에서는 클립보드 복사를 사용할 수 없습니다.');
  }finally{
    container.remove();
  }
}
/** TXT 내보내기용 - HTML 태그를 전부 제거하고 텍스트만 남깁니다. */
function stripHtml(html:string):string{
  return html.replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
}


function statusTone(status:string){return status==='published'||status==='approved'?'success':status==='revision'?'danger':status==='review'||status==='publish-ready'?'warning':'neutral'}

export function BlogProductionPage(){
  // 오토포스트 Pro 업종 목록 동적 로드 (하드코딩 대신 API에서 가져옵니다)
  const [autopostIndustries, setAutopostIndustries] = useState<AutopostIndustry[]>([]);
  const [cloudinaryOk, setCloudinaryOk] = useState<boolean|null>(null);
  useEffect(()=>{
    apiFetch<{industries: AutopostIndustry[]}>('/api/blog/industries').then((r: {industries: AutopostIndustry[]})=>{
      if(r?.industries?.length) setAutopostIndustries(r.industries);
    }).catch(()=>{});
    apiFetch<{cloudinary: boolean}>('/api/blog/storage-status').then((r: {cloudinary: boolean})=>{
      setCloudinaryOk(r?.cloudinary ?? false);
    }).catch(()=>{ setCloudinaryOk(false); });
  },[]);

  const [advertisers]=useAdvertisers();
  const { selectedId: globalAdvertiserId, isAllSelected } = useAdvertiserContext();
  const [params,setParams]=useSearchParams();
  const projectId=params.get('project')||'';
  const [projects,setProjects]=useState<BlogProject[]>([]);
  const [project,setProject]=useState<BlogProject|null>(null);
  const [loading,setLoading]=useState(true);
  const [notice,setNotice]=useState('');
  const [photoWarnings,setPhotoWarnings]=useState<{id:string;url:string;why:string}[]>([]);
  const [styleWarnings,setStyleWarnings]=useState<{index:number;label:string;matched:string[];message:string}[]>([]);
  const [tagsText,setTagsText]=useState('');
  const [overageConfirm,setOverageConfirm]=useState<{message:string}|null>(null);
  const [query,setQuery]=useState('');
  const [selectedAdvertiser,setSelectedAdvertiser]=useState(()=>isAllSelected?'':globalAdvertiserId);
  const [style,setStyle]=useState<BlogStyleProfile|null>(null);
  const [assets,setAssets]=useState<BlogAsset[]>([]);
  const [activeSide,setActiveSide]=useState<'seo'|'compliance'|'photos'>('seo');
  const [styleOpen,setStyleOpen]=useState(false);
  const [assetOpen,setAssetOpen]=useState(false);
  const [refDocsOpen,setRefDocsOpen]=useState(false);
  const [toast,setToast]=useState<{message:string;tone:'ok'|'error'}|null>(null);
  const [saving,setSaving]=useState(false);
  useEffect(()=>{if(!toast)return;const t=setTimeout(()=>setToast(null),toast.tone==='ok'?2200:4500);return()=>clearTimeout(t);},[toast]);
  const showToast=(message:string,tone:'ok'|'error'='ok')=>setToast({message,tone});
  const [integrationOpen,setIntegrationOpen]=useState(false);
  const [apiSendOpen,setApiSendOpen]=useState(false);
  const [aiStatus,setAiStatus]=useState<AiStatus|null>(null);
  const [generating,setGenerating]=useState(false);
  const [generatingOwn,setGeneratingOwn]=useState(false);
  const [compareOpen,setCompareOpen]=useState(false);
  const [pendingIdempotencyKey,setPendingIdempotencyKey]=useState<string|null>(null);
  // 재시도 상태를 하나로 뭉뚱그리지 않고 이유를 구분합니다:
  // - 'save_failed': 오토포스트 Pro 생성은 확실히 끝났는데(과금됐을 수 있음) HOWTOM 저장만 실패
  // - 'request_uncertain': 네트워크 오류 등으로 오토포스트 Pro 호출 자체 결과를 알 수 없음
  //   (과금됐는지 여부도 불확실 - 그래도 같은 키로 재시도하면 중복 과금은 막힙니다)
  const [retryReason,setRetryReason]=useState<'save_failed'|'request_uncertain'|null>(null);
  const [lengthChoice,setLengthChoice]=useState<'short'|'medium'|'long'|'auto'>('medium');
  const [numImages,setNumImages]=useState(1);
  const [autopostSeat,setAutopostSeat]=useState<{plan:'trial'|'paid';trial_remaining?:number;status:string}|null>(null);
  const [autopostCompliance,setAutopostCompliance]=useState<{passed:boolean;issues:{category:string;label:string;law:string;guide:string;matched:string[]}[];contentHash?:string;checkedAt?:string}|null>(null);
  const [complianceChecking,setComplianceChecking]=useState(false);
  const integration=project?getAdvertiserBlogIntegration(project.advertiserId):undefined;
  const buildHtml=(p:BlogProject)=>`<!doctype html><html lang="ko"><meta charset="utf-8"><title>${p.selectedTitle}</title><body><h1>${p.selectedTitle}</h1>${p.blocks.map(b=>b.type==='html'?sanitizeHtml(b.text||''):b.type==='h2'?`<h2>${b.title||''}</h2><p>${b.text||''}</p>`:b.type==='h3'?`<h3>${b.title||''}</h3><p>${b.text||''}</p>`:b.type==='divider'?'<hr>':`<section><strong>${b.title||''}</strong><p>${(b.text||'').replace(/\n/g,'<br>')}</p></section>`).join('')}</body></html>`;
  const sendExternal=async(credentials?:{username:string;appPassword:string})=>{
    if(!project||!integration)return;
    if(integration.mode==='api'&&!credentials){setApiSendOpen(true);return;}
    const result=await frontendBlogProviderAdapter.createDraft(project.projectId,integration,{title:project.selectedTitle||project.primaryKeyword,contentHtml:buildHtml(project)},credentials);
    setNotice(result.message);setApiSendOpen(false);
    if(result.url){await patch({publishedUrl:result.url,status:'publish-ready'});window.open(result.url,'_blank','noopener,noreferrer');}
    if((integration.mode==='external-link'||integration.mode==='sso')&&integration.externalSiteUrl)window.open(integration.externalSiteUrl,'_blank','noopener,noreferrer');
  };

  const reload=async()=>{
    setLoading(true);
    try{
      const [ps,assetRows]=await Promise.all([blogApi.projects(),blogApi.assets()]); setProjects(ps);setAssets(assetRows);
      if(projectId){const p=ps.find(x=>x.projectId===projectId)||await blogApi.getProject(projectId);setProject(p);setSelectedAdvertiser(p.advertiserId);setAutopostCompliance(p.autopostCompliance??null);}else{setProject(null);setAutopostCompliance(null);}
    }catch(e){setNotice(e instanceof Error?e.message:'블로그 데이터를 불러오지 못했습니다.');}
    finally{setLoading(false);}
  };
  useEffect(()=>{void reload();},[projectId]);
  useEffect(()=>{
    // 프로젝트 변경·새로고침 시 해당 프로젝트의 미완료 생성 시도를 서버에서 복구합니다.
    // pendingIdempotencyKey는 컴포넌트 상태에만 있어 새로고침 시 사라지므로,
    // 서버의 blog_generation_requests에서 processing/awaiting_overage 행을 조회합니다.
    if (!projectId) { setPendingIdempotencyKey(null); setRetryReason(null); return; }
    blogApi.pendingGeneration(projectId).then(res => {
      if (!res.pending) { setPendingIdempotencyKey(null); setRetryReason(null); return; }
      // 서버에 미완료 시도가 있으면 키를 복원해 재시도 시 같은 키를 사용합니다.
      setPendingIdempotencyKey(res.pending.idempotencyKey);
      if (res.pending.status === 'awaiting_overage') {
        setRetryReason(null); // 초과 과금 동의 UI는 별도로 표시
        setOverageConfirm({ message: '이전 생성 시도에서 초과 과금 동의가 필요했습니다. 동의 후 재시도해주세요.' });
      } else if (res.pending.status === 'processing') {
        setRetryReason(res.pending.hasResult ? 'save_failed' : 'request_uncertain');
        if (!res.pending.hasResult) {
          setNotice('이전 생성 요청이 아직 처리 중이거나 결과가 불확실합니다. 같은 키로 재시도하면 중복 과금 없이 결과를 확인합니다.');
        }
      }
    }).catch(() => { /* 복구 실패는 조용히 무시 - 새로 생성 가능 */ });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  useEffect(()=>{if(!projectId)setSelectedAdvertiser(isAllSelected?'':globalAdvertiserId);},[globalAdvertiserId,isAllSelected,projectId]);
  useEffect(()=>{void blogApi.aiStatus().then(setAiStatus).catch(()=>setAiStatus({configured:false,provider:null}));},[]);
  useEffect(()=>{
    if(!project||aiStatus?.provider!=='autopost-pro'){setAutopostSeat(null);return;}
    let alive=true;
    blogApi.getAutopostProSeat(project.advertiserId).then(s=>{if(alive)setAutopostSeat(s)}).catch(()=>{if(alive)setAutopostSeat(null)});
    return()=>{alive=false};
  },[project?.advertiserId,aiStatus?.provider]);
  useEffect(()=>{if(!selectedAdvertiser)return;void blogApi.style(selectedAdvertiser).then(setStyle).catch(()=>setStyle(emptyStyle(selectedAdvertiser)));},[selectedAdvertiser]);

  const filtered=useMemo(()=>projects.filter(p=>(!query||`${p.selectedTitle} ${p.primaryKeyword} ${p.advertiserName}`.toLowerCase().includes(query.toLowerCase()))&&(!selectedAdvertiser||p.advertiserId===selectedAdvertiser)),[projects,query,selectedAdvertiser]);
  const seo=useMemo(()=>project?analyzeBlogSeo(project):null,[project]);
  const compliance=useMemo(()=>project?analyzeCompliance(project):[],[project]);
  const advertiserAssets=useMemo(()=>assets.filter(a=>a.advertiserId===(project?.advertiserId||selectedAdvertiser)),[assets,project?.advertiserId,selectedAdvertiser]);
  const advertiserInfo=useMemo(()=>advertisers.find(a=>a.id===(project?.advertiserId||selectedAdvertiser))||null,[advertisers,project?.advertiserId,selectedAdvertiser]);
  const suggestedAssets=useMemo(()=>{
    if(!project)return [];
    const keys=[project.primaryKeyword,...project.secondaryKeywords].filter(Boolean);
    return advertiserAssets.map(a=>({a,score:a.tags.reduce((n,t)=>n+(keys.some(k=>k.includes(t)||t.includes(k))?1:0),0)})).sort((x,y)=>y.score-x.score).slice(0,6).map(x=>x.a);
  },[advertiserAssets,project]);

  const create=async()=>{
    if(!selectedAdvertiser){setNotice('먼저 광고주를 등록하고 선택하세요.');return;}
    const adv=advertisers.find(a=>a.id===selectedAdvertiser); if(!adv)return;
    try{const row=await blogApi.createProject({advertiserId:adv.id,advertiserName:adv.name,industry:adv.industry||'일반 서비스업'});setParams({project:row.projectId});}
    catch(e){setNotice(e instanceof Error?e.message:'새 글을 만들지 못했습니다.');}
  };
  const patch=async(changes:Partial<BlogProject>&{unlockForRevision?:boolean}):Promise<boolean>=>{
    if(!project)return false;
    try{const next=await blogApi.patchProject(project.projectId,changes);setProject(next);setProjects(rows=>rows.map(x=>x.projectId===next.projectId?next:x));return true;}
    catch(e){const msg=e instanceof Error?e.message:'저장하지 못했습니다.';setNotice(msg);showToast(`저장하지 못했어요: ${msg}`,'error');return false;}
  };
  const patchLocal=(changes:Partial<BlogProject>)=>{
    if(!project)return;
    // 본문(blocks)이 바뀌면 이전 규정검수 결과는 더 이상 지금 본문을 반영하지 않으므로
    // 화면 표시와 저장될 값 모두 지웁니다 - 오래된 "통과" 결과가 새 본문에도 그대로
    // 남아있는 걸 막습니다.
    const invalidateCompliance='blocks' in changes;
    if(invalidateCompliance)setAutopostCompliance(null);
    setProject({...project,...changes,...(invalidateCompliance?{autopostCompliance:null}:{})});
  };
  const save=async()=>{if(!project)return;const body=project.medicalReview.locked?{status:project.status,publishStatus:project.publishStatus,medicalReview:project.medicalReview,seoScore:project.seoScore,complianceStatus:project.complianceStatus,complianceIssues:project.complianceIssues}:project;if(saving)return;setSaving(true);try{const ok=await patch(body);if(ok){setNotice('서버에 저장했습니다.');showToast('저장했어요.');}}finally{setSaving(false);}};
  const copyAll=async()=>{if(!project)return;if(!project.blocks.length&&!project.selectedTitle){showToast('복사할 내용이 없어요.','error');return;}try{await copyRich(buildBlogHtml(project));showToast('복사했어요. 네이버 블로그에 붙여넣으세요.');}catch(e){showToast(e instanceof Error?e.message:'복사하지 못했어요.','error');}};
  const generate=async(confirmOverage=false)=>{
    if(!project?.primaryKeyword){setNotice('메인 키워드를 먼저 입력하세요.');return;}
    // Idempotency-Key는 "이 생성 시도" 전체에서 하나만 씁니다. 재시도(과금 초과 동의 후
    // 다시 누르는 것 포함)는 새 키를 만들지 않고 이미 정해둔 키를 그대로 재사용해야
    // 서버가 "같은 시도"로 인식해서 중복 과금을 막을 수 있습니다.
    const idempotencyKey=pendingIdempotencyKey||`${project.projectId}-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
    setPendingIdempotencyKey(idempotencyKey);
    setOverageConfirm(null);setGenerating(true);
    try{
      if(project.activeDraft==='own')await blogApi.patchProject(project.projectId,project); // 자체 AI 글을 고친 내용이 비교용 초안에 남도록 먼저 저장합니다.
      const result=await blogApi.generate({...project,confirmOverage,idempotencyKey,length:lengthChoice,numImages});
      const next={...project,titleOptions:result.titles,selectedTitle:result.titles[0]||'',blocks:result.blocks,status:'writing' as const,billing:result.billing||null,providerDraftId:result.providerDraftId||null,tags:result.tags||[],metaDescription:result.metaDescription||'',autopostCompliance:null,drafts:result.drafts??project.drafts,activeDraft:result.activeDraft??project.activeDraft};
      setProject(next);
      // 사진 경고가 있으면 표시합니다 (네이버 붙여넣기 전 확인 필요)
      setPhotoWarnings(Array.isArray(result.photoWarnings) ? result.photoWarnings : []);
      if (result.tagsText) setTagsText(result.tagsText);
      if (Array.isArray(result.styleWarnings) && result.styleWarnings.length > 0) setStyleWarnings(result.styleWarnings);
      setAutopostCompliance(null); // 새로 생성된 본문은 아직 검수를 안 거쳤으니 이전 결과를 지웁니다.
      // 저장까지 완전히 끝난 경우에만 키를 지웁니다. saveWarning이 있으면(외부 생성은
      // 끝났지만 HOWTOM 저장은 실패한 상태) 키를 그대로 남겨둬서, 사용자가 다시 눌러도
      // 외부 API를 또 호출하지 않고 저장만 재시도하도록 합니다.
      if(!result.saveWarning){setPendingIdempotencyKey(null);setRetryReason(null);}
      else setRetryReason('save_failed');
      const message=
        result.saveWarning?result.saveWarning
        :result.replayed?'이전 생성 결과를 다시 불러왔습니다(중복 생성되지 않았습니다).'
        :result.generator==='autopost-pro'?'오토포스트 Pro가 초안을 생성했습니다.'
        :result.generator==='rule-based-fallback'?`외부 AI 호출에 실패해 규칙 기반 초안으로 대체했습니다. (${result.aiError||'알 수 없는 오류'})`
        :result.generator==='rule-based-backend'?'백엔드 규칙 기반 초안을 생성했습니다. BLOG_AI_PROVIDER를 설정하면 외부 AI가 대신 작성합니다.'
        :'외부 AI가 초안을 생성했습니다.';
      setNotice(message);
      // 실제 생성이 성공했으면 연결도 확인된 것이므로 상단 배너를 "연결 정상"으로 갱신합니다.
      if(result.generator==='autopost-pro')setAiStatus(s=>s?{...s,verifiedAt:new Date().toISOString()}:s);
      void blogApi.aiStatus().then(setAiStatus).catch(()=>{});
      if(project.advertiserId)blogApi.getAutopostProSeat(project.advertiserId).then(setAutopostSeat).catch(()=>{});
    }
    catch(e){
      if(e instanceof OverageConfirmRequiredError){setOverageConfirm({message:e.message});setGenerating(false);return;}
      // idempotencyKey는 유지합니다 - 다시 시도할 때 같은 키로 재시도해야 중복 과금을 막을 수 있습니다.
      // 다만 이건 "저장 실패"가 아니라 "요청 자체 결과 불확실"이라 다른 사유로 표시합니다.
      setRetryReason('request_uncertain');
      setNotice(e instanceof Error?e.message:'초안 생성에 실패했습니다.');
    }
    finally{setGenerating(false);}
  };
  // 자체 AI 초안은 건당 과금 동의나 복구 절차가 없어서, 오토포스트의 재시도 키(pendingIdempotencyKey)와
  // 섞이지 않게 매번 새 키로 따로 요청합니다. 키의 '-own-'은 서버가 복구 목록에서 빼는 표시입니다.
  const generateOwn=async()=>{
    if(!project?.primaryKeyword){setNotice('메인 키워드를 먼저 입력하세요.');return;}
    setGeneratingOwn(true);
    try{
      await blogApi.patchProject(project.projectId,project); // 저장하지 않은 수정도 비교용 초안에 남도록 먼저 저장합니다.
      const result=await blogApi.generate({...project,engine:'own',idempotencyKey:`${project.projectId}-own-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,length:lengthChoice});
      setProject({...project,titleOptions:result.titles,selectedTitle:result.titles[0]||'',blocks:result.blocks,status:'writing',billing:null,providerDraftId:null,tags:result.tags||[],metaDescription:result.metaDescription||'',autopostCompliance:null,drafts:result.drafts??project.drafts,activeDraft:'own'});
      setPhotoWarnings([]);setStyleWarnings([]);setTagsText(result.tagsText||'');setAutopostCompliance(null);
      setNotice(result.saveWarning?'초안은 만들었지만 저장하지 못했습니다. 오른쪽 위 "서버 저장"을 눌러 주세요.':result.drafts?.autopost?'자체 AI가 초안을 만들었습니다. "두 글 비교"에서 오토포스트 글과 나란히 볼 수 있습니다.':'자체 AI가 초안을 만들었습니다.');
    }catch(e){setNotice(e instanceof Error?e.message:'자체 AI 초안 생성에 실패했습니다.');}
    finally{setGeneratingOwn(false);}
  };
  /** 비교 화면에서 고른 글을 본문으로 올립니다. 지금 본문(고친 내용 포함)은 제 칸에 남겨 둡니다. */
  const useDraft=async(engine:BlogDraftEngine)=>{
    const picked=project?.drafts?.[engine];
    if(!project||!picked)return;
    const active=project.activeDraft;
    const ok=await patch({
      drafts:{...project.drafts,...(active&&active!==engine?{[active]:snapshotDraft(project)}:{})},activeDraft:engine,
      titleOptions:picked.titles,selectedTitle:picked.title,blocks:picked.blocks,tags:picked.tags,metaDescription:picked.metaDescription,
      billing:picked.billing??null,providerDraftId:picked.providerDraftId??null,
    });
    if(!ok)return;
    setAutopostCompliance(null);setPhotoWarnings([]);setStyleWarnings([]);setTagsText(picked.tags.map(t=>`#${t.replace(/^#/,'')}`).join(' '));
    setCompareOpen(false);showToast(`${DRAFT_LABEL[engine]} 글로 바꿨어요.`);
  };
  const runAutopostCompliance=async()=>{
    if(!project)return;
    setComplianceChecking(true);
    try{
      const industryCode=advertiserAutopostCode;
      if(!industryCode){setNotice("이 광고주의 업종이 오토포스트 Pro 지원 업종에 해당하지 않습니다(병원·동물병원·세무·학원·식당·쇼핑몰·이사·렌터카). Universe 광고주 정보의 업종을 확인하세요.");return;}
      const plainText=stripHtml(project.blocks.map(b=>b.type==='html'?(b.text||''):`${b.title||''}\n${b.text||''}`).join('\n\n'));
      // 결과 저장은 이제 서버가 직접 처리합니다(본문 버전 해시로 검수 도중 본문이 바뀌지
      // 않았는지 확인한 뒤에만 반영) - 클라이언트가 PATCH로 결과를 직접 써넣을 수 없도록
      // 막았기 때문에, 여기서 별도로 patch()를 호출하지 않습니다.
      const result=await blogApi.autopostCompliance({industry:industryCode,text:plainText,orgName:project.advertiserName,projectId:project.projectId});
      if(result.applied===false){
        setAutopostCompliance(null);
        setNotice(result.reason==='content_changed_during_check'?'검수 중 본문이 변경되어 이번 결과는 적용되지 않았습니다. 다시 검수해주세요.':'결과를 저장하지 못했습니다. 다시 시도해주세요.');
      }else{
        setAutopostCompliance(result);
        setNotice(result.passed?'오토포스트 규정검수를 통과했습니다.':`오토포스트 규정검수에서 ${result.issues.length}건이 확인됐습니다.`);
      }
    }catch(e){setNotice(e instanceof Error?e.message:'규정검수에 실패했습니다.');}
    finally{setComplianceChecking(false);}
  };
  const addBlock=(type:BlogBlockType)=>patchLocal({blocks:[...project!.blocks,{blockId:uid('block'),type,title:type==='h2'?'새 소제목':type==='faq'?'자주 묻는 질문':type==='cta'?'안내':'',text:''}]});
  const updateBlock=(id:string,change:Partial<BlogBlock>)=>patchLocal({blocks:project!.blocks.map(b=>b.blockId===id?{...b,...change}:b)});
  const removeBlock=(id:string)=>patchLocal({blocks:project!.blocks.filter(b=>b.blockId!==id)});
  const attachAsset=(blockId:string,assetId:string)=>{updateBlock(blockId,{assetId});setActiveSide('photos');};
  const unlock=async()=>{if(!project)return;const ok=await patch({unlockForRevision:true,medicalReview:{...project.medicalReview,locked:false,status:'revision-requested'},status:'revision'});if(ok)setNotice('문안 잠금을 해제하고 재검토 상태로 전환했습니다.');};
  const lockApproved=async()=>{if(!project)return;const ok=await patch({medicalReview:{...project.medicalReview,status:'approved',locked:true,reviewedAt:project.medicalReview.reviewedAt||new Date().toISOString()},status:'approved'});if(ok)setNotice('심의 완료 문안을 잠갔습니다.');};
  const deleteProject=async(id:string)=>{const target=projects.find(x=>x.projectId===id);if(!window.confirm(`“${target?.selectedTitle||target?.primaryKeyword||'제목 미정'}” 글을 삭제할까요?`))return;try{await blogApi.deleteProject(id);setProjects(rows=>rows.filter(x=>x.projectId!==id));if(project?.projectId===id)setParams({});setNotice('블로그 글을 삭제했습니다.');}catch(e){setNotice(e instanceof Error?e.message:'삭제하지 못했습니다.');}};
  const exportFile=(kind:'html'|'txt')=>{if(!project)return;const body=project.blocks.map(b=>b.type==='html'?stripHtml(b.text||''):`${b.title||''}\n${b.text||''}`).join('\n\n');const html=`<!doctype html><html lang="ko"><meta charset="utf-8"><title>${project.selectedTitle}</title><body><h1>${project.selectedTitle}</h1>${project.blocks.map(b=>b.type==='html'?sanitizeHtml(b.text||''):b.type==='h2'?`<h2>${b.title}</h2><p>${b.text||''}</p>`:b.type==='h3'?`<h3>${b.title}</h3><p>${b.text||''}</p>`:b.type==='divider'?'<hr>':`<section><strong>${b.title||''}</strong><p>${(b.text||'').replace(/\n/g,'<br>')}</p></section>`).join('')}</body></html>`;const value=kind==='html'?html:`${project.selectedTitle}\n\n${body}`;const blob=new Blob([value],{type:kind==='html'?'text/html;charset=utf-8':'text/plain;charset=utf-8'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`${project.selectedTitle||'blog'}.${kind}`;a.click();URL.revokeObjectURL(url);};

  if(loading)return <div className="blog26-page"><PageHeader title="블로그 제작" description="서버 데이터를 불러오는 중입니다."/><div className="blog26-loading">불러오는 중…</div></div>;
  if(!project)return <BlogDashboard advertisers={advertisers} projects={filtered} allProjects={projects} selectedAdvertiser={selectedAdvertiser} setSelectedAdvertiser={setSelectedAdvertiser} query={query} setQuery={setQuery} onCreate={create} onOpen={id=>setParams({project:id})} onDelete={deleteProject} notice={notice} aiStatus={aiStatus}/>;

  const medical=isMedicalIndustry(project.industry);
  // 서버(mapIndustryToAutopostCode)와 정확히 같은 매핑 기준을 씁니다 - project.industry는
  // 블로그 프로젝트 화면에서 사용자가 자유롭게 바꿀 수 있는 값이라 광고주의 실제 등록
  // 정보(advertiser.industry/autopost_pro_industry)와 어긋날 수 있습니다. 화면에서
  // "가능"으로 보이는데 서버는 거부하는 상황을 막기 위해, 판정 기준을 광고주 레코드로 통일합니다.
  // 오토포스트 지원 업종 매핑: API 응답 기준으로 동적 생성 + 한글 별칭 추가
  const currentAdvertiser=advertisers.find(a=>a.id===project.advertiserId);
  // 서버 mapIndustryToAutopostCode와 같은 규칙(공백·구분자 무시 + 키워드 판정)입니다.
  // 예전엔 "병원 · 의료기관"처럼 표기가 조금만 달라도 지원 업종인데 버튼이 막혔습니다.
  const AUTOPOST_SUPPORTED=autopostIndustries.length>0?Array.from(new Set([...autopostIndustries.map(i=>i.code),...AUTOPOST_CODES])):AUTOPOST_CODES;
  const advertiserAutopostCode=currentAdvertiser?resolveAutopostCode(currentAdvertiser,autopostIndustries):'';
  const overrideLooksStale=Boolean(currentAdvertiser?.autopost_pro_industry)&&!industryTextToAutopostCode(currentAdvertiser!.autopost_pro_industry!,autopostIndustries);
  const autopostIndustrySupported=aiStatus?.provider!=='autopost-pro'||AUTOPOST_SUPPORTED.includes(advertiserAutopostCode);
  const autopostMissingBizNo=aiStatus?.provider==='autopost-pro'&&!currentAdvertiser?.business_reg_no;
  return <div className="blog26-page">
    <PageHeader title="블로그 제작" description="광고주 정보·문체·자산·SEO·업종별 규정 검수를 한 워크스페이스에서 관리합니다." action={<div className="blog26-head-actions"><button className="btn secondary" onClick={()=>setParams({})}><ChevronLeft size={15}/> 목록</button><div className="blog26-btn-group" role="group" aria-label="내보내기"><button className="btn secondary" onClick={()=>exportFile('txt')} title="TXT로 내보내기"><FileDown size={15}/> TXT</button><button className="btn secondary" onClick={()=>exportFile('html')} title="HTML로 내보내기">HTML</button></div><button className="btn secondary" onClick={()=>setIntegrationOpen(true)}><Link2 size={15}/> 외부 연동</button>{integration&&<button className="btn secondary" onClick={()=>void sendExternal()}><ExternalLink size={15}/> 외부 업체로 보내기</button>}<button className="btn primary" onClick={()=>void save()} disabled={saving}><Save size={15}/> {saving?'저장 중...':'서버 저장'}</button></div>}/>
    <AutopostProStatusBanner aiStatus={aiStatus}/>
    {notice&&<div className="blog26-notice">{notice}<button onClick={()=>setNotice('')}>×</button></div>}
    {photoWarnings.length>0&&<div style={{background:'#fffbeb',border:'1px solid #fcd34d',borderRadius:8,padding:'10px 14px',margin:'8px 0',fontSize:12}}>
      <b style={{color:'#92400e'}}>⚠️ 네이버 블로그 붙여넣기 전 확인하세요</b>
      <ul style={{margin:'6px 0 0',paddingLeft:16,color:'#78350f'}}>
        {photoWarnings.map((w,i)=><li key={i}>{w.why}</li>)}
      </ul>
      <button style={{marginTop:6,fontSize:11,color:'#64748b',background:'none',border:'none',cursor:'pointer',padding:0}} onClick={()=>setPhotoWarnings([])}>닫기</button>
    </div>}
    {cloudinaryOk===false&&<div style={{background:'#fff7ed',border:'1px solid #fdba74',borderRadius:8,padding:'10px 14px',margin:'8px 0',fontSize:12}}>
      <b style={{color:'#92400e'}}>⚠️ 이미지 영구 저장소 미설정</b>
      <p style={{color:'#78350f',margin:'4px 0 0'}}>
        현재 사진이 Railway 서버에 임시 저장됩니다. 재배포 시 이미지 URL이 끊겨 네이버 블로그 사진이 사라질 수 있습니다.<br/>
        <b>해결방법:</b> Railway 환경변수에 <code>CLOUDINARY_CLOUD_NAME</code>, <code>CLOUDINARY_API_KEY</code>, <code>CLOUDINARY_API_SECRET</code> 설정 후 재배포하면 영구 URL로 저장됩니다.
        (<a href="https://cloudinary.com" target="_blank" rel="noreferrer" style={{color:'#c2410c'}}>Cloudinary 무료 가입 →</a>)
      </p>
    </div>}
    {styleWarnings.length>0&&<div style={{background:'#fef3c7',border:'1px solid #fcd34d',borderRadius:8,padding:'10px 14px',margin:'8px 0',fontSize:12}}>
      <b style={{color:'#92400e'}}>⚠️ 문체 샘플 주의</b>
      <ul style={{margin:'6px 0 0',paddingLeft:16,color:'#78350f'}}>
        {styleWarnings.map((w,i)=><li key={i}>{w.message}</li>)}
      </ul>
      <button style={{marginTop:6,fontSize:11,color:'#64748b',background:'none',border:'none',cursor:'pointer',padding:0}} onClick={()=>setStyleWarnings([])}>닫기</button>
    </div>}
    {tagsText&&<div style={{background:'#f0fdf4',border:'1px solid #bbf7d0',borderRadius:8,padding:'8px 12px',margin:'8px 0',display:'flex',alignItems:'center',gap:8,fontSize:12}}>
      <span style={{color:'#166534',fontWeight:600}}>해시태그</span>
      <span style={{color:'#15803d',flex:1}}>{tagsText}</span>
      <button style={{fontSize:11,color:'#16a34a',background:'#dcfce7',border:'1px solid #86efac',borderRadius:4,padding:'2px 8px',cursor:'pointer'}} onClick={()=>navigator.clipboard.writeText(tagsText).then(()=>setNotice('해시태그를 복사했습니다.'))}>복사</button>
      <button style={{fontSize:11,color:'#64748b',background:'none',border:'none',cursor:'pointer',padding:0}} onClick={()=>setTagsText('')}>×</button>
    </div>}
    {project.medicalReview.locked&&<div className="blog26-lockbar"><Lock size={16}/><b>심의 완료 문안 잠금</b><span>제목과 본문이 잠겨 있습니다. 수정하려면 재검토 상태로 전환하세요.</span><button className="btn secondary" onClick={()=>void unlock()}><Unlock size={14}/> 재검토로 전환</button></div>}
    <div className="blog26-workspace">
      <aside className="blog26-setup card">
        <div className="blog26-panel-title"><div><small>STEP 1</small><h3>제작 설정</h3></div><button className="icon-btn" onClick={()=>setStyleOpen(true)} title="문체 설정"><Wand2 size={16}/></button></div>
        <label>광고주<select value={project.advertiserId} disabled><option>{project.advertiserName}</option></select></label>
        <label>플랫폼<select value={project.platform} onChange={e=>patchLocal({platform:e.target.value})} disabled={project.medicalReview.locked}><option>네이버 블로그</option><option>자사 블로그</option><option>기타</option></select></label>
        <label>업종<select value={project.industry} onChange={e=>patchLocal({industry:e.target.value,options:{...project.options,medical:isMedicalIndustry(e.target.value)}})} disabled={project.medicalReview.locked}>{/* 일반(비오토포스트) 업종 — 항상 표시 */}
              {GENERAL_INDUSTRIES.map(x=><option key={x}>{x}</option>)}
              {/* 오토포스트 업종: API 로드 시 API 목록만, 미로드 시 fallback */}
              {(autopostIndustries.length>0 ? autopostIndustries : AUTOPOST_INDUSTRIES_FALLBACK.map(x=>({code:x,label:x}))).map(i=><option key={i.code} value={i.label}>{i.label}</option>)}</select></label>
        <label>콘텐츠 유형<select value={project.contentType} onChange={e=>patchLocal({contentType:e.target.value})} disabled={project.medicalReview.locked}>{['정보형 블로그','검색 유입형','상담 유도형','브랜드형','FAQ형'].map(x=><option key={x}>{x}</option>)}</select></label>
        <label>메인 키워드<input value={project.primaryKeyword} onChange={e=>patchLocal({primaryKeyword:e.target.value})} placeholder="핵심 키워드" disabled={project.medicalReview.locked}/></label>
        <label>서브 키워드{aiStatus?.provider==='autopost-pro'&&<small className="blog26-field-note"> · 오토포스트 Pro에는 전달되지 않는 HOWTOM 내부 참고용입니다</small>}<input value={project.secondaryKeywords.join(', ')} onChange={e=>patchLocal({secondaryKeywords:split(e.target.value)})} placeholder="쉼표로 구분" disabled={project.medicalReview.locked}/></label>
        <label>지역{aiStatus?.provider==='autopost-pro'&&<small className="blog26-field-note"> · 내부 참고용</small>}<input value={project.region} onChange={e=>patchLocal({region:e.target.value})} placeholder="선택 사항" disabled={project.medicalReview.locked}/></label>
        <div className="blog26-label">글 목적</div><div className="blog26-choice-row">{['정보 제공','검색 유입','상담 유도'].map(x=><button type="button" key={x} className={project.purpose===x?'active':''} onClick={()=>patchLocal({purpose:x})} disabled={project.medicalReview.locked}>{x}</button>)}</div>
        <label>목표 길이(오토포스트 Pro 기준)<select value={lengthChoice} onChange={e=>{const v=e.target.value as typeof lengthChoice;setLengthChoice(v);const opt=LENGTH_OPTIONS.find(o=>o.value===v);if(opt&&opt.targetLength)patchLocal({targetLength:opt.targetLength})}} disabled={project.medicalReview.locked}>{LENGTH_OPTIONS.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        {aiStatus?.provider==='autopost-pro'&&<label>본문 이미지 자리 수<input type="number" min={0} max={8} value={numImages} onChange={e=>setNumImages(Math.max(0,Math.min(8,Number(e.target.value)||0)))} disabled={project.medicalReview.locked}/></label>}
        <label>발행 예정일<input type="date" value={project.scheduledAt?.slice(0,10)||''} onChange={e=>patchLocal({scheduledAt:e.target.value})}/></label>
        <label>톤앤매너{aiStatus?.provider==='autopost-pro'&&<small className="blog26-field-note"> · 내부 참고용</small>}<select value={project.tone} onChange={e=>patchLocal({tone:e.target.value})} disabled={project.medicalReview.locked}><option>광고주 문체 자동 적용</option><option>친절한 전문가형</option><option>정보 중심형</option><option>부드러운 상담형</option><option>간결한 실무형</option></select></label>
        <label>
          <span style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
            <span>참고자료</span>
            <small style={{color: (project.referenceText?.length||0)>=1000?'#dc2626':'#94a3b8', fontSize:11}}>
              {project.referenceText?.length||0} / 1,000자 (공백 포함)
            </small>
          </span>
          <textarea rows={4} value={project.referenceText} onChange={e=>patchLocal({referenceText:e.target.value.slice(0,1000)})} placeholder="광고주가 제공한 핵심 정보나 반드시 반영할 내용을 입력하세요. (최대 1,000자)" disabled={project.medicalReview.locked}/>
          <button type="button" className="btn secondary mini" style={{alignSelf:'flex-start',marginTop:6}} onClick={e=>{e.preventDefault();setRefDocsOpen(true);}} disabled={project.medicalReview.locked}><FileText size={13}/> 자산 문서 불러오기</button>
        </label>
        <div className="blog26-options">
          <label><input type="checkbox" checked={project.options.style} onChange={e=>patchLocal({options:{...project.options,style:e.target.checked}})}/> 기존 문체 반영</label>
          <label><input type="checkbox" checked={project.options.advertiserInfo} onChange={e=>patchLocal({options:{...project.options,advertiserInfo:e.target.checked}})}/> 광고주 정보 반영</label>
          <label><input type="checkbox" checked={project.options.photos} onChange={e=>patchLocal({options:{...project.options,photos:e.target.checked}})}/> 사진 추천 포함</label>
          <label><input type="checkbox" checked={project.options.compliance} onChange={e=>patchLocal({options:{...project.options,compliance:e.target.checked}})}/> 업종별 규정 검수{aiStatus?.provider==='autopost-pro'?' (오토포스트 Pro 실제 검수)':' (HOWTOM 사전점검만, 오토포스트 미연결)'}</label>
          {project.options.compliance&&aiStatus?.provider==='autopost-pro'&&<button type="button" className="btn secondary mini" style={{marginLeft:22,marginTop:-6}} onClick={()=>void runAutopostCompliance()} disabled={complianceChecking||!project.blocks.length}>{complianceChecking?'검수 중...':'오토포스트 규정검수 실행'}</button>}
          {autopostCompliance&&(()=>{
            // 본문이 바뀌면 서버 PATCH 핸들러 및 patchLocal이 autopostCompliance를 null로
            // 리셋하므로 별도 hash 비교 없이도 항상 최신 결과만 표시됩니다(Task 9).
            return <div className={`blog26-compliance-result ${autopostCompliance.passed?'pass':'fail'}`}>
              {autopostCompliance.passed?'✓ 통과':`⚠ ${autopostCompliance.issues.length}건 확인`}
              {autopostCompliance.issues.map((i,idx)=><div key={idx} className="blog26-compliance-issue"><b>{i.label}</b><span>{i.guide}</span><small>{i.law}</small></div>)}
            </div>;
          })()}
          <label><input type="checkbox" checked={project.options.seo} onChange={e=>patchLocal({options:{...project.options,seo:e.target.checked}})}/> SEO 사전점검</label>
          {medical&&<label className="medical"><input type="checkbox" checked={project.options.medical} onChange={e=>patchLocal({options:{...project.options,medical:e.target.checked}})}/> 의료광고 사전점검</label>}
        </div>
        {!autopostIndustrySupported&&<div className="blog26-usage-warn" style={{marginBottom:8}}>{!currentAdvertiser?'광고주 정보를 불러오지 못해 업종을 확인할 수 없습니다. 새로고침 후 다시 시도하세요. ':!currentAdvertiser.industry&&!currentAdvertiser.autopost_pro_industry?'이 광고주의 업종이 비어 있습니다. HOWTOM Universe 광고주 정보에서 업종을 입력하세요. ':`이 광고주의 업종("${currentAdvertiser.industry||currentAdvertiser.autopost_pro_industry}")은 오토포스트 Pro 지원 업종에 해당하지 않습니다. `}(지원: {autopostIndustries.length>0?autopostIndustries.map(i=>i.label).join('·'):'병원·세무·학원·동물병원·이사·식당·쇼핑몰·렌터카'})</div>}
        {autopostIndustrySupported&&autopostMissingBizNo&&<div className="blog26-usage-warn" style={{marginBottom:8}}>이 광고주는 사업자등록번호가 등록되어 있지 않습니다. HOWTOM Universe의 광고주 정보에서 먼저 입력하세요.</div>}
        {aiStatus?.provider==='autopost-pro'&&overrideLooksStale&&<div className="blog26-usage-warn" style={{marginBottom:8}}>⚠ 이 광고주의 "오토포스트 Pro 업종 코드"에 <b>"{currentAdvertiser?.autopost_pro_industry}"</b>가 들어있어 실제 업종({currentAdvertiser?.industry})과 다르게 이 값이 우선 적용됩니다. medical/tax/academy/vet/restaurant/shop/moving 중 하나가 아니라면 업종을 바꾸신 뒤 남은 예전 값일 수 있으니, HOWTOM Universe에서 이 필드를 비워두거나 올바른 코드로 수정하세요.</div>}
        {retryReason==='save_failed'&&<div className="blog26-usage-warn" style={{marginBottom:8}}>이전 생성이 완료됐지만 저장에 실패했습니다(이미 과금됐을 수 있음). 아래 버튼은 재생성하지 않고 저장만 다시 시도합니다. 이미 방금 저장에 성공했다면(화면이 갱신 안 됐을 수 있음) <button type="button" className="btn secondary mini" onClick={()=>void reload()}>새로고침</button>으로 최신 상태를 다시 불러오거나, 이 시도를 포기하고 <button type="button" className="btn secondary mini" onClick={()=>{if(confirm('이 생성 시도를 포기하고 새로 만드시겠어요? 방금 그 초안이 이미 저장됐다면 그대로 남고, 새로 누르면 새로운 생성 1건으로 별도 처리됩니다.')){setPendingIdempotencyKey(null);setRetryReason(null);}}}>취소하고 새로 만들기</button>를 누르세요.</div>}
        {retryReason==='request_uncertain'&&<div className="blog26-usage-warn" style={{marginBottom:8}}>이전 요청이 네트워크 오류 등으로 결과를 확인하지 못했습니다(생성됐는지 불확실). 아래 버튼을 다시 누르면 같은 시도로 안전하게 재시도합니다(중복 과금되지 않습니다). <button type="button" className="btn secondary mini" onClick={()=>{if(confirm('이 시도를 포기하고 완전히 새로 시작하시겠어요?')){setPendingIdempotencyKey(null);setRetryReason(null);}}}>취소하고 새로 만들기</button></div>}
        <button className="btn primary wide" onClick={()=>void generate()} disabled={project.medicalReview.locked||!aiStatus?.configured||generating||generatingOwn||!autopostIndustrySupported||autopostMissingBizNo}>{generating?<>{retryReason==='save_failed'?'저장 재시도 중...':retryReason==='request_uncertain'?'재시도 중...':'생성 중... (잠시만요)'}</>:retryReason==='save_failed'?<><Save size={16}/> 저장만 다시 시도</>:retryReason==='request_uncertain'?<><Sparkles size={16}/> 다시 시도</>:<><Sparkles size={16}/> {aiStatus?.ownAi&&aiStatus.provider==='autopost-pro'?'오토포스트로 초안 만들기':'초안 만들기'}</>}</button>
        <small className="blog26-help">{aiStatus?.provider==='autopost-pro'?'오토포스트 Pro가 업종별 규정을 반영해 초안을 작성합니다.':aiStatus?.configured?'제휴 업체 AI가 초안을 작성합니다.':'블로그 AI 원고 생성은 제휴 업체 API가 확정된 뒤 연결됩니다(연동 필요). 현재는 직접 작성·편집·저장 기능을 사용하세요.'}</small>
        {aiStatus?.ownAi&&<>
          <button className={`btn wide ${aiStatus.configured?'secondary':'primary'}`} style={{marginTop:10}} onClick={()=>void generateOwn()} disabled={project.medicalReview.locked||generating||generatingOwn}><Sparkles size={16}/> {generatingOwn?'자체 AI가 쓰는 중... (1~2분)':'자체 AI로 초안 만들기'}</button>
          <small className="blog26-help">업종과 사업자등록번호에 상관없이 쓸 수 있고, 서브 키워드·지역·말투도 반영합니다. 블로그 월 한도는 1편 줄어듭니다.</small>
        </>}
        {aiStatus?.provider==='autopost-pro'&&autopostSeat&&<div className="blog26-usage-box">
          {autopostSeat.plan==='trial'?<span>무료 체험 <b>{autopostSeat.trial_remaining ?? '-'}</b>건 남음</span>:<span>유료 플랜 사용 중</span>}
          {autopostSeat.status!=='active'&&<span className="blog26-usage-warn"> · 좌석이 {autopostSeat.status==='suspended'?'정지':autopostSeat.status} 상태입니다</span>}
        </div>}
        {project.billing&&<div className="blog26-usage-box">
          <span>이번 생성: {!project.billing.billable?'무료 체험':project.billing.overage?'유료 플랜 · 월 한도 초과 추가 과금':'유료 플랜 · 기본 제공량'}</span>
          <span> · 이번 달 사용량 {project.billing.quota_used} / {project.billing.quota_limit}건</span>
          {project.billing.overage&&<span className="blog26-usage-warn"> · 초과 과금 {project.billing.overage_price_krw.toLocaleString()}원 청구됨</span>}
        </div>}
        {overageConfirm&&<div className="blog26-lockbar" style={{borderColor:'#e08a00',background:'#fff8ec',color:'#7a4a00'}}>
          <span><b>월 한도 초과 - 유료 결제 동의 필요</b><br/>{overageConfirm.message}</span>
          <button className="btn primary" onClick={()=>void generate(true)}>동의하고 진행</button>
          <button className="btn secondary" onClick={()=>setOverageConfirm(null)}>취소</button>
        </div>}
      </aside>

      <main className="blog26-editor card">
        <div className="blog26-panel-title"><div><small>STEP 2</small><h3>초안·편집</h3></div><label className={`blog26-status-select ${statusTone(project.status)}`} title="콘텐츠 상태"><span className="sr-only">콘텐츠 상태</span><select value={project.status} onChange={e=>patchLocal({status:e.target.value as BlogProject['status']})}>{Object.entries(STATUS_LABEL).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label></div>
        <section className="blog26-title-section"><label>최종 제목<input value={project.selectedTitle} onChange={e=>patchLocal({selectedTitle:e.target.value})} placeholder="제목을 입력하거나 초안을 생성하세요." disabled={project.medicalReview.locked}/></label>{project.titleOptions.some(t=>t!==project.selectedTitle)&&<div className="blog26-title-options"><small>제목 후보</small>{project.titleOptions.map((title,i)=><button key={`${title}-${i}`} type="button" className={project.selectedTitle===title?'active':''} onClick={()=>patchLocal({selectedTitle:title})} disabled={project.medicalReview.locked}>{project.selectedTitle===title&&<Check size={12}/>}{title}</button>)}</div>}</section>
        <label className="blog26-url-row"><span>발행 URL</span><input value={project.publishedUrl||''} onChange={e=>patchLocal({publishedUrl:e.target.value})} placeholder="발행 후 URL 입력 (선택)"/></label>
        <details className="blog26-photo-drawer" open={advertiserAssets.length>0&&project.blocks.some(b=>b.type==='image')}>
          <summary><ImageIcon size={15}/><b>사진 라이브러리</b><span className="blog26-count">{advertiserAssets.length}</span><small>초안 생성 시 AI가 자동 배치</small><button type="button" className="btn secondary mini" onClick={e=>{e.preventDefault();setAssetOpen(true);}}><Plus size={13}/> 사진 등록</button></summary>
          <PhotoPanel assets={advertiserAssets} project={project} onAttach={attachAsset} onRegister={()=>setAssetOpen(true)} onDelete={async id=>{await blogApi.deleteAsset(id);setAssets(rows=>rows.filter(r=>r.assetId!==id));}} onUpdate={async(id,patch)=>{const updated=await blogApi.updateAsset(id,patch);setAssets(rows=>rows.map(r=>r.assetId===id?{...r,...updated}:r));}}/>
        </details>
        <div className="blog26-editor-toolbar"><b>본문 블록</b><span className="blog26-muted">{project.blocks.length}개{project.activeDraft?` · ${DRAFT_LABEL[project.activeDraft]} 초안`:''}</span>{project.drafts?.autopost&&project.drafts?.own&&<button type="button" className="btn secondary mini" style={{marginLeft:'auto'}} onClick={()=>setCompareOpen(true)}>두 글 비교</button>}</div>
        <div className="blog26-blocks">{project.blocks.length===0&&<div className="blog26-editor-empty"><FileText size={28}/><b>아직 본문이 없습니다.</b><span>왼쪽에서 키워드를 입력하고 초안을 만들거나 블록을 직접 추가하세요.</span></div>}{project.blocks.map(block=><article key={block.blockId} id={`blog-block-${block.blockId}`} className={`blog26-block type-${block.type}`}>
          <header><span>{BLOCK_LABEL[block.type]}</span>{!project.medicalReview.locked&&<button className="icon-btn danger" onClick={()=>removeBlock(block.blockId)}><Trash2 size={14}/></button>}</header>
          {block.type==='divider'?<hr/>:block.type==='html'?<HtmlBlockEditor block={block} locked={project.medicalReview.locked} onChange={change=>updateBlock(block.blockId,change)}/>:<>{block.type==='image'&&<div className="blog26-image-block">{block.assetId?(()=>{const a=assets.find(x=>x.assetId===block.assetId);return <><ImageIcon size={24}/><b>{a?.name||block.assetId}</b><span>{a?.url||'서버 자산'}</span></>})():<><ImageIcon size={24}/><span>사진을 연결하세요.</span></>}<button className="btn secondary" onClick={()=>{setActiveSide('photos');setAssetOpen(true)}} disabled={project.medicalReview.locked}>사진 선택</button></div>}<input value={block.title||''} onChange={e=>updateBlock(block.blockId,{title:e.target.value})} placeholder="블록 제목" disabled={project.medicalReview.locked}/>{block.type!=='image'&&<textarea rows={block.type==='paragraph'?7:4} value={block.text||''} onChange={e=>updateBlock(block.blockId,{text:e.target.value})} placeholder="내용을 입력하세요." disabled={project.medicalReview.locked}/>}</>}
        </article>)}</div>
        <div className="blog26-editor-actions"><button className="btn secondary" onClick={()=>void copyAll()}><ClipboardCopy size={15}/> 전체 복사</button><button className="btn primary" onClick={()=>void save()} disabled={saving}><Save size={15}/> {saving?'저장 중...':'저장'}</button></div>
      </main>

    </div>
    {compareOpen&&<BlogDraftCompareModal project={project} sanitize={sanitizeHtml} toText={stripHtml} locked={project.medicalReview.locked} onClose={()=>setCompareOpen(false)} onUse={engine=>void useDraft(engine)}/>}
    {styleOpen&&style&&<StyleModal profile={style} onClose={()=>setStyleOpen(false)} onSave={async next=>{const saved=await blogApi.saveStyle(project.advertiserId,next);setStyle(saved);setStyleOpen(false);setNotice('광고주 문체 프로필을 서버에 저장했습니다.');}}/>}
    {toast&&<div className={`blog26-toast ${toast.tone}`} role="status" aria-live="polite">{toast.tone==='ok'?<Check size={16}/>:<AlertTriangle size={16}/>}<span>{toast.message}</span></div>}
    {refDocsOpen&&<ReferenceDocModal advertiserId={project.advertiserId} currentText={project.referenceText||''} onClose={()=>setRefDocsOpen(false)} onInsert={text=>{patchLocal({referenceText:text.slice(0,1000)});setRefDocsOpen(false);}}/>}
    {assetOpen&&<AssetModal advertiserId={project.advertiserId} assets={advertiserAssets} imageBlocks={project.blocks.filter(b=>b.type==='image')} onClose={()=>setAssetOpen(false)} onAttach={(blockId,assetId)=>{attachAsset(blockId,assetId);setAssetOpen(false)}} onAdded={a=>setAssets(rows=>[a,...rows])} onDeleted={id=>setAssets(rows=>rows.filter(r=>r.assetId!==id))}/>}
    {integrationOpen&&<BlogIntegrationModal advertiserId={project.advertiserId} onClose={()=>setIntegrationOpen(false)} onSaved={()=>{setIntegrationOpen(false);setNotice('블로그 연동 설정을 저장했습니다.');}}/>}
    {apiSendOpen&&integration&&<BlogApiSendModal integration={integration} onClose={()=>setApiSendOpen(false)} onSend={c=>void sendExternal(c)}/>}
  </div>;
}

/** 오토포스트 Pro가 실제로 연결되어 있는지 한눈에 보여줍니다. "설정되어 있음"과
 * "실제로 작동함"은 다른 문제라서, 버튼을 눌러야 하는 실시간 연동 테스트를 따로 둡니다. */
function AutopostProStatusBanner({aiStatus}:{aiStatus:{configured:boolean;provider:string|null;verifiedAt?:string|null}|null}){
  const [testing,setTesting]=useState(false);
  const [testResult,setTestResult]=useState<{connected:boolean;reason:string}|null>(null);
  const runTest=async()=>{
    setTesting(true);setTestResult(null);
    try{setTestResult(await blogApi.testAutopostProConnection());}
    catch(e){setTestResult({connected:false,reason:e instanceof Error?e.message:'연동 테스트에 실패했습니다.'});}
    finally{setTesting(false);}
  };
  if(aiStatus===null)return null;
  const configured=aiStatus.provider==='autopost-pro';
  // "키가 설정되어 있다"와 "실제로 연결이 된다"는 다른 이야기입니다 - 실시간 테스트를
  // 통과하기 전까지는 "연결됨"이라고 단정하지 않고 "설정됨"으로만 표시합니다.
  // 실시간 테스트를 직접 누르지 않아도, 서버가 최근 오토포스트 Pro 호출(초안 생성 등)에
  // 성공한 기록이 있으면 연결 정상으로 봅니다. 방금 누른 테스트 결과가 있으면 그게 우선입니다.
  const verified=testResult?testResult.connected===true:Boolean(aiStatus.verifiedAt);
  const failed=testResult?.connected===false;
  const tone=!configured?'off':verified?'on':failed?'fail':'unverified';
  const title=!configured?'⚠️ 오토포스트 Pro 미연결':verified?'✅ 오토포스트 Pro 연결 정상':failed?'❌ 오토포스트 Pro 연결 실패':'🔑 오토포스트 Pro API 키 설정됨(연결 미확인)';
  const desc=!configured?'AUTOPOST_PRO_API_KEY가 설정되어 있지 않습니다. Railway 환경변수에 추가한 뒤 재배포하세요.'
    :verified?(testResult?'실시간 연동 테스트를 통과했습니다.':`최근 오토포스트 Pro 호출에 성공했습니다(${new Date(aiStatus.verifiedAt!).toLocaleString('ko-KR',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}).`)
    :failed?testResult!.reason
    :'API 키는 설정되어 있지만 아직 실제로 연결해보진 않았습니다. "실시간 연동 테스트"를 눌러 확인하세요.';
  return <div className={`blog26-autopost-status ${tone}`}>
    <div><b>{title}</b><span>{desc}</span></div>
    {configured&&<button type="button" className="btn secondary mini" onClick={()=>void runTest()} disabled={testing}>{testing?'테스트 중...':'실시간 연동 테스트'}</button>}
  </div>;
}
function BlogDashboard({advertisers,projects,allProjects,selectedAdvertiser,setSelectedAdvertiser,query,setQuery,onCreate,onOpen,onDelete,notice,aiStatus}:{advertisers:ReturnType<typeof useAdvertisers>[0];projects:BlogProject[];allProjects:BlogProject[];selectedAdvertiser:string;setSelectedAdvertiser:(v:string)=>void;query:string;setQuery:(v:string)=>void;onCreate:()=>void;onOpen:(id:string)=>void;onDelete:(id:string)=>void;notice:string;aiStatus:{configured:boolean;provider:string|null}|null}){
  const {user} = useAuth();
  const isAdvertiserAccount = Boolean(user?.isAdvertiserAccount);
  const now=new Date();
  const scopedProjects=selectedAdvertiser?allProjects.filter(p=>p.advertiserId===selectedAdvertiser):allProjects;
  const counts={
    month:scopedProjects.filter(p=>{const d=new Date(p.createdAt);return !Number.isNaN(d.getTime())&&d.getFullYear()===now.getFullYear()&&d.getMonth()===now.getMonth();}).length,
    writing:scopedProjects.filter(p=>['draft','writing'].includes(p.status)).length,
    review:scopedProjects.filter(p=>p.status==='review'||p.status==='revision').length,
    published:scopedProjects.filter(p=>p.status==='published').length,
    warnings:scopedProjects.reduce((n,p)=>n+(p.complianceIssues?.filter(x=>x.severity!=='info').length||0),0)
  };
  return <div className="blog26-page"><PageHeader title="블로그 제작" description="광고주별 콘텐츠 제작부터 SEO·업종별 규정 검수·의료광고 심의 관리까지 한곳에서 진행합니다." action={null}/><AutopostProStatusBanner aiStatus={aiStatus}/>{notice&&<div className="blog26-notice">{notice}</div>}
    {!advertisers.length?<section className="card blog26-zero"><Sparkles size={36}/><h2>아직 등록된 광고주가 없습니다.</h2><p>HOWTOM 유니버스는 샘플 데이터 없이 시작합니다. 광고주를 먼저 등록하면 블로그 제작 워크스페이스를 사용할 수 있습니다.</p><a className="btn primary" href={`${import.meta.env.VITE_UNIVERSE_URL || 'http://localhost:3000'}/advertisers`}><Plus size={15}/> 유니버스에서 광고주 등록</a></section>:<>
    <section className="blog26-kpis">{[['이번 달 제작',counts.month],['작성 중',counts.writing],['검토 필요',counts.review],['발행 완료',counts.published],['규정 경고',counts.warnings]].map(([label,value])=><article className="card" key={String(label)}><span>{label}</span><b>{value}</b></article>)}</section>
    <section className="card blog26-dashboard-toolbar"><div className="blog26-search"><Search size={16}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="제목·키워드 검색"/></div>{isAdvertiserAccount
          ? <span className="blog26-adv-locked">{advertisers.find(a=>a.id===selectedAdvertiser)?.name||''}</span>
          : <select value={selectedAdvertiser} onChange={e=>setSelectedAdvertiser(e.target.value)}><option value="">전체 광고주</option>{advertisers.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select>}<button className="btn primary" onClick={onCreate} disabled={!selectedAdvertiser}><Plus size={15}/> 새 글</button></section>
    <section className="card blog26-project-table"><div className="blog26-panel-title"><div><h3>저장한 글</h3><small>서버에 저장된 블로그 프로젝트</small></div></div>{projects.length?<div className="table-scroll"><table><thead><tr><th>제목</th><th>광고주</th><th>업종</th><th>키워드</th><th>검수</th><th>상태</th><th>수정일</th><th/></tr></thead><tbody>{projects.map(p=><tr key={p.projectId}><td><b>{p.selectedTitle||'제목 미정'}</b></td><td>{p.advertiserName}</td><td>{p.industry}</td><td>{p.primaryKeyword||'-'}</td><td><span className={`blog26-pill ${p.complianceIssues?.some(x=>x.severity==='danger')?'danger':p.complianceStatus==='reviewed'?'success':'neutral'}`}>{p.complianceStatus==='reviewed'?'검토완료':p.complianceIssues?.some(x=>x.severity==='danger')?'수정필요':'검토 전'}</span></td><td><span className={`blog26-pill ${statusTone(p.status)}`}>{STATUS_LABEL[p.status]||p.status}</span></td><td>{fmt(p.updatedAt)}</td><td><div className="action-row compact"><button className="btn secondary" onClick={()=>onOpen(p.projectId)}>열기</button><button className="icon-btn danger" title="삭제" onClick={()=>onDelete(p.projectId)}><Trash2 size={14}/></button></div></td></tr>)}</tbody></table></div>:<div className="blog26-list-empty"><FileText size={30}/><b>아직 작성한 글이 없습니다.</b><span>새 블로그 제작을 눌러 첫 콘텐츠를 만들어보세요.</span></div>}</section>
    <section className="blog26-bottom-grid"><article className="card"><div className="blog26-panel-title"><div><h3>콘텐츠 캘린더</h3><small>{selectedAdvertiser?'선택 광고주 · ':''}발행 예정일 우선 · 미설정 시 생성일</small></div><CalendarDays size={18}/></div><BlogCalendar projects={scopedProjects} onOpen={onOpen}/></article><article className="card"><div className="blog26-panel-title"><div><h3>문체·자료</h3><small>광고주별 설정</small></div><Wand2 size={18}/></div><p className="blog26-muted">블로그 글을 연 뒤 광고주 문체 프로필, 선호 표현, 금지 표현, CTA, 참고 원문을 서버에 저장할 수 있습니다.</p><div className="blog26-resource-summary"><span>등록 광고주 <b>{advertisers.length}</b></span><span>현재 범위 콘텐츠 <b>{scopedProjects.length}</b></span><span>의료 심의 관리 <b>{scopedProjects.filter(p=>isMedicalIndustry(p.industry)).length}</b></span></div></article></section></>}</div>;
}

function BlogCalendar({projects,onOpen}:{projects:BlogProject[];onOpen:(id:string)=>void}){
  const today=new Date();
  const [viewDate,setViewDate]=useState(()=>new Date(today.getFullYear(),today.getMonth(),1));
  const year=viewDate.getFullYear();
  const month=viewDate.getMonth();
  const first=new Date(year,month,1).getDay();
  const days=new Date(year,month+1,0).getDate();
  const byDay=new Map<number,BlogProject[]>();
  const monthProjects:BlogProject[]=[];
  for(const p of projects){
    const raw=p.scheduledAt||p.createdAt;
    if(!raw)continue;
    const d=new Date(raw);
    if(Number.isNaN(d.getTime())||d.getFullYear()!==year||d.getMonth()!==month)continue;
    monthProjects.push(p);
    const day=d.getDate();
    byDay.set(day,[...(byDay.get(day)||[]),p]);
  }
  for(const rows of byDay.values())rows.sort((a,b)=>String(a.scheduledAt||a.createdAt).localeCompare(String(b.scheduledAt||b.createdAt)));
  const cells=[...Array(first).fill(null),...Array.from({length:days},(_,i)=>i+1)];
  const isCurrentMonth=year===today.getFullYear()&&month===today.getMonth();
  const move=(delta:number)=>setViewDate(new Date(year,month+delta,1));
  const goToday=()=>setViewDate(new Date(today.getFullYear(),today.getMonth(),1));
  return <div className="blog26-mini-calendar">
    <div className="blog26-calendar-toolbar"><div className="blog26-calendar-nav"><button type="button" onClick={()=>move(-1)} aria-label="이전 달">‹</button><b>{year}년 {month+1}월</b><button type="button" onClick={()=>move(1)} aria-label="다음 달">›</button></div>{!isCurrentMonth&&<button type="button" className="blog26-calendar-today" onClick={goToday}>오늘</button>}</div>
    <div className="blog26-calendar-weekdays">{['일','월','화','수','목','금','토'].map(day=><span key={day}>{day}</span>)}</div>
    <div className="blog26-calendar-grid">{cells.map((day,i)=>day===null?<div key={`blank-${i}`} className="blank"/>:<div key={day} className={`day ${isCurrentMonth&&day===today.getDate()?'today':''}`}><strong>{day}</strong><div>{(byDay.get(day)||[]).slice(0,2).map(p=>{const scheduled=Boolean(p.scheduledAt);return <button key={p.projectId} className={scheduled?'scheduled':'created'} onClick={()=>onOpen(p.projectId)} title={`${p.advertiserName} · ${p.selectedTitle||p.primaryKeyword||'제목 미정'} (${scheduled?'발행 예정':'생성일 기준'})`}><span>{p.advertiserName}</span><em>{p.selectedTitle||p.primaryKeyword||'제목 미정'}</em></button>})}{(byDay.get(day)||[]).length>2&&<small className="blog26-calendar-more">+{(byDay.get(day)||[]).length-2}개</small>}</div></div>)}</div>
    {monthProjects.length===0&&<div className="blog26-calendar-empty">{year}년 {month+1}월에 표시할 콘텐츠 일정이 없습니다.</div>}
  </div>;
}

function SeoPanel({seo}:{seo:ReturnType<typeof analyzeBlogSeo>|null}){return <section className="blog26-side-section"><div className="blog26-score"><strong>{seo?.score||0}</strong><span>/100</span></div><p className="blog26-muted">검색 순위 예측이 아닌 HOWTOM 내부 작성 기준 충족도입니다.</p><div className="blog26-check-list">{seo?.checks.map(c=><div key={c.label} className={c.ok?'ok':''}><span>{c.ok?'✓':'○'}</span><b>{c.label}</b></div>)}</div><div className="blog26-mini-stat"><span>본문 길이</span><b>{seo?.length.toLocaleString()||0}자</b></div><div className="blog26-mini-stat"><span>키워드 반복</span><b>{seo?.keywordCount||0}회</b></div></section>}
function CompliancePanel({project,issues,onPatch,onLock,onUnlock}:{project:BlogProject;issues:ReturnType<typeof analyzeCompliance>;onPatch:(p:Partial<BlogProject>&{unlockForRevision?:boolean})=>Promise<boolean>;onLock:()=>Promise<void>;onUnlock:()=>Promise<void>}){
  const medical=isMedicalIndustry(project.industry);
  return <section className="blog26-side-section"><div className="blog26-compliance-summary"><ShieldCheck size={22}/><div><b>업종별 사전점검</b><span>{issues.filter(x=>x.severity==='danger').length}개 위험 · {issues.filter(x=>x.severity==='warning').length}개 주의 · {issues.filter(x=>x.severity==='info').length}개 확인</span></div></div><p className="blog26-muted">법률 자문이나 공식 심의를 대체하지 않는 내부 사전점검입니다.</p><div className="blog26-issue-list">{issues.map(issue=><button key={issue.id} className={`blog26-issue ${issue.severity}`} onClick={()=>issue.blockId&&document.getElementById(`blog-block-${issue.blockId}`)?.scrollIntoView({behavior:'smooth',block:'center'})}><span>{issue.category}</span><b>{issue.phrase}</b><small>{issue.reason}</small><em>{issue.suggestion}</em></button>)}{!issues.length&&<div className="blog26-clean"><Check size={18}/> 현재 규칙에서 감지된 위험 표현이 없습니다.</div>}</div>{medical&&<div className="blog26-medical-box"><h4>의료광고 심의 관리</h4><label>사전심의 대상 여부<select value={project.medicalReview.required===true?'yes':project.medicalReview.required===false?'no':'unknown'} onChange={e=>onPatch({medicalReview:{...project.medicalReview,required:e.target.value==='yes'?true:e.target.value==='no'?false:null,status:e.target.value==='no'?'not-required':'check-needed'}})}><option value="unknown">담당자 확인 필요</option><option value="yes">심의 대상 확인</option><option value="no">심의 불필요 확인</option></select></label><label>심의 상태<select value={project.medicalReview.status} onChange={e=>onPatch({medicalReview:{...project.medicalReview,status:e.target.value as BlogProject['medicalReview']['status']}})}>{Object.entries(REVIEW_LABEL).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label><label>심의필번호<input value={project.medicalReview.reviewNumber} onChange={e=>onPatch({medicalReview:{...project.medicalReview,reviewNumber:e.target.value}})} placeholder="심의 완료 후 입력"/></label><label>심의 완료일<input type="date" value={project.medicalReview.reviewedAt?.slice(0,10)||''} onChange={e=>onPatch({medicalReview:{...project.medicalReview,reviewedAt:e.target.value}})}/></label>{project.medicalReview.locked?<button className="btn secondary wide" onClick={()=>void onUnlock()}><Unlock size={14}/> 문안 잠금 해제·재검토</button>:<button className="btn primary wide" disabled={project.medicalReview.status!=='approved'||!project.medicalReview.reviewNumber} onClick={()=>void onLock()}><Lock size={14}/> 심의 완료 문안 잠금</button>}<small>심의받은 문안의 무단 변경을 막기 위한 내부 관리 기능입니다.</small></div>}</section>
}
function PhotoPanel({assets,project,onAttach,onRegister,onDelete,onUpdate}:{assets:BlogAsset[];project:BlogProject;onAttach:(blockId:string,assetId:string)=>void;onRegister:()=>void;onDelete:(assetId:string)=>void;onUpdate:(assetId:string,patch:{name?:string;tags?:string[];caption?:string})=>void}){
  const imageBlocks=project.blocks.filter(b=>b.type==='image');
  const [copied,setCopied]=useState('');
  const [editing,setEditing]=useState<string|null>(null);
  const [editName,setEditName]=useState('');
  const [editTags,setEditTags]=useState('');
  const [editCaption,setEditCaption]=useState('');
  const copyUrl=(assetId:string,url:string)=>{navigator.clipboard.writeText(url).then(()=>{setCopied(assetId);setTimeout(()=>setCopied(''),2000);});};
  const startEdit=(a:BlogAsset)=>{setEditing(a.assetId);setEditName(a.name);setEditTags(a.tags.join(', '));setEditCaption(a.caption||'');};
  const saveEdit=async(assetId:string)=>{
    await onUpdate(assetId,{name:editName,tags:editTags.split(',').map(t=>t.trim()).filter(Boolean),caption:editCaption});
    setEditing(null);
  };
  return <section className="blog26-photo-panel">
    <div className="blog26-photo-list">
      {assets.map(a=><article key={a.assetId}>
        <div className="blog26-photo-thumb">
          {a.url&&!a.url.startsWith('data:')
            ? <img src={a.url} alt={a.name} onError={e=>{(e.target as HTMLImageElement).style.display='none';}} />
            : <ImageIcon size={22}/>}
        </div>
        {editing===a.assetId
          ? <div style={{flex:1,display:'flex',flexDirection:'column',gap:4}}>
              <input style={{fontSize:11,padding:'3px 6px',border:'1px solid #cbd5e1',borderRadius:4}} value={editName} onChange={e=>setEditName(e.target.value)} placeholder="사진 이름"/>
              <input style={{fontSize:11,padding:'3px 6px',border:'1px solid #cbd5e1',borderRadius:4}} value={editTags} onChange={e=>setEditTags(e.target.value)} placeholder="태그 (쉼표로 구분)"/>
              <input style={{fontSize:11,padding:'3px 6px',border:'1px solid #cbd5e1',borderRadius:4}} value={editCaption} onChange={e=>setEditCaption(e.target.value)} placeholder="설명 (AI 컨텍스트)"/>
              <div style={{display:'flex',gap:4,marginTop:2}}>
                <button className="btn primary mini" style={{fontSize:10,padding:'2px 8px'}} onClick={()=>saveEdit(a.assetId)}>저장</button>
                <button className="btn secondary mini" style={{fontSize:10,padding:'2px 8px'}} onClick={()=>setEditing(null)}>취소</button>
              </div>
            </div>
          : <div>
              <b>{a.name}</b>
              <small>{a.tags.join(', ')||'태그 없음'}</small>
              {a.caption&&<small style={{color:'#5a6a83',marginTop:1}}>{a.caption}</small>}
              {a.source==='studio-asset'&&<small style={{color:'#4f46e5',marginTop:1}}>자산 메뉴에서 등록</small>}
            </div>}
        {editing!==a.assetId&&<div className="photo-actions">
          <button className="blog26-photo-copy-btn" title="수정" onClick={()=>startEdit(a)} style={{color:'#2563eb'}}>수정</button>
          {imageBlocks.length>0&&<select style={{fontSize:10,padding:'3px 5px',border:'1px solid #e2e8f0',borderRadius:6,background:'#fff',color:'#475569',cursor:'pointer'}} defaultValue="" onChange={e=>e.target.value&&onAttach(e.target.value,a.assetId)}>
            <option value="">이미지 블록 연결</option>
            {imageBlocks.map((b,i)=><option key={b.blockId} value={b.blockId}>이미지 블록 {i+1}</option>)}
          </select>}
          {a.url&&!a.url.startsWith('data:')&&<button className="blog26-photo-copy-btn" onClick={()=>copyUrl(a.assetId,a.url)} title="URL 복사">{copied===a.assetId?'✓ 복사됨':'URL 복사'}</button>}
          <button className="blog26-photo-del-btn" title="삭제" onClick={()=>onDelete(a.assetId)}>×</button>
        </div>}
      </article>)}
      {!assets.length&&<button type="button" className="blog26-photo-empty" onClick={onRegister}><ImageIcon size={20}/><span><b>등록된 사진이 없습니다.</b> 사진을 등록하면 초안 생성 시 자동으로 배치됩니다.</span></button>}
    </div>
  </section>;
}
/** 오토포스트 Pro가 만든 HTML 블록 전용 편집기입니다. 기본은 '미리보기'(정제된 HTML을
 * 실제 서식으로 렌더링)이고, 'HTML 편집'을 누르면 원본 태그를 직접 고칠 수 있습니다. */
function HtmlBlockEditor({block,locked,onChange}:{block:BlogBlock;locked:boolean;onChange:(change:Partial<BlogBlock>)=>void}){
  const [mode,setMode]=useState<'preview'|'edit'>('preview');
  return <div className="blog26-html-block">
    <div className="blog26-html-toggle">
      <button type="button" className={mode==='preview'?'active':''} onClick={()=>setMode('preview')}>미리보기</button>
      <button type="button" className={mode==='edit'?'active':''} onClick={()=>setMode('edit')} disabled={locked}>HTML 편집</button>
    </div>
    {mode==='preview'
      ? <div className="blog26-html-preview" dangerouslySetInnerHTML={{__html:sanitizeHtml(block.text||'')}}/>
      : <textarea rows={14} className="blog26-html-source" value={block.text||''} onChange={e=>onChange({text:e.target.value})} placeholder="HTML 소스" disabled={locked}/>}
  </div>;
}
function AutopostProPanel({project,advertiser,seat,industryCode}:{project:BlogProject;advertiser:ReturnType<typeof useAdvertisers>[0][number]|null;seat:{plan:'trial'|'paid';trial_remaining?:number;status:string}|null;industryCode:string}){
  const billingLabel=!project.billing?'아직 생성 이력 없음':!project.billing.billable?'무료 체험':project.billing.overage?'유료 · 월 한도 초과':'유료 · 기본 제공량';
  return <section className="blog26-side-section">
    <div className="blog26-side-head"><div><b>오토포스트 Pro 정보</b><span>{project.advertiserName}</span></div></div>
    <div className="blog26-info-list">
      <div><span>업종 코드</span><b>{industryCode||'미확인'}</b></div>
      <div><span>사업자등록번호</span><b>{advertiser?.business_reg_no||'미등록'}</b></div>
      <div><span>좌석 플랜</span><b>{seat?seat.plan==='trial'?'무료체험':'유료':'좌석 없음(첫 생성 시 자동 생성)'}</b></div>
      {seat?.plan==='trial'&&<div><span>무료체험 잔여</span><b>{seat.trial_remaining??'-'}건</b></div>}
      {seat&&<div><span>좌석 상태</span><b>{seat.status==='active'?'정상':seat.status}</b></div>}
      <div><span>이번 생성 과금</span><b>{billingLabel}</b></div>
    </div>
    
  </section>;
}
function AdvertiserPanel({style,onEdit,project,advertiser}:{style:BlogStyleProfile|null;onEdit:()=>void;project:BlogProject;advertiser:ReturnType<typeof useAdvertisers>[0][number]|null}){return <section className="blog26-side-section"><div className="blog26-side-head"><div><b>광고주 정보·문체</b><span>{project.advertiserName}</span></div><button className="btn secondary mini" onClick={onEdit}>문체 편집</button></div><div className="blog26-info-list"><div><span>업종</span><b>{advertiser?.industry||project.industry||'미설정'}</b></div><div><span>전화번호</span><b>{advertiser?.phone||'미설정'}</b></div><div><span>주소</span><b>{advertiser?.address||'미설정'}</b></div><div><span>홈페이지</span><b>{advertiser?.website||'미설정'}</b></div><div><span>톤앤매너</span><b>{style?.tone||'미설정'}</b></div><div><span>문체 규칙</span><b>{style?.rules.length||0}개</b></div><div><span>선호 표현</span><b>{style?.preferredPhrases.length||0}개</b></div><div><span>금지 표현</span><b>{style?.prohibitedPhrases.length||0}개</b></div><div><span>기본 CTA</span><b>{style?.cta||'미설정'}</b></div><div><span>학습 참고 원문</span><b>{style?.sourceTexts.length||0}개</b></div></div><p className="blog26-muted">광고주 기본 정보와 문체 프로필을 콘텐츠 생성·검수의 컨텍스트로 사용합니다.</p></section>}

function StyleModal({profile,onClose,onSave}:{profile:BlogStyleProfile;onClose:()=>void;onSave:(p:BlogStyleProfile)=>Promise<void>}){const [form,setForm]=useState(profile);return <div className="modal-backdrop" onClick={onClose}><div className="modal-card blog26-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><h3>광고주 문체·자료</h3><p>광고주별 글쓰기 기준을 백엔드에 저장합니다.</p></div><button className="icon-btn" onClick={onClose}>×</button></div><div className="blog26-modal-form"><label>톤앤매너<input value={form.tone} onChange={e=>setForm({...form,tone:e.target.value})} placeholder="예: 친절한 전문가형"/></label><label>문체 규칙<textarea rows={4} value={form.rules.join('\n')} onChange={e=>setForm({...form,rules:split(e.target.value)})} placeholder="한 줄에 하나씩"/></label><label>선호 표현<textarea rows={3} value={form.preferredPhrases.join('\n')} onChange={e=>setForm({...form,preferredPhrases:split(e.target.value)})}/></label><label>사용하지 않을 표현<textarea rows={3} value={form.prohibitedPhrases.join('\n')} onChange={e=>setForm({...form,prohibitedPhrases:split(e.target.value)})}/></label><label>기본 CTA<input value={form.cta} onChange={e=>setForm({...form,cta:e.target.value})}/></label><label>기존 글/참고 원문<textarea rows={6} value={form.sourceTexts.join('\n\n---\n\n')} onChange={e=>setForm({...form,sourceTexts:e.target.value.split(/\n\s*---\s*\n/).map(x=>x.trim()).filter(Boolean)})} placeholder="기존 글을 붙여 넣고 글 사이를 --- 로 구분하세요."/></label></div><div className="modal-actions"><button className="btn secondary" onClick={onClose}>취소</button><button className="btn primary" onClick={()=>void onSave(form)}><Save size={14}/> 저장</button></div></div></div>}
/** 자산 메뉴의 문서를 골라 참고자료(최대 1,000자)에 넣습니다. 넘치면 서버에서 요약합니다. */
function ReferenceDocModal({advertiserId,currentText,onClose,onInsert}:{advertiserId:string;currentText:string;onClose:()=>void;onInsert:(text:string)=>void}){
  const [docs,setDocs]=useState<ContentAsset[]|null>(null);
  const [busy,setBusy]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [replace,setReplace]=useState(!currentText.trim());
  useEffect(()=>{assetsApi.list('document',advertiserId).then(setDocs).catch(e=>{setDocs([]);setError(e instanceof Error?e.message:'문서를 불러오지 못했습니다.');});},[advertiserId]);
  const base=replace?'':currentText.trim();
  const room=1000-(base?base.length+2:0);
  const pick=async(doc:ContentAsset)=>{
    setError('');
    if(room<100){setError('참고자료가 거의 가득 찼습니다. "기존 내용 바꾸기"를 켜거나 내용을 줄여 주세요.');return;}
    const raw=(doc.content||doc.memo||'').trim();
    if(!raw){setError('이 문서에는 본문이 없습니다. 자산 메뉴에서 파일을 올리거나 본문을 붙여 넣어 주세요.');return;}
    let text=raw.replace(/[ \t]+/g,' ').replace(/\n{3,}/g,'\n\n');
    if(text.length>room){
      setBusy(doc.id);
      try{text=(await assetsApi.summary(doc.id,room)).text;}
      catch(e){setError(e instanceof Error?e.message:'요약하지 못했습니다.');setBusy(null);return;}
      setBusy(null);
    }
    onInsert(base?`${base}\n\n${text}`:text);
  };
  return <div className="modal-backdrop" onClick={onClose}><div className="modal-card blog26-modal" onClick={e=>e.stopPropagation()}>
    <div className="modal-head"><div><h3>자산 문서 불러오기</h3><p>자산 &gt; 문서에 등록한 자료를 참고자료로 넣습니다. 1,000자가 넘으면 핵심만 요약해서 넣습니다.</p></div><button className="icon-btn" onClick={onClose}>×</button></div>
    {currentText.trim()&&<label style={{display:'flex',gap:6,alignItems:'center',fontSize:12,margin:'4px 0 10px'}}><input type="checkbox" checked={replace} onChange={e=>setReplace(e.target.checked)}/> 기존 참고자료 바꾸기 (끄면 뒤에 덧붙임 · 남은 자리 {Math.max(0,room)}자)</label>}
    {error&&<div style={{color:'#dc2626',fontSize:12,margin:'6px 0'}}>{error}</div>}
    {docs===null?<p className="blog26-muted">불러오는 중...</p>:!docs.length?<p className="blog26-muted">등록된 문서가 없습니다. 자산 &gt; 문서에서 먼저 등록하세요.</p>:
    <div style={{display:'flex',flexDirection:'column',gap:8,maxHeight:360,overflowY:'auto'}}>{docs.map(d=>{const len=(d.content||d.memo||'').length;return <div key={d.id} style={{display:'flex',alignItems:'center',gap:10,border:'1px solid #e2e8f0',borderRadius:8,padding:'8px 10px'}}>
      <FileText size={16}/>
      <div style={{flex:1,minWidth:0}}><b style={{fontSize:13}}>{d.name}</b><div style={{fontSize:11,color:'#64748b'}}>{d.advertiserId?'광고주 전용':'공통'} · {len?`본문 ${len.toLocaleString()}자${len>room?' → 요약해서 넣음':''}`:'본문 없음'}{d.tags.length?` · ${d.tags.join(', ')}`:''}</div></div>
      <button className="btn primary mini" disabled={!!busy||!len} onClick={()=>void pick(d)}>{busy===d.id?'요약 중...':'넣기'}</button>
    </div>;})}</div>}
  </div></div>;
}
function AssetModal({advertiserId,assets,imageBlocks,onClose,onAttach,onAdded,onDeleted}:{advertiserId:string;assets:BlogAsset[];imageBlocks:BlogBlock[];onClose:()=>void;onAttach:(blockId:string,assetId:string)=>void;onAdded:(a:BlogAsset)=>void;onDeleted:(id:string)=>void}){
  const [tab,setTab]=useState<'upload'|'url'>('upload');
  const [name,setName]=useState('');const [url,setUrl]=useState('');const [tags,setTags]=useState('');const [caption,setCaption]=useState('');
  const [file,setFile]=useState<File|null>(null);const [preview,setPreview]=useState('');const [uploading,setUploading]=useState(false);const [notice,setNotice]=useState('');
  const pickFile=(f:File|null)=>{setFile(f);if(f){setPreview(URL.createObjectURL(f));if(!name)setName(f.name.replace(/\.[^.]+$/,''));}else{setPreview('');}};
  const addByFile=async(e:FormEvent)=>{e.preventDefault();if(!file)return;setUploading(true);setNotice('');try{const fd=new FormData();fd.append('file',file);fd.append('advertiserId',advertiserId);fd.append('name',name||file.name);fd.append('tags',tags);fd.append('caption',caption);const row=await blogApi.uploadAsset(fd);onAdded(row);setFile(null);setPreview('');setName('');setTags('');setCaption('');setNotice('등록 완료!');}catch(e){setNotice(e instanceof Error?e.message:'업로드 실패');}finally{setUploading(false);}};
  const addByUrl=async(e:FormEvent)=>{e.preventDefault();setUploading(true);setNotice('');try{const row=await blogApi.addAsset({advertiserId,name,url,tags:split(tags),caption});onAdded(row);setName('');setUrl('');setTags('');setCaption('');setNotice('등록 완료!');}catch(e){setNotice(e instanceof Error?e.message:'등록 실패');}finally{setUploading(false);}};
  const del=async(assetId:string)=>{if(!confirm('이 사진을 삭제할까요?'))return;await blogApi.deleteAsset(assetId);onDeleted(assetId);};
  return <div className="modal-backdrop" onClick={onClose}><div className="modal-card blog26-modal" style={{maxWidth:560}} onClick={e=>e.stopPropagation()}>
    <div className="modal-head"><div><h3>사진 등록 / 관리</h3><p>등록된 사진은 AI 글 생성 시 자동으로 어울리는 위치에 배정됩니다.</p></div><button className="icon-btn" onClick={onClose}>×</button></div>
    <div style={{display:'flex',gap:8,marginBottom:14}}><button className={`btn ${tab==='upload'?'btn-primary':'secondary'}`} onClick={()=>setTab('upload')}>📁 파일 업로드</button><button className={`btn ${tab==='url'?'btn-primary':'secondary'}`} onClick={()=>setTab('url')}>🔗 URL 등록</button></div>
    {tab==='upload'?<form className="blog26-asset-form" onSubmit={addByFile}>
      <label className="blog26-file-drop" onClick={()=>document.getElementById('asset-file-input')?.click()} style={{border:'2px dashed #c3d0e8',borderRadius:10,padding:'18px 14px',textAlign:'center',cursor:'pointer',background:preview?'#f0f4ff':'#fafbfc'}}>
        {preview?<img src={preview} alt="" style={{maxHeight:120,maxWidth:'100%',borderRadius:8}}/>:<><ImageIcon size={28} color="#8599b5"/><div style={{marginTop:8,fontSize:13,color:'#7a8a9c'}}>클릭하거나 파일을 여기에 놓으세요<br/><small>JPG·PNG·GIF·WEBP · 최대 5MB</small></div></>}
      </label>
      <input id="asset-file-input" type="file" accept="image/*" style={{display:'none'}} onChange={e=>pickFile(e.target.files?.[0]||null)}/>
      <input value={name} onChange={e=>setName(e.target.value)} placeholder="사진 이름 (예: 대표메뉴 한우등심)" required/>
      <input value={tags} onChange={e=>setTags(e.target.value)} placeholder="태그: 대표메뉴, 한우, 숯불 (쉼표 구분)"/>
      <textarea rows={2} value={caption} onChange={e=>setCaption(e.target.value)} placeholder="AI 설명 (블로그 미노출): 숯불에 구운 한우 등심 - AI가 이 내용으로 사진 위치를 판단합니다. 독자에게는 보이지 않습니다." style={{resize:'vertical'}}/>
      {notice&&<p style={{color:notice.includes('완료')?'#16a34a':'#dc2626',fontSize:12,margin:0}}>{notice}</p>}
      <button className="btn primary" disabled={!file||uploading}>{uploading?'업로드 중...':'사진 등록'}</button>
    </form>:<form className="blog26-asset-form" onSubmit={addByUrl}>
      <input value={name} onChange={e=>setName(e.target.value)} placeholder="사진 이름" required/>
      <input value={url} onChange={e=>setUrl(e.target.value)} placeholder="이미지 URL (https://...)" required/>
      <input value={tags} onChange={e=>setTags(e.target.value)} placeholder="태그: 외관, 야경, 간판"/>
      <textarea rows={2} value={caption} onChange={e=>setCaption(e.target.value)} placeholder="AI 설명 (블로그 미노출): 가게 정면 저녁 전경 - AI 사진 배치용. 독자에게는 보이지 않습니다." style={{resize:'vertical'}}/>
      {notice&&<p style={{color:notice.includes('완료')?'#16a34a':'#dc2626',fontSize:12,margin:0}}>{notice}</p>}
      <button className="btn primary" disabled={uploading}>{uploading?'등록 중...':'등록'}</button>
    </form>}
    {assets.length>0&&<><div style={{borderTop:'1px solid #edf0f4',margin:'16px 0 12px',paddingTop:12,fontWeight:700,fontSize:13}}>등록된 사진 ({assets.length}장)</div>
    <div className="blog26-asset-picker">{assets.map(a=><article key={a.assetId}>
      <div>{a.url?<img src={a.url} alt=""/>:<ImageIcon size={22}/>}</div>
      <div style={{flex:1,minWidth:0}}><b style={{display:'block',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{a.name}</b><small style={{color:'#8592a6'}}>{a.tags.join(', ')||'태그 없음'}</small>{a.caption&&<small style={{display:'block',color:'#5a6a83'}}>{a.caption}</small>}</div>
      <div style={{display:'flex',gap:6,flexShrink:0}}>
        {imageBlocks.length>0&&<select defaultValue="" onChange={e=>e.target.value&&onAttach(e.target.value,a.assetId)}><option value="">본문에 연결</option>{imageBlocks.map((b,i)=><option key={b.blockId} value={b.blockId}>사진 {i+1}</option>)}</select>}
        <button style={{border:'none',background:'none',color:'#dc2626',cursor:'pointer',fontSize:16,lineHeight:1}} onClick={()=>del(a.assetId)} title="삭제">×</button>
      </div>
    </article>)}</div></>}
    <div className="modal-actions"><button className="btn secondary" onClick={onClose}>닫기</button></div>
  </div></div>;
}

function BlogIntegrationModal({advertiserId,onClose,onSaved}:{advertiserId:string;onClose:()=>void;onSaved:()=>void}){
  const current=getAdvertiserBlogIntegration(advertiserId); const [message,setMessage]=useState('');
  const submit=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();const f=new FormData(e.currentTarget);const row=upsertBlogIntegration({integrationId:current?.integrationId,advertiserId,provider:String(f.get('provider')||'external'),displayName:String(f.get('displayName')||'외부 블로그 업체'),connectionStatus:'not_connected',mode:String(f.get('mode')||'external-link') as BlogIntegrationMode,externalSiteUrl:String(f.get('externalSiteUrl')||'')||undefined,apiBaseUrl:String(f.get('apiBaseUrl')||'')||undefined,accountLabel:String(f.get('accountLabel')||'')||undefined,note:'Secret/API 키는 프론트에 저장하지 않음'});const test=await frontendBlogProviderAdapter.testConnection(row);upsertBlogIntegration({...row,connectionStatus:test.ok?'connected':'error',lastSyncAt:test.ok?new Date().toISOString():row.lastSyncAt});setMessage(test.message);setTimeout(onSaved,650);};
  return <div className="modal-backdrop" onClick={onClose}><form className="modal-card blog26-modal" onSubmit={submit} onClick={e=>e.stopPropagation()}>
    <div className="modal-head"><div><h3>블로그 외부 업체 연동</h3><p>업체가 제공하는 방식에 맞게 연결 모드만 설정합니다. ID/PW·API Secret은 브라우저에 저장하지 않습니다.</p></div><button type="button" className="icon-btn" onClick={onClose}>×</button></div>
    <div className="blog26-modal-form">
      <label>표시 이름<input name="displayName" defaultValue={current?.displayName||''} required/></label>
      <label>업체 식별자<input name="provider" defaultValue={current?.provider||'wordpress'}/></label>
      <label>연동 방식<select name="mode" defaultValue={current?.mode||'external-link'}><option value="api">API (워드프레스)</option><option value="sso">SSO/로그인 연동</option><option value="external-link">외부 사이트 이동</option><option value="manual">수동 내보내기</option></select></label>
      <label>계정 표시명<input name="accountLabel" defaultValue={current?.accountLabel||''}/></label>
      <label>외부 사이트 URL<input name="externalSiteUrl" type="url" defaultValue={current?.externalSiteUrl||''} placeholder="https://..."/></label>
      <label>API 기본 URL<input name="apiBaseUrl" type="url" defaultValue={current?.apiBaseUrl||''} placeholder="워드프레스 사이트 주소"/></label>
    </div>
    <p className="blog26-muted">API 모드는 워드프레스 REST API 기준입니다. 사이트에서 Application Password 인증을 켜두어야 하고, 아이디·비밀번호는 실제 전송하는 순간에만 따로 입력받습니다(저장하지 않음).</p>
    {message&&<div className="blog26-notice">{message}</div>}
    <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose}>취소</button><button className="btn primary"><Save size={14}/> 저장 연동 확인</button></div>
  </form></div>;
}

function BlogApiSendModal({integration,onClose,onSend}:{integration:BlogIntegration;onClose:()=>void;onSend:(credentials:{username:string;appPassword:string})=>void}){
  const [username,setUsername]=useState(''); const [appPassword,setAppPassword]=useState(''); const [sending,setSending]=useState(false);
  const submit=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();if(!username.trim()||!appPassword.trim())return;setSending(true);onSend({username:username.trim(),appPassword:appPassword.trim()});};
  return <div className="modal-backdrop" onClick={onClose}><form className="modal-card blog26-modal" onSubmit={submit} onClick={e=>e.stopPropagation()}>
    <div className="modal-head"><div><h3>{integration.displayName}로 전송</h3><p>워드프레스 REST API 기준입니다. 아이디와 Application Password는 이번 전송에만 사용되고 저장되지 않습니다.</p></div><button type="button" className="icon-btn" onClick={onClose}>×</button></div>
    <div className="blog26-modal-form">
      <label>워드프레스 사용자명<input value={username} onChange={e=>setUsername(e.target.value)} autoComplete="off" required/></label>
      <label>Application Password<input type="password" value={appPassword} onChange={e=>setAppPassword(e.target.value)} autoComplete="off" placeholder="워드프레스 프로필 > Application Passwords에서 발급" required/></label>
    </div>
    <div className="blog26-notice">전송 대상: {integration.apiBaseUrl || '(API 기본 URL 미설정)'}</div>
    <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose}>취소</button><button className="btn primary" disabled={sending}><ExternalLink size={15}/> {sending?'전송 중...':'전송'}</button></div>
  </form></div>;
}
