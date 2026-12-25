import { useEffect, useRef, useState } from 'react';
import { api, firstError } from './api';
import type { Graph, LibsResponse } from './types';

interface Props {
  preproc: { includes: string[]; defines: Array<{ name: string; value: string }> };
  libs: LibsResponse;
  editable: boolean;
  onGraphChange: (g: Graph) => Promise<boolean>;
  graph: Graph;
  onLibsChanged: () => Promise<void> | void;
  onToast: (msg: string) => void;
}

export default function PreprocBar({ preproc, libs, editable, onGraphChange, graph, onLibsChanged, onToast }: Props) {
  const [defs, setDefs] = useState(preproc.defines || []);
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  useEffect(() => { setDefs(preproc.defines || []); }, [JSON.stringify(preproc.defines)]);

  const includes = preproc.includes || [];
  const toggle = async (name: string) => {
    if (!editable) return;
    const next = includes.includes(name) ? includes.filter(x => x !== name) : [...includes, name];
    await onGraphChange({ ...graph, preproc: { ...preproc, includes: next } });
  };
  const commitDefs = async (next: Array<{ name: string; value: string }>) => {
    setDefs(next);
    if (!editable) return;
    const ok = await onGraphChange({ ...graph, preproc: { ...preproc, defines: next } });
    if (!ok) setDefs(preproc.defines || []);
  };
  const onImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    setImporting(true);
    try {
      let obj: any; try { obj = JSON.parse(await file.text()); } catch { onToast('库文件不是合法 JSON'); return; }
      const res = await api.libImport(obj);
      if (!res.ok) { onToast('导入失败：' + firstError(res.errors)); return; }
      await onLibsChanged(); onToast(`已导入自定义库 ${res.name}，可在「包含」中勾选使用`);
    } catch (err: any) { onToast('导入失败：' + (err?.message || err)); }
    finally { setImporting(false); }
  };

  return (
    <div className={`preproc-bar ${editable ? '' : 'is-disabled'}`}>
      <div className="preproc-row">
        <span className="preproc-label"><span className="preproc-icon">#</span>包含</span>
        <div className="preproc-libs">
          {(libs.builtin || []).map(l => (
            <label key={l.name} className={`lib-check ${includes.includes(l.name) ? 'checked' : ''}`} title={`#include <${l.name}>`}>
              <input type="checkbox" checked={includes.includes(l.name)} disabled={!editable} onChange={() => toggle(l.name)} />
              <span className="checkbox-ui">{includes.includes(l.name) ? '✓' : ''}</span>
              <span className="lib-name">{l.name}</span>
            </label>
          ))}
          {(libs.custom || []).map(l => (
            <label key={l.name} className={`lib-check custom ${includes.includes(l.name) ? 'checked' : ''}`} title={`#include "${l.header || l.name + '.h'}" · ${l.label || l.name}`}>
              <input type="checkbox" checked={includes.includes(l.name)} disabled={!editable} onChange={() => toggle(l.name)} />
              <span className="checkbox-ui">{includes.includes(l.name) ? '✓' : ''}</span>
              <span className="lib-name">{l.name}</span>
              <span className="custom-dot">自定义</span>
            </label>
          ))}
          {!(libs.custom || []).length && <span className="no-custom">暂无自定义库</span>}
        </div>
        <button className="btn tiny ghost import-btn" type="button" disabled={importing} onClick={() => fileRef.current?.click()} title="选择 .lib.json 自定义库文件导入">{importing ? '导入中…' : '⬆ 导入自定义库'}</button>
        <input ref={fileRef} type="file" accept=".json,.lib.json,application/json" style={{ display: 'none' }} onChange={onImport} data-testid="lib-import-input" />
      </div>
      <div className="preproc-row macros-row">
        <span className="preproc-label"><span className="preproc-icon">ƒ</span>宏</span>
        <div className="macro-list">
          {defs.map((d, i) => (
            <span className="macro-chip" key={i}>
              <span className="hash">#define</span>
              <input className="macro-name" value={d.name} disabled={!editable} spellCheck={false} placeholder="NAME" onChange={e => { const n = defs.map((x, j) => j === i ? { ...x, name: e.target.value } : x); setDefs(n); }} onBlur={() => commitDefs(defs)} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
              <input className="macro-value" value={d.value} disabled={!editable} spellCheck={false} placeholder="值（可为空）" onChange={e => { const n = defs.map((x, j) => j === i ? { ...x, value: e.target.value } : x); setDefs(n); }} onBlur={() => commitDefs(defs)} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
              {editable && <button className="macro-del" title="删除宏" onClick={() => commitDefs(defs.filter((_, j) => j !== i))}>×</button>}
            </span>
          ))}
          {!defs.length && <span className="no-macro">没有对象式宏</span>}
          {editable && <button className="btn tiny ghost add-macro" type="button" onClick={() => commitDefs([...defs, { name: `N${defs.length + 1}`, value: '1' }])}>＋ 添加宏</button>}
        </div>
        <span className="preproc-sync-hint" title="预处理区的内容独立存于图 JSON 的 preproc 字段，不画成节点">{editable ? '修改即同步左侧 C 代码 ↔ preproc' : '只读：代码是主编辑区，包含/宏来自 #include 与 #define'}</span>
      </div>
    </div>
  );
}
