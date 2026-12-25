import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { BaseEdge, ReactFlow, ReactFlowProvider, Background, BackgroundVariant, Controls, ConnectionMode, useReactFlow, type Connection, type Edge, type EdgeProps, type Node } from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import FlowNode, { dimsFor, REVERSIBLE_CONTROL_KINDS, type FlowNodeData } from './nodes/FlowNode';
import DeclNode from './nodes/DeclNode';
import StructNode, { STRUCT_ROW_H, STRUCT_SOURCE_TOP, structCardHeight } from './nodes/StructNode';
import FlowEdge, { ARROW_NOTCH_X, WireConnectionPreview, WirePreviewContext, type WirePreviewOrigin } from './nodes/FlowEdge';
import PreprocBar from './PreprocBar';
import { addBranch, addFreeNode, addFunction, allFunctions, cloneGraph, deleteNodeSafe, findFunc, insertAfter, insertBefore, insertOnEdge, updateDeclarations, updateNodeFields, updatePreproc, withInclude, wrapLoop } from './graphOps';
import NodePalette from './NodePalette';
import { buildFlowCatalog, type PaletteItem } from './catalog';
import { buildIoCall, parseIoCall } from './ioCall';
import { buildCallExpression, isValueProducingCall, parseCallExpression, resolveCallableParams, type FunctionParam } from './functionArgs';
import { ParamRowsEditor, TypeSelect, graphAwareTypeOptions, type ParamRow } from './TypeFields';
import { collectVariableBindings } from './variables';
import { displayFormatValue, formatArgumentExpression, formatSpecArgTypes, formatTemplateParts, fixedFormatArgs, inferFormatArgs, isFormattedCall, partsToFormatTemplate, splitFormatArgs, syncFormatParams, type FormatArgRow, type PrintfTemplatePart } from './formatArgs';
import FormatArgsEditor from './FormatArgsEditor';
import type { GEdge, GFunc, GNode, Graph, LibsResponse, Snapshot } from './types';

const nodeTypes = { flowNode: FlowNode as any, declNode: DeclNode as any, structNode: StructNode as any };
const edgeTypes = { flowEdge: FlowEdge as any, structRefEdge: StructRefEdge as any };
function StructRefEdge({ id, sourceX, sourceY, targetX, targetY, source, target, style, markerEnd, data }: EdgeProps) {
  const d = (data || {}) as { detour?: boolean; sourceOffsetY?: number; bottomYOffset?: number }; let path: string;
  if (d.detour) {
    // A reference that skips a column (or points to itself) sweeps in one smooth arc below the
    // whole struct diagram, then rises into the referenced card's header. No card is crossed.
    const top = sourceY - (d.sourceOffsetY ?? 0);
    const bottomY = top + (d.bottomYOffset ?? Math.max(sourceY, targetY) + 110);
    const spread = Math.max(70, Math.min(150, Math.abs(targetX - sourceX) * 0.32));
    path = `M ${sourceX} ${sourceY} C ${sourceX + spread} ${bottomY}, ${targetX - spread} ${bottomY}, ${targetX} ${targetY}`;
  } else {
    // Adjacent struct columns: each referring member has its own smooth connector; multiple rows
    // referencing the same struct stay separate at the source and converge at the target header.
    const dx = Math.max(42, Math.abs(targetX - sourceX) * 0.38);
    path = `M ${sourceX} ${sourceY} C ${sourceX + dx} ${sourceY}, ${targetX - dx} ${targetY}, ${targetX} ${targetY}`;
  }
  return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} />;
}
function FlowArrowMarker() {
  return <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true"><defs>
    <marker id="flow-arrow" viewBox="0 0 16 16" markerWidth="16" markerHeight="16" refX={ARROW_NOTCH_X} refY="8" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M1 1 L15 8 L1 15 L4.2 8 Z" fill="context-stroke" stroke="none" />
    </marker>
    <marker id="flow-arrow-trimmed" viewBox="0 0 16 16" markerWidth="16" markerHeight="16" refX={ARROW_NOTCH_X} refY="8" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M1 1 L15 8 L1 15 L4.2 8 Z" fill="context-stroke" stroke="none" />
    </marker>
  </defs></svg>;
}
const PORT_COLORS: Record<string, string> = { true: '#16A34A', false: '#DC2626', body: '#2563EB', step: '#7C3AED', exit: '#64748B', out: '#4F46E5' };
const PORT_LABEL: Record<string, string> = { out: 'out', true: 'true', false: 'false', body: 'body', step: 'step', exit: 'exit' };
/** Shared kind-label typography/pill. Control-flow label text follows its own arrow stroke colour
 * (slate gray normally, semantic branch colours when active); assignment text stays violet. */
const EDGE_KIND_LABEL_STYLE = { fontSize: 9.5, fontWeight: 800, fontFamily: 'var(--sans)' };
const EDGE_KIND_LABEL_BG_STYLE = { fill: '#f5f3ff', fillOpacity: .96, stroke: '#ddd6fe', strokeWidth: .6 };
/** Control-flow labels use a neutral gray pill matching their gray ink/arrow; assignment keeps violet. */
const CONTROL_FLOW_LABEL_BG_STYLE = { fill: '#f1f5f9', fillOpacity: .96, stroke: '#cbd5e1', strokeWidth: .6 };

type DetachedWire = { kind: 'control' | 'value' | 'bool'; index: number; from: string; fromPort: string; /** Actually drawn source socket (honours uiFrom on a reversed node). */ fromSocket?: string; to: string; toSocket?: string; toPort?: string };
type ActiveWireDrag = { nodeId: string; handleId: string; handleType: 'source' | 'target'; isValue: boolean; isBool: boolean; detached?: DetachedWire; previewOrigin?: WirePreviewOrigin } | null;
type ControlMergeHit = { edgeId: string; nodeId: string; handle: string; count: number };
/** Hit-test the painted merge rings in screen pixels. The independent trunk stays pointer-events:none
 *  for normal operation; only a compatible control-wire drag may aim at its junction. */
function controlMergeJunctionAtClient(clientX: number, clientY: number): ControlMergeHit | null {
  let best: ControlMergeHit | null = null, bestDistance = Infinity;
  for (const el of Array.from(document.querySelectorAll<SVGElement>('.fc-control-merge-junction'))) {
    const marker = el.closest('[data-merge-nodeid]');
    if (!marker) continue;
    const r = el.getBoundingClientRect(), distance = Math.hypot(clientX - (r.left + r.width / 2), clientY - (r.top + r.height / 2));
    // A 24px screen-space catch radius keeps the small visible ring usable at any zoom without
    // magnetic behavior: the release still has to land intentionally on this junction target.
    if (distance <= Math.max(24, Math.min(r.width, r.height) / 2 + 8) && distance < bestDistance) {
      const edge = el.closest('.react-flow__edge');
      best = { edgeId: edge?.getAttribute('data-id') || '', nodeId: marker.getAttribute('data-merge-nodeid') || '', handle: marker.getAttribute('data-merge-handle') || 'in', count: Number(el.getAttribute('data-merge-count') || 0) };
      bestDistance = distance;
    }
  }
  return best;
}

interface Props {
  graph: Graph;
  activeFunction: string;
  onActiveFunction: (name: string) => void;
  editable: boolean;
  snapshot: Snapshot | null;
  libs: LibsResponse;
  onGraphChange: (g: Graph) => Promise<boolean>;
  onUiPositions?: (fn: string, pos: Record<string, { x: number; y: number }>) => void;
  onLibsChanged?: () => Promise<void> | void;
  onToast: (msg: string) => void;
  hideTabs?: boolean;
  hidePreproc?: boolean;
  compact?: boolean;
  onBackToFunctions?: () => void;
  onRequestEdit?: () => void;
}

function safePreproc(graph: Graph) { return graph.preproc || { includes: [], defines: [] }; }
/** Editor projection of IF display mode. Synthesized logic/value sources stay in the persisted graph
 * so either presentation can be restored instantly; internal mode hides them and bypasses a lifted
 * scanf IO. External mode exposes them and virtually places that IO on the control chain. */
function displayFunction(f: GFunc): GFunc {
  const owners = new Set((f.nodes || []).filter(n => n.metaOwner).map(n => n.metaOwner!));
  const mode = new Map((f.nodes || []).filter(n => n.kind === 'if' || n.kind === 'for').map(n => [n.id, n.displayMode || (owners.has(n.id) ? 'external' : 'internal')]));
  const visible = (n: GNode) => !n.metaOwner || mode.get(n.metaOwner) === 'external';
  const nodes = (f.nodes || []).filter(visible);
  const lifted = new Map<string, string>();
  for (const n of nodes) if (n.metaOnly && n.metaOwner) lifted.set(n.metaOwner, n.id);
  const edges: GEdge[] = [];
  for (const e of f.edges || []) {
    const io = lifted.get(e.to);
    if (io) { edges.push({ ...e, to: io, toPort: 'in' }); edges.push({ from: io, fromPort: 'out', to: e.to, toPort: 'in' }); }
    else edges.push(e);
  }
  const ids = new Set(nodes.map(n => n.id));
  return { ...f, nodes, edges, dataEdges: (f.dataEdges || []).filter(e => ids.has(e.from) && ids.has(e.to)) };
}
/** Logical triangles are either boolean operators (&&, ||, !) or numeric comparisons (<, <=, =, >=, >). */
const LOGICAL_OPERATORS = ['&&', '||', '!'];
const JUDGMENT_OPERATORS = ['<', '<=', '=', '>=', '>'];
function logicFamilyOf(n: Pick<GNode, 'logicKind' | 'logicOp'>): 'logical' | 'judgment' {
  return n.logicKind || (LOGICAL_OPERATORS.includes(n.logicOp || '') ? 'logical' : 'judgment');
}
/** Only a really connected logic.bool → condition.bool wire makes an IF/for externally controlled. */
function ifHasExternalBool(f: GFunc, nodeId: string): boolean {
  const n = (f.nodes || []).find(x => x.id === nodeId);
  if (!n || n.displayMode === 'internal') return false; // hidden standby metadata is not an active external mode
  return (f.dataEdges || []).some(e => e.to === nodeId && e.fromPort === 'bool' && (e.toPort || 'value') === 'bool');
}
/** Rebuild a C boolean expression from the live bool graph. Judgments read numeric value edges;
 * logical nodes read bool edges into lhs/rhs, so comparisons and && / || / ! can be nested freely. */
function booleanExpressionFromLogic(f: GFunc, nodeId: string, seen: Set<string>): string | null {
  const lg = f.nodes.find(n => n.id === nodeId);
  if (!lg || lg.kind !== 'logic' || seen.has(lg.id)) return null;
  seen.add(lg.id);
  const op = lg.logicOp || '';
  if (logicFamilyOf(lg) === 'logical') {
    const boolOperand = (port: 'lhs' | 'rhs'): string | null => {
      const wire = (f.dataEdges || []).find(e => e.to === lg.id && e.fromPort === 'bool' && (e.toPort || 'value') === port);
      return wire ? booleanExpressionFromLogic(f, wire.from, new Set(seen)) : null;
    };
    const lhs = boolOperand('lhs');
    if (!lhs) return null;
    if (op === '!') return `!(${lhs})`;
    if (op !== '&&' && op !== '||') return null;
    const rhs = boolOperand('rhs');
    return rhs ? `(${lhs}) ${op} (${rhs})` : null;
  }
  const operand = (port: 'lhs' | 'rhs') => {
    const wire = (f.dataEdges || []).find(e => e.to === lg.id && e.fromPort === 'value' && (e.toPort || 'value') === port);
    const src = wire ? f.nodes.find(n => n.id === wire.from) : undefined; if (!src) return null;
    const text = src.kind === 'value' || src.kind === 'variable' ? (src.expr || '') : (['io', 'call', 'process'].includes(src.kind) ? (src.stmt || '') : '');
    return text.trim().replace(/;+\s*$/, '') || null;
  };
  const lhs = operand('lhs'), rhs = operand('rhs'); const cmp = op === '=' ? '==' : op;
  if (!lhs || !rhs || !['==', '>', '<', '>=', '<='].includes(cmp)) return null;
  return `${lhs} ${cmp} ${rhs}`;
}
/** Source of truth for external boolean mode: live bool wire → (possibly nested) triangles → C. */
function conditionFromExternalLogic(f: GFunc, nodeId: string): string | null {
  const boolEdge = (f.dataEdges || []).find(e => e.to === nodeId && e.fromPort === 'bool' && (e.toPort || 'value') === 'bool');
  const lg = (boolEdge ? f.nodes.find(n => n.id === boolEdge.from) : undefined) || f.nodes.find(n => n.kind === 'logic' && n.metaOwner === nodeId);
  return lg ? booleanExpressionFromLogic(f, lg.id, new Set()) : null;
}

function layoutFunction(f: GFunc): Record<string, { x: number; y: number }> {
  try {
    // Auto-layout only the component connected to start (control or value wires, ignoring edge
    // direction). Free blank-canvas fragments must neither pull the main flowchart off-center nor
    // steal space from its ranks: keep saved ui positions, otherwise pack them in the grid below.
    const main = new Set<string>();
    const start = f.nodes.find(n => n.kind === 'start') || f.nodes[0];
    if (start) {
      const adj = new Map<string, string[]>();
      for (const n of f.nodes) adj.set(n.id, []);
      for (const e of [...f.edges, ...(f.dataEdges || [])]) { if (adj.has(e.from) && adj.has(e.to)) { adj.get(e.from)!.push(e.to); adj.get(e.to)!.push(e.from); } }
      const q = [start.id]; main.add(start.id);
      while (q.length) { const x = q.shift()!; for (const y of adj.get(x) || []) if (!main.has(y)) { main.add(y); q.push(y); } }
    }
    const g = new dagre.graphlib.Graph();
    // Stable spacing: nodes on one rank never touch; ranks leave room for rounded turns and the
    // white wire under-strokes. tight-tree keeps the main spine centered and avoids arbitrary
    // long-edge reordering. Break nodes are terminal leaves: keep them next to their own if()
    // instead of adding artificial edges to the loop exit (which dragged them across the canvas).
    g.setGraph({ rankdir: 'TB', nodesep: 50, ranksep: 62, edgesep: 24, marginx: 36, marginy: 28, ranker: 'tight-tree' });
    g.setDefaultEdgeLabel(() => ({}));
    // Data-only expression sources have no control anchors. A call used as the RHS of an
    // assignment is such a source; value nodes always are. Keep them out of the CFG ranks and
    // place them beside the assignment node they feed (or their legacy variable sink).
    const dataOnly = new Set<string>();
    for (const n of f.nodes) if (n.kind === 'value' || n.kind === 'logic') dataOnly.add(n.id);
    for (const n of f.nodes) if (['call', 'io', 'process'].includes(n.kind) && !f.edges.some(e => e.from === n.id || e.to === n.id) && (f.dataEdges || []).some(e => e.from === n.id && f.nodes.find(x => x.id === e.to)?.kind === 'assign')) dataOnly.add(n.id);
    for (const n of f.nodes) { if (n.kind === 'variable' || dataOnly.has(n.id) || !main.has(n.id)) continue; const d = dimsFor(n); g.setNode(n.id, { width: d.w, height: d.h }); }
    // Structured layout: lay out only the forward DAG. Loop back-edges are excluded from ranking,
    // then loop tails get a constraint edge to the loop exit so the continuation is ranked after the body.
    const isLoop = (k: string) => k === 'while' || k === 'dowhile' || k === 'for';
    const regions = new Map<string, Set<string>>();
    for (const L of f.nodes) {
      if (!isLoop(L.kind) || !main.has(L.id)) continue;
      const outs = f.edges.filter(e => e.from === L.id);
      const body = outs.find(e => e.fromPort === 'body')?.to;
      const steps = new Set(outs.filter(e => e.fromPort === 'step').map(e => e.to));
      const region = new Set<string>();
      if (body && body !== L.id) { const q = [body]; region.add(body); while (q.length) { const x = q.shift()!; for (const e of f.edges) { if (e.from === x && e.to !== L.id && main.has(e.to) && !region.has(e.to)) { if (f.nodes.find(n => n.id === e.to)?.kind === 'end') continue; region.add(e.to); q.push(e.to); } } } }
      for (const s of steps) region.add(s);
      regions.set(L.id, region);
    }
    const back = new Set<number>();
    f.edges.forEach((e, i) => {
      if (!main.has(e.from) || !main.has(e.to)) return;
      if (e.from === e.to && isLoop(e.from)) { back.add(i); return; }
      const reg = regions.get(e.to); if (reg && reg.has(e.from)) back.add(i);
    });
    f.edges.forEach((e, i) => { if (back.has(i) || e.from === e.to) return; if (g.hasNode(e.from) && g.hasNode(e.to)) { try { g.setEdge(e.from, e.to, { weight: 2, minlen: 1 }); } catch { /* duplicate */ } } });
    // Collect back-edge tails per loop. Tails of an inner loop whose exit itself is a back-edge to an outer
    // loop are propagated to that outer loop. Finally each real loop exit is ranked after all of its tails.
    const tails = new Map<string, Set<string>>();
    for (const L of f.nodes) if (isLoop(L.kind) && main.has(L.id)) tails.set(L.id, new Set());
    f.edges.forEach((e, i) => { if (!back.has(i)) return; if (f.nodes.find(n => n.id === e.from)?.forStep) return; const t = tails.get(e.to); if (t) t.add(e.from); });
    const loopsBySize = f.nodes.filter(n => isLoop(n.kind) && main.has(n.id)).sort((a, b) => (regions.get(a.id)?.size || 0) - (regions.get(b.id)?.size || 0));
    for (const L of loopsBySize) {
      const exitEdge = f.edges.find(e => e.from === L.id && e.fromPort === 'exit'); if (!exitEdge) continue;
      const exitIdx = f.edges.indexOf(exitEdge);
      if (back.has(exitIdx)) { const parent = tails.get(exitEdge.to); if (parent) for (const t of tails.get(L.id) || []) parent.add(t); }
    }
    const artificial = new Set<string>();
    for (const L of f.nodes) {
      if (!isLoop(L.kind) || !main.has(L.id)) continue;
      const exitEdge = f.edges.find(e => e.from === L.id && e.fromPort === 'exit'); if (!exitEdge) continue;
      const exitIdx = f.edges.indexOf(exitEdge); if (back.has(exitIdx)) continue;
      const exit = exitEdge.to;
      for (const u of tails.get(L.id) || []) {
        if (u === exit || !g.hasNode(u) || !g.hasNode(exit)) continue;
        const key = `${u}->${exit}`; if (artificial.has(key)) continue; artificial.add(key);
        try { g.setEdge(u, exit, { weight: 10, minlen: 1 }); } catch { /* ignore */ }
      }
    }
    // Loops read much better as a compact descending staircase than as one tall centered column:
    // a loop's body hangs down-right from its right-hand outlet, statements in a branch continue
    // downward in that branch column, and the loop exit returns to the parent column below the
    // whole body. This applies to any loop with a body (single or nested) when every main control
    // node can be placed unambiguously; other graphs keep the stable dagre layout below unchanged.
    const hasStructuredLoop = f.nodes.some(n => isLoop(n.kind) && main.has(n.id));
    let hierarchical: Record<string, { x: number; y: number }> | null = null;
    if (hasStructuredLoop && start) {
      const byId = new Map(f.nodes.map(n => [n.id, n])), placed = new Set<string>(), positions: Record<string, { x: number; y: number }> = {};
      let maxBottom = 0;
      const usable = (id: string | undefined): id is string => { const n = id ? byId.get(id) : undefined; return !!n && main.has(n.id) && n.kind !== 'variable' && !dataOnly.has(n.id); };
      const next = (id: string, port: string) => f.edges.find(e => e.from === id && e.fromPort === port && usable(e.to) && !placed.has(e.to))?.to;
      const put = (n: GNode, x: number, y: number) => { positions[n.id] = { x: Math.round(x), y: Math.round(y) }; placed.add(n.id); maxBottom = Math.max(maxBottom, y + dimsFor(n).h); };
      const place = (id: string | undefined, x: number, y: number): void => {
        if (!usable(id) || placed.has(id)) return;
        const n = byId.get(id)!, d = dimsFor(n);
        if (isLoop(n.kind)) {
          put(n, x, y);
          const body = next(n.id, 'body');
          if (body) place(body, x + d.w + 36, y + Math.round(d.h * 0.56));
          const exit = next(n.id, 'exit');
          if (exit) { const ed = dimsFor(byId.get(exit)!); place(exit, x + (d.w - ed.w) / 2, maxBottom + 46); }
          return;
        }
        if (n.kind === 'if') {
          put(n, x, y);
          const yes = next(n.id, 'true'), no = next(n.id, 'false');
          if (yes) place(yes, x + d.w + 36, y + d.h + 30);
          if (no && !placed.has(no)) { const nd = dimsFor(byId.get(no)!); place(no, x + (d.w - nd.w) / 2, y + d.h + 30); }
          return;
        }
        put(n, x, y);
        const child = next(n.id, 'out');
        if (child) { const cd = dimsFor(byId.get(child)!); place(child, x + (d.w - cd.w) / 2, y + d.h + 30); }
      };
      place(start.id, 0, 0);
      const allPlaced = f.nodes.filter(n => main.has(n.id) && n.kind !== 'variable' && !dataOnly.has(n.id)).every(n => placed.has(n.id));
      if (allPlaced) hierarchical = positions;
    }
    // If/else-if ladders without loops use an explicit main-chain-first layout:
    //   1. Follow the FALSE edge of every if (the branch that goes down) and lay the whole
    //      main chain on one centred vertical spine, including the final else arm and join.
    //   2. Walk each else-if ladder from its innermost condition outward. A true arm claims the
    //      nearest free right-hand column first; outer arms claim successively farther columns.
    //      Each new outer arm is stacked just above the previously placed inner arm, forming a
    //      readable outer-high -> inner-low stair toward the main column. Branches rejoin the
    //      already placed main spine; no dagre rank scattering is allowed on this path.
    // Only ordinary forward, structured if arms (straight-line code) use this plan; anything
    // unusual falls through to the established loop / dagre layouts unchanged.
    if (!hierarchical && !hasStructuredLoop && start) {
      const byId = new Map(f.nodes.map(n => [n.id, n]));
      const usable = (id: string | undefined): id is string => { const n = id ? byId.get(id) : undefined; return !!n && main.has(n.id) && n.kind !== 'variable' && !dataOnly.has(n.id); };
      const to = (id: string, port: string) => { const e = f.edges.find(e => e.from === id && e.fromPort === port && usable(e.to)); return e ? e.to : undefined; };
      const inCount = (id: string) => f.edges.filter(e => e.to === id && usable(e.from) && usable(e.to)).length;
      try {
        const chain: string[] = [], chainSeen = new Set<string>();
        let cursor: string | undefined = start.id;
        while (usable(cursor) && !chainSeen.has(cursor)) {
          chain.push(cursor); chainSeen.add(cursor);
          const n = byId.get(cursor)!;
          cursor = n.kind === 'if' ? to(cursor, 'false') : to(cursor, 'out');
        }
        if (chain.length) {
          const planned: Record<string, { x: number; y: number }> = {};
          const tops = new Map<string, number>(), placedControl = new Set<string>();
          const put = (id: string, cx: number, top: number) => { const d = dimsFor(byId.get(id)!); tops.set(id, top); planned[id] = { x: Math.round(cx - d.w / 2), y: Math.round(top) }; placedControl.add(id); };
          const MAIN_GAP = 64, JOIN_GAP = 206, AFTER_JOIN_GAP = 158, BRANCH_GAP = 45, BRANCH_VGAP = 50, BRANCH_BASE = 430, BRANCH_STEP = 300;
          let y = 0, previousBottom = 0, previousWasJoin = false;
          for (let i = 0; i < chain.length; i++) {
            const id = chain[i], d = dimsFor(byId.get(id)!);
            if (i > 0) {
              const gap = inCount(id) > 1 ? JOIN_GAP : previousWasJoin ? AFTER_JOIN_GAP : MAIN_GAP;
              y = previousBottom + gap;
            }
            put(id, 0, y); previousBottom = y + d.h; previousWasJoin = inCount(id) > 1;
          }
          // Consecutive if nodes connected by their false exit form one else-if ladder.
          const ladders: string[][] = []; let ladder: string[] | null = null, prev: string | undefined;
          for (const id of chain) {
            const n = byId.get(id)!;
            if (n.kind === 'if') {
              if (ladder && prev && byId.get(prev)?.kind === 'if' && to(prev, 'false') === id) ladder.push(id);
              else { ladder = [id]; ladders.push(ladder); }
            } else ladder = null;
            prev = id;
          }
          const chainIndex = new Map(chain.map((id, i) => [id, i]));
          let structured = true;
          for (const group of ladders) {
            let stackTop: number | undefined;
            for (let gi = group.length - 1; gi >= 0 && structured; gi--) {
              const owner = group[gi], yes = to(owner, 'true');
              if (!yes || chainSeen.has(yes)) continue;
              // A true arm is plain structured code until it reaches this join / an already
              // placed arm. Nested control inside a true arm is handled by the fallback path.
              const arm: string[] = []; const armSeen = new Set<string>(); let at: string | undefined = yes;
              while (usable(at) && !chainSeen.has(at) && !placedControl.has(at) && !armSeen.has(at)) {
                if (byId.get(at)!.kind === 'if' || isLoop(byId.get(at)!.kind)) { structured = false; break; }
                arm.push(at); armSeen.add(at); at = to(at, 'out');
              }
              if (!structured || !arm.length) { if (!structured) break; else continue; }
              let baseline: number;
              if (stackTop === undefined) {
                const after = chain[chainIndex.get(owner)! + 1];
                if (!after) { structured = false; break; }
                baseline = tops.get(after)! - BRANCH_GAP;
              } else baseline = stackTop - BRANCH_GAP;
              let armHeight = 0; for (const id of arm) armHeight += dimsFor(byId.get(id)!).h;
              armHeight += BRANCH_VGAP * (arm.length - 1);
              const column = group.length - 1 - gi; // innermost -> nearest right column, outer -> farther
              let top = baseline - armHeight;
              for (const id of arm) { const d = dimsFor(byId.get(id)!); put(id, BRANCH_BASE + column * BRANCH_STEP, top); top += d.h + BRANCH_VGAP; }
              stackTop = baseline - armHeight;
            }
            if (!structured) break;
          }
          const allControlPlaced = f.nodes.filter(n => usable(n.id)).every(n => placedControl.has(n.id));
          if (structured && allControlPlaced) hierarchical = planned;
        }
      } catch { /* keep the normal fallback layout */ }
    }
    if (!hierarchical) dagre.layout(g);
    const out: Record<string, { x: number; y: number }> = {};
    for (const n of f.nodes) {
      if (n.kind === 'variable' || dataOnly.has(n.id)) continue;
      // Non-main fragments keep explicit manual positions, but nodes without coordinates (all of
      // them after 整理节点) wait for the gap-separated grid below instead of stacking at (40,40).
      if (!main.has(n.id)) { if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) out[n.id] = { x: n.ui.x, y: n.ui.y }; continue; }
      const p = g.node(n.id); const d = dimsFor(n);
      out[n.id] = hierarchical?.[n.id] ? { ...hierarchical[n.id]! } : (p ? { x: Math.round(p.x - d.w / 2), y: Math.round(p.y - d.h / 2) } : { x: 20, y: 20 });
      if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) out[n.id] = { x: n.ui.x, y: n.ui.y };
    }
    // Multiple control branches rejoin at a target's top input. Reserve a readable runway above
    // such a target so their junction is visibly ahead of the socket instead of being squeezed
    // against an immediate predecessor's output (the common `start → for header` + loop returns
    // case only has a 30px rank gap). Only automatic positions are adjusted; any pinned ui layout
    // wins. Shift the target and everything reachable downstream of it together, preserving all
    // relative gaps inside the loop/branch.
    const pinnedMainUi = f.nodes.some(n => main.has(n.id) && n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y));
    if (!pinnedMainUi) {
      const JOIN_RUNWAY = 60;
      const joinTargets = f.nodes.filter(n => main.has(n.id) && out[n.id] && f.edges.filter(e => e.to === n.id && (e.uiTarget || 'in') === 'in').length > 1)
        .sort((a, b) => out[a.id].y - out[b.id].y);
      for (const target of joinTargets) {
        const incoming = f.edges.filter(e => e.to === target.id && (e.uiTarget || 'in') === 'in');
        let lowestPredecessor = -Infinity;
        for (const e of incoming) {
          const p = out[e.from]; if (!p || !main.has(e.from)) continue;
          const bottom = p.y + dimsFor(f.nodes.find(n => n.id === e.from)!).h;
          if (bottom <= out[target.id].y + 0.01) lowestPredecessor = Math.max(lowestPredecessor, bottom);
        }
        if (!Number.isFinite(lowestPredecessor)) continue;
        const gap = out[target.id].y - lowestPredecessor;
        if (gap >= JOIN_RUNWAY - 0.01) continue;
        const shift = Math.ceil(JOIN_RUNWAY - gap), downstream = new Set<string>([target.id]), queue = [target.id];
        while (queue.length) {
          const id = queue.shift()!;
          for (const e of f.edges) if (e.from === id && main.has(e.to) && !downstream.has(e.to)) { downstream.add(e.to); queue.push(e.to); }
        }
        for (const id of downstream) if (out[id]) out[id] = { ...out[id], y: out[id].y + shift };
      }
    }
    // A synthesized judgment owned by IF/for stays beside that control node. Free logical nodes
    // are a separate data-flow network: they are laid out as their own layered DAG in a band below
    // the complete main control chain (see auxComponents below), including all numeric operands.
    const logicNodes = f.nodes.filter(n => n.kind === 'logic');
    const hasExplicitLogicUi = (lg: GNode) => !!lg.ui && Number.isFinite(lg.ui.x) && Number.isFinite(lg.ui.y);
    for (const lg of logicNodes) if (hasExplicitLogicUi(lg)) out[lg.id] = { x: lg.ui!.x, y: lg.ui!.y };
    for (const lg of logicNodes) {
      if (!lg.metaOwner || hasExplicitLogicUi(lg)) continue;
      const boolEdge = (f.dataEdges || []).find(e => e.from === lg.id && e.fromPort === 'bool');
      const sink = (boolEdge ? f.nodes.find(n => n.id === boolEdge.to) : undefined) || f.nodes.find(n => n.id === lg.metaOwner);
      if (!sink) continue;
      const sinkAt = sink.ui && Number.isFinite(sink.ui.x) && Number.isFinite(sink.ui.y) ? sink.ui : out[sink.id];
      if (!sinkAt) continue;
      const ld = dimsFor(lg);
      out[lg.id] = { x: Math.round(sinkAt.x - ld.w - 72), y: Math.round(sinkAt.y + (dimsFor(sink).h - ld.h) / 2) };
    }
    // Unowned logic that eventually drives an IF/for already on the main chain is an expanded
    // condition, not a detached component. Its control node must keep the exact position chosen
    // by the main-chain layout; the judgment/logic tree grows to its LEFT (as expanded IF
    // conditions do), never shifts for right/down and never becomes a separate band below main.
    const activeLogicSink = (n: GNode): GNode | undefined => {
      const seen = new Set<string>(); let cur: GNode | undefined = n;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.metaOwner) { const owner = f.nodes.find(x => x.id === cur!.metaOwner); return owner && main.has(owner.id) ? owner : undefined; }
        const e = (f.dataEdges || []).find(x => x.from === cur!.id && x.fromPort === 'bool');
        const next = e ? f.nodes.find(x => x.id === e.to) : undefined;
        if (!next) return undefined;
        if (next.kind === 'logic') { cur = next; continue; }
        return main.has(next.id) && (next.kind === 'if' || next.kind === 'for') ? next : undefined;
      }
      return undefined;
    };
    const anchoredAutoLogic = new Set(logicNodes.filter(n => !n.metaOwner && !hasExplicitLogicUi(n) && !!activeLogicSink(n)).map(n => n.id));
    const anchoredChildren = new Map<string, GNode[]>(), anchoredParent = new Map<string, string>();
    for (const lg of logicNodes) {
      const kids = (f.dataEdges || []).filter(e => e.to === lg.id && e.fromPort === 'bool' && anchoredAutoLogic.has(e.from))
        .map(e => f.nodes.find(n => n.id === e.from)).filter((n): n is GNode => !!n && anchoredAutoLogic.has(n.id))
        .sort((a, b) => ((f.dataEdges || []).find(e => e.from === a.id)?.toPort === 'rhs' ? 1 : 0) - ((f.dataEdges || []).find(e => e.from === b.id)?.toPort === 'rhs' ? 1 : 0));
      anchoredChildren.set(lg.id, kids);
      for (const kid of kids) anchoredParent.set(kid.id, lg.id);
    }
    const anchoredHeight = new Map<string, number>();
    const anchoredSubtreeHeight = (lg: GNode, stack: Set<string>): number => {
      const cached = anchoredHeight.get(lg.id); if (cached !== undefined) return cached;
      if (stack.has(lg.id)) return dimsFor(lg).h;
      stack.add(lg.id);
      const kids = anchoredChildren.get(lg.id) || [];
      const total = kids.reduce((sum, k, i) => sum + anchoredSubtreeHeight(k, stack) + (i ? 32 : 0), 0);
      stack.delete(lg.id);
      return Math.max(dimsFor(lg).h, total);
    };
    const placedAnchored = new Set<string>();
    const placeAnchoredChildren = (parent: GNode, trail: Set<string>) => {
      if (trail.has(parent.id) || !out[parent.id]) return;
      trail.add(parent.id);
      const kids = (anchoredChildren.get(parent.id) || []).filter(k => !placedAnchored.has(k.id));
      const total = kids.reduce((sum, k, i) => sum + anchoredSubtreeHeight(k, new Set<string>()) + (i ? 32 : 0), 0);
      let cursorY = out[parent.id].y + dimsFor(parent).h / 2 - total / 2;
      for (const kid of kids) {
        const bandH = anchoredSubtreeHeight(kid, new Set<string>()), kd = dimsFor(kid);
        out[kid.id] = { x: Math.round(out[parent.id].x - kd.w - 72), y: Math.round(cursorY + bandH / 2 - kd.h / 2) };
        placedAnchored.add(kid.id); placeAnchoredChildren(kid, trail); cursorY += bandH + 32;
      }
      trail.delete(parent.id);
    };
    // Roots attach immediately left of their main-chain IF/for; each fan-in subtree gets its own
    // non-overlapping vertical band. Descendants are then anchored recursively to their parent.
    for (const lg of logicNodes.filter(n => anchoredAutoLogic.has(n.id) && !anchoredParent.has(n.id))) {
      const sink = activeLogicSink(lg); if (!sink) continue;
      const sinkAt = sink.ui && Number.isFinite(sink.ui.x) && Number.isFinite(sink.ui.y) ? sink.ui : out[sink.id]; if (!sinkAt) continue;
      const ld = dimsFor(lg);
      out[lg.id] = { x: Math.round(sinkAt.x - ld.w - 72), y: Math.round(sinkAt.y + (dimsFor(sink).h - ld.h) / 2) };
      placedAnchored.add(lg.id); placeAnchoredChildren(lg, new Set<string>());
    }
    // Everything not drawn by the primary layout above forms secondary, below-main components:
    // (1) every blank-canvas fragment outside the start-connected component, whatever kinds it
    // contains (a free for/while is a root just like a disconnected value or logical triangle);
    // (2) unowned free boolean networks, even when their root feeds an active IF/for, together
    // with their automatic numeric operands. Explicitly positioned nodes stay where the user put
    // them and are not pulled into this automatic band.
    const hasUi = (n: GNode) => !!n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y);
    const auxNodes = new Set<string>();
    for (const n of f.nodes) {
      if (hasUi(n)) continue;
      // Inactive owned nodes belong to their free owner too (e.g. external-boolean projections
      // of a detached for: metaOwner=for on the judgment and its value sources). Only owned
      // logic whose owner is on the active main chain is handled by the left-anchored path above.
      if (!main.has(n.id)) auxNodes.add(n.id);
      else if (n.kind === 'logic' && !n.metaOwner && !anchoredAutoLogic.has(n.id)) auxNodes.add(n.id);
    }
    // A value/return source may itself be in main's undirected component through the free logic
    // chain it feeds. It is still part of that secondary network, so include data-only operands.
    for (const e of f.dataEdges || []) if (e.fromPort === 'value' && auxNodes.has(e.to)) {
      const src = f.nodes.find(n => n.id === e.from);
      if (src && dataOnly.has(src.id) && !hasUi(src)) auxNodes.add(src.id);
    }
    const auxAdj = new Map<string, Set<string>>();
    for (const id of auxNodes) auxAdj.set(id, new Set());
    for (const e of [...f.edges, ...(f.dataEdges || [])]) if (auxNodes.has(e.from) && auxNodes.has(e.to) && e.from !== e.to) { auxAdj.get(e.from)!.add(e.to); auxAdj.get(e.to)!.add(e.from); }
    const auxComponents: string[][] = [], auxSeen = new Set<string>();
    for (const seed of f.nodes.filter(n => auxNodes.has(n.id))) {
      if (auxSeen.has(seed.id)) continue;
      const comp: string[] = [], queue = [seed.id]; auxSeen.add(seed.id);
      while (queue.length) { const id = queue.shift()!; comp.push(id); for (const nb of auxAdj.get(id) || []) if (!auxSeen.has(nb)) { auxSeen.add(nb); queue.push(nb); } }
      auxComponents.push(comp);
    }
    // Secondary rows are ordered by actual code volume (sum of the C/pseudo-C text each node
    // contributes), largest first; equal volumes keep original node order. This is not node count
    // and not canvas position: `while (0)` carries more code than the white process `0;`.
    const codeWeightOf = (n: GNode): number => {
      let code = '';
      if (n.kind === 'for') code = `for (${n.init || ''}; ${n.cond || ''}; ${n.step || ''})`;
      else if (n.kind === 'dowhile') code = `do { ... } while (${n.cond || ''});`;
      else if (n.kind === 'while') code = `while (${n.cond || ''})`;
      else if (n.kind === 'if') code = `if (${n.cond || ''})`;
      else if (n.kind === 'logic') code = n.logicOp || '';
      else if (n.kind === 'return') code = `return ${n.expr || ''};`;
      else if (n.kind === 'break' || n.kind === 'continue') code = `${n.kind};`;
      else if (n.kind === 'assign') code = `${n.expr || ''} = ?;`;
      else if (['process', 'io', 'call'].includes(n.kind)) code = `${n.stmt || ''};`;
      else if (n.kind === 'value' || n.kind === 'variable') code = n.expr || '';
      else code = n.kind;
      return Math.max(1, code.trim().length);
    };
    const auxWeight = new Map(auxComponents.map(comp => [comp, comp.reduce((sum, id) => sum + codeWeightOf(f.nodes.find(n => n.id === id)!), 0)]));
    auxComponents.sort((a, b) => (auxWeight.get(b) || 0) - (auxWeight.get(a) || 0));
    // Numeric operands of synthesized/explicitly placed judgments sit at their two base inputs.
    const logicFed = new Set<string>();
    for (const lg of logicNodes) {
      if (!out[lg.id]) continue;
      for (const e of (f.dataEdges || []).filter(e => e.to === lg.id && e.fromPort === 'value')) {
        if (!dataOnly.has(e.from)) continue; /* the synthesized scanf step stays on the centred control spine */
        logicFed.add(e.from);
        const vn = f.nodes.find(n => n.id === e.from); if (!vn) continue;
        const vd = dimsFor(vn); const inputTop = e.toPort === 'rhs' ? 88 : 30;
        // Each value source is independently draggable. Unmoved operands continue to align with
        // their triangle input (including following the triangle when it is moved).
        out[vn.id] = vn.ui && Number.isFinite(vn.ui.x) && Number.isFinite(vn.ui.y)
          ? { x: vn.ui.x, y: vn.ui.y }
          : { x: Math.round(out[lg.id].x - vd.w - 36), y: Math.round(out[lg.id].y + inputTop - vd.h / 2) };
      }
    }
    // Constant/expression sources are data-only, not CFG vertices. Put each just left of the
    // target it feeds when both belong to the start-connected flow; unattached ones go to the grid.
    for (const n of f.nodes) {
      if (!dataOnly.has(n.id)) continue;
      if (n.kind === 'logic' || logicFed.has(n.id) || auxNodes.has(n.id)) continue;
      if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) { out[n.id] = { x: n.ui.x, y: n.ui.y }; continue; }
      if (!main.has(n.id)) continue;
      const vd = dimsFor(n), de = (f.dataEdges || []).find(e => e.from === n.id && e.fromPort === 'value');
      const target = de ? f.nodes.find(x => x.id === de.to) : undefined;
      const targetAt = target?.ui && Number.isFinite(target.ui.x) && Number.isFinite(target.ui.y) ? target.ui : (target ? out[target.id] : undefined);
      if (targetAt) out[n.id] = { x: Math.round(targetAt.x - vd.w - (hierarchical ? 36 : 78)), y: Math.round(targetAt.y + ((target ? dimsFor(target).h : vd.h) - vd.h) / 2) };
    }
    // Variable nodes are value sinks, not CFG vertices: place each just right of the call whose
    // returned value it receives. UI-dragged/free-placed variables keep their explicit ui position.
    for (const n of f.nodes) {
      if (n.kind !== 'variable') continue;
      if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) { out[n.id] = { x: n.ui.x, y: n.ui.y }; continue; }
      if (!main.has(n.id)) continue;
      const de = (f.dataEdges || []).find(e => e.to === n.id && e.fromPort === 'value');
      const src = de ? f.nodes.find(x => x.id === de.from) : undefined;
      if (src && out[src.id]) { const sd = dimsFor(src), vd = dimsFor(n); out[n.id] = { x: out[src.id].x + sd.w + 60, y: Math.round(out[src.id].y + (sd.h - vd.h) / 2) }; }
    }
    // Every secondary component is its own layered flow BELOW the complete primary layout.
    // Its root (the sink: a free for, an isolated while, a stray value 0, …) is centered on the
    // main spine. Upstream condition logic expands to the LEFT of that fixed root exactly like an
    // expanded IF condition, so adding/merging logic layers never pushes the free for rightward.
    if (auxComponents.length) {
      const mainPlaced = f.nodes.filter(n => out[n.id] && !auxNodes.has(n.id));
      if (mainPlaced.length) {
        const spineNode = start && out[start.id] ? start : mainPlaced.find(n => main.has(n.id) && !dataOnly.has(n.id));
        const mainCenter = spineNode && out[spineNode.id] ? out[spineNode.id]!.x + dimsFor(spineNode).w / 2 : (Math.min(...mainPlaced.map(n => out[n.id]!.x)) + Math.max(...mainPlaced.map(n => out[n.id]!.x + dimsFor(n).w))) / 2;
        let bandTop = Math.ceil(Math.max(...mainPlaced.map(n => out[n.id]!.y + dimsFor(n).h))) + 32;
        for (const comp of auxComponents) {
          const compIds = new Set(comp), internalEdges = [...f.edges, ...(f.dataEdges || [])].filter(e => e.from !== e.to && compIds.has(e.from) && compIds.has(e.to));
          const aux = new dagre.graphlib.Graph();
          aux.setGraph({ rankdir: 'LR', nodesep: 34, ranksep: 76, edgesep: 20, marginx: 0, marginy: 0, ranker: 'tight-tree' });
          aux.setDefaultEdgeLabel(() => ({}));
          for (const id of comp) { const n = f.nodes.find(x => x.id === id)!; const d = dimsFor(n); aux.setNode(id, { width: d.w, height: d.h }); }
          for (const e of internalEdges) aux.setEdge(e.from, e.to);
          dagre.layout(aux);
          const raw = comp.map(id => { const n = f.nodes.find(x => x.id === id)!, p = aux.node(id), d = dimsFor(n); return { id, x: p.x - d.w / 2, y: p.y - d.h / 2, w: d.w, h: d.h }; });
          const minX = Math.min(...raw.map(r => r.x)), minY = Math.min(...raw.map(r => r.y)), maxY = Math.max(...raw.map(r => r.y + r.h));
          const sinks = comp.filter(id => !internalEdges.some(e => e.from === id));
          const rootId = sinks.find(id => { const n = f.nodes.find(x => x.id === id)!; return !dataOnly.has(id) && n.kind !== 'variable'; }) || sinks[0] || comp.find(id => { const n = f.nodes.find(x => x.id === id)!; return !dataOnly.has(id) && n.kind !== 'variable'; }) || comp[0];
          const root = raw.find(r => r.id === rootId)!;
          const rootCenterRel = root.x + root.w / 2 - minX;
          const compLeft = mainCenter - rootCenterRel;
          for (const r of raw) out[r.id] = { x: Math.round(compLeft + r.x - minX), y: Math.round(bandTop + r.y - minY) };
          bandTop += Math.ceil(maxY - minY) + 56;
        }
      }
    }
    // Unattached / disconnected fragments: pack them into a real measured grid below every placed
    // node. Width-aware row wrapping (including long process statements) guarantees positive gaps,
    // while a fresh bottom band means they can never cover the connected flowchart above.
    const placed = f.nodes.filter(n => out[n.id]);
    let gridY = 48;
    if (placed.length) gridY = Math.ceil(Math.max(...placed.map(n => out[n.id]!.y + dimsFor(n).h))) + 76;
    let cursorX = 48, rowH = 0;
    const GRID_LEFT = 48, GRID_RIGHT = 1120, GRID_X_GAP = 56, GRID_Y_GAP = 48;
    for (const n of f.nodes) {
      if (out[n.id]) continue;
      const d = dimsFor(n);
      if (cursorX > GRID_LEFT && cursorX + d.w > GRID_RIGHT) { cursorX = GRID_LEFT; gridY += rowH + GRID_Y_GAP; rowH = 0; }
      out[n.id] = { x: Math.round(cursorX), y: Math.round(gridY) };
      cursorX += d.w + GRID_X_GAP; rowH = Math.max(rowH, d.h);
    }
    return out;
  } catch {
    const out: Record<string, { x: number; y: number }> = {};
    let cursorX = 80, cursorY = 40, rowH = 0;
    for (const n of f.nodes) {
      if (n.ui && Number.isFinite(n.ui.x) && Number.isFinite(n.ui.y)) { out[n.id] = n.ui; continue; }
      const d = dimsFor(n);
      if (cursorX > 80 && cursorX + d.w > 1120) { cursorX = 80; cursorY += rowH + 48; rowH = 0; }
      out[n.id] = { x: cursorX, y: cursorY }; cursorX += d.w + 56; rowH = Math.max(rowH, d.h);
    }
    return out;
  }
}

function defaultDeclaration(fn: GFunc): string {
  const words = new Set(((fn.decls || []).join(' ') + ' ' + (fn.params || []).join(' ')).match(/[A-Za-z_][A-Za-z0-9_]*/g) || []);
  for (const name of ['x', 'y', 'z', 'value', 'count', 'sum']) if (!words.has(name)) return `int ${name};`;
  let i = (fn.decls || []).length + 1; while (words.has(`value${i}`)) i++;
  return `int value${i};`;
}
/** Struct tags referenced by a member type, including pointer/array members and struct typedef aliases. */
function referencedStructs(type: string, tags: Set<string>, aliases: Map<string, string>): string[] {
  const refs = new Set<string>();
  for (const m of (type || '').matchAll(/\bstruct\s+([A-Za-z_][A-Za-z0-9_]*)/g)) if (tags.has(m[1]!)) refs.add(m[1]!);
  for (const [alias, tag] of aliases) if (new RegExp(`\\b${alias}\\b`).test(type || '') && tags.has(tag)) refs.add(tag);
  return [...refs];
}
/** Arrange container structs before the structs they contain (outer -> inner), stable on original order. */
function orderStructs<T extends { tag: string; members: Array<{ name: string; type: string }> }>(structs: T[], typedefs: string[]): T[] {
  const tags = new Set(structs.map(s => s.tag)), aliases = new Map<string, string>();
  for (const raw of typedefs) { const m = raw.match(/\btypedef\s+struct\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/); if (m) aliases.set(m[2]!, m[1]!); }
  const deps = structs.map(s => [...new Set((s.members || []).flatMap(m => referencedStructs(m.type, tags, aliases)))].filter(t => t !== s.tag));
  const indeg = new Map(structs.map(s => [s.tag, 0])); deps.forEach(list => list.forEach(t => indeg.set(t, (indeg.get(t) || 0) + 1)));
  const done = new Set<string>(), out: T[] = [];
  while (out.length < structs.length) {
    const next = structs.find(s => !done.has(s.tag) && (indeg.get(s.tag) || 0) === 0) || structs.find(s => !done.has(s.tag));
    if (!next) break; done.add(next.tag); out.push(next); deps[structs.indexOf(next)]!.forEach(t => indeg.set(t, (indeg.get(t) || 0) - 1));
  }
  return out;
}
/** Layered stack layout: roots on the left, referenced structs in later columns. Structs at the
 * same dependency depth are stacked vertically (so siblings never consume horizontal width). */
function structCardWidth(s: { tag: string; members: Array<{ name: string; type: string }> }): number {
  const rows = (s.members || []).map(m => (m.type || '').length * 6.5 + (m.name || '').length * 7.6 + 52);
  return Math.max(204, Math.ceil(Math.max(s.tag.length * 7.8 + 100, ...rows, 0)));
}
function layoutStructs<T extends { tag: string; members: Array<{ name: string; type: string }> }>(structs: T[], typedefs: string[]): { ordered: T[]; pos: Map<string, { level: number; row: number; y: number; x: number; width: number; height: number }>; totalH: number; totalW: number } {
  const ordered = orderStructs(structs, typedefs), tags = new Set(ordered.map(s => s.tag)), aliases = new Map<string, string>();
  for (const raw of typedefs) { const m = raw.match(/\btypedef\s+struct\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/); if (m) aliases.set(m[2]!, m[1]!); }
  const deps = new Map(ordered.map(s => [s.tag, [...new Set((s.members || []).flatMap(m => referencedStructs(m.type, tags, aliases)))].filter(t => t !== s.tag)]));
  // Longest-path depth: every dependency is placed strictly to the right of ALL structs that
  // reference it. Self references are excluded; for a cycle back-edge only the forward part raises
  // a level so already ordered nodes stay stable.
  const level = new Map<string, number>(ordered.map(s => [s.tag, 0])), orderIndex = new Map(ordered.map((s, i) => [s.tag, i]));
  for (const s of ordered) for (const d of deps.get(s.tag) || []) if ((orderIndex.get(d) ?? -1) > (orderIndex.get(s.tag) ?? 0)) level.set(d, Math.max(level.get(d) || 0, (level.get(s.tag) || 0) + 1));
  const counts = new Map<number, number>(), heights = new Map<number, number>(), widths = new Map<number, number>(), pos = new Map<string, { level: number; row: number; y: number; x: number; width: number; height: number }>();
  for (const s of ordered) {
    const lv = level.get(s.tag) || 0, row = counts.get(lv) || 0, width = structCardWidth(s), height = structCardHeight((s.members || []).length);
    pos.set(s.tag, { level: lv, row, y: heights.get(lv) || 0, x: 0, width, height }); counts.set(lv, row + 1);
    heights.set(lv, (heights.get(lv) || 0) + height + 24); widths.set(lv, Math.max(widths.get(lv) || 0, width));
  }
  const columnGap = 50;
  let x = 0; for (let lv = 0; lv <= Math.max(0, ...counts.keys()); lv++) { for (const s of ordered) { const p = pos.get(s.tag)!; if (p.level === lv) p.x = x; } x += (widths.get(lv) || 0) + columnGap; }
  return { ordered, pos, totalH: Math.max(0, ...heights.values()), totalW: Math.max(0, x - columnGap) };
}
type DeclDraftRow = { id: number; type: string; name: string; init: string };
type DeclListDraft = { rows: DeclDraftRow[]; error: string };
let nextDeclDraftId = 1;
type StructMemberDraftRow = { id: number; type: string; name: string };
type StructDraft = { tag: string; rows: StructMemberDraftRow[]; error: string };
let nextStructMemberDraftId = 1;
function nextStructMemberDraftRow(rows: StructMemberDraftRow[]): StructMemberDraftRow {
  const used = new Set(rows.map(r => r.name.trim().replace(/\[[\s\S]*$/, '')));
  const name = ['x', 'y', 'z', 'value', 'count', 'next'].find(n => !used.has(n)) || `member${rows.length + 1}`;
  return { id: nextStructMemberDraftId++, type: 'int', name };
}
function newStructDraft(): StructDraft {
  const first = nextStructMemberDraftRow([]), second = nextStructMemberDraftRow([first]);
  return { tag: '', rows: [first, second], error: '' };
}
function structDraftDeclaration(type: string, name: string): string {
  return buildDeclaration(type.trim() || 'int', name.trim() || 'member', '').replace(/;\s*$/, '');
}
function parseDeclDraft(decl: string): Omit<DeclDraftRow, 'id'> {
  let s = String(decl || '').trim().replace(/;\s*$/, ''); let init = '';
  const eq = s.indexOf('='); if (eq >= 0) { init = s.slice(eq + 1).trim(); s = s.slice(0, eq).trim(); }
  const m = s.match(/^(.*?)([A-Za-z_][A-Za-z0-9_]*)((?:\s*\[[^\]]*\])*)\s*$/);
  if (!m) return { type: 'int', name: s, init };
  const type = m[1].trim().replace(/\s*\*/g, ' *').trim() || 'int';
  return { type, name: m[2] + (m[3] || '').replace(/\s+/g, ''), init };
}
function nextDeclDraftRow(fn: GFunc, rows: DeclDraftRow[]): DeclDraftRow {
  const words = new Set(([...(fn.decls || []), ...(fn.params || []), ...rows.map(r => r.name)].join(' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) || []));
  let name = ['x', 'y', 'z', 'value', 'count', 'sum'].find(n => !words.has(n));
  if (!name) { let i = rows.length + 1; while (words.has(`value${i}`)) i++; name = `value${i}`; }
  return { id: nextDeclDraftId++, type: 'int', name, init: '' };
}
function buildDeclaration(type: string, name: string, init: string): string {
  const t = type.trim(), n = name.trim(), v = init.trim().replace(/^=\s*/, '');
  const base = t.endsWith('*') ? `${t}${n}` : `${t} ${n}`;
  return `${base}${v ? ` = ${v}` : ''};`;
}
/** Fixed context menus start slightly past the pointer toward the upper-left, so the pointer sits
 *  just inside the menu padding rather than on its top-left border. The menu is then clamped so
 *  actions such as “转为循环 while” / “删除” still stay in view. */
function clampedMenu(x: number, y: number, height = 290, width = 230) {
  const vw = typeof window === 'undefined' ? 1600 : window.innerWidth; const vh = typeof window === 'undefined' ? 1000 : window.innerHeight;
  const gap = 8;
  const left = x - gap, top = y - gap;
  return { x: Math.max(8, Math.min(left, vw - width - 8)), y: Math.max(8, Math.min(top, vh - height - 8)) };
}
const PANE_ROOT_WIDTH = 238, PANE_ROOT_HEIGHT = 184, PANE_ROOT_POINTER_GAP = 8;
function placePaneRootMenu(x: number, y: number) {
  const vw = window.innerWidth, vh = window.innerHeight;
  // The top-left corner passes the pointer toward the upper-left by 8px: the cursor is inside the
  // menu padding, not on its border. Clamp just enough to keep the whole root on-screen.
  const left = x - PANE_ROOT_POINTER_GAP, top = y - PANE_ROOT_POINTER_GAP;
  return {
    left: Math.max(8, Math.min(left, vw - PANE_ROOT_WIDTH - 8)),
    top: Math.max(8, Math.min(top, vh - PANE_ROOT_HEIGHT - 8)),
  };
}
function createSubmenuTop(rootTop: number) {
  // Anchor to the actually hovered second root row ("新增变量/函数/结构体"), measured from the
  // rendered/clamped root menu top — never the raw right-click coordinate. The second-level
  // actions therefore keep following that row even when the root was clamped up near the bottom.
  return Math.max(8, rootTop + 36);
}

const EDIT_FIELDS: Record<string, Array<{ key: keyof GNode; label: string; placeholder?: string }>> = {
  process: [{ key: 'stmt', label: '语句（C 表达式，不含末尾分号）', placeholder: '例如 sum += a[i]' }],
  io: [{ key: 'stmt', label: 'I/O 语句', placeholder: '例如 printf("%d\\n", x)' }],
  call: [{ key: 'stmt', label: '函数调用语句', placeholder: '例如 foo(x)' }],
  if: [{ key: 'cond', label: '布尔条件 cond（◇ 条件端口，内联）', placeholder: '例如 x > 0' }],
  while: [{ key: 'cond', label: '继续条件 cond', placeholder: '例如 i < n（提前退出请在循环体中写 if (...) break;）' }],
  dowhile: [{ key: 'cond', label: '继续条件 cond', placeholder: '例如 i < n（提前退出请在循环体中写 if (...) break;）' }],
  for: [{ key: 'init', label: '初始化 init', placeholder: '例如 i = 0' }, { key: 'cond', label: '继续条件 cond（留空 = 恒真）', placeholder: '例如 i < n' }, { key: 'step', label: '步进 step（已内联在 for 节点中）', placeholder: '例如 i++' }],
  return: [{ key: 'expr', label: '返回值表达式（留空 = return;）', placeholder: '例如 0' }],
  variable: [{ key: 'expr', label: '赋值目标变量名（必须已声明）', placeholder: '例如 ch' }],
  value: [{ key: 'expr', label: '常量值 / 表达式（C 右值，不带分号）', placeholder: '例如 3、2.5、\'A\' 或 x + 1' }],
  logic: [{ key: 'logicOp', label: '运算符', placeholder: '判断节点：< <= = >= >；逻辑节点：&& || !' }],
};
interface EditingCallArgs { callee: string; params: FunctionParam[]; values: string[]; }
interface EditingFormatArgs { callee: string; format: string; fixed: FormatArgRow[]; rows: FormatArgRow[]; parts?: PrintfTemplatePart[]; }
let nextFormatRowId = 1;

function FlowCanvasInner(props: Props) {
  const { graph, editable, snapshot, libs, onGraphChange, onToast } = props;
  const tabs = useMemo(() => [...(graph.functions || []).map(f => ({ f, lib: false })), ...((graph.libraryFunctions || []) as GFunc[]).map(f => ({ f, lib: true }))], [graph]);
  const activeTab = tabs.find(t => t.f.name === props.activeFunction) || tabs.find(t => t.f.name === 'main') || tabs[0];
  const func = activeTab?.f;
  const viewFunc = useMemo(() => func ? displayFunction(func) : undefined, [func]);
  /** Every graph edit commits live external wiring back into IF.cond before generating C. Internal
   * edits keep their cond; hidden standby metadata (displayMode=internal) is never consulted. */
  const commitGraph = async (candidate: Graph): Promise<boolean> => {
    for (const f of [...(candidate.functions || []), ...(candidate.libraryFunctions || [])]) {
      for (const n of f.nodes || []) if ((n.kind === 'if' || n.kind === 'for') && ifHasExternalBool(f, n.id)) {
        const live = conditionFromExternalLogic(f, n.id); if (live) n.cond = live;
      }
    }
    return props.onGraphChange(candidate);
  };
  const isEditable = editable && !activeTab.lib;
  // Layout is derived synchronously from the graph signature; live drags override it for this exact signature.
  // This guarantees React Flow's initial fitView measures final positions (no first-paint race).
  const [livePositions, setLivePositions] = useState<{ sig: string; map: Record<string, { x: number; y: number }> }>({ sig: '', map: {} });
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null);
  const [edgeMenu, setEdgeMenu] = useState<{ x: number; y: number; edge: { from: string; fromPort: string; to: string; toPort?: string }; data?: boolean; dataKind?: 'bool' | 'numeric' } | null>(null);
  const [declMenu, setDeclMenu] = useState<{ x: number; y: number; index: number | null } | null>(null);
  const [declEdit, setDeclEdit] = useState<DeclListDraft | null>(null);
  const [fnDeclare, setFnDeclare] = useState<{ ret: string; name: string; params: ParamRow[]; error: string } | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [palette, setPalette] = useState<{ x: number; y: number; edge: { from: string; fromPort: string; to: string } | null; pos?: { x: number; y: number } } | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number; sub: 'add' | 'create' | null } | null>(null);
  const [wireDrag, setWireDrag] = useState<ActiveWireDrag>(null);
  const wireDragRef = useRef<ActiveWireDrag>(null);
  const wireConnectedRef = useRef(false);
  const wirePointerRef = useRef({ x: -1, y: -1 });
  const [wirePointerFlow, setWirePointerFlow] = useState<{ x: number; y: number } | null>(null);
  const [wireMergeTarget, setWireMergeTarget] = useState<string | null>(null);
  const wireMergeTargetRef = useRef<string | null>(null);
  function canDropControlOnMerge(drag: ActiveWireDrag, hit?: ControlMergeHit): boolean {
    if (!drag || drag.isValue || drag.isBool) return false;
    const typed = drag.handleType === 'target' ? drag.detached?.kind === 'control' : drag.handleType === 'source' && ['out', 'true', 'false', 'body', 'exit', 'in'].includes(drag.handleId);
    if (!typed || !hit) return typed;
    // A self-loop is never a valid merge drop; do not light the ring for it.
    return drag.handleType === 'target' ? drag.detached?.from !== hit.nodeId : drag.nodeId !== hit.nodeId;
  }
  useEffect(() => {
    if (!wireDrag) return;
    // Preview belongs visually under every node/circular socket while dragging. Raising the node
    // layer above ReactFlow's default z-index:1001 connection-line SVG lets each real port cover
    // the line (and arrowhead), matching the layered look of settled FlowC wires.
    document.body.classList.add('wire-dragging');
    return () => document.body.classList.remove('wire-dragging');
  }, [!!wireDrag]);
  useEffect(() => {
    if (!wireDrag) return;
    const track = (e: PointerEvent) => {
      wirePointerRef.current = { x: e.clientX, y: e.clientY };
      setWirePointerFlow(rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
      const candidate = canDropControlOnMerge(wireDragRef.current) ? controlMergeJunctionAtClient(e.clientX, e.clientY) : null;
      const hit = candidate && canDropControlOnMerge(wireDragRef.current, candidate) ? candidate : null;
      const next = hit?.edgeId || null;
      if (next !== wireMergeTargetRef.current) { wireMergeTargetRef.current = next; setWireMergeTarget(next); }
    };
    if (wirePointerRef.current.x >= 0) setWirePointerFlow(rf.screenToFlowPosition(wirePointerRef.current));
    // During any wire drag (new forward line or carried unplugged end), other sockets stay visually
    // inert: no hover growth or magnetic glow. Only an exact release on a socket may connect.
    document.body.classList.add('wire-endpoint-carried');
    window.addEventListener('pointermove', track, true);
    return () => { document.body.classList.remove('wire-endpoint-carried'); window.removeEventListener('pointermove', track, true); wireMergeTargetRef.current = null; setWireMergeTarget(null); setWirePointerFlow(null); };
  }, [!!wireDrag]);
  const createViewRef = useRef<HTMLDivElement>(null);
  const createCardRef = useRef<HTMLDivElement>(null);
  const createRowTopsRef = useRef<number[]>([]);
  const [createGeom, setCreateGeom] = useState({ topSpacer: 0, bottomSpacer: 0 });
  const [structEdit, setStructEdit] = useState<StructDraft | null>(null);
  const [editing, setEditing] = useState<{ nodeId: string; kind: string; fields: Array<{ key: keyof GNode; label: string; placeholder?: string }>; values: Record<string, string>; logicKind?: 'logical' | 'judgment'; ioName?: string; callArgs?: EditingCallArgs; formatArgs?: EditingFormatArgs; assignTargets?: Array<{ name: string; type: string }> } | null>(null);
  const [editError, setEditError] = useState('');
  const [saving, setSaving] = useState(false);
  // Right-click menus are transient: once the pointer leaves every visible menu surface and the
  // corridors between adjacent cards, dismiss the whole stack. The gap pixels themselves belong
  // to the open stack (resting there must not dismiss it); stopping outside still dismisses all.
  const rightMenuOpen = Boolean(paneMenu || palette || ctxMenu || edgeMenu || declMenu);
  useEffect(() => {
    if (!rightMenuOpen) return;
    let timer = 0;
    const closeAll = () => { setPaneMenu(null); setPalette(null); setCtxMenu(null); setEdgeMenu(null); setDeclMenu(null); };
    const inMenuCorridor = (x: number, y: number) => {
      const seen = new Set<Element>();
      const rects: DOMRect[] = [];
      for (const el of Array.from(document.querySelectorAll('.pane-root-menu, .node-palette, .context-menu, .palette-menu-list, .palette-submenu, .palette-results'))) {
        if (seen.has(el)) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) rects.push(r);
      }
      // A gap corridor is the rectangle between two adjacent cards across the overlap of their
      // other axis. This is intentionally not their whole bounding box: regions beyond the cards
      // remain outside and dismiss normally.
      for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        const overlapTop = Math.max(a.top, b.top), overlapBottom = Math.min(a.bottom, b.bottom);
        if (y >= overlapTop - 1 && y <= overlapBottom + 1) {
          if (a.right <= b.left + 1 && x >= a.right - 1 && x <= b.left + 1) return true;
          if (b.right <= a.left + 1 && x >= b.right - 1 && x <= a.left + 1) return true;
        }
        const overlapLeft = Math.max(a.left, b.left), overlapRight = Math.min(a.right, b.right);
        if (x >= overlapLeft - 1 && x <= overlapRight + 1) {
          if (a.bottom <= b.top + 1 && y >= a.bottom - 1 && y <= b.top + 1) return true;
          if (b.bottom <= a.top + 1 && y >= b.bottom - 1 && y <= a.top + 1) return true;
        }
      }
      return false;
    };
    const onMove = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('.pane-root-menu, .node-palette, .pane-create-shell, .context-menu') || inMenuCorridor(e.clientX, e.clientY)) {
        if (timer) { window.clearTimeout(timer); timer = 0; }
        return;
      }
      if (!timer) timer = window.setTimeout(() => { timer = 0; closeAll(); }, 140);
    };
    document.addEventListener('mousemove', onMove, true);
    return () => { if (timer) window.clearTimeout(timer); document.removeEventListener('mousemove', onMove, true); };
  }, [rightMenuOpen]);
  const rf = useReactFlow();

  const idSignature = func ? func.nodes.map(n => n.id).join(',') : '';
  const edgeSignature = func ? func.edges.map(e => `${e.from}.${e.fromPort}>${e.to}`).join(';') + '|' + (func.dataEdges || []).map(e => `${e.from}.${e.fromPort}>${e.to}.${e.toPort}`).join(';') : '';
  const layoutKey = func ? `${func.name}|${idSignature}|${func.nodes.map(n => `${n.id}:${n.ui?.x ?? ''},${n.ui?.y ?? ''}`).join(';')}|${edgeSignature}` : '';
  const declSignature = func ? (func.decls || []).map((d, i) => `${i}:${d}`).join('\u0001') : '';
  const displaySignature = func ? (func.nodes || []).filter(n => n.kind === 'if').map(n => `${n.id}:${n.displayMode || ''}`).join(',') : '';
  const computedPositions = useMemo(() => (viewFunc ? layoutFunction(viewFunc) : {}), [layoutKey, displaySignature]);
  const currentPositions = livePositions.sig === layoutKey ? livePositions.map : computedPositions;
  // Wire-only edits (disconnect / reconnect / delete / rewire) must never trigger a fresh auto
  // layout. Pin every on-screen position into the candidate graph so it stays visually put even
  // though the edge signature changed; explicit 「整理节点」 still clears these pins to re-layout.
  const pinCurrentPositions = (candidate: Graph) => {
    if (!func) return;
    const f = findFunc(candidate, func.name); if (!f) return;
    for (const n of f.nodes) { const p = currentPositions[n.id]; if (p) n.ui = { x: p.x, y: p.y }; }
  };
  // Socket geometry is fixed on every node. Real control edges only decide each socket's
  // definition: a used outlet becomes a semantic output and any incoming edge marks the permanent
  // top-center socket as a control input. Multiple incoming wires (including loop returns) all go
  // back to that same input; no new/moved interface is created.
  const controlConnections = useMemo(() => {
    const outputsByNode = new Map<string, string[]>(), inputsByNode = new Map<string, Set<string>>();
    if (func) for (const e of func.edges) {
      outputsByNode.set(e.from, [...(outputsByNode.get(e.from) || []), e.uiFrom || e.fromPort]);
      const sockets = inputsByNode.get(e.to) || new Set<string>(); sockets.add(e.uiTarget || 'in'); inputsByNode.set(e.to, sockets);
    }
    for (const [id, outs] of outputsByNode) outputsByNode.set(id, [...new Set(outs)]);
    return { outputsByNode, inputsByNode };
  }, [func]);
  // Upward control returns stay on their fixed top-center input, but are routed as a clean rounded
  // bracket around the outside of the loop body instead of getSmoothStepPath's default mid-lane
  // (which can cut straight through a nested loop's diamond/assignment columns).
  const controlBackRoutes = useMemo(() => {
    const routes = new Map<number, Array<{ x: number; y: number }>>();
    if (!func) return routes;
    const byId = new Map(func.nodes.map(n => [n.id, n])), isLoopKind = (k: string) => k === 'for' || k === 'while' || k === 'dowhile';
    type Group = { targetId: string; ids: Set<string>; minX: number; maxX: number; maxY: number; lane: number };
    const groups = new Map<string, Group>();
    type Up = { i: number; sourceId: string; targetId: string; sx: number; sy: number; tx: number; ty: number };
    const upward: Up[] = [];
    for (let i = 0; i < func.edges.length; i++) {
      const e = func.edges[i]!, src = byId.get(e.from), dst = byId.get(e.to);
      if (!src || !dst || !isLoopKind(dst.kind) || !['out', 'false', 'exit'].includes(e.uiFrom || e.fromPort) || e.uiFrom === 'in' || (e.uiTarget || 'in') !== 'in') continue;
      const sp = currentPositions[src.id], tp = currentPositions[dst.id]; if (!sp || !tp) continue;
      const sd = dimsFor(src), td = dimsFor(dst), sx = sp.x + sd.w / 2, sy = sp.y + sd.h, tx = tp.x + td.w / 2, ty = tp.y;
      if (sy <= ty + 8) continue; // ordinary downward flow keeps its existing smooth cubic
      upward.push({ i, sourceId: src.id, targetId: dst.id, sx, sy, tx, ty });
      if (!groups.has(dst.id)) {
        const ids = new Set<string>([dst.id]), q: string[] = [];
        for (const bodyEdge of func.edges) if (bodyEdge.from === dst.id && bodyEdge.fromPort === 'body') q.push(bodyEdge.to);
        while (q.length) {
          const id = q.shift()!; if (ids.has(id)) continue;
          const node = byId.get(id); if (!node || !currentPositions[id]) continue;
          ids.add(id);
          for (const e2 of func.edges) if (e2.from === id) q.push(e2.to);
        }
        for (const n of func.nodes) if (!ids.has(n.id) && currentPositions[n.id] && (func.dataEdges || []).some(de => (de.from === n.id && ids.has(de.to)) || (de.to === n.id && ids.has(de.from)))) ids.add(n.id);
        let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const id of ids) { const p = currentPositions[id], d = dimsFor(byId.get(id)!); if (!p) continue; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x + d.w); maxY = Math.max(maxY, p.y + d.h); }
        if (Number.isFinite(minX)) groups.set(dst.id, { targetId: dst.id, ids, minX, maxX, maxY, lane: maxX + 32 });
      }
    }
    // Outer loops get the outer lane; nested inner loops sit closer to their own body.
    const ordered = [...groups.values()].sort((a, b) => (currentPositions[a.targetId]?.x || 0) - (currentPositions[b.targetId]?.x || 0));
    ordered.forEach((g, idx) => { g.lane = g.maxX + 32 + (ordered.length - 1 - idx) * 18; });
    for (const up of upward) {
      const g = groups.get(up.targetId); if (!g) continue;
      const rects = [...g.ids].map(id => ({ id, ...currentPositions[id], ...dimsFor(byId.get(id)!) })).filter(r => r.id !== up.sourceId && r.id !== up.targetId && Number.isFinite(r.x));
      const bottomY = g.maxY + 28, topY = up.ty - 20, endY = up.ty - 8.8;
      const hitV = (x: number, y1: number, y2: number) => rects.some(r => x > r.x - 4 && x < r.x + r.w + 4 && y2 > r.y - 4 && y1 < r.y + r.h + 4);
      const hitH = (x1: number, x2: number, y: number) => rects.some(r => y > r.y - 4 && y < r.y + r.h + 4 && Math.max(x1, x2) > r.x - 4 && Math.min(x1, x2) < r.x + r.w + 4);
      let route: Array<{ x: number; y: number }> | null = null;
      if (hitV(up.sx, up.sy, bottomY)) {
        for (let y = Math.ceil(up.sy + 16); y <= bottomY; y += 2) {
          if (hitV(up.sx, up.sy, y)) continue;
          if (!hitH(up.sx, g.lane, y)) { route = [{ x: up.sx, y }, { x: g.lane, y }, { x: g.lane, y: topY }, { x: up.tx, y: topY }, { x: up.tx, y: endY }]; break; }
        }
      } else route = [{ x: up.sx, y: bottomY }, { x: g.lane, y: bottomY }, { x: g.lane, y: topY }, { x: up.tx, y: topY }, { x: up.tx, y: endY }];
      if (route) routes.set(up.i, route);
    }
    return routes;
  }, [func, currentPositions]);
  useEffect(() => {
    setCtxMenu(null); setEdgeMenu(null); setDeclMenu(null); setDeclEdit(null); setEditing(null); setSelectedNodeId(null); setSelectedEdgeId(null); setPalette(null); setPaneMenu(null); setStructEdit(null); setLivePositions({ sig: '', map: {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey]);

  const graphWithPreproc = useMemo(() => {
    const g = graph; if (g.preproc) return g;
    return { ...g, preproc: { includes: [], defines: [] } };
  }, [graph]);
  const structLayout = useMemo(() => layoutStructs(graph.structs || [], graph.typedefs || []), [graph.structs, graph.typedefs]);
  const orderedStructs = structLayout.ordered;

  // Wire-drag affordance: only sockets that the same validation as onConnect will accept light
  // up. This is computed from the dragged wire's TYPE and the static graph, not from pointer
  // proximity, so every eligible node is visible at once and incompatible nodes stay unadorned.
  const dropTargetsByNode = useMemo(() => {
    const out = new Map<string, string[]>();
    if (!func || !wireDrag || (!wireDrag.detached && wireDrag.handleType !== 'source')) return out;
    const sourceId = wireDrag.detached?.from || wireDrag.nodeId;
    const sourceNode = func.nodes.find(n => n.id === sourceId);
    for (const n of func.nodes) {
      // The anchored source is the origin of this wire, never a drop destination (even when a
      // self-loop would technically pass onConnect). A detached target may still be its own node.
      if (n.id === sourceId) continue;
      let handles: string[] | undefined;
      if (wireDrag.isValue) {
        if (n.kind === 'assign') handles = ['value'];
        else if (n.kind === 'variable') {
          // The same restriction as forward onConnect: a literal/expression value source cannot
          // feed a variable node directly. A carried numeric endpoint keeps the normal rules.
          if (wireDrag.detached || sourceNode?.kind !== 'value') handles = ['value'];
        } else if (n.kind === 'logic' && logicFamilyOf(n) === 'judgment') handles = ['lhs', 'rhs'];
      } else if (wireDrag.isBool) {
        if ((n.kind === 'if' || n.kind === 'for') && (!sourceNode?.metaOwner || sourceNode.metaOwner === n.id)) handles = ['bool'];
        else if (n.kind === 'logic' && logicFamilyOf(n) === 'logical' && !sourceNode?.metaOwner) handles = n.logicOp === '!' ? ['lhs'] : ['lhs', 'rhs'];
      } else if (!['start', 'variable', 'value', 'logic'].includes(n.kind)) {
        // A control arrow may dock on the permanent top input. Reversible pass-through nodes also
        // expose their bottom outlet-position as a valid reverse-input candidate.
        handles = REVERSIBLE_CONTROL_KINDS.has(n.kind) ? ['in', 'out'] : ['in'];
      }
      if (handles?.length) out.set(n.id, handles);
    }
    return out;
  }, [func, wireDrag]);

  const rfNodes = useMemo<Node<any>[]>(() => {
    if (!func) return [];
    const view = viewFunc!;
    const cur = currentPositions;
    const layoutDraggable = editable || Boolean(props.onUiPositions);
  const varTypes = new Map(collectVariableBindings(func, graph).map(v => [v.name, v.type]));
    const dataOnlyIds = new Set<string>();
    for (const n of view.nodes) {
      if (n.kind === 'value') dataOnlyIds.add(n.id);
      else if (['call', 'io', 'process'].includes(n.kind) && !func.edges.some(e => e.from === n.id || e.to === n.id) && (func.dataEdges || []).some(e => e.from === n.id && func.nodes.find(x => x.id === e.to)?.kind === 'assign')) dataOnlyIds.add(n.id);
    }
    const actual = view.nodes.map(n => {
      const status = snapshot?.error?.nodeId === n.id ? 'error' : (snapshot?.nodeId === n.id ? 'current' : 'normal');
      return {
        id: n.id, type: 'flowNode', position: cur[n.id] || { x: 0, y: 0 }, draggable: layoutDraggable, connectable: editable, selectable: true,
    data: { gnode: n, status, isForStep: !!n.forStep, editable, onEditNode: openEdit, onJumpCallee: jumpCallee,
          valueOutput: isValueProducingCall(n, graph, libs), externalBool: (n.kind === 'if' || n.kind === 'for') && ifHasExternalBool(view, n.id), variableType: n.kind === 'variable' ? (varTypes.get(n.expr || '') || '赋值目标') : undefined,
          assignTargets: Array.from(varTypes, ([name, type]) => ({ name, type })), dataOnly: dataOnlyIds.has(n.id),
          controlInputSockets: [...(controlConnections.inputsByNode.get(n.id) || [])], connectedOutputs: controlConnections.outputsByNode.get(n.id) || [], reversibleControl: REVERSIBLE_CONTROL_KINDS.has(n.kind),
          dropTargetHandles: dropTargetsByNode.get(n.id) || [] },
        zIndex: status === 'current' || status === 'error' ? 5 : 0,
      } as Node<FlowNodeData>;
    });
    // Hoisted local declarations stay in GFunc.decls; on the canvas they are one grouped list card
    // rather than separate nodes, so the flowchart shows a single function-local declaration block.
    const decls = func.decls || [], structs = orderedStructs;
    if (decls.length || structs.length) {
      const xs = func.nodes.map(n => cur[n.id]?.x ?? 0); const ys = func.nodes.map(n => cur[n.id]?.y ?? 0);
      const minX = xs.length ? Math.min(...xs) : 20; const minY = ys.length ? Math.min(...ys) : 20;
      const W = Math.max(260, Math.ceil(Math.max(0, ...decls.map(d => d.length * 7.35)) + 86)), H = 54 + decls.length * 29, G = 28, SG = 50;
      const tall = Math.max(decls.length ? H : 0, structLayout.totalH);
      const top = minY - G - tall; let sx = minX;
      if (decls.length) {
        actual.push({
          id: '__decl_list__', type: 'declNode', draggable: false, connectable: false, selectable: true, deletable: false,
          position: { x: minX, y: top }, data: { decls, width: W, editable: isEditable, onEditDeclList: openNewDecl, onDeleteDecl: deleteDecl }, zIndex: 1,
        } as Node<any>);
        sx = minX + W + SG;
      }
      structs.forEach(s => { const p = structLayout.pos.get(s.tag) || { level: 0, row: 0, y: 0, x: 0, width: 204 }; actual.push({
        id: `__struct__:${s.tag}`, type: 'structNode', draggable: false, connectable: false, selectable: true, deletable: false,
        position: { x: sx + p.x, y: top + p.y }, data: { tag: s.tag, members: s.members || [], width: p.width }, zIndex: 1,
      } as Node<any>); });
    }
    return actual;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [func, orderedStructs, structLayout, currentPositions, controlConnections, snapshot?.nodeId, snapshot?.error?.nodeId, editable, isEditable, libs, props.onUiPositions, dropTargetsByNode]);

  const rfEdges = useMemo<Edge[]>(() => {
    if (!func) return [];
    const view = viewFunc!;
    const taken = new Set<string>();
    for (const e of snapshot?.takenEdges || []) taken.add(`${e.from}|${e.fromPort}|${e.to}`);
    const curKey = snapshot?.nodeId && snapshot.edge && snapshot.nextNodeId ? `${snapshot.nodeId}|${snapshot.edge}|${snapshot.nextNodeId}` : '';
    // Only CONTROL-FLOW edges merge. Several outgoing control ports can legally land on the same
    // permanent top input (if/else paths rejoining, loop returns, etc.). Every incoming edge stops
    // at the shared junction; a separate synthetic trunk edge (not any source's own edge) carries
    // the post-junction line and single arrow. Bool/value/assignment edges never enter a group.
    const detachedControlIndex = wireDrag?.detached?.kind === 'control' ? wireDrag.detached.index : -1;
    const controlItems = view.edges.map((e, i) => ({ e, i })).filter(({ i }) => i !== detachedControlIndex);
    const controlGroups = new Map<string, typeof controlItems>();
    for (const item of controlItems) {
      const key = `${item.e.to}|${item.e.uiTarget || 'in'}`;
      controlGroups.set(key, [...(controlGroups.get(key) || []), item]);
    }
    const controlMerges = new Map<number, { count: number; dx: number; dy: number }>();
    const mergeTrunks: Edge[] = [];
    const controlById = new Map(view.nodes.map(n => [n.id, n]));
    const isCurControl = (e: GFunc['edges'][number]) => {
      const key = `${e.from}|${e.fromPort}|${e.to}`;
      return key === curKey;
    };
    const isTakenControl = (e: GFunc['edges'][number]) => taken.has(`${e.from}|${e.fromPort}|${e.to}`);
    for (const items of controlGroups.values()) {
      if (items.length < 2) continue;
      const first = items[0].e, side = first.uiTarget || 'in', dst = controlById.get(first.to), tp = currentPositions[first.to];
      // The control inputs are on the vertical axis: normal 'in' is the top socket and the only
      // reverse-capable alternative is the bottom 'out' socket. `outward` points away from target.
      const outward = side === 'out' ? { x: 0, y: 1 } : { x: 0, y: -1 };
      let dx = 0, dy = -72, positioned = false;
      if (dst && tp && side !== 'out') {
        const dd = dimsFor(dst), socket = { x: tp.x + dd.w / 2, y: tp.y }, sources: Array<{ x: number; y: number }> = [];
        // Actual source socket centres on the live positions. Bottom outputs (`out/false/exit`)
        // and right-side branch outputs (`true/body`) both feed the meeting-point calculation.
        for (const { e } of items) {
          const src = controlById.get(e.from), sp = currentPositions[e.from]; if (!src || !sp) continue;
          const sd = dimsFor(src), handle = e.uiFrom || e.fromPort, centered = sp.x + sd.w / 2;
          if (handle === 'in') sources.push({ x: centered, y: sp.y });
          else if (handle === 'true' || handle === 'body') sources.push({ x: sp.x + sd.w - (src.kind === 'if' ? 2 : 1.5), y: sp.y + sd.h / 2 });
          else sources.push({ x: centered, y: sp.y + sd.h - (src.kind === 'if' ? 2 : 1.5) });
        }
        // Sources on the outward side of a top input shape the meeting point. Back-edge sources
        // below a loop header still converge here, but do not pull the junction inside its target.
        const forward = sources.filter(p => p.y <= socket.y - 4);
        if (forward.length) {
          const centroid = { x: forward.reduce((sum, p) => sum + p.x, 0) / forward.length, y: forward.reduce((sum, p) => sum + p.y, 0) / forward.length };
          // Free midpoint between target socket and live source centroid. It is NOT pinned to the
          // input node: drag the target OR any forward source and this point follows in real time.
          const mid = { x: (socket.x + centroid.x) / 2, y: (socket.y + centroid.y) / 2 };
          const blocked = view.nodes.some(n => {
            const p = currentPositions[n.id]; if (!p) return false;
            const d = dimsFor(n);
            return mid.x > p.x - 3 && mid.x < p.x + d.w + 3 && mid.y > p.y - 3 && mid.y < p.y + d.h + 3;
          });
          if (socket.y - mid.y > 4 && !blocked) {
            dx = Math.round((mid.x - socket.x) * 100) / 100; dy = Math.round((mid.y - socket.y) * 100) / 100; positioned = true;
          }
        }
      }
      if (!positioned && dst && tp) {
        const dd = dimsFor(dst), socketY = side === 'out' ? tp.y + dd.h : tp.y;
        // Find the closest upstream source node on the junction side of the socket. Its node
        // border is a conservative bound for right-side branch outputs too.
        let gap = Infinity;
        for (const { e } of items) {
          const src = controlById.get(e.from), sp = currentPositions[e.from]; if (!src || !sp) continue;
          const sd = dimsFor(src), distance = outward.y < 0 ? socketY - (sp.y + sd.h) : sp.y - socketY;
          if (distance >= 0) gap = Math.min(gap, distance);
        }
        let lead = 72;
        if (Number.isFinite(gap)) {
          // Roomy joins (if/else rejoin) get a clearly visible 72px lead. Tight loop headers keep
          // the junction just inside the gap so it never sits over the immediate predecessor node.
          const available = Math.max(9, gap - 9);
          lead = Math.min(72, Math.max(22, gap * 0.5), available);
          lead = Math.max(9, Math.round(lead * 10) / 10);
        }
        dx = outward.x * lead; dy = outward.y * lead;
      }
      // Every incoming graph edge is now only a branch to the meeting point. None of them owns or
      // doubles as the shared trunk: the post-meeting wire is a separate synthetic control-flow
      // edge below. Its runtime display colour follows the active/taken source when present.
      for (const item of items) controlMerges.set(item.i, { count: items.length, dx, dy });
      const signal = items.find(x => isCurControl(x.e)) || items.find(x => isTakenControl(x.e)) || items[0];
      const signalKey = `${signal.e.from}|${signal.e.fromPort}|${signal.e.to}`, signalCur = signalKey === curKey, signalTaken = taken.has(signalKey);
      const trunkColor = signalCur || signalTaken ? (PORT_COLORS[signal.e.fromPort] || '#4F46E5') : '#64748B';
      const trunkId = `cm:${first.to}:${side}`;
      mergeTrunks.push({
        id: trunkId, source: first.from, sourceHandle: first.uiFrom || first.fromPort,
        target: first.to, targetHandle: side, type: 'flowEdge', selectable: false, deletable: false, focusable: false,
        animated: signalCur, zIndex: signalCur ? 4 : signalTaken ? 3 : 2,
        className: `fc-edge control-merge-trunk-edge ${signalCur ? 'edge-current' : ''} ${signalTaken ? 'edge-taken' : ''}`,
        style: { stroke: trunkColor, strokeWidth: signalCur ? 4.4 : signalTaken ? 3.8 : 3, opacity: 1, vectorEffect: 'non-scaling-stroke', filter: signalCur ? `drop-shadow(0 0 3px ${trunkColor})` : undefined },
        data: { port: 'merge-trunk', independentControlTrunk: true, controlMergeTrunk: { count: items.length, dx, dy }, mergeNodeId: first.to, mergeHandle: side, mergeDropHot: wireMergeTarget === trunkId },
      } as Edge);
    }
    const controlEdges = controlItems.map(({ e, i }) => {
      const key = `${e.from}|${e.fromPort}|${e.to}`; const isTaken = taken.has(key); const isCur = key === curKey;
      const color = isTaken || isCur ? (PORT_COLORS[e.fromPort] || '#4F46E5') : '#64748B';
      const controlMerge = controlMerges.get(i);
      return {
        id: `e${i}:${e.from}:${e.fromPort}->${e.to}`, selected: selectedEdgeId === `e${i}:${e.from}:${e.fromPort}->${e.to}`, source: e.from, sourceHandle: e.uiFrom || e.fromPort, target: e.to, targetHandle: e.uiTarget || 'in', type: 'flowEdge',
        style: { stroke: color, strokeWidth: isCur ? 4.4 : isTaken ? 3.8 : 3, opacity: 1, vectorEffect: 'non-scaling-stroke', filter: isCur ? `drop-shadow(0 0 3px ${color})` : undefined },
        animated: isCur, zIndex: isCur ? 4 : isTaken ? 2 : 0, className: `fc-edge ${isCur ? 'edge-current' : ''} ${isTaken ? 'edge-taken' : ''}`, label: '控制流',
        labelStyle: { ...EDGE_KIND_LABEL_STYLE, fill: color }, labelBgStyle: CONTROL_FLOW_LABEL_BG_STYLE, labelBgPadding: [4, 2], labelBgBorderRadius: 5,
        data: { port: e.fromPort, isTaken, isCur, backRoute: controlBackRoutes.get(i), ...(controlMerge ? { controlMerge } : {}) },
      } as Edge;
    });
    const valueEdges = (view.dataEdges || []).filter(e => e.fromPort === 'value' && ['value', 'lhs', 'rhs'].includes(e.toPort || 'value')).filter(e => !(wireDrag?.detached?.kind === 'value' && wireDrag.detached.from === e.from && wireDrag.detached.to === e.to)).map((e, i) => ({
      id: `d${i}:${e.from}->${e.to}:${e.fromPort}->${e.toPort || 'value'}`, selected: selectedEdgeId === `d${i}:${e.from}->${e.to}:${e.fromPort}->${e.toPort || 'value'}`, source: e.from, sourceHandle: 'value', target: e.to, targetHandle: e.toPort || 'value', type: 'flowEdge',
      style: { stroke: '#7c3aed', strokeWidth: 3, opacity: 1, vectorEffect: 'non-scaling-stroke' },
      // White halo stays in this elevated interactive edge so it can mask other wires. It is masked
      // only around the two circular ports, and the purple line is trimmed inside the arrowhead.
      zIndex: 3, className: `fc-edge value-edge ${e.toPort === 'lhs' || e.toPort === 'rhs' ? 'logic-input-wire' : 'assignment-wire'}`, label: e.toPort === 'lhs' || e.toPort === 'rhs' ? 'int' : '赋值',
      labelStyle: { ...EDGE_KIND_LABEL_STYLE, fill: '#6d28d9' }, labelBgStyle: EDGE_KIND_LABEL_BG_STYLE, labelBgPadding: [4, 2], labelBgBorderRadius: 5,
      data: { port: 'value', isValue: true, targetPort: e.toPort || 'value', targetVar: func.nodes.find(n => n.id === e.to)?.expr || '' },
    } as Edge));
    const boolEdges = (view.dataEdges || []).filter(e => e.fromPort === 'bool' && e.toPort === 'bool').filter(e => !(wireDrag?.detached?.kind === 'bool' && wireDrag.detached.from === e.from && wireDrag.detached.to === e.to && (wireDrag.detached.toPort || 'value') === (e.toPort || 'value'))).map((e, i) => ({
      id: `b${i}:${e.from}->${e.to}`, selected: selectedEdgeId === `b${i}:${e.from}->${e.to}`, source: e.from, sourceHandle: 'bool', target: e.to, targetHandle: 'bool', type: 'flowEdge',
      style: { stroke: '#2563eb', strokeWidth: 3, opacity: 1, vectorEffect: 'non-scaling-stroke' }, zIndex: 3,
      className: 'fc-edge bool-edge logic-wire', label: '布尔', labelStyle: { ...EDGE_KIND_LABEL_STYLE, fill: '#1d4ed8' }, labelBgStyle: { ...EDGE_KIND_LABEL_BG_STYLE, fill: '#eff6ff', stroke: '#bfdbfe' }, labelBgPadding: [4, 2], labelBgBorderRadius: 5,
      data: { port: 'bool', isBool: true, targetPort: 'bool' },
    } as Edge));
    const structs = orderedStructs, tags = new Set(structs.map(s => s.tag)), aliases = new Map<string, string>();
    for (const raw of graph.typedefs || []) { const m = raw.match(/\btypedef\s+struct\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/); if (m) aliases.set(m[2]!, m[1]!); }
    const structEdges: Edge[] = [];
    structs.forEach((outer, i) => {
      (outer.members || []).forEach((member, memberIndex) => {
        // One connector per referring member occurrence: two `struct Point` fields produce two
        // separate arrows that converge on Point; typedef aliases resolve to the same target card.
        for (const tag of referencedStructs(member.type, tags, aliases)) {
          const j = structs.findIndex(s => s.tag === tag); if (j < 0) continue;
          const sp = structLayout.pos.get(outer.tag) || { level: 0, row: 0, y: 0, x: 0, width: 220, height: 100 }, tp = structLayout.pos.get(tag) || { level: 0, row: 0, y: 0, x: 0, width: 220, height: 100 };
          const self = i === j, forwardAdjacent = !self && tp.level === sp.level + 1;
          const detour = !forwardAdjacent;
          const sourceOffsetY = sp.y + STRUCT_SOURCE_TOP + memberIndex * STRUCT_ROW_H;
          structEdges.push({
            id: `struct-ref:${outer.tag}.${member.name}->${tag}:${i}:${j}:${memberIndex}`, source: `__struct__:${outer.tag}`, target: `__struct__:${tag}`,
            sourceHandle: `source-member-${memberIndex}`, targetHandle: 'target-left',
            type: 'structRefEdge', style: { stroke: '#0d9488', strokeWidth: 2.2, opacity: .9, vectorEffect: 'non-scaling-stroke' }, zIndex: 2,
            className: 'struct-ref-edge', data: { structRef: true, from: outer.tag, to: tag, detour, sourceOffsetY, bottomYOffset: structLayout.totalH + 48 },
          } as Edge);
        }
      });
    });
    return [...controlEdges, ...mergeTrunks, ...valueEdges, ...boolEdges, ...structEdges];
  }, [func, snapshot, selectedEdgeId, orderedStructs, structLayout, wireDrag, controlBackRoutes, wireMergeTarget]);

  const onNodesChange = useCallback((changes: any[]) => {
    if (!func) return;
    const posChanges = changes.filter(c => c.type === 'position' && c.position);
    if (!posChanges.length) return;
    setLivePositions(prev => { const cur = { ...(prev.sig === layoutKey ? prev.map : computedPositions) }; for (const c of posChanges) cur[c.id] = c.position; return { sig: layoutKey, map: cur }; });
  }, [func, layoutKey, computedPositions]);
  const onNodeDragStop = useCallback((_e: any, node: any) => {
    if (!func) return;
    const cur = livePositions.sig === layoutKey ? livePositions.map : computedPositions;
    props.onUiPositions?.(func.name, { ...cur, [node.id]: node.position });
  }, [func, layoutKey, computedPositions, livePositions]);

  async function jumpCallee(name: string) {
    if (findFunc(graph, name)) { props.onActiveFunction(name); return; }
    onToast(`找不到函数 ${name} 的流程图（可能尚未声明或属于未导入的库）`);
  }
  function openEdit(id: string) {
    if (!editable || !func) return;
    const n = func.nodes.find(x => x.id === id); if (!n) return;
    if ((n.kind === 'if' || n.kind === 'for') && viewFunc && ifHasExternalBool(viewFunc, n.id)) {
      onToast(n.kind === 'for'
        ? '该 for 的继续条件使用左侧外部布尔输入，内部条件不可修改；请修改左侧判断/逻辑节点，或先切换回内部条件'
        : '该 IF 使用左侧外部布尔条件，内部条件不可修改；请修改左侧判断节点', n.kind === 'for' ? 5200 : 4500);
      return;
    }
    if (n.kind === 'assign') {
      const assignTargets = Array.from(new Map(collectVariableBindings(func, graph).map(v => [v.name, v.type])), ([name, type]) => ({ name, type }));
      setEditError('');
      setEditing({ nodeId: id, kind: 'assign', fields: [], values: { expr: n.expr || '', targetType: (n as any).targetType || assignTargets.find(v => v.name === n.expr)?.type || '' }, assignTargets });
      setCtxMenu(null); return;
    }
    const defs = [...(EDIT_FIELDS[n.kind] || [])].map(d => ({ ...d }));
    if (!defs || !defs.length) { onToast('该节点没有可编辑的语义字段（start/end/break/continue 由结构决定）'); return; }
    const values: Record<string, string> = {}; for (const f of defs) values[f.key as string] = String((n as any)[f.key] ?? '');
    let logicKind: 'logical' | 'judgment' | undefined;
    if (n.kind === 'logic') {
      logicKind = logicFamilyOf(n);
      const opField = defs.find(d => d.key === 'logicOp');
      if (opField) {
        opField.label = logicKind === 'logical' ? '逻辑运算符（只允许 &&、||、!；与或非）' : '判断运算符（只允许 <、<=、=、>=、>）';
        opField.placeholder = logicKind === 'logical' ? '例如 &&、|| 或 !（! 只有左侧一个布尔输入）' : '例如 <、<=、=、>= 或 >';
      }
    }
    let ioName: string | undefined; let formatArgs: EditingFormatArgs | undefined;
    if (n.kind === 'io') {
      const io = parseIoCall(n.stmt);
      if (io && isFormattedCall(io.name)) {
        const args = splitFormatArgs(io.args);
  const bindings = collectVariableBindings(func, graph), defsFixed = fixedFormatArgs(io.name);
        const fmtIndex = defsFixed.findIndex(f => f.role === 'format');
        const format = args[fmtIndex] ?? '""';
        const savedMeta = Array.isArray(n.formatArgs) ? n.formatArgs : [];
        const fixed: FormatArgRow[] = defsFixed.filter(f => f.role !== 'format').map(def => {
          const i = defsFixed.indexOf(def), meta = savedMeta.find(m => m.role === def.role);
          const type = meta?.type || def.type;
          return { id: nextFormatRowId++, type, value: displayFormatValue(io.name, args[i] ?? '', type), role: def.role };
        });
        const rawValues = args.slice(defsFixed.length), specTypes = formatSpecArgTypes(io.name, format);
        const fallback = inferFormatArgs(io.name, args, bindings).filter(r => r.role === 'value');
        const savedValues = savedMeta.filter(m => m.role === 'value');
        const rows: FormatArgRow[] = rawValues.map((raw, i) => {
          const type = (savedValues.length === rawValues.length ? savedValues[i]?.type : undefined) || specTypes[i] || fallback[i]?.type || 'int';
          return { id: nextFormatRowId++, value: displayFormatValue(io.name, raw, type), type, role: 'value' };
        });
        defs.splice(0, defs.length);
        formatArgs = { callee: io.name, format, fixed, rows, parts: io.name === 'printf' || io.name === 'scanf' ? formatTemplateParts(io.name, format, rows) : undefined };
      } else if (io) {
        // Like a for node: the callee is the fixed node type, and only the text inside (...) is the editable input.
        defs.splice(0, defs.length, { key: 'stmt', label: `${io.name} 括号里的内容（只填 (...) 里的参数，固定前缀 ${io.name} 无需输入）`, placeholder: io.name === 'scanf' ? '"%d %d", &a, &b' : '"结果：%d\\n", x' });
        values.stmt = io.args; ioName = io.name;
      }
    }
    // Function calls with a known, fixed arity: one real-argument input per formal parameter.
    // The caption above each input is the formal parameter name + type badge (same style as the variable pool).
    let callArgs: EditingCallArgs | undefined;
    if ((n.kind === 'call' || n.kind === 'process') && n.stmt) {
      const parsed = parseCallExpression(n.stmt);
      if (parsed && (!n.callee || n.callee === parsed.name)) {
        const sig = resolveCallableParams(graph, libs, parsed.name);
        if (sig && !sig.variadic && sig.params.length > 0 && parsed.args.length <= sig.params.length) {
          callArgs = { callee: parsed.name, params: sig.params, values: sig.params.map((_, i) => parsed.args[i] ?? '') };
          defs.splice(0, defs.length); // replace the raw "函数调用语句" textarea with the structured editor
        }
      }
    }
    setEditError(''); setEditing({ nodeId: id, kind: n.kind, fields: defs, values, logicKind, ioName, callArgs, formatArgs }); setCtxMenu(null);
  }
  async function saveEdit() {
    if (!editing || !func) return;
    if (editing.formatArgs) {
      const { rows, fixed, format, callee } = editing.formatArgs;
      if (!format.trim()) { setEditError('请填写格式字符串，例如 "%d"'); return; }
      const emptyFixed = fixed.findIndex(r => !r.value.trim());
      if (emptyFixed >= 0) { setEditError(`请填写第 ${emptyFixed + 1} 个固定参数的值，例如缓冲区名或大小`); return; }
      const empty = rows.findIndex(r => !r.value.trim());
      if (empty >= 0) { setEditError(`请填写第 ${empty + 1} 个占位参数的值 / ${callee === 'scanf' ? '接收变量名' : '表达式'}`); return; }
    }
    if (editing.assignTargets && !(editing.values.expr || '').trim()) { setEditError('请选择赋值目标变量'); return; }
    let normalizedLogicOp: string | undefined;
    if (editing.kind === 'logic') {
      const rawOp = String(editing.values.logicOp || '').trim();
      if (editing.logicKind === 'logical') {
        if (!LOGICAL_OPERATORS.includes(rawOp)) { setEditError('逻辑节点只做与或非：运算符只允许 &&、||、!'); return; }
        normalizedLogicOp = rawOp;
      } else {
        const judgmentOp = rawOp.replace(/^==$/, '=');
        if (!JUDGMENT_OPERATORS.includes(judgmentOp)) { setEditError('判断节点只做比较：运算符只允许 <、<=、=、>=、>'); return; }
        normalizedLogicOp = judgmentOp;
      }
    }
    setSaving(true); setEditError('');
    try {
      const fields = editing.formatArgs ? { ...editing.values, stmt: buildCallExpression(editing.formatArgs.callee, [...editing.formatArgs.fixed.map(r => r.value.trim()), editing.formatArgs.format.trim(), ...editing.formatArgs.rows.map(r => formatArgumentExpression(editing.formatArgs!.callee, r))]), formatArgs: [...editing.formatArgs.fixed, ...editing.formatArgs.rows].map(r => ({ type: r.type, role: r.role })) }
        : editing.ioName ? { ...editing.values, stmt: buildIoCall(editing.ioName, editing.values.stmt ?? '') }
        : editing.callArgs ? { ...editing.values, stmt: buildCallExpression(editing.callArgs.callee, editing.callArgs.values), callee: editing.callArgs.callee }
        : editing.assignTargets ? { ...editing.values, targetType: editing.assignTargets.find(v => v.name === editing.values.expr)?.type || '' }
        : editing.kind === 'logic' ? { ...editing.values, logicOp: normalizedLogicOp }
        : editing.values;
      const candidate = updateNodeFields(graph, func.name, editing.nodeId, fields);
      const edited = findFunc(candidate, func.name)?.nodes.find(x => x.id === editing.nodeId);
      const cf = findFunc(candidate, func.name)!;
      if ((edited?.kind === 'if' || edited?.kind === 'for') && !ifHasExternalBool(cf, edited.id)) {
        // A hidden external projection is derived from the old comparison. Drop only that stale
        // derived data; switching internal→external later rebuilds it from the new condition.
        const derived = new Set(cf.nodes.filter(x => x.metaOwner === edited.id).map(x => x.id));
        if (derived.size) { cf.nodes = cf.nodes.filter(x => !derived.has(x.id)); cf.dataEdges = (cf.dataEdges || []).filter(e => !derived.has(e.from) && !derived.has(e.to)); }
      }
      const ok = await commitGraph(candidate);
      setEditing(null); onToast(ok ? '节点已更新，C 代码已同步' : '节点已更新；当前图暂时不能生成 C 代码，仍可继续编辑，运行前会统一校验', 5000);
    } catch (err: any) { setEditError(err?.message || String(err)); }
    finally { setSaving(false); }
  }
  function handleNodeFieldEnter(e: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    // Formatted I/O owns Enter for its template/argument editors (including legacy sprintf-family
    // textareas). All other node fields submit the same save action as the "保存节点" button.
    if (editing?.formatArgs || (editing?.kind === 'io' && !!editing.ioName && ['printf', 'scanf', 'sprintf', 'snprintf', 'fprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf', 'scanf_s', 'printf_s'].includes(editing.ioName))) return;
    e.preventDefault(); e.stopPropagation();
    if (!saving) void saveEdit();
  }
  function changeFormatLiteral(next: string) {
    if (!editing?.formatArgs) return;
    const fa = editing.formatArgs, types = formatSpecArgTypes(fa.callee, next);
    const inner = next.trim().replace(/^"(.*)"$/s, '$1');
    const incomplete = !inner.endsWith('%%') && /%[-+ #0']*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|ll|[hljztL])?$/.test(inner);
    const rows = types.length ? types.map((type, i) => fa.rows[i] ? { ...fa.rows[i]!, type } : { id: nextFormatRowId++, type, value: '', role: 'value' as const }) : incomplete ? fa.rows : [];
    setEditError(''); setEditing({ ...editing, formatArgs: { ...fa, format: next, rows, parts: fa.callee === 'printf' || fa.callee === 'scanf' ? formatTemplateParts(fa.callee, next, rows) : fa.parts } });
  }
  function addFormatParameter() {
    if (!editing?.formatArgs) return;
    updateFormatRows([...editing.formatArgs.rows, { id: nextFormatRowId++, type: 'int', value: '', role: 'value' }]);
  }
  function updateFormatRows(rows: FormatArgRow[]) {
    if (!editing?.formatArgs) return;
    const fa = editing.formatArgs;
    const format = syncFormatParams(fa.callee, fa.format, rows);
    setEditError(''); setEditing({ ...editing, formatArgs: { ...fa, format, rows, parts: fa.callee === 'printf' || fa.callee === 'scanf' ? formatTemplateParts(fa.callee, format, rows) : undefined } });
  }
  function changePrintfTemplate(parts: PrintfTemplatePart[]) {
    if (!editing?.formatArgs || (editing.formatArgs.callee !== 'printf' && editing.formatArgs.callee !== 'scanf')) return;
    const fa = editing.formatArgs, parsed = partsToFormatTemplate(fa.callee, parts, fa.rows);
    const rows: FormatArgRow[] = parsed.rows.map(r => r.source !== null ? { ...fa.rows[r.source]!, type: r.type } : { id: nextFormatRowId++, type: r.type, value: '', role: 'value' });
    setEditError(''); setEditing({ ...editing, formatArgs: { ...fa, format: parsed.format, rows, parts } });
  }
  async function deleteFromMenu(nodeId: string) {
    if (!func) return; setCtxMenu(null);
    try {
      const res = deleteNodeSafe(graph, func.name, nodeId);
      await commitGraph(res.graph);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }
  function openNewDecl() {
    if (!func) return; setPalette(null); setCtxMenu(null); setDeclMenu(null);
    const existing = func.decls || [];
    const rows: DeclDraftRow[] = existing.length ? existing.map(d => ({ id: nextDeclDraftId++, ...parseDeclDraft(d) })) : [{ id: nextDeclDraftId++, ...parseDeclDraft(defaultDeclaration(func)) }];
    setDeclEdit({ rows, error: '' });
  }
  function openEditDecl(_index?: number) { openNewDecl(); }
  async function saveDecl() {
    if (!declEdit || !func) return;
    const names = new Set<string>();
    for (let i = 0; i < declEdit.rows.length; i++) {
      const row = declEdit.rows[i]!, name = row.name.trim();
      if (!row.type.trim()) { setDeclEdit({ ...declEdit, error: `第 ${i + 1} 行还没有选择数据类型` }); return; }
      if (!name) { setDeclEdit({ ...declEdit, error: `请填写第 ${i + 1} 行的变量名，例如 count` }); return; }
      if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])*$/.test(name)) { setDeclEdit({ ...declEdit, error: `第 ${i + 1} 行变量名必须是合法 C 标识符，可带数组维度，例如 count 或 a[10]` }); return; }
      const base = name.replace(/\[[\s\S]*$/, '');
      if (names.has(base)) { setDeclEdit({ ...declEdit, error: `变量名 ${base} 重复，请在列表里只保留一条声明或改名` }); return; }
      names.add(base);
    }
    const decls = declEdit.rows.map(r => buildDeclaration(r.type, r.name.trim(), r.init));
    const candidate = updateDeclarations(graph, func.name, decls);
    setSaving(true); setDeclEdit(null);
    try {
      const ok = await commitGraph(candidate);
      onToast(ok ? `变量声明列表已保存（${decls.length} 项），C 代码已同步` : '变量声明列表已保存；当前图暂时不能生成 C，可继续编辑，运行前统一校验', 5000);
    } catch (err: any) { onToast(err?.message || String(err)); } finally { setSaving(false); }
  }
  async function saveFnDeclaration() {
    if (!fnDeclare || !func) return;
    const name = fnDeclare.name.trim(), ret = fnDeclare.ret.trim() || 'void';
    if (!name) { setFnDeclare({ ...fnDeclare, error: '请填写函数名，例如 readInt' }); return; }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { setFnDeclare({ ...fnDeclare, error: '函数名必须是合法 C 标识符（字母 / 下划线开头）' }); return; }
    if ([...(graph.functions || []), ...(graph.libraryFunctions || [])].some(f => f.name === name)) { setFnDeclare({ ...fnDeclare, error: `函数 ${name} 已存在，请换一个函数名` }); return; }
    for (let i = 0; i < fnDeclare.params.length; i++) {
      const pn = fnDeclare.params[i].name.trim();
      if (!pn) { setFnDeclare({ ...fnDeclare, error: `请填写第 ${i + 1} 行形参名，或删除该行` }); return; }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(pn)) { setFnDeclare({ ...fnDeclare, error: `第 ${i + 1} 行形参名「${pn}」不是合法 C 标识符` }); return; }
      if (fnDeclare.params.findIndex(p => p.name.trim() === pn) !== i) { setFnDeclare({ ...fnDeclare, error: `形参名 ${pn} 重复，请修改或删除重复行` }); return; }
    }
    const params = fnDeclare.params.map(p => `${p.type} ${p.name.trim()}`).join(', ');
    try {
      const candidate = addFunction(graph, { name, ret, params });
      const ok = await commitGraph(candidate);
      setFnDeclare(null); props.onActiveFunction(name);
      onToast(ok ? `已声明函数 ${ret} ${name}(${params || 'void'}) 并自动新增定义页签；可在该页构建函数体`
        : `已声明函数 ${name} 并新增定义页签；当前定义仍是空骨架，补齐后可生成 C，运行前统一校验`, 6000);
    } catch (err: any) { setFnDeclare({ ...fnDeclare, error: err?.message || String(err) }); }
  }
  async function deleteDecl(index: number) {
    if (!func) return; setDeclMenu(null);
    const decls = (func.decls || []).filter((_, i) => i !== index);
    try {
      const ok = await commitGraph(updateDeclarations(graph, func.name, decls));
      onToast(ok ? '已从变量声明列表移除该项并同步 C 代码' : '已移除声明；如其他节点仍引用该变量，可继续编辑，运行前会统一校验', 5000);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }
  async function deleteAllDecls() {
    if (!func) return; setDeclMenu(null);
    try { const ok = await commitGraph(updateDeclarations(graph, func.name, [])); onToast(ok ? '已清空变量声明列表并同步 C 代码' : '已清空变量声明列表；运行前统一校验', 5000); } catch (err: any) { onToast(err?.message || String(err)); }
  }
  async function toggleIfDisplay(nodeId: string) {
    if (!func || !isEditable) return;
    const candidate = cloneGraph(graph); const f = findFunc(candidate, func.name); const n = f?.nodes?.find(x => x.id === nodeId);
    if (!n || (n.kind !== 'if' && n.kind !== 'for')) return;
    const ownerLabel = n.kind === 'for' ? 'for 的继续条件' : 'IF 条件';
    const hasMeta = func.nodes.some(x => x.metaOwner === nodeId);
    const current = ifHasExternalBool(f, nodeId) ? 'external' : 'internal';
    if (!hasMeta && current === 'internal') {
      // Older saved workspaces predate synthesized judgment metadata. Build the hidden external
      // projection on demand for a direct comparison; the original IF/condition stays untouched.
      const m = (n.cond || '').trim().match(/^(.*?)\s*(>=|<=|==|>|<)\s*(.*?)$/);
      if (!m || !m[1].trim() || !m[3].trim() || /&&|\|\|/.test(n.cond || '') || /\b(?:scanf|gets|fgets)\s*\(/.test(n.cond || '')) { onToast(`该 ${ownerLabel}不是可拆分的直接比较（逻辑组合、循环或非比较条件请保留内部写法，也可右键添加自由判断/逻辑节点后用 bool 线接入）`, 5200); setCtxMenu(null); return; }
      let next = 0; for (const x of f.nodes) { const k = Number(x.id.match(/#(\d+)$/)?.[1]); if (Number.isFinite(k)) next = Math.max(next, k + 1); }
      const prefix = f.name; const lhs = { id: `${prefix}#${next++}`, kind: 'value', line: n.line, expr: m[1].trim(), metaOwner: nodeId } as GNode;
      const rhs = { id: `${prefix}#${next++}`, kind: 'value', line: n.line, expr: m[3].trim(), metaOwner: nodeId } as GNode;
      const logic = { id: `${prefix}#${next++}`, kind: 'logic', line: n.line, logicKind: 'judgment', logicOp: m[2] === '==' ? '=' : m[2], resultType: 'bool', metaOwner: nodeId } as GNode;
      f.nodes.push(lhs, rhs, logic); f.dataEdges = [...(f.dataEdges || []), { from: lhs.id, fromPort: 'value', to: logic.id, toPort: 'lhs' }, { from: rhs.id, fromPort: 'value', to: logic.id, toPort: 'rhs' }, { from: logic.id, fromPort: 'bool', to: nodeId, toPort: 'bool' }];
    }
    if (current === 'internal' && !(f.dataEdges || []).some(e => e.to === nodeId && e.fromPort === 'bool' && (e.toPort || 'value') === 'bool')) {
      // Explicitly switching to external (or recovering an unplugged wire) requires a real bool
      // connection again; only the wire is restored, never an operand the user deleted.
      const ownedLogic = f.nodes.find(x => x.kind === 'logic' && x.metaOwner === nodeId);
      if (ownedLogic) f.dataEdges = [...(f.dataEdges || []), { from: ownedLogic.id, fromPort: 'bool', to: nodeId, toPort: 'bool' }];
    }
    n.displayMode = current === 'external' ? 'internal' : 'external';
    if (current === 'external') { const liveCondition = conditionFromExternalLogic(f, nodeId); if (liveCondition) n.cond = liveCondition; }
    setCtxMenu(null);
    const ok = await commitGraph(candidate);
    if (ok) onToast(`${n.kind === 'for' ? 'for 的继续条件' : 'IF'}已切换为${n.displayMode === 'external' ? '外显：显示左侧判断三角与布尔输入' : '内显：条件写回节点内部，判断节点与连线暂时隐藏'}`, 4200);
  }
  async function organizeNodes() {
    if (!func) return; setPaneMenu(null); setPalette(null);
    try {
      const candidate = cloneGraph(graph), cf = findFunc(candidate, func.name); if (!cf) return;
      for (const n of cf.nodes) delete n.ui;
      const ok = await commitGraph(candidate);
      setLivePositions({ sig: '', map: {} });
      requestAnimationFrame(() => requestAnimationFrame(() => { try { rf.fitView({ padding: 0.22, minZoom: 0.42, maxZoom: 1.08, duration: 260 }); } catch { /* ignore */ } }));
      onToast(ok ? `已整理「${func.name}」节点布局：清除手动坐标并按自动分层重新排列` : '已整理节点布局；当前图仍有未完成内容，补齐后可继续生成 C', 5000);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }
  function activateRootSub(sub: 'add' | 'create') {
    if (!paneMenu) return;
    if (sub === 'add') {
      if (paneMenu.sub === 'add' && palette && palette.edge === null) return;
      const rootLeft = placePaneRootMenu(paneMenu.x, paneMenu.y).left;
      const opensLeft = paneMenu.x + 902 > window.innerWidth - 8;
      const pos = rf.screenToFlowPosition({ x: paneMenu.x, y: paneMenu.y });
      setPalette({ x: opensLeft ? rootLeft - 272 : rootLeft + 246, y: paneMenu.y, edge: null, pos });
      setPaneMenu({ ...paneMenu, sub: 'add' });
    } else {
      setPalette(null); setPaneMenu({ ...paneMenu, sub: 'create' });
    }
  }
  async function saveStruct() {
    if (!structEdit || !func) return;
    const tag = structEdit.tag.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tag)) { setStructEdit({ ...structEdit, error: '结构体标签必须是合法 C 标识符，例如 Point' }); return; }
    if ((graph.structs || []).some(s => s.tag === tag)) { setStructEdit({ ...structEdit, error: `结构体 struct ${tag} 已存在` }); return; }
    if (!structEdit.rows.length) { setStructEdit({ ...structEdit, error: '请至少添加一个成员，例如 int x' }); return; }
    const members: Array<{ name: string; type: string; decl: string }> = [], seen = new Set<string>();
    for (let i = 0; i < structEdit.rows.length; i++) {
      const row = structEdit.rows[i]!, type = row.type.trim(), name = row.name.trim();
      if (!type || /[;{}=]/.test(type)) { setStructEdit({ ...structEdit, error: `第 ${i + 1} 行成员的数据类型不合法：${type || '（空）'}` }); return; }
      if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])*$/.test(name)) { setStructEdit({ ...structEdit, error: `第 ${i + 1} 行成员名称不合法：${name || '（空）'}（例如 x 或 samples[3]）` }); return; }
      const base = name.replace(/\[[\s\S]*$/, '');
      if (seen.has(base)) { setStructEdit({ ...structEdit, error: `第 ${i + 1} 行成员名 ${base} 与前面的成员重复` }); return; }
      seen.add(base); members.push({ name, type, decl: structDraftDeclaration(type, name) });
    }
    const candidate = cloneGraph(graph); candidate.structs = [...(candidate.structs || []), { tag, members }];
    setSaving(true);
    try {
      const ok = await commitGraph(candidate);
      if (ok) { setStructEdit(null); onToast(`已新增结构体声明 struct ${tag}（${members.length} 个成员），C 代码与结构体卡已同步`, 5000); }
      else setStructEdit({ ...structEdit, error: '结构体已加入图，但当前代码生成校验未通过：请检查成员类型' });
    } catch (err: any) { setStructEdit({ ...structEdit, error: err?.message || String(err) }); }
    finally { setSaving(false); }
  }
  async function deleteEdge(edge: { from: string; fromPort: string; to: string; toPort?: string }, data = false) {
    if (!func) return; setEdgeMenu(null);
    try {
      const candidate = cloneGraph(graph); const f = findFunc(candidate, func.name); if (!f) return;
      if (data) {
        const dataPort = edge.toPort || 'value';
        f.dataEdges = (f.dataEdges || []).filter(e => !(e.from === edge.from && e.fromPort === edge.fromPort && e.to === edge.to && (e.toPort || 'value') === dataPort));
      }
      else f.edges = f.edges.filter(e => !(e.from === edge.from && e.fromPort === edge.fromPort && e.to === edge.to));
      pinCurrentPositions(candidate);
      await commitGraph(candidate);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }
  function updateWireDrag(next: ActiveWireDrag) { wireDragRef.current = next; setWireDrag(next); }
  function beginWireDrag(_e: any, params: { nodeId: string | null; handleId: string | null; handleType: 'source' | 'target' }) {
    wireConnectedRef.current = false;
    wirePointerRef.current = { x: _e?.clientX ?? -1, y: _e?.clientY ?? -1 };
    if (!editable || !func || !params.nodeId || !params.handleId) { updateWireDrag(null); return; }
    let detached: DetachedWire | undefined, effectiveType = params.handleType;
    if (params.handleType === 'target' && ['value', 'lhs', 'rhs', 'bool'].includes(params.handleId)) {
        const incoming = (func.dataEdges || []).map((e, index) => ({ e, index })).filter(x => x.e.to === params.nodeId && (x.e.toPort || 'value') === params.handleId);
        const hit = incoming[incoming.length - 1];
        if (hit) detached = { kind: hit.e.fromPort === 'bool' ? 'bool' : 'value', index: hit.index, from: hit.e.from, fromPort: hit.e.fromPort, to: hit.e.to, toPort: hit.e.toPort || 'value' };
    } else if (!['value', 'bool', 'lhs', 'rhs'].includes(params.handleId)) {
      // Any fixed socket currently defined as an input (the permanent top 'in' or an outlet-position
      // socket re-defined by a docked arrow) can be unplugged. Pulling it removes the topmost
      // incoming wire on that exact socket; the socket itself stays where it is.
      for (let i = func.edges.length - 1; i >= 0; i--) {
        const e = func.edges[i]!;
        if (e.to === params.nodeId && (e.uiTarget || 'in') === params.handleId) { detached = { kind: 'control', index: i, from: e.from, fromPort: e.fromPort, fromSocket: e.uiFrom || e.fromPort, to: e.to, toSocket: e.uiTarget || 'in' }; effectiveType = 'target'; break; }
      }
      if (!detached && params.handleId === 'in') {
        const node = func.nodes.find(n => n.id === params.nodeId);
        if (node && REVERSIBLE_CONTROL_KINDS.has(node.kind) && func.edges.some(e => e.to === params.nodeId && (e.uiTarget || 'in') === 'out')) effectiveType = 'source';
      }
    }
    let previewOrigin: WirePreviewOrigin | undefined;
    {
      // Capture the stable anchor of the real source socket. For an unplug this is the original
      // output on the other end of the wire; for a normal forward drag it is the dragged output.
      // Using the socket DOM centre for both cases keeps the snapped preview identical to the
      // completed FlowEdge (React Flow's live from coordinates can lag by a few pixels mid-drag).
      const originNodeId = detached?.from || (params.handleType === 'source' ? params.nodeId : null);
      // A reversed node stores semantic fromPort='out' but draws its real output on the top handle
      // id='in' (uiFrom). Anchor the carried wire to the socket actually drawn as the source.
      const originHandleId = detached?.fromSocket || detached?.fromPort || (params.handleType === 'source' ? params.handleId : null);
      const nodeEl = originNodeId ? Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node')).find(e => e.dataset.id === originNodeId) : undefined;
      const handleEl = originHandleId ? Array.from(nodeEl?.querySelectorAll<HTMLElement>('.react-flow__handle') || []).find(h => h.dataset.handleid === originHandleId) : undefined;
      if (handleEl) {
        const r = handleEl.getBoundingClientRect(), p = rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
        const position = handleEl.classList.contains('react-flow__handle-right') ? 'right' : handleEl.classList.contains('react-flow__handle-bottom') ? 'bottom' : handleEl.classList.contains('react-flow__handle-left') ? 'left' : 'top';
        previewOrigin = { x: p.x, y: p.y, position, isValue: detached ? detached.kind === 'value' : params.handleId === 'value', isBool: detached ? detached.kind === 'bool' : params.handleId === 'bool' };
      }
    }
    updateWireDrag({ nodeId: params.nodeId, handleId: params.handleId, handleType: effectiveType, isValue: (detached?.kind || (params.handleId === 'value' ? 'value' : '')) === 'value', isBool: (detached?.kind || (params.handleId === 'bool' ? 'bool' : '')) === 'bool', detached, previewOrigin });
  }
  /** Complete a control-wire drag on the shared junction. It maps to the same semantic target
   *  control input as its synthetic trunk; the dropped source becomes another real incoming edge
   *  (branch) and never becomes or replaces the trunk. Non-control wire types never reach here. */
  async function dropControlWireOnMerge(drag: ActiveWireDrag, hit: ControlMergeHit) {
    if (!drag || !func) return;
    const candidate = cloneGraph(graph), f = findFunc(candidate, func.name); if (!f) return;
    const tn = f.nodes.find(n => n.id === hit.nodeId), targetSocket = hit.handle || 'in';
    if (!tn || ['start', 'variable', 'value'].includes(tn.kind) || targetSocket === 'value' || targetSocket === 'bool' || (targetSocket !== 'in' && !(REVERSIBLE_CONTROL_KINDS.has(tn.kind) && targetSocket === 'out'))) {
      updateWireDrag(null); onToast('这个合流点不能接收该控制流接口', 4200); return;
    }
    pinCurrentPositions(candidate);
    try {
      if (drag.handleType === 'target') {
        const detached = drag.detached;
        if (!detached || detached.kind !== 'control') { updateWireDrag(null); return; }
        if (detached.from === hit.nodeId) {
          wireConnectedRef.current = true; updateWireDrag(null);
          onToast('控制流线不能从节点的输出接回自己的输入（不能自环）', 4500); return;
        }
        const oldSocket = detached.toSocket || 'in';
        if (detached.to === hit.nodeId && oldSocket === targetSocket) { updateWireDrag(null); return; }
        const idx = f.edges.findIndex(e => e.from === detached.from && e.fromPort === detached.fromPort && e.to === detached.to && (e.uiTarget || 'in') === oldSocket);
        if (idx >= 0) f.edges.splice(idx, 1);
        f.edges.push({ from: detached.from, fromPort: detached.fromPort, to: hit.nodeId, toPort: 'in', ...(targetSocket !== 'in' ? { uiTarget: targetSocket } : {}), ...(detached.fromSocket === 'in' ? { uiFrom: 'in' } : {}) });
        await commitGraph(candidate);
      } else {
        const sourceHandle = drag.handleId, sn = f.nodes.find(n => n.id === drag.nodeId);
        const reversedTopOutput = sourceHandle === 'in' && !!sn && REVERSIBLE_CONTROL_KINDS.has(sn.kind) && (
          !f.edges.some(e => e.from === drag.nodeId || e.to === drag.nodeId) ||
          f.edges.some(e => (e.to === drag.nodeId && (e.uiTarget || 'in') === 'out') || (e.from === drag.nodeId && (e.uiFrom || e.fromPort) === 'in')));
        const semanticSource = sourceHandle === 'in' ? 'out' : sourceHandle;
        if (!reversedTopOutput && !['out', 'true', 'false', 'body', 'exit'].includes(sourceHandle)) { updateWireDrag(null); return; }
        if (drag.nodeId === tn.id) {
          wireConnectedRef.current = true; updateWireDrag(null);
          onToast('控制流线不能从节点的输出接回自己的输入（不能自环）', 4500); return;
        }
        const oldIdx = f.edges.findIndex(e => e.from === drag.nodeId && e.fromPort === semanticSource);
        if (oldIdx >= 0) {
          const old = f.edges[oldIdx]!;
          if (old.to === hit.nodeId && (old.uiTarget || 'in') === targetSocket && (old.uiFrom || old.fromPort) === sourceHandle) {
            updateWireDrag(null); return;
          }
          f.edges.splice(oldIdx, 1); // one outlet keeps at most one line: the new merged branch replaces its old target
        }
        f.edges.push({ from: drag.nodeId, fromPort: semanticSource, to: hit.nodeId, toPort: 'in', ...(targetSocket !== 'in' ? { uiTarget: targetSocket } : {}), ...(reversedTopOutput ? { uiFrom: 'in' } : {}) });
        await commitGraph(candidate);
      }
    } catch (err: any) { onToast('连线失败：' + (err?.message || err)); }
    finally { updateWireDrag(null); }
  }
  async function finishWireDrag(event?: any) {
    const drag = wireDragRef.current;
    if (!drag) return;
    if (wireConnectedRef.current) return; // onConnect owns the successful rewire and clears state itself
    // Releasing a compatible control wire on a shared junction maps it to the real control input
    // of that group. The synthetic trunk is intentionally pointer-events:none, so hit-test the
    // painted ring in screen space here instead of waiting for React Flow's handle-based onConnect.
    const touch = event?.changedTouches?.[0], px = typeof touch?.clientX === 'number' ? touch.clientX : wirePointerRef.current.x >= 0 ? wirePointerRef.current.x : Number(event?.clientX), py = typeof touch?.clientY === 'number' ? touch.clientY : wirePointerRef.current.y >= 0 ? wirePointerRef.current.y : Number(event?.clientY);
    const mergeHit = canDropControlOnMerge(drag) && Number.isFinite(px) && Number.isFinite(py) ? controlMergeJunctionAtClient(px, py) : null;
    if (mergeHit) { wireConnectedRef.current = true; await dropControlWireOnMerge(drag, mergeHit); return; }
    // React Flow does not emit onConnect when a pulled target end is released back onto the very
    // same target handle (source handle === destination handle). Releasing on the original fixed
    // socket is a no-op reattach: restore the hidden wire instead of treating it as a cancel.
    if (drag.handleType === 'target' && drag.detached) {
      const pt = event?.changedTouches?.[0] || event;
      const under = pt && typeof pt.clientX === 'number' ? document.elementFromPoint(pt.clientX, pt.clientY) : event?.target;
      const handleEl = under?.closest?.('.react-flow__handle') as HTMLElement | null;
      const originalSocket = drag.detached.toPort || drag.detached.toSocket || 'in';
      if (handleEl && handleEl.dataset.nodeid === drag.detached.to && (handleEl.dataset.handleid || 'in') === originalSocket) {
        updateWireDrag(null);
        return;
      }
    }
    updateWireDrag(null);
    const d = drag.detached; if (!d || !func) return;
    try {
      const candidate = cloneGraph(graph), f = findFunc(candidate, func.name); if (!f) return;
      if (d.kind === 'value' || d.kind === 'bool') {
        const removedPort = d.toPort || 'value';
        f.dataEdges = (f.dataEdges || []).filter(e => !(e.from === d.from && e.fromPort === d.fromPort && e.to === d.to && (e.toPort || 'value') === removedPort));
      }
      else {
        const idx = f.edges.findIndex(e => e.from === d.from && e.fromPort === d.fromPort && e.to === d.to && (e.toPort || 'in') === 'in');
        if (idx >= 0) f.edges.splice(idx, 1);
      }
      pinCurrentPositions(candidate);
      await commitGraph(candidate);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }
  async function onConnect(conn: Connection) {
    if (!editable || !func || !conn.source || !conn.target) return;
    const drag = wireDragRef.current;
    const candidate = cloneGraph(graph), f = findFunc(candidate, func.name); if (!f) return;
    pinCurrentPositions(candidate);

    // Pulling from an input unplugs that wire's target end. The open end (with the arrow) follows
    // the pointer while the original source output stays anchored; dropping on another input
    // moves the target end there. Releasing elsewhere leaves the wire disconnected.
    if (drag?.handleType === 'target') {
      let newTargetNodeId = conn.source === drag.nodeId ? conn.target : conn.source;
      let newTargetHandle = conn.source === drag.nodeId ? conn.targetHandle : conn.sourceHandle;
      // In loose mode ReactFlow normalizes a dragged target handle to conn.target (the origin)
      // even for data handles. The actual drop socket is therefore always conn.source/sourceHandle.
      if (drag.isValue || drag.isBool) { newTargetNodeId = conn.source; newTargetHandle = conn.sourceHandle; }
      const detached = drag.detached;
      if (!detached || !newTargetNodeId || !newTargetHandle) return; // invalid drop -> onConnectEnd detaches the old wire
      // Unplugged endpoints are carried freely, not magnetically snapped. React Flow may still
      // emit onConnect for a nearby handle; require the real pointer to be on that exact socket.
      {
        const pt = wirePointerRef.current, under = document.elementFromPoint(pt.x, pt.y)?.closest('.react-flow__handle') as HTMLElement | null;
        if (!under || under.dataset.nodeid !== newTargetNodeId || (under.dataset.handleid || '') !== newTargetHandle) return;
      }
      const targetNode = f.nodes.find(n => n.id === newTargetNodeId);
      if (!drag.isBool && !drag.isValue && detached.from === newTargetNodeId) {
        // Reject carrying the arrow end back into the same node that owns the anchored output.
        // Treat this as a handled rewire attempt (not a cancel-drop) so the original wire survives.
        wireConnectedRef.current = true; updateWireDrag(null);
        onToast('控制流线不能从节点的输出接回自己的输入（不能自环）', 4500); return;
      }
      if (drag.isBool) {
        const conditionTarget = !!targetNode && (targetNode.kind === 'if' || targetNode.kind === 'for') && newTargetHandle === 'bool';
        const logicalInput = !!targetNode && targetNode.kind === 'logic' && logicFamilyOf(targetNode) === 'logical' && (newTargetHandle === 'lhs' || (newTargetHandle === 'rhs' && targetNode.logicOp !== '!'));
        if (!conditionTarget && !logicalInput) { onToast('布尔线只能接到 IF/for 左侧的蓝色 bool 输入口，或逻辑节点的蓝色布尔输入口', 4500); return; }
        const srcNode = f.nodes.find(n => n.id === detached.from);
        if (srcNode?.metaOwner && (!conditionTarget || srcNode.metaOwner !== targetNode!.id)) { onToast('这条 bool 线属于原 IF 合成的判断节点；请直接接回原条件，或使用自由的判断/逻辑节点，或拔下后删除', 5000); return; }
      } else if (drag.isValue) {
        const numericOk = !!targetNode && ((newTargetHandle === 'value' && ['assign', 'variable'].includes(targetNode.kind)) || (['lhs', 'rhs'].includes(newTargetHandle || '') && targetNode.kind === 'logic' && logicFamilyOf(targetNode) === 'judgment'));
        if (!numericOk) { onToast('数值线只能接左侧 value 输入口（赋值/变量）或判断三角的 lhs / rhs 输入口', 4500); return; }
      } else if (!targetNode || ['start', 'variable', 'value'].includes(targetNode.kind) || newTargetHandle === 'value' || newTargetHandle === 'bool') {
        onToast('控制流箭头端只能接到流程节点的控制接口', 4200); return;
      } else if (newTargetHandle !== 'in' && !(REVERSIBLE_CONTROL_KINDS.has(targetNode.kind) && newTargetHandle === 'out')) {
        onToast('该节点接口方向固定，不能反接；仅普通语句节点的两个控制口可以反接', 4200); return;
      }
      wireConnectedRef.current = true;
      try {
        if (detached.kind === 'bool') {
          const oldPort = detached.toPort || 'bool';
          if (newTargetNodeId === detached.to && newTargetHandle === oldPort) return;
          const list = f.dataEdges || (f.dataEdges = []);
          const idx = list.findIndex(e => e.from === detached.from && e.fromPort === 'bool' && e.to === detached.to && (e.toPort || 'bool') === oldPort);
          if (idx >= 0) list.splice(idx, 1);
          for (let i = list.length - 1; i >= 0; i--) if ((list[i]!.from === detached.from && list[i]!.fromPort === 'bool') || (list[i]!.to === newTargetNodeId && list[i]!.fromPort === 'bool' && (list[i]!.toPort || 'bool') === newTargetHandle)) list.splice(i, 1);
          list.push({ from: detached.from, fromPort: 'bool', to: newTargetNodeId, toPort: newTargetHandle });
          if (targetNode && (targetNode.kind === 'if' || targetNode.kind === 'for')) targetNode.displayMode = 'external';
          await commitGraph(candidate);
        } else if (detached.kind === 'value') {
          const list = f.dataEdges || (f.dataEdges = []);
          const oldPort = detached.toPort || 'value';
          const idx = list.findIndex(e => e.from === detached.from && e.fromPort === 'value' && e.to === detached.to && (e.toPort || 'value') === oldPort);
          if (idx >= 0) list.splice(idx, 1);
          if (newTargetNodeId !== detached.to || newTargetHandle !== oldPort) {
            for (let i = list.length - 1; i >= 0; i--) if ((list[i]!.to === newTargetNodeId && (list[i]!.toPort || 'value') === newTargetHandle) || (list[i]!.from === detached.from && list[i]!.fromPort === 'value')) list.splice(i, 1);
            list.push({ from: detached.from, fromPort: 'value', to: newTargetNodeId, toPort: newTargetHandle });
            await commitGraph(candidate);
          }
        } else {
          const oldSocket = detached.toSocket || 'in', newSocket = newTargetHandle;
          const idx = f.edges.findIndex(e => e.from === detached.from && e.fromPort === detached.fromPort && e.to === detached.to && (e.uiTarget || 'in') === oldSocket);
          if (idx >= 0) f.edges.splice(idx, 1);
          if (newTargetNodeId !== detached.to || newSocket !== oldSocket) {
            f.edges.push({ from: detached.from, fromPort: detached.fromPort, to: newTargetNodeId, toPort: 'in', ...(newSocket !== 'in' ? { uiTarget: newSocket } : {}) });
            await commitGraph(candidate);
          }
        }
      } catch (err: any) { onToast('连线失败：' + (err?.message || err)); }
      finally { updateWireDrag(null); }
      return;
    }

    // Forward drags are equally non-magnetic: no tolerance-based connection on release.
    if (drag) {
      const pt = wirePointerRef.current, under = document.elementFromPoint(pt.x, pt.y)?.closest('.react-flow__handle') as HTMLElement | null;
      if (!under || under.dataset.nodeid !== conn.target || (under.dataset.handleid || 'in') !== (conn.targetHandle || 'in')) return;
    }
    if (!conn.sourceHandle) return;
    if (conn.sourceHandle === 'value') {
      // Purple numeric wire: call/value output → assignment/variable value, or a logic triangle operand.
      const list = f.dataEdges || (f.dataEdges = []);
      const sourceNode = f.nodes.find(n => n.id === conn.source);
      const targetNode = f.nodes.find(n => n.id === conn.target);
      const targetHandle = conn.targetHandle || 'value';
      const isLogicInput = targetNode?.kind === 'logic' && logicFamilyOf(targetNode) === 'judgment' && ['lhs', 'rhs'].includes(targetHandle);
      if (!targetNode || (!isLogicInput && (targetHandle !== 'value' || !['assign', 'variable'].includes(targetNode.kind)))) { onToast('数值线只能接赋值/变量的 value 口，或判断节点（比较）的 lhs / rhs 口；逻辑节点（与或非）只接蓝色布尔口', 5200); return; }
      if (sourceNode?.kind === 'value' && targetNode.kind === 'variable') { onToast('常量 / 表达式值源请连到「赋值」节点的左侧 value 输入口，在赋值节点内选择变量', 5000); return; }
      const oldIdx = list.findIndex(e => e.from === conn.source && e.fromPort === 'value');
      if (oldIdx >= 0) {
        const old = list[oldIdx];
        if (old.to === conn.target && (old.toPort || 'value') === targetHandle) return;
        list.splice(oldIdx, 1); // one returned value has at most one assignment target; a new wire replaces it
      }
      for (let i = list.length - 1; i >= 0; i--) if (list[i]!.to === conn.target && (list[i]!.toPort || 'value') === targetHandle) list.splice(i, 1);
      list.push({ from: conn.source, fromPort: 'value', to: conn.target, toPort: targetHandle });
      try {
        await commitGraph(candidate);
      } catch (err: any) { onToast('赋值连线失败：' + (err?.message || err)); }
      return;
    }
    if (conn.sourceHandle === 'bool') {
      const sn = f.nodes.find(n => n.id === conn.source), tn = f.nodes.find(n => n.id === conn.target);
      const targetHandle = conn.targetHandle || 'bool';
      const conditionTarget = !!tn && (tn.kind === 'if' || tn.kind === 'for') && targetHandle === 'bool';
      const logicalInput = !!tn && tn.kind === 'logic' && logicFamilyOf(tn) === 'logical' && (targetHandle === 'lhs' || (targetHandle === 'rhs' && tn.logicOp !== '!'));
      if (sn?.kind !== 'logic' || (!conditionTarget && !logicalInput)) { onToast('布尔线只能从判断/逻辑节点的右侧蓝色 bool 输出口，接到 IF/for 左侧条件口或逻辑节点的蓝色布尔输入口 lhs / rhs', 5200); return; }
      if (sn.metaOwner && (!conditionTarget || sn.metaOwner !== tn!.id)) { onToast('这条 bool 线属于原 IF 合成的判断节点，请接回原条件；组合逻辑请使用自由的判断/逻辑节点', 5200); return; }
      const list = f.dataEdges || (f.dataEdges = []);
      for (let i = list.length - 1; i >= 0; i--) if ((list[i]!.from === conn.source && list[i]!.fromPort === 'bool') || (list[i]!.to === conn.target && list[i]!.fromPort === 'bool' && (list[i]!.toPort || 'value') === targetHandle)) list.splice(i, 1);
      list.push({ from: conn.source, fromPort: 'bool', to: conn.target, toPort: targetHandle });
      if (conditionTarget) tn!.displayMode = 'external';
      try { await commitGraph(candidate); } catch (err: any) { onToast('布尔连线失败：' + (err?.message || err)); }
      return;
    }
    const sn = f.nodes.find(n => n.id === conn.source);
    const reversedTopOutput = conn.sourceHandle === 'in' && !!sn && REVERSIBLE_CONTROL_KINDS.has(sn.kind) && (
      !f.edges.some(e => e.from === conn.source || e.to === conn.source) ||
      f.edges.some(e =>
        (e.to === conn.source && (e.uiTarget || 'in') === 'out') ||
        (e.from === conn.source && (e.uiFrom || e.fromPort) === 'in')));
    const semanticSource = conn.sourceHandle === 'in' ? 'out' : conn.sourceHandle;
    if (!reversedTopOutput && !['out', 'true', 'false', 'body', 'exit'].includes(conn.sourceHandle)) return;
    const tn = f.nodes.find(n => n.id === conn.target);
    if (!tn || ['start', 'variable', 'value'].includes(tn.kind) || conn.targetHandle === 'value') { onToast('控制流只能接入可编辑流程节点', 4200); return; }
    // Dock on the exact fixed socket under the pointer. An outlet-position socket can therefore be
    // re-defined as an input in place; the backend semantic `toPort` still stays `in`.
    const targetSocket = conn.targetHandle || 'in';
    if (targetSocket !== 'in' && !(REVERSIBLE_CONTROL_KINDS.has(tn.kind) && targetSocket === 'out')) { onToast('该节点接口方向固定，不能反接；仅普通语句节点的两个控制口可以反接', 4200); return; }
    if (sn?.id === tn.id) {
      wireConnectedRef.current = true; updateWireDrag(null);
      onToast('控制流线不能从节点的输出接回自己的输入（不能自环）', 4500); return;
    }
    const oldIdx = f.edges.findIndex(e => e.from === conn.source && e.fromPort === semanticSource);
    if (oldIdx >= 0) {
      const old = f.edges[oldIdx];
      if (old.to === conn.target && (old.uiTarget || 'in') === targetSocket && (old.uiFrom || old.fromPort) === conn.sourceHandle) return;
      f.edges.splice(oldIdx, 1); // one outlet keeps at most one line: dragging a new line replaces the old one
    }
    f.edges.push({ from: conn.source, fromPort: semanticSource, to: conn.target, toPort: 'in', ...(targetSocket !== 'in' ? { uiTarget: targetSocket } : {}), ...(reversedTopOutput ? { uiFrom: 'in' } : {}) });
    try {
      await commitGraph(candidate);
    } catch (err: any) { onToast('连线失败：' + (err?.message || err)); }
  }
  async function changePreproc(candidate: Graph) { return commitGraph(candidate); }

  function pickInsertionEdge(flowPos: { x: number; y: number }) {
    if (!func) return null;
    const byId = new Map(func.nodes.map(n => [n.id, n]));
    // Never insert between for.step and its dedicated step process (the backend requires them adjacent).
    const candidates = func.edges.filter(e => e.fromPort !== 'step' && !byId.get(e.from)?.forStep && !byId.get(e.to)?.forStep);
    if (selectedNodeId) { const outs = candidates.filter(e => e.from === selectedNodeId); if (outs.length === 1) return outs[0]; }
    let best = null as (typeof candidates)[number] | null; let bestD = Infinity;
    for (const e of candidates) {
      const a = byId.get(e.from), b = byId.get(e.to); if (!a || !b) continue; const pa = currentPositions[a.id], pb = currentPositions[b.id]; if (!pa || !pb) continue;
      const da = dimsFor(a), db = dimsFor(b); const mx = (pa.x + da.w / 2 + pb.x + db.w / 2) / 2, my = (pa.y + da.h / 2 + pb.y + db.h / 2) / 2;
      const dx = flowPos.x - mx, dy = flowPos.y - my, d = dx * dx + dy * dy; if (d < bestD) { bestD = d; best = e; }
    }
    return best || candidates[0] || null;
  }
  async function addFromPalette(item: PaletteItem) {
    if (!palette || !func) return; const edge = palette.edge; setPalette(null); setPaneMenu(null);
    if (item.kind === 'decl') { openNewDecl(); return; }
    // Data-only nodes have no control socket to splice into a control edge; they are always placed
    // freely at the clicked position, including the new standalone logic/judgment triangle.
    if (!edge || item.kind === 'variable' || item.kind === 'value' || item.kind === 'logic') {
      const at = palette.pos || rf.screenToFlowPosition({ x: palette.x, y: palette.y }); if (!at) { onToast('没有右键位置信息，请重新在画布空白处右键'); return; }
      try {
        // Adding a node remounts ReactFlow (new idSignature) and its initial fitView would move the
        // viewport. Remember the viewport used for screenToFlowPosition and restore it afterwards,
        // so the new free node stays centered exactly under the right-click location.
        const beforeViewport = rf.getViewport();
        const dimKind = ['process', 'io', 'if', 'while', 'dowhile', 'for', 'return', 'break', 'continue', 'variable', 'value', 'assign', 'logic'].includes(item.kind) ? item.kind : 'call';
        const d = dimsFor({ id: 'preview', kind: dimKind } as GNode);
        const placed = addFreeNode(graph, func.name, item, { x: Math.round(at.x - d.w / 2), y: Math.round(at.y - d.h / 2) });
        let candidate = placed.graph; const cf = findFunc(candidate, func.name);
        // Keep every existing card exactly where it is right now; only the new free node sits at the click.
        if (cf) for (const n of cf.nodes) if (n.id !== placed.nodeId && currentPositions[n.id]) n.ui = { ...currentPositions[n.id] };
        candidate = withInclude(candidate, item.includeName);
        await commitGraph(candidate);
        await new Promise<void>(resolve => requestAnimationFrame(() => { rf.setViewport(beforeViewport, { duration: 0 }); resolve(); }));
      } catch (err: any) { onToast(err?.message || String(err)); }
      return;
    }
    try {
      let candidate = insertOnEdge(graph, func.name, edge, item); candidate = withInclude(candidate, item.includeName);
      // An insertion remounts the flow and re-runs automatic layout. Clear persisted per-node UI
      // coordinates (including the newly inserted node's siblings) so the new control statement
      // opens up its ranks instead of being painted underneath a previously fitted neighbor.
      const cfInserted = findFunc(candidate, func.name); if (cfInserted) for (const n of cfInserted.nodes) delete n.ui;
      await commitGraph(candidate);
    } catch (err: any) { onToast(err?.message || String(err)); }
  }

  // The second-level declaration actions use the same whole-card scroll model as the palette's
  // third-level flyout. The transparent window-height viewport is the only scroller; its visible
  // content is the complete bordered/shadowed menu card, moved as one unit row by row.
  useLayoutEffect(() => {
    if (paneMenu?.sub !== 'create' || !func) return;
    const view = createViewRef.current, card = createCardRef.current; if (!view || !card) return;
    const rows = Array.from(card.querySelectorAll<HTMLButtonElement>('button')); if (!rows.length) return;
    const cardRect = card.getBoundingClientRect(), first = rows[0]!.getBoundingClientRect(), firstTop = first.top;
    const tops = rows.map(el => { const r = el.getBoundingClientRect(); return Math.round((r.top - firstTop) * 100) / 100; });
    createRowTopsRef.current = tops;
    const rootTop = placePaneRootMenu(paneMenu.x, paneMenu.y).top;
    const topSpacer = Math.max(0, Math.round(createSubmenuTop(rootTop) + first.top + first.height / 2 - cardRect.top));
    const lastTarget = tops[tops.length - 1] || 0;
    const bottomSpacer = Math.max(0, Math.ceil(lastTarget + view.clientHeight - card.offsetHeight - topSpacer));
    setCreateGeom(prev => prev.topSpacer === topSpacer && prev.bottomSpacer === bottomSpacer ? prev : { topSpacer, bottomSpacer });
    view.scrollTop = 0;
  }, [paneMenu?.sub, paneMenu?.x, paneMenu?.y, func.name]);
  useEffect(() => {
    const view = createViewRef.current; if (paneMenu?.sub !== 'create' || !view) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault(); e.stopPropagation();
      const tops = createRowTopsRef.current; if (!tops.length) return;
      const dir = e.deltaY > 0 ? 1 : e.deltaY < 0 ? -1 : 0; if (!dir) return;
      let current = 0, best = Infinity;
      for (let i = 0; i < tops.length; i++) { const d = Math.abs(view.scrollTop - tops[i]!); if (d < best) { best = d; current = i; } }
      view.scrollTop = tops[Math.max(0, Math.min(tops.length - 1, current + dir))]!;
    };
    // While this second-level menu is open, capture the wheel anywhere in the window. In
    // particular the pointer may still rest on the first-level "新增变量/函数/结构体" row that
    // opened it; the wheel must move the open second-level card, never zoom the canvas.
    window.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', handleWheel, true);
  }, [paneMenu?.sub, paneMenu?.x, paneMenu?.y, func.name, createGeom.topSpacer, createGeom.bottomSpacer]);

  if (!tabs.length || !func) {
    return <div className="flow-wrap"><div className="canvas-empty"><div className="empty-icon">◇→●</div><b>还没有可显示的流程图</b><p>在左侧写下 C 代码，FlowC 会为每个函数生成一张结构化流程图。</p></div></div>;
  }
  const hint = isEditable ? '拖拽、右键或双击编辑 · 修改自动生成 C' : (activeTab.lib ? '自定义库函数图 · 只读，可拖动节点排版查看（修改请进库编辑器）' : '源码正在同步或存在错误 · 流程图暂时只读并保留上一次有效版本；修正源码后自动恢复编辑');
  const paneOpensLeft = Boolean(paneMenu && paneMenu.x + 902 > window.innerWidth - 8);
  const paneRootPos = paneMenu ? placePaneRootMenu(paneMenu.x, paneMenu.y) : { left: 8, top: 8 };
  const paneRootLeft = paneRootPos.left;
  // The root's top-left passes the pointer toward the upper-left by 8px, so the cursor rests just
  // inside the menu padding (never on the border). Deeper columns inherit this actual root top.
  const paneBaseTop = paneRootPos.top;
  const paneDir = paneOpensLeft ? 'left' : 'right';
  const paramPreview = fnDeclare && fnDeclare.params.length ? fnDeclare.params.map((p, i) => `${p.type} ${p.name.trim() || `param${i + 1}`}`).join(', ') : 'void';
  const declTypeOptions = graphAwareTypeOptions(graph), fnTypeOptions = graphAwareTypeOptions(graph, true);
  const structMemberTypeOptions = [...declTypeOptions, ...declTypeOptions.filter(t => !t.endsWith('*') && t !== 'void').map(t => `${t} *`)];
  return (
    <div className={`flow-wrap ${props.compact ? 'compact' : ''}`}>
      {!props.hideTabs && <div className="func-tabs" role="tablist">
        <span className="tabs-caption">函数图</span>
        {props.onBackToFunctions && <button className="func-tab overview-back-tab" onClick={() => { setCtxMenu(null); setPalette(null); props.onBackToFunctions!(); }} title="返回程序函数节点总览（每个函数是一张节点卡片）"><span className="func-glyph">⌂</span>函数图总览</button>}
        {tabs.map(({ f, lib }) => {
          const active = f.name === func.name;
          return <button key={f.name} role="tab" aria-selected={active} className={`func-tab ${active ? 'active' : ''} ${lib ? 'lib' : ''}`} onClick={() => { setCtxMenu(null); props.onActiveFunction(f.name); }} title={`${f.ret} ${f.name}(${f.params.join(', ')})`}>
            <span className="func-glyph">ƒ</span><span className="func-tab-name">{f.name}</span>{lib && <span className="lib-badge">库</span>}
            {snapshot?.nodeId?.startsWith(f.name + '#') && <span className="tab-running-dot" title="当前执行帧所在函数" />}
          </button>;
        })}
        <span className="tabs-spacer" />
        <span className="tabs-count">{func.nodes.length} 节点 · {func.edges.length} 控制边 · {(func.dataEdges || []).length} 赋值线</span>
      </div>}
      {!props.hidePreproc && <PreprocBar preproc={safePreproc(graphWithPreproc)} libs={libs} editable={editable} graph={graphWithPreproc} onGraphChange={changePreproc} onLibsChanged={props.onLibsChanged || (() => undefined)} onToast={onToast} />}
            {isEditable && <div className="decl-toolbar"><button className="decl-add-btn" data-testid="add-decl-btn" onClick={openNewDecl}><span className="decl-add-plus">☰</span>变量声明列表{ (func.decls || []).length > 0 && <span className="decl-count-badge">{func.decls.length}</span>}</button><button className="decl-add-btn struct-declare-btn" data-testid="declare-struct-btn" title="新增结构体声明" onClick={() => setStructEdit(newStructDraft())}><span className="struct-declare-glyph">struct</span>结构体声明{ (graph.structs || []).length > 0 && <span className="decl-count-badge">{graph.structs!.length}</span>}</button><button className="decl-add-btn fn-declare-btn" data-testid="declare-function-btn" onClick={() => setFnDeclare({ ret: 'int', name: '', params: [], error: '' })}><span className="fn-declare-glyph">ƒ</span>函数声明</button><span className="decl-toolbar-hint">双击声明可编辑</span></div>}
      <div className="flow-stage" onClick={() => { setCtxMenu(null); setEdgeMenu(null); setDeclMenu(null); }}>
        <WirePreviewContext.Provider value={wireDrag?.previewOrigin ? { ...wireDrag.previewOrigin, pointer: wirePointerFlow || undefined } : null}>
        <ReactFlow
          key={`${func.name}|${idSignature}|${declSignature}|${(graph.structs || []).map(s => `${s.tag}(${s.members.map(m => m.type + ' ' + m.name).join(',')})`).join(';')}`}
          nodes={rfNodes} edges={rfEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
    onNodesChange={onNodesChange} onNodeDragStop={onNodeDragStop} onConnect={onConnect} onConnectStart={(e, p) => beginWireDrag(e, p as any)} onConnectEnd={(e) => { void finishWireDrag(e); }}
          connectionMode={ConnectionMode.Loose} connectionRadius={wireDrag ? 0 : 20} connectionLineComponent={WireConnectionPreview}
          onNodeDoubleClick={(_e, n) => { if (n.type !== 'declNode') return; if (!isEditable) { onToast(activeTab.lib ? '自定义库函数图只读：变量声明请进入「库编辑器」修改' : '源码正在同步或存在错误：修正源码后流程图自动恢复编辑'); return; } openEditDecl(); }}
          onNodeClick={(_e, n) => { setSelectedNodeId(n.id); setSelectedEdgeId(null); }}
          onEdgeClick={(_e, e) => setSelectedEdgeId(e.id)}
          onPaneClick={() => { setCtxMenu(null); setEdgeMenu(null); setDeclMenu(null); setSelectedNodeId(null); setSelectedEdgeId(null); setPalette(null); setPaneMenu(null); }} onNodeContextMenu={(e, n) => { e.preventDefault(); if (n.type === 'declNode') { if (!isEditable) { onToast(activeTab.lib ? '自定义库函数图只读：请进入「库编辑器」修改' : 'C2F 只读：切到 F2C 后可编辑 / 删除变量声明'); return; } setCtxMenu(null); setEdgeMenu(null); setPalette(null); setDeclMenu({ ...clampedMenu(e.clientX, e.clientY, 180), index: null }); return; } if (!isEditable) { onToast(activeTab.lib ? '自定义库函数图只读：请进入「库编辑器」修改' : 'C2F 只读：可拖动节点调整布局，但不能修改节点。编辑请手动切换到 F2C'); return; } setDeclMenu(null); setEdgeMenu(null); setSelectedEdgeId(null); setCtxMenu({ ...clampedMenu(e.clientX, e.clientY, 300), nodeId: n.id }); setPalette(null); }}
          onEdgeContextMenu={(e, edge) => { e.preventDefault(); if (!isEditable) { onToast('源码正在同步或存在错误：流程图暂时只读，修正源码后自动恢复编辑'); return; } setCtxMenu(null); setDeclMenu(null); setPalette(null); setSelectedEdgeId(edge.id); const dataEdge = (func.dataEdges || []).find(x => x.from === edge.source && x.to === edge.target && x.fromPort === (edge.sourceHandle || 'value') && (x.toPort || 'value') === (edge.targetHandle || 'value')); if (dataEdge) { setSelectedNodeId(null); setEdgeMenu({ ...clampedMenu(e.clientX, e.clientY, 230), edge: { from: dataEdge.from, fromPort: dataEdge.fromPort, to: dataEdge.to, toPort: dataEdge.toPort || 'value' }, data: true, dataKind: dataEdge.fromPort === 'bool' ? 'bool' : 'numeric' }); return; } const ge = func.edges.find(x => x.from === edge.source && (x.uiFrom || x.fromPort) === edge.sourceHandle && x.to === edge.target && (x.uiTarget || 'in') === (edge.targetHandle || 'in')); if (ge) { setSelectedNodeId(null); setEdgeMenu({ ...clampedMenu(e.clientX, e.clientY, 220), edge: { from: ge.from, fromPort: ge.fromPort, to: ge.to } }); } }}
          onPaneContextMenu={(e) => { e.preventDefault(); if (!isEditable) { onToast(activeTab.lib ? '自定义库函数图只读：请进入「库编辑器」修改；可拖动节点排版查看' : '源码正在同步或存在错误：流程图暂时只读，修正源码后自动恢复编辑'); return; } setCtxMenu(null); setEdgeMenu(null); setDeclMenu(null); setPalette(null); setPaneMenu({ x: e.clientX, y: e.clientY, sub: null }); }}
          nodesDraggable={isEditable || Boolean(props.onUiPositions)} nodesConnectable={isEditable} elementsSelectable={true} deleteKeyCode={null}
          fitView fitViewOptions={{ padding: 0.22, minZoom: 0.42, maxZoom: 1.08 }} minZoom={0.25} maxZoom={1.7}
          proOptions={{ hideAttribution: true }} selectionOnDrag={false} panOnScroll={false} zoomOnScroll={true} zoomOnDoubleClick={false}
          defaultEdgeOptions={{ type: 'flowEdge' }} colorMode="light"
        >
          <FlowArrowMarker /><Background variant={BackgroundVariant.Dots} gap={22} size={1.25} color="#cbd5e1" />
          <Controls showInteractive={false} position="bottom-right" />
        </ReactFlow>
        </WirePreviewContext.Provider>
        <div className={`canvas-hint ${isEditable ? 'editable' : 'readonly'}`}>{isEditable ? '✎ ' : '🔒 '}{hint}</div>
        {snapshot?.phase && snapshot.nodeId?.startsWith(func.name + '#') && <div className="phase-badge">for 相位 · {snapshot.phase === 'ENTER' ? 'ENTER 初始化/判断' : snapshot.phase === 'AFTER_BODY' ? 'AFTER_BODY 步进' : snapshot.phase === 'AFTER_STEP' ? 'AFTER_STEP 判断' : snapshot.phase === 'TEST' ? 'TEST 条件判断' : snapshot.phase}</div>}

        {palette && !paneMenu && <NodePalette x={palette.x} y={palette.y} categories={buildFlowCatalog(libs, graph, func)} title={palette.edge ? `在线上插入节点 · ${func.name}` : `添加自由节点 · ${func.name}`} hint={palette.edge ? `将插入到连线 ${palette.edge.from}.${palette.edge.fromPort} → ${palette.edge.to}（「变量声明 / 初始化」会到入口上方；赋值节点自动接入控制链，再选变量并连接值；变量节点仍是自由的值目标）` : '节点居中出现在右键位置、不自动连线。新增「赋值」节点后在节点内选变量，再从值源或返回值的右侧紫色 value 口连到赋值节点左侧；变量 · 赋值目标仍用于函数返回值直接赋值 ch = 调用();'} onPick={addFromPalette} onClose={() => setPalette(null)} />}
        {paneMenu && isEditable && <>
          <div className="pane-menu-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) { setPaneMenu(null); setPalette(null); } }} onContextMenu={e => { e.preventDefault(); setPaneMenu(null); setPalette(null); }} />
      <div className="context-menu pane-root-menu" data-testid="pane-root-menu" data-direction={paneDir} style={{ left: paneRootLeft, top: paneBaseTop, zIndex: 1700 }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
            <div className="ctx-title">画布操作 · {func.name}</div>
            <button type="button" role="menuitem" data-testid="pane-add-node" className={paneMenu.sub === 'add' ? 'active' : ''} onMouseEnter={() => activateRootSub('add')} onClick={() => activateRootSub('add')}><span>＋</span>添加节点<span className="ctx-arrow">{paneOpensLeft ? '◂' : '▸'}</span></button>
            <button type="button" role="menuitem" data-testid="pane-create-decl" className={paneMenu.sub === 'create' ? 'active' : ''} onMouseEnter={() => activateRootSub('create')} onClick={() => activateRootSub('create')}><span>＋</span>新增变量/函数/结构体<span className="ctx-arrow">{paneOpensLeft ? '◂' : '▸'}</span></button>
            <button type="button" role="menuitem" data-testid="pane-organize-nodes" onMouseEnter={() => { if (paneMenu.sub) { setPalette(null); setPaneMenu({ ...paneMenu, sub: null }); } }} onClick={() => organizeNodes()}><span>⌗</span>整理节点</button>
            <div className="ctx-sep" /><div className="ctx-note">添加节点会在右键位置创建自由节点；整理节点按自动分层重新排版。</div>
          </div>
      {paneMenu.sub === 'add' && palette && <NodePalette embedded direction={paneDir} x={palette.x} y={paneMenu.y} anchorTop={paneBaseTop} categories={buildFlowCatalog(libs, graph, func)} title={`添加节点 · 节点分类 · ${func.name}`} hint={`点击分类向${paneOpensLeft ? '左' : '右'}展开具体节点，选中即在原右键位置创建自由节点`} onPick={addFromPalette} onClose={() => { setPalette(null); setPaneMenu({ ...paneMenu, sub: null }); }} />}
      {paneMenu.sub === 'create' && <div className="pane-create-shell" data-direction={paneDir} style={{ left: paneOpensLeft ? Math.max(8, paneRootLeft - 8 - 196) : Math.max(8, Math.min(paneRootLeft + 238 + 8, window.innerWidth - 196 - 8)), top: createSubmenuTop(paneBaseTop), zIndex: 1702 }}>
            <div ref={createViewRef} className="pane-create-viewport" data-testid="pane-create-viewport" style={{ top: -createSubmenuTop(paneBaseTop), height: window.innerHeight }}>
              <div className="palette-flyout-tail" aria-hidden="true" style={{ height: createGeom.topSpacer }} />
              <div ref={createCardRef} className="context-menu pane-create-menu pane-create-card" data-testid="pane-create-menu" data-direction={paneDir} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
                <button type="button" data-testid="pane-create-variable" onClick={() => { setPaneMenu(null); openNewDecl(); }}><span>𝑥</span>新增变量声明</button>
                <button type="button" data-testid="pane-create-function" onClick={() => { setPaneMenu(null); setFnDeclare({ ret: 'int', name: '', params: [], error: '' }); }}><span>ƒ</span>新增函数声明</button>
            <button type="button" data-testid="pane-create-struct" onClick={() => { setPaneMenu(null); setStructEdit(newStructDraft()); }}><span>struct</span>新增结构体声明</button>
              </div>
              <div className="palette-flyout-tail" aria-hidden="true" style={{ height: createGeom.bottomSpacer }} />
            </div>
          </div>}
        </>}

        {ctxMenu && isEditable && <div className="context-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
          <div className="ctx-title">节点 {ctxMenu.nodeId}</div>
          <button onClick={() => { const id = ctxMenu.nodeId; setCtxMenu(null); openEdit(id); }}><span>✎</span>编辑文本…</button>
        {['if', 'for'].includes(func.nodes.find(n => n.id === ctxMenu.nodeId)?.kind || '') && <button data-testid="if-toggle-display" onClick={() => { void toggleIfDisplay(ctxMenu.nodeId); }}><span>{ifHasExternalBool(func, ctxMenu.nodeId) ? '▾' : '▸'}</span>{ifHasExternalBool(func, ctxMenu.nodeId) ? '切换为内部条件显示' : '切换为外部布尔显示'}</button>}
          <div className="ctx-sep" />
          <button className="danger" onClick={() => deleteFromMenu(ctxMenu.nodeId)}><span>✕</span>删除节点（同时移除相连连线）</button>
        </div>}
        {edgeMenu && isEditable && <div className="context-menu edge-context-menu" data-testid="edge-menu" style={{ left: edgeMenu.x, top: edgeMenu.y }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
          {edgeMenu.data ? <div className="ctx-title">{edgeMenu.dataKind === 'bool' ? '布尔连线' : '数值 / 赋值连线'} · {func.nodes.find(n => n.id === edgeMenu.edge.from)?.stmt || func.nodes.find(n => n.id === edgeMenu.edge.from)?.logicOp || edgeMenu.edge.from} → {func.nodes.find(n => n.id === edgeMenu.edge.to)?.expr || func.nodes.find(n => n.id === edgeMenu.edge.to)?.cond || edgeMenu.edge.to}</div>
            : <div className="ctx-title">连线 · {edgeMenu.edge.from}.{edgeMenu.edge.fromPort} → {edgeMenu.edge.to}</div>}
          {!edgeMenu.data && <button data-testid="insert-on-edge" onClick={() => { const picked = edgeMenu; setEdgeMenu(null); setPalette({ x: picked.x, y: picked.y, edge: picked.edge }); }}><span>＋</span>在线上插入节点…</button>}
            <button className="danger" data-testid="delete-edge-menu" onClick={() => deleteEdge(edgeMenu.edge, !!edgeMenu.data)}><span>✕</span>{edgeMenu.dataKind === 'bool' ? '删除这条布尔连线' : edgeMenu.data ? '删除这条数值连线' : '删除这条连线'}</button>
        <div className="ctx-sep" /><div className="ctx-note">{edgeMenu.dataKind === 'bool' ? '删除只拔掉连线：IF / for 恢复显示并可编辑内部条件，不再算外显；判断/逻辑三角和值源保留，可从右侧实心蓝口重新接入。' : edgeMenu.data ? '数值连线可直接删除，也可从左侧数值输入口拖下并重接；删除不校验剩余结构。' : '删除仅移除这条边，不校验剩余结构；运行前统一校验。'}</div>
        </div>}
        {declMenu && isEditable && <div className="context-menu" data-testid="decl-menu" style={{ left: declMenu.x, top: declMenu.y }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
          <div className="ctx-title">变量声明列表 · {(func.decls || []).length} 项</div>
          <button data-testid="edit-decl-list" onClick={openNewDecl}><span>✎</span>编辑整组变量声明…</button>
          <div className="ctx-sep" />
          <button className="danger" data-testid="delete-decl-menu" onClick={() => deleteAllDecls()}><span>✕</span>清空变量声明列表</button>
          <div className="ctx-sep" /><div className="ctx-note">整组声明在函数入口按列表顺序生效，不占用控制流连线；单行删除可点列表中的 × 或双击整组编辑。</div>
        </div>}

        {editing && <div className="node-edit-backdrop" onClick={() => !saving && setEditing(null)}>
          <div className={`node-edit-modal ${editing.formatArgs ? 'format-edit-modal' : ''}`} onClick={e => e.stopPropagation()}>
            <div className="modal-head"><div><div className="eyebrow">编辑节点 · {editing.kind}</div><h3>{editing.nodeId}</h3></div><button className="icon-btn" onClick={() => setEditing(null)} disabled={saving}>×</button></div>
            <div className="modal-body">
              {editing.formatArgs && <>
                <div className="call-arg-head"><span className="call-arg-fn mono">{editing.formatArgs.callee}(</span><span className="call-arg-subtitle">格式化调用 · 按参数列表逐行填写</span><span className="call-arg-close mono">)</span></div>
                <FormatArgsEditor callee={editing.formatArgs.callee} format={editing.formatArgs.format} parts={editing.formatArgs.parts} fixed={editing.formatArgs.fixed} rows={editing.formatArgs.rows} onAdd={addFormatParameter} onTemplateChange={changePrintfTemplate}
                  onFixedChange={fixed => { setEditError(''); setEditing({ ...editing, formatArgs: { ...editing.formatArgs!, fixed } }); }}
                  onRowsChange={updateFormatRows} />
                <div className="call-arg-preview"><span>生成 C 调用预览</span><code className="mono" data-testid="format-preview">{buildCallExpression(editing.formatArgs.callee, [...editing.formatArgs.fixed.map(r => r.value.trim()), editing.formatArgs.format.trim(), ...editing.formatArgs.rows.map(r => formatArgumentExpression(editing.formatArgs!.callee, r))])}</code></div>
              </>}
              {editing.callArgs && <div className="call-arg-editor" data-testid="call-args-editor">
                <div className="call-arg-head"><span className="call-arg-fn mono">{editing.callArgs.callee}(</span><span className="call-arg-subtitle">按形参逐项填写实参</span><span className="call-arg-close mono">)</span></div>
                <div className="call-arg-list">
                  {editing.callArgs.params.map((p, i) => <label className="call-arg-field" key={p.name + ':' + i} data-param-name={p.name}>
                    <span className="call-arg-label"><span className="var-name mono" data-testid="call-param-name">{p.name}</span><span className="type-badge" data-testid="call-param-type" title={p.type}>{p.type}</span></span>
                    <input className="mono call-arg-input" data-testid="call-arg-input" data-param-name={p.name} data-param-type={p.type} spellCheck={false} autoFocus={i === 0} value={editing.callArgs!.values[i] ?? ''} placeholder={p.type.includes('*') ? '实参表达式，例如 0 或数组名' : '实参表达式，例如 1 或 x + 2'} onChange={e => setEditing({ ...editing, callArgs: { ...editing.callArgs!, values: editing.callArgs!.values.map((v, k) => k === i ? e.target.value : v) } })} onKeyDown={handleNodeFieldEnter} />
                  </label>)}
                </div>
                <div className="call-arg-preview"><span>调用预览</span><code className="mono" data-testid="call-preview">{buildCallExpression(editing.callArgs.callee, editing.callArgs.values)}</code></div>
              </div>}
              {editing.assignTargets && <div className="assign-target-editor" data-testid="assign-target-editor">
                <label className="field"><span>选择赋值目标变量（已声明变量与结构体成员，显示为「类型 变量名」）</span><select className="assign-edit-select mono" autoFocus value={editing.values.expr || ''} onChange={e => setEditing({ ...editing, values: { ...editing.values, expr: e.target.value, targetType: editing.assignTargets!.find(v => v.name === e.target.value)?.type || '' } })}>
                  {!(editing.values.expr || '') && <option value="">请选择变量…</option>}
                  {!!editing.values.expr && !editing.assignTargets.some(v => v.name === editing.values.expr) && <option value={editing.values.expr}>{editing.values.targetType || '目标'} · {editing.values.expr}（当前目标）</option>}
                  {editing.assignTargets.map(v => <option key={v.name} value={v.name}>{v.type} · {v.name}</option>)}
                </select></label>
                <div className="assign-edit-preview"><span>节点内显示预览</span><div><span className="assign-glyph" aria-hidden="true">=</span><code className="assign-node-name mono">{editing.values.expr || '未选择变量'}</code>{!!editing.values.expr && <span className="assign-node-type">{editing.values.targetType || '变量'}</span>}</div></div>
              </div>}
              {editing.fields.map(f => <label key={f.key as string} className="field"><span>{f.label}</span><textarea className="mono" rows={f.key === 'stmt' ? 3 : 2} spellCheck={false} value={editing.values[f.key as string] ?? ''} placeholder={f.placeholder} onChange={e => setEditing({ ...editing, values: { ...editing.values, [f.key as string]: e.target.value } })} onKeyDown={handleNodeFieldEnter} /></label>)}
              {editError && <div className="inline-error">⚠ {editError}</div>}
              <div className="modal-tip">{editing.formatArgs ? <><code>{editing.formatArgs.callee}</code> 的格式字符串单独填写；下面的参数列表只放它的占位参数，不显示行号，也不把格式串算作参数。<code>scanf</code> 的 <code>%d</code> 自动生成 <code>int n</code>（不是指针类型，也不用写 &amp;），生成 C 时自动还原 <code>scanf("%d", &amp;n)</code>；<code>printf/sprintf/snprintf</code> 的占位参数直接填值或表达式。类型由占位符自动生成并保留下拉可调；<code>sprintf/snprintf</code> 的目标缓冲区 / 长度是独立固定参数。保存时按「固定参数 → 格式字符串 → 占位参数」顺序生成完整调用。</> : editing.assignTargets ? <>赋值节点在控制流中执行，采用与变量节点相同的横向样式：左侧等号方块、中间完整变量名、右侧类型徽标（不使用省略号）。这里只修改变量目标，不改变已连接的值来源；保存后自动生成 <code>变量 = 值;</code> 并同步 C。</> : editing.callArgs ? <>保存时按形参顺序还原成 <code>{editing.callArgs.callee}(实参…)</code>。编辑阶段不拦截；可继续改，运行 / 单步前再统一校验实参数量、表达式与结构。</> : <>保存会直接更新当前流程图；编辑阶段不校验、不强制连线，运行 / 单步前统一校验结构与表达式。能生成 C 时代码预览自动同步。</>}</div>
            </div>
            <div className="modal-foot"><button className="btn ghost" onClick={() => setEditing(null)} disabled={saving}>取消</button><button className="btn primary" onClick={saveEdit} disabled={saving}>{saving ? '保存中…' : '保存节点'}</button></div>
          </div>
        </div>}
        {declEdit && <div className="node-edit-backdrop" onClick={() => !saving && setDeclEdit(null)}>
          <div className="node-edit-modal decl-edit-modal" data-testid="decl-edit-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-head"><div><div className="eyebrow">统一工作区 · 变量声明列表</div><h3>整组编辑函数局部变量（{declEdit.rows.length} 项）</h3></div><button className="icon-btn" onClick={() => setDeclEdit(null)} disabled={saving}>×</button></div>
            <div className="modal-body">
              <div className="decl-list-editor" data-testid="decl-list-editor">
                {declEdit.rows.length > 0 && <div className="decl-draft-head"><span>#</span><span>数据类型</span><span>变量名（数组可写 a[10]）</span><span>初始值（留空不初始化）</span><span>操作</span></div>}
                {declEdit.rows.map((row, i) => {
                  const update = (patch: Partial<DeclDraftRow>) => setDeclEdit({ ...declEdit, rows: declEdit.rows.map(r => r.id === row.id ? { ...r, ...patch } : r), error: '' });
                  const move = (d: number) => { const a = [...declEdit.rows]; [a[i], a[i + d]] = [a[i + d]!, a[i]!]; setDeclEdit({ ...declEdit, rows: a, error: '' }); };
                  return <div className="decl-draft-row" data-testid="decl-draft-row" data-draft-id={row.id} key={row.id}>
                    <span className="decl-draft-order">{i + 1}</span>
                    <TypeSelect value={row.type} options={declTypeOptions} onChange={v => update({ type: v })} testId="decl-type" className="decl-type-select" label={`第 ${i + 1} 行变量数据类型`} title="选择变量数据类型" />
                    <input className="mono decl-draft-input" data-testid="decl-name" autoFocus={i === 0} spellCheck={false} placeholder="例如 count 或 a[10]" value={row.name} onChange={e => update({ name: e.target.value })} aria-label={`第 ${i + 1} 行变量名`} />
                    <input className="mono decl-draft-input decl-init" data-testid="decl-init" spellCheck={false} placeholder="留空不初始化；如 5、x + 1、{0}" value={row.init} onChange={e => update({ init: e.target.value })} aria-label={`第 ${i + 1} 行初始值`} />
                    <div className="decl-draft-actions"><button type="button" data-testid="decl-row-up" disabled={i === 0} onClick={() => move(-1)} title="上移这一行" aria-label={`上移第 ${i + 1} 行`}>↑</button><button type="button" data-testid="decl-row-down" disabled={i === declEdit.rows.length - 1} onClick={() => move(1)} title="下移这一行" aria-label={`下移第 ${i + 1} 行`}>↓</button><button type="button" className="danger-text" data-testid="decl-row-remove" onClick={() => setDeclEdit({ ...declEdit, rows: declEdit.rows.filter(r => r.id !== row.id), error: '' })} title="从列表删除这一行" aria-label={`删除第 ${i + 1} 行变量`}>×</button></div>
                  </div>;
                })}
                {declEdit.rows.length === 0 && <div className="decl-list-empty">列表为空，函数将没有局部变量声明。</div>}
                <button type="button" className="decl-row-add" data-testid="decl-row-add" onClick={() => setDeclEdit({ ...declEdit, rows: [...declEdit.rows, nextDeclDraftRow(func, declEdit.rows)], error: '' })}><span>＋</span> 添加变量</button>
              </div>
              {declEdit.error && <div className="inline-error">⚠ {declEdit.error}</div>}
              <div className="decl-edit-preview"><span>将按列表顺序生成的变量声明</span><code className="mono" data-testid="decl-list-preview">{declEdit.rows.length ? declEdit.rows.map(r => buildDeclaration(r.type, r.name.trim() || 'x', r.init)).join('\n') : '（无局部变量声明）'}</code></div>
              <div className="modal-tip">一个函数的全部局部变量合并为同一张列表：按行选择类型、填写名称与初始值，支持添加 / 删除 / 上下移动；保存一次即整组写回函数开头并同步全部 C 源码。初始值留空只生成声明不补 0；数组维度写在名称里；struct / typedef 选项来自当前图。</div>
            </div>
            <div className="modal-foot"><button className="btn ghost" data-testid="decl-cancel" onClick={() => setDeclEdit(null)} disabled={saving}>取消</button><button className="btn primary" data-testid="decl-save" onClick={saveDecl} disabled={saving}>{saving ? '保存中…' : `保存声明列表（${declEdit.rows.length}）`}</button></div>
          </div>
        </div>}
        {structEdit && <div className="node-edit-backdrop" onClick={() => !saving && setStructEdit(null)}>
          <div className="node-edit-modal struct-edit-modal" data-testid="struct-edit-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-head"><div><div className="eyebrow">统一工作区 · 新增结构体声明</div><h3>添加 struct 定义（{structEdit.rows.length} 个成员）</h3></div><button className="icon-btn" onClick={() => setStructEdit(null)} disabled={saving}>×</button></div>
            <div className="modal-body">
              <label className="field"><span>结构体标签 tag（定义后生成 struct 标签）</span><input className="mono" data-testid="struct-tag-input" autoFocus value={structEdit.tag} spellCheck={false} placeholder="例如 Point" onChange={e => setStructEdit({ ...structEdit, tag: e.target.value, error: '' })} /></label>
              <div className="field"><span>成员列表 · 逐行选择数据类型并填写成员名；支持嵌套 struct / 指针 / 数组</span>
                <div className="decl-list-editor struct-member-editor" data-testid="struct-members-editor">
                  {structEdit.rows.length > 0 && <div className="decl-draft-head struct-draft-head"><span>#</span><span>数据类型</span><span>成员名（数组可写 samples[3]）</span><span>操作</span></div>}
                  {structEdit.rows.map((row, i) => {
                    const update = (patch: Partial<StructMemberDraftRow>) => setStructEdit({ ...structEdit, rows: structEdit.rows.map(r => r.id === row.id ? { ...r, ...patch } : r), error: '' });
                    const move = (d: number) => { const a = [...structEdit.rows]; [a[i], a[i + d]] = [a[i + d]!, a[i]!]; setStructEdit({ ...structEdit, rows: a, error: '' }); };
                    return <div className="decl-draft-row struct-draft-row" data-testid="struct-member-draft-row" data-draft-id={row.id} key={row.id}>
                      <span className="decl-draft-order">{i + 1}</span>
                      <TypeSelect value={row.type} options={structMemberTypeOptions} onChange={v => update({ type: v })} testId="struct-member-type" className="decl-type-select" label={`第 ${i + 1} 行成员数据类型`} title="选择成员数据类型（含结构体及指针）" />
                      <input className="mono decl-draft-input" data-testid="struct-member-name" spellCheck={false} placeholder="例如 start 或 samples[3]" value={row.name} onChange={e => update({ name: e.target.value })} aria-label={`第 ${i + 1} 行成员名`} />
                      <div className="decl-draft-actions"><button type="button" data-testid="struct-member-up" disabled={i === 0} onClick={() => move(-1)} title="上移这个成员" aria-label={`上移第 ${i + 1} 行`}>↑</button><button type="button" data-testid="struct-member-down" disabled={i === structEdit.rows.length - 1} onClick={() => move(1)} title="下移这个成员" aria-label={`下移第 ${i + 1} 行`}>↓</button><button type="button" className="danger-text" data-testid="struct-member-remove" onClick={() => setStructEdit({ ...structEdit, rows: structEdit.rows.filter(r => r.id !== row.id), error: '' })} title="从列表删除这个成员" aria-label={`删除第 ${i + 1} 行成员`}>×</button></div>
                    </div>;
                  })}
                  {structEdit.rows.length === 0 && <div className="decl-list-empty">成员列表为空，请添加至少一个成员。</div>}
                  <button type="button" className="decl-row-add" data-testid="struct-member-add" onClick={() => setStructEdit({ ...structEdit, rows: [...structEdit.rows, nextStructMemberDraftRow(structEdit.rows)], error: '' })}><span>＋</span> 添加成员</button>
                </div>
              </div>
              {structEdit.error && <div className="inline-error">⚠ {structEdit.error}</div>}
              <div className="decl-edit-preview"><span>将新增的结构体声明</span><code className="mono" data-testid="struct-create-preview">{`struct ${structEdit.tag.trim() || 'Tag'} {\n${structEdit.rows.map(r => `    ${structDraftDeclaration(r.type, r.name)};`).join('\n')}\n};`}</code></div>
              <div className="modal-tip">逐行选择成员类型、填写成员名，可添加、删除和上下调整顺序；成员名带 [n] 时生成数组成员，选择「struct 名称 *」可声明嵌套结构体指针。保存后直接加入程序图并同步 C 与结构体卡；运行前仍统一校验。</div>
            </div>
            <div className="modal-foot"><button className="btn ghost" data-testid="struct-create-cancel" onClick={() => setStructEdit(null)} disabled={saving}>取消</button><button className="btn primary" data-testid="struct-create-save" onClick={saveStruct} disabled={saving}>{saving ? '保存中…' : '添加结构体定义'}</button></div>
          </div>
        </div>}
        {fnDeclare && <div className="node-edit-backdrop" onClick={() => !saving && setFnDeclare(null)}>
          <div className="node-edit-modal fn-declare-modal" data-testid="fn-declare-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-head"><div><div className="eyebrow">F2C · 函数声明</div><h3>声明函数并自动新增定义页</h3></div><button className="icon-btn" onClick={() => setFnDeclare(null)} disabled={saving}>×</button></div>
            <div className="modal-body">
              <div className="new-fn-row">
                <label className="field compact"><span>返回类型 ret（下拉选择）</span><TypeSelect value={fnDeclare.ret} options={fnTypeOptions} onChange={v => setFnDeclare({ ...fnDeclare, ret: v, error: '' })} testId="fn-declare-ret" label="返回类型" title="选择函数返回类型" /></label>
                <label className="field compact grow"><span>函数名 name</span><input className="mono" data-testid="fn-declare-name" value={fnDeclare.name} spellCheck={false} onChange={e => setFnDeclare({ ...fnDeclare, name: e.target.value, error: '' })} placeholder="例如 readInt" /></label>
              </div>
              <ParamRowsEditor rows={fnDeclare.params} onChange={params => setFnDeclare({ ...fnDeclare, params, error: '' })} typeOptions={fnTypeOptions} />
              {fnDeclare.error && <div className="inline-error">⚠ {fnDeclare.error}</div>}
              <div className="fn-declare-preview"><span>将声明并创建定义页</span><code className="mono">{(fnDeclare.ret || 'void').trim() || 'void'} {(fnDeclare.name || 'new_function').trim()}({paramPreview}) {'{'} 开始 → 结束 {'}'}</code></div>
              <div className="modal-tip">函数声明会在「函数图」栏自动新增同名定义页签并立即进入该页，页内是 start → end 骨架；原函数页仍保留在页签栏，之后可切回或切到「函数图总览」。提交后同步生成定义骨架 C 代码；函数体可继续用节点自由编辑，运行前统一校验。</div>
            </div>
            <div className="modal-foot"><button className="btn ghost" data-testid="fn-declare-cancel" onClick={() => setFnDeclare(null)} disabled={saving}>取消</button><button className="btn primary" data-testid="fn-declare-confirm" onClick={saveFnDeclaration} disabled={saving}>{saving ? '创建中…' : '声明并新增定义页'}</button></div>
          </div>
        </div>}
      </div>
    </div>
  );
}

export default function FlowCanvas(props: Props) {
  return <ReactFlowProvider><FlowCanvasInner {...props} /></ReactFlowProvider>;
}
