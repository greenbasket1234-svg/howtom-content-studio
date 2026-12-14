/**
 * 매일 자동 블로그 글: 주제 돌리기 규칙 테스트.
 * lib/blogDailyTopics.mjs 의 실제 구현을 import 합니다.
 */
import { describe, expect, it } from 'vitest';
// @ts-ignore - 순수 JS 모듈
import { buildAngles, pickNextAngle, previewAngles, buildDailyNotes, kstNow, DAILY_FACT_RULES } from '../../lib/blogDailyTopics.mjs';

const plan = { industry: '포장이사', keyword: '포장이사', region: '', advertiserName: '다방이사', industryCode: 'moving' };
const dec = new Date('2026-12-15T00:00:00Z');

describe('매일 자동 글 주제', () => {
  it('이사 업종은 이사 주제 목록을 쓰고 키가 겹치지 않는다', () => {
    const angles = buildAngles(plan, dec);
    expect(angles.length).toBeGreaterThanOrEqual(20);
    expect(new Set(angles.map((a: any) => a.key)).size).toBe(angles.length);
    expect(angles.some((a: any) => a.key === 'season-winter')).toBe(true);
    expect(angles.every((a: any) => a.keyword.includes('{') === false)).toBe(true);
  });
  it('한 회차 안에서는 같은 주제를 다시 쓰지 않는다', () => {
    const angles = buildAngles(plan, dec);
    let history: any[] = []; let round = 1; const keys: string[] = [];
    for (let i = 0; i < angles.length; i++) {
      const p = pickNextAngle(angles, history, round);
      keys.push(p.angle.key); round = p.round; history = [...history, { key: p.angle.key, round }];
    }
    expect(new Set(keys).size).toBe(angles.length);
    expect(round).toBe(1);
  });
  it('다 쓰면 다음 회차로 넘어가고 최근 7편 주제는 건너뛴다', () => {
    const angles = buildAngles(plan, dec);
    const history = angles.map((a: any) => ({ key: a.key, round: 1 }));
    const p = pickNextAngle(angles, history, 1);
    expect(p.round).toBe(2);
    expect(history.slice(-7).map((h: any) => h.key)).not.toContain(p.angle.key);
  });
  it('직접 넣은 주제가 먼저 온다', () => {
    const angles = buildAngles({ ...plan, customTopics: ['겨울 이사 이벤트 안내'] }, dec);
    expect(pickNextAngle(angles, [], 1).angle.keyword).toBe('겨울 이사 이벤트 안내');
  });
  it('미리 보기는 서로 다른 주제 5개', () => {
    const list = previewAngles(buildAngles(plan, dec), [], 1, 5);
    expect(new Set(list.map((a: any) => a.key)).size).toBe(5);
  });
  it('참고자료는 사실 규칙으로 시작하고 1,000자를 넘지 않는다', () => {
    const angle = buildAngles(plan, dec)[0];
    const notes = buildDailyNotes(angle, 'x'.repeat(5000));
    expect(notes.startsWith(DAILY_FACT_RULES)).toBe(true);
    expect(notes.length).toBeLessThanOrEqual(1000);
  });
  it('한국 시간 날짜와 시를 계산한다', () => {
    expect(kstNow(new Date('2026-12-14T22:30:00Z'))).toEqual({ date: '2026-12-15', hour: 7 });
  });
});
