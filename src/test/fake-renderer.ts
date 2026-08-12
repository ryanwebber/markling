/**
 * A `MarkdownRenderer` that doesn't parse anything.
 *
 * Session tests care about *when* rendering happens and what gets cached, not
 * about markdown semantics — and pulling marked + DOMPurify into a node-env test
 * would drag in a DOM dependency for no benefit. Real rendering is covered by
 * `markdown/marked-renderer.test.ts`.
 */

import type {
  ChunkInfo,
  MarkdownRenderer,
  RenderContext,
} from "../markdown/renderer.ts";

export interface FakeRendererOptions {
  /**
   * How many chunks `renderProgressive` emits. One by default, which keeps the
   * common case simple; raise it to exercise partial-render behaviour.
   */
  chunks?: number;
  /** Omit `renderProgressive` entirely, to test the non-progressive fallback. */
  progressive?: boolean;
}

export interface FakeRenderer extends MarkdownRenderer {
  readonly calls: { markdown: string; context: RenderContext }[];
  /** Roots handed to `enhance`, to verify the post-render pass runs. */
  readonly enhanced: RenderContext[];
  /** Every progressive render, with the chunks it emitted. */
  readonly progressiveCalls: { markdown: string; chunks: string[] }[];
}

export function createFakeRenderer(
  options: FakeRendererOptions = {},
): FakeRenderer {
  const { chunks: chunkCount = 1, progressive = true } = options;

  const calls: { markdown: string; context: RenderContext }[] = [];
  const enhanced: RenderContext[] = [];
  const progressiveCalls: { markdown: string; chunks: string[] }[] = [];

  const renderer: FakeRenderer = {
    calls,
    enhanced,
    progressiveCalls,

    async render(markdown: string, context: RenderContext): Promise<string> {
      calls.push({ markdown, context });
      return `<p>${markdown}</p>`;
    },

    async enhance(_root: HTMLElement, context: RenderContext): Promise<void> {
      enhanced.push(context);
    },
  };

  if (progressive) {
    renderer.renderProgressive = async (
      markdown: string,
      context: RenderContext,
      onChunk: (html: string, info: ChunkInfo) => void,
      signal?: AbortSignal,
    ): Promise<void> => {
      calls.push({ markdown, context });
      const emitted: string[] = [];

      for (let i = 0; i < chunkCount; i++) {
        if (signal?.aborted) break;

        // Split the source proportionally so concatenated chunks reconstruct the
        // whole, matching the real renderer's contract.
        const size = Math.ceil(markdown.length / chunkCount);
        const piece = markdown.slice(i * size, (i + 1) * size);
        const html = `<p>${piece}</p>`;

        emitted.push(html);
        onChunk(html, { index: i, last: i === chunkCount - 1 });

        // Yield, as the real implementation does, so tests can observe partial
        // state between chunks.
        if (i < chunkCount - 1) await Promise.resolve();
      }

      progressiveCalls.push({ markdown, chunks: emitted });
    };
  }

  return renderer;
}
