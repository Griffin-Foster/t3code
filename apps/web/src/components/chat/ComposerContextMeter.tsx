import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { Minimize2Icon } from "lucide-react";
import { useGT } from "gt-react";
import type { PointerEventHandler } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const RING_SIZE = 24;
const RING_STROKE = 2;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function usedFraction(contextWindow: ContextWindowSnapshot | null): number | null {
  if (contextWindow === null) return null;
  if (contextWindow.usedPercentage !== null) {
    return Math.min(1, Math.max(0, contextWindow.usedPercentage / 100));
  }
  if (contextWindow.maxTokens != null && contextWindow.maxTokens > 0) {
    return Math.min(1, contextWindow.usedTokens / contextWindow.maxTokens);
  }
  return null;
}

/**
 * g3code: a ring around the compaction icon that fills as the thread's context window does, with
 * the details in its tooltip. When the next send would compact the history first (the prompt
 * cache expired), clicking it switches between compacting and keeping the full history.
 */
export function ComposerContextMeter({
  contextWindow,
  compactTokens,
  keepFullHistory,
  disabled,
  onPointerDown,
  onToggleKeepFullHistory,
}: {
  readonly contextWindow: ContextWindowSnapshot | null;
  /** Formatted token count the next send would compact, or null when compaction isn't offered. */
  readonly compactTokens: string | null;
  readonly keepFullHistory: boolean;
  readonly disabled: boolean;
  readonly onPointerDown: PointerEventHandler<HTMLButtonElement> | undefined;
  readonly onToggleKeepFullHistory: () => void;
}) {
  const gt = useGT();
  const fraction = usedFraction(contextWindow);
  const percent = fraction === null ? null : Math.round(fraction * 100);
  const offersCompaction = compactTokens !== null;
  const compactsNext = offersCompaction && !keepFullHistory;
  const level =
    fraction === null ? "normal" : fraction >= 0.9 ? "high" : fraction >= 0.75 ? "warn" : "normal";

  const usedLabel = contextWindow ? formatContextWindowTokens(contextWindow.usedTokens) : null;
  const maxLabel =
    contextWindow?.maxTokens != null ? formatContextWindowTokens(contextWindow.maxTokens) : null;
  const ariaLabel =
    percent !== null
      ? gt("Context window {percent}% full", { percent })
      : usedLabel !== null
        ? gt("Context window: {tokens} tokens used", { tokens: usedLabel })
        : gt("Context window");

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          data-g3-context-meter
          data-level={level}
          className={cn(
            "relative flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            offersCompaction
              ? "cursor-pointer hover:bg-accent hover:text-foreground"
              : "cursor-default",
            compactsNext && "bg-accent/60 text-foreground",
            "disabled:pointer-events-none disabled:opacity-64",
          )}
          onPointerDown={onPointerDown}
          aria-label={
            offersCompaction
              ? gt("Compact {tokens} tokens of history before sending", { tokens: compactTokens })
              : ariaLabel
          }
          aria-pressed={offersCompaction ? compactsNext : undefined}
          disabled={offersCompaction && disabled}
          onClick={offersCompaction ? onToggleKeepFullHistory : undefined}
        />
      }
      label={
        <div className="flex flex-col gap-0.5">
          <div className="font-medium">
            {percent !== null
              ? gt("Context window: {percent}% full", { percent })
              : gt("Context window")}
          </div>
          {usedLabel !== null ? (
            <div className="text-muted-foreground">
              {maxLabel !== null
                ? gt("{used} of {max} tokens used", { used: usedLabel, max: maxLabel })
                : gt("{used} tokens used", { used: usedLabel })}
            </div>
          ) : null}
          {contextWindow?.autoCompactThreshold != null ? (
            <div className="text-muted-foreground">
              {gt("Compacts automatically at about {tokens} tokens", {
                tokens: formatContextWindowTokens(contextWindow.autoCompactThreshold),
              })}
            </div>
          ) : null}
          {offersCompaction ? (
            <>
              <div className="mt-1">
                {compactsNext
                  ? gt("Next send compacts {tokens} tokens first.", { tokens: compactTokens })
                  : gt("Next send keeps all {tokens} tokens.", { tokens: compactTokens })}
              </div>
              <div className="text-muted-foreground">
                {compactsNext ? gt("Click to keep full history") : gt("Click to compact first")}
              </div>
            </>
          ) : null}
        </div>
      }
    >
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0.5 -rotate-90"
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
      >
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.2}
          strokeWidth={RING_STROKE}
        />
        {fraction !== null ? (
          <circle
            data-g3-context-meter-progress
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={RING_STROKE}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
            className={cn(
              "transition-[stroke-dashoffset] duration-300 ease-out",
              level === "high"
                ? "text-destructive"
                : level === "warn"
                  ? "text-warning"
                  : "text-foreground/70",
            )}
          />
        ) : null}
      </svg>
      <Minimize2Icon aria-hidden="true" className="pointer-events-none size-3" />
    </SharedTooltipTrigger>
  );
}
