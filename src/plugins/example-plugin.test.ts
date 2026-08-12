/**
 * The seeded example plugin.
 *
 * @vitest-environment jsdom
 *
 * Imports the *actual file* that Rust embeds with `include_str!` and ships into the user's
 * plugins folder, then runs it through the real loader validation and the real host. So this
 * is not a test of a copy: if the example stops satisfying the interface it documents, or
 * stops rendering, this fails.
 *
 * That's the whole reason the example lives at `src-tauri/resources/example-plugin.js` rather
 * than in a Rust string literal — a literal can only be grep-checked, which is how
 * documentation drifts out of step with the thing it documents.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

import { createPluginHost } from "./host.ts";
import { validatePlugin } from "./loader.ts";
import { createPluginRegistry } from "./registry.ts";
import type { ContentPlugin, PluginContext } from "./types.ts";
import type { Sanitizer } from "../markdown/marked-renderer.ts";

// Plain relative path rather than `import.meta.url`: vitest runs from the project root, and
// under jsdom that URL resolves to http, which readFileSync rejects.
const EXAMPLE_PATH = "src-tauri/resources/example-plugin.js";

/**
 * Import the example the way the loader does.
 *
 * A data URL rather than a blob URL: blob URLs can't be resolved by node's module loader, and
 * the difference is irrelevant here — both hand the engine the same source text. The
 * production path uses a blob URL, which is verified separately by `importModule`'s own use.
 */
async function importExample(): Promise<unknown> {
  const source = readFileSync(EXAMPLE_PATH, "utf8");
  return import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`
  );
}

const THEME: PluginContext["theme"] = {
  dark: false,
  tokens: { accent: "#3b6ea5", text: "#1b1b19", bg: "#fdfdfc" },
};

function context(): PluginContext {
  return { path: "/w/a.md", theme: THEME, signal: new AbortController().signal };
}

let plugin: ContentPlugin;

beforeEach(async () => {
  const module = (await importExample()) as { default?: unknown };
  const result = validatePlugin(module.default);
  // Fail loudly here rather than in every test below: an invalid example means the file the
  // user is told to copy doesn't work.
  if (typeof result === "string") throw new Error(`example is invalid: ${result}`);
  plugin = result;
});

describe("the shipped example", () => {
  test("is valid JavaScript that exports a plugin", async () => {
    // A syntax error in the seeded file would be discovered by the first user to launch the
    // app, as a notice they can do nothing about.
    expect(plugin.id).toBe("example-plugin");
  });

  test("passes the loader's validation", async () => {
    // Redundant with the beforeEach by design: this is the assertion that documents *why*
    // the example is imported at all.
    const module = (await importExample()) as { default?: unknown };

    expect(typeof validatePlugin(module.default)).not.toBe("string");
  });

  test("claims the fence language its own comments describe", () => {
    // The comment block tells the user to write ```example-plugin. If the claim and the
    // instructions disagree, the example silently does nothing.
    const source = readFileSync(EXAMPLE_PATH, "utf8");

    expect(plugin.claim.fences).toEqual(["example-plugin"]);
    expect(source).toContain("```example-plugin");
  });

  test("renders an element from source text", () => {
    const produced = plugin.render(
      { source: "hello from a plugin", display: "block" },
      context(),
    );

    expect(produced).toBeInstanceOf(Element);
    expect((produced as Element).textContent).toContain("hello from a plugin");
  });

  test("uses a resolved theme token", () => {
    // The example is where a plugin author learns that tokens are real colour values rather
    // than `var()` references. If it stopped using one, that lesson would be lost.
    const produced = plugin.render({ source: "x", display: "block" }, context()) as HTMLElement;

    expect(produced.style.borderColor).toBeTruthy();
  });

  test("ships styles for its shadow root", () => {
    expect(plugin.styles).toContain(".note");
  });

  test("warns that it is overwritten, since it is", () => {
    // `list_plugins` refreshes example.js whenever the shipped copy changes, so the example
    // stays in step with the interface it documents. That means in-place edits are lost — the
    // file has to say so, or the policy is a trap.
    const source = readFileSync(EXAMPLE_PATH, "utf8");

    expect(source).toMatch(/COPY THIS FILE/i);
    expect(source).toMatch(/overwritten/i);
  });

  test("tells the user a restart is needed", () => {
    // Plugins load at boot, so "I edited it and nothing happened" is the first thing anyone
    // hits. Also asserted on the Rust side against the same file.
    expect(readFileSync(EXAMPLE_PATH, "utf8")).toMatch(/restart/i);
  });
});

describe("end to end through the host", () => {
  /** The real host, over the real example, on a real article. */
  function setup() {
    const registry = createPluginRegistry();
    registry.register(plugin);

    const { window } = new JSDOM("");
    const host = createPluginHost({
      registry,
      sanitizer: createDOMPurify(
        window as unknown as Window & typeof globalThis,
      ) as unknown as Sanitizer,
      readTheme: () => THEME,
    });

    const article = document.createElement("div");
    article.className = "mk-article";
    document.body.replaceChildren(article);

    return { article, host };
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    return () => vi.restoreAllMocks();
  });

  test("replaces its fence block with rendered output", async () => {
    // The actual user-visible behaviour: write the fence, get a rendered note.
    const { article, host } = setup();
    article.innerHTML =
      '<pre><code class="language-example-plugin">Hello from a plugin.</code></pre>';

    await host.enhance(article, context());

    expect(article.querySelector("pre")).toBeNull();
    const wrapper = article.querySelector("[data-mk-plugin='example-plugin']");
    expect(wrapper).not.toBeNull();
    expect(wrapper?.shadowRoot?.textContent).toContain("Hello from a plugin.");
  });

  test("survives sanitizing with its content intact", async () => {
    // Output passes through DOMPurify. An example whose markup the sanitizer strips would
    // teach the wrong lesson about what a plugin may return.
    const { article, host } = setup();
    article.innerHTML =
      '<pre><code class="language-example-plugin">content</code></pre>';

    await host.enhance(article, context());

    const shadow = article.querySelector("[data-mk-plugin='example-plugin']")?.shadowRoot;
    expect(shadow?.querySelector(".note")).not.toBeNull();
    expect(shadow?.querySelector(".body")?.textContent).toBe("content");
  });

  test("leaves other code blocks alone", async () => {
    const { article, host } = setup();
    article.innerHTML = '<pre><code class="language-ts">const x = 1;</code></pre>';

    await host.enhance(article, context());

    expect(article.querySelector("pre > code")?.textContent).toBe("const x = 1;");
  });

  test("preserves entity-decoded source", async () => {
    // `-->` arrives as `--&gt;` from marked. The example's comments promise decoded text, so
    // a plugin author copying it can rely on that.
    const { article, host } = setup();
    article.innerHTML =
      '<pre><code class="language-example-plugin">A --&gt; B</code></pre>';

    await host.enhance(article, context());

    const shadow = article.querySelector("[data-mk-plugin='example-plugin']")?.shadowRoot;
    expect(shadow?.querySelector(".body")?.textContent).toBe("A --> B");
  });
});
