/** Split an io-node statement like printf("x=%d", x) into its fixed callee name and the editable argument list. */
export interface IoCallParts { name: string; args: string; }
export function parseIoCall(stmt?: string): IoCallParts | null {
  const s = String(stmt || '').trim().replace(/;\s*$/, '').trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(s);
  if (!m) return null;
  return { name: m[1], args: m[2] };
}
export function buildIoCall(name: string, args: string): string { return `${name}(${args})`; }
