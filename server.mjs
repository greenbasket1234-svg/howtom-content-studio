// ============================================================
// HOWTOM 콘텐츠 제작소 서버
// ------------------------------------------------------------
// 현재 실제 기능:
//   1) 관리자 로그인 (Universe와 같은 계정, 세션은 별도)
//   2) 공통 PostgreSQL 광고주 조회
//   3) 제작: 광고/블로그/영상대본/문서/템플릿/자산 CRUD (전부 PostgreSQL)
//   4) 레퍼런스: Meta 광고 라이브러리 / YouTube / Instagram 검색·저장·보드·경쟁사
//   5) 레퍼런스 자동 수집 Worker (매일 KST 8·20시)
//   6) 공용 AI Gateway (레퍼런스 AI 분석 등 - 블로그 원고 생성과는 별개)
//   7) dist/ 정적 파일 + SPA 라우팅
//
// 미구현: 이미지 제작, TikTok/Threads 커넥터, AI 의미 기반 검색
// 상세 상태·우선순위는 저장소 루트 PRD.md 참고.
// ============================================================
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ctxCanAccessAdvertiser } from './lib/studioHelpers.mjs';
import { importContentInbox } from './lib/contentInbox.mjs';
import { loadScheduleView } from './lib/blogSchedule.mjs';
import { resolveIdleSeconds, sessionClaims, tokenLifetimeAllowed, canRefreshSession, sessionInfo, idleSecondsFor, withStaffMark } from './lib/sessionPolicy.mjs';
import { flightDaysFrom, parseAdLibraryLink } from './lib/adLibraryLink.mjs';
import { buildAngles, pickNextAngle, previewAngles, buildDailyNotes, kstNow } from './lib/blogDailyTopics.mjs';
import { OWN_DRAFT_SCHEMA, buildOwnDraftPrompt, parseOwnDraft, mergeDrafts } from './lib/ownBlogDraft.mjs';
import { SUMMARY_PATH, summaryRange, verifySummaryRequest } from './lib/hubSummarySign.mjs';
import { buildHubSummary } from './lib/hubSummary.mjs';
import { SSO_COOKIE, SSO_ERROR_MESSAGE, createTicketStore, exchangeCode, hubLoginConfig, hubSidClaim, loginCookieHeader, readCookie, readLoginCookie, startLogin, studioClaimsFromHubUser } from './lib/hubLogin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4100);
const DIST_DIR = path.join(__dirname, 'dist');
const JWT_SECRET = process.env.JWT_SECRET || '';
// (2026-12-26, 통합 1단계) 토큰 비밀키를 유니버스와 나눕니다. STUDIO_SESSION_SECRET 을 넣으면 새 토큰은 그것으로 서명하고,
// 전환 기간에는 예전 공유 비밀키(JWT_SECRET)로 서명된 토큰도 받습니다. Railway에서 JWT_SECRET 을 빼면 스튜디오 자기 토큰만 통해요.
const STUDIO_SESSION_SECRET = process.env.STUDIO_SESSION_SECRET || '';
const SIGN_SECRET = STUDIO_SESSION_SECRET || JWT_SECRET;
const VERIFY_SECRETS = [...new Set([STUDIO_SESSION_SECRET, JWT_SECRET].filter(Boolean))];
/** 예전 공유 비밀키로 확인된 토큰(유니버스가 만든 것일 수도 있음). 대표 표시(hub_owner)는 믿지 않습니다. */
const legacySignedTokens = new WeakSet();
const HUB_LOGIN = hubLoginConfig(process.env);
const ssoTickets = createTicketStore();
// 미사용 자동 로그아웃 시간(분). Railway 환경변수 SESSION_IDLE_MINUTES로 바꿀 수 있습니다(기본 30분).
const SESSION_IDLE_SECONDS = resolveIdleSeconds(process.env.SESSION_IDLE_MINUTES);
/** 직원(대표 포함)은 로그인한 뒤 7일 유지(st:1), 광고주 계정은 SESSION_IDLE_MINUTES 미사용 시 로그아웃. who: { type } */
function issueSessionToken(base, who, now = Math.floor(Date.now() / 1000), authTime = now) {
  const idle = idleSecondsFor(who, SESSION_IDLE_SECONDS);
  return { token: signToken(sessionClaims(withStaffMark(base, who), now, idle, authTime)), session: sessionInfo(idle) };
}

// ── 로그인 Rate Limit ────────────────────────────────────────────────────────
// 동일 IP의 과도한 로그인 시도를 차단합니다(brute-force 방어).
// scryptSync는 CPU-intensive해서 반복 요청 시 서버 부하도 큽니다.
const loginAttempts = new Map(); // ip -> { count, resetAt }
const LOGIN_MAX = 10;        // 허용 횟수
const LOGIN_WINDOW_MS = 60_000; // 1분 window
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt < now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return true;
  }
  if (entry.count >= LOGIN_MAX) return false;
  entry.count++;
  return true;
}
// 1시간마다 만료된 항목 정리
setInterval(() => { const now = Date.now(); for (const [k, v] of loginAttempts) if (v.resetAt < now) loginAttempts.delete(k); }, 3_600_000);
const ADMIN_EMAIL = process.env.HOWTOM_ADMIN_EMAIL || '';
const ADMIN_PASSWORD = process.env.HOWTOM_ADMIN_PASSWORD || '';
const ADMIN_NAME = process.env.HOWTOM_ADMIN_NAME || '관리자';
const DATABASE_URL = process.env.DATABASE_URL || '';

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64urlDecode(input) {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}
function hmacSig(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signToken(payload) {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  return `${header}.${body}.${hmacSig(SIGN_SECRET, `${header}.${body}`)}`;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const sigBuf = Buffer.from(signature);
  const matched = VERIFY_SECRETS.find(secret => {
    const expBuf = Buffer.from(hmacSig(secret, `${header}.${body}`));
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  });
  if (!matched) return null;
  try {
    const payload = JSON.parse(base64urlDecode(body));
    if (STUDIO_SESSION_SECRET && matched !== STUDIO_SESSION_SECRET) legacySignedTokens.add(payload);
    if (typeof payload.exp === 'number' && Date.now() / 1000 > payload.exp) return null;
    // 미사용 자동 로그아웃: 정책보다 오래 유효한 토큰(예전 7일짜리 포함)은 받지 않습니다.
    if (!tokenLifetimeAllowed(payload, SESSION_IDLE_SECONDS)) return null;
    return payload;
  } catch {
    return null;
  }
}
function timingSafeStringEqual(a, b) {
  const aBuf = Buffer.from(String(a));
  const bBuf = Buffer.from(String(b));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}
function cleanText(value, max = 1000) {
  return String(value ?? '').trim().slice(0, max);
}
function makeId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

const AD_STATUSES = new Set(['draft','in-progress','review','completed','archived']);
function normalizeAdSource(value) {
  if (!value || typeof value !== 'object') return null;
  const kind = value.kind === 'creative' || value.kind === 'project' ? value.kind : '';
  if (!kind) return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    kind,
    id: cleanText(value.id || '', 200),
    channel: cleanText(value.channel || '', 60),
    name: cleanText(value.name || '', 300),
    headline: cleanText(value.headline || '', 500),
    description: cleanText(value.description || '', 1000),
    body: cleanText(value.body || '', 4000),
    cta: cleanText(value.cta || '', 120),
    thumbnailUrl: /^https:\/\//i.test(String(value.thumbnailUrl || '')) ? cleanText(value.thumbnailUrl, 2000) : '',
    spend: num(value.spend), clicks: num(value.clicks), impressions: num(value.impressions), conversions: num(value.conversions),
  };
}

// 유니버스 매체 코드 → 광고 제작 화면의 매체 이름.
function studioChannelLabel(channel, campaignType, mediaType) {
  const c = String(channel || '').toLowerCase();
  const t = String(campaignType || '').toLowerCase();
  if (c === 'meta' || c === 'facebook' || c === 'instagram') return '메타';
  if (c.startsWith('naver')) return (t.includes('gfa') || t.includes('display') || c.includes('gfa')) ? '네이버 GFA' : '네이버 검색';
  if (c === 'google') return (t.includes('video') || t.includes('youtube') || String(mediaType || '').toLowerCase().includes('video')) ? '유튜브' : '구글 검색';
  if (c === 'youtube') return '유튜브';
  if (c === 'kakao') return '카카오';
  if (c === 'daangn' || c === 'karrot') return '당근';
  if (c === 'tiktok') return '틱톡';
  return channel || '';
}

function normalizeAdProject(body = {}, current = null) {
  const stamp = new Date().toISOString();
  const base = current || {};
  const stringList = (value, fallback = []) => Array.isArray(value) ? value.map(x => cleanText(x, 500)).slice(0, 20) : fallback;
  const variantsSource = Array.isArray(body.copyVariants) ? body.copyVariants : (Array.isArray(base.copyVariants) ? base.copyVariants : []);
  const copyVariants = variantsSource.slice(0, 3).map((v, index) => ({
    variantId: cleanText(v?.variantId || `variant-${index + 1}`, 120),
    label: cleanText(v?.label || `${String.fromCharCode(65 + index)}안`, 40),
    headline: cleanText(v?.headline || '', 500),
    description: cleanText(v?.description || '', 1000),
    body: cleanText(v?.body || '', 12000),
    cta: cleanText(v?.cta || '더 알아보기', 120),
  }));
  while (copyVariants.length < 3) {
    const index = copyVariants.length;
    copyVariants.push({ variantId:`variant-${index+1}`, label:`${String.fromCharCode(65+index)}안`, headline:'', description:'', body:'', cta:'더 알아보기' });
  }
  const imageSource = body.imagePlan && typeof body.imagePlan === 'object' ? body.imagePlan : (base.imagePlan || {});
  const videoSource = body.videoPlan && typeof body.videoPlan === 'object' ? body.videoPlan : (base.videoPlan || {});
  const statusCandidate = cleanText(body.status ?? base.status ?? 'draft', 40);
  return {
    ...base,
    projectId: base.projectId || cleanText(body.projectId || '', 120),
    title: cleanText(body.title ?? base.title ?? '새 광고 제작', 240),
    advertiserId: cleanText(body.advertiserId ?? base.advertiserId ?? '', 120),
    advertiserName: cleanText(body.advertiserName ?? base.advertiserName ?? '', 160),
    channel: cleanText(body.channel ?? base.channel ?? '메타', 120),
    objective: cleanText(body.objective ?? base.objective ?? 'DB 수집', 120),
    creativeType: cleanText(body.creativeType ?? base.creativeType ?? '정사각형 이미지', 120),
    representativeKpi: cleanText(body.representativeKpi ?? base.representativeKpi ?? 'DB당 비용', 120),
    target: cleanText(body.target ?? base.target ?? '', 3000),
    keyBenefit: cleanText(body.keyBenefit ?? base.keyBenefit ?? '', 3000),
    price: cleanText(body.price ?? base.price ?? '', 1000),
    mandatoryText: cleanText(body.mandatoryText ?? base.mandatoryText ?? '', 6000),
    prohibitedText: cleanText(body.prohibitedText ?? base.prohibitedText ?? '', 6000),
    landingUrl: cleanText(body.landingUrl ?? base.landingUrl ?? '', 2000),
    format: cleanText(body.format ?? base.format ?? '1:1', 80),
    hookType: cleanText(body.hookType ?? base.hookType ?? '', 120),
    hooks: (() => { const values = stringList(body.hooks, Array.isArray(base.hooks) ? base.hooks : ['', '', '']).slice(0, 3); while (values.length < 3) values.push(''); return values; })(),
    copyVariants,
    imagePlan: {
      visualType: cleanText(imageSource.visualType || '', 500), subject: cleanText(imageSource.subject || '', 3000),
      background: cleanText(imageSource.background || '', 3000), mainText: cleanText(imageSource.mainText || '', 1500),
      subText: cleanText(imageSource.subText || '', 1500), ratio: cleanText(imageSource.ratio || '1:1', 80), textRatio: cleanText(imageSource.textRatio || '', 120),
    },
    videoPlan: {
      length: cleanText(videoSource.length || '', 120), style: cleanText(videoSource.style || '', 500),
      hook3s: cleanText(videoSource.hook3s || '', 3000), scenes: cleanText(videoSource.scenes || '', 12000), endingCta: cleanText(videoSource.endingCta || '', 1500),
    },
    referenceIds: stringList(body.referenceIds, Array.isArray(base.referenceIds) ? base.referenceIds : []).slice(0, 100),
    resultAssetIds: stringList(body.resultAssetIds, Array.isArray(base.resultAssetIds) ? base.resultAssetIds : []).slice(0, 100),
    status: AD_STATUSES.has(statusCandidate) ? statusCandidate : 'draft',
    // 간편 제작: 어떤 소재/프로젝트를 불러와 다시 만들었는지, 어떤 안을 골랐는지, AI에 한 줄로 뭘 요청했는지.
    source: normalizeAdSource(body.source !== undefined ? body.source : base.source),
    selectedVariantId: cleanText(body.selectedVariantId ?? base.selectedVariantId ?? '', 120),
    aiRequest: cleanText(body.aiRequest ?? base.aiRequest ?? '', 500),
    createdAt: base.createdAt || cleanText(body.createdAt || stamp, 80),
    updatedAt: stamp,
  };
}

let pgPool = null;
if (DATABASE_URL) {
  try {
    const pg = await import('pg');
    pgPool = new pg.default.Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 3,
    });
  } catch (error) {
    console.error('[오류] PostgreSQL 연결 모듈을 초기화하지 못했습니다:', error?.message || error);
  }
} else {
  console.warn('[안내] DATABASE_URL이 없어 DB 기능은 사용할 수 없습니다.');
}

let cachedTenantId = null;
async function getCurrentTenantId() {
  if (cachedTenantId) return cachedTenantId;
  if (!pgPool) return null;
  const result = await pgPool.query(`SELECT id FROM tenants WHERE slug = 'howtom' LIMIT 1`);
  cachedTenantId = result.rows[0]?.id || null;
  return cachedTenantId;
}

async function ensureAdTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS ad_projects (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_ad_projects_tenant ON ad_projects(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_ad_projects_advertiser ON ad_projects(tenant_id, advertiser_id);
  `);
}

function normalizeTemplate(body = {}, current = null) {
  const base = current || {};
  const blocksSource = Array.isArray(body.blocks) ? body.blocks : (Array.isArray(base.blocks) ? base.blocks : []);
  const blocks = blocksSource.slice(0, 20).map((b, i) => ({
    blockId: cleanText(b?.blockId || `block-${i + 1}`, 60),
    label: cleanText(b?.label || `블록 ${i + 1}`, 120),
    blockType: cleanText(b?.blockType || 'textarea', 30),
    defaultValue: cleanText(b?.defaultValue || '', 4000),
  }));
  const rulesSource = Array.isArray(body.rules) ? body.rules : (Array.isArray(base.rules) ? base.rules : []);
  const rules = rulesSource.slice(0, 10).map(r => ({ field: cleanText(r?.field || '', 60), type: cleanText(r?.type || 'maxLength', 30), value: typeof r?.value === 'number' ? r.value : cleanText(r?.value || '', 200) }));
  const tags = Array.isArray(body.tags) ? body.tags.map(x => cleanText(x, 60)).filter(Boolean).slice(0, 20) : (base.tags || []);
  return {
    ...base,
    templateId: base.templateId || cleanText(body.templateId || '', 120),
    name: cleanText(body.name ?? base.name ?? '새 템플릿', 200),
    templateType: cleanText(body.templateType ?? base.templateType ?? 'ad-copy', 40),
    advertiserId: cleanText(body.advertiserId ?? base.advertiserId ?? '', 120) || null,
    advertiserName: cleanText(body.advertiserName ?? base.advertiserName ?? '', 160),
    channel: cleanText(body.channel ?? base.channel ?? '', 120),
    description: cleanText(body.description ?? base.description ?? '', 500),
    blocks, rules, tags,
    version: Number.isFinite(body.version) ? body.version : (base.version ?? 1),
    isFavorite: typeof body.isFavorite === 'boolean' ? body.isFavorite : (base.isFavorite ?? false),
    useCount: Number.isFinite(body.useCount) ? body.useCount : (base.useCount ?? 0),
    parentTemplateId: cleanText(body.parentTemplateId ?? base.parentTemplateId ?? '', 120) || null,
  };
}

async function ensureTemplateTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS content_templates (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      template_type TEXT NOT NULL DEFAULT 'ad-copy',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_content_templates_tenant ON content_templates(tenant_id);
  `);
}

function normalizeDocumentProject(body = {}, current = null) {
  const base = current || {};
  const blocksSource = Array.isArray(body.blocks) ? body.blocks : (Array.isArray(base.blocks) ? base.blocks : []);
  const blocks = blocksSource.slice(0, 60).map((b, i) => ({
    blockId: cleanText(b?.blockId || `doc-${i + 1}`, 60),
    type: cleanText(b?.type || 'paragraph', 20),
    title: cleanText(b?.title || '', 200),
    text: cleanText(b?.text || '', 8000),
  }));
  return {
    ...base,
    projectId: base.projectId || cleanText(body.projectId || '', 120),
    title: cleanText(body.title ?? base.title ?? '새 문서', 240),
    advertiserId: cleanText(body.advertiserId ?? base.advertiserId ?? '', 120),
    advertiserName: cleanText(body.advertiserName ?? base.advertiserName ?? '', 160),
    documentType: cleanText(body.documentType ?? base.documentType ?? '기획서', 60),
    blocks,
    status: cleanText(body.status ?? base.status ?? 'draft', 40),
  };
}

async function ensureDocumentTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS document_projects (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_document_projects_tenant ON document_projects(tenant_id);
  `);
}

function normalizeVideoScriptProject(body = {}, current = null) {
  const base = current || {};
  const scenesSource = Array.isArray(body.scenes) ? body.scenes : (Array.isArray(base.scenes) ? base.scenes : []);
  const scenes = scenesSource.slice(0, 40).map((s, i) => ({
    sceneId: cleanText(s?.sceneId || `scene-${i + 1}`, 60),
    order: Number.isFinite(s?.order) ? s.order : i + 1,
    startSecond: Number.isFinite(s?.startSecond) ? s.startSecond : 0,
    endSecond: Number.isFinite(s?.endSecond) ? s.endSecond : 0,
    purpose: cleanText(s?.purpose || 'other', 20),
    visual: cleanText(s?.visual || '', 500),
    narration: cleanText(s?.narration || '', 1000),
    caption: cleanText(s?.caption || '', 500),
  }));
  return {
    ...base,
    projectId: base.projectId || cleanText(body.projectId || '', 120),
    title: cleanText(body.title ?? base.title ?? '새 영상 대본', 240),
    advertiserId: cleanText(body.advertiserId ?? base.advertiserId ?? '', 120),
    advertiserName: cleanText(body.advertiserName ?? base.advertiserName ?? '', 160),
    videoType: cleanText(body.videoType ?? base.videoType ?? '숏폼 광고', 60),
    targetSeconds: Number.isFinite(body.targetSeconds) ? body.targetSeconds : (base.targetSeconds ?? 30),
    ratio: cleanText(body.ratio ?? base.ratio ?? '9:16', 20),
    keyMessage: cleanText(body.keyMessage ?? base.keyMessage ?? '', 500),
    cta: cleanText(body.cta ?? base.cta ?? '', 120),
    scenes,
    status: cleanText(body.status ?? base.status ?? 'draft', 40),
  };
}

async function ensureVideoScriptTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS video_script_projects (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_video_script_projects_tenant ON video_script_projects(tenant_id);
  `);
}

async function ensureAssetTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS content_assets (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      asset_type TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT,
      tags TEXT[] NOT NULL DEFAULT '{}',
      memo TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_content_assets_tenant ON content_assets(tenant_id, asset_type);
    -- 문서 자산의 본문 텍스트(파일 업로드·직접 입력). 블로그 참고자료로 불러옵니다.
    ALTER TABLE content_assets ADD COLUMN IF NOT EXISTS content TEXT;
  `);
}

// ── 구글 드라이브 공유 링크 처리 ─────────────────────────────────────────
// 드라이브 '보기' 링크(…/file/d/ID/view)는 HTML 페이지라 <img>에 바로 못 씁니다.
// 파일 ID를 뽑아 이미지로 바로 열리는 썸네일 주소로 바꿉니다. 파일은 '링크가 있는 모든 사용자'로 공유돼야 합니다.
function googleDriveFileId(url) {
  const u = String(url || '').trim();
  if (!/^https:\/\/(drive|docs)\.google\.com\//.test(u)) return null;
  const m = u.match(/\/(?:file|document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]{10,})/) || u.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  return m ? m[1] : null;
}
function isGoogleDriveFolder(url) { return /^https:\/\/drive\.google\.com\/(drive\/(u\/\d+\/)?folders|embeddedfolderview)/.test(String(url || '').trim()); }
function normalizeImageUrl(url) {
  const id = googleDriveFileId(url);
  return id && /drive\.google\.com/.test(url) ? `https://drive.google.com/thumbnail?id=${id}&sz=w1600` : url;
}
// 구글 문서/드라이브 텍스트 파일 링크에서 본문을 읽어 옵니다(공개 공유 필요). 실패하면 null.
async function fetchGoogleDocText(url) {
  const id = googleDriveFileId(url);
  if (!id) return null;
  const target = /docs\.google\.com\/document\//.test(url)
    ? `https://docs.google.com/document/d/${id}/export?format=txt`
    : /docs\.google\.com\/spreadsheets\//.test(url)
      ? `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`
      : `https://drive.google.com/uc?export=download&id=${id}`;
  try {
    const r = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const ct = r.headers.get('content-type') || '';
    if (!/text\/(plain|csv|markdown)|application\/(json|csv)/.test(ct)) return null; // 로그인 페이지·PDF 등은 건너뜀
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) return null;
    return extractDocumentText({ name: 'drive.txt', mime: 'text/plain', data: buf }) || null;
  } catch { return null; }
}

// ── 자산(content_assets) ↔ 블로그 사진 라이브러리 연결 ──────────────────
// 자산 페이지에 등록한 이미지(URL 있는 것)를 블로그 사진 라이브러리와 같은 모양으로 돌려줍니다.
// advertiserIds가 배열이면 그 광고주 자산만, null이면 전체(공통 자산 포함)입니다.
async function listStudioImageAssets(tenantId, advertiserIds) {
  if (!pgPool) return [];
  const params = [tenantId];
  let scope = '';
  if (advertiserIds !== null) { params.push(advertiserIds); scope = ` AND advertiser_id::text = ANY($2::text[])`; }
  const r = await pgPool.query(
    `SELECT id, advertiser_id::text as "advertiserId", name, url, tags, memo, created_at as "createdAt"
       FROM content_assets WHERE tenant_id=$1 AND asset_type='image' AND url IS NOT NULL AND url <> ''${scope}
      ORDER BY created_at DESC LIMIT 300`, params).catch(() => ({ rows: [] }));
  return r.rows.map(a => ({
    assetId: a.id, advertiserId: a.advertiserId || '', name: a.name, url: normalizeImageUrl(a.url),
    tags: Array.isArray(a.tags) ? a.tags : [], caption: a.memo || '',
    createdAt: a.createdAt, source: 'studio-asset',
  }));
}

// ── 블로그 초안 참고자료(notes, 최대 1,000자) 구성 ─────────────────────────
// 직접 입력한 참고자료 + 광고주의 '자산 > 문서'(본문이 있는 것)를 합쳐 1,000자 안에 담습니다.
// 넘치면 AI로 소구점 위주 요약(같은 입력은 메모리에 캐시), AI가 없으면 문서별로 앞부분을 나눠 담습니다.
const BLOG_NOTES_LIMIT = 1000;
const blogNotesSummaryCache = new Map();
async function buildBlogNotes(tenantId, advertiserId, manualText, excludedIds) {
  const manual = String(manualText || '').trim().slice(0, BLOG_NOTES_LIMIT);
  const excluded = new Set(Array.isArray(excludedIds) ? excludedIds.map(String) : []);
  let docs = [];
  if (pgPool && advertiserId) {
    const r = await pgPool.query(
      `SELECT id, name, tags, content FROM content_assets
        WHERE tenant_id=$1 AND asset_type='document' AND advertiser_id::text=$2 AND content IS NOT NULL AND length(trim(content)) > 0
        ORDER BY created_at DESC LIMIT 30`, [tenantId, advertiserId]).catch(() => ({ rows: [] }));
    docs = r.rows.filter(d => !excluded.has(d.id));
    // '소구점'·'필수' 태그 문서를 앞에 둡니다.
    const priority = d => (Array.isArray(d.tags) && d.tags.some(t => /소구|필수|강조/.test(t)) ? 0 : 1);
    docs.sort((a, b) => priority(a) - priority(b));
  }
  const room = BLOG_NOTES_LIMIT - (manual ? manual.length + 2 : 0);
  if (!docs.length || room < 80) return { notes: manual, usedDocs: [], summarized: false };
  const clean = t => String(t).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const docsText = docs.map(d => `[${d.name}]\n${clean(d.content)}`).join('\n\n');
  let docPart = docsText; let summarized = false;
  if (docsText.length > room) {
    summarized = true;
    const key = crypto.createHash('sha256').update(`${room}|${docsText}`).digest('hex');
    docPart = blogNotesSummaryCache.get(key) || '';
    if (!docPart && aiInsightsConfigured()) {
      try {
        const out = await callAiInsights(
          '당신은 블로그 원고 작성을 돕는 편집자입니다. 광고주가 블로그에 꼭 들어가길 원하는 소구점·사실(서비스·가격·지역·연락처·차별점·이벤트 등)을 빠짐없이, 중복 없이 한국어 개조식으로 압축합니다. 없는 내용을 지어내지 말고 머리말 없이 본문만 출력하세요.',
          `아래 광고주 자료들을 공백 포함 ${room - 40}자 이내로 압축하세요. 앞에 있는 자료일수록 중요합니다.\n\n${docsText.slice(0, 30000)}`);
        docPart = String(out || '').trim().slice(0, room);
      } catch (e) { console.warn('[블로그 참고자료] AI 요약 실패, 앞부분으로 대체:', e?.message); }
    }
    if (!docPart) {
      // 문서마다 같은 몫으로 앞부분을 잘라 담습니다.
      const share = Math.max(60, Math.floor(room / docs.length) - 4);
      docPart = docs.map(d => { const t = `[${d.name}] ${clean(d.content).replace(/\n+/g, ' ')}`; return t.length > share ? t.slice(0, share - 1) + '…' : t; }).join('\n').slice(0, room);
    }
    if (docPart) blogNotesSummaryCache.set(key, docPart);
    if (blogNotesSummaryCache.size > 200) blogNotesSummaryCache.delete(blogNotesSummaryCache.keys().next().value);
  }
  return { notes: manual ? `${manual}\n\n${docPart}` : docPart, usedDocs: docs.map(d => ({ id: d.id, name: d.name })), summarized };
}

// multipart/form-data 본문을 읽어 { fields, file } 로 돌려줍니다(Node 내장만 사용).
async function readMultipart(req, maxBytes) {
  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
  if (!contentType.includes('multipart/form-data') || !boundaryMatch) throw Object.assign(new Error('multipart/form-data 형식으로 전송하세요.'), { status: 400 });
  const declared = parseInt(req.headers['content-length'] || '0', 10);
  if (declared > maxBytes) { req.resume(); throw Object.assign(new Error(`파일이 너무 큽니다. ${Math.round(maxBytes / 1024 / 1024)}MB 이하로 올려주세요.`), { status: 413 }); }
  const boundary = '--' + boundaryMatch[1].replace(/^"|"$/g, '');
  const chunks = []; let received = 0;
  for await (const chunk of req) {
    received += chunk.length;
    if (received > maxBytes) { req.destroy(); throw Object.assign(new Error(`파일이 너무 큽니다. ${Math.round(maxBytes / 1024 / 1024)}MB 이하로 올려주세요.`), { status: 413 }); }
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  const fields = {}; let file = null;
  let start = buf.indexOf(boundary);
  while (start !== -1) {
    start += boundary.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    if (buf.slice(start, start + 2).toString() === '\r\n') start += 2;
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const header = buf.slice(start, headerEnd).toString('utf-8');
    const bodyStart = headerEnd + 4;
    const nextBound = buf.indexOf('\r\n' + boundary, bodyStart);
    const body = buf.slice(bodyStart, nextBound === -1 ? buf.length : nextBound);
    const nameMatch = header.match(/name="([^"]+)"/);
    const fileMatch = header.match(/filename="([^"]*)"/);
    const ctMatch = header.match(/Content-Type:\s*([^\r\n]+)/i);
    if (nameMatch) {
      if (fileMatch && fileMatch[1]) file = { name: fileMatch[1], mime: ctMatch ? ctMatch[1].trim() : 'application/octet-stream', data: body };
      else fields[nameMatch[1]] = body.toString('utf-8');
    }
    start = nextBound === -1 ? -1 : nextBound;
  }
  return { fields, file };
}

// 업로드 이미지를 검증·리사이즈(긴 변 1280px, JPEG 82)해 저장하고 공개 URL을 돌려줍니다.
// 블로그 사진 업로드와 같은 저장소(blog_asset_files + Cloudinary)를 씁니다.
async function storeUploadedImage(req, tenantId, assetId, file) {
  const ALLOWED = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
  if (!ALLOWED.some(m => file.mime.startsWith(m))) throw Object.assign(new Error(`허용되지 않는 파일 형식입니다(${file.mime}). JPEG·PNG·WEBP·GIF만 올릴 수 있습니다.`), { status: 400 });
  const sharp = (await import('sharp').catch(() => null))?.default;
  if (!sharp) throw Object.assign(new Error('서버에 sharp가 없어 이미지를 처리할 수 없습니다.'), { status: 500 });
  let data;
  try {
    const img = sharp(file.data).rotate();
    const meta = await img.metadata();
    const w = meta.width || 0, h = meta.height || 0;
    let pipeline = img.toColorspace('srgb');
    if (Math.max(w, h) > 1280) pipeline = pipeline.resize({ width: w >= h ? 1280 : undefined, height: h > w ? 1280 : undefined, fit: 'inside', withoutEnlargement: true });
    data = await pipeline.jpeg({ quality: 82 }).toBuffer();
  } catch {
    throw Object.assign(new Error('유효한 이미지 파일이 아닙니다. JPEG·PNG·WEBP 파일을 올려주세요.'), { status: 400 });
  }
  await pgPool.query('INSERT INTO blog_asset_files (id, tenant_id, mime_type, size_bytes, data) VALUES ($1,$2,$3,$4,$5)', [assetId, tenantId, 'image/jpeg', data.length, data]);
  const cloudinaryUrl = await uploadToCloudinary(data, 'image/jpeg', assetId);
  if (cloudinaryUrl) return cloudinaryUrl;
  const host = req.headers.host || '';
  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '';
  const isSecure = process.env.SITE_URL || railwayDomain || host.includes('railway.app') || host.includes('howtom');
  const baseUrl = (process.env.SITE_URL || railwayDomain || `${isSecure ? 'https' : 'http'}://${host}`).replace(/\/$/, '');
  return `${baseUrl}/photos/${assetId}.jpg`;
}

// 문서 파일에서 텍스트를 꺼냅니다. 현재는 텍스트 계열(TXT·MD·CSV·JSON)만 지원합니다.
function extractDocumentText(file) {
  const lower = file.name.toLowerCase();
  const isText = /\.(txt|md|markdown|csv|tsv|json)$/.test(lower) || file.mime.startsWith('text/');
  if (!isText) throw Object.assign(new Error('문서 파일은 TXT·MD·CSV만 올릴 수 있습니다. PDF·워드는 내용을 복사해 "본문"에 붙여 넣어 주세요.'), { status: 400 });
  let text = file.data.toString('utf-8').replace(/^\uFEFF/, '');
  if (text.includes('\uFFFD')) {
    // UTF-8이 아니면(윈도우 메모장 ANSI 등) EUC-KR로 다시 읽어 봅니다.
    try { text = new TextDecoder('euc-kr').decode(file.data); } catch { /* 그대로 사용 */ }
  }
  return text.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
}

async function ensureReferenceTables() {
  if (!pgPool) return;
  await pgPool.query(`
    -- 저장된 레퍼런스(광고). 검색 결과 자체는 저장하지 않고, 사용자가 "저장" 누른 것만 여기 들어옵니다.
    CREATE TABLE IF NOT EXISTS content_references (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      platform TEXT NOT NULL DEFAULT 'meta',
      external_id TEXT,
      page_name TEXT,
      is_competitor BOOLEAN NOT NULL DEFAULT false,
      body TEXT,
      headline TEXT,
      description TEXT,
      cta TEXT,
      landing_url TEXT,
      thumbnail_url TEXT,
      media_type TEXT,
      ad_snapshot_url TEXT,
      country TEXT,
      start_date DATE,
      is_active BOOLEAN,
      flight_days INTEGER,
      view_count BIGINT,
      like_count BIGINT,
      tags TEXT[] NOT NULL DEFAULT '{}',
      memo TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_content_references_tenant ON content_references(tenant_id, advertiser_id);

    -- 광고주별로 등록해두는 경쟁 브랜드 목록
    CREATE TABLE IF NOT EXISTS reference_competitors (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
      brand_name TEXT NOT NULL,
      page_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_reference_competitors_advertiser ON reference_competitors(advertiser_id);

    -- 레퍼런스 보드(폴더처럼 레퍼런스를 모아두는 단위)
    CREATE TABLE IF NOT EXISTS reference_boards (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_reference_boards_tenant ON reference_boards(tenant_id);

    -- 하나의 레퍼런스가 여러 보드에 동시에 들어갈 수 있도록 하는 다대다 연결 테이블
    CREATE TABLE IF NOT EXISTS reference_board_items (
      board_id TEXT NOT NULL REFERENCES reference_boards(id) ON DELETE CASCADE,
      reference_id TEXT NOT NULL REFERENCES content_references(id) ON DELETE CASCADE,
      added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (board_id, reference_id)
    );
    ALTER TABLE content_references ADD COLUMN IF NOT EXISTS view_count BIGINT;
    ALTER TABLE content_references ADD COLUMN IF NOT EXISTS like_count BIGINT;
    ALTER TABLE content_references ADD COLUMN IF NOT EXISTS ai_analysis JSONB;
    ALTER TABLE content_references ADD COLUMN IF NOT EXISTS ai_analyzed_at TIMESTAMPTZ;
  `);
}

/**
 * Meta 광고 라이브러리(Ad Library) 연동
 * ------------------------------------------------------------
 * 중요: 광고 성과 조회용 META_ACCESS_TOKEN과는 완전히 별개입니다. 신원 확인(Identity
 * Confirmation, facebook.com/ID)을 통과한 계정/앱의 토큰이 필요합니다. 이미지·영상 원본
 * 파일은 제공하지 않으며(ad_snapshot_url로 미리보기 페이지만 제공), 상업 광고의 노출·지출
 * 데이터도 기본적으로 제공되지 않습니다 - 지원되지 않는 성과 데이터를 지어내지 않습니다.
 */
const META_AD_LIBRARY_TOKEN = process.env.META_AD_LIBRARY_ACCESS_TOKEN || '';
const AD_LIBRARY_FIELDS = [
  'id', 'page_id', 'page_name', 'ad_creation_time', 'ad_delivery_start_time', 'ad_delivery_stop_time',
  'ad_creative_bodies', 'ad_creative_link_titles', 'ad_creative_link_descriptions', 'ad_creative_link_captions',
  'ad_snapshot_url', 'publisher_platforms', 'languages',
].join(',');
function adLibraryConfigured() { return Boolean(META_AD_LIBRARY_TOKEN); }

/** 광고 시작일과 종료 여부로 게재일수를 계산합니다(종료됐으면 종료일까지, 운영 중이면 오늘까지). */
function computeFlightDays(startTime, stopTime) {
  if (!startTime) return null;
  const start = new Date(startTime);
  const end = stopTime ? new Date(stopTime) : new Date();
  const days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  return Number.isFinite(days) && days >= 0 ? days : null;
}
function normalizeAdLibraryRow(row) {
  const flightDays = computeFlightDays(row.ad_delivery_start_time, row.ad_delivery_stop_time);
  return {
    externalId: row.id, pageId: row.page_id || null, pageName: row.page_name || '(페이지명 없음)',
    body: (row.ad_creative_bodies || [])[0] || '', headline: (row.ad_creative_link_titles || [])[0] || '',
    description: (row.ad_creative_link_descriptions || [])[0] || '', cta: (row.ad_creative_link_captions || [])[0] || '',
    adSnapshotUrl: row.ad_snapshot_url || null,
    startDate: row.ad_delivery_start_time ? row.ad_delivery_start_time.slice(0, 10) : null,
    isActive: !row.ad_delivery_stop_time, flightDays,
    // 30일 이상 계속 게재 중이면 "장기 게재" 후보로 봅니다. 실제 성과(ROAS 등)를 확인한 게
    // 아니므로 "성과 우수"라고 단정하지 않고 "장기 게재"라고만 표현합니다.
    isLongRunning: flightDays !== null && flightDays >= 30 && !row.ad_delivery_stop_time,
    platforms: row.publisher_platforms || [],
  };
}
/** 키워드 또는 특정 페이지 ID로 Meta 광고 라이브러리를 검색합니다. */
async function searchMetaAdLibrary({ keyword, pageIds, country = 'KR' }) {
  if (!adLibraryConfigured()) throw new Error('Meta 광고 라이브러리 API가 연결되지 않았습니다. 관리자가 META_AD_LIBRARY_ACCESS_TOKEN(신원 확인을 마친 토큰)을 설정해야 합니다.');
  if (!keyword && (!pageIds || !pageIds.length)) throw new Error('검색어 또는 경쟁 브랜드(페이지)를 선택하세요.');
  const params = new URLSearchParams({ access_token: META_AD_LIBRARY_TOKEN, ad_reached_countries: JSON.stringify([country]), ad_type: 'ALL', fields: AD_LIBRARY_FIELDS, limit: '50' });
  if (keyword) params.set('search_terms', keyword);
  if (pageIds && pageIds.length) params.set('search_page_ids', JSON.stringify(pageIds));
  const res = await fetch(`https://graph.facebook.com/v21.0/ads_archive?${params.toString()}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Meta 광고 라이브러리 API HTTP ${res.status}`);
  return (data.data || []).map(normalizeAdLibraryRow);
}

/**
 * YouTube 커넥터 (PHASE 5)
 * ------------------------------------------------------------
 * Meta 광고 라이브러리와 달리 YouTube는 "광고 라이브러리" 개념이 없어, 일반 공개
 * 영상을 검색합니다(경쟁사 채널 리서치·인기 영상 참고용). 조회수·좋아요 수는 YouTube가
 * 공개적으로 제공하는 값이라 표시해도 되지만, 실제 광고 성과(클릭·전환 등)는 알 수 없으므로
 * 절대 표시하지 않습니다.
 */
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
function youtubeConfigured() { return Boolean(YOUTUBE_API_KEY); }

async function searchYoutubeVideos({ keyword, channelId }) {
  if (!youtubeConfigured()) throw new Error('YouTube 연동이 설정되지 않았습니다. 관리자가 YOUTUBE_API_KEY(YouTube Data API v3)를 등록해야 합니다.');
  if (!keyword && !channelId) throw new Error('검색어 또는 경쟁 채널을 선택하세요.');
  const searchParams = new URLSearchParams({ key: YOUTUBE_API_KEY, part: 'snippet', type: 'video', order: 'date', maxResults: '25', regionCode: 'KR', relevanceLanguage: 'ko' });
  if (keyword) searchParams.set('q', keyword);
  if (channelId) searchParams.set('channelId', channelId);
  const searchRes = await fetch(`https://www.googleapis.com/youtube/v3/search?${searchParams.toString()}`);
  const searchData = await searchRes.json();
  if (!searchRes.ok) throw new Error(searchData?.error?.message || `YouTube API HTTP ${searchRes.status}`);
  const videoIds = (searchData.items || []).map(item => item.id?.videoId).filter(Boolean);
  if (!videoIds.length) return [];

  // 조회수·좋아요 수는 검색 결과에 없어서, videos.list로 한 번 더 조회합니다.
  const statsParams = new URLSearchParams({ key: YOUTUBE_API_KEY, part: 'statistics,contentDetails', id: videoIds.join(',') });
  const statsRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?${statsParams.toString()}`);
  const statsData = await statsRes.json();
  const statsById = new Map((statsData.items || []).map(item => [item.id, item]));

  return (searchData.items || []).map(item => {
    const videoId = item.id?.videoId;
    const stats = statsById.get(videoId);
    return {
      externalId: videoId,
      pageId: item.snippet?.channelId || null,
      pageName: item.snippet?.channelTitle || '(채널명 없음)',
      headline: item.snippet?.title || '',
      description: item.snippet?.description || '',
      body: '', cta: '',
      thumbnailUrl: item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.default?.url || null,
      adSnapshotUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null,
      startDate: item.snippet?.publishedAt ? item.snippet.publishedAt.slice(0, 10) : null,
      isActive: true, flightDays: null, isLongRunning: false, platforms: ['youtube'],
      viewCount: stats?.statistics?.viewCount ? Number(stats.statistics.viewCount) : null,
      likeCount: stats?.statistics?.likeCount ? Number(stats.statistics.likeCount) : null,
    };
  });
}

/**
 * Instagram 일반 콘텐츠 (PHASE 6) — 해시태그 검색
 * ------------------------------------------------------------
 * Instagram Graph API의 공식 해시태그 검색만 사용합니다(비공식 스크래핑 없음).
 * 이 API는 특성상 "내가 연결한 비즈니스 계정을 대신해서" 검색하는 구조라 매번
 * ig_business_account_id가 필요하고, 그 계정 기준으로 주당 30개 해시태그까지만
 * 검색할 수 있습니다(Meta의 API 제약, HOWTOM이 만든 제약이 아닙니다).
 */
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN || '';
// 하우투엠 Instagram 비즈니스 계정 ID(17841...로 시작하는 숫자). 해시태그 검색과
// 다른 비즈니스 계정 조회(Business Discovery)가 모두 "이 계정을 대신해서" 실행됩니다.
const INSTAGRAM_BUSINESS_ACCOUNT_ID = (process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim();
function instagramConfigured() { return Boolean(META_ACCESS_TOKEN && INSTAGRAM_BUSINESS_ACCOUNT_ID); }
const INSTAGRAM_NOT_CONFIGURED = 'Instagram 연동이 설정되지 않았습니다. 관리자가 META_ACCESS_TOKEN과 INSTAGRAM_BUSINESS_ACCOUNT_ID를 등록해야 합니다.';
const IG_MEDIA_FIELDS = 'id,caption,media_type,media_url,permalink,thumbnail_url,like_count,comments_count,timestamp';
const IG_WRONG_ID_MESSAGE = 'INSTAGRAM_BUSINESS_ACCOUNT_ID 값이 Instagram 비즈니스 계정 ID가 아닙니다. Facebook 페이지 ID나 개인 ID가 아니라, Graph API 탐색기에서 me/accounts?fields=name,instagram_business_account 로 조회한 instagram_business_account.id(보통 17841로 시작)를 Railway에 넣어 주세요.';

/**
 * 환경변수에 Instagram 계정 ID 대신 Facebook 페이지 ID가 들어간 경우가 많아서,
 * 페이지 ID면 그 페이지에 연결된 Instagram 비즈니스 계정 ID로 자동으로 바꿔 씁니다.
 * 결과는 서버가 켜져 있는 동안 기억합니다.
 */
let resolvedIgUserId = null;
async function resolveInstagramUserId(rawId) {
  const id = String(rawId || '').trim();
  if (!id) return id;
  if (id === INSTAGRAM_BUSINESS_ACCOUNT_ID && resolvedIgUserId) return resolvedIgUserId;
  let result = id;
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(id)}?fields=instagram_business_account&access_token=${META_ACCESS_TOKEN}`);
    const data = await res.json();
    if (res.ok) {
      // 페이지 ID였다면 연결된 IG 계정이 나옵니다. 연결된 계정이 없으면 안내합니다.
      if (data?.instagram_business_account?.id) result = data.instagram_business_account.id;
      else throw new Error('입력한 ID는 Facebook 페이지인데, 이 페이지에 연결된 Instagram 비즈니스 계정이 없습니다. 인스타 앱의 계정 센터에서 페이지와 인스타 계정을 연결해 주세요.');
    }
    // res.ok가 아니면(IG 계정 노드에는 이 필드가 없음) 원래 ID를 그대로 씁니다.
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('입력한 ID는')) throw error;
  }
  if (id === INSTAGRAM_BUSINESS_ACCOUNT_ID) resolvedIgUserId = result;
  return result;
}
function explainInstagramError(msg) {
  if (/nonexisting field \((business_discovery|ig_hashtag_search)\)|Unsupported get request|does not exist, cannot be loaded/i.test(msg)) return IG_WRONG_ID_MESSAGE;
  if (/Error validating access token|Session has expired|access token/i.test(msg)) return `Instagram 토큰이 만료됐거나 올바르지 않습니다. Railway의 META_ACCESS_TOKEN을 새 토큰으로 바꿔 주세요. (Meta 응답: ${msg})`;
  if (/permission|\(#10\)|\(#200\)/i.test(msg)) return `토큰에 필요한 권한이 없습니다. instagram_basic, instagram_manage_insights, pages_show_list, pages_read_engagement 권한으로 다시 발급해 주세요. (Meta 응답: ${msg})`;
  return msg;
}

function normalizeInstagramMedia(item, pageName, pageId = null) {
  return {
    externalId: item.id, pageId, pageName,
    headline: '', description: item.caption || '', body: item.caption || '', cta: '',
    thumbnailUrl: item.media_type === 'VIDEO' ? (item.thumbnail_url || null) : (item.media_url || null),
    adSnapshotUrl: item.permalink || null,
    startDate: item.timestamp ? item.timestamp.slice(0, 10) : null,
    isActive: true, flightDays: null, isLongRunning: false, platforms: ['instagram'],
    viewCount: null, likeCount: item.like_count ?? null,
  };
}

/**
 * 다른 Instagram 비즈니스·크리에이터 계정의 최근 게시물 조회 (Business Discovery)
 * - 상대 계정이 비즈니스/크리에이터 계정이어야 하며, 개인 계정은 조회되지 않습니다(Meta 제약).
 * - 좋아요 수는 상대가 숨기지 않은 경우에만 옵니다.
 */
async function searchInstagramAccount({ username }) {
  if (!instagramConfigured()) throw new Error(INSTAGRAM_NOT_CONFIGURED);
  const clean = String(username || '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/[/?#].*$/, '');
  if (!clean) throw new Error('조회할 Instagram 계정 아이디를 입력하세요. (예: @howtom_official)');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(clean)) throw new Error('Instagram 계정 아이디 형식이 올바르지 않습니다.');
  const fields = `business_discovery.username(${clean}){username,name,media.limit(25){${IG_MEDIA_FIELDS}}}`;
  const igUserId = await resolveInstagramUserId(INSTAGRAM_BUSINESS_ACCOUNT_ID);
  const res = await fetch(`https://graph.facebook.com/v21.0/${igUserId}?fields=${encodeURIComponent(fields)}&access_token=${META_ACCESS_TOKEN}`);
  const data = await res.json();
  if (!res.ok) {
    const msg = data?.error?.message || `Instagram 계정 조회 API HTTP ${res.status}`;
    if (/nonexisting field/i.test(msg)) throw new Error(IG_WRONG_ID_MESSAGE);
    if (/cannot be found|Invalid user id|\(#110\)/i.test(msg)) throw new Error(`@${clean} 계정을 찾지 못했습니다. 비즈니스·크리에이터 계정만 조회할 수 있습니다.`);
    throw new Error(explainInstagramError(msg));
  }
  const bd = data?.business_discovery;
  const name = bd?.username ? `@${bd.username}` : `@${clean}`;
  return (bd?.media?.data || []).map(item => normalizeInstagramMedia(item, name, bd?.id || null));
}

async function searchInstagramHashtag({ hashtag, igBusinessAccountId }) {
  if (!instagramConfigured() && !(META_ACCESS_TOKEN && igBusinessAccountId)) throw new Error(INSTAGRAM_NOT_CONFIGURED);
  if (!hashtag) throw new Error('검색할 해시태그를 입력하세요.');
  igBusinessAccountId = await resolveInstagramUserId(igBusinessAccountId || INSTAGRAM_BUSINESS_ACCOUNT_ID);
  const clean = hashtag.replace(/^#/, '');

  const hashtagRes = await fetch(`https://graph.facebook.com/v21.0/ig_hashtag_search?user_id=${igBusinessAccountId}&q=${encodeURIComponent(clean)}&access_token=${META_ACCESS_TOKEN}`);
  const hashtagData = await hashtagRes.json();
  if (!hashtagRes.ok) throw new Error(explainInstagramError(hashtagData?.error?.message || `Instagram 해시태그 검색 API HTTP ${hashtagRes.status}`));
  const hashtagId = hashtagData?.data?.[0]?.id;
  if (!hashtagId) return [];

  const fields = IG_MEDIA_FIELDS;
  const mediaRes = await fetch(`https://graph.facebook.com/v21.0/${hashtagId}/top_media?user_id=${igBusinessAccountId}&fields=${fields}&access_token=${META_ACCESS_TOKEN}`);
  const mediaData = await mediaRes.json();
  if (!mediaRes.ok) throw new Error(mediaData?.error?.message || `Instagram 미디어 조회 API HTTP ${mediaRes.status}`);

  return (mediaData.data || []).map(item => normalizeInstagramMedia(item, `#${clean}`));
}

/**
 * AI Gateway (PHASE 7)
 * ------------------------------------------------------------
 * 콘텐츠 제작소 안의 여러 기능(블로그 초안, 레퍼런스 분석 등)이 전부 이 함수 하나를
 * 공유합니다. 나중에 AI 공급사를 바꾸거나 추가할 때 이 파일의 이 부분만 고치면 됩니다.
 * 각 기능은 "무엇을 물어볼지(system/user 프롬프트)"만 책임지고, "어떻게 호출할지"는
 * 여기서 전부 처리합니다.
 */
const AI_PROVIDER = (process.env.AI_PROVIDER || '').trim().toLowerCase();
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_API_URL = process.env.AI_API_URL || '';
const AI_MODEL = process.env.AI_MODEL || '';
function aiConfigured() {
  if (AI_PROVIDER === 'anthropic' || AI_PROVIDER === 'openai') return Boolean(AI_API_KEY);
  if (AI_PROVIDER === 'custom') return Boolean(AI_API_URL);
  return false;
}
/** system/user 프롬프트를 받아 AI의 텍스트 응답(문자열)을 그대로 돌려줍니다. */
async function callAI({ system, user, maxTokens = 1500 }) {
  if (!aiConfigured()) throw new Error('AI가 연결되지 않았습니다. 관리자가 AI_PROVIDER/AI_API_KEY(또는 AI_API_URL)를 설정해야 합니다.');
  if (AI_PROVIDER === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': AI_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL || 'claude-sonnet-4-6', max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic API HTTP ${res.status}`);
    return Array.isArray(data.content) ? data.content.map(b => b.text || '').join('') : '';
  }
  if (AI_PROVIDER === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${AI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL || 'gpt-4o-mini', messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature: 0.7 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `OpenAI API HTTP ${res.status}`);
    return data?.choices?.[0]?.message?.content || '';
  }
  // 커스텀: 사내 AI 서버 등 자체 API를 붙일 때 사용합니다.
  const res = await fetch(AI_API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ system, user }) });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `커스텀 AI API HTTP ${res.status}`);
  return data.text || data.result || JSON.stringify(data);
}
/** AI 응답에서 ```json 코드블록 등을 걷어내고 JSON으로 해석합니다. */
function parseAiJsonResponse(text) {
  const cleaned = String(text ?? '').replace(/```json/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(cleaned); } catch { throw new Error('AI 응답을 JSON으로 해석할 수 없습니다.'); }
}

/**
 * BlogGenerationProvider (제휴 업체 API Adapter)
 * ------------------------------------------------------------
 * 블로그 원고 생성은 위의 공용 AI Gateway(callAI)와 의도적으로 분리합니다.
 * 이유: 나중에 블로그 원고 제휴 업체가 바뀌거나 확정되어도, 레퍼런스 분석 등
 * 다른 AI 기능(공용 Gateway 사용)에는 영향이 없도록 하기 위함입니다.
 * 제휴 업체가 확정되기 전까지는 아래 두 환경변수가 비어있고, 이 경우
 * "연동 필요" 상태를 정직하게 반환합니다(가짜 원고를 만들지 않음).
 */
const BLOG_PARTNER_API_URL = process.env.BLOG_PARTNER_API_URL || '';
const BLOG_PARTNER_API_KEY = process.env.BLOG_PARTNER_API_KEY || '';
function blogGenerationConfigured() { return Boolean(AUTOPOST_PRO_API_KEY) || Boolean(BLOG_PARTNER_API_URL); }

/* ========================================================================
   오토포스트 Pro 연동 (㈜시온랩스 제휴 API, aiblog.zionlabs.org)
   -----------------------------------------------------------------------
   HOWTOM Universe에서 먼저 만들어 검증한 연동을 그대로 옮겨왔습니다(같은
   DATABASE_URL을 공유하므로 advertisers.business_reg_no/autopost_pro_industry,
   autopost_pro_seats 테이블도 그대로 씁니다). 광고주(사업자등록번호) 기준으로
   좌석(seat)을 만들고, 그 좌석으로 블로그 초안을 생성합니다. 무료체험 3건 이후
   유료 전환, 월 한도 초과 시 건당 3,000원 과금 - 실제 돈이 오가는 연동이라
   서버가 임의로 confirm_overage=true를 보내는 일은 없고, 프론트에서 사용자가
   명시적으로 동의한 경우에만 전달합니다.
   ======================================================================== */
const AUTOPOST_PRO_API_KEY = process.env.AUTOPOST_PRO_API_KEY || '';

// ── Cloudinary 영구 이미지 저장소 설정 ──────────────────────────────────
// Railway 재배포 시에도 URL이 유지되는 영구 저장소입니다.
// Railway 환경변수에 CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET 설정 필요.
// 미설정 시 기존 PostgreSQL BYTEA 저장으로 fallback됩니다.
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || '';
const CLOUDINARY_API_KEY    = process.env.CLOUDINARY_API_KEY    || '';
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || '';
const cloudinaryConfigured  = () => Boolean(CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET);

async function uploadToCloudinary(buffer, mimeType, publicId) {
  if (!cloudinaryConfigured()) {
    console.warn('[Cloudinary] 환경변수 미설정 (CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET)');
    return null;
  }
  console.log(`[Cloudinary] 업로드 시작: ${publicId} (${Math.round(buffer.length/1024)}KB, cloud=${CLOUDINARY_CLOUD_NAME})`);
  try {
    const { createHash } = await import('crypto');
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = 'howtom-studio';
    const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';

    // 서명: folder, public_id, timestamp 파라미터를 알파벳 순서로 정렬 후 api_secret을 붙입니다.
    const toSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`;
    const signature = createHash('sha1').update(toSign).digest('hex');

    // Node 18+ Blob API를 사용해 이진 데이터를 파일로 전송합니다.
    const form = new FormData();
    const blob = new Blob([buffer], { type: mimeType });
    form.append('file', blob, `${publicId}.${ext}`);
    form.append('public_id', publicId);
    form.append('folder', folder);
    form.append('timestamp', String(timestamp));
    form.append('api_key', CLOUDINARY_API_KEY);
    form.append('signature', signature);

    const res = await fetch(
      `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`,
      { method: 'POST', body: form }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.error('[Cloudinary] 업로드 실패:', res.status, errText.slice(0, 300));
      return null;
    }
    const data = await res.json();
    console.log('[Cloudinary] 업로드 성공 →', data.secure_url);
    return data.secure_url || null;
  } catch (e) {
    console.error('[Cloudinary] 예외:', e?.message);
    return null;
  }
}
const AUTOPOST_PRO_BASE_URL = process.env.AUTOPOST_PRO_BASE_URL || 'https://aiblog.zionlabs.org';
function autopostProConfigured() { return Boolean(AUTOPOST_PRO_API_KEY); }

/**
 * 오토포스트 Pro 호출 - Timeout과 재시도 정책을 명시적으로 둡니다.
 * - Timeout: 90초 (60~120초 권장 범위 중간값)
 * - 재시도 대상: 네트워크 오류, Timeout, 503만 - 최대 2회, 1초 → 3초 간격
 * - 재시도 키: 최초 호출과 완전히 동일한 Idempotency-Key를 그대로 재사용합니다
 *   (다른 키를 쓰면 오토포스트 Pro 쪽에서 별개 요청으로 처리해 중복 과금될 수 있습니다).
 * - 재시도 금지: 400(입력 오류)·401(키 오류)·404(seat 없음)·409(한도 초과 동의 필요)는
 *   재시도해도 결과가 달라지지 않거나, 사용자 확인이 먼저 필요한 상태라 그대로 던집니다.
 */
const AUTOPOST_PRO_TIMEOUT_MS = 90_000;
const AUTOPOST_PRO_RETRY_DELAYS_MS = [1000, 3000];
// 재시도 대상은 네트워크 오류·Timeout·503뿐입니다. 400(입력 오류)·401(키 오류)·
// 404(seat 없음)·409(한도 초과 동의 필요)는 아래에서 503이 아니면 재시도하지 않는
// 분기로 이미 자연스럽게 제외됩니다 - 재시도해도 결과가 달라지지 않거나 사용자
// 확인이 먼저 필요한 상태이기 때문입니다.

// 오토포스트 Pro와 실제로 통신에 성공한 마지막 시각입니다(초안 생성·연동 테스트 등 어떤 호출이든).
// 화면의 "연결 미확인" 배너가 실제 생성이 잘 된 뒤에도 그대로 남지 않도록 ai-status에 같이 내려줍니다.
// 메모리 값이라 재배포하면 비워지고, 다음 호출이 성공하면 다시 채워집니다.
let autopostProLastOkAt = null;
let autopostProLastAuthFailAt = null;
async function autopostProRequest(method, path, body, extraHeaders, attempt = 0) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AUTOPOST_PRO_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${AUTOPOST_PRO_BASE_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${AUTOPOST_PRO_API_KEY}`, 'Content-Type': 'application/json', ...(extraHeaders || {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (networkError) {
    clearTimeout(timeoutId);
    // AbortError(Timeout 포함)와 일반 네트워크 오류만 재시도 대상입니다.
    if (attempt < AUTOPOST_PRO_RETRY_DELAYS_MS.length) {
      await new Promise(r => setTimeout(r, AUTOPOST_PRO_RETRY_DELAYS_MS[attempt]));
      return autopostProRequest(method, path, body, extraHeaders, attempt + 1);
    }
    const timedOut = networkError?.name === 'AbortError';
    const err = new Error(timedOut ? '오토포스트 Pro API 응답이 지연되어 시간 초과되었습니다(재시도 2회 모두 실패).' : `오토포스트 Pro API 연결에 실패했습니다: ${networkError?.message || networkError}`);
    err.code = timedOut ? 'timeout' : 'network_error';
    throw err;
  }
  clearTimeout(timeoutId);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 503 && attempt < AUTOPOST_PRO_RETRY_DELAYS_MS.length) {
      await new Promise(r => setTimeout(r, AUTOPOST_PRO_RETRY_DELAYS_MS[attempt]));
      return autopostProRequest(method, path, body, extraHeaders, attempt + 1);
    }
    const err = new Error(data?.error?.message || `오토포스트 Pro API HTTP ${res.status}`);
    err.code = data?.error?.code; err.status = res.status;
    if (res.status === 401 || res.status === 403) autopostProLastAuthFailAt = new Date().toISOString();
    throw err;
  }
  autopostProLastOkAt = new Date().toISOString();
  return data;
}

// HOWTOM 자체 업종(한글)을 오토포스트 Pro의 업종 코드(영문)로 매핑합니다. 매핑에 없는
// 업종은 advertiser.autopost_pro_industry에 제휴사가 안내해준 코드를 직접 입력해 쓰면 됩니다.
const AUTOPOST_INDUSTRY_MAP = {
  '병원·의료기관': 'medical', '치과': 'medical', '한의원': 'medical',
  '동물병원': 'vet', '세무사·세무법인': 'tax', '학원·교육': 'academy',
  '이삿짐센터': 'moving', '이사업체': 'moving', '이사': 'moving', '포장이사': 'moving',
  '식당': 'restaurant', '음식점': 'restaurant', '식당(식품)': 'restaurant', '카페': 'restaurant', '베이커리': 'restaurant',
  '온라인 쇼핑몰': 'shop', '쇼핑몰': 'shop', '식품·쇼핑몰': 'shop',
  '렌터카': 'rental', '자동차대여': 'rental', '렌트카': 'rental', '렌터카·자동차대여': 'rental', '자동차·렌트·리스': 'rental',
};
// 지원 업종 목록 (의료·수의·세무·학원·음식·쇼핑·이사)
const SUPPORTED_INDUSTRIES = ['medical', 'tax', 'academy', 'vet', 'restaurant', 'shop', 'moving', 'rental'];
// 업종 문자열 → 오토포스트 Pro 코드. 정확히 일치하는 표기만 받던 예전 방식은
// "병원 · 의료기관"(공백 포함), "학원 · 교습소 (유아·초·중등)", "온라인 쇼핑몰"처럼
// 제휴사 목록 표기나 광고주에 저장된 표기가 조금만 달라도 '지원 안 됨'으로 막혔습니다.
// 공백·구분자를 지운 뒤 키워드로 판정합니다(동물병원은 병원보다, 쇼핑몰은 식품보다 먼저).
const AUTOPOST_INDUSTRY_KEYWORDS = [
  ['vet', ['동물병원', '수의', '동물의료', '펫병원']],
  ['tax', ['세무', '회계', '택스']],
  ['academy', ['학원', '교습', '교육', '과외', '어학']],
  ['moving', ['이삿짐', '이사', '포장이사', '용달']],
  ['rental', ['렌터카', '렌트카', '렌트', '자동차대여', '리스', '카셰어']],
  ['shop', ['쇼핑', '온라인몰', '이커머스', '커머스', '스토어', '쇼핑몰']],
  ['restaurant', ['식당', '요식', '음식', '카페', '베이커리', '식품', '외식', '맛집']],
  ['medical', ['병원', '의료', '의원', '치과', '한의', '클리닉', '피부과', '성형', '안과', '정형외과', '내과']],
];
function normalizeIndustryText(v) {
  return String(v || '').toLowerCase().replace(/[\s·•ㆍ・\/,()\[\]\-_.]+/g, '');
}
function industryTextToAutopostCode(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  if (SUPPORTED_INDUSTRIES.includes(raw.toLowerCase())) return raw.toLowerCase();
  if (AUTOPOST_INDUSTRY_MAP[raw]) return AUTOPOST_INDUSTRY_MAP[raw];
  const n = normalizeIndustryText(raw);
  for (const [code, words] of AUTOPOST_INDUSTRY_KEYWORDS) {
    if (words.some(w => n.includes(normalizeIndustryText(w)))) return code;
  }
  return '';
}
function mapIndustryToAutopostCode(advertiser) {
  // override(오토포스트 Pro 업종 코드)는 지원 코드로 풀릴 때만 우선합니다 - 업종을 바꾼 뒤
  // 남은 예전 값 때문에 실제 업종이 지원 업종인데도 막히는 일을 막습니다.
  const override = String(advertiser.autopost_pro_industry || '').trim();
  const fromOverride = industryTextToAutopostCode(override);
  if (fromOverride) return fromOverride;
  const fromIndustry = industryTextToAutopostCode(advertiser.industry);
  if (fromIndustry) return fromIndustry;
  // 제휴사가 새 업종 코드를 안내해 준 경우를 위해 override 원문은 그대로 넘깁니다.
  return override || '';
}
/** 오토포스트 Pro API가 실제로 받는 길이 값은 이 4개뿐입니다(짧게 700~900 / 보통
 * 1,100~1,500 / 길게 1,800~2,400 / 자동). 그 외 값은 API가 거부하므로, 화면에서
 * 어떤 값이 와도 이 4개 중 하나로 정확히 매핑합니다. */
const AUTOPOST_LENGTH_VALUES = ['short', 'medium', 'long', 'auto'];
/**
 * PostgreSQL의 텍스트/JSONB 타입은 두 가지를 담지 못합니다:
 * 1) NUL(\u0000) 바이트
 * 2) 서로 짝이 안 맞는 surrogate 문자(깨진 이모지 등 - AI가 이모지를 생성하다 잘리면 흔히 생김)
 * 이 중 하나라도 있으면 INSERT/UPDATE 자체가 "invalid input syntax" 류 오류로 실패합니다.
 * 예전엔 blog_projects에 저장하기 "직전"에만 개별 필드를 정제했는데, 그보다 먼저 실행되는
 * blog_generation_requests INSERT(외부 API 응답을 그대로 캐싱하는 단계)가 깨진 문자 때문에
 * 이미 실패해버리면 정제 코드까지 도달하지도 못했습니다. 그래서 외부 API 응답을 받은
 * "직후", 첫 DB 저장보다 먼저, 객체 전체(중첩 배열·객체 포함)를 재귀적으로 정제합니다.
 */
function sanitizeDeep(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\u0000/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
      .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  }
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = sanitizeDeep(value[k]);
    return out;
  }
  return value;
}
function mapLengthToAutopostCode(input) {
  if (AUTOPOST_LENGTH_VALUES.includes(input)) return input;
  const n = Number(input);
  if (Number.isFinite(n)) {
    if (n <= 900) return 'short';
    if (n <= 1500) return 'medium';
    return 'long'; // 1,800~2,400 이상 요청도 API 최대치인 long으로 보냅니다(3,000자 등 초과 요청 포함).
  }
  return 'auto';
}

/** 이 광고주가 오토포스트 Pro를 쓸 수 있는지(업종 지원 여부)만 가볍게 확인합니다 -
 * 실제로 좌석을 만들지는 않아서, 생성 버튼을 누르기 전에 화면에서 안내만 하고 싶을 때 씁니다. */
function isAutopostSupportedAdvertiser(advertiser) {
  if (!advertiser) return false;
  const industryCode = mapIndustryToAutopostCode(advertiser);
  return SUPPORTED_INDUSTRIES.includes(industryCode);
}

async function ensureAutopostProSeatsTable() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS autopost_pro_seats (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
      seat_id TEXT NOT NULL,
      plan TEXT, trial_remaining INTEGER, status TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(advertiser_id)
    );
  `);
  // 중복 과금 방지: 생성 시도 하나당 Idempotency-Key 하나를 끝까지 재사용합니다.
  // status: requested(시도 중) → ai_completed(AI 생성 성공, HOWTOM 저장 전) → completed(저장까지 완료).
  // ai_completed에서 멈춘 경우는 "생성 실패"가 아니라 "이미 과금됐을 수 있으니 저장만
  // 재시도"로 취급해야 합니다 - 같은 키로 다시 생성 요청이 오면 AI를 다시 부르지 않고
  // 캐시해둔 결과로 저장만 재시도합니다.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS blog_generation_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      project_id TEXT,
      idempotency_key TEXT NOT NULL,
      provider_draft_id TEXT,
      status TEXT NOT NULL DEFAULT 'requested', -- requested|processing|awaiting_overage|ai_completed|completed|failed
      billing JSONB,
      result JSONB,
      -- 같은 idempotency_key로 다른 브리프(키워드·업종 등)가 오면 거절하기 위한 지문입니다.
      -- confirmOverage(초과 과금 동의) 값은 지문에서 제외합니다 - 이건 "같은 요청을 계속
      -- 진행할지"에 대한 사용자 의사결정이지, 생성 내용 자체를 바꾸는 값이 아니기 때문입니다.
      brief_fingerprint TEXT,
      requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ,
      UNIQUE(idempotency_key)
    );
  `);
  await pgPool.query(`ALTER TABLE blog_generation_requests ADD COLUMN IF NOT EXISTS brief_fingerprint TEXT`);
  await pgPool.query(`ALTER TABLE blog_generation_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`);
  // 사진 바이너리 파일 저장 테이블: blob_assets에 실제 이진 데이터를 보관하고
  // blog_assets에는 URL만 저장합니다. /photos/:id 로 인증 없이 서빙합니다.
  await pgPool.query(`CREATE TABLE IF NOT EXISTS blog_asset_files (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
    size_bytes INTEGER DEFAULT 0,
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pgPool.query(`CREATE INDEX IF NOT EXISTS idx_blog_asset_files_tenant ON blog_asset_files(tenant_id)`);

  // ── 기존 blog_assets base64 URL → BYTEA 자동 마이그레이션 ─────────────
  // 이전 버전에서 data:image/... 형태로 저장된 자산을 blog_asset_files BYTEA로
  // 이전하고 blog_assets.url을 /photos/:id.ext 공개 URL로 교체합니다.
  try {
    const siteUrlForMigration = process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
    const legacyAssets = await pgPool.query(
      `SELECT id, tenant_id, data FROM blog_assets WHERE data->>'url' LIKE 'data:image/%' LIMIT 100`
    );
    for (const row of legacyAssets.rows) {
      try {
        const d = row.data || {};
        const url = d.url || '';
        const matches = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (!matches) continue;
        const mimeType = matches[1];
        const binary = Buffer.from(matches[2], 'base64');
        const ext = mimeType.includes('png') ? '.png' : mimeType.includes('gif') ? '.gif' : mimeType.includes('webp') ? '.webp' : '.jpg';
        const existing = await pgPool.query('SELECT id FROM blog_asset_files WHERE id=$1', [row.id]);
        if (!existing.rows.length) {
          await pgPool.query(
            'INSERT INTO blog_asset_files (id, tenant_id, mime_type, size_bytes, data) VALUES ($1,$2,$3,$4,$5)',
            [row.id, row.tenant_id, mimeType, binary.length, binary]
          );
        }
        const publicUrl = siteUrlForMigration
          ? `${siteUrlForMigration}/photos/${row.id}${ext}`
          : `/photos/${row.id}${ext}`;
        const updated = { ...d, url: publicUrl };
        await pgPool.query('UPDATE blog_assets SET data=$1 WHERE id=$2', [JSON.stringify(updated), row.id]);
        console.log(`[마이그레이션] blog_asset ${row.id} base64→BYTEA 완료 (${Math.round(binary.length/1024)}KB)`);
      } catch (migErr) {
        console.error(`[마이그레이션] blog_asset ${row.id} 실패:`, migErr?.message);
      }
    }
    if (legacyAssets.rows.length > 0) console.log(`[마이그레이션] blog_assets ${legacyAssets.rows.length}건 처리`);
  } catch (migrationErr) {
    console.error('[마이그레이션] blog_assets 건너뜀:', migrationErr?.message);
  }
  // 광고·문서·영상 generate 결과 캐싱 - replayed 시 AI 재호출 없이 결과 반환
  await pgPool.query(`ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS result JSONB`);
  // 같은 tenant_id 안에서도 idempotency_key는 항상 유일해야 안전합니다(이미 UNIQUE지만,
  // tenant_id를 함께 넣어 여러 테넌트를 운영하게 되어도 안전하도록 복합 인덱스도 둡니다).
  await pgPool.query(`CREATE INDEX IF NOT EXISTS idx_blog_gen_requests_tenant_key ON blog_generation_requests(tenant_id, idempotency_key)`);
  // 오토포스트 Pro의 업종별 규정검수(/v1/compliance) 결과를 HOWTOM 자체 사전점검과
  // 구분해서 보관합니다 - 둘은 서로 다른 검수이므로 하나가 다른 하나를 대체하지 않습니다.
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS blog_compliance_checks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      project_id TEXT,
      passed BOOLEAN,
      issues JSONB NOT NULL DEFAULT '[]'::jsonb,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 캐시된 좌석만 조회합니다(없으면 null) - GET 요청은 절대 좌석을 새로 만들지 않습니다. */
async function findAutopostProSeat(advertiserId) {
  if (!UUID_RE.test(advertiserId || '')) return null; // 형식이 아예 틀린 ID는 DB에 묻지 않고 "없음"으로 처리합니다.
  const cached = await pgPool.query('SELECT * FROM autopost_pro_seats WHERE advertiser_id = $1', [advertiserId]);
  return cached.rows[0] || null;
}

/** 이 광고주의 좌석을 캐시에서 찾고, 없으면 제휴 API에 실제로 새로 만듭니다(POST 전용 -
 * 초안 생성처럼 실제로 좌석이 필요한 시점에만 호출해야 합니다). */
async function ensureAutopostProSeat(tenantId, advertiser) {
  const cached = await findAutopostProSeat(advertiser.id);
  if (cached) return cached;
  if (!advertiser.business_reg_no) { const e = new Error('이 광고주는 사업자등록번호가 등록되어 있지 않습니다. HOWTOM Universe의 광고주 정보에서 먼저 입력하세요.'); e.status = 400; throw e; }
  if (!advertiser.industry) { const e = new Error('이 광고주는 업종이 등록되어 있지 않습니다.'); e.status = 400; throw e; }
  const industryCode = mapIndustryToAutopostCode(advertiser);
  if (!SUPPORTED_INDUSTRIES.includes(industryCode)) {
    const e = new Error(`'${advertiser.industry}' 업종은 아직 오토포스트 Pro에 등록되지 않았습니다. 제휴사에 업종 추가를 요청한 뒤, 광고주 정보의 '오토포스트 Pro 업종 코드'에 안내받은 코드를 입력하세요.`);
    e.status = 400; throw e;
  }
  const seat = await autopostProRequest('POST', '/v1/seats', {
    business_reg_no: advertiser.business_reg_no, name: advertiser.name, industry: industryCode, external_id: advertiser.id,
  });
  const insert = await pgPool.query(
    `INSERT INTO autopost_pro_seats (tenant_id, advertiser_id, seat_id, plan, trial_remaining, status)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (advertiser_id) DO UPDATE SET seat_id=EXCLUDED.seat_id, plan=EXCLUDED.plan, trial_remaining=EXCLUDED.trial_remaining, status=EXCLUDED.status, updated_at=now()
     RETURNING *`,
    [tenantId, advertiser.id, seat.id, seat.plan || null, seat.trial_remaining ?? null, seat.status || null]
  );
  return insert.rows[0];
}
/** 좌석을 정지/재개하고 우리 캐시도 같이 갱신합니다 - 계약 종료·서비스 중단 시 씁니다. */
async function setAutopostProSeatStatus(advertiserId, action) {
  const seatRow = await findAutopostProSeat(advertiserId);
  if (!seatRow) { const e = new Error('이 광고주는 아직 오토포스트 Pro 좌석이 없습니다.'); e.status = 404; throw e; }
  const updated = await autopostProRequest('POST', `/v1/seats/${seatRow.seat_id}/${action}`);
  await pgPool.query('UPDATE autopost_pro_seats SET status=$2, updated_at=now() WHERE advertiser_id=$1', [advertiserId, updated.status || (action === 'suspend' ? 'suspended' : 'active')]);
  return updated;
}

async function collectBlogPhotos(tenantId, advertiserId) {
  // 광고주의 사진 자산을 photos 배열로 구성해 초안 생성(오토포스트 Pro·자체 AI)에 전달합니다.
  // AI는 파일 자체가 아닌 tags/caption 텍스트만 읽고 사진 위치를 판단합니다.
  if (!advertiserId || !pgPool) return [];
  const assetRows = await pgPool.query(
    `SELECT data FROM blog_assets WHERE tenant_id=$1 AND data->>'advertiserId'=$2 ORDER BY created_at DESC LIMIT 200`,
    [tenantId, advertiserId]
  ).catch(() => ({ rows: [] }));
  const studioImages = await listStudioImageAssets(tenantId, [advertiserId]);
  return [...assetRows.rows.map(r => r.data), ...studioImages]
    .filter(a => {
      if (!a?.url) return false;
      if (a.url.startsWith('data:')) return false; // base64: API 거부(400)
      return true;
    })
    .map(a => {
      // 상대경로(/photos/...)는 SITE_URL을 붙여 절대 URL로 변환합니다.
      let url = a.url;
      if (url.startsWith('/')) {
        // SITE_URL 없으면 Railway 자체 도메인 환경변수로 자동 감지합니다.
        const siteUrl = (process.env.SITE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');
        url = siteUrl ? `${siteUrl}${url}` : url;
      }
      return {
        id: a.assetId,
        // caption 텍스트는 AI가 사진 배치를 판단하는 컨텍스트로만 사용합니다.
        // tags에 합쳐서 AI에 전달하고, 실제 발행 캡션은 빈 값으로 보냅니다.
        // caption을 채우면 블로그에 독자에게 그 문장이 그대로 노출됩니다.
        tags: [
          Array.isArray(a.tags) ? a.tags.join(', ') : (a.tags || ''),
          a.caption || '',
        ].filter(Boolean).join(' | '),
        caption: '', // 발행 캡션은 항상 빈 값 — 사진 설명이 블로그에 그대로 노출되지 않도록
        url,
      };
    })
    // 절대 URL만 전송합니다(상대 URL은 SITE_URL 미설정 시 그대로 남음).
    .filter(p => p.url.startsWith('http'));
}

/** 제휴 업체 API를 호출합니다. 오토포스트 Pro가 연결되어 있으면 우선 사용하고,
 * 없으면 기존 범용 BLOG_PARTNER_API_URL(다른 업체용)로 대체합니다. */
async function callBlogGenerationProvider(brief) {
  if (autopostProConfigured() && brief.advertiserId) {
    const tenantId = await getCurrentTenantId();
    const advRes = await pgPool.query('SELECT id, name, industry, business_reg_no, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text=$2', [tenantId, brief.advertiserId]);
    const advertiser = advRes.rows[0];
    if (!advertiser) throw new Error('광고주를 찾을 수 없습니다.');
    const seatRow = await ensureAutopostProSeat(tenantId, advertiser);
    const idempotencyKey = brief.idempotencyKey ? String(brief.idempotencyKey) : undefined;

    const photosPayload = await collectBlogPhotos(tenantId, brief.advertiserId);

    try {
      // 광고주 문체 프로필 로드 (style_samples용)
      const styleRow = await pgPool.query('SELECT data FROM blog_styles WHERE tenant_id=$1 AND advertiser_id::text=$2 LIMIT 1', [tenantId, brief.advertiserId]).catch(()=>({rows:[]}));
      const styleProfile = styleRow.rows[0]?.data || {};
      // style_samples: sourceTexts에서 최대 2개, 편당 4000자 이내
      const rawSources = Array.isArray(styleProfile.sourceTexts) ? styleProfile.sourceTexts : [];
      const styleSamples = rawSources.slice(0, 2).map((text, i) => ({
        title: `참고 글 ${i + 1}`,
        body: String(text).slice(0, 4000),
      })).filter(s => s.body.trim().length > 50); // 너무 짧은 것 제외

      const reqBody = {
        keyword: brief.primaryKeyword,
        length: mapLengthToAutopostCode(brief.length ?? brief.targetLength),
        num_images: photosPayload.length > 0
          ? photosPayload.length
          : (Number.isFinite(Number(brief.numImages))
              ? Math.max(0, Number(brief.numImages))
              : (mapIndustryToAutopostCode(advertiser) === 'moving' ? 5 : 1)),
        include_tags: true,
        confirm_overage: Boolean(brief.confirmOverage),
        // 참고자료(notes): 광고주가 반영 요청한 핵심 정보 (max 1000자)
        ...(brief.referenceText?.trim() ? { notes: brief.referenceText.trim().slice(0, 1000) } : {}),
        // 문체 샘플: 광고주 기존 글에서 문장·어휘 스타일 학습 (max 2편)
        ...(styleSamples.length ? { style_samples: styleSamples } : {}),
        ...(photosPayload.length ? { photos: photosPayload } : {}),
      };
      const draft = await autopostProRequest('POST', `/v1/seats/${seatRow.seat_id}/drafts`, reqBody,
        idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined);

      let bodyHtml = draft.body || '';
      const imagePick = Array.isArray(draft.image_library_pick) ? draft.image_library_pick : [];
      const photoMap = new Map(photosPayload.map(p => [String(p.id), p]));

      if (photosPayload.length > 0) {
        // photos를 보낸 경우: API가 이미 body에 직접 삽입했을 수도 있고
        // image_library_pick으로만 위치를 알려줄 수도 있습니다(이사 업종 등 신규 업종).
        // [사진N] 패턴을 실제 이미지로 교체한 뒤 남은 안내 문구를 제거합니다.
        bodyHtml = bodyHtml.replace(/\[사진(\d+)\]/g, (_, n) => {
          const idx2 = Number(n) - 1;
          const pickedId = imagePick[idx2];
          const picked = pickedId ? photoMap.get(String(pickedId)) : null;
          const photo = picked || photosPayload[idx2] || null;
          if (photo?.url) return `<img src="${photo.url}" alt="${photo.tags || ''}" style="max-width:100%;height:auto;display:block;margin:12px 0;"/>`;
          return '';
        });
        bodyHtml = bodyHtml
          .replace(/<[pP][^>]*>\s*📷[^<]*<\/[pP]>/g, '')
          .replace(/<[^>]*>📷[^<]*사진\d+[^<]*<\/[^>]*>/g, '')
          .replace(/📷[^\n<]*/g, '')
          .replace(/\[사진\d+\]/g, '');
      } else {
        // photos 없이 image_library_pick만 있는 경우: 수동으로 교체
        bodyHtml = bodyHtml.replace(/\[사진(\d+)\]/g, (_, n) => {
          const idx = Number(n) - 1;
          const pickedId = imagePick[idx];
          if (!pickedId) return '';
          const photo = photoMap.get(String(pickedId));
          if (photo?.url) return `<img src="${photo.url}" alt="${photo.caption || ''}" style="max-width:100%;height:auto;"/>`;
          return '';
        });
        // 교체 안 된 나머지 안내 문구 제거
        bodyHtml = bodyHtml
          .replace(/<[pP][^>]*>\s*📷[^<]*<\/[pP]>/g, '') // <p>📷 사진N...</p>
          .replace(/<[^>]*>📷[^<]*사진\d+[^<]*<\/[^>]*>/g, '') // 기타 태그 감싸진 형태
          .replace(/📷[^\n<]*/g, '') // 인라인 형태
          .replace(/\[사진\d+\]/g, ''); // [사진N] 형태
      }

      return {
        generator: 'autopost-pro',
        titles: [draft.title],
        blocks: [{ blockId: `html-${Date.now()}`, type: 'html', title: '', text: bodyHtml }],
        billing: draft.billing, providerDraftId: draft.id, seatId: draft.seat_id,
        tags: draft.tags || [], tagsText: draft.tags_text || '', metaDescription: draft.meta_description || '',
        imageLibraryPick: imagePick,
        // photo_warnings는 신규 서버에서 항상 반환됩니다(빈 배열 포함). 없으면 구버전 서버.
        photoWarnings: Array.isArray(draft.photo_warnings) ? draft.photo_warnings : [],
        // style_warnings: 문체 샘플에 광고규정 위반 소지 표현이 있을 때 경고 배열
        styleWarnings: Array.isArray(draft.style_warnings) ? draft.style_warnings : [],
      };
    } catch (error) {
      if (error.code === 'overage_confirm_required') { const e = new Error(error.message); e.code = 'overage_confirm_required'; e.status = 409; throw e; }
      throw error;
    }
  }
  if (!blogGenerationConfigured()) throw new Error('블로그 원고 생성 제휴 업체 API가 아직 연결되지 않았습니다. 관리자가 AUTOPOST_PRO_API_KEY 또는 BLOG_PARTNER_API_URL/BLOG_PARTNER_API_KEY를 설정해야 합니다. 그동안은 직접 작성·편집 기능을 사용하세요.');
  const res = await fetch(BLOG_PARTNER_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(BLOG_PARTNER_API_KEY ? { Authorization: `Bearer ${BLOG_PARTNER_API_KEY}` } : {}) },
    body: JSON.stringify(brief),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `제휴 업체 API HTTP ${res.status}`);
  // 표준 응답 형식: { title/titles, content/blocks, ... }. 업체 응답이 이 형식과 다르면 이 부분만 맞춰 변환합니다.
  const titles = Array.isArray(data.titles) ? data.titles : (data.title ? [data.title] : []);
  const blocks = Array.isArray(data.blocks) ? data.blocks : [];
  return {
    generator: 'partner',
    titles: titles.slice(0, 5).map(t => cleanText(String(t), 200)),
    blocks: blocks.slice(0, 10).map((b, i) => ({ blockId: `block-${Date.now()}-${i}`, type: cleanText(String(b?.type || 'paragraph'), 20), title: cleanText(String(b?.title || ''), 200), text: cleanText(String(b?.text || ''), 4000) })),
  };
}

async function ensureBlogTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS blog_projects (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID REFERENCES advertisers(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_blog_projects_tenant ON blog_projects(tenant_id);
    CREATE TABLE IF NOT EXISTS blog_styles (
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      PRIMARY KEY (tenant_id, advertiser_id)
    );
    CREATE TABLE IF NOT EXISTS blog_assets (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}
if (pgPool) {
  ensureBlogTables().catch(error => console.error('[Content Studio] blog table check failed:', error?.message || error));
  ensureAutopostProSeatsTable().catch(error => console.error('[Content Studio] autopost pro seats table check failed:', error?.message || error));
  ensureBlogDailyTables().catch(error => console.error('[Content Studio] blog daily table check failed:', error?.message || error));
  ensureAdTables().catch(error => console.error('[Content Studio] ad table check failed:', error?.message || error));
  ensureTemplateTables().catch(error => console.error('[Content Studio] template table check failed:', error?.message || error));
  ensureDocumentTables().catch(error => console.error('[Content Studio] document table check failed:', error?.message || error));
  ensureVideoScriptTables().catch(error => console.error('[Content Studio] video script table check failed:', error?.message || error));
  ensureAssetTables().catch(error => console.error('[Content Studio] asset table check failed:', error?.message || error));
  ensureReferenceTables().catch(error => console.error('[Content Studio] reference table check failed:', error?.message || error));
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  return await new Promise((resolve, reject) => {
    let raw = '';
    let responded = false;
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024 && !responded) {
        responded = true;
        req.destroy();
        const err = new Error('요청 본문이 너무 큽니다.');
        err.status = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (responded) return;
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON 형식이 올바르지 않습니다.')); }
    });
    req.on('error', err => { if (!responded) reject(err); });
  });
}
// ── AI 생성 (광고 제작/영상 대본/문서 작성) - HOWTOM Universe와 완전히 같은 방식입니다.
// 같은 환경변수(AI_INSIGHTS_PROVIDER/AI_INSIGHTS_API_KEY 또는 ANTHROPIC_API_KEY)를 그대로
// 재사용하므로, 두 서비스에 각각 따로 키를 설정할 필요 없이 하나로 통일해서 씁니다.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
function anthropicConfigured() { return Boolean(ANTHROPIC_API_KEY); }
async function callAnthropic(systemPrompt, userPrompt) {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다.');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: 2000, system: systemPrompt, messages: [{ role: 'user', content: userPrompt }] }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Anthropic API HTTP ${res.status}`);
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}
const AI_INSIGHTS_PROVIDER = process.env.AI_INSIGHTS_PROVIDER || 'anthropic';
const AI_INSIGHTS_API_KEY = process.env.AI_INSIGHTS_API_KEY || '';
const AI_INSIGHTS_MODEL = process.env.AI_INSIGHTS_MODEL || 'gpt-4o-mini';
function aiInsightsConfigured() {
  if (AI_INSIGHTS_PROVIDER === 'openai') return Boolean(AI_INSIGHTS_API_KEY);
  return anthropicConfigured();
}
async function callAiInsights(systemPrompt, userPrompt) {
  if (AI_INSIGHTS_PROVIDER === 'openai') {
    if (!AI_INSIGHTS_API_KEY) throw new Error('AI_INSIGHTS_API_KEY가 설정되지 않았습니다.');
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${AI_INSIGHTS_API_KEY}` },
      body: JSON.stringify({ model: AI_INSIGHTS_MODEL, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }], max_tokens: 2000 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `OpenAI API HTTP ${res.status}`);
    return data.choices?.[0]?.message?.content || '';
  }
  return callAnthropic(systemPrompt, userPrompt);
}
// ── 자체 AI 블로그 초안 ─────────────────────────────────────────────────
// 오토포스트 Pro와 나란히 쓰는 두 번째 초안입니다. 기본은 이미 등록된 AI 키를 그대로 쓰고
// (Anthropic 키가 있으면 우선, 없으면 AI_INSIGHTS의 OpenAI 키), 블로그만 다른 AI를 쓰려면
// BLOG_AI_PROVIDER(anthropic|openai)와 BLOG_AI_MODEL로 바꿉니다.
const BLOG_AI_PROVIDER = (process.env.BLOG_AI_PROVIDER || '').trim().toLowerCase();
const BLOG_AI_MODEL = (process.env.BLOG_AI_MODEL || '').trim();
const BLOG_AI_TIMEOUT_MS = 180_000;
function ownBlogAi() {
  const openai = AI_INSIGHTS_PROVIDER === 'openai' && AI_INSIGHTS_API_KEY
    ? { provider: 'openai', model: BLOG_AI_MODEL || AI_INSIGHTS_MODEL, key: AI_INSIGHTS_API_KEY } : null;
  const anthropic = ANTHROPIC_API_KEY
    ? { provider: 'anthropic', model: BLOG_AI_MODEL || 'claude-sonnet-5-6', key: ANTHROPIC_API_KEY } : null;
  if (BLOG_AI_PROVIDER === 'openai') return openai;
  if (BLOG_AI_PROVIDER === 'anthropic') return anthropic;
  return anthropic || openai;
}
async function callOwnBlogAi(ai, system, user) {
  const isClaude = ai.provider === 'anthropic';
  let res; let data;
  try {
    res = await fetch(isClaude ? 'https://api.anthropic.com/v1/messages' : 'https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(BLOG_AI_TIMEOUT_MS),
      headers: isClaude
        ? { 'content-type': 'application/json', 'x-api-key': ai.key, 'anthropic-version': '2023-06-01' }
        : { 'content-type': 'application/json', authorization: `Bearer ${ai.key}` },
      body: JSON.stringify(isClaude
        ? { model: ai.model, max_tokens: 16000, system, messages: [{ role: 'user', content: user }], output_config: { format: { type: 'json_schema', schema: OWN_DRAFT_SCHEMA } } }
        : { model: ai.model, max_completion_tokens: 12000, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], response_format: { type: 'json_schema', json_schema: { name: 'blog_draft', strict: true, schema: OWN_DRAFT_SCHEMA } } }),
    });
    data = await res.json();
  } catch (error) {
    throw new Error(error?.name === 'TimeoutError' ? '자체 AI 응답이 3분 안에 오지 않았습니다. 다시 시도해 주세요.' : `자체 AI에 연결하지 못했습니다: ${error?.message || error}`);
  }
  if (!res.ok) throw new Error(`자체 AI 오류(HTTP ${res.status}): ${data?.error?.message || '알 수 없는 오류'}`);
  const stop = isClaude ? data.stop_reason : data.choices?.[0]?.finish_reason;
  if (stop === 'refusal' || stop === 'content_filter' || data.choices?.[0]?.message?.refusal) throw new Error('AI가 이 주제의 글쓰기를 거절했습니다. 키워드나 참고자료를 바꿔 주세요.');
  if (stop !== 'end_turn' && stop !== 'stop') throw new Error('AI가 글을 끝까지 쓰지 못했습니다. 다시 시도해 주세요.');
  return isClaude
    ? (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
    : (data.choices?.[0]?.message?.content || '');
}
async function generateOwnBlogDraft(brief) {
  const ai = ownBlogAi();
  if (!ai) { const e = new Error('자체 AI가 연결되지 않았습니다. ANTHROPIC_API_KEY 또는 AI_INSIGHTS_API_KEY가 필요합니다.'); e.status = 400; throw e; }
  const tenantId = await getCurrentTenantId();
  const advRes = await pgPool.query('SELECT id, name, industry, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text=$2', [tenantId, brief.advertiserId]);
  const advertiser = advRes.rows[0];
  if (!advertiser) throw new Error('광고주를 찾을 수 없습니다.');
  const photos = brief.usePhotos ? (await collectBlogPhotos(tenantId, brief.advertiserId)).slice(0, 60) : [];
  const styleRow = brief.useStyle
    ? await pgPool.query('SELECT data FROM blog_styles WHERE tenant_id=$1 AND advertiser_id::text=$2 LIMIT 1', [tenantId, brief.advertiserId]).catch(() => ({ rows: [] }))
    : { rows: [] };
  const { system, user } = buildOwnDraftPrompt({
    advertiserName: advertiser.name, industry: advertiser.industry || brief.industry, industryCode: mapIndustryToAutopostCode(advertiser),
    keyword: brief.primaryKeyword, secondaryKeywords: brief.secondaryKeywords, region: brief.region, contentType: brief.contentType, purpose: brief.purpose,
    tone: brief.tone, length: mapLengthToAutopostCode(brief.length || brief.targetLength), notes: brief.referenceText, style: styleRow.rows[0]?.data || null, photos,
  });
  const draft = parseOwnDraft(await callOwnBlogAi(ai, system, user), photos);
  return {
    generator: 'howtom-ai', titles: draft.titles,
    blocks: [{ blockId: `html-${Date.now()}`, type: 'html', title: '', text: draft.bodyHtml }],
    billing: null, providerDraftId: null, tags: draft.tags, tagsText: draft.tagsText, metaDescription: draft.metaDescription,
    photoWarnings: [], styleWarnings: [],
  };
}

// ── 구독 한도·사용량 (Universe와 같은 DB의 advertiser_subscriptions/usage_events 재사용) ──
// Universe에 있는 checkFeature/reserveUsage와 완전히 같은 로직입니다. 예전엔 Content
// Studio의 생성 경로(블로그/광고/문서/영상 대본)가 이 시스템과 전혀 연결되어 있지 않아서,
// 구독 상품의 "월 N편" 한도가 실제로는 강제되지 않았습니다.
function getFeatureLimit(sub, feature) {
  const e = sub.entitlements || {};
  if (feature === 'blog') return e.blogEnabled === false ? 0 : e.blogPostsPerMonth;
  if (feature === 'video-script') return e.videoScriptsPerMonth;
  if (feature === 'document') return e.documentsPerMonth;
  if (feature === 'ad-creation') return e.adCreationsPerMonth;
  return undefined;
}
/**
 * 원자적 사용량 예약 - Universe의 reserveUsage()와 동일합니다. sourceId(idempotency key)로
 * 재시도를 안전하게 처리하고, advisory lock으로 동시 요청의 경쟁 상태를 막습니다.
 * 상태별 처리:
 *   confirmed → 이미 완료된 시도. replayed:true로 반환(AI 재호출 없음).
 *   pending   → 처리 중인 시도. 중복 실행을 막기 위해 reserved:true/replayed:true 반환.
 *   failed    → 확실한 실패. 현재 구독·한도를 재확인하고 재예약합니다.
 *   (없음)    → 최초 시도. 구독·한도 확인 후 신규 예약합니다.
 */
async function reserveUsage(tenantId, advertiserId, feature, action, sourceId, quantity = 1) {
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    if (sourceId) {
      const existing = await client.query(
        `SELECT * FROM usage_events WHERE advertiser_id=$1 AND feature=$2 AND action=$3 AND source_id=$4 LIMIT 1`,
        [advertiserId, feature, action, sourceId]
      );
      if (existing.rows.length) {
        const ev = existing.rows[0];
        if (ev.status === 'confirmed') {
          // 이미 완료된 시도 - 외부 AI를 다시 호출하지 않도록 replayed:true로 반환합니다.
          await client.query('COMMIT');
          return { reserved: true, replayed: true, event: ev, check: null };
        }
        if (ev.status === 'pending') {
          // 처리 중인 시도 - 중복 실행을 막습니다.
          await client.query('COMMIT');
          return { reserved: true, replayed: true, event: ev, check: null };
        }
        // status === 'failed' → 확실한 실패 기록. 현재 구독·한도를 다시 확인하고 재예약합니다.
        // 실패 기록이 있다고 해서 즉시 reserved:true를 반환하지 않습니다(구독 해지 후에도
        // 실패 기록 재사용으로 생성이 허용되는 버그를 방지합니다).
      }
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`usage:${advertiserId}:${feature}`]);
    const subRes = await client.query('SELECT * FROM advertiser_subscriptions WHERE advertiser_id = $1', [advertiserId]);
    let sub = subRes.rows[0];
    if (!sub) {
      const renewsAt = new Date(); renewsAt.setMonth(renewsAt.getMonth() + 1);
      const insertSub = await client.query(
        `INSERT INTO advertiser_subscriptions (tenant_id, advertiser_id, plan_name, status, entitlements, renews_at, note)
         VALUES ($1,$2,'미설정','active',$3,$4,'구독 상품이 아직 지정되지 않았습니다.') RETURNING *`,
        [tenantId, advertiserId, JSON.stringify({ blogEnabled: true }), renewsAt.toISOString()]
      );
      sub = insertSub.rows[0];
    }
    const limit = getFeatureLimit(sub, feature);
    const statusOk = ['trial', 'active'].includes(sub.status);
    const enabled = feature !== 'blog' || sub.entitlements?.blogEnabled !== false;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString();
    const usedRes = await client.query(
      `SELECT COALESCE(SUM(quantity),0) as total FROM usage_events
       WHERE advertiser_id=$1 AND feature=$2 AND status IN ('confirmed','pending') AND created_at >= $3 AND created_at < $4`,
      [advertiserId, feature, monthStart, nextMonthStart]
    );
    const used = Number(usedRes.rows[0].total) || 0;
    const check = {
      allowed: statusOk && enabled && (limit == null || used + quantity <= limit),
      subscription: sub, limit: limit ?? undefined, used, remaining: limit == null ? undefined : Math.max(0, limit - used),
      reason: !statusOk ? `구독 상태(${sub.status})로는 이용할 수 없습니다.` : !enabled ? '기능 사용 안 함' : (limit != null && used + quantity > limit) ? '이번 달 사용 한도 초과' : '',
    };
    if (!check.allowed) {
      await client.query('COMMIT');
      return { reserved: false, replayed: false, event: null, check };
    }
    // 같은 sourceId의 실패 기록이 있으면 UPDATE로 교체합니다(신규 INSERT 대신).
    // 이렇게 해야 UNIQUE 충돌 없이 재예약하면서 이전 실패 기록이 제거됩니다.
    let insertEvent;
    if (sourceId) {
      const failedRow = await client.query(
        `UPDATE usage_events SET status='pending', tenant_id=$1, subscription_id=$2, quantity=$3, created_at=now()
         WHERE advertiser_id=$4 AND feature=$5 AND action=$6 AND source_id=$7 AND status='failed' RETURNING *`,
        [tenantId, sub.id, quantity, advertiserId, feature, action, sourceId]
      );
      if (failedRow.rows.length) {
        insertEvent = failedRow;
      }
    }
    if (!insertEvent) {
      insertEvent = await client.query(
        `INSERT INTO usage_events (tenant_id, advertiser_id, subscription_id, feature, action, quantity, source_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') RETURNING *`,
        [tenantId, advertiserId, sub.id, feature, action, quantity, sourceId || null]
      );
    }
    await client.query('COMMIT');
    return { reserved: true, replayed: false, event: insertEvent.rows[0], check };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
async function confirmUsageReservation(eventId, result = null) {
  if (!eventId) return;
  if (result !== null) {
    await pgPool.query(
      `UPDATE usage_events SET status='confirmed', result=$2 WHERE id=$1 AND status='pending'`,
      [eventId, JSON.stringify(result)]
    );
  } else {
    await pgPool.query(`UPDATE usage_events SET status='confirmed' WHERE id=$1 AND status='pending'`, [eventId]);
  }
}
async function refundUsageReservation(eventId) {
  if (!eventId) return;
  await pgPool.query(`UPDATE usage_events SET status='failed' WHERE id=$1 AND status='pending'`, [eventId]);
}

async function callContentAiJson(systemPrompt, userPrompt) {
  const raw = await callAiInsights(systemPrompt, userPrompt);
  const cleaned = raw.trim().replace(/^```json\s*|```$/g, '').replace(/^```\s*|```$/g, '');
  return JSON.parse(cleaned);
}

function hashUserPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyUserPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const parts = stored.split(':'); const salt = parts[0]; const hash = parts[1];
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(hash); const b = Buffer.from(check);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 구독 상품명으로 등급을 판정합니다. HOWTOM Universe의 판정 로직과 정확히 동일해야
// 합니다 - 다르면 같은 광고주인데 두 앱에서 등급이 다르게 보이는 혼란이 생깁니다.
function portalTierFromPlanName(planName) {
  const upper = (planName || '').toUpperCase().replace(/[-_]/g, ' ');
  // 영문·한국어·다양한 표기 모두 인식합니다.
  if (upper.includes('CONTENT PRO') || upper.includes('CONTENT') ||
      (planName || '').includes('콘텐츠') || (planName || '').includes('CONTENT')) return 3;
  if (upper.includes('INSIGHT') || (planName || '').includes('인사이트')) return 2;
  if (upper.includes('VIEW') || (planName || '').includes('뷰')) return 1;
  return 0;
}
// 구독 행 하나로 Studio 등급을 판정합니다. 상품명이 CONTENT PRO가 아니어도, 관리자가
// Universe 계약·구독 화면에서 '콘텐츠 제작소' 메뉴(menuKeys의 content-studio)를 체크해 두었으면
// Studio 이용을 허용합니다(tier 3).
const STUDIO_MENU_KEY = 'content-studio';
function studioTierFromSubscription(row) {
  const planTier = portalTierFromPlanName(row?.plan_name || '');
  const keys = row?.entitlements?.menuKeys;
  if (Array.isArray(keys) && keys.includes(STUDIO_MENU_KEY)) return Math.max(planTier, 3);
  return planTier;
}
/**
 * 요청 토큰이 광고주 계정(app_users.is_advertiser_account=true)인지 확인합니다.
 * HOWTOM Universe와 완전히 같은 DB(app_users/app_memberships)를 공유하므로, 계정을
 * 별도로 만들지 않고 그대로 재사용합니다 - Universe에서 발급한 광고주 계정으로
 * Content Studio에도 로그인할 수 있습니다(단, Universe 로그인과는 별개의 토큰입니다).
 */
async function resolveAdvertiserAccount(email) {
  if (!pgPool) return null;
  const result = await pgPool.query(
    `SELECT u.id, u.email, u.name, u.password_hash, u.status, m.advertiser_ids
     FROM app_users u LEFT JOIN app_memberships m ON m.user_id = u.id
     WHERE u.email = $1 AND u.is_advertiser_account = true`,
    [email]
  );
  return result.rows[0] || null;
}

/** 유니버스의 login_policies 설정(대표가 내 정보에서 켬). 표가 아직 없으면 꺼진 것으로 봅니다. */
async function staffGoogleOnly() {
  try {
    const r = await pgPool.query(`SELECT 1 FROM login_policies p JOIN tenants t ON t.id = p.tenant_id WHERE t.slug = 'howtom' AND p.staff_google_only`);
    return r.rows.length > 0;
  } catch (error) {
    if (error?.code === '42P01') return false;
    throw error;
  }
}

/** 유니버스 로그인으로 넘어온 광고주 계정. 지금 사용 중인 광고주 계정일 때만 돌려줍니다. */
async function findActiveAdvertiserById(userId) {
  if (!pgPool) return null;
  const result = await pgPool.query(
    `SELECT u.id, u.email, u.name, m.advertiser_ids
     FROM app_users u LEFT JOIN app_memberships m ON m.user_id = u.id
     WHERE u.id::text = $1 AND u.is_advertiser_account = true AND u.status = 'active'`,
    [String(userId)]
  );
  return result.rows[0] || null;
}

/**
 * 확인이 끝난 광고주 계정의 로그인 응답을 만듭니다(이메일 로그인·유니버스 로그인 공통).
 * 맡은 브랜드 중 하나라도 콘텐츠제작소 이용권이 있어야 하고, 없으면 null 입니다.
 * extraClaims: 유니버스 로그인 번호(hub_sid)처럼 토큰에 더 적을 값
 */
async function openAdvertiserSession(account, extraClaims = {}) {
  const advertiserIds = account.advertiser_ids || [];
  let tier = 0;
  let advertiserId = advertiserIds[0] || null;
  for (const advId of pgPool ? advertiserIds : []) {
    const subRow = await pgPool.query(
      `SELECT plan_name, entitlements FROM advertiser_subscriptions WHERE advertiser_id::text = $1 ORDER BY updated_at DESC LIMIT 1`,
      [advId]
    );
    const t = studioTierFromSubscription(subRow.rows[0]);
    console.log(`[Studio 로그인] 광고주 계정 ${account.email} | advertiserId=${advId} | plan_name=${subRow.rows[0]?.plan_name} | tier=${t}`);
    if (t > tier) { tier = t; advertiserId = advId; }
  }
  if (tier < 3) return null;
  // advertiserIds 전체를 토큰에 담아 여러 브랜드 전환이 가능하도록 합니다.
  const user = { email: account.email, name: account.name, isAdvertiserAccount: true, advertiserId, advertiserIds };
  const token = signToken(sessionClaims({ ...extraClaims, ...user }, Math.floor(Date.now() / 1000), SESSION_IDLE_SECONDS));
  return { token, user, session: sessionInfo(SESSION_IDLE_SECONDS) };
}

function requireAuth(req) {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return null;
  return verifyToken(header.slice(7));
}

/**
 * ── P0 보안 수정: 통합 인증 컨텍스트 ─────────────────────────────────────
 * 이전에는 서명만 유효하면 payload.isAdvertiserAccount 클레임값을 그대로 믿었습니다.
 * README에 명시된 대로 JWT_SECRET을 Universe와 공유하는 설계를 유지하는 이상, 서명이
 * 유효하다는 것은 "Universe나 Content Studio 둘 중 하나가 발급했다"는 것만 보장할 뿐,
 * "그 사람이 지금도 유효한 권한을 가졌는지"는 보장하지 않습니다(계정 정지·소속 변경·
 * 위조 가능한 평문 클레임 등). 그래서 매 요청마다 DB에서 실제 상태·멤버십을 다시
 * 확인합니다.
 *
 * 토큰은 발급 주체에 따라 sub 유무로 1차 구분됩니다:
 *   - sub 없음 + isAdvertiserAccount 없음  → Content Studio 관리자(owner) 로그인 주장
 *   - sub 없음 + isAdvertiserAccount=true  → Content Studio 광고주 계정 로그인 주장
 *   - sub 있음                              → Universe에서 발급(직원 또는 Universe owner)
 * 어느 경우든 클레임을 그대로 믿지 않고 DB로 재확인합니다.
 *
 * 반환값: { type:'owner'|'staff'|'advertiser', advertiserIds: string[]|null(=전체 허용),
 *           permissionKeys: string[]|null(=전체 허용), tier: number, email, name }
 * 유효하지 않으면 null(호출부는 401로 응답해야 함).
 */
/** 유니버스에서 '로그아웃시키기·사용 중지·비밀번호 변경'을 한 시각 이전에 만든 토큰이면 true (유니버스와 같은 규칙) */
function sessionRevokedFor(payload, revokedAt) {
  if (!revokedAt) return false;
  const revokedSec = Math.floor(new Date(revokedAt).getTime() / 1000);
  if (!Number.isFinite(revokedSec)) return false;
  return (typeof payload?.iat === 'number' ? payload.iat : 0) <= revokedSec;
}
/**
 * 통합 1단계: 유니버스 '조직·사업 권한'에서 콘텐츠제작소(studio)를 받은 직원만 들어옵니다.
 * hub 표가 아직 없으면(유니버스 반영 전) 예전 규칙대로 둡니다. 1분 동안 확인 결과를 재사용합니다.
 */
let hubReadyCache = { at: 0, ready: false };
async function hubMembershipReady() {
  if (!pgPool) return false;
  if (Date.now() - hubReadyCache.at < 60_000) return hubReadyCache.ready;
  const r = await pgPool.query(`SELECT to_regclass('hub.unit_memberships') IS NOT NULL AND to_regclass('hub.business_units') IS NOT NULL AS ok`).catch(() => ({ rows: [{ ok: false }] }));
  hubReadyCache = { at: Date.now(), ready: Boolean(r.rows[0]?.ok) };
  return hubReadyCache.ready;
}
async function staffHasStudioUnit(userId) {
  if (!(await hubMembershipReady())) return true;
  const r = await pgPool.query(
    `SELECT 1 FROM hub.unit_memberships m JOIN hub.business_units b ON b.code = m.unit_code
      WHERE m.user_id::text = $1 AND m.unit_code = 'studio' AND b.status = 'active'`, [String(userId)]).catch(() => null);
  return r ? r.rows.length > 0 : true;
}

/**
 * 유니버스에서 로그아웃한 로그인(hub.ended_sessions)인지. 표가 아직 없으면 false.
 * 요청마다 묻지 않게 15초 기억합니다(로그아웃 후 길어야 15초 안에 끊김).
 */
let endedTableCache = { at: 0, ready: false };
const hubEndedCache = new Map();
async function hubSessionEnded(sid) {
  if (!pgPool || typeof sid !== 'string' || !sid) return false;
  if (Date.now() - endedTableCache.at > 60_000) {
    const r = await pgPool.query(`SELECT to_regclass('hub.ended_sessions') IS NOT NULL AS ok`).catch(() => ({ rows: [{ ok: false }] }));
    endedTableCache = { at: Date.now(), ready: Boolean(r.rows[0]?.ok) };
  }
  if (!endedTableCache.ready) return false;
  const hit = hubEndedCache.get(sid);
  if (hit && Date.now() - hit.at < 15_000) return hit.ended;
  const r = await pgPool.query('SELECT 1 FROM hub.ended_sessions WHERE sid = $1', [sid]).catch(() => null);
  const ended = Boolean(r && r.rows.length);
  if (hubEndedCache.size > 5000) hubEndedCache.clear();
  hubEndedCache.set(sid, { ended, at: Date.now() });
  return ended;
}

async function resolveAuthContext(req) {
  const ctx = await resolveAuthContextInner(req);
  // 7일짜리 직원 토큰(st:1)은 광고주 계정으로는 받지 않습니다.
  if (ctx && ctx.type === 'advertiser' && requireAuth(req)?.st === 1) return null;
  return ctx;
}
async function resolveAuthContextInner(req) {
  const payload = requireAuth(req);
  if (!payload) return null;
  if (typeof payload.hub_sid === 'string' && await hubSessionEnded(payload.hub_sid)) return null;

  // Case 0) 유니버스 로그인(SSO)으로 들어온 대표 비상 계정. 스튜디오 자기 비밀키로 서명된 토큰만 믿습니다.
  if (payload.hub_owner === true && payload.aud === 'studio') {
    if (STUDIO_SESSION_SECRET && !legacySignedTokens.has(payload)) {
      return { type: 'owner', email: payload.email, name: payload.name, advertiserIds: null, permissionKeys: null, tier: 3 };
    }
    if (ADMIN_EMAIL && payload.email && String(payload.email).toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
      return { type: 'owner', email: payload.email, name: payload.name, advertiserIds: null, permissionKeys: null, tier: 3 };
    }
    return null;
  }

  // Case 1) sub가 없는 토큰 - Content Studio 자신이 발급했다고 주장하는 형태
  if (payload.sub === undefined || payload.sub === null) {
    if (payload.isAdvertiserAccount) {
      // 광고주 계정 주장 - email + 광고주 ID 조합이 유효한지 DB로 재확인합니다.
      // 복수 브랜드 관리 계정: advertiserIds 배열 또는 advertiserId 단일값을 모두 처리합니다.
      if (!payload.email || !pgPool) return null;
      const allAdvIds = Array.isArray(payload.advertiserIds) && payload.advertiserIds.length > 0
        ? payload.advertiserIds
        : payload.advertiserId ? [payload.advertiserId] : [];
      if (!allAdvIds.length) return null;

      // 이메일 계정이 활성 상태인 광고주 계정인지 확인합니다.
      // 복수 브랜드의 경우 UUID 타입 불일치 문제를 피하기 위해
      // 계정 활성 여부만 확인하고 광고주 ID 검증은 로그인 시 이미 완료된 것을 신뢰합니다.
      const acctRes = await pgPool.query(
        `SELECT u.status, u.session_revoked_at FROM app_users u
         WHERE u.email = $1 AND u.is_advertiser_account = true AND u.status = 'active'`,
        [String(payload.email).toLowerCase()]
      );
      if (!acctRes.rows[0]) {
        console.warn('[resolveAuthContext] 광고주 계정 없음 또는 비활성:', payload.email);
        return null;
      }
      // 유니버스에서 이 계정을 로그아웃시켰거나 비밀번호를 바꿨으면 그 전에 만든 토큰은 받지 않습니다.
      if (acctRes.rows.some(r => sessionRevokedFor(payload, r.session_revoked_at))) return null;

      // 모든 브랜드의 구독 등급을 확인하고 최대값을 사용합니다.
      let tier = 0;
      for (const advId of allAdvIds) {
        const subRow = await pgPool.query(
          'SELECT plan_name, entitlements FROM advertiser_subscriptions WHERE advertiser_id::text = $1 ORDER BY updated_at DESC LIMIT 1',
          [advId]
        );
        const t = studioTierFromSubscription(subRow.rows[0]);
        if (t > tier) tier = t;
      }
      return { type: 'advertiser', email: payload.email, name: payload.name, advertiserIds: allAdvIds, permissionKeys: [], tier };
    }
    // owner(관리자) 주장 - 지금 설정된 ADMIN_EMAIL과 정확히 일치할 때만 인정합니다.
    // 환경변수를 바꾸면(관리자 교체) 예전 토큰은 여기서 자동으로 무효화됩니다.
    if (ADMIN_EMAIL && payload.email && String(payload.email).toLowerCase() === ADMIN_EMAIL.toLowerCase() && payload.name === ADMIN_NAME) {
      return { type: 'owner', email: payload.email, name: payload.name, advertiserIds: null, permissionKeys: null, tier: 3 };
    }
    return null;
  }

  // Case 2) sub가 있는 토큰 - Universe에서 발급됨(직원 또는 Universe owner)
  if (!pgPool) return null;
  const result = await pgPool.query(
    `SELECT u.id, u.status, u.is_advertiser_account, u.session_revoked_at, m.id AS membership_id, m.role_ids, m.advertiser_ids
     FROM app_users u LEFT JOIN app_memberships m ON m.user_id = u.id WHERE u.id::text = $1`,
    [String(payload.sub)]
  );
  const row = result.rows[0];
  if (!row) {
    // app_users 테이블에 없는 sub(예: Universe owner의 고정 id=1) - 이메일이 지금
    // 설정된 ADMIN_EMAIL과 일치할 때만 owner로 인정합니다. 그 외에는 거부합니다 -
    // "찾을 수 없으니 통과"가 아니라 "찾을 수 없으니 거부"가 기본값이어야 합니다.
    if (ADMIN_EMAIL && payload.email && String(payload.email).toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
      return { type: 'owner', email: payload.email, advertiserIds: null, permissionKeys: null, tier: 3 };
    }
    return null;
  }
  if (row.status !== 'active') return null;
  // 유니버스에서 사용 중지·로그아웃시키기·퇴사 처리를 하면 그 전에 만든 스튜디오 토큰도 바로 끊깁니다.
  if (sessionRevokedFor(payload, row.session_revoked_at)) return null;
  if (row.is_advertiser_account) {
    // DB상으로는 광고주 계정인데 isAdvertiserAccount 클레임이 없는 토큰(구형 토큰이거나
    // 클레임이 위조된 토큰) - 신뢰하지 않고 거부합니다. 재로그인을 요구해야 합니다.
    return null;
  }
  // 멤버십 레코드가 없는 직원은 접근 불허합니다.
  // LEFT JOIN 결과 membership_id가 null이면 advertiserIds=null이 되어 전체 광고주 접근으로
  // 오인되는 BOLA 취약점을 차단합니다.
  if (!row.membership_id) return null;
  // 사업 권한(조직·사업 권한)에서 콘텐츠제작소를 뺀 직원은 들어오지 못합니다.
  if (!(await staffHasStudioUnit(row.id))) return null;
  let permissionKeys = [];
  if (row.role_ids?.length) {
    const roles = await pgPool.query('SELECT permission_keys FROM app_roles WHERE id = ANY($1::uuid[])', [row.role_ids]);
    permissionKeys = [...new Set(roles.rows.flatMap(r => r.permission_keys || []))];
  }
  // advertiser_ids가 null이면 "전체 광고주 담당"(기존 팀원 권한 분리 정책과 동일하게 해석),
  // 배열이면 그 배열 안의 광고주만 담당 - Universe의 팀원 범위 정책을 그대로 존중합니다.
  return { type: 'staff', email: payload.email, advertiserIds: row.advertiser_ids || null, permissionKeys, tier: 3 };
}

// ctxCanAccessAdvertiser → lib/studioHelpers.mjs 에서 import됩니다.
function requireDb(res) {
  if (!pgPool) {
    sendJson(res, 503, { error: 'DATABASE_URL이 설정되지 않아 데이터베이스 기능을 사용할 수 없습니다.' });
    return false;
  }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
};
// 광고주 사진 파일 업로드 저장 디렉터리 (서버 실행 위치 기준)
const UPLOADS_DIR = path.join(__dirname, 'data', 'blog-uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
function serveStatic(pathname, res) {
  // 업로드된 사진 파일 서빙
  if (pathname.startsWith('/uploads/')) {
    const relativePath = pathname.slice('/uploads/'.length).replace(/\.\./g, '').replace(/^\/+/, '');
    const filePath = path.resolve(__dirname, 'data', relativePath);
    if (!filePath.startsWith(path.resolve(__dirname, 'data'))) { res.writeHead(403); res.end('Forbidden'); return; }
    const ext = path.extname(filePath);
    fs.readFile(filePath, (error, data) => {
      if (error) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000' });
      res.end(data);
    });
    return;
  }
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(DIST_DIR, requested);
  if (!filePath.startsWith(path.resolve(DIST_DIR))) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (error, data) => {
    if (!error) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data); return;
    }
    fs.readFile(path.join(DIST_DIR, 'index.html'), (indexError, indexData) => {
      if (indexError) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Content Studio build not found. Run npm run build first.'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(indexData);
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url || '/', 'http://localhost');

    // ── 사진 공개 서빙 (/photos/:id.ext) ─────────────────────────────────
    // 인증 불필요 — 네이버 편집기가 붙여넣기 시 외부에서 직접 접근합니다.
    // URL 형식: /photos/asset-xxx.jpg (확장자 포함)
    const photoMatch = pathname.match(/^\/photos\/([a-zA-Z0-9_-]+)\.(jpg|jpeg|png|gif|webp)$/);
    if (req.method === 'GET' && photoMatch) {
      const assetId = photoMatch[1];
      if (!pgPool) { res.writeHead(503); res.end('DB not connected'); return; }
      const row = await pgPool.query(
        'SELECT data, mime_type FROM blog_asset_files WHERE id=$1',
        [assetId]
      ).catch(() => ({ rows: [] }));
      if (!row.rows[0]) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not Found'); return; }
      res.writeHead(200, {
        'Content-Type': row.rows[0].mime_type || 'image/jpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
        // 네이버·외부 서비스가 이미지를 가져갈 수 있도록 핫링크 허용 헤더를 모두 설정합니다.
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD',
        'Cross-Origin-Resource-Policy': 'cross-origin', // 네이버 서버사이드 fetch 허용
        'Timing-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        // Referer 를 보내지 않아도 접근 가능하도록 설정합니다.
        'Referrer-Policy': 'no-referrer-when-downgrade',
      });
      res.end(row.rows[0].data);
      return;
    }

    // 유니버스 통합 대시보드가 부르는 요약 숫자(서명 확인, 숫자만). lib/hubSummary.mjs
    if (pathname === SUMMARY_PATH) {
      const u = new URL(req.url || '/', 'http://localhost');
      const v = verifySummaryRequest({ secret: HUB_LOGIN.secret, headers: req.headers, method: req.method, pathWithQuery: `${u.pathname}${u.search}` });
      if (!v.ok) return sendJson(res, v.status, { error: v.error });
      const range = summaryRange(u.searchParams);
      if (!range) return sendJson(res, 400, { error: '기간(from·to)을 확인해 주세요.' });
      if (!pgPool) return sendJson(res, 503, { error: 'DB가 연결되지 않았습니다.' });
      return sendJson(res, 200, await buildHubSummary(pgPool, range));
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true, service: 'howtom-content-studio', phase: '3-autopost-pro-integrated', databaseConfigured: Boolean(DATABASE_URL),
        aiConfigured: blogGenerationConfigured(), blogProvider: autopostProConfigured() ? 'autopost-pro' : (blogGenerationConfigured() ? 'partner' : null),
      });
    }

    // ── 유니버스 계정으로 로그인(통합 1단계, lib/hubLogin.mjs) ─────────────
    if (req.method === 'GET' && pathname === '/api/sso/config') {
      return sendJson(res, 200, { enabled: HUB_LOGIN.enabled && Boolean(SIGN_SECRET) });
    }
    if (req.method === 'GET' && pathname === '/sso/start') {
      const secure = HUB_LOGIN.selfUrl.startsWith('https:');
      if (!HUB_LOGIN.enabled || !SIGN_SECRET) { res.writeHead(302, { Location: '/login?sso_error=disabled', 'Cache-Control': 'no-store' }); return res.end(); }
      const next = new URL(req.url || '/', 'http://x').searchParams.get('next') || '/';
      // Railway 기본 주소 등 다른 주소로 들어왔으면, 돌아올 주소(STUDIO_PUBLIC_URL)와 같은 곳에서 시작해야 쿠키가 맞습니다.
      const selfHost = new URL(HUB_LOGIN.selfUrl).host;
      if (req.headers.host && req.headers.host !== selfHost) {
        res.writeHead(302, { Location: `${HUB_LOGIN.selfUrl}/sso/start?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const { location, cookieValue } = startLogin(HUB_LOGIN, SIGN_SECRET, next);
      res.writeHead(302, { Location: location, 'Set-Cookie': loginCookieHeader(cookieValue, secure), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }
    if (req.method === 'GET' && pathname === '/sso/callback') {
      const secure = HUB_LOGIN.selfUrl.startsWith('https:');
      const q = new URL(req.url || '/', 'http://x').searchParams;
      const back = (location) => { res.writeHead(302, { Location: location, 'Set-Cookie': loginCookieHeader('', secure, 0), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); res.end(); };
      if (!HUB_LOGIN.enabled || !SIGN_SECRET) return back('/login?sso_error=disabled');
      const saved = readLoginCookie(readCookie(req.headers.cookie, SSO_COOKIE), SIGN_SECRET, q.get('state'));
      if (!saved) return back('/login?sso_error=state');
      const code = String(q.get('code') || '');
      if (!code) return back('/login?sso_error=failed');
      let result;
      try { result = await exchangeCode(HUB_LOGIN, { code, verifier: saved.verifier }); }
      catch (error) { console.error('[유니버스 로그인] 코드 교환 실패:', error?.message || error); return back('/login?sso_error=failed'); }
      if (result.error) {
        console.warn('[유니버스 로그인] 거절:', result.error);
        return back(`/login?sso_error=${result.error === 'access_denied' ? 'access_denied' : 'failed'}`);
      }
      const hubUser = result.user;
      if (hubUser.is_advertiser) {
        // 광고주는 이메일 로그인과 같은 기준(사용 중인 계정 + 이용권)으로 들어옵니다.
        const account = await findActiveAdvertiserById(hubUser.sub);
        if (!account) return back('/login?sso_error=failed');
        const entry = await openAdvertiserSession(account, hubSidClaim(hubUser));
        if (!entry) return back('/login?sso_error=no_plan');
        console.log(`[유니버스 로그인] 광고주 계정 ${account.email} 콘텐츠제작소 입장`);
        return back(`/login?sso_ticket=${encodeURIComponent(ssoTickets.put(entry))}&next=${encodeURIComponent(saved.next)}`);
      }
      const now = Math.floor(Date.now() / 1000);
      const { token, session } = issueSessionToken(studioClaimsFromHubUser(hubUser), { type: hubUser.is_owner ? 'owner' : 'staff' }, now);
      const user = { email: hubUser.email || '', name: hubUser.name || '' };
      const ticket = ssoTickets.put({ token, user, session });
      console.log(`[유니버스 로그인] ${hubUser.is_owner ? '대표 계정' : hubUser.email} 콘텐츠제작소 입장`);
      return back(`/login?sso_ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(saved.next)}`);
    }
    if (req.method === 'POST' && pathname === '/api/sso/finish') {
      const body = await readJson(req).catch(() => ({}));
      const found = ssoTickets.take(String(body.ticket || ''));
      if (!found) return sendJson(res, 401, { error: SSO_ERROR_MESSAGE.state });
      return sendJson(res, 200, found);
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      if (!SIGN_SECRET) return sendJson(res, 500, { error: '로그인 환경변수를 설정하세요.' });
      // 동일 IP에서 1분 내 10회 초과 시 차단합니다.
      const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
      if (!checkLoginRateLimit(clientIp)) {
        return sendJson(res, 429, { error: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.' });
      }
      const body = await readJson(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      // 1) 기존 관리자 단일 계정 로그인(그대로 유지)
      if (ADMIN_EMAIL && ADMIN_PASSWORD && timingSafeStringEqual(email, ADMIN_EMAIL.toLowerCase()) && timingSafeStringEqual(password, ADMIN_PASSWORD)) {
        const { token, session } = issueSessionToken({ email, name: ADMIN_NAME }, { type: 'owner' });
        return sendJson(res, 200, { token, user: { email, name: ADMIN_NAME }, session });
      }
      // 2) 광고주 포털 계정 로그인 (is_advertiser_account=true)
      const account = await resolveAdvertiserAccount(email);
      if (!account) {
        // 3) 일반 팀원 계정 로그인 (Universe app_users, is_advertiser_account=false)
        // 담당 광고주의 구독이 CONTENT PRO이면 Content Studio 이용 가능합니다.
        if (pgPool) {
          const staffRes = await pgPool.query(
            `SELECT u.id, u.email, u.name, u.password_hash, u.status, m.advertiser_ids
             FROM app_users u LEFT JOIN app_memberships m ON m.user_id = u.id
             WHERE u.email = $1 AND u.is_advertiser_account = false AND u.status = 'active'`,
            [email]
          );
          const staff = staffRes.rows[0];
          if (staff && staff.password_hash && verifyUserPassword(password, staff.password_hash)) {
            // 유니버스에서 "직원은 Google로만 로그인"을 켰으면 여기서도 비밀번호로 못 들어옵니다(유니버스 로그인 버튼은 그대로 됩니다).
            if (await staffGoogleOnly()) return sendJson(res, 403, { error: '회사 직원은 아래 "유니버스 계정으로 바로 로그인"을 눌러 주세요.' });
            // 담당 광고주 중 하나라도 Content Pro 구독이면 허용합니다.
            const advIds = staff.advertiser_ids || [];
            let staffTier = 0;
            for (const advId of advIds) {
              const subRow = await pgPool.query(
                `SELECT plan_name, entitlements FROM advertiser_subscriptions WHERE advertiser_id::text = $1 ORDER BY updated_at DESC LIMIT 1`,
                [advId]
              );
              const t = studioTierFromSubscription(subRow.rows[0]);
              if (t > staffTier) staffTier = t;
            }
            // advertiser_ids가 없는 팀원(전체 광고주 담당)은 tier=3으로 허용합니다.
            if (advIds.length === 0) staffTier = 3;
            // 통합 1단계: 유니버스 조직·사업 권한에서 콘텐츠제작소를 받은 직원만(hub 표가 있을 때)
            if (!(await staffHasStudioUnit(staff.id))) {
              return sendJson(res, 403, { error: '콘텐츠제작소 사용 권한이 없어요. 유니버스 관리자에게 요청해 주세요.' });
            }
            console.log(`[Studio 로그인] 팀원 계정 ${email} | tier=${staffTier}`);
            if (staffTier < 3) {
              return sendJson(res, 403, { error: '콘텐츠 제작소는 CONTENT PRO 구독에서 이용할 수 있습니다.' });
            }
            // sub를 포함해야 resolveAuthContext Case 2(Universe 토큰 흐름)에서 검증됩니다.
            const { token, session } = issueSessionToken({ sub: staff.id, email, name: staff.name, isAdvertiserAccount: false }, { type: 'staff' });
            return sendJson(res, 200, { token, user: { email, name: staff.name }, session });
          }
        }
        console.warn('[Studio 로그인] 광고주 계정 없음:', email);
        return sendJson(res, 401, { error: '이메일 또는 비밀번호가 올바르지 않습니다.' });
      }
      if (account.status !== 'active') {
        return sendJson(res, 401, { error: '비활성 계정입니다. 관리자에게 문의하세요.' });
      }
      if (!account.password_hash || !verifyUserPassword(password, account.password_hash)) {
        return sendJson(res, 401, { error: '이메일 또는 비밀번호가 올바르지 않습니다.' });
      }
      const entry = await openAdvertiserSession(account);
      if (!entry) return sendJson(res, 403, { error: SSO_ERROR_MESSAGE.no_plan });
      return sendJson(res, 200, entry);
    }

    if (pathname.startsWith('/api/')) {
      // P0 보안 수정: 서명만 확인하던 requireAuth() 대신, 매 요청마다 DB에서 실제
      // 계정 상태·멤버십·구독 등급을 재확인하는 resolveAuthContext()를 씁니다.
      // Universe에서 발급된 토큰(sub 있음)이 그대로 여기로 들어와도, 이제는 "클레임에
      // isAdvertiserAccount가 없으니 무제한 통과"가 아니라 실제 DB 조회 결과로 범위가
      // 결정됩니다. 변수명 payload는 하위 코드와의 호환을 위해 유지합니다.
      const payload = await resolveAuthContext(req);
      if (!payload) return sendJson(res, 401, { error: '인증이 필요합니다.' });
      if (payload.type === 'advertiser' && payload.tier < 3) {
        return sendJson(res, 403, { error: SSO_ERROR_MESSAGE.no_plan });
      }
      // advertiserScopeId(단일값)는 광고주 계정처럼 "정확히 광고주 1곳만" 허용된 경우를
      // 위한 하위 호환용 파생값입니다. 여러 광고주를 담당하는 직원이나 무제한 owner는
      // 이 값이 없으므로, 실제 소유권 검사는 반드시 ctxCanAccessAdvertiser(payload, id)로
      // 해야 합니다 - advertiserScopeId만 보고 "없으면 통과"로 판단하면 안 됩니다.
      payload.advertiserScopeId = (payload.advertiserIds && payload.advertiserIds.length === 1) ? payload.advertiserIds[0] : undefined;

      // 화면을 실제로 쓰는 동안 브라우저가 1분에 한 번쯤 호출해 로그인을 연장합니다.
      // 자동 새로고침 요청으로는 연장되지 않고, 사용자가 조작했을 때만 호출됩니다.
      // 위 resolveAuthContext에서 계정 상태·구독을 이미 다시 확인했으므로, 여기서는
      // 같은 내용(계정·광고주 범위)으로 시간만 새로 적은 토큰을 내줍니다.
      if (req.method === 'POST' && pathname === '/api/auth/refresh') {
        const raw = requireAuth(req);
        const now = Math.floor(Date.now() / 1000);
        if (!raw || !canRefreshSession(raw, now)) return sendJson(res, 401, { error: '로그인이 만료되었습니다. 다시 로그인하세요.' });
        const { iat: _iat, exp: _exp, auth_time: authTime, ...base } = raw;
        // 예전 공유 비밀키로 확인된 토큰의 대표 표시는 새 비밀키로 옮겨 적지 않습니다.
        if (legacySignedTokens.has(raw)) delete base.hub_owner;
        // 직원(대표 포함)은 7일짜리로 연장(처음 로그인 뒤 7일까지), 광고주는 미사용 시간만큼.
        const { token, session } = issueSessionToken(base, payload, now, authTime);
        return sendJson(res, 200, { token, session });
      }

      if (req.method === 'GET' && pathname === '/api/advertisers') {
        if (!pgPool) return sendJson(res, 200, []);
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 200, []);

        const isAdminUser = payload.type === 'owner' || payload.type === 'admin';

        // 비어드민(광고주 포털·팀원)은 CONTENT PRO 구독 광고주만 접근 가능합니다.
        // 같은 계정으로 여러 브랜드를 관리해도 CONTENT PRO 미구독 브랜드는 표시되지 않습니다.
        const advFilter = payload.advertiserIds !== null ? 'AND a.id::text=ANY($2::text[])' : '';
        const contentProFilter = !isAdminUser
          ? `AND EXISTS (
               SELECT 1 FROM advertiser_subscriptions s
               WHERE s.advertiser_id = a.id
                 AND (UPPER(s.plan_name) LIKE '%CONTENT%'
                      OR (s.entitlements::jsonb -> 'menuKeys') @> '["content-studio"]'::jsonb)
             )`
          : '';

        const result = await pgPool.query(`
          SELECT a.id::text AS id, a.name,
                 COALESCE(to_jsonb(a)->>'industry','') AS industry,
                 COALESCE(to_jsonb(a)->>'website','') AS website,
                 COALESCE(to_jsonb(a)->>'phone','') AS phone,
                 COALESCE(to_jsonb(a)->>'address','') AS address,
                 to_jsonb(a)->>'business_reg_no' AS business_reg_no,
                 to_jsonb(a)->>'autopost_pro_industry' AS autopost_pro_industry
          FROM advertisers a
          WHERE a.tenant_id=$1 ${advFilter} ${contentProFilter}
          ORDER BY a.name
        `, payload.advertiserIds !== null ? [tenantId, payload.advertiserIds] : [tenantId]);

        return sendJson(res, 200, result.rows);
      }

      if (pathname.startsWith('/api/ad/')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        if (req.method === 'GET' && pathname === '/api/ad/projects') {
          const r = payload.advertiserIds !== null
            ? await pgPool.query(`SELECT id, data FROM ad_projects WHERE tenant_id=$1 AND advertiser_id::text = ANY($2::text[]) ORDER BY updated_at DESC`, [tenantId, payload.advertiserIds])
            : await pgPool.query(`SELECT id, data FROM ad_projects WHERE tenant_id=$1 ORDER BY updated_at DESC`, [tenantId]);
          return sendJson(res, 200, r.rows.map(row => ({ ...(row.data || {}), projectId: row.id })));
        }
        if (req.method === 'POST' && pathname === '/api/ad/projects') {
          const body = await readJson(req);
          let row = normalizeAdProject(body);
          row.projectId = makeId('ad');
          if (!row.advertiserId) return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          if (!ctxCanAccessAdvertiser(payload, row.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          row.advertiserName = advRes.rows[0].name;
          await pgPool.query(`INSERT INTO ad_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)`, [row.projectId, tenantId, advRes.rows[0].id, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        // 간편 제작의 "성과 좋은 소재": 유니버스가 모아 둔 매체 소재(같은 DB의 creative_daily_metrics)를
        // 최근 N일 합계로 묶어, 문구가 있는 것만 성과 순으로 돌려줍니다. 읽기만 합니다.
        if (req.method === 'GET' && pathname === '/api/ad/sources') {
          const q = new URL(req.url, 'http://x').searchParams;
          const advertiserId = cleanText(q.get('advertiserId') || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: '광고주를 먼저 선택하세요.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const days = Math.min(Math.max(parseInt(q.get('days') || '30', 10) || 30, 7), 90);
          try {
            const r = await pgPool.query(`
              WITH agg AS (
                SELECT channel, ad_id,
                       MAX(date) AS last_date,
                       SUM(impressions)::float AS impressions, SUM(clicks)::float AS clicks, SUM(spend)::float AS spend,
                       SUM(db_count + purchases)::float AS conversions, SUM(revenue)::float AS revenue
                FROM creative_daily_metrics
                WHERE tenant_id=$1 AND advertiser_id::text=$2 AND date >= (CURRENT_DATE - ($3::int))
                GROUP BY channel, ad_id
              ),
              latest AS (
                SELECT DISTINCT ON (channel, ad_id) channel, ad_id, ad_name, campaign_name, campaign_type, adgroup_name,
                       title, body, description, cta, thumbnail_url, media_type
                FROM creative_daily_metrics
                WHERE tenant_id=$1 AND advertiser_id::text=$2 AND date >= (CURRENT_DATE - ($3::int))
                  AND (COALESCE(title,'') <> '' OR COALESCE(body,'') <> '' OR COALESCE(description,'') <> '')
                ORDER BY channel, ad_id, date DESC
              )
              SELECT l.*, a.impressions, a.clicks, a.spend, a.conversions, a.revenue, a.last_date
              FROM latest l JOIN agg a USING (channel, ad_id)
              WHERE a.spend > 0 OR a.clicks > 0
            `, [tenantId, advertiserId, days]);
            const rows = r.rows.map(x => {
              const spend = Number(x.spend) || 0, clicks = Number(x.clicks) || 0, impressions = Number(x.impressions) || 0, conversions = Number(x.conversions) || 0;
              return {
                id: `${x.channel}:${x.ad_id}`,
                channel: studioChannelLabel(x.channel, x.campaign_type, x.media_type),
                rawChannel: x.channel,
                name: x.ad_name || x.title || x.ad_id,
                campaignName: x.campaign_name || '',
                headline: x.title || '', body: x.body || '', description: x.description || '', cta: x.cta || '',
                thumbnailUrl: /^https:\/\//i.test(x.thumbnail_url || '') ? x.thumbnail_url : '',
                mediaType: x.media_type || '',
                spend, clicks, impressions, conversions, revenue: Number(x.revenue) || 0,
                cpa: conversions > 0 ? spend / conversions : null,
                ctr: impressions > 0 ? clicks / impressions : null,
              };
            });
            // 전환이 있는 소재는 CPA 낮은 순, 전환이 없는 소재는 그 뒤에 CTR 높은 순.
            rows.sort((a, b) => {
              if (a.cpa !== null && b.cpa !== null) return a.cpa - b.cpa;
              if (a.cpa !== null) return -1;
              if (b.cpa !== null) return 1;
              return (b.ctr || 0) - (a.ctr || 0);
            });
            return sendJson(res, 200, { days, items: rows.slice(0, 30) });
          } catch (err) {
            // 유니버스 소재 테이블이 없거나 컬럼이 다른 환경에서도 화면은 계속 쓸 수 있게 빈 목록으로 돌려줍니다.
            console.warn('[광고 제작] 성과 소재를 불러오지 못했습니다:', err?.message || err);
            return sendJson(res, 200, { days, items: [], unavailable: true });
          }
        }

        if (req.method === 'POST' && pathname === '/api/ad/generate') {
          if (!aiInsightsConfigured()) return sendJson(res, 400, { error: `AI 광고 제작이 아직 연결되지 않았습니다(${AI_INSIGHTS_PROVIDER === 'openai' ? 'AI_INSIGHTS_API_KEY' : 'ANTHROPIC_API_KEY'} 미설정).`, configured: false });
          const body = await readJson(req);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const idempotencyKey = cleanText(body.idempotencyKey || '', 120) || undefined;
          const reservation = await reserveUsage(tenantId, advertiserId, 'ad-creation', 'generate', idempotencyKey);
          if (!reservation.reserved) {
            return sendJson(res, 403, { error: reservation.check?.reason || '이번 달 광고 제작 생성 한도를 초과했습니다.', usage: reservation.check });
          }
          // replayed=true: 이미 완료된 시도 → 저장된 결과를 반환하고 AI 재호출하지 않습니다.
          if (reservation.replayed && reservation.event?.result) {
            return sendJson(res, 200, { ...reservation.event.result, replayed: true, usageEventId: reservation.event.id });
          }
          const brief = {
            advertiserName: cleanText(body.advertiserName || '', 120), channel: cleanText(body.channel || '', 60), objective: cleanText(body.objective || '', 60),
            target: cleanText(body.target || '', 200), keyBenefit: cleanText(body.keyBenefit || '', 300), hookType: cleanText(body.hookType || '', 60),
            price: cleanText(body.price || '', 300), mandatoryText: cleanText(body.mandatoryText || '', 1000), prohibitedText: cleanText(body.prohibitedText || '', 1000),
          };
          // 간편 제작: 불러온 원본 광고 문구와 마케터의 한 줄 요청.
          const sourceRaw = body.source && typeof body.source === 'object' ? body.source : null;
          const source = sourceRaw ? {
            headline: cleanText(sourceRaw.headline || '', 500), description: cleanText(sourceRaw.description || '', 1000),
            body: cleanText(sourceRaw.body || '', 4000), cta: cleanText(sourceRaw.cta || '', 120),
          } : null;
          const hasSource = !!(source && (source.headline || source.body || source.description));
          const request = cleanText(body.request || '', 500);
          const systemPrompt = [
            '당신은 광고 소재 기획을 돕는 카피라이터입니다.',
            '1) 제공된 브리프와 원본 광고 문구만 근거로 쓰고, 없는 제품 정보·가격·혜택을 지어내지 않는다.',
            '2) 과장·의료광고성 표현, 확정적 효과 보장 문구는 쓰지 않는다. 금지 문구는 쓰지 않고, 필수 문구는 반드시 넣는다.',
            '3) 반드시 JSON으로만 응답한다. 형식: {"hooks":["...","...","..."],"copyVariants":[{"label":"","angle":"","headline":"","description":"","body":"","cta":""}]}',
            '4) hooks는 3개, copyVariants는 3개 작성한다. 3안은 서로 다른 각도로 쓴다.',
            hasSource ? '5) 원본 광고의 핵심 혜택과 사실은 유지하고, 표현·첫 문장·구성을 새롭게 바꿔 다시 쓴다. 원본을 그대로 베끼지 않는다.' : '',
            request ? '6) 마케터의 요청을 가장 우선해서 반영한다.' : '',
          ].filter(Boolean).join('\n');
          const userPrompt = [
            `브리프: ${JSON.stringify(brief)}`,
            hasSource ? `원본 광고: ${JSON.stringify(source)}` : '',
            request ? `마케터 요청: ${request}` : '',
            hasSource ? '위 원본 광고를 바탕으로 새 광고 후킹 문구와 카피 3안을 다시 써 주세요.' : '위 브리프로 광고 후킹 문구와 카피 3안을 작성하세요.',
          ].filter(Boolean).join('\n');
          try {
            const parsed = await callContentAiJson(systemPrompt, userPrompt);
            const resultPayload = { hooks: parsed.hooks || [], copyVariants: parsed.copyVariants || [] };
            await confirmUsageReservation(reservation.event?.id, resultPayload);
            return sendJson(res, 200, { ...resultPayload, usageEventId: reservation.event?.id });
          } catch (err) {
            // 확실한 실패(AI 응답 파싱 실패, API 에러 등) - 예약을 반환합니다. 타임아웃처럼
            // 외부에서 실제로 생성됐는지 불명확한 경우는 여기 없습니다(이 API는 결과를
            // 동기적으로 그대로 반환하는 구조라 "성공 응답 없이 끝남 = 실제로 실패"로
            // 간주해도 안전합니다 - 블로그처럼 별도 provider에 잔여 상태가 남는 구조가 아닙니다).
            await refundUsageReservation(reservation.event?.id);
            return sendJson(res, 502, { error: err instanceof Error ? err.message : 'AI 광고 제작에 실패했습니다.' });
          }
        }

        const adProjectMatch = pathname.match(/^\/api\/ad\/projects\/([^/]+)$/);
        if (adProjectMatch && req.method === 'GET') {
          const id = decodeURIComponent(adProjectMatch[1]);
          const r = await pgPool.query(`SELECT id, advertiser_id, data FROM ad_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!r.rows[0]) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, r.rows[0].advertiser_id)) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          return sendJson(res, 200, { ...(r.rows[0].data || {}), projectId: r.rows[0].id });
        }
        if (adProjectMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
          const id = decodeURIComponent(adProjectMatch[1]);
          const patch = await readJson(req);
          const cur = await pgPool.query(`SELECT advertiser_id, data FROM ad_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const current = cur.rows[0]?.data;
          if (!current) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          const updated = normalizeAdProject(patch, { ...current, projectId:id });
          if (!updated.advertiserId) return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          // advertiserId를 바꿔서 범위 밖 광고주로 옮기는 시도를 차단합니다.
          if (!ctxCanAccessAdvertiser(payload, updated.advertiserId)) return sendJson(res, 403, { error: '이 광고주로 이동할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, updated.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          updated.advertiserName = advRes.rows[0].name;
          await pgPool.query(`UPDATE ad_projects SET advertiser_id=$3, data=$4, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, advRes.rows[0].id, JSON.stringify(updated)]);
          return sendJson(res, 200, updated);
        }
        if (adProjectMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(adProjectMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id FROM ad_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '광고 제작 프로젝트를 찾을 수 없습니다.' });
          await pgPool.query(`DELETE FROM ad_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname.startsWith('/api/templates')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        if (req.method === 'GET' && pathname === '/api/templates') {
          // 광고주 범위 제한: advertiser_id가 NULL인 공용 템플릿은 모두 볼 수 있고,
          // 특정 광고주 소속 템플릿은 접근 가능한 광고주 것만 반환합니다.
          let r;
          if (payload.advertiserIds !== null) {
            r = await pgPool.query(
              `SELECT id, data FROM content_templates WHERE tenant_id=$1 AND (advertiser_id IS NULL OR advertiser_id::text = ANY($2::text[])) ORDER BY updated_at DESC`,
              [tenantId, payload.advertiserIds]
            );
          } else {
            r = await pgPool.query(`SELECT id, data FROM content_templates WHERE tenant_id=$1 ORDER BY updated_at DESC`, [tenantId]);
          }
          return sendJson(res, 200, r.rows.map(row => ({ ...(row.data || {}), templateId: row.id })));
        }
        if (req.method === 'POST' && pathname === '/api/templates') {
          const body = await readJson(req);
          const row = normalizeTemplate(body);
          row.templateId = makeId('tpl');
          let advertiserUuid = null;
          if (row.advertiserId) {
            // 광고주 소속 템플릿은 해당 광고주에 접근 권한이 있어야 생성 가능합니다.
            if (!ctxCanAccessAdvertiser(payload, row.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
            if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
            advertiserUuid = advRes.rows[0].id; row.advertiserName = advRes.rows[0].name;
          } else {
            // 공용 템플릿(advertiserId 없음)은 owner/settings.manage 권한만 생성 가능합니다.
            const isAdmin = payload.type === 'owner' ||
              (payload.type === 'staff' && Array.isArray(payload.permissionKeys) && payload.permissionKeys.includes('settings.manage'));
            if (!isAdmin) return sendJson(res, 403, { error: '공용 템플릿은 관리자만 생성할 수 있습니다. 광고주를 지정하거나 관리자에게 문의하세요.' });
          }
          await pgPool.query(`INSERT INTO content_templates (id, tenant_id, advertiser_id, template_type, data) VALUES ($1,$2,$3,$4,$5)`, [row.templateId, tenantId, advertiserUuid, row.templateType, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }
        const templateMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
        if (templateMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
          const id = decodeURIComponent(templateMatch[1]);
          const patch = await readJson(req);
          const cur = await pgPool.query(`SELECT advertiser_id, data FROM content_templates WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]?.data) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          // 공용 템플릿(advertiser_id IS NULL)은 owner 또는 settings.manage 권한 보유자만 수정 가능합니다.
          // P1: advertiserIds===null은 "전체 광고주 담당"이지 관리자 권한이 아닙니다.
          const canEditPublicTemplate = payload.type === 'owner' || (payload.permissionKeys && payload.permissionKeys.includes('settings.manage'));
          if (!cur.rows[0].advertiser_id && !canEditPublicTemplate) return sendJson(res, 403, { error: '공용 템플릿은 수정 권한이 없습니다.' });
          if (cur.rows[0].advertiser_id && !ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          const updated = normalizeTemplate(patch, { ...cur.rows[0].data, templateId: id });
          await pgPool.query(`UPDATE content_templates SET template_type=$3, data=$4, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, updated.templateType, JSON.stringify(updated)]);
          return sendJson(res, 200, updated);
        }
        if (templateMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(templateMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id FROM content_templates WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          // P1: 공용 템플릿 삭제도 owner 또는 settings.manage 권한 보유자만 가능합니다.
          const canDeletePublicTemplate = payload.type === 'owner' || (payload.permissionKeys && payload.permissionKeys.includes('settings.manage'));
          if (!cur.rows[0].advertiser_id && !canDeletePublicTemplate) return sendJson(res, 403, { error: '공용 템플릿은 삭제 권한이 없습니다.' });
          if (cur.rows[0].advertiser_id && !ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          await pgPool.query(`DELETE FROM content_templates WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }
        // 템플릿 복제: 이름 뒤에 "복사본"을 붙여 새 템플릿으로 저장합니다.
        const duplicateMatch = pathname.match(/^\/api\/templates\/([^/]+)\/duplicate$/);
        if (duplicateMatch && req.method === 'POST') {
          const id = decodeURIComponent(duplicateMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id, advertiser_id::text AS advertiser_id_str, data FROM content_templates WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]?.data) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          if (cur.rows[0].advertiser_id_str && !ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id_str)) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          const source = cur.rows[0].data;
          const row = normalizeTemplate({ ...source, name: `${source.name} 복사본`, useCount: 0, isFavorite: false }, null);
          row.templateId = makeId('tpl');
          // Task 8: 비어드민이 공용 템플릿(advertiserId가 없음)을 복제하면 공용으로 만들 수 없습니다.
          // 첫 번째 담당 광고주로 강제 지정해 개인/브랜드 전용 템플릿으로 전환합니다.
          // P1: 관리자 여부는 type==='owner' 또는 settings.manage 권한으로 판단합니다(advertiserIds===null은 관리자가 아님).
          const isDupAdmin = payload.type === 'owner' || (payload.permissionKeys && payload.permissionKeys.includes('settings.manage'));
          if (!isDupAdmin && !row.advertiserId) {
            row.advertiserId = payload.advertiserIds[0] || null;
            if (!row.advertiserId) return sendJson(res, 403, { error: '공용 템플릿 복제는 담당 광고주가 있어야 합니다.' });
          }
          const advertiserUuid = row.advertiserId ? (await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId])).rows[0]?.id || null : null;
          await pgPool.query(`INSERT INTO content_templates (id, tenant_id, advertiser_id, template_type, data) VALUES ($1,$2,$3,$4,$5)`, [row.templateId, tenantId, advertiserUuid, row.templateType, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }
        // 새 버전 만들기: 같은 이름 계열로 버전 번호를 올려 새 템플릿으로 저장합니다.
        const versionMatch = pathname.match(/^\/api\/templates\/([^/]+)\/new-version$/);
        if (versionMatch && req.method === 'POST') {
          const id = decodeURIComponent(versionMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id, advertiser_id::text AS advertiser_id_str, data FROM content_templates WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]?.data) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          if (cur.rows[0].advertiser_id_str && !ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id_str)) return sendJson(res, 404, { error: '템플릿을 찾을 수 없습니다.' });
          const source = cur.rows[0].data;
          const rootId = source.parentTemplateId || source.templateId;
          const related = await pgPool.query(`SELECT data FROM content_templates WHERE tenant_id=$1 AND (id=$2 OR data->>'parentTemplateId'=$2)`, [tenantId, rootId]);
          const maxVersion = Math.max(1, ...related.rows.map(r => Number(r.data?.version) || 1));
          const row = normalizeTemplate({ ...source, version: maxVersion + 1, parentTemplateId: rootId, useCount: 0 }, null);
          row.templateId = makeId('tpl');
          // Task 8: 비어드민이 공용 템플릿의 새 버전을 만들면 공용으로 만들 수 없습니다.
          // P1: 관리자 여부는 type==='owner' 또는 settings.manage 권한으로 판단합니다.
          const isVerAdmin = payload.type === 'owner' || (payload.permissionKeys && payload.permissionKeys.includes('settings.manage'));
          if (!isVerAdmin && !row.advertiserId) {
            row.advertiserId = payload.advertiserIds[0] || null;
            if (!row.advertiserId) return sendJson(res, 403, { error: '공용 템플릿 버전 생성은 담당 광고주가 있어야 합니다.' });
          }
          const advertiserUuid = row.advertiserId ? (await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId])).rows[0]?.id || null : null;
          await pgPool.query(`INSERT INTO content_templates (id, tenant_id, advertiser_id, template_type, data) VALUES ($1,$2,$3,$4,$5)`, [row.templateId, tenantId, advertiserUuid, row.templateType, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }
      }

      if (pathname.startsWith('/api/documents')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        if (req.method === 'GET' && pathname === '/api/documents') {
          const r = payload.advertiserIds !== null
            ? await pgPool.query(`SELECT id, data FROM document_projects WHERE tenant_id=$1 AND advertiser_id::text = ANY($2::text[]) ORDER BY updated_at DESC`, [tenantId, payload.advertiserIds])
            : await pgPool.query(`SELECT id, data FROM document_projects WHERE tenant_id=$1 ORDER BY updated_at DESC`, [tenantId]);
          return sendJson(res, 200, r.rows.map(row => ({ ...(row.data || {}), projectId: row.id })));
        }
        if (req.method === 'POST' && pathname === '/api/documents') {
          const body = await readJson(req);
          const row = normalizeDocumentProject(body);
          row.projectId = makeId('doc');
          if (!row.advertiserId) return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          if (!ctxCanAccessAdvertiser(payload, row.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          row.advertiserName = advRes.rows[0].name;
          await pgPool.query(`INSERT INTO document_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)`, [row.projectId, tenantId, advRes.rows[0].id, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        if (req.method === 'POST' && pathname === '/api/documents/generate') {
          if (!aiInsightsConfigured()) return sendJson(res, 400, { error: `AI 문서 생성이 아직 연결되지 않았습니다(${AI_INSIGHTS_PROVIDER === 'openai' ? 'AI_INSIGHTS_API_KEY' : 'ANTHROPIC_API_KEY'} 미설정).`, configured: false });
          const body = await readJson(req);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const idempotencyKey = cleanText(body.idempotencyKey || '', 120) || undefined;
          const reservation = await reserveUsage(tenantId, advertiserId, 'document', 'generate', idempotencyKey);
          if (!reservation.reserved) {
            return sendJson(res, 403, { error: reservation.check?.reason || '이번 달 문서 생성 한도를 초과했습니다.', usage: reservation.check });
          }
          // replayed=true: 이미 완료된 시도 → 저장된 결과를 반환하고 AI 재호출하지 않습니다.
          if (reservation.replayed && reservation.event?.result) {
            return sendJson(res, 200, { ...reservation.event.result, replayed: true, usageEventId: reservation.event.id });
          }
          const brief = { advertiserName: cleanText(body.advertiserName || '', 120), documentType: cleanText(body.documentType || '기획서', 60), topic: cleanText(body.topic || '', 300) };
          const systemPrompt = [
            '당신은 마케팅 업무 문서 초안을 쓰는 보조 작성자입니다.',
            '1) 제공된 정보만 근거로 쓰고, 없는 실적 수치를 지어내지 않는다 - 수치가 필요한 부분은 "(실제 데이터 확인 필요)"라고 표시한다.',
            '2) 반드시 JSON 배열로만 응답한다. 각 항목 형식: {"type":"h1|h2|paragraph|callout","title":"","text":""}',
            '3) 5~8개 블록으로 구성한다. 첫 블록은 type h1으로 문서 제목을 담는다.',
          ].join('\n');
          const userPrompt = `아래 정보로 "${brief.documentType}" 문서 초안을 작성하세요.\n${JSON.stringify(brief)}`;
          try {
            const parsed = await callContentAiJson(systemPrompt, userPrompt);
            const resultPayload = { blocks: Array.isArray(parsed) ? parsed : [] };
            await confirmUsageReservation(reservation.event?.id, resultPayload);
            return sendJson(res, 200, { ...resultPayload, usageEventId: reservation.event?.id });
          } catch (err) {
            await refundUsageReservation(reservation.event?.id);
            return sendJson(res, 502, { error: err instanceof Error ? err.message : 'AI 문서 생성에 실패했습니다.' });
          }
        }
        const docMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
        if (docMatch && req.method === 'GET') {
          const id = decodeURIComponent(docMatch[1]);
          const r = await pgPool.query(`SELECT id, advertiser_id, data FROM document_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!r.rows[0]) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, r.rows[0].advertiser_id)) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          return sendJson(res, 200, { ...(r.rows[0].data || {}), projectId: r.rows[0].id });
        }
        if (docMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
          const id = decodeURIComponent(docMatch[1]);
          const patch = await readJson(req);
          const cur = await pgPool.query(`SELECT advertiser_id, data FROM document_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const current = cur.rows[0]?.data;
          if (!current) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          const updated = normalizeDocumentProject(patch, { ...current, projectId: id });
          // advertiserId를 바꾸는 요청이면 새 광고주도 허용 범위 안인지 확인하고, DB 컬럼도
          // 같이 갱신합니다 - 안 그러면 JSON의 advertiserId와 DB의 advertiser_id가 어긋나서
          // 다음 조회 때 권한 판단이 잘못될 수 있습니다.
          if (updated.advertiserId !== current.advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, updated.advertiserId)) return sendJson(res, 403, { error: '이 광고주로 이동할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, updated.advertiserId]);
            if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
            updated.advertiserName = advRes.rows[0].name;
            await pgPool.query(`UPDATE document_projects SET advertiser_id=$3, data=$4, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, advRes.rows[0].id, JSON.stringify(updated)]);
          } else {
            await pgPool.query(`UPDATE document_projects SET data=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, JSON.stringify(updated)]);
          }
          return sendJson(res, 200, updated);
        }
        if (docMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(docMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id FROM document_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '문서를 찾을 수 없습니다.' });
          await pgPool.query(`DELETE FROM document_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname.startsWith('/api/video-scripts')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        if (req.method === 'GET' && pathname === '/api/video-scripts') {
          const r = payload.advertiserIds !== null
            ? await pgPool.query(`SELECT id, data FROM video_script_projects WHERE tenant_id=$1 AND advertiser_id::text = ANY($2::text[]) ORDER BY updated_at DESC`, [tenantId, payload.advertiserIds])
            : await pgPool.query(`SELECT id, data FROM video_script_projects WHERE tenant_id=$1 ORDER BY updated_at DESC`, [tenantId]);
          return sendJson(res, 200, r.rows.map(row => ({ ...(row.data || {}), projectId: row.id })));
        }
        if (req.method === 'POST' && pathname === '/api/video-scripts') {
          const body = await readJson(req);
          const row = normalizeVideoScriptProject(body);
          row.projectId = makeId('vs');
          if (!row.advertiserId) return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          if (!ctxCanAccessAdvertiser(payload, row.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          row.advertiserName = advRes.rows[0].name;
          await pgPool.query(`INSERT INTO video_script_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)`, [row.projectId, tenantId, advRes.rows[0].id, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        if (req.method === 'POST' && pathname === '/api/video-scripts/generate') {
          if (!aiInsightsConfigured()) return sendJson(res, 400, { error: `AI 영상 대본 생성이 아직 연결되지 않았습니다(${AI_INSIGHTS_PROVIDER === 'openai' ? 'AI_INSIGHTS_API_KEY' : 'ANTHROPIC_API_KEY'} 미설정).`, configured: false });
          const body = await readJson(req);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const idempotencyKey = cleanText(body.idempotencyKey || '', 120) || undefined;
          const reservation = await reserveUsage(tenantId, advertiserId, 'video-script', 'generate', idempotencyKey);
          if (!reservation.reserved) {
            return sendJson(res, 403, { error: reservation.check?.reason || '이번 달 영상 대본 생성 한도를 초과했습니다.', usage: reservation.check });
          }
          // replayed=true: 이미 완료된 시도 → 저장된 결과를 반환하고 AI 재호출하지 않습니다.
          if (reservation.replayed && reservation.event?.result) {
            return sendJson(res, 200, { ...reservation.event.result, replayed: true, usageEventId: reservation.event.id });
          }
          const brief = {
            advertiserName: cleanText(body.advertiserName || '', 120), videoType: cleanText(body.videoType || '', 60), targetSeconds: Number(body.targetSeconds) || 30,
            keyMessage: cleanText(body.keyMessage || '', 300), cta: cleanText(body.cta || '', 60),
          };
          const systemPrompt = [
            '당신은 짧은 영상 광고 대본을 쓰는 카피라이터입니다.',
            '1) 제공된 브리프만 근거로 쓰고, 없는 제품 정보를 지어내지 않는다.',
            '2) 장면은 0초부터 targetSeconds까지 순서대로 이어지게 나누고, 장면 간 시간이 겹치지 않게 한다.',
            '3) 반드시 JSON 배열로만 응답한다. 각 항목 형식: {"startSecond":0,"endSecond":3,"purpose":"hook|problem|solution|benefit|proof|cta|other","narration":"","caption":"","visual":""}',
            '4) 4~6개 장면으로 나눈다. 마지막 장면의 purpose는 반드시 "cta"이고 narration에 제공된 cta 문구를 반영한다.',
          ].join('\n');
          const userPrompt = `아래 브리프로 영상 대본 장면을 작성하세요.\n${JSON.stringify(brief)}`;
          try {
            const parsed = await callContentAiJson(systemPrompt, userPrompt);
            const resultPayload = { scenes: Array.isArray(parsed) ? parsed : [] };
            await confirmUsageReservation(reservation.event?.id, resultPayload);
            return sendJson(res, 200, { ...resultPayload, usageEventId: reservation.event?.id });
          } catch (err) {
            await refundUsageReservation(reservation.event?.id);
            return sendJson(res, 502, { error: err instanceof Error ? err.message : 'AI 영상 대본 생성에 실패했습니다.' });
          }
        }
        const vsMatch = pathname.match(/^\/api\/video-scripts\/([^/]+)$/);
        if (vsMatch && req.method === 'GET') {
          const id = decodeURIComponent(vsMatch[1]);
          const r = await pgPool.query(`SELECT id, advertiser_id, data FROM video_script_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!r.rows[0]) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, r.rows[0].advertiser_id)) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          return sendJson(res, 200, { ...(r.rows[0].data || {}), projectId: r.rows[0].id });
        }
        if (vsMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
          const id = decodeURIComponent(vsMatch[1]);
          const patch = await readJson(req);
          const cur = await pgPool.query(`SELECT advertiser_id, data FROM video_script_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const current = cur.rows[0]?.data;
          if (!current) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          const updated = normalizeVideoScriptProject(patch, { ...current, projectId: id });
          if (updated.advertiserId !== current.advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, updated.advertiserId)) return sendJson(res, 403, { error: '이 광고주로 이동할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, updated.advertiserId]);
            if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
            updated.advertiserName = advRes.rows[0].name;
            await pgPool.query(`UPDATE video_script_projects SET advertiser_id=$3, data=$4, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, advRes.rows[0].id, JSON.stringify(updated)]);
          } else {
            await pgPool.query(`UPDATE video_script_projects SET data=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, JSON.stringify(updated)]);
          }
          return sendJson(res, 200, updated);
        }
        if (vsMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(vsMatch[1]);
          const cur = await pgPool.query(`SELECT advertiser_id FROM video_script_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!cur.rows[0]) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '영상 대본을 찾을 수 없습니다.' });
          await pgPool.query(`DELETE FROM video_script_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname.startsWith('/api/assets')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        if (req.method === 'GET' && pathname === '/api/assets') {
          const q = new URL(req.url, 'http://x').searchParams;
          const assetType = cleanText(q.get('type') || '', 20);
          const clauses = ['tenant_id = $1']; const params = [tenantId];
          if (assetType) { params.push(assetType); clauses.push(`asset_type = $${params.length}`); }
          // 광고주 계정은 본인 광고주 자산만 조회합니다.
          if (payload.advertiserIds !== null) {
            params.push(payload.advertiserIds);
            clauses.push(`advertiser_id::text = ANY($${params.length}::text[])`);
          }
          const advFilter = cleanText(q.get('advertiserId') || '', 120);
          if (advFilter) { params.push(advFilter); clauses.push(`(advertiser_id::text = $${params.length} OR advertiser_id IS NULL)`); }
          const r = await pgPool.query(`SELECT ca.id, ca.advertiser_id::text as "advertiserId", adv.name as "advertiserName", ca.asset_type as "assetType", ca.name, ca.url, ca.tags, ca.memo, ca.content, ca.created_at as "createdAt" FROM content_assets ca LEFT JOIN advertisers adv ON adv.id = ca.advertiser_id WHERE ${clauses.map(c => c.replace(/\b(tenant_id|asset_type|advertiser_id)\b/g, 'ca.$1')).join(' AND ')} ORDER BY ca.created_at DESC`, params);
          return sendJson(res, 200, r.rows.map(a => a.assetType === 'image' && a.url ? { ...a, url: normalizeImageUrl(a.url) } : a));
        }

        // ── 자산 파일 업로드: 이미지(리사이즈 후 저장) · 문서(텍스트 추출) ──
        if (req.method === 'POST' && pathname === '/api/assets/upload') {
          let parsed;
          try { parsed = await readMultipart(req, 30 * 1024 * 1024); }
          catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
          const { fields, file } = parsed;
          const assetType = cleanText(fields.assetType, 20);
          if (!file || !file.data.length) return sendJson(res, 400, { error: '파일이 없습니다.' });
          if (assetType !== 'image' && assetType !== 'document') return sendJson(res, 400, { error: '이미지·문서만 파일로 올릴 수 있습니다. 영상은 URL로 등록해 주세요.' });
          let advertiserUuid = null, advertiserName = null;
          if (fields.advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, fields.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, fields.advertiserId]);
            if (advRes.rows[0]) { advertiserUuid = advRes.rows[0].id; advertiserName = advRes.rows[0].name; }
          } else if (payload.advertiserIds !== null) {
            return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          }
          const id = makeId('asset');
          const name = cleanText(fields.name || file.name.replace(/\.[^.]+$/, '') || '자산', 200);
          const tags = String(fields.tags || '').split(',').map(t => cleanText(t, 60)).filter(Boolean);
          const memo = cleanText(fields.memo || '', 1000) || null;
          let url = null, content = null;
          try {
            if (assetType === 'image') url = await storeUploadedImage(req, tenantId, id, file);
            else content = cleanText(extractDocumentText(file), 50000);
          } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
          if (assetType === 'document' && !content) return sendJson(res, 400, { error: '문서에서 읽을 수 있는 내용이 없습니다.' });
          await pgPool.query(`INSERT INTO content_assets (id, tenant_id, advertiser_id, asset_type, name, url, tags, memo, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, tenantId, advertiserUuid, assetType, name, url, tags, memo, content]);
          return sendJson(res, 201, { id, advertiserId: advertiserUuid, advertiserName, assetType, name, url, tags, memo, content, createdAt: new Date().toISOString() });
        }

        // ── 문서 자산 요약: 블로그 참고자료(최대 1,000자)에 맞게 줄입니다 ──
        const summaryMatch = pathname.match(/^\/api\/assets\/([^/]+)\/summary$/);
        if (summaryMatch && req.method === 'POST') {
          const id = decodeURIComponent(summaryMatch[1]);
          const body = await readJson(req);
          const maxChars = Math.max(100, Math.min(1000, Number(body.maxChars) || 1000));
          const cur = await pgPool.query(`SELECT advertiser_id::text as "advertiserId", name, content, memo FROM content_assets WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const row = cur.rows[0];
          if (!row) return sendJson(res, 404, { error: '자산을 찾을 수 없습니다.' });
          if (row.advertiserId ? !ctxCanAccessAdvertiser(payload, row.advertiserId) : payload.advertiserIds !== null) return sendJson(res, 403, { error: '이 자산에 접근할 권한이 없습니다.' });
          const source = String(row.content || row.memo || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
          if (!source) return sendJson(res, 400, { error: '이 문서에는 본문이 없습니다.' });
          if (source.length <= maxChars) return sendJson(res, 200, { text: source, summarized: false });
          if (aiInsightsConfigured()) {
            try {
              const out = await callAiInsights(
                '당신은 블로그 원고 작성을 돕는 편집자입니다. 주어진 광고주 자료에서 블로그 글에 반영해야 할 사실(서비스·가격·위치·연락처·특장점·주의사항 등)만 한국어로 간결하게 요약합니다. 없는 내용을 지어내지 말고, 머리말 없이 요약 본문만 출력하세요.',
                `아래 자료를 공백 포함 ${maxChars - 50}자 이내로 핵심만 요약하세요.\n\n[자료명] ${row.name}\n[본문]\n${source.slice(0, 30000)}`);
              const text = String(out || '').trim().slice(0, maxChars);
              if (text) return sendJson(res, 200, { text, summarized: true, by: 'ai' });
            } catch (e) { console.warn('[자산 요약] AI 요약 실패, 앞부분으로 대체:', e?.message); }
          }
          // AI가 없거나 실패하면 문장 단위로 앞부분을 잘라 씁니다.
          let text = '';
          for (const sentence of source.split(/(?<=[.!?。]|다\.)\s+|\n+/)) {
            if ((text + (text ? ' ' : '') + sentence).length > maxChars - 1) break;
            text += (text ? ' ' : '') + sentence;
          }
          if (!text) text = source.slice(0, maxChars - 1);
          return sendJson(res, 200, { text: text + '…', summarized: true, by: 'truncate' });
        }
        if (req.method === 'POST' && pathname === '/api/assets') {
          const body = await readJson(req);
          const name = cleanText(body.name, 200); const assetType = cleanText(body.assetType, 20);
          if (!name || !assetType) return sendJson(res, 400, { error: '이름과 유형을 입력하세요.' });
          const id = makeId('asset');
          const tags = Array.isArray(body.tags) ? body.tags.map(x => cleanText(x, 60)).filter(Boolean) : [];
          let advertiserUuid = null, advertiserName = null;
          if (body.advertiserId) {
            // 광고주 계정은 본인 광고주에게만 자산을 추가할 수 있습니다.
            if (!ctxCanAccessAdvertiser(payload, body.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id, name FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, body.advertiserId]);
            if (advRes.rows[0]) { advertiserUuid = advRes.rows[0].id; advertiserName = advRes.rows[0].name; }
          }
          let url = cleanText(body.url || '', 1000) || null;
          if (url && isGoogleDriveFolder(url)) return sendJson(res, 400, { error: '구글 드라이브 폴더 링크는 쓸 수 없습니다. 파일을 하나씩 열어 "링크 복사"한 주소를 넣어 주세요.' });
          if (url && assetType === 'image') url = normalizeImageUrl(url);
          let content = assetType === 'document' ? (cleanText(body.content || '', 50000) || null) : null;
          let warning;
          if (assetType === 'document' && !content && url && googleDriveFileId(url)) {
            // 구글 문서·드라이브 텍스트 파일이면 본문을 읽어 와 참고자료로 쓸 수 있게 저장합니다.
            content = cleanText(await fetchGoogleDocText(url) || '', 50000) || null;
            if (!content) warning = '링크는 저장했지만 본문을 읽지 못했습니다. 공유를 "링크가 있는 모든 사용자"로 바꾸거나, 내용을 본문 칸에 붙여 넣어 주세요(구글 문서·TXT만 자동으로 읽습니다).';
          }
          await pgPool.query(`INSERT INTO content_assets (id, tenant_id, advertiser_id, asset_type, name, url, tags, memo, content) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, tenantId, advertiserUuid, assetType, name, url, tags, cleanText(body.memo || '', 1000) || null, content]);
          return sendJson(res, 201, { id, advertiserId: advertiserUuid, advertiserName, assetType, name, url, tags, memo: body.memo || null, content, warning, createdAt: new Date().toISOString() });
        }
        const assetMatch = pathname.match(/^\/api\/assets\/([^/]+)$/);
        if (assetMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(assetMatch[1]);
          // 삭제 전 해당 자산이 접근 가능한 광고주 소속인지 확인합니다.
          const assetCheck = await pgPool.query(`SELECT advertiser_id::text as "advertiserId" FROM content_assets WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!assetCheck.rows[0]) return sendJson(res, 404, { error: '자산을 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, assetCheck.rows[0].advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          await pgPool.query(`DELETE FROM content_assets WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          await pgPool.query('DELETE FROM blog_asset_files WHERE id=$1 AND tenant_id=$2', [id, String(tenantId)]).catch(() => {});
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname.startsWith('/api/reference')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        // 실시간 검색 - 저장하지 않고 결과만 보여줍니다.
        if (req.method === 'POST' && pathname === '/api/references/search') {
          const body = await readJson(req);
          const platform = cleanText(body.platform || 'meta', 20);
          if (platform === 'threads') {
            return sendJson(res, 200, { status: 'error', error: 'Threads는 Meta 공식 keyword_search API가 존재하지만, HOWTOM 커넥터가 아직 준비되지 않았습니다(연동 필요). 플랫폼 자체가 불가능한 것은 아닙니다.' });
          }
          if (platform === 'tiktok') {
            return sendJson(res, 200, { status: 'error', error: 'TikTok Commercial Content API는 현재 EU 지역 데이터만 제공하고 연구자 승인제로 운영되어, 한국 상업 광고주 대상인 HOWTOM에서 바로 사용하기 어렵습니다(연동 필요, 자격·지역 요건 재확인 필요).' });
          }
          try {
            const results = platform === 'youtube'
              ? await searchYoutubeVideos({ keyword: cleanText(body.keyword || '', 200), channelId: cleanText(body.channelId || '', 100) || undefined })
              : platform === 'instagram' && body.mode === 'account'
              ? await searchInstagramAccount({ username: cleanText(body.keyword || '', 120) })
              : platform === 'instagram'
              ? await searchInstagramHashtag({ hashtag: cleanText(body.keyword || '', 100), igBusinessAccountId: cleanText(body.igBusinessAccountId || '', 60) })
              : await searchMetaAdLibrary({ keyword: cleanText(body.keyword || '', 200), pageIds: Array.isArray(body.pageIds) ? body.pageIds : undefined, country: cleanText(body.country || 'KR', 5) });
            return sendJson(res, 200, { status: 'ok', results });
          } catch (error) {
            return sendJson(res, 200, { status: 'error', error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (req.method === 'GET' && pathname === '/api/references/connector-status') {
          return sendJson(res, 200, { meta: adLibraryConfigured(), youtube: youtubeConfigured(), instagram: instagramConfigured(), tiktok: false, threads: false });
        }
        if (req.method === 'GET' && pathname === '/api/references/worker-status') {
          return sendJson(res, 200, { enabled: adLibraryConfigured(), hoursKst: REFERENCE_WORKER_HOURS_KST, lastRunAt: referenceWorkerStatus.lastRunAt, lastResult: referenceWorkerStatus.lastResult });
        }
        if (req.method === 'POST' && pathname === '/api/references/worker-run-now') {
          // Worker 수동 실행은 Tenant 전체 데이터에 영향을 주므로 관리자 전용입니다.
          const isAdmin = payload.type === 'owner' ||
            (payload.type === 'staff' && Array.isArray(payload.permissionKeys) && payload.permissionKeys.includes('settings.manage'));
          if (!isAdmin) return sendJson(res, 403, { error: '레퍼런스 수집 실행은 관리자 전용입니다.' });
          runReferenceWorkerCycle().catch(error => console.error('[레퍼런스 수집 Worker] 수동 실행 오류:', error?.message || error));
          return sendJson(res, 200, { ok: true, message: '수집을 시작했습니다. 완료까지 몇 분 정도 걸릴 수 있습니다.' });
        }

        // 저장된 레퍼런스 목록/저장/삭제
        if (req.method === 'GET' && pathname === '/api/references') {
          const q = new URL(req.url, 'http://x').searchParams;
          const advertiserId = cleanText(q.get('advertiserId') || '', 120);
          const clauses = ['r.tenant_id = $1']; const params = [tenantId];
          if (advertiserId) {
            // 요청한 광고주에 접근 가능한지 확인합니다.
            if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            params.push(advertiserId); clauses.push(`r.advertiser_id::text = $${params.length}`);
          } else if (payload.advertiserIds !== null) {
            // advertiserId 미지정 시 광고주 계정은 본인 광고주만 조회합니다.
            params.push(payload.advertiserIds);
            clauses.push(`r.advertiser_id::text = ANY($${params.length}::text[])`);
          }
          const r = await pgPool.query(
            `SELECT r.id, r.advertiser_id::text as "advertiserId", a.name as "advertiserName", r.platform, r.external_id as "externalId",
                    r.page_name as "pageName", r.is_competitor as "isCompetitor", r.body, r.headline, r.description, r.cta,
                    r.landing_url as "landingUrl", r.thumbnail_url as "thumbnailUrl", r.ad_snapshot_url as "adSnapshotUrl",
                    r.start_date as "startDate", r.is_active as "isActive", r.flight_days as "flightDays", r.view_count as "viewCount", r.like_count as "likeCount", r.ai_analysis as "aiAnalysis", r.tags, r.memo,
                    r.created_at as "createdAt",
                    COALESCE(json_agg(json_build_object('boardId', bi.board_id, 'boardName', b.name)) FILTER (WHERE bi.board_id IS NOT NULL), '[]') as boards
             FROM content_references r
             LEFT JOIN advertisers a ON a.id = r.advertiser_id
             LEFT JOIN reference_board_items bi ON bi.reference_id = r.id
             LEFT JOIN reference_boards b ON b.id = bi.board_id
             WHERE ${clauses.join(' AND ')} GROUP BY r.id, a.name ORDER BY r.created_at DESC`, params);
          return sendJson(res, 200, r.rows);
        }
        if (req.method === 'POST' && pathname === '/api/references') {
          const body = await readJson(req);
          const id = makeId('ref');
          let advertiserUuid = null;
          if (body.advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, body.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, body.advertiserId]);
            advertiserUuid = advRes.rows[0]?.id || null;
          }
          const flightDays = Number.isFinite(body.flightDays) ? body.flightDays : null;
          const viewCount = Number.isFinite(body.viewCount) ? body.viewCount : null;
          const likeCount = Number.isFinite(body.likeCount) ? body.likeCount : null;
          await pgPool.query(
            `INSERT INTO content_references (id, tenant_id, advertiser_id, platform, external_id, page_name, is_competitor, body, headline, description, cta, landing_url, thumbnail_url, media_type, ad_snapshot_url, country, start_date, is_active, flight_days, view_count, like_count, tags, memo)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
            [id, tenantId, advertiserUuid, cleanText(body.platform || 'meta', 20), cleanText(body.externalId || '', 120) || null,
             cleanText(body.pageName || '', 200), Boolean(body.isCompetitor), cleanText(body.body || '', 4000), cleanText(body.headline || '', 300),
             cleanText(body.description || '', 1000), cleanText(body.cta || '', 100), cleanText(body.landingUrl || '', 1000) || null,
             cleanText(body.thumbnailUrl || '', 1000) || null, cleanText(body.mediaType || '', 30), cleanText(body.adSnapshotUrl || '', 1000) || null,
             cleanText(body.country || 'KR', 5), body.startDate || null, body.isActive === undefined ? null : Boolean(body.isActive), flightDays,
             viewCount, likeCount, Array.isArray(body.tags) ? body.tags.map(x => cleanText(x, 60)).filter(Boolean) : [], cleanText(body.memo || '', 1000) || null]
          );
          return sendJson(res, 201, { id });
        }
        // Meta 광고 라이브러리에서 찾은 광고를 링크로 저장합니다(API 없이 사람이 붙여 넣는 방식).
        if (req.method === 'POST' && pathname === '/api/references/meta-link') {
          const body = await readJson(req);
          const ad = parseAdLibraryLink(body.link);
          if (ad.error) return sendJson(res, 400, { error: ad.error });
          const pageName = cleanText(body.pageName || '', 200);
          if (!pageName) return sendJson(res, 400, { error: '페이지(브랜드) 이름을 입력하세요.' });
          const startDate = cleanText(body.startDate || '', 10);
          const flight = flightDaysFrom(startDate);
          if (flight.error) return sendJson(res, 400, { error: flight.error });
          const isActive = Boolean(body.isActive);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          let advertiserUuid = null;
          if (advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, advertiserId]);
            advertiserUuid = advRes.rows[0]?.id || null;
          }
          // 광고주를 정하지 않은 공용 레퍼런스는 전체 광고주를 보는 직원만 만들 수 있습니다.
          if (!advertiserUuid && payload.advertiserIds !== null) return sendJson(res, 400, { error: '광고주를 먼저 선택하세요.' });
          const dup = await pgPool.query(
            `SELECT 1 FROM content_references WHERE tenant_id=$1 AND platform='meta' AND external_id=$2 AND advertiser_id IS NOT DISTINCT FROM $3::uuid`,
            [tenantId, ad.id, advertiserUuid]);
          if (dup.rows[0]) return sendJson(res, 409, { error: '이미 저장한 광고입니다.' });
          const id = makeId('ref');
          await pgPool.query(
            `INSERT INTO content_references (id, tenant_id, advertiser_id, platform, external_id, page_name, is_competitor, body, headline, ad_snapshot_url, country, start_date, is_active, flight_days)
             VALUES ($1,$2,$3,'meta',$4,$5,$6,$7,$8,$9,'KR',$10,$11,$12)`,
            [id, tenantId, advertiserUuid, ad.id, pageName, Boolean(body.isCompetitor), cleanText(body.body || '', 4000), cleanText(body.headline || '', 300),
             ad.url, startDate || null, isActive, isActive ? flight.flightDays : null]);
          return sendJson(res, 201, { id });
        }
        const refMatch = pathname.match(/^\/api\/references\/([^/]+)$/);
        if (refMatch && req.method === 'PATCH') {
          const id = decodeURIComponent(refMatch[1]);
          const refRow = await pgPool.query(`SELECT advertiser_id::text AS advertiser_id FROM content_references WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!refRow.rows[0]) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (refRow.rows[0].advertiser_id && !ctxCanAccessAdvertiser(payload, refRow.rows[0].advertiser_id)) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (!refRow.rows[0].advertiser_id && payload.advertiserIds !== null) return sendJson(res, 403, { error: '공용 레퍼런스는 수정 권한이 없습니다.' });
          const body = await readJson(req);
          const sets = []; const params = [tenantId, id];
          if (body.memo !== undefined) { params.push(cleanText(body.memo, 1000)); sets.push(`memo=$${params.length}`); }
          if (body.tags !== undefined) { params.push(Array.isArray(body.tags) ? body.tags.map(x => cleanText(x, 60)).filter(Boolean) : []); sets.push(`tags=$${params.length}`); }
          if (!sets.length) return sendJson(res, 400, { error: '수정할 내용이 없습니다.' });
          await pgPool.query(`UPDATE content_references SET ${sets.join(', ')}, updated_at=now() WHERE tenant_id=$1 AND id=$2`, params);
          return sendJson(res, 200, { ok: true });
        }
        if (refMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(refMatch[1]);
          const refRow = await pgPool.query(`SELECT advertiser_id::text AS advertiser_id FROM content_references WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!refRow.rows[0]) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (refRow.rows[0].advertiser_id && !ctxCanAccessAdvertiser(payload, refRow.rows[0].advertiser_id)) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (!refRow.rows[0].advertiser_id && payload.advertiserIds !== null) return sendJson(res, 403, { error: '공용 레퍼런스는 삭제 권한이 없습니다.' });
          await pgPool.query(`DELETE FROM content_references WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }

        // AI 분석: 저장된 레퍼런스 하나를 AI로 분석해서 후킹 유형·핵심 소구점·개선 제안을 뽑아줍니다.
        const refAnalyzeMatch = pathname.match(/^\/api\/references\/([^/]+)\/analyze$/);
        if (refAnalyzeMatch && req.method === 'POST') {
          if (!aiConfigured()) return sendJson(res, 400, { error: 'AI가 연결되지 않았습니다. 관리자가 AI_PROVIDER/AI_API_KEY를 설정해야 합니다.' });
          const id = decodeURIComponent(refAnalyzeMatch[1]);
          const cur = await pgPool.query(`SELECT *, advertiser_id::text AS advertiser_id_str FROM content_references WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const ref = cur.rows[0];
          if (!ref) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (ref.advertiser_id_str && !ctxCanAccessAdvertiser(payload, ref.advertiser_id_str)) return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          if (!ref.advertiser_id_str && payload.advertiserIds !== null) return sendJson(res, 403, { error: '공용 레퍼런스는 분석 권한이 없습니다.' });
          const contentText = [ref.headline, ref.body, ref.description].filter(Boolean).join('\n');
          if (!contentText.trim()) return sendJson(res, 400, { error: '분석할 텍스트(제목·본문)가 없는 레퍼런스입니다.' });
          const system = `당신은 광고·콘텐츠 카피를 분석하는 전문가입니다. 주어진 광고/콘텐츠 문구를 분석해서 반드시 아래 JSON 형식으로만 응답하세요. 그 외 설명이나 코드블록 표시는 절대 포함하지 마세요.\n{"hookType": "이 콘텐츠가 쓰는 후킹 방식 한 단어(예: 가격 소구, 후기형, 문제제기형, 희소성, 숫자 제시 등)", "keyMessage": "핵심 소구점 한 문장", "ctaAssessment": "CTA(행동유도) 문구에 대한 짧은 평가", "suggestions": ["우리 광고에 참고할 만한 개선 아이디어 1", "개선 아이디어 2", "개선 아이디어 3"]}`;
          const user = `플랫폼: ${ref.platform}\n제목: ${ref.headline || '(없음)'}\n본문: ${ref.body || '(없음)'}\n설명: ${ref.description || '(없음)'}\nCTA: ${ref.cta || '(없음)'}`;
          try {
            const raw = await callAI({ system, user, maxTokens: 800 });
            const parsed = parseAiJsonResponse(raw);
            const analysis = {
              hookType: cleanText(String(parsed.hookType || ''), 100),
              keyMessage: cleanText(String(parsed.keyMessage || ''), 300),
              ctaAssessment: cleanText(String(parsed.ctaAssessment || ''), 300),
              suggestions: (Array.isArray(parsed.suggestions) ? parsed.suggestions : []).slice(0, 5).map(s => cleanText(String(s), 200)),
            };
            await pgPool.query(`UPDATE content_references SET ai_analysis=$3, ai_analyzed_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, JSON.stringify(analysis)]);
            return sendJson(res, 200, { analysis, analyzedAt: new Date().toISOString() });
          } catch (error) {
            return sendJson(res, 502, { error: error instanceof Error ? `AI 분석에 실패했습니다: ${error.message}` : 'AI 분석에 실패했습니다.' });
          }
        }

        // 레퍼런스 보드 CRUD
        if (req.method === 'GET' && pathname === '/api/reference-boards') {
          const bClauses = ['b.tenant_id=$1']; const bParams = [tenantId];
          if (payload.advertiserIds !== null) { bParams.push(payload.advertiserIds); bClauses.push(`b.advertiser_id::text = ANY($${bParams.length}::text[])`); }
          const r = await pgPool.query(
            `SELECT b.id, b.advertiser_id::text as "advertiserId", b.name, b.created_at as "createdAt", COUNT(bi.reference_id)::int as "itemCount"
             FROM reference_boards b LEFT JOIN reference_board_items bi ON bi.board_id = b.id
             WHERE ${bClauses.join(' AND ')} GROUP BY b.id ORDER BY b.created_at DESC`, bParams);
          return sendJson(res, 200, r.rows);
        }
        if (req.method === 'POST' && pathname === '/api/reference-boards') {
          const body = await readJson(req);
          const name = cleanText(body.name, 120);
          if (!name) return sendJson(res, 400, { error: '보드 이름을 입력하세요.' });
          const id = makeId('board');
          let advertiserUuid = null;
          if (body.advertiserId) { if (!ctxCanAccessAdvertiser(payload, body.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' }); const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, body.advertiserId]); advertiserUuid = advRes.rows[0]?.id || null; }
          await pgPool.query(`INSERT INTO reference_boards (id, tenant_id, advertiser_id, name) VALUES ($1,$2,$3,$4)`, [id, tenantId, advertiserUuid, name]);
          return sendJson(res, 201, { id, name });
        }
        const boardMatch = pathname.match(/^\/api\/reference-boards\/([^/]+)$/);
        if (boardMatch && req.method === 'PATCH') {
          const id = decodeURIComponent(boardMatch[1]);
          const bpatch = await pgPool.query(`SELECT advertiser_id::text AS "aid" FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!bpatch.rows[0]) return sendJson(res, 404, { error: '보드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, bpatch.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const body = await readJson(req);
          const name = cleanText(body.name, 120);
          if (!name) return sendJson(res, 400, { error: '보드 이름을 입력하세요.' });
          await pgPool.query(`UPDATE reference_boards SET name=$3 WHERE tenant_id=$1 AND id=$2`, [tenantId, id, name]);
          return sendJson(res, 200, { ok: true });
        }
        if (boardMatch && req.method === 'DELETE') {
          const bid = decodeURIComponent(boardMatch[1]);
          const bcheck = await pgPool.query(`SELECT advertiser_id::text as "aid" FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, bid]);
          if (!bcheck.rows[0]) return sendJson(res, 404, { error: '보드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, bcheck.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          await pgPool.query(`DELETE FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, bid]);
          return sendJson(res, 200, { ok: true });
        }
        const boardDetailMatch = pathname.match(/^\/api\/reference-boards\/([^/]+)\/items$/);
        if (boardDetailMatch && req.method === 'GET') {
          const boardId = decodeURIComponent(boardDetailMatch[1]);
          const bget = await pgPool.query(`SELECT advertiser_id::text AS "aid" FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, boardId]);
          if (!bget.rows[0]) return sendJson(res, 404, { error: '보드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, bget.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const r = await pgPool.query(
            `SELECT r.id, r.advertiser_id::text as "advertiserId", a.name as "advertiserName", r.platform, r.external_id as "externalId",
                    r.page_name as "pageName", r.is_competitor as "isCompetitor", r.body, r.headline, r.description, r.cta,
                    r.landing_url as "landingUrl", r.thumbnail_url as "thumbnailUrl", r.ad_snapshot_url as "adSnapshotUrl",
                    r.start_date as "startDate", r.is_active as "isActive", r.flight_days as "flightDays", r.view_count as "viewCount", r.like_count as "likeCount", r.ai_analysis as "aiAnalysis", r.tags, r.memo, r.created_at as "createdAt"
             FROM reference_board_items bi
             JOIN content_references r ON r.id = bi.reference_id
             LEFT JOIN advertisers a ON a.id = r.advertiser_id
             WHERE bi.board_id=$1 AND r.tenant_id=$2 ORDER BY bi.added_at DESC`,
            [boardId, tenantId]
          );
          return sendJson(res, 200, r.rows.map(row => ({ ...row, boards: [] })));
        }
        const boardItemMatch = pathname.match(/^\/api\/reference-boards\/([^/]+)\/items$/);
        if (boardItemMatch && req.method === 'POST') {
          const boardId = decodeURIComponent(boardItemMatch[1]);
          const bpost = await pgPool.query(`SELECT advertiser_id::text AS "aid" FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, boardId]);
          if (!bpost.rows[0]) return sendJson(res, 404, { error: '보드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, bpost.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const body = await readJson(req);
          const referenceId = cleanText(body.referenceId || '', 120);
          if (!referenceId) return sendJson(res, 400, { error: 'referenceId가 필요합니다.' });
          // BOLA P0: reference가 현재 tenant에 속하는지, board와 같은 advertiser인지 검증합니다.
          // 광고주 A 보드에 광고주 B의 reference를 직접 삽입하는 cross-advertiser 접근을 차단합니다.
          const refCheck = await pgPool.query(
            `SELECT advertiser_id::text AS "aid", tenant_id FROM content_references WHERE id=$1`,
            [referenceId]
          );
          if (!refCheck.rows[0] || refCheck.rows[0].tenant_id !== tenantId) {
            return sendJson(res, 404, { error: '레퍼런스를 찾을 수 없습니다.' });
          }
          if (!ctxCanAccessAdvertiser(payload, refCheck.rows[0].aid)) {
            return sendJson(res, 403, { error: '이 레퍼런스에 접근할 권한이 없습니다.' });
          }
          // board와 reference의 advertiser가 다르면 거부합니다.
          if (bpost.rows[0].aid && refCheck.rows[0].aid && bpost.rows[0].aid !== refCheck.rows[0].aid) {
            return sendJson(res, 400, { error: '보드와 레퍼런스의 광고주가 일치하지 않습니다.' });
          }
          await pgPool.query(`INSERT INTO reference_board_items (board_id, reference_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [boardId, referenceId]);
          return sendJson(res, 200, { ok: true });
        }
        const boardItemRemoveMatch = pathname.match(/^\/api\/reference-boards\/([^/]+)\/items\/([^/]+)$/);
        if (boardItemRemoveMatch && req.method === 'DELETE') {
          const boardId = decodeURIComponent(boardItemRemoveMatch[1]);
          const brem = await pgPool.query(`SELECT advertiser_id::text AS "aid" FROM reference_boards WHERE tenant_id=$1 AND id=$2`, [tenantId, boardId]);
          if (!brem.rows[0]) return sendJson(res, 404, { error: '보드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, brem.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          await pgPool.query(`DELETE FROM reference_board_items WHERE board_id=$1 AND reference_id=$2`, [boardId, decodeURIComponent(boardItemRemoveMatch[2])]);
          return sendJson(res, 200, { ok: true });
        }

        // 경쟁 브랜드 CRUD
        if (req.method === 'GET' && pathname === '/api/reference-competitors') {
          const q = new URL(req.url, 'http://x').searchParams;
          const advertiserId = cleanText(q.get('advertiserId') || '', 120);
          const clauses = ['tenant_id=$1']; const params = [tenantId];
          if (advertiserId) {
            if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            params.push(advertiserId); clauses.push(`advertiser_id::text=$${params.length}`);
          } else if (payload.advertiserIds !== null) {
            params.push(payload.advertiserIds); clauses.push(`advertiser_id::text = ANY($${params.length}::text[])`);
          }
          const r = await pgPool.query(`SELECT id, advertiser_id::text as "advertiserId", brand_name as "brandName", page_name as "pageName", created_at as "createdAt" FROM reference_competitors WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`, params);
          return sendJson(res, 200, r.rows);
        }
        if (req.method === 'POST' && pathname === '/api/reference-competitors') {
          const body = await readJson(req);
          const brandName = cleanText(body.brandName, 120);
          if (!brandName || !body.advertiserId) return sendJson(res, 400, { error: '광고주와 경쟁 브랜드명을 입력하세요.' });
          if (!ctxCanAccessAdvertiser(payload, body.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, body.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          const id = makeId('competitor');
          await pgPool.query(`INSERT INTO reference_competitors (id, tenant_id, advertiser_id, brand_name, page_name) VALUES ($1,$2,$3,$4,$5)`, [id, tenantId, advRes.rows[0].id, brandName, cleanText(body.pageName || '', 200) || null]);
          return sendJson(res, 201, { id, brandName });
        }
        const competitorMatch = pathname.match(/^\/api\/reference-competitors\/([^/]+)$/);
        if (competitorMatch && req.method === 'DELETE') {
          const cid = decodeURIComponent(competitorMatch[1]);
          const ccheck = await pgPool.query(`SELECT advertiser_id::text AS "aid" FROM reference_competitors WHERE tenant_id=$1 AND id=$2`, [tenantId, cid]);
          if (!ccheck.rows[0]) return sendJson(res, 404, { error: '경쟁 브랜드를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, ccheck.rows[0].aid)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          await pgPool.query(`DELETE FROM reference_competitors WHERE tenant_id=$1 AND id=$2`, [tenantId, cid]);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (pathname.startsWith('/api/blog/')) {
        if (!requireDb(res)) return;
        const tenantId = await getCurrentTenantId();
        if (!tenantId) return sendJson(res, 409, { error: 'HOWTOM tenant를 찾을 수 없습니다.' });

        // ── 업종 목록 동적 조회 (오토포스트 Pro API 위임) ────────────────────
        if (req.method === 'GET' && pathname === '/api/blog/industries') {
          try {
            const now = Date.now();
            if (!global._industriesCache || now - global._industriesCache.ts > 3600_000) {
              const resp = await fetch(`${AUTOPOST_PRO_BASE_URL}/v1/industries`, {
                headers: { Authorization: `Bearer ${AUTOPOST_PRO_API_KEY}`, 'Content-Type': 'application/json' },
              });
              if (!resp.ok) throw new Error(`industries ${resp.status}`);
              global._industriesCache = { ts: now, data: await resp.json() };
            }
            return sendJson(res, 200, global._industriesCache.data);
          } catch {
            // API 실패 시 fallback
            return sendJson(res, 200, { industries: [
              { code: 'medical',    label: '병원·의료기관',       org_label: '병원명' },
              { code: 'vet',        label: '동물병원·수의료기관', org_label: '병원명' },
              { code: 'tax',        label: '세무사·세무법인',      org_label: '업체명' },
              { code: 'academy',    label: '학원·교습소',          org_label: '학원명' },
              { code: 'moving',     label: '이삿짐센터·이사업체',  org_label: '업체명' },
              { code: 'restaurant', label: '식당·요식업',          org_label: '상호'   },
              { code: 'shop',       label: '온라인 쇼핑몰',        org_label: '상호'   },
              { code: 'rental',     label: '렌터카·자동차대여',    org_label: '상호'   },
            ]});
          }
        }

        // ── 매일 자동 글: 설정·실행·준비된 글 ───────────────────────────────
        if (pathname.startsWith('/api/blog/daily/')) {
          const advNames = async (ids) => {
            if (!ids.length) return new Map();
            const r = await pgPool.query('SELECT id::text AS id, name, industry, business_reg_no, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text = ANY($2::text[])', [tenantId, ids]);
            return new Map(r.rows.map(a => [a.id, a]));
          };
          if (req.method === 'GET' && pathname === '/api/blog/daily/plans') {
            const r = payload.advertiserIds !== null
              ? await pgPool.query(`SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_daily_plans WHERE tenant_id=$1 AND advertiser_id::text = ANY($2::text[]) ORDER BY created_at`, [tenantId, payload.advertiserIds])
              : await pgPool.query(`SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_daily_plans WHERE tenant_id=$1 ORDER BY created_at`, [tenantId]);
            const advs = await advNames(r.rows.map(x => x.advertiser_id));
            const items = [];
            for (const row of r.rows) items.push(await dailyPlanView(tenantId, row, advs.get(row.advertiser_id)));
            return sendJson(res, 200, { items, generationConfigured: blogGenerationConfigured(), hours: { min: DAILY_HOUR_MIN, max: DAILY_HOUR_MAX }, maxPerDay: DAILY_MAX_PER_DAY });
          }
          const planMatch = pathname.match(/^\/api\/blog\/daily\/plans\/([^/]+)(\/run)?$/);
          if (planMatch) {
            const advertiserId = decodeURIComponent(planMatch[1]);
            if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const advRes = await pgPool.query('SELECT id, name, industry, business_reg_no, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text=$2', [tenantId, advertiserId]);
            const advertiser = advRes.rows[0];
            if (!advertiser) return sendJson(res, 404, { error: '광고주를 찾을 수 없습니다.' });
            const cur = await pgPool.query('SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_daily_plans WHERE tenant_id=$1 AND advertiser_id=$2', [tenantId, advertiser.id]);
            const curRow = cur.rows[0];
            if (req.method === 'DELETE' && !planMatch[2]) {
              // 설정만 지웁니다. 이미 만든 글은 블로그 목록에 그대로 남습니다.
              await pgPool.query('DELETE FROM blog_daily_plans WHERE tenant_id=$1 AND advertiser_id=$2', [tenantId, advertiser.id]);
              return sendJson(res, 200, { ok: true });
            }
            if (!(await dailyAutomationAllowed(payload, advertiserId))) return sendJson(res, 402, { error: DAILY_PAID_NOTICE, code: 'automation_plan_required' });
            if (req.method === 'PUT' && !planMatch[2]) {
              const body = await readJson(req);
              const next = normalizeDailyPlanInput(body, curRow?.data || {});
              if (!next.industry) next.industry = cleanText(advertiser.industry || '', 60);
              if (!next.keyword) next.keyword = next.industry;
              if (!next.keyword) return sendJson(res, 400, { error: '업종이나 메인 키워드를 넣어 주세요.' });
              let row;
              if (curRow) {
                const u = await pgPool.query('UPDATE blog_daily_plans SET data=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id, advertiser_id::text AS advertiser_id, data', [tenantId, curRow.id, JSON.stringify(next)]);
                row = u.rows[0];
              } else {
                const id = makeId('daily');
                const i = await pgPool.query(
                  `INSERT INTO blog_daily_plans (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)
                   ON CONFLICT (tenant_id, advertiser_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()
                   RETURNING id, advertiser_id::text AS advertiser_id, data`,
                  [id, tenantId, advertiser.id, JSON.stringify({ ...next, history: [], round: 1, createdBy: payload.email || '' })]);
                row = i.rows[0];
              }
              return sendJson(res, 200, await dailyPlanView(tenantId, row, advertiser));
            }
            if (req.method === 'POST' && planMatch[2]) {
              if (!curRow) return sendJson(res, 404, { error: '먼저 설정을 저장해 주세요.' });
              if (!blogGenerationConfigured()) return sendJson(res, 400, { error: '블로그 글 생성 API가 아직 연결되지 않았습니다.' });
              const body = await readJson(req);
              const { date } = kstNow();
              const todayDone = await pgPool.query(
                `SELECT count(*)::int AS n FROM blog_projects WHERE tenant_id=$1 AND data->'dailyPlan'->>'planId'=$2 AND data->'dailyPlan'->>'date'=$3 AND data->'dailyPlan'->>'key' NOT LIKE '%-x-%'`,
                [tenantId, curRow.id, date]);
              const needToday = (todayDone.rows[0]?.n || 0) < (curRow.data?.perDay || 1);
              const extraKey = needToday ? '' : cleanText(body.idempotencyKey || '', 100);
              if (!needToday && !extraKey) return sendJson(res, 400, { error: 'idempotencyKey가 필요합니다.' });
              const out = await runDailyPlanToday(tenantId, curRow.id, { extraKey });
              if (out.status === 'busy') return sendJson(res, 409, { error: out.message });
              const fresh = await pgPool.query('SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_daily_plans WHERE tenant_id=$1 AND id=$2', [tenantId, curRow.id]);
              return sendJson(res, 200, { status: out.status, created: out.created, failed: out.failed, stopped: out.stopped, message: out.message, plan: await dailyPlanView(tenantId, fresh.rows[0], advertiser) });
            }
          }
          // Claude에 예약한 블로그 자동 생성 일정(content/blog-schedule.json)
          if (req.method === 'GET' && pathname === '/api/blog/daily/schedule') {
            const schedule = JSON.parse(await fs.promises.readFile(path.join(__dirname, 'content', 'blog-schedule.json'), 'utf8'));
            const adv = (await pgPool.query('SELECT id::text AS id FROM advertisers WHERE tenant_id=$1 AND name=$2 ORDER BY created_at LIMIT 1', [tenantId, schedule.advertiser])).rows[0];
            if (!adv || !ctxCanAccessAdvertiser(payload, adv.id)) return sendJson(res, 200, { schedule: null });
            const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
            return sendJson(res, 200, { schedule: { ...await loadScheduleView({ pool: pgPool, tenantId, schedule, today }), advertiserId: adv.id } });
          }
          if (req.method === 'GET' && (pathname === '/api/blog/daily/posts' || pathname === '/api/blog/daily/unseen')) {
            const q = new URL(req.url, 'http://x').searchParams;
            const wantAdv = cleanText(q.get('advertiserId') || '', 120);
            if (wantAdv && !ctxCanAccessAdvertiser(payload, wantAdv)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
            const params = [tenantId];
            let where = `tenant_id=$1 AND data ? 'dailyPlan'`;
            if (wantAdv) { params.push(wantAdv); where += ` AND advertiser_id::text=$${params.length}`; }
            else if (payload.advertiserIds !== null) { params.push(payload.advertiserIds); where += ` AND advertiser_id::text = ANY($${params.length}::text[])`; }
            if (pathname === '/api/blog/daily/unseen') {
              const r = await pgPool.query(`SELECT count(*)::int AS n FROM blog_projects WHERE ${where} AND (data->'dailyPlan'->>'seenAt') IS NULL AND COALESCE(data->>'status','') <> 'published'`, params);
              return sendJson(res, 200, { count: r.rows[0]?.n || 0 });
            }
            const r = await pgPool.query(`SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_projects WHERE ${where} ORDER BY created_at DESC LIMIT 60`, params);
            const advs = await advNames([...new Set(r.rows.map(x => x.advertiser_id).filter(Boolean))]);
            return sendJson(res, 200, { items: r.rows.map(row => dailyPostView(row, advs.get(row.advertiser_id)?.name)) });
          }
          const seenMatch = pathname.match(/^\/api\/blog\/daily\/posts\/([^/]+)\/seen$/);
          if (seenMatch && req.method === 'POST') {
            const id = decodeURIComponent(seenMatch[1]);
            const cur = await pgPool.query(`SELECT advertiser_id::text AS advertiser_id FROM blog_projects WHERE tenant_id=$1 AND id=$2 AND data ? 'dailyPlan'`, [tenantId, id]);
            if (!cur.rows[0] || !ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '글을 찾을 수 없습니다.' });
            await pgPool.query(`UPDATE blog_projects SET data = jsonb_set(data, '{dailyPlan,seenAt}', to_jsonb($3::text)), updated_at=now() WHERE tenant_id=$1 AND id=$2 AND (data->'dailyPlan'->>'seenAt') IS NULL`, [tenantId, id, new Date().toISOString()]);
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 404, { error: '찾을 수 없는 주소입니다.' });
        }

        if (req.method === 'GET' && pathname === '/api/blog/projects') {
          const r = payload.advertiserIds !== null
            ? await pgPool.query(`SELECT id, data FROM blog_projects WHERE tenant_id=$1 AND advertiser_id::text = ANY($2::text[]) ORDER BY created_at DESC`, [tenantId, payload.advertiserIds])
            : await pgPool.query(`SELECT id, data FROM blog_projects WHERE tenant_id=$1 ORDER BY created_at DESC`, [tenantId]);
          return sendJson(res, 200, r.rows.map(row => ({ ...(row.data || {}), projectId: row.id })));
        }
        if (req.method === 'POST' && pathname === '/api/blog/projects') {
          const body = await readJson(req); const stamp = new Date().toISOString();
          // 광고주 계정은 body.advertiserId를 신뢰하지 않고 항상 본인 광고주로 고정합니다.
          // 여러 광고주를 담당하는 직원은 body.advertiserId가 실제로 담당 범위 안인지 검사합니다.
          const forcedAdvertiserId = payload.advertiserScopeId || cleanText(body.advertiserId, 120);
          if (!ctxCanAccessAdvertiser(payload, forcedAdvertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const row = {
            projectId: makeId('blog'), advertiserId: forcedAdvertiserId, advertiserName: cleanText(body.advertiserName, 120),
            industry: cleanText(body.industry || '일반 서비스업', 120), platform: cleanText(body.platform || '네이버 블로그', 120), contentType: cleanText(body.contentType || '정보형 블로그', 120),
            purpose: cleanText(body.purpose || '정보 제공', 120), primaryKeyword: cleanText(body.primaryKeyword || '', 200), secondaryKeywords: Array.isArray(body.secondaryKeywords) ? body.secondaryKeywords.map(x => cleanText(x, 100)).filter(Boolean).slice(0, 20) : [],
            region: cleanText(body.region || '', 120), targetLength: Number(body.targetLength || 2000), tone: cleanText(body.tone || '광고주 문체 자동 적용', 120), referenceText: cleanText(body.referenceText || '', 20000),
            options: { style: true, advertiserInfo: true, photos: true, compliance: true, seo: true, medical: false, ...(body.options || {}) },
            titleOptions: [], selectedTitle: '', blocks: [], status: 'draft', complianceStatus: 'not-reviewed', medicalReview: { required: null, status: 'not-reviewed', reviewNumber: '', reviewedAt: '', locked: false },
            seoScore: 0, complianceIssues: [], assetIds: [], publishStatus: 'draft', scheduledAt: '', publishedUrl: '', createdAt: stamp, updatedAt: stamp,
          };
          if (!row.advertiserId) return sendJson(res, 400, { error: '광고주를 선택하세요.' });
          const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '선택한 광고주를 찾을 수 없습니다.' });
          await pgPool.query(`INSERT INTO blog_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)`, [row.projectId, tenantId, advRes.rows[0].id, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        const projectMatch = pathname.match(/^\/api\/blog\/projects\/([^/]+)$/);
        if (projectMatch && req.method === 'GET') {
          const id = decodeURIComponent(projectMatch[1]);
          const r = await pgPool.query(`SELECT id, advertiser_id::text as advertiser_id, data FROM blog_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          if (!r.rows[0]) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          // advertiser_id가 null인 고아 데이터는 owner/admin만 접근 가능합니다(Task 7).
          if (r.rows[0].advertiser_id === null && payload.advertiserIds !== null) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          if (r.rows[0].advertiser_id !== null && !ctxCanAccessAdvertiser(payload, r.rows[0].advertiser_id)) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          return sendJson(res, 200, { ...(r.rows[0].data || {}), projectId: r.rows[0].id });
        }
        if (projectMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
          const id = decodeURIComponent(projectMatch[1]); const patch = await readJson(req);
          const cur = await pgPool.query(`SELECT advertiser_id, data FROM blog_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          const current = cur.rows[0]?.data;
          if (!current) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          if (!ctxCanAccessAdvertiser(payload, cur.rows[0].advertiser_id)) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          if (current.medicalReview?.locked && (patch.blocks || patch.selectedTitle) && !patch.unlockForRevision) return sendJson(res, 409, { error: '심의 완료 문안이 잠겨 있습니다. 재검토로 전환한 뒤 수정하세요.' });
          // advertiserId는 PATCH로 절대 바꿀 수 없습니다(다른 광고주로 이동하는 우회 차단).
          // autopostCompliance는 클라이언트가 임의로 "통과"를 써서 보낼 수 있는 필드라, 일반
          // PATCH로는 절대 바꿀 수 없게 막습니다 - 오직 /api/blog/compliance(서버가 직접
          // 오토포스트 Pro를 호출해 받은 결과)만 이 필드를 갱신할 수 있습니다.
          const safePatch = { ...patch }; delete safePatch.projectId; delete safePatch.createdAt; delete safePatch.unlockForRevision; delete safePatch.advertiserId; delete safePatch.autopostCompliance;
          const updated = { ...current, ...safePatch, projectId: id, updatedAt: new Date().toISOString() };
          // 검수의 실제 입력(본문·제목)이 바뀌면 과거 검수 결과는 더 이상 "지금 이 문서"에
          // 대한 결과가 아니므로 자동으로 무효화합니다 - 재생성뿐 아니라 수동 편집으로
          // 본문을 고친 경우도 포함합니다.
          const contentChanged = (safePatch.blocks !== undefined && JSON.stringify(safePatch.blocks) !== JSON.stringify(current.blocks))
            || (safePatch.selectedTitle !== undefined && safePatch.selectedTitle !== current.selectedTitle);
          if (contentChanged) updated.autopostCompliance = null;
          // 처음 발행(상태 '발행' 또는 발행 URL 입력)된 시각을 남깁니다 - 유니버스 자동화 현황
          // '오늘의 실행 타임라인'이 이 값으로 오늘 발행된 블로그를 보여줍니다. 한 번 기록되면 유지합니다.
          const isPublishedNow = updated.status === 'published' || String(updated.publishedUrl || '').trim() !== '';
          if (isPublishedNow && !current.publishedAt) updated.publishedAt = new Date().toISOString();
          else if (current.publishedAt) updated.publishedAt = current.publishedAt;
          await pgPool.query(`UPDATE blog_projects SET data=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id, JSON.stringify(updated)]);
          return sendJson(res, 200, updated);
        }
        if (projectMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(projectMatch[1]);
          const cur = await pgPool.query(
            `SELECT advertiser_id::text as advertiser_id FROM blog_projects WHERE tenant_id=$1 AND id=$2`,
            [tenantId, id]
          );
          if (!cur.rows[0]) return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          const advId = cur.rows[0].advertiser_id;
          // advertiser_id가 null인 고아 데이터는 owner/admin만 접근 가능합니다(Task 7).
          if (advId === null && payload.advertiserIds !== null) {
            return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          }
          if (advId !== null && !ctxCanAccessAdvertiser(payload, advId)) {
            return sendJson(res, 404, { error: '블로그 프로젝트를 찾을 수 없습니다.' });
          }
          await pgPool.query(`DELETE FROM blog_projects WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'GET' && pathname === '/api/blog/storage-status') {
          return sendJson(res, 200, {
            cloudinary: cloudinaryConfigured(),
            message: cloudinaryConfigured()
              ? 'Cloudinary 연결됨 — 영구 이미지 URL 사용 중'
              : 'Cloudinary 미설정 — Railway URL 사용 중(재배포 시 이미지가 잠깐 끊길 수 있습니다)',
          });
        }
        if (req.method === 'GET' && pathname === '/api/blog/ai-status') {
          const verified = Boolean(autopostProLastOkAt) && (!autopostProLastAuthFailAt || autopostProLastOkAt > autopostProLastAuthFailAt);
          return sendJson(res, 200, { configured: blogGenerationConfigured(), provider: autopostProConfigured() ? 'autopost-pro' : (blogGenerationConfigured() ? 'partner' : null), verifiedAt: verified ? autopostProLastOkAt : null, ownAi: (ai => (ai ? { provider: ai.provider, model: ai.model } : null))(ownBlogAi()) });
        }

        // 환경변수가 "설정되어 있는지"와 "실제로 유효해서 API가 응답하는지"는 다른 문제라,
        // 실제로 오토포스트 Pro 서버에 호출을 한 번 날려보고 결과를 그대로 보여줍니다.
        if (req.method === 'GET' && pathname === '/api/blog/autopost-pro/test-connection') {
          if (!autopostProConfigured()) return sendJson(res, 200, { connected: false, reason: 'AUTOPOST_PRO_API_KEY가 설정되어 있지 않습니다.' });
          try {
            await autopostProRequest('GET', '/v1/usage');
            return sendJson(res, 200, { connected: true, reason: '정상적으로 연결되어 응답을 받았습니다.' });
          } catch (error) {
            const status = error?.status;
            const reason = status === 401 || status === 403 ? 'API 키가 유효하지 않습니다(401/403). 발급받은 키가 정확한지 확인하세요.'
              : status ? `오토포스트 Pro 서버가 오류를 반환했습니다(HTTP ${status}): ${error?.message || ''}`
              : `오토포스트 Pro 서버에 연결하지 못했습니다: ${error?.message || error}`;
            return sendJson(res, 200, { connected: false, reason, status: status || null });
          }
        }

        // ── 좌석(seat) 관리: 조회(GET)는 절대 새로 만들지 않고, 생성은 POST로만 ────
        if (req.method === 'GET' && pathname === '/api/blog/autopost-pro/seat') {
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const q = new URL(req.url, 'http://x').searchParams;
          const advertiserId = q.get('advertiserId');
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const cached = await findAutopostProSeat(advertiserId);
          if (!cached) return sendJson(res, 404, { error: '아직 좌석이 없습니다. 먼저 초안을 생성하거나 좌석을 만드세요.', noSeat: true });
          try {
            const fresh = await autopostProRequest('GET', `/v1/seats/${cached.seat_id}`);
            await pgPool.query('UPDATE autopost_pro_seats SET plan=$2, trial_remaining=$3, status=$4, updated_at=now() WHERE advertiser_id=$1', [advertiserId, fresh.plan || null, fresh.trial_remaining ?? null, fresh.status || null]);
            return sendJson(res, 200, fresh);
          } catch (error) {
            return sendJson(res, error?.status || 502, { error: error?.message || '좌석 정보를 가져오지 못했습니다.' });
          }
        }
        if (req.method === 'POST' && pathname === '/api/blog/autopost-pro/seat') {
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const body = await readJson(req);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query('SELECT id, name, industry, business_reg_no, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text=$2', [tenantId, advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 404, { error: '광고주를 찾을 수 없습니다.' });
          try {
            const seatRow = await ensureAutopostProSeat(tenantId, advRes.rows[0]);
            return sendJson(res, 201, seatRow);
          } catch (error) {
            return sendJson(res, error?.status || 502, { error: error?.message || '좌석 생성에 실패했습니다.' });
          }
        }
        // ── 아래 3개는 여러 광고주를 관리하는 내부 직원 전용 기능입니다.
        // 광고주 계정(type==='advertiser')은 본인 좌석 하나만 조회/생성할 수 있고, 정지·재개·
        // 전체목록·전체사용량·좌석 정지/활성화 같은 관리 기능은
        // owner 또는 관리자 권한(content.blog 이상 아닌 settings.manage) 계정만 접근 가능합니다.
        // 광고주 계정이나 일반 직원은 타 광고주 좌석을 조작할 수 없습니다.
        const isAdminAction = (
          (req.method === 'POST' && (pathname === '/api/blog/autopost-pro/seat/suspend' || pathname === '/api/blog/autopost-pro/seat/activate')) ||
          (req.method === 'GET' && (pathname === '/api/blog/autopost-pro/seats' || pathname === '/api/blog/autopost-pro/usage'))
        );
        if (isAdminAction) {
          const isOwnerOrAdmin = payload.type === 'owner' ||
            (payload.type === 'staff' && Array.isArray(payload.permissionKeys) && payload.permissionKeys.includes('settings.manage'));
          if (!isOwnerOrAdmin) {
            return sendJson(res, 403, { error: '이 기능은 관리자 전용입니다.' });
          }
        }
        if (req.method === 'POST' && (pathname === '/api/blog/autopost-pro/seat/suspend' || pathname === '/api/blog/autopost-pro/seat/activate')) {
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const body = await readJson(req);
          const advertiserId = cleanText(body.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          const action = pathname.endsWith('suspend') ? 'suspend' : 'activate';
          try {
            const updated = await setAutopostProSeatStatus(advertiserId, action);
            return sendJson(res, 200, updated);
          } catch (error) {
            return sendJson(res, error?.status || 502, { error: error?.message || '좌석 상태 변경에 실패했습니다.' });
          }
        }
        if (req.method === 'GET' && pathname === '/api/blog/autopost-pro/seats') {
          // 광고주 계약 종료 시 정지할 대상을 찾기 위한 전체 목록(HOWTOM 광고주명 포함).
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const rows = await pgPool.query(
            `SELECT s.*, a.name as advertiser_name FROM autopost_pro_seats s JOIN advertisers a ON a.id = s.advertiser_id WHERE s.tenant_id = $1 ORDER BY s.updated_at DESC`,
            [tenantId]
          );
          return sendJson(res, 200, { items: rows.rows });
        }

        // ── 월 사용량·정산 조회 ───────────────────────────────────────────
        if (req.method === 'GET' && pathname === '/api/blog/autopost-pro/usage') {
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const q = new URL(req.url, 'http://x').searchParams;
          const month = q.get('month');
          try {
            const usage = await autopostProRequest('GET', `/v1/usage${month ? `?month=${encodeURIComponent(month)}` : ''}`);
            return sendJson(res, 200, usage);
          } catch (error) {
            return sendJson(res, error?.status || 502, { error: error?.message || '사용량 조회에 실패했습니다.' });
          }
        }

        // ── 업종별 규정검수(/v1/compliance) - HOWTOM 자체 사전점검(complianceEngine.ts)과는
        // 별개입니다. 여기서는 오토포스트 Pro가 실제로 계산한 결과만 반환·저장합니다.
        if (req.method === 'POST' && pathname === '/api/blog/compliance') {
          if (!autopostProConfigured()) return sendJson(res, 400, { error: '오토포스트 Pro가 아직 연결되지 않았습니다.' });
          const body = await readJson(req);
          const industry = cleanText(body.industry || '', 40);
          const orgName = cleanText(body.orgName || body.org_name || '', 200);
          const projectId = cleanText(body.projectId || '', 120);
          if (!industry || !projectId) return sendJson(res, 400, { error: 'industry와 projectId가 필요합니다.' });
          // 검수는 반드시 서버에 저장된 확정 버전으로 진행합니다.
          // 클라이언트가 보내는 body.text를 그대로 쓰면, 저장하지 않은 편집본이나
          // 완전히 다른 텍스트를 검수 요청에 넣어 저장된 글에 통과 결과를 적용하는
          // 사고가 발생합니다. 검수 입력은 서버가 직접 생성합니다.
          const projRes = await pgPool.query('SELECT advertiser_id, data FROM blog_projects WHERE tenant_id=$1 AND id=$2', [tenantId, projectId]);
          if (!projRes.rows.length) return sendJson(res, 404, { error: '존재하지 않는 프로젝트입니다.' });
          if (!ctxCanAccessAdvertiser(payload, projRes.rows[0].advertiser_id)) return sendJson(res, 404, { error: '존재하지 않는 프로젝트입니다.' });
          const project = projRes.rows[0].data;
          // 서버의 저장 blocks에서 검수 텍스트를 생성합니다.
          const serverText = [project.selectedTitle || '', ...(project.blocks || []).map(b => `${b.title || ''}\n${b.text || ''}`)].join('\n\n').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
          if (!serverText) return sendJson(res, 400, { error: '검수할 본문이 없습니다. 먼저 초안을 생성해주세요.' });
          // 검수 시작 시점의 본문 버전을 기록해둡니다 - 검수는 외부 API 호출이라 시간이
          // 걸리는데, 그 사이에 본문이 바뀌면 도착한 결과가 "이미 지나간 버전"의 결과가
          // 됩니다. 그런 결과를 새 본문에 잘못 적용하지 않기 위해 해시로 비교합니다.
          const contentHashAtStart = crypto.createHash('sha256').update(JSON.stringify({ blocks: project.blocks, selectedTitle: project.selectedTitle })).digest('hex');
          try {
            // 외부 API에는 서버가 생성한 텍스트를 보냅니다(클라이언트 body.text 무시).
            const result = await autopostProRequest('POST', '/v1/compliance', { industry, text: serverText, org_name: orgName });
            // 검수 이력은 항상 남깁니다(과거 기록 보존 - 지금 유효한 승인인지와는 별개입니다).
            await pgPool.query(
              `INSERT INTO blog_compliance_checks (tenant_id, project_id, passed, issues) VALUES ($1,$2,$3,$4)`,
              [tenantId, projectId || null, Boolean(result.passed), JSON.stringify(result.issues || [])]
            );
            // 결과가 도착한 지금, 본문이 검수 시작 시점과 같은지 다시 확인합니다.
            const nowRes = await pgPool.query('SELECT data FROM blog_projects WHERE tenant_id=$1 AND id=$2', [tenantId, projectId]);
            if (!nowRes.rows.length) return sendJson(res, 200, { ...result, applied: false, reason: 'project_deleted' });
            const nowData = nowRes.rows[0].data;
            const contentHashNow = crypto.createHash('sha256').update(JSON.stringify({ blocks: nowData.blocks, selectedTitle: nowData.selectedTitle })).digest('hex');
            if (contentHashNow !== contentHashAtStart) {
              // 검수 도중 본문이 바뀌었습니다 - 이 결과는 이전 본문에 대한 것이므로 지금
              // 문서에는 적용하지 않고 폐기합니다(이력에는 이미 남겼습니다).
              return sendJson(res, 200, { ...result, applied: false, reason: 'content_changed_during_check' });
            }
            const stamp = new Date().toISOString();
            const updatedProject = { ...nowData, autopostCompliance: { ...result, contentHash: contentHashNow, checkedAt: stamp }, updatedAt: stamp };
            // 조건부 UPDATE: 해시가 일치할 때만 갱신합니다(동시 편집 덮어쓰기 방지).
            const updateRes = await pgPool.query(
              `UPDATE blog_projects SET data=$3, updated_at=now()
               WHERE tenant_id=$1 AND id=$2 AND data->>'updatedAt' = $4`,
              [tenantId, projectId, JSON.stringify(updatedProject), nowData.updatedAt || '']
            );
            if (updateRes.rowCount === 0) {
              // 동시 편집이 발생했습니다 - 결과를 적용하지 않고 이력만 보존합니다.
              return sendJson(res, 200, { ...result, applied: false, reason: 'concurrent_edit_detected' });
            }
            return sendJson(res, 200, { ...result, applied: true });
          } catch (error) {
            return sendJson(res, error?.status || 502, { error: error?.message || '규정검수에 실패했습니다.' });
          }
        }

        // ── 초안 생성 (중복 과금 방지: 같은 idempotencyKey는 AI를 다시 부르지 않습니다) ──
        if (req.method === 'POST' && pathname === '/api/blog/generate') {
          const body = await readJson(req);
          const keyword = cleanText(body.primaryKeyword, 200);
          if (!keyword) return sendJson(res, 400, { error: '메인 키워드를 입력하세요.' });
          const idempotencyKey = cleanText(body.idempotencyKey || '', 100);
          if (!idempotencyKey) return sendJson(res, 400, { error: 'idempotencyKey가 필요합니다(중복 생성·중복 과금 방지용).' });
          const projectId = cleanText(body.projectId || '', 120);
          if (!projectId) return sendJson(res, 400, { error: 'projectId가 필요합니다.' });

          const projectRow = await pgPool.query('SELECT advertiser_id, data FROM blog_projects WHERE tenant_id=$1 AND id=$2', [tenantId, projectId]);
          if (!projectRow.rows.length) return sendJson(res, 404, { error: '존재하지 않는 프로젝트입니다.' });
          if (!ctxCanAccessAdvertiser(payload, projectRow.rows[0].advertiser_id)) return sendJson(res, 404, { error: '존재하지 않는 프로젝트입니다.' });
          const verifiedAdvertiserId = cleanText(projectRow.rows[0].data?.advertiserId || '', 120);

          // HOWTOM 자체 구독 한도(예: "월 60편")를 오토포스트 Pro 호출 전에 먼저 확인합니다.
          // 이건 오토포스트 Pro(외부 공급사)의 기본량·초과 과금과는 완전히 별개의 검사입니다 -
          // 공급사 쪽 한도는 confirmOverage로 사용자 동의를 받는 기존 흐름을 그대로 두고,
          // 여기서는 "HOWTOM이 판매한 구독 상품의 월간 한도"만 봅니다. idempotencyKey를
          // 그대로 예약 키로 재사용해서, 같은 시도를 재시도해도 사용량이 중복 차감되지
          // 않습니다(오토포스트 Pro의 idempotency 보장과는 독립적으로 HOWTOM 쪽도 안전합니다).
          const blogUsageReservation = await reserveUsage(tenantId, verifiedAdvertiserId, 'blog', 'generate', idempotencyKey);
          if (!blogUsageReservation.reserved) {
            return sendJson(res, 403, { error: blogUsageReservation.check?.reason || '이번 달 블로그 생성 한도를 초과했습니다.', code: 'howtom_quota_exceeded', usage: blogUsageReservation.check });
          }

          const brief = {
            advertiserId: verifiedAdvertiserId,
            industry: cleanText(body.industry || '업종 무관', 60), platform: cleanText(body.platform || '블로그', 60),
            primaryKeyword: keyword,
            secondaryKeywords: Array.isArray(body.secondaryKeywords) ? body.secondaryKeywords : [],
            region: cleanText(body.region || '', 60), targetLength: Number(body.targetLength) || undefined, tone: cleanText(body.tone || '자연스러운 정보 전달형', 60),
            length: cleanText(body.length || '', 20), numImages: body.numImages, confirmOverage: Boolean(body.confirmOverage),
            idempotencyKey,
          };
          // 자체 AI 초안일 때만 값을 더합니다 - 오토포스트 요청의 지문(briefFingerprint)은 예전과 같아야
          // 배포 전에 시작한 시도를 같은 키로 이어서 재시도할 수 있습니다.
          const engine = body.engine === 'own' ? 'own' : 'autopost';
          if (engine === 'own') Object.assign(brief, {
            engine, contentType: cleanText(body.contentType || '', 60), purpose: cleanText(body.purpose || '', 60),
            usePhotos: body.options?.photos !== false, useStyle: body.options?.style !== false,
          });
          // 참고자료(notes): 직접 입력한 참고자료 + 광고주 문서 자산(이 글에서 제외한 것 빼고)을 1,000자로 합칩니다.
          // 예전엔 여기서 referenceText를 brief에 넣지 않아 참고자료가 오토포스트 Pro로 전달되지 않았습니다.
          const notesInfo = await buildBlogNotes(tenantId, verifiedAdvertiserId,
            body.referenceText ?? projectRow.rows[0].data?.referenceText,
            Array.isArray(body.excludedDocAssetIds) ? body.excludedDocAssetIds : projectRow.rows[0].data?.excludedDocAssetIds);
          brief.referenceText = notesInfo.notes;
          // confirmOverage는 지문에서 제외합니다 - "초과 과금에 동의하고 같은 시도를 재개"는
          // 생성 내용을 바꾸는 게 아니라 진행 여부에 대한 사용자 결정이기 때문입니다.
          const fingerprintInput = { ...brief }; delete fingerprintInput.confirmOverage; delete fingerprintInput.idempotencyKey;
          // 요약 결과는 호출마다 조금 달라질 수 있어 지문에서 뺍니다(같은 키 재시도가 막히지 않도록).
          delete fingerprintInput.referenceText;
          const briefFingerprint = crypto.createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');

          const existing = await pgPool.query('SELECT * FROM blog_generation_requests WHERE tenant_id=$1 AND idempotency_key=$2', [tenantId, idempotencyKey]);
          const reqRow = existing.rows[0];

          if (reqRow) {
            // 같은 키인데 다른 프로젝트 소속이면 절대 재사용하지 않습니다 - 결과가 다른
            // 프로젝트로 섞여 들어가는 사고를 막습니다.
            if (reqRow.project_id !== projectId) {
              return sendJson(res, 409, { error: '이 idempotency 키는 이미 다른 프로젝트의 생성 시도에 사용되었습니다. 새로고침 후 다시 시도해주세요.', code: 'idempotency_project_mismatch' });
            }
            // 같은 키인데 브리프(키워드·업종 등 생성 내용)가 바뀌었으면 재사용하지 않고 거절합니다.
            if (reqRow.brief_fingerprint && reqRow.brief_fingerprint !== briefFingerprint) {
              return sendJson(res, 409, { error: '이 요청은 이전과 다른 내용으로 변경되었습니다. 새로고침 후 다시 시도해주세요.', code: 'idempotency_brief_mismatch' });
            }
          }
          if (reqRow?.status === 'completed') {
            const saved = projectRow.rows[0].data || {};
            return sendJson(res, 200, { ...reqRow.result, billing: reqRow.billing, idempotencyKey, replayed: true, drafts: saved.drafts || {}, activeDraft: engine });
          }

          // "처리 중(processing)" 상태가 5분 넘게 갱신이 없으면 죽은 프로세스가 남긴 것으로
          // 보고 복구 대상으로 취급합니다(영구 잠금 방지) - 그 전까지는 동시 실행을 막습니다.
          const PROCESSING_STALE_MS = 5 * 60 * 1000;
          const isStaleProcessing = reqRow?.status === 'processing' && (Date.now() - new Date(reqRow.updated_at).getTime() > PROCESSING_STALE_MS);
          if (reqRow?.status === 'processing' && !isStaleProcessing) {
            return sendJson(res, 409, { error: '같은 요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요.', code: 'already_processing' });
          }
          if (reqRow?.status === 'awaiting_overage' && !brief.confirmOverage) {
            return sendJson(res, 409, { error: '초과 과금 동의가 필요합니다. 동의 후 같은 키로 confirmOverage: true를 포함해 재요청하세요.', code: 'overage_confirm_required' });
          }

          let genResult;
          // processingLeaseAcquired = true → 이 요청이 처리권을 확보했음을 나타냅니다.
          // true일 때만 callBlogGenerationProvider를 호출합니다.
          let processingLeaseAcquired = false;
          if (reqRow?.status === 'ai_completed') {
            // AI는 이미 과거 요청에서 성공했으므로, HOWTOM 자체 한도도 지금 확정합니다.
            genResult = sanitizeDeep({ ...reqRow.result, billing: reqRow.billing });
            await confirmUsageReservation(blogUsageReservation.event?.id);
            // processingLeaseAcquired는 false 유지 → 생성 블록 건너뜀
          } else if (reqRow?.status === 'awaiting_overage' && brief.confirmOverage) {
            // confirmOverage=true → RETURNING을 이용해 원자적으로 processing으로 전환합니다.
            // 별도의 SELECT 재확인 없이 RETURNING 행 수로 경쟁 여부를 판단합니다
            // (SELECT 후 판단은 두 요청이 모두 awaiting_overage를 읽어 양쪽 다 실행하는
            //  경쟁 조건이 있었습니다).
            const overageLock = await pgPool.query(
              `UPDATE blog_generation_requests SET status='processing', updated_at=now()
               WHERE tenant_id=$1 AND idempotency_key=$2 AND status='awaiting_overage'
               RETURNING idempotency_key`,
              [tenantId, idempotencyKey]
            );
            if (overageLock.rows.length === 0) {
              return sendJson(res, 409, { error: '같은 요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요.', code: 'already_processing' });
            }
            processingLeaseAcquired = true; // 처리권 확보 완료 → 생성 블록 진입
          }
          if (!processingLeaseAcquired && !genResult) {
            // 외부 호출 전에 먼저 "처리 중" 상태를 원자적으로 등록합니다(UNIQUE 제약이
            // 동시 등록을 막아줍니다) - 같은 키로 동시에 두 요청이 들어와도 AI가 두 번
            // 호출되지 않습니다.
            // ── 처리권 획득: RETURNING으로 실제로 INSERT/UPDATE된 행을 확인합니다.
            // ON CONFLICT DO UPDATE ... WHERE 조건이 불충족되면 UPDATE가 적용되지 않아
            // RETURNING이 0행을 반환합니다. 이를 통해 다른 요청이 이미 processing 상태인지
            // SELECT를 추가로 조회하지 않고도 정확히 판단합니다(SELECT 후 판단 방식은
            // 두 요청이 모두 processing을 읽어 양쪽 다 실행하는 경쟁 조건이 있었습니다).
            try {
              const lockResult = await pgPool.query(
                `INSERT INTO blog_generation_requests (tenant_id, project_id, idempotency_key, status, brief_fingerprint, updated_at)
                 VALUES ($1,$2,$3,'processing',$4,now())
                 ON CONFLICT (idempotency_key) DO UPDATE SET status='processing', brief_fingerprint=$4, updated_at=now()
                 WHERE blog_generation_requests.status IN ('requested','failed') OR (blog_generation_requests.status='processing' AND blog_generation_requests.updated_at < now() - interval '5 minutes')
                 RETURNING idempotency_key`,
                [tenantId, projectId, idempotencyKey, briefFingerprint]
              );
              if (lockResult.rows.length === 0) {
                // RETURNING이 0행 = 조건부 UPDATE가 적용되지 않음 = 경쟁에서 진 요청.
                // 방금 우리보다 먼저 processing을 잡은 요청이 있습니다.
                return sendJson(res, 409, { error: '같은 요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요.', code: 'already_processing' });
              }
              processingLeaseAcquired = true;
            } catch (error) {
              await pgPool.query(`UPDATE blog_generation_requests SET status='failed', updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]).catch(() => {});
              await refundUsageReservation(blogUsageReservation.event?.id);
              return sendJson(res, error?.status || 502, { error: error instanceof Error ? error.message : 'AI 원고 생성에 실패했습니다.', code: error?.code });
            }
          }
          if (processingLeaseAcquired) {
            // 처리권을 확보한 경우에만 AI 생성을 호출합니다(awaiting_overage 재개 경로 포함).
            try {
              const brief2 = { ...brief };
              genResult = sanitizeDeep(await (engine === 'own' ? generateOwnBlogDraft(brief2) : callBlogGenerationProvider(brief2)));
              await pgPool.query(
                `UPDATE blog_generation_requests SET status='ai_completed', billing=$2, result=$3, provider_draft_id=$4, updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$5`,
                [tenantId, JSON.stringify(genResult.billing || null), JSON.stringify(genResult), genResult.providerDraftId || null, idempotencyKey]
              );
              // 오토포스트 Pro 호출이 성공했으니 HOWTOM 자체 월간 한도도 이제 확정합니다.
              await confirmUsageReservation(blogUsageReservation.event?.id);
            } catch (error) {
              // 초과 과금 확인이 필요한 409는 "실패"가 아니라 "사용자 결정 대기"이므로
              // awaiting_overage 상태로 전환합니다 - 그래야 같은 키로 confirmOverage=true로
              // 재시도했을 때 5분 대기 없이 즉시 처리권을 확보할 수 있습니다.
              // awaiting_overage에서 재개한 경로에서 에러가 발생하면 다시 awaiting_overage로
              // 복구합니다(일반 에러여도 failed 대신 awaiting_overage 유지 — 이미 동의가
              // 완료된 요청이므로 다시 동의 없이 재시도할 수 있어야 합니다).
              if (error?.code === 'overage_confirm_required') {
                await pgPool.query(`UPDATE blog_generation_requests SET status='awaiting_overage', updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]).catch(() => {});
              } else if (reqRow?.status === 'awaiting_overage') {
                // 이미 사용자 동의를 받은 overage 경로 — failed 대신 awaiting_overage 복구
                await pgPool.query(`UPDATE blog_generation_requests SET status='awaiting_overage', updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]).catch(() => {});
              } else {
                await pgPool.query(`UPDATE blog_generation_requests SET status='failed', updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]).catch(() => {});
                await refundUsageReservation(blogUsageReservation.event?.id);
              }
              const status = error?.code === 'overage_confirm_required' ? 409 : (error?.status || 502);
              return sendJson(res, status, { error: error instanceof Error ? error.message : 'AI 원고 생성에 실패했습니다.', code: error?.code });
            }
          }

          // 생성된 내용을 프로젝트에 저장합니다. AI 호출은 이미 끝났으므로(과금됐을 수 있음),
          // 이 시점부터는 반드시 ai_completed 상태와 결과를 보존해야 합니다 - 프로젝트가
          // 그사이 삭제됐어도 "완료"로 잘못 표시하면 안 됩니다(재시도로 결과를 복구할 방법이
          // 없어지기 때문입니다).
          try {
            const cur = await pgPool.query('SELECT data FROM blog_projects WHERE tenant_id=$1 AND id=$2', [tenantId, projectId]);
            if (!cur.rows[0]) {
              // 프로젝트가 결과 저장 직전에 삭제됐습니다 - completed로 표시하지 않고
              // ai_completed 상태 그대로 둡니다(결과는 이미 result 컬럼에 보존되어 있음).
              console.error('[블로그 생성] 저장 대상 프로젝트가 삭제됨:', { projectId, idempotencyKey });
              return sendJson(res, 409, { error: '생성이 완료됐지만 프로젝트가 삭제되어 저장할 수 없습니다. 관리자에게 문의해주세요.', code: 'project_deleted', idempotencyKey });
            }
            const stamp = new Date().toISOString();
            const drafts = mergeDrafts(cur.rows[0].data, engine, genResult, stamp);
            const updated = {
              ...cur.rows[0].data, drafts, activeDraft: engine,
              titleOptions: genResult.titles || [], selectedTitle: genResult.titles?.[0] || '', blocks: genResult.blocks || [], status: 'writing',
              // 재생성은 본문을 통째로 새로 만드는 것이므로, 과거 검수 결과는 무조건
              // 무효화합니다 - 프론트가 이 필드를 뭘 보내든 서버가 직접 정합니다.
              autopostCompliance: null,
              billing: genResult.billing || null, providerDraftId: genResult.providerDraftId || null, tags: genResult.tags || [], metaDescription: genResult.metaDescription || '',
              updatedAt: stamp,
            };
            await pgPool.query('UPDATE blog_projects SET data=$3, updated_at=now() WHERE tenant_id=$1 AND id=$2', [tenantId, projectId, JSON.stringify(updated)]);
            await pgPool.query(`UPDATE blog_generation_requests SET status='completed', completed_at=now(), updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]);
            return sendJson(res, 200, { ...genResult, idempotencyKey, drafts, activeDraft: engine });
          } catch (saveError) {
            console.error('[블로그 생성] 저장 실패:', { projectId, idempotencyKey, error: saveError?.message || saveError, stack: saveError?.stack });
            return sendJson(res, 200, {
              ...genResult, idempotencyKey,
              saveWarning: `초안 생성은 완료됐지만 저장 중 오류가 발생했습니다(이미 과금됐을 수 있어 다시 생성하지 마세요): ${saveError?.message || '알 수 없는 오류'}. 같은 화면에서 다시 시도하면 재생성 없이 저장만 재시도합니다.`,
            });
          }
        }

        const styleMatch = pathname.match(/^\/api\/blog\/styles\/([^/]+)$/);
        if (styleMatch && req.method === 'GET') {
          const advertiserId = decodeURIComponent(styleMatch[1]);
          // 해당 광고주에 접근 권한이 있는지 확인합니다.
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주의 스타일에 접근할 권한이 없습니다.' });
          const r = await pgPool.query(`SELECT data FROM blog_styles WHERE tenant_id=$1 AND advertiser_id::text=$2`, [tenantId, advertiserId]);
          return sendJson(res, 200, r.rows[0]?.data || { advertiserId, tone: '', rules: [], preferredPhrases: [], prohibitedPhrases: [], cta: '', sourceTexts: [] });
        }
        if (styleMatch && req.method === 'PUT') {
          const advertiserId = decodeURIComponent(styleMatch[1]); const body = await readJson(req);
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주의 스타일을 수정할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '광고주를 찾을 수 없습니다.' });
          const updated = { ...body, advertiserId, updatedAt: new Date().toISOString() };
          await pgPool.query(`INSERT INTO blog_styles (tenant_id, advertiser_id, data) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, advertiser_id) DO UPDATE SET data=EXCLUDED.data`, [tenantId, advRes.rows[0].id, JSON.stringify(updated)]);
          return sendJson(res, 200, updated);
        }

        // ── 미완료(pending) 생성 복구 조회 API ──────────────────────────────────────
        // 새로고침·장애 발생 후 화면이 프로젝트별·사용자별로 이전 시도를 복원합니다.
        // processing/awaiting_overage 상태 요청을 반환해 화면이 올바른 상태를 표시합니다.
        if (req.method === 'GET' && pathname === '/api/blog/pending-generation') {
          const q = new URL(req.url, 'http://x').searchParams;
          const projectId = cleanText(q.get('projectId') || '', 120);
          if (!projectId) return sendJson(res, 400, { error: 'projectId가 필요합니다.' });
          // 프로젝트 접근 권한 확인
          const projCheck = await pgPool.query('SELECT advertiser_id FROM blog_projects WHERE tenant_id=$1 AND id=$2', [tenantId, projectId]);
          if (!projCheck.rows.length || !ctxCanAccessAdvertiser(payload, projCheck.rows[0].advertiser_id)) {
            return sendJson(res, 404, { error: '프로젝트를 찾을 수 없습니다.' });
          }
          // 가장 최근 미완료(처리중·동의대기) 요청을 반환합니다.
          const pending = await pgPool.query(
            `SELECT idempotency_key, status, brief_fingerprint, updated_at, result
             FROM blog_generation_requests
             WHERE tenant_id=$1 AND project_id=$2 AND status IN ('processing','awaiting_overage')
               AND idempotency_key NOT LIKE '%-own-%' -- 자체 AI 시도는 과금 복구 대상이 아닙니다
             ORDER BY updated_at DESC LIMIT 1`,
            [tenantId, projectId]
          );
          if (!pending.rows.length) return sendJson(res, 200, { pending: null });
          const row = pending.rows[0];
          return sendJson(res, 200, {
            pending: {
              idempotencyKey: row.idempotency_key,
              status: row.status,
              updatedAt: row.updated_at,
              // ai_completed 결과가 있으면(저장만 실패한 경우) 화면에서 저장만 재시도 가능
              hasResult: Boolean(row.result),
            }
          });
        }

        if (req.method === 'GET' && pathname === '/api/blog/assets') {
          // 광고주 범위 필터 적용 - advertiserIds가 있으면 해당 광고주 자산만 반환합니다.
          let r;
          if (payload.advertiserIds !== null) {
            r = await pgPool.query(
              `SELECT id, data FROM blog_assets WHERE tenant_id=$1 AND data->>'advertiserId' = ANY($2::text[]) ORDER BY created_at DESC`,
              [tenantId, payload.advertiserIds]
            );
          } else {
            r = await pgPool.query(`SELECT id, data FROM blog_assets WHERE tenant_id=$1 ORDER BY created_at DESC`, [tenantId]);
          }
          // base64 data URL을 blog_asset_files로 마이그레이션합니다.
          // 기존에 저장된 data:image/... URL 자산을 BYTEA로 이전하고 공개 URL로 변환합니다.
          const fixUrl = async (assetData) => {
            const url = assetData.url || '';
            if (!url.startsWith('data:image')) return url; // 이미 정상 URL
            if (!pgPool) return url;
            try {
              const matches = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
              if (!matches) return url;
              const mimeType = matches[1];
              const binary = Buffer.from(matches[2], 'base64');
              const ext = mimeType.includes('png') ? '.png' : mimeType.includes('gif') ? '.gif' : mimeType.includes('webp') ? '.webp' : '.jpg';
              const existCheck = await pgPool.query('SELECT id FROM blog_asset_files WHERE id=$1', [assetData.assetId]);
              if (!existCheck.rows.length) {
                await pgPool.query(
                  'INSERT INTO blog_asset_files (id, tenant_id, mime_type, size_bytes, data) VALUES ($1,$2,$3,$4,$5)',
                  [assetData.assetId, tenantId, mimeType, binary.length, binary]
                );
              }
              const host = req.headers.host || '';
              const isSecure = process.env.SITE_URL || host.includes('railway.app') || host.includes('howtom');
              const baseUrl = process.env.SITE_URL || `${isSecure ? 'https' : 'http'}://${host}`;
              const newUrl = `${baseUrl}/photos/${assetData.assetId}${ext}`;
              // DB의 blog_assets도 업데이트
              const updated = { ...assetData, url: newUrl };
              await pgPool.query('UPDATE blog_assets SET data=$1 WHERE id=$2 AND tenant_id=$3', [JSON.stringify(updated), assetData.assetId, tenantId]).catch(() => {});
              return newUrl;
            } catch { return url; }
          };

          const blogRows = await Promise.all(r.rows.map(async row => {
            const d = row.data || {};
            const url = await fixUrl({ ...d, assetId: row.id });
            return { ...d, assetId: row.id, url };
          }));
          // 자산 메뉴에 등록한 이미지도 사진 라이브러리에 함께 보여줍니다(source: 'studio-asset').
          const studioImages = await listStudioImageAssets(tenantId, payload.advertiserIds);
          return sendJson(res, 200, [...blogRows, ...studioImages]);
        }
        if (req.method === 'POST' && pathname === '/api/blog/assets') {
          const body = await readJson(req);
          const row = {
            assetId: makeId('asset'),
            advertiserId: cleanText(body.advertiserId, 120),
            name: cleanText(body.name, 200),
            url: cleanText(body.url, 1000),
            tags: Array.isArray(body.tags) ? body.tags.map(x => cleanText(x, 80)).filter(Boolean) : [],
            caption: cleanText(body.caption || '', 500),
            createdAt: new Date().toISOString(),
          };
          if (!row.advertiserId || !row.name) return sendJson(res, 400, { error: '광고주와 자산명을 입력하세요.' });
          if (!ctxCanAccessAdvertiser(payload, row.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, row.advertiserId]);
          if (!advRes.rows[0]) return sendJson(res, 400, { error: '광고주를 찾을 수 없습니다.' });
          await pgPool.query(`INSERT INTO blog_assets (id, tenant_id, data) VALUES ($1,$2,$3)`, [row.assetId, tenantId, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        // ── 사진 파일 업로드 (multipart/form-data) ───────────────────────
        if (req.method === 'POST' && pathname === '/api/blog/assets/upload') {
          const contentType = req.headers['content-type'] || '';
          if (!contentType.includes('multipart/form-data')) return sendJson(res, 400, { error: 'multipart/form-data 형식으로 전송하세요.' });
          // Content-Length 선검사: 본문을 읽기 전에 크기를 미리 확인합니다.
          // 30MB를 초과하는 요청은 메모리에 올리지 않고 즉시 거부합니다.
          const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
          const declaredLength = parseInt(req.headers['content-length'] || '0', 10);
          if (declaredLength > MAX_UPLOAD_BYTES) {
            req.resume(); // 소켓을 비워 연결을 정상 종료합니다.
            return sendJson(res, 413, { error: `파일이 너무 큽니다(${Math.round(declaredLength / 1024 / 1024)}MB). 30MB 이하로 올려주세요.` });
          }
          const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
          if (!boundaryMatch) return sendJson(res, 400, { error: 'boundary 없음' });
          const boundary = '--' + boundaryMatch[1];

          // raw body 수집 — 실제 수신량도 누적하며 30MB 초과 즉시 중단합니다.
          const chunks = [];
          let received = 0;
          for await (const chunk of req) {
            received += chunk.length;
            if (received > MAX_UPLOAD_BYTES) {
              req.destroy();
              return sendJson(res, 413, { error: '파일이 너무 큽니다. 30MB 이하로 올려주세요.' });
            }
            chunks.push(chunk);
          }
          const buf = Buffer.concat(chunks);

          // multipart 파싱 (Node.js 내장만 사용)
          const sep = Buffer.from('\r\n' + boundary);
          const fields = {};
          let fileData = null; let fileName = ''; let fileMime = 'image/jpeg';

          const parts = [];
          let start = buf.indexOf(boundary);
          while (start !== -1) {
            start += boundary.length;
            if (buf.slice(start, start + 2).toString() === '--') break;
            if (buf.slice(start, start + 2).toString() === '\r\n') start += 2;
            const headerEnd = buf.indexOf('\r\n\r\n', start);
            if (headerEnd === -1) break;
            const headerStr = buf.slice(start, headerEnd).toString();
            const bodyStart = headerEnd + 4;
            const nextBound = buf.indexOf('\r\n' + boundary, bodyStart);
            const bodyEnd = nextBound === -1 ? buf.length : nextBound;
            parts.push({ header: headerStr, body: buf.slice(bodyStart, bodyEnd) });
            start = nextBound === -1 ? -1 : nextBound;
          }

          for (const part of parts) {
            const nameMatch = part.header.match(/name="([^"]+)"/);
            const fileMatch = part.header.match(/filename="([^"]+)"/);
            const ctMatch = part.header.match(/Content-Type:\s*([^\r\n]+)/i);
            if (!nameMatch) continue;
            const fieldName = nameMatch[1];
            if (fileMatch) {
              fileName = fileMatch[1].replace(/[^a-zA-Z0-9._\-가-힣]/g, '_');
              fileMime = ctMatch ? ctMatch[1].trim() : 'image/jpeg';
              fileData = part.body;
            } else {
              fields[fieldName] = part.body.toString('utf-8');
            }
          }

          const advertiserId = cleanText(fields.advertiserId || '', 120);
          if (!advertiserId) return sendJson(res, 400, { error: 'advertiserId가 필요합니다.' });
          if (!ctxCanAccessAdvertiser(payload, advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const advRes2 = await pgPool.query(`SELECT id FROM advertisers WHERE tenant_id=$1 AND id::text=$2`, [tenantId, advertiserId]);
          if (!advRes2.rows[0]) return sendJson(res, 400, { error: '광고주를 찾을 수 없습니다.' });
          if (!fileData || !fileData.length) return sendJson(res, 400, { error: '파일이 없습니다.' });
          // 원본 수신 한도: 30MB (sharp가 리사이즈하기 전 원본 크기 기준)
          // 리사이즈 후 실제 저장 크기는 200~400KB로 줄어듭니다.
          if (fileData.length > 30 * 1024 * 1024) return sendJson(res, 400, { error: '파일은 30MB 이하여야 합니다.' });

          const assetId = makeId('asset');

          // ── 사진 리사이즈 처리 ─────────────────────────────────────────
          // 처리 순서: EXIF 방향 보정 → RGB 변환 → 긴 변 1280px 축소 → JPEG 품질 82 재인코딩
          // ── MIME 서버 측 검증 ──────────────────────────────────────────
          // 클라이언트가 보낸 Content-Type은 신뢰할 수 없습니다.
          // 허용된 이미지 형식만 받고, 반드시 Sharp로 재인코딩해 임의 콘텐츠를 차단합니다.
          const ALLOWED_MIME_PREFIXES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
          const mimeOk = ALLOWED_MIME_PREFIXES.some(m => fileMime.startsWith(m));
          if (!mimeOk) return sendJson(res, 400, { error: `허용되지 않는 파일 형식입니다(${fileMime}). JPEG·PNG·WEBP·GIF만 업로드할 수 있습니다.` });

          let processedData = fileData;
          let processedMime = fileMime;
          const MAX_LONG_EDGE = 1280;
          const JPEG_QUALITY = 82;

          try {
            const sharp = (await import('sharp').catch(() => null))?.default;
            if (!sharp) {
              // sharp 없으면 GIF·SVG 등 위험 형식은 거부합니다.
              if (fileMime.includes('gif') || fileMime.includes('svg') || fileMime.includes('xml')) {
                return sendJson(res, 400, { error: 'sharp가 설치되지 않아 이 파일 형식을 안전하게 처리할 수 없습니다. JPEG·PNG만 업로드하거나 npm install sharp를 실행하세요.' });
              }
            } else {
              // 모든 이미지를 Sharp로 디코딩 → JPEG로 재인코딩합니다.
              // 이 과정이 성공하면 실제 이미지 파일임이 검증됩니다.
              // SVG/HTML 등이 이미지 확장자로 위장한 경우도 여기서 차단됩니다.
              const img = sharp(fileData).rotate(); // EXIF 방향 보정
              const meta = await img.metadata();
              const w = meta.width || 0;
              const h = meta.height || 0;
              const longEdge = Math.max(w, h);

              let pipeline = img.toColorspace('srgb'); // RGB 변환
              if (longEdge > MAX_LONG_EDGE) {
                pipeline = pipeline.resize({
                  width: w >= h ? MAX_LONG_EDGE : undefined,
                  height: h > w ? MAX_LONG_EDGE : undefined,
                  fit: 'inside',
                  withoutEnlargement: true,
                });
              }
              // 출력은 항상 JPEG — 형식 통일 + GPS 등 EXIF 자동 제거
              processedData = await pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: false }).toBuffer();
              processedMime = 'image/jpeg';
              console.log(`[사진 처리] ${w}×${h} → ${longEdge > MAX_LONG_EDGE ? '1280px 축소' : '원본 유지'} | ${Math.round(fileData.length/1024)}KB → ${Math.round(processedData.length/1024)}KB`);
            }
          } catch (sharpErr) {
            // Sharp 디코딩 실패 = 유효하지 않은 이미지 파일로 판단하고 거부합니다.
            console.warn('[사진 처리 실패]', sharpErr?.message || sharpErr);
            return sendJson(res, 400, { error: '유효한 이미지 파일이 아닙니다. JPEG·PNG·WEBP 파일을 올려주세요.' });
          }

          // 리사이즈 후 최종 크기 확인 (sharp 없는 경우 원본 크기로 10MB 제한)
          if (processedData.length > 10 * 1024 * 1024) {
            return sendJson(res, 400, { error: `파일이 너무 큽니다(${Math.round(processedData.length/1024/1024)}MB). sharp 리사이즈가 작동하지 않은 것 같습니다. 사진을 직접 줄여서 올려주세요.` });
          }

          const ext = processedMime.includes('png') ? '.png' : processedMime.includes('gif') ? '.gif' : processedMime.includes('webp') ? '.webp' : '.jpg';

          // 이진 데이터를 PostgreSQL BYTEA에 저장합니다.
          await pgPool.query(
            'INSERT INTO blog_asset_files (id, tenant_id, mime_type, size_bytes, data) VALUES ($1,$2,$3,$4,$5)',
            [assetId, tenantId, processedMime, processedData.length, processedData]
          );

          // ── 영구 URL 결정 ─────────────────────────────────────────────────
          // 1순위: Cloudinary (재배포와 무관한 영구 CDN URL)
          // 2순위: Railway /photos/ 엔드포인트 (BYTEA → PostgreSQL 영구 저장)
          let publicUrl = '';
          const cloudinaryUrl = await uploadToCloudinary(processedData, processedMime, assetId);
          if (cloudinaryUrl) {
            publicUrl = cloudinaryUrl;
            console.log(`[업로드] Cloudinary 영구 URL 사용: ${assetId}`);
          } else {
            const host = req.headers.host || '';
            const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '';
            const isSecure = process.env.SITE_URL || railwayDomain || host.includes('railway.app') || host.includes('howtom');
            const baseUrl = (process.env.SITE_URL || railwayDomain || `${isSecure ? 'https' : 'http'}://${host}`).replace(/\/$/, '');
            publicUrl = `${baseUrl}/photos/${assetId}${ext}`;
            if (!cloudinaryConfigured()) {
              console.warn(`[업로드] Cloudinary 미설정 — Railway URL 사용(재배포 시 잠깐 끊길 수 있음): ${publicUrl}`);
            }
          }

          const row = {
            assetId, advertiserId,
            name: cleanText(fields.name || fileName || '사진', 200),
            url: publicUrl, // https:// 실제 주소 — base64 아님
            tags: (fields.tags || '').split(',').map(t => t.trim()).filter(Boolean),
            caption: cleanText(fields.caption || '', 500),
            createdAt: new Date().toISOString(),
          };
          await pgPool.query(`INSERT INTO blog_assets (id, tenant_id, data) VALUES ($1,$2,$3)`, [assetId, tenantId, JSON.stringify(row)]);
          return sendJson(res, 201, row);
        }

        // ── 사진 삭제 ──────────────────────────────────────────────────────
        const assetDeleteMatch = pathname.match(/^\/api\/blog\/assets\/([^/]+)$/);
        if (assetDeleteMatch && req.method === 'PATCH') {
          const assetId = assetDeleteMatch[1];
          const cur = await pgPool.query('SELECT data FROM blog_assets WHERE tenant_id=$1 AND id=$2', [tenantId, assetId]);
          if (!cur.rows.length) {
            // 자산 메뉴에서 등록한 이미지면 content_assets를 고칩니다.
            const ca = await pgPool.query(`SELECT advertiser_id::text as "advertiserId" FROM content_assets WHERE tenant_id=$1 AND id=$2 AND asset_type='image'`, [tenantId, assetId]);
            if (!ca.rows[0]) return sendJson(res, 404, { error: '자산을 찾을 수 없습니다.' });
            if (ca.rows[0].advertiserId ? !ctxCanAccessAdvertiser(payload, ca.rows[0].advertiserId) : payload.advertiserIds !== null) return sendJson(res, 403, { error: '이 자산에 접근할 권한이 없습니다.' });
            const b = await readJson(req);
            const sets = []; const vals = [tenantId, assetId];
            if (b.name !== undefined) { vals.push(cleanText(String(b.name), 200)); sets.push(`name=$${vals.length}`); }
            if (Array.isArray(b.tags)) { vals.push(b.tags.map(t => cleanText(String(t), 60)).filter(Boolean)); sets.push(`tags=$${vals.length}`); }
            if (b.caption !== undefined) { vals.push(cleanText(String(b.caption), 1000) || null); sets.push(`memo=$${vals.length}`); }
            if (sets.length) await pgPool.query(`UPDATE content_assets SET ${sets.join(', ')} WHERE tenant_id=$1 AND id=$2`, vals);
            const rows = await listStudioImageAssets(tenantId, null);
            return sendJson(res, 200, rows.find(x => x.assetId === assetId) || { assetId });
          }
          const data = cur.rows[0].data;
          if (!ctxCanAccessAdvertiser(payload, data.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          const body = await readJson(req);
          const updated = {
            ...data,
            name: cleanText(String(body.name ?? data.name), 200),
            tags: Array.isArray(body.tags) ? body.tags.map(t => cleanText(String(t), 100)).filter(Boolean) : data.tags,
            caption: cleanText(String(body.caption ?? data.caption ?? ''), 500),
          };
          await pgPool.query('UPDATE blog_assets SET data=$1 WHERE tenant_id=$2 AND id=$3', [JSON.stringify(updated), tenantId, assetId]);
          return sendJson(res, 200, updated);
        }
        if (assetDeleteMatch && req.method === 'DELETE') {
          const assetId = assetDeleteMatch[1];
          const cur = await pgPool.query('SELECT data FROM blog_assets WHERE tenant_id=$1 AND id=$2', [tenantId, assetId]);
          if (!cur.rows.length) {
            // 자산 메뉴 이미지: content_assets와 저장 파일을 함께 지웁니다.
            const ca = await pgPool.query(`SELECT advertiser_id::text as "advertiserId" FROM content_assets WHERE tenant_id=$1 AND id=$2 AND asset_type='image'`, [tenantId, assetId]);
            if (!ca.rows[0]) return sendJson(res, 404, { error: '자산을 찾을 수 없습니다.' });
            if (ca.rows[0].advertiserId ? !ctxCanAccessAdvertiser(payload, ca.rows[0].advertiserId) : payload.advertiserIds !== null) return sendJson(res, 403, { error: '이 자산에 접근할 권한이 없습니다.' });
            await pgPool.query('DELETE FROM content_assets WHERE tenant_id=$1 AND id=$2', [tenantId, assetId]);
            await pgPool.query('DELETE FROM blog_asset_files WHERE id=$1 AND tenant_id=$2', [assetId, String(tenantId)]).catch(() => {});
            return sendJson(res, 200, { ok: true });
          }
          const data = cur.rows[0].data;
          if (!ctxCanAccessAdvertiser(payload, data.advertiserId)) return sendJson(res, 403, { error: '이 광고주에 접근할 권한이 없습니다.' });
          // base64 저장 방식에서는 파일시스템에 별도 파일이 없으므로 DB 레코드만 삭제합니다.
          // 현재는 BYTEA 방식이므로 blog_assets와 blog_asset_files를 트랜잭션으로 함께 삭제합니다.
          // 이렇게 해야 /photos/:id URL이 삭제 후에도 계속 응답하는 문제를 막을 수 있습니다.
          const pgClient = await pgPool.connect();
          try {
            await pgClient.query('BEGIN');
            await pgClient.query('DELETE FROM blog_asset_files WHERE id=$1 AND tenant_id=$2', [assetId, tenantId]);
            await pgClient.query('DELETE FROM blog_assets WHERE tenant_id=$1 AND id=$2', [tenantId, assetId]);
            await pgClient.query('COMMIT');
          } catch (delErr) {
            await pgClient.query('ROLLBACK');
            throw delErr;
          } finally {
            pgClient.release();
          }
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { error: '현재 단계에서 제공하지 않는 API입니다.' });
    }

    serveStatic(pathname, res);
  } catch (error) {
    console.error('[Content Studio]', error);
    sendJson(res, 500, { error: error instanceof Error ? error.message : '서버 오류가 발생했습니다.' });
  }
});

// ============================================================
// 레퍼런스 자동 수집 Worker (PHASE 4)
// ------------------------------------------------------------
// 별도 서비스로 분리하지 않고, 유니버스의 자동 동기화와 같은 방식으로 이 서버 프로세스
// 안에서 정해진 시간마다 실행합니다. 수집이 느리거나 하나 실패해도 웹 화면 응답에는
// 영향을 주지 않도록, 흐름을 절대 막지 않고(non-blocking) 에러를 전부 잡아서 넘어갑니다.
// ============================================================
// ── 매일 자동 블로그 글 ──────────────────────────────────────────────────────
// 광고주별로 업종·메인 키워드·하루 글 수·준비 시각을 정해 두면, 매일 그 시각(한국시간)에
// 주제를 돌려 가며 블로그 초안을 미리 만들어 둡니다. 네이버는 글쓰기 API가 없어서 발행은
// 사람이 '매일 자동 글' 화면에서 복사해 붙여넣습니다.
// - 글 생성은 기존 블로그 생성과 같은 경로(오토포스트 Pro)와 같은 HOWTOM 월 한도를 씁니다.
// - 오토포스트 Pro 기본 제공량을 넘으면 초과 과금에 자동으로 동의하지 않고 그날은 멈춥니다.
// - 같은 날·같은 순번의 글은 고정된 키(daily-계획-날짜-순번)로 만들어 두 번 생기지 않습니다.
const DAILY_MAX_PER_DAY = 3;
const DAILY_HOUR_MIN = 5;
const DAILY_HOUR_MAX = 12;
const DAILY_MAX_ATTEMPTS = 3; // 실패했을 때 같은 날 다시 시도하는 횟수(1시간 간격)

async function ensureBlogDailyTables() {
  if (!pgPool) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS blog_daily_plans (
      id TEXT PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      advertiser_id UUID NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(tenant_id, advertiser_id)
    );
  `);
}

/** 광고주 1곳만 보는 계정(광고주 계정, 광고주 담당 팀원)은 계약·구독에서 '자동화 사용'이 켜져 있어야 합니다.
 * 대표·관리자·여러 광고주를 담당하는 직원은 항상 쓸 수 있습니다(유니버스 자동화 규칙과 같습니다). */
async function dailyAutomationAllowed(payload, advertiserId) {
  if (payload.type === 'owner') return true;
  if (payload.type !== 'advertiser' && !payload.advertiserScopeId) return true;
  const r = await pgPool.query('SELECT entitlements FROM advertiser_subscriptions WHERE advertiser_id::text=$1 LIMIT 1', [advertiserId]).catch(() => ({ rows: [] }));
  return r.rows[0]?.entitlements?.automationEnabled === true;
}
const DAILY_PAID_NOTICE = '매일 자동 글은 자동화 기능이라 유료 플랜 가입이 필요해요. 담당 매니저에게 문의해 주세요.';

function normalizeDailyPlanInput(body, current = {}) {
  const perDay = Math.min(DAILY_MAX_PER_DAY, Math.max(1, Math.round(Number(body.perDay ?? current.perDay ?? 1)) || 1));
  const hourKst = Math.min(DAILY_HOUR_MAX, Math.max(DAILY_HOUR_MIN, Math.round(Number(body.hourKst ?? current.hourKst ?? 7)) || 7));
  const length = ['short', 'medium', 'long', 'auto'].includes(body.length) ? body.length : (current.length || 'medium');
  const customTopics = Array.isArray(body.customTopics)
    ? [...new Set(body.customTopics.map(t => cleanText(t, 80)).filter(Boolean))].slice(0, 50)
    : (current.customTopics || []);
  return {
    ...current,
    industry: cleanText(body.industry ?? current.industry ?? '', 60),
    keyword: cleanText(body.keyword ?? current.keyword ?? '', 60),
    region: cleanText(body.region ?? current.region ?? '', 30),
    perDay, hourKst, length, customTopics,
    enabled: body.enabled === undefined ? Boolean(current.enabled ?? true) : Boolean(body.enabled),
  };
}

function dailyAnglesFor(plan, advertiser) {
  const industryCode = mapIndustryToAutopostCode({ ...advertiser, industry: plan.industry || advertiser.industry });
  return buildAngles({ ...plan, keyword: plan.keyword || plan.industry || advertiser.industry, advertiserName: advertiser.name, industryCode });
}

async function dailyPlanView(tenantId, row, advertiser) {
  const plan = row.data || {};
  const { date } = kstNow();
  const angles = advertiser ? dailyAnglesFor(plan, advertiser) : [];
  const today = await pgPool.query(
    `SELECT count(*)::int AS n FROM blog_projects WHERE tenant_id=$1 AND data->'dailyPlan'->>'planId'=$2 AND data->'dailyPlan'->>'date'=$3`,
    [tenantId, row.id, date]).catch(() => ({ rows: [{ n: 0 }] }));
  return {
    planId: row.id, advertiserId: row.advertiser_id, advertiserName: advertiser?.name || '',
    industry: plan.industry || '', keyword: plan.keyword || '', region: plan.region || '',
    perDay: plan.perDay || 1, hourKst: plan.hourKst || 7, length: plan.length || 'medium',
    customTopics: plan.customTopics || [], enabled: Boolean(plan.enabled),
    lastRun: plan.lastRun || null, madeCount: (plan.history || []).length, todayCount: today.rows[0]?.n || 0,
    totalTopics: angles.length,
    nextTopics: previewAngles(angles, plan.history || [], plan.round || 1, 5).map(a => ({ label: a.label, keyword: a.keyword })),
  };
}

/** 글 한 편을 만듭니다. idempotencyKey가 같으면 다시 불러도 두 번 만들지 않습니다. */
async function runDailyPost(tenantId, planId, idempotencyKey, dateKey) {
  const planRes = await pgPool.query('SELECT id, advertiser_id::text AS advertiser_id, data FROM blog_daily_plans WHERE tenant_id=$1 AND id=$2', [tenantId, planId]);
  const planRow = planRes.rows[0];
  if (!planRow) return { status: 'failed', message: '설정을 찾을 수 없어요.' };
  const plan = planRow.data || {};
  const advertiserId = planRow.advertiser_id;

  const done = await pgPool.query(`SELECT id FROM blog_projects WHERE tenant_id=$1 AND data->'dailyPlan'->>'key'=$2 LIMIT 1`, [tenantId, idempotencyKey]);
  if (done.rows[0]) return { status: 'skipped', projectId: done.rows[0].id };

  const advRes = await pgPool.query('SELECT id, name, industry, business_reg_no, autopost_pro_industry FROM advertisers WHERE tenant_id=$1 AND id::text=$2', [tenantId, advertiserId]);
  const advertiser = advRes.rows[0];
  if (!advertiser) return { status: 'failed', message: '광고주를 찾을 수 없어요.' };

  // 이 키로 이미 주제를 골라 두었으면(지난 시도가 중간에 끊긴 경우) 같은 주제를 씁니다.
  const angles = dailyAnglesFor(plan, advertiser);
  const history = Array.isArray(plan.history) ? plan.history : [];
  let angle = null; let round = plan.round || 1;
  if (plan.inFlight?.key === idempotencyKey) {
    angle = angles.find(a => a.key === plan.inFlight.angleKey) || null;
    if (angle) round = plan.inFlight.round || round;
  }
  if (!angle) {
    const picked = pickNextAngle(angles, history, round);
    if (!picked) return { status: 'failed', message: '쓸 주제가 없어요. 메인 키워드를 넣어 주세요.' };
    angle = picked.angle; round = picked.round;
    await pgPool.query(`UPDATE blog_daily_plans SET data = data || $3::jsonb, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
      [tenantId, planId, JSON.stringify({ inFlight: { key: idempotencyKey, angleKey: angle.key, round } })]);
  }

  const reservation = await reserveUsage(tenantId, advertiserId, 'blog', 'generate', idempotencyKey);
  if (!reservation.reserved) {
    return { status: 'stopped', message: `이번 달 블로그 생성 한도 때문에 멈췄어요(${reservation.check?.reason || '한도 초과'}).` };
  }

  const projectId = makeId('blog');
  const existing = await pgPool.query('SELECT * FROM blog_generation_requests WHERE tenant_id=$1 AND idempotency_key=$2', [tenantId, idempotencyKey]);
  const reqRow = existing.rows[0];
  let gen = null;
  let requestProjectId = projectId;
  if (reqRow?.status === 'ai_completed' && reqRow.result) {
    gen = sanitizeDeep(reqRow.result);
    requestProjectId = reqRow.project_id || projectId;
    await confirmUsageReservation(reservation.event?.id);
  } else {
    if (reqRow?.status === 'completed') { await refundUsageReservation(reservation.event?.id); return { status: 'skipped' }; }
    const brief = {
      advertiserId, primaryKeyword: angle.keyword, length: plan.length || 'medium',
      confirmOverage: false, idempotencyKey,
    };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ advertiserId, keyword: angle.keyword, length: brief.length, daily: true })).digest('hex');
    const lock = await pgPool.query(
      `INSERT INTO blog_generation_requests (tenant_id, project_id, idempotency_key, status, brief_fingerprint, updated_at)
       VALUES ($1,$2,$3,'processing',$4,now())
       ON CONFLICT (idempotency_key) DO UPDATE SET status='processing', project_id=$2, brief_fingerprint=$4, updated_at=now()
       WHERE blog_generation_requests.status IN ('requested','failed','awaiting_overage') OR (blog_generation_requests.status='processing' AND blog_generation_requests.updated_at < now() - interval '5 minutes')
       RETURNING idempotency_key`,
      [tenantId, projectId, idempotencyKey, fingerprint]);
    if (!lock.rows.length) { await refundUsageReservation(reservation.event?.id); return { status: 'skipped', message: '같은 글을 이미 만드는 중이에요.' }; }
    try {
      const notesInfo = await buildBlogNotes(tenantId, advertiserId, buildDailyNotes(angle), []);
      brief.referenceText = notesInfo.notes;
      gen = sanitizeDeep(await callBlogGenerationProvider(brief));
      await pgPool.query(
        `UPDATE blog_generation_requests SET status='ai_completed', billing=$2, result=$3, provider_draft_id=$4, updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$5`,
        [tenantId, JSON.stringify(gen.billing || null), JSON.stringify(gen), gen.providerDraftId || null, idempotencyKey]);
      await confirmUsageReservation(reservation.event?.id);
    } catch (error) {
      // 자동 실행은 초과 과금에 절대 동의하지 않습니다. 동의 대기 상태로도 남기지 않고 실패로 둡니다.
      await pgPool.query(`UPDATE blog_generation_requests SET status='failed', updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]).catch(() => {});
      await refundUsageReservation(reservation.event?.id);
      if (error?.code === 'overage_confirm_required') {
        return { status: 'stopped', message: '오토포스트 Pro 기본 제공량을 다 써서 멈췄어요. 초과 과금에는 자동으로 동의하지 않아요.' };
      }
      return { status: 'failed', message: `글 생성 실패: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
    }
  }

  const stamp = new Date().toISOString();
  const row = {
    projectId: requestProjectId, advertiserId, advertiserName: advertiser.name || '',
    industry: plan.industry || advertiser.industry || '', platform: '네이버 블로그', contentType: '정보형 블로그', purpose: '정보 제공',
    primaryKeyword: angle.keyword, secondaryKeywords: [], region: plan.region || '', targetLength: 1300, tone: '광고주 문체 자동 적용', referenceText: '',
    options: { style: true, advertiserInfo: true, photos: true, compliance: true, seo: true, medical: false },
    titleOptions: gen.titles || [], selectedTitle: gen.titles?.[0] || '', blocks: gen.blocks || [], status: 'review',
    complianceStatus: 'not-reviewed', medicalReview: { required: null, status: 'not-reviewed', reviewNumber: '', reviewedAt: '', locked: false },
    seoScore: 0, complianceIssues: [], assetIds: [], publishStatus: 'draft', scheduledAt: '', publishedUrl: '',
    billing: gen.billing || null, providerDraftId: gen.providerDraftId || null, tags: gen.tags || [], tagsText: gen.tagsText || '', metaDescription: gen.metaDescription || '',
    autopostCompliance: null,
    dailyPlan: { planId, key: idempotencyKey, date: dateKey, topicKey: angle.key, topicLabel: angle.label, seenAt: null },
    createdAt: stamp, updatedAt: stamp,
  };
  await pgPool.query(`INSERT INTO blog_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
    [row.projectId, tenantId, advertiser.id, JSON.stringify(row)]);
  await pgPool.query(`UPDATE blog_generation_requests SET status='completed', completed_at=now(), updated_at=now() WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey]);
  const nextHistory = [...history, { key: angle.key, round, date: dateKey, projectId: row.projectId }].slice(-300);
  await pgPool.query(`UPDATE blog_daily_plans SET data = (data - 'inFlight') || $3::jsonb, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
    [tenantId, planId, JSON.stringify({ history: nextHistory, round })]);
  return { status: 'created', projectId: row.projectId, topic: angle.label };
}

const dailyRunning = new Set();
/** 오늘 몫(하루 글 수)을 채웁니다. extraKey를 주면 오늘 몫과 별도로 1편을 더 만듭니다. */
async function runDailyPlanToday(tenantId, planId, { extraKey = '' } = {}) {
  if (dailyRunning.has(planId)) return { status: 'busy', message: '이미 글을 만드는 중이에요.' };
  dailyRunning.add(planId);
  try {
    const { date } = kstNow();
    const r = await pgPool.query('SELECT data FROM blog_daily_plans WHERE tenant_id=$1 AND id=$2', [tenantId, planId]);
    const plan = r.rows[0]?.data;
    if (!plan) return { status: 'failed', message: '설정을 찾을 수 없어요.' };
    const keys = extraKey
      ? [`daily-${planId}-${date}-x-${crypto.createHash('sha256').update(extraKey).digest('hex').slice(0, 12)}`]
      : Array.from({ length: plan.perDay || 1 }, (_, i) => `daily-${planId}-${date}-${i}`);
    const results = [];
    for (const key of keys) {
      const out = await runDailyPost(tenantId, planId, key, date).catch(error => ({ status: 'failed', message: error?.message || String(error) }));
      results.push(out);
      if (out.status === 'stopped') break;
    }
    const created = results.filter(x => x.status === 'created').length;
    const failed = results.filter(x => x.status === 'failed').length;
    const stopped = results.find(x => x.status === 'stopped');
    const countRes = await pgPool.query(
      `SELECT count(*)::int AS n FROM blog_projects WHERE tenant_id=$1 AND data->'dailyPlan'->>'planId'=$2 AND data->'dailyPlan'->>'date'=$3 AND data->'dailyPlan'->>'key' NOT LIKE '%-x-%'`,
      [tenantId, planId, date]);
    const prev = plan.lastRun?.date === date ? plan.lastRun : null;
    const lastRun = {
      date, at: new Date().toISOString(), created, failed,
      complete: (countRes.rows[0]?.n || 0) >= (plan.perDay || 1),
      stopped: Boolean(stopped) || Boolean(prev?.stopped && !extraKey),
      attempts: extraKey ? (prev?.attempts || 0) : (prev?.attempts || 0) + 1,
      message: stopped?.message || results.find(x => x.status === 'failed')?.message || '',
    };
    await pgPool.query(`UPDATE blog_daily_plans SET data = data || $3::jsonb, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, planId, JSON.stringify({ lastRun })]);
    console.log(`[매일 자동 글] ${planId} ${date}${extraKey ? ' (1편 더)' : ''}: 새 글 ${created}편, 실패 ${failed}${stopped ? `, 멈춤: ${stopped.message}` : ''}${!stopped && lastRun.message ? `, 이유: ${lastRun.message.slice(0, 200)}` : ''}`);
    return { status: 'done', created, failed, stopped: Boolean(stopped), message: lastRun.message, results };
  } finally {
    dailyRunning.delete(planId);
  }
}

/** 매분 확인해서, 준비 시각이 지났는데 오늘 몫을 다 못 만든 설정을 실행합니다.
 * 서버가 그 시각에 꺼져 있었어도 켜지면 그날 안에 따라잡습니다. 실패하면 1시간 뒤 다시(하루 3번까지). */
let dailyTickBusy = false;
async function dailyPlansTick() {
  if (dailyTickBusy || !pgPool) return;
  dailyTickBusy = true;
  try {
    const tenantId = await getCurrentTenantId();
    if (!tenantId || !blogGenerationConfigured()) return;
    const { date, hour } = kstNow();
    const plans = await pgPool.query(`SELECT id, data FROM blog_daily_plans WHERE tenant_id=$1 AND (data->>'enabled')::boolean IS TRUE ORDER BY created_at`, [tenantId]);
    for (const p of plans.rows) {
      const plan = p.data || {};
      if (hour < (plan.hourKst || 7)) continue;
      const last = plan.lastRun?.date === date ? plan.lastRun : null;
      if (last) {
        if (last.complete || last.stopped || (last.attempts || 0) >= DAILY_MAX_ATTEMPTS) continue;
        if (Date.now() - new Date(last.at).getTime() < 60 * 60 * 1000) continue;
      }
      console.log(`[매일 자동 글] ${p.id} ${date}: 예약 실행 시작${last ? ` (${(last.attempts || 0) + 1}번째 시도)` : ''}`);
      await runDailyPlanToday(tenantId, p.id).catch(error => console.error('[매일 자동 글] 실행 오류:', error?.message || error));
    }
  } catch (error) {
    console.error('[매일 자동 글] 확인 오류:', error?.message || error);
  } finally {
    dailyTickBusy = false;
  }
}
if (pgPool) {
  setInterval(() => { dailyPlansTick(); }, 60_000);
  console.log(`[매일 자동 글] 스케줄러 시작 - 1분마다 준비 시각이 된 설정을 확인합니다.`);
}

function dailyPostView(row, advertiserName) {
  const d = row.data || {};
  return {
    projectId: row.id, advertiserId: d.advertiserId, advertiserName: advertiserName || d.advertiserName || '',
    date: d.dailyPlan?.date || '', topicLabel: d.dailyPlan?.topicLabel || '', seenAt: d.dailyPlan?.seenAt || null,
    title: d.selectedTitle || '', titleOptions: d.titleOptions || [], blocks: d.blocks || [], tags: d.tags || [], tagsText: d.tagsText || '',
    keyword: d.primaryKeyword || '', status: d.status || 'review', publishedUrl: d.publishedUrl || '', publishedAt: d.publishedAt || null,
    createdAt: d.createdAt || '',
  };
}

let referenceWorkerStatus = { lastRunAt: null, lastResult: null };

/** 등록된 경쟁 브랜드를 전부 순회하며, 새 광고는 저장하고 기존 광고는 게재 상태를 갱신합니다. */
async function runReferenceWorkerCycle() {
  if (!pgPool || !adLibraryConfigured()) {
    console.log('[레퍼런스 수집 Worker] DB 또는 Meta 광고 라이브러리 연동이 없어 건너뜁니다.');
    return;
  }
  const competitors = await pgPool.query(`SELECT id, tenant_id, advertiser_id::text as advertiser_id, brand_name, page_name FROM reference_competitors`);
  console.log(`[레퍼런스 수집 Worker] 시작 - 경쟁 브랜드 ${competitors.rows.length}개`);
  let newCount = 0, updatedCount = 0, failedCount = 0;
  for (const c of competitors.rows) {
    try {
      const results = await searchMetaAdLibrary({ keyword: c.page_name || c.brand_name });
      for (const r of results) {
        const existing = await pgPool.query(`SELECT id FROM content_references WHERE tenant_id=$1 AND platform='meta' AND external_id=$2`, [c.tenant_id, r.externalId]);
        if (existing.rows[0]) {
          // 이미 저장된 광고면 게재 상태(운영 중/종료, 게재일수)만 최신으로 갱신합니다. 문구 등 나머지 내용은 사용자가 저장한 그대로 둡니다.
          await pgPool.query(`UPDATE content_references SET is_active=$3, flight_days=$4, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [existing.rows[0].id, c.tenant_id, r.isActive, r.flightDays]);
          updatedCount++;
        } else {
          // 새로 발견된 경쟁사 광고는 자동으로 레퍼런스로 저장합니다.
          const id = makeId('ref');
          await pgPool.query(
            `INSERT INTO content_references (id, tenant_id, advertiser_id, platform, external_id, page_name, is_competitor, body, headline, description, cta, ad_snapshot_url, start_date, is_active, flight_days)
             VALUES ($1,$2,$3,'meta',$4,$5,true,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [id, c.tenant_id, c.advertiser_id, r.externalId, r.pageName, r.body, r.headline, r.description, r.cta, r.adSnapshotUrl, r.startDate, r.isActive, r.flightDays]
          );
          newCount++;
        }
      }
    } catch (error) {
      failedCount++;
      console.error(`[레퍼런스 수집 Worker 실패] ${c.brand_name}:`, error?.message || error);
    }
    // Meta API 요청이 한꺼번에 몰리지 않도록 브랜드 사이에 약간의 간격을 둡니다.
    await new Promise(r => setTimeout(r, 1000));
  }
  console.log(`[레퍼런스 수집 Worker] 완료 - 신규 ${newCount}건, 갱신 ${updatedCount}건, 실패 ${failedCount}개 브랜드`);
  referenceWorkerStatus = { lastRunAt: new Date().toISOString(), lastResult: { competitors: competitors.rows.length, newCount, updatedCount, failedCount } };
}

/** 하루 2번(한국시간 08시, 20시)에 레퍼런스 자동 수집을 실행합니다. 광고 라이브러리는 하루 단위로
 * 갱신되는 데이터라 성과 동기화만큼 자주 돌 필요는 없습니다. */
const REFERENCE_WORKER_HOURS_KST = [8, 20];
let lastReferenceWorkerKey = '';
function scheduleReferenceWorker() {
  setInterval(() => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const get = (type) => parts.find(p => p.type === type)?.value;
    const hour = Number(get('hour')); const minute = Number(get('minute'));
    const dateKey = `${get('year')}-${get('month')}-${get('day')}-${hour}`;
    if (minute === 0 && REFERENCE_WORKER_HOURS_KST.includes(hour) && lastReferenceWorkerKey !== dateKey) {
      lastReferenceWorkerKey = dateKey;
      console.log(`[레퍼런스 수집 Worker] 예약 시각 도달: 한국시간 ${hour}시`);
      runReferenceWorkerCycle().catch(error => console.error('[레퍼런스 수집 Worker] 처리되지 않은 오류:', error?.message || error));
    }
  }, 60_000);
  console.log(`[레퍼런스 수집 Worker] 스케줄러 시작 - 매일 한국시간 ${REFERENCE_WORKER_HOURS_KST.join(', ')}시에 자동 실행됩니다.`);
}
if (pgPool) scheduleReferenceWorker();

// 저장소 content/blog 폴더의 글을 제작물 보관함에 저장합니다(글마다 한 번만).
async function runContentInbox() {
  const tenantId = await getCurrentTenantId();
  if (!tenantId) return;
  // 표가 아직 없는 첫 실행에서도 순서가 어긋나지 않게 먼저 확인합니다.
  await ensureBlogTables();
  await ensureAssetTables();
  await importContentInbox({
    pool: pgPool, tenantId, rootDir: path.join(__dirname, 'content', 'blog'),
    storeImage: (tenant, id, file) => storeUploadedImage({ headers: { host: 'studio.howtom.co.kr' } }, tenant, id, file),
  });
}
if (pgPool) runContentInbox().catch(error => console.error('[콘텐츠 우편함] 실행 실패:', error?.message || error));

server.listen(PORT, '0.0.0.0', () => console.log(`[HOWTOM Content Studio] listening on :${PORT}`));
process.on('SIGTERM', async () => { try { await pgPool?.end(); } catch {} server.close(() => process.exit(0)); });
