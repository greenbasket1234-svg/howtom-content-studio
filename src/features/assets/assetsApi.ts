import { apiFetch } from '../../context/AuthContext';

export type AssetType = 'image' | 'video' | 'document';
export type ContentAsset = { id: string; advertiserId: string | null; advertiserName?: string | null; assetType: AssetType; name: string; url: string | null; tags: string[]; memo?: string | null; content?: string | null; warning?: string; createdAt: string };

export const assetsApi = {
  list: (assetType: AssetType, advertiserId?: string) => apiFetch<ContentAsset[]>(`/api/assets?type=${assetType}${advertiserId ? `&advertiserId=${encodeURIComponent(advertiserId)}` : ''}`),
  create: (body: { assetType: AssetType; name: string; url?: string; advertiserId?: string; tags?: string[]; memo?: string; content?: string }) => apiFetch<ContentAsset>('/api/assets', { method: 'POST', body: JSON.stringify(body) }),
  /** 이미지·문서 파일을 직접 올립니다. 이미지는 서버에서 리사이즈해 저장하고, 문서는 본문 텍스트를 뽑아 저장합니다. */
  upload: async (form: FormData): Promise<ContentAsset> => {
    const token = localStorage.getItem('cs_token') || '';
    const res = await fetch('/api/assets/upload', { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form });
    if (!res.ok) { const e = await res.json().catch(() => ({ error: '업로드 실패' })); throw new Error(e.error || '업로드 실패'); }
    return res.json();
  },
  /** 문서 자산을 maxChars 이내로 요약합니다(AI 미설정 시 앞부분 축약). */
  summary: (id: string, maxChars: number) => apiFetch<{ text: string; summarized: boolean; by?: 'ai' | 'truncate' }>(`/api/assets/${encodeURIComponent(id)}/summary`, { method: 'POST', body: JSON.stringify({ maxChars }) }),
  remove: (id: string) => apiFetch<{ ok: boolean }>(`/api/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
