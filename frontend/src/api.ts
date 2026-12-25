import type { Graph, LibsResponse, Library, Snapshot } from './types';

async function request<T = any>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, options);
  const text = await res.text();
  let data: any;
  try { data = text ? JSON.parse(text) : {}; } catch { throw new Error(`服务端返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`); }
  if (!res.ok && data.ok !== false) throw new Error(data?.errors?.[0]?.msg || `HTTP ${res.status}`);
  return data as T;
}
const post = <T = any>(url: string, body: any = {}) => request<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const api = {
  health: () => request('/api/health'),
  fromCode: (code: string) => post('/api/from-code', { code }),
  toCode: (graph: Graph) => post('/api/to-code', { graph }),
  validate: (graph: Graph) => post('/api/validate', { graph }),
  createSession: (code: string, includes: string[], stdin?: string) => post('/api/session', { code, includes, ...(stdin !== undefined ? { stdin } : {}) }),
  step: (sid: string, mode: 'in' | 'over' | 'out') => post<Snapshot>(`/api/session/${sid}/step`, { mode }),
  run: (sid: string) => post<Snapshot>(`/api/session/${sid}/run`, {}),
  back: (sid: string) => post<Snapshot>(`/api/session/${sid}/back`, {}),
  reset: (sid: string) => post<Snapshot>(`/api/session/${sid}/reset`, {}),
  appendInput: (sid: string, text: string, clear = false) => post<Snapshot>(`/api/session/${sid}/input`, { text, ...(clear ? { clear: true } : {}) }),
  state: (sid: string) => request<Snapshot>(`/api/session/${sid}/state`),
  libs: () => request<LibsResponse>('/api/libs'),
  libImport: (lib: any) => post('/api/libs/import', { lib }),
  libSave: (lib: Library) => post('/api/libs/save', { lib }),
  libDelete: (name: string) => post('/api/libs/delete', { name }),
  libExportUrl: (name: string) => `/api/libs/export?name=${encodeURIComponent(name)}`,
  ai: (system: string, user: string, apiKey?: string) => post('/api/ai', { system, user, apiKey: apiKey || undefined }),
};

export function firstError(errors: any): string {
  if (!errors) return '未知错误';
  if (Array.isArray(errors)) { const e = errors.find((x: any) => !x.warning) || errors[0]; return e ? (e.nodeId ? `[${e.nodeId}] ${e.msg}` : e.msg || JSON.stringify(e)) : '未知错误'; }
  return String(errors);
}
