import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, Link2, Plus, Trash2 } from 'lucide-react';
import { PageHeader } from '../../components/PageHeader';
import { useAdvertiserContext } from '../../context/AdvertiserContext';
import { adLibraryUrl } from './adLibraryUrl';
import { MetaAdLinkModal } from './MetaAdLinkModal';
import { referencesApi } from './referencesApi';
import type { Competitor } from './referenceTypes';

export function CompetitorMonitoringPage() {
  const { advertisers, selected } = useAdvertiserContext();
  const selectedId = selected?.id; // '전체 보기'면 undefined
  const [competitors, setCompetitors] = useState<Competitor[]>([]);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [linkFor, setLinkFor] = useState<Competitor | null>(null);

  const load = () => { referencesApi.competitors(selectedId).then(setCompetitors).catch(() => setCompetitors([])); };
  useEffect(() => { load(); }, [selectedId]);

  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const advertiserId = String(f.get('advertiserId') || selectedId || '');
    const brandName = String(f.get('brandName') || '').trim();
    if (!advertiserId || !brandName) { setNotice('광고주와 경쟁 브랜드명을 입력하세요.'); return; }
    try {
      await referencesApi.addCompetitor({ advertiserId, brandName, pageName: String(f.get('pageName') || '').trim() || undefined });
      setOpen(false); load();
    } catch (err) { setNotice(err instanceof Error ? err.message : '등록하지 못했습니다.'); }
  };
  const remove = async (id: string) => {
    if (!confirm('이 경쟁 브랜드를 삭제할까요?')) return;
    try { await referencesApi.removeCompetitor(id); load(); } catch (err) { setNotice(err instanceof Error ? err.message : '삭제하지 못했습니다.'); }
  };

  return (
    <div className="content-system-page">
      <PageHeader title="경쟁사 모니터링" description="광고주별 경쟁 브랜드를 등록하고, 광고 라이브러리에서 본 광고를 링크로 저장합니다." action={<button className="cs-btn cs-btn-primary" onClick={() => setOpen(true)}><Plus size={15} /> 경쟁 브랜드 등록</button>} />
      {notice && <div className="content-notice">{notice}</div>}

      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {competitors.map(c => (
          <article key={c.id} className="cs-card" style={{ padding: 18 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div><b style={{ fontSize: 15 }}>{c.brandName}</b>{c.pageName && <span style={{ color: 'var(--text-muted)', fontSize: 12.5, marginLeft: 8 }}>{c.pageName}</span>}</div>
              <div style={{ display: 'flex', gap: 6 }}>
                <a className="cs-btn" href={adLibraryUrl(c.pageName || c.brandName)} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /> 광고 보기</a>
                <button className="cs-btn" onClick={() => setLinkFor(c)}><Link2 size={14} /> 링크로 저장</button>
                <button className="cs-btn" style={{ color: '#dc2626', borderColor: '#fecaca' }} onClick={() => remove(c.id)}><Trash2 size={14} /></button>
              </div>
            </div>
          </article>
        ))}
        {!competitors.length && <div className="content-empty">등록된 경쟁 브랜드가 없습니다. 위에서 등록해보세요.</div>}
      </section>

      {linkFor && (
        <MetaAdLinkModal
          advertiserId={linkFor.advertiserId}
          advertiserName={advertisers.find(a => a.id === linkFor.advertiserId)?.name}
          defaultPageName={linkFor.pageName || linkFor.brandName}
          isCompetitor
          onClose={() => setLinkFor(null)}
          onSaved={() => { setLinkFor(null); setNotice('레퍼런스로 저장했습니다. 레퍼런스 탐색에서 볼 수 있습니다.'); }}
        />
      )}

      {open && (
        <div className="content-modal-backdrop" onClick={() => setOpen(false)}>
          <form className="content-modal" onSubmit={add} onClick={e => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <div className="content-modal-head"><div><h3>경쟁 브랜드 등록</h3></div></div>
            <div className="content-form-grid">
              <label className="span2">광고주<select name="advertiserId" defaultValue={selectedId}>{advertisers.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
              <label className="span2">경쟁 브랜드명<input name="brandName" placeholder="예: 오뚜기" required /></label>
              <label className="span2">페이스북 페이지명(선택)<input name="pageName" placeholder="검색 정확도를 높이려면 입력" /></label>
            </div>
            <div className="content-modal-actions"><button type="button" className="cs-btn" onClick={() => setOpen(false)}>취소</button><button className="cs-btn cs-btn-primary" type="submit">등록</button></div>
          </form>
        </div>
      )}
    </div>
  );
}
