import { analyzeCompliance } from './complianceEngine';
import type { BlogDraft, BlogDraftEngine, BlogProject } from './blogTypes';

export const DRAFT_LABEL: Record<BlogDraftEngine, string> = { autopost: '오토포스트', own: '자체 AI' };
const ENGINES: BlogDraftEngine[] = ['autopost', 'own'];

/** 지금 본문을 초안 칸에 넣을 모양으로 바꿉니다(사용자가 고친 내용 포함). */
export function snapshotDraft(project: BlogProject): BlogDraft {
  return {
    titles: project.titleOptions, title: project.selectedTitle, blocks: project.blocks, tags: project.tags || [],
    metaDescription: project.metaDescription || '', billing: project.billing ?? null, providerDraftId: project.providerDraftId ?? null,
    createdAt: (project.activeDraft && project.drafts?.[project.activeDraft]?.createdAt) || project.updatedAt,
  };
}

/** 오토포스트 글과 자체 AI 글을 나란히 보고 하나를 고르는 창입니다. */
export function BlogDraftCompareModal({ project, sanitize, toText, locked, onClose, onUse }: {
  project: BlogProject; sanitize: (html: string) => string; toText: (html: string) => string; locked: boolean;
  onClose: () => void; onUse: (engine: BlogDraftEngine) => void;
}) {
  return <div className="modal-backdrop" onClick={onClose}>
    <div className="modal-card blog26-compare" role="dialog" aria-modal="true" aria-label="두 글 비교" onClick={e => e.stopPropagation()}>
      <div className="modal-head"><div><h3>두 글 비교</h3><p>메인 키워드: {project.primaryKeyword}. 고르지 않은 글도 지워지지 않아요.</p></div><button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">×</button></div>
      <div className="blog26-compare-grid">{ENGINES.map(engine => {
        const active = project.activeDraft === engine;
        const draft = active ? snapshotDraft(project) : project.drafts?.[engine];
        if (!draft) return null;
        const html = draft.blocks.map(b => b.type === 'html' ? (b.text || '') : `<p>${sanitize(`${b.title || ''} ${b.text || ''}`)}</p>`).join('\n');
        const text = toText(html).replace(/\s+/g, ' ').trim();
        const keywordCount = project.primaryKeyword ? text.split(project.primaryKeyword).length - 1 : 0;
        // HTML 태그 속 값(width:100% 등)이 주의 표현으로 잡히지 않게 글자만 검사합니다.
        const issues = analyzeCompliance({ ...project, selectedTitle: draft.title, blocks: [{ blockId: engine, type: 'paragraph', title: draft.title, text }] }).filter(i => i.severity !== 'info');
        const phrases = Array.from(new Set(issues.map(i => i.phrase)));
        return <section key={engine}>
          <header><b>{DRAFT_LABEL[engine]}</b>{active
            ? <span className="blog26-pill success">지금 본문</span>
            : <button type="button" className="btn primary mini" onClick={() => onUse(engine)} disabled={locked}>이 글 쓰기</button>}</header>
          <ul className="blog26-compare-stats">
            <li>글자 수(공백 포함) <b>{text.length.toLocaleString()}자</b></li>
            <li>메인 키워드 <b>{keywordCount}번</b></li>
            <li>주의 표현 <b>{phrases.length ? phrases.join(', ') : '없음'}</b></li>
          </ul>
          <h4>{draft.title || '제목 없음'}</h4>
          <div className="blog26-html-preview" dangerouslySetInnerHTML={{ __html: sanitize(html) }}/>
        </section>;
      })}</div>
    </div>
  </div>;
}
