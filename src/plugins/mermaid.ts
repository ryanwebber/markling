/**
 * Mermaid diagrams, as a plugin.
 *
 * Uses only the public `ContentPlugin` interface — nothing here reaches into the app. That's
 * deliberate: the built-ins are the interface's first consumers, so if this needed a private
 * hook the interface would be wrong for third-party plugins too.
 *
 * ## Why the import is dynamic
 *
 * Mermaid's dependency tree is d3 + cytoscape + roughjs + katex, and it pulls its own copies
 * of marked and dompurify. Measured at ~970 kB gzip across 69 chunks against a 76 kB app.
 * A top-level import would make every launch — including documents with no diagrams —
 * an order of magnitude heavier, which is the opposite of what this app is for.
 *
 * The upside of mermaid's own chunking is real: it splits per *diagram type*, so a document
 * with one flowchart loads the core plus one layout engine, not the other 900 kB.
 *
 * The module is cached after first load, so the cost is once per session, not per diagram.
 */

import type { ContentPlugin, PluginContext, PluginMatch } from "./types.ts";

/**
 * The loaded module, or null.
 *
 * Held at module scope so a document with twenty diagrams imports once. The promise itself is
 * cached rather than the resolved value, so twenty concurrent renders share one load rather
 * than starting twenty.
 */
let loading: Promise<MermaidApi> | null = null;

/** The slice of mermaid this plugin uses. */
interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, source: string): Promise<{ svg: string }>;
  parse(source: string): Promise<unknown>;
}

/** Unique per diagram: mermaid uses this as an element id while measuring. */
let counter = 0;

async function load(): Promise<MermaidApi> {
  loading ??= import("mermaid").then((module) => {
    const mermaid = module.default as unknown as MermaidApi;

    mermaid.initialize({
      // We call `render` explicitly; letting mermaid scan the document would have it
      // fighting `mk-content` over the article's DOM.
      startOnLoad: false,
      // Mermaid's own sanitizing, on top of ours. Blocks click handlers and script
      // directives in diagram source — which is untrusted, since it comes from the file.
      securityLevel: "strict",
      // Pure SVG text instead of embedded HTML labels.
      //
      // Two reasons: `foreignObject` content is stripped by our sanitizer's SVG profile, so
      // HTML labels would render as bare unstyled text; and pure SVG scales cleanly with the
      // hover preview's `transform: scale()`.
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      // No animation — the diagram appears when it's ready, and a fade would draw the eye
      // to the loading rather than the content.
      themeCSS: "",
    });

    return mermaid;
  });

  return loading;
}

/**
 * Map our theme tokens onto mermaid's variables.
 *
 * Mermaid needs concrete colours: it computes derived shades (borders, contrast text) from
 * these, which it can't do with a `var(--mk-*)` reference. That's why `PluginTheme` carries
 * *resolved* values.
 *
 * Only the base variables are set, letting mermaid derive the rest — setting all forty would
 * be a second theme to maintain in lockstep with `tokens.css`.
 */
function themeConfig(theme: PluginContext["theme"]): Record<string, unknown> {
  const { tokens } = theme;

  return {
    theme: "base",
    themeVariables: {
      darkMode: theme.dark,
      background: tokens.bg,
      primaryColor: tokens.surface,
      primaryTextColor: tokens.text,
      primaryBorderColor: tokens.border,
      secondaryColor: tokens.bg,
      tertiaryColor: tokens.surface,
      lineColor: tokens.muted,
      textColor: tokens.text,
      mainBkg: tokens.surface,
      nodeBorder: tokens.border,
      // The accent earns its place: it's what makes a diagram look like part of *this* app
      // rather than a mermaid default dropped into it.
      nodeTextColor: tokens.text,
      clusterBkg: tokens.bg,
      clusterBorder: tokens.border,
      fontFamily: tokens.fontBody,
      fontSize: "14px",
    },
  };
}

export function createMermaidPlugin(): ContentPlugin {
  return {
    id: "mermaid",
    claim: { fences: ["mermaid"] },

    async render(match: PluginMatch, context: PluginContext): Promise<Element> {
      const mermaid = await load();
      if (context.signal.aborted) throw new Error("aborted");

      // Re-initialized per render rather than once at load: the theme can change while the
      // app is open, and mermaid holds its palette in module state.
      mermaid.initialize(themeConfig(context.theme));

      // `parse` before `render`.
      //
      // Not redundant: `render` on invalid source leaves a detached error element in the
      // document body in some versions, and throws a less useful error. Parsing first means
      // a malformed diagram fails cleanly, and the host leaves the source visible.
      await mermaid.parse(match.source);
      if (context.signal.aborted) throw new Error("aborted");

      counter += 1;
      const { svg } = await mermaid.render(`mk-mermaid-${counter}`, match.source);

      // Returned as an element rather than a string because the interface takes DOM — the
      // host sanitizes and mounts it into a shadow root.
      const holder = document.createElement("div");
      holder.className = "mk-mermaid";
      holder.innerHTML = svg;

      const produced = holder.firstElementChild;
      if (!produced) throw new Error("mermaid produced no output");

      return holder;
    },

    // Centres the diagram and stops a wide one overflowing. Scoped to the shadow root, so
    // these bare selectors can't reach the article.
    styles: `
      :host {
        display: block;
        margin: 1.1em 0;
        text-align: center;
      }
      svg {
        max-width: 100%;
        height: auto;
      }
    `,
  };
}
