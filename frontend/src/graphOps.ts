import type { GEdge, GFunc, GNode, Graph, LibsResponse } from './types';

export function cloneGraph(g: Graph): Graph { return JSON.parse(JSON.stringify(g)); }

export function allFunctions(g: Graph): Array<GFunc & { isLibrary?: boolean }> {
  return [...(g.functions || []).map(f => ({ ...f, isLibrary: false })), ...((g.libraryFunctions || []) as GFunc[]).map(f => ({ ...f, isLibrary: true }))];
}

export function findFunc(g: Graph, name: string): GFunc | undefined {
  return (g.functions || []).find(f => f.name === name) || (g.libraryFunctions || []).find(f => f.name === name);
}

function maxId(f: GFunc): number {
  let max = 0;
  for (const n of f.nodes) { const m = /#(\d+)$/.exec(n.id); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  return max;
}
function mkNode(f: GFunc, idNum: number, kind: string, fields: Partial<GNode> = {}): GNode {
  return { id: `${f.name}#${idNum}`, kind, line: 0, ...fields };
}
function incoming(f: GFunc, id: string): GEdge[] { return f.edges.filter(e => e.to === id); }
function outgoing(f: GFunc, id: string, port?: string): GEdge[] { return f.edges.filter(e => e.from === id && (port === undefined || e.fromPort === port)); }
function removeEdges(f: GFunc, pred: (e: GEdge) => boolean) { f.edges = f.edges.filter(e => !pred(e)); }

/** Insert a new process node before a linear node. */
export function insertBefore(graph: Graph, fnName: string, nodeId: string): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  if (n.kind === 'start' || n.kind === 'end') throw new Error('不能在 start / end 前后插入节点');
  const ins = incoming(f, nodeId);
  if (ins.length !== 1) throw new Error('该节点有多个入口（分支汇合/循环头/回边），无法直接在前面插入；请改在单入口节点前插入');
  if (ins[0].from === n.id) throw new Error('不支持在空循环体自环处插入');
  const idNum = maxId(f) + 1; const m = mkNode(f, idNum, 'process', { stmt: '0' });
    ins[0].to = m.id; ins[0].toPort = 'in'; delete ins[0].uiTarget;
  f.edges.push({ from: m.id, fromPort: 'out', to: n.id, toPort: 'in' });
  f.nodes.push(m); return g;
}

/** Insert a new process node after a node with a single 'out' outlet. */
export function insertAfter(graph: Graph, fnName: string, nodeId: string): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  if (!(n.kind === 'start' || n.kind === 'process' || n.kind === 'io' || n.kind === 'call') || n.forStep) throw new Error('只有单出口 out 的普通节点/start 支持在后面插入（步进节点、分支、循环、return 等请用其他操作）');
  const out = outgoing(f, nodeId, 'out'); if (out.length !== 1) throw new Error('该节点 out 出口没有单一连线');
  const target = out[0].to; if (target === nodeId) throw new Error('自连节点不能插入');
  const idNum = maxId(f) + 1; const m = mkNode(f, idNum, 'process', { stmt: '0' });
    out[0].to = m.id; out[0].toPort = 'in'; delete out[0].uiTarget;
  f.edges.push({ from: m.id, fromPort: 'out', to: target, toPort: 'in' });
  f.nodes.push(m); return g;
}

/** Free F2C deletion: never validate whether the remaining wiring is legal. Linear process/io/call nodes
 *  still get the convenience reconnect when exactly one successor exists; all other nodes simply drop
 *  their incident edges. Runtime / Step reports any broken wiring when it validates before a session. */
export function deleteNodeSafe(graph: Graph, fnName: string, nodeId: string): { graph: Graph; mode: 'reconnected' | 'disconnected' } {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  if (n.kind === 'start' || n.kind === 'end') throw new Error('不能删除 start / end 节点');
  const canReconnectKind = n.kind === 'process' || n.kind === 'io' || n.kind === 'call';
  const outs = canReconnectKind && !n.forStep ? outgoing(f, nodeId, 'out') : [];
  const autoTarget = outs.length === 1 && outs[0].to !== nodeId ? outs[0].to : null;
  if (autoTarget) {
    const ins = incoming(f, nodeId).filter(e => e.from !== nodeId && e.from !== autoTarget);
    removeEdges(f, e => e.from === nodeId || e.to === nodeId);
    for (const e of ins) f.edges.push({ from: e.from, fromPort: e.fromPort, to: autoTarget, toPort: 'in' });
    f.nodes = f.nodes.filter(x => x.id !== nodeId);
    f.dataEdges = (f.dataEdges || []).filter(e => e.from !== nodeId && e.to !== nodeId);
    return { graph: g, mode: 'reconnected' };
  }
  // Branch / loop / terminal / for-step / irregular linear node: detach every incident line and delete.
  removeEdges(f, e => e.from === nodeId || e.to === nodeId);
  f.nodes = f.nodes.filter(x => x.id !== nodeId);
  f.dataEdges = (f.dataEdges || []).filter(e => e.from !== nodeId && e.to !== nodeId);
  return { graph: g, mode: 'disconnected' };
}

/** Backwards-compatible helper used by older callers/tests. */
export function deleteNode(graph: Graph, fnName: string, nodeId: string): Graph {
  return deleteNodeSafe(graph, fnName, nodeId).graph;
}

/** Wrap a process node N in while(1){ N; } — editable cond yields the real loop (break is a normal node). */
export function wrapLoop(graph: Graph, fnName: string, nodeId: string): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  if (!(n.kind === 'process' || n.kind === 'io' || n.kind === 'call') || n.forStep) throw new Error('只有普通语句节点可以转为循环');
  const outs = outgoing(f, nodeId, 'out'); if (outs.length !== 1) throw new Error('该节点 out 出口没有单一连线');
  const target = outs[0].to; if (target === nodeId) throw new Error('不支持该结构');
  const ins = incoming(f, nodeId).filter(e => e.from !== nodeId);
  const idNum = maxId(f) + 1; const w = mkNode(f, idNum, 'while', { cond: '1' });
    for (const e of ins) { e.to = w.id; e.toPort = 'in'; delete e.uiTarget; }
    outs[0].to = w.id; outs[0].toPort = 'in'; delete outs[0].uiTarget;
  f.edges.push({ from: w.id, fromPort: 'body', to: nodeId, toPort: 'in' });
  f.edges.push({ from: w.id, fromPort: 'exit', to: target, toPort: 'in' });
  f.nodes.push(w); return g;
}

/** After a single-out node, append if (x > 0) { new process } joining at the original successor. */
export function addBranch(graph: Graph, fnName: string, nodeId: string): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  if (!(n.kind === 'start' || n.kind === 'process' || n.kind === 'io' || n.kind === 'call') || n.forStep) throw new Error('只有单出口 out 的普通节点/start 可以加分支');
  const outs = outgoing(f, nodeId, 'out'); if (outs.length !== 1) throw new Error('该节点 out 出口没有单一连线');
  const target = outs[0].to; if (target === nodeId) throw new Error('不支持该结构');
  const idNum = maxId(f) + 1; const iff = mkNode(f, idNum, 'if', { cond: '1' }); const p = mkNode(f, idNum + 1, 'process', { stmt: '0' });
    outs[0].to = iff.id; outs[0].toPort = 'in'; delete outs[0].uiTarget;
  f.edges.push({ from: iff.id, fromPort: 'true', to: p.id, toPort: 'in' });
  f.edges.push({ from: p.id, fromPort: 'out', to: target, toPort: 'in' });
  f.edges.push({ from: iff.id, fromPort: 'false', to: target, toPort: 'in' });
  f.nodes.push(iff); f.nodes.push(p); return g;
}

export function updateNodeFields(graph: Graph, fnName: string, nodeId: string, fields: Record<string, unknown>): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const n = f.nodes.find(x => x.id === nodeId); if (!n) throw new Error('节点不存在');
  Object.assign(n as any, fields); return g;
}
/** Replace the hoisted local-declaration list of one function (shown as declaration nodes above its flow). */
export function updateDeclarations(graph: Graph, fnName: string, decls: string[]): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  f.decls = decls; return g;
}
export function updatePreproc(graph: Graph, preproc: Graph['preproc']): Graph { const g = cloneGraph(graph); g.preproc = preproc as any; return g; }

// ---------------------------------------------------------------------------
// ComfyUI-style node palette: insert a typed node on a control-flow edge.
// ---------------------------------------------------------------------------
export interface PaletteAction {
  kind: string;
  label?: string;
  stmt?: string;
  callee?: string;
  includeName?: string;
  ret?: string;
  params?: string[];
  expr?: string;
  value?: string;
  logicOp?: string;
  logicKind?: 'logical' | 'judgment';
}

export function insertOnEdge(graph: Graph, fnName: string, edgeKey: { from: string; fromPort: string; to: string }, item: PaletteAction): Graph {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const idx = f.edges.findIndex(e => e.from === edgeKey.from && e.fromPort === edgeKey.fromPort && e.to === edgeKey.to);
  if (idx < 0) throw new Error('插入位置已经失效，请重新右键选择连线');
  const old = f.edges[idx]; const from = old.from, fromPort = old.fromPort, to = old.to, toPort = old.toPort || 'in';
  f.edges.splice(idx, 1);
  let next = maxId(f) + 1;
  const mk = (kind: string, fields: Partial<GNode> = {}) => { const n = mkNode(f, next++, kind, fields); f.nodes.push(n); return n; };
  const link = (a: string, ap: string, b: string, bp = 'in') => f.edges.push({ from: a, fromPort: ap, to: b, toPort: bp });
  const kind = item.kind;
  if (kind === 'break' || kind === 'continue' || kind === 'return') {
    const T = kind === 'return' ? mk('return', { expr: (f.ret || 'void').trim() === 'void' ? '' : '0' }) : mk(kind);
    link(from, fromPort, T.id, toPort);
    return g;
  }
  if (kind === 'if') {
    const I = mk('if', { cond: '1' }); const P = mk('process', { stmt: '0' });
    link(from, fromPort, I.id, toPort); link(I.id, 'true', P.id); link(I.id, 'false', to); link(P.id, 'out', to);
    return g;
  }
  if (kind === 'while' || kind === 'dowhile') {
    const W = mk(kind, { cond: '0' }); const P = mk('process', { stmt: '0' });
    link(from, fromPort, W.id, toPort); link(W.id, 'body', P.id); link(P.id, 'out', W.id); link(W.id, 'exit', to);
    return g;
  }
  if (kind === 'for') {
    const F = mk('for', { init: '0', cond: '0', step: '0', breakIf: '' }); const P = mk('process', { stmt: '0' });
    link(from, fromPort, F.id, toPort); link(F.id, 'body', P.id); link(P.id, 'out', F.id); link(F.id, 'exit', to);
    return g;
  }
  if (kind === 'assign') {
    const A = mk('assign', { expr: item.expr || '' });
    link(from, fromPort, A.id, toPort); link(A.id, 'out', to); return g;
  }
  if (kind === 'process' || kind === 'io' || kind === 'call' || kind === 'userfn' || kind === 'libraryfn') {
    const node = mk(kind === 'io' ? 'io' : (kind === 'process' ? 'process' : 'call'), { stmt: item.stmt || '0', ...(item.callee ? { callee: item.callee } : {}) });
    link(from, fromPort, node.id, toPort); link(node.id, 'out', to);
    return g;
  }
  throw new Error(`不支持的节点类型：${kind}`);
}

/** Context-menu free placement: add exactly ONE node at the given flow position with NO edges.
 *  Compound control nodes are added as a bare head node (missing outlets are allowed while editing). */
export function addFreeNode(graph: Graph, fnName: string, item: PaletteAction, position: { x: number; y: number }): { graph: Graph; nodeId: string } {
  const g = cloneGraph(graph); const f = findFunc(g, fnName); if (!f) throw new Error('函数不存在');
  const idNum = maxId(f) + 1; let kind = item.kind; let fields: Partial<GNode> = { ui: position };
  if (kind === 'process') { kind = 'process'; fields.stmt = item.stmt || '0'; }
  else if (kind === 'io') { kind = 'io'; fields.stmt = item.stmt || '0'; }
  else if (kind === 'call' || kind === 'userfn' || kind === 'libraryfn') { kind = 'call'; fields.stmt = item.stmt || '0'; if (item.callee) fields.callee = item.callee; }
  else if (kind === 'if') fields.cond = '1';
  else if (kind === 'while' || kind === 'dowhile') { fields.cond = '0'; }
  else if (kind === 'for') { fields.init = '0'; fields.cond = '0'; fields.step = '0'; fields.breakIf = ''; }
  else if (kind === 'return') fields.expr = (f.ret || 'void').trim() === 'void' ? '' : '0';
  else if (kind === 'variable') { kind = 'variable'; fields.expr = item.variable || ''; }
  else if (kind === 'value') { kind = 'value'; fields.expr = item.value || '0'; }
  else if (kind === 'assign') { kind = 'assign'; fields.expr = item.expr || ''; }
  else if (kind === 'logic') { fields.logicKind = item.logicKind || (item.logicOp === '&&' || item.logicOp === '||' || item.logicOp === '!' ? 'logical' : 'judgment'); fields.logicOp = item.logicOp || (fields.logicKind === 'logical' ? '&&' : '<'); fields.resultType = 'bool'; }
  else if (kind !== 'break' && kind !== 'continue') throw new Error(`不支持自由添加的节点类型：${kind}`);
  const n = mkNode(f, idNum, kind, fields); f.nodes.push(n);
  return { graph: g, nodeId: n.id };
}

export function withInclude(graph: Graph, includeName?: string): Graph {
  if (!includeName) return graph;
  const g = cloneGraph(graph); const p = g.preproc || (g.preproc = { includes: [], defines: [] });
  if (!p.includes.includes(includeName)) p.includes = [...p.includes, includeName];
  return g;
}

/** Add a new function definition represented by its own node in the program function graph. */
export function addFunction(graph: Graph, spec: { name: string; ret?: string; params?: string }, position?: { x: number; y: number }): Graph {
  const g = cloneGraph(graph); const name = spec.name.trim(); const ret = (spec.ret || 'void').trim() || 'void';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('函数名必须是合法 C 标识符（字母/下划线开头）');
  if ([...(g.functions || []), ...(g.libraryFunctions || [])].some(f => f.name === name)) throw new Error(`函数 ${name} 已存在`);
  if (!ret) throw new Error('返回类型不能为空');
  const params = (spec.params || '').split(',').map(s => s.trim()).filter(s => s && s !== 'void');
  const fn: GFunc & { ui?: { x: number; y: number } } = { name, ret, params, decls: [], nodes: [], edges: [], dataEdges: [], line: 0 };
  fn.nodes.push({ id: `${name}#0`, kind: 'start', line: 0 }, { id: `${name}#1`, kind: 'end', line: 0 });
  fn.edges.push({ from: `${name}#0`, fromPort: 'out', to: `${name}#1`, toPort: 'in' });
  if (position) fn.ui = position;
  g.functions = [...(g.functions || []), fn]; return g;
}

// ---------------------------------------------------------------------------
// Function-call graph (one node per function) used by the overview canvas.
// ---------------------------------------------------------------------------
const C_KEYWORDS = new Set(['if', 'else', 'while', 'do', 'for', 'switch', 'case', 'return', 'sizeof', 'break', 'continue', 'goto', 'default', 'typedef', 'struct', 'union', 'enum']);
function stripLiterals(s: string): string { return s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""'); }
export function listCallees(fn: GFunc): string[] {
  const out = new Set<string>();
  const fields: Array<keyof GNode> = ['stmt', 'cond', 'init', 'step', 'breakIf', 'expr'];
  for (const n of fn.nodes) {
    if (n.callee) out.add(n.callee);
    for (const k of fields) { const s = n[k]; if (typeof s !== 'string') continue; const re = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g; let m: RegExpExecArray | null; while ((m = re.exec(stripLiterals(s)))) { if (!C_KEYWORDS.has(m[1])) out.add(m[1]); } }
  }
  return [...out];
}
export type FunctionCategory = 'entry' | 'user' | 'library' | 'builtin';
export interface CallGraphNode { id: string; name: string; category: FunctionCategory; fn?: GFunc; libName?: string; libLabel?: string; signature: string; ret: string; params: string[]; bodyNodes: number; outgoing: number; incoming: number; }
export interface CallGraphEdge { id: string; source: string; target: string; count: number; self: boolean; }
export interface FunctionCallGraph { nodes: CallGraphNode[]; edges: CallGraphEdge[]; }

/** The overview is a graph of the program's own definitions only: the entry function
 *  (`main`) plus user functions. Builtin/external and custom-library functions stay available
 *  inside function flow diagrams and in the call-node palette, but they are not overview nodes. */
export function buildFunctionCallGraph(g: Graph, _libs?: LibsResponse): FunctionCallGraph {
  const nodes: CallGraphNode[] = []; const byName = new Map<string, CallGraphNode>(); const byId = new Map<string, CallGraphNode>();
  const addNode = (n: CallGraphNode) => { nodes.push(n); byId.set(n.id, n); byName.set(n.name, n); return n; };
  for (const f of (g.functions || [])) {
    const cat: FunctionCategory = f.name === 'main' ? 'entry' : 'user';
    addNode({ id: f.name, name: f.name, category: cat, fn: f, signature: `${f.ret} ${f.name}(${(f.params || []).join(', ') || 'void'})`, ret: f.ret, params: f.params || [], bodyNodes: f.nodes.length, outgoing: 0, incoming: 0 });
  }
  const edges: CallGraphEdge[] = []; const edgeMap = new Map<string, CallGraphEdge>();
  for (const caller of (g.functions || [])) {
    for (const calleeName of listCallees(caller)) {
      // Only calls whose target is defined in this program form overview edges. Calls to
      // printf/scanf/custom libs are still normal runtime/flow calls, just not nodes here.
      const target = byName.get(calleeName); if (!target) continue;
      const key = `${caller.name}->${target.id}`; const existing = edgeMap.get(key);
      if (existing) existing.count++; else { const e: CallGraphEdge = { id: `ce:${key}`, source: caller.name, target: target.id, count: 1, self: caller.name === target.id }; edges.push(e); edgeMap.set(key, e); }
    }
  }
  for (const e of edges) { const s = byId.get(e.source), t = byId.get(e.target); if (s) s.outgoing++; if (t) t.incoming++; }
  return { nodes, edges };
}
