/**
 * 자체 AI 블로그 초안: 지시문·응답 확인·초안 보관 규칙 테스트.
 * lib/ownBlogDraft.mjs 의 실제 구현을 import 합니다.
 */
import { describe, expect, it } from 'vitest';
// @ts-ignore - 순수 JS 모듈
import { activeDraftOf, buildOwnDraftPrompt, mergeDrafts, parseOwnDraft } from '../../lib/ownBlogDraft.mjs';

const long = '이사 전날에는 냉장고를 비우고 귀중품을 따로 챙겨 두면 당일에 훨씬 수월합니다. '.repeat(6);
const good = {
  titles: ['포장이사 준비 순서', '포장이사 전날 할 일'], intro: ['도입 문장입니다.'],
  sections: [
    { heading: '짐 <정리>', paragraphs: [long], bullets: ['버릴 것', '챙길 것'], photoId: 'p1' },
    { heading: '당일', paragraphs: ['같은 사진을 또 고른 경우'], bullets: [], photoId: 'p1' },
    { heading: '없는 사진', paragraphs: ['목록에 없는 사진 id'], bullets: [], photoId: 'ghost' },
  ],
  faq: [{ question: '언제 예약하나요?', answer: '한 달 전이 좋습니다.' }], closing: ['문의해 주세요.'],
  tags: ['#포장이사', '이사 준비', '포장이사'], metaDescription: '요약',
};
const photos = [{ id: 'p1', tags: '트럭', url: 'https://img.test/a.jpg' }];

describe('자체 AI 초안 지시문', () => {
  it('업종 규정과 광고주 자료, 문체를 담는다', () => {
    const { system, user } = buildOwnDraftPrompt({
      advertiserName: '가나의원', industryCode: 'medical', keyword: '도수치료', secondaryKeywords: ['허리 통증'], region: '분당',
      length: 'long', notes: '평일 야간 진료', style: { tone: '차분하게', prohibitedPhrases: ['완치'], sourceTexts: [long] }, photos,
    });
    expect(system).toContain('의료광고 규정');
    for (const t of ['도수치료', '1,800~2,400자', '허리 통증', '분당', '평일 야간 진료', '차분하게', '완치', '<기존글>', 'id=p1']) expect(user).toContain(t);
  });
  it('등록되지 않은 업종도 지시문을 만든다', () => {
    const { system, user } = buildOwnDraftPrompt({ keyword: '인테리어', industryCode: '' });
    expect(system).not.toContain('규정:');
    expect(user).toContain('인테리어');
  });
});

describe('자체 AI 응답 처리', () => {
  it('HTML을 이스케이프하고, 사진은 목록에 있는 것만 한 번씩 넣는다', () => {
    const d = parseOwnDraft(JSON.stringify(good), photos);
    expect(d.bodyHtml).toContain('<h2>짐 &lt;정리&gt;</h2>');
    expect(d.bodyHtml.match(/<img /g)).toHaveLength(1);
    expect(d.bodyHtml).toContain('<li>버릴 것</li>');
    expect(d.tags).toEqual(['포장이사', '이사준비']);
    expect(d.tagsText).toBe('#포장이사 #이사준비');
  });
  it('깨진 응답이나 너무 짧은 글은 저장하지 않는다', () => {
    expect(() => parseOwnDraft('글을 쓸 수 없습니다')).toThrow('읽지 못했습니다');
    expect(() => parseOwnDraft(JSON.stringify({ ...good, sections: [] }))).toThrow('끝까지 쓰지 못했습니다');
  });
});

describe('두 초안 보관', () => {
  const gen = { titles: ['새 글'], blocks: [{ blockId: 'n', type: 'html', text: '새' }], tags: [] };
  it('기존 오토포스트 글을 고친 내용 그대로 남긴다', () => {
    const project = { providerDraftId: 'd1', selectedTitle: '고친 제목', titleOptions: ['원래'], blocks: [{ blockId: 'o', type: 'html', text: '고친 본문' }] };
    const drafts = mergeDrafts(project, 'own', gen, 't');
    expect(drafts.autopost).toMatchObject({ title: '고친 제목', providerDraftId: 'd1', blocks: project.blocks });
    expect(drafts.own.title).toBe('새 글');
  });
  it('같은 쪽에서 다시 만들면 그 칸만 바뀐다', () => {
    const drafts = mergeDrafts({ activeDraft: 'own', blocks: [{ text: '전' }], drafts: { autopost: { title: 'A' }, own: { title: 'B' } } }, 'own', gen, 't');
    expect(drafts.autopost.title).toBe('A');
    expect(drafts.own.title).toBe('새 글');
  });
  it('직접 쓴 글은 어느 쪽 초안으로도 보지 않는다', () => {
    expect(activeDraftOf({ blocks: [{ text: '직접' }] })).toBeNull();
  });
});
