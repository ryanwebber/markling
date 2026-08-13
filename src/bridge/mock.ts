/**
 * Browser-only fakes for `npm run dev`.
 *
 * A thin wrapper over `test/fake-ipc.ts` with a demo corpus and dev-friendly
 * defaults (the launch path auto-opens the demo folder). Sharing the
 * implementation means the dev loop and the test suite agree on the Rust wire
 * invariants — pruning, ordering, markdown-only — rather than drifting apart.
 */

import { createFakeIpc } from "../test/fake-ipc.ts";
import type { EventBridge } from "./events.ts";
import type { Ipc } from "./ipc.ts";

const FILES: Record<string, string> = {
  "/demo/index.md": `# markling

A minimal markdown viewer. This is the mock filesystem served when running
outside Tauri, so the UI can be built without a Rust rebuild.

## Rendering

Text renders through \`marked\`, sanitized with DOMPurify, into the **light
DOM** — which is why a custom stylesheet can target \`h1\` and \`blockquote\`
with plain selectors.

> The differentiating factor is minimalism.

Inline \`code\`, a [link](https://tauri.app), and a list:

- Sidebar appears only with more than one root open
- Folders show a markdown-only tree
- \`index.md\` is selected by default

\`\`\`ts
const store = createStore(initialSession());
\`\`\`

| Layer | Owner |
| ----- | ----- |
| State | JS    |
| Files | Rust  |
`,
  "/demo/guide/getting-started.md": `# Getting started

Nested a level down, to exercise the tree.

1. Open a folder
2. Pick a file
3. Edit \`custom.css\`
`,
  "/demo/guide/advanced/theming.md": `# Theming

The user stylesheet is applied last, so it always wins.

\`\`\`css
h1 { font-family: "Iowan Old Style", serif; }
\`\`\`
`,
  "/demo/notes.md": `# Notes

A second root, so the sidebar shows more than one entry.
`,
  // Deliberately tiny: shorter than any window, which is the case where the width
  // grip drifts up to the middle of the *content* rather than the viewport.
  "/demo/short.md": `# Short

One line, so the width handle's vertical centring is visible.
`,
};

/**
 * Mock mtimes, offset back from load time.
 *
 * Relative rather than fixed so the dev loop shows each bucket of the relative
 * formatter — "just now" through to a date — instead of every document reading as
 * years old.
 */
function mockModified(): Record<string, number> {
  const now = Date.now();
  const minute = 60_000;
  const day = 24 * 60 * minute;

  return {
    "/demo/index.md": now - 2 * minute,
    "/demo/guide/getting-started.md": now - 5 * 60 * minute,
    "/demo/guide/advanced/theming.md": now - 3 * day,
    "/demo/notes.md": now - 40 * day,
    // Left absent from this map on purpose: `short.md` exercises the no-mtime path,
    // where the timestamp must not render at all.
  };
}

/**
 * The bundled themes, read from the same files Rust embeds.
 *
 * `import.meta.glob` with `query: "?raw"` hands Vite the actual resource files, so the
 * browser dev loop shows the themes that really ship — including new ones, with no list
 * to update here. A hardcoded copy would drift the moment a palette was tuned, and the
 * dev loop is where the picker is actually looked at.
 *
 * Keyed by filename to match `list_themes`, which returns the name as the identifier.
 */
const THEME_SOURCES: Record<string, string> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>("../../src-tauri/resources/themes/*.css", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  ).map(([path, css]) => [path.split("/").pop() ?? path, css]),
);

export function createMockIpc(): Ipc {
  return createFakeIpc({
    files: FILES,
    modified: mockModified(),
    themes: THEME_SOURCES,
    css: "/* mock custom.css — edits here aren't persisted */\n",
    // Open the demo folder so the browser dev loop shows a populated tree.
    launchPaths: ["/demo"],
    pickResult: ["/demo/notes.md"],
    // There's no native layer to punch out to here, but the dev loop is where the
    // toolbar is actually looked at — reporting false would hide the edit button
    // during exactly the UI work that needs to see it.
    editorAvailable: true,
  });
}

/** No native events in the browser; nothing to subscribe to. */
export function createMockEvents(): EventBridge {
  return {
    async subscribe() {
      return () => {};
    },
  };
}
