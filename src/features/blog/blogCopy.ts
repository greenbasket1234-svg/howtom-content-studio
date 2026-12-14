import DOMPurify from 'dompurify';
import type { BlogBlock } from './blogTypes';

/** 화면에 HTML을 그리기 전과 복사하기 전에 거치는 새니타이즈입니다. */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
}
function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/** 본문 블록만 HTML로 만듭니다(제목은 네이버 블로그 제목 칸에 따로 붙여넣습니다). */
export function blocksToHtml(blocks: BlogBlock[]): string {
  const html = blocks.map(b => {
    const text = b.text || '';
    switch (b.type) {
      case 'html': return text;
      case 'h2': return `<h2>${escapeHtml(b.title || text)}</h2>`;
      case 'h3': return `<h3>${escapeHtml(b.title || text)}</h3>`;
      case 'quote': return `<blockquote>${escapeHtml(text)}</blockquote>`;
      case 'list': return `<ul>${text.split('\n').filter(Boolean).map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`;
      case 'faq': return `<p><strong>${escapeHtml(b.title || '')}</strong><br>${escapeHtml(text)}</p>`;
      case 'cta': return `<p><strong>${escapeHtml(text)}</strong></p>`;
      case 'divider': return '<hr>';
      case 'image': return text ? `<figure><img src="${text}" alt=""/></figure>` : '';
      default: return text ? `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>` : '';
    }
  }).filter(Boolean).join('\n');
  return sanitizeHtml(html);
}
/** 해시태그를 "#태그 #태그" 한 줄로 만듭니다. */
export function tagsLine(tags: string[], tagsText = ''): string {
  if (tagsText.trim()) return tagsText.trim();
  return tags.map(t => String(t).trim()).filter(Boolean).map(t => (t.startsWith('#') ? t : `#${t.replace(/\s+/g, '')}`)).join(' ');
}
export async function copyPlain(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;left:-99999px;top:0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand('copy'); ta.remove();
  if (!ok) throw new Error('이 브라우저에서는 복사를 쓸 수 없어요.');
}
/** 서식(굵게·소제목·사진)이 네이버 블로그에 그대로 붙도록 HTML과 텍스트를 함께 복사합니다. */
export async function copyRich(htmlString: string): Promise<void> {
  const container = document.createElement('div');
  container.innerHTML = htmlString;
  container.style.cssText = 'position:fixed;left:-99999px;top:0;white-space:pre-wrap';
  document.body.appendChild(container);
  const text = (container.innerText || container.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  try {
    if (window.isSecureContext && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      try {
        await navigator.clipboard.write([new ClipboardItem({
          'text/html': new Blob([htmlString], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        })]);
        return;
      } catch { /* 아래 방식으로 진행 */ }
    }
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange(); range.selectNodeContents(container);
      sel.removeAllRanges(); sel.addRange(range);
      const ok = document.execCommand('copy');
      sel.removeAllRanges();
      if (ok) return;
    }
    await copyPlain(text);
  } finally {
    container.remove();
  }
}
