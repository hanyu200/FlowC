import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import CodePane from './CodePane';
import FlowCanvas from './FlowCanvas';
import FunctionGraphView from './FunctionGraphView';
import VarPanel from './VarPanel';
import AiPanel from './AiPanel';
import LibEditor from './LibEditor';
import { api, firstError } from './api';
import { EXAMPLES, NEW_C_TEMPLATE } from './examples';
import { DEFAULT_WORKSPACE_CODE } from './demoConfig';
import type { AiLogEntry, FlowError, Graph, LibsResponse, Snapshot } from './types';

type Mode = 'WORK' | 'LIB';
type EditorOwner = 'code' | 'flow';
type Theme = 'light' | 'dark';
function initialTheme(): Theme {
  let saved: string | null = null; try { saved = localStorage.getItem('flowc_theme'); } catch { /* ignore */ }
  const t: Theme = saved === 'dark' || saved === 'light' ? saved : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = t;
  return t;
}
const PHASE_LABEL: Record<string, string> = { ENTER: 'ENTER · 初始化并判断', AFTER_BODY: 'AFTER_BODY · 步进', AFTER_STEP: 'AFTER_STEP · 判断条件', TEST: 'TEST · 判断条件' };
type WaitingInput = { nodeId: string; callee: string; format: string; action: 'step' | 'over' | 'out' | 'run' } | null;
function nextInputRequest(g: Graph | null, nodeId?: string | null): { nodeId: string; callee: string; format: string } | null {
  if (!g || !nodeId) return null; const i = nodeId.lastIndexOf('#'), name = i >= 0 ? nodeId.slice(0, i) : nodeId;
  const fn = (g.functions || []).find(f => f.name === name); const n = fn?.nodes.find(x => x.id === nodeId) as any; if (!n) return null;
  const source = n.stmt || n.cond || n.breakIf || ''; const m = source.match(/\b(scanf|getchar)\s*\(/); if (!m) return null;
  return { nodeId, callee: m[1]!, format: m[1] === 'getchar' ? source.trim() : (n.stmt || '').trim() };
}
function bufferedReadyFor(s: Snapshot | null, req: { callee: string }): boolean {
  const b = s?.buffer || ''; return req.callee === 'getchar' ? b.length > 0 : /\S/.test(b);
}

function readSavedGraph(): Graph | null {
  try { const raw = localStorage.getItem('flowc_graph'); if (!raw) return null; const g = JSON.parse(raw); if (g && Array.isArray(g.functions) && g.functions.length) return g; } catch { /* ignore */ }
  return null;
}
function readSavedLogs(): AiLogEntry[] { try { const raw = localStorage.getItem('flowc_ai_logs'); const a = raw ? JSON.parse(raw) : []; return Array.isArray(a) ? a.filter((l: any) => l && l.kind !== 'style') : []; } catch { return []; } }
/** Put wholly unattached canvas fragments back after the session's canonical graph replaced ours.
 *  The backend returns their original JSON (including ui x/y) and any edges inside the fragment. */
function restoreIgnoredGraph(base: any, ignored: any): any {
  const groups = Array.isArray(ignored?.functions) ? ignored.functions : [];
  if (!groups.length || !Array.isArray(base?.functions)) return base;
  const key = (e: any) => `${e.from}|${e.fromPort || ''}|${e.to}|${e.toPort || ''}`;
  return { ...base, functions: base.functions.map((f: any) => {
    const additions = groups.filter((x: any) => x.name === f.name); if (!additions.length) return f;
    const nodes = [...(f.nodes || [])], edges = [...(f.edges || [])], dataEdges = [...(f.dataEdges || [])];
    const haveNode = new Set(nodes.map((n: any) => n.id)), haveEdge = new Set(edges.map(key)), haveData = new Set(dataEdges.map(key));
    for (const a of additions) {
      for (const n of a.nodes || []) if (!haveNode.has(n.id)) { nodes.push(n); haveNode.add(n.id); }
      for (const e of a.edges || []) if (!haveEdge.has(key(e)) && haveNode.has(e.from) && haveNode.has(e.to)) { edges.push(e); haveEdge.add(key(e)); }
      for (const e of a.dataEdges || []) if (!haveData.has(key(e)) && haveNode.has(e.from) && haveNode.has(e.to)) { dataEdges.push(e); haveData.add(key(e)); }
    }
    return { ...f, nodes, edges, dataEdges };
  }) };
}

export default function App() {
const [mode, setMode] = useState<Mode>(() => localStorage.getItem('flowc_mode') === 'LIB' ? 'LIB' : 'WORK');
  const [theme, setTheme] = useState<Theme>(initialTheme);
  // Brand-new installs start with an empty editor. Any saved workspace (including an
  // intentionally empty one) still restores exactly from localStorage.
  const [code, setCode] = useState<string>(() => localStorage.getItem('flowc_code') ?? DEFAULT_WORKSPACE_CODE);
  const [graph, setGraph] = useState<Graph | null>(() => readSavedGraph());
  const [canvasView, setCanvasView] = useState<'functions' | 'flow'>(() => localStorage.getItem('flowc_canvas_view') === 'flow' ? 'flow' : 'functions');
  const [stdin, setStdin] = useState<string>(() => localStorage.getItem('flowc_stdin') || '');
  const [inputMode, setInputMode] = useState<'prefill' | 'interactive'>(() => localStorage.getItem('flowc_input_mode') === 'interactive' ? 'interactive' : 'prefill');
  const [waitingInput, setWaitingInput] = useState<WaitingInput>(null);
  const [activeFunction, setActiveFunction] = useState<string>('main');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [graphLoading, setGraphLoading] = useState(false);
  const [libs, setLibs] = useState<LibsResponse>({ builtin: [], custom: [] });
  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null);
  const [codeErrors, setCodeErrors] = useState<FlowError[]>(() => { try { const saved = JSON.parse(localStorage.getItem('flowc_graph') || 'null'); return Array.isArray(saved?.__warnings) ? saved.__warnings : []; } catch { return []; } });
  /** F2C graph currently cannot generate C (e.g. a port is unconnected or a deletion left dangling edges).
   *  This is NOT a blocking draft mode: the graph stays freely editable; Run/Step validates it. */
  const [graphUnsynced, setGraphUnsynced] = useState(false);
  const [editorOwner, setEditorOwner] = useState<EditorOwner>('code');
  const [codeFocused, setCodeFocused] = useState(false);
  const [sourceState, setSourceState] = useState<'synced' | 'pending' | 'invalid'>('synced');
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLogs, setAiLogs] = useState<AiLogEntry[]>(() => readSavedLogs());
  const [examplesOpen, setExamplesOpen] = useState(false);
  const codeRef = useRef(code); const graphRef = useRef(graph); const ownerRef = useRef<EditorOwner>('code'); const timerRef = useRef<number | null>(null); const toastTimer = useRef<number | null>(null); const fileRef = useRef<HTMLInputElement>(null); const toastId = useRef(0);
  const themeRef = useRef<Theme>(theme); const themeTransitionRef = useRef<{ skipTransition?: () => void; finished: Promise<unknown> } | null>(null); const themeButtonRef = useRef<HTMLButtonElement | null>(null); const themeOverlayGuardUntil = useRef(0);
  graphRef.current = graph;
  const notify = useCallback((msg: string, ms = 4500) => { const id = ++toastId.current; setToast({ msg, id }); if (toastTimer.current) window.clearTimeout(toastTimer.current); toastTimer.current = window.setTimeout(() => setToast(t => t && t.id === id ? null : t), ms); }, []);
  const refreshLibs = useCallback(async () => { try { const r = await api.libs(); setLibs({ builtin: r.builtin || [], custom: r.custom || [] }); } catch (e: any) { /* backend offline: header still renders */ } }, []);
  useEffect(() => { themeRef.current = theme; document.documentElement.dataset.theme = theme; document.documentElement.style.colorScheme = theme; try { localStorage.setItem('flowc_theme', theme); } catch { /* ignore */ } }, [theme]);
  useEffect(() => () => { themeTransitionRef.current?.skipTransition?.(); document.documentElement.classList.remove('theme-vt', 'theme-vt-to-dark'); }, []);
  // One compositor-driven cross-fade of the whole page keeps solid colors, gradients, code tokens,
  // shadows and SVG on exactly the same clock. Each click still updates the theme independently.
  const toggleTheme = useCallback(() => {
    const root = document.documentElement;
    const next: Theme = themeRef.current === 'dark' ? 'light' : 'dark';
    themeRef.current = next;
    const commit = () => flushSync(() => setTheme(themeRef.current));
    const now = performance.now();
    const active = themeTransitionRef.current;
    if (active) {
      active.skipTransition?.();
      themeTransitionRef.current = null;
    }
    const doc = document as Document & { startViewTransition?: (update: () => void) => { skipTransition?: () => void; finished: Promise<unknown> } };
    // Every press gets its own whole-page cross-fade, including a press made while the previous
    // one is still animating. Keep theme-vt (which freezes component transitions) continuously
    // until the newest snapshot finishes, so controls never chase the background separately.
    if (doc.startViewTransition && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      root.classList.add('theme-vt');
      root.classList.toggle('theme-vt-to-dark', next === 'dark');
      themeOverlayGuardUntil.current = now + 450;
      let transition: { skipTransition?: () => void; finished: Promise<unknown> };
      try { transition = doc.startViewTransition(commit); }
      catch { root.classList.remove('theme-vt', 'theme-vt-to-dark'); commit(); return; }
      themeTransitionRef.current = transition;
      const clear = () => { if (themeTransitionRef.current === transition) { themeTransitionRef.current = null; root.classList.remove('theme-vt', 'theme-vt-to-dark'); } };
      transition.finished.then(clear, clear);
    } else {
      root.classList.remove('theme-vt', 'theme-vt-to-dark');
      commit();
    }
  }, []);
  // While the native transition snapshot is on top, hit-testing reports <html>. Forward presses
  // inside the theme button's rectangle to the same toggle so rapid double/triple clicks still work.
  useEffect(() => {
    const forwardThemePress = (event: PointerEvent) => {
      if (event.button !== 0 || performance.now() > themeOverlayGuardUntil.current) return;
      const button = themeButtonRef.current; if (!button) return;
      if (event.target instanceof Node && button.contains(event.target)) return;
      const r = button.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) return;
      event.preventDefault(); event.stopPropagation();
      toggleTheme();
    };
    document.addEventListener('pointerdown', forwardThemePress, true);
    return () => document.removeEventListener('pointerdown', forwardThemePress, true);
  }, [toggleTheme]);
  useEffect(() => { try { localStorage.setItem('flowc_input_mode', inputMode); } catch { /* ignore */ } }, [inputMode]);

  const pickFunction = useCallback((g: Graph | null, snap: Snapshot | null, prev?: string) => {
    if (!g) return prev || 'main';
    const all = [...(g.functions || []), ...(g.libraryFunctions || [])].map(f => f.name);
    const target = snap?.error?.nodeId || snap?.nodeId; const prefix = target ? target.split('#')[0] : '';
    if (prefix && all.includes(prefix)) return prefix;
    if (prev && all.includes(prev)) return prev;
    return all.includes('main') ? 'main' : (all[0] || '');
  }, []);

  const syncFromCode = useCallback(async (c: string, silent = false) => {
    setGraphLoading(true); setSourceState('pending');
    try {
      const res = await api.fromCode(c);
      if (codeRef.current !== c) return;
      if (res.ok) {
        const warnings = Array.isArray(res.warnings) ? res.warnings : [];
        const nextGraph = warnings.length ? { ...res.graph, __warnings: warnings } : res.graph;
        setGraph(nextGraph); graphRef.current = nextGraph; setCodeErrors(warnings); setGraphUnsynced(false); setSourceState('synced'); setActiveFunction(prev => pickFunction(res.graph, null, prev));
        if (!silent && warnings.length) notify(`流程图已生成，但有 ${warnings.length} 条警告：${firstError(warnings)}`, 7000);
      }
      else { setCodeErrors(res.errors || []); setSourceState('invalid'); if (!silent) notify('源码暂未同步：' + firstError(res.errors) + ' · 流程图保留上一次有效版本', 6500); }
    } catch (err: any) { setSourceState('invalid'); if (!silent) notify('无法连接 FlowC 后端：' + (err?.message || err), 6500); }
    finally { setGraphLoading(false); }
  }, [notify, pickFunction]);

  useEffect(() => {
    refreshLibs();
    let saved = readSavedGraph();
    if (saved) {
      // validate saved graph in background; fall back to code if stale
      api.validate(saved).then(res => { if (!res.ok && codeRef.current) syncFromCode(codeRef.current, true); }).catch(() => syncFromCode(codeRef.current, true));
    } else if (localStorage.getItem('flowc_code') !== null || codeRef.current) { syncFromCode(codeRef.current, true); }
    else { setGraphLoading(false); setSourceState('synced'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { try { localStorage.setItem('flowc_code', code); } catch { /* quota */ } }, [code]);
  useEffect(() => { if (graph) { try { localStorage.setItem('flowc_graph', JSON.stringify(graph)); } catch { /* quota */ } } }, [graph]);
  useEffect(() => { try { localStorage.setItem('flowc_mode', mode); } catch { /* ignore */ } }, [mode]);
  useEffect(() => { try { localStorage.setItem('flowc_canvas_view', canvasView); } catch { /* ignore */ } }, [canvasView]);
  useEffect(() => { try { localStorage.setItem('flowc_stdin', stdin); } catch { /* ignore */ } }, [stdin]);
  useEffect(() => { try { localStorage.setItem('flowc_ai_logs', JSON.stringify(aiLogs)); } catch { /* quota */ } }, [aiLogs]);

  const setCodeValue = (v: string) => { codeRef.current = v; setCode(v); };
  const resetDebug = () => { setSessionId(null); setSnapshot(null); setCodeErrors([]); };
  const onCodeChange = (val: string) => {
    if (ownerRef.current === 'flow' && graphUnsynced) { notify('当前流程图还有未完成的编辑：请先补齐连线 / 表达式让它重新生成 C，再修改源码', 6000); return; }
    ownerRef.current = 'code'; setEditorOwner('code'); setSourceState('pending');
    setCodeValue(val); resetDebug(); setGraphUnsynced(false);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => { syncFromCode(val, false); }, 300);
  };
  const loadNewCode = (newCode: string, silent = true) => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    ownerRef.current = 'code'; setEditorOwner('code'); setSourceState('pending');
    setCodeValue(newCode); resetDebug(); setGraphUnsynced(false); setExamplesOpen(false); setActiveFunction('main'); setCanvasView('functions'); syncFromCode(newCode, silent);
  };
  const chooseMode = (m: Mode) => {
    setMode(m); setExamplesOpen(false);
    // An incomplete F2C graph (could not generate C yet) is not carried into code mode / library editor:
    // regenerate the read-only graph from the last C preview instead.
    if (m !== 'WORK' && graphUnsynced) { resetDebug(); syncFromCode(codeRef.current, true); }
  };

  const handleGraphChange = async (candidate: Graph): Promise<boolean> => {
    // Free-edit policy: accept every graph change immediately. Never reject an edit because ports
    // are temporarily disconnected / expressions are temporarily invalid; Run / Step validates later.
    if (sourceState !== 'synced') { notify('源码正在同步或存在错误：先修正源码，流程图才会恢复可编辑', 5500); return false; }
    const inheritedBlocking = Array.from(new Set<FlowError>([...((candidate as any).__warnings || []), ...((graphRef.current as any)?.__warnings || [])])).filter(e => e.warning && e.blocking);
    ownerRef.current = 'flow'; setEditorOwner('flow'); setGraphUnsynced(false);
    setGraph(candidate); graphRef.current = candidate; setSessionId(null); setSnapshot(null);
    try {
      const res = await api.toCode(candidate);
      if (graphRef.current !== candidate || ownerRef.current !== 'flow') return false; // a newer edit / source edit already owns the workspace
      if (res.ok) { setCodeValue(res.code); setCodeErrors(inheritedBlocking); setGraphUnsynced(false); return true; }
      // Keep the last C preview until the graph becomes generatable again. Edits remain enabled.
      if (ownerRef.current !== 'flow' || graphRef.current !== candidate) return false;
      setCodeErrors(res.errors || [{ msg: '当前流程图暂时无法生成 C 代码' } as FlowError]); setGraphUnsynced(true); return false;
    } catch (err: any) { if (ownerRef.current === 'flow' && graphRef.current === candidate) { setCodeErrors([{ msg: '代码预览生成请求失败：' + (err?.message || err) } as FlowError]); setGraphUnsynced(true); } return false; }
  };
  const handleUiPositions = useCallback((fn: string, pos: Record<string, { x: number; y: number }>) => {
    setGraph(g => { if (!g) return g; const map = (arr?: any[]) => arr?.map(f => f.name === fn ? { ...f, nodes: f.nodes.map((n: any) => pos[n.id] ? { ...n, ui: pos[n.id] } : n) } : f); return { ...g, functions: map(g.functions) || [], libraryFunctions: map(g.libraryFunctions) }; });
  }, []);

  const doDebug = async (action: 'step' | 'over' | 'out' | 'run' | 'back' | 'reset', prefetched?: Snapshot, fromInput = false) => {
    if (busy && !fromInput) return;
    if ((action === 'back' || action === 'reset') && !sessionId) return;
    const blockingWarning = codeErrors.find(e => e.warning && e.blocking);
    if (blockingWarning && (action === 'run' || action === 'step' || action === 'over' || action === 'out')) { notify('无法运行或单步：' + blockingWarning.msg, 7000); return; }
    if (ownerRef.current === 'code' && sourceState === 'invalid') { notify('源码有错误，尚未同步到流程图：先修正左侧 C 源码再运行 / 单步', 6000); return; }
    if (inputMode === 'interactive' && !prefetched && sessionId && (action === 'step' || action === 'over' || action === 'out' || action === 'run')) {
      const req = nextInputRequest(graphRef.current, snapshot?.nextNodeId);
      if (req && !bufferedReadyFor(snapshot, req)) { setWaitingInput({ ...req, action }); return; }
    }
    setBusy(true);
    try {
      let sid = sessionId; let g = graphRef.current; let ignoredGraph: any = null;
      if (!sid) {
        let runCode = codeRef.current;
        // The ONLY structural gate for F2C: validate the current free-form graph when starting a session.
        if (ownerRef.current === 'flow' && g) {
          const v = await api.validate(g);
          if (graphRef.current !== g) { notify('图刚刚又发生变化，请重新点击运行 / 单步', 5000); return; }
          if (!v.ok) { setCodeErrors(v.errors || [{ msg: '当前流程图结构校验未通过' } as FlowError]); setGraphUnsynced(true); notify('无法运行：图结构校验未通过 · ' + firstError(v.errors), 7500); return; }
          const tc = await api.toCode(g);
          if (graphRef.current !== g) { notify('图刚刚又发生变化，请重新点击运行 / 单步', 5000); return; }
          if (!tc.ok) { setCodeErrors(tc.errors || []); setGraphUnsynced(true); notify('无法运行：C 代码生成失败 · ' + firstError(tc.errors), 7500); return; }
          ignoredGraph = tc.ignoredGraph || null;
          runCode = tc.code; setCodeValue(runCode); setCodeErrors([]); setGraphUnsynced(false);
        }
        const includes = g?.preproc?.includes || [];
        const res = await api.createSession(runCode, includes, inputMode === 'interactive' ? '' : stdin);
        if (!res.ok) { setCodeErrors(res.errors || []); notify('无法开始调试：' + firstError(res.errors), 7000); return; }
        sid = res.sessionId; setSessionId(sid); setCodeErrors([]); setGraphUnsynced(false);
        if (res.graph) {
          const canonical = ownerRef.current === 'flow' && ignoredGraph ? restoreIgnoredGraph(res.graph, ignoredGraph) : res.graph;
          g = canonical; setGraph(canonical); graphRef.current = canonical;
        }
        if (!g?.preproc && res.graph?.preproc) { /* graph includes preproc */ }
        const starting = res.snapshot || null;
        if (action === 'reset') { setSnapshot(starting); setActiveFunction(prev => pickFunction(res.graph, starting, prev)); return; }
        if (action === 'back') { setSnapshot(starting); return; }
        // keep step0 visible? execute requested action directly below
      }
      let snap: Snapshot;
      if (action === 'run' && inputMode === 'interactive') {
        let cur: Snapshot | null = prefetched || (sessionId ? snapshot : null);
        let allowance = prefetched?.nextNodeId || null;
        while (true) {
          if (cur && (cur.done || cur.error)) { snap = cur; break; }
          if (cur) { const req = nextInputRequest(graphRef.current, cur.nextNodeId); if (req && !bufferedReadyFor(cur, req) && cur.nextNodeId !== allowance) { setSnapshot(cur); setWaitingInput({ ...req, action: 'run' }); return; } }
          cur = await api.step(sid, 'in'); allowance = null; setSnapshot(cur);
          if (cur.done || cur.error) { snap = cur; break; }
        }
      } else if (action === 'step') snap = await api.step(sid, 'in');
      else if (action === 'over') snap = await api.step(sid, 'over');
      else if (action === 'out') snap = await api.step(sid, 'out');
      else if (action === 'run') snap = await api.run(sid);
      else if (action === 'back') snap = await api.back(sid);
      else snap = await api.reset(sid);
      if (action === 'reset' && inputMode === 'interactive') { snap = await api.appendInput(sid, '', true); setWaitingInput(null); }
      setSnapshot(snap);
      if (inputMode === 'interactive' && !snap.done && !snap.error && (action === 'step' || action === 'over' || action === 'out')) {
        const req = nextInputRequest(graphRef.current, snap.nextNodeId);
        if (req && !bufferedReadyFor(snap, req)) setWaitingInput({ ...req, action: action as 'step' | 'over' | 'out' });
      }
      if (snap?.error) notify(snap.error.msg + (snap.error.nodeId ? `（节点 ${snap.error.nodeId}）` : ''), 6500);
      setActiveFunction(prev => pickFunction(graphRef.current, snap, prev));
    } catch (err: any) { notify('调试请求失败：' + (err?.message || err), 6000); }
    finally { setBusy(false); }
  };
  const submitInteractiveInput = async (text: string) => {
    if (!waitingInput || !sessionId || busy) return; const w = waitingInput;
    setBusy(true); setWaitingInput(null);
    try {
      const payload = w.callee === 'getchar' ? text : text.endsWith('\n') ? text : text + '\n';
      const s = await api.appendInput(sessionId, payload); setSnapshot(s); setBusy(false);
      await doDebug(w.action, s, true);
    } catch (err: any) { setBusy(false); notify('提交输入失败：' + (err?.message || err), 6000); }
  };

  const openFile = (e: React.ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const reader = new FileReader(); reader.onload = () => { const text = String(reader.result || ''); setMode('WORK'); loadNewCode(text, false); notify(`已打开 ${f.name}，正在生成流程图…`); }; reader.readAsText(f); };
  const exportCode = () => { const blob = new Blob([code], { type: 'text/plain;charset=utf-8' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${activeFunction || 'main'}.c`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1200); notify('已导出 .c 源文件（UTF-8）'); };
  const newCFile = () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    setMode('WORK'); setStdin(''); setExamplesOpen(false); setAiOpen(false);
    loadNewCode(NEW_C_TEMPLATE, false);
    notify('已新建 .c：代码、流程图与调试状态已重置为最小 main 文件');
  };
  const appendAiLog = (entry: AiLogEntry) => setAiLogs(prev => [entry, ...prev]);
  const applyAiCode = (c: string) => { setMode('WORK'); loadNewCode(c, false); };

  const errCount = codeErrors.filter(e => !e.warning).length;
  const warningCount = codeErrors.filter(e => e.warning).length;
  const blockingWarningCount = codeErrors.filter(e => e.warning && e.blocking).length;
  const topError = codeErrors.find(e => !e.warning);
  const debugDisabled = busy || graphLoading;
  const sourceInvalid = sourceState === 'invalid', sourcePending = sourceState === 'pending' || graphLoading;
  const graphEditable = sourceState === 'synced' && !graphLoading;
  const codeReadOnly = editorOwner === 'flow' && graphUnsynced;
  const status = snapshot?.error ? 'error' : snapshot?.done ? 'done' : snapshot ? 'paused' : 'idle';
  const statusText = snapshot?.error ? '运行时错误' : snapshot?.done ? '已完成' : snapshot ? `已暂停 · 第 ${snapshot.step} 步` : '就绪';
  const runningLine = snapshot?.nodeId ? [...(graph?.functions || []), ...(graph?.libraryFunctions || [])].flatMap(f => f.nodes).find(n => n.id === snapshot.nodeId)?.line : undefined;
  const flowGraph = graph && (graph.functions || []).length > 0 ? graph : null;

  return <div className="app">
    <header className="topbar">
      <div className="brand" title="FlowC · 结构化流程图 ⇄ C 代码"><div className="brand-mark"><svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect x="2" y="2" width="22" height="22" rx="7" fill="url(#g1)" /><path d="M8 8h10M8 13h7M8 18h4" stroke="#fff" strokeWidth="2.3" strokeLinecap="round" /><circle cx="19" cy="18" r="2.3" fill="#FDE68A" /><defs><linearGradient id="g1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#4F46E5" /><stop offset="1" stopColor="#0D9488" /></linearGradient></defs></svg></div><div className="brand-text"><div className="brand-name">FlowC</div><div className="brand-tag">流程图 ⇄ C 代码</div></div></div>
      <nav className="mode-switch" aria-label="工作区">
        <button type="button" className={`mode-btn work-mode ${mode === 'WORK' ? 'active' : ''}`} aria-pressed={mode === 'WORK'} onClick={() => chooseMode('WORK')} data-testid="unified-workspace-badge" title={mode === 'LIB' ? '点击回到工作区：统一编辑代码与流程图，双向同步并可单步调试' : '统一工作区：代码与流程图双向同步；当前编辑侧为准，校验成功才更新另一侧'}><span className="mode-code">⇄</span><span className="mode-label">代码 ⇄ 流程图</span></button>
        <button type="button" className={`mode-btn lib-mode ${mode === 'LIB' ? 'active' : ''}`} aria-pressed={mode === 'LIB'} onClick={() => { if (mode !== 'LIB') chooseMode('LIB'); }} title="编写、测试并管理自定义库函数"><span className="mode-code">ƒ</span><span className="mode-label">库编辑器</span></button>
      </nav>
      <div className="top-actions">
        <button className="btn ghost top-btn new-c-btn" onClick={newCFile} data-testid="new-c-btn" title="新建：清空当前内容，建立最小 main"><span>＋</span> 新建 .c</button>
        <div className="examples-wrap"><button className={`btn ghost top-btn ${examplesOpen ? 'open' : ''}`} onClick={() => setExamplesOpen(o => !o)} data-testid="examples-btn"><span>▦</span> 示例库 <span className="caret">▾</span></button>
          {examplesOpen && <><div className="popover-backdrop" onClick={() => setExamplesOpen(false)} /><div className="examples-menu"><div className="menu-head"><b>内置示例库</b><span>一键加载 · 可直接单步调试</span></div>{EXAMPLES.map(ex => <button key={ex.id} className="example-item" onClick={() => { setMode('WORK'); setStdin(ex.stdin || ''); loadNewCode(ex.code, true); notify(`已加载示例：${ex.title}`); }}><div className="ex-icon">{ex.id === 'mylib' ? '★' : ex.id === 'stdin' ? '›_' : ex.id === 'list' ? '⛓' : ex.id === 'hanoi' ? '◫' : ex.id === 'strings' ? '“' : ex.id === 'bubble' ? '⇅' : 'ƒ'}</div><div className="ex-main"><div className="ex-title">{ex.title}<span className="ex-tag">{ex.tag}</span></div><div className="ex-desc">{ex.desc}</div></div></button>)}</div></>}
        </div>
        <button className="btn ghost top-btn" onClick={() => fileRef.current?.click()} title="打开本地 .c 文件并生成流程图"><span>▤</span> 打开 .c</button>
        <input ref={fileRef} type="file" accept=".c,.h,.txt" style={{ display: 'none' }} onChange={openFile} />
        <button className="btn ghost top-btn" onClick={exportCode} title="导出当前 C 代码"><span>⬇</span> 导出 .c</button>
        <button ref={themeButtonRef} className="btn ghost top-btn theme-toggle" onClick={toggleTheme} data-testid="theme-toggle" aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} aria-pressed={theme === 'dark'} title={theme === 'dark' ? '当前深色主题 · 点击切换到浅色' : '当前浅色主题 · 点击切换到深色'}><span>{theme === 'dark' ? '☀' : '☾'}</span> {theme === 'dark' ? '浅色' : '深色'}</button>
        <button className={`btn top-btn ai-open-btn ${aiOpen ? 'active' : ''}`} onClick={() => setAiOpen(true)} data-testid="ai-open"><span>✦</span> AI 助手</button>
      </div>
    </header>

    {mode !== 'LIB' && <div className="debugbar">
      <div className="debug-group">
        <span className="debug-caption">调试</span>
        <button className="dbg-btn" onClick={() => doDebug('step')} disabled={debugDisabled} data-testid="btn-step" title="单步进入：执行一个节点，遇到函数调用则进入"><span className="dbg-ico">▷</span><span>单步</span><kbd>F10</kbd></button>
        <button className="dbg-btn" onClick={() => doDebug('over')} disabled={debugDisabled} data-testid="btn-over" title="步过：执行整个节点或函数调用，不进入内部"><span className="dbg-ico">↷</span><span>步过</span></button>
        <button className="dbg-btn" onClick={() => doDebug('out')} disabled={debugDisabled} data-testid="btn-out" title="步出：执行完当前函数，回到调用者"><span className="dbg-ico">⇥</span><span>步出</span></button>
        <button className="dbg-btn run" onClick={() => doDebug('run')} disabled={debugDisabled} data-testid="btn-run" title="持续运行至结束或报错"><span className="dbg-ico">▶</span><span>运行</span></button>
        <span className="dbg-sep" />
        <button className="dbg-btn" onClick={() => doDebug('back')} disabled={debugDisabled || !sessionId || !snapshot || snapshot.step === 0} data-testid="btn-back" title="回退一步并恢复当时状态"><span className="dbg-ico">↶</span><span>回退</span></button>
        <button className="dbg-btn" onClick={() => doDebug('reset')} disabled={debugDisabled || !sessionId} data-testid="btn-reset" title="回到第 0 步"><span className="dbg-ico">⟲</span><span>重置</span></button>
      </div>
      <div className="debug-status">
        <div className="step-counter" title="已完成的图节点动作步数"><span className="step-label">步数</span><span className="step-num" data-testid="step-num">{snapshot?.step ?? 0}</span></div>
        {snapshot?.phase && <span className={`phase-chip ${status}`} title="for 的相位状态按调用帧保存">{PHASE_LABEL[snapshot.phase] || snapshot.phase}</span>}
        {snapshot?.nodeId && <span className="current-node-chip" title="刚执行的节点（琥珀色高亮）"><i />当前 <code>{snapshot.nodeId}</code>{snapshot.edge && <span className="edge-port">·{snapshot.edge}→</span>}{snapshot.nextNodeId && <code className="next-node">{snapshot.nextNodeId}</code>}</span>}
        <span className={`status-pill ${status}`} data-testid="debug-status">{busy ? <><i className="status-dot pulse" /> 执行中…</> : <><i className="status-dot" /> {statusText}</>}</span>
        {graphLoading && <span className="sync-chip"><span className="spinner dark small" /> 正在从代码生成图…</span>}
      </div>
    </div>}

              {mode === 'LIB' ? <div className="workspace lib-workspace"><LibEditor libs={libs} onLibsChanged={refreshLibs} onToast={notify} /></div> : <div className="workspace">
      <section className="code-col">
        <div className="col-head code-head"><div className="col-title"><span className="col-icon code-icon">‹/›</span><div><h2>C 源代码</h2><span className="col-sub">源码与流程图实时同步</span></div></div>{(editorOwner !== 'code' || codeFocused) && <span className={`role-badge ${editorOwner === 'code' ? 'main' : 'readonly'}`} data-testid="code-edit-role">{editorOwner === 'code' ? '✎ 正在编辑源码' : codeReadOnly ? '🔒 图未完成，暂不同步' : '⇄ 已由流程图同步'}</span>}</div>
        <div className="code-body" onFocus={() => setCodeFocused(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setCodeFocused(false); }}><CodePane value={code} onChange={onCodeChange} readOnly={codeReadOnly} errors={codeErrors} runningLine={runningLine} /></div>
        <div className={`code-footer ${errCount ? 'has-errors' : ''}`}>
          {errCount > 0 ? <div className="code-errors"><div className="ce-title">{sourceInvalid ? `⚠ 源码有 ${errCount} 个错误 · 流程图保留上一次有效版本；修正后自动重新同步` : graphUnsynced ? `⚠ 流程图当前有 ${errCount} 项未完成 · 可继续在图中补全；重新生成 C 前源码保持上一次有效稿` : `⚠ ${errCount} 个同步错误${topError?.line ? ` · 第 ${topError.line} 行` : ''}`}</div>{codeErrors.filter(e => !e.warning).slice(0, 3).map((e, i) => <div className="ce-item" key={i}><span className="ce-msg">{e.nodeId ? `[${e.nodeId}] ` : ''}{e.msg}</span></div>)}{errCount > 3 && <div className="ce-more">… 还有 {errCount - 3} 个</div>}</div> : warningCount > 0 ? <div className="code-warnings" data-testid="code-warnings"><div className="ce-title">⚠ {warningCount} 条警告 · {blockingWarningCount > 0 ? `${blockingWarningCount} 条会阻止运行 / 单步：已生成预览，修正前只能查看和编辑` : '流程图已正常生成；不支持的语句保留为 process，if 等分支照常展开'}</div>{codeErrors.filter(e => e.warning).slice(0, 2).map((e, i) => <div className="ce-item" key={i}><span className="ce-msg">{e.line ? `第 ${e.line} 行：` : ''}{e.msg}</span></div>)}{warningCount > 2 && <div className="ce-more">… 还有 {warningCount - 2} 条警告</div>}</div> : <div className="code-ok"><span className={`auto-dot ${sourcePending ? 'pending' : ''}`} /> {sourcePending ? '⟳ 正在校验源码…' : editorOwner === 'flow' ? '流程图已同步到源码' : '源码有效 · 流程图已同步'}<span className="autosave">已自动保存</span></div>}
        </div>
      </section>
      <section className="flow-col">
        {flowGraph ? (canvasView === 'functions'
          ? <FunctionGraphView graph={flowGraph} libs={libs} snapshot={snapshot} editable={graphEditable} onOpenFunction={(name) => { setActiveFunction(name); setCanvasView('flow'); }} onGraphChange={handleGraphChange} onToast={notify} onRequestEdit={() => notify(sourcePending ? '源码正在校验，完成后流程图自动恢复可编辑' : '源码有错误：先修正左侧源码，流程图保留上一次有效版本', 5200)} />
          : <FlowCanvas graph={flowGraph} activeFunction={activeFunction} onActiveFunction={setActiveFunction} editable={graphEditable} snapshot={snapshot} libs={libs} onGraphChange={handleGraphChange} onUiPositions={handleUiPositions} onLibsChanged={refreshLibs} onToast={notify} onBackToFunctions={() => setCanvasView('functions')} onRequestEdit={() => notify(sourcePending ? '源码正在校验，完成后流程图自动恢复可编辑' : '源码有错误：先修正左侧源码，流程图保留上一次有效版本', 5200)} />) : <div className="flow-wrap"><div className="canvas-empty"><div className="empty-icon">{graphLoading ? <span className="spinner dark big" /> : '◇→●'}</div>{graphLoading ? <><b>正在校验 C 源码并生成流程图…</b><p>请稍候。</p></> : sourceInvalid ? <><b>源码尚未通过校验 · 流程图保留上一次有效版本</b><p>修正左侧源码后自动重新生成；无效的中间输入不会覆盖现有流程图。</p></> : !code.trim() ? <><b>源码为空，还没有流程图</b><p>点击“新建 .c”创建最小 main 程序，FlowC 会生成对应流程图。</p><button type="button" className="btn primary empty-new-c-btn" onClick={newCFile} data-testid="empty-new-c-btn"><span>＋</span> 新建 .c</button></> : <><b>正在等待流程图</b><p>在左侧输入有效 C 代码会生成流程图；编辑流程图也会实时生成 C。</p></>}</div></div>}
      </section>
      <aside className="vars-col"><VarPanel snapshot={snapshot} stdin={stdin} inputMode={inputMode} waitingInput={waitingInput} onSubmitInput={submitInteractiveInput} onInputModeChange={m => { setInputMode(m); setWaitingInput(null); if (sessionId) { setSessionId(null); setSnapshot(null); } }} onStdinChange={(v) => { setStdin(v); if (sessionId) { setSessionId(null); setSnapshot(null); } }} /></aside>
    </div>}

    <AiPanel open={aiOpen} onClose={() => setAiOpen(false)} currentCode={code} onApplyCode={applyAiCode} logs={aiLogs} onLog={appendAiLog} onClearLogs={() => setAiLogs([])} />
    {toast && <div className="toast" key={toast.id} data-testid="toast"><span className="toast-dot">!</span><span>{toast.msg}</span><button onClick={() => setToast(null)}>×</button></div>}
  </div>;
}
