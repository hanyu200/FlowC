import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { PROMPT_TEMPLATES, STYLE_PROMPT_HINT, buildTaskPrompt, type AiTaskId } from './prompts';
import type { AiLogEntry } from './types';

interface Props {
  open: boolean;
  onClose: () => void;
  currentCode: string;
  onApplyCode: (code: string) => void;
  logs: AiLogEntry[];
  onLog: (entry: AiLogEntry) => void;
  onClearLogs: () => void;
}

export function extractCode(text: string): string {
  const fence = /```(?:c|cpp|C)?\s*\n([\s\S]*?)```/i.exec(text || '');
  if (fence) return fence[1].trim() + '\n';
  return (text || '').trim() + '\n';
}

function taskName(task?: string): string {
  if (task === 'fix') return 'AI 改 bug';
  if (task === 'explain') return 'AI 解释代码';
  if (task === 'generate') return 'AI 生成代码';
  return 'AI 生成 C 代码';
}

export function logsToMarkdown(logs: AiLogEntry[]): string {
  const lines: string[] = ['# FlowC · 提示词对话记录', '', `> 导出时间：${new Date().toLocaleString()} · 共 ${logs.length} 条调用（每条都包含当时实际发送的 system / user 与模型返回）`, ''];
  logs.forEach((l, i) => {
    lines.push(`## ${i + 1}. ${l.time} · ${taskName(l.task)} · ${l.ok ? '成功' : '失败'}`, '', '### 系统提示词（system）', '', '```text', l.system, '```', '', '### 用户提示词（user）', '', '```text', l.user, '```', '', '### AI 返回（assistant）', '', '```text', l.response || '（无返回）', '```', '');
  });
  return lines.join('\n');
}

function downloadText(name: string, text: string, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// System prompts are saved per assistant task. v2 keys avoid inheriting the old one-size-fits-all
// prompt (which both forbade float and forced code-only replies even for explanations).
const SYSTEM_KEYS: Record<AiTaskId, string> = { generate: 'flowc_ai_system_v2_generate', fix: 'flowc_ai_system_v2_fix', explain: 'flowc_ai_system_v2_explain' };
function readSystems(): Record<AiTaskId, string> {
  const out = {} as Record<AiTaskId, string>;
  for (const template of PROMPT_TEMPLATES) out[template.id] = localStorage.getItem(SYSTEM_KEYS[template.id]) || template.system;
  return out;
}

export default function AiPanel({ open, onClose, currentCode, onApplyCode, logs, onLog, onClearLogs }: Props) {
  const [systems, setSystems] = useState<Record<AiTaskId, string>>(() => readSystems());
  const [apiKey, setApiKey] = useState(() => localStorage.getItem('flowc_api_key') || '');
  const [activeTask, setActiveTask] = useState<AiTaskId>('generate');
  const [user, setUser] = useState(() => buildTaskPrompt('generate', currentCode));
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [lastResult, setLastResult] = useState<{ task: AiTaskId; text: string } | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);
  const template = PROMPT_TEMPLATES.find(t => t.id === activeTask) || PROMPT_TEMPLATES[0];
  const system = systems[activeTask];
  const setSystem = (value: string) => setSystems(prev => ({ ...prev, [activeTask]: value }));
  useEffect(() => { for (const item of PROMPT_TEMPLATES) localStorage.setItem(SYSTEM_KEYS[item.id], systems[item.id]); }, [systems]);
  useEffect(() => { if (apiKey) localStorage.setItem('flowc_api_key', apiKey); else localStorage.removeItem('flowc_api_key'); }, [apiKey]);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setNotice(null);
      // Contextual modes must use the code that is in the editor now, even if this task stayed
      // selected while the panel was closed and the user edited the code in between.
      if (activeTask !== 'generate') setUser(buildTaskPrompt(activeTask, currentCode));
    }
    wasOpenRef.current = open;
  }, [open]);
  if (!open) return null;

  const chooseTemplate = (next: typeof PROMPT_TEMPLATES[number]) => {
    if (loading) return;
    setActiveTask(next.id);
    setUser(buildTaskPrompt(next.id, currentCode));
    setLastResult(null);
    setNotice(null);
  };
  const copyPrompt = async (text: string) => { try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1800); return true; } catch { return false; } };
  const generate = async () => {
    if (!user.trim()) { setNotice({ kind: 'err', text: '请先描述需求或选择提示词模板。' }); return; }
    const task = template.id, taskSystem = system, taskUser = user;
    setLoading(true); setNotice(null); setLastResult(null);
    const time = new Date().toLocaleString();
    try {
      const res = await api.ai(taskSystem, taskUser, apiKey.trim() || undefined);
      if (res.ok) {
        const text = String(res.text || '');
        onLog({ id: `${Date.now()}`, time, kind: 'chat', task, system: taskSystem, user: taskUser, response: text, ok: true });
        setLastResult({ task, text });
        if (template.appliesCode) {
          const code = extractCode(text); onApplyCode(code);
          setNotice({ kind: 'ok', text: task === 'fix' ? '修复完成：修正后的完整 C 已填入左侧代码栏并自动重新生成流程图。本次调用已记入下方日志。' : '生成成功：已填入左侧代码栏并自动调用 from-code 生成流程图。本次调用已记入下方日志。' });
        } else {
          setNotice({ kind: 'ok', text: '解释完成：结果已显示在下方「AI 解释」，当前代码和流程图未被修改。本次调用已记入下方日志。' });
        }
      } else {
        const msg = res.errors?.[0]?.msg || res.errors?.[0]?.message || 'AI 调用失败'; const copiedOk = await copyPrompt(`【系统提示词】\n${taskSystem}\n\n【用户提示词】\n${taskUser}`);
        onLog({ id: `${Date.now()}`, time, kind: 'chat', task, system: taskSystem, user: taskUser, response: `调用失败：${msg}`, ok: false });
        setNotice({ kind: 'err', text: `${template.title}调用失败：${msg}${copiedOk ? ' 已将 system + user 提示词复制到剪贴板，可到 DeepSeek 网页版粘贴使用。' : ' 复制提示词失败，请手动选择文本复制。'}` });
      }
    } catch (err: any) {
      const msg = 'AI 调用异常：' + (err?.message || err);
      onLog({ id: `${Date.now()}`, time, kind: 'chat', task, system: taskSystem, user: taskUser, response: msg, ok: false });
      setNotice({ kind: 'err', text: msg });
    }
    finally { setLoading(false); requestAnimationFrame(() => bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' })); }
  };
  const exportLogs = () => { if (!logs.length) { setNotice({ kind: 'info', text: '还没有 AI 调用日志可导出。' }); return; } downloadText('flowc-prompt-log.md', logsToMarkdown(logs), 'text/markdown;charset=utf-8'); setNotice({ kind: 'ok', text: `已导出 ${logs.length} 条调用记录为 Markdown。` }); };

  return <div className="ai-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <aside className="ai-panel" role="dialog" aria-label="FlowC AI 编程助手" data-testid="ai-panel">
      <div className="ai-head">
        <div className="ai-title-wrap"><div className="ai-logo">✦</div><div><h2>FlowC AI 编程助手</h2><div className="ai-subtitle">生成代码 · 改 bug · 解释代码</div></div></div>
        <button className="icon-btn" onClick={onClose} aria-label="关闭 AI 面板">×</button>
      </div>
      <div className="ai-body" ref={bodyRef}>
        <div className="ai-model-row"><span className="model-chip">model · <b>deepseek-chat</b></span><span className="ai-flow-hint">{template.flowHint}</span></div>
        <section className="ai-section">
          <div className="ai-sec-head"><span className="ai-step-num">1</span>选择 AI 编程助手用途 <span className="sec-sub">1 生成代码 · 2 改 bug · 3 解释代码</span></div>
          <div className="tpl-row">{PROMPT_TEMPLATES.map((t, i) => <button key={t.id} className={`tpl-btn ${activeTask === t.id ? 'active' : ''}`} onClick={() => chooseTemplate(t)} disabled={loading} title={t.hint} data-task={t.id}><span className="tpl-num">{i + 1}</span><span>{t.title}</span></button>)}</div>
          <div className="tpl-hint">当前：{template.title} · 下方提示词可编辑</div>
        </section>
        <section className="ai-section">
          <div className="ai-sec-head"><span className="ai-step-num">2</span>{activeTask === 'generate' ? '描述需求' : activeTask === 'fix' ? '检查当前代码并补充问题' : '解释当前代码并补充问题'} <span className="sec-sub">{activeTask === 'generate' ? 'user 提示词（可编辑）' : '已自动带入当前 C 代码 · user 可编辑'}</span></div>
          <textarea className="ai-textarea user" data-testid="ai-user" rows={6} value={user} spellCheck={false} onChange={e => setUser(e.target.value)} placeholder={template.placeholder} />
          <div className="char-count">{user.length} 字符</div>
        </section>
        <section className="ai-section">
          <div className="ai-sec-head"><span className="ai-step-num">3</span>{template.title} · 系统提示词 <span className="sec-sub">system · 按用途分别保存</span><button className="link-btn" onClick={() => setSystem(template.system)}>恢复本用途默认</button></div>
          <textarea className="ai-textarea system" rows={8} value={system} spellCheck={false} data-testid="ai-system" onChange={e => setSystem(e.target.value)} placeholder="设定模型角色与输出格式…" />
        </section>
        <section className="ai-section">
          <div className="ai-sec-head"><span className="ai-step-num">4</span>DeepSeek API Key <span className="sec-sub">可选：留空则使用后端环境变量 DEEPSEEK_API_KEY</span></div>
          <div className="key-row"><input className="ai-input mono" type="password" data-testid="ai-key" value={apiKey} autoComplete="off" spellCheck={false} placeholder="sk-…（仅保存在本浏览器 localStorage）" onChange={e => setApiKey(e.target.value)} /><button className="btn ghost tiny" onClick={() => setApiKey('')} disabled={!apiKey}>清除</button></div>
          <div className="ai-privacy">🔒 Key 仅用于本次模型请求，不写入日志或导出文件。</div>
        </section>
        <div className="ai-actions">
          <button className="btn primary big ai-generate" onClick={generate} disabled={loading} data-testid="ai-generate">{loading ? <><span className="spinner" /> {template.loadingLabel}</> : <>✦ {template.actionLabel}</>}</button>
          <button className="btn ghost" onClick={() => { const t = `【系统提示词】\n${system}\n\n【用户提示词】\n${user}`; copyPrompt(t).then(ok => setNotice({ kind: ok ? 'ok' : 'info', text: ok ? '已复制 system + user 提示词到剪贴板。' : '复制失败，请手动选择文本复制。' })); }}>复制提示词</button>
        </div>
        {notice && <div className={`ai-notice ${notice.kind}`} data-testid="ai-notice">{notice.kind === 'ok' ? '✓ ' : notice.kind === 'err' ? '⚠ ' : 'ℹ '}{notice.text}</div>}
        {loading && <div className="ai-loading"><span className="spinner dark" /> 正在等待模型返回…</div>}
        {lastResult && lastResult.task !== 'explain' && <details className="ai-response"><summary>查看本次模型原始返回</summary><pre>{lastResult.text}</pre></details>}
        {lastResult && lastResult.task === 'explain' && <section className="ai-answer" data-testid="ai-answer"><div className="ai-answer-head"><span>AI 解释</span><small>仅解释代码 · 不会修改左侧 C 源码或流程图</small></div><div className="ai-answer-body">{lastResult.text}</div></section>}
        <div className="ai-log-head">
          <div className="ai-sec-head"><span className="ai-step-num">≡</span>调用日志 <span className="log-count">{logs.length}</span><span className="sec-sub">时间 · 用途 · system · user · 返回</span></div>
          <div className="ai-log-actions"><button className="btn tiny ghost" onClick={exportLogs} data-testid="ai-export">⬇ 导出 Markdown</button><button className="btn tiny ghost" onClick={() => setShowLogs(s => !s)}>{showLogs ? '收起日志' : `展开日志 (${logs.length})`}</button>{logs.length > 0 && <button className="btn tiny ghost danger-text" onClick={() => { if (confirm('确定清空所有 AI 调用日志？此操作不可撤销。')) onClearLogs(); }}>清空</button>}</div>
        </div>
        <div className="ai-log-note">每次调用都会记录用途与完整提示词，可导出为对话记录。{copied && ' 提示词已复制。'}</div>
        {showLogs && <div className="log-list">{[...logs].reverse().map(l => <details className="log-entry" key={l.id}><summary><span className={`log-status ${l.ok ? 'ok' : 'fail'}`}>{l.ok ? '✓' : '✕'}</span><span className="log-time">{l.time}</span><span className="log-task">{taskName(l.task).replace(/^AI /, '')}</span><code className="log-preview">{l.user.replace(/\s+/g, ' ').slice(0, 46)}…</code></summary><div className="log-body"><div className="log-label">用途 · {taskName(l.task)}</div><div className="log-label">system</div><pre>{l.system}</pre><div className="log-label">user</div><pre>{l.user}</pre><div className="log-label">assistant</div><pre>{l.response || '（无返回）'}</pre></div></details>)}</div>}
        <div className="ai-foot-hint">{STYLE_PROMPT_HINT}</div>
      </div>
    </aside>
  </div>;
}
