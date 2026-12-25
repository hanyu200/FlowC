import { createContext, useContext, useState } from 'react';
import { BaseEdge, EdgeText, type ConnectionLineComponentProps, type EdgeProps } from '@xyflow/react';

/** The dart's tail notch is at x=4.2 in the 16×16 marker. The stroke must end exactly at that
 * concave notch: ending it near the head leaves the round cap inside/near the tip and visually
 * misaligns the arrow. Keep the arrow itself at the same port position: with the marker reference
 * moved from the old x=13 back to the notch x=4.2, pull the visible endpoint back by 8.8 units.
 * The tip still lands at target + 2 (8.8 + 4.2 = 13, the original marker reference). */
export const ARROW_NOTCH_X = 4.2;
export const ARROW_LINE_TRIM = 8.8;
/** Visible tail-to-tip reach of the existing dart marker. The cable is laid all the way to the
 * port centre, but this much of its final stroke is reserved/hidden for the future arrowhead. */
export const ARROW_RESERVED_LENGTH = 10.8;
/** ReactFlow reports handle anchor 6 flow-px inward from the drawn circular socket centre. */
export const SOCKET_CENTER_OFFSET = 6;
export type WirePreviewOrigin = { x: number; y: number; position: 'top' | 'right' | 'bottom' | 'left'; isValue?: boolean; isBool?: boolean };
export const WirePreviewContext = createContext<(WirePreviewOrigin & { pointer?: { x: number; y: number } }) | null>(null);

/** Live wire while dragging a new connection. It uses the same colour language and dart marker
 *  as the finished edge: slate for control-flow ports, violet for value/assignment ports. When
 *  unplugging an input end, the original output stays anchored and the target/arrow end follows
 *  the pointer — exactly like carrying the detached end of the existing wire. */
export function WireConnectionPreview({ fromX, fromY, toX, toY, fromPosition, toPosition, fromHandle, toHandle }: ConnectionLineComponentProps) {
  const backwards = fromHandle.type === 'target';
  const origin = useContext(WirePreviewContext);
  // An unconnected neutral input has nothing to unplug; a connected input carries the original
  // wire endpoint with the pointer, so its source stays the original output port.
  if (backwards && !origin) return null;
  const isValue = origin ? !!origin.isValue : fromHandle.id === 'value';
  const isBool = origin ? !!origin.isBool : fromHandle.id === 'bool';
  const isData = isValue || isBool;
  // Never magnetize the live preview toward a nearby socket: both a brand-new wire dragged from
  // an output and an endpoint pulled off an input follow the real pointer freely.
  const snapHandle: typeof toHandle = undefined;
  const sx = origin ? origin.x : fromX - outwardNormal(fromPosition).x * SOCKET_CENTER_OFFSET, sy = origin ? origin.y : fromY - outwardNormal(fromPosition).y * SOCKET_CENTER_OFFSET;
  // ReactFlow's toX/toY can be magnetized to a nearby handle. Both drag modes instead use the
  // literal pointer position captured in flow coordinates.
  const ex = origin?.pointer?.x ?? toX, ey = origin?.pointer?.y ?? toY;
  const sourcePosition = origin ? origin.position : fromPosition;
  const targetPosition = snapHandle ? (snapHandle.position || toPosition) : backwards ? (Math.abs(ex - sx) > Math.abs(ey - sy) ? (ex >= sx ? 'left' : 'right') : (ey >= sy ? 'top' : 'bottom')) : (fromPosition === 'right' ? 'left' : 'top');
  const dist = Math.hypot(ex - sx, ey - sy);
  const k = Math.min(140, Math.max(30, dist * 0.32));
  let c1x = sx, c1y = sy, c2x = ex, c2y = ey;
  // Leave the real output in its true tangent direction.
  if (sourcePosition === 'bottom') c1y = sy + k; else if (sourcePosition === 'right') c1x = sx + k;
  else if (sourcePosition === 'top') c1y = sy - k; else if (sourcePosition === 'left') c1x = sx - k;
  // Enter the hovered target from its real input side; in free space aim at the pointer.
  if (targetPosition === 'top') c2y = ey - k; else if (targetPosition === 'bottom') c2y = ey + k;
  else if (targetPosition === 'left') c2x = ex - k; else if (targetPosition === 'right') c2x = ex + k;
  let d = `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${ex} ${ey}`, snapDash = '';
  if (backwards && origin && !snapHandle) {
    // Carrying an unplugged endpoint: the head follows the cursor directly (no arrow or trim).
    c1x = sx + (ex - sx) / 3; c1y = sy + (ey - sy) / 3;
    c2x = ex - (ex - sx) / 3; c2y = ey - (ey - sy) / 3;
    d = `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${ex} ${ey}`;
  } else if (!backwards && !snapHandle && dist > 0.01) {
    // A new wire pulled straight from an output uses the SAME normal-limited smoothing as final
    // wires: its departure tangent turns toward the live pointer but is clamped to ±45° from the
    // source port normal. The free end has no socket normal, so its tangent follows the current
    // displacement direction and turns continuously as the mouse moves.
    const chord = Math.atan2(ey - sy, ex - sx), normal = outwardNormal(sourcePosition);
    const depart = limitedTangentAngle(Math.atan2(normal.y, normal.x), chord, (WIRE_TANGENT_LIMIT_DEG * Math.PI) / 180);
    const reach = Math.max(12, Math.min(165, dist * 0.36));
    c1x = sx + Math.cos(depart) * reach; c1y = sy + Math.sin(depart) * reach;
    c2x = ex - Math.cos(chord) * reach; c2y = ey - Math.sin(chord) * reach;
    d = `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${ex} ${ey}`;
  }
  // The arrow tip stays exactly on the pointer. Hide only the final reserved stroke section at
  // the tail of the dart, otherwise the round line cap pokes out through the arrowhead as a blob.
  // This changes the preview paint only: controls, pointer target, snapping and the dropped edge
  // still use the original full-length cubic.
  if (!snapHandle && dist > 0.01) {
    const total = cubicArcLength(sx, sy, c1x, c1y, c2x, c2y, ex, ey);
    snapDash = `${Math.max(0, total - ARROW_RESERVED_LENGTH)} ${Math.max(total, 0.01)}`;
  }
  // While snapped to a real target handle the preview is the finished edge: same boundary stop and
  // same cubic curves as FlowEdge, so dropping does not move or change the wire.
  if (snapHandle) {
    const targetNormal = outwardNormal(targetPosition);
    const endX = ex - targetNormal.x * SOCKET_CENTER_OFFSET, endY = ey - targetNormal.y * SOCKET_CENTER_OFFSET;
    const v = wireControls(sx, sy, endX, endY, sourcePosition, targetPosition, String(snapHandle.id || ''));
    d = `M ${sx} ${sy} C ${v.c1x} ${v.c1y}, ${v.c2x} ${v.c2y}, ${endX} ${endY}`;
    const total = cubicArcLength(sx, sy, v.c1x, v.c1y, v.c2x, v.c2y, endX, endY);
    snapDash = `${Math.max(0, total - ARROW_RESERVED_LENGTH)} ${Math.max(total, 0.01)}`;
  }
  const stroke = isBool ? '#2563eb' : isValue ? '#7c3aed' : '#64748B';
  return <g className={`fc-connection-preview ${isBool ? 'wire-boolean' : isValue ? 'wire-assignment' : 'wire-control'} ${backwards ? 'unplugged-target-end' : ''}`} data-wire-kind={isBool ? 'boolean' : isValue ? 'assignment' : 'control'} data-wire-direction="to-pointer" data-wire-origin={backwards ? 'original-output' : 'dragged-output'} style={{ pointerEvents: 'none' }}>
    <path className="fc-connection-halo" d={d} fill="none" stroke="var(--edge-halo, #fff)" strokeWidth="7.4" strokeLinecap="round" strokeLinejoin="round" opacity="0.94" strokeDasharray={snapDash || undefined} />
    <path className="fc-connection-line" data-snapped={snapHandle ? 'true' : 'false'} d={d} fill="none" stroke={stroke} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" strokeDasharray={snapDash || undefined} />
    {!snapHandle && dist > 0.01 && <WireArrow tipX={ex} tipY={ey} dirX={ex - c2x} dirY={ey - c2y} fill={stroke} />}
    {snapHandle && (() => { const v = wireControls(sx, sy, ex - outwardNormal(targetPosition).x * SOCKET_CENTER_OFFSET, ey - outwardNormal(targetPosition).y * SOCKET_CENTER_OFFSET, sourcePosition, targetPosition, String(snapHandle.id || '')); return <WireArrow tipX={ex - outwardNormal(targetPosition).x * SOCKET_CENTER_OFFSET} tipY={ey - outwardNormal(targetPosition).y * SOCKET_CENTER_OFFSET} dirX={ex - outwardNormal(targetPosition).x * SOCKET_CENTER_OFFSET - v.c2x} dirY={ey - outwardNormal(targetPosition).y * SOCKET_CENTER_OFFSET - v.c2y} fill={stroke} />; })()}
  </g>;
}

/** The port normal points outward from its node (right port → right, left port → left, …).
 * Smooth curves are not forced to use that normal: each end may turn dynamically toward the
 * other endpoint, but never more than 45° to either side (90° total cone). The same limit
 * applies to the departure tangent and the arrival tangent; there is no fixed angle. */
export const WIRE_TANGENT_LIMIT_DEG = 45;
const outwardNormal = (pos: string) => pos === 'top' ? { x: 0, y: -1 } : pos === 'bottom' ? { x: 0, y: 1 } : pos === 'left' ? { x: -1, y: 0 } : { x: 1, y: 0 };
function limitedTangentAngle(normalAngle: number, desiredAngle: number, limitRad: number) {
  const delta = Math.atan2(Math.sin(desiredAngle - normalAngle), Math.cos(desiredAngle - normalAngle));
  return normalAngle + Math.max(-limitRad, Math.min(limitRad, delta));
}
export function wireControls(sx: number, sy: number, ex: number, ey: number, sp: string, tp: string, _targetPort = '') {
  const dx = ex - sx, dy = ey - sy, dist = Math.hypot(dx, dy);
  const chord = Math.atan2(dy, dx), limit = (WIRE_TANGENT_LIMIT_DEG * Math.PI) / 180;
  const normalOut = outwardNormal(sp), normalIn = outwardNormal(tp);
  const departBase = Math.atan2(normalOut.y, normalOut.x);
  // Along the traversal source→target, the arrival baseline is opposite the target's outward normal.
  const arriveBase = Math.atan2(-normalIn.y, -normalIn.x);
  const depart = limitedTangentAngle(departBase, chord, limit);
  const arrive = limitedTangentAngle(arriveBase, chord, limit);
  // A length tied to the live endpoint distance lets the two bounded tangents bend the cubic.
  const reach = Math.max(12, Math.min(165, dist * 0.36));
  const d1 = { x: Math.cos(depart), y: Math.sin(depart) }, d2 = { x: Math.cos(arrive), y: Math.sin(arrive) };
  return { c1x: sx + d1.x * reach, c1y: sy + d1.y * reach, c2x: ex - d2.x * reach, c2y: ey - d2.y * reach, departDeg: (depart * 180) / Math.PI, arriveDeg: (arrive * 180) / Math.PI, dir2x: d2.x, dir2y: d2.y, reach };
}
/** Cubic controls for a branch arriving at a moving meeting point. The branch leaves its source
 *  tangent from the real socket normal and arrives exactly along the shared trunk's outgoing
 *  direction, so several source movements join smoothly at the junction. */
function meetingBranchControls(sx: number, sy: number, jx: number, jy: number, sourcePosition: string, arriveX: number, arriveY: number) {
  const chord = Math.atan2(jy - sy, jx - sx), dist = Math.hypot(jx - sx, jy - sy);
  const ns = outwardNormal(sourcePosition), departBase = Math.atan2(ns.y, ns.x);
  const depart = limitedTangentAngle(departBase, chord, (WIRE_TANGENT_LIMIT_DEG * Math.PI) / 180);
  const reach = Math.max(12, Math.min(165, dist * 0.36));
  return { c1x: sx + Math.cos(depart) * reach, c1y: sy + Math.sin(depart) * reach, c2x: jx - arriveX * reach, c2y: jy - arriveY * reach };
}
/** Arc length of one cubic, sampled densely enough for an exact fixed-length terminal dash gap. */
function cubicArcLength(sx: number, sy: number, c1x: number, c1y: number, c2x: number, c2y: number, ex: number, ey: number) {
  let len = 0, px = sx, py = sy;
  for (let i = 1; i <= 64; i++) {
    const t = i / 64, u = 1 - t;
    const x = u * u * u * sx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * ex;
    const y = u * u * u * sy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ey;
    len += Math.hypot(x - px, y - py); px = x; py = y;
  }
  return len;
}
/** Existing 16×16 concave dart, rebased at its tail notch (red anchor in the schematic) so the
 * notch meets the visible cable end and the tip lands exactly on the target socket centre. */
function WireArrow({ tipX, tipY, dirX, dirY, fill }: { tipX: number; tipY: number; dirX: number; dirY: number; fill: string }) {
  const len = Math.hypot(dirX, dirY) || 1, ux = dirX / len, uy = dirY / len, angle = (Math.atan2(uy, ux) * 180) / Math.PI;
  const anchorX = tipX - ux * ARROW_RESERVED_LENGTH, anchorY = tipY - uy * ARROW_RESERVED_LENGTH;
  return <g className="fc-wire-arrow" data-arrow-tip-x={tipX} data-arrow-tip-y={tipY} data-arrow-angle={angle.toFixed(3)} transform={`translate(${anchorX} ${anchorY}) rotate(${angle})`} style={{ pointerEvents: 'none' }}>
    <path className="fc-wire-arrow-shape" d="M -3.2 -7 L 10.8 0 L -3.2 7 L 0 0 Z" fill={fill} />
  </g>;
}
/** Control, numeric and bool wires all use the same single cubic route and constant screen-space
 *  stroke width. The final arrow-length is reserved by a dash gap and filled with the same dart
 *  rotated along the arrival tangent. There are no orthogonal/multi-span detours. A white halo
 *  separates crossings; data-wire halos are masked around both circular ports so the sockets stay
 *  visually on top. */
export default function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, selected, label, labelStyle, labelBgStyle, labelBgPadding, labelBgBorderRadius, data }: EdgeProps) {
  const [hovered, setHovered] = useState(false);
  const isValue = !!(data as any)?.isValue;
  const isBool = !!(data as any)?.isBool;
  const isData = isValue || isBool;
  const targetPort = String((data as any)?.targetPort || 'value');
  // Control-flow-only fan-in. Every real incoming edge becomes a branch that stops at the shared
  // meeting point and has NO arrowhead. The post-meeting wire is a separate synthetic edge that
  // owns the junction marker, the trunk and the only arrow. It is never one of the incoming lines.
  const mergeInfo = (data as any)?.controlMerge as { count: number; dx: number; dy: number } | undefined;
  const mergeBranch = !isData && mergeInfo && mergeInfo.count > 1 && Number.isFinite(mergeInfo.dx) && Number.isFinite(mergeInfo.dy) ? mergeInfo : null;
  const trunkInfo = (data as any)?.controlMergeTrunk as { count: number; dx: number; dy: number } | undefined;
  const mergeTrunk = !isData && !mergeBranch && trunkInfo && trunkInfo.count > 1 && Number.isFinite(trunkInfo.dx) && Number.isFinite(trunkInfo.dy) ? trunkInfo : null;
  const mergeDropHot = !!mergeTrunk && !!(data as any)?.mergeDropHot;
  // The geometric cubic connects the centres of the two drawn circular sockets (ReactFlow's handle
  // anchors are inset 6px). The final arrow-length of stroke is hidden below (dash gap), ready
  // for an arrowhead while the visible cable stops short of the target socket.
  const ns = outwardNormal(sourcePosition), nt = outwardNormal(targetPosition);
  const sx = sourceX - ns.x * SOCKET_CENTER_OFFSET, sy = sourceY - ns.y * SOCKET_CENTER_OFFSET;
  const endX = targetX - nt.x * SOCKET_CENTER_OFFSET, endY = targetY - nt.y * SOCKET_CENTER_OFFSET;
  let path = '', labelX = targetX, labelY = targetY;
  // Every wire type follows the same rule: one continuous cubic from source centre to the arrow's
  // tail notch. The straight dart then covers the reserved final 10.8px into the socket centre.
  // Thus the last VISIBLE line tangent is the same constrained arrival direction as the arrow,
  // even on strongly bent curves; no hidden curved tail can rotate away from the dart groove.
  let arrowX = endX, arrowY = endY, arrowDirX = 0, arrowDirY = 0, showArrow = true;
  let junction: { x: number; y: number } | null = null;
  const merge = mergeBranch || mergeTrunk;
  if (merge) {
    // `dx/dy` is the live offset from the target socket to the free meeting point computed from
    // the target and all forward source positions. It is not a fixed decoration on the target.
    junction = { x: endX + merge.dx, y: endY + merge.dy };
    const inwardX = -nt.x, inwardY = -nt.y;
    // Latest wire rule: the visible final tangent aims at the target chord, limited to ±45° from
    // the input's normal. The darts and the trunk's last control point share that exact direction,
    // so a diagonal meeting point no longer produces a forced vertical arrow.
    const aimDx = endX - junction.x, aimDy = endY - junction.y, trunkDist = Math.hypot(aimDx, aimDy) || 1;
    const departAngle = Math.atan2(aimDy, aimDx), inwardAngle = Math.atan2(inwardY, inwardX);
    const arrivalAngle = limitedTangentAngle(inwardAngle, departAngle, (WIRE_TANGENT_LIMIT_DEG * Math.PI) / 180);
    const trunkUx = Math.cos(departAngle), trunkUy = Math.sin(departAngle), arrivalX = Math.cos(arrivalAngle), arrivalY = Math.sin(arrivalAngle);
    const notchX = endX - arrivalX * ARROW_RESERVED_LENGTH, notchY = endY - arrivalY * ARROW_RESERVED_LENGTH;
    // This source branch arrives along the same direction in which the shared trunk departs.
    const branch = meetingBranchControls(sx, sy, junction.x, junction.y, sourcePosition, trunkUx, trunkUy);
    const branchPath = `M ${sx} ${sy} C ${branch.c1x} ${branch.c1y}, ${branch.c2x} ${branch.c2y}, ${junction.x} ${junction.y}`;
    labelX = (sx + 3 * branch.c1x + 3 * branch.c2x + junction.x) / 8;
    labelY = (sy + 3 * branch.c1y + 3 * branch.c2y + junction.y) / 8;
    if (mergeTrunk) {
      arrowDirX = arrivalX; arrowDirY = arrivalY;
      const trunkReach = Math.max(12, Math.min(165, trunkDist * 0.36));
      const t1x = junction.x + trunkUx * trunkReach, t1y = junction.y + trunkUy * trunkReach;
      const t2x = notchX - arrivalX * trunkReach, t2y = notchY - arrivalY * trunkReach;
      // Synthetic independent trunk: starts at the junction, never at one of the source sockets.
      // It alone carries the junction marker, the shared post-meeting stroke and the single arrow.
      path = `M ${junction.x} ${junction.y} C ${t1x} ${t1y}, ${t2x} ${t2y}, ${notchX} ${notchY}`;
    } else {
      path = branchPath;
      showArrow = false;
    }
  } else {
    const c = wireControls(sx, sy, endX, endY, sourcePosition, targetPosition, targetPort);
    const notchX = endX - c.dir2x * ARROW_RESERVED_LENGTH, notchY = endY - c.dir2y * ARROW_RESERVED_LENGTH;
    const c2x = notchX - c.dir2x * c.reach, c2y = notchY - c.dir2y * c.reach;
    path = `M ${sx} ${sy} C ${c.c1x} ${c.c1y}, ${c2x} ${c2y}, ${notchX} ${notchY}`;
    labelX = (sx + 3 * c.c1x + 3 * c2x + notchX) / 8;
    labelY = (sy + 3 * c.c1y + 3 * c2y + notchY) / 8;
    arrowDirX = c.dir2x; arrowDirY = c.dir2y;
  }
  const width = Number((style as any)?.strokeWidth || 3);
  const active = hovered || !!selected;
  // Active feedback is kind-specific: assignment/value wires stay violet, while control-flow wires
  // deepen their neutral gray (lighter slate in dark mode for contrast), never turning violet.
  const activeStroke = isBool ? '#1d4ed8' : isValue ? 'var(--edge-active)' : 'var(--edge-control-active)';
  const activeShadow = isBool ? 'drop-shadow(0 1px 2px rgba(37,99,235,.32))' : isValue ? 'drop-shadow(0 1px 2px rgba(79,70,229,.30))' : 'drop-shadow(0 1px 2px var(--edge-control-active-shadow, rgba(71,85,105,.30)))';
  const lineStyle = active ? { ...style, stroke: activeStroke, strokeWidth: Math.max(width + 1.8, 4.8), filter: activeShadow } : style;
  const maskId = `fc-halo-mask-${id.replace(/[^A-Za-z0-9_-]/g, '-')}`, pad = 128;
  const mx = Math.min(sx, endX) - pad, my = Math.min(sy, endY) - pad, mw = Math.abs(endX - sx) + pad * 2, mh = Math.abs(endY - sy) + pad * 2;
  const primaryStyle = { ...lineStyle, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  const junctionStroke = String((lineStyle as any)?.stroke || '#475569');
  return <>
    {isData && <defs><mask id={maskId} maskUnits="userSpaceOnUse" x={mx} y={my} width={mw} height={mh}>
      <rect x={mx} y={my} width={mw} height={mh} fill="#fff" />
      <circle cx={sx} cy={sy} r={7} fill="#000" />
      <circle cx={endX} cy={endY} r={7} fill="#000" />
    </mask></defs>}
    <g onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)} data-control-merge={mergeBranch ? 'branch' : undefined} data-control-merge-count={mergeBranch?.count} data-control-merge-trunk={mergeTrunk ? 'independent' : undefined} data-merge-nodeid={mergeTrunk ? String((data as any)?.mergeNodeId || '') : undefined} data-merge-handle={mergeTrunk ? String((data as any)?.mergeHandle || 'in') : undefined} data-merge-drop-target={mergeDropHot ? 'hot' : undefined}>
      <path className="fc-edge-halo" d={path} fill="none" stroke="var(--edge-halo)" strokeWidth={Number(lineStyle?.strokeWidth || width) + 4.4} strokeLinecap="round" strokeLinejoin="round" opacity={0.94} vectorEffect="non-scaling-stroke" mask={isData ? `url(#${maskId})` : undefined} />
      <BaseEdge id={id} path={path} style={primaryStyle} className="fc-edge-primary" interactionWidth={24} />
      {showArrow && <WireArrow tipX={arrowX} tipY={arrowY} dirX={arrowDirX} dirY={arrowDirY} fill={String((lineStyle as any)?.stroke || '#64748B')} />}
      {junction && mergeTrunk && <g className={`fc-control-merge-junction ${active ? 'is-active' : ''} ${mergeDropHot ? 'is-drop-target fc-drop-target' : ''}`} data-merge-count={mergeTrunk.count} data-junction-x={junction.x} data-junction-y={junction.y}>
        {/* Like real sockets: normally no halo at all; only a compatible wire drag that can connect
            here shows a temporary halo. Ring size/colour stay identical to the resting junction. */}
        {mergeDropHot && <circle className="fc-merge-junction-halo" cx={junction.x} cy={junction.y} r={11.5} fill="#64748b" opacity={0.24} />}
        <circle className="fc-merge-junction-ring" cx={junction.x} cy={junction.y} r={6.5} fill="var(--edge-junction-fill, #fff)" stroke={junctionStroke} strokeWidth={active ? 3.1 : 2.5} vectorEffect="non-scaling-stroke" />
        <circle className="fc-merge-junction-core" cx={junction.x} cy={junction.y} r={2.7} fill={junctionStroke} />
      </g>}
      {label ? <EdgeText x={labelX} y={labelY} label={label} labelStyle={labelStyle} labelShowBg={!!labelBgStyle} labelBgStyle={labelBgStyle} labelBgPadding={labelBgPadding} labelBgBorderRadius={labelBgBorderRadius} /> : null}
    </g>
  </>;
}
