import { Handle, Position, type NodeProps } from '@xyflow/react';

export interface StructNodeData { tag: string; members: Array<{ name: string; type: string; decl?: string }>; width: number; [key: string]: any; }

/** Fixed card geometry = header height + one uniformly spaced row per member. The layout and
 *  member-row source handles both use these constants so wires start exactly on their own row. */
export const STRUCT_HEADER_H = 38;
export const STRUCT_ROW_H = 32;
/** Vertical centre of the first member row inside the restored compact teal card. */
export const STRUCT_SOURCE_TOP = 46;
export function structCardHeight(memberCount: number): number { return STRUCT_HEADER_H + Math.max(0, memberCount) * STRUCT_ROW_H; }

/** Read-only declaration card for one named struct. Listed beside the function's variable list. */
export default function StructNode({ data, selected }: NodeProps) {
  const d = data as StructNodeData;
  return <div className={`struct-list-node ${selected ? 'selected' : ''}`} style={{ width: `${d.width}px`, height: `${structCardHeight(d.members.length)}px` }} data-testid="struct-list-node" data-struct-tag={d.tag} data-auto-width={d.width} title={`结构体声明 struct ${d.tag} · ${d.members.length} 个成员`}>
    <Handle type="target" position={Position.Left} id="target-left" className="struct-ref-handle struct-card-target" style={{ top: STRUCT_HEADER_H / 2 }} title="结构体引用输入" aria-label="结构体引用输入" />
    <div className="struct-list-head"><span className="struct-list-icon">struct</span><span className="struct-list-tag mono" data-testid="struct-tag">{d.tag}</span><span className="struct-list-count">{d.members.length} 成员</span></div>
    <div className="struct-member-rows">
      {d.members.map((m, i) => <div className="struct-member-row" data-testid="struct-member-row" data-member-name={m.name} key={`${m.name}:${m.type}`}>
        <span className="struct-member-index">{i + 1}</span>
        <span className="struct-member-type mono" title={m.type}>{m.type}</span>
        <span className="struct-member-name mono">{m.name}</span>
        <Handle type="source" position={Position.Right} id={`source-member-${i}`} className="struct-ref-handle struct-member-source" style={{ top: STRUCT_SOURCE_TOP + i * STRUCT_ROW_H }} title={`成员 ${m.name} 的类型引用出口`} aria-label={`成员 ${m.name} 的结构体引用输出`} />
      </div>)}
    </div>
  </div>;
}
