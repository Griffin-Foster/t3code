import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { Minimize2Icon } from "lucide-react";
import { useGT } from "gt-react";
import type { PointerEventHandler } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

// Faster than the app's shared tooltips (600ms): this one is the only way to read the numbers.
const TOOLTIP_DELAY_MS = 100;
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
  const formattingLocale = useFormattingLocale();
  const fraction = usedFraction(contextWindow);
  const percent = fraction === null ? null : Math.round(fraction * 100);
  const offersCompaction = compactTokens !== null;
  const compactsNext = offersCompaction && !keepFullHistory;
  const level =
    fraction === null ? "normal" : fraction >= 0.9 ? "high" : fraction >= 0.75 ? "warn" : "normal";

  const usedLabel = contextWindow
    ? formatContextWindowTokens(contextWindow.usedTokens, formattingLocale)
    : null;
  const maxLabel =
    contextWindow?.maxTokens != null
      ? formatContextWindowTokens(contextWindow.maxTokens, formattingLocale)
      : null;
  const ariaLabel =
    percent !== null
      ? gt`Context window ${{ percent }}% full`
      : usedLabel !== null
        ? gt`Context window: ${{ tokens: usedLabel }} tokens used`
        : gt`Context window`;

  return (
    <Tooltip>
      <TooltipTrigger
        delay={TOOLTIP_DELAY_MS}
        closeDelay={0}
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
                ? gt`Compact ${{ tokens: compactTokens }} tokens of history before sending`
                : ariaLabel
            }
            aria-pressed={offersCompaction ? compactsNext : undefined}
            disabled={offersCompaction && disabled}
            onClick={offersCompaction ? onToggleKeepFullHistory : undefined}
          />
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
      </TooltipTrigger>
      <TooltipPopup side="top" sideOffset={8} className="w-64">
        <div className="flex flex-col gap-2 py-1">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-medium text-foreground">{gt`Context window`}</span>
            {percent !== null ? (
              <span
                className={cn(
                  "font-medium tabular-nums",
                  level === "high"
                    ? "text-destructive-foreground"
                    : level === "warn"
                      ? "text-warning-foreground"
                      : "text-foreground",
                )}
              >
                {gt`${{ percent }}%`}
              </span>
            ) : null}
          </div>
          {fraction !== null ? (
            <div className="h-1 overflow-hidden rounded-full bg-foreground/10" aria-hidden="true">
              <div
                className={cn(
                  "h-full rounded-full",
                  level === "high"
                    ? "bg-destructive"
                    : level === "warn"
                      ? "bg-warning"
                      : "bg-foreground/70",
                )}
                style={{ width: `${Math.max(2, fraction * 100)}%` }}
              />
            </div>
          ) : null}
          {usedLabel !== null ? (
            <div className="flex items-baseline justify-between gap-3 text-muted-foreground tabular-nums">
              <span>
                {maxLabel !== null
                  ? gt`${{ used: usedLabel }} / ${{ max: maxLabel }} tokens`
                  : gt`${{ used: usedLabel }} tokens`}
              </span>
              {contextWindow?.autoCompactThreshold != null ? (
                <span>
                  {gt`Auto-compacts at ${{ tokens: formatContextWindowTokens(contextWindow.autoCompactThreshold, formattingLocale) }}`}
                </span>
              ) : null}
            </div>
          ) : null}
          {offersCompaction ? (
            <div className="-mx-2 mt-0.5 border-t border-border/60 px-2 pt-2">
              <div className="flex items-start gap-2">
                <Minimize2Icon
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 size-3.5 shrink-0",
                    compactsNext ? "text-foreground" : "text-muted-foreground",
                  )}
                />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-foreground">
                    {compactsNext
                      ? gt`Compacts ${{ tokens: compactTokens }} before your next message`
                      : gt`Keeps all ${{ tokens: compactTokens }} on your next message`}
                  </span>
                  <span className="text-muted-foreground">
                    {compactsNext ? gt`Click to keep full history` : gt`Click to compact first`}
                  </span>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
