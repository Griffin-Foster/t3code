import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const { menu } = vi.hoisted(() => ({
  menu: { template: [] as Electron.MenuItemConstructorOptions[] },
}));

vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
      menu.template = template;
      return { popup: (options: Electron.PopupOptions) => options.callback?.() };
    },
  },
}));

import * as ElectronMenu from "./ElectronMenu.ts";

describe("ElectronMenu", () => {
  it.effect("shows ampersands in labels instead of reading them as mnemonics", () =>
    Effect.gen(function* () {
      const electronMenu = yield* ElectronMenu.make;
      yield* electronMenu.showContextMenu({
        window: { webContents: { getZoomFactor: () => 1 } } as Electron.BrowserWindow,
        items: [
          { id: "filter", label: "Filter by R&D" },
          { id: "more", label: "A&B", children: [{ id: "child", label: "C && D" }] },
        ],
        position: Option.none(),
        source: Option.none(),
      });

      assert.deepEqual(
        menu.template.map((item) => item.label),
        ["Filter by R&&D", "A&&B"],
      );
      const submenu = menu.template[1]!.submenu as Electron.MenuItemConstructorOptions[];
      assert.equal(submenu[0]!.label, "C &&&& D");
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});

describe("shortcutToAccelerator", () => {
  const shortcut = (
    key: string,
    mods: Partial<Record<"meta" | "ctrl" | "shift" | "alt" | "mod", boolean>>,
  ) => ({
    key,
    metaKey: mods.meta === true,
    ctrlKey: mods.ctrl === true,
    shiftKey: mods.shift === true,
    altKey: mods.alt === true,
    modKey: mods.mod === true,
  });

  it("uses Command for mod on macOS and Ctrl elsewhere", () => {
    assert.strictEqual(
      ElectronMenu.shortcutToAccelerator(shortcut("s", { mod: true, shift: true }), "darwin"),
      "Shift+Command+S",
    );
    assert.strictEqual(
      ElectronMenu.shortcutToAccelerator(shortcut("s", { mod: true, shift: true }), "linux"),
      "Ctrl+Shift+S",
    );
  });

  it("names special keys the way Electron expects", () => {
    assert.strictEqual(
      ElectronMenu.shortcutToAccelerator(shortcut("arrowup", { alt: true }), "darwin"),
      "Alt+Up",
    );
    assert.strictEqual(
      ElectronMenu.shortcutToAccelerator(shortcut(" ", { ctrl: true }), "darwin"),
      "Ctrl+Space",
    );
    assert.strictEqual(ElectronMenu.shortcutToAccelerator(shortcut("f5", {}), "darwin"), "F5");
  });

  it("skips keys a native menu can't show", () => {
    assert.strictEqual(
      ElectronMenu.shortcutToAccelerator(shortcut("é", { mod: true }), "darwin"),
      null,
    );
  });
});
