import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { CATEGORY_COLORS } from './catalog';
import type { CallGraphNode } from './graphOps';
import { fnDims } from './functionGraphLayout';

export interface FunctionNodeData { cnode: CallGraphNode; current?: boolean; [key: string]: any; }

function FunctionNodeInner({ data, selected }: NodeProps) {
  const d = data as FunctionNodeData; const n = d.cnode; const c = CATEGORY_COLORS[n.category] || CATEGORY_COLORS.user;
  const dim = fnDims(n); const icon = n.category === 'entry' ? '▶' : n.category === 'library' ? '★' : 'ƒ';
  const isBuiltin = n.category === 'builtin';
  return <div className={`function-node cat-${n.category} ${d.current ? 'fn-current' : ''} ${selected ? 'is-selected' : ''}`} style={{ width: dim.w, height: dim.h, background: c.bg, borderColor: c.border }} data-fn={n.name} data-category={n.category}>
    <Handle type="target" position={Position.Left} id="in" className="fn-handle fn-in" style={{ left: -1 }} title="调用输入" aria-label="调用输入" />
    <div className="fn-card-head" style={{ color: c.text }}>
      <span className="fn-card-glyph" style={{ background: c.badge }}>{icon}</span>
      <span className="fn-card-kind">{isBuiltin ? `外部库 · ${n.libLabel || n.libName || 'builtin'}` : n.category === 'library' ? `自定义库 · ${n.libLabel || n.libName || 'custom'}` : n.category === 'entry' ? '入口函数 · program entry' : '用户函数 · user function'}</span>
      {d.current && <span className="fn-running-badge"><i />当前执行</span>}
      {n.incoming > 0 && !d.current && <span className="fn-called-badge">被调用 {n.incoming} 处</span>}
    </div>
    <div className="fn-card-main">
      <div className="fn-card-name"><span className="fn-name-mono">{n.name}</span><span className="fn-ret-chip">{n.ret}</span></div>
      <code className="fn-card-sig" title={n.signature}>{n.signature}</code>
    </div>
    <div className="fn-card-foot" style={{ borderColor: c.border + '55' }}>
      {isBuiltin ? <span>内建实现 · {n.libLabel || n.libName} · 双击查看提示</span> : <><span>{n.bodyNodes} 个控制流节点</span><span className="fn-dot">·</span><span>{n.outgoing} 个出向调用</span></>}
      {!isBuiltin && <span className="fn-enter-hint">双击进入流程图 →</span>}
    </div>
    <Handle type="source" position={Position.Right} id="out" className="fn-handle fn-out" style={{ right: -1 }} title="调用输出" aria-label="调用输出" />
  </div>;
}
export default memo(FunctionNodeInner);
