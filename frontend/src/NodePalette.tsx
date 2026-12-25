import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PaletteCategory, PaletteItem } from './catalog';

interface Props {
  x: number; y: number;
  categories: PaletteCategory[];
  title?: string;
  hint?: string;
  onPick: (item: PaletteItem, category: PaletteCategory) => void;
  onClose: () => void;
  embedded?: boolean;
  direction?: 'right' | 'left';
  /** Function overview palette: its footer/search hints describe entry/user functions only. */
  functionOverview?: boolean;
  /** Embedded cascade: the root menu top, used as the zero-scroll anchor for the category column. */
  anchorTop?: number;
}

/** ComfyUI-style add-node palette with Windows-like cascading menus:
 *  the right-click menu lists only categories (all collapsed); clicking / hovering a category
 *  expands its items in a submenu to the right instead of laying every item out inline. */
export default function NodePalette({ x, y, categories, title = '添加节点', hint, onPick, onClose, embedded = false, direction = 'right', anchorTop, functionOverview = false }: Props) {
  const [query, setQuery] = useState('');
  const [activeCatId, setActiveCatId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const secondViewRef = useRef<HTMLDivElement>(null);
  const secondCardRef = useRef<HTMLDivElement>(null);
  const secondRowTopsRef = useRef<number[]>([]);
  const secondScrollMaxRef = useRef(0);
  const [secondGeom, setSecondGeom] = useState({ topSpacer: 0, bottomSpacer: 0 });
  const [, setResizeTick] = useState(0);
  const rowTopsRef = useRef<number[]>([]);
  const catButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [flyoutGeom, setFlyoutGeom] = useState({ top: 0, maxHeight: 610, topSpacer: 0 });
  const [spacerHeight, setSpacerHeight] = useState(0);
  const [flyoutDx, setFlyoutDx] = useState(0);
  useEffect(() => { const t = window.setTimeout(() => inputRef.current?.focus(), 30); const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', onKey); return () => { window.clearTimeout(t); window.removeEventListener('keydown', onKey); }; }, [onClose]);
  useEffect(() => { if (!embedded) return; const onResize = () => setResizeTick(t => t + 1); window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize); }, [embedded]);
  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => categories.map(cat => {
    const items = q ? cat.items.filter(it => `${it.label} ${it.desc || ''} ${it.badge || ''} ${cat.label} ${cat.hint || ''}`.toLowerCase().includes(q)) : cat.items;
    return { cat, items };
  }).filter(x => x.items.length > 0), [categories, q]);
  const total = categories.reduce((n, c) => n + c.items.length, 0);
  const searching = !!q;
  const activeCat = categories.find(c => c.id === activeCatId) || null;
  const searchItems = searching ? filtered.flatMap(({ cat, items }) => items.map(it => ({ cat, it }))) : [];
  // Reserve room to the right for the flyout so it opens in the requested direction.
  const mainW = searching ? 392 : 264, subW = 384;
  const left = typeof window !== 'undefined' ? embedded ? Math.max(8, Math.min(x, window.innerWidth - mainW - 8)) : Math.max(8, Math.min(x, window.innerWidth - (searching ? mainW : mainW + subW) - (searching ? 18 : 72))) : x;
  // Leave enough room above the arrow so even the longest submenu can scroll all the way to its
  // last row without the card's top / earlier rows crossing the window boundary or clipping its
  // shadow. Compact row spacing (see .palette-item) keeps this minimum around 346px.
  const embeddedCardEstimate = 16 + categories.length * 38;
  const top = typeof window !== 'undefined' ? embedded ? (anchorTop !== undefined ? anchorTop : Math.max(8, Math.min(y, window.innerHeight - embeddedCardEstimate - 10))) : Math.max(8, Math.min(Math.max(y, 346), window.innerHeight - 410)) : y;
  // A transparent viewport clips vertically; its ONLY scrolling content is the complete submenu
  // card (background, border, shadow and all items). Therefore scrolling translates the whole card
  // upward; it is not an inner list scrolling inside a fixed card. The left category column stays
  // fixed, and alignment is calculated only when the category opens (no scroll listener).
  useLayoutEffect(() => {
    if (searching || !activeCatId) { setFlyoutGeom({ top: 0, maxHeight: 610, topSpacer: 0 }); return; }
    const palette = paletteRef.current, button = catButtonRefs.current[activeCatId];
    if (!palette || !button) return;
    const update = () => {
      const p = palette.getBoundingClientRect(), b = button.getBoundingClientRect();
      // The clipping viewport covers the whole window height (not just the area below the arrow),
      // so rows that have scrolled upward stay visibly complete above the arrow line. A transparent
      // top spacer positions the FIRST row's vertical center at the category row's center.
      const margin = 0; // use the full window height above and below the arrow as clip region
      const viewportHeight = Math.max(120, window.innerHeight - margin * 2);
      const card = submenuRef.current, first = card?.querySelector<HTMLElement>('.palette-item');
      const rowCenter = b.top + b.height / 2;
      const firstCenterInCard = card && first ? first.getBoundingClientRect().top + first.getBoundingClientRect().height / 2 - card.getBoundingClientRect().top : 0;
      // The viewport's border-box starts 1px below the fixed palette's outer top.
      const topSpacer = Math.max(0, Math.round(rowCenter - firstCenterInCard - margin - 1));
      setFlyoutGeom({ top: margin - p.top, maxHeight: viewportHeight, topSpacer });
      if (flyoutRef.current) flyoutRef.current.scrollTop = 0;
    };
    update(); window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [activeCatId, searching, categories, top]);
  // Snap scrolling by whole item rows. The card itself is still the only visible moving object;
  // the transparent tail only extends the outer scroller so the last row can also reach the arrow.
  useLayoutEffect(() => {
    const view = flyoutRef.current, card = submenuRef.current;
    if (searching || !activeCat || !view || !card) { rowTopsRef.current = []; setSpacerHeight(0); return; }
    const items = Array.from(card.querySelectorAll<HTMLElement>('.palette-item'));
    if (!items.length) { rowTopsRef.current = []; setSpacerHeight(0); return; }
    const firstTop = items[0]!.getBoundingClientRect().top;
    const tops = items.map(it => Math.round((it.getBoundingClientRect().top - firstTop) * 100) / 100);
    rowTopsRef.current = tops;
    const lastTarget = tops[tops.length - 1] || 0;
    const needed = Math.max(0, Math.ceil(lastTarget + view.clientHeight - card.offsetHeight - flyoutGeom.topSpacer));
    setSpacerHeight(prev => prev === needed ? prev : needed);
  }, [activeCatId, searching, categories, flyoutGeom.maxHeight, flyoutGeom.topSpacer]);
  // Third-level bottom-edge avoidance, independent of the root. If the item card would extend
  // below the window, move only this card upward on open by a whole number of item rows: the
  // active category row then stays aligned to item k instead of clipping. This is only the
  // initial position; manual wheel scrolling below is intentionally unrestricted.
  useLayoutEffect(() => {
    const view = flyoutRef.current, card = submenuRef.current;
    if (searching || !activeCat || !view || !card) return;
    const tops = rowTopsRef.current, pitch = tops.length > 1 ? tops[1]! - tops[0]! : 38;
    if (!tops.length) return;
    const naturalBottom = view.getBoundingClientRect().top + card.offsetTop + card.offsetHeight;
    const overflow = naturalBottom - (window.innerHeight - 8);
    view.scrollTop = overflow > 0 && pitch > 0 ? tops[Math.min(tops.length - 1, Math.ceil(overflow / pitch))]! : 0;
  }, [activeCatId, searching, categories, flyoutGeom.maxHeight, flyoutGeom.topSpacer, spacerHeight, top]);
  // React's onWheel is passive in modern browsers, so preventDefault there is ignored and the
  // browser adds its native pixel delta (which caused half-row clipping). Register a native
  // non-passive listener and replace the wheel delta with exactly one row target instead.
  useEffect(() => {
    const view = flyoutRef.current; if (!view || searching || !activeCatId) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault(); e.stopPropagation();
      const tops = rowTopsRef.current; if (!tops.length) return;
      const dir = e.deltaY > 0 ? 1 : e.deltaY < 0 ? -1 : 0; if (!dir) return;
      let current = 0, best = Infinity;
      for (let i = 0; i < tops.length; i++) { const d = Math.abs(view.scrollTop - tops[i]!); if (d < best) { best = d; current = i; } }
      const next = Math.max(0, Math.min(tops.length - 1, current + dir));
      view.scrollTop = tops[next]!;
    };
    view.addEventListener('wheel', handleWheel, { passive: false });
    return () => view.removeEventListener('wheel', handleWheel);
  }, [activeCatId, searching, categories]);
  // Mirror the third-level flyout for the embedded second level: a full-window transparent
  // viewport whose ONLY visible moving content is the complete category card (border, shadow and
  // all rows). Top/bottom transparent tails keep a wheel travel even when every row already fits,
  // so scrolling moves the whole card at any window height instead of starting only on overflow.
  useLayoutEffect(() => {
    if (!embedded) return;
    const view = secondViewRef.current, card = secondCardRef.current; if (!view || !card) return;
    const rows = Array.from(card.querySelectorAll<HTMLElement>('.palette-cat-head')); if (!rows.length) return;
    const cardRect = card.getBoundingClientRect(), first = rows[0]!.getBoundingClientRect(), firstTop = first.top;
    const tops = rows.map(el => { const r = el.getBoundingClientRect(); return Math.round((r.top - firstTop) * 100) / 100; });
    secondRowTopsRef.current = tops;
    // Exactly the third-level rule: each wheel step moves one real row relative to the hovered
    // parent row, and the furthest position is reached when the bottommost category row aligns
    // with that same parent row. It cannot advance past this last secondary item.
    const maxIndex = Math.max(0, tops.length - 1);
    secondScrollMaxRef.current = maxIndex;
    const firstCenterInCard = first.top + first.height / 2 - cardRect.top;
    const topSpacer = Math.max(0, Math.round(top + firstCenterInCard));
    const lastTarget = tops[tops.length - 1] || 0;
    const bottomSpacer = Math.max(0, Math.ceil(lastTarget + view.clientHeight - card.offsetHeight - topSpacer));
    setSecondGeom(prev => prev.topSpacer === topSpacer && prev.bottomSpacer === bottomSpacer ? prev : { topSpacer, bottomSpacer });
    // Copy the third-level model exactly: the card is anchored to the hovered parent row at row 0,
    // and bottom avoidance is an INITIAL row-aligned scroll offset inside this same scroller.
    // The wheel handler below then owns the ordinary 0..last row range with no second offset.
    const pitch = tops.length > 1 ? tops[1]! - tops[0]! : 34;
    const naturalBottom = top + 24 + card.offsetHeight;
    const overflow = naturalBottom - (window.innerHeight - 8);
    view.scrollTop = overflow > 0 && pitch > 0 ? tops[Math.min(maxIndex, Math.ceil(overflow / pitch))]! : 0;
  }, [embedded, categories, top, direction, secondGeom.topSpacer, secondGeom.bottomSpacer]);
  // Third-level horizontal edge avoidance. Right-opening cards sit +272px from the palette's
  // left, left-opening cards -392px. Clamp only that final column by a translation so it stays
  // fully on-screen even when the viewport is too narrow for three side-by-side 384px cards.
  useLayoutEffect(() => {
    if (!embedded || searching || !activeCatId) { setFlyoutDx(0); return; }
    const fit = () => {
      const palette = paletteRef.current, card = submenuRef.current;
      if (!palette || !card) return;
      const p = palette.getBoundingClientRect(), vw = window.innerWidth, w = card.offsetWidth;
      const naturalLeft = p.left + (direction === 'left' ? -392 : 272);
      const wantedLeft = Math.max(8, Math.min(naturalLeft, vw - 8 - w));
      const next = Math.round(wantedLeft - naturalLeft);
      setFlyoutDx(prev => prev === next ? prev : next);
    };
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [embedded, searching, activeCatId, categories, direction]);
  useEffect(() => {
    const view = secondViewRef.current; if (!embedded || !view) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault(); e.stopPropagation();
      const tops = secondRowTopsRef.current; if (!tops.length) return;
      const dir = e.deltaY > 0 ? 1 : e.deltaY < 0 ? -1 : 0; if (!dir) return;
      let current = 0, best = Infinity;
      for (let i = 0; i < tops.length; i++) { const d = Math.abs(view.scrollTop - tops[i]!); if (d < best) { best = d; current = i; } }
      view.scrollTop = tops[Math.max(0, Math.min(secondScrollMaxRef.current, current + dir))]!;
    };
    view.addEventListener('wheel', handleWheel, { passive: false });
    return () => view.removeEventListener('wheel', handleWheel);
  }, [embedded, categories, secondGeom.topSpacer, secondGeom.bottomSpacer, direction]);
  const pick = (cat: PaletteCategory, it: PaletteItem) => onPick(it, cat);
  const paletteNode = <div ref={paletteRef} className={`node-palette cascade-palette ${searching ? 'searching' : ''} ${embedded ? 'embedded-palette' : ''} direction-${direction}`} role="menu" aria-label="添加节点" style={{ left, top, ...(embedded ? { zIndex: 1701, '--embedded-top': `${top}px` } as any : {}) }} onMouseDown={e => e.stopPropagation()} data-testid="node-palette" data-total={total} data-direction={direction}>
      {!embedded && <div className="palette-head">
        <div className="palette-title-row"><span className="palette-logo">＋</span><div><b>{title}</b><span>点击分类向右展开 · 选中即创建 · Esc 关闭</span></div><button className="icon-btn palette-close" onClick={onClose} aria-label="关闭节点面板">×</button></div>
        <div className="palette-search-wrap"><span className="search-ico">⌕</span><input ref={inputRef} className="palette-search" data-testid="palette-search" placeholder={functionOverview ? `搜索 ${total} 个入口 / 用户函数…` : `搜索 ${total} 个可用节点：printf、while、if…`} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') onClose(); }} /><kbd>Esc</kbd></div>
        {searching && <div className="palette-search-meta" data-testid="palette-search-meta">搜索 “{query.trim()}” · {searchItems.length} 项</div>}
      </div>}
      {embedded ? <div ref={secondViewRef} className="palette-second-viewport" data-testid="palette-second-viewport" style={{ top: -top, height: typeof window !== 'undefined' ? window.innerHeight : undefined }}>
        <div className="palette-flyout-tail" aria-hidden="true" style={{ height: secondGeom.topSpacer }} />
        <div ref={secondCardRef} className="palette-menu-list palette-second-card" role="menu" data-testid="palette-categories">
          {categories.map(cat => <div key={cat.id} className={`palette-cat accent-${cat.accent || 'indigo'}`}>
            <button ref={el => { catButtonRefs.current[cat.id] = el; }} type="button" className={`palette-cat-head ${activeCatId === cat.id ? 'active' : ''}`} data-cat-id={cat.id} onClick={() => setActiveCatId(cat.id)} onMouseEnter={() => setActiveCatId(cat.id)} title={cat.hint || cat.label}>
              <span className="cat-icon">{cat.icon || '◆'}</span><span className="cat-label">{cat.label}</span><span className="cat-count">{cat.items.length}</span><span className="cat-arrow">{direction === 'left' ? '◂' : '▸'}</span>
            </button>
          </div>)}
        </div>
        <div className="palette-flyout-tail" aria-hidden="true" style={{ height: secondGeom.bottomSpacer }} />
      </div> : <>
      {searching ? <div className="palette-search-results" data-testid="palette-results">
        {searchItems.length === 0 && <div className="palette-empty">没有匹配 “{query}” 的节点<br /><span>{functionOverview ? '试试搜索入口函数或用户函数名' : '试试搜索控制流名称或外部库函数名'}</span></div>}
        {filtered.map(({ cat, items }) => <div key={cat.id} className={`palette-cat accent-${cat.accent || 'indigo'}`} data-cat={cat.id}>
          <div className="palette-result-cat"><span className="cat-icon">{cat.icon || '◆'}</span><span className="cat-label">{cat.label}</span><span className="cat-count">{items.length}</span></div>
          <div className="palette-items">{items.map(it => <ItemButton key={it.key} cat={cat} it={it} onPick={pick} />)}</div>
        </div>)}
      </div> : <div className="palette-menu-list" role="menu" data-testid="palette-categories">
        {categories.map(cat => <div key={cat.id} className={`palette-cat accent-${cat.accent || 'indigo'}`}>
          <button ref={el => { catButtonRefs.current[cat.id] = el; }} type="button" className={`palette-cat-head ${activeCatId === cat.id ? 'active' : ''}`} data-cat-id={cat.id} onClick={() => setActiveCatId(cat.id)} onMouseEnter={() => setActiveCatId(cat.id)} title={cat.hint || cat.label}>
            <span className="cat-icon">{cat.icon || '◆'}</span><span className="cat-label">{cat.label}</span><span className="cat-count">{cat.items.length}</span><span className="cat-arrow">{direction === 'left' ? '◂' : '▸'}</span>
          </button>
        </div>)}
      </div>}
      </>}
      {activeCat && !searching && <div ref={flyoutRef} className="palette-flyout-viewport" data-testid="palette-flyout-viewport" style={{ top: flyoutGeom.top, height: flyoutGeom.maxHeight, transform: flyoutDx ? `translateX(${flyoutDx}px)` : undefined }}>
        <div className="palette-flyout-tail" aria-hidden="true" style={{ height: flyoutGeom.topSpacer }} />
        <div ref={submenuRef} className={`palette-submenu palette-cat accent-${activeCat.accent || 'indigo'}`} data-testid="palette-submenu" data-cat={activeCat.id} role="menu">
          <div className="palette-items palette-submenu-items">{activeCat.items.map(it => <ItemButton key={it.key} cat={activeCat} it={it} onPick={pick} />)}</div>
        </div>
        <div className="palette-flyout-tail" aria-hidden="true" style={{ height: spacerHeight }} />
      </div>}
      {!embedded && <div className="palette-foot">{functionOverview ? <><span><i className="pf-dot entry" />入口函数</span><span><i className="pf-dot user" />用户函数</span></> : <><span><i className="pf-dot control" />控制流</span><span><i className="pf-dot ext" />外部库</span><span><i className="pf-dot custom" />自定义库 / 函数</span></>}<span className="pf-total">{total} 个节点</span></div>}
    </div>;
  if (embedded) return paletteNode;
  return <div className="palette-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onContextMenu={e => { e.preventDefault(); onClose(); }}>{paletteNode}</div>;
}

function ItemButton({ cat, it, onPick }: { cat: PaletteCategory; it: PaletteItem; onPick: (cat: PaletteCategory, it: PaletteItem) => void }) {
  return <button type="button" role="menuitem" className={`palette-item ${it.disabled ? 'disabled' : ''}`} data-item={it.key} data-cat={cat.id} data-logic-kind={it.logicKind} data-logic-op={it.logicOp} disabled={it.disabled} title={it.desc || it.label} onClick={() => { if (!it.disabled) onPick(cat, it); }}>
    <span className="pi-icon">{it.icon || '◆'}</span><span className="pi-main"><span className="pi-title">{it.label}{it.badge && <span className="pi-badge">{it.badge}</span>}{it.disabled && <span className="pi-exists">已存在</span>}</span><span className="pi-desc">{it.desc}</span></span><span className="pi-plus">{it.disabled ? '·' : '＋'}</span>
  </button>;
}
