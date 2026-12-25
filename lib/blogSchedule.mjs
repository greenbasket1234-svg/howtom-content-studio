/* 블로그 자동 생성 일정 (content/blog-schedule.json)
   Claude에 예약한 글의 날짜와 주제를 화면에 보여 줍니다. 실제로 만들어진 글인지는 우편함 저장 기록으로 확인합니다. */

/** posts: 우편함 저장 기록 [{ slug, project_id, exists, title, status, published_url }], today: 한국 날짜(YYYY-MM-DD) */
export function scheduleView(schedule, posts, today) {
  const bySlug = new Map(posts.map(p => [p.slug, p]));
  const items = schedule.items.map(item => {
    const post = item.slug ? bySlug.get(item.slug) : null;
    let state = 'planned';
    if (post) state = !post.exists ? 'deleted' : post.status === 'published' || post.published_url ? 'published' : 'ready';
    else if (item.date === today) state = 'today';
    else if (item.date < today) state = 'late';
    return {
      date: item.date, topic: item.topic, state,
      title: (post?.exists && post.title) || '', projectId: post?.exists ? post.project_id : '',
      publishedUrl: (post?.exists && post.published_url) || '',
    };
  });
  const { title, advertiser, active, requestedAt, days, time, perPost } = schedule;
  return { title, advertiser, active: active === true, requestedAt, days, time, perPost, items };
}

export async function loadScheduleView({ pool, tenantId, schedule, today }) {
  const slugs = schedule.items.map(i => i.slug).filter(Boolean);
  // 우편함이 아직 한 번도 돌지 않았으면 기록 표가 없습니다.
  const ready = (await pool.query(`SELECT to_regclass('content_inbox_imports') IS NOT NULL AS ok`)).rows[0]?.ok;
  const rows = ready && slugs.length
    ? (await pool.query(
        `SELECT i.slug, i.project_id, p.id IS NOT NULL AS exists, p.data->>'selectedTitle' AS title, p.data->>'status' AS status, p.data->>'publishedUrl' AS published_url
         FROM content_inbox_imports i LEFT JOIN blog_projects p ON p.tenant_id=i.tenant_id AND p.id=i.project_id
         WHERE i.tenant_id=$1 AND i.slug = ANY($2::text[])`, [tenantId, slugs])).rows
    : [];
  return scheduleView(schedule, rows, today);
}
