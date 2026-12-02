import type { ContextMenuItem, KeybindingCommand } from "@t3tools/contracts";

import { shortcutForCommand } from "../keybindings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";

/**
 * g3code: adds each item's keyboard shortcut, looked up from the current keybindings, so
 * context menus show it at the end of the row. Items without a command, or whose command has no
 * shortcut, are left as they are.
 */
export function withMenuShortcuts<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  commands: Partial<Record<T, KeybindingCommand>>,
  keybindings = appAtomRegistry.get(primaryServerKeybindingsAtom),
): ContextMenuItem<T>[] {
  return items.map((item) => {
    const command = commands[item.id];
    const shortcut = command ? shortcutForCommand(keybindings, command) : null;
    return {
      ...item,
      ...(shortcut ? { shortcut } : {}),
      ...(item.children
        ? { children: withMenuShortcuts(item.children, commands, keybindings) }
        : {}),
    };
  });
}
