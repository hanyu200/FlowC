/** Parse in-scope variable names/types from a function's parameter + declaration strings.
 *  These power the dynamic "变量" palette category: a variable node is the assignment target
 *  of a value wire from a return-producing call node (e.g. getchar() → ch). */
import type { GFunc, Graph } from './types';
import { splitCallArguments, parseParamDeclarations } from './functionArgs.ts';

export interface VariableBinding { name: string; type: string; source: 'param' | 'decl'; member?: boolean; }
const TYPE_WORDS = new Set(['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'struct', 'union', 'enum', 'const', 'volatile', 'restrict', 'static', 'extern', 'register', 'auto', 'inline', '_Bool']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeType(t: string): string {
  let s = t.replace(/\s+/g, ' ').trim();
  const m = /^(.*?)\s*((?:\*\s*)+)$/.exec(s);
  if (m) { const base = m[1]!.trim(); const stars = m[2]!.replace(/\s+/g, ''); s = base ? `${base} ${stars}` : stars; }
  return s;
}
/** Text before a top-level initializer '=' (ignores nested braces / parens / strings). */
function beforeInitializer(part: string): string {
  let quote = ''; let escaped = false; let paren = 0, bracket = 0, brace = 0;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!;
    if (quote) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') paren++; else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++; else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++; else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '=' && paren === 0 && bracket === 0 && brace === 0) {
      const prev = part[i - 1] || '', next = part[i + 1] || '';
      if (prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && next !== '=') return part.slice(0, i);
    }
  }
  return part;
}
function parseDeclaration(decl: string): Array<{ name: string; type: string }> {
  const s = String(decl || '').trim().replace(/;\s*$/, ''); if (!s) return [];
  const out: Array<{ name: string; type: string }> = []; let baseType = '';
  for (const [i, rawPart] of splitCallArguments(s).entries()) {
    const before = beforeInitializer(rawPart).trim(); if (!before) continue;
    const arrayMatch = /((?:\s*\[[^\]]*\])+)\s*$/.exec(before);
    const arraySuffix = arrayMatch ? arrayMatch[1]!.replace(/\s+/g, '') : '';
    const noArray = arrayMatch ? before.slice(0, arrayMatch.index).trim() : before;
    // Inline struct/union bodies may contain semicolons/commas; remove balanced simple bodies
    // before looking for the declarator identifier (backend decls are usually already tagged).
    const clean = noArray.replace(/\{[^{}]*\}/g, ' ');
    const ids = [...clean.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)];
    if (!ids.length) continue;
    const last = ids[ids.length - 1]!; const name = last[0];
    if (TYPE_WORDS.has(name) || !IDENT.test(name)) continue;
    const prefix = clean.slice(0, last.index).trim();
    if (i === 0) {
      if (prefix) baseType = normalizeType(prefix.replace(/\b(static|extern|register|auto|inline)\b/g, '').trim());
      else baseType = '';
    }
    const type = normalizeType(prefix && i === 0 ? prefix.replace(/\b(static|extern|register|auto|inline)\b/g, '').trim() : (baseType || '变量')) + arraySuffix;
    out.push({ name, type: type || baseType || '变量' });
  }
  return out;
}
export function collectVariableBindings(fn: GFunc, graph?: Pick<Graph, 'structs' | 'typedefs'>): VariableBinding[] {
  const out: VariableBinding[] = []; const seen = new Set<string>();
  const add = (name: string, type: string, source: 'param' | 'decl', member = false) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->)[A-Za-z_][A-Za-z0-9_]*)*$/.test(name) || TYPE_WORDS.has(name) || seen.has(name)) return; seen.add(name); out.push({ name, type: type || '变量', source, ...(member ? { member: true } : {}) });
  };
  for (const p of parseParamDeclarations(fn.params)) add(p.name, p.type, 'param');
  for (const d of (fn.decls || [])) for (const v of parseDeclaration(d)) add(v.name, v.type, 'decl');
  const structs = new Map((graph?.structs || []).map(s => [s.tag, s.members || []]));
  if (!structs.size) return out;
  const aliases = new Map<string, { tag: string; pointer: boolean }>();
  for (const raw of graph?.typedefs || []) {
    const m = raw.match(/\btypedef\s+struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\*?)\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/);
    if (m && structs.has(m[1]!)) aliases.set(m[3]!, { tag: m[1]!, pointer: m[2] === '*' });
  }
  /** Resolve a by-value or one-level struct-pointer type to its graph struct tag. */
  const resolveStruct = (type: string): { tag: string; pointer: boolean } | null => {
    let s = type.replace(/\b(const|volatile|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s || s.includes('[')) return null;
    let stars = 0; while (/\*\s*$/.test(s)) { stars++; s = s.replace(/\*\s*$/, '').trim(); }
    let tag = '', aliasPointer = false;
    if (s.startsWith('struct ')) tag = s.slice(7).trim();
    else if (aliases.has(s)) { const a = aliases.get(s)!; tag = a.tag; aliasPointer = a.pointer; }
    if (!structs.has(tag)) return null;
    const count = stars + (aliasPointer ? 1 : 0);
    if (count > 1) return null; // pointer-to-pointer needs explicit dereferencing first
    return { tag, pointer: count === 1 };
  };
  /** Depth-first fields; pointer links are followed only when the struct tag is not already on
   *  the current path, so `Node.next->next...` stops at the first cycle while all real members
   *  in the chain are still listed. */
  const expand = (root: VariableBinding) => {
    const r = resolveStruct(root.type); if (!r) return;
    const walk = (tag: string, prefix: string, viaPointer: boolean, pathTags: Set<string>) => {
      for (const m of structs.get(tag) || []) {
        const name = String(m.name || ''); if (!name || name.includes('[')) continue; // whole arrays are not assignable
        const type = String(m.type || '').trim() || 'int';
        if (type.includes('[')) continue; // whole arrays are not valid assignment targets
        const path = `${prefix}${viaPointer ? '->' : '.'}${name}`;
        add(path, type, root.source, true);
        const next = resolveStruct(type);
        if (!next || pathTags.has(next.tag)) continue;
        walk(next.tag, path, next.pointer, new Set([...pathTags, next.tag]));
      }
    };
    walk(r.tag, root.name, r.pointer, new Set([r.tag]));
  };
  for (const root of [...out]) expand(root);
  return out;
}
