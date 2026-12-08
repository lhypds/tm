import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import styles from "./scrollarea.module.css";

// Something that scrolls up and down, with the app's own scrollbar: square, and drawn in the same two
// colours as everything else (the same bar as gift's monitoring dialog). The browser's bar is hidden
// everywhere (global.css) and this one is drawn beside the content from plain elements, since that is
// the only way it looks the same in every browser.
//
//   always            the bar is there even with nothing to scroll, so the content does not shift
//                     when it comes and goes.
//   invert            swaps the two colours. As it comes, the track is ink and the current position
//                     on it is the surface's colour, right inside a frame. Inverted, the track is the
//                     surface and the position is ink, for a bar at a window's own edge.
//   as                the element that scrolls; a div unless told otherwise.
//   className         for the outside: size, place, frame.
//   contentClassName  for the element that scrolls: padding, and how what is in it is laid out.
//
// Anything else, and the ref, goes to the element that scrolls (its onScroll is called too). A wheel
// turned anywhere over the area scrolls it, over the bar and over a text box in it too (see
// scrollWith, which a head beside the area can use the same way); onWheel, given, is called for the
// whole area, the bar included (whoever follows the end of the content lets go of it on a wheel up:
// a scroll event alone cannot tell the reader's wheel from the content growing).

// The current position is never drawn shorter than this, however much there is to scroll, so it can
// still be seen and caught.
const MIN_THUMB = 20;

// A wheel turned over `view`'s area, or over something beside it (a head, a bar), scrolls `view`
// wherever the browser would not: the app lets no scroll chain to a parent (global.css, so that
// nothing bounces), which also stops a wheel dead over anything that scrolls by itself but has
// nothing to scroll just then (a text box, a tool's output, the end of either). `e` is the wheel
// event, taken on the element the area is in (its currentTarget). Left to the browser when the wheel
// is over something that scrolls by itself and still can, or over the view's own content with
// nothing of that kind in between (the browser scrolls the view then).
export function scrollWith(view, e) {
  if (!view) return;
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * view.clientHeight : e.deltaY;
  if (!dy) return;
  for (let el = e.target; el && el !== e.currentTarget; el = el.parentElement) {
    if (el === view) return;
    const overflow = getComputedStyle(el).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    const room = el.scrollHeight > el.clientHeight + 1 && (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    if (room) return;
    break; // it would take the wheel and do nothing with it
  }
  view.scrollTop += dy;
}

export default forwardRef(function ScrollArea({ as: Tag = "div", always = false, invert = false, className, contentClassName, children, onScroll, onWheel, ...rest }, forwardedRef) {
  const rootRef = useRef(null);
  const viewRef = useRef(null);
  const barRef = useRef(null);
  const thumbRef = useRef(null);

  // Where the current position is drawn, from where the content is scrolled to. Written straight
  // onto the elements: scrolling asks for this many times a second, and nothing else depends on it.
  const update = useCallback(() => {
    const root = rootRef.current;
    const view = viewRef.current;
    const bar = barRef.current;
    const thumb = thumbRef.current;
    if (!root || !view || !bar || !thumb) return;
    const range = view.scrollHeight - view.clientHeight;
    // Said first: it is what shows the bar, and a bar not shown has no height to measure.
    root.dataset.overflows = String(range > 0);
    const track = bar.clientHeight;
    // Nothing to scroll: the whole bar is the current position.
    const height = range > 0 ? Math.min(track, Math.max(MIN_THUMB, track * (view.clientHeight / view.scrollHeight))) : track;
    const top = range > 0 ? (track - height) * (view.scrollTop / range) : 0;
    thumb.style.height = `${height}px`;
    thumb.style.transform = `translateY(${top}px)`;
  }, []);

  // After every render, since what is inside may have grown or shrunk...
  useLayoutEffect(update);

  // ...and when this changes size, or what is in it does without a render here.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(view);
    for (const child of view.children) observer.observe(child);
    return () => observer.disconnect();
  });

  // Pressing the bar takes hold of the current position. Pressed anywhere else on the track, the
  // position first jumps there, centred on the pointer, and is held from then on.
  const drag = useRef(null);
  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    const view = viewRef.current;
    const bar = barRef.current;
    const thumb = thumbRef.current;
    const range = view.scrollHeight - view.clientHeight;
    const travel = bar.clientHeight - thumb.offsetHeight;
    if (range <= 0 || travel <= 0) return;
    event.preventDefault();
    if (event.target !== thumb) {
      const y = event.clientY - bar.getBoundingClientRect().top - thumb.offsetHeight / 2;
      view.scrollTop = (y / travel) * range;
    }
    drag.current = { y: event.clientY, scrollTop: view.scrollTop, perPixel: range / travel };
    bar.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event) => {
    const held = drag.current;
    if (!held) return;
    viewRef.current.scrollTop = held.scrollTop + (event.clientY - held.y) * held.perPixel;
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  // The element is needed here, and may be wanted by whoever renders this.
  const setViewRef = (el) => {
    viewRef.current = el;
    if (typeof forwardedRef === "function") forwardedRef(el);
    else if (forwardedRef) forwardedRef.current = el;
  };

  const classes = [styles.area, always && styles.always, invert && styles.invert, className].filter(Boolean).join(" ");

  return (
    <div
      ref={rootRef}
      className={classes}
      data-overflows="false"
      onWheel={(e) => {
        scrollWith(viewRef.current, e);
        onWheel?.(e);
      }}
    >
      <Tag
        ref={setViewRef}
        className={[styles.view, contentClassName].filter(Boolean).join(" ")}
        onScroll={(e) => {
          update();
          onScroll?.(e);
        }}
        {...rest}
      >
        {children}
      </Tag>
      {/* Not for the keyboard or a screen reader: the element that scrolls already answers to both. */}
      <div ref={barRef} className={styles.bar} aria-hidden="true" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <div ref={thumbRef} className={styles.thumb} />
      </div>
    </div>
  );
});
