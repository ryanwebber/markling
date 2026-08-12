/**
 * `marked` + DOMPurify.
 *
 * Markdown may embed raw HTML including `<script>`, and files arrive from Finder
 * and drag-drop — untrusted input. Defence is layered: a strict `script-src` CSP,
 * `withGlobalTauri: false` so no injected script can reach Rust commands, and
 * this sanitization pass.
 *
 * The DOMPurify instance is a constructor parameter rather than the module
 * global. Three reasons, all of which bit the first version of this file:
 *   - `addHook` mutates the instance, so two renderers sharing the global would
 *     install duplicate hooks.
 *   - DOMPurify needs a `window` at *use* time, so the default has to be resolved
 *     lazily rather than at import.
 *   - Sanitization is security-critical and therefore the thing most worth
 *     testing; injecting a jsdom-backed instance is what lets those tests run in
 *     a node environment.
 */

import createDOMPurify from "dompurify";
import { Marked } from "marked";

import type { ChunkInfo, MarkdownRenderer, RenderContext } from "./renderer.ts";
import { createSlugger } from "./slug.ts";
import { splitMarkdown } from "./split.ts";
import { yieldToMain, yieldToPaint } from "../scheduling.ts";

/** The slice of DOMPurify we depend on. */
export interface Sanitizer {
  /**
   * Sanitize markup, or an existing node when `IN_PLACE` is set.
   *
   * The node overload is what plugin output uses: serializing and re-parsing costs three
   * passes over the same markup, and measured ~2x slower. Returns a string in the markup
   * case, so callers of the node form ignore the result and use their own node.
   */
  sanitize(dirty: string | Element, config?: Record<string, unknown>): string;
  addHook(entryPoint: string, hook: (node: Element) => void): unknown;
}

/**
 * Rewrites a local asset path into something the webview may load.
 *
 * Under a strict CSP a bare `file://` URL is blocked, so relative images render
 * as nothing. Tauri exposes an `asset:` protocol for this; injecting the
 * conversion keeps that platform detail out of the renderer and testable.
 */
export type AssetResolver = (absolutePath: string) => string;

export interface MarkedRendererOptions {
  /** Defaults to a DOMPurify bound to the ambient window. */
  sanitizer?: Sanitizer;
  /** Defaults to identity, which is correct in a plain browser dev loop. */
  resolveAsset?: AssetResolver;
  /**
   * Post-render pass over the mounted article, if plugins are in use.
   *
   * Injected rather than constructed here: plugin mounting needs a live DOM, and this module
   * must stay usable in node. Omitting it leaves `enhance` undefined, which `mk-content`
   * already treats as "nothing to do".
   */
  enhance?(root: HTMLElement, context: RenderContext): Promise<void>;
}

export const SANITIZE_CONFIG: Record<string, unknown> = {
  // `id` is permitted so heading anchors and in-document links work.
  ADD_ATTR: ["id", "data-external"],
  // Markdown produces no <style>; allowing it would let a document restyle the
  // app. Form elements are inert in a viewer and only add attack surface.
  FORBID_TAGS: ["style", "form", "input", "button"],
  FORBID_ATTR: ["style"],
  // Prevents `<a name>`-style clobbering of DOM properties. Costs us the
  // `user-content-` id prefix, which link resolution mirrors — see slug.ts.
  SANITIZE_NAMED_PROPS: true,
  // Tauri's asset protocol must survive sanitization.
  //
  // `convertFileSrc` emits `asset://localhost/…` on macOS and
  // `http://asset.localhost/…` on Windows. DOMPurify permits unknown *http*
  // schemes but strips `asset:` outright, so without widening this every local
  // image is removed after we've gone to the trouble of rewriting its path.
  //
  // Do NOT reach for `ADD_URI_SAFE_ATTR: ["src"]` instead — that marks the
  // attribute as needing no validation at all, which lets `javascript:` straight
  // through. Widening the allowed schemes keeps every other URL checked. There's
  // a test asserting `javascript:` is still rejected.
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|asset|data):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

/** True for a reference that points outside the filesystem. */
function isRemote(url: string): boolean {
  if (url.startsWith("//") || url.startsWith("#")) return true;
  try {
    return new URL(url).protocol.replace(":", "").length > 1;
  } catch {
    return false;
  }
}

/** Join a relative reference onto a document's directory, collapsing `.`/`..`. */
function resolveAgainst(documentPath: string, reference: string): string {
  const base = reference.startsWith("/")
    ? reference
    : `${documentPath.slice(0, documentPath.lastIndexOf("/"))}/${reference}`;

  const absolute = base.startsWith("/");
  const out: string[] = [];
  for (const segment of base.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return (absolute ? "/" : "") + out.join("/");
}

export function createMarkedRenderer(
  options: MarkedRendererOptions = {},
): MarkdownRenderer {
  // Resolved lazily and per-instance: DOMPurify's factory needs a real window,
  // which doesn't exist at module-import time in every environment.
  const sanitizer: Sanitizer =
    options.sanitizer ?? (createDOMPurify(globalThis.window) as unknown as Sanitizer);
  const resolveAsset = options.resolveAsset ?? ((path) => path);

  // The hook needs to know which document is rendering, but DOMPurify hooks take
  // only a node. A cell set immediately before each synchronous `sanitize` call
  // is the simplest correct answer — `sanitize` never yields, so there's no
  // interleaving to worry about.
  let currentPath = "";

  sanitizer.addHook("afterSanitizeAttributes", (node) => {
    // Tag external links so the shell can hand them to the OS. `tagName` rather
    // than `instanceof HTMLAnchorElement`: the constructor is realm-specific, so
    // an instanceof check silently fails for any non-ambient DOM.
    if (node.tagName === "A") {
      const href = node.getAttribute("href");
      if (href && /^(https?|mailto):/i.test(href)) {
        node.setAttribute("data-external", "");
        node.setAttribute("rel", "noopener noreferrer");
      }
      return;
    }

    // Rewrite local image sources. Without this, `![](./diagram.png)` silently
    // renders nothing: the CSP blocks `file://` and the webview has no notion of
    // the document's directory.
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src");
      if (src && !isRemote(src) && !src.startsWith("data:")) {
        node.setAttribute("src", resolveAsset(resolveAgainst(currentPath, src)));
      }
    }
  });

  // Own `Marked` instance rather than the module singleton, so options here can't
  // leak into another renderer.
  const marked = new Marked({ gfm: true, breaks: false });

  // A second, extension-free instance used only to validate split boundaries.
  //
  // Splitting parses candidate seams to check a boundary is safe. Running those
  // probe parses through the slugging instance would consume slugs, offsetting every
  // heading id in the real render (`notes` becoming `notes-3`, say) and breaking
  // links that pointed at them.
  const plain = new Marked({ gfm: true, breaks: false });

  // The active slugger, swapped per render.
  //
  // Registered once: `marked.use()` *appends* an extension every call, so doing
  // this inside `render` would stack one heading renderer per document rendered.
  let slug = createSlugger();

  marked.use({
    renderer: {
      heading({ tokens, depth }) {
        // `parseInline` gives rendered HTML, so tags come off before slugging —
        // `## The \`render\` method` should slug from "The render method".
        const text = this.parser.parseInline(tokens);
        const id = slug(stripTags(text));
        return `<h${depth} id="${id}">${text}</h${depth}>\n`;
      },
    },
  });

  /** Parse and sanitize one piece of markdown in the current document's context. */
  const renderOne = (markdown: string): string =>
    sanitizer.sanitize(marked.parse(markdown) as string, SANITIZE_CONFIG);

  return {
    async render(markdown: string, context: RenderContext): Promise<string> {
      // Fresh slugger per document: ids must be unique within one document, but
      // reusing a slugger across renders would suffix every heading on a hot
      // reload (`notes-1`, `notes-2`, …) and break links that previously worked.
      slug = createSlugger();
      currentPath = context.path;

      const raw = await marked.parse(markdown);
      return sanitizer.sanitize(raw, SANITIZE_CONFIG);
    },

    async renderProgressive(
      markdown: string,
      context: RenderContext,
      onChunk: (html: string, info: ChunkInfo) => void,
      signal?: AbortSignal,
    ): Promise<void> {
      slug = createSlugger();
      currentPath = context.path;

      // Splitting parses candidate seams, so it needs a parse function — but *not*
      // the slugging one: consuming slugs during validation would offset every
      // heading id in the real render.
      //
      // The iterator is lazy, so the first chunk is available after scanning ~6KB
      // rather than the whole document. `total` is therefore unknown until the end;
      // consumers get `last` instead, which is what they actually branch on.
      const chunks = splitMarkdown(markdown, (md) => plain.parse(md) as string);

      let index = 0;
      let pending: string | null = null;

      for (const chunk of chunks) {
        if (signal?.aborted) return;

        // One chunk behind, so `last` can be set correctly without knowing the total
        // up front — emitting eagerly would require exhausting the iterator first,
        // defeating the laziness.
        if (pending !== null) {
          currentPath = context.path;
          onChunk(renderOne(pending), { index: index++, last: false });

          // The *first* chunk waits for a paint; later ones only yield.
          //
          // Getting content on screen is the whole point of chunking, and microtasks
          // (including Lit's update cycle) drain before the browser paints — so
          // without this the first chunk would be written to the DOM and then hidden
          // behind however long the remaining chunks take. Later chunks are already
          // below the fold, so a plain yield is enough and avoids a frame of latency
          // per chunk across a long document.
          await (index === 1 ? yieldToPaint() : yieldToMain());
          if (signal?.aborted) return;
        }
        pending = chunk;
      }

      if (pending !== null && !signal?.aborted) {
        currentPath = context.path;
        onChunk(renderOne(pending), { index, last: true });
      }
    },

    // Present only when a host was injected, so `mk-content` skips the pass entirely in a
    // plugin-free build rather than calling into a no-op.
    ...(options.enhance ? { enhance: options.enhance } : {}),
  };
}

/** Rendered inline HTML to plain text, for slugging. */
function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}
