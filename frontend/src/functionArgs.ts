/**
 * Helpers for the structured function-call editor: split a call into callee + actual
 * arguments and turn formal parameter declarations (e.g. "int a", "const char *s")
 * into the name / type pairs shown above each argument input.
 */
import type { Graph, LibsResponse } from './types';

export interface FunctionParam { name: string; type: string; raw: string; }
export interface CallExpressionParts { name: string; args: string[]; }
export interface CallableParams { params: FunctionParam[]; variadic: boolean; ret?: string; }

const TYPE_WORDS = new Set(['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'struct', 'union', 'enum', 'const', 'volatile', 'restrict', '_Bool']);

/** Split only commas at the top level, respecting nested () [] {}, string and char literals. */
export function splitCallArguments(text: string): string[] {
  const s = String(text ?? ''); if (!s.trim()) return [];
  const parts: string[] = []; let start = 0; let quote = ''; let escaped = false; let paren = 0, bracket = 0, brace = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') paren++; else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++; else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++; else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) { parts.push(s.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(s.slice(start).trim()); return parts;
}

/** Parse a simple call statement `name(args)` (a trailing semicolon is allowed). */
export function parseCallExpression(stmt?: string): CallExpressionParts | null {
  const s = String(stmt ?? '').trim().replace(/;\s*$/, '').trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s); if (!m) return null;
  const open = m[0].length - 1; let depth = 0; let quote = ''; let escaped = false;
  for (let i = open; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) { if (s.slice(i + 1).trim() !== '') return null; return { name: m[1]!, args: splitCallArguments(s.slice(open + 1, i)) }; } }
  }
  return null;
}
export function buildCallExpression(callee: string, args: string[]): string {
  return `${callee}(${args.map(a => String(a ?? '').trim()).join(', ')})`;
}

function normalizeType(t: string): string {
  let s = t.replace(/\s+/g, ' ').trim();
  // Keep pointer stars attached to each other, with one space after the base type: char **.
  const m = /^(.*?)\s*((?:\*\s*)+)$/.exec(s);
  if (m) { const base = m[1]!.trim(); const stars = m[2]!.replace(/\s+/g, ''); s = base ? `${base} ${stars}` : stars; }
  return s;
}
function parseOneParam(decl: string, index: number): FunctionParam | null {
  const raw = decl.replace(/\s+/g, ' ').trim(); if (!raw || raw === 'void' || raw === '...') return null;
  let s = raw; let arraySuffix = '';
  const am = /((?:\s*\[[^\]]*\])+)\s*$/.exec(s);
  if (am) { arraySuffix = am[1]!.replace(/\s+/g, ''); s = s.slice(0, am.index).trim(); }
  const ids = [...s.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)];
  if (ids.length >= 2) {
    const last = ids[ids.length - 1]!; const name = last[0]; const before = s.slice(0, last.index).trim();
    // "const char *" / "unsigned long" / "struct Point" have no declarator name: the last identifier is still a type.
    const tagOnly = /^(struct|union|enum)$/.test(before);
    if (name && before && !TYPE_WORDS.has(name) && !tagOnly) return { name, type: normalizeType(before) + arraySuffix, raw };
  }
  // Unnamed prototype parameter: keep the type visible but give the field a stable label.
  return { name: `参数${index + 1}`, type: normalizeType(s) + arraySuffix, raw };
}
export function parseParamDeclarations(params: string[] | string | undefined | null): FunctionParam[] {
  const rawList: string[] = Array.isArray(params) ? params.flatMap(p => splitCallArguments(String(p))) : splitCallArguments(String(params ?? ''));
  const out: FunctionParam[] = [];
  for (const raw of rawList) { const p = parseOneParam(raw, out.length); if (p) out.push(p); }
  return out;
}

/** Find a callable's formal parameters from user functions, imported library functions or builtin metadata. */
export function resolveCallableParams(graph: Graph, libs: LibsResponse, callee: string): CallableParams | null {
  const own = [...(graph.functions || []), ...(graph.libraryFunctions || [])].find(f => f.name === callee);
  if (own) return { params: parseParamDeclarations(own.params), variadic: false, ret: own.ret || '' };
  for (const lib of [...(libs.builtin || []), ...(libs.custom || [])]) {
    const fn = (lib.functions || []).find(x => x.name === callee); if (!fn) continue;
    return { params: parseParamDeclarations(fn.params), variadic: !!fn.variadic, ret: fn.ret || '' };
  }
  return null;
}
/** Whether a pure function-call node produces a value (non-void return) that can drive a variable node. */
export function isValueProducingCall(node: { kind: string; stmt?: string; callee?: string }, graph: Graph, libs: LibsResponse): boolean {
  if (node.kind === 'value') return true; // literal/expression source, no call expression or control ports
  if (!['call', 'io', 'process'].includes(node.kind)) return false;
  const text = node.stmt || (node.callee ? `${node.callee}()` : '');
  const call = parseCallExpression(text); if (!call) return false;
  const name = node.callee || call.name; const sig = resolveCallableParams(graph, libs, name);
  return !!sig && !!sig.ret && sig.ret.replace(/\s+/g, '') !== 'void';
}
