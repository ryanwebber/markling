/**
 * The mermaid plugin.
 *
 * @vitest-environment jsdom
 *
 * Deliberately does *not* test a successful render. Mermaid measures text with
 * `getBBox()` to lay out a diagram, and jsdom has no layout engine — so a real render
 * throws `text2.getBBox is not a function` here regardless of whether our code is
 * correct. Asserting on that would test jsdom's limitations, not this plugin. (It's also
 * why mermaid can't be moved to a worker: no layout there either.)
 *
 * What *is* meaningful in node: the claim, the parse gate, and cancellation. Visual
 * correctness is verified by opening SAMPLE.md.
 */
import { describe, expect, test } from "vitest";

import { createMermaidPlugin } from "./mermaid.ts";
import type { PluginContext } from "./types.ts";

const THEME: PluginContext["theme"] = {
  dark: false,
  tokens: {
    bg: "#fdfdfc",
    surface: "#f4f4f2",
    text: "#1b1b19",
    muted: "#6d6d68",
    border: "#e2e2de",
    accent: "#3b6ea5",
    fontBody: "sans-serif",
  },
};

function context(signal = new AbortController().signal): PluginContext {
  return { path: "/w/a.md", theme: THEME, signal };
}

describe("claim", () => {
  test("claims the mermaid fence language", () => {
    expect(createMermaidPlugin().claim.fences).toEqual(["mermaid"]);
  });

  test("claims no delimiters", () => {
    // So a mermaid-only setup skips the text-node walk entirely.
    expect(createMermaidPlugin().claim.delimiters).toBeUndefined();
  });

  test("ships styles for the shadow root", () => {
    // Bare `svg` selectors, which are only safe because they're scoped to the root.
    expect(createMermaidPlugin().styles).toContain("svg");
  });
});

describe("failure handling", () => {
  test("rejects invalid diagram source", async () => {
    // The host turns a rejection into "leave the source visible", so this is the path a
    // malformed diagram takes. It must fail rather than resolve with something broken.
    const plugin = createMermaidPlugin();

    await expect(
      plugin.render({ source: "graph TD\n A--", display: "block" }, context()),
    ).rejects.toThrow();
  }, 30_000);

  test("fails at the parse gate, before layout", async () => {
    // Why `parse` is called before `render`: on invalid source, `render` fails deep inside
    // layout with a less useful error and can leave a detached element behind. Parsing
    // first keeps the failure clean. Verified by the error *not* being a layout one.
    const plugin = createMermaidPlugin();

    await expect(
      plugin.render({ source: "graph TD\n A--", display: "block" }, context()),
    ).rejects.not.toThrow(/getBBox/);
  }, 30_000);
});

describe("cancellation", () => {
  test("throws when already aborted", async () => {
    // Navigating away mid-load must abandon the work; diagram layout is the slowest thing
    // in the app, so five quick navigations must not leave five diagrams laying out.
    const plugin = createMermaidPlugin();
    const controller = new AbortController();
    controller.abort();

    await expect(
      plugin.render({ source: "graph TD\n A-->B", display: "block" }, context(controller.signal)),
    ).rejects.toThrow(/aborted/);
  }, 30_000);
});
