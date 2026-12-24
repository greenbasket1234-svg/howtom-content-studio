import { useState, type FormEvent } from 'react';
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

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (name: string) => String(f.get(name) || '').trim();
    setSaving(true); setError('');
    try {
      await referencesApi.saveMetaLink({
        advertiserId, isCompetitor, link: text('link'), pageName: text('pageName'), headline: text('headline'),
        body: text('body'), startDate: text('startDate'), isActive: f.get('isActive') === 'on',
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : '저장하지 못했습니다.');
      setSaving(false);
    }
  };

  return (
    <div className="content-modal-backdrop" onClick={onClose}>
      <form className="content-modal" onSubmit={submit} onClick={e => e.stopPropagation()} style={{ maxWidth: 520 }}>
        <div className="content-modal-head"><div>
          <h3>Meta 광고 링크로 저장</h3>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>
            광고 라이브러리에서 광고의 ··· 메뉴로 링크를 복사하거나, 광고에 적힌 라이브러리 ID를 넣어 주세요.
            {advertiserName ? ` ${advertiserName}의 레퍼런스로 저장됩니다.` : ''}
          </p>
        </div></div>
        {error && <div className="content-notice" role="alert" style={{ background: '#fef2f2', color: '#b91c1c' }}>{error}</div>}
        <div className="content-form-grid">
          <label className="span2">광고 링크 또는 라이브러리 ID<input name="link" placeholder="https://www.facebook.com/ads/library/?id=..." required autoFocus /></label>
          <label className="span2">페이지(브랜드) 이름<input name="pageName" defaultValue={defaultPageName} maxLength={200} required /></label>
          <label className="span2">광고 본문<textarea name="body" rows={5} maxLength={4000} placeholder="광고 문구를 붙여 넣으면 AI 분석과 광고 문구 만들기에 쓸 수 있어요." /></label>
          <label className="span2">제목(선택)<input name="headline" maxLength={300} /></label>
          <label>게재 시작일(선택)<input name="startDate" type="date" /></label>
          <label style={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'end', padding: '9px 0' }}><input name="isActive" type="checkbox" defaultChecked /> 지금 게재 중</label>
        </div>
        <div className="content-modal-actions">
          <button type="button" className="cs-btn" onClick={onClose}>취소</button>
          <button className="cs-btn cs-btn-primary" type="submit" disabled={saving}>{saving ? '저장 중...' : '저장'}</button>
        </div>
      </form>
    </div>
  );
}
