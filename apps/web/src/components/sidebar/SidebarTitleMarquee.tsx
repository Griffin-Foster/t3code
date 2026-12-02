import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

// Scroll speed while revealing a long title, and the wait before it starts (in the class names), like ChatGPT's sidebar.
// Average speed; the curve starts gently and spends its last stretch slowing down.
const SCROLL_PX_PER_SECOND = 40;
const MIN_SCROLL_MS = 900;
// A soft start and a long, gradual slow-down at the end.
const SCROLL_EASING = "cubic-bezier(0.3, 0.05, 0.1, 1)";

/**
 * g3code: a sidebar title that fades out at its end instead of showing "…" when it's too long,
 * and glides left on row hover to reveal the rest. Short titles render as plain text.
 * Needs a `group/sidebar-row` ancestor.
 */
export function SidebarTitleMarquee({ text }: { readonly text: string }) {
  const outerRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors how far the title overflows its row (a DOM measurement) so CSS can fade and scroll it; resizing the inner span also catches title changes
  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const measure = () =>
      setOverflow(Math.max(0, Math.ceil(inner.scrollWidth - outer.clientWidth)));
    measure();
    return observeResize([outer, inner], measure);
  }, []);

  const overflowing = overflow > 1;
  const style = overflowing
    ? ({
        "--g3-marquee-shift": `-${overflow}px`,
        "--g3-marquee-ease": SCROLL_EASING,
        "--g3-marquee-duration": `${Math.max(MIN_SCROLL_MS, (overflow / SCROLL_PX_PER_SECOND) * 1000)}ms`,
      } as CSSProperties)
    : undefined;

  return (
    <span
      ref={outerRef}
      data-g3-title-marquee={overflowing ? "overflow" : undefined}
      className={cn(
        "block min-w-0 overflow-hidden whitespace-nowrap",
        overflowing &&
          "[mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)] group-hover/sidebar-row:[mask-image:linear-gradient(to_right,transparent,black_1.25rem)]",
      )}
      style={style}
    >
      <span
        ref={innerRef}
        className={cn(
          "inline-block",
          overflowing &&
            "transition-transform duration-200 ease-out group-hover/sidebar-row:translate-x-(--g3-marquee-shift) group-hover/sidebar-row:delay-600 group-hover/sidebar-row:duration-(--g3-marquee-duration) group-hover/sidebar-row:ease-(--g3-marquee-ease) motion-reduce:transition-none",
        )}
      >
        {text}
      </span>
    </span>
  );
}
