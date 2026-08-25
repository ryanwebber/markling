import { describe, expect, test, vi } from "vitest";

import { createHarness, SAMPLE_FILES } from "../test/harness.ts";
import { COMMAND_IDS, createCommands } from "./app-commands.ts";
import {
  bindingOfEvent,
  createCommandRegistry,
  normalizeBinding,
  type Command,
  type CommandRegistry,
} from "./commands.ts";
import { initialSession, type Session } from "./session.ts";
import { DEFAULT_ZOOM, ZOOM_MAX, ZOOM_MIN } from "./zoom.ts";

/** A registry over fixed state, for testing the mechanism in isolation. */
function registryOver(state: Session = initialSession()): CommandRegistry {
  return createCommandRegistry({ state: () => state });
}

function command(overrides: Partial<Command<never>> = {}): Command<never> {
  return {
    id: "test.command",
    label: "Test",
    run: () => {},
    ...overrides,
  };
}

describe("normalizeBinding", () => {
  test("canonicalizes modifier order and case", () => {
    // So `Shift+Mod+O` and `mod+shift+o` are one binding, not two.
    expect(normalizeBinding("Shift+Mod+O")).toBe(normalizeBinding("mod+shift+o"));
  });

  test("treats cmd and ctrl as mod", () => {
    // One declaration works on both platforms.
    expect(normalizeBinding("cmd+o")).toBe("mod+o");
    expect(normalizeBinding("ctrl+o")).toBe("mod+o");
  });

  test("keeps alt distinct", () => {
    expect(normalizeBinding("mod+alt+o")).toBe("mod+alt+o");
    expect(normalizeBinding("mod+o")).not.toBe(normalizeBinding("mod+alt+o"));
  });

  test("handles a bare key", () => {
    expect(normalizeBinding("Escape")).toBe("escape");
  });
});

describe("bindingOfEvent", () => {
  test("derives the same form as normalizeBinding", () => {
    const event = { key: "O", metaKey: true, shiftKey: true };
    expect(bindingOfEvent(event)).toBe(normalizeBinding("mod+shift+o"));
  });

  test("ctrl and meta both map to mod", () => {
    const ctrl = { key: "o", ctrlKey: true };
    const meta = { key: "o", metaKey: true };
    expect(bindingOfEvent(ctrl)).toBe(bindingOfEvent(meta));
  });

  test("folds the plus glyph onto the unshifted key", () => {
    // ⌘+ is physically ⌘⇧= on a US layout, so the event arrives as `shiftKey` with
    // `key: "+"`. Both spellings have to reach one `mod+=` command.
    expect(bindingOfEvent({ key: "+", metaKey: true, shiftKey: true })).toBe("mod+=");
    expect(bindingOfEvent({ key: "=", metaKey: true })).toBe("mod+=");
  });

  test("folds an unshifted plus too", () => {
    // A numpad `+` and a German layout both report `+` without shift. Neither should
    // become a binding nothing declares.
    expect(bindingOfEvent({ key: "+", metaKey: true })).toBe("mod+=");
  });

  test("folds underscore onto the minus key", () => {
    expect(bindingOfEvent({ key: "_", metaKey: true, shiftKey: true })).toBe("mod+-");
    expect(bindingOfEvent({ key: "-", metaKey: true })).toBe("mod+-");
  });

  test("leaves other shifted keys alone", () => {
    // The aliasing is deliberately limited to the zoom pair — a general table would
    // make `mod+shift+/` and `mod+?` collide.
    expect(bindingOfEvent({ key: "?", metaKey: true, shiftKey: true })).toBe(
      "mod+shift+?",
    );
  });
});

describe("registration", () => {
  test("registers and retrieves by id", () => {
    const registry = registryOver();
    registry.register(command({ id: "a" }));
    expect(registry.get("a")?.id).toBe("a");
  });

  test("rejects a duplicate id", () => {
    // Two features silently fighting over one verb is worse than a loud failure.
    const registry = registryOver();
    registry.register(command({ id: "a" }));
    expect(() => registry.register(command({ id: "a" }))).toThrow(/duplicate/i);
  });

  test("rejects a conflicting binding", () => {
    const registry = registryOver();
    registry.register(command({ id: "a", binding: "mod+k" }));
    expect(() =>
      registry.register(command({ id: "b", binding: "mod+k" })),
    ).toThrow(/already bound/i);
  });

  test("detects a conflict across equivalent spellings", () => {
    const registry = registryOver();
    registry.register(command({ id: "a", binding: "cmd+shift+p" }));
    expect(() =>
      registry.register(command({ id: "b", binding: "Shift+Ctrl+P" })),
    ).toThrow(/already bound/i);
  });

  test("all() preserves registration order", () => {
    const registry = registryOver();
    registry.register(command({ id: "a" }), command({ id: "b" }));
    expect(registry.all().map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("invoke", () => {
  test("runs the command and reports handled", () => {
    const run = vi.fn();
    const registry = registryOver();
    registry.register(command({ id: "a", run }));

    expect(registry.invoke("a")).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  test("an unknown id reports unhandled", () => {
    // Lets a keydown handler decide whether to preventDefault.
    expect(registryOver().invoke("nope")).toBe(false);
  });

  test("a disabled command does not run and reports unhandled", () => {
    const run = vi.fn();
    const registry = registryOver();
    registry.register(command({ id: "a", enabled: () => false, run }));

    expect(registry.invoke("a")).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  test("passes the target through to run", () => {
    const run = vi.fn();
    const registry = registryOver();
    registry.register(command({ id: "a", run }));

    registry.invoke("a", { path: "/w/a.md" });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ target: { path: "/w/a.md" } }),
    );
  });

  test("reads state at invocation time, not registration time", () => {
    // Commands are registered once at boot; their `enabled` must see fresh state.
    let state = initialSession();
    const registry = createCommandRegistry({ state: () => state });
    registry.register(
      command({ id: "a", enabled: ({ state: s }) => s.roots.length > 0 }),
    );

    expect(registry.isEnabled("a")).toBe(false);
    state = { ...state, roots: [{ kind: "file", path: "/a.md", name: "a.md" }] };
    expect(registry.isEnabled("a")).toBe(true);
  });

  test("a throwing command does not propagate", async () => {
    // A failed command must not break the keydown handler for later keystrokes.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const registry = registryOver();
    registry.register(
      command({
        id: "a",
        run: () => {
          throw new Error("boom");
        },
      }),
    );

    expect(() => registry.invoke("a")).not.toThrow();
    await Promise.resolve();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test("a rejecting async command is caught", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const registry = registryOver();
    registry.register(command({ id: "a", run: () => Promise.reject(new Error("boom")) }));

    registry.invoke("a");
    await Promise.resolve();
    await Promise.resolve();

    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("handleKey", () => {
  test("runs the bound command", () => {
    const run = vi.fn();
    const registry = registryOver();
    registry.register(command({ id: "a", binding: "mod+k", run }));

    const handled = registry.handleKey(
      { key: "k", metaKey: true },
    );

    expect(handled).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  test("reports unhandled for an unbound key", () => {
    expect(
      registryOver().handleKey({ key: "q", metaKey: true }),
    ).toBe(false);
  });

  test("does not match when a modifier is missing", () => {
    const registry = registryOver();
    registry.register(command({ id: "a", binding: "mod+k" }));

    expect(registry.handleKey({ key: "k" })).toBe(false);
  });

  test("distinguishes shifted from unshifted bindings", () => {
    const plain = vi.fn();
    const shifted = vi.fn();
    const registry = registryOver();
    registry.register(
      command({ id: "a", binding: "mod+o", run: plain }),
      command({ id: "b", binding: "mod+shift+o", run: shifted }),
    );

    registry.handleKey(
      { key: "O", metaKey: true, shiftKey: true },
    );

    expect(shifted).toHaveBeenCalledOnce();
    expect(plain).not.toHaveBeenCalled();
  });

  test("a disabled bound command reports unhandled", () => {
    // So the key falls through to the browser instead of being swallowed.
    const registry = registryOver();
    registry.register(command({ id: "a", binding: "mod+k", enabled: () => false }));

    expect(
      registry.handleKey({ key: "k", metaKey: true }),
    ).toBe(false);
  });
});

describe("forSurface", () => {
  test("filters by declared surface", () => {
    const registry = registryOver();
    registry.register(
      command({ id: "a", surfaces: ["toolbar"] }),
      command({ id: "b", surfaces: ["sidebarContext"] }),
      command({ id: "c" }),
    );

    expect(registry.forSurface("toolbar").map((c) => c.id)).toEqual(["a"]);
  });

  test("omits disabled commands", () => {
    const registry = registryOver();
    registry.register(
      command({ id: "a", surfaces: ["toolbar"], enabled: () => false }),
    );

    expect(registry.forSurface("toolbar")).toHaveLength(0);
  });

  test("passes the target to enabled predicates", () => {
    const registry = registryOver();
    registry.register(
      command({
        id: "a",
        surfaces: ["sidebarContext"],
        enabled: ({ target }) => (target as { ok: boolean }).ok,
      }),
    );

    expect(registry.forSurface("sidebarContext", { ok: false })).toHaveLength(0);
    expect(registry.forSurface("sidebarContext", { ok: true })).toHaveLength(1);
  });
});

describe("app commands", () => {
  /** Wire the real commands over a real session. */
  async function setup() {
    const h = createHarness({ files: SAMPLE_FILES });
    const copied: string[] = [];
    const registry = createCommandRegistry({ state: () => h.state() });
    registry.register(
      ...createCommands({
        actions: h.actions,
        copyText: async (text) => void copied.push(text),
      }),
    );
    return { h, registry, copied };
  }

  test("every command has a unique id and registers cleanly", async () => {
    // The registry throws on duplicates, so reaching this point is the assertion.
    const { registry } = await setup();
    expect(registry.all().length).toBeGreaterThan(0);
  });

  test("back is disabled until there is history", async () => {
    const { h, registry } = await setup();
    expect(registry.isEnabled(COMMAND_IDS.goBack)).toBe(false);

    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");

    expect(registry.isEnabled(COMMAND_IDS.goBack)).toBe(true);
  });

  test("back navigates when invoked", async () => {
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");

    registry.invoke(COMMAND_IDS.goBack);
    await h.flush();
    await h.flush();

    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("toggle sidebar is disabled with nothing open", async () => {
    const { registry } = await setup();
    expect(registry.isEnabled(COMMAND_IDS.toggleSidebar)).toBe(false);
  });

  test("toggle sidebar flips the flag", async () => {
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w"]);

    registry.invoke(COMMAND_IDS.toggleSidebar);
    await h.flush();

    expect(h.state().ui.sidebarCollapsed).toBe(true);
  });

  test("copy path copies the absolute path", async () => {
    const { h, registry, copied } = await setup();
    await h.actions.openPaths(["/w"]);

    registry.invoke(COMMAND_IDS.copyPath, { path: "/w/notes.md", kind: "file", rootPath: "/w" });
    await h.flush();

    expect(copied).toEqual(["/w/notes.md"]);
  });

  test("copy relative path is relative to the containing root", async () => {
    const { h, registry, copied } = await setup();
    await h.actions.openPaths(["/w"]);

    registry.invoke(COMMAND_IDS.copyRelativePath, {
      path: "/w/guide/getting-started.md",
      kind: "file",
      rootPath: "/w",
    });
    await h.flush();

    expect(copied).toEqual(["guide/getting-started.md"]);
  });

  test("copy relative path is disabled for a lone file root", async () => {
    // There's no meaningful relative form without a folder to be relative to.
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w/notes.md"]);

    expect(
      registry.isEnabled(COMMAND_IDS.copyRelativePath, {
        path: "/w/notes.md",
        kind: "file",
        rootPath: "/w/notes.md",
      }),
    ).toBe(false);
  });

  test("close is enabled for a root row but not a nested file", async () => {
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w"]);

    expect(
      registry.isEnabled(COMMAND_IDS.closeRoot, { path: "/w", kind: "dir", rootPath: "/w" }),
    ).toBe(true);
    expect(
      registry.isEnabled(COMMAND_IDS.closeRoot, {
        path: "/w/notes.md",
        kind: "file",
        rootPath: "/w",
      }),
    ).toBe(false);
  });

  test("close removes the root", async () => {
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w"]);

    registry.invoke(COMMAND_IDS.closeRoot, { path: "/w", kind: "dir", rootPath: "/w" });
    await h.flush();
    await h.flush();

    expect(h.state().roots).toHaveLength(0);
  });

  test("the sidebar context menu offers path commands", async () => {
    const { h, registry } = await setup();
    await h.actions.openPaths(["/w"]);

    const ids = registry
      .forSurface("sidebarContext", { path: "/w/notes.md", kind: "file", rootPath: "/w" })
      .map((c) => c.id);

    expect(ids).toContain(COMMAND_IDS.copyPath);
    expect(ids).toContain(COMMAND_IDS.copyRelativePath);
  });

  test("zoom in steps up from the unzoomed default", async () => {
    const { h, registry } = await setup();

    registry.invoke(COMMAND_IDS.zoomIn);
    await h.flush();

    expect(h.state().settings.zoom).toBe(110);
  });

  test("zoom out steps down from the unzoomed default", async () => {
    const { h, registry } = await setup();

    registry.invoke(COMMAND_IDS.zoomOut);
    await h.flush();

    expect(h.state().settings.zoom).toBe(90);
  });

  test("zoom in is disabled at the maximum", async () => {
    // A menu item that does nothing is worse than one greyed out.
    const { h, registry } = await setup();
    await h.actions.setZoom(ZOOM_MAX);

    expect(registry.isEnabled(COMMAND_IDS.zoomIn)).toBe(false);
    expect(registry.isEnabled(COMMAND_IDS.zoomOut)).toBe(true);
  });

  test("zoom out is disabled at the minimum", async () => {
    const { h, registry } = await setup();
    await h.actions.setZoom(ZOOM_MIN);

    expect(registry.isEnabled(COMMAND_IDS.zoomOut)).toBe(false);
    expect(registry.isEnabled(COMMAND_IDS.zoomIn)).toBe(true);
  });

  test("actual size is enabled whenever an override exists", async () => {
    // Gated on the override's *presence*, not on the level differing from 100. Stepping
    // down to 100 leaves an inline `--mk-zoom: 100%` on the root, which would suppress a
    // theme's own zoom — so the command that clears it has to stay reachable there.
    const { h, registry } = await setup();
    expect(registry.isEnabled(COMMAND_IDS.zoomReset)).toBe(false);

    await h.actions.setZoom(150);
    expect(registry.isEnabled(COMMAND_IDS.zoomReset)).toBe(true);

    await h.actions.setZoom(DEFAULT_ZOOM);
    expect(registry.isEnabled(COMMAND_IDS.zoomReset)).toBe(true);

    await h.actions.setZoom(null);
    expect(registry.isEnabled(COMMAND_IDS.zoomReset)).toBe(false);
  });

  test("actual size clears the override rather than setting 100", async () => {
    // Null is what lets a theme's own --mk-zoom apply again.
    const { h, registry } = await setup();
    await h.actions.setZoom(150);

    registry.invoke(COMMAND_IDS.zoomReset);
    await h.flush();

    expect(h.state().settings.zoom).toBeNull();
  });

  test("the zoom shortcuts reach their commands", async () => {
    // The whole point of the key aliasing: ⌘+ (⌘⇧= physically) and ⌘= are one verb.
    const { h, registry } = await setup();

    expect(registry.handleKey({ key: "+", metaKey: true, shiftKey: true })).toBe(true);
    await h.flush();
    expect(h.state().settings.zoom).toBe(110);

    expect(registry.handleKey({ key: "-", metaKey: true })).toBe(true);
    await h.flush();
    expect(h.state().settings.zoom).toBe(DEFAULT_ZOOM);

    expect(registry.handleKey({ key: "0", metaKey: true })).toBe(true);
    await h.flush();
    expect(h.state().settings.zoom).toBeNull();
  });
});
