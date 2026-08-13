import { describe, expect, test } from "vitest";

import type { TreeNode } from "../bridge/types.ts";
import {
  activeDocumentComplete,
  activeModified,
  activeName,
  fileCandidates,
  allFilePaths,
  anyTruncated,
  canEditActive,
  isEmpty,
  navigableRows,
  rootContaining,
  sidebarVisible,
  visibleRows,
} from "./selectors.ts";
import { initialSession, type Root, type Session } from "./session.ts";

function session(overrides: Partial<Session> = {}): Session {
  return { ...initialSession(), ...overrides };
}

function fileRoot(path: string): Root {
  return { kind: "file", path, name: path.split("/").pop()! };
}

function folderRoot(
  path: string,
  tree: TreeNode[],
  expanded: string[] = [path],
): Root {
  return {
    kind: "folder",
    path,
    name: path.split("/").pop()!,
    tree,
    expanded: new Set(expanded),
    truncated: false,
  };
}

const file = (path: string): TreeNode => ({
  kind: "file",
  path,
  name: path.split("/").pop()!,
});

const dir = (path: string, children: TreeNode[]): TreeNode => ({
  kind: "dir",
  path,
  name: path.split("/").pop()!,
  children,
  loaded: true,
});

describe("sidebarVisible", () => {
  test("hidden when nothing is open", () => {
    expect(sidebarVisible(session())).toBe(false);
  });

  test("hidden for a single file root", () => {
    // The headline rule: one file needs no chooser.
    expect(sidebarVisible(session({ roots: [fileRoot("/w/a.md")] }))).toBe(false);
  });

  test("visible for two file roots", () => {
    expect(
      sidebarVisible(session({ roots: [fileRoot("/w/a.md"), fileRoot("/w/b.md")] })),
    ).toBe(true);
  });

  test("visible for a single folder root, since its tree is itself a choice", () => {
    expect(sidebarVisible(session({ roots: [folderRoot("/w", [])] }))).toBe(true);
  });

  test("collapsed overrides everything", () => {
    expect(
      sidebarVisible(
        session({
          roots: [folderRoot("/w", [])],
          ui: { sidebarCollapsed: true },
        }),
      ),
    ).toBe(false);
  });
});

describe("visibleRows", () => {
  test("a file root is one row at depth 0", () => {
    const rows = visibleRows(session({ roots: [fileRoot("/w/a.md")] }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "file", depth: 0, name: "a.md" });
  });

  test("an expanded folder root includes its children at depth 1", () => {
    const state = session({
      roots: [folderRoot("/w", [file("/w/a.md")])],
    });
    expect(visibleRows(state).map((r) => [r.name, r.depth])).toEqual([
      ["w", 0],
      ["a.md", 1],
    ]);
  });

  test("a collapsed folder root hides its children", () => {
    const state = session({
      roots: [folderRoot("/w", [file("/w/a.md")], [])],
    });
    expect(visibleRows(state).map((r) => r.name)).toEqual(["w"]);
  });

  test("nested directories only expand when their own path is in the set", () => {
    const tree = [dir("/w/g", [file("/w/g/deep.md")])];

    const collapsed = session({ roots: [folderRoot("/w", tree)] });
    expect(visibleRows(collapsed).map((r) => r.name)).toEqual(["w", "g"]);

    const expanded = session({ roots: [folderRoot("/w", tree, ["/w", "/w/g"])] });
    expect(visibleRows(expanded).map((r) => r.name)).toEqual([
      "w",
      "g",
      "deep.md",
    ]);
  });

  test("marks the active row", () => {
    // `active` is no longer part of Row — selection is a separate scalar, so
    // changing it can't invalidate every row. Consumers compare paths.
    const state = session({
      roots: [folderRoot("/w", [file("/w/a.md"), file("/w/b.md")])],
      activePath: "/w/b.md",
    });
    const active = visibleRows(state).filter((r) => r.path === state.activePath);
    expect(active.map((r) => r.name)).toEqual(["b.md"]);
  });

  test("every row carries the rootPath it belongs to", () => {
    // toggleExpanded needs (rootPath, dirPath) — a dir path alone is ambiguous
    // when the same folder is open under two roots.
    const state = session({
      roots: [folderRoot("/w", [dir("/w/g", [])])],
    });
    expect(visibleRows(state).every((r) => r.rootPath === "/w")).toBe(true);
  });

  test("returns the identical array when roots are unchanged", () => {
    // The memoization contract. Was `.not.toBe` before item #8: every call
    // allocated, so arrayEquals always saw a change and every row re-rendered.
    const state = session({ roots: [fileRoot("/w/a.md")] });
    expect(visibleRows(state)).toBe(visibleRows(state));
  });

  test("is not invalidated by unrelated state changes", () => {
    // The actual win: document text arriving must not rebuild the sidebar.
    const roots = [fileRoot("/w/a.md")];
    const before = visibleRows(session({ roots }));
    const after = visibleRows(
      session({ roots, notice: "something happened", activePath: "/w/a.md" }),
    );
    expect(after).toBe(before);
  });

  test("recomputes when roots change", () => {
    const first = visibleRows(session({ roots: [fileRoot("/w/a.md")] }));
    const second = visibleRows(
      session({ roots: [fileRoot("/w/a.md"), fileRoot("/w/b.md")] }),
    );
    expect(second).not.toBe(first);
    expect(second).toHaveLength(2);
  });

  test("recomputes when a folder is expanded", () => {
    // Expansion lives inside the root object, so toggling produces a new roots
    // array — which is exactly what must invalidate the memo.
    const collapsed = session({ roots: [folderRoot("/w", [file("/w/a.md")], [])] });
    const expanded = session({ roots: [folderRoot("/w", [file("/w/a.md")])] });

    expect(visibleRows(expanded)).not.toBe(visibleRows(collapsed));
    expect(visibleRows(expanded)).toHaveLength(2);
  });
});

describe("navigableRows", () => {
  test("excludes directories", () => {
    // Arrow keys move between readable documents; stepping onto a directory
    // does nothing visible.
    const state = session({
      roots: [folderRoot("/w", [dir("/w/g", [file("/w/g/a.md")])], ["/w", "/w/g"])],
    });
    expect(navigableRows(state).map((r) => r.name)).toEqual(["a.md"]);
  });

  test("is memoized alongside visibleRows", () => {
    const state = session({ roots: [fileRoot("/w/a.md")] });
    expect(navigableRows(state)).toBe(navigableRows(state));
  });
});

describe("allFilePaths", () => {
  test("collects every file path in display order", () => {
    const state = session({
      roots: [folderRoot("/w", [dir("/w/g", [file("/w/g/b.md")]), file("/w/a.md")], ["/w", "/w/g"])],
    });
    expect(allFilePaths(state)).toEqual(["/w/g/b.md", "/w/a.md"]);
  });

  test("is memoized", () => {
    const state = session({ roots: [fileRoot("/w/a.md")] });
    expect(allFilePaths(state)).toBe(allFilePaths(state));
  });
});

describe("fileCandidates", () => {
  test("labels each candidate with its basename", () => {
    const state = session({
      roots: [folderRoot("/w", [file("/w/notes.md")])],
    });
    expect(fileCandidates(state).map((c) => c.name)).toEqual(["notes.md"]);
  });

  test("details the directory relative to its root", () => {
    // An absolute path is mostly noise repeated on every row; the relative part
    // is what distinguishes two files with the same name.
    const state = session({
      roots: [
        folderRoot("/w", [dir("/w/guide", [file("/w/guide/notes.md")])], [
          "/w",
          "/w/guide",
        ]),
      ],
    });
    expect(fileCandidates(state)[0].detail).toBe("guide");
  });

  test("leaves the detail empty for a file at the root", () => {
    const state = session({ roots: [folderRoot("/w", [file("/w/notes.md")])] });
    expect(fileCandidates(state)[0].detail).toBe("");
  });

  test("includes files inside a collapsed folder", () => {
    // The palette's value is finding a file *without* navigating to it, so
    // collapsing a folder must not hide its contents from search. This is why
    // candidates walk the tree rather than reusing `visibleRows`.
    const state = session({
      roots: [folderRoot("/w", [file("/w/notes.md")], [])],
    });
    expect(fileCandidates(state).map((c) => c.name)).toEqual(["notes.md"]);
  });

  test("includes files in unexpanded nested directories", () => {
    const state = session({
      roots: [folderRoot("/w", [dir("/w/guide", [file("/w/guide/deep.md")])], [])],
    });
    expect(fileCandidates(state).map((c) => c.name)).toEqual(["deep.md"]);
  });

  test("covers several roots", () => {
    const state = session({
      roots: [fileRoot("/w/a.md"), folderRoot("/x", [file("/x/b.md")], [])],
    });
    expect(fileCandidates(state).map((c) => c.name)).toEqual(["a.md", "b.md"]);
  });

  test("is memoized on roots", () => {
    const roots = [folderRoot("/w", [file("/w/notes.md")])];
    expect(fileCandidates(session({ roots }))).toBe(
      fileCandidates(session({ roots })),
    );
  });

  test("records directory depth for ranking", () => {
    const state = session({
      roots: [
        folderRoot("/w", [
          file("/w/top.md"),
          dir("/w/a", [dir("/w/a/b", [file("/w/a/b/deep.md")])]),
        ]),
      ],
    });

    const byName = new Map(fileCandidates(state).map((c) => [c.name, c.depth]));
    expect(byName.get("top.md")).toBe(0);
    expect(byName.get("deep.md")).toBe(2);
  });

  test("excludes junk directories", () => {
    // A node_modules tree can contribute thousands of READMEs and bury the files
    // that matter. Excluded from quick-open only — the sidebar still shows them,
    // since a visible folder is one the user chose to look at.
    const state = session({
      roots: [
        folderRoot("/w", [
          file("/w/notes.md"),
          dir("/w/node_modules", [file("/w/node_modules/pkg-readme.md")]),
        ]),
      ],
    });

    expect(fileCandidates(state).map((c) => c.name)).toEqual(["notes.md"]);
  });

  test("excludes junk directories at any depth", () => {
    const state = session({
      roots: [
        folderRoot("/w", [
          dir("/w/pkg", [dir("/w/pkg/node_modules", [file("/w/pkg/node_modules/x.md")])]),
        ]),
      ],
    });

    expect(fileCandidates(state)).toHaveLength(0);
  });

  test("does not exclude a file merely named like a junk directory", () => {
    // Only directory segments are checked; `dist.md` is a legitimate document.
    const state = session({
      roots: [folderRoot("/w", [file("/w/dist.md")])],
    });

    expect(fileCandidates(state).map((c) => c.name)).toEqual(["dist.md"]);
  });

  test("does not exclude a directory whose name merely contains a junk name", () => {
    const state = session({
      roots: [
        folderRoot("/w", [dir("/w/my-vendor-notes", [file("/w/my-vendor-notes/a.md")])]),
      ],
    });

    expect(fileCandidates(state)).toHaveLength(1);
  });

  test("prefixes the root name when more than one root is open", () => {
    // `guide/notes.md` in two projects is otherwise indistinguishable in the
    // palette — the two rows would render identically.
    const state = session({
      roots: [
        folderRoot("/w/alpha", [dir("/w/alpha/guide", [file("/w/alpha/guide/notes.md")])]),
        folderRoot("/w/beta", [dir("/w/beta/guide", [file("/w/beta/guide/notes.md")])]),
      ],
    });

    expect(fileCandidates(state).map((c) => c.detail)).toEqual([
      "alpha/guide",
      "beta/guide",
    ]);
  });

  test("qualifies a root-level file with just the root name", () => {
    // No directory segment to join, so this must not produce a trailing slash.
    const state = session({
      roots: [
        folderRoot("/w/alpha", [file("/w/alpha/a.md")]),
        folderRoot("/w/beta", [file("/w/beta/b.md")]),
      ],
    });

    expect(fileCandidates(state).map((c) => c.detail)).toEqual(["alpha", "beta"]);
  });

  test("omits the root name when only one root is open", () => {
    // With one root the prefix is identical on every row, which is noise rather
    // than information.
    const state = session({
      roots: [folderRoot("/w", [dir("/w/guide", [file("/w/guide/notes.md")])])],
    });

    expect(fileCandidates(state)[0].detail).toBe("guide");
  });
});

describe("activeDocumentComplete", () => {
  function doc(overrides: Record<string, unknown>): Session {
    return session({
      activePath: "/w/a.md",
      documents: new Map([
        [
          "/w/a.md",
          {
            status: "loaded",
            text: "",
            html: "",
            revision: 0,
            modified: null,
            complete: true,
            ...overrides,
          } as never,
        ],
      ]),
    });
  }

  test("is true for a fully rendered document", () => {
    expect(activeDocumentComplete(doc({}))).toBe(true);
  });

  test("is false while later chunks are still arriving", () => {
    // The distinction that matters: progressive rendering commits `loaded` on the first
    // chunk, so anything needing the whole document — find, the outline — must wait for
    // `complete` as well.
    expect(activeDocumentComplete(doc({ complete: false }))).toBe(false);
  });

  test("is false while loading", () => {
    const state = session({
      activePath: "/w/a.md",
      documents: new Map([["/w/a.md", { status: "loading" }]]),
    });

    expect(activeDocumentComplete(state)).toBe(false);
  });

  test("is false for a failed document", () => {
    const state = session({
      activePath: "/w/a.md",
      documents: new Map([
        ["/w/a.md", { status: "error", error: { kind: "notFound", message: "gone" } }],
      ]),
    });

    expect(activeDocumentComplete(state)).toBe(false);
  });

  test("is false with nothing open", () => {
    expect(activeDocumentComplete(session())).toBe(false);
  });
});

describe("activeModified", () => {
  function loaded(modified: number | null): Session {
    return session({
      activePath: "/w/a.md",
      documents: new Map([
        ["/w/a.md", { status: "loaded", text: "", html: "", revision: 0, modified, complete: true }],
      ]),
    });
  }

  test("reports the active document's mtime", () => {
    expect(activeModified(loaded(1_700_000_000_000))).toBe(1_700_000_000_000);
  });

  test("is null when the filesystem reported no mtime", () => {
    expect(activeModified(loaded(null))).toBeNull();
  });

  test("is null with nothing open", () => {
    expect(activeModified(session())).toBeNull();
  });

  test("is null while a document is still loading", () => {
    // Otherwise the previous document's timestamp would linger through every
    // navigation, dating the wrong file.
    const state = session({
      activePath: "/w/a.md",
      documents: new Map([["/w/a.md", { status: "loading" }]]),
    });

    expect(activeModified(state)).toBeNull();
  });

  test("is null for a document that failed to load", () => {
    const state = session({
      activePath: "/w/a.md",
      documents: new Map([
        ["/w/a.md", { status: "error", error: { kind: "notFound", message: "gone" } }],
      ]),
    });

    expect(activeModified(state)).toBeNull();
  });
});

describe("rootContaining", () => {
  test("finds the folder root a nested path belongs to", () => {
    const state = session({ roots: [folderRoot("/w", [])] });
    expect(rootContaining(state, "/w/guide/deep.md")?.path).toBe("/w");
  });

  test("matches a file root exactly", () => {
    const state = session({ roots: [fileRoot("/w/a.md")] });
    expect(rootContaining(state, "/w/a.md")?.path).toBe("/w/a.md");
  });

  test("respects path boundaries rather than raw prefixes", () => {
    // `/w/notes` must not count as inside `/w/note`. This decides same-window vs
    // new-window for relative links, so a sloppy prefix match would open the
    // wrong thing.
    const state = session({ roots: [folderRoot("/w/note", [])] });
    expect(rootContaining(state, "/w/notes/a.md")).toBeNull();
  });

  test("returns null for a path outside every root", () => {
    const state = session({ roots: [folderRoot("/w", [])] });
    expect(rootContaining(state, "/elsewhere/a.md")).toBeNull();
  });
});

describe("activeName / isEmpty / anyTruncated", () => {
  test("activeName is the basename of the active path", () => {
    expect(activeName(session({ activePath: "/w/guide/deep.md" }))).toBe("deep.md");
  });

  test("activeName is null when nothing is active", () => {
    expect(activeName(session())).toBeNull();
  });

  test("isEmpty tracks roots, not documents", () => {
    expect(isEmpty(session())).toBe(true);
    expect(isEmpty(session({ roots: [fileRoot("/w/a.md")] }))).toBe(false);
  });

  test("anyTruncated reports a scan limit hit by any root", () => {
    const base = folderRoot("/w", []);
    if (base.kind !== "folder") throw new Error("expected a folder root");
    const truncated: Root = { ...base, truncated: true };

    expect(anyTruncated(session({ roots: [truncated] }))).toBe(true);
    expect(anyTruncated(session({ roots: [folderRoot("/w", [])] }))).toBe(false);
  });
});

describe("canEditActive", () => {
  test("needs both a document and an editor", () => {
    expect(
      canEditActive(session({ activePath: "/w/a.md", editorAvailable: true })),
    ).toBe(true);
  });

  test("is false with a document but no editor", () => {
    // The case that motivates the flag: editing would fall through to the OS
    // default handler for .md, which is often markling itself — so the action
    // would reopen the file in the viewer instead of an editor.
    expect(
      canEditActive(session({ activePath: "/w/a.md", editorAvailable: false })),
    ).toBe(false);
  });

  test("is false with an editor but nothing open", () => {
    expect(canEditActive(session({ editorAvailable: true }))).toBe(false);
  });

  test("is false before preferences load", () => {
    // `editorAvailable` starts false, so a document restored before the boot read
    // completes must not briefly offer an edit button that then vanishes.
    expect(canEditActive(session({ activePath: "/w/a.md" }))).toBe(false);
  });
});
