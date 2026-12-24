import { apiFetch } from '../../context/AuthContext';
import type { AutopostBilling, AutopostComplianceResult, AutopostSeat, BlogAsset, BlogDraftEngine, BlogProject, BlogStyleProfile } from './blogTypes';

export class OverageConfirmRequiredError extends Error {}

export type GenerateResponse = { generator: string; aiError?: string; titles: string[]; blocks: BlogProject['blocks']; billing?: AutopostBilling | null; providerDraftId?: string | null; tags?: string[]; tagsText?: string; metaDescription?: string; idempotencyKey: string; saveWarning?: string; replayed?: boolean; photoWarnings?: {id:string;url:string;why:string}[]; styleWarnings?: {index:number;label:string;matched:string[];message:string}[]; drafts?: BlogProject['drafts']; activeDraft?: BlogDraftEngine };
export type AiStatus = { configured: boolean; provider: string | null; verifiedAt?: string | null; ownAi?: { provider: string; model: string } | null };
export type SeatListItem = AutopostSeat & { advertiser_id: string; advertiser_name: string };

export const blogApi = {
  projects: () => apiFetch<BlogProject[]>('/api/blog/projects'),
  getProject: (id: string) => apiFetch<BlogProject>(`/api/blog/projects/${encodeURIComponent(id)}`),
  createProject: (body: Partial<BlogProject>) => apiFetch<BlogProject>('/api/blog/projects', { method: 'POST', body: JSON.stringify(body) }),
  patchProject: (id: string, body: Partial<BlogProject> & { unlockForRevision?: boolean }) => apiFetch<BlogProject>(`/api/blog/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteProject: (id: string) => apiFetch<{ ok: boolean }>(`/api/blog/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  async generate(body: Partial<BlogProject> & { projectId: string; confirmOverage?: boolean; idempotencyKey: string; numImages?: number; length?: 'short' | 'medium' | 'long' | 'auto'; engine?: BlogDraftEngine }) {
    try {
      return await apiFetch<GenerateResponse>('/api/blog/generate', { method: 'POST', body: JSON.stringify(body) });
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code;
      if (code === 'overage_confirm_required') throw new OverageConfirmRequiredError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  },
  aiStatus: () => apiFetch<AiStatus>('/api/blog/ai-status'),
  testAutopostProConnection: () => apiFetch<{ connected: boolean; reason: string; status?: number | null }>('/api/blog/autopost-pro/test-connection'),

  // 좌석: GET은 조회만(없으면 404, 새로 안 만듦), POST가 실제 생성입니다.
  getAutopostProSeat: (advertiserId: string) => apiFetch<AutopostSeat & { noSeat?: boolean }>(`/api/blog/autopost-pro/seat?advertiserId=${encodeURIComponent(advertiserId)}`),
  createAutopostProSeat: (advertiserId: string) => apiFetch<AutopostSeat>('/api/blog/autopost-pro/seat', { method: 'POST', body: JSON.stringify({ advertiserId }) }),
  suspendAutopostProSeat: (advertiserId: string) => apiFetch<AutopostSeat>('/api/blog/autopost-pro/seat/suspend', { method: 'POST', body: JSON.stringify({ advertiserId }) }),
  activateAutopostProSeat: (advertiserId: string) => apiFetch<AutopostSeat>('/api/blog/autopost-pro/seat/activate', { method: 'POST', body: JSON.stringify({ advertiserId }) }),
  listAutopostProSeats: () => apiFetch<{ items: SeatListItem[] }>('/api/blog/autopost-pro/seats').then(r => r.items),

  // 월 사용량·정산 (month 미지정 시 이번 달)
  autopostProUsage: (month?: string) => apiFetch<Record<string, unknown>>(`/api/blog/autopost-pro/usage${month ? `?month=${encodeURIComponent(month)}` : ''}`),

  // 오토포스트 Pro 업종별 규정검수 - HOWTOM 자체 사전점검(complianceEngine.ts)과는 별개입니다.
  autopostCompliance: (input: { industry: string; text: string; orgName?: string; projectId?: string }) =>
    apiFetch<AutopostComplianceResult>('/api/blog/compliance', { method: 'POST', body: JSON.stringify(input) }),

  style: (advertiserId: string) => apiFetch<BlogStyleProfile>(`/api/blog/styles/${encodeURIComponent(advertiserId)}`),
  saveStyle: (advertiserId: string, body: BlogStyleProfile) => apiFetch<BlogStyleProfile>(`/api/blog/styles/${encodeURIComponent(advertiserId)}`, { method: 'PUT', body: JSON.stringify(body) }),
  assets: () => apiFetch<BlogAsset[]>('/api/blog/assets'),
  addAsset: (body: Partial<BlogAsset>) => apiFetch<BlogAsset>('/api/blog/assets', { method: 'POST', body: JSON.stringify(body) }),
  /** 실제 이미지 파일을 서버에 업로드합니다. FormData로 전송합니다. */
  uploadAsset: async (form: FormData): Promise<BlogAsset> => {
    const token = localStorage.getItem('cs_token') || '';
    const res = await fetch('/api/blog/assets/upload', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
    if (!res.ok) { const e = await res.json().catch(() => ({ error: '업로드 실패' })); throw new Error(e.error || '업로드 실패'); }
    return res.json();
  },
  deleteAsset: (assetId: string) => apiFetch<{ ok: boolean }>(`/api/blog/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' }),
  updateAsset: (assetId: string, patch: { name?: string; tags?: string[]; caption?: string }) =>
    apiFetch<BlogAsset>(`/api/blog/assets/${encodeURIComponent(assetId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  // 미완료 생성 복구: 새로고침·장애 후 프로젝트의 진행 중 생성 시도를 조회합니다.
  pendingGeneration: (projectId: string) =>
    apiFetch<{ pending: { idempotencyKey: string; status: 'processing' | 'awaiting_overage'; updatedAt: string; hasResult: boolean } | null }>(
      `/api/blog/pending-generation?projectId=${encodeURIComponent(projectId)}`
    ),
};
