import { useState, type FormEvent } from 'react';
import { parseAdLibraryCard } from './parseAdLibraryCard';
import { referencesApi } from './referencesApi';

type Props = {
  advertiserId?: string;
  advertiserName?: string;
  defaultPageName?: string;
  isCompetitor?: boolean;
  onClose: () => void;
  onSaved: () => void;
};

/** Meta 광고 라이브러리 웹사이트에서 찾은 광고를 링크와 문구로 저장합니다. */
export function MetaAdLinkModal({ advertiserId, advertiserName, defaultPageName, isCompetitor, onClose, onSaved }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [pasteNote, setPasteNote] = useState('');
  const [form, setForm] = useState({ link: '', pageName: defaultPageName || '', body: '', headline: '', startDate: '', isActive: true });
  const set = (patch: Partial<typeof form>) => setForm(prev => ({ ...prev, ...patch }));

  /** 통째로 붙여 넣은 글을 나눠 아래 칸을 채웁니다. 다른 광고를 다시 붙여 넣으면 이전 값은 지웁니다. */
  const fillFromPaste = (raw: string) => {
    if (!raw.trim()) { setPasteNote(''); return; }
    const ad = parseAdLibraryCard(raw);
    if (!ad.link && !ad.pageName) { setPasteNote('광고 정보를 찾지 못했어요. 라이브러리 ID부터 문구까지 함께 복사하거나 아래 칸에 직접 넣어 주세요.'); return; }
    set({
      link: ad.link || '', pageName: ad.pageName || defaultPageName || '', body: ad.body || '',
      headline: ad.headline || '', startDate: ad.startDate || '', isActive: ad.isActive ?? true,
    });
    const missing = [!ad.link && '라이브러리 ID', !ad.pageName && '브랜드 이름', !ad.startDate && '시작일', !ad.body && '본문'].filter(Boolean);
    setPasteNote([
      ad.adCount > 1 ? `광고 ${ad.adCount}개가 들어 있어 첫 번째 광고만 채웠어요.` : '아래 칸을 채웠어요. 맞는지 확인하고 저장하세요.',
      missing.length ? `못 찾은 항목: ${missing.join(', ')}` : '',
    ].filter(Boolean).join(' '));
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSaving(true); setError('');
    try {
      await referencesApi.saveMetaLink({
        ...form, advertiserId, isCompetitor,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : '저장하지 못했습니다.');
      setSaving(false);
    }
  };

  return (
    <div className="content-modal-backdrop" onClick={onClose}>
      <form className="content-modal" onSubmit={submit} onClick={e => e.stopPropagation()} style={{ maxWidth: 520, maxHeight: '92vh', overflowY: 'auto' }}>
        <div className="content-modal-head"><div>
          <h3>Meta 광고 링크로 저장</h3>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>
            광고 라이브러리에서 라이브러리 ID부터 광고 문구까지 드래그해 복사한 뒤 붙여 넣으면 아래 칸이 채워집니다.
            {advertiserName ? ` ${advertiserName}의 레퍼런스로 저장됩니다.` : ''}
          </p>
        </div></div>
        {error && <div className="content-notice" role="alert" style={{ background: '#fef2f2', color: '#b91c1c' }}>{error}</div>}
        <div className="content-form-grid">
          <label className="span2">광고 글 통째로 붙여 넣기<textarea name="paste" rows={4} autoFocus onChange={e => fillFromPaste(e.target.value)} placeholder="복사한 광고 글을 여기에 붙여 넣으세요." /></label>
          {pasteNote && <div className="content-notice span2" role="status" style={{ margin: 0 }}>{pasteNote}</div>}
          <label className="span2">광고 링크 또는 라이브러리 ID<input name="link" placeholder="https://www.facebook.com/ads/library/?id=..." value={form.link} onChange={e => set({ link: e.target.value })} required /></label>
          <label className="span2">페이지(브랜드) 이름<input name="pageName" value={form.pageName} onChange={e => set({ pageName: e.target.value })} maxLength={200} required /></label>
          <label className="span2">광고 본문<textarea name="body" rows={4} value={form.body} onChange={e => set({ body: e.target.value })} maxLength={4000} placeholder="광고 문구를 붙여 넣으면 AI 분석과 광고 문구 만들기에 쓸 수 있어요." /></label>
          <label className="span2">제목(선택)<input name="headline" value={form.headline} onChange={e => set({ headline: e.target.value })} maxLength={300} /></label>
          <label>게재 시작일(선택)<input name="startDate" type="date" value={form.startDate} onChange={e => set({ startDate: e.target.value })} /></label>
          <label style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'end', padding: '9px 0' }}><input name="isActive" type="checkbox" checked={form.isActive} onChange={e => set({ isActive: e.target.checked })} /> 지금 게재 중</label>
        </div>
        <div className="content-modal-actions">
          <button type="button" className="cs-btn" onClick={onClose}>취소</button>
          <button className="cs-btn cs-btn-primary" type="submit" disabled={saving}>{saving ? '저장 중...' : '저장'}</button>
        </div>
      </form>
    </div>
  );
}
