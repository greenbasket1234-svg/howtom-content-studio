import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 타입 선언이 없는 서버 모듈
import { scheduleView } from '../../lib/blogSchedule.mjs';

const item = (date: string, slug = '') => ({ date, topic: date, slug });
const states = (items: unknown[], posts: unknown[]) => scheduleView({ active: true, items }, posts, '2026-12-31').items.map((i: { state: string }) => i.state);

describe('블로그 자동 생성 일정', () => {
  it('글이 없으면 날짜로 예정, 오늘, 늦음을 나눈다', () => {
    expect(states([item('2026-12-28'), item('2026-12-31'), item('2027-01-04')], [])).toEqual(['late', 'today', 'planned']);
  });
  it('만들어진 글은 보관함 상태를 따른다', () => {
    const posts = [
      { slug: 'a', project_id: '1', exists: true, status: 'publish-ready', published_url: '' },
      { slug: 'b', project_id: '2', exists: true, status: 'published', published_url: '' },
      { slug: 'c', project_id: '3', exists: false },
    ];
    expect(states(['a', 'b', 'c'].map(s => item('2026-12-28', s)), posts)).toEqual(['ready', 'published', 'deleted']);
  });
  it('일정 파일의 날짜 순서와 글 폴더가 맞다', () => {
    const { items } = JSON.parse(readFileSync('content/blog-schedule.json', 'utf8')) as { items: { date: string; topic: string; slug: string }[] };
    expect(items.map(i => i.date)).toEqual(items.map(i => i.date).sort());
    for (const i of items) { expect(i.date).toMatch(/^\d{4}-\d\d-\d\d$/); if (i.slug) expect(existsSync(`content/blog/${i.slug}/post.json`)).toBe(true); }
  });
});
