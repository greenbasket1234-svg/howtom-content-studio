// 매일 자동 블로그 글: 주제 목록과 "겹치지 않게 돌리기" 규칙.
// DB나 외부 API를 쓰지 않는 순수 함수만 둡니다(테스트하기 쉽게).

/** 사실과 다른 내용을 막기 위해 모든 글의 참고자료(notes) 맨 앞에 붙는 규칙입니다. */
export const DAILY_FACT_RULES = '작성 규칙: 확인되지 않은 가격·할인율·통계 수치, 고객 후기·체험담, 순위·수상·인증 내역은 쓰지 마세요. 업체 정보(가격·지역·연락처·차별점)는 아래 광고주 자료에 있는 것만 쓰고, 없으면 일반적인 설명으로 쓰세요.';

const SEASONS = [
  { key: 'winter', months: [12, 1, 2], label: '겨울' },
  { key: 'spring', months: [3, 4, 5], label: '봄' },
  { key: 'summer', months: [6, 7, 8], label: '여름·장마철' },
  { key: 'autumn', months: [9, 10, 11], label: '가을' },
];
export function seasonOf(month) {
  return SEASONS.find(s => s.months.includes(month)) || SEASONS[0];
}

// {kw}=메인 키워드(예: 포장이사), {area}=지역이 있으면 "지역 " 아니면 빈칸, {name}=광고주 이름
const MOVING_ANGLES = [
  { key: 'cost', keyword: '{area}{kw} 비용', label: '비용이 정해지는 기준', note: '견적에 영향을 주는 요소(집 크기, 짐 양, 층수·엘리베이터, 거리, 날짜)를 설명하세요. 구체적인 금액은 광고주 자료에 있을 때만 쓰세요.' },
  { key: 'checklist', keyword: '{kw} 체크리스트', label: '한 달 전부터 당일까지 할 일', note: '이사 한 달 전, 일주일 전, 전날, 당일로 나눠 할 일을 정리하세요.' },
  { key: 'quote', keyword: '{kw} 견적 비교', label: '견적 받을 때 확인할 것', note: '방문 견적을 받을 때 물어볼 것과 계약서에서 확인할 항목을 정리하세요.' },
  { key: 'vs-half', keyword: '포장이사 반포장이사 차이', label: '포장이사와 반포장이사 차이', note: '두 방식이 맡는 일의 범위 차이와 어떤 경우에 어떤 방식이 맞는지 설명하세요.' },
  { key: 'season', keyword: '{season} {kw}', label: '{season} 이사 준비', note: '{season}에 이사할 때 날씨 때문에 챙길 것(포장, 동선, 가전)과 일정 잡는 요령을 설명하세요.' },
  { key: 'lucky-day', keyword: '손없는날 {kw}', label: '손 없는 날과 날짜 고르기', note: '손 없는 날의 뜻과, 날짜에 따라 예약이 몰리는 점, 평일 이사를 고려할 점을 설명하세요.' },
  { key: 'declutter', keyword: '이사 짐 정리', label: '이사 전 짐 줄이기', note: '버릴 짐, 팔 짐, 가져갈 짐을 나누는 방법과 대형 폐기물 처리 절차를 일반적으로 설명하세요.' },
  { key: 'fragile', keyword: '이사 그릇 포장', label: '깨지기 쉬운 물건 다루기', note: '그릇·유리·액자 같은 물건을 미리 정리해 두는 요령과 포장이사 때 직접 챙기면 좋은 물건을 설명하세요.' },
  { key: 'appliance', keyword: '이사 가전 이전 설치', label: '가전 이전·설치', note: '냉장고·세탁기·에어컨을 옮길 때 미리 할 일(물 빼기, 성에 제거, 에어컨 배관 등)을 설명하세요.' },
  { key: 'aircon', keyword: '이사 에어컨 이전 설치', label: '에어컨 이전 설치', note: '에어컨 이전 설치를 미리 예약해야 하는 이유와 확인할 점을 설명하세요. 비용은 광고주 자료에 있을 때만 쓰세요.' },
  { key: 'admin', keyword: '이사 후 전입신고', label: '이사 후 행정 절차', note: '전입신고, 주소 변경, 확정일자 같은 절차를 안내하세요. 기한과 방법은 정부24 등 공식 안내에서 확인하라고 쓰세요.' },
  { key: 'utilities', keyword: '이사 공과금 정산', label: '공과금·인터넷 정리', note: '전기·가스·수도 정산과 인터넷·TV 이전 신청을 언제 어떻게 하는지 설명하세요.' },
  { key: 'move-day', keyword: '{kw} 당일', label: '이사 당일 확인할 것', note: '이사 당일 아침부터 마무리까지 확인할 것(귀중품, 잔금, 파손 확인)을 정리하세요.' },
  { key: 'one-room', keyword: '{area}원룸 {kw}', label: '원룸·소형 이사', note: '짐이 적은 원룸·소형 이사에서 방식(포장, 반포장, 용달)을 고르는 기준을 설명하세요.' },
  { key: 'apartment', keyword: '{area}아파트 {kw}', label: '아파트 이사 준비', note: '엘리베이터 사용 예약, 관리사무소 신고, 사다리차가 필요한 경우를 설명하세요.' },
  { key: 'ladder', keyword: '이사 사다리차', label: '사다리차가 필요한 경우', note: '사다리차를 쓰는 경우와 미리 확인할 것(진입로, 창문 크기, 주차)을 설명하세요.' },
  { key: 'storage', keyword: '보관이사', label: '보관이사', note: '입주 날짜가 맞지 않을 때 쓰는 보관이사가 어떤 방식인지와 확인할 점을 설명하세요.' },
  { key: 'office', keyword: '사무실 이사', label: '사무실 이사 준비', note: '사무실 이사 일정 잡기, 전산·서류 정리, 주말 이사 같은 준비 사항을 설명하세요.' },
  { key: 'damage', keyword: '이사 파손 보상', label: '파손이 생겼을 때', note: '이사 중 파손이 생겼을 때 확인할 것(계약서, 현장 사진, 업체 연락)을 일반적으로 설명하세요. 법률 판단은 하지 마세요.' },
  { key: 'pets', keyword: '반려동물 이사', label: '반려동물과 이사', note: '반려동물이 이사 당일 스트레스를 덜 받게 준비하는 방법을 설명하세요.' },
  { key: 'kids', keyword: '아이와 이사', label: '아이와 함께 이사', note: '아이가 있는 집의 이사 준비(짐 표시, 당일 돌봄, 새집 적응)를 설명하세요.' },
  { key: 'cleaning', keyword: '이사 입주청소', label: '입주 청소와 이사 순서', note: '입주 청소와 이사의 순서, 일정 잡는 요령을 설명하세요.' },
  { key: 'new-home', keyword: '새집 입주 전 확인', label: '새집 입주 전 확인할 것', note: '입주 전에 하자·수납·전기 콘센트 위치 등을 확인하는 방법을 설명하세요.' },
  { key: 'contract', keyword: '{kw} 계약서', label: '계약서 확인 항목', note: '포장이사 계약서에서 작업 범위, 추가 요금 조건, 날짜 변경 규정을 확인하라고 설명하세요.' },
  { key: 'faq', keyword: '{kw} 자주 묻는 질문', label: '자주 묻는 질문', note: '포장이사를 처음 맡기는 사람이 자주 궁금해하는 질문 5~7개와 일반적인 답을 정리하세요.' },
  { key: 'intro', keyword: '{area}{kw} {name}', label: '{name} 서비스 소개', note: '광고주 자료에 있는 서비스 내용만으로 업체를 소개하세요. 자료에 없는 후기·수치·수상 내역은 쓰지 마세요.' },
];

const GENERIC_ANGLES = [
  { key: 'cost', keyword: '{area}{kw} 비용', label: '비용이 정해지는 기준', note: '가격에 영향을 주는 요소를 설명하세요. 구체적인 금액은 광고주 자료에 있을 때만 쓰세요.' },
  { key: 'choose', keyword: '{kw} 고르는 법', label: '고를 때 볼 것', note: '업체나 서비스를 고를 때 확인할 기준을 정리하세요. 특정 업체를 1위로 단정하지 마세요.' },
  { key: 'checklist', keyword: '{kw} 체크리스트', label: '준비 체크리스트', note: '이용 전에 준비할 것을 순서대로 정리하세요.' },
  { key: 'process', keyword: '{kw} 진행 과정', label: '진행 과정', note: '문의부터 완료까지 일반적인 진행 순서를 설명하세요.' },
  { key: 'first-time', keyword: '{kw} 처음', label: '처음 이용할 때 알아둘 것', note: '처음 이용하는 사람이 알아두면 좋은 점을 정리하세요.' },
  { key: 'caution', keyword: '{kw} 주의사항', label: '주의할 점', note: '이용할 때 흔히 생기는 문제와 미리 확인할 점을 설명하세요.' },
  { key: 'season', keyword: '{season} {kw}', label: '{season} 이용 팁', note: '{season}에 이용할 때 챙길 점을 설명하세요.' },
  { key: 'myth', keyword: '{kw} 오해', label: '흔한 오해와 사실', note: '사람들이 자주 오해하는 점을 일반적인 사실로 바로잡으세요. 근거 없는 수치는 쓰지 마세요.' },
  { key: 'compare', keyword: '{kw} 비교', label: '선택지 비교', note: '이용 방식이나 상품 종류별 차이를 비교하세요.' },
  { key: 'faq', keyword: '{kw} 자주 묻는 질문', label: '자주 묻는 질문', note: '자주 묻는 질문 5~7개와 일반적인 답을 정리하세요.' },
  { key: 'contract', keyword: '{kw} 계약 전 확인', label: '계약·결제 전 확인할 것', note: '계약이나 결제 전에 확인할 항목을 정리하세요.' },
  { key: 'local', keyword: '{area}{kw}', label: '지역에서 찾을 때', note: '지역에서 서비스를 찾을 때 확인할 점을 설명하세요. 다른 업체를 언급하거나 비교하지 마세요.' },
  { key: 'intro', keyword: '{area}{kw} {name}', label: '{name} 서비스 소개', note: '광고주 자료에 있는 서비스 내용만으로 업체를 소개하세요. 자료에 없는 후기·수치·수상 내역은 쓰지 마세요.' },
];

/** 업종 코드(오토포스트 Pro 코드)나 업종 이름으로 기본 주제 목록을 고릅니다. */
export function baseAnglesFor(industryCode, industryText = '') {
  const t = String(industryText || '');
  if (industryCode === 'moving' || /이사|이삿짐|용달/.test(t)) return MOVING_ANGLES;
  return GENERIC_ANGLES;
}

function fill(template, ctx) {
  return String(template || '')
    .replace(/\{kw\}/g, ctx.kw)
    .replace(/\{area\}/g, ctx.region ? `${ctx.region} ` : '')
    .replace(/\{name\}/g, ctx.name || '')
    .replace(/\{season\}/g, ctx.season)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 이 광고주가 쓸 주제 목록 전체를 만듭니다. 직접 넣은 주제가 먼저 오고, 그다음 기본 주제입니다.
 * 계절 주제는 지금 계절 것 하나만 들어가며, 키에 계절이 붙어 계절마다 한 번씩 다시 쓸 수 있습니다.
 */
export function buildAngles(plan, now = new Date()) {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', month: 'numeric' }).format(now));
  const season = seasonOf(month);
  const ctx = {
    kw: String(plan.keyword || plan.industry || '').trim(),
    region: String(plan.region || '').trim(),
    name: String(plan.advertiserName || '').trim(),
    season: season.label.split('·')[0],
  };
  const custom = (Array.isArray(plan.customTopics) ? plan.customTopics : [])
    .map(t => String(t || '').trim()).filter(Boolean).slice(0, 50)
    .map(t => ({ key: `custom:${t}`, keyword: t, label: t, note: `이번 글은 "${t}"에 대해 쓰세요.`, custom: true }));
  const base = baseAnglesFor(plan.industryCode, plan.industry)
    .filter(a => !(a.key === 'intro' && !ctx.name))
    .map(a => ({
      key: a.key === 'season' ? `season-${season.key}` : a.key,
      keyword: fill(a.keyword, ctx),
      label: fill(a.label, ctx),
      note: fill(a.note, ctx),
    }));
  return [...custom, ...base];
}

/**
 * 다음에 쓸 주제를 고릅니다.
 * - history: [{key, round}] 지금까지 만든 글의 주제(오래된 것부터).
 * - 이번 회차(round)에 아직 안 쓴 주제를 목록 순서대로 고릅니다.
 * - 다 썼으면 회차를 1 올리고, 최근 7편에 쓴 주제는 건너뜁니다.
 * - skipKeys: 같은 실행 안에서 이미 고른 주제(하루 여러 편일 때 겹침 방지).
 */
export function pickNextAngle(angles, history = [], round = 1, skipKeys = []) {
  if (!angles.length) return null;
  const skip = new Set(skipKeys);
  const usedThisRound = new Set(history.filter(h => (h.round || 1) === round).map(h => h.key));
  const fresh = angles.find(a => !usedThisRound.has(a.key) && !skip.has(a.key));
  if (fresh) return { angle: fresh, round };
  const recent = new Set(history.slice(-7).map(h => h.key));
  const next = angles.find(a => !recent.has(a.key) && !skip.has(a.key))
    || angles.find(a => !skip.has(a.key))
    || angles[0];
  return { angle: next, round: round + 1 };
}

/** 앞으로 쓸 주제 몇 개를 미리 보여 줄 때 씁니다. */
export function previewAngles(angles, history = [], round = 1, count = 5) {
  const out = []; let h = [...history]; let r = round;
  for (let i = 0; i < count && angles.length; i++) {
    const picked = pickNextAngle(angles, h, r);
    if (!picked) break;
    out.push(picked.angle); r = picked.round; h = [...h, { key: picked.angle.key, round: r }];
  }
  return out;
}

/** 오토포스트 Pro로 보내는 참고자료(notes, 최대 1,000자)를 만듭니다. */
export function buildDailyNotes(angle, advertiserNotes = '', limit = 1000) {
  const head = `${DAILY_FACT_RULES}\n이번 글 주제: ${angle.label}. ${angle.note}`;
  const rest = String(advertiserNotes || '').trim();
  if (!rest) return head.slice(0, limit);
  const room = limit - head.length - 10;
  if (room < 40) return head.slice(0, limit);
  return `${head}\n\n[광고주 자료]\n${rest.slice(0, room)}`.slice(0, limit);
}

/** 한국 시간 날짜(YYYY-MM-DD)와 시(0~23). */
export function kstNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hour12: false }).formatToParts(now);
  const get = t => parts.find(p => p.type === t)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}
