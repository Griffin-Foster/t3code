import {
  GripVerticalIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  MinusIcon,
  PanelRightIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import "./maximizedChat.css";

import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  type FloatingChatRect,
  type FloatingChatState,
  type MaximizedChatMode,
  type FloatingChatAnchor,
  FLOATING_CHAT_MARGIN,
  anchoredFloatingRect,
  clampFloatingRect,
  clampSidebarWidth,
  defaultFloatingSize,
  nearestFloatingAnchor,
  useMaximizedChatStore,
} from "./maximizedChatStore";

/*
 * g3code: keeps the chat usable while the right panel (browser, diff, files...) is maximized,
 * modeled on the Codex app: docked on the right of the panel, or "full screen" with the chat as
 * a floating card. Kept in its own files so upstream updates to ChatView rarely conflict.
 */

// The card rests on the bottom edge, so it resizes from the top and sides only.
type ResizeEdge = "n" | "e" | "w" | "ne" | "nw";

const FLOATING_RESIZE_EDGES: ReadonlyArray<{
  edge: ResizeEdge;
  cursor: string;
  className: string;
}> = [
  { edge: "n", cursor: "ns-resize", className: "top-0 right-3 left-3 h-1.5" },
  { edge: "e", cursor: "ew-resize", className: "top-3 right-0 bottom-3 w-1.5" },
  { edge: "w", cursor: "ew-resize", className: "top-3 bottom-3 left-0 w-1.5" },
  { edge: "nw", cursor: "nwse-resize", className: "top-0 left-0 size-3" },
  { edge: "ne", cursor: "nesw-resize", className: "top-0 right-0 size-3" },
];

const BUBBLE_SIZE = 40;
const CARD_CLOSE_MS = 240;
const CARD_OPEN_MS = 460;
// Every card motion uses the same damped spring (--g3-spring in maximizedChat.css), like the
// ChatGPT app: the snap to an anchor, open/minimize, and growing out of / into the bubble.
const CARD_TRANSITION =
  "left 520ms var(--g3-spring), bottom 520ms var(--g3-spring), width 420ms var(--g3-spring), height 420ms var(--g3-spring)";
// Holding ⌘ this long reveals the tabs' ⌘ number badges; quick shortcuts don't flash them.
const CMD_HINT_DELAY_MS = 300;
const ANCHOR_ORIGIN: Record<FloatingChatAnchor, string> = {
  "bottom-left": "bottom left",
  "bottom-center": "bottom center",
  "bottom-right": "bottom right",
};

/** Header clicks on these start their own action instead of dragging the floating chat. */
const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, [role='button'], [role='combobox'], [role='menuitem'], [contenteditable='true']";

/** A pointer that moves less than this is a click, not a drag. */
const CLICK_SLOP_PX = 3;

// The window's top-right controls float over the docked chat's header; keep its content clear of them.
const SIDEBAR_HEADER_CLASSES =
  "[&_[data-chat-header]]:pl-4! [&_[data-chat-header]]:pr-44! [&_[data-chat-header]_[data-workspace-titlebar-controls]]:right-44!";
// Room for the card's minimize button (left) and drag handle (right) inside the chat header.
const FLOATING_HEADER_CLASSES = "[&_[data-chat-header]]:pl-12! [&_[data-chat-header]]:pr-12!";

function useElementSize(element: HTMLElement | null) {
  const [size, setSize] = useState({ width: 0, height: 0, topbarHeight: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the layout element's size, observed while mounted
  useEffect(() => {
    if (!element) return;
    return observeResize(element, (entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      const topbar = getComputedStyle(element).getPropertyValue("--workspace-topbar-height");
      setSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
        topbarHeight: Number.parseFloat(topbar) || 0,
      });
    });
  }, [element]);
  return size;
}

/**
 * Tracks one pointer drag. While it runs, a transparent full-window shield sits on top so
 * the browser panel's webview can't swallow the pointer events.
 */
function usePointerDrag() {
  const [cursor, setCursor] = useState<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes window drag listeners if unmounted mid-drag
  useEffect(() => () => cleanup.current?.(), []);

  const start = (
    event: ReactPointerEvent,
    dragCursor: string,
    onMove: (dx: number, dy: number) => void,
    onEnd: (moved: boolean) => void,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    let moved = false;
    const move = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < CLICK_SLOP_PX) return;
      moved = true;
      onMove(dx, dy);
    };
    const end = () => {
      cleanup.current?.();
      onEnd(moved);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    cleanup.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      cleanup.current = null;
      setCursor(null);
    };
    setCursor(dragCursor);
  };

  const shield =
    cursor === null ? null : (
      <div
        aria-hidden
        data-maximized-chat-chrome
        className="fixed inset-0 z-[1000] [-webkit-app-region:no-drag]"
        style={{ cursor }}
      />
    );
  return { start, shield };
}

function resizeRect(rect: FloatingChatRect, edge: ResizeEdge, dx: number, dy: number) {
  let { x, y, width, height } = rect;
  if (edge.includes("e")) width += dx;
  if (edge.includes("w")) {
    x += dx;
    width -= dx;
  }
  if (edge.includes("n")) {
    y += dy;
    height -= dy;
  }
  return { x, y, width, height };
}

interface ChatColumnLayout {
  /** Null when the panel isn't maximized and the chat column uses its normal layout. */
  readonly mode: MaximizedChatMode | "chat-tab" | null;
  readonly className: string;
  readonly style: CSSProperties | undefined;
  /** True while the layout is still being measured and the chat has no room yet. */
  readonly away: boolean;
  /** Starts dragging the floating chat from an empty spot in its header. */
  readonly onPointerDown: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
  /** Resize handles, card controls and drag shield, rendered inside the chat column. */
  readonly chrome: ReactNode;
  /** Rendered beside the chat column: the closed floating chat's bubble. */
  readonly overlay?: ReactNode;
}

export interface MaximizedChatLayout extends ChatColumnLayout {
  /** g3code's Codex-style tabbed workspace is on: the panel stays maximized with a Chat tab. */
  readonly tabbed: boolean;
  /** The "Chat" tab for the start of the right panel's tab bar. */
  readonly chatTab: ReactNode;
  /** The chat side panel toggle, for the window's top-right controls. */
  readonly viewControl: ReactNode;
  /** Classes for the workspace layout root. */
  readonly rootClassName: string | undefined;
}

// The Chat tab's header sits in the tab bar row, right-aligned before the window controls.
const CHAT_TAB_HEADER_CLASSES =
  "[&>[data-chat-header]]:absolute! [&>[data-chat-header]]:-top-[var(--workspace-topbar-height)] [&>[data-chat-header]]:right-20 [&>[data-chat-header]]:max-w-1/2 [&>[data-chat-header]]:bg-transparent! [&>[data-chat-header]]:pl-3! [&>[data-chat-header]]:pr-11!";

// While the Chat tab is selected, no panel tab should look selected.
const CHAT_TAB_ROOT_CLASSES =
  "[&_[data-right-panel-tab-list]_[data-active-tab=true]]:bg-transparent! [&_[data-right-panel-tab-list]_[data-active-tab=true]]:text-muted-foreground!";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function hasOnlyMod(event: KeyboardEvent): boolean {
  const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && !event.altKey && !event.shiftKey && !event.isComposing;
}

/** Cmd+T (Ctrl+T elsewhere), the Codex app's new tab. */
function isNewTabShortcut(event: KeyboardEvent): boolean {
  return hasOnlyMod(event) && event.code === "KeyT";
}

/** ⌘1–⌘9 (Ctrl elsewhere) with no other modifiers, as a 1-based tab number. */
function tabShortcutNumber(event: KeyboardEvent): number | null {
  if (!hasOnlyMod(event)) return null;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
  return digit ? Number(digit) : null;
}

export function useMaximizedChatLayout({
  tabbed,
  threadKey,
  panelOpen,
  maximized,
  container,
  chatTabAvailable,
  activeSurfaceId,
  surfaceIds,
  browserSurfaceIds,
  onEnterTabbedLayout,
  onMaximize,
  onNewTab,
  onActivateSurface,
}: {
  /** Use the Codex-style tabbed workspace for this thread. */
  readonly tabbed: boolean;
  readonly threadKey: string | null;
  readonly panelOpen: boolean;
  readonly maximized: boolean;
  readonly container: HTMLElement | null;
  /** Whether the inline right panel (and its tab bar) is showing. */
  readonly chatTabAvailable: boolean;
  readonly activeSurfaceId: string | null;
  readonly surfaceIds: readonly string[];
  /** The panel's browser tabs, in tab bar order. */
  readonly browserSurfaceIds: readonly string[];
  /** Opens and maximizes the thread's right panel, which holds the tab bar. */
  readonly onEnterTabbedLayout: () => void;
  readonly onMaximize: () => void;
  /** Opens a new tab (Cmd+T). */
  readonly onNewTab: () => void;
  readonly onActivateSurface: (surfaceId: string) => void;
}): MaximizedChatLayout {
  const gt = useGT();
  const mode = useMaximizedChatStore((state) => state.mode);
  const setMode = useMaximizedChatStore((state) => state.setMode);
  const storedSidebarWidth = useMaximizedChatStore((state) => state.sidebarWidth);
  const storedFloatingRect = useMaximizedChatStore((state) => state.floatingRect);
  const floatingAnchor = useMaximizedChatStore((state) => state.floatingAnchor);
  const floatingState = useMaximizedChatStore((state) => state.floatingState);
  // The card shrinking into its bubble, or growing back out of it.
  // "opened" keeps the finished grow-out animation applied, so the card's generic pop-in
  // (for tab switches) doesn't replay right after it.
  const [cardMotion, setCardMotion] = useState<"closing" | "opening" | "opened" | null>(null);
  const cardMotionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a pending close/open animation timer on unmount
  useEffect(() => () => clearTimeout(cardMotionTimer.current ?? undefined), []);
  const {
    width: containerWidth,
    height: containerHeight,
    topbarHeight,
  } = useElementSize(container);
  const drag = usePointerDrag();
  // Live geometry during a drag; committed to the store (and storage) when the drag ends.
  const [liveSidebarWidth, setLiveSidebarWidthState] = useState<number | null>(null);
  const [liveFloatingRect, setLiveFloatingRectState] = useState<FloatingChatRect | null>(null);
  const liveSidebarWidthRef = useRef<number | null>(null);
  const liveFloatingRectRef = useRef<FloatingChatRect | null>(null);
  const setLiveSidebarWidth = (width: number | null) => {
    liveSidebarWidthRef.current = width;
    setLiveSidebarWidthState(width);
  };
  const setLiveFloatingRect = (rect: FloatingChatRect | null) => {
    liveFloatingRectRef.current = rect;
    setLiveFloatingRectState(rect);
  };

  // A minimized floating card wraps its header and message box, so it tracks the box's height.
  const [composerHeight, setComposerHeight] = useState(0);
  const measureComposer = maximized && mode === "floating" && floatingState === "minimized";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the floating chat's message box height (a DOM size) while the card is minimized
  useEffect(() => {
    if (!container || !measureComposer) return;
    const form = container.querySelector<HTMLElement>(
      "[data-chat-column] [data-chat-composer-stack]",
    );
    if (!form) return;
    return observeResize(form, (entries) => {
      const entry = entries.at(-1);
      if (entry) setComposerHeight(entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height);
    });
  }, [container, measureComposer]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the thread's right panel open and maximized, since the tab bar lives in it; runs before paint so the untabbed layout never flashes
  useLayoutEffect(() => {
    if (tabbed && !(panelOpen && maximized)) onEnterTabbedLayout();
  }, [tabbed, panelOpen, maximized, onEnterTabbedLayout]);

  // The Chat tab fills the panel's content area with the chat, like the Codex app's chat tab.
  // Tabbed threads open on it, and return to it when their last tab closes. Selecting any panel
  // tab or a newly opened one leaves it.
  const [chatTabSelected, setChatTabSelected] = useState(tabbed);
  const [seen, setSeen] = useState({ threadKey, maximized, activeSurfaceId });
  if (
    seen.threadKey !== threadKey ||
    seen.maximized !== maximized ||
    seen.activeSurfaceId !== activeSurfaceId
  ) {
    setSeen({ threadKey, maximized, activeSurfaceId });
    if (seen.threadKey !== threadKey) setChatTabSelected(tabbed);
    else if (seen.activeSurfaceId !== activeSurfaceId) {
      setChatTabSelected(tabbed && activeSurfaceId === null);
    } else if (!maximized && !tabbed) setChatTabSelected(false);
  }
  if (!tabbed && chatTabSelected && !chatTabAvailable) setChatTabSelected(false);
  const chatTabActive =
    maximized &&
    chatTabAvailable &&
    (chatTabSelected || (tabbed && (activeSurfaceId === null || surfaceIds.length === 0)));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for clicks on the panel's own tabs, which live in upstream markup, while the Chat tab is selected
  useEffect(() => {
    if (!container || !chatTabActive) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest("[data-right-panel-tab-list] [data-active-tab]"))
        setChatTabSelected(false);
    };
    container.addEventListener("click", onClick, true);
    return () => container.removeEventListener("click", onClick, true);
  }, [container, chatTabActive]);

  // ⌘1 selects the Chat tab and ⌘2–⌘9 the panel tabs, like the Codex app. In tabbed threads
  // these take over T3's thread-jump shortcuts, so this listens on the window's capture phase,
  // ahead of the sidebar's handler.
  const onTabShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (isNewTabShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      onNewTab();
      return;
    }
    const number = tabShortcutNumber(event);
    if (number === null) return;
    // Swallow even numbers with no tab, so they never fall through to a thread jump.
    event.preventDefault();
    event.stopPropagation();
    if (number === 1) {
      setChatTabSelected(true);
      return;
    }
    const surfaceId = surfaceIds[number - 2];
    if (!surfaceId) return;
    onActivateSurface(surfaceId);
    setChatTabSelected(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keyboard listener for the tab shortcuts while a tabbed thread is mounted
  useEffect(() => {
    if (!tabbed) return;
    const onKeyDown = (event: KeyboardEvent) => onTabShortcut(event);
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [tabbed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors whether ⌘ is held onto <html> (window key listeners) so CSS can reveal the tabs' ⌘ number badges
  useEffect(() => {
    if (!tabbed) return;
    const root = document.documentElement;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const hide = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      delete root.dataset.g3CmdHeld;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const isMod = IS_MAC ? event.key === "Meta" : event.key === "Control";
      if (!isMod) {
        // Any other key while ⌘ is down is a shortcut, not a request for the hints.
        if (timer !== null) hide();
        return;
      }
      if (timer !== null || root.dataset.g3CmdHeld !== undefined) return;
      timer = setTimeout(() => {
        timer = null;
        root.dataset.g3CmdHeld = "";
      }, CMD_HINT_DELAY_MS);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (IS_MAC ? event.key === "Meta" : event.key === "Control") hide();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", hide);
    return () => {
      hide();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", hide);
    };
  }, [tabbed]);

  const chatTab = chatTabAvailable ? (
    <>
      <button
        type="button"
        data-chat-tab
        data-tabbed={tabbed || undefined}
        aria-pressed={chatTabActive}
        className={cn(
          "flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs [-webkit-app-region:no-drag]",
          chatTabActive
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
        onClick={() => {
          setChatTabSelected(true);
          if (!maximized) onMaximize();
        }}
      >
        <MessageSquareIcon className="size-3.5" />
        {gt("Chat")}
        {tabbed ? <kbd data-g3-tab-key>⌘1</kbd> : null}
      </button>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
    </>
  ) : null;

  const column = ((): ChatColumnLayout => {
    if (chatTabActive) {
      return {
        mode: "chat-tab",
        // Covers the panel's content below its tab bar; the panel stays mounted underneath.
        // The chat's title row moves up into the empty right side of the tab bar, so the Chat
        // tab has a single header row like the Codex app.
        className: cn(
          "absolute inset-x-0 top-[var(--workspace-topbar-height)] bottom-0 z-30 bg-background overflow-visible!",
          CHAT_TAB_HEADER_CLASSES,
        ),
        style: undefined,
        away: false,
        onPointerDown: undefined,
        chrome: null,
      };
    }
    if (!maximized) {
      return {
        mode: null,
        className: "flex-1",
        style: undefined,
        away: false,
        onPointerDown: undefined,
        chrome: null,
      };
    }
    if (containerWidth === 0) {
      return {
        mode,
        className: "w-0 flex-none",
        style: undefined,
        away: true,
        onPointerDown: undefined,
        chrome: null,
      };
    }

    if (mode === "sidebar") {
      const width = clampSidebarWidth(liveSidebarWidth ?? storedSidebarWidth, containerWidth);
      const startResize = (event: ReactPointerEvent) => {
        drag.start(
          event,
          "col-resize",
          // The handle is on the left edge, so dragging left widens the chat.
          (dx) => setLiveSidebarWidth(clampSidebarWidth(width - dx, containerWidth)),
          () => {
            const live = liveSidebarWidthRef.current;
            if (live !== null) useMaximizedChatStore.getState().setSidebarWidth(live);
            setLiveSidebarWidth(null);
          },
        );
      };
      return {
        mode,
        // `order-last` moves the chat to the right of the panel without remounting it.
        className: cn(
          "relative order-last flex-none border-l border-border",
          SIDEBAR_HEADER_CLASSES,
        ),
        style: { width },
        away: false,
        onPointerDown: undefined,
        chrome: (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={gt("Resize chat sidebar")}
              className="absolute top-0 bottom-0 -left-1 z-30 w-2 cursor-col-resize [-webkit-app-region:no-drag]"
              onPointerDown={startResize}
            />
            {drag.shield}
          </>
        ),
      };
    }

    // The card rests at one of three bottom anchors; while dragged it follows the pointer, and on
    // release it springs to the nearest anchor, like the ChatGPT app's floating chat.
    const restingRect = anchoredFloatingRect(
      storedFloatingRect ?? defaultFloatingSize(containerWidth, containerHeight),
      floatingAnchor,
      containerWidth,
      containerHeight,
      topbarHeight,
    );
    const rect = liveFloatingRect ?? restingRect;
    const setFloatingState = (next: FloatingChatState) =>
      useMaximizedChatStore.getState().setFloatingState(next);
    const settle = () => {
      const live = liveFloatingRectRef.current;
      if (live !== null) {
        const store = useMaximizedChatStore.getState();
        store.setFloatingRect(live);
        store.setFloatingAnchor(nearestFloatingAnchor(live, containerWidth));
      }
      setLiveFloatingRect(null);
    };
    const startMove = (event: ReactPointerEvent) => {
      drag.start(
        event,
        "grabbing",
        (dx, dy) =>
          setLiveFloatingRect(
            clampFloatingRect(
              { ...restingRect, x: restingRect.x + dx, y: restingRect.y + dy },
              containerWidth,
              containerHeight,
              topbarHeight,
            ),
          ),
        (moved) => {
          settle();
          // Like the ChatGPT app: a click on the header (not a drag) minimizes or reopens.
          if (!moved) setFloatingState(floatingState === "open" ? "minimized" : "open");
        },
      );
    };
    const startResize = (edge: ResizeEdge, cursor: string) => (event: ReactPointerEvent) => {
      drag.start(
        event,
        cursor,
        (dx, dy) =>
          setLiveFloatingRect(
            clampFloatingRect(
              resizeRect(restingRect, edge, dx, dy),
              containerWidth,
              containerHeight,
              topbarHeight,
            ),
          ),
        settle,
      );
    };
    const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
      const target = event.target as Element;
      if (!target.closest("[data-chat-header]") || target.closest(INTERACTIVE_SELECTOR)) return;
      startMove(event);
    };
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // The card shrinks into the bubble (and grows back out of it) at its anchor.
    const animateCard = (motion: "closing" | "opening", then?: () => void) => {
      clearTimeout(cardMotionTimer.current ?? undefined);
      if (reduceMotion) {
        then?.();
        return;
      }
      setCardMotion(motion);
      cardMotionTimer.current = setTimeout(
        () => {
          setCardMotion(motion === "opening" ? "opened" : null);
          then?.();
        },
        motion === "closing" ? CARD_CLOSE_MS : CARD_OPEN_MS,
      );
    };
    const close = () => animateCard("closing", () => setFloatingState("closed"));
    const open = () => {
      setFloatingState("open");
      animateCard("opening");
    };
    const bottom = containerHeight - (rect.y + rect.height);
    const origin = ANCHOR_ORIGIN[floatingAnchor];
    // The message box (plus the card's top and bottom border), right under the header.
    const minimizedHeight = `calc(var(--workspace-topbar-height) + ${composerHeight > 0 ? composerHeight + 2 : 168}px)`;

    if (floatingState === "closed") {
      const bubbleLeft =
        floatingAnchor === "bottom-left"
          ? restingRect.x
          : floatingAnchor === "bottom-center"
            ? restingRect.x + restingRect.width / 2 - BUBBLE_SIZE / 2
            : restingRect.x + restingRect.width - BUBBLE_SIZE;
      return {
        mode,
        // Hidden but mounted, so the draft and scroll position survive.
        className: "invisible pointer-events-none absolute",
        style: { left: rect.x, bottom, width: rect.width, height: rect.height },
        away: true,
        onPointerDown: undefined,
        chrome: null,
        overlay: (
          <button
            type="button"
            data-g3-chat-bubble
            aria-label={gt("Open chat")}
            onClick={open}
            className="absolute z-40 flex size-10 cursor-pointer items-center justify-center rounded-full text-foreground/85 transition-colors hover:text-foreground [-webkit-app-region:no-drag]"
            style={{ left: bubbleLeft, bottom: FLOATING_CHAT_MARGIN, transformOrigin: origin }}
          >
            <MessageCircleIcon className="size-4.5" strokeWidth={1.75} />
          </button>
        ),
      };
    }

    const minimized = floatingState === "minimized";
    const closeLabel = gt("Hide chat");
    return {
      mode,
      className: cn(
        // Surface, corners, edge and shadow come from maximizedChat.css.
        "absolute z-40 overflow-hidden",
        // The chat header is a window drag region in the desktop app; over the panel it must not be.
        "[-webkit-app-region:no-drag] [&_.drag-region]:[-webkit-app-region:no-drag]!",
        "[&_[data-chat-header]]:cursor-pointer",
        FLOATING_HEADER_CLASSES,
        // Minimized: only the header and message box show. Hidden, not unmounted, so the
        // scroll position stays.
        minimized && [
          "[&_[data-chat-canvas]>div:not(:has([data-chat-composer-form]))]:invisible",
          // A new thread's centered "What should we build" heading would push the box up.
          "[&_[data-chat-canvas]_h1]:hidden",
          "[&>div:not([data-maximized-chat-chrome]):not(:has([data-chat-canvas]))]:invisible",
        ],
      ),
      style: {
        left: rect.x,
        bottom,
        width: rect.width,
        height: minimized ? minimizedHeight : rect.height,
        transformOrigin: origin,
        // While dragged the card follows the pointer exactly; otherwise it springs to its anchor
        // and glides between open and minimized. (Reduced motion turns this off in the CSS.)
        transition: liveFloatingRect === null ? CARD_TRANSITION : "none",
        ...(cardMotion === null
          ? {}
          : {
              animation:
                cardMotion === "closing"
                  ? `g3-card-into-bubble ${CARD_CLOSE_MS}ms cubic-bezier(0.4, 0, 0.9, 0.6) forwards`
                  : `g3-card-out-of-bubble ${CARD_OPEN_MS}ms var(--g3-spring)`,
            }),
      },
      away: false,
      onPointerDown,
      chrome: (
        <>
          <div
            data-maximized-chat-chrome
            className="absolute top-0 left-2 z-40 flex h-[var(--workspace-topbar-height)] items-center"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button variant="ghost" size="icon-sm" aria-label={closeLabel} onClick={close}>
                    <MinusIcon className="size-4" />
                  </Button>
                }
              />
              <TooltipPopup side="bottom">{closeLabel}</TooltipPopup>
            </Tooltip>
          </div>
          <div
            role="presentation"
            data-maximized-chat-chrome
            aria-label={gt("Drag to move the chat")}
            className="absolute top-0 right-1 z-40 flex h-[var(--workspace-topbar-height)] w-8 cursor-grab items-center justify-center text-muted-foreground active:cursor-grabbing"
            onPointerDown={startMove}
          >
            <GripVerticalIcon className="size-4" />
          </div>
          {minimized
            ? null
            : FLOATING_RESIZE_EDGES.map(({ edge, cursor, className }) => (
                <div
                  key={edge}
                  aria-hidden
                  className={cn("absolute z-30", className)}
                  style={{ cursor }}
                  onPointerDown={startResize(edge, cursor)}
                />
              ))}
          {drag.shield}
        </>
      ),
    };
  })();

  return {
    ...column,
    tabbed,
    chatTab,
    viewControl: maximized ? (
      <ChatSidePanelToggle
        // On the Chat tab, the toggle brings up the browser with the chat docked beside it.
        onOpenBeside={
          chatTabActive
            ? () => {
                setMode("sidebar");
                const browserSurfaceId = browserSurfaceIds.at(-1);
                if (browserSurfaceId === undefined) {
                  onNewTab();
                  return;
                }
                onActivateSurface(browserSurfaceId);
                setChatTabSelected(false);
              }
            : undefined
        }
      />
    ) : null,
    rootClassName: chatTabActive ? CHAT_TAB_ROOT_CLASSES : undefined,
  };
}

/**
 * Docks the chat on the right of the panel (on) or floats it as a card (off), like the Codex
 * app's side panel toggle.
 */
const ChatSidePanelToggle = memo(function ChatSidePanelToggle({
  onOpenBeside,
}: {
  /** Set on the Chat tab, where the chat fills the panel: opens a browser tab beside it. */
  readonly onOpenBeside: (() => void) | undefined;
}) {
  const gt = useGT();
  const mode = useMaximizedChatStore((state) => state.mode);
  const setMode = useMaximizedChatStore((state) => state.setMode);
  const label = gt("Chat side panel");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={onOpenBeside === undefined && mode === "sidebar"}
            onPressedChange={(pressed) => {
              if (onOpenBeside) onOpenBeside();
              else setMode(pressed ? "sidebar" : "floating");
            }}
            aria-label={label}
            variant="ghost"
            size="sm"
          >
            <PanelRightIcon className="size-4" />
          </Toggle>
        }
      />
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
});
