export type ParsedAdCard = {
  link?: string;
  pageName?: string;
  body?: string;
  headline?: string;
  startDate?: string; // YYYY-MM-DD
  isActive?: boolean;
  /** 붙여 넣은 글에 들어 있던 광고 수. 2 이상이면 첫 광고만 읽었습니다. */
  adCount: number;
};

const LIBRARY_ID = /(?:라이브러리\s*ID|Library\s*ID)\s*[:：]?\s*(\d{6,25})/gi;
const ACTIVE = /^(활성|Active)$/i;
const INACTIVE = /^(비활성|Inactive)$/i;
// 브랜드 이름 바로 아래에 붙는 '광고' 표시. 이 줄을 기준으로 위는 광고 정보, 아래는 광고 문구입니다.
const SPONSORED = /^(광고|스폰서|Sponsored)$/i;
const DETAILS_BUTTON = /^(광고 상세 정보 보기|요약 (?:세부|상세) ?정보 보기|See ad details|See summary details)$/i;
const VIDEO_TIME = /^\d{1,2}:\d{2}(?:\s*\/\s*\d{1,2}:\d{2})?$/;
// 문구 아래 랜딩 주소 줄(예: WWW.EXAMPLE.COM). 본문 속 소문자 주소와 헷갈리지 않게 대문자만 봅니다.
const LANDING_DOMAIN = /^(?:[A-Z0-9가-힣-]+\.)+(?:[A-Z]{2,}|한국)(?:\/\S*)?$/;
const CTA = /^(더 알아보기|지금 구매하기|지금 쇼핑하기|구매하기|가입하기|신청하기|지금 신청하기|문의하기|메시지 보내기|예약하기|지금 예약하기|다운로드|견적 받기|혜택 받기|Learn more|Shop now|Sign up|Apply now|Contact us|Book now|Download|Get offer|Get quote|Send message)$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function findDate(text: string): string | undefined {
  const iso = (y: string, m: number, d: string) => m >= 1 && m <= 12 && Number(d) >= 1 && Number(d) <= 31
    ? `${y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}` : undefined;
  const ko = text.match(/(\d{4})\s*[.년]\s*(\d{1,2})\s*[.월]\s*(\d{1,2})/);
  if (ko) return iso(ko[1], Number(ko[2]), ko[3]);
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  const us = text.match(/\b([A-Z][a-z]{2,8})\.? (\d{1,2}), (\d{4})/);
  if (us) return iso(us[3], month(us[1]), us[2]);
  const uk = text.match(/\b(\d{1,2}) ([A-Z][a-z]{2,8})\.? (\d{4})/);
  return uk ? iso(uk[3], month(uk[2]), uk[1]) : undefined;
}

/**
 * Meta 광고 라이브러리에서 광고 하나를 통째로 복사한 글을 항목별로 나눕니다.
 * 확실히 찾은 항목만 돌려주고, 못 찾은 항목은 비워 둬 사람이 채우게 합니다.
 */
export function parseAdLibraryCard(raw: string): ParsedAdCard {
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\u00a0/g, ' ');
  const ids = [...text.matchAll(LIBRARY_ID)];
  const adCount = new Set(ids.map(m => m[1])).size;
  const next = ids.find(m => m[1] !== ids[0][1]);
  const lines = (next ? text.slice(0, next.index) : text).split('\n').map(l => l.trim());
  // 다음 광고의 상태 표시('활성')가 끝에 딸려 오면 뺍니다.
  if (next) while (lines.length && (!lines[lines.length - 1] || ACTIVE.test(lines[lines.length - 1]) || INACTIVE.test(lines[lines.length - 1]))) lines.pop();

  const result: ParsedAdCard = { adCount };
  if (ids[0]) result.link = ids[0][1];

  const sponsored = lines.findIndex((l, i) => i > 0 && SPONSORED.test(l));
  const details = lines.findIndex(l => DETAILS_BUTTON.test(l));
  let contentStart = -1;
  let headerEnd = lines.length;
  if (sponsored > 0) {
    let name = sponsored - 1;
    while (name > 0 && !lines[name]) name--;
    if (lines[name]) result.pageName = lines[name];
    headerEnd = name; contentStart = sponsored + 1;
  } else if (details >= 0) {
    let name = details + 1;
    while (name < lines.length && !lines[name]) name++;
    if (lines[name]) result.pageName = lines[name];
    headerEnd = details; contentStart = name + 1;
  }

  // 날짜와 상태는 광고 문구 속 날짜(예: 이벤트 기간)와 섞이지 않게 광고 정보 부분에서만 찾습니다.
  if (contentStart >= 0 || ids[0]) {
    const header = lines.slice(0, headerEnd);
    result.startDate = findDate(header.join('\n'));
    if (header.some(l => INACTIVE.test(l))) result.isActive = false;
    else if (header.some(l => ACTIVE.test(l))) result.isActive = true;
  }

  if (contentStart >= 0) {
    const content = lines.slice(contentStart);
    const end = content.findIndex(l => VIDEO_TIME.test(l) || LANDING_DOMAIN.test(l));
    const body = end >= 0 ? content.slice(0, end) : content;
    while (body.length && (!body[body.length - 1] || CTA.test(body[body.length - 1]))) body.pop();
    result.body = body.join('\n').replace(/\n{3,}/g, '\n\n').trim() || undefined;
    const domain = content.findIndex(l => LANDING_DOMAIN.test(l));
    if (domain >= 0) result.headline = content.slice(domain + 1).find(l => l && !CTA.test(l));
  }
  return result;
}
