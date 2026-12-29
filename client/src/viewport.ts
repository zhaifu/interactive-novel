import { useLayoutEffect, useRef } from "react";

// Keyboard handling, final design (2026-12-16, after two rounds that
// still jumped on the real phone). The user's exact symptom, in
// their words across the rounds: the WHOLE page jumps once like a
// flash when the input is tapped — not a white flash, not only the
// story area — the empty AI-chat space does not do it, the old
// layout of this space always did, and their own hypothesis: the
// bottom layout is lifted and the layout gets squeezed, or jumps
// like a refresh. Auditing against that, every part was true:
//
// 1. The bottom input WAS in the document flow, squeezing the story.
//    The chat column was a flex column: story flex-1, composer a
//    shrink-0 row. When the keyboard opened, the root was rewritten
//    shorter from JS on every visualViewport resize, so the composer
//    rose and the story area was squeezed shorter frame by frame,
//    with scroll anchoring adjusting the long text inside it. And
//    the composer's own resize listener re-measured the textarea
//    and, when the reader sat near the newest text, forced the
//    story's scrollTop to the bottom on every event. That is a
//    visible jump of everything below the top bar, and with chapters
//    of text it reads as the whole page flashing. An empty page has
//    nothing to squeeze or re-anchor, which is why it never jumped.
//
// 2. The host's outer root could also scroll. The SDK makes
//    [data-generated-space-root] `position:fixed; overflow:auto` and
//    pads .hatch-space-root by the host header and bottom bar — but
//    this app's root was a full h-dvh (later pinned to the full
//    visualViewport height) INSIDE that padding, so the page was
//    always taller than the screen by exactly the header + bar.
//    html/body overflow:hidden never covered that scroller, so
//    tapping the input let the browser auto-scroll the outer root
//    to reveal the focused box, and the resize then clamped it
//    back. The empty AI-chat space fits exactly (OneScreen subtracts
//    header and bar), so it had no outer scroll either.
//
// The fix makes the page geometry constant and moves only the
// composer, whichever way the host treats the keyboard
// (interactive-widget=overlays-content where honoured, Android
// adjustResize where not):
//
// - theme.css: the app root's height is 100dvh minus the same
//   header/bar the host pads by, and the outer root is
//   overflow:hidden — no outer scroller exists for focus to move.
// - useStableRootHeight below then FREEZES that measured height in
//   px. A keyboard that resizes the window therefore changes no
//   layout height at all: top bar, segment capsule, sidebar handle
//   (positioned by % of the root) and story keep their exact places,
//   and the part under the keyboard is simply clipped. The freeze
//   is re-measured only when the width changes (rotation), when the
//   window grows, or when no input is focused (a real window
//   resize, not a keyboard).
// - The composer is OUT of the flow: absolute over the story's
//   bottom edge (chat.tsx), the story fills the whole column and
//   only carries bottom padding so the newest text can scroll clear
//   of the capsule. Its height does not depend on the composer or
//   the keyboard, so nothing squeezes or reflows it. The story area
//   also has overflow-anchor:none, a stable scrollbar gutter and
//   layout/paint containment, and each long generated block is
//   content-visibility:auto, so off-screen chapters neither reflow
//   nor repaint. (Inactive segments and the other thread were
//   already display:none — out of layout entirely, stronger than
//   content-visibility:hidden — and they stay mounted so a running
//   generation and every draft survive a switch.)
// - useKeyboardLift below lifts ONLY the composer block, with a
//   transform: compositor work, no reflow, no scroll change. The
//   story stays in place and shows a little less, covered by the
//   keyboard and the floating capsule.
//
// Nothing here goes through React state, so the keyboard still
// re-renders nothing (the previous round's zero-re-render rule
// stands), and no code writes any scroll position when the keyboard
// opens or closes.
//
// Round after that (2026-12-16, real phone: 页面不跳了，但是输入框
// 还是跳）: the page fix held, the capsule itself still jumped, and
// the lift code had three snaps built in. (1) Android WebView
// delivers the keyboard as one (or a few coarse) visualViewport
// resize, and the full transform was applied in that single event —
// the capsule teleported from the bottom edge to above the keyboard
// in one frame; a 24px threshold added a second snap at the start
// and end. (2) The lift was gated on an input being focused, so a
// blur that landed before the viewport restored dropped the capsule
// to zero instantly, mid keyboard-close. (3) The textarea's height
// cap was min(9rem, 34dvh): a keyboard that resizes the window
// shrinks dvh, so a tall draft's capsule changed height the instant
// the keyboard opened (cap is a fixed 9rem now, chat.tsx/reading.tsx).
// The extras （折叠） button the user suspected was audited and is
// innocent: fixed 40x40, its colours/badge depend only on picks and
// panel state, focus touches no state, and theme.css pins every
// capsule button state with no transition — verified geometrically
// in the probe. The lift below is therefore geometry-only (no focus
// gate) and GLIDES to its target with a critically damped rAF chase:
// however coarsely the host reports the keyboard, the capsule moves
// smoothly, never overshoots, and lands exactly.

// Fired on window after the frozen root height is re-measured, so
// a lifted bottom block re-derives its target against the new
// resting edge instead of hovering on a stale transform (an
// unfocused window shrink lifts it geometrically, then the root
// re-measure puts its resting edge back inside the visible area).
const ROOT_RESIZED_EVENT = "app-root-resized";

export function useStableRootHeight() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let lastWidth = window.innerWidth;
    let settleTimer = 0;
    const measure = () => {
      el.style.height = "";
      const frozen = el.clientHeight;
      lastWidth = window.innerWidth;
      el.style.height = `${frozen}px`;
      window.dispatchEvent(new Event(ROOT_RESIZED_EVENT));
    };
    measure();
    const onResize = () => {
      // Rotation / split-screen width change: real geometry, now.
      if (window.innerWidth !== lastWidth) {
        window.clearTimeout(settleTimer);
        measure();
        return;
      }
      // Height-only while an input is focused is the keyboard,
      // opening OR closing — never re-measure. (The former code
      // re-measured on growth, so a keyboard closing while the host
      // bottom bar was still hidden froze a taller root and moved
      // the composer's resting edge by the bar's height.)
      const active = document.activeElement;
      if (
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLInputElement
      ) {
        return;
      }
      // Height-only with nothing focused: re-measure once the
      // events stop, not on each one — a blur followed by the
      // keyboard-close animation reports intermediate heights, and
      // freezing one of those moved the whole bottom edge and back.
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(measure, 200);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.clearTimeout(settleTimer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      el.style.height = "";
    };
  }, []);
  return ref;
}

// Lift an absolutely-positioned bottom block (the chat composer,
// the reader's 续写 bar) above the keyboard with a transform only.
// The target is measured from the block's own untransformed bottom
// edge against the bottom of the visual viewport, so one formula
// covers every host: keyboard overlaying the content, keyboard
// resizing the window under a frozen root, and a browser that has
// already panned the visual viewport to reveal the input
// (offsetTop counts in the visible bottom, so the block is never
// lifted twice). With no keyboard the block's bottom is already
// inside the visible area and the target is zero.
//
// The block GLIDES to the target instead of snapping to it
// (2026-12-16, 输入框还是跳）: Android reports the keyboard in one
// coarse resize, so applying the transform in the event teleported
// the capsule in a single frame. A rAF chase on a critically
// damped spring (zero starting velocity, no overshoot,
// retarget-safe mid-flight, ~300ms like the keyboard's own
// animation) moves
// it smoothly however the events arrive — one step, many steps, a
// transient browser pan — and lands exactly on the target. The
// target is geometry-only, with no focus gate: a blur before the
// viewport restores used to zero the lift instantly mid-close.
// While lifted the block is also capped to the visible strip so an
// open extras panel scrolls inside itself instead of running off
// the top; the cap glides on the same curve, so the panel never
// snaps either, and only the floating block ever changes size.
// `active` re-runs the measurement when a hidden thread becomes
// visible (a display:none block has no rect to measure). When the
// block comes to rest unlifted it fires LIFT_REST_EVENT on itself,
// so the story's bottom-padding sync (which must not run while
// lifted) catches up after the glide, not just on resize events.
export const LIFT_REST_EVENT = "keyboard-lift-rest";

export function useKeyboardLift(active = true) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const el = ref.current;
    if (!vv || !el || !active) return;
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let lift = 0;
    let liftVel = 0;
    let liftTarget = 0;
    // Current / target maxHeight in px; null = uncapped (the CSS
    // max-h-full). Animated together with the lift.
    let cap: number | null = null;
    let capVel = 0;
    let capTarget: number | null = null;
    let raf = 0;
    let lastT = 0;
    const parentHeight = () =>
      el.parentElement?.clientHeight ?? el.offsetHeight;
    // Critically damped spring (Unity SmoothDamp, smoothTime
    // 0.14s): starts from rest, accelerates, settles exactly on
    // the target, never overshoots, and a retarget mid-flight
    // keeps the current velocity instead of restarting.
    const damp = (
      cur: number,
      to: number,
      vel: number,
      dt: number,
    ): [number, number] => {
      if (reduced) return [to, 0];
      const om = 2 / 0.14;
      const x = om * dt;
      const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
      const change = cur - to;
      const tmp = (vel + om * change) * dt;
      let v = (vel - om * tmp) * exp;
      let out = to + (change + tmp) * exp;
      if (to - cur > 0 === out > to) {
        out = to;
        v = 0;
      }
      return [out, v];
    };
    const frame = (t: number) => {
      raf = 0;
      const dt = (lastT ? Math.min(64, t - lastT) : 16) / 1000;
      lastT = t;
      let moving = false;
      if (Math.abs(liftTarget - lift) > 0.5 || Math.abs(liftVel) > 5) {
        [lift, liftVel] = damp(lift, liftTarget, liftVel, dt);
        moving = true;
      } else {
        lift = liftTarget;
        liftVel = 0;
      }
      if (cap != null) {
        const goal = capTarget ?? parentHeight();
        if (Math.abs(goal - cap) > 0.5 || Math.abs(capVel) > 5) {
          [cap, capVel] = damp(cap, goal, capVel, dt);
          moving = true;
        } else {
          cap = capTarget;
          capVel = 0;
        }
      }
      el.style.transform = lift ? `translate3d(0, ${-lift}px, 0)` : "";
      el.style.maxHeight = cap != null ? `${cap}px` : "";
      if (moving) {
        raf = requestAnimationFrame(frame);
      } else {
        lastT = 0;
        if (!lift) el.dispatchEvent(new Event(LIFT_REST_EVENT));
      }
    };
    const retarget = () => {
      const visibleBottom = vv.offsetTop + vv.height;
      const bottom = el.getBoundingClientRect().bottom + lift;
      const needed = Math.round(bottom - visibleBottom);
      // A 4px dead zone for rounding wobble only; the glide makes
      // even that invisible (the former 24px threshold snapped).
      liftTarget = needed > 4 ? needed : 0;
      if (liftTarget > 0) {
        const top = el.parentElement?.getBoundingClientRect().top ?? 0;
        capTarget = Math.max(120, Math.round(visibleBottom - top));
        if (cap == null) cap = parentHeight();
      } else {
        capTarget = null;
      }
      if (!raf) {
        lastT = 0;
        raf = requestAnimationFrame(frame);
      }
    };
    retarget();
    vv.addEventListener("resize", retarget);
    vv.addEventListener("scroll", retarget);
    window.addEventListener("resize", retarget);
    window.addEventListener(ROOT_RESIZED_EVENT, retarget);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", retarget);
      vv.removeEventListener("scroll", retarget);
      window.removeEventListener("resize", retarget);
      window.removeEventListener(ROOT_RESIZED_EVENT, retarget);
      el.style.transform = "";
      el.style.maxHeight = "";
    };
  }, [active]);
  return ref;
}
