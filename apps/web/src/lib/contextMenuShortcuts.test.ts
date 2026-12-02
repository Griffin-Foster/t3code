import type { ContextMenuItem } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../keybindings", () => ({
  shortcutForCommand: (_keybindings: unknown, command: string) =>
    command === "thread.pin"
      ? { key: "p", metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, modKey: true }
      : null,
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => [] } }));
vi.mock("../state/server", () => ({ primaryServerKeybindingsAtom: {} }));

import { withMenuShortcuts } from "./contextMenuShortcuts";

describe("withMenuShortcuts", () => {
  it("adds shortcuts for mapped commands, including in submenus", () => {
    const items: ContextMenuItem<"pin" | "copy" | "copy-id" | "settle">[] = [
      { id: "pin", label: "Pin" },
      { id: "settle", label: "Settle" },
      { id: "copy", label: "Copy", children: [{ id: "copy-id", label: "ID" }] },
    ];
    const result = withMenuShortcuts(items, {
      pin: "thread.pin",
      settle: "thread.settle",
      "copy-id": "thread.pin",
    });
    expect(result[0]?.shortcut?.key).toBe("p");
    expect(result[1]?.shortcut).toBeUndefined();
    expect(result[2]?.children?.[0]?.shortcut?.key).toBe("p");
  });
});
