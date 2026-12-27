"use client";

import { LazyMotion, MotionConfig, useReducedMotion } from "motion/react";
import { createContext, useContext, useState, type ReactNode } from "react";

// D51: motion/react animates in JS, so the CSS motion tokens of D40
// (globals.css) do not reach it. These are their values in seconds, and with
// prefers-reduced-motion every duration is 0, as in D40. A unit test keeps them
// equal to globals.css.
export const MOTION_SECONDS = { fast: 0.12, base: 0.15, slow: 0.3 } as const;
export const EASE_STANDARD = [0.2, 0, 0, 1] as const;

const MotionOnContext = createContext(false);

/**
 * D51: true when an `m.*` element may have a start or exit state: the
 * animation features have loaded and neither prefers-reduced-motion nor the
 * person's own preference (D18, PR 7h-1) reduces it. Until they
 * load, if their chunk fails, or with reduce, components leave those states
 * out, so an animation that cannot run never leaves anything hidden.
 */
export function useMotionOn(): boolean {
  return useContext(MotionOnContext);
}

/** The longest wait for the page's streamed content before the animation features load anyway. */
export const STREAMED_CONTENT_WAIT_MS = 3000;

/**
 * Resolves once no Suspense boundary of the server's HTML waits to be revealed:
 * React streams each boundary's content after its fallback and reveals it from
 * a queue (one frame, or up to 300 ms after the last reveal), marking the place
 * with a `<template id="B:…">` until then. A context that changes while a
 * boundary still waits makes React render that boundary on the client and
 * throw the server's HTML away; the server's copy stays hidden in the document
 * until the queue reaches it (two copies of the page at once, one hidden).
 * After `maxMs` it resolves anyway, by a timer, so a background tab (where
 * frames do not run) is not held either; a boundary revealed later than that
 * can still be shown twice.
 */
export function streamedContentRevealed(maxMs = STREAMED_CONTENT_WAIT_MS): Promise<void> {
  return new Promise((resolve) => {
    let frame = 0;
    const done = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    const check = () => {
      if (document.querySelector('template[id^="B:"]') === null) done();
      else frame = requestAnimationFrame(check);
    };
    check();
  });
}

/**
 * Motion for the protected pages: one provider, under the protected layout (and the password-change step's page, D68
 * PR 6e-3). `alwaysReduce` is the person's «Reducir siempre» (D18, PR 7h-1); without it, the device decides.
 */
export function MotionProvider({ alwaysReduce = false, children }: { alwaysReduce?: boolean; children: ReactNode }) {
  const deviceReduces = useReducedMotion();
  const reduce = alwaysReduce || deviceReduces === true;
  const [loaded, setLoaded] = useState(false);

  // D51: the animation features load with import() after hydration, outside the
  // initial JS. `strict` makes a `motion.*` component (which would bundle them
  // into the initial JS) throw, so components use `m.*` from "motion/react-m".
  // LazyMotion registers the features in its own .then on this promise, queued
  // after the one here, so they are in place before React renders with
  // `loaded`. If the chunk fails, `loaded` stays false; LazyMotion's chain,
  // which has no catch, reports the rejection in the console.
  // Loading them changes this provider's contexts (LazyMotion's and `loaded`),
  // so they wait for the page's streamed content to be revealed first
  // (streamedContentRevealed): a change that reaches a boundary still waiting
  // renders the page twice (D51, amended in Phase 11; main's e2e at c549c2d).
  const loadFeatures = () => {
    const features = streamedContentRevealed()
      .then(() => import("./motion-features"))
      .then((mod) => mod.default);
    features.then(
      () => setLoaded(true),
      () => undefined,
    );
    return features;
  };

  return (
    <LazyMotion features={loadFeatures} strict>
      <MotionConfig
        reducedMotion={alwaysReduce ? "always" : "user"}
        transition={reduce ? { duration: 0 } : { duration: MOTION_SECONDS.base, ease: EASE_STANDARD }}
      >
        {/* One element, not `children` directly: motion's types resolve the root @types/react (18, from apps/mobile), whose ReactNode lacks bigint. */}
        <MotionOnContext.Provider value={loaded && !reduce}>{children}</MotionOnContext.Provider>
      </MotionConfig>
    </LazyMotion>
  );
}
