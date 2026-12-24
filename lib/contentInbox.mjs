/* 콘텐츠 우편함 (content/blog/<폴더>/)
   Claude와 만든 블로그 글을 저장소에 넣고 배포하면, 서버가 켜질 때 제작물 보관함과 자산에 한 번만 저장합니다.
   - post.json: 제목·광고주·키워드·발행 주소, body.txt: 본문("■ 소제목", "[사진 1]" 줄 표시), 사진 파일
   - 화면에서 고치거나 지운 글은 덮어쓰거나 되살리지 않습니다. 나중에 발행 주소만 채워 넣습니다. */
import fs from 'node:fs/promises';
import path from 'node:path';

const LOCK_KEY = 7302611;
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

/** 본문 텍스트를 블로그 블록으로 나눕니다. assetIds[n-1]이 [사진 n]에 들어갑니다. */
export function parseBody(text, slug, assetIds = []) {
  const blocks = [];
  let open = null;
  const add = (block) => { blocks.push({ blockId: `${slug}-${blocks.length + 1}`, ...block }); return blocks[blocks.length - 1]; };
  for (const line of String(text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^■\s*(.+)$/.exec(line);
    const photo = /^\[사진 (\d+)\]$/.exec(line.trim());
    if (heading) { open = add({ type: 'h2', title: heading[1].trim(), text: '' }); continue; }
    if (photo) {
      const assetId = assetIds[Number(photo[1]) - 1];
      if (!assetId) throw new Error(`[사진 ${photo[1]}]에 맞는 사진이 없습니다.`);
      add({ type: 'image', title: '', text: '', assetId });
      open = null;
      continue;
    }
    if (!open) { if (!line.trim()) continue; open = add({ type: 'paragraph', title: '', text: '' }); }
    open.text += `${line}\n`;
  }
  for (const b of blocks) b.text = b.text.replace(/\n{3,}/g, '\n\n').trim();
  return blocks;
}

export function buildProject({ post, blocks, assetIds, projectId, advertiserId, now }) {
  const url = String(post.publishedUrl || '').trim();
  return {
    projectId, advertiserId, advertiserName: post.advertiser, industry: post.industry || '일반 서비스업',
    platform: '네이버 블로그', contentType: '정보형 블로그', purpose: post.purpose || '정보 제공',
    primaryKeyword: post.primaryKeyword || '', secondaryKeywords: post.secondaryKeywords || [], region: '',
    targetLength: 1500, tone: '광고주 문체 자동 적용', referenceText: '',
    options: { style: true, advertiserInfo: true, photos: true, compliance: true, seo: true, medical: false },
    titleOptions: [post.title], selectedTitle: post.title, blocks, tags: post.tags || [],
    status: url ? 'published' : 'publish-ready', complianceStatus: 'not-reviewed',
    medicalReview: { required: null, status: 'not-reviewed', reviewNumber: '', reviewedAt: '', locked: false },
    seoScore: 0, complianceIssues: [], assetIds, publishStatus: url ? 'published' : 'draft', scheduledAt: '',
    publishedUrl: url, ...(url ? { publishedAt: post.publishedAt || now } : {}), createdAt: now, updatedAt: now,
  };
}

async function importPost({ client, tenantId, dir, slug, storeImage }) {
  const post = JSON.parse(await fs.readFile(path.join(dir, 'post.json'), 'utf8'));
  if (!post.title || !post.advertiser) throw new Error('post.json에 title과 advertiser가 필요합니다.');
  const url = String(post.publishedUrl || '').trim();
  const done = (await client.query('SELECT project_id FROM content_inbox_imports WHERE tenant_id=$1 AND slug=$2', [tenantId, slug])).rows[0];
  const now = new Date().toISOString();
  if (done) {
    if (!url) return 'skipped';
    const patch = { publishedUrl: url, status: 'published', publishStatus: 'published', publishedAt: post.publishedAt || now, updatedAt: now };
    const r = await client.query(
      `UPDATE blog_projects SET data = data || $3::jsonb, updated_at=now() WHERE tenant_id=$1 AND id=$2 AND coalesce(data->>'publishedUrl','')=''`,
      [tenantId, done.project_id, JSON.stringify(patch)]);
    return r.rowCount ? 'updated' : 'skipped';
  }

  // 파일을 모두 확인한 뒤에 저장을 시작합니다.
  const images = await Promise.all((post.images || []).map(async (img, i) => {
    const mime = MIME[path.extname(img.file).toLowerCase()];
    if (!mime || path.basename(img.file) !== img.file) throw new Error(`사진 파일 이름을 확인하세요: ${img.file}`);
    return { ...img, id: `asset-inbox-${slug}-${i + 1}`, mime, data: await fs.readFile(path.join(dir, img.file)) };
  }));
  const assetIds = images.map(i => i.id);
  const blocks = parseBody(await fs.readFile(path.join(dir, 'body.txt'), 'utf8'), slug, assetIds);

  // 사진 저장은 외부 저장소를 거칠 수 있어 트랜잭션 밖에서 합니다. id가 고정이라 다시 시도해도 겹치지 않습니다.
  for (const img of images) {
    await client.query('DELETE FROM blog_asset_files WHERE id=$1 AND tenant_id=$2', [img.id, String(tenantId)]);
    img.url = await storeImage(tenantId, img.id, { data: img.data, mime: img.mime, name: img.file });
  }
  await client.query('BEGIN');
  try {
    let adv = (await client.query('SELECT id FROM advertisers WHERE tenant_id=$1 AND name=$2 ORDER BY created_at LIMIT 1', [tenantId, post.advertiser])).rows[0];
    if (!adv) {
      adv = (await client.query('INSERT INTO advertisers (tenant_id, name, brand_color, industry, website) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [tenantId, post.advertiser, '#2563eb', post.advertiserIndustry || null, post.advertiserWebsite || null])).rows[0];
    }
    for (const img of images) {
      await client.query(
        `INSERT INTO content_assets (id, tenant_id, advertiser_id, asset_type, name, url, tags, memo) VALUES ($1,$2,$3,'image',$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [img.id, tenantId, adv.id, img.name || img.file, img.url, post.tags || [], img.memo || null]);
    }
    const projectId = `blog-inbox-${slug}`;
    const project = buildProject({ post, blocks, assetIds, projectId, advertiserId: String(adv.id), now });
    await client.query('INSERT INTO blog_projects (id, tenant_id, advertiser_id, data) VALUES ($1,$2,$3,$4)', [projectId, tenantId, adv.id, JSON.stringify(project)]);
    await client.query('INSERT INTO content_inbox_imports (tenant_id, slug, project_id) VALUES ($1,$2,$3)', [tenantId, slug, projectId]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  return 'imported';
}

/** 우편함의 글을 모두 확인합니다. 한 글이 실패해도 나머지는 계속합니다. */
export async function importContentInbox({ pool, tenantId, rootDir, storeImage, log = console }) {
  const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const slugs = entries.filter(e => e.isDirectory() && /^[a-z0-9-]+$/.test(e.name)).map(e => e.name).sort();
  const result = { imported: 0, updated: 0, skipped: 0, failed: 0 };
  if (!slugs.length) return result;
  const client = await pool.connect();
  try {
    // 배포 중 서버 두 대가 동시에 켜져도 한쪽씩 처리합니다.
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS content_inbox_imports (
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      project_id TEXT NOT NULL,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, slug)
    )`);
    for (const slug of slugs) {
      try { result[await importPost({ client, tenantId, dir: path.join(rootDir, slug), slug, storeImage })]++; }
      catch (error) { result.failed++; log.error(`[콘텐츠 우편함] ${slug} 저장 실패:`, error?.message || error); }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
  log.log(`[콘텐츠 우편함] 새로 저장 ${result.imported}, 발행 주소 추가 ${result.updated}, 그대로 ${result.skipped}, 실패 ${result.failed}`);
  return result;
}
