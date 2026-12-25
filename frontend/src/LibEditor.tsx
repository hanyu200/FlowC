import { useEffect, useMemo, useRef, useState } from 'react';
import FlowCanvas from './FlowCanvas';
import CodePane from './CodePane';
import VarPanel from './VarPanel';
import { api, firstError } from './api';
import type { FlowError, Graph, Library, LibFunction, LibsResponse, Snapshot } from './types';
import { ParamRowsEditor, TypeSelect, RETURN_TYPE_OPTIONS, createParamRow, serializeParamRows, type ParamRow } from './TypeFields';

interface Props { libs: LibsResponse; onLibsChanged: () => Promise<void>; onToast: (msg: string) => void; }
const EMPTY_LIB: Library = { name: 'mynewlib', label: '我的新库', header: 'mynewlib.h', functions: [], nodeStyles: [], kinds: [] };
function clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }
function normalizeLib(l: Library): Library {
  // Library calls use the same default orange subprogram call-node style as user functions.
  // Legacy nodeStyles/kinds are intentionally not applied or carried forward.
  return { name: l.name || 'mynewlib', label: l.label || l.name || '我的库', header: l.header || `${l.name || 'mynewlib'}.h`, functions: (l.functions || []).map((f: any) => ({ name: f.name, ret: f.ret || 'int', params: Array.isArray(f.params) ? f.params : (typeof f.params === 'string' && f.params ? f.params.split(',').map((s: string) => s.trim()) : []), code: f.code || `int ${f.name}(void) {\n    return 0;\n}\n` })), nodeStyles: [], kinds: [] };
}
function previewArgument(param: string): string {
  const raw = param.trim();
  if (!raw || raw === 'void') return '';
  const name = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*$/.exec(raw)?.[1];
  if (!name) return '';
  const array = /\[[^\]]*\]\s*$/.test(raw);
  const pointer = raw.slice(0, raw.lastIndexOf(name)).includes('*');
  return `${pointer && !array ? '&' : ''}${name}`;
}
function callNodePreview(fn?: LibFunction): { name: string; args: string; hasValue: boolean } {
  const params = Array.isArray(fn?.params) ? fn.params : (fn?.params ? fn.params.split(',') : []);
  const ret = fn?.ret?.trim() || 'void';
  return { name: fn?.name?.trim() || '未选择函数', args: params.map(previewArgument).filter(Boolean).join(', '), hasValue: !!fn && ret !== 'void' };
}

export default function LibEditor({ libs, onLibsChanged, onToast }: Props) {
  const initial = useMemo(() => normalizeLib((libs.custom && libs.custom[0]) || EMPTY_LIB), []);
  const [lib, setLib] = useState<Library>(() => clone(initial));
  const [selectedFn, setSelectedFn] = useState<string>(initial.functions?.[0]?.name || '');
  const [graph, setGraph] = useState<Graph | null>(null);
  const [loadingGraph, setLoadingGraph] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [showNewFn, setShowNewFn] = useState(false);
  const [nf, setNf] = useState<{ ret: string; name: string; params: ParamRow[] }>({ ret: 'int', name: '', params: [createParamRow('int', 'x')] });
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [testSnapshot, setTestSnapshot] = useState<Snapshot | null>(null);
  const [testSid, setTestSid] = useState<string | null>(null);
  const [testStdin, setTestStdin] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testArgs, setTestArgs] = useState('0');
  const [showTestCode, setShowTestCode] = useState(false);
  const [testCode, setTestCode] = useState('');
  const [graphErrors, setGraphErrors] = useState<FlowError[]>([]);
  const graphSeq = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const fn = lib.functions?.find(f => f.name === selectedFn);
  const stylePreview = callNodePreview(fn);
  const note = (kind: 'ok' | 'err' | 'info', text: string) => { setNotice({ kind, text }); if (kind === 'err') onToast(text); };

  // load selected function's graph from its C code
  useEffect(() => {
    let cancelled = false;
    if (!fn || !fn.code) { setGraph(null); return; }
    setLoadingGraph(true);
    api.fromCode(fn.code).then(res => {
      if (cancelled) return;
      if (res.ok) { setGraph(res.graph); setGraphErrors([]); } else { setGraph(null); note('err', `函数 ${fn.name} 的流程图加载失败：` + firstError(res.errors)); }
    }).catch(err => { if (!cancelled) note('err', err?.message || String(err)); }).finally(() => { if (!cancelled) setLoadingGraph(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFn, fn?.code]);

  const previewLibs: LibsResponse = useMemo(() => ({ builtin: libs.builtin, custom: [...(libs.custom || []).filter(c => c.name !== lib.name), lib as any] }), [libs, lib]);

  const metaChange = (key: 'name' | 'label' | 'header', value: string) => setLib(prev => ({ ...prev, [key]: value, ...(key === 'name' && (!prev.header || prev.header === `${prev.name}.h`) ? { header: `${value}.h` } : {}) }));

  const loadExisting = (name: string) => {
    const src = (libs.custom || []).find(c => c.name === name); if (!src) return;
    const l = normalizeLib(clone(src)); setLib(l); setSelectedFn(l.functions?.[0]?.name || ''); setTestSid(null); setTestSnapshot(null); setNotice({ kind: 'info', text: `已载入自定义库 ${name}` + (name === 'mylib' ? '（仓库自带示例，可直接编辑）' : '') });
  };
  const newLib = () => { setLib(clone(EMPTY_LIB)); setSelectedFn(''); setGraph(null); setTestSid(null); setTestSnapshot(null); setShowNewFn(false); setNotice({ kind: 'info', text: '已新建空白库：先填元信息，再点「＋ 新建函数」用流程图编辑器画函数。' }); };

  const createFunction = async () => {
    const ret = nf.ret.trim(); const name = nf.name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { note('err', '函数名必须是合法 C 标识符（字母/下划线开头）'); return; }
    if (lib.functions?.some(f => f.name === name)) { note('err', `函数 ${name} 已存在`); return; }
    if (!ret) { note('err', '请填写返回类型'); return; }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(lib.name)) { note('err', '请先填写合法的库名 name（字母/下划线开头，仅字母数字下划线连字符）'); return; }
    let params: string[];
    try { params = serializeParamRows(nf.params).split(',').map(s => s.trim()).filter(Boolean); } catch (err: any) { note('err', err?.message || String(err)); return; }
    const isVoid = /^void\b/.test(ret);
    const code = isVoid ? `${ret} ${name}(${params.join(', ') || 'void'}) {\n    \n}\n` : `${ret} ${name}(${params.join(', ') || 'void'}) {\n    return 0;\n}\n`;
    // verify parse first
    const chk = await api.fromCode(code); if (!chk.ok) { note('err', '函数骨架解析失败：' + firstError(chk.errors)); return; }
    setLib(prev => ({ ...prev, functions: [...(prev.functions || []), { name, ret, params, code }] }));
    setSelectedFn(name); setShowNewFn(false); setNf({ ret: 'int', name: '', params: [createParamRow('int', 'x')] }); setTestArgs(params.map(() => '0').join(', ')); setTestSid(null); setTestSnapshot(null);
    note('ok', `已新建函数 ${name}：可在中间流程图上右键插入节点 / 分支 / 循环，双击编辑文本。`);
  };
  const removeFunction = (name: string) => {
    if (!confirm(`从当前库移除函数 ${name}？（保存后才会写入项目）`)) return;
    setLib(prev => { const rest = (prev.functions || []).filter(f => f.name !== name); setSelectedFn(rest[0]?.name || ''); return { ...prev, functions: rest }; }); setTestSid(null); setTestSnapshot(null);
  };
  const saveLib = async (quiet = false): Promise<boolean> => {
    setBusy(true); setNotice(null);
    try {
      let currentLib = lib;
      // Saving is an explicit commit: validate / regenerate the currently edited free-form graph at this point.
      if (fn && graph) {
        const v = await api.validate(graph);
        if (!v.ok) { setGraphErrors(v.errors || []); note('err', '保存前校验失败：' + firstError(v.errors)); return false; }
        const tc = await api.toCode(graph);
        if (!tc.ok) { setGraphErrors(tc.errors || []); note('err', '保存前代码生成失败：' + firstError(tc.errors)); return false; }
        const code = tc.code.trim() + '\n';
        currentLib = { ...lib, functions: (lib.functions || []).map(f => f.name === fn.name ? { ...f, code } : f) };
        setLib(currentLib); setGraphErrors([]);
      }
      const payload = { ...currentLib, functions: (currentLib.functions || []).map(f => ({ name: f.name, ret: f.ret, params: Array.isArray(f.params) ? f.params : String(f.params || '').split(',').map(s => s.trim()).filter(Boolean), code: f.code })), nodeStyles: currentLib.nodeStyles || [], kinds: currentLib.kinds || [] };
      const res = await api.libSave(payload as any);
      if (!res.ok) { note('err', '保存失败：' + firstError(res.errors)); return false; }
      await onLibsChanged(); if (!quiet) note('ok', `库 ${res.name} 已保存并注册到本项目（写入 backend/libs/custom/${res.name}.json）。现在可回到主界面在「包含」中勾选它。`); return true;
    } catch (err: any) { note('err', '保存异常：' + (err?.message || err)); return false; } finally { setBusy(false); }
  };
  const exportLib = async () => {
    if (!(await saveLib(true))) return;
    try { const text = await (await fetch(api.libExportUrl(lib.name))).text(); const blob = new Blob([text], { type: 'application/json' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${lib.name}.lib.json`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500); note('ok', `已导出 ${lib.name}.lib.json（同时已注册到项目）。可删除后通过主界面「导入自定义库」重新导入验证。`); } catch (err: any) { note('err', '导出失败：' + (err?.message || err)); }
  };
  const deleteLib = async () => { if (!confirm(`确定从项目删除自定义库 ${lib.name}？使用它的图将报「未导入」。`)) return; const res = await api.libDelete(lib.name); if (!res.ok) { note('err', firstError(res.errors)); return; } await onLibsChanged(); setLib(clone(EMPTY_LIB)); setSelectedFn(''); setGraph(null); note('ok', `已删除自定义库 ${lib.name}`); };
  const importEditorFile = async (e: React.ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { const rawObj = JSON.parse(await f.text()); const obj = { ...rawObj, nodeStyles: [], kinds: [] }; const res = await api.libImport(obj); if (!res.ok) { note('err', '导入失败：' + firstError(res.errors)); return; } await onLibsChanged(); const l = normalizeLib(obj); setLib(l); setSelectedFn(l.functions?.[0]?.name || ''); note('ok', `已导入并载入库 ${res.name}，调用节点统一使用默认橙色子程序样式`); } catch (err: any) { note('err', '导入失败：' + (err?.message || err)); } };

  const onGraphChange = async (g: Graph): Promise<boolean> => {
    if (!fn) return false;
    const seq = ++graphSeq.current;
    setGraph(g); setTestSid(null); setTestSnapshot(null);
    try {
      // Free library-F2C editing too: always keep the graph, only try to refresh the C preview.
      const res = await api.toCode(g);
      if (seq !== graphSeq.current) return false;
      if (res.ok) {
        const code = res.code.trim() + '\n';
        setLib(prev => ({ ...prev, functions: (prev.functions || []).map(f => f.name === fn.name ? { ...f, code } : f) }));
        setGraphErrors([]); return true;
      }
      setGraphErrors(res.errors || []); note('info', '当前函数图暂时不能生成 C：仍可继续自由编辑 / 拖线 / 删除；点击测试运行或保存前才统一校验。');
      return false;
    } catch (err: any) { if (seq === graphSeq.current) { setGraphErrors([{ msg: err?.message || String(err) }]); note('info', '代码预览生成失败；图保留，可继续编辑，测试运行前统一校验。'); } return false; }
  };
  const buildHarness = (selectedCode?: string): string | null => {
    if (!fn) return null; const ret = String(fn.ret || 'int').trim();
    if (!/\b(void|char|short|int|long|unsigned|float|double)\b/.test(ret) || ret.includes('*') || ret.includes('struct')) { note('err', '当前测试运行器支持 void / 整数 / float / double 标量返回类型；其他返回类型请导出到主界面用自己写的 main 调用测试。'); return null; }
    const defs = (lib.functions || []).map(f => String(selectedCode && f.name === fn.name ? selectedCode : f.code || '')).join('\n\n'); const args = testArgs.trim() || (Array.isArray(fn.params) ? fn.params.map(() => '0').join(', ') : '');
    const main = /^void\b/.test(ret) ? `int main(void) {\n    ${fn.name}(${args});\n    return 0;\n}\n` : /\b(float|double)\b/.test(ret) ? `int main(void) {\n    printf("result=%.6g\\n", (double)(${fn.name}(${args})));\n    return 0;\n}\n` : `int main(void) {\n    long long result = (long long)(${fn.name}(${args}));\n    printf("result=%lld\\n", result);\n    return 0;\n}\n`;
    return `#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <ctype.h>\n#include <math.h>\n\n${defs}\n\n${main}`;
  };
  const startTest = async (): Promise<string | null> => {
    if (!fn) return null;
    let selectedCode = fn.code || '';
    // The only structural gate for library editing is right here, before a test run.
    if (graph) {
      const v = await api.validate(graph);
      if (!v.ok) { setGraphErrors(v.errors || []); note('err', '测试运行前校验失败：' + firstError(v.errors)); return null; }
      const tc = await api.toCode(graph);
      if (!tc.ok) { setGraphErrors(tc.errors || []); note('err', '测试运行前代码生成失败：' + firstError(tc.errors)); return null; }
      selectedCode = tc.code.trim() + '\n';
      setLib(prev => ({ ...prev, functions: (prev.functions || []).map(f => f.name === fn.name ? { ...f, code: selectedCode } : f) }));
      setGraphErrors([]);
    }
    const code = buildHarness(selectedCode); if (!code) return null; setTestCode(code);
    const res = await api.createSession(code, ['stdio.h', 'stdlib.h', 'string.h', 'ctype.h', 'math.h'], testStdin);
    if (!res.ok) { note('err', '测试运行编译失败：' + firstError(res.errors)); return null; }
    setTestSid(res.sessionId); setTestSnapshot(res.snapshot); return res.sessionId;
  };
  const testAction = async (action: 'step' | 'run' | 'reset') => {
    setTestBusy(true); setNotice(null);
    try { let sid = testSid; if (!sid || action === 'reset' && !sid) sid = await startTest(); if (!sid) return;
      if (action === 'step') setTestSnapshot(await api.step(sid, 'in')); else if (action === 'run') setTestSnapshot(await api.run(sid)); else setTestSnapshot(await api.reset(sid));
    } catch (err: any) { note('err', '测试运行失败：' + (err?.message || err)); } finally { setTestBusy(false); }
  };
  useEffect(() => { const prefix = testSnapshot?.nodeId?.split('#')[0]; if (prefix && (lib.functions || []).some(f => f.name === prefix) && prefix !== selectedFn) setSelectedFn(prefix); // follow callee frame
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testSnapshot?.nodeId]);

  return <div className="lib-editor" data-testid="lib-editor">
    <div className="lib-left">
      <div className="lib-pane-head"><div className="eyebrow">LIBRARY EDITOR</div><h2>库编辑器</h2><p>新建库 → 新建函数 → <b>同一套流程图编辑器</b>画函数 → 测试运行 → 导出 .lib.json / 注册到项目。</p></div>
      <div className="lib-meta-card">
        <label className="field compact"><span>库名 name</span><input className="mono" value={lib.name} spellCheck={false} onChange={e => metaChange('name', e.target.value)} /></label>
        <div className="two-col"><label className="field compact"><span>显示名 label</span><input value={lib.label || ''} onChange={e => metaChange('label', e.target.value)} /></label><label className="field compact"><span>头文件 header</span><input className="mono" value={lib.header || ''} onChange={e => metaChange('header', e.target.value)} /></label></div>
        <div className="lib-load-row"><select value={libs.custom?.some(c => c.name === lib.name) ? lib.name : ''} onChange={e => e.target.value && loadExisting(e.target.value)}><option value="">载入已有自定义库…</option>{(libs.custom || []).map(c => <option key={c.name} value={c.name}>{c.name} · {c.label || c.name}（{(c.functions || []).length} 个函数）</option>)}</select><button className="btn tiny ghost" onClick={newLib}>＋ 新建库</button><button className="btn tiny ghost" onClick={() => fileRef.current?.click()}>⬆ 导入</button><input ref={fileRef} type="file" accept=".json,.lib.json" style={{ display: 'none' }} onChange={importEditorFile} /></div>
      </div>
      <div className="lib-fn-head"><div><b>函数列表</b><span className="count-badge">{(lib.functions || []).length}</span></div><button className="btn tiny primary" onClick={() => setShowNewFn(s => !s)} data-testid="new-fn-btn">{showNewFn ? '取消' : '＋ 新建函数'}</button></div>
      {showNewFn && <div className="new-fn-form">
        <div className="new-fn-row"><label className="field compact"><span>返回类型 ret（下拉选择）</span><TypeSelect value={nf.ret} options={RETURN_TYPE_OPTIONS} onChange={v => setNf({ ...nf, ret: v })} testId="lib-new-fn-ret" label="库函数返回类型" title="选择返回类型" /></label><label className="field compact grow"><span>函数名 name</span><input className="mono" data-testid="lib-new-fn-name" value={nf.name} onChange={e => setNf({ ...nf, name: e.target.value })} placeholder="例如 sq" /></label></div>
        <ParamRowsEditor rows={nf.params} onChange={params => setNf({ ...nf, params })} compact />
        <button className="btn primary small" onClick={createFunction} data-testid="create-fn-confirm">创建函数并打开流程图</button>
      </div>}
      <div className="lib-fn-list">{(lib.functions || []).map(f => <div key={f.name} className={`lib-fn-item ${f.name === selectedFn ? 'active' : ''}`} onClick={() => { setSelectedFn(f.name); setTestSid(null); setTestSnapshot(null); }}>
        <div className="fn-main"><span className="fn-glyph">ƒ</span><div><div className="fn-name mono">{f.name}</div><div className="fn-sig mono">{f.ret} {f.name}({(Array.isArray(f.params) ? f.params : []).join(', ')})</div></div></div>
        <button className="fn-del" title="移除函数" onClick={e => { e.stopPropagation(); removeFunction(f.name); }}>×</button>
      </div>)}{!(lib.functions || []).length && <div className="lib-empty-small">还没有函数。点击「＋ 新建函数」开始画第一张函数图。</div>}</div>
      <div className="lib-actions"><button className="btn primary" onClick={() => saveLib()} disabled={busy} data-testid="lib-save">{busy ? '保存校验中…' : '✓ 保存 / 注册到项目'}</button><button className="btn ghost" onClick={exportLib} disabled={busy}>⬇ 导出 .lib.json</button><button className="btn ghost danger-text" onClick={deleteLib} disabled={busy || !(libs.custom || []).some(c => c.name === lib.name)}>从项目删除此库</button></div>
      {notice && <div className={`lib-notice ${notice.kind}`}>{notice.kind === 'ok' ? '✓ ' : notice.kind === 'err' ? '⚠ ' : 'ℹ '}{notice.text}</div>}
    </div>
    <div className="lib-center">
      {fn ? <>
        <div className="lib-fn-toolbar"><div><div className="eyebrow">函数图 · 主编辑区</div><h3><span className="fn-glyph">ƒ</span> <span className="mono">{fn.name}</span><span className="sig-inline mono">{fn.ret} {fn.name}({(Array.isArray(fn.params) ? fn.params : []).join(', ')})</span></h3></div><div className="toolbar-right"><span className="lib-edit-badge">可编辑</span><button className="btn tiny ghost" onClick={() => setShowCode(s => !s)}>{showCode ? '隐藏生成代码' : '查看生成代码'}</button></div></div>
        <div className="lib-flow-host">{loadingGraph || !graph ? <div className="canvas-empty"><div className="empty-icon">ƒ</div><b>{loadingGraph ? '正在从函数代码生成流程图…' : '选择或新建一个函数'}</b></div> : <><FlowCanvas graph={graph} activeFunction={fn.name} onActiveFunction={() => undefined} editable={true} snapshot={testSnapshot} libs={previewLibs} onGraphChange={onGraphChange} onToast={onToast} onLibsChanged={onLibsChanged} hideTabs hidePreproc compact />{graphErrors.length > 0 && <div className="lib-graph-errors" data-testid="lib-graph-errors">⚠ 当前函数图暂时不能生成 C：{firstError(graphErrors)} · 可继续自由编辑；测试运行 / 保存前会统一校验</div>}</>}</div>
        {showCode && <div className="lib-code-preview"><div className="code-preview-head"><span>生成的 C 函数代码（由流程图 → 代码，只读）</span><code>{fn.name}.c</code></div><div className="lib-code-body"><CodePane value={fn.code || ''} readOnly errors={[]} /></div></div>}
      </> : <div className="canvas-empty lib-empty-center"><div className="empty-icon">ƒ + ◇</div><b>用流程图写你的第一个库函数</b><p>① 左侧填库名；② 点击「＋ 新建函数」填返回类型、函数名、参数；<br />③ 在中间画布右键插入节点 / 分支 / 循环，双击改表达式；<br />④ 右侧测试运行，最后保存并导出 .lib.json。</p></div>}
    </div>
    <div className="lib-right">
      <div className="lib-side-card">
        <div className="lib-side-head"><div><div className="eyebrow">DEFAULT NODE STYLE</div><h3>默认调用节点样式</h3></div><span className="model-inline">固定款式</span></div>
        <p className="side-desc">自定义库调用统一为默认的<b>橙色子程序形</b>，有返回值时显示右侧紫色值输出口。</p>
        <div className="lib-style-preview" data-testid="library-default-style" aria-label="默认调用节点样式预览">
          <svg viewBox="0 0 306 104" role="img" aria-label={`橙色子程序形调用节点 ${stylePreview.name}，参数 ${stylePreview.args || '无'}${stylePreview.hasValue ? '，有返回值，右侧紫色值输出口' : '，无返回值，不显示右侧值输出口'}`}>
            <rect x="8" y="17" width="290" height="70" rx="15" fill="#FFF7ED" stroke="#C2410C" strokeWidth="3" />
            <line x1="28" y1="21" x2="28" y2="83" stroke="#C2410C" strokeWidth="2" /><line x1="278" y1="21" x2="278" y2="83" stroke="#C2410C" strokeWidth="2" />
            <circle cx="153" cy="17" r="6" fill="#fff" stroke="#64748B" strokeWidth="2" /><circle cx="153" cy="87" r="6" fill="#64748B" stroke="#64748B" strokeWidth="2" />{stylePreview.hasValue && <circle cx="298" cy="52" r="6" fill="#7C3AED" stroke="#7C3AED" strokeWidth="2" />}
            <text x="153" y="48" textAnchor="middle" fontFamily="Arial, sans-serif" fontSize="13" fontWeight="700" fill="#B45309">ƒ  {stylePreview.name}</text><text x="153" y="68" textAnchor="middle" fontFamily="monospace" fontSize="12" fill="#7C2D12">({stylePreview.args})</text>
          </svg>
        </div>
        <div className="style-foot"><span className="style-hint">返回非 void 时显示右侧紫色值输出口，可直接连接到变量。</span></div>
      </div>
      <div className="lib-side-card test-card">
        <div className="lib-side-head"><div><div className="eyebrow">TEST RUN</div><h3>▶ 测试运行 <span className="test-fn-name mono">{fn ? fn.name + '()' : '—'}</span></h3></div></div>
        <div className="test-controls"><label className="test-args"><span>测试参数（逗号分隔）</span><input className="mono" value={testArgs} onChange={e => setTestArgs(e.target.value)} placeholder="例如 5 或 0, 0" /></label><div className="test-btns"><button className="btn small primary" onClick={() => testAction('step')} disabled={testBusy || !fn}>单步</button><button className="btn small" onClick={() => testAction('run')} disabled={testBusy || !fn}>运行</button><button className="btn small ghost" onClick={() => testAction('reset')} disabled={testBusy || !testSid || !fn}>重置</button></div></div>
        <div className="test-hint">使用同一套 C 解释器：自动拼一个临时 main 调用 <code>{fn?.name || 'f'}(参数)</code> 并 printf 返回值（void / 整数返回值可直接测；测试代码含全部库函数定义 + 临时 main）。</div>
        <button className="link-btn" onClick={() => setShowTestCode(s => !s)}>{showTestCode ? '隐藏' : '查看'}临时测试代码</button>
        {showTestCode && <pre className="test-code-pre">{testCode || '（开始一次测试后可查看）'}</pre>}
        <div className="test-var-host"><VarPanel snapshot={testSnapshot} stdin={testStdin} onStdinChange={(v) => { setTestStdin(v); if (testSid) { setTestSid(null); setTestSnapshot(null); } }} /></div>
      </div>
    </div>
  </div>;
}
