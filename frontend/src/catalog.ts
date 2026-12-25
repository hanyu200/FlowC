import type { FunctionCallGraph, FunctionCategory } from './graphOps';
import type { GFunc, Graph, Library, LibFunction, LibsResponse } from './types';
import { collectVariableBindings } from './variables';

export interface PaletteItem {
  key: string;
  kind: string;
  label: string;
  desc?: string;
  icon?: string;
  badge?: string;
  disabled?: boolean;
  stmt?: string;
  callee?: string;
  includeName?: string;
  variable?: string;
  value?: string;
  expr?: string;
  logicOp?: string;
  logicKind?: 'logical' | 'judgment';
}
export interface PaletteCategory { id: string; label: string; icon?: string; accent?: string; hint?: string; items: PaletteItem[]; }

function paramList(params: LibFunction['params'] | string[] | undefined): string[] {
  if (Array.isArray(params)) return params.map(s => String(s).trim()).filter(s => s && s !== 'void');
  return String(params || '').split(',').map(s => s.trim()).filter(s => s && s !== 'void');
}
function argFor(param: string): string {
  const t = param.replace(/\s+/g, ' ').toLowerCase();
  if (/char\s*\*/.test(t)) return '""';
  return '0';
}
export function callTemplate(name: string, params: Array<string | undefined>): string {
  return `${name}(${params.map(p => argFor(String(p || ''))).join(', ')})`;
}
/** Default call statements for external library functions; every one parses with the FlowC subset. */
const BUILTIN_STMTS: Record<string, string> = {
  printf: 'printf("hello\\n")', puts: 'puts("hello")', putchar: "putchar('A')",
  sprintf: 'sprintf(0, "%d", 0)', snprintf: 'snprintf(0, 0, "%d", 0)',
  malloc: 'malloc(8)', calloc: 'calloc(1, 4)', realloc: 'realloc(0, 8)', free: 'free(0)',
  abs: 'abs(0)', rand: 'rand()', srand: 'srand(0)', exit: 'exit(0)', atoi: 'atoi("0")',
  strlen: 'strlen("")', strcmp: 'strcmp("a", "b")', strncmp: 'strncmp("a", "b", 1)',
  strcpy: 'strcpy(0, "a")', strncpy: 'strncpy(0, "a", 0)', strcat: 'strcat(0, "a")',
  strchr: "strchr(\"abc\", 'a')", memset: 'memset(0, 0, 0)', memcpy: 'memcpy(0, 0, 0)',
  isdigit: 'isdigit(0)', isalpha: 'isalpha(0)', isspace: 'isspace(0)', toupper: 'toupper(0)', tolower: 'tolower(0)',
  scanf: 'scanf("%d", &x)', getchar: 'getchar()',
};
function builtinStmt(name: string): string { return BUILTIN_STMTS[name] || `${name}()`; }
function isIoName(name: string): boolean { return ['printf', 'puts', 'putchar', 'sprintf', 'snprintf'].includes(name); }
function isIoLibFn(name: string): boolean { return isIoName(name) || name === 'scanf' || name === 'getchar'; }
function scanfTarget(fn: GFunc): { name: string; conv: string } | null {
  for (const p of (fn.params || [])) {
    const s = p.trim(); if (s.includes('*') || s.includes('[')) continue;
    const m = /^(?:(?:unsigned|signed)\s+)?(int|long)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
    if (m) return { name: m[2], conv: m[1] === 'long' ? '%ld' : '%d' };
  }
  for (const d of (fn.decls || [])) {
    const s = d.trim(); if (s.includes('*') || s.includes('[')) continue;
    const m = /^(?:(?:unsigned|signed)\s+)?(int|long)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(s);
    if (m) return { name: m[2], conv: m[1] === 'long' ? '%ld' : '%d' };
  }
  return null;
}
function scanfTemplate(fn: GFunc): string { const t = scanfTarget(fn); return t ? `scanf("${t.conv}", &${t.name})` : 'scanf("%*d")'; }

export function buildFlowCatalog(libs: LibsResponse, graph: Graph, fn: GFunc): PaletteCategory[] {
  const cats: PaletteCategory[] = [];
  cats.push({
    id: 'control', label: '控制流', icon: '⇄', accent: 'indigo',
    items: [
      { key: 'process', kind: 'process', label: '处理 process', icon: '▭', desc: '赋值 / 表达式语句，单出口 out' },
      { key: 'decl', kind: 'decl', label: '变量声明 / 初始化', icon: '𝑥', desc: '在函数入口上方添加声明节点，可带初值，如 int sum = 0;' },
      { key: 'io', kind: 'io', label: '输入输出 io', icon: '▱', desc: 'printf 等 I/O 调用语句' },
      { key: 'if', kind: 'if', label: '判断 if', icon: '◇', desc: '插入 if(1)，true 分支带一个可编辑占位处理节点' },
      { key: 'while', kind: 'while', label: '循环 while', icon: '↻', desc: '带 cond 继续条件的循环头；提前退出用循环体内的 if (...) break 节点' },
      { key: 'dowhile', kind: 'dowhile', label: '循环 do-while', icon: '↻', desc: '先执行一次再判断 cond 的循环；提前退出用循环体内的 if (...) break 节点' },
      { key: 'for', kind: 'for', label: '循环 for', icon: '↻', desc: 'init / cond / step 内联；提前退出用循环体内的 if / break。' },
      { key: 'return', kind: 'return', label: '返回 return', icon: '↩', desc: '终止当前路径并返回值（插在当前连线处）' },
      { key: 'break', kind: 'break', label: 'break', icon: '⏹', desc: '跳出最内层循环（仅循环体内合法）' },
      { key: 'continue', kind: 'continue', label: 'continue', icon: '⏭', desc: '回到循环头（for 的步进 i++ 已内联在 for 节点中）' },
      { key: 'start', kind: '', label: '开始 start', icon: '▶', desc: '每个函数只能有一个开始节点（已存在）', disabled: true },
      { key: 'end', kind: '', label: '结束 end', icon: '■', desc: '每个函数只能有一个结束节点（已存在）', disabled: true },
    ],
  });
  cats.push({
    id: 'values', label: '值 · 常量 / 表达式', icon: '#', accent: 'teal', hint: '双击填写值；右侧 value 口输出给赋值节点。',
    items: [
      { key: 'value', kind: 'value', label: '值', icon: '#', badge: 'value', value: '0', desc: '双击填写值；右侧 value 口输出给赋值节点。' },
    ],
  });
  cats.push({
    id: 'assign', label: '赋值', icon: '←', accent: 'violet', hint: '双击选择赋值目标；左侧 value 输入口连接值源。',
    items: [
      { key: 'assign', kind: 'assign', label: '赋值节点', icon: '←', badge: '= 变量', expr: '', desc: '双击选择赋值目标；左侧 value 输入口连接值源。' },
    ],
  });
  cats.push({
    id: 'logic', label: '逻辑 / 判断', icon: '▷', accent: 'blue', hint: '每种逻辑和判断运算符都是独立菜单项；像变量一样全部展开，点哪一项就创建对应的自由节点',
    items: [
      { key: 'logic-and', kind: 'logic', logicKind: 'logical', label: '逻辑节点 · &&（与）', icon: '∧', badge: 'bool', logicOp: '&&', desc: '布尔与 · 左右两个布尔输入' },
      { key: 'logic-or', kind: 'logic', logicKind: 'logical', label: '逻辑节点 · ||（或）', icon: '∨', badge: 'bool', logicOp: '||', desc: '布尔或 · 左右两个布尔输入' },
      { key: 'logic-not', kind: 'logic', logicKind: 'logical', label: '逻辑节点 · !（非）', icon: '¬', badge: 'bool', logicOp: '!', desc: '布尔非 · 只有左侧一个输入' },
      { key: 'judgment-lt', kind: 'logic', logicKind: 'judgment', label: '判断节点 · <（小于）', icon: '<', badge: 'bool', logicOp: '<', desc: '比较 · 左值小于右值' },
      { key: 'judgment-le', kind: 'logic', logicKind: 'judgment', label: '判断节点 · <=（小于等于）', icon: '≤', badge: 'bool', logicOp: '<=', desc: '比较 · 左值小于等于右值' },
      { key: 'judgment-eq', kind: 'logic', logicKind: 'judgment', label: '判断节点 · =（等于）', icon: '=', badge: 'bool', logicOp: '=', desc: '比较 · 相等（C 中写 ==）' },
      { key: 'judgment-ge', kind: 'logic', logicKind: 'judgment', label: '判断节点 · >=（大于等于）', icon: '≥', badge: 'bool', logicOp: '>=', desc: '比较 · 左值大于等于右值' },
      { key: 'judgment-gt', kind: 'logic', logicKind: 'judgment', label: '判断节点 · >（大于）', icon: '>', badge: 'bool', logicOp: '>', desc: '比较 · 左值大于右值' },
    ],
  });
  for (const lib of (libs.builtin || [])) {
    cats.push({
      id: `ext:${lib.name}`, label: `外部库 · ${lib.label || lib.name}`, icon: 'ƒ', accent: 'teal', hint: lib.name,
      items: (lib.functions || []).map((f: LibFunction) => {
        const io = isIoLibFn(f.name);
        return {
          key: `builtin:${lib.name}:${f.name}`, kind: io ? 'io' : 'call', label: f.name, icon: io ? '▱' : 'ƒ', badge: f.ret,
          desc: `${f.ret} ${f.name}(${paramList(f.params).join(', ')})${f.name === 'scanf' ? ' · 从 stdin 输入缓冲区读取，自动拼一个本函数变量的地址' : f.name === 'getchar' ? ' · 从 stdin 输入缓冲区读取 1 个字符（EOF = -1）' : ''}`, stmt: f.name === 'scanf' ? scanfTemplate(fn) : builtinStmt(f.name), callee: f.name, includeName: lib.name,
        };
      }),
    });
  }
  for (const lib of (libs.custom || [])) {
    cats.push({
      id: `custom:${lib.name}`, label: `自定义库 · ${lib.label || lib.name}`, icon: '★', accent: 'violet', hint: lib.name,
      items: (lib.functions || []).map((f: LibFunction) => {
        const params = paramList(f.params);
        return { key: `custom:${lib.name}:${f.name}`, kind: 'libraryfn', label: f.name, icon: '★', badge: f.ret, desc: `${f.ret} ${f.name}(${params.join(', ')})`, stmt: callTemplate(f.name, params), callee: f.name, includeName: lib.name };
      }),
    });
  }
  cats.push({
    id: 'userfn', label: '函数 · 用户定义', icon: 'ƒ', accent: 'orange', hint: '调用后会进入被调函数的栈帧',
    items: (graph.functions || []).map(f => ({ key: `userfn:${f.name}`, kind: 'userfn', label: f.name, icon: 'ƒ', badge: f.ret, desc: `${f.ret} ${f.name}(${(f.params || []).join(', ') || 'void'})`, stmt: callTemplate(f.name, f.params || []), callee: f.name })),
  });
  const variables = collectVariableBindings(fn, graph);
  if (variables.length) cats.push({
    id: 'variables', label: '变量 · 赋值目标', icon: '𝑥', accent: 'violet', hint: '从有返回值的函数节点的紫色 value 口拉线到变量节点完成赋值',
    items: variables.map(v => ({ key: `variable:${v.name}`, kind: 'variable', label: v.name, icon: v.member ? '◈' : '𝑥', badge: v.type, variable: v.name,
      desc: `${v.member ? '结构体成员' : '变量'} ${v.name}（${v.type}）· 作为函数返回值赋值目标；连接后生成 ${v.name} = 函数调用();` })),
  });
  return cats;
}

export interface OverviewCatalog extends Array<PaletteCategory> {}
export function buildOverviewCatalog(cg: FunctionCallGraph): PaletteCategory[] {
  const openItems: PaletteItem[] = cg.nodes.filter(n => n.category === 'entry' || n.category === 'user').map(n => ({
    key: `open:${n.id}`, kind: 'openfn', label: n.name, icon: n.category === 'entry' ? '▶' : 'ƒ', badge: n.category === 'entry' ? '入口' : n.ret,
    desc: `${n.signature} · 双击打开内部流程图`,
  }));
  const cats: PaletteCategory[] = [
    { id: 'newfn', label: '函数节点', icon: '＋', accent: 'indigo', hint: '每个函数是一张节点卡片', items: [{ key: 'new-fn', kind: 'newfn', label: '新建函数节点…', icon: '＋', desc: '创建一个新的函数定义（start → end）并加入函数图' }] },
    { id: 'openfn', label: '打开已有函数', icon: 'ƒ', accent: 'blue', hint: '双击画布上的节点也可以', items: openItems },
  ];
  return cats;
}
export const CATEGORY_COLORS: Record<FunctionCategory, { bg: string; border: string; text: string; badge: string; label: string }> = {
  entry: { bg: '#ecfdf5', border: '#34d399', text: '#065f46', badge: '#10b981', label: '入口函数' },
  user: { bg: '#eff6ff', border: '#60a5fa', text: '#1e40af', badge: '#3b82f6', label: '用户函数' },
  library: { bg: '#f5f3ff', border: '#a78bfa', text: '#5b21b6', badge: '#8b5cf6', label: '自定义库函数' },
  builtin: { bg: '#f0fdfa', border: '#2dd4bf', text: '#115e59', badge: '#14b8a6', label: '外部库函数' },
};
