import { useEffect, useMemo, useState } from 'react';
import { ReactFlow, ReactFlowProvider, Background, BackgroundVariant, Controls, MarkerType, BaseEdge, EdgeLabelRenderer, useReactFlow, type Edge, type EdgeProps, type Node } from '@xyflow/react';
import FunctionNode, { type FunctionNodeData } from './FunctionNode';
import NodePalette from './NodePalette';
import { addFunction, buildFunctionCallGraph, cloneGraph, type CallGraphNode } from './graphOps';
import { layoutCallGraph, type CallEdgeGeometry } from './functionGraphLayout';
import { buildOverviewCatalog, CATEGORY_COLORS, type PaletteCategory, type PaletteItem } from './catalog';
import type { Graph, LibsResponse, Snapshot } from './types';
import { ParamRowsEditor, TypeSelect, graphAwareTypeOptions, serializeParamRows, type ParamRow } from './TypeFields';

const fnNodeTypes = { functionNode: FunctionNode as any };
const fnEdgeTypes = { selfLoop: SelfLoopEdge as any, callEdge: CallEdge as any };
function SelfLoopEdge({ id, sourceX, sourceY, targetX, targetY, markerEnd, style }: EdgeProps) {
  // A clearly readable recursion loop: taller crown and wider shoulders wrapping around the card.
  // Layout's outside lanes remain above this (top lane = minTop - 126, loop crown only ~32px above
  // the 134px-high user card), and adjacent columns have 118px gap for the shoulder bulge.
  const lift = 132, shoulder = 112;
  const path = `M ${sourceX},${sourceY} C ${sourceX + shoulder},${sourceY - lift} ${targetX - shoulder},${targetY - lift} ${targetX},${targetY}`;
  return <><BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} /><EdgeLabelRenderer><div className="fn-self-loop-label" style={{ transform: `translate(-50%, -50%) translate(${(sourceX + targetX) / 2}px, ${sourceY - lift + 10}px)` }}>递归调用 ↻</div></EdgeLabelRenderer></>;
}
/** Rounded orthogonal polyline used by outside-lane routes (long forward / return calls). */
function roundedOrthogonal(points: [number, number][], radius = 10): string {
  if (points.length < 2) return '';
  let d = `M ${points[0]![0]} ${points[0]![1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x0, y0] = points[i - 1]!; const [x1, y1] = points[i]!; const [x2, y2] = points[i + 1]!;
    const lenIn = Math.hypot(x1 - x0, y1 - y0); const lenOut = Math.hypot(x2 - x1, y2 - y1);
    const r = Math.min(radius, lenIn / 2, lenOut / 2);
    if (r < 0.5) { d += ` L ${x1} ${y1}`; continue; }
    const bx = x1 + ((x0 - x1) / lenIn) * r; const by = y1 + ((y0 - y1) / lenIn) * r;
    const ax = x1 + ((x2 - x1) / lenOut) * r; const ay = y1 + ((y2 - y1) / lenOut) * r;
    d += ` L ${bx} ${by} Q ${x1} ${y1} ${ax} ${ay}`;
  }
  const [lx, ly] = points[points.length - 1]!; return d + ` L ${lx} ${ly}`;
}
/** Function-overview edge: adjacent calls are smooth fan-out curves, long / return calls use outside lanes. */
function CallEdge({ id, sourceX, sourceY, targetX, targetY, markerEnd, style, data }: EdgeProps) {
  const g = (data || {}) as CallEdgeGeometry & { color?: string; label?: string };
  const sy = sourceY + (g.sourceDy || 0); const ty = targetY + (g.targetDy || 0);
  let path: string; let labelX: number; let labelY: number;
  if (g.route === 'direct') {
    const bend = Math.max(28, Math.min(110, Math.abs(targetX - sourceX) * 0.46));
    path = `M ${sourceX} ${sy} C ${sourceX + bend} ${sy} ${targetX - bend} ${ty} ${targetX} ${ty}`;
    labelX = (sourceX + targetX) / 2; labelY = (sy + ty) / 2;
  } else {
    const routeY = g.routeY ?? sy;
    const after = sourceX + 20; const before = targetX - 20;
    path = roundedOrthogonal([[sourceX, sy], [after, sy], [after, routeY], [before, routeY], [before, ty], [targetX, ty]], 10);
    labelX = (after + before) / 2; labelY = routeY - 11;
  }
  return <><BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />{g.label && <EdgeLabelRenderer><div className="fn-edge-label" style={{ position: 'absolute', transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, color: g.color || '#4f46e5' }}>{g.label}</div></EdgeLabelRenderer>}</>;
}
interface Props {
  graph: Graph; libs: LibsResponse; snapshot: Snapshot | null; editable: boolean;
  onOpenFunction: (name: string) => void;
  onGraphChange: (g: Graph) => Promise<boolean>;
  onToast: (msg: string) => void;
  onRequestEdit?: () => void;
}

function FunctionGraphInner(props: Props) {
  const { graph, libs, snapshot, editable, onOpenFunction, onToast } = props;
  const rf = useReactFlow();
  const cg = useMemo(() => buildFunctionCallGraph(graph, libs), [graph, libs]);
  const layoutSig = cg.nodes.map(n => n.id).join(',') + '|' + cg.edges.map(e => `${e.source}>${e.target}:${e.count}`).join(',');
  const computed = useMemo(() => layoutCallGraph(cg), [layoutSig]);
  const [palette, setPalette] = useState<{ x: number; y: number } | null>(null);
  const [creating, setCreating] = useState(false); const [form, setForm] = useState<{ name: string; ret: string; params: ParamRow[] }>({ name: '', ret: 'void', params: [] }); const [formError, setFormError] = useState(''); const [saving, setSaving] = useState(false); const fnTypeOptions = graphAwareTypeOptions(props.graph, true);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node: CallGraphNode } | null>(null);
  const [deleting, setDeleting] = useState<CallGraphNode | null>(null); const [deleteError, setDeleteError] = useState('');
  useEffect(() => { setPalette(null); setCtxMenu(null); }, [layoutSig]);

  const currentName = (() => { const target = snapshot?.error?.nodeId || snapshot?.nodeId; return target ? target.split('#')[0] : ''; })();
  const rfNodes = useMemo<Node<FunctionNodeData>[]>(() => cg.nodes.map(n => ({
    id: n.id, type: 'functionNode', position: computed.positions[n.id] || { x: 0, y: 0 }, draggable: false, connectable: false, selectable: true,
    data: { cnode: n, current: currentName === n.name }, zIndex: currentName === n.name ? 5 : 0,
  })), [cg, computed.positions, currentName]);
  const rfEdges = useMemo<Edge[]>(() => cg.edges.map(e => {
    const src = cg.nodes.find(n => n.id === e.source); const color = e.self ? '#f59e0b' : src?.category === 'builtin' ? '#0d9488' : src?.category === 'library' ? '#7c3aed' : '#4f46e5';
    const label = e.self ? undefined : (e.count > 1 ? `×${e.count}` : undefined);
    return { id: e.id, source: e.source, target: e.target, sourceHandle: 'out', targetHandle: 'in', type: e.self ? 'selfLoop' : 'callEdge', animated: currentName === e.source && currentName !== '',
      style: { stroke: color, strokeWidth: 2.2 }, markerEnd: { type: MarkerType.ArrowClosed, color, width: 18, height: 18 },
      data: { ...(computed.edges[e.id] || { sourceDy: 0, targetDy: 0, route: 'direct' }), color, label } } as Edge;
  }), [cg, currentName, computed]);
  const categories: PaletteCategory[] = useMemo(() => buildOverviewCatalog(cg), [cg]);
  const pick = (item: PaletteItem) => {
    if (item.kind === 'newfn') { setPalette(null); setForm({ name: '', ret: 'void', params: [] }); setFormError(''); setCreating(true); return; }
    if (item.kind === 'openfn') { const id = item.key.replace(/^(open|extopen):/, ''); const n = cg.nodes.find(x => x.id === id); setPalette(null); if (n?.fn) onOpenFunction(n.name); else if (n) onToast(`${n.name} 是 ${n.libLabel || n.libName || '外部库'} 的内建函数，没有内部流程图；可在函数内部右键空白处添加它的调用节点。`); }
  };
  const submitNewFunction = async () => {
    setFormError(''); const name = form.name.trim(); if (!name) { setFormError('请填写函数名'); return; }
    setSaving(true);
    try {
      const params = serializeParamRows(form.params);
      const candidate = addFunction(graph, { name, ret: form.ret, params });
      const ok = await props.onGraphChange(candidate);
      setCreating(false); onToast(ok ? `已新建函数节点 ${name}：双击该卡片即可进入它的控制流图` : `已新建函数节点 ${name}；当前图暂时不能生成 C，仍可继续编辑，运行前统一校验`, 5500);
    } catch (err: any) { setFormError(err?.message || String(err)); } finally { setSaving(false); }
  };
  const externalCallers = (n: CallGraphNode) => [...new Set(cg.edges.filter(e => !e.self && e.target === n.id).map(e => e.source))];
  const askDeleteFunction = (n: CallGraphNode) => {
    setCtxMenu(null);
    if (!editable) { onToast('源码正在同步或存在错误：修正源码、流程图恢复可编辑后才能删除函数'); return; }
    if (n.category !== 'user' || !n.fn) { onToast(n.name === 'main' ? 'main 是程序入口，不能删除' : '只有用户定义的函数可以从函数图删除；外部库 / 自定义库函数请在对应库中管理'); return; }
    setDeleteError(''); setDeleting(n);
  };
  const confirmDeleteFunction = async () => {
    if (!deleting) return; setDeleteError(''); setSaving(true);
    try {
      const candidate = cloneGraph(graph); candidate.functions = (candidate.functions || []).filter(f => f.name !== deleting.name);
      const ok = await props.onGraphChange(candidate);
      const removed = deleting.name; setDeleting(null);
      onToast(ok ? `已删除用户函数 ${removed} 及其内部流程图，C 代码已同步` : `已删除用户函数 ${removed} 及内部流程图；当前图引用尚未修复，可继续自由编辑，运行前会统一校验`, 6500);
    } catch (err: any) { setDeleteError(err?.message || String(err)); } finally { setSaving(false); }
  };

  const entryCount = cg.nodes.filter(n => n.category === 'entry').length, userCount = cg.nodes.filter(n => n.category === 'user').length;
  // Keep cg referenced for palette categories deps and colors (used in JSX). CATEGORY_COLORS is used by FunctionNode directly as well.
  void CATEGORY_COLORS;
  return <div className="flow-wrap function-overview" data-layout-crossings={computed.stats.crossings} data-layout-layers={computed.stats.layers} data-layout-long={computed.stats.longEdges} data-layout-back={computed.stats.backEdges}>
    <div className="func-tabs overview-tabs" role="tablist">
      <span className="tabs-caption">函数图</span>
      <button type="button" role="tab" aria-selected="true" className="func-tab overview-back-tab" data-testid="overview-tab" title="当前：函数图总览（每个函数是一张节点卡片）"><span className="func-glyph">⌂</span>函数图总览</button>
      {cg.nodes.filter(n => n.fn).map(n => <button type="button" role="tab" aria-selected="false" key={n.id} className="func-tab" data-fn-tab={n.name} onClick={() => onOpenFunction(n.name)} title={`${n.ret} ${n.name}(${n.params.join(', ')})`}><span className="func-glyph">ƒ</span><span className="func-tab-name">{n.name}</span></button>)}
      <span className="tabs-spacer" /><span className="tabs-count">{entryCount} 个入口函数 · {userCount} 个用户函数 · {cg.edges.length} 条调用边</span>
    </div>
    <div className={`overview-tip ${editable ? 'editable' : ''}`}>
      <span className="overview-tip-ico">{editable ? '✎' : '🔒'}</span>
      {editable ? '右键空白处打开节点面板：新建函数或打开已有函数 · 拖动卡片或空白处可平移画布' : '源码正在同步或存在错误 · 总览暂时只读并保留上一次有效图；可双击查看，修正源码后自动恢复编辑'}
    </div>
    <div className="flow-stage overview-stage">
      <ReactFlow key={layoutSig} nodes={rfNodes} edges={rfEdges} nodeTypes={fnNodeTypes} edgeTypes={fnEdgeTypes}
        onNodeDoubleClick={(_e, n) => { const c = (n.data as any).cnode as CallGraphNode; if (c.fn) onOpenFunction(c.name); else onToast(`${c.name} 是 ${c.libLabel || c.libName || '外部库'} 的内建函数，没有内部流程图。`); }}
        onNodeContextMenu={(e, n) => { e.preventDefault(); setPalette(null); setCtxMenu({ x: e.clientX, y: e.clientY, node: (n.data as any).cnode }); }}
        onPaneClick={() => { setCtxMenu(null); setPalette(null); }}
        onPaneContextMenu={e => { e.preventDefault(); if (!editable) { onToast('源码正在同步或存在错误：总览暂时只读；修正源码后自动恢复新建 / 编辑'); return; } setCtxMenu(null); setPalette({ x: e.clientX, y: e.clientY }); }}
        nodesDraggable={false} nodesConnectable={false} panOnDrag elementsSelectable={true} deleteKeyCode={null} fitView fitViewOptions={{ padding: 0.14, maxZoom: 1.08, minZoom: 0.32 }} minZoom={0.25} maxZoom={1.7}
        proOptions={{ hideAttribution: true }} selectionOnDrag={false} zoomOnDoubleClick={false} defaultEdgeOptions={{ type: 'callEdge' }} colorMode="light">
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.25} color="#cbd5e1" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      <div className="overview-legend"><span><i style={{ background: '#10b981' }} />入口 main</span><span><i style={{ background: '#60a5fa' }} />用户函数</span><span className="legend-arrow">→ 函数间调用</span></div>
      {palette && <NodePalette x={palette.x} y={palette.y} categories={categories} title="函数图 · 添加函数节点" hint={editable ? '选择「新建函数节点…」会在函数图中增加一张函数卡片；选择已有函数可进入它的内部流程图。' : undefined} functionOverview onPick={pick} onClose={() => setPalette(null)} />}
      {ctxMenu && <div className="context-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
        <div className="ctx-title">函数节点 · {ctxMenu.node.name}</div>
        <button disabled={!ctxMenu.node.fn} onClick={() => { const n = ctxMenu.node; setCtxMenu(null); if (n.fn) onOpenFunction(n.name); }}><span>↗</span>{ctxMenu.node.fn ? `打开 ${ctxMenu.node.name} 的控制流图` : '外部库内建函数（无内部流程图）'}</button>
        {ctxMenu.node.category === 'user' && <button className="danger" data-testid="delete-function-menu" onClick={() => askDeleteFunction(ctxMenu.node)}><span>✕</span>删除用户函数定义…</button>}
        {ctxMenu.node.name === 'main' && <button disabled title="程序入口必须保留"><span>⊘</span>main 是入口函数，不能删除</button>}
        <div className="ctx-sep" /><div className="ctx-note">{ctxMenu.node.signature}</div>
      </div>}
      {creating && <div className="node-edit-backdrop" onClick={() => !saving && setCreating(false)}>
        <div className="node-edit-modal function-create-modal" onClick={e => e.stopPropagation()}>
          <div className="modal-head"><div><div className="eyebrow">FUNCTION GRAPH · 新建节点</div><h3>新建函数定义节点</h3></div><button className="icon-btn" onClick={() => setCreating(false)} disabled={saving}>×</button></div>
          <div className="modal-body">
            <div className="new-fn-row"><label className="field compact"><span>返回类型 ret（下拉选择）</span><TypeSelect value={form.ret} options={fnTypeOptions} onChange={v => setForm({ ...form, ret: v })} testId="new-fn-ret" label="返回类型" title="选择函数返回类型" /></label><label className="field compact grow"><span>函数名 name</span><input className="mono" data-testid="new-fn-name" value={form.name} spellCheck={false} autoFocus onChange={e => setForm({ ...form, name: e.target.value })} placeholder="例如 greet" /></label></div>
            <ParamRowsEditor rows={form.params} onChange={params => setForm({ ...form, params })} typeOptions={fnTypeOptions} />
            <div className="fn-skeleton-preview"><div className="eyebrow">将创建的函数图节点</div><div className="skeleton-fn-card"><span className="fn-name-mono">{form.name || 'new_function'}</span><span className="fn-ret-chip">{form.ret || 'void'}</span></div><code>{(form.ret || 'void')} {form.name || 'new_function'}({form.params.length ? form.params.map((p, i) => `${p.type} ${p.name.trim() || `param${i + 1}`}`).join(', ') : 'void'}) {'{'} start → end {'}'}</code><p>创建后函数图中立即出现一张函数节点卡片；双击卡片进入它的内部流程图，再从右键节点面板添加控制流 / 外部库节点。</p></div>
            {formError && <div className="inline-error">⚠ {formError}</div>}
          </div>
          <div className="modal-foot"><button className="btn ghost" onClick={() => setCreating(false)} disabled={saving}>取消</button><button className="btn primary" onClick={submitNewFunction} disabled={saving} data-testid="create-function-node">{saving ? '创建中…' : '创建函数节点'}</button></div>
        </div>
      </div>}
      {deleting && <div className="node-edit-backdrop" onClick={() => !saving && setDeleting(null)}>
        <div className="node-edit-modal function-delete-modal" data-testid="delete-function-modal" onClick={e => e.stopPropagation()}>
          <div className="modal-head"><div><div className="eyebrow">FUNCTION GRAPH · 删除用户函数</div><h3>{deleting.name}()</h3></div><button className="icon-btn" onClick={() => setDeleting(null)} disabled={saving}>×</button></div>
          <div className="modal-body">
            <div className="delete-fn-warning"><span className="delete-warning-icon">⚠</span><div><b>将移除整个 {deleting.name} 函数定义</b><p>从函数图总览和 C 代码中删除该定义，同时移除它的 {deleting.bodyNodes} 个内部控制流节点、{deleting.params.length} 个形参、局部变量和所有与它相连的调用边。此操作不可撤销。</p></div></div>
            <div className="delete-fn-signature"><span>将删除的函数签名</span><code className="mono">{deleting.signature}</code></div>
            {externalCallers(deleting).length > 0 && <div className="delete-fn-callers-warning"><b>仍有调用者：{externalCallers(deleting).join('、')}</b><span>删除后这些调用点会保留，不会被自动改写。你可以继续自由编辑去修改或删除调用节点；运行 / 单步前才会统一校验并提示未定义调用。</span></div>}
            <div className="modal-tip">只删除函数定义本身，不会修改其他函数的代码。编辑阶段不校验连线 / 引用，删除会立即生效；能否生成 C 预览取决于剩余图是否完整，真正运行 / 单步前才统一校验并拦截错误。</div>
            {deleteError && <div className="inline-error">⚠ {deleteError}</div>}
          </div>
          <div className="modal-foot"><button className="btn ghost" onClick={() => setDeleting(null)} disabled={saving} data-testid="cancel-delete-function">取消</button><button className="btn danger" onClick={confirmDeleteFunction} disabled={saving} data-testid="confirm-delete-function">{saving ? '删除中…' : '确认删除函数'}</button></div>
        </div>
      </div>}
    </div>
  </div>;
}

export default function FunctionGraphView(props: Props) {
  return <ReactFlowProvider><FunctionGraphInner {...props} /></ReactFlowProvider>;
}
