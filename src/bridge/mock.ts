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
};

export function createMockIpc(): Ipc {
  return createFakeIpc({
    files: FILES,
    css: "/* mock custom.css — edits here aren't persisted */\n",
    // Open the demo folder so the browser dev loop shows a populated tree.
    launchPaths: ["/demo"],
    pickResult: ["/demo/notes.md"],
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
