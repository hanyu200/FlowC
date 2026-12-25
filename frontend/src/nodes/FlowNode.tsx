import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { GNode, NodeStyle } from '../types';
import { parseIoCall } from '../ioCall';
import { describePrintfTemplate, formatSpecArgTypes, splitFormatArgs, splitPrintfTemplateParts, type PrintfTemplatePart } from '../formatArgs';

/** Only plain pass-through statements may reverse their two control sockets. */
export const REVERSIBLE_CONTROL_KINDS = new Set(['process', 'io', 'call', 'assign']);
const LOGICAL_OPS = new Set(['&&', '||', '!']);

export interface FlowNodeData {
  gnode: GNode;
  status?: 'current' | 'error' | 'normal';
  styleOverride?: NodeStyle;
  isForStep?: boolean;
  editable?: boolean;
  valueOutput?: boolean;
  /** True when the IF receives an external boolean wire instead of using its internal condition. */
  externalBool?: boolean;
  variableType?: string;
  assignTargets?: Array<{ name: string; type: string }>;
  dataOnly?: boolean;
  /** Fixed control sockets currently defined as inputs by real incoming edges (ids never move). */
  controlInputSockets?: string[];
  /** Fixed outlets become semantic control outputs only after an edge actually leaves them. */
  connectedOutputs?: string[];
  reversibleControl?: boolean;
  /** Socket ids that can legally accept the wire currently being dragged. */
  dropTargetHandles?: string[];
  onEditNode?: (id: string) => void;
  onJumpCallee?: (name: string) => void;
  [key: string]: any;
}

export const NODE_DIMS: Record<string, { w: number; h: number }> = {
  start: { w: 128, h: 50 }, end: { w: 128, h: 50 },
  process: { w: 232, h: 68 }, io: { w: 232, h: 68 }, call: { w: 232, h: 76 },
  if: { w: 248, h: 142 }, while: { w: 262, h: 108 }, dowhile: { w: 262, h: 108 }, for: { w: 288, h: 142 },
  return: { w: 220, h: 62 }, break: { w: 136, h: 46 }, continue: { w: 136, h: 46 },
  variable: { w: 176, h: 58 },
  value: { w: 164, h: 58 },
  assign: { w: 236, h: 62 },
  logic: { w: 148, h: 116 },
  default: { w: 232, h: 68 },
};
const MONO = "'JetBrains Mono', 'Cascadia Code', Consolas, monospace", SANS = "Inter, 'Segoe UI', 'Microsoft YaHei', sans-serif";
const textMetrics = new Map<string, number>(); let metricCtx: CanvasRenderingContext2D | null | undefined;
function textW(text: string, size: number, weight: string | number = 400, mono = true): number {
  const key = `${weight}|${size}|${mono ? 'm' : 's'}|${text}`; const cached = textMetrics.get(key); if (cached !== undefined) return cached;
  let w = 0;
  try {
    if (metricCtx === undefined) metricCtx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
    if (metricCtx) { metricCtx.font = `${weight} ${size}px ${mono ? MONO : SANS}`; w = metricCtx.measureText(text).width; }
  } catch { /* approximate below */ }
  if (!w) { for (const ch of text) w += ch.charCodeAt(0) > 255 ? size : size * (mono ? .61 : .56); }
  textMetrics.set(key, w); return w;
}
/** Rich preview shared by formatted IO nodes (printf / scanf): text stays literal and every
 * conversion is shown as an outlined chip. A direct variable argument displays its variable name
 * instead of repeating the inferred type `int`; expressions and literals keep their type chip.
 * For scanf the address-of operator is input syntax, so `scanf("%d", &a)` displays the variable
 * name `a`. This affects display only: formatArgs and generated C are unchanged. */
function formattedPreview(gnode: GNode): { name: 'printf' | 'scanf'; parts: PrintfTemplatePart[] } | null {
  if (gnode.kind !== 'io') return null;
  const call = parseIoCall(gnode.stmt || ''); if (!call || (call.name !== 'printf' && call.name !== 'scanf')) return null;
  const callee = call.name as 'printf' | 'scanf';
  const args = splitFormatArgs(call.args), fmt = args[0]; if (!fmt) return null;
  const saved = (gnode.formatArgs || []).filter(r => r.role === 'value').map(r => ({ type: r.type }));
  const rows = saved.length ? saved : formatSpecArgTypes(callee, fmt).map(type => ({ type }));
  const parts = splitPrintfTemplateParts(describePrintfTemplate(fmt, rows));
  const argValues = args.slice(1);
  let valueIndex = 0;
  const displayed = parts.map(part => {
    if (part.kind !== 'type') return part;
    const rawExpression = argValues[valueIndex++]?.trim() || '';
    const expression = callee === 'scanf' ? rawExpression.replace(/^&\s*/, '') : rawExpression;
    const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/.test(expression) ? expression : null;
    return variableName ? { ...part, type: variableName } : part;
  });
  return { name: callee, parts: displayed };
}
function printfPartsWidth(parts: PrintfTemplatePart[]): number {
  return parts.reduce((sum, p) => sum + (p.kind === 'text' ? textW(p.text, 12.8, 600) : textW(p.type, 11.5, 800) + 23), 0);
}
/** The call header already shows the callee. Keep the body to the parenthesized argument list
 *  only; this is presentation text and never changes gnode.stmt or generated C. */
export function callArgumentsSuffix(gnode: GNode): string {
  const stmt = (gnode.stmt || '').trim();
  if (!stmt) return '()';
  const name = (gnode.callee || stmt.split('(')[0]).trim();
  if (name && stmt.startsWith(name)) {
    const rest = stmt.slice(name.length).trim();
    if (rest.startsWith('(')) return rest;
  }
  const open = stmt.indexOf('(');
  return open >= 0 ? stmt.slice(open) : stmt;
}
/** All flow nodes fit their content on single lines. Width follows the widest line; height stays
 * the kind's stable control-flow height so ports/layout ranks remain predictable. */
export function dimsFor(gnode: GNode, style?: NodeStyle, assignType?: string) {
  const base = NODE_DIMS[gnode.kind] || NODE_DIMS.default; let need = 132;
  if (gnode.kind === 'process') need = textW(gnode.stmt || ';', 12.8, 600) + 62;
  else if (gnode.kind === 'io') {
    const rich = formattedPreview(gnode);
    need = rich ? printfPartsWidth(rich.parts) + textW(rich.name, 12.8, 800) + 113 : textW(gnode.stmt || ';', 12.8, 500) + 102;
  }
  else if (gnode.kind === 'call') {
    const name = gnode.callee || (gnode.stmt ? gnode.stmt.split('(')[0].trim() : '');
    need = Math.max(textW(callArgumentsSuffix(gnode), 12.8, 600) + 62, textW(name, 11, 700, false) + 84);
  } else if (gnode.kind === 'if') need = textW(gnode.cond || '条件', 12.2, 700) + 118;
  else if (gnode.kind === 'while' || gnode.kind === 'dowhile') {
    const label = gnode.kind === 'dowhile' ? '继续' : '继续条件';
    need = Math.max(170, textW(label, 10.6, 600, false) + textW(gnode.cond || 'true', 10.5, 600) + 83);
  } else if (gnode.kind === 'for') {
    const labelW = textW('继续条件', 10.6, 600, false) + textW(gnode.cond || 'true', 10.5, 600) + 83;
    const initW = textW(`init: ${gnode.init || '（空）'}`, 10, 500) + textW('for', 13.5, 800) + 55;
    const stepW = textW('↻ 步进', 10, 500, false) + textW(gnode.step || '（空）', 10, 600) + 42;
    need = Math.max(190, labelW, initW, stepW);
  } else if (gnode.kind === 'return') need = textW(`↩ return${gnode.expr ? ` ${gnode.expr}` : ''}`, 11.8, 700) + 64;
  else if (gnode.kind === 'variable') need = textW(gnode.expr || '变量', 15, 800) + 132;
  else if (gnode.kind === 'value') need = textW(gnode.expr || '0', 15, 800) + 132;
  else if (gnode.kind === 'assign') {
    const type = assignType || (gnode as any).targetType || '';
    const name = gnode.expr || '未选择变量 · 双击编辑';
    const nameW = gnode.expr ? textW(name, 15, 800) : textW(name, 12, 700, false);
    need = Math.max(176, nameW + (type ? textW(type, 10, 700) + 18 : 0) + 112);
  }
  else if (gnode.kind === 'start' || gnode.kind === 'end') need = textW(gnode.kind === 'start' ? '开始' : '结束', 13, 800, false) + 66;
  else if (gnode.kind === 'break' || gnode.kind === 'continue') need = textW(gnode.kind, 12.5, 800) + 64;
  else if (gnode.kind === 'logic') need = 148;
  const w = Math.max(Math.ceil(need), style?.shape === 'circle' ? 170 : style?.shape === 'hexagon' || style?.shape === 'trapezoid' ? 210 : 0);
  return { w, h: style && (style.shape === 'hexagon' || style.shape === 'trapezoid' || style.shape === 'circle') ? 84 : base.h };
}

const KIND_STYLE: Record<string, { fill: string; stroke: string; color: string; shape: string }> = {
  start: { fill: '#DCFCE7', stroke: '#16A34A', color: '#14532D', shape: 'rounded' },
  end: { fill: '#DCFCE7', stroke: '#16A34A', color: '#14532D', shape: 'rounded' },
  process: { fill: '#FFFFFF', stroke: '#334155', color: '#0F172A', shape: 'rectangle' },
  io: { fill: '#F0FDFA', stroke: '#0F766E', color: '#134E4A', shape: 'parallelogram' },
  call: { fill: '#FFF7ED', stroke: '#C2410C', color: '#7C2D12', shape: 'subprogram' },
  if: { fill: '#FFFDF5', stroke: '#854D0E', color: '#422006', shape: 'diamond' },
  while: { fill: '#EFF6FF', stroke: '#2563EB', color: '#1E3A8A', shape: 'rounded' },
  dowhile: { fill: '#EFF6FF', stroke: '#2563EB', color: '#1E3A8A', shape: 'rounded' },
  for: { fill: '#EFF6FF', stroke: '#2563EB', color: '#1E3A8A', shape: 'rounded' },
  return: { fill: '#FEF2F2', stroke: '#DC2626', color: '#7F1D1D', shape: 'rectangle' },
  break: { fill: '#FEE2E2', stroke: '#DC2626', color: '#7F1D1D', shape: 'rounded' },
  continue: { fill: '#FEE2E2', stroke: '#DC2626', color: '#7F1D1D', shape: 'rounded' },
  variable: { fill: '#F5F3FF', stroke: '#7C3AED', color: '#4C1D95', shape: 'rounded' },
  value: { fill: '#F0FDFA', stroke: '#0D9488', color: '#134E4A', shape: 'rounded' },
  assign: { fill: '#EEF2FF', stroke: '#4F46E5', color: '#312E81', shape: 'rounded' },
  logic: { fill: '#EFF6FF', stroke: '#2563EB', color: '#1E3A8A', shape: 'logicTriangle' },
};

function Shape({ shape, w, h, fill, stroke, sw = 2 }: { shape: string; w: number; h: number; fill: string; stroke: string; sw?: number }) {
  const common = { fill, stroke, strokeWidth: sw, strokeLinejoin: 'round' as const };
  switch (shape) {
    case 'rounded': return <rect x={1.5} y={1.5} width={w - 3} height={h - 3} rx={Math.min(h / 2 - 1, 18)} {...common} />;
    case 'parallelogram': return <polygon points={`24,2 ${w - 2},2 ${w - 24},${h - 2} 2,${h - 2}`} {...common} />;
    case 'diamond': return <polygon points={`${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}`} {...common} />;
    case 'logicTriangle': return <polygon points={`3,5 ${w - 3},${h / 2} 3,${h - 5}`} {...common} />;
    case 'subprogram': return <g><rect x={1.5} y={1.5} width={w - 3} height={h - 3} rx={9} {...common} /><line x1={19} y1={3} x2={19} y2={h - 3} stroke={stroke} strokeWidth={1.5} /><line x1={w - 19} y1={3} x2={w - 19} y2={h - 3} stroke={stroke} strokeWidth={1.5} /></g>;
    case 'hexagon': return <polygon points={`24,2 ${w - 24},2 ${w - 2},${h / 2} ${w - 24},${h - 2} 24,${h - 2} 2,${h / 2}`} {...common} />;
    case 'trapezoid': return <polygon points={`30,2 ${w - 30},2 ${w - 2},${h - 2} 2,${h - 2}`} {...common} />;
    case 'circle': return <ellipse cx={w / 2} cy={h / 2} rx={w / 2 - 2} ry={h / 2 - 2} {...common} />;
    case 'rectangle':
    default: return <rect x={1.5} y={1.5} width={w - 3} height={h - 3} rx={9} {...common} />;
  }
}

function FlowNodeInner({ id, data, selected }: NodeProps) {
  const d = data as FlowNodeData; const n = d.gnode; const kind = n.kind;
  const base = KIND_STYLE[kind] || KIND_STYLE.process;
  const override = d.styleOverride;
  const shape = override?.shape || base.shape;
  const fill = override?.fill || base.fill;
  const stroke = override?.stroke || base.stroke;
  const assignTarget = kind === 'assign' ? (d.assignTargets || []).find(v => v.name === n.expr) : undefined;
  const assignType = kind === 'assign' ? (assignTarget?.type || (n as any).targetType || '') : '';
  const dims = dimsFor(n, override, assignType);
  const w = dims.w, h = dims.h;
  const status = d.status || 'normal';
  const editable = !!d.editable;
  const isStep = d.isForStep || n.forStep;
  const callName = n.callee || (n.stmt ? n.stmt.split('(')[0].trim() : '');
  const ioParts = kind === 'io' ? parseIoCall(n.stmt) : null;
  const formatted = kind === 'io' ? formattedPreview(n) : null;
  const logicIsLogical = kind === 'logic' && (n.logicKind === 'logical' || (!n.logicKind && LOGICAL_OPS.has(n.logicOp || '')));
  const cls = ['flow-node', `kind-${kind}`, `shape-${shape}`, `status-${status}`, logicIsLogical ? 'logic-logical' : kind === 'logic' ? 'logic-judgment' : '', selected ? 'is-selected' : '', isStep ? 'is-for-step' : '', override ? 'has-custom-style' : ''].filter(Boolean).join(' ');
  const dbl = (e: React.MouseEvent) => { e.stopPropagation(); if (editable) d.onEditNode?.(id); };
  const strokeColor = status === 'current' ? '#F59E0B' : status === 'error' ? '#EF4444' : stroke;
  const sw = status === 'normal' ? 2 : 3;
  // Socket centers sit on the SVG stroke centerline for every shape, so each circle is split
  // exactly half inside / half outside the visible node border. Distances are flow pixels from
  // the node box edges; React Flow's default transforms centre each handle on these coordinates.
  let portX = 1.5, portY = 1.5, portRight = 1.5;
  if (shape === 'diamond') { portX = 2; portY = 2; portRight = 2; }
  else if (shape === 'parallelogram') { portX = 13; portY = 2; portRight = 13; }
  else if (shape === 'logicTriangle') { portX = 3; portY = 5; portRight = 3; }
  else if (shape === 'circle' || shape === 'hexagon') { portX = 2; portY = 2; portRight = 2; }
  else if (shape === 'trapezoid') { portX = 16; portY = 2; portRight = 16; }

  const handles: React.ReactNode[] = [];
  const connectedOutputs = new Set(d.connectedOutputs || []);
  const inputSockets = new Set<string>(d.controlInputSockets || []);
  const reversible = !!d.reversibleControl;
  const dropTargets = new Set(d.dropTargetHandles || []);
  const anyControlEdge = inputSockets.size > 0 || connectedOutputs.size > 0;
  // Reversal is evidenced by either used polarity: an incoming wire docking on the bottom
  // outlet-position makes bottom the input/top the output; equally an outgoing wire sourced from
  // the top position (uiFrom='in') keeps that reversed orientation even after the bottom incoming
  // wire is deleted. Looking at both ends prevents the remaining top wire from becoming dangling.
  const reversed = reversible && (inputSockets.has('out') || connectedOutputs.has('in'));
  /** Non-reversible nodes are conventional from the start (hollow input / solid outputs). A
   *  reversible pass-through waits for its first incident control edge, then that one connection
   *  also determines the opposite socket; docking into its bottom reverses the pair. */
  const roleFor = (port: string): 'input' | 'output' | 'undecided' => {
    if (!reversible) return port === 'in' ? 'input' : 'output';
    if (!anyControlEdge) return 'undecided';
    if (reversed) return port === 'out' ? 'input' : port === 'in' ? 'output' : 'undecided';
    return port === 'in' ? 'input' : port === 'out' ? 'output' : 'undecided';
  };
  // A handle must own its tooltip: without an explicit title it inherits the node's "双击编辑节点"
  // hint, which describes editing the card rather than the socket under the pointer.
  const portTitle = (port: string) => ({
    in: '控制流输入',
    out: '控制流输出',
    true: '真分支输出',
    false: '假分支输出',
    body: '循环体输出',
    exit: '退出循环输出',
  } as Record<string, string>)[port] || '接口';
  if (kind !== 'start' && kind !== 'variable' && kind !== 'value' && kind !== 'logic' && !d.dataOnly) {
    // One socket, one permanent position. An incoming edge only changes its definition from an
    // undecided neutral ring to a hollow control input; the top-center position never changes.
    const topRole = roleFor('in');
    // An undecided reversible socket is a neutral ring but must be able to START a wire as well as
    // receive one (Loose mode allows a source-typed handle as a drop target too). Once pulled
    // upward/outward it becomes the chosen output; the opposite bottom socket becomes the input.
    handles.push(<Handle key="in" type={topRole === 'input' ? 'target' : 'source'} position={Position.Top} id="in" className={`port port-target port-in ${topRole === 'input' ? 'control-input-decided' : topRole === 'output' ? 'control-output-decided' : 'port-undecided'}${dropTargets.has('in') ? ' fc-drop-target' : ''}`} style={{ left: '50%', top: portY }} title={topRole === 'input' ? '控制流输入' : topRole === 'output' ? '控制流输出' : '控制流接口（未连接）'} aria-label={topRole === 'input' ? '控制流输入' : topRole === 'output' ? '控制流输出' : '控制流接口（未连接）'} data-control-role={topRole} data-control-port="in" />);
  }
  const addOut = (port: string, pos: Position, style: React.CSSProperties, label?: string) => {
    // An outlet-position socket may be re-defined as an input when a wire docks on it. It stays at
    // the exact same fixed position, becomes a hollow input ring, and reverts to output/undecided
    // if that incoming wire is later removed. Incoming definition wins when both exist.
    const role = roleFor(port), asInput = role === 'input', asOutput = role === 'output';
    handles.push(<Handle key={port} type="source" position={pos} id={port} className={`port port-source port-${port} ${asInput ? 'control-input-redefined' : asOutput ? 'control-output-decided' : 'port-undecided'}${dropTargets.has(port) ? ' fc-drop-target' : ''}`} style={style} title={asInput ? '控制流输入' : asOutput ? portTitle(port) : '控制流接口（未连接）'} aria-label={asInput ? '控制流输入' : asOutput ? portTitle(port) : '控制流接口（未连接）'} data-control-role={role} data-control-port={port}>{label && <span className="port-tag">{label}</span>}</Handle>);
  };
  if ((kind === 'start' || kind === 'process' || kind === 'io' || kind === 'call' || kind === 'assign') && !d.dataOnly) addOut('out', Position.Bottom, { left: '50%', bottom: portY });
  if (kind === 'if') {
    addOut('true', Position.Right, { top: '50%', right: portRight }, '真');
    addOut('false', Position.Bottom, { left: '50%', bottom: portY }, '假');
  }
  if (kind === 'while' || kind === 'dowhile') {
    addOut('body', Position.Right, { top: '50%', right: portRight }, '体');
    addOut('exit', Position.Bottom, { left: '50%', bottom: portY }, '出');
  }
  if (kind === 'for') {
    addOut('body', Position.Right, { top: '50%', right: portRight }, '体');
    addOut('exit', Position.Bottom, { left: '50%', bottom: portY }, '退出');
  }
  // Data/value ports are separate from control ports: call.value --赋值--> variable.value.
  if (d.valueOutput) handles.push(<Handle key="value" type="source" position={Position.Right} id="value" className="port port-source port-value port-value-out" style={{ top: '50%', right: portRight }} title="值输出" aria-label="值输出" />);
    if (kind === 'variable') handles.push(<Handle key="value" type="target" position={Position.Left} id="value" className={`port port-target port-value port-value-in${dropTargets.has('value') ? ' fc-drop-target' : ''}`} style={{ top: '50%', left: portX }} title="值输入" aria-label="值输入" />);
  if (kind === 'assign') handles.push(<Handle key="value" type="target" position={Position.Left} id="value" className={`port port-target port-value port-value-in${dropTargets.has('value') ? ' fc-drop-target' : ''}`} style={{ top: '50%', left: portX }} title="值输入" aria-label="值输入" />);
  if (kind === 'logic') {
    // Two families share the triangle silhouette but never cross operators: logical nodes have
    // blue boolean inputs for && / || / !; judgment nodes have violet numeric inputs for comparisons.
    const inputType = logicIsLogical ? 'port-bool port-bool-in' : 'port-value port-value-in';
    handles.push(<Handle key="lhs" type="target" position={Position.Left} id="lhs" className={`port port-target ${inputType} logic-input${dropTargets.has('lhs') ? ' fc-drop-target' : ''}`} style={{ top: 30, left: portX }} title={logicIsLogical ? '布尔输入 A（接判断/逻辑节点的 bool 输出）' : '数值输入 A（只接 value 数值线）'} aria-label={logicIsLogical ? '布尔输入 A' : '数值输入 A'} />);
  if (n.logicOp !== '!' && n.logicOp !== 'NOT') handles.push(<Handle key="rhs" type="target" position={Position.Left} id="rhs" className={`port port-target ${inputType} logic-input${dropTargets.has('rhs') ? ' fc-drop-target' : ''}`} style={{ top: 88, left: portX }} title={logicIsLogical ? '布尔输入 B（接判断/逻辑节点的 bool 输出）' : '数值输入 B（只接 value 数值线）'} aria-label={logicIsLogical ? '布尔输入 B' : '数值输入 B'} />);
    handles.push(<Handle key="bool" type="source" position={Position.Right} id="bool" className="port port-source port-bool port-bool-out" style={{ right: portRight, top: '50%' }} title="布尔输出 bool" aria-label="布尔输出 bool" />);
  }
    if (kind === 'if' || kind === 'for') handles.push(<Handle key="bool" type="target" position={Position.Left} id="bool" className={`port port-target port-bool port-bool-in ${d.externalBool ? 'bool-in-connected' : ''}${dropTargets.has('bool') ? ' fc-drop-target' : ''}`} style={{ left: portX, top: '50%' }} title={d.externalBool ? '布尔条件输入（拖动外侧圆点可拔线）' : `布尔条件输入（未连接；与内部${kind === 'for' ? '继续条件' : '条件'}二选一）`} aria-label="布尔条件输入" />);

  const condBtn = (key: 'cond' | 'breakIf', label: string) => {
    const val = n[key] || (key === 'cond' ? 'true' : 'false');
    const empty = !n[key];
    return <button key={key} className={`cond-chip ${empty ? 'cond-empty' : ''}`} title={`${label}：${val}（点击编辑）`} onClick={(e) => { e.stopPropagation(); if (editable) d.onEditNode?.(id); }}>
      <span className="cond-diamond">◇</span><span className="cond-label">{label}</span><code>{val}</code>
    </button>;
  };

  let body: React.ReactNode = null;
  if (kind === 'start' || kind === 'end') body = <div className="node-plain-label">{kind === 'start' ? '开始' : '结束'}</div>;
  else if (kind === 'process' || kind === 'io' || kind === 'call') {
    body = <>
      {isStep && <div className="node-mini-badge">↻ for 步进节点</div>}
      {override?.icon && <span className="node-style-icon" title="自定义库节点样式">{override.icon}</span>}
      {kind === 'call' && <div className="node-call-head"><span className="call-glyph">ƒ</span><span className="call-title">{callName}</span>{editable && <button className="jump-btn" title={`查看函数 ${callName} 的图`} onClick={(e) => { e.stopPropagation(); d.onJumpCallee?.(callName); }}>↗</button>}</div>}
      {formatted
        ? <code className={`node-stmt io-node-stmt printf-rich-node${formatted.name === 'scanf' ? ' scanf-rich-node' : ''}`} title={n.stmt || ''}><span className={`io-fn-name io-fn-${formatted.name}`}>{formatted.name}</span><span className="printf-rich-text">{formatted.parts.map((p, i) => p.kind === 'text' ? <span key={i}>{p.text}</span> : <span key={i} className="format-type-token node-format-token">{p.type}</span>)}</span></code>
        : kind === 'call'
        ? <code className="node-stmt node-call-args" title={n.stmt || ''}>{callArgumentsSuffix(n)}</code>
        : ioParts
        ? <code className="node-stmt io-node-stmt" title={n.stmt || ''}><span className={`io-fn-name io-fn-${ioParts.name}`}>{ioParts.name}</span><span className="io-paren">(</span><span className="io-args">{ioParts.args}</span><span className="io-paren">)</span></code>
        : <code className="node-stmt" title={n.stmt || ''}>{n.stmt || ';'}</code>}
    </>;
  } else if (kind === 'variable') {
    body = <div className="variable-node-body"><span className="variable-glyph">𝑥</span><span className="variable-node-name mono">{n.expr || '变量'}</span><span className="variable-node-role">{d.variableType || '赋值目标'}</span></div>;
  } else if (kind === 'value') {
    body = <div className="variable-node-body value-node-body"><span className="variable-glyph value-glyph">#</span><span className="value-node-expression mono">{n.expr || '0'}</span><span className="variable-node-role value-node-role">值源</span></div>;
  } else if (kind === 'assign') {
    const current = n.expr || '';
    body = <div className="variable-node-body assign-node-body" title={current ? `${assignType || '变量'} ${current} · 双击编辑变量` : '未选择变量 · 双击编辑'}><span className="variable-glyph assign-glyph" aria-hidden="true">=</span>{current ? <><span className="variable-node-name assign-node-name mono">{current}</span><span className="variable-node-role assign-node-type">{assignType || '变量'}</span></> : <span className="assign-node-placeholder">未选择变量 · 双击编辑</span>}</div>;
  } else if (kind === 'if') {
    body = d.externalBool
      ? <div className="node-cond-main"><span className="cond-kw">IF</span><span className="if-external-bool">外部布尔条件</span></div>
      : <div className="node-cond-main"><span className="cond-kw">if</span><code title={n.cond || ''}>{n.cond || '条件'}</code></div>;
  } else if (kind === 'logic') {
    body = <div className="logic-node-body"><code className="logic-operator" aria-label={`${n.logicOp || '='} ${logicIsLogical ? '逻辑节点（与或非）' : '判断节点（比较）'}`}>{n.logicOp || '='}</code></div>;
  } else if (kind === 'while' || kind === 'dowhile') {
    body = <>
      <div className="node-loop-head"><span className="loop-glyph">{kind === 'dowhile' ? 'do · while' : 'while'}</span></div>
      <div className="cond-chips">{condBtn('cond', kind === 'dowhile' ? '继续' : '继续条件')}</div>
    </>;
  } else if (kind === 'for') {
    body = <>
      <div className="node-loop-head"><span className="loop-glyph">for</span>{n.init ? <code className="loop-init" title={n.init}>init: {n.init}</code> : <span className="loop-init loop-empty">init 空</span>}</div>
      <div className="cond-chips">{d.externalBool ? <span className="if-external-bool">外部布尔条件</span> : condBtn('cond', '继续条件')}</div>
      <div className="loop-inline-step" title="步进已内联在 for 节点中"><span>↻ 步进</span> <code>{n.step || '（空）'}</code></div>
    </>;
  } else if (kind === 'return') {
    body = <code className="node-return-code" title={n.expr || ''}>↩ return{n.expr ? ` ${n.expr}` : ''}</code>;
  } else if (kind === 'break' || kind === 'continue') {
    body = <div className="node-plain-label">{kind === 'break' ? 'break' : 'continue'}</div>;
  }

  return (
    <div className={cls} style={{ width: w, height: h }} onDoubleClick={dbl} title={!editable ? undefined : kind === 'if' && d.externalBool ? '外部布尔条件：由左侧判断节点提供，内部条件不可编辑' : kind === 'for' && d.externalBool ? '外部布尔继续条件：由左侧判断/逻辑节点提供，内部条件不可编辑' : '双击编辑节点'}>
      <svg className="node-shape" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true"><Shape shape={shape} w={w} h={h} fill={fill} stroke={strokeColor} sw={sw} /></svg>
      <div className={`node-content ${shape === 'diamond' ? 'diamond-content' : ''} ${shape === 'parallelogram' ? 'para-content' : ''}`} style={{ color: base.color }}>{body}</div>
      {handles}
    </div>
  );
}

export default memo(FlowNodeInner);
