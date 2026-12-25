import type { NodeProps } from '@xyflow/react';

export interface DeclNodeData { decls: string[]; width: number; editable?: boolean; onEditDeclList?: () => void; onDeleteDecl?: (index: number) => void; [key: string]: any; }

/** One virtual card for the function's whole hoisted declaration list (GFunc.decls). */
export default function DeclNode({ data, selected }: NodeProps) {
  const d = data as DeclNodeData, decls = d.decls || [];
  return <div className={`decl-node decl-list-node ${selected ? 'selected' : ''} ${d.editable ? '' : 'readonly'}`} style={{ width: `${d.width}px` }} data-testid="decl-list-node" data-decl-count={decls.length} data-auto-width={d.width} title={d.editable ? '变量声明列表：双击整组编辑；每行 × 删除，或右键清空' : '变量声明列表'}>
    <div className="decl-node-head"><span className="decl-node-icon">𝑥</span><span className="decl-node-title">变量声明列表</span><span className="decl-count">{decls.length}</span>{d.editable && <span className="decl-node-edit-hint">双击编辑</span>}</div>
    <div className="decl-list-rows">
      {decls.map((decl, i) => <div className="decl-list-row" data-testid="decl-list-row" data-decl-index={i} key={`${i}:${decl}`}>
        <span className="decl-row-index">{i + 1}</span><code className="decl-node-code mono" title={decl}>{decl}</code>
        {d.editable && <button type="button" className="decl-row-delete" data-testid="decl-row-inline-delete" title="从列表删除这项声明" aria-label={`删除第 ${i + 1} 项变量声明`} onMouseDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); d.onDeleteDecl?.(i); }}>×</button>}
      </div>)}
    </div>
  </div>;
}
