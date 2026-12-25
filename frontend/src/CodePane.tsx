import { useEffect, useRef, useState } from 'react';
import { EditorState, Compartment, EditorSelection, StateEffect, StateField, countColumn } from '@codemirror/state';
import { EditorView, Decoration, keymap, type DecorationSet } from '@codemirror/view';
import { indentLess } from '@codemirror/commands';
import { getIndentUnit, indentUnit } from '@codemirror/language';
import { basicSetup } from 'codemirror';
import { cpp } from '@codemirror/lang-cpp';
import { oneDark } from '@codemirror/theme-one-dark';
import { setDiagnostics } from '@codemirror/lint';

interface Props {
  value: string;
  onChange?: (v: string) => void;
  readOnly?: boolean;
  errors?: Array<{ line?: number; msg: string; nodeId?: string | null; warning?: boolean }>;
  runningLine?: number | null;
}

const setRunningLine = StateEffect.define<number | null>();
/** Tab inserts spaces at the caret (to the next tab stop), or replaces a selection with them.
 *  It never shifts the start of the line; Shift+Tab keeps the usual outdent-lines behaviour. */
function insertIndentAtCursor(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const unit = getIndentUnit(state);
  view.dispatch(state.update(state.changeByRange(range => {
    const line = state.doc.lineAt(range.from);
    const column = countColumn(line.text.slice(0, range.from - line.from), state.tabSize);
    const spaces = ' '.repeat(Math.max(1, unit - (column % unit)));
    return {
      changes: { from: range.from, to: range.to, insert: spaces },
      range: EditorSelection.cursor(range.from + spaces.length),
    };
  }), { scrollIntoView: true, userEvent: 'input.indent' }));
  return true;
}
const runningLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    decorations = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(setRunningLine)) continue;
      const lineNo = effect.value;
      if (!lineNo || lineNo < 1 || lineNo > tr.state.doc.lines) return Decoration.none;
      return Decoration.set([Decoration.line({ class: 'cm-execution-line' }).range(tr.state.doc.line(lineNo).from)]);
    }
    return decorations;
  },
});

export default function CodePane({ value, onChange, readOnly = false, errors = [], runningLine = null }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const readOnlyRef = useRef(readOnly);
  const syncing = useRef(false);
  const roComp = useRef(new Compartment());
  const themeComp = useRef(new Compartment());
  const lastRunningLine = useRef<number | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  onChangeRef.current = onChange; readOnlyRef.current = readOnly;

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        keymap.of([{ key: 'Tab', run: insertIndentAtCursor, shift: indentLess }]),
        indentUnit.of('    '),
        EditorState.tabSize.of(4),
        cpp(),
        themeComp.current.of(theme === 'dark' ? oneDark : []),
        EditorView.lineWrapping,
        runningLineField,
        EditorView.decorations.from(runningLineField),
        EditorView.theme({ '&': { height: '100%', fontSize: '13px', backgroundColor: 'var(--code-bg)', color: 'var(--code-ink)' }, '.cm-scroller': { fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace", lineHeight: '1.62' }, '.cm-gutters': { background: 'var(--code-gutter)', color: 'var(--code-muted)', border: 'none' }, '.cm-activeLine': { backgroundColor: 'var(--code-active-line)' }, '.cm-activeLineGutter': { backgroundColor: 'var(--code-active-gutter)', color: 'var(--code-accent)' }, '.cm-line.cm-execution-line': { backgroundColor: 'var(--running-line-bg)', boxShadow: 'inset 3px 0 0 var(--running-line-edge)' } }),
        roComp.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        EditorView.updateListener.of((upd) => {
          if (upd.docChanged && !syncing.current && !readOnlyRef.current) onChangeRef.current?.(upd.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const apply = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
    const mo = new MutationObserver(apply); mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); return () => mo.disconnect();
  }, []);
  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    view.dispatch({ effects: themeComp.current.reconfigure(theme === 'dark' ? oneDark : []) });
  }, [theme]);
  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    const next = runningLine && runningLine >= 1 && runningLine <= view.state.doc.lines ? runningLine : null;
    view.dispatch({ effects: setRunningLine.of(next) });
    if (next !== null && next !== lastRunningLine.current) {
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(next).from, { y: 'center' }) });
    }
    lastRunningLine.current = next;
  }, [runningLine]);

  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      syncing.current = true;
      view.dispatch({ changes: { from: 0, to: cur.length, insert: value } });
      syncing.current = false;
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    view.dispatch({ effects: roComp.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) });
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    try {
      const doc = view.state.doc;
      const diags = errors.filter(e => !e.warning && e.line && e.line >= 1 && e.line <= doc.lines).map(e => {
        const line = doc.line(e.line!);
        return { from: line.from, to: Math.max(line.from, line.to), severity: 'error' as const, message: e.msg, source: e.nodeId ? `FlowC ${e.nodeId}` : 'FlowC' };
      });
      view.dispatch(setDiagnostics(view.state, diags));
    } catch { /* lint support optional */ }
  }, [errors]);

  return <div className="code-mirror-host" ref={hostRef} data-readonly={readOnly ? 'true' : 'false'} data-running-line={runningLine ?? ''} />;
}
