/** 한국에 게재 중인 광고를 키워드로 찾는 Meta 광고 라이브러리 웹사이트 주소입니다. */
export function adLibraryUrl(keyword: string) {
  const params = new URLSearchParams({ active_status: 'active', ad_type: 'all', country: 'KR', media_type: 'all', search_type: 'keyword_unordered', q: keyword });
  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}
