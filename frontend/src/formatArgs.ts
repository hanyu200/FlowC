/** Typed parameter rows for formatted I/O calls (printf / scanf family). The rows edit the
 * actual argument expressions; the selected types are UI metadata used to explain the call
 * and are persisted on the node as `formatArgs`. */
import { splitCallArguments } from './functionArgs.ts';
import type { VariableBinding } from './variables.ts';

export type FormatRole = 'format' | 'buffer' | 'size' | 'value';
export interface FormatArgRow { id: number; type: string; value: string; role: FormatRole; }
export type PrintfTemplatePart = { kind: 'text'; text: string } | { kind: 'type'; type: string; spec?: string } | { kind: 'raw'; text: string };
const FORMATTED = new Set(['printf', 'scanf']);
export function isFormattedCall(name: string): boolean { return FORMATTED.has(name); }
export const PRINTF_VALUE_TYPES = ['int', 'unsigned int', 'long', 'unsigned long', 'long long', 'short', 'char', 'float', 'double', 'char *', 'const char *', 'void *'];
export const SCANF_VALUE_TYPES = ['int', 'unsigned int', 'long', 'unsigned long', 'long long', 'unsigned long long', 'short', 'unsigned short', 'char', 'unsigned char', 'float', 'double', 'char *', 'void *'];
export function formatValueTypes(callee: string): string[] { return callee === 'scanf' ? SCANF_VALUE_TYPES : PRINTF_VALUE_TYPES; }

const FIXED: Record<string, Array<{ role: FormatRole; type: string; hint: string }>> = {
  printf: [{ role: 'format', type: 'const char *', hint: '格式字符串（字符串字面量）' }],
  scanf: [{ role: 'format', type: 'const char *', hint: '格式字符串（字符串字面量）' }],
  sprintf: [{ role: 'buffer', type: 'char *', hint: '目标字符缓冲区' }, { role: 'format', type: 'const char *', hint: '格式字符串（字符串字面量）' }],
  snprintf: [{ role: 'buffer', type: 'char *', hint: '目标字符缓冲区' }, { role: 'size', type: 'unsigned long', hint: '缓冲区最大写入长度' }, { role: 'format', type: 'const char *', hint: '格式字符串（字符串字面量）' }],
};
export function fixedFormatArgs(callee: string): Array<{ role: FormatRole; type: string; hint: string }> { return FIXED[callee] || []; }

interface Spec { conv: string; length: string; widthStar: boolean; precisionStar: boolean; suppressed: boolean; }
/** Scan a printf/scanf format literal. Escaped %% and literal text cannot consume an argument. */
export function scanFormatSpecs(rawFormat: string): Spec[] {
  const out: Spec[] = []; let s = rawFormat.trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] !== '%') continue;
    i++; if (i >= s.length) break; if (s[i] === '%') continue;
    let suppressed = false; if (s[i] === '*') { suppressed = true; i++; }
    while (i < s.length && '-+ #0\''.includes(s[i])) i++;
    let widthStar = false;
    if (s[i] === '*') { widthStar = true; i++; } else while (i < s.length && /\d/.test(s[i])) i++;
    let precisionStar = false;
    if (s[i] === '.') { i++; if (s[i] === '*') { precisionStar = true; i++; } else while (i < s.length && /\d/.test(s[i])) i++; }
    let length = '';
    if (s.slice(i, i + 2) === 'hh' || s.slice(i, i + 2) === 'll') { length = s.slice(i, i + 2); i += 2; }
    else if (s[i] && 'hljztL'.includes(s[i])) { length = s[i]; i++; }
    if (i >= s.length) break;
    out.push({ conv: s[i]!, length, widthStar, precisionStar, suppressed });
  }
  return out;
}
function intType(length: string, unsigned: boolean): string {
  if (length === 'hh') return unsigned ? 'unsigned char' : 'char';
  if (length === 'h') return unsigned ? 'unsigned short' : 'short';
  if (length === 'll') return unsigned ? 'unsigned long long' : 'long long';
  if (length === 'l' || length === 'z') return unsigned ? 'unsigned long' : 'long';
  return unsigned ? 'unsigned int' : 'int';
}
function printType(s: Spec): string {
  const c = s.conv;
  if ('di'.includes(c) || c === 'n') return intType(s.length, false);
  if ('uoxX'.includes(c)) return intType(s.length, true);
  if (c === 'c') return 'int';
  if (c === 's') return 'const char *';
  if ('fFeEgGaA'.includes(c)) return 'double';
  if (c === 'p') return 'void *';
  return 'int';
}
/** Declared destination type for a scanf parameter (not its C pointer argument type).
 *  Scalars are rendered as `int n`; serialization adds the address-of operator. */
function scanType(s: Spec): string {
  const c = s.conv;
  if ('di'.includes(c) || c === 'n') return intType(s.length, false);
  if ('uoxX'.includes(c)) return intType(s.length, true);
  if (c === 'c') return 'char';
  if (c === 's' || c === '[') return 'char *';
  if ('fFeEgGaA'.includes(c)) return s.length === 'l' || s.length === 'L' ? 'double' : 'float';
  if (c === 'p') return 'void **';
  return 'int';
}
function arrayToPointer(t: string): string {
  const m = t.match(/^(.*?)(?:\s*\[[^\]]*\])+\s*$/); return m ? `${m[1]!.trim()} *` : t;
}
function expressionType(value: string, bindings: VariableBinding[], addressOf: boolean): string {
  const v = value.trim();
  if (/^&[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
    const b = bindings.find(x => x.name === v.slice(1)); return b ? `${arrayToPointer(b.type).replace(/\s*\*$/, '')} *`.replace(/\s+/g, ' ').trim() : 'int *';
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
    const b = bindings.find(x => x.name === v);
    if (b) {
      if (/\[/.test(b.type)) return arrayToPointer(b.type);
      if (addressOf) return b.type.trim().endsWith('*') ? b.type : `${b.type} *`;
      return b.type;
    }
  }
  if (/^"(?:\\.|[^"\\])*"$/.test(v)) return 'char *';
  if (/^'(?:\\.|[^'\\])*'$/.test(v)) return 'char';
  if (/[.eE]|[0-9][fFlL]$/.test(v) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fFlL]?$/.test(v)) return 'double';
  return addressOf ? 'int *' : 'int';
}
function scanDeclaredType(raw: string, bindings: VariableBinding[]): string {
  const v = raw.trim(), amp = v.startsWith('&'), id = (amp ? v.slice(1) : v).trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) {
    const b = bindings.find(x => x.name === id);
    if (b) return arrayToPointer(b.type);
  }
  return 'int';
}
/** Seed editable rows for one formatted call. Types come from the format conversions; surplus
 * arguments fall back to the visible variable declarations / literals. */
export function inferFormatArgs(callee: string, args: string[], bindings: VariableBinding[]): Array<{ type: string; role: FormatRole }> {
  const fixed = fixedFormatArgs(callee); const fmtIndex = fixed.findIndex(f => f.role === 'format');
  const out: Array<{ type: string; role: FormatRole }> = [];
  for (let i = 0; i < args.length; i++) {
    if (i < fixed.length) out.push({ type: fixed[i]!.type, role: fixed[i]!.role });
    else out.push({ type: callee === 'scanf' ? (args[i]?.trim().startsWith('&') ? scanDeclaredType(args[i]!, bindings) : expressionType(args[i] || '', bindings, false)) : 'int', role: 'value' });
  }
  const rawFmt = args[fmtIndex >= 0 ? fmtIndex : (callee === 'scanf' ? 0 : -1)] || '';
  const inferred = formatSpecArgTypes(callee, rawFmt);
  const start = fixed.length || 0; let k = 0;
  for (let i = start; i < args.length; i++) {
    const fromFormat = inferred[k++]; let type = fromFormat;
    if (!type) type = callee === 'scanf' ? scanDeclaredType(args[i] || '', bindings) : expressionType(args[i] || '', bindings, false);
    out[i] = { type: type || (callee === 'scanf' ? 'int' : 'int'), role: 'value' };
  }
  return out;
}
/** The variadic argument types implied by a format literal, in conversion-consumption order.
 *  Width/precision `*` arguments are included for printf; scanf suppression `*` is not. */
export function formatSpecArgTypes(callee: string, rawFmt: string): string[] {
  const inferred: string[] = [];
  for (const s of scanFormatSpecs(rawFmt)) {
    if (callee === 'scanf') { if (!s.suppressed) inferred.push(scanType(s)); }
    else { if (s.widthStar) inferred.push('int'); if (s.precisionStar) inferred.push('int'); inferred.push(printType(s)); }
  }
  return inferred;
}
export function splitFormatArgs(args: string): string[] { return splitCallArguments(args); }
/** Input rows name the destination variable; the actual C argument may carry a leading '&'. */
export function displayFormatValue(callee: string, raw: string, type: string): string {
  const v = raw.trim();
  if (callee === 'scanf' && v.startsWith('&') && !type.trim().endsWith('*')) return v.slice(1).trim();
  return v;
}
/** Scalar scanf destinations get their address-of operator automatically at serialization.
 *  Pointer/array destinations are already addresses and are emitted unchanged. */
export function formatArgumentExpression(callee: string, row: Pick<FormatArgRow, 'type' | 'value' | 'role'>): string {
  const v = row.value.trim(); if (!v) return '';
  if (callee !== 'scanf' || row.role !== 'value' || row.type.trim().endsWith('*')) return v;
  return v.startsWith('&') ? v : `&${v}`;
}
export function formatRowHint(callee: string, row: Pick<FormatArgRow, 'role'>): string {
  const fixed = fixedFormatArgs(callee).find(f => f.role === row.role);
  if (fixed) return fixed.hint;
  return callee === 'scanf' ? '接收输入的变量名（标量自动加 &；指针传指针表达式）' : '待输出的值或表达式';
}
/** Appending a typed parameter also appends its matching conversion to the format literal. */
export function placeholderForType(type: string, callee: string): string {
  const t = type.replace(/\s+/g, ' ').trim();
  if (callee === 'scanf') {
    if (t === 'double') return '%lf'; if (t === 'float') return '%f';
    if (t === 'char *') return '%s'; if (t === 'char') return '%c';
    if (t === 'long') return '%ld'; if (t === 'unsigned long') return '%lu';
    if (t === 'long long') return '%lld'; if (t === 'unsigned long long') return '%llu';
    if (t === 'short') return '%hd'; if (t === 'unsigned short') return '%hu';
    if (t === 'void *') return '%p';
    return '%d';
  }
  if (t === 'double' || t === 'float') return '%f';
  if (t === 'char *' || t === 'const char *') return '%s';
  if (t === 'char') return '%c';
  if (t === 'unsigned int') return '%u'; if (t === 'long') return '%ld'; if (t === 'unsigned long') return '%lu';
  if (t === 'long long') return '%lld'; if (t === 'short') return '%hd';
  if (t === 'void *') return '%p';
  return '%d';
}
export function appendFormatPlaceholder(format: string, type: string, callee: string): string {
  const spec = placeholderForType(type, callee);
  const raw = format.trim();
  const quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
  const inner = quoted ? raw.slice(1, -1) : raw;
  const sep = !inner || /\s$/.test(inner) ? '' : callee === 'scanf' ? ' ' : inner.endsWith('\\n') ? '' : ' ';
  return quoted ? `"${inner}${sep}${spec}"` : `${inner}${sep}${spec}`;
}
/** Keep the hidden format literal in sync with typed rows: change a row's type to replace its
 * conversion, delete a row to drop its conversion, add/reorder rows to update order. Literal
 * separators/text and %% are preserved. Width/precision-star tokens consume extra int rows. */
export function syncFormatParams(callee: string, format: string, rows: Array<Pick<FormatArgRow, 'type'>>): string {
  const raw = format.trim(), quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
  const inner = quoted ? raw.slice(1, -1) : raw; let out = '', ri = 0, dropped = false;
  for (let i = 0; i < inner.length;) {
    if (inner[i] === '\\') { out += inner.slice(i, i + 2); i += 2; continue; }
    if (inner[i] !== '%') { out += inner[i]; i++; continue; }
    const start = i; i++; if (inner[i] === '%') { out += '%%'; i++; continue; }
    let suppressed = false; if (inner[i] === '*') { suppressed = true; i++; }
    while (i < inner.length && '-+ #0\''.includes(inner[i]!)) i++;
    let widthStar = false; if (inner[i] === '*') { widthStar = true; i++; } else while (i < inner.length && /\d/.test(inner[i]!)) i++;
    let precisionStar = false; if (inner[i] === '.') { i++; if (inner[i] === '*') { precisionStar = true; i++; } else while (i < inner.length && /\d/.test(inner[i]!)) i++; }
    if (inner.slice(i, i + 2) === 'hh' || inner.slice(i, i + 2) === 'll') i += 2; else if (inner[i] && 'hljztL'.includes(inner[i]!)) i++;
    if (i >= inner.length) { out += inner.slice(start); break; }
    i++; // conversion character
    const need = callee === 'scanf' ? (suppressed ? 0 : 1) : (widthStar ? 1 : 0) + (precisionStar ? 1 : 0) + 1;
    if (need === 0) { out += inner.slice(start, i); continue; }
    const assigned = rows.slice(ri, ri + need); ri += need;
    if (!assigned.length) { dropped = true; continue; } // row deleted => its placeholder disappears
    if (need === 1 && assigned.length === 1) { out += placeholderForType(assigned[0]!.type, callee); continue; }
    if (assigned.length < need) continue;
    out += inner.slice(start, i); // starred width/precision conversion: keep its layout, consume its rows
  }
  if (dropped) out = out.replace(/\s+$/, '');
  const extras = rows.slice(ri).map(r => placeholderForType(r.type, callee));
  for (const spec of extras) { const sep = !out || /\s$/.test(out) ? '' : callee === 'scanf' ? ' ' : out.endsWith('\\n') ? '' : ' '; out += sep + spec; }
  return quoted ? `"${out}"` : out;
}
/** Human-readable printf template: literal text is preserved and every conversion is replaced
 *  by the type of its row, e.g. "hello %d，%lf" + [int,double] => "hello int，double". */
export function describePrintfTemplate(format: string, rows: Array<Pick<FormatArgRow, 'type'>>): string {
  const raw = format.trim(), quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
  const inner = quoted ? raw.slice(1, -1) : raw; let out = '', ri = 0;
  const escaped = (c: string) => c === 'n' ? '↵' : c === 't' ? '⇥' : c === 'r' ? '↵' : c === ' ' ? '␣' : c;
  for (let i = 0; i < inner.length;) {
    if (inner[i] === '\\') { if (i + 1 < inner.length) out += escaped(inner[i + 1]!); i += 2; continue; }
    if (inner[i] !== '%') { out += inner[i] === ' ' ? '␣' : inner[i]; i++; continue; }
    i++; if (inner[i] === '%') { out += '%'; i++; continue; }
    while (i < inner.length && '-+ #0\''.includes(inner[i]!)) i++;
    let widthStar = false; if (inner[i] === '*') { widthStar = true; i++; } else while (i < inner.length && /\d/.test(inner[i]!)) i++;
    let precisionStar = false; if (inner[i] === '.') { i++; if (inner[i] === '*') { precisionStar = true; i++; } else while (i < inner.length && /\d/.test(inner[i]!)) i++; }
    if (inner.slice(i, i + 2) === 'hh' || inner.slice(i, i + 2) === 'll') i += 2; else if (inner[i] && 'hljztL'.includes(inner[i]!)) i++;
    if (i >= inner.length) { out += inner.slice(i); break; }
    i++;
    const need = (widthStar ? 1 : 0) + (precisionStar ? 1 : 0) + 1;
    const assigned = rows.slice(ri, ri + need); ri += need;
    if (assigned.length) out += assigned.map(r => r.type).join('␣');
  }
  for (const r of rows.slice(ri)) out += (out ? '␣' : '') + r.type;
  return out;
}
/** Parse an edited human-readable template back to a C format literal. Type words become
 * conversions; existing rows of that type keep their names/values, new words create new rows. */
export function parsePrintfTemplate(template: string, rows: Pick<FormatArgRow, 'type'>[]): { format: string; rows: Array<{ type: string; source: number | null }> } {
  const types = [...PRINTF_VALUE_TYPES].sort((a, b) => b.length - a.length);
  const rx = new RegExp(`(?:${types.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  const encode = (s: string) => s.replace(/␣/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/↵/g, '\\n').replace(/⇥/g, '\\t').replace(/⏎/g, '\\r').replace(/\r?\n/g, '\\n').replace(/%/g, '%%');
  const used = new Set<number>(), nextRows: Array<{ type: string; source: number | null }> = []; let out = '', last = 0;
  for (const m of template.matchAll(rx)) {
    out += encode(template.slice(last, m.index)); const type = m[0]; const src = rows.findIndex((r, i) => !used.has(i) && r.type === type) ;
    if (src >= 0) used.add(src); nextRows.push({ type, source: src >= 0 ? src : null }); out += placeholderForType(type, 'printf'); last = m.index! + type.length;
  }
  out += encode(template.slice(last));
  return { format: `"${out}"`, rows: nextRows };
}
/** Split a human-readable printf template into editable plain-text pieces and atomic type tokens. */
export function splitPrintfTemplateParts(text: string): PrintfTemplatePart[] {
  const types = [...PRINTF_VALUE_TYPES].sort((a, b) => b.length - a.length);
  const rx = new RegExp(`(?:${types.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  const out: PrintfTemplatePart[] = []; let last = 0;
  for (const m of text.matchAll(rx)) { if (m.index! > last) out.push({ kind: 'text', text: text.slice(last, m.index) }); out.push({ kind: 'type', type: m[0] }); last = m.index! + m[0].length; }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) }); return out;
}
/** Rebuild the hidden C format literal and row order from rich template parts. Text is escaped and
 *  each atomic type token becomes its matching conversion; old rows of that type keep their values. */
export function partsToPrintf(parts: PrintfTemplatePart[], rows: Pick<FormatArgRow, 'type'>[]): { format: string; rows: Array<{ type: string; source: number | null }> } {
  const encode = (s: string) => s.replace(/␣/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/↵/g, '\\n').replace(/⇥/g, '\\t').replace(/⏎/g, '\\r').replace(/\r?\n/g, '\\n').replace(/%/g, '%%');
  const used = new Set<number>(), nextRows: Array<{ type: string; source: number | null }> = []; let out = '';
  for (const part of parts) {
    if (part.kind === 'text') { out += encode(part.text); continue; }
    if (part.kind === 'raw') { out += part.text; continue; }
    const src = rows.findIndex((r, i) => !used.has(i) && r.type === part.type); if (src >= 0) used.add(src);
    nextRows.push({ type: part.type, source: src >= 0 ? src : null }); out += placeholderForType(part.type, 'printf');
  }
  return { format: `"${out}"`, rows: nextRows };
}
/** Rich scanf template: literal input text / whitespace is ordinary editable text, every
 *  assignment conversion is an atomic token carrying its original conversion spelling (width,
 *  length modifier, scanset etc.), and suppressed conversions (`%*...`) stay raw non-draggable
 *  atoms because they consume no destination row. */
export function formatTemplateParts(callee: string, format: string, rows: Array<Pick<FormatArgRow, 'type'>>): PrintfTemplatePart[] {
  if (callee !== 'scanf') return splitPrintfTemplateParts(describePrintfTemplate(format, rows));
  const raw = format.trim(), quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
  const inner = quoted ? raw.slice(1, -1) : raw, out: PrintfTemplatePart[] = []; let ri = 0;
  const pushText = (s: string) => { if (!s) return; const last = out[out.length - 1]; if (last?.kind === 'text') last.text += s; else out.push({ kind: 'text', text: s }); };
  const escaped = (c: string) => c === 'n' || c === 'r' ? '↵' : c === 't' ? '⇥' : c === ' ' ? '␣' : c;
  for (let i = 0; i < inner.length;) {
    if (inner[i] === '\\') { if (i + 1 < inner.length) pushText(escaped(inner[i + 1]!)); i += 2; continue; }
    if (inner[i] !== '%') { pushText(inner[i] === ' ' ? '␣' : inner[i]!); i++; continue; }
    const start = i; i++; if (i >= inner.length) { pushText(inner.slice(start)); break; }
    if (inner[i] === '%') { pushText('%'); i++; continue; }
    let suppressed = false; if (inner[i] === '*') { suppressed = true; i++; }
    while (i < inner.length && '-+ #0\''.includes(inner[i]!)) i++;
    while (i < inner.length && /\d/.test(inner[i]!)) i++;
    if (inner.slice(i, i + 2) === 'hh' || inner.slice(i, i + 2) === 'll') i += 2; else if (inner[i] && 'hljztL'.includes(inner[i]!)) i++;
    if (inner[i] === '[') {
      i++; if (inner[i] === '^') i++;
      if (inner[i] === ']') i++;
      while (i < inner.length && inner[i] !== ']') i++;
      if (i < inner.length) i++;
    } else { if (i >= inner.length) { pushText(inner.slice(start)); break; } i++; }
    const spec = inner.slice(start, i);
    if (suppressed) out.push({ kind: 'raw', text: spec });
    else { const row = rows[ri++]; if (row) out.push({ kind: 'type', type: row.type, spec }); }
  }
  return out;
}
export function describeFormatTemplate(callee: string, format: string, rows: Array<Pick<FormatArgRow, 'type'>>): string {
  return formatTemplateParts(callee, format, rows).map(p => p.kind === 'text' ? p.text : p.kind === 'raw' ? p.text : p.type).join('');
}
export function partsToFormatTemplate(callee: string, parts: PrintfTemplatePart[], rows: Array<Pick<FormatArgRow, 'type'>>): { format: string; rows: Array<{ type: string; source: number | null }> } {
  if (callee !== 'scanf') return partsToPrintf(parts, rows);
  const encode = (s: string) => s.replace(/␣/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/↵/g, '\\n').replace(/⇥/g, '\\t').replace(/⏎/g, '\\r').replace(/\r?\n/g, '\\n').replace(/%/g, '%%');
  const used = new Set<number>(), nextRows: Array<{ type: string; source: number | null }> = []; let out = '';
  for (const part of parts) {
    if (part.kind === 'text') { out += encode(part.text); continue; }
    if (part.kind === 'raw') { out += part.text; continue; }
    const src = rows.findIndex((r, i) => !used.has(i) && r.type === part.type); if (src >= 0) used.add(src);
    nextRows.push({ type: part.type, source: src >= 0 ? src : null }); out += part.spec || placeholderForType(part.type, 'scanf');
  }
  return { format: `"${out}"`, rows: nextRows };
}
