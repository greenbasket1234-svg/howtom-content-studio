import { useEffect, useState, type FormEvent } from 'react';
import { FileText, Image as ImageIcon, Plus, Search, Trash2, Video } from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { PageHeader } from '../../components/PageHeader';
import { useAdvertiserContext } from '../../context/AdvertiserContext';
import { assetsApi, type AssetType, type ContentAsset } from './assetsApi';

const CONFIG: Record<AssetType, { title: string; icon: typeof ImageIcon }> = {
  image: { title: '이미지', icon: ImageIcon },
  video: { title: '영상', icon: Video },
  document: { title: '문서', icon: FileText },
};

export function AssetsPage({ assetType }: { assetType: AssetType }) {
  const { advertisers, selected } = useAdvertiserContext();
  const selectedId = selected?.id; // '전체 보기'면 undefined
  const config = CONFIG[assetType];
  const [rows, setRows] = useState<ContentAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const canUpload = assetType !== 'video';

  const load = () => { setLoading(true); assetsApi.list(assetType).then(setRows).catch(e => setNotice(e instanceof Error ? e.message : '자산을 불러오지 못했습니다.')).finally(() => setLoading(false)); };
  useEffect(() => { load(); }, [assetType]);

  const visible = rows.filter(a => (!query || `${a.name} ${a.tags.join(' ')}`.toLowerCase().includes(query.toLowerCase())) && (!selectedId || !a.advertiserId || a.advertiserId === selectedId));

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const file = f.get('file');
    const hasFile = file instanceof File && file.size > 0;
    const name = String(f.get('name') || '').trim() || (hasFile ? (file as File).name.replace(/\.[^.]+$/, '') : '');
    const url = String(f.get('url') || '').trim();
    const content = String(f.get('content') || '').trim();
    if (!name) { setNotice('이름을 입력하세요.'); return; }
    if (!hasFile && !url && !content) { setNotice(assetType === 'document' ? '파일, URL, 본문 중 하나는 입력하세요.' : '파일을 올리거나 URL을 입력하세요.'); return; }
    setSaving(true); setNotice('');
    let warning = '';
    try {
      if (hasFile) {
        const form = new FormData();
        form.append('assetType', assetType); form.append('name', name);
        form.append('advertiserId', String(f.get('advertiserId') || ''));
        form.append('tags', String(f.get('tags') || '')); form.append('memo', String(f.get('memo') || ''));
        form.append('file', file as File);
        await assetsApi.upload(form);
      } else {
        warning = (await assetsApi.create({ assetType, name, url: url || undefined, advertiserId: String(f.get('advertiserId') || '') || undefined, tags: String(f.get('tags') || '').split(',').map(x => x.trim()).filter(Boolean), memo: String(f.get('memo') || '') || undefined, content: content || undefined }))?.warning || '';
      }
      setOpen(false); load();
      if (warning) setNotice(warning);
    } catch (e) { setNotice(e instanceof Error ? e.message : '등록하지 못했습니다.'); }
    finally { setSaving(false); }
  };
  const remove = async (id: string) => {
    if (!confirm('이 자산을 삭제할까요?')) return;
    try { await assetsApi.remove(id); load(); } catch (e) { setNotice(e instanceof Error ? e.message : '삭제하지 못했습니다.'); }
  };

  return (
    <div className="content-system-page">
      <PageHeader title={`${config.title} 자산`} description={assetType === 'image' ? '광고주별 이미지를 올려두면 블로그 제작의 사진 라이브러리에 자동으로 나타나 초안에 배치됩니다.' : assetType === 'document' ? '광고주 자료(소개서·가격표 등)를 올려두면 블로그 제작에서 참고자료로 불러올 수 있습니다.' : '광고주별 영상 URL과 태그를 등록해두고 제작 시 참고합니다.'} action={<button className="cs-btn cs-btn-primary" onClick={() => setOpen(true)}><Plus size={15} /> 자산 등록</button>} />
      <div className="cs-tabs" role="tablist" aria-label="자산 종류">
        <NavLink to="/assets/images" className={({ isActive }) => isActive ? 'active' : ''}><ImageIcon size={15} /> 이미지</NavLink>
        <NavLink to="/assets/videos" className={({ isActive }) => isActive ? 'active' : ''}><Video size={15} /> 영상</NavLink>
        <NavLink to="/assets/documents" className={({ isActive }) => isActive ? 'active' : ''}><FileText size={15} /> 문서</NavLink>
      </div>
      {notice && <div className="content-notice">{notice}</div>}
      <section className="cs-card content-toolbar"><div className="content-search"><Search size={16} /><input value={query} onChange={e => setQuery(e.target.value)} placeholder="이름·태그 검색" /></div></section>

      {loading ? <div className="content-empty">불러오는 중...</div> : (
        <section className="content-template-grid">
          {visible.map(a => (
            <article key={a.id} className="cs-card content-template-card">
              {assetType === 'image' && a.url ? (
                <img src={a.url} alt={a.name} style={{ width: '100%', aspectRatio: '4/3', objectFit: 'cover', borderRadius: 10, background: '#f1f5f9' }} />
              ) : (
                <div className="content-template-icon"><config.icon size={21} /></div>
              )}
              <h3 style={{ fontSize: 14.5, margin: 0 }}>{a.name}</h3>
              <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)' }}>{a.advertiserName || '공통'}{assetType === 'document' && a.content ? ` · 본문 ${a.content.length.toLocaleString()}자` : ''}</p>
              {a.tags.length > 0 && <div className="content-template-blocks">{a.tags.map(t => <small key={t}>{t}</small>)}</div>}
              <div className="content-card-actions">
                {a.url && <a className="cs-btn" style={{ textDecoration: 'none', flex: 1, textAlign: 'center' }} href={a.url} target="_blank" rel="noreferrer">원본 열기</a>}
                <button className="danger" onClick={() => remove(a.id)}><Trash2 size={13} /></button>
              </div>
            </article>
          ))}
          {!visible.length && <div className="content-empty">등록된 {config.title} 자산이 없습니다.</div>}
        </section>
      )}

      {open && (
        <div className="content-modal-backdrop" onClick={() => setOpen(false)}>
          <form className="content-modal" onSubmit={save} onClick={e => e.stopPropagation()}>
            <div className="content-modal-head"><div><h3>{config.title} 자산 등록</h3><p>{assetType === 'image' ? '파일을 올리거나 URL을 입력하세요. 광고주를 지정하면 블로그 사진 라이브러리에 바로 나타납니다.' : assetType === 'document' ? 'TXT·MD·CSV 파일을 올리거나 본문을 붙여 넣으세요. 블로그 참고자료로 불러올 수 있습니다.' : 'URL을 등록해두면 제작 시 참고할 수 있습니다.'}</p></div></div>
            <div className="content-form-grid">
              <label className="span2">이름<input name="name" placeholder={canUpload ? '비우면 파일 이름을 씁니다' : ''} /></label>
              <label className="span2">{config.title} 링크<input name="url" type="url" placeholder={assetType === 'video' ? 'https://...' : 'https://drive.google.com/file/d/...'} />
                {canUpload && <small style={{ color: 'var(--text-muted)', fontSize: 11.5, lineHeight: 1.5 }}>구글 드라이브에서 파일을 하나씩 열어 공유 → <b>"링크가 있는 모든 사용자"</b>(뷰어)로 바꾼 뒤 링크를 붙여 넣으세요. 폴더 링크는 안 됩니다.{assetType === 'document' ? ' 구글 문서·TXT 파일은 본문을 자동으로 읽어 옵니다.' : ''}</small>}
              </label>
              {canUpload && <label className="span2">또는 파일 직접 올리기 <small style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(서버 저장공간 사용)</small><input name="file" type="file" accept={assetType === 'image' ? 'image/jpeg,image/png,image/webp,image/gif' : '.txt,.md,.csv,text/plain,text/markdown,text/csv'} /></label>}
              {assetType === 'document' && <label className="span2">본문 (PDF·워드는 내용을 복사해 붙여 넣기)<textarea name="content" rows={5} placeholder="블로그 참고자료로 쓸 내용을 붙여 넣으세요." /></label>}
              <label>광고주<select name="advertiserId" defaultValue={selectedId || ''}><option value="">공통</option>{advertisers.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
              <label>태그<input name="tags" placeholder="쉼표로 구분" /></label>
              <label className="span2">메모<textarea name="memo" rows={2} /></label>
            </div>
            <div className="content-modal-actions"><button type="button" className="cs-btn" onClick={() => setOpen(false)}>취소</button><button className="cs-btn cs-btn-primary" type="submit" disabled={saving}>{saving ? '저장 중...' : '저장'}</button></div>
          </form>
        </div>
      )}
    </div>
  );
}
