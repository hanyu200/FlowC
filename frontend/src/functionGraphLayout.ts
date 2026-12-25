/**
 * Function-call graph layout for the overview canvas.
 *
 * A plain dagre layout is a good start, but a call graph has lots of shared callees
 * (printf, abs, ...), long edges and recursion.  This module implements the classic
 * layered (Sugiyama-style) pipeline explicitly so we can minimise line crossings:
 *
 *   1. remove self loops / DFS back edges, assign call-depth ranks;
 *   2. split long forward edges into virtual items and order every layer with
 *      barycenter sweeps + deterministic local improvement (relocate / swap);
 *   3. place nodes in columns and give every incident edge its own ordered port slot;
 *   4. route adjacent calls as smooth cubic curves and long / back calls through
 *      dedicated lanes outside the node rows, so they no longer cut through cards.
 */
import type { CallGraphEdge, CallGraphNode, FunctionCallGraph } from './graphOps';

export interface Point { x: number; y: number; }
export const FN_DIMS: Record<string, { w: number; h: number }> = { entry: { w: 300, h: 142 }, user: { w: 292, h: 134 }, library: { w: 292, h: 134 }, builtin: { w: 248, h: 106 } };
export function fnDims(n: Pick<CallGraphNode, 'category'>) { return FN_DIMS[n.category] || FN_DIMS.user; }

export type CallEdgeRoute = 'direct' | 'top' | 'bottom';
export interface CallEdgeGeometry { sourceDy: number; targetDy: number; route: CallEdgeRoute; routeY?: number; }
export interface CallGraphLayout {
  positions: Record<string, Point>;
  edges: Record<string, CallEdgeGeometry>;
  stats: { crossings: number; layers: number; longEdges: number; backEdges: number; width: number; height: number; };
}

interface ChainEdge { a: string; b: string; boundary: number; }
interface LayerItem { key: string; real: boolean; }
interface Ordering { order: LayerItem[][]; crossings: number; span: number; }

function emptyLayout(cg: FunctionCallGraph): CallGraphLayout {
  const positions: Record<string, Point> = {};
  cg.nodes.forEach((n, i) => { positions[n.id] = { x: 30 + (i % 3) * 330, y: 30 + Math.floor(i / 3) * 180 }; });
  return { positions, edges: {}, stats: { crossings: 0, layers: 0, longEdges: 0, backEdges: 0, width: 0, height: 0 } };
}

export function layoutCallGraph(cg: FunctionCallGraph): CallGraphLayout {
  if (!cg.nodes.length) return emptyLayout(cg);
  try {
    const nodes = cg.nodes;
    const ids = nodes.map(n => n.id);
    const nodeIndex = new Map(ids.map((id, i) => [id, i]));
    const byId = new Map(nodes.map(n => [n.id, n]));
    const adjacency = new Map<string, Array<{ to: string; edgeId: string }>>();
    ids.forEach(id => adjacency.set(id, []));
    // A valid call graph normally has unique source→target edges; keep the first defensively.
    const activeEdges = cg.edges.filter(e => !e.self && e.source !== e.target && byId.has(e.source) && byId.has(e.target));
    const seen = new Set<string>();
    for (const e of activeEdges) {
      const key = `${e.source}\u0000${e.target}`; if (seen.has(key)) continue; seen.add(key);
      adjacency.get(e.source)!.push({ to: e.target, edgeId: e.id });
    }
    for (const list of adjacency.values()) list.sort((p, q) => (nodeIndex.get(p.to)! - nodeIndex.get(q.to)!) || p.edgeId.localeCompare(q.edgeId));

    // ---- 1. break cycles with a deterministic DFS; back edges are drawn as return lanes ----
    const color = new Map<string, 0 | 1 | 2>(ids.map(id => [id, 0]));
    const backIds = new Set<string>();
    const visit = (id: string) => {
      color.set(id, 1);
      for (const { to, edgeId } of adjacency.get(id)!) {
        if (color.get(to) === 1) { backIds.add(edgeId); continue; }
        if (color.get(to) === 0) visit(to);
      }
      color.set(id, 2);
    };
    const roots = [...(byId.has('main') ? ['main'] : []), ...ids.filter(id => id !== 'main')];
    for (const id of roots) if (color.get(id) === 0) visit(id);

    const forwardEdges = activeEdges.filter(e => !backIds.has(e.id));
    const backEdges = activeEdges.filter(e => backIds.has(e.id));
    const indegree = new Map<string, number>(ids.map(id => [id, 0]));
    const outForward = new Map<string, typeof forwardEdges>();
    ids.forEach(id => outForward.set(id, []));
    for (const e of forwardEdges) { indegree.set(e.target, indegree.get(e.target)! + 1); outForward.get(e.source)!.push(e); }

    // ---- 2. longest-path ranks. main is rank 0; uncalled user roots go on a separate first column ----
    const hasMain = byId.has('main');
    const rawRank = new Map<string, number>();
    const queue: string[] = [];
    for (const id of ids) if (indegree.get(id) === 0) { rawRank.set(id, id === 'main' || !hasMain ? 0 : 1); queue.push(id); }
    queue.sort((a, b) => (nodeIndex.get(a)! - nodeIndex.get(b)!));
    for (let qi = 0; qi < queue.length; qi++) {
      const u = queue[qi]!;
      for (const e of outForward.get(u)!) {
        const v = e.target;
        rawRank.set(v, Math.max(rawRank.get(v) ?? 0, (rawRank.get(u) ?? 0) + 1));
        indegree.set(v, indegree.get(v)! - 1);
        if (indegree.get(v) === 0) queue.push(v);
      }
    }
    // A defensive fallback for malformed / unusual input (should not happen after DFS).
    for (const id of ids) if (!rawRank.has(id)) rawRank.set(id, 0);
    const usedRanks = [...new Set(rawRank.values())].sort((a, b) => a - b);
    const compressed = new Map(usedRanks.map((r, i) => [r, i]));
    const rank = new Map(ids.map(id => [id, compressed.get(rawRank.get(id)!)!]));
    const maxRank = Math.max(0, ...rank.values());
    const layerIds: string[][] = Array.from({ length: maxRank + 1 }, () => []);
    for (const id of ids) layerIds[rank.get(id)!]!.push(id);
    // Keep main first inside its column; other columns keep source order (stable & predictable).
    if (hasMain) { const l = layerIds[0]!; l.sort((a, b) => (a === 'main' ? -1 : b === 'main' ? 1 : nodeIndex.get(a)! - nodeIndex.get(b)!)); }

    // ---- 3. virtual items for long edges (so they participate in crossing minimisation) ----
    const baseLayers: LayerItem[][] = layerIds.map(list => list.map(key => ({ key, real: true })));
    const chainEdges: ChainEdge[] = [];
    for (const e of forwardEdges) {
      const ru = rank.get(e.source)!; const rv = rank.get(e.target)!;
      if (rv === ru + 1) { chainEdges.push({ a: e.source, b: e.target, boundary: ru }); continue; }
      let prev = e.source;
      for (let r = ru + 1; r < rv; r++) {
        const dummy = `__virtual__|${e.id}|${r}`;
        baseLayers[r]!.push({ key: dummy, real: false });
        chainEdges.push({ a: prev, b: dummy, boundary: r - 1 }); prev = dummy;
      }
      chainEdges.push({ a: prev, b: e.target, boundary: rv - 1 });
    }
    // Group chain edges by boundary once. Ordering is only compared within a boundary.
    const boundaryEdges: ChainEdge[][] = Array.from({ length: Math.max(0, maxRank) }, () => []);
    for (const ce of chainEdges) boundaryEdges[ce.boundary]!.push(ce);

    const positionMaps = (order: LayerItem[][]) => order.map(layer => new Map(layer.map((it, i) => [it.key, i])));
    const boundaryCrossings = (maps: Map<string, number>[], r: number) => {
      const es = boundaryEdges[r] || []; const upper = maps[r]!; const lower = maps[r + 1]!; let count = 0;
      for (let i = 0; i < es.length; i++) for (let j = i + 1; j < es.length; j++) {
        const u1 = upper.get(es[i].a); const v1 = lower.get(es[i].b); const u2 = upper.get(es[j].a); const v2 = lower.get(es[j].b);
        if (u1 === undefined || v1 === undefined || u2 === undefined || v2 === undefined) continue;
        if ((u1 < u2 && v1 > v2) || (u1 > u2 && v1 < v2)) count++;
      }
      return count;
    };
    const crossingTotal = (order: LayerItem[][]) => { const maps = positionMaps(order); let n = 0; for (let r = 0; r < maxRank; r++) n += boundaryCrossings(maps, r); return n; };
    const spanTotal = (order: LayerItem[][]) => {
      const maps = positionMaps(order); let n = 0;
      for (let r = 0; r < maxRank; r++) for (const ce of boundaryEdges[r] || []) n += Math.abs((maps[r]!.get(ce.a) ?? 0) - (maps[r + 1]!.get(ce.b) ?? 0));
      return n;
    };

    const applyBarycenter = (order: LayerItem[][], r: number, fromPrev: boolean) => {
      const maps = positionMaps(order); const items = order[r]!; const n = items.length; if (n < 2) return;
      const adjacent = fromPrev ? r - 1 : r + 1; const adjItems = order[adjacent] || []; if (!adjItems.length) return;
      const adjMap = maps[adjacent]!;
      const edges = fromPrev ? boundaryEdges[r - 1] || [] : boundaryEdges[r] || [];
      const neighbors = new Map<string, string[]>();
      for (const ce of edges) { const here = fromPrev ? ce.b : ce.a; const there = fromPrev ? ce.a : ce.b; const arr = neighbors.get(here); if (arr) arr.push(there); else neighbors.set(here, [there]); }
      const currentPos = maps[r]!;
      const scored = items.map(it => {
        const ns = (neighbors.get(it.key) || []).map(x => adjMap.get(x)).filter((x): x is number => x !== undefined);
        let key: number;
        if (ns.length) key = ns.reduce((a, b) => a + b, 0) / ns.length;
        else key = n > 1 ? (currentPos.get(it.key)! / (n - 1)) * Math.max(1, adjItems.length - 1) : 0;
        return { it, key, old: currentPos.get(it.key)! };
      });
      scored.sort((a, b) => (a.key - b.key) || (a.old - b.old));
      order[r] = scored.map(s => s.it);
    };
    const barycenterOrder = (seed: LayerItem[][]) => {
      const order = seed.map(layer => [...layer]);
      for (let pass = 0; pass < 8; pass++) {
        if (pass % 2 === 0) for (let r = 1; r <= maxRank; r++) applyBarycenter(order, r, true);
        else for (let r = maxRank - 1; r >= 0; r--) applyBarycenter(order, r, false);
      }
      for (let r = 1; r <= maxRank; r++) applyBarycenter(order, r, true);
      return order;
    };
    const totalItems = baseLayers.reduce((n, l) => n + l.length, 0);
    const allowedRelocate = totalItems <= 72 && chainEdges.length <= 150;
    const localImprove = (start: LayerItem[][]): Ordering => {
      const order = start.map(layer => [...layer]); let current = crossingTotal(order);
      const passes = allowedRelocate ? 18 : 6;
      for (let pass = 0; pass < passes; pass++) {
        let changed = false;
        for (let r = 0; r <= maxRank; r++) {
          const arr = order[r]!; if (arr.length < 2) continue;
          let moved = true; let guard = 0;
          while (moved && guard++ < 30) {
            moved = false; let best = current; let bestI = -1; let bestJ = -1;
            if (allowedRelocate) {
              for (let i = 0; i < arr.length; i++) {
                const item = arr[i]!;
                for (let j = 0; j < arr.length; j++) {
                  if (j === i) continue;
                  const trial = [...arr]; trial.splice(i, 1); trial.splice(j, 0, item);
                  const saved = order[r]!; order[r] = trial; const score = crossingTotal(order); order[r] = saved;
                  if (score < best) { best = score; bestI = i; bestJ = j; }
                }
              }
              if (best < current) {
                const [item] = arr.splice(bestI, 1); arr.splice(bestJ, 0, item); current = best; changed = true; moved = true;
              }
            } else {
              for (let i = 0; i < arr.length - 1; i++) {
                const trial = [...arr]; [trial[i], trial[i + 1]] = [trial[i + 1]!, trial[i]!];
                const saved = order[r]!; order[r] = trial; const score = crossingTotal(order); order[r] = saved;
                if (score < best) { best = score; bestI = i; }
              }
              if (best < current) { const i = bestI; [arr[i], arr[i + 1]] = [arr[i + 1]!, arr[i]!]; current = best; changed = true; moved = true; }
            }
          }
        }
        if (!changed) break;
      }
      return { order, crossings: current, span: spanTotal(order) };
    };

    // Several deterministic seeds avoid the local minimum traps of a single barycenter pass.
    const seeds: LayerItem[][][] = [];
    seeds.push(baseLayers.map(l => [...l]));
    seeds.push(baseLayers.map(l => [...l].reverse()));
    seeds.push(baseLayers.map(l => [...l].sort((a, b) => {
      if (a.real !== b.real) return a.real ? -1 : 1;
      const na = a.real ? byId.get(a.key) : undefined; const nb = b.real ? byId.get(b.key) : undefined;
      return ((nb?.incoming ?? 0) - (na?.incoming ?? 0)) || ((nb?.outgoing ?? 0) - (na?.outgoing ?? 0)) || a.key.localeCompare(b.key);
    })));
    if (allowedRelocate) {
      const shuffleSeed = (seed: number) => {
        let s = seed >>> 0;
        const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
        return baseLayers.map(layer => { const a = [...layer]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; } return a; });
      };
      for (let k = 1; k <= 6; k++) seeds.push(shuffleSeed(20261221 + k * 7919));
    }
    let bestOrdering: Ordering | null = null;
    for (const seed of seeds) {
      const candidate = localImprove(barycenterOrder(seed));
      if (!bestOrdering || candidate.crossings < bestOrdering.crossings || (candidate.crossings === bestOrdering.crossings && candidate.span < bestOrdering.span)) bestOrdering = candidate;
    }
    const ordering = (bestOrdering || { order: baseLayers, crossings: 0, span: 0 }).order;

    // ---- 4. columns + vertical packing, centred on a shared mid-line ----
    const V_GAP = 42; const H_GAP = 118; const SIDE = 30;
    const positions: Record<string, Point> = {};
    let colLeft = SIDE; let minTop = Infinity; let maxBottom = -Infinity;
    for (let r = 0; r <= maxRank; r++) {
      const reals = ordering[r]!.filter(it => it.real).map(it => it.key); if (!reals.length) continue;
      let colWidth = 0; let totalH = 0;
      for (const id of reals) { const d = fnDims(byId.get(id)!); colWidth = Math.max(colWidth, d.w); totalH += d.h; }
      totalH += V_GAP * (reals.length - 1);
      let y = -totalH / 2;
      for (const id of reals) {
        const d = fnDims(byId.get(id)!);
        positions[id] = { x: Math.round(colLeft + (colWidth - d.w) / 2), y: Math.round(y) };
        minTop = Math.min(minTop, y); maxBottom = Math.max(maxBottom, y + d.h);
        y += d.h + V_GAP;
      }
      colLeft += colWidth + H_GAP;
    }
    // Fallback for any node that somehow was skipped.
    for (const n of nodes) if (!positions[n.id]) { positions[n.id] = { x: SIDE, y: SIDE }; minTop = Math.min(minTop, SIDE); maxBottom = Math.max(maxBottom, SIDE + fnDims(n).h); }
    const width = Math.max(0, colLeft - H_GAP + SIDE);
    const height = maxBottom - minTop;

    // ---- 5. ordered port slots: fan out at each node according to the other endpoint's Y ----
    const centerY = (id: string) => positions[id]!.y + fnDims(byId.get(id)!).h / 2;
    const outgoing = new Map<string, CallGraphEdge[]>(); const incoming = new Map<string, CallGraphEdge[]>();
    ids.forEach(id => { outgoing.set(id, []); incoming.set(id, []); });
    for (const e of activeEdges) { outgoing.get(e.source)!.push(e); incoming.get(e.target)!.push(e); }
    const sourceDy: Record<string, number> = {}; const targetDy: Record<string, number> = {};
    for (const id of ids) {
      const h = fnDims(byId.get(id)!).h;
      const out = outgoing.get(id)!.slice().sort((a, b) => (centerY(a.target) - centerY(b.target)) || a.target.localeCompare(b.target));
      const inn = incoming.get(id)!.slice().sort((a, b) => (centerY(a.source) - centerY(b.source)) || a.source.localeCompare(b.source));
      const assign = (list: CallGraphEdge[], dest: Record<string, number>) => {
        if (!list.length) return; const spread = Math.min(h * 0.31, Math.max(10, (list.length - 1) * 8));
        list.forEach((e, i) => { dest[e.id] = list.length === 1 ? 0 : Math.round((-spread + (2 * spread * i) / (list.length - 1)) * 10) / 10; });
      };
      assign(out, sourceDy); assign(inn, targetDy);
    }

    // ---- 6. route adjacent edges as cubic curves; long / back edges get outside lanes ----
    const edges: Record<string, CallEdgeGeometry> = {};
    const outside: Array<{ e: CallGraphEdge; avg: number; kind: 'long' | 'back' }> = [];
    const centerLine = (minTop + maxBottom) / 2;
    for (const e of activeEdges) {
      const geometry: CallEdgeGeometry = { sourceDy: sourceDy[e.id] || 0, targetDy: targetDy[e.id] || 0, route: 'direct' };
      const ru = rank.get(e.source)!; const rv = rank.get(e.target)!;
      if (rv > ru + 1) { outside.push({ e, avg: (centerY(e.source) + centerY(e.target)) / 2, kind: 'long' }); }
      else if (rv <= ru) { outside.push({ e, avg: (centerY(e.source) + centerY(e.target)) / 2, kind: 'back' }); }
      edges[e.id] = geometry;
    }
    // Prefer short bottom lanes. Top lanes sit above self-loop arcs; use them only to balance many returns/longs.
    outside.sort((a, b) => (a.avg - b.avg) || a.e.id.localeCompare(b.e.id));
    const bottom: typeof outside = []; const top: typeof outside = [];
    for (const item of outside) {
      const preferTop = item.avg < centerLine - height * 0.12 && bottom.length > top.length + 2;
      const preferBottom = item.avg > centerLine && bottom.length > top.length + 3;
      if (preferTop && !preferBottom) top.push(item); else bottom.push(item);
    }
    // Keep the two sides balanced enough that fitView does not have to zoom out excessively.
    while (bottom.length > top.length + 5 && bottom.length > 1) top.push(bottom.pop()!);
    bottom.sort((a, b) => (centerY(b.e.target) - centerY(a.e.target)) || a.e.id.localeCompare(b.e.id));
    top.sort((a, b) => (centerY(a.e.target) - centerY(b.e.target)) || a.e.id.localeCompare(b.e.id));
    bottom.forEach(({ e }, i) => { edges[e.id] = { ...edges[e.id]!, route: 'bottom', routeY: Math.round(maxBottom + 32 + i * 11) }; });
    top.forEach(({ e }, i) => { edges[e.id] = { ...edges[e.id]!, route: 'top', routeY: Math.round(minTop - 126 - i * 11) }; });

    return { positions, edges, stats: { crossings: bestOrdering?.crossings ?? 0, layers: maxRank + 1, longEdges: forwardEdges.filter(e => (rank.get(e.target)! - rank.get(e.source)!) > 1).length, backEdges: backEdges.length, width: Math.round(width), height: Math.round(height) } };
  } catch {
    return emptyLayout(cg);
  }
}
