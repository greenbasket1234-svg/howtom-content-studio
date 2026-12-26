/**
 * 유니버스 통합 대시보드용 요약 숫자(GET /api/hub-summary, 서명 확인 후). 읽기만 하고 숫자만 보냅니다.
 * - 만든 콘텐츠: 기간에 만든 블로그·광고·영상 대본·문서 프로젝트 수
 * - 매일 자동 글: 켜져 있는 계획 수, 기간에 자동으로 만든 블로그 초안 수, 기간에 실패한 생성 요청 수
 * - 오토포스트 좌석: 등록된 좌석 수
 * 표가 없으면(그 기능을 아직 안 쓴 환경) 그 숫자는 null 입니다.
 */
const KST = col => `(${col} AT TIME ZONE 'Asia/Seoul')::date`;

export async function buildHubSummary(pool, { from, to }) {
  const one = async (sql, params) => {
    try { return (await pool.query(sql, params)).rows[0]; } catch (e) { if (e?.code === '42P01' || e?.code === '42703') return null; throw e; }
  };
  const created = async table => (await one(`SELECT count(*)::int AS n FROM ${table} WHERE ${KST('created_at')} BETWEEN $1::date AND $2::date`, [from, to]))?.n ?? null;
  const blog = await created('blog_projects');
  const ad = await created('ad_projects');
  const video = await created('video_script_projects');
  const doc = await created('document_projects');
  const daily = await one(`SELECT count(*)::int AS n FROM blog_projects WHERE data ? 'dailyPlan' AND ${KST('created_at')} BETWEEN $1::date AND $2::date`, [from, to]);
  const plans = await one(`SELECT count(*) FILTER (WHERE (data->>'enabled')::boolean IS TRUE)::int AS on, count(*)::int AS total FROM blog_daily_plans`, []);
  const failed = await one(`SELECT count(*)::int AS n FROM blog_generation_requests WHERE status = 'failed' AND ${KST('created_at')} BETWEEN $1::date AND $2::date`, [from, to]);
  const seats = await one(`SELECT count(*)::int AS n FROM autopost_pro_seats`, []);
  const parts = [blog, ad, video, doc];
  return {
    generatedAt: new Date().toISOString(), range: { from, to },
    created: { total: parts.every(v => v === null) ? null : parts.reduce((s, v) => s + (v || 0), 0), blog, ad, video, document: doc },
    daily: { posts: daily?.n ?? null, plansOn: plans?.on ?? null, plansTotal: plans?.total ?? null, failed: failed?.n ?? null },
    autopostSeats: seats?.n ?? null,
  };
}
