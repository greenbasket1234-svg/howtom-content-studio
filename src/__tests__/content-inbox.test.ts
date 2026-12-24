import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 타입 선언이 없는 서버 모듈
import { buildProject, parseBody } from '../../lib/contentInbox.mjs';

type Block = { blockId: string; type: string; title: string; text: string; assetId?: string };

describe('콘텐츠 우편함', () => {
  it('소제목, 사진, 문단으로 나누고 문단 사이 빈 줄을 지킨다', () => {
    const blocks: Block[] = parseBody('[사진 1]\n\n첫 문단\n\n둘째 문단\n\n\n■ 소제목\n\n내용\n[사진 2]\n\n끝', 'a', ['x', 'y']);
    expect(blocks.map(b => b.type)).toEqual(['image', 'paragraph', 'h2', 'image', 'paragraph']);
    expect(blocks[1].text).toBe('첫 문단\n\n둘째 문단');
    expect(blocks[2]).toMatchObject({ title: '소제목', text: '내용' });
    expect(blocks[3].assetId).toBe('y');
    expect(new Set(blocks.map(b => b.blockId)).size).toBe(5);
  });
  it('없는 사진을 가리키면 저장하지 않는다', () => { expect(() => parseBody('[사진 3]', 'a', ['x'])).toThrow('사진 3'); });
  it('발행 주소가 있으면 발행 완료, 없으면 발행 준비', () => {
    const make = (publishedUrl: string) => buildProject({ post: { title: 't', advertiser: 'a', publishedUrl }, blocks: [], assetIds: [], projectId: 'p', advertiserId: '1', now: 'n' }).status;
    expect(make('https://blog.naver.com/x/1')).toBe('published');
    expect(make('')).toBe('publish-ready');
  });
  it('저장소에 든 글은 모두 읽을 수 있고 사진을 빠짐없이 쓴다', () => {
    for (const slug of readdirSync('content/blog')) {
      const post = JSON.parse(readFileSync(`content/blog/${slug}/post.json`, 'utf8'));
      const ids = post.images.map((i: { file: string }) => { expect(readFileSync(`content/blog/${slug}/${i.file}`).length).toBeGreaterThan(1000); return i.file; });
      const used = (parseBody(readFileSync(`content/blog/${slug}/body.txt`, 'utf8'), slug, ids) as Block[]).filter(b => b.assetId).map(b => b.assetId);
      expect(used).toEqual(ids);
    }
  });
});
