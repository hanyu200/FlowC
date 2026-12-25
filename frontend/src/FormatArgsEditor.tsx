import { useLayoutEffect, useRef, useState } from 'react';
import { TypeSelect } from './TypeFields';
import { formatRowHint, formatTemplateParts, formatValueTypes, PRINTF_VALUE_TYPES, type FormatArgRow, type PrintfTemplatePart } from './formatArgs';

const FIXED_LABEL: Record<string, string> = { buffer: '目标缓冲区变量名', size: '缓冲区最大长度' };
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function serializeParts(parts: PrintfTemplatePart[]): string {
  return parts.map(p => p.kind === 'text' ? esc(p.text).replace(/\n/g, '<br>') : p.kind === 'raw' ? `<span class="format-raw-token" contenteditable="false" draggable="false" data-format-raw="${esc(p.text)}">${esc(p.text)}</span>` : `<span class="format-type-token" contenteditable="false" draggable="false" data-format-type="${esc(p.type)}" title="类型参数 ${esc(p.type)}：按住拖到新位置">${esc(p.type)}</span>`).join('');
}
function readParts(root: HTMLElement): PrintfTemplatePart[] {
  const out: PrintfTemplatePart[] = [];
  const text = (s: string) => { if (!s) return; const last = out[out.length - 1]; if (last?.kind === 'text') last.text += s; else out.push({ kind: 'text', text: s }); };
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) { text((n.nodeValue || '').replace(/[\u00a0 ]/g, '␣')); return; }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const el = n as HTMLElement;
    if (el.dataset.formatRaw !== undefined) { out.push({ kind: 'raw', text: el.dataset.formatRaw }); return; }
    if (el.dataset.formatType) { out.push({ kind: 'type', type: el.dataset.formatType }); return; }
    if (el.tagName === 'BR') { text('\n'); return; }
    el.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk); return out;
}
const isFormatToken = (node: Node): node is HTMLElement => node.nodeType === Node.ELEMENT_NODE && ((node as HTMLElement).classList.contains('format-type-token') || (node as HTMLElement).classList.contains('format-raw-token'));
/** Caret coordinate in the editable stream. An atomic type token contributes exactly one unit
 *  (never the letters of its label). Counting its label text used to make the coordinate collide
 *  with a text node *inside* the non-editable token after deleting the character next to it,
 *  which dropped keyboard focus from the editor. */
function caretOffset(root: HTMLElement): number {
  const sel = window.getSelection(); if (!sel?.rangeCount) return 0; const r = sel.getRangeAt(0);
  if (r.startContainer !== root && !root.contains(r.startContainer)) return 0;
  let count = 0, done = false;
  const addWhole = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { count += (node.nodeValue || '').length; return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (isFormatToken(el) || el.tagName === 'BR') { count += 1; return; }
    el.childNodes.forEach(addWhole);
  };
  const visit = (node: Node) => {
    if (done) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const len = (node.nodeValue || '').length;
      if (node === r.startContainer) { count += Math.min(r.startOffset, len); done = true; } else count += len;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (isFormatToken(el)) {
      if (el === r.startContainer || el.contains(r.startContainer)) { count += r.startOffset > 0 ? 1 : 0; done = true; } else count += 1;
      return;
    }
    if (el.tagName === 'BR') {
      if (el === r.startContainer) { count += r.startOffset > 0 ? 1 : 0; done = true; } else count += 1;
      return;
    }
    if (el === r.startContainer) {
      const kids = Array.from(el.childNodes); for (let i = 0; i < r.startOffset && i < kids.length; i++) addWhole(kids[i]);
      done = true; return;
    }
    el.childNodes.forEach(visit);
  };
  visit(root); return count;
}
function restoreCaret(root: HTMLElement, offset: number) {
  // React re-applies the serialized HTML after emit. Keep the editable host focused, then put the
  // native selection back in a real editable text node / element boundary (never in token text).
  if (document.activeElement !== root) { try { root.focus({ preventScroll: true }); } catch { root.focus(); } }
  const sel = window.getSelection(); if (!sel) return;
  const r = document.createRange(), left = { value: Math.max(0, offset) }; let placed = false;
  const place = (parent: Node) => {
    const kids = Array.from(parent.childNodes);
    for (let i = 0; i < kids.length && !placed; i++) {
      const node = kids[i]!;
      if (node.nodeType === Node.TEXT_NODE) {
        const len = (node.nodeValue || '').length;
        if (left.value <= len) { r.setStart(node, left.value); placed = true; return; }
        left.value -= len; continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (isFormatToken(el) || el.tagName === 'BR') {
        if (left.value <= 0) { r.setStart(parent, i); placed = true; return; }
        left.value -= 1; continue;
      }
      place(el); if (placed) return;
    }
  };
  place(root);
  if (!placed) { r.selectNodeContents(root); r.collapse(false); } else r.collapse(true);
  sel.removeAllRanges(); sel.addRange(r);
}
function makeToken(type: string): HTMLElement {
  const span = document.createElement('span'); span.className = 'format-type-token'; span.contentEditable = 'false'; span.draggable = false; span.dataset.formatType = type; span.title = `类型参数 ${type}：按住拖到新位置`; span.textContent = type; return span;
}
/** Editable rich template: text is typed as normal text, types are atomic outlined draggable
 *  nodes. A dropped type is inserted at the pointer coordinate (not the old text caret). */
function PrintfTemplateEditor({ callee, format, rows, parts, onChange }: { callee: string; format: string; rows: FormatArgRow[]; parts?: PrintfTemplatePart[]; onChange: (parts: PrintfTemplatePart[]) => void }) {
  const ref = useRef<HTMLDivElement>(null), pendingCaret = useRef<number | null>(null);
  const [over, setOver] = useState(false);
  const [dropCaret, setDropCaret] = useState<{ left: number; top: number; height: number } | null>(null);
  if (callee !== 'printf' && callee !== 'scanf') return null;
  const value = parts || formatTemplateParts(callee, format, rows);
  const candidateTypes = [...new Set(rows.map(r => r.type))];
  const html = serializeParts(value);
  useLayoutEffect(() => { if (pendingCaret.current !== null && ref.current) { restoreCaret(ref.current, pendingCaret.current); pendingCaret.current = null; } }, [html]);
  const emit = () => { if (ref.current) onChange(readParts(ref.current)); };
  const insertNewline = () => {
    const editor = ref.current; if (!editor) return; editor.focus();
    const sel = window.getSelection(); let range: Range;
    if (sel?.rangeCount && editor.contains(sel.getRangeAt(0).startContainer)) range = sel.getRangeAt(0).cloneRange();
    else { range = document.createRange(); range.selectNodeContents(editor); range.collapse(false); }
    range.deleteContents(); const node = document.createTextNode('↵'); range.insertNode(node);
    const after = document.createRange(); after.setStartAfter(node); after.collapse(true); sel?.removeAllRanges(); sel?.addRange(after);
    pendingCaret.current = null; emit();
  };
  const locate = (editor: HTMLElement, x: number, y: number, exclude?: HTMLElement): Range | null => {
    const doc = document as any; let range: Range | null = null;
    if (doc.caretRangeFromPoint) range = doc.caretRangeFromPoint(x, y) as Range | null;
    else if (doc.caretPositionFromPoint) { const p = doc.caretPositionFromPoint(x, y); if (p) { range = document.createRange(); range.setStart(p.offsetNode, p.offset); range.collapse(true); } }
    if (!range || !editor.contains(range.startContainer)) return null;
    const inside = (range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer as HTMLElement : range.startContainer.parentElement)?.closest('.format-type-token,.format-raw-token') as HTMLElement | null;
    if (inside && editor.contains(inside) && inside !== exclude) {
      const box = inside.getBoundingClientRect(), after = x > box.left + box.width / 2;
      const r = document.createRange(); if (after) r.setStartAfter(inside); else r.setStartBefore(inside); r.collapse(true); range = r;
    }
    return range;
  };
  const showDropCaret = (editor: HTMLElement, range: Range | null) => {
    if (!range) { setDropCaret(null); return; }
    const er = editor.getBoundingClientRect(), rr = range.getClientRects()[0] || range.getBoundingClientRect();
    if (!rr || (!rr.width && !rr.height && rr.left === 0 && rr.top === 0)) { setDropCaret(null); return; }
    const next = { left: Math.round(rr.left - er.left), top: Math.round(rr.top - er.top), height: Math.max(20, Math.round(rr.height || 20)) };
    setDropCaret(prev => prev && prev.left === next.left && prev.top === next.top && prev.height === next.height ? prev : next);
  };
  const insertAt = (type: string, x: number, y: number, moving?: HTMLElement): boolean => {
    const editor = ref.current; if (!editor) return false;
    let range = locate(editor, x, y, moving);
    if (!range || (moving && (range.startContainer === moving || moving.contains(range.startContainer)))) return false;
    if (moving) { moving.remove(); range = locate(editor, x, y); if (!range) return false; }
    const token = makeToken(type); range.insertNode(token);
    const after = document.createRange(); after.setStartAfter(token); after.collapse(true); const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(after);
    pendingCaret.current = null; emit(); return true;
  };
  const drop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault(); setOver(false); setDropCaret(null);
    const type = e.dataTransfer.getData('application/x-flowc-type') || e.dataTransfer.getData('text/plain'); if (!type || !PRINTF_VALUE_TYPES.includes(type)) return;
    insertAt(type, e.clientX, e.clientY);
  };
  // Existing tokens use a custom mouse drag instead of native HTML5 text dragging: Edge would
  // otherwise select the token's text and show its "search on drag" flyout. preventDefault on
  // mousedown also suppresses text selection; the drop is resolved from the mouseup coordinates.
  const startTokenDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return; const editor = ref.current;
    const token = (e.target as HTMLElement).closest?.('.format-type-token') as HTMLElement | null;
    if (!editor || !token || !editor.contains(token)) return;
    e.preventDefault(); e.stopPropagation();
    const type = token.dataset.formatType || ''; if (!type) return;
    const sx = e.clientX, sy = e.clientY; let started = false, ghost: HTMLElement | null = null;
    const move = (ev: MouseEvent) => {
      ev.preventDefault();
      if (!started && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 3) {
        started = true; ghost = makeToken(type); ghost.classList.add('format-token-ghost'); document.body.appendChild(ghost);
        token.classList.add('dragging'); document.body.classList.add('format-token-dragging');
      }
      if (ghost) { ghost.style.left = `${ev.clientX + 8}px`; ghost.style.top = `${ev.clientY + 8}px`; }
      if (started) {
        const range = locate(editor, ev.clientX, ev.clientY, token);
        if (!range || range.startContainer === token || token.contains(range.startContainer)) setDropCaret(null);
        else showDropCaret(editor, range);
      }
    };
    const up = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', move); ghost?.remove(); token.classList.remove('dragging'); document.body.classList.remove('format-token-dragging'); setDropCaret(null);
      if (started) insertAt(type, ev.clientX, ev.clientY, token);
    };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up, { once: true });
  };
  const editorTestId = callee === 'scanf' ? 'scanf-template-input' : 'printf-template-input';
  return <div className="format-template-row" data-testid={callee === 'scanf' ? 'scanf-template-row' : 'printf-template-row'} data-callee={callee}>
    <div className="format-template-head"><span className="format-template-label">文本 + 类型</span><small>直接输入文字；类型是描边标记，可从下方拖入，也可拖动标记到任意字符位置</small></div>
    <div className="format-template-wrap">
      <div ref={ref} className={`mono format-template-input ${over ? 'drag-over' : ''}`} data-testid={editorTestId} contentEditable suppressContentEditableWarning spellCheck={false} role="textbox" aria-label={`${callee} 文本与类型模板`}
        dangerouslySetInnerHTML={{ __html: html }}
        onInput={e => { pendingCaret.current = caretOffset(e.currentTarget); emit(); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); insertNewline(); } }}
        onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(true); showDropCaret(e.currentTarget, locate(e.currentTarget, e.clientX, e.clientY)); }}
        onDragLeave={() => { setOver(false); setDropCaret(null); }} onDrop={drop} onMouseDown={startTokenDrag} />
      {dropCaret && <span className="format-drop-caret" data-testid="format-drop-caret" aria-hidden="true" style={{ left: dropCaret.left, top: dropCaret.top, height: dropCaret.height }} />}
    </div>
    <div className="format-type-palette"><span>参数列表中已有的类型（可拖动）：</span>{candidateTypes.length ? candidateTypes.map(type => <span key={type} className="format-drag-type" data-testid="format-drag-type" data-type={type} draggable title={`拖到模板中：${type}`} onDragStart={e => { e.dataTransfer.setData('application/x-flowc-type', type); e.dataTransfer.setData('text/plain', type); e.dataTransfer.effectAllowed = 'copy'; }} onDragEnd={() => { setOver(false); setDropCaret(null); }}>{type}</span>) : <em>暂无类型，先在下方添加或选择参数类型</em>}<button type="button" className="format-newline-btn" data-testid="format-newline-btn" title="在光标处增加回车换行（生成 C 格式串中的 \n）" onMouseDown={e => e.preventDefault()} onClick={insertNewline}>↵ 回车换行</button></div>
  </div>;
}

/** Formatted calls separate the format literal from its typed placeholder parameters. printf
 *  additionally has a rich writable text/type template; scanf rows declare destination variables. */
export default function FormatArgsEditor({ callee, format, parts, fixed, rows, onFixedChange, onRowsChange, onAdd, onTemplateChange }: {
  callee: string; format: string; parts?: PrintfTemplatePart[]; fixed: FormatArgRow[]; rows: FormatArgRow[];
  onFixedChange: (rows: FormatArgRow[]) => void; onRowsChange: (rows: FormatArgRow[]) => void; onAdd: () => void; onTemplateChange: (parts: PrintfTemplatePart[]) => void;
}) {
  const options = formatValueTypes(callee); const scan = callee === 'scanf';
  const move = (i: number, d: number) => { const a = [...rows]; [a[i], a[i + d]] = [a[i + d]!, a[i]!]; onRowsChange(a); };
  return <>
    {fixed.length > 0 && <div className="format-fixed-args" data-testid="format-fixed-args">
      <div className="format-subhead">固定参数 · 在格式字符串之前传入</div>
      {fixed.map((r, i) => <div className="fn-param-row format-param-row format-fixed-row" data-testid="format-fixed-row" data-param-id={r.id} data-role={r.role} key={r.id}>
        <TypeSelect value={r.type} options={options} onChange={v => onFixedChange(fixed.map((q, j) => j === i ? { ...q, type: v } : q))} testId="format-fixed-type" className="fn-param-type" label={`第 ${i + 1} 个固定参数的类型`} title="固定参数的数据类型" />
        <input className="mono fn-param-name format-param-value" data-testid="format-fixed-value" aria-label={`固定参数：${FIXED_LABEL[r.role] || r.role}`} title={FIXED_LABEL[r.role]} value={r.value} spellCheck={false} placeholder={FIXED_LABEL[r.role]} onChange={e => onFixedChange(fixed.map((q, j) => j === i ? { ...q, value: e.target.value } : q))} />
        <span className="format-fixed-spacer" /><span className="format-fixed-spacer" /><span className="format-fixed-spacer" />
      </div>)}
    </div>}
    <div className="fn-param-section format-param-section" data-testid="format-args-editor">
      {(callee === 'printf' || callee === 'scanf') && <PrintfTemplateEditor callee={callee} format={format} rows={rows} parts={parts} onChange={onTemplateChange} />}
      <div className="fn-param-head"><span>{callee} 参数列表 · {scan ? '接收变量' : '输出参数'}（类型 + {scan ? '变量名' : '值 / 表达式'}）</span><small>{rows.length ? `${rows.length} 个参数 · 格式串自动同步` : '添加参数将自动生成占位符'}</small></div>
      {rows.length > 0 && <div className="fn-param-list">
        {rows.map((r, i) => <div className="fn-param-row format-param-row" data-testid="format-param-row" data-param-id={r.id} data-role="value" key={r.id}>
          <TypeSelect value={r.type} options={options} onChange={v => onRowsChange(rows.map((q, j) => j === i ? { ...q, type: v } : q))} testId="format-param-type" className="fn-param-type" label={`占位参数 ${i + 1} 的数据类型`} title="由占位符自动生成，可手动调整" />
          <input className="mono fn-param-name format-param-value" data-testid="format-param-value" aria-label={`占位参数 ${i + 1} 的${scan ? '接收变量名' : '值或表达式'}`} title={formatRowHint(callee, r)} value={r.value} spellCheck={false} placeholder={formatRowHint(callee, r)} onChange={e => onRowsChange(rows.map((q, j) => j === i ? { ...q, value: e.target.value } : q))} />
          <button type="button" className="fn-param-btn" data-testid="format-param-up" title="上移这一项" aria-label={`上移第 ${i + 1} 个参数`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
          <button type="button" className="fn-param-btn" data-testid="format-param-down" title="下移这一项" aria-label={`下移第 ${i + 1} 个参数`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>↓</button>
          <button type="button" className="fn-param-btn danger-text" data-testid="format-param-remove" title="删除这一项" aria-label={`删除第 ${i + 1} 个参数`} onClick={() => onRowsChange(rows.filter((_, j) => j !== i))}>×</button>
        </div>)}
      </div>}
      <button type="button" className="fn-param-add" data-testid="format-param-add" onClick={onAdd}><span>＋</span> 添加参数（自动追加 %d）</button>
      <div className="format-param-legend">格式字符串由模板中的类型标记自动生成并隐藏，只在底部预览最终 C 调用。修改参数类型会同步替换模板中对应标记；添加 / 删除参数会增删对应标记。{scan ? <>输入行只填接收变量名，标量自动取地址 <code>&amp;n</code>。</> : <>模板文字可直接编辑，类型标记可拖动到任意位置。</>}</div>
    </div>
  </>;
}
