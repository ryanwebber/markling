/**
 * The Rust menu bar and the JS command registry must agree.
 *
 * Two independent lists name the same verbs: `menu.rs` declares menu items by command id,
 * and `app-commands.ts` declares the commands. A mismatch is silent in the worst way — the
 * menu item appears, shows its keybinding, and does *nothing* when clicked, because
 * `registry.invoke(id)` finds no command. Nothing logs, nothing throws.
 *
 * This reads the Rust source and checks both directions. Cross-language guards are usually
 * a smell, but here the alternative is a shared manifest neither language can natively
 * consume, and the cost of drift is a menu that lies.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { COMMAND_IDS } from "./app-commands.ts";
import { createCommands } from "./app-commands.ts";
import type { SessionActions } from "./session.ts";

const MENU_RS = readFileSync("src-tauri/src/menu.rs", "utf8");

/** Command ids the Rust menu declares, from its `item(...)`/`plain(...)` entries. */
function menuIds(): string[] {
  const source = MENU_RS.replace(/\/\/.*$/gm, "");
  return [...source.matchAll(/(?:item|plain)\(\s*"([^"]+)"/g)].map((m) => m[1]);
}

/** Every command the app registers, with stub dependencies. */
function registered() {
  return createCommands({
    // Only ids and surfaces are under test, so the actions are never called.
    actions: {} as SessionActions,
    copyText: async () => {},
    openPalette: () => {},
    openFind: () => {},
    openOutline: () => {},
  });
}

describe("menu / command agreement", () => {
  test("the Rust source is readable and non-trivial", () => {
    // Guards the guard: a regex that silently matched nothing would make every assertion
    // below vacuously true.
    expect(menuIds().length).toBeGreaterThan(5);
  });

  test("every menu item names a real command", () => {
    // The failure this prevents: a menu item that appears, shows its accelerator, and does
    // nothing when clicked.
    //
    // Widened to `string`, since the whole point is comparing against ids read from
    // another language — a literal-union `Set` would reject the lookup at compile time.
    const known = new Set<string>(Object.values(COMMAND_IDS));

    for (const id of menuIds()) {
      expect(known.has(id), `menu.rs declares "${id}", which is not in COMMAND_IDS`).toBe(
        true,
      );
    }
  });

  test("every menu item's command declares the menu surface", () => {
    // Enablement is pushed from `menuEnablement`, which only walks commands carrying the
    // `menu` surface. A command in the menu but without the surface would never be
    // enabled or disabled — it would stay enabled forever, including when it can't run.
    const commands = new Map(registered().map((c) => [c.id, c]));

    for (const id of menuIds()) {
      const command = commands.get(id);
      expect(command, `no command registered for menu item "${id}"`).toBeDefined();
      expect(
        command?.surfaces?.includes("menu"),
        `"${id}" is in the menu but doesn't declare the "menu" surface, so its enabled state would never be pushed`,
      ).toBe(true);
    }
  });

  test("every menu-surface command appears in the menu", () => {
    // The other direction: a command claiming the surface but absent from `menu.rs` gets
    // its enablement pushed to an id Rust doesn't know, which is silently dropped.
    const inMenu = new Set(menuIds());

    for (const command of registered()) {
      if (!command.surfaces?.includes("menu")) continue;
      expect(
        inMenu.has(command.id),
        `"${command.id}" declares the "menu" surface but no item in menu.rs uses it`,
      ).toBe(true);
    }
  });

  test("accelerators agree with the commands' own keybindings", () => {
    // Two declarations of one shortcut: `binding: "mod+e"` drives the in-app key handler,
    // and `CmdOrCtrl+E` is what the OS renders in the menu. If they disagree, the menu
    // shows a keybinding that does something else — or nothing.
    const source = MENU_RS.replace(/\/\/.*$/gm, "");
    const accelerators = new Map(
      [...source.matchAll(/item\(\s*"([^"]+)",\s*"[^"]*",\s*"([^"]+)"/g)].map((m) => [
        m[1],
        m[2],
      ]),
    );

    for (const command of registered()) {
      const accelerator = accelerators.get(command.id);
      if (accelerator === undefined || !command.binding) continue;

      expect(
        normalizeAccelerator(accelerator),
        `"${command.id}": menu shows ${accelerator} but the command is bound to ${command.binding}`,
      ).toBe(normalizeBindingForComparison(command.binding));
    }
  });
});

/** `CmdOrCtrl+Shift+O` -> `mod+shift+o`, for comparison with a command's binding. */
function normalizeAccelerator(accelerator: string): string {
  // Rust string escapes are still present, since this was read from source rather than
  // compiled: `"CmdOrCtrl+\\"` is a single backslash in the built binary.
  const cleaned = accelerator.replace(/\\\\/g, "\\");

  // Split on the *last* `+`, mirroring muda's own parser. `CmdOrCtrl++` declares `+` as
  // the key, so splitting on every separator would read the key as empty and compare a
  // truncated `mod+` against the command's binding.
  const cut = cleaned.lastIndexOf("+");
  const rawKey = cleaned.slice(cut + 1);
  const [modifiers, key] =
    rawKey === ""
      ? [cleaned.slice(0, cut).replace(/\++$/, ""), "+"]
      : [cleaned.slice(0, cut), rawKey];

  const parts = modifiers.toLowerCase().split("+");
  return [
    parts.some((p) => p.startsWith("cmdorctrl") || p.startsWith("commandorc"))
      ? "mod"
      : "",
    parts.includes("alt") || parts.includes("option") ? "alt" : "",
    parts.includes("shift") ? "shift" : "",
    // The menu spells zoom-in as `+` because that's the glyph macOS should render; the
    // command declares `=`, the unshifted key an event actually reports. Folded here so
    // the pair compares equal — the same aliasing `bindingOfEvent` does at runtime.
    MENU_KEY_ALIASES[key.toLowerCase()] ?? key.toLowerCase(),
  ]
    .filter(Boolean)
    .join("+");
}

/**
 * Menu key spellings that intentionally differ from the command's binding.
 *
 * Only the shifted-punctuation pair: the menu shows the glyph, the binding names the
 * physical key. Kept as a table rather than special-cased inline so adding another such
 * pair means adding a line, and so the divergence is visible rather than implied.
 */
const MENU_KEY_ALIASES: Readonly<Record<string, string>> = { "+": "=" };

/** The same canonical form, from a command's `mod+shift+o` binding. */
function normalizeBindingForComparison(binding: string): string {
  const parts = binding.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  return [
    parts.includes("mod") ? "mod" : "",
    parts.includes("alt") ? "alt" : "",
    parts.includes("shift") ? "shift" : "",
    key,
  ]
    .filter(Boolean)
    .join("+");
}
