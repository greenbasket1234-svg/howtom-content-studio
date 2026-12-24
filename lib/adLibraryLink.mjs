// Meta 광고 라이브러리에서 찾은 광고를 링크로 저장할 때 쓰는 순수 함수 모음입니다.
// (Meta API는 EU에 노출되지 않은 일반 광고를 돌려주지 않아, 한국 광고는 사람이 링크로 저장합니다.)

const ID = /^\d{6,25}$/;

/**
 * 광고 라이브러리 링크 또는 라이브러리 ID에서 광고 하나를 찾아냅니다.
 * 검색 결과·페이지 전체 링크처럼 광고 하나를 가리키지 않으면 이유를 error로 돌려줍니다.
 */
export function parseAdLibraryLink(input) {
  const text = String(input || '').trim();
  if (!text) return { error: '광고 링크를 붙여 넣어 주세요.' };
  const labelled = text.match(/^(?:라이브러리\s*ID|Library\s*ID)\s*[:：]?\s*(\d+)$/i);
  const bare = labelled ? labelled[1] : text;
  if (ID.test(bare)) return { id: bare, url: adLibraryAdUrl(bare) };

  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); }
  catch { return { error: 'Meta 광고 라이브러리 링크가 아닙니다.' }; }
  const host = url.hostname.toLowerCase();
  const isFacebook = host === 'facebook.com' || host.endsWith('.facebook.com');
  if (!isFacebook || !/^\/ads\/library\/?$/.test(url.pathname)) return { error: 'Meta 광고 라이브러리 링크가 아닙니다.' };
  const id = url.searchParams.get('id') || '';
  if (!ID.test(id)) return { error: '검색 화면 링크예요. 광고 하나의 링크를 복사해 붙여 넣어 주세요.' };
  return { id, url: adLibraryAdUrl(id) };
}

export function adLibraryAdUrl(id) { return `https://www.facebook.com/ads/library/?id=${id}`; }

/** 'YYYY-MM-DD'가 실제 날짜이고 오늘(한국시간) 이전이면 저장 시점까지의 게재일수를, 아니면 error를 돌려줍니다. */
export function flightDaysFrom(startDate, now = new Date()) {
  if (!startDate) return { flightDays: null };
  const start = new Date(`${startDate}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== startDate) {
    return { error: '게재 시작일을 확인해 주세요.' };
  }
  const todayKst = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
  const days = Math.round((Date.parse(`${todayKst}T00:00:00Z`) - start.getTime()) / 86_400_000);
  return days < 0 ? { error: '게재 시작일이 오늘보다 늦습니다.' } : { flightDays: days };
}
