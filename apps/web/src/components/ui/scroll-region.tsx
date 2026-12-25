"use client";

import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";

/**
 * D59 (PR 7): the box a table scrolls in from 768 px (Table, D43). When its
 * content is wider than it and nothing in it takes the focus (no cell holds a
 * link or a button: an employee's search that found only people whose profile
 * they cannot open), it is a region named after the table that takes the
 * focus, so the keyboard can scroll it (WCAG 2.1.1; axe's
 * scrollable-region-focusable). With a link inside, tabbing to it already
 * scrolls the box, and the tab order stays as it was; when nothing overflows
 * it is no tab stop either. A ResizeObserver follows the box and the table,
 * so a change of width or of rows says again which it is.
 *
 * PR 7f-3: a control the keyboard reaches shows whole, with its ring. Chromium
 * leaves one that the edge cuts where it is while 32 px of it show. Not when a
 * click gives the focus, a text field's included (it matches :focus-visible
 * then too): it would move from under the pointer before it is released.
 */
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])";
export function ScrollRegion({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [needsFocus, setNeedsFocus] = useState(false);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const check = () => setNeedsFocus(element.scrollWidth > element.clientWidth && element.firstElementChild?.querySelector(FOCUSABLE) == null);
    check();
    // Without ResizeObserver (an old browser, or jsdom) the first check stands.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);

  // The focus a press gives comes within the press's own event, before the timer.
  const pressing = useRef(false);
  const press = () => {
    pressing.current = true;
    setTimeout(() => {
      pressing.current = false;
    });
  };
  const showWhole = ({ target, currentTarget }: FocusEvent<HTMLDivElement>) => {
    if (!pressing.current && target !== currentTarget && target.matches(":focus-visible")) target.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  return (
    // relative: visually hidden text (absolute) is contained here instead of widening the page; the scroller exists from 768 px.
    // scroll-px-2: showWhole() stops short of the edge, which would cut the ring.
    <div ref={box} onPointerDownCapture={press} onFocus={showWhole} className="relative md:scroll-px-2 md:overflow-x-auto" {...(needsFocus ? { role: "region", "aria-label": label, tabIndex: 0 } : {})}>
      {children}
    </div>
  );
}
