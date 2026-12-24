/**
 * 자체 AI 블로그 초안 - 오토포스트 Pro를 거치지 않고 우리 AI로 직접 쓰는 초안입니다.
 * 이 파일은 지시문 만들기, 응답 확인, HTML 조립만 맡습니다(DB·네트워크 없음).
 * AI에게는 HTML이 아니라 정해진 항목(JSON)만 받고 HTML은 여기서 만듭니다.
 * 그래서 AI가 이상한 태그나 없는 사진을 넣어도 본문에 들어가지 않습니다.
 */

export const OWN_LENGTHS = {
  short: '공백 포함 700~900자',
  medium: '공백 포함 1,100~1,500자',
  long: '공백 포함 1,800~2,400자',
  auto: '공백 포함 1,100~2,000자 사이에서 주제에 맞게',
};

/** 업종별로 광고 규정상 피해야 할 것. 키는 오토포스트와 같은 업종 코드입니다. */
const INDUSTRY_RULES = {
  medical: '의료광고 규정: 치료 효과를 보장하거나 단정하지 않습니다. 환자 후기·체험담, 다른 병원과의 비교, 진료비 할인 유도, 근거 없는 "전문병원" 표현을 쓰지 않습니다. 시술·치료를 설명하면 개인차와 부작용 가능성을 함께 적습니다.',
  vet: '동물 진료 규정: 치료 효과를 보장하거나 단정하지 않고, 다른 동물병원과 비교하지 않습니다. 증상이 있으면 진료가 필요하다고 안내합니다.',
  tax: '세무 규정: 절세·환급 금액이나 결과를 보장하지 않습니다. 세법은 바뀔 수 있으므로 개별 상담이 필요하다고 안내합니다.',
  academy: '학원 규정: 성적 향상이나 합격을 보장하지 않고, 근거 없는 합격률·1위 표현을 쓰지 않습니다.',
  restaurant: '식품 규정: 음식이 질병을 예방하거나 치료한다고 쓰지 않습니다.',
  shop: '쇼핑몰 규정: 상품의 효능을 과장하지 않고, 식품·화장품을 의약품처럼 설명하지 않습니다.',
  moving: '이사 업종: 확인되지 않은 최저가·무사고 표현을 쓰지 않습니다. 비용은 짐의 양과 조건에 따라 달라진다고 설명합니다.',
  rental: '렌터카 업종: 확인되지 않은 최저가·무심사 표현을 쓰지 않습니다. 요금과 보험 조건은 계약 전에 확인해야 한다고 설명합니다.',
};

const str = { type: 'string' };
const strList = { type: 'array', items: str };
function objectOf(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
export const OWN_DRAFT_SCHEMA = objectOf({
  titles: strList,
  intro: strList,
  sections: { type: 'array', items: objectOf({ heading: str, paragraphs: strList, bullets: strList, photoId: str }) },
  faq: { type: 'array', items: objectOf({ question: str, answer: str }) },
  closing: strList,
  tags: strList,
  metaDescription: str,
});

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const list = v => (Array.isArray(v) ? v : []).map(x => clean(x, 200)).filter(Boolean);

/** AI에게 보낼 지시문. photos: [{id, tags}], style: 광고주 문체 프로필. */
export function buildOwnDraftPrompt({ advertiserName = '', industryCode = '', industry = '', keyword, secondaryKeywords = [], region = '',
  contentType = '', purpose = '', tone = '', length = 'medium', notes = '', style = null, photos = [] }) {
  const system = [
    '당신은 한국 네이버 블로그 글을 쓰는 숙련된 작가입니다. 광고주의 블로그에 올릴 글 한 편을 한국어로 씁니다.',
    '',
    '글쓰기',
    '- 검색한 사람이 궁금해하는 답을 도입부에서 바로 알려 주고, 뒤에서 자세히 풀어 줍니다.',
    '- 사람이 쓴 것처럼 문장 길이를 다양하게 하고, 한 문단은 2~4문장으로 씁니다. 같은 말을 반복하거나 뻔한 인사말로 분량을 채우지 않습니다.',
    '- 메인 키워드는 제목 앞쪽과 본문에 자연스럽게 넣습니다. 본문에서는 3~6번이면 충분합니다.',
    '- 소제목은 3~5개로 하고, 나열이 필요한 곳에만 bullets를 씁니다.',
    '',
    '사실',
    '- 광고주에 관한 내용은 아래 참고자료에 있는 것만 씁니다. 가격, 수치, 경력, 수상, 연락처, 고객 후기를 지어내지 않습니다.',
    '- 자료에 없으면 일반적인 정보로 쓰고, 정확한 내용은 문의하라고 안내합니다.',
    '- "최고", "1위", "100%", "무조건", "완벽"처럼 단정하거나 과장하는 표현을 쓰지 않습니다.',
    ...(INDUSTRY_RULES[industryCode] ? [`- ${INDUSTRY_RULES[industryCode]}`] : []),
    '',
    '출력은 JSON 객체 하나만 냅니다. 값에는 HTML이나 마크다운 기호를 쓰지 않습니다.',
    '- titles: 서로 다른 제목 3개(각 40자 이내)',
    '- intro: 도입 문단들',
    '- sections: 소제목별 내용. heading, paragraphs, bullets(없으면 빈 배열), photoId(어울리는 사진의 id, 없으면 빈 문자열)',
    '- faq: 자주 묻는 질문 2~3개. question, answer',
    '- closing: 마무리 문단들',
    '- tags: # 없이 해시태그 8~12개',
    '- metaDescription: 80자 안팎의 글 요약',
  ].join('\n');

  const lines = [
    `메인 키워드: ${clean(keyword, 200)}`,
    `분량: 본문 전체를 합쳐 ${OWN_LENGTHS[length] || OWN_LENGTHS.medium}`,
  ];
  const add = (label, value) => { if (value) lines.push(`${label}: ${value}`); };
  add('광고주', clean(advertiserName, 100));
  add('업종', clean(industry, 60));
  add('지역', clean(region, 60));
  add('함께 다룰 키워드', list(secondaryKeywords).slice(0, 10).join(', '));
  add('글 유형', clean(contentType, 60));
  add('글 목적', clean(purpose, 60));
  add('말투', tone && !tone.includes('자동 적용') ? clean(tone, 60) : '');
  if (style) {
    add('광고주 문체', clean(style.tone, 200));
    add('문체 규칙', list(style.rules).slice(0, 15).join(' / '));
    add('자주 쓰는 표현', list(style.preferredPhrases).slice(0, 15).join(', '));
    add('쓰면 안 되는 표현', list(style.prohibitedPhrases).slice(0, 30).join(', '));
    add('마무리 안내 문구', clean(style.cta, 200));
  }
  const parts = [lines.join('\n')];
  if (String(notes).trim()) parts.push(`<참고자료>\n${String(notes).trim()}\n</참고자료>`);
  const samples = (Array.isArray(style?.sourceTexts) ? style.sourceTexts : [])
    .map(t => String(t).trim().slice(0, 4000)).filter(t => t.length > 50).slice(0, 2);
  if (samples.length) parts.push(`아래는 광고주의 기존 글입니다. 말투만 따라 하고 내용은 옮기지 마세요.\n${samples.map(t => `<기존글>\n${t}\n</기존글>`).join('\n')}`);
  if (photos.length) parts.push(`쓸 수 있는 사진(소제목마다 최대 1장, 같은 사진은 한 번만):\n${photos.map(p => `- id=${p.id} : ${clean(p.tags, 200) || '설명 없음'}`).join('\n')}`);
  return { system, user: parts.join('\n\n') };
}

const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const texts = v => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map(x => String(x ?? '').trim()).filter(Boolean);

/** AI 응답(JSON 문자열)을 화면에서 쓰는 초안으로 바꿉니다. 쓸 수 없으면 오류를 던집니다. */
export function parseOwnDraft(raw, photos = []) {
  let data;
  try {
    data = JSON.parse(String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch { throw new Error('AI 응답을 읽지 못했습니다. 다시 시도해 주세요.'); }
  const titles = texts(data?.titles).map(t => t.slice(0, 200)).slice(0, 5);
  const sections = Array.isArray(data?.sections) ? data.sections : [];
  const photoMap = new Map(photos.map(p => [String(p.id), p]));
  const p = t => `<p>${esc(t)}</p>`;

  const html = texts(data?.intro).map(p);
  for (const s of sections) {
    const paragraphs = texts(s?.paragraphs); const bullets = texts(s?.bullets);
    if (!paragraphs.length && !bullets.length) continue;
    if (String(s.heading || '').trim()) html.push(`<h2>${esc(s.heading.trim())}</h2>`);
    const photo = photoMap.get(String(s.photoId || ''));
    if (photo) {
      photoMap.delete(String(s.photoId)); // 같은 사진은 한 번만 넣습니다.
      html.push(`<img src="${esc(photo.url)}" alt="${esc(photo.tags)}" style="max-width:100%;height:auto;display:block;margin:12px 0;"/>`);
    }
    html.push(...paragraphs.map(p));
    if (bullets.length) html.push(`<ul>${bullets.map(b => `<li>${esc(b)}</li>`).join('')}</ul>`);
  }
  const faq = (Array.isArray(data?.faq) ? data.faq : []).filter(f => f?.question && f?.answer);
  if (faq.length) {
    html.push('<h2>자주 묻는 질문</h2>');
    for (const f of faq) html.push(`<p><strong>Q. ${esc(f.question)}</strong><br>${esc(f.answer)}</p>`);
  }
  html.push(...texts(data?.closing).map(p));
  const body = html.join('');
  if (!titles.length || body.replace(/<[^>]*>/g, '').trim().length < 200) throw new Error('AI가 글을 끝까지 쓰지 못했습니다. 다시 시도해 주세요.');

  const tags = [...new Set(texts(data.tags).map(t => t.replace(/[#\s]/g, '')).filter(Boolean))].slice(0, 15);
  return { titles, bodyHtml: body, tags, tagsText: tags.map(t => `#${t}`).join(' '), metaDescription: clean(data.metaDescription, 300) };
}

/** 지금 프로젝트에 담긴 글이 어느 쪽에서 나왔는지. 직접 쓴 글이면 null입니다. */
export function activeDraftOf(project) {
  return project?.activeDraft || (project?.providerDraftId ? 'autopost' : null);
}

/** 두 초안을 나란히 보관합니다. 지금 본문(고친 내용 포함)을 제 칸에 남긴 뒤 새 초안을 넣습니다. */
export function mergeDrafts(project, engine, gen, createdAt) {
  const drafts = { ...(project?.drafts || {}) };
  const active = activeDraftOf(project);
  if (active && active !== engine && project.blocks?.length) {
    drafts[active] = {
      titles: project.titleOptions || [], title: project.selectedTitle || '', blocks: project.blocks,
      tags: project.tags || [], metaDescription: project.metaDescription || '', billing: project.billing || null,
      providerDraftId: project.providerDraftId || null, createdAt: drafts[active]?.createdAt || project.updatedAt || createdAt,
    };
  }
  drafts[engine] = {
    titles: gen.titles || [], title: gen.titles?.[0] || '', blocks: gen.blocks || [], tags: gen.tags || [],
    metaDescription: gen.metaDescription || '', billing: gen.billing || null, providerDraftId: gen.providerDraftId || null, createdAt,
  };
  return drafts;
}
