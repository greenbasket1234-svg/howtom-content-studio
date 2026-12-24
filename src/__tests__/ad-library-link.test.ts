import { describe, expect, it } from 'vitest';
// @ts-ignore - 서버용 mjs 모듈
import { flightDaysFrom, parseAdLibraryLink } from '../../lib/adLibraryLink.mjs';

const URL_1 = 'https://www.facebook.com/ads/library/?id=1234567890123456';

describe('광고 라이브러리 링크', () => {
  it.each([
    URL_1,
    'https://www.facebook.com/ads/library?active_status=active&country=KR&id=1234567890123456',
    'm.facebook.com/ads/library/?id=1234567890123456',
    '1234567890123456',
    '라이브러리 ID: 1234567890123456',
  ])('광고 하나를 찾는다: %s', (input) => {
    expect(parseAdLibraryLink(input)).toEqual({ id: '1234567890123456', url: URL_1 });
  });

  it.each([
    '',
    'https://www.facebook.com/ads/library/?q=test&country=KR',
    'https://www.facebook.com/ads/library/?view_all_page_id=123456789',
    'https://facebook.com.evil.com/ads/library/?id=1234567890123456',
    'https://evilfacebook.com/ads/library/?id=1234567890123456',
    'https://www.facebook.com/howtom/posts/1234567890123456',
    'javascript:alert(1)',
  ])('거절한다: %s', (input) => {
    expect(parseAdLibraryLink(input).error).toBeTruthy();
  });
});

describe('게재일수', () => {
  const now = new Date('2026-12-23T16:00:00Z'); // 한국시간 12월 24일 01시
  it('한국 날짜로 센다', () => expect(flightDaysFrom('2026-11-24', now)).toEqual({ flightDays: 30 }));
  it('시작일이 없으면 비워 둔다', () => expect(flightDaysFrom('', now)).toEqual({ flightDays: null }));
  it('없는 날짜와 미래는 거절한다', () => {
    expect(flightDaysFrom('2026-02-30', now).error).toBeTruthy();
    expect(flightDaysFrom('2026-12-25', now).error).toBeTruthy();
  });
});
