import { useState } from 'react';
import type { Frame, Snapshot, VarItem } from './types';

function isCharType(t?: string) { return !!t && /(^|\s)char\b/.test(t) && !t.includes('*'); }
function asciiChar(n: number) { return n >= 32 && n < 127 ? String.fromCharCode(n) : n === 10 ? '\\n' : n === 9 ? '\\t' : n === 0 ? '\\0' : '·'; }
function scalarText(type: string, value: any): string {
  if (typeof value === 'number') { if (isCharType(type)) return `${value} '${asciiChar(value)}'`; return String(value); }
  if (value === null || value === undefined) return '∅';
  return String(value);
}

function miniSummary(tv: any): string {
  if (!tv) return '';
  const v = tv.value;
  if (typeof v === 'number' || typeof v === 'string') return scalarText(tv.type || '', v);
  if (Array.isArray(v)) { const head = v.slice(0, 5).map((x: any) => typeof x === 'object' ? miniSummary({ type: tv.type, value: x }) : String(x)).join(', '); return `[${head}${v.length > 5 ? ', …' : ''}]`; }
  if (v && typeof v === 'object') { const ks = Object.keys(v); return `{${ks.slice(0, 5).map(k => `${k}=${miniSummary(v[k])}`).join(', ')}${ks.length > 5 ? ', …' : ''}}`; }
  return String(v);
}
function isStructRecord(v: any): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
}

function TypedValue({ tv, depth = 0 }: { tv: any; depth?: number }) {
  if (!tv) return <span className="muted">—</span>;
  const v = tv.value;
  if (depth > 64) return <span className="muted">{'{…}'}</span>;
  if (Array.isArray(v)) {
    const numeric = v.every((x: any) => typeof x !== 'object' || x === null);
    if (numeric) return <span className="inline-array">[{v.slice(0, 24).map((x: any, i: number) => <span key={i} className="inline-array-item" title={`[${i}] = ${x}`}>{scalarText(tv.type || '', x)}</span>)}<span className="muted"> </span>{(tv.length ?? v.length) > 24 ? <span className="more">… 共 {tv.length ?? v.length} 项</span> : null}]</span>;
    return <span className="typed-object">{v.slice(0, 16).map((x: any, i: number) => <span key={i} className="typed-field"><span className="muted">{i}:</span> {typeof x === 'object' && x !== null ? <TypedValue tv={{ type: tv.type, value: x }} depth={depth + 1} /> : String(x)}</span>)}</span>;
  }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    if (!ks.length) return <span className="muted">{'{}'}</span>;
    return <span className="typed-object">{ks.map(k => <span key={k} className="typed-field" title={`${v[k].type || ''} ${k}${v[k].offset !== undefined ? ' @ offset ' + v[k].offset : ''}`}>{k}=<TypedValue tv={v[k]} depth={depth + 1} />{v[k].deref ? <span className="deref-inline"> → <TypedValue tv={v[k].deref} depth={depth + 1} /></span> : null}</span>)}</span>;
  }
  if (tv.deref) return <span>{scalarText(tv.type || '', v)}<span className="deref-inline"> → *<TypedValue tv={tv.deref} depth={depth + 1} /></span></span>;
  return <span>{scalarText(tv.type || '', v)}</span>;
}

/** Recursive struct member tree. Every nested by-value struct (or pointer dereference to a
 * struct) owns its own expander, so levels are opened on demand all the way down to scalars. */
function StructMembers({ fields, depth = 0, path }: { fields: Record<string, any>; depth?: number; path: string }) {
  return <div className="member-table" data-struct-depth={depth}>
    {Object.keys(fields).map(name => <StructMemberRow key={name} fieldName={name} tv={fields[name]} depth={depth} path={`${path}.${name}`} />)}
  </div>;
}

function StructMemberRow({ fieldName, tv, depth, path }: { fieldName: string; tv: any; depth: number; path: string }) {
  const [open, setOpen] = useState(false);
  const nestedValue = isStructRecord(tv?.value) ? tv.value : null;
  const nestedDeref = tv?.deref && isStructRecord(tv.deref.value) ? tv.deref : null;
  const expandable = !!nestedValue || !!nestedDeref;
  const summary = nestedValue
    ? <span className="struct-summary">{miniSummary({ type: tv.type, value: nestedValue })}</span>
    : nestedDeref
      ? <span className="ptr-summary"><span className="addr mono">{typeof tv.value === 'number' ? '0x' + tv.value.toString(16) : tv.value}</span><span className="deref-inline"> → {miniSummary({ type: nestedDeref.type, value: nestedDeref.value })}</span></span>
      : <TypedValue tv={tv} depth={depth + 1} />;
  return <>
    <div className={`member-row ${expandable ? 'expandable' : ''}`} data-member-path={path} data-member-type={tv?.type || ''} data-expandable={expandable ? 'true' : undefined} onClick={() => expandable && setOpen(o => !o)} role={expandable ? 'button' : undefined} aria-expanded={expandable ? open : undefined} title={expandable ? `点击${open ? '收起' : '展开'} ${tv?.type || fieldName} ${fieldName}` : `${tv?.type || ''} ${fieldName}`}>
      <span className="member-name"><span className="member-expander">{expandable ? (open ? '▾' : '▸') : ''}</span><span className="mono">{fieldName}</span></span>
      <span className="type-badge small">{tv?.type}</span>
      <span className="member-val">{summary}</span>
      <span className="member-off" title="相对于所属 struct 起始地址的偏移">+{tv?.offset ?? '—'}</span>
    </div>
    {open && nestedValue && <div className="member-children" data-struct-parent={path}>
      <StructMembers fields={nestedValue} depth={depth + 1} path={path} />
    </div>}
    {open && !nestedValue && nestedDeref && <div className="member-children" data-struct-parent={path}>
      <div className="nested-deref-head"><span className="deref-star">* →</span> <span className="type-badge small">{nestedDeref.type}</span>{tv.derefNote && <span className="muted"> {tv.derefNote}</span>}</div>
      <StructMembers fields={nestedDeref.value} depth={depth + 1} path={`${path}:deref`} />
    </div>}
  </>;
}

function PointerDetail({ v }: { v: VarItem }) {
  if (!v.deref) return <div className="detail-note">{v.value === '0x0' ? '空指针 NULL，没有可解引用的目标。' : '目标地址当前不可读（未初始化或未映射），不展开。'}</div>;
  const d = v.deref;
  const isStruct = d.value && typeof d.value === 'object' && !Array.isArray(d.value);
  return <div className="ptr-detail">
    <div className="ptr-target-head"><span className="deref-star">*p</span><span className="type-badge">{d.type}</span>{d.addr && <span className="addr">{d.addr}</span>}{v.derefNote && <span className="muted"> {v.derefNote}</span>}</div>
    {isStruct ? <StructMembers fields={d.value} depth={1} path="ptr-deref" /> : <div className="ptr-scalar-val"><TypedValue tv={d} depth={1} /></div>}
  </div>;
}

function VarRow({ v, rowKey }: { v: VarItem; rowKey: string }) {
  const [open, setOpen] = useState(false);
  const init = v.initialized !== false;
  const expandable = init && (v.kind === 'array' || v.kind === 'struct' || (v.kind === 'ptr' && !!v.deref));
  let summary: any = null;
  if (!init) summary = <span className="uninit">未初始化</span>;
  else if (v.kind === 'array') {
    const arr = Array.isArray(v.value) ? v.value : [];
    summary = <span className="array-summary"><span className="bracket">[</span>{arr.slice(0, 8).map((x: any, i: number) => <span key={i} className="arr-val">{typeof x === 'number' ? scalarText(v.type, x) : (x && typeof x === 'object' ? '{…}' : String(x))}{i < Math.min(arr.length, 8) - 1 ? ', ' : ''}</span>)}{v.length && v.length > 8 ? <span className="more"> …</span> : null}<span className="bracket">]</span>{v.text !== undefined && <span className="char-preview"> “{v.text}”</span>}</span>;
  } else if (v.kind === 'struct') {
    summary = <span className="struct-summary">{miniSummary({ type: v.type, value: v.value })}</span>;
  } else if (v.kind === 'ptr') {
    summary = <span className="ptr-summary"><span className="addr mono">{typeof v.value === 'number' ? '0x' + v.value.toString(16) : v.value}</span>{v.deref && <span className="deref-inline"> → {v.deref.type === 'struct' || (v.deref.value && typeof v.deref.value === 'object' && !Array.isArray(v.deref.value)) ? `{${Object.keys(v.deref.value || {}).slice(0, 3).map(k => `${k}=${miniSummary(v.deref.value[k])}`).join(', ')}}` : miniSummary(v.deref)}</span>}</span>;
  } else summary = <span className="scalar-summary">{scalarText(v.type, v.value)}</span>;
  return <div className={`var-item ${v.changed ? 'changed' : ''} ${!init ? 'uninit-row' : ''} ${v.isReturn ? 'return-var-row' : ''}`} data-varname={v.name} data-return-var={v.isReturn ? 'true' : undefined}>
    <div className={`var-row-main ${expandable ? 'expandable' : ''}`} onClick={() => expandable && setOpen(o => !o)} role={expandable ? 'button' : undefined} title={expandable ? '点击展开 / 收起' : undefined}>
      <span className="col-name"><span className="expander">{expandable ? (open ? '▾' : '▸') : ''}</span><span className="var-name mono">{v.name}</span>{v.changed && <span className="changed-dot" title="本步发生变化" />}</span>
      <span className="col-type"><span className="type-badge" title={v.type}>{v.type}</span></span>
      <span className="col-val mono">{summary}</span>
      <span className="col-addr mono" title={v.addr}>{v.addr || '—'}</span>
    </div>
    {open && <div className="var-detail" data-for={rowKey}>
      {v.kind === 'array' && <>
        {v.text !== undefined && <div className="char-array-text"><span className="mini-label">char[] 预览</span><code>"{v.text}"</code></div>}
        <div className="array-grid">{Array.isArray(v.value) && v.value.map((x: any, i: number) => <div className="array-cell" key={i}><span className="cell-idx">[{i}]</span><span className="cell-val">{typeof x === 'object' && x !== null ? (Array.isArray(x) ? `[${x.join(', ')}]` : '{…}') : scalarText(v.type, x)}</span></div>)}</div>
        {v.length !== undefined && v.length > (Array.isArray(v.value) ? v.value.length : 0) && <div className="detail-note">共 {v.length} 个元素，快照为控制体积只保留前 {Array.isArray(v.value) ? v.value.length : 0} 项；回退 / changed 检测仍覆盖完整内存。</div>}
      </>}
      {v.kind === 'struct' && v.value && typeof v.value === 'object' && <StructMembers fields={v.value} depth={0} path={rowKey} />}
      {v.kind === 'struct' && v.text !== undefined && <div className="char-array-text"><span className="mini-label">text</span><code>"{v.text}"</code></div>}
      {v.kind === 'ptr' && <PointerDetail v={v} />}
    </div>}
  </div>;
}

function VarTable({ vars, prefix }: { vars: VarItem[]; prefix: string }) {
  if (!vars || !vars.length) return <div className="vars-empty">（此作用域没有变量）</div>;
  return <div className="var-table">
    <div className="var-head"><span className="col-name">名字</span><span className="col-type">类型</span><span className="col-val">值</span><span className="col-addr">地址</span></div>
    {vars.map((v, i) => <VarRow key={`${prefix}:${v.name}:${i}`} v={v} rowKey={`${prefix}:${v.name}`} />)}
  </div>;
}

function FrameCard({ frame, idx }: { frame: Frame; idx: number }) {
  const [collapsed, setCollapsed] = useState(false);
  return <div className={`frame-card ${frame.current ? 'current' : ''} ${frame.returned ? 'returned-frame' : ''}`} data-returned-frame={frame.returned ? 'true' : undefined}>
    <div className="frame-head" onClick={() => setCollapsed(c => !c)} title="点击折叠 / 展开此栈帧">
      <span className="frame-caret">{collapsed ? '▸' : '▾'}</span><span className="frame-fn-icon">ƒ</span><span className="frame-func mono">{frame.func}()</span>
      {frame.returned ? <span className="returned-badge">↩ 刚返回{frame.returnValue ? ` · ${frame.returnValue.type}` : ''}</span> : frame.current ? <span className="current-badge">当前帧</span> : <span className="frame-depth">#{frame.depth ?? ''}</span>}
      <span className="frame-meta">{frame.returned ? '返回值已保留 · 下一步后消失' : `${frame.vars?.length || 0} 个变量`}</span>
    </div>
    {!collapsed && <div className="frame-body"><VarTable vars={frame.vars || []} prefix={`f${idx}:${frame.func}`} /></div>}
  </div>;
}

export default function VarPanel({ snapshot, stdin = '', onStdinChange, inputMode = 'prefill', onInputModeChange, waitingInput, onSubmitInput }: { snapshot: Snapshot | null; stdin?: string; onStdinChange?: (value: string) => void; inputMode?: 'prefill' | 'interactive'; onInputModeChange?: (mode: 'prefill' | 'interactive') => void; waitingInput?: { nodeId: string; callee: string; format: string } | null; onSubmitInput?: (text: string) => Promise<void> | void }) {
  const [copied, setCopied] = useState(false); const [interactiveText, setInteractiveText] = useState('');
  const out = snapshot?.output ?? '';
  const stdinUsed = snapshot?.stdinPos ?? 0;
  const buf = snapshot?.buffer ?? '';
  const bufRemaining = snapshot?.bufferLen ?? buf.length;
  const bufRead = snapshot?.bufferRead ?? stdinUsed;
  const totalInput = snapshot?.stdinLen ?? (bufRemaining + bufRead);
  const copyOut = async () => { try { await navigator.clipboard.writeText(out); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ } };
  return <div className="var-panel">
    {onStdinChange && <div className="stdin-card">
      <div className="stdin-head">
        <span className="stdin-glyph">›_</span><span className="stdin-title">stdin · 标准输入</span>
        <span className="stdin-hint">运行前复制</span>
        <span className="stdin-status" data-testid="stdin-status">{waitingInput ? '⏸ 等待输入' : inputMode === 'interactive' ? (snapshot ? `已供给 ${snapshot.stdinLen ?? 0} 字节` : '按需输入') : snapshot ? ((snapshot.stdinLen ?? 0) > 0 ? `已复制 ${snapshot.stdinLen} 字节` : '未提供输入') : `${stdin.length} 字节待输入`}</span>
      </div>
      {onInputModeChange && <div className="stdin-mode-switch" data-testid="stdin-mode-switch"><button type="button" className={inputMode === 'prefill' ? 'active' : ''} data-testid="input-mode-prefill" onClick={() => onInputModeChange('prefill')}>一次性预填</button><button type="button" className={inputMode === 'interactive' ? 'active' : ''} data-testid="input-mode-interactive" onClick={() => onInputModeChange('interactive')}>逐次输入</button></div>}
      {inputMode === 'prefill' ? <textarea className="stdin-input" data-testid="stdin-input" value={stdin} rows={3} spellCheck={false} onChange={e => onStdinChange(e.target.value)} aria-label="标准输入 stdin" /> : <div className="stdin-interactive" data-testid="stdin-interactive">
        {waitingInput ? <><div className="stdin-wait-title">程序暂停在 <code>{waitingInput.nodeId}</code>，等待 <strong>{waitingInput.callee}</strong></div><div className="stdin-wait-format mono" data-testid="waiting-input-format">{waitingInput.format}</div><div className="stdin-wait-row"><input className="mono" data-testid="interactive-input" autoFocus aria-label={`为 ${waitingInput.callee} 输入本次内容`} value={interactiveText} spellCheck={false} placeholder={waitingInput.callee === 'getchar' ? '输入一个或多个字符（原样供给）' : '本次要求的值，例如 5 3'} onChange={e => setInteractiveText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); const v = interactiveText; setInteractiveText(''); onSubmitInput?.(v); } }} /><button type="button" className="btn primary small" data-testid="interactive-submit" onClick={() => { const v = interactiveText; setInteractiveText(''); onSubmitInput?.(v); }}>提交并继续</button></div><div className="stdin-wait-hint">{waitingInput.callee === 'getchar' ? '本次字符原样追加，不自动加换行；缓冲里还有未读字符时会继续读取，真正耗尽后再次询问。' : 'scanf 提交时自动追加换行；只把这一批交给下一次输入读取，缓冲不满足下一次 scanf 时会再次暂停。'}</div></> : <div className="stdin-wait-idle" data-testid="interactive-idle">点击「运行」或「单步」。程序不会预先取得 stdin，只在真正执行到 <code>scanf</code> / <code>getchar</code> 时暂停并在这里请求输入。</div>}
      </div>}
      <div className="stdin-foot"><span>{inputMode === 'interactive' ? '到达读点再输入；本次内容追加到缓冲区后继续。' : <>运行前复制到缓冲区；修改输入会重置当前调试。</>}</span></div>
    </div>}
    {onStdinChange && <div className="buffer-card" data-testid="input-buffer-card">
      <div className="buffer-head">
        <span className="buffer-glyph">⇄</span><span className="buffer-title">输入缓冲区</span>
        <span className="buffer-flow">stdin → buffer → scanf / getchar</span>
        <span className="buffer-status" data-testid="buffer-status">{snapshot ? (totalInput === 0 ? '空 · 无输入' : bufRemaining > 0 ? `剩余 ${bufRemaining} / ${totalInput} 字节` : '已耗尽 ✓') : '空 · 等待运行'}</span>
      </div>
      <div className="buffer-body">
        <code className={`buffer-code ${snapshot && bufRemaining === 0 ? 'empty' : ''}`} data-testid="buffer-content" title={snapshot ? `缓冲区剩余内容（转义显示）：${JSON.stringify(buf)}` : '运行后这里显示已复制并实时剩余的输入缓冲区'}>{snapshot ? JSON.stringify(buf) : '""'}</code>
        <span className="buffer-meta" data-testid="buffer-meta">{snapshot ? `已读取 ${bufRead} / ${totalInput} 字节` : '运行后显示读取位置和剩余内容'}</span>
      </div>
    </div>}
    <div className="stdout-card">
      <div className="stdout-head">
        <span className="term-dots"><i className="red" /><i className="amber" /><i className="green" /></span>
        <span className="stdout-title">stdout · 程序输出</span>
        <span className="stdout-status">{snapshot ? (snapshot.done ? '● 已结束' : snapshot.error ? '● 运行时错误' : `● 第 ${snapshot.step} 步快照`) : '○ 未运行'}</span>
        <button className="term-copy" onClick={copyOut} title="复制 stdout" disabled={!out}>{copied ? '已复制' : '复制'}</button>
      </div>
      <pre className="stdout-pre" data-testid="stdout">{out || <span className="term-placeholder">$ ./flowc main.c</span>}</pre>
    </div>
    <div className="vars-scroll">
      {snapshot?.error && <div className="runtime-error"><div className="err-head">⚠ 运行时错误</div><div className="err-msg">{snapshot.error.msg}</div>{snapshot.error.nodeId && <div className="err-node">暂停在节点 <code>{snapshot.error.nodeId}</code></div>}</div>}
      <div className="panel-section-title"><span className="sec-icon">▤</span>变量池 <span className="sec-sub">当前帧置顶</span>{snapshot && <span className="step-chip">step {snapshot.step}</span>}</div>
      {!snapshot && <div className="var-placeholder"><div className="vp-orbit">◌</div><b>等待开始调试</b><p>点击 <kbd>单步</kbd> 逐节点执行，或 <kbd>运行</kbd> 查看结果。</p><div className="legend-row"><span><i className="legend-dot changed" />本步变化</span><span><i className="legend-dot uninit" />未初始化</span><span><i className="legend-dot ptr" />指针可展开 *p</span></div></div>}
      {snapshot && <>
        {[...(snapshot.stack || [])].reverse().map((f, i) => <FrameCard key={`${f.func}:${snapshot.stack.length - i}`} frame={f} idx={i} />)}
        <div className="globals-section">
          <div className="globals-title"><span className="sec-icon">◎</span>全局变量 <span className="sec-sub">globals · 含 static</span></div>
          {(snapshot.globals || []).length > 0 ? <VarTable vars={snapshot.globals} prefix="globals" /> : <div className="vars-empty">没有全局变量或静态局部变量</div>}
        </div>
        <div className="vars-footnote">大数组只显示前 64 项；点击结构体或指针可逐层展开，递归引用自动停止。</div>
      </>}
    </div>
  </div>;
}
