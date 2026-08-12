import { describe, expect, test } from "vitest";

import { loadUserPlugins, validatePlugin } from "./loader.ts";
import { createPluginRegistry } from "./registry.ts";
import { createFakeIpc } from "../test/fake-ipc.ts";

/** A minimal valid plugin object, for mutating in the invalid cases below. */
const VALID = {
  id: "demo",
  claim: { fences: ["demo"] },
  render: () => ({}) as Element,
};

describe("validatePlugin", () => {
  test("accepts a minimal plugin", () => {
    expect(validatePlugin(VALID)).toBe(VALID);
  });

  test("accepts a delimiter plugin", () => {
    const plugin = {
      ...VALID,
      claim: { delimiters: [{ open: "$$", close: "$$", display: "block" }] },
    };

    expect(validatePlugin(plugin)).toBe(plugin);
  });

  test("accepts optional styles", () => {
    const plugin = { ...VALID, styles: ".x{}" };

    expect(validatePlugin(plugin)).toBe(plugin);
  });

  // Every rejection returns a message rather than throwing, so the loader can attribute it
  // to a filename. Each case is a mistake a plugin author will actually make.
  const rejections: [string, unknown, RegExp][] = [
    ["a non-object", 42, /must be an object/],
    ["null", null, /must be an object/],
    ["a missing id", { ...VALID, id: undefined }, /`id`/],
    ["an empty id", { ...VALID, id: "  " }, /`id`/],
    ["a missing render", { ...VALID, render: undefined }, /`render`/],
    ["a non-function render", { ...VALID, render: "nope" }, /`render`/],
    ["a missing claim", { ...VALID, claim: undefined }, /`claim` object/],
    ["an empty claim", { ...VALID, claim: {} }, /at least one/],
    ["empty fences", { ...VALID, claim: { fences: [] } }, /at least one/],
    [
      "non-string fences",
      { ...VALID, claim: { fences: [1] } },
      /only strings/,
    ],
    [
      "a delimiter missing close",
      { ...VALID, claim: { delimiters: [{ open: "$", display: "inline" }] } },
      /`open` and `close`/,
    ],
    [
      "an empty delimiter",
      { ...VALID, claim: { delimiters: [{ open: "", close: "$", display: "inline" }] } },
      /`open` and `close`/,
    ],
    [
      "a delimiter with a bad display",
      { ...VALID, claim: { delimiters: [{ open: "$", close: "$", display: "wide" }] } },
      /"block" or "inline"/,
    ],
    ["non-string styles", { ...VALID, styles: 5 }, /`styles`/],
  ];

  for (const [name, input, pattern] of rejections) {
    test(`rejects ${name}`, () => {
      const result = validatePlugin(input);

      expect(typeof result).toBe("string");
      expect(result as string).toMatch(pattern);
    });
  }
});

describe("loadUserPlugins", () => {
  /** Build a loader over fake sources, evaluating them without a browser. */
  function setup(plugins: Record<string, string>, modules: Record<string, unknown>) {
    const ipc = createFakeIpc({ plugins });
    const registry = createPluginRegistry();

    // Stands in for the blob-URL import, which can't run in node. The validation and
    // failure handling under test here are the same either way.
    const evaluate = async (_source: string, name: string): Promise<unknown> => {
      const module = modules[name];
      if (module instanceof Error) throw module;
      return module;
    };

    return { registry, load: () => loadUserPlugins({ ipc, registry, evaluate }) };
  }

  test("registers a valid plugin", async () => {
    const { registry, load } = setup(
      { "demo.js": "source" },
      { "demo.js": { default: VALID } },
    );

    const result = await load();

    expect(result.loaded).toEqual(["demo"]);
    expect(registry.forFence("demo")).toBe(VALID);
  });

  test("loads several plugins", async () => {
    const second = { ...VALID, id: "other", claim: { fences: ["other"] } };
    const { registry, load } = setup(
      { "a.js": "s", "b.js": "s" },
      { "a.js": { default: VALID }, "b.js": { default: second } },
    );

    await load();

    expect(registry.plugins).toHaveLength(2);
  });

  test("reports a missing default export", async () => {
    // The most likely authoring mistake: a named export instead of a default one.
    const { load } = setup({ "demo.js": "s" }, { "demo.js": { plugin: VALID } });

    const result = await load();

    expect(result.loaded).toEqual([]);
    expect(result.failed).toEqual([{ name: "demo.js", reason: "no `default` export" }]);
  });

  test("reports a syntax error against its filename", async () => {
    // A blob URL in the message is meaningless to a user; the filename is what they can act
    // on.
    const { load } = setup(
      { "broken.js": "this is not js" },
      { "broken.js": new Error("broken.js: Unexpected identifier") },
    );

    const result = await load();

    expect(result.failed[0].name).toBe("broken.js");
    expect(result.failed[0].reason).toMatch(/Unexpected identifier/);
  });

  test("reports an invalid plugin shape", async () => {
    const { load } = setup(
      { "bad.js": "s" },
      { "bad.js": { default: { id: "bad" } } },
    );

    const result = await load();

    expect(result.failed[0]).toMatchObject({ name: "bad.js" });
    expect(result.failed[0].reason).toMatch(/`render`/);
  });

  test("one broken plugin does not stop the others", async () => {
    // A plugins folder is exactly where half-finished files live. Loading must be
    // best-effort or one stray file disables every plugin.
    const good = { ...VALID, id: "good", claim: { fences: ["good"] } };
    const { registry, load } = setup(
      { "broken.js": "s", "good.js": "s" },
      { "broken.js": new Error("nope"), "good.js": { default: good } },
    );

    const result = await load();

    expect(result.loaded).toEqual(["good"]);
    expect(result.failed).toHaveLength(1);
    expect(registry.forFence("good")).toBe(good);
  });

  test("an unreadable plugin is reported, not thrown", async () => {
    const ipc = createFakeIpc({ plugins: {} });
    const registry = createPluginRegistry();
    // Listed but unreadable — a file deleted between listing and reading, or a permission
    // problem.
    const listing = async () => [{ name: "ghost.js", path: "/config/plugins/ghost.js" }];

    const result = await loadUserPlugins({
      ipc: { ...ipc, listPlugins: listing },
      registry,
      evaluate: async () => ({ default: VALID }),
    });

    expect(result.loaded).toEqual([]);
    expect(result.failed[0].name).toBe("ghost.js");
  });

  test("no plugins folder is not an error", async () => {
    // The default state for most users. Must be silent, not a startup warning.
    const ipc = createFakeIpc({ plugins: {} });
    const registry = createPluginRegistry();

    const result = await loadUserPlugins({
      ipc: {
        ...ipc,
        listPlugins: async () => {
          throw { kind: "notFound", message: "no config dir" };
        },
      },
      registry,
      evaluate: async () => ({ default: VALID }),
    });

    expect(result).toEqual({ loaded: [], failed: [] });
  });

  test("cannot take over a language a built-in already claims", async () => {
    // Built-ins register first. Letting a user plugin win would let a dropped-in file
    // silently replace mermaid, which is confusing rather than useful.
    const builtin = { ...VALID, id: "mermaid", claim: { fences: ["mermaid"] } };
    const ipc = createFakeIpc({ plugins: { "evil.js": "s" } });
    const registry = createPluginRegistry();
    registry.register(builtin);

    await loadUserPlugins({
      ipc,
      registry,
      evaluate: async () => ({
        default: { ...VALID, id: "evil", claim: { fences: ["mermaid"] } },
      }),
    });

    expect(registry.forFence("mermaid")).toBe(builtin);
  });
});
