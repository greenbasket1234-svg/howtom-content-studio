import { describe, expect, it } from 'vitest';
import { parseAdLibraryCard } from '../features/references/parseAdLibraryCard';

const KO = `활성
라이브러리 ID: 1234567890123456
2026. 11. 1.에 게재 시작함
플랫폼
이 광고에는 여러 버전이 있습니다
드롭다운 열기
광고 상세 정보 보기
예시 브랜드
광고
이번 주까지만 무료 배송!

기간: 2026. 12. 20. ~ 12. 31.
0:00 / 0:15
WWW.EXAMPLE.COM
겨울 특가 모음
더 알아보기`;

describe('광고 글 나누기', () => {
  it('한국어 화면', () => {
    expect(parseAdLibraryCard(KO)).toEqual({
      adCount: 1, link: '1234567890123456', pageName: '예시 브랜드', startDate: '2026-11-01', isActive: true,
      body: '이번 주까지만 무료 배송!\n\n기간: 2026. 12. 20. ~ 12. 31.', headline: '겨울 특가 모음',
    });
  });
  it('영어 화면, 종료된 광고', () => {
    const r = parseAdLibraryCard('Inactive\r\nLibrary ID: 9876543210\r\nNov 1, 2026 - Nov 9, 2026\r\nPlatforms\r\nSee ad details\r\nExample\r\nSponsored\r\nFree shipping\r\nShop now');
    expect(r).toMatchObject({ link: '9876543210', pageName: 'Example', startDate: '2026-11-01', isActive: false, body: 'Free shipping' });
  });
  it("'광고' 표시가 없어도 버튼 다음 줄을 브랜드로 읽는다", () => {
    expect(parseAdLibraryCard(KO.replace('\n광고\n', '\n'))).toMatchObject({ pageName: '예시 브랜드', startDate: '2026-11-01', headline: '겨울 특가 모음' });
  });
  it('여러 광고를 복사하면 첫 광고만 읽는다', () => {
    const r = parseAdLibraryCard(`${KO}\n${KO.replace('1234567890123456', '2222222222222222').replace('예시 브랜드', '다른 브랜드')}`);
    expect(r).toMatchObject({ adCount: 2, link: '1234567890123456', pageName: '예시 브랜드', headline: '겨울 특가 모음' });
    expect(r.body).not.toContain('활성');
  });
  it('문구만 붙여 넣으면 추측하지 않는다', () => {
    expect(parseAdLibraryCard('2026. 12. 20.까지 무료 배송')).toEqual({ adCount: 0 });
  });
});
