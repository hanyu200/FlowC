export type NodeKind = 'start' | 'end' | 'process' | 'io' | 'call' | 'if' | 'while' | 'dowhile' | 'for' | 'return' | 'break' | 'continue' | string;

export interface GNode {
  id: string;
  kind: NodeKind;
  line?: number;
  stmt?: string;
  cond?: string;
  init?: string;
  step?: string;
  breakIf?: string;
  expr?: string;
  /** Right-pointing logic/judgment triangle: '&&'/'||'/'!' for logic, or one of > < = >= <=. */
  logicOp?: string;
  /** Logic/judgment nodes produce a boolean used by an IF condition. */
  resultType?: 'bool';
  /** Distinguishes free/manual boolean operators: && || ! vs comparison judgment < <= = >= >. */
  logicKind?: 'logical' | 'judgment';
  /** Synthesized scanf IO step already represented inside the following IF's original source condition. */
  metaOnly?: boolean;
  /** IF presentation persisted with the workspace: internal text in the diamond, or external bool graph. */
  displayMode?: 'internal' | 'external';
  /** id of the IF that owns a synthesized logic/value/call node. */
  metaOwner?: string;
  /** Assign-node only: declared type of the selected lvalue, rendered before its name. */
  targetType?: string;
  callee?: string;
  /** Selected types for formatted-call argument rows, aligned with its printf/scanf arguments. */
  formatArgs?: Array<{ type: string; role: 'format' | 'buffer' | 'size' | 'value' }>;
  forStep?: boolean;
  ui?: { x: number; y: number };
}

export interface GEdge {
  from: string;
  fromPort: string;
  to: string;
  /** Semantic port stays `in`; this UI-only field records which fixed socket was actually docked
   *  (an outlet-position socket can be re-defined as an input without moving any interface). */
  uiTarget?: string;
  /** UI socket used as the source when a reversible pass-through exits from its inferred top output. */
  uiFrom?: string;
  toPort: string;
}

export interface GFunc {
  name: string;
  ret: string;
  params: string[];
  decls: string[];
  nodes: GNode[];
  edges: GEdge[];
  /** Data/value wires (call.value -> variable.value), separate from control-flow edges. */
  dataEdges?: GEdge[];
  line?: number;
}

export interface Graph {
  globals: Array<{ decl: string } | string>;
  structs?: Array<{ tag: string; members: Array<{ name: string; type: string; decl?: string }> }>;
  typedefs?: string[];
  preproc?: { includes: string[]; defines: Array<{ name: string; value: string }> };
  functions: GFunc[];
  libraryFunctions?: GFunc[];
}

export interface FlowError { line?: number; nodeId?: string | null; msg: string; warning?: boolean; blocking?: boolean; }

export interface VarItem {
  name: string;
  type: string;
  kind: 'scalar' | 'array' | 'ptr' | 'struct' | string;
  value: any;
  addr?: string;
  changed?: boolean;
  initialized?: boolean;
  length?: number;
  text?: string;
  deref?: any;
  derefNote?: string;
  offset?: number;
  isStaticLocal?: boolean;
  owner?: string;
  /** Synthetic read-only variable row for a just-returned function. */
  isReturn?: boolean;
}

export interface Frame {
  func: string;
  vars: VarItem[];
  current?: boolean;
  depth?: number;
  base?: string;
  /** A finished callee frame kept for one step to show its return value. */
  returned?: boolean;
  lingering?: boolean;
  returnValue?: VarItem;
}

export interface TakenEdge { from: string; fromPort: string; to: string; toPort?: string; }

export interface Snapshot {
  ok?: boolean;
  step: number;
  nodeId: string | null;
  edge: string | null;
  nextNodeId: string | null;
  phase: string | null;
  stack: Frame[];
  globals: VarItem[];
  output: string;
  stdin?: string;
  stdinPos?: number;
  stdinLen?: number;
  /** Remaining bytes in the runtime input buffer (stdin was copied here at session start). */
  buffer?: string;
  bufferLen?: number;
  /** Number of bytes consumed from the buffer by scanf so far. */
  bufferRead?: number;
  changed: string[];
  done: boolean;
  error: null | { msg: string; nodeId?: string | null };
  takenEdges?: TakenEdge[];
}

export interface LibFunction { name: string; ret: string; params: string[] | string; code?: string; variadic?: boolean; builtin?: boolean; }
export interface NodeStyle { match: string; shape?: string; fill?: string; stroke?: string; icon?: string; }
export interface CustomKind { kind: string; label?: string; shape?: string; fields?: string[]; ports?: any; }
export interface Library {
  name: string; label?: string; header?: string; builtin?: boolean;
  functions?: LibFunction[]; nodeStyles?: NodeStyle[]; kinds?: CustomKind[];
}
export interface LibsResponse { ok?: boolean; builtin: Library[]; custom: Library[]; }

export interface AiLogEntry { id: string; time: string; system: string; user: string; response: string; ok: boolean; kind?: string; /** AI programming-assistant purpose; old logs omit it and remain readable. */ task?: 'generate' | 'fix' | 'explain'; }
