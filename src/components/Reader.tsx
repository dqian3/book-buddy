import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Block, Position } from "../lib/book/model";
import { isTextBlock } from "../lib/book/model";
import type { DictEntry } from "../lib/dictionary/types";
import type { TokenizeResult } from "../lib/tokenizer/types";
import { assetUrl } from "../lib/book/loader";
import { charIndexFromPoint, charIndexOfNode, rectForRange, rectsForRange } from "../lib/dom/caret";
import { sentenceAround } from "../lib/text";
import { stopReadAloud } from "../lib/tts/readAloud";
import { useReader } from "../state/reader";
import { useLibrary } from "../state/library";
import { useSettings } from "../state/settings";
import { DictPopup } from "./DictPopup";
import { IconChevronLeft, IconChevronRight } from "./Icons";

// Paged-mode geometry. Pages are CSS columns; the column gap and side padding
// are sized so a single page (or a two-page spread) spans exactly the container
// width — so one flip always advances by `stride === containerWidth`, which
// keeps every page cleanly centered. MAX_COL caps the text column at the same
// readable width as scroll mode (Tailwind max-w-2xl ≈ 672px); MIN_PAD is the
// minimum breathing room on narrow screens. The colW/gap clamps keep the math
// valid at any width (a flip always advances exactly one container width), so
// paged mode stays paged even when squeezed — e.g. a side panel is open.
const MAX_COL = 672;
const MIN_PAD = 24;
// Width of the edge tap zones. They're only shown when the page margin is at
// least this wide; otherwise they'd sit on top of the text (see PageControls).
const EDGE_ZONE = 56;

interface PageGeo {
  colW: number;
  gap: number;
  pad: number;
  stride: number;
  /** Margins wide enough to hold the edge tap zones without covering text. */
  edgeTaps: boolean;
}

/** `containerW` must be the *fractional* width (getBoundingClientRect, not
 *  clientWidth): the column advance the browser lays out is fractional too, so
 *  rounding here would make every flip drift by the difference — after a few
 *  dozen pages the text visibly slides off the page. */
function pageGeometry(containerW: number, mode: "scroll" | "page" | "double"): PageGeo | null {
  if (mode === "scroll" || !containerW) return null;
  if (mode === "double") {
    // Two columns + one spine gap span the width; gap = C/2 − colW keeps the
    // pair centered and makes two columns advance exactly one container width.
    const colW = Math.max(1, Math.min(MAX_COL, (containerW - 2 * MIN_PAD) / 2));
    const gap = Math.max(0, containerW / 2 - colW);
    return { colW, gap, pad: gap / 2, stride: containerW, edgeTaps: gap / 2 >= EDGE_ZONE };
  }
  // One centered column; the gap is the surrounding whitespace.
  const colW = Math.max(1, Math.min(MAX_COL, containerW - 2 * MIN_PAD));
  const gap = Math.max(0, containerW - colW);
  return { colW, gap, pad: gap / 2, stride: containerW, edgeTaps: gap / 2 >= EDGE_ZONE };
}

export function Reader() {
  // Subscribe to fields individually so panel/selection changes (e.g. opening a
  // sidebar) don't re-render the reader and rebuild every block in the section.
  const book = useReader((s) => s.book);
  const sectionIndex = useReader((s) => s.sectionIndex);
  const services = useReader((s) => s.services);
  const active = useReader((s) => s.active);
  const ttsBlockId = useReader((s) => s.ttsBlockId);
  const pendingScrollBlock = useReader((s) => s.pendingScrollBlock);
  const setActive = useReader((s) => s.setActive);
  const setSection = useReader((s) => s.setSection);
  const consumeScroll = useReader((s) => s.consumeScroll);
  // Select only the settings fields the reader uses, so unrelated settings
  // changes (typing the system prompt, theme, provider keys…) don't re-render
  // the reader and rebuild every block.
  const fontScale = useSettings((s) => s.fontScale);
  const hoverTranslate = useSettings((s) => s.hoverTranslate);
  const mode = useSettings((s) => s.readingMode);
  const paged = mode !== "scroll";
  const setProgress = useLibrary((s) => s.setProgress);

  const scrollRef = useRef<HTMLDivElement>(null);
  // The translated "track" that holds the columns in paged mode. Page position is
  // a CSS transform on this element (not native horizontal scroll) — that removes
  // the scroll-snap feedback loop (which caused rapid taps to jump back and
  // forth) and the scroll clamp (which left the last page off-centre).
  const trackRef = useRef<HTMLDivElement>(null);
  const blockEls = useRef<Map<string, HTMLElement>>(new Map());
  // Gates progress saving so the IntersectionObserver can't overwrite the saved
  // resume position with block 0 before the resume scroll has been applied.
  const trackingRef = useRef(false);
  // Pending scroll target read once per section (see resume effect below).
  const resumeRef = useRef<{ section: number; target: number | null }>({ section: -1, target: null });
  // Block index currently at the start of the visible page — kept up to date by
  // the progress tracker, so a reflow (resize / font change) can re-anchor the
  // page to the same block rather than the same (now-shifted) page index.
  const anchorRef = useRef(0);
  // Live mirrors of pg.page / pg.max so flip() can advance synchronously across
  // rapid taps (state batching would otherwise collapse several taps into one).
  const pageRef = useRef(0);
  const maxRef = useRef(0);
  // Set when crossing *backwards* into a section: land on its last page, not its
  // first. Read by the resume effect once the new section's columns are laid out.
  const pendingEndRef = useRef(false);
  // Marks the click that ended a swipe so tap-to-define doesn't also fire.
  const swipedRef = useRef(false);

  const section = book?.sections[sectionIndex];

  // --- Paged mode ----------------------------------------------------------
  // geo holds the page column geometry (null in scroll mode); pg tracks the
  // current page and the last page index for the flip controls. `animate` gates
  // the transform transition: on (user flips) it slides, off (resume / reflow)
  // it jumps so a section change or panel resize doesn't visibly slide.
  const [geo, setGeo] = useState<PageGeo | null>(null);
  const [pg, setPg] = useState({ page: 0, max: 0 });
  const [animate, setAnimate] = useState(false);

  // Keep the refs in sync for the synchronous readers above.
  useEffect(() => {
    pageRef.current = pg.page;
    maxRef.current = pg.max;
  }, [pg]);

  // Recompute the geometry from the container width (and on resize / mode).
  useLayoutEffect(() => {
    const c = scrollRef.current;
    if (!c) return;
    const measure = () => setGeo(pageGeometry(c.getBoundingClientRect().width, mode));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(c);
    return () => ro.disconnect();
  }, [mode]);

  // Index of this section's last page. The track lays its columns out wider than
  // the viewport, and every page is exactly one stride wide, so its scrollWidth
  // (transform-invariant) is the page count — bar the trailing side padding,
  // which the rounding absorbs.
  const lastPage = useCallback(
    (g: PageGeo | null = geo) => {
      const t = trackRef.current;
      if (!t || !g) return 0;
      return Math.max(0, Math.round(t.scrollWidth / g.stride) - 1);
    },
    [geo]
  );

  // Once columns are laid out (after geo / section / font settle), the total
  // scrollable width tells us how many pages this section spans. A reflow —
  // opening a side panel (e.g. Settings) or resizing the window — moves the page
  // boundaries and shifts which text lands where, so re-anchor to the block that
  // was at the start of the page (keeping the reader's place) rather than to the
  // raw page index. On a section change the resume effect runs afterward and
  // takes over the scroll position.
  useLayoutEffect(() => {
    const t = trackRef.current;
    if (!t || !geo) return;
    const max = lastPage();
    const anchor = blockEls.current.get(section?.blocks[anchorRef.current]?.id ?? "");
    const page = Math.min(anchor ? pageOfEl(anchor) : pageRef.current, max);
    pageRef.current = page;
    maxRef.current = max;
    setAnimate(false); // a reflow re-anchor should snap, not slide
    setPg((p) => (p.page === page && p.max === max ? p : { page, max }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geo, section, fontScale, lastPage]);

  // Index of the block that *starts* at (or just after) a given content offset —
  // the block at the top of that page. Measured against the track (transform-
  // invariant: the page block and the track translate together), so it's valid
  // at any page. A paragraph spilling in from the previous page starts earlier,
  // so it's correctly skipped.
  const pageStartBlock = useCallback((atLeft: number) => {
    const t = trackRef.current;
    if (!t) return anchorRef.current;
    const tl = t.getBoundingClientRect().left;
    let best = Infinity;
    let idx = anchorRef.current;
    blockEls.current.forEach((el) => {
      const left = el.getBoundingClientRect().left - tl;
      if (left >= atLeft - 4 && left < best) {
        best = left;
        idx = Number(el.dataset.blockIndex);
      }
    });
    return idx;
  }, []);

  // Which page a block element sits on. Measured relative to the track, so the
  // current transform cancels out.
  const pageOfEl = useCallback(
    (el: HTMLElement, g: PageGeo | null = geo) => {
      const t = trackRef.current;
      if (!t || !g) return 0;
      const left = el.getBoundingClientRect().left - t.getBoundingClientRect().left;
      // +1px: rects are reported to the nearest 1/64px, so a block sitting exactly
      // on a column boundary must not floor onto the previous page.
      return Math.max(0, Math.floor((left + 1) / g.stride));
    },
    [geo]
  );

  // Go to an absolute page (clamped) by sliding the track. Page position is pure
  // state now, so rapid calls just retarget the same transition — no snap-back.
  const goToPage = useCallback(
    (page: number) => {
      if (!geo) return;
      const p = Math.max(0, Math.min(maxRef.current, page));
      pageRef.current = p;
      anchorRef.current = pageStartBlock(p * geo.stride);
      setActive(null); // the popup's anchor rect is about to move off-screen
      setAnimate(true);
      setPg((s) => (s.page === p ? s : { ...s, page: p }));
    },
    [geo, pageStartBlock, setActive]
  );

  // Flip a page; at a section edge, cross into the adjacent section.
  const flip = useCallback(
    (dir: -1 | 1) => {
      if (!geo) return;
      const next = pageRef.current + dir;
      if (next < 0) {
        // Flipping back past the first page continues the read backward onto the
        // previous section's *last* page (pendingEndRef tells resume to land there).
        if (sectionIndex > 0) {
          pendingEndRef.current = true;
          setSection(sectionIndex - 1);
        }
        return;
      }
      if (next > maxRef.current) {
        if (book && sectionIndex < book.sections.length - 1) setSection(sectionIndex + 1);
        return;
      }
      goToPage(next);
    },
    [geo, sectionIndex, setSection, book, goToPage]
  );

  // Arrow / Page keys flip pages (ignored while typing in an input).
  useEffect(() => {
    if (!paged) return;
    const onKey = (e: KeyboardEvent) => {
      const t = document.activeElement?.tagName;
      if (t === "INPUT" || t === "TEXTAREA") return;
      if (e.key === "ArrowRight" || e.key === "PageDown") (e.preventDefault(), flip(1));
      else if (e.key === "ArrowLeft" || e.key === "PageUp") (e.preventDefault(), flip(-1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paged, flip]);

  // Touch swipe: flip one page per horizontal swipe. We decide horizontal vs.
  // vertical once, then preventDefault on horizontal moves so the swipe can't
  // start a wild text selection. A flip is one page per gesture (a fling can't
  // skip several), and a tap (little movement) falls through to tap-to-define.
  useEffect(() => {
    if (!paged) return;
    const c = scrollRef.current;
    if (!c) return;
    let sx = 0, sy = 0, st = 0, swiping = false, decided = false, selecting = false;
    // True while the browser owns the gesture as a text selection: either one was
    // already on screen (the user is dragging a handle to adjust it) or a
    // long-press just started one. Swiping must keep its hands off — calling
    // preventDefault would stop the selection from following the finger, which is
    // why an adjusted selection used to stay stuck at its initial range.
    const isSelecting = () => !(window.getSelection()?.isCollapsed ?? true);
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      sx = t.clientX; sy = t.clientY; st = e.timeStamp; swiping = false; decided = false;
      selecting = isSelecting();
    };
    const onMove = (e: TouchEvent) => {
      if (selecting) return;
      if (!swiping && isSelecting()) { selecting = true; return; }
      const t = e.touches[0];
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (!decided && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
        decided = true;
        swiping = Math.abs(dx) > Math.abs(dy);
      }
      if (swiping) e.preventDefault(); // suppress selection/native scroll
    };
    const onEnd = (e: TouchEvent) => {
      if (selecting || !swiping) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sx;
      const dt = Math.max(1, e.timeStamp - st);
      if (Math.abs(dx) > 45 || Math.abs(dx) / dt > 0.4) {
        swipedRef.current = true; // the click that follows isn't a word tap
        flip(dx < 0 ? 1 : -1);
      }
    };
    c.addEventListener("touchstart", onStart, { passive: true });
    c.addEventListener("touchmove", onMove, { passive: false });
    c.addEventListener("touchend", onEnd, { passive: true });
    return () => {
      c.removeEventListener("touchstart", onStart);
      c.removeEventListener("touchmove", onMove);
      c.removeEventListener("touchend", onEnd);
    };
  }, [paged, flip]);

  // Trackpad / mouse wheel: a horizontal scroll gesture flips a page (throttled).
  useEffect(() => {
    if (!paged) return;
    const c = scrollRef.current;
    if (!c) return;
    let last = 0;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return; // vertical — ignore
      e.preventDefault();
      if (e.timeStamp - last < 350) return;
      if (e.deltaX > 20) { last = e.timeStamp; flip(1); }
      else if (e.deltaX < -20) { last = e.timeStamp; flip(-1); }
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, [paged, flip]);

  // --- Hover to translate (optional) ---------------------------------------
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const hoverKey = useRef("");
  const lastPt = useRef({ x: -1, y: -1 });

  const onMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!hoverTranslate || !services || useReader.getState().active) return;
      // Throttle: ignore tiny jitters between word-sized movements.
      const x = e.clientX, y = e.clientY;
      if (Math.abs(x - lastPt.current.x) < 4 && Math.abs(y - lastPt.current.y) < 4) return;
      lastPt.current = { x, y };

      const clear = () => { setHover(null); hoverKey.current = ""; };

      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return clear();

      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-block-index]");
      if (!target) return clear();
      const block = section?.blocks[Number(target.dataset.blockIndex)];
      if (!block || !isTextBlock(block)) return clear();

      const idx = charIndexFromPoint(target, x, y);
      if (idx === null) return clear();
      const token = services.tokenizer.tokenizeAt(block.text!, idx);
      if (!token) return clear();

      const key = `${block.id}:${token.start}:${token.end}`;
      if (key === hoverKey.current) return; // same word — keep the current tooltip
      hoverKey.current = key;

      const entries = services.dictionary?.lookup(token.word) ?? [];
      const rect = rectForRange(target, token.start, token.end);
      if (entries.length === 0 || !rect) return setHover(null);
      setHover({ word: token.word, entries, rect });
    },
    [hoverTranslate, services, section]
  );

  const clearHover = useCallback(() => { setHover(null); hoverKey.current = ""; }, []);

  // The click popup takes over from the hover tooltip; drop any stale hover.
  useEffect(() => { if (active) clearHover(); }, [active, clearHover]);

  // --- Tap to define -------------------------------------------------------
  const lookupAt = useCallback(
    (blockEl: HTMLElement, blockIndex: number, blockText: string, charIndex: number) => {
      if (!services) return;
      const token = services.tokenizer.tokenizeAt(blockText, charIndex);
      if (!token) {
        setActive(null);
        return;
      }
      const rect = rectForRange(blockEl, token.start, token.end);
      if (!rect) return;
      const entries = services.dictionary?.lookup(token.word) ?? [];
      setActive({
        token,
        entries,
        sentence: sentenceAround(blockText, token.start),
        position: { sectionIndex, blockIndex },
        rect,
      });
    },
    [services, sectionIndex, setActive]
  );

  const onClick = useCallback(
    (e: React.MouseEvent) => {
      // The click that ends a swipe isn't a word tap — swallow it.
      if (swipedRef.current) {
        swipedRef.current = false;
        return;
      }
      // A selection takes precedence over tap-to-define. Check both the live
      // browser selection and our stored one: when a drag ends on a word the
      // browser may have already collapsed its selection by the time this click
      // fires, but the highlight we just captured is still active — defining the
      // word here would wipe it out.
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      // The stored highlight only blocks the tap that *ends* its own drag. A tap
      // any later means the user is done with it: drop the highlight and define
      // the word, instead of making them dismiss it first.
      if (useReader.getState().selection) {
        if (performance.now() - selectedAtRef.current < 500) return;
        useReader.getState().setSelection(null);
      }

      const target = (e.target as HTMLElement).closest<HTMLElement>("[data-block-index]");
      if (!target) {
        setActive(null);
        return;
      }
      const blockIndex = Number(target.dataset.blockIndex);
      const block = section?.blocks[blockIndex];
      if (!block || !isTextBlock(block)) {
        setActive(null);
        return;
      }
      const idx = charIndexFromPoint(target, e.clientX, e.clientY);
      if (idx === null) {
        setActive(null);
        return;
      }
      lookupAt(target, blockIndex, block.text!, idx);
    },
    [section, lookupAt, setActive]
  );

  // Re-lookup when the user picks a narrower segmentation in the popup.
  const onPickToken = useCallback(
    (token: TokenizeResult) => {
      if (!active) return;
      const block = section?.blocks[active.position.blockIndex];
      const el = block ? blockEls.current.get(block.id) : undefined;
      if (!el || !block?.text) return;
      const rect = rectForRange(el, token.start, token.end);
      const entries = services?.dictionary?.lookup(token.word) ?? [];
      setActive({
        ...active,
        token,
        entries,
        sentence: sentenceAround(block.text, token.start),
        rect: rect ?? active.rect,
      });
    },
    [active, section, services, setActive]
  );

  // --- Selection -----------------------------------------------------------
  // When the last highlight was captured, so a tap can tell "the drag that just
  // made this selection" from "a tap long after it" (see onClick).
  const selectedAtRef = useRef(0);

  const onSelectionEnd = useCallback(() => {
    const sel = window.getSelection();
    const raw = sel?.toString() ?? "";
    const text = raw.trim();
    if (text.length > 1 && sel && scrollRef.current?.contains(sel.anchorNode)) {
      // A highlight supersedes any open word popup — clear it for good so it
      // doesn't reappear when the highlight is later dismissed.
      useReader.getState().setActive(null);
      // Record where the selection starts so read-aloud can anchor its cursor.
      const range = sel.getRangeAt(0);
      const startNode = range.startContainer;
      const startEl = (startNode.nodeType === Node.TEXT_NODE ? startNode.parentElement : (startNode as HTMLElement))
        ?.closest<HTMLElement>("[data-block-index]");
      const blockIndex = startEl ? Number(startEl.dataset.blockIndex) : 0;
      const offset = startEl ? charIndexOfNode(startEl, range.startContainer, range.startOffset) ?? 0 : 0;
      const start = offset + (raw.length - raw.trimStart().length); // skip trimmed leading space
      selectedAtRef.current = performance.now();
      useReader.getState().setSelection({ text, sectionIndex, blockIndex, start });
    } else {
      useReader.getState().setSelection(null);
    }
  }, [sectionIndex]);

  // The selection handles a phone shows are browser UI, not DOM: dragging them to
  // widen a highlight fires no pointer event on the reader, so touch/mouse events
  // alone would keep whatever the initial gesture selected. `selectionchange`
  // catches every adjustment (and the collapse when the highlight is dismissed);
  // the debounce keeps a drag from rebuilding the state on every frame.
  useEffect(() => {
    let timer = 0;
    const onChange = () => {
      clearTimeout(timer);
      timer = window.setTimeout(onSelectionEnd, 120);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      document.removeEventListener("selectionchange", onChange);
      clearTimeout(timer);
    };
  }, [onSelectionEnd]);

  // Stop reading when leaving the section/book.
  useEffect(() => () => stopReadAloud(), [sectionIndex]);

  // Keep the block being read aloud in view.
  useEffect(() => {
    if (!ttsBlockId) return;
    const el = blockEls.current.get(ttsBlockId);
    const c = scrollRef.current;
    if (!el || !c) return;
    if (geo) {
      // Flip to the page the spoken block is on.
      goToPage(pageOfEl(el));
      return;
    }
    const er = el.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    if (er.top < cr.top + 48 || er.bottom > cr.bottom - 48) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [ttsBlockId, geo, pageOfEl, goToPage]);

  // --- Resume / jump scrolling --------------------------------------------
  useLayoutEffect(() => {
    // Three triggers: new section opened, same-section jump (e.g. bookmark
    // click), and StrictMode's double-mount. On a section change we consume
    // the pending target once and remember it in resumeRef so re-fires reuse
    // it instead of resetting to top. On a same-section jump, pendingScrollBlock
    // flips non-null → we consume it and update the remembered target.
    if (resumeRef.current.section !== sectionIndex) {
      resumeRef.current = { section: sectionIndex, target: consumeScroll() };
    } else if (pendingScrollBlock !== null) {
      resumeRef.current.target = pendingScrollBlock;
      consumeScroll();
    }
    const target = resumeRef.current.target;
    trackingRef.current = false; // pause progress saving until we've anchored
    setAnimate(false); // resume/section change jumps into place, never slides
    const apply = () => {
      const c = scrollRef.current;
      const el = target != null ? blockEls.current.get(section?.blocks[target]?.id ?? "") : null;
      // On the first pass after a reload this effect runs before `geo` state has
      // landed, so measure directly: taking the scroll-mode branch here would
      // scroll the container to the resume block and leave that offset behind on
      // a box that paged mode positions with a transform instead.
      const g = geo ?? (c ? pageGeometry(c.getBoundingClientRect().width, mode) : null);
      if (g) {
        // Paged mode never scrolls the container; a leftover offset (a fallback
        // pass, or the browser restoring one across a reload) would shift every
        // page by an amount the transform can't account for.
        if (c && (c.scrollLeft || c.scrollTop)) c.scrollTo({ left: 0, top: 0 });
        // Crossing backwards lands on the section's last page; otherwise on the
        // page holding the resume/jump target (its first page by default).
        const max = lastPage(g);
        const page = pendingEndRef.current ? max : el ? pageOfEl(el, g) : 0;
        pageRef.current = page;
        maxRef.current = max;
        anchorRef.current = pendingEndRef.current ? pageStartBlock(page * g.stride) : target ?? 0;
        setPg((p) => (p.page === page && p.max === max ? p : { page, max }));
        return;
      }
      if (el) el.scrollIntoView({ block: "start" });
      else c?.scrollTo({ top: 0 });
    };
    apply();
    // Re-apply after layout settles, then start tracking. Without this the
    // position can land slightly off (and the observer below would then save
    // that wrong spot, corrupting the saved position for the next refresh).
    const raf = requestAnimationFrame(() => {
      apply();
      pendingEndRef.current = false;
      trackingRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
  }, [sectionIndex, pendingScrollBlock, section, consumeScroll]);

  // --- Progress tracking (topmost visible block) --------------------------
  useEffect(() => {
    if (!book || !section) return;
    const root = scrollRef.current;
    const tops = new Map<number, number>();
    let raf = 0;
    const save = () => {
      raf = 0;
      if (!trackingRef.current) return; // don't clobber the resume target before anchoring
      let bestIdx = 0;
      if (paged) {
        // Columns share a top edge, so "topmost" is meaningless — the earliest
        // block still on screen is the start of the current page. (The reflow
        // anchor is tracked in the snap handler, only when the page is settled —
        // updating it here would corrupt it mid-resize.)
        if (!tops.size) return;
        bestIdx = Math.min(...tops.keys());
      } else {
        let bestTop = Infinity;
        for (const [idx, top] of tops) {
          if (top >= -4 && top < bestTop) {
            bestTop = top;
            bestIdx = idx;
          }
        }
        anchorRef.current = bestIdx; // anchor for a later switch back into paged mode
      }
      setProgress(book.id, { sectionIndex, blockIndex: bestIdx } as Position);
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const idx = Number((e.target as HTMLElement).dataset.blockIndex);
          if (e.isIntersecting) tops.set(idx, e.boundingClientRect.top);
          else tops.delete(idx);
        }
        if (!raf) raf = requestAnimationFrame(save);
      },
      { root, threshold: 0 }
    );
    blockEls.current.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [book, section, sectionIndex, setProgress, paged]);

  // Close the dict popup on scroll (its anchor rect goes stale).
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onScroll = () => {
      // Paged mode positions the text with a transform and never scrolls this box,
      // so any offset here is something else's doing — the browser restoring a
      // scroll position across a reload is the common one. Left alone it shifts
      // every page by an amount the transform can't account for, which reads as
      // "the dimensions are wrong and the text runs off the edge".
      if (geo && (root.scrollLeft || root.scrollTop)) root.scrollTo({ left: 0, top: 0 });
      if (useReader.getState().active) setActive(null);
      clearHover();
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [geo, setActive, clearHover]);

  // A *stable* ref callback per block id. Returning a fresh function each render
  // would make React detach + re-attach every block ref on every re-render; the
  // overlay layout effects (earlier siblings than the <article>) would then run
  // mid-swap and find the block map momentarily empty, so the active-word / TTS
  // highlight wouldn't draw. Caching the callback keeps the map stable.
  const refCbs = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const registerBlock = useCallback((id: string) => {
    let cb = refCbs.current.get(id);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        if (el) blockEls.current.set(id, el);
        else blockEls.current.delete(id);
      };
      refCbs.current.set(id, cb);
    }
    return cb;
  }, []);

  const fontStyle = useMemo(() => ({ fontSize: `${(fontScale * 1.125).toFixed(3)}rem`, lineHeight: 1.95 }), [fontScale]);

  if (!book || !section) return null;

  return (
    <div className="relative flex h-full flex-col">
      <div
        ref={scrollRef}
        className={`relative flex-1 overscroll-contain ${
          geo ? "overflow-hidden" : "overflow-y-auto"
        }`}
        style={geo ? { touchAction: "pan-y" } : undefined}
        onClick={onClick}
        onMouseUp={onSelectionEnd}
        onTouchEnd={onSelectionEnd}
        onMouseMove={onMouseMove}
        onMouseLeave={clearHover}
      >
        {/* The track carries the page transform; overlays live inside it so they
            travel with the columns (their boxes are measured against the track). */}
        <div
          ref={trackRef}
          className={geo ? "relative h-full" : "relative"}
          style={
            geo
              ? {
                  transform: `translateX(${-pg.page * geo.stride}px)`,
                  transition: animate ? "transform 280ms ease-out" : "none",
                  willChange: "transform",
                }
              : undefined
          }
        >
          <TtsCursor blockEls={blockEls} trackRef={trackRef} />
          <ActiveWordHighlight blockEls={blockEls} trackRef={trackRef} />
          <article
            data-testid="reader"
            // overflow-wrap:anywhere — an unbreakable run (a rule of em-dashes, a
            // URL, a long Latin token in a CJK book) is otherwise laid out wider
            // than the column and spills over the top of the following page.
            // `anywhere` rather than `break-word` because only `anywhere` also
            // lowers the min-content width, which is what sizes the flex layout.
            className={`[overflow-wrap:anywhere] font-reading text-slate-800 dark:text-slate-200 ${
              geo ? "h-full" : "mx-auto max-w-2xl px-5 py-6"
            }`}
            style={
              geo
                ? {
                    ...fontStyle,
                    height: "100%",
                    boxSizing: "border-box",
                    // Extra bottom room for the page controls when they sit under
                    // the text instead of in the side margins.
                    padding: `24px ${geo.pad}px ${geo.edgeTaps ? 24 : 52}px`,
                    columnWidth: geo.colW || undefined,
                    columnGap: geo.gap,
                    columnFill: "auto",
                  }
                : fontStyle
            }
          >
            <h1 className="mb-6 text-center text-2xl font-bold text-slate-900 dark:text-slate-100">
              {section.title || book.title}
            </h1>
            {section.blocks.map((block, i) => (
              <BlockView
                key={block.id}
                block={block}
                bookId={book.id}
                index={i}
                isTts={ttsBlockId === block.id}
                registerRef={registerBlock(block.id)}
              />
            ))}

            {!geo && (
              <SectionNav
                hasPrev={sectionIndex > 0}
                hasNext={sectionIndex < book.sections.length - 1}
                onPrev={() => setSection(sectionIndex - 1)}
                onNext={() => setSection(sectionIndex + 1)}
              />
            )}
          </article>
        </div>
      </div>

      {geo && (
        <PageControls
          page={pg.page}
          max={pg.max}
          edgeTaps={geo.edgeTaps}
          canPrev={pg.page > 0 || sectionIndex > 0}
          canNext={pg.page < pg.max || sectionIndex < book.sections.length - 1}
          onPrev={() => flip(-1)}
          onNext={() => flip(1)}
          onScrub={goToPage}
        />
      )}

      {(() => {
        // Render exactly one popup instance — when the user clicks a hovered
        // word, the same DOM node persists so its position is stable.
        const props = active
          ? {
              word: active.token.word,
              entries: active.entries,
              alternatives: active.token.alternatives,
              rect: active.rect,
              persistent: true as const,
              onPickToken,
              sentence: active.sentence,
              position: active.position,
            }
          : hover && hoverTranslate
            ? {
                word: hover.word,
                entries: hover.entries,
                alternatives: [],
                rect: hover.rect,
                persistent: false as const,
              }
            : null;
        return props && <DictPopup {...props} />;
      })()}
    </div>
  );
}

function BlockView({
  block,
  bookId,
  index,
  isTts,
  registerRef,
}: {
  block: Block;
  bookId: string;
  index: number;
  isTts: boolean;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const ttsClass = isTts ? "tts-active" : "";

  if (block.type === "rule") {
    return (
      <div ref={registerRef as never} data-block-index={index} className="my-6 flex justify-center">
        <hr className="w-24 border-t border-slate-300 dark:border-slate-600" />
      </div>
    );
  }

  if (block.type === "image") {
    return (
      <figure ref={registerRef as never} data-block-index={index} className="my-5 text-center">
        {/* max-w-full: an image can't be broken across lines, so without a width
            cap a wide one overflows its column onto the next page. */}
        <img src={assetUrl(bookId, block.src!)} alt={block.alt ?? ""} className="mx-auto max-h-[70vh] max-w-full rounded" />
        {block.alt && <figcaption className="mt-1 text-sm text-slate-500">{block.alt}</figcaption>}
      </figure>
    );
  }

  // Plain text only — the active-word and TTS highlights are drawn as overlays
  // (ActiveWordHighlight / TtsCursor) so tapping a word never mutates this text
  // node and can't collapse an in-progress selection.
  const content = block.text;

  const common = {
    ref: registerRef as never,
    "data-block-index": index,
    title: "Tap a word to define",
  };

  if (block.type === "heading") {
    return (
      <h2 {...common} className={`mb-3 mt-6 text-xl font-bold ${ttsClass}`}>
        {content}
      </h2>
    );
  }
  if (block.type === "line") {
    return (
      <p {...common} className={`my-1 whitespace-pre-wrap ${ttsClass}`}>
        {content}
      </p>
    );
  }
  if (block.type === "verse") {
    return (
      <p {...common} className={`my-1 ${ttsClass}`}>
        {block.ref && <sup className="mr-1 select-none text-xs text-sky-600 dark:text-sky-400">{block.ref}</sup>}
        {content}
      </p>
    );
  }
  return (
    <p {...common} className={`my-3 indent-8 ${ttsClass}`}>
      {content}
    </p>
  );
}

/** Translucent highlight over the word currently being read aloud. Positioned
 *  inside the track (content space) so it travels with the text — scrolling in
 *  scroll mode, the page transform in paged mode — and isolated in its own
 *  component so per-word updates don't re-render the whole section. */
function TtsCursor({
  blockEls,
  trackRef,
}: {
  blockEls: React.MutableRefObject<Map<string, HTMLElement>>;
  trackRef: React.RefObject<HTMLDivElement>;
}) {
  const word = useReader((s) => s.ttsWord);
  const [boxes, setBoxes] = useState<{ top: number; left: number; width: number; height: number }[]>([]);
  // Bumped when the track resizes (e.g. a side panel opens), since the text
  // reflows and the word moves without `word` changing.
  const [layoutTick, setLayoutTick] = useState(0);

  useEffect(() => {
    const t = trackRef.current;
    if (!t) return;
    const ro = new ResizeObserver(() => setLayoutTick((n) => n + 1));
    ro.observe(t);
    return () => ro.disconnect();
  }, [trackRef]);

  useLayoutEffect(() => {
    const el = word ? blockEls.current.get(word.blockId) : null;
    const t = trackRef.current;
    if (!word || !el || !t) return setBoxes([]);
    // One box per visual line, so a sentence-length highlight (OpenAI engine)
    // wraps cleanly instead of drawing one overshooting rectangle. Measured
    // against the track, so the page transform cancels out.
    const rects = rectsForRange(el, word.start, word.end).filter((r) => r.width > 0);
    const tr = t.getBoundingClientRect();
    setBoxes(rects.map((r) => ({ top: r.top - tr.top, left: r.left - tr.left, width: r.width, height: r.height })));
  }, [word, blockEls, trackRef, layoutTick]);

  if (!boxes.length) return null;
  return (
    <>
      {boxes.map((box, i) => (
        <div
          key={i}
          aria-hidden
          className="pointer-events-none absolute rounded bg-amber-300/40 transition-all duration-100 ease-out dark:bg-amber-400/30"
          style={box}
        />
      ))}
    </>
  );
}

/** Highlight box over the tapped (active) word. Like TtsCursor, it's an overlay
 *  rather than an inline span, so defining a word never splits the paragraph's
 *  text node — which would otherwise collapse a double-click / drag selection. */
function ActiveWordHighlight({
  blockEls,
  trackRef,
}: {
  blockEls: React.MutableRefObject<Map<string, HTMLElement>>;
  trackRef: React.RefObject<HTMLDivElement>;
}) {
  const active = useReader((s) => s.active);
  const book = useReader((s) => s.book);
  const sectionIndex = useReader((s) => s.sectionIndex);
  const [boxes, setBoxes] = useState<{ top: number; left: number; width: number; height: number }[]>([]);

  useLayoutEffect(() => {
    const block = active ? book?.sections[sectionIndex]?.blocks[active.position.blockIndex] : null;
    const el = block ? blockEls.current.get(block.id) : null;
    const t = trackRef.current;
    if (!active || !el || !t) return setBoxes([]);
    const rects = rectsForRange(el, active.token.start, active.token.end).filter((r) => r.width > 0);
    const tr = t.getBoundingClientRect();
    setBoxes(rects.map((r) => ({ top: r.top - tr.top, left: r.left - tr.left, width: r.width, height: r.height })));
  }, [active, book, sectionIndex, blockEls, trackRef]);

  if (!boxes.length) return null;
  return (
    <>
      {boxes.map((box, i) => (
        <div key={i} aria-hidden className="pointer-events-none absolute rounded bg-amber-200/70 dark:bg-amber-500/40" style={box} />
      ))}
    </>
  );
}

interface HoverInfo {
  word: string;
  entries: DictEntry[];
  /** Anchor rect (viewport coords) of the hovered word. */
  rect: DOMRect;
}

/** Flip-through controls for paged mode: a page indicator, a scrubber to skip to
 *  any page, and either tappable edge zones or explicit buttons in the bottom
 *  bar. The edge zones are only used when the page margins are wide enough to
 *  hold them — on a phone they'd cover the first and last characters of every
 *  line, so tapping a word there would flip the page instead of defining it.
 *  Rendered outside the scroller so they stay put. */
function PageControls({
  page,
  max,
  edgeTaps,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onScrub,
}: {
  page: number;
  max: number;
  edgeTaps: boolean;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onScrub: (page: number) => void;
}) {
  return (
    <>
      {edgeTaps && (
        <>
          <button
            aria-label="Previous page"
            disabled={!canPrev}
            onClick={onPrev}
            className="group absolute inset-y-0 left-0 flex w-14 items-center justify-center text-slate-400 disabled:opacity-0"
          >
            <IconChevronLeft className="h-6 w-6 opacity-40 transition-opacity group-hover:opacity-100" />
          </button>
          <button
            aria-label="Next page"
            disabled={!canNext}
            onClick={onNext}
            className="group absolute inset-y-0 right-0 flex w-14 items-center justify-center text-slate-400 disabled:opacity-0"
          >
            <IconChevronRight className="h-6 w-6 opacity-40 transition-opacity group-hover:opacity-100" />
          </button>
        </>
      )}
      <div
        className={`absolute inset-x-0 bottom-1 flex items-center justify-center gap-2 ${
          edgeTaps ? "px-16" : "px-2"
        }`}
      >
        {!edgeTaps && (
          <PageStep label="Previous page" disabled={!canPrev} onClick={onPrev}>
            <IconChevronLeft className="h-5 w-5" />
          </PageStep>
        )}
        {max > 0 && (
          <input
            type="range"
            min={0}
            max={max}
            value={page}
            aria-label="Skip to page"
            onChange={(e) => onScrub(Number(e.target.value))}
            className="h-1 w-40 max-w-[45%] cursor-pointer accent-sky-500"
          />
        )}
        <span className="pointer-events-none text-xs tabular-nums text-slate-400 dark:text-slate-500">
          {page + 1} / {max + 1}
        </span>
        {!edgeTaps && (
          <PageStep label="Next page" disabled={!canNext} onClick={onNext}>
            <IconChevronRight className="h-5 w-5" />
          </PageStep>
        )}
      </div>
    </>
  );
}

/** A page-flip button in the bottom bar (used where the margins are too narrow
 *  for edge tap zones). */
function PageStep({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-500 enabled:active:bg-slate-200 disabled:opacity-25 dark:text-slate-400 dark:enabled:active:bg-slate-700"
    >
      {children}
    </button>
  );
}

function SectionNav({
  hasPrev,
  hasNext,
  onPrev,
  onNext,
}: {
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <nav className="mt-10 flex items-center justify-between border-t border-slate-200 pt-5 text-sm dark:border-slate-700">
      <button
        disabled={!hasPrev}
        onClick={onPrev}
        className="flex items-center gap-1 rounded-lg px-3 py-2 text-slate-600 enabled:hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:enabled:hover:bg-slate-800"
      >
        <IconChevronLeft className="h-4 w-4" /> Previous
      </button>
      <button
        disabled={!hasNext}
        onClick={onNext}
        className="flex items-center gap-1 rounded-lg px-3 py-2 text-slate-600 enabled:hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:enabled:hover:bg-slate-800"
      >
        Next <IconChevronRight className="h-4 w-4" />
      </button>
    </nav>
  );
}
