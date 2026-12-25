import { apiFetch } from '../../context/AuthContext';
import type { BlogBlock } from './blogTypes';

export type DailyLastRun = { date: string; at: string; created: number; failed: number; complete: boolean; stopped: boolean; attempts: number; message: string };
export type DailyPlan = {
  planId: string; advertiserId: string; advertiserName: string;
  industry: string; keyword: string; region: string;
  perDay: number; hourKst: number; length: 'short' | 'medium' | 'long' | 'auto';
  customTopics: string[]; enabled: boolean;
  lastRun: DailyLastRun | null; madeCount: number; todayCount: number; totalTopics: number;
  nextTopics: { label: string; keyword: string }[];
};
export type DailyPlanInput = Partial<Pick<DailyPlan, 'industry' | 'keyword' | 'region' | 'perDay' | 'hourKst' | 'length' | 'customTopics' | 'enabled'>>;
export type DailyPost = {
  projectId: string; advertiserId: string; advertiserName: string;
  date: string; topicLabel: string; seenAt: string | null;
  title: string; titleOptions: string[]; blocks: BlogBlock[]; tags: string[]; tagsText: string;
  keyword: string; status: string; publishedUrl: string; publishedAt: string | null; createdAt: string;
};
export type DailyRunResult = { status: string; created: number; failed: number; stopped: boolean; message: string; plan: DailyPlan };

export type ScheduleState = 'planned' | 'today' | 'late' | 'ready' | 'published' | 'deleted';
export type BlogSchedule = {
  title: string; advertiser: string; advertiserId: string; active: boolean; requestedAt: string; days: string; time: string; perPost: string;
  items: { date: string; topic: string; state: ScheduleState; title: string; projectId: string; publishedUrl: string }[];
};

/** 새 글 수 배지를 다시 불러오라고 메뉴에 알립니다. */
export const DAILY_UNSEEN_EVENT = 'howtom-daily-unseen-refresh';
export function notifyDailyUnseenChanged() { window.dispatchEvent(new Event(DAILY_UNSEEN_EVENT)); }

export const blogDailyApi = {
  plans: () => apiFetch<{ items: DailyPlan[]; generationConfigured: boolean; hours: { min: number; max: number }; maxPerDay: number }>('/api/blog/daily/plans'),
  savePlan: (advertiserId: string, body: DailyPlanInput) => apiFetch<DailyPlan>(`/api/blog/daily/plans/${encodeURIComponent(advertiserId)}`, { method: 'PUT', body: JSON.stringify(body) }),
  deletePlan: (advertiserId: string) => apiFetch<{ ok: boolean }>(`/api/blog/daily/plans/${encodeURIComponent(advertiserId)}`, { method: 'DELETE' }),
  runNow: (advertiserId: string, idempotencyKey: string) => apiFetch<DailyRunResult>(`/api/blog/daily/plans/${encodeURIComponent(advertiserId)}/run`, { method: 'POST', body: JSON.stringify({ idempotencyKey }) }),
  posts: (advertiserId?: string) => apiFetch<{ items: DailyPost[] }>(`/api/blog/daily/posts${advertiserId ? `?advertiserId=${encodeURIComponent(advertiserId)}` : ''}`).then(r => r.items),
  schedule: () => apiFetch<{ schedule: BlogSchedule | null }>('/api/blog/daily/schedule').then(r => r.schedule),
  unseen: () => apiFetch<{ count: number }>('/api/blog/daily/unseen').then(r => r.count),
  markSeen: (projectId: string) => apiFetch<{ ok: boolean }>(`/api/blog/daily/posts/${encodeURIComponent(projectId)}/seen`, { method: 'POST', body: '{}' }),
};
