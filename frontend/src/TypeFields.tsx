/* Shared type selectors and editable parameter rows for every function-declaration surface. */
export const TYPE_OPTIONS = ['int', 'long', 'short', 'char', 'unsigned int', 'unsigned long', 'unsigned short', 'unsigned char', 'float', 'double', 'char *', 'const char *', 'void *'];
export const RETURN_TYPE_OPTIONS = ['void', ...TYPE_OPTIONS];
/** Same dynamic vocabulary as variable declarations, plus void for function return types. */
export function graphAwareTypeOptions(graph?: { structs?: Array<{ tag: string }>; typedefs?: string[] } | null, includeVoid = false): string[] {
  const typedefs = ((graph?.typedefs || []) as string[]).map(raw => {
    const s = raw.trim(); if (!/\btypedef\b/.test(s)) return s;
    const m = s.match(/([A-Za-z_][A-Za-z0-9_]*)\s*;?\s*$/); return m ? m[1]! : '';
  }).filter(Boolean);
  const dynamic = [...(graph?.structs || []).map(s => `struct ${s.tag}`), ...typedefs];
  return [...new Set([...(includeVoid ? ['void'] : []), ...TYPE_OPTIONS, ...dynamic])].filter(Boolean);
}
export type ParamRow = { id: number; type: string; name: string };
let paramRowSeq = 1;
export function createParamRow(type = 'int', name = ''): ParamRow { return { id: paramRowSeq++, type, name }; }
export function serializeParamRows(rows: ParamRow[]): string {
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i].name.trim();
    if (!name) throw new Error(`请填写第 ${i + 1} 行形参名，或删除该行`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`第 ${i + 1} 行形参名「${name}」不是合法 C 标识符`);
    if (rows.findIndex(r => r.name.trim() === name) !== i) throw new Error(`形参名 ${name} 重复，请修改或删除重复行`);
  }
  return rows.map(r => `${r.type} ${r.name.trim()}`).join(', ');
}
export function TypeSelect({ value, options = TYPE_OPTIONS, onChange, testId, label, title, className = '' }: { value: string; options?: string[]; onChange: (v: string) => void; testId?: string; label?: string; title?: string; className?: string }) {
  const all = options.includes(value) ? options : [value, ...options];
  return <select className={`mono type-select ${className}`} data-testid={testId} aria-label={label} title={title} value={value} onChange={e => onChange(e.target.value)}>
    {all.map(t => <option key={t} value={t}>{t}</option>)}
  </select>;
}
export function ParamRowsEditor({ rows, onChange, compact = false, typeOptions = TYPE_OPTIONS }: { rows: ParamRow[]; onChange: (rows: ParamRow[]) => void; compact?: boolean; typeOptions?: string[] }) {
  return <div className={`fn-param-section ${compact ? 'compact-param' : ''}`} data-testid="fn-param-section">
    <div className="fn-param-head"><span>参数列表 params · 每行一个形参（类型 + 名称）</span><small>{rows.length ? `${rows.length} 个形参 · 顺序即参数顺序` : '无参数（void）'}</small></div>
    {rows.length > 0 && <div className="fn-param-list">
      {rows.map((p, i) => <div className="fn-param-row" data-testid="fn-param-row" data-param-id={p.id} key={p.id}>
        <span className="fn-param-order">{i + 1}</span>
        <TypeSelect value={p.type} options={typeOptions} onChange={v => onChange(rows.map((q, j) => j === i ? { ...q, type: v } : q))} testId="fn-param-type" className="fn-param-type" label={`第 ${i + 1} 行形参类型`} title="形参类型" />
        <input className="mono fn-param-name" data-testid="fn-param-name" aria-label={`第 ${i + 1} 行形参名`} title="形参名" value={p.name} spellCheck={false} placeholder={`形参名 ${i + 1}`} onChange={e => onChange(rows.map((q, j) => j === i ? { ...q, name: e.target.value } : q))} />
        <button type="button" className="fn-param-btn" data-testid="fn-param-up" title="上移这一行" aria-label={`上移第 ${i + 1} 行`} disabled={i === 0} onClick={() => { const a = [...rows]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; onChange(a); }}>↑</button>
        <button type="button" className="fn-param-btn" data-testid="fn-param-down" title="下移这一行" aria-label={`下移第 ${i + 1} 行`} disabled={i === rows.length - 1} onClick={() => { const a = [...rows]; [a[i + 1], a[i]] = [a[i], a[i + 1]]; onChange(a); }}>↓</button>
        <button type="button" className="fn-param-btn danger-text" data-testid="fn-param-remove" title="删除这一行" aria-label={`删除第 ${i + 1} 行`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>×</button>
      </div>)}
    </div>}
    <button type="button" className="fn-param-add" data-testid="fn-param-add" onClick={() => onChange([...rows, createParamRow('int', '')])}><span>＋</span> 添加形参</button>
  </div>;
}
