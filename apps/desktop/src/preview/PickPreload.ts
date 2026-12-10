// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- This isolated Electron preload does not run inside an Effect runtime.
import { ipcRenderer } from "electron";
import { matchesKeybindingShortcut } from "@t3tools/shared/keybindingMatching";
import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewAnnotationVoiceConfig,
  DesktopPreviewAnnotationVoiceEvent,
  DesktopPreviewAnnotationVoiceState,
  PickedElementPayload,
  PickedElementStackFrame,
  PreviewAnnotationPayload,
  PreviewAnnotationPoint,
  PreviewAnnotationRect,
  PreviewAnnotationRegionTarget,
  PreviewAnnotationStrokeTarget,
  PreviewAnnotationStyleChange,
  PreviewAnnotationSubmission,
  PreviewAnnotationMarker,
} from "@t3tools/contracts";

import { createAnnotationIdSource } from "./AnnotationIds.ts";
import { resolveAnnotationSubmission } from "./AnnotationKeyboard.ts";
import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  strokeBounds,
  type StrokeGeometry,
} from "./AnnotationStroke.ts";
import { previewAnnotationStyles } from "./AnnotationStyles.generated.ts";
import { pageWorld } from "./PageWorldBridge.ts";
import { pickElementAtPoint } from "./PickTarget.ts";
import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";
import { installRecordingCursor } from "./RecordingCursor.ts";
import { createSvg } from "./SvgIcon.ts";
import { DEFAULT_RECORDING_INPUT_OPTIONS } from "./RecordingInput.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_MARKER_ACTION_CHANNEL,
  ANNOTATION_MARKERS_CHANNEL,
  ANNOTATION_SEND_ENABLED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  HUMAN_INPUT_CHANNEL,
  POINTER_DOWN_HOST_CHANNEL,
  PAGE_UNHANDLED_SHORTCUT_CHANNEL,
  RECORDING_CURSOR_CHANNEL,
  RECORDING_POINTER_CHANNEL,
  RECORDING_KEY_CHANNEL,
  RECORDING_INPUT_CHANNEL,
  RECORDING_CONTROLLER_CHANNEL,
  START_PICK_CHANNEL,
  THUMB_PRESS_CHANNEL,
} from "./GuestProtocol.ts";
const OVERLAY_ATTRIBUTE = "data-t3code-annotation-ui";
const INPUT_LAYER_ATTRIBUTE = "data-t3code-annotation-input";
const Z_INDEX_OVERLAY = 2147483646;
const PRIMARY = "var(--t3-primary)";
const PRIMARY_FILL = "color-mix(in srgb, var(--t3-primary) 10%, transparent)";
const MAX_MARQUEE_ELEMENTS = 20;
const ELEMENT_CONTEXT_TIMEOUT_MS = 5_000;
const CONTENT_LAYER_Z_INDEX = 1;
const CHROME_LAYER_Z_INDEX = 10;
// Page dialogs (Radix, react-remove-scroll) dismiss, refocus or block scrolling on document events
// that shadow retargeting attributes to the overlay host.
const PAGE_ISOLATED_EVENTS = [
  "pointerdown",
  "focusin",
  "focusout",
  "wheel",
  "touchstart",
  "touchmove",
] as const;

let recordingCursor: ReturnType<typeof installRecordingCursor> | null = null;
ipcRenderer.on(
  RECORDING_CURSOR_CHANNEL,
  (_event, active: unknown, inputOptions: unknown, controller: unknown) => {
    if (active === true) {
      const options =
        typeof inputOptions === "object" && inputOptions !== null
          ? {
              showKeyPresses:
                "showKeyPresses" in inputOptions && inputOptions.showKeyPresses === true,
              showMousePresses:
                "showMousePresses" in inputOptions && inputOptions.showMousePresses === true,
            }
          : DEFAULT_RECORDING_INPUT_OPTIONS;
      recordingCursor ??= installRecordingCursor(document, window, options, (input) =>
        ipcRenderer.send(RECORDING_INPUT_CHANNEL, input),
      );
      recordingCursor.setTheme(annotationTheme);
      if (controller === "agent" || controller === "human" || controller === "none")
        recordingCursor.setController(controller);
    } else {
      recordingCursor?.dispose();
      recordingCursor = null;
    }
  },
);
ipcRenderer.on(RECORDING_CONTROLLER_CHANNEL, (_event, controller: unknown, point: unknown) => {
  const humanPoint =
    typeof point === "object" &&
    point !== null &&
    "x" in point &&
    typeof point.x === "number" &&
    Number.isFinite(point.x) &&
    "y" in point &&
    typeof point.y === "number" &&
    Number.isFinite(point.y)
      ? { x: point.x, y: point.y }
      : undefined;
  if (controller === "agent" || controller === "human" || controller === "none")
    recordingCursor?.setController(controller, humanPoint);
});
ipcRenderer.on(RECORDING_KEY_CHANNEL, (_event, input: unknown) => {
  if (
    typeof input !== "object" ||
    input === null ||
    !("key" in input) ||
    typeof input.key !== "string"
  )
    return;
  recordingCursor?.keyPress({
    key: input.key,
    metaKey: "metaKey" in input && input.metaKey === true,
    ctrlKey: "ctrlKey" in input && input.ctrlKey === true,
    altKey: "altKey" in input && input.altKey === true,
    shiftKey: "shiftKey" in input && input.shiftKey === true,
  });
});
ipcRenderer.on(RECORDING_POINTER_CHANNEL, (_event, point: unknown) => {
  if (
    typeof point === "object" &&
    point !== null &&
    "x" in point &&
    typeof point.x === "number" &&
    Number.isFinite(point.x) &&
    "y" in point &&
    typeof point.y === "number" &&
    Number.isFinite(point.y)
  )
    recordingCursor?.move(
      { x: point.x, y: point.y },
      "phase" in point && point.phase === "click" ? "click" : "move",
    );
});

type AnnotationTool = "select" | "marquee" | "draw" | "erase";

interface SelectedElement {
  id: string;
  element: Element;
  outline: HTMLDivElement;
  label: HTMLDivElement;
  // Inline style before the first edit; null until something is edited.
  baselineCssText: string | null;
  editedProperties: Set<string>;
  // Last rect measured while connected; a detached node reports 0x0.
  rect: PreviewAnnotationRect;
}

interface AnnotationSession {
  teardown: (notifyMain: boolean) => void;
  applyTheme: (theme: DesktopPreviewAnnotationTheme) => void;
  setSendEnabled: (enabled: boolean) => void;
  handleOverlayKey: (event: KeyboardEvent) => void;
}

let activeSession: AnnotationSession | null = null;
let annotationTheme: DesktopPreviewAnnotationTheme | null = null;

const applyAnnotationTheme = (
  host: HTMLElement,
  theme: DesktopPreviewAnnotationTheme | null,
): void => {
  if (!theme) return;
  host.style.colorScheme = theme.colorScheme;
  const variables = {
    "--t3-radius": theme.radius,
    "--t3-background": theme.background,
    "--t3-foreground": theme.foreground,
    "--t3-popover": theme.popover,
    "--t3-popover-foreground": theme.popoverForeground,
    "--t3-primary": theme.primary,
    "--t3-primary-foreground": theme.primaryForeground,
    "--t3-muted": theme.muted,
    "--t3-muted-foreground": theme.mutedForeground,
    "--t3-accent": theme.accent,
    "--t3-accent-foreground": theme.accentForeground,
    "--t3-border": theme.border,
    "--t3-input": theme.input,
    "--t3-ring": theme.ring,
    "--t3-font-sans": theme.fontSans,
    "--t3-font-mono": theme.fontMono,
  };
  for (const [name, value] of Object.entries(variables)) {
    host.style.setProperty(name, value);
  }
};

/**
 * g3code: the comment box, edit box and hover card are dark on every page, like the Codex app's,
 * so they re-point the theme variables their classes use.
 */
const CODEX_DARK_VARIABLES: Record<string, string> = {
  "--t3-background": "#212121",
  "--t3-foreground": "#f4f4f4",
  "--t3-popover": "#2a2a2a",
  "--t3-popover-foreground": "#f4f4f4",
  "--t3-muted": "rgb(255 255 255 / 0.08)",
  "--t3-muted-foreground": "rgb(255 255 255 / 0.55)",
  "--t3-accent": "rgb(255 255 255 / 0.1)",
  "--t3-accent-foreground": "#ffffff",
  "--t3-border": "rgb(255 255 255 / 0.1)",
  "--t3-input": "rgb(255 255 255 / 0.14)",
};
const applyCodexDark = (element: HTMLElement): void => {
  element.style.colorScheme = "dark";
  for (const [name, value] of Object.entries(CODEX_DARK_VARIABLES)) {
    element.style.setProperty(name, value);
  }
};

const ICON_SLIDERS = (): SVGElement =>
  createSvg(document, [
    "svg",
    { viewBox: "0 0 20 20", width: "18", height: "18", "aria-hidden": "true" },
    [
      [
        "path",
        {
          d: "M3.5 6.5h7M14.5 6.5h2M3.5 13.5h2M9.5 13.5h7",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.6",
          "stroke-linecap": "round",
        },
      ],
      [
        "circle",
        {
          cx: "12.5",
          cy: "6.5",
          r: "2",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.6",
        },
      ],
      [
        "circle",
        {
          cx: "7.5",
          cy: "13.5",
          r: "2",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.6",
        },
      ],
    ],
  ]);
const ICON_ARROW_UP = (): SVGElement =>
  createSvg(document, [
    "svg",
    { viewBox: "0 0 20 20", width: "18", height: "18", "aria-hidden": "true" },
    [
      [
        "path",
        {
          d: "M10 15.5v-11M5 9.5l5-5 5 5",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.8",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        },
      ],
    ],
  ]);
const ICON_SPINNER = (): SVGElement =>
  createSvg(document, [
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "16",
      height: "16",
      "aria-hidden": "true",
      class: "animate-spin",
    },
    [
      [
        "path",
        {
          d: "M12 3a9 9 0 1 0 9 9",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
        },
      ],
    ],
  ]);
const ICON_TRASH = (): SVGElement =>
  createSvg(document, [
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "18",
      height: "18",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      [
        "path",
        { d: "M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" },
      ],
    ],
  ]);

const reportHumanPointerInput = (event: PointerEvent): void => {
  if (!event.isTrusted) return;
  // The guest does not always take focus on a click, so the host's webview
  // `focus` event can't be relied on to dismiss open menus and popovers.
  ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "pointer",
    x: event.clientX,
    y: event.clientY,
    button: event.button,
  });
};

const reportHumanKeyInput = (event: KeyboardEvent): void => {
  if (!event.isTrusted) return;
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "key",
    key: event.key,
    code: event.code,
  });
};

window.addEventListener("pointerdown", reportHumanPointerInput, true);
window.addEventListener("keydown", reportHumanKeyInput, true);

// Capture runs before a page can stop the event; the task delay lets every page
// listener call preventDefault before the host is told the key went unhandled.
const reportUnhandledShortcut = (event: KeyboardEvent): void => {
  if (!event.isTrusted || event.repeat || event.isComposing) return;
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/u.test(event.key)) return;
  setTimeout(() => {
    if (event.defaultPrevented) return;
    ipcRenderer.send(PAGE_UNHANDLED_SHORTCUT_CHANNEL, {
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
    });
  }, 0);
};

window.addEventListener("keydown", reportUnhandledShortcut, true);

// Registered before page scripts so their capture listeners never see keys typed into the
// overlay; the closed shadow root retargets those to the host, hiding that they edit text.
const isolateOverlayKey = (event: KeyboardEvent): void => {
  if (!activeSession || !(event.target instanceof Element) || !isAnnotationNode(event.target))
    return;
  activeSession.handleOverlayKey(event);
  event.stopImmediatePropagation();
};

for (const type of ["keydown", "keypress", "keyup"] as const)
  window.addEventListener(type, isolateOverlayKey, true);

let replayedThumbPress: { readonly x: number; readonly y: number } | null = null;
ipcRenderer.on(
  THUMB_PRESS_CHANNEL,
  (_event, phase: unknown, x: unknown, y: unknown, button: unknown) => {
    if (phase !== "down" && phase !== "up") return;
    if (typeof x !== "number" || typeof y !== "number" || typeof button !== "number") return;
    // Main reports presses inside a frame in that frame's coordinates.
    const inFrame = document.querySelector("iframe:hover, frame:hover, object:hover, embed:hover");
    if (phase === "up") {
      const pressed = replayedThumbPress;
      replayedThumbPress = null;
      // A replayed press is always released, at its own point if the release lands in a frame.
      if (pressed) recordingCursor?.press(inFrame ? pressed : { x, y }, "up");
      return;
    }
    if (inFrame) return;
    replayedThumbPress = { x, y };
    ipcRenderer.sendToHost(POINTER_DOWN_HOST_CHANNEL);
    ipcRenderer.send(HUMAN_INPUT_CHANNEL, { kind: "pointer", x, y, button });
    recordingCursor?.press({ x, y }, "down");
  },
);

const nextId = createAnnotationIdSource();

const rectFromDomRect = (rect: DOMRect): PreviewAnnotationRect => ({
  x: rect.left,
  y: rect.top,
  width: rect.width,
  height: rect.height,
});

const normalizeRect = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): PreviewAnnotationRect => ({
  x: Math.min(startX, endX),
  y: Math.min(startY, endY),
  width: Math.abs(endX - startX),
  height: Math.abs(endY - startY),
});

const isUsableRect = (rect: PreviewAnnotationRect): boolean => rect.width >= 3 && rect.height >= 3;

function unionRects(
  rects: ReadonlyArray<PreviewAnnotationRect>,
  padding = 20,
): PreviewAnnotationRect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  // Main clips to the captured viewport; clipping here would lose offscreen bounds.
  return {
    x: left - padding,
    y: top - padding,
    width: right - left + padding * 2,
    height: bottom - top + padding * 2,
  };
}

function isAnnotationNode(element: Element): boolean {
  return element instanceof Element && element.closest(`[${OVERLAY_ATTRIBUTE}]`) !== null;
}

function pickFromPoint(clientX: number, clientY: number): Element | null {
  return pickElementAtPoint(
    document,
    clientX,
    clientY,
    (element) =>
      isAnnotationNode(element) ||
      element.hasAttribute(INPUT_LAYER_ATTRIBUTE) ||
      element === document.documentElement ||
      element === document.body,
  );
}

function describeRawElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id ? `#${element.id}` : "";
  const classes =
    element instanceof HTMLElement && typeof element.className === "string"
      ? element.className
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((name) => `.${name}`)
          .join("")
      : "";
  return `${tag}${id}${classes}`;
}

function createBox(color: string, fill: string): HTMLDivElement {
  const node = document.createElement("div");
  node.setAttribute(OVERLAY_ATTRIBUTE, "");
  node.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    `border:2px solid ${color}`,
    `background:${fill}`,
    "border-radius:3px",
    "box-sizing:border-box",
    "display:none",
    `z-index:${CONTENT_LAYER_Z_INDEX}`,
  ].join(";");
  return node;
}

function positionBox(node: HTMLElement, rect: PreviewAnnotationRect): void {
  if (rect.width <= 0 || rect.height <= 0) {
    node.style.display = "none";
    return;
  }
  node.style.display = "block";
  node.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
  node.style.width = `${rect.width}px`;
  node.style.height = `${rect.height}px`;
}

function visibleElementRect(element: Element): PreviewAnnotationRect {
  const rect = element.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(document.documentElement.clientWidth, rect.right);
  let bottom = Math.min(document.documentElement.clientHeight, rect.bottom);
  if (getComputedStyle(element).position !== "fixed") {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor === document.body || ancestor === document.documentElement) break;
      const style = getComputedStyle(ancestor);
      const bounds = ancestor.getBoundingClientRect();
      const clipLeft = bounds.left + ancestor.clientLeft;
      const clipTop = bounds.top + ancestor.clientTop;
      if (style.overflowX !== "visible") {
        left = Math.max(left, clipLeft);
        right = Math.min(right, clipLeft + ancestor.clientWidth);
      }
      if (style.overflowY !== "visible") {
        top = Math.max(top, clipTop);
        bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
      }
    }
  }
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function createLabel(): HTMLDivElement {
  const label = document.createElement("div");
  label.setAttribute(OVERLAY_ATTRIBUTE, "");
  label.className =
    "fixed z-1 max-w-70 overflow-hidden rounded-md bg-primary px-2 py-1 font-sans text-xs font-semibold text-primary-foreground shadow-md";
  label.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    "white-space:nowrap",
    "text-overflow:ellipsis",
    `z-index:${CONTENT_LAYER_Z_INDEX}`,
  ].join(";");
  return label;
}

function updateSelectedVisual(target: SelectedElement): void {
  if (!target.element.isConnected) {
    target.outline.style.display = "none";
    target.label.style.display = "none";
    return;
  }
  target.rect = rectFromDomRect(target.element.getBoundingClientRect());
  const rect = visibleElementRect(target.element);
  positionBox(target.outline, rect);
  if (rect.width === 0 || rect.height === 0) {
    target.label.style.display = "none";
    return;
  }
  target.label.textContent = describeRawElement(target.element);
  target.label.style.display = "block";
  target.label.style.transform = `translate(${Math.max(4, rect.x)}px, ${Math.max(4, rect.y - 22)}px)`;
}

// Everything the page's world returns is page-controlled, so each field is checked, not trusted.
const pageField = (source: unknown, key: string): unknown =>
  typeof source === "object" && source !== null ? Reflect.get(source, key) : undefined;
const pageString = (source: unknown, key: string): string | null => {
  const value = pageField(source, key);
  return typeof value === "string" ? value : null;
};
// Script URLs, computed `url(...)` values and markup can hold an opened file's asset address.
const pageText = (source: unknown, key: string): string | null => {
  const value = pageString(source, key);
  return value === null ? null : withoutPreviewAssetToken(value, location.origin);
};
const pageNumber = (source: unknown, key: string): number | null => {
  const value = pageField(source, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const toStackFrame = (frame: unknown): PickedElementStackFrame => ({
  functionName: pageString(frame, "functionName"),
  fileName: pageText(frame, "fileName"),
  lineNumber: pageNumber(frame, "lineNumber"),
  columnNumber: pageNumber(frame, "columnNumber"),
});

/** React-internals lookups can remain pending forever; bound them so submit cannot stall the overlay. */
function withCaptureTimeout<A>(promise: Promise<A>, millis: number): Promise<A | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), millis);
    }),
  ]).finally(() => clearTimeout(timer));
}

const HTML_PREVIEW_MAX_CHARS = 500;

/** Preserve the tag, HTML, and crop rect when React context lookup fails or stalls. */
async function captureElement(element: Element): Promise<PickedElementPayload> {
  const base = {
    pageUrl: withoutPreviewAssetToken(location.href, location.origin),
    pageTitle: document.title?.trim() || null,
    tagName: element.tagName.toLowerCase(),
    pickedAt: new Date().toISOString(),
  };
  try {
    const context: unknown = await withCaptureTimeout(
      Promise.resolve(pageWorld.elementContext(element)),
      ELEMENT_CONTEXT_TIMEOUT_MS,
    );
    if (typeof context === "object" && context !== null) {
      const frames = pageField(context, "stack");
      const stack = Array.isArray(frames) ? frames.map(toStackFrame) : [];
      return {
        ...base,
        selector: pageText(context, "selector"),
        htmlPreview: pageText(context, "htmlPreview") ?? "",
        componentName: pageString(context, "componentName"),
        source: stack[0] ?? null,
        stack,
        styles: pageText(context, "styles") ?? "",
      };
    }
  } catch {}
  const html = withoutPreviewAssetToken(element.outerHTML, location.origin);
  const before = html.charCodeAt(HTML_PREVIEW_MAX_CHARS - 1);
  const after = html.charCodeAt(HTML_PREVIEW_MAX_CHARS);
  const splitPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return {
    ...base,
    selector: null,
    htmlPreview: html.slice(0, splitPair ? HTML_PREVIEW_MAX_CHARS - 1 : HTML_PREVIEW_MAX_CHARS),
    componentName: null,
    source: null,
    stack: [],
    styles: "",
  };
}

function createButton(label: string, title: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.className =
    "inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-transparent px-2 font-sans text-xs font-medium text-foreground outline-none hover:bg-accent disabled:pointer-events-none disabled:opacity-60";
  return button;
}

function styleControl(input: HTMLInputElement | HTMLSelectElement): void {
  input.setAttribute("aria-label", input.getAttribute("aria-label") ?? "Style value");
  input.className =
    "h-7 min-w-0 w-full appearance-none rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground shadow-xs outline-none";
}

function createUnitControl(input: HTMLInputElement): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.cssText = "position:relative;min-width:0";
  const unit = document.createElement("span");
  unit.textContent = input.dataset.unit ?? "";
  unit.className =
    "pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 font-mono text-xs text-muted-foreground";
  wrapper.append(input, unit);
  return wrapper;
}

function createField(
  labelText: string,
  input: HTMLInputElement | HTMLSelectElement,
): HTMLLabelElement {
  const label = document.createElement("label");
  label.className =
    "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground";
  const text = document.createElement("span");
  text.textContent = labelText;
  styleControl(input);
  label.append(
    text,
    input instanceof HTMLInputElement && input.dataset.unit ? createUnitControl(input) : input,
  );
  return label;
}

function createStyleSection(): HTMLElement {
  const section = document.createElement("section");
  section.className = "grid gap-1 border-t border-border py-2";
  return section;
}

function createUnitInput(unit: string, placeholder = "0"): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.placeholder = placeholder;
  input.style.paddingRight = "30px";
  input.dataset.unit = unit;
  return input;
}

/** A numbered speech-bubble marker (rounded, its point at the bottom-left), like ChatGPT's. */
function createMarkerBubble(label: string): HTMLDivElement {
  const bubble = document.createElement("div");
  bubble.setAttribute(OVERLAY_ATTRIBUTE, "");
  bubble.textContent = label;
  bubble.style.cssText = [
    "position:absolute",
    "left:0",
    "top:0",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "min-width:24px",
    "height:24px",
    "padding:0 6px",
    "box-sizing:border-box",
    "border-radius:12px 12px 12px 3px",
    "background:#2f7ef6",
    "color:#fff",
    "font:600 12px/1 -apple-system,BlinkMacSystemFont,system-ui,sans-serif",
    "box-shadow:0 0 0 1.5px rgb(255 255 255 / 0.85),0 2px 6px rgb(0 0 0 / 0.35)",
    "will-change:transform",
    "pointer-events:auto",
  ].join(";");
  return bubble;
}

/** Puts a marker bubble's point (its bottom-left corner) on `point`, kept inside the viewport. */
function placeMarkerBubble(bubble: HTMLElement, point: PreviewAnnotationPoint): void {
  const x = Math.min(Math.max(point.x, 2), window.innerWidth - 28);
  const y = Math.min(Math.max(point.y - 24, 2), window.innerHeight - 26);
  bubble.style.transform = `translate(${x}px, ${y}px)`;
}

/**
 * g3code: numbered speech-bubble markers on earlier annotations, like the ChatGPT app's. Each
 * bubble's point sits where the annotation was clicked (an offset from its element, re-found by
 * selector), so markers follow scrolls and resizes.
 */
function createAnnotationMarkers(
  initialMarkers: ReadonlyArray<PreviewAnnotationMarker>,
  onSelect: (marker: PreviewAnnotationMarker, bubble: HTMLElement) => void,
) {
  const element = document.createElement("div");
  element.setAttribute(OVERLAY_ATTRIBUTE, "");
  element.style.cssText = "position:fixed;inset:0;pointer-events:none;overflow:hidden";
  const samePage = (url: string): boolean => {
    try {
      const a = new URL(url);
      const b = new URL(window.location.href);
      return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
    } catch {
      return false;
    }
  };
  // Hovering a marker shows its comment in a dark pill beside it, like the Codex app.
  const card = document.createElement("div");
  card.setAttribute(OVERLAY_ATTRIBUTE, "");
  card.style.cssText = [
    "position:absolute",
    "left:0",
    "top:0",
    "display:none",
    "max-width:min(300px,calc(100vw - 16px))",
    "padding:9px 16px",
    "box-sizing:border-box",
    "border-radius:20px",
    "background:#2a2a2a",
    "color:#f4f4f4",
    "font:500 14px/1.4 -apple-system,BlinkMacSystemFont,system-ui,sans-serif",
    "box-shadow:0 6px 20px rgb(0 0 0 / 0.28)",
    "white-space:pre-wrap",
    "overflow-wrap:anywhere",
    "pointer-events:none",
  ].join(";");
  let cardSuppressed = false;
  const hideCard = (): void => {
    card.style.display = "none";
  };
  const showCard = (bubble: HTMLElement, comment: string): void => {
    if (cardSuppressed) return;
    card.textContent = comment.trim() || "No comment";
    card.style.display = "block";
    const box = bubble.getBoundingClientRect();
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const x = Math.min(Math.max(box.right + 4, 8), window.innerWidth - width - 8);
    const y = Math.min(Math.max(box.bottom - height / 2, 8), window.innerHeight - height - 8);
    card.style.transform = `translate(${x}px, ${y}px)`;
  };
  let items: { marker: PreviewAnnotationMarker; bubble: HTMLDivElement }[] = [];
  const build = (markers: ReadonlyArray<PreviewAnnotationMarker>): void => {
    for (const { bubble } of items) bubble.remove();
    hideCard();
    items = markers
      .filter((marker) => samePage(marker.pageUrl))
      .map((marker) => {
        const bubble = createMarkerBubble(marker.label);
        bubble.style.cursor = "pointer";
        bubble.title = "";
        bubble.addEventListener("pointerenter", () => showCard(bubble, marker.comment ?? ""));
        bubble.addEventListener("pointerleave", hideCard);
        bubble.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || !event.isTrusted) return;
          event.preventDefault();
          event.stopPropagation();
          hideCard();
          onSelect(marker, bubble);
        });
        element.insertBefore(bubble, card);
        return { marker, bubble };
      });
    position();
  };
  element.appendChild(card);
  const position = (): void => {
    for (const { marker, bubble } of items) {
      let rect = marker.rect;
      if (marker.selector) {
        try {
          const target = document.querySelector(marker.selector);
          if (target) {
            const box = target.getBoundingClientRect();
            rect = { x: box.x, y: box.y, width: box.width, height: box.height };
          }
        } catch {
          // An invalid selector falls back to the rect captured with the annotation.
        }
      }
      placeMarkerBubble(
        bubble,
        marker.offset
          ? { x: rect.x + marker.offset.x, y: rect.y + marker.offset.y }
          : { x: rect.x + 3, y: rect.y + 2 },
      );
    }
  };
  build(initialMarkers);
  return {
    element,
    position,
    update: build,
    count: () => items.length,
    /** Hides the hover card while an edit box is open. */
    suppressCard: (suppressed: boolean) => {
      cardSuppressed = suppressed;
      if (suppressed) hideCard();
    },
  };
}

function startAnnotation(
  sendEnabled: boolean,
  voice: DesktopPreviewAnnotationVoiceConfig | undefined,
  markers: ReadonlyArray<PreviewAnnotationMarker> = [],
): void {
  activeSession?.teardown(false);
  let finished = false;
  const host = document.createElement("div");
  host.setAttribute(OVERLAY_ATTRIBUTE, "");
  host.setAttribute("dir", "ltr");
  host.popover = "manual";
  // Resets the UA popover box (fit-content size, auto margin, border, padding, Canvas background).
  host.style.cssText = `position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:visible;background:transparent;color:inherit;z-index:${Z_INDEX_OVERLAY};pointer-events:none`;
  applyAnnotationTheme(host, annotationTheme);
  const shadowRoot = host.attachShadow({ mode: "closed" });
  // Constructed sheets are exempt from the page's CSP style-src; <style> elements are not.
  const themeSheet = new CSSStyleSheet();
  themeSheet.replaceSync(previewAnnotationStyles);
  shadowRoot.adoptedStyleSheets = [themeSheet];

  const root = document.createElement("div");
  root.setAttribute(OVERLAY_ATTRIBUTE, "");
  root.setAttribute("dir", "ltr");
  root.className = "fixed inset-0 font-sans text-foreground";
  root.style.cssText = "pointer-events:none";
  const cursorSheet = new CSSStyleSheet();
  cursorSheet.replaceSync(
    `[${OVERLAY_ATTRIBUTE}]::backdrop { display:none !important; } html[data-t3code-annotation-tool] body, html[data-t3code-annotation-tool] body * { cursor: crosshair !important; } [${OVERLAY_ATTRIBUTE}], [${OVERLAY_ATTRIBUTE}] * { cursor: default !important; } [${OVERLAY_ATTRIBUTE}] input[type=number]::-webkit-inner-spin-button, [${OVERLAY_ATTRIBUTE}] input[type=number]::-webkit-outer-spin-button { appearance:none; margin:0; }`,
  );
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, cursorSheet];
  shadowRoot.appendChild(root);

  const hoverOutline = createBox(PRIMARY, PRIMARY_FILL);
  const marqueeBox = createBox(PRIMARY, PRIMARY_FILL);
  // Clicking a saved marker opens its edit box (set up below, once the overlay exists).
  let openMarkerEditor: (marker: PreviewAnnotationMarker, bubble: HTMLElement) => void = () => {};
  const markerLayer = createAnnotationMarkers(markers, (marker, bubble) =>
    openMarkerEditor(marker, bubble),
  );
  root.append(markerLayer.element, hoverOutline, marqueeBox);
  let hoverPoint: PreviewAnnotationPoint | null = null;
  const clearHoverOutline = (): void => {
    hoverPoint = null;
    hoverOutline.style.display = "none";
  };

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute(OVERLAY_ATTRIBUTE, "");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.cssText = "position:fixed;inset:0;overflow:visible;pointer-events:none";
  svg.style.zIndex = String(CONTENT_LAYER_Z_INDEX);
  root.appendChild(svg);

  const toolbar = document.createElement("div");
  toolbar.setAttribute(OVERLAY_ATTRIBUTE, "");
  toolbar.className =
    "pointer-events-auto fixed top-2.5 left-1/2 flex -translate-x-1/2 gap-0.5 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl";
  toolbar.style.zIndex = String(CHROME_LAYER_Z_INDEX);
  root.appendChild(toolbar);

  const editor = document.createElement("div");
  editor.setAttribute(OVERLAY_ATTRIBUTE, "");
  editor.className =
    "pointer-events-auto fixed hidden max-h-[calc(100vh-16px)] w-[min(380px,calc(100vw-16px))] flex-col overflow-hidden rounded-[24px] border border-border bg-popover text-popover-foreground shadow-2xl";
  editor.style.zIndex = String(CHROME_LAYER_Z_INDEX);
  applyCodexDark(editor);
  root.appendChild(editor);

  const composerRow = document.createElement("div");
  composerRow.className = "flex items-end gap-0.5 p-1.5";

  const adjust = createButton("", "Expand annotation editor");
  adjust.setAttribute("aria-label", "Expand annotation editor");
  adjust.setAttribute("aria-expanded", "false");
  adjust.className +=
    " h-9 w-9 shrink-0 rounded-full p-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground";
  adjust.classList.remove("rounded-md");
  adjust.replaceChildren(ICON_SLIDERS());
  composerRow.appendChild(adjust);

  const comment = document.createElement("textarea");
  comment.placeholder = "Add a comment…";
  comment.setAttribute("dir", "auto");
  comment.rows = 1;
  comment.className =
    "min-h-9 max-h-24 min-w-0 flex-1 resize-none overflow-y-hidden border-0 bg-transparent px-1.5 py-2 font-sans text-[15px] leading-5 text-foreground outline-none ring-0 placeholder:text-muted-foreground focus:outline-none focus:ring-0";
  // The textarea keeps its place and height under the level bars; only its text hides.
  const commentField = document.createElement("div");
  commentField.className = "min-w-0 flex-1";
  commentField.style.position = "relative";
  comment.classList.add("w-full");
  const levelCanvas = document.createElement("canvas");
  levelCanvas.className =
    "pointer-events-none absolute inset-x-0 top-0 h-8 w-full text-muted-foreground";
  levelCanvas.setAttribute("aria-hidden", "true");
  levelCanvas.hidden = true;
  commentField.append(comment, levelCanvas);
  composerRow.appendChild(commentField);

  // Recording happens in the application renderer, which owns the microphone consent.
  // This guest only draws the controls, forwards trusted gestures, and mirrors state.
  let voicePhase: DesktopPreviewAnnotationVoiceState["phase"] = "idle";
  // Decided once when a dictation starts: a comment that already had text stays readable.
  let voiceDraftHadText = false;
  let voiceSettings = false;
  let voiceBusy = false;
  let voiceAvailable = false;
  let voiceKeyCode: string | null = null;
  let pendingVoiceSubmission: PreviewAnnotationSubmission | null = null;
  let voiceSubmissionReady = false;
  const micIcon: Parameters<typeof createSvg>[1] = [
    "svg",
    {
      viewBox: "0 0 24 24",
      width: "16",
      height: "16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    [
      ["path", { d: "M12 19v3" }],
      ["path", { d: "M19 10v2a7 7 0 0 1-14 0v-2" }],
      ["rect", { x: "9", y: "2", width: "6", height: "13", rx: "3" }],
    ],
  ];
  const voiceButton = createButton("", "Start voice input");
  voiceButton.replaceChildren(createSvg(document, micIcon));
  voiceButton.className += " h-9 w-9 shrink-0 rounded-full p-0 text-muted-foreground";
  voiceButton.classList.remove("rounded-md");
  voiceButton.hidden = true;
  voiceButton.setAttribute("aria-label", "Start voice input");
  composerRow.appendChild(voiceButton);
  const voiceSkip = createButton("Skip", "Skip transcript cleanup");
  voiceSkip.className += " h-8 shrink-0 px-2.5";
  voiceSkip.hidden = true;
  composerRow.insertBefore(voiceSkip, voiceButton);
  // Only an error has a row of its own: what went wrong and a way to dismiss it.
  const voiceRow = document.createElement("div");
  voiceRow.className = "flex min-w-0 items-center justify-end gap-1 px-2 pb-2";
  voiceRow.hidden = true;
  const voiceStatusText = document.createElement("span");
  voiceStatusText.className = "min-w-0 flex-1 truncate text-right text-sm";
  voiceStatusText.style.color = "var(--t3-destructive)";
  voiceStatusText.setAttribute("role", "status");
  const voiceCancel = createButton("", "Dismiss voice input error");
  voiceCancel.setAttribute("aria-label", "Dismiss voice input error");
  voiceCancel.replaceChildren(
    createSvg(document, [
      "svg",
      { viewBox: "0 0 24 24", width: "16", height: "16", "aria-hidden": "true" },
      [
        [
          "path",
          {
            d: "m18 6-12 12M6 6l12 12",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
          },
        ],
      ],
    ]),
  );
  voiceCancel.className += " h-7 w-7 shrink-0 p-0";
  voiceRow.append(voiceStatusText, voiceCancel);
  // Stop disables the microphone button, so its label change is not announced; this is.
  const voiceProgress = document.createElement("span");
  voiceProgress.setAttribute("role", "status");
  voiceProgress.style.cssText =
    "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
  // Mirrors the app's VoiceLevelLine: one row of bars that scrolls the level, drawn only when a
  // level arrives.
  const levelHistory = Array<number>(512).fill(0);
  const drawLevel = (level: number | null) => {
    const context = levelCanvas.getContext("2d");
    if (!context) return;
    if (level !== null) {
      levelHistory.copyWithin(0, 1);
      levelHistory[levelHistory.length - 1] = Math.min(1, Math.max(0, level) * 2.5) ** 0.75;
    }
    const width = levelCanvas.clientWidth;
    const height = levelCanvas.clientHeight;
    const scale = window.devicePixelRatio || 1;
    if (levelCanvas.width !== Math.round(width * scale))
      levelCanvas.width = Math.round(width * scale);
    if (levelCanvas.height !== Math.round(height * scale))
      levelCanvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = getComputedStyle(levelCanvas).color;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const bars = Math.max(1, Math.floor((width + 3) / 5));
    const current = levelHistory[levelHistory.length - 1] ?? 0;
    for (let bar = 0; bar < bars; bar++) {
      const value = reducedMotion ? 0.4 : (levelHistory[levelHistory.length - bars + bar] ?? 0);
      const barHeight = Math.max(2, value * height);
      context.globalAlpha = reducedMotion ? 0.3 + current * 0.6 : 0.35 + value * 0.6;
      context.fillRect(bar * 5, (height - barHeight) / 2, 2, barHeight);
    }
  };
  const sendVoice = (
    action: DesktopPreviewAnnotationVoiceEvent["action"],
    keyboard?: KeyboardEvent,
  ) => {
    if (!voice || finished) return;
    const event: DesktopPreviewAnnotationVoiceEvent = {
      sessionId: voice.sessionId,
      text: comment.value,
      cursor: comment.selectionStart,
      selectionEnd: comment.selectionEnd,
      action,
      ...(keyboard
        ? {
            keyboard: {
              type: keyboard.type === "keyup" ? ("keyup" as const) : ("keydown" as const),
              key: keyboard.key,
              code: keyboard.code,
              metaKey: keyboard.metaKey,
              ctrlKey: keyboard.ctrlKey,
              shiftKey: keyboard.shiftKey,
              altKey: keyboard.altKey,
              repeat: keyboard.repeat,
            },
          }
        : {}),
    };
    ipcRenderer.send(ANNOTATION_VOICE_EVENT_CHANNEL, event);
  };
  const isDictationChord = (event: KeyboardEvent) =>
    voice !== undefined &&
    voice.shortcuts.some((shortcut) =>
      matchesKeybindingShortcut(event, shortcut, navigator.platform),
    );
  for (const button of [voiceButton, voiceCancel, voiceSkip]) {
    button.addEventListener("pointerdown", (event) => event.preventDefault());
  }
  // Page scripts cannot reach the closed shadow root, and a synthetic click never counts.
  voiceButton.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    if (voiceSettings) {
      sendVoice("settings");
      return;
    }
    if (!voiceAvailable || (voiceBusy && voicePhase !== "recording")) return;
    sendVoice(voicePhase === "recording" ? "stop" : "start");
  });
  voiceCancel.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    pendingVoiceSubmission = null;
    sendVoice("cancel");
  });
  voiceSkip.addEventListener("click", (event) => {
    if (event.isTrusted) sendVoice("skip");
  });
  const onVoiceState = (
    _event: Electron.IpcRendererEvent,
    state: DesktopPreviewAnnotationVoiceState,
  ) => {
    if (finished || state.sessionId !== voice?.sessionId) return;
    const phaseChanged = voicePhase !== state.phase;
    const submissionChanged = voiceBusy !== state.blocksSubmission;
    const wasActive = voicePhase !== "idle" && voicePhase !== "error";
    voicePhase = state.phase;
    voiceSettings = state.errorAction === "settings";
    voiceBusy = state.blocksSubmission;
    voiceAvailable = state.available;
    comment.readOnly = state.freezesEditor;
    if (state.draft) {
      voiceSubmissionReady = pendingVoiceSubmission !== null;
      comment.value = state.draft.text;
      comment.setSelectionRange(state.draft.cursor, state.draft.cursor);
      resizeComment();
      refreshSubmitLook();
    }
    const recording = state.phase === "recording";
    const active = state.phase !== "idle" && state.phase !== "error";
    if (active && !wasActive) {
      voiceDraftHadText = comment.value.trim().length > 0;
      // Enter and Cmd/Ctrl+Enter submit only from the comment, whichever control started dictation.
      comment.focus({ preventScroll: true });
    }
    // The bars cover an empty draft from the start of recording until the transcript lands.
    const covers =
      !voiceDraftHadText &&
      (recording || state.phase === "transcribing" || state.phase === "post-processing");
    voiceButton.hidden = !state.available && !active;
    voiceButton.disabled = active && !recording;
    voiceButton.setAttribute("aria-busy", String(active && !recording));
    const label = voiceSettings
      ? "Open voice settings"
      : recording
        ? "Stop voice input"
        : active
          ? (state.status ?? "Voice input is busy")
          : "Start voice input";
    voiceButton.title =
      (!active || recording) && !voiceSettings && state.shortcutLabel
        ? `${label} (${state.shortcutLabel})`
        : label;
    voiceButton.setAttribute("aria-label", label);
    if (phaseChanged)
      voiceButton.replaceChildren(
        createSvg(
          document,
          recording
            ? [
                "svg",
                { viewBox: "0 0 12 12", width: "12", height: "12", "aria-hidden": "true" },
                [
                  [
                    "rect",
                    {
                      x: "2",
                      y: "2",
                      width: "8",
                      height: "8",
                      rx: "1.5",
                      fill: "var(--t3-destructive)",
                    },
                  ],
                ],
              ]
            : active
              ? [
                  "svg",
                  { viewBox: "0 0 24 24", width: "16", height: "16", "aria-hidden": "true" },
                  [
                    [
                      "path",
                      {
                        d: "M12 2a10 10 0 1 0 10 10",
                        fill: "none",
                        stroke: "currentColor",
                        "stroke-width": "2",
                        "stroke-linecap": "round",
                      },
                    ],
                  ],
                ]
              : micIcon,
        ),
      );
    voiceSkip.hidden = state.phase !== "post-processing";
    voiceRow.hidden = state.phase !== "error";
    voiceStatusText.textContent = state.phase === "error" ? state.status : "";
    voiceProgress.textContent = active && !recording ? (state.status ?? "") : "";
    const wasCovered = !levelCanvas.hidden;
    levelCanvas.hidden = !covers;
    comment.style.color = covers ? "transparent" : "";
    comment.style.caretColor = covers ? "transparent" : "";
    comment.placeholder = covers ? "" : "Describe the change…";
    if (covers && !wasCovered) levelHistory.fill(0);
    // After Stop the bars hold their last shape, dimmed, until the transcript takes their place.
    levelCanvas.style.opacity = recording ? "1" : "0.5";
    if (covers && (recording || !wasCovered)) drawLevel(recording ? state.level : null);
    if (phaseChanged) queueEditorLayout();
    if (phaseChanged || submissionChanged || state.draft) updateStatus();
    if (pendingVoiceSubmission !== null) {
      if (state.phase === "recording") sendVoice("stop");
      if (state.phase === "error") pendingVoiceSubmission = null;
      if (state.phase === "idle") {
        const submission = pendingVoiceSubmission;
        pendingVoiceSubmission = null;
        if (voiceSubmissionReady && submission !== null) submitAnnotation(submission);
        voiceSubmissionReady = false;
      }
    }
  };

  const dragHandle = document.createElement("button");
  dragHandle.type = "button";
  dragHandle.textContent = "⠿";
  dragHandle.title = "Drag annotation editor";
  dragHandle.className =
    "hidden h-8 w-6 shrink-0 cursor-grab select-none border-0 bg-transparent p-0 font-sans text-lg font-bold leading-5 text-muted-foreground";
  composerRow.appendChild(dragHandle);

  const submit = createButton("", "Attach annotation and screenshot (Enter)");
  submit.setAttribute("aria-label", "Attach annotation");
  submit.replaceChildren(ICON_ARROW_UP());
  const updateSendHint = () => {
    submit.title = sendEnabled
      ? "Attach annotation and screenshot (Enter). Send with Cmd/Ctrl+Enter."
      : "Attach annotation and screenshot (Enter)";
  };
  updateSendHint();
  submit.className += " h-9 w-9 shrink-0 rounded-full p-0 transition-colors";
  submit.classList.remove("rounded-md", "hover:bg-accent", "text-foreground");
  // Grey until there is a comment, then white, like the Codex app's send button.
  const refreshSubmitLook = (): void => {
    const ready = comment.value.trim() !== "";
    submit.classList.toggle("bg-white", ready);
    submit.classList.toggle("text-neutral-900", ready);
    submit.classList.toggle("bg-neutral-500", !ready);
    submit.classList.toggle("text-neutral-800", !ready);
  };
  refreshSubmitLook();
  composerRow.appendChild(submit);
  editor.append(composerRow, voiceRow, voiceProgress);

  const stylePanel = document.createElement("div");
  stylePanel.className =
    "hidden max-h-[min(176px,calc(100vh-180px))] overflow-auto border-t border-border bg-muted/40 px-3";
  editor.appendChild(stylePanel);

  const selected = new Map<Element, SelectedElement>();
  const regions: PreviewAnnotationRegionTarget[] = [];
  const strokes: PreviewAnnotationStrokeTarget[] = [];
  const styleChanges = new Map<string, PreviewAnnotationStyleChange>();
  const toolButtons = new Map<AnnotationTool, HTMLButtonElement>();
  // Chromium draws a PDF in its own viewer frame, so pointer and key input over it
  // never reaches this document. A transparent layer above the viewer catches the
  // pointer and takes focus for Escape and the tool keys. A PDF has no elements to
  // select, so it starts on Region.
  const isPdf = document.contentType === "application/pdf";
  const inputLayer = isPdf ? document.createElement("div") : null;
  if (inputLayer) {
    inputLayer.setAttribute(INPUT_LAYER_ATTRIBUTE, "");
    inputLayer.tabIndex = -1;
    inputLayer.style.cssText = `position:fixed;inset:0;z-index:${Z_INDEX_OVERLAY - 1};cursor:crosshair;outline:none`;
  }
  let tool: AnnotationTool = isPdf ? "marquee" : "select";
  let dragStart: PreviewAnnotationPoint | null = null;
  let activeStroke: {
    target: PreviewAnnotationStrokeTarget;
    geometry: StrokeGeometry;
    group: SVGGElement;
    path: SVGPathElement;
  } | null = null;
  let pendingCapture = false;
  let editorExpanded = false;
  let editorWasShown = false;
  // g3code: where this annotation was clicked. The comment box and a pending numbered bubble sit
  // there, and the point is saved as an offset from the first target so its marker follows it.
  let clickPoint: PreviewAnnotationPoint | null = null;
  let clickOffset: PreviewAnnotationPoint | null = null;
  // Blank while the comment is written, like the Codex app; it gets its number once saved.
  const pendingBubble = createMarkerBubble("");
  pendingBubble.style.display = "none";
  markerLayer.element.appendChild(pendingBubble);
  const hasAnyTargets = (): boolean =>
    selected.size > 0 || regions.length > 0 || strokes.length > 0;
  const primaryTargetRect = (): PreviewAnnotationRect | null => {
    const first = selected.values().next().value;
    if (first) {
      return first.element.isConnected
        ? rectFromDomRect(first.element.getBoundingClientRect())
        : first.rect;
    }
    return regions[0]?.rect ?? strokes[0]?.bounds ?? null;
  };
  const pendingAnchor = (): PreviewAnnotationPoint | null => {
    const rect = primaryTargetRect();
    if (!rect || !clickOffset) return clickPoint;
    return { x: rect.x + clickOffset.x, y: rect.y + clickOffset.y };
  };
  const placePendingBubble = (): void => {
    const anchor = hasAnyTargets() ? pendingAnchor() : null;
    pendingBubble.style.display = anchor ? "flex" : "none";
    if (anchor) placeMarkerBubble(pendingBubble, anchor);
  };
  let editorPosition: { left: number; top: number } | null = null;
  let editorDrag: { pointerId: number; offsetX: number; offsetY: number } | null = null;
  let editorLayoutFrame: number | null = null;

  const resizeComment = (): void => {
    const maxHeight = 96;
    comment.style.height = "auto";
    const nextHeight = Math.min(comment.scrollHeight, maxHeight);
    comment.style.height = `${nextHeight}px`;
    comment.style.overflowY = comment.scrollHeight > maxHeight ? "auto" : "hidden";
    queueEditorLayout();
  };
  comment.addEventListener("input", () => {
    resizeComment();
    refreshSubmitLook();
    sendVoice("sync");
  });

  const updateStatus = (): void => {
    const hasTargets = selected.size > 0 || regions.length > 0 || strokes.length > 0;
    if (hasTargets && clickPoint && !clickOffset) {
      const rect = primaryTargetRect();
      if (rect) clickOffset = { x: clickPoint.x - rect.x, y: clickPoint.y - rect.y };
    }
    if (!hasTargets) {
      // The next annotation starts fresh: new click point, and its comment box takes focus.
      clickPoint = null;
      clickOffset = null;
      editorWasShown = false;
    }
    placePendingBubble();
    if (!hasTargets && voiceBusy) {
      pendingVoiceSubmission = null;
      sendVoice("cancel");
    }
    editor.style.display = hasTargets ? "flex" : "none";
    submit.disabled = !hasTargets || voicePhase === "preparing" || pendingCapture;
    submit.style.opacity = hasTargets ? "1" : "0.45";
    adjust.disabled = !hasTargets;
    stylePanel.style.display = editorExpanded && selected.size > 0 ? "grid" : "none";
    queueEditorLayout();
    if (hasTargets && !editorWasShown) {
      editorWasShown = true;
      window.setTimeout(() => comment.focus({ preventScroll: true }), 0);
    }
  };

  const refreshToolButtons = (): void => {
    for (const [candidate, button] of toolButtons) {
      const active = candidate === tool;
      button.classList.toggle("bg-primary/10", active);
      button.classList.toggle("text-primary", active);
      button.classList.toggle("text-foreground", !active);
    }
    if (tool !== "select") clearHoverOutline();
    if (tool !== "marquee") marqueeBox.style.display = "none";
    document.documentElement.setAttribute("data-t3code-annotation-tool", tool);
  };

  const longhandsOf = (property: string): string[] => {
    const scratch = document.createElement("div").style;
    scratch.setProperty(property, "initial");
    return scratch.length > 0 ? Array.from(scratch) : [property];
  };

  // Per-property snapshots lose shorthands: one reads back as "" when its inline longhands are
  // partial or mixed-priority, and its longhands read back as "" when it holds a var(). So clear
  // the edited longhands and replay every baseline declaration that overlaps them.
  const restoreBaseline = (target: SelectedElement): void => {
    if (target.baselineCssText === null) return;
    if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement)) return;
    const { style } = target.element;
    const baseline = document.createElement("div").style;
    baseline.cssText = target.baselineCssText;
    const edited = new Set(Array.from(target.editedProperties).flatMap(longhandsOf));
    for (const longhand of edited) style.removeProperty(longhand);
    for (const [, property = ""] of baseline.cssText.matchAll(/(?:^|;\s*)(-?-?[a-z][\w-]*):/gi)) {
      const value = baseline.getPropertyValue(property);
      if (!value || !longhandsOf(property).some((longhand) => edited.has(longhand))) continue;
      style.setProperty(property, value, baseline.getPropertyPriority(property));
    }
  };

  const removeSelected = (target: SelectedElement): void => {
    restoreBaseline(target);
    selected.delete(target.element);
    target.outline.remove();
    target.label.remove();
    for (const [key, change] of styleChanges) {
      if (change.targetId === target.id) styleChanges.delete(key);
    }
  };

  const addSelected = (element: Element): void => {
    if (selected.has(element)) return;
    const target: SelectedElement = {
      id: nextId("element"),
      element,
      outline: createBox(PRIMARY, PRIMARY_FILL),
      label: createLabel(),
      baselineCssText: null,
      editedProperties: new Set(),
      rect: rectFromDomRect(element.getBoundingClientRect()),
    };
    selected.set(element, target);
    root.append(target.outline, target.label);
    updateSelectedVisual(target);
    if (editorExpanded) {
      stylePanel.style.display = "grid";
      syncStyleControls();
    }
  };

  const toggleSelected = (element: Element, additive: boolean): void => {
    const existing = selected.get(element);
    if (existing) {
      removeSelected(existing);
    } else {
      if (!additive) {
        for (const target of Array.from(selected.values())) removeSelected(target);
      }
      addSelected(element);
    }
    updateStatus();
  };

  const setStyleForSelected = (property: string, value: string): void => {
    for (const target of selected.values()) {
      if (!(target.element instanceof HTMLElement || target.element instanceof SVGElement))
        continue;
      target.baselineCssText ??= target.element.style.cssText;
      target.editedProperties.add(property);
      const key = `${target.id}:${property}`;
      const previousValue =
        styleChanges.get(key)?.previousValue ??
        getComputedStyle(target.element).getPropertyValue(property).trim();
      target.element.style.setProperty(property, value, "important");
      styleChanges.set(key, {
        targetId: target.id,
        selector: null,
        property,
        previousValue,
        value,
      });
      updateSelectedVisual(target);
    }
  };

  const textSection = createStyleSection();
  const colorsSection = createStyleSection();
  const bordersSection = createStyleSection();
  const sizingSection = createStyleSection();
  stylePanel.append(textSection, colorsSection, bordersSection, sizingSection);

  const fontFamily = document.createElement("select");
  for (const value of ["inherit", "system-ui", "sans-serif", "serif", "monospace"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    fontFamily.appendChild(option);
  }
  fontFamily.addEventListener("change", () => setStyleForSelected("font-family", fontFamily.value));
  textSection.appendChild(createField("Font", fontFamily));

  const fontSize = createUnitInput("px", "16");
  fontSize.min = "1";
  fontSize.max = "300";
  fontSize.addEventListener("input", () => {
    if (fontSize.value) setStyleForSelected("font-size", `${fontSize.value}px`);
  });
  textSection.appendChild(createField("Font size", fontSize));

  const fontWeight = document.createElement("select");
  for (const value of ["300", "400", "500", "600", "700", "800", "900"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    fontWeight.appendChild(option);
  }
  fontWeight.addEventListener("change", () => setStyleForSelected("font-weight", fontWeight.value));
  textSection.appendChild(createField("Font weight", fontWeight));

  const lineHeight = document.createElement("input");
  lineHeight.type = "text";
  lineHeight.placeholder = "normal / 1.4";
  lineHeight.addEventListener("change", () => {
    if (lineHeight.value.trim()) setStyleForSelected("line-height", lineHeight.value.trim());
  });
  textSection.appendChild(createField("Line height", lineHeight));

  const createColorRow = (
    labelText: string,
    property: string,
    section: HTMLElement,
  ): { row: HTMLLabelElement; color: HTMLInputElement; text: HTMLInputElement } => {
    const row = document.createElement("label");
    row.className =
      "grid min-h-7 grid-cols-[82px_minmax(0,1fr)] items-center gap-2 font-sans text-xs font-medium text-muted-foreground";
    const label = document.createElement("span");
    label.textContent = labelText;
    const control = document.createElement("div");
    control.className =
      "grid h-7 grid-cols-[22px_minmax(0,1fr)] items-center gap-1 rounded-md border border-input bg-background px-1 shadow-xs";
    const color = document.createElement("input");
    color.type = "color";
    color.setAttribute("aria-label", labelText);
    color.style.cssText =
      "width:20px;height:20px;padding:0;border:0;border-radius:5px;overflow:hidden;background:transparent;cursor:pointer";
    const text = document.createElement("input");
    text.type = "text";
    text.setAttribute("aria-label", `${labelText} value`);
    text.className =
      "min-w-0 w-full border-0 bg-transparent font-mono text-xs text-foreground outline-none";
    color.addEventListener("input", () => {
      text.value = color.value;
      setStyleForSelected(property, color.value);
    });
    text.addEventListener("change", () => {
      const value = text.value.trim();
      if (!value) return;
      setStyleForSelected(property, value);
      if (/^#[0-9a-f]{6}$/i.test(value)) color.value = value;
    });
    control.append(color, text);
    row.append(label, control);
    section.appendChild(row);
    return { row, color, text };
  };

  const textColor = createColorRow("Text color", "color", colorsSection);
  const backgroundColor = createColorRow("Background", "background-color", colorsSection);

  const opacity = document.createElement("input");
  opacity.type = "range";
  opacity.min = "0";
  opacity.max = "1";
  opacity.step = "0.05";
  opacity.value = "1";
  opacity.style.accentColor = PRIMARY;
  opacity.addEventListener("input", () => setStyleForSelected("opacity", opacity.value));
  colorsSection.appendChild(createField("Opacity", opacity));

  const radius = createUnitInput("px", "0");
  radius.min = "0";
  radius.max = "300";
  radius.addEventListener("input", () => {
    if (radius.value) setStyleForSelected("border-radius", `${radius.value}px`);
  });
  bordersSection.appendChild(createField("Radius", radius));

  const borderColor = createColorRow("Border color", "border-color", bordersSection);

  const borderWidth = createUnitInput("px", "0");
  borderWidth.min = "0";
  borderWidth.max = "100";
  borderWidth.addEventListener("input", () => {
    if (borderWidth.value) {
      setStyleForSelected("border-style", "solid");
      setStyleForSelected("border-width", `${borderWidth.value}px`);
    }
  });
  bordersSection.appendChild(createField("Border width", borderWidth));

  const dimensions = document.createElement("div");
  dimensions.style.cssText =
    "display:grid;grid-template-columns:82px minmax(0,1fr);gap:8px;align-items:center";
  const dimensionLabel = document.createElement("div");
  dimensionLabel.className = "grid gap-2 font-sans text-xs font-medium text-muted-foreground";
  for (const text of ["Width", "Height"]) {
    const span = document.createElement("span");
    span.textContent = text;
    dimensionLabel.appendChild(span);
  }
  const dimensionControls = document.createElement("div");
  dimensionControls.style.cssText = "position:relative;display:grid;gap:3px;padding-left:22px";
  const widthInput = createUnitInput("px", "auto");
  const heightInput = createUnitInput("px", "auto");
  styleControl(widthInput);
  styleControl(heightInput);
  const aspectLock = createButton("", "Lock aspect ratio");
  aspectLock.setAttribute("aria-pressed", "true");
  aspectLock.style.cssText +=
    ";position:absolute;left:0;top:50%;transform:translateY(-50%);width:18px;height:38px;padding:0";
  aspectLock.className += " bg-primary/10 text-primary";
  dimensionControls.append(
    createUnitControl(widthInput),
    createUnitControl(heightInput),
    aspectLock,
  );
  dimensions.append(dimensionLabel, dimensionControls);
  sizingSection.appendChild(dimensions);

  let aspectLocked = true;
  let aspectRatio = 1;
  const refreshAspectButton = (): void => {
    aspectLock.replaceChildren(
      createSvg(document, [
        "svg",
        { viewBox: "0 0 20 20", width: "14", height: "14", "aria-hidden": "true" },
        [
          [
            "path",
            {
              d: aspectLocked
                ? "M8 6.5 9.5 5A3.5 3.5 0 0 1 14.5 10l-1.5 1.5M12 13.5 10.5 15A3.5 3.5 0 0 1 5.5 10L7 8.5M7.5 12.5l5-5"
                : "m6 6 8 8M8 6.5 9.5 5A3.5 3.5 0 0 1 14 9M12 13.5 10.5 15A3.5 3.5 0 0 1 6 11",
              fill: "none",
              stroke: "currentColor",
              "stroke-width": "1.7",
              "stroke-linecap": "round",
            },
          ],
        ],
      ]),
    );
    aspectLock.setAttribute("aria-pressed", String(aspectLocked));
    aspectLock.classList.toggle("bg-primary/10", aspectLocked);
    aspectLock.classList.toggle("text-primary", aspectLocked);
    aspectLock.classList.toggle("bg-muted", !aspectLocked);
    aspectLock.classList.toggle("text-muted-foreground", !aspectLocked);
  };
  aspectLock.addEventListener("click", () => {
    aspectLocked = !aspectLocked;
    refreshAspectButton();
  });
  widthInput.addEventListener("input", () => {
    const width = Number(widthInput.value);
    if (!Number.isFinite(width) || width <= 0) return;
    setStyleForSelected("width", `${width}px`);
    if (aspectLocked && aspectRatio > 0) {
      const height = Math.max(1, Math.round(width / aspectRatio));
      heightInput.value = String(height);
      setStyleForSelected("height", `${height}px`);
    }
  });
  heightInput.addEventListener("input", () => {
    const height = Number(heightInput.value);
    if (!Number.isFinite(height) || height <= 0) return;
    setStyleForSelected("height", `${height}px`);
    if (aspectLocked && aspectRatio > 0) {
      const width = Math.max(1, Math.round(height * aspectRatio));
      widthInput.value = String(width);
      setStyleForSelected("width", `${width}px`);
    }
  });
  refreshAspectButton();

  const addSpacingField = (
    label: string,
    property: string,
    placeholder: string,
  ): HTMLInputElement => {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = placeholder;
    input.addEventListener("change", () => {
      if (input.value.trim()) setStyleForSelected(property, input.value.trim());
    });
    sizingSection.appendChild(createField(label, input));
    return input;
  };
  const padding = addSpacingField("Padding", "padding", "0 0 0 0");
  const margin = addSpacingField("Margin", "margin", "0 0 0 0");
  const gap = addSpacingField("Gap", "gap", "0px");

  const syncStyleControls = (): void => {
    const first = selected.values().next().value as SelectedElement | undefined;
    if (!first) return;
    const computed = getComputedStyle(first.element);
    const rect = first.element.getBoundingClientRect();
    aspectRatio = rect.height > 0 ? rect.width / rect.height : 1;
    widthInput.value = String(Math.round(rect.width));
    heightInput.value = String(Math.round(rect.height));
    fontSize.value = String(Math.round(Number.parseFloat(computed.fontSize) || 16));
    fontWeight.value = computed.fontWeight.match(/^[0-9]+$/) ? computed.fontWeight : "400";
    lineHeight.value = computed.lineHeight;
    fontFamily.value = Array.from(fontFamily.options).some(
      (option) => option.value === computed.fontFamily,
    )
      ? computed.fontFamily
      : "inherit";
    textColor.text.value = computed.color;
    backgroundColor.text.value = computed.backgroundColor;
    borderColor.text.value = computed.borderColor;
    opacity.value = computed.opacity;
    radius.value = String(Math.round(Number.parseFloat(computed.borderRadius) || 0));
    borderWidth.value = String(Math.round(Number.parseFloat(computed.borderWidth) || 0));
    padding.value = computed.padding;
    margin.value = computed.margin;
    gap.value = computed.gap === "normal" ? "0px" : computed.gap;
  };

  const tools: ReadonlyArray<[AnnotationTool, string, string]> = [
    ["select", "Select", "Select elements (V)"],
    ["marquee", "Region", "Draw a region or marquee-select elements (R)"],
    ["draw", "Draw", "Draw freehand (D)"],
    ["erase", "Erase", "Remove an annotation target (E)"],
  ];
  for (const [candidate, label, title] of tools) {
    const button = createButton(label, title);
    button.className += " h-8 px-2.5 text-sm";
    button.addEventListener("click", () => {
      tool = candidate;
      refreshToolButtons();
    });
    toolButtons.set(candidate, button);
    toolbar.appendChild(button);
  }

  const clampEditorPosition = (left: number, top: number): { left: number; top: number } => {
    const margin = 8;
    const rect = editor.getBoundingClientRect();
    return {
      left: Math.min(
        Math.max(margin, left),
        Math.max(margin, window.innerWidth - rect.width - margin),
      ),
      top: Math.min(
        Math.max(margin, top),
        Math.max(margin, window.innerHeight - rect.height - margin),
      ),
    };
  };

  const applyEditorPosition = (position: { left: number; top: number }): void => {
    const clamped = clampEditorPosition(position.left, position.top);
    editor.style.left = `${clamped.left}px`;
    editor.style.top = `${clamped.top}px`;
    editor.style.right = "auto";
    editor.style.bottom = "auto";
    if (editorExpanded) editorPosition = clamped;
  };

  const getAnnotationBounds = (): PreviewAnnotationRect | null =>
    unionRects(
      [
        ...Array.from(selected.values(), (target) => visibleElementRect(target.element)).filter(
          (rect) => rect.width > 0 && rect.height > 0,
        ),
        ...regions.map((region) => region.rect),
        ...strokes.map((stroke) => stroke.bounds),
      ],
      0,
    );

  const positionCompactEditor = (): void => {
    const anchor = pendingAnchor();
    if (anchor) {
      // g3code: beside the clicked spot and its bubble, like the ChatGPT app.
      const editorRect = editor.getBoundingClientRect();
      const anchorCandidates = [
        { left: anchor.x + 34, top: anchor.y - 26 },
        { left: anchor.x - editorRect.width - 8, top: anchor.y - 26 },
        { left: anchor.x + 34, top: anchor.y - editorRect.height },
        { left: anchor.x - editorRect.width - 8, top: anchor.y - editorRect.height },
      ];
      const fits = (position: { left: number; top: number }): boolean =>
        position.left >= 8 &&
        position.top >= 8 &&
        position.left + editorRect.width <= window.innerWidth - 8 &&
        position.top + editorRect.height <= window.innerHeight - 8;
      applyEditorPosition(anchorCandidates.find(fits) ?? anchorCandidates[0]!);
      return;
    }
    const bounds = getAnnotationBounds();
    if (!bounds) return;
    const editorRect = editor.getBoundingClientRect();
    const gap = 8;
    const candidates = [
      { left: bounds.x + bounds.width + gap, top: bounds.y },
      { left: bounds.x - editorRect.width - gap, top: bounds.y },
      {
        left: bounds.x + bounds.width - editorRect.width,
        top: bounds.y + bounds.height + gap,
      },
      {
        left: bounds.x + bounds.width - editorRect.width,
        top: bounds.y - editorRect.height - gap,
      },
    ];
    const overflow = (position: { left: number; top: number }): number =>
      Math.max(0, -position.left) +
      Math.max(0, -position.top) +
      Math.max(0, position.left + editorRect.width - window.innerWidth) +
      Math.max(0, position.top + editorRect.height - window.innerHeight);
    const best = candidates.reduce((current, candidate) =>
      overflow(candidate) < overflow(current) ? candidate : current,
    );
    applyEditorPosition(best);
  };

  function queueEditorLayout(): void {
    if (editorLayoutFrame !== null) window.cancelAnimationFrame(editorLayoutFrame);
    editorLayoutFrame = window.requestAnimationFrame(() => {
      editorLayoutFrame = null;
      if (editor.style.display === "none") return;
      if (editorExpanded && editorPosition) applyEditorPosition(editorPosition);
      else positionCompactEditor();
    });
  }

  adjust.addEventListener("click", () => {
    if (selected.size === 0) return;
    if (!editorExpanded) {
      const rect = editor.getBoundingClientRect();
      editorExpanded = true;
      editorPosition = { left: rect.left, top: rect.top };
      stylePanel.style.display = selected.size > 0 ? "grid" : "none";
      dragHandle.style.display = "block";
      adjust.setAttribute("aria-expanded", "true");
      adjust.title = "Collapse annotation editor";
      adjust.setAttribute("aria-label", "Collapse annotation editor");
      if (selected.size > 0) syncStyleControls();
    } else {
      editorExpanded = false;
      editorPosition = null;
      stylePanel.style.display = "none";
      dragHandle.style.display = "none";
      adjust.setAttribute("aria-expanded", "false");
      adjust.title = "Expand annotation editor";
      adjust.setAttribute("aria-label", "Expand annotation editor");
    }
    queueEditorLayout();
  });

  const onEditorPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || !editorExpanded) return;
    const rect = editor.getBoundingClientRect();
    editorDrag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    dragHandle.setPointerCapture(event.pointerId);
    dragHandle.style.cursor = "grabbing";
    event.preventDefault();
    event.stopPropagation();
  };

  const onEditorPointerMove = (event: PointerEvent): void => {
    if (!editorDrag || editorDrag.pointerId !== event.pointerId) return;
    applyEditorPosition({
      left: event.clientX - editorDrag.offsetX,
      top: event.clientY - editorDrag.offsetY,
    });
    event.preventDefault();
    event.stopPropagation();
  };

  const onEditorPointerUp = (event: PointerEvent): void => {
    if (!editorDrag || editorDrag.pointerId !== event.pointerId) return;
    editorDrag = null;
    dragHandle.style.cursor = "grab";
    if (dragHandle.hasPointerCapture(event.pointerId))
      dragHandle.releasePointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };
  dragHandle.addEventListener("pointerdown", onEditorPointerDown);
  dragHandle.addEventListener("pointermove", onEditorPointerMove);
  dragHandle.addEventListener("pointerup", onEditorPointerUp);
  dragHandle.addEventListener("pointercancel", onEditorPointerUp);

  // A scroll moves the page under a still pointer without a pointermove.
  const paintHoverOutline = (): void => {
    if (hoverPoint === null) return;
    const target = pickFromPoint(hoverPoint.x, hoverPoint.y);
    if (target) positionBox(hoverOutline, visibleElementRect(target));
    else hoverOutline.style.display = "none";
  };
  // g3code: clicking a saved marker opens this edit box beside it, like the Codex app: the comment
  // prefilled, with delete, Cancel and Save. Changes go to the app, which owns the annotations and
  // sends back the updated markers.
  const markerEditor = document.createElement("div");
  markerEditor.setAttribute(OVERLAY_ATTRIBUTE, "");
  markerEditor.className =
    "pointer-events-auto fixed hidden w-[min(380px,calc(100vw-16px))] flex-col gap-1 rounded-[24px] border border-border bg-popover p-1.5 text-popover-foreground shadow-2xl";
  markerEditor.style.zIndex = String(CHROME_LAYER_Z_INDEX + 1);
  applyCodexDark(markerEditor);
  const markerEditorTop = document.createElement("div");
  markerEditorTop.className = "flex items-start gap-0.5";
  const markerEditorIcon = document.createElement("span");
  markerEditorIcon.className =
    "flex h-9 w-9 shrink-0 items-center justify-center text-muted-foreground";
  markerEditorIcon.replaceChildren(ICON_SLIDERS());
  const markerComment = document.createElement("textarea");
  markerComment.rows = 1;
  markerComment.placeholder = "Add a comment…";
  markerComment.setAttribute("dir", "auto");
  markerComment.className =
    "min-h-9 max-h-32 min-w-0 flex-1 resize-none overflow-y-hidden border-0 bg-transparent px-1.5 py-2 font-sans text-[15px] leading-5 text-foreground outline-none ring-0 placeholder:text-muted-foreground focus:outline-none focus:ring-0";
  markerEditorTop.append(markerEditorIcon, markerComment);
  const markerEditorActions = document.createElement("div");
  markerEditorActions.className = "flex items-center gap-2";
  const markerDelete = createButton("", "Delete annotation");
  markerDelete.setAttribute("aria-label", "Delete annotation");
  markerDelete.replaceChildren(ICON_TRASH());
  markerDelete.className += " h-9 w-9 rounded-full p-0 text-muted-foreground hover:text-foreground";
  markerDelete.classList.remove("rounded-md");
  const markerSpacer = document.createElement("span");
  markerSpacer.className = "flex-1";
  const markerCancel = createButton("Cancel", "Cancel (Esc)");
  markerCancel.className +=
    " h-9 rounded-full border-border px-4 text-sm font-normal text-foreground hover:bg-accent";
  markerCancel.classList.remove("rounded-md", "border-transparent", "text-xs", "font-medium");
  const markerSave = createButton("Save", "Save (Enter)");
  markerSave.className +=
    " h-9 rounded-full bg-white px-4 text-sm text-neutral-900 hover:bg-neutral-200";
  markerSave.classList.remove("rounded-md", "text-foreground", "hover:bg-accent", "text-xs");
  markerEditorActions.append(markerDelete, markerSpacer, markerCancel, markerSave);
  markerEditor.append(markerEditorTop, markerEditorActions);
  root.appendChild(markerEditor);
  let editingMarker: { marker: PreviewAnnotationMarker; bubble: HTMLElement } | null = null;
  const resizeMarkerComment = (): void => {
    markerComment.style.height = "auto";
    markerComment.style.height = `${Math.min(markerComment.scrollHeight, 128)}px`;
    markerComment.style.overflowY = markerComment.scrollHeight > 128 ? "auto" : "hidden";
  };
  const positionMarkerEditor = (): void => {
    if (!editingMarker) return;
    const box = editingMarker.bubble.getBoundingClientRect();
    const width = markerEditor.offsetWidth;
    const height = markerEditor.offsetHeight;
    const right = box.right + 4;
    const left = right + width <= window.innerWidth - 8 ? right : box.left - width - 4;
    markerEditor.style.left = `${Math.min(Math.max(left, 8), window.innerWidth - width - 8)}px`;
    markerEditor.style.top = `${Math.min(Math.max(box.top - 6, 8), window.innerHeight - height - 8)}px`;
  };
  const closeMarkerEditor = (): void => {
    if (!editingMarker) return;
    editingMarker = null;
    markerEditor.style.display = "none";
    markerLayer.suppressCard(false);
  };
  openMarkerEditor = (marker, bubble) => {
    editingMarker = { marker, bubble };
    markerLayer.suppressCard(true);
    markerComment.value = marker.comment ?? "";
    markerEditor.style.display = "flex";
    resizeMarkerComment();
    positionMarkerEditor();
    window.setTimeout(() => {
      markerComment.focus({ preventScroll: true });
      markerComment.setSelectionRange(markerComment.value.length, markerComment.value.length);
    }, 0);
  };
  const sendMarkerAction = (
    action: { action: "update"; id: string; comment: string } | { action: "delete"; id: string },
  ): void => {
    ipcRenderer.send(ANNOTATION_MARKER_ACTION_CHANNEL, action);
  };
  const saveMarkerEdit = (): void => {
    if (!editingMarker) return;
    const { marker } = editingMarker;
    const next = markerComment.value.trim();
    if (next !== (marker.comment ?? "").trim()) {
      sendMarkerAction({ action: "update", id: marker.id, comment: next });
    }
    closeMarkerEditor();
  };
  const deleteMarker = (): void => {
    if (!editingMarker) return;
    const { marker, bubble } = editingMarker;
    bubble.remove();
    sendMarkerAction({ action: "delete", id: marker.id });
    closeMarkerEditor();
  };
  markerComment.addEventListener("input", resizeMarkerComment);
  markerSave.addEventListener("click", (event) => {
    if (event.isTrusted) saveMarkerEdit();
  });
  markerCancel.addEventListener("click", (event) => {
    if (event.isTrusted) closeMarkerEditor();
  });
  markerDelete.addEventListener("click", (event) => {
    if (event.isTrusted) deleteMarker();
  });
  /** Enter saves and Esc cancels while the edit box is open; true when the key was handled. */
  const handleMarkerEditorKey = (event: KeyboardEvent): boolean => {
    if (!editingMarker || event.type !== "keydown" || event.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMarkerEditor();
      return true;
    }
    if (shadowRoot.activeElement !== markerComment) return false;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      saveMarkerEdit();
    }
    // Other keys type into the box rather than switching tools.
    return true;
  };
  const onMarkersUpdated = (_event: Electron.IpcRendererEvent, next: unknown): void => {
    if (!Array.isArray(next)) return;
    const markersNext = next as ReadonlyArray<PreviewAnnotationMarker>;
    if (editingMarker && !markersNext.some((marker) => marker.id === editingMarker?.marker.id)) {
      closeMarkerEditor();
    }
    markerLayer.update(markersNext);
  };

  const repaint = (): void => {
    for (const target of selected.values()) updateSelectedVisual(target);
    paintHoverOutline();
    markerLayer.position();
    positionMarkerEditor();
    placePendingBubble();
    queueEditorLayout();
  };
  const onScroll = (): void => {
    // A detached element's last rect no longer matches what is on screen once the page scrolls.
    for (const target of selected.values()) {
      if (!target.element.isConnected) target.rect = { x: 0, y: 0, width: 0, height: 0 };
    }
    repaint();
  };
  // A scrollbar appearing narrows the viewport without a window resize.
  const rootResizeObserver = new ResizeObserver(repaint);

  const removeTargetAtPoint = (x: number, y: number): boolean => {
    for (const target of Array.from(selected.values()).toReversed()) {
      const rect = target.element.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        removeSelected(target);
        updateStatus();
        return true;
      }
    }
    const regionIndex = regions.findIndex(
      (region) =>
        x >= region.rect.x &&
        x <= region.rect.x + region.rect.width &&
        y >= region.rect.y &&
        y <= region.rect.y + region.rect.height,
    );
    if (regionIndex >= 0) {
      const [removed] = regions.splice(regionIndex, 1);
      root.querySelector(`[data-region-id="${removed?.id}"]`)?.remove();
      updateStatus();
      return true;
    }
    const strokeIndex = strokes.findIndex(
      (stroke) =>
        x >= stroke.bounds.x &&
        x <= stroke.bounds.x + stroke.bounds.width &&
        y >= stroke.bounds.y &&
        y <= stroke.bounds.y + stroke.bounds.height,
    );
    if (strokeIndex >= 0) {
      const [removed] = strokes.splice(strokeIndex, 1);
      svg.querySelector(`[data-stroke-id="${removed?.id}"]`)?.remove();
      updateStatus();
      return true;
    }
    return false;
  };

  const selectElementsInRect = (rect: PreviewAnnotationRect): number => {
    const candidates = Array.from(document.querySelectorAll("body *"))
      .filter((element) => !isAnnotationNode(element))
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect: candidate }) => {
        if (candidate.width < 2 || candidate.height < 2) return false;
        return !(
          candidate.right < rect.x ||
          candidate.left > rect.x + rect.width ||
          candidate.bottom < rect.y ||
          candidate.top > rect.y + rect.height
        );
      })
      .filter(({ element, rect: candidate }) => {
        const centerX = candidate.left + candidate.width / 2;
        const centerY = candidate.top + candidate.height / 2;
        return (
          centerX >= rect.x &&
          centerX <= rect.x + rect.width &&
          centerY >= rect.y &&
          centerY <= rect.y + rect.height &&
          (element.children.length === 0 ||
            element instanceof HTMLButtonElement ||
            element instanceof HTMLAnchorElement ||
            element.getAttribute("role") === "button")
        );
      })
      .sort(
        (left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height,
      )
      .slice(0, MAX_MARQUEE_ELEMENTS);
    for (const candidate of candidates) addSelected(candidate.element);
    return candidates.length;
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (isAnnotationNode(event.target as Element)) {
      clearHoverOutline();
      return;
    }
    if (tool === "select" && dragStart === null) {
      hoverPoint = { x: event.clientX, y: event.clientY };
      paintHoverOutline();
      return;
    }
    clearHoverOutline();
    if (tool === "marquee" && dragStart) {
      positionBox(
        marqueeBox,
        normalizeRect(dragStart.x, dragStart.y, event.clientX, event.clientY),
      );
      return;
    }
    if (tool === "draw" && activeStroke) {
      const closedPath = addStrokePoint(activeStroke.geometry, {
        x: event.clientX,
        y: event.clientY,
      });
      activeStroke.target.bounds = strokeBounds(activeStroke.geometry, activeStroke.target.width);
      if (closedPath !== null) {
        activeStroke.path.setAttribute("d", closedPath);
        activeStroke.path = activeStroke.group.appendChild(
          document.createElementNS("http://www.w3.org/2000/svg", "path"),
        );
      }
      activeStroke.path.setAttribute("d", openStrokePath(activeStroke.geometry));
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || isAnnotationNode(event.target as Element)) return;
    event.preventDefault();
    event.stopPropagation();
    // A click on the page while editing a saved annotation just closes its edit box.
    if (editingMarker) {
      closeMarkerEditor();
      return;
    }
    if (tool !== "erase" && !hasAnyTargets()) clickPoint = { x: event.clientX, y: event.clientY };
    if (tool === "select") {
      const target = pickFromPoint(event.clientX, event.clientY);
      if (target) toggleSelected(target, event.shiftKey);
      return;
    }
    if (tool === "erase") {
      removeTargetAtPoint(event.clientX, event.clientY);
      return;
    }
    dragStart = { x: event.clientX, y: event.clientY };
    if (tool === "draw") {
      const geometry = startStroke(dragStart);
      const stroke: PreviewAnnotationStrokeTarget = {
        id: nextId("stroke"),
        color: annotationTheme?.primary ?? "#2563eb",
        width: 4,
        points: geometry.points,
        bounds: { x: dragStart.x, y: dragStart.y, width: 1, height: 1 },
      };
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute(OVERLAY_ATTRIBUTE, "");
      group.setAttribute("data-stroke-id", stroke.id);
      group.setAttribute("fill", "none");
      group.setAttribute("stroke", stroke.color);
      group.setAttribute("stroke-width", String(stroke.width));
      group.setAttribute("stroke-linecap", "round");
      group.setAttribute("stroke-linejoin", "round");
      const path = group.appendChild(
        document.createElementNS("http://www.w3.org/2000/svg", "path"),
      );
      svg.appendChild(group);
      activeStroke = { target: stroke, geometry, group, path };
    }
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!dragStart) return;
    event.preventDefault();
    event.stopPropagation();
    if (tool === "marquee") {
      const rect = normalizeRect(dragStart.x, dragStart.y, event.clientX, event.clientY);
      marqueeBox.style.display = "none";
      if (isUsableRect(rect)) {
        const found = selectElementsInRect(rect);
        if (found === 0) {
          const region: PreviewAnnotationRegionTarget = { id: nextId("region"), rect };
          regions.push(region);
          const regionBox = createBox(
            PRIMARY,
            "color-mix(in srgb, var(--t3-primary) 6%, transparent)",
          );
          regionBox.setAttribute("data-region-id", region.id);
          positionBox(regionBox, rect);
          root.appendChild(regionBox);
        }
      }
    } else if (tool === "draw" && activeStroke) {
      if (activeStroke.target.points.length > 1) strokes.push(activeStroke.target);
      else activeStroke.group.remove();
      activeStroke = null;
    }
    dragStart = null;
    updateStatus();
  };

  const onClick = (event: MouseEvent): void => {
    if (isAnnotationNode(event.target as Element)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const stopAtOverlay = (event: Event): void => event.stopPropagation();
  // Focus moving from the page into the overlay targets the page element, so the host never sees it.
  const onFocusOutToOverlay = (event: FocusEvent): void => {
    if (event.relatedTarget instanceof Element && isAnnotationNode(event.relatedTarget))
      event.stopPropagation();
  };

  // Page popovers and modal dialogs sit in the top layer above any z-index, and a modal makes
  // everything outside it inert, so the overlay is shown last and lives inside the topmost modal.
  // Modals in the order they opened, since DOM order does not say which one blocks the rest.
  const openedModals: Element[] = [];
  const raiseOverlay = (): void => {
    const focused = shadowRoot.activeElement;
    const parent =
      document.activeElement?.closest("dialog:modal") ??
      openedModals.findLast((dialog) => dialog.matches(":modal")) ??
      Array.from(document.querySelectorAll("dialog:modal")).at(-1) ??
      document.documentElement;
    if (host.parentElement !== parent) parent.appendChild(host);
    if (host.matches(":popover-open")) host.hidePopover();
    host.showPopover();
    if (focused instanceof HTMLElement && !focused.matches(":focus"))
      focused.focus({ preventScroll: true });
  };
  const onPageToggle = (event: Event): void => {
    const target = event.target;
    if (target === host) return;
    if (target instanceof HTMLDialogElement) {
      const index = openedModals.indexOf(target);
      if (index !== -1) openedModals.splice(index, 1);
      if (target.matches(":modal")) openedModals.push(target);
    }
    raiseOverlay();
  };
  // Removing an open dialog hides the overlay inside it without a toggle event.
  const detachObserver = new MutationObserver(() => {
    if (!host.isConnected || !host.matches(":popover-open")) raiseOverlay();
  });

  const onPointerOut = (event: PointerEvent): void => {
    if (event.relatedTarget === null) clearHoverOutline();
  };

  const onWindowFocus = (): void => {
    if (editor.style.display !== "none") sendVoice("focus");
  };
  const onWindowBlur = (): void => {
    sendVoice("blur");
    clearHoverOutline();
  };

  const restoreStyles = (): void => {
    for (const target of selected.values()) {
      restoreBaseline(target);
    }
  };

  const teardown = (notifyMain: boolean): void => {
    if (finished) return;
    finished = true;
    rootResizeObserver.disconnect();
    restoreStyles();
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointerout", onPointerOut, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("blur", onWindowBlur);
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onVoiceKeyUp, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", repaint);
    dragHandle.removeEventListener("pointerdown", onEditorPointerDown);
    dragHandle.removeEventListener("pointermove", onEditorPointerMove);
    dragHandle.removeEventListener("pointerup", onEditorPointerUp);
    dragHandle.removeEventListener("pointercancel", onEditorPointerUp);
    for (const type of PAGE_ISOLATED_EVENTS) host.removeEventListener(type, stopAtOverlay);
    window.removeEventListener("toggle", onPageToggle, true);
    detachObserver.disconnect();
    document.documentElement.removeEventListener("focusout", onFocusOutToOverlay);
    if (editorLayoutFrame !== null) window.cancelAnimationFrame(editorLayoutFrame);
    ipcRenderer.off(CANCEL_PICK_CHANNEL, onCancel);
    ipcRenderer.off(ANNOTATION_CAPTURED_CHANNEL, onCaptured);
    ipcRenderer.off(ANNOTATION_MARKERS_CHANNEL, onMarkersUpdated);
    ipcRenderer.off(ANNOTATION_VOICE_STATE_CHANNEL, onVoiceState);
    document.documentElement.removeAttribute("data-t3code-annotation-tool");
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== cursorSheet,
    );
    inputLayer?.remove();
    host.remove();
    activeSession = null;
    if (notifyMain) ipcRenderer.send(ELEMENT_PICKED_CHANNEL, null);
  };

  const onCancel = (): void => teardown(false);
  const onCaptured = (): void => teardown(false);
  const onVoiceKeyUp = (event: KeyboardEvent): void => {
    if (!event.isTrusted || (event.code || event.key) !== voiceKeyCode) return;
    voiceKeyCode = null;
    event.preventDefault();
    event.stopImmediatePropagation();
    sendVoice("key", event);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (handleMarkerEditorKey(event)) return;
    // Only the keyboard drives dictation; a page cannot synthesize the chord or Escape.
    if (voice && event.isTrusted && !event.isComposing && event.keyCode !== 229) {
      if (event.key === "Escape" && voiceBusy) {
        event.preventDefault();
        event.stopImmediatePropagation();
        voiceKeyCode = null;
        pendingVoiceSubmission = null;
        sendVoice("key", event);
        return;
      }
      if (voiceAvailable && editor.style.display !== "none" && isDictationChord(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        voiceKeyCode = event.code || event.key;
        sendVoice("key", event);
        return;
      }
    }
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (hasAnyTargets() || comment.value.trim() !== "") resetCurrentAnnotation();
      else teardown(true);
      return;
    }
    if (shadowRoot.activeElement?.matches("input, textarea, select")) return;
    if (event.key === "v") tool = "select";
    else if (event.key === "r") tool = "marquee";
    else if (event.key === "d") tool = "draw";
    else if (event.key === "e") tool = "erase";
    else return;
    refreshToolButtons();
  };

  // g3code: Esc with an annotation in progress drops just that annotation and stays in the mode.
  const resetCurrentAnnotation = (): void => {
    for (const target of Array.from(selected.values())) removeSelected(target);
    for (const region of regions.splice(0)) {
      root.querySelector(`[data-region-id="${region.id}"]`)?.remove();
    }
    for (const stroke of strokes.splice(0)) {
      svg.querySelector(`[data-stroke-id="${stroke.id}"]`)?.remove();
    }
    comment.value = "";
    resizeComment();
    refreshSubmitLook();
    updateStatus();
  };

  const submitAnnotation = (submission: PreviewAnnotationSubmission): void => {
    if (submission === "send" && !sendEnabled) return;
    if (voicePhase === "preparing") return;
    // Submitting while dictating finishes the recording and submits once the text lands.
    if (voiceBusy) {
      if (pendingVoiceSubmission === null) {
        pendingVoiceSubmission = submission;
        voiceSubmissionReady = false;
        if (voicePhase === "recording") sendVoice("stop");
      }
      return;
    }
    if (pendingCapture || (selected.size === 0 && regions.length === 0 && strokes.length === 0))
      return;
    pendingCapture = true;
    submit.disabled = true;
    submit.replaceChildren(ICON_SPINNER());
    // Snapshot the submitted comment before context lookup lets the user edit it.
    const submittedComment = comment.value.trim();
    const submittedRegions = [...regions];
    const submittedStrokes = [...strokes];
    const submittedStyleChanges = Array.from(styleChanges.values(), (change) => ({ ...change }));
    void Promise.all(
      Array.from(selected.values()).map(async (target) => {
        const element = await captureElement(target.element);
        for (const change of submittedStyleChanges) {
          if (change.targetId === target.id && element.selector !== null) {
            change.selector = element.selector;
          }
        }
        return {
          id: target.id,
          element,
          rect: target.element.isConnected
            ? rectFromDomRect(target.element.getBoundingClientRect())
            : target.rect,
        };
      }),
    )
      .then((elements) => {
        // A late submit must not reach a replacement pick's listener.
        if (finished) return;
        const annotation: PreviewAnnotationPayload = {
          id: nextId("annotation"),
          pageUrl: withoutPreviewAssetToken(location.href, location.origin),
          pageTitle: document.title?.trim() || null,
          comment: submittedComment,
          elements,
          regions: submittedRegions,
          strokes: submittedStrokes,
          styleChanges: submittedStyleChanges,
          screenshot: null,
          createdAt: new Date().toISOString(),
          ...(clickOffset ? { anchor: clickOffset } : {}),
        };
        editor.style.display = "none";
        toolbar.style.display = "none";
        clearHoverOutline();
        // g3code: the screenshot shows the page itself, so every overlay piece (selection boxes
        // and labels, markers, the comment box) is hidden first; only lines drawn on the page stay.
        root.style.visibility = "hidden";
        svg.style.visibility = "visible";
        const screenshotRect = unionRects([
          ...elements.map((target) => target.rect),
          ...submittedRegions.map((region) => region.rect),
          ...submittedStrokes.map((stroke) => stroke.bounds),
        ]);
        // Two frames, so the hidden overlay has been painted before main captures the page.
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => {
            if (finished) return;
            ipcRenderer.send(
              ELEMENT_PICKED_CHANNEL,
              annotation,
              screenshotRect,
              submission === "send" && !sendEnabled ? "attach" : submission,
              // Main crops a viewport capture, whose pixels are CSS px × this.
              window.devicePixelRatio,
            );
          }),
        );
      })
      .catch(() => {
        teardown(true);
      });
  };
  submit.addEventListener("click", (event) => {
    if (event.isTrusted) submitAnnotation("attach");
  });
  const handleOverlayKey = (event: KeyboardEvent): void => {
    if (handleMarkerEditorKey(event) || (editingMarker && event.type === "keydown")) return;
    if (event.type === "keyup") onVoiceKeyUp(event);
    if (event.type !== "keydown") return;
    onKeyDown(event);
    if (event.cancelBubble) return;
    const submission =
      shadowRoot.activeElement === comment ? resolveAnnotationSubmission(event, sendEnabled) : null;
    if (!submission) return;
    event.preventDefault();
    submitAnnotation(submission);
  };

  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: false });
  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: false });
  window.addEventListener("pointerup", onPointerUp, { capture: true, passive: false });
  window.addEventListener("pointerout", onPointerOut, { capture: true, passive: true });
  window.addEventListener("click", onClick, { capture: true, passive: false });
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("keydown", onKeyDown, { capture: true });
  window.addEventListener("keyup", onVoiceKeyUp, { capture: true });
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("resize", repaint, { passive: true });
  // Bubble phase, so the overlay's own handlers still see these events.
  for (const type of PAGE_ISOLATED_EVENTS)
    host.addEventListener(type, stopAtOverlay, { passive: true });
  document.documentElement.addEventListener("focusout", onFocusOutToOverlay);
  ipcRenderer.on(CANCEL_PICK_CHANNEL, onCancel);
  ipcRenderer.on(ANNOTATION_CAPTURED_CHANNEL, onCaptured);
  ipcRenderer.on(ANNOTATION_MARKERS_CHANNEL, onMarkersUpdated);
  if (voice) ipcRenderer.on(ANNOTATION_VOICE_STATE_CHANNEL, onVoiceState);
  if (inputLayer) {
    document.documentElement.appendChild(inputLayer);
    inputLayer.focus({ preventScroll: true });
  }
  raiseOverlay();
  window.addEventListener("toggle", onPageToggle, true);
  detachObserver.observe(document.documentElement, { childList: true, subtree: true });
  rootResizeObserver.observe(document.documentElement);
  refreshToolButtons();
  updateStatus();
  sendVoice(document.hasFocus() ? "focus" : "sync");
  activeSession = {
    teardown,
    applyTheme: (theme) => applyAnnotationTheme(host, theme),
    setSendEnabled: (enabled) => {
      sendEnabled = enabled;
      updateSendHint();
    },
    handleOverlayKey,
  };
}

ipcRenderer.on(
  START_PICK_CHANNEL,
  (
    _event,
    theme: DesktopPreviewAnnotationTheme | undefined,
    sendEnabled?: boolean,
    voice?: DesktopPreviewAnnotationVoiceConfig,
    markers?: ReadonlyArray<PreviewAnnotationMarker>,
  ) => {
    if (theme) annotationTheme = theme;
    startAnnotation(sendEnabled === true, voice, markers ?? []);
  },
);
ipcRenderer.on(ANNOTATION_SEND_ENABLED_CHANNEL, (_event, enabled: boolean) => {
  activeSession?.setSendEnabled(enabled === true);
});
ipcRenderer.on(ANNOTATION_THEME_CHANNEL, (_event, theme: DesktopPreviewAnnotationTheme) => {
  annotationTheme = theme;
  recordingCursor?.setTheme(theme);
  activeSession?.applyTheme(theme);
});
ipcRenderer.on(CANCEL_PICK_CHANNEL, () => activeSession?.teardown(false));
