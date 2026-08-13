/**
 * Derived reads.
 *
 * Behaviour rules live here, one rule per function, so changing them is a
 * one-line edit in one place rather than a hunt through components.
 *
 * Selectors that allocate are memoized. That isn't a micro-optimization: an
 * unmemoized `visibleRows` returns a new array of new objects on every
 * notification, so `arrayEquals` always reports a change and every row
 * re-renders — including when the change was document text arriving.
 */

import type { TreeNode } from "../bridge/types.ts";
import * as history from "./history.ts";
import { memoizeOn } from "./memo.ts";
import type { DocumentState, Root, Session } from "./session.ts";
import { collectFiles } from "./tree.ts";

/**
 * The sidebar appears only when there's something to choose between: more than
 * one root, or any folder (whose tree is itself a choice).
 */
export function sidebarVisible(s: Session): boolean {
  if (s.ui.sidebarCollapsed) return false;
  return s.roots.length > 1 || s.roots.some((r) => r.kind === "folder");
}

export function activeDocument(s: Session): DocumentState | null {
  if (s.activePath === null) return null;
  return s.documents.get(s.activePath) ?? null;
}

export function activeName(s: Session): string | null {
  if (s.activePath === null) return null;
  return basename(s.activePath);
}

/**
 * When the active document was last modified, or null.
 *
 * Null covers three cases the UI treats identically — nothing open, still loading,
 * and a filesystem that doesn't report mtime — because all three mean "no timestamp
 * to show" and the alternative is a stale value flashing during navigation.
 */
export function activeModified(s: Session): number | null {
  const doc = activeDocument(s);
  return doc?.status === "loaded" ? doc.modified : null;
}

export function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/**
 * Whether the active document is fully rendered.
 *
 * `loaded` alone isn't enough: progressive rendering commits `loaded` on the first
 * chunk, so consumers that need the *whole* document — find, the outline — must wait
 * for `complete` too.
 */
export function activeDocumentComplete(s: Session): boolean {
  const doc = activeDocument(s);
  return doc?.status === "loaded" && doc.complete;
}

export function isEmpty(s: Session): boolean {
  return s.roots.length === 0;
}

/**
 * A flattened row, one per visible line in the sidebar.
 *
 * Deliberately carries no `active` flag. Selection is a separate scalar
 * (`activePath`), because baking it in here would mean changing the active file
 * produces N new row objects — re-rendering the whole list to move one highlight.
 * Components compare `row.path === activePath` themselves.
 */
export interface Row {
  kind: "file" | "dir";
  path: string;
  name: string;
  depth: number;
  rootPath: string;
  expanded: boolean;
}

/**
 * The tree flattened according to expansion state.
 *
 * Flat rows rather than recursive rendering keeps keyboard navigation (next/prev
 * is ±1) and virtualization straightforward — both are painful against a
 * recursive structure.
 *
 * Memoized on `roots` identity. Expansion state lives inside each folder root, so
 * a toggle produces a new `roots` array and correctly invalidates; anything that
 * doesn't touch `roots` reuses the same array, and consumers skip re-rendering.
 */
export const visibleRows: (s: Session) => Row[] = (s) => rowsOfRoots(s.roots);

const rowsOfRoots = memoizeOn((roots: readonly Root[]): Row[] => {
  const rows: Row[] = [];

  const pushNodes = (
    nodes: readonly TreeNode[],
    depth: number,
    root: Root & { kind: "folder" },
  ): void => {
    for (const node of nodes) {
      if (node.kind === "file") {
        rows.push({
          kind: "file",
          path: node.path,
          name: node.name,
          depth,
          rootPath: root.path,
          expanded: false,
        });
        continue;
      }

      const expanded = root.expanded.has(node.path);
      rows.push({
        kind: "dir",
        path: node.path,
        name: node.name,
        depth,
        rootPath: root.path,
        expanded,
      });
      if (expanded) pushNodes(node.children, depth + 1, root);
    }
  };

  for (const root of roots) {
    if (root.kind === "file") {
      rows.push({
        kind: "file",
        path: root.path,
        name: root.name,
        depth: 0,
        rootPath: root.path,
        expanded: false,
      });
      continue;
    }

    const rootExpanded = root.expanded.has(root.path);
    rows.push({
      kind: "dir",
      path: root.path,
      name: root.name,
      depth: 0,
      rootPath: root.path,
      expanded: rootExpanded,
    });
    if (rootExpanded) pushNodes(root.tree, 1, root);
  }

  return rows;
});

/** Only file rows, in display order — the set arrow keys move through. */
export const navigableRows: (s: Session) => Row[] = (s) => filesOfRows(visibleRows(s));

const filesOfRows = memoizeOn((rows: readonly Row[]): Row[] =>
  rows.filter((r) => r.kind === "file"),
);

export function anyTruncated(s: Session): boolean {
  return s.roots.some((r) => r.kind === "folder" && r.truncated);
}

export function canGoBack(s: Session): boolean {
  return history.canGoBack(s.history);
}

export function canGoForward(s: Session): boolean {
  return history.canGoForward(s.history);
}

/**
 * Whether the edit affordance should be offered at all.
 *
 * Two independent conditions, both required: something to edit, and somewhere to
 * edit it. The second is why this isn't just a null check — with no configured
 * editor the action would hand the file to the OS default handler, which for
 * markdown is often markling itself, so the button would appear to do nothing.
 *
 * One rule in one place, so the toolbar button and the `mod+e` binding can't
 * disagree about when editing is possible.
 */
export function canEditActive(s: Session): boolean {
  return s.activePath !== null && s.editorAvailable;
}

/** Every file path in every open root, in display order. Used by quick-open. */
export const allFilePaths: (s: Session) => string[] = (s) =>
  pathsOfRows(navigableRows(s));

const pathsOfRows = memoizeOn((rows: readonly Row[]): string[] =>
  rows.map((r) => r.path),
);

/**
 * The root a path belongs to, or null if no open root contains it.
 *
 * Underpins the inside/outside decision for relative links, so it deliberately
 * compares against root *boundaries* rather than doing a bare prefix match:
 * `/w/notes` must not count as inside `/w/note`.
 */
export function rootContaining(s: Session, path: string): Root | null {
  for (const root of s.roots) {
    if (root.kind === "file") {
      if (root.path === path) return root;
      continue;
    }
    if (path === root.path || path.startsWith(`${root.path}/`)) return root;
  }
  return null;
}

/** A file candidate for the quick-open palette. */
export interface FileCandidate {
  path: string;
  /** Basename — what the palette matches and highlights. */
  name: string;
  /**
   * Path hint shown after the name: the containing directory.
   *
   * Prefixed with the root's own name when more than one root is open, since
   * `guide/notes.md` in two different projects is otherwise indistinguishable. Left
   * bare for a single root, where the prefix would be the same noise on every row.
   */
  detail: string;
  /** Directory depth below its root. 0 for a file at the root. */
  depth: number;
}

/**
 * Directories excluded from quick-open.
 *
 * These hold generated or vendored markdown that's almost never what someone is
 * looking for — a `node_modules` tree can contribute thousands of READMEs and bury
 * the handful of files that matter.
 *
 * Deliberately *not* excluded from the sidebar: if a folder is visible in the tree
 * the user chose to look at it, whereas quick-open is a ranked search where noise
 * is actively harmful. Hardcoded for now; a setting can come later.
 */
export const QUICK_OPEN_EXCLUDED_DIRS: readonly string[] = [
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "Pods",
  ".next",
  ".nuxt",
  "coverage",
];

const EXCLUDED = new Set(QUICK_OPEN_EXCLUDED_DIRS);

/** True when any path segment below the root is an excluded directory. */
function isExcluded(relative: string): boolean {
  // Only directory segments are checked, never the filename — a file legitimately
  // named `dist.md` should still be findable.
  const segments = relative.split("/");
  return segments.slice(0, -1).some((segment) => EXCLUDED.has(segment));
}

/**
 * Open files as palette candidates.
 *
 * Walks each root's full tree rather than `visibleRows` — deliberately. Candidates
 * must cover everything *open*, not everything *expanded*: the palette's whole
 * value is finding a file without navigating to it, so collapsing a folder must
 * not hide its contents from search.
 *
 * `detail` is the path relative to its root rather than absolute: an absolute path
 * is mostly noise repeated on every row, while the relative part is what
 * distinguishes `guide/notes.md` from `archive/notes.md`.
 *
 * The root's *name* is included only when several roots are open. With one root it
 * would prefix every row identically, which is the definition of noise; with two it's
 * the only thing telling two same-named files apart.
 */
export const fileCandidates: (s: Session) => FileCandidate[] = (s) =>
  candidatesOfRoots(s.roots);

const candidatesOfRoots = memoizeOn((roots: readonly Root[]): FileCandidate[] => {
  const candidates: FileCandidate[] = [];
  const qualify = roots.length > 1;

  for (const root of roots) {
    if (root.kind === "file") {
      candidates.push({
        path: root.path,
        name: basename(root.path),
        // A lone file root has no directory below a root to show, and its own
        // basename is already the label.
        detail: "",
        depth: 0,
      });
      continue;
    }

    for (const path of collectFiles(root.tree)) {
      const relative = path.startsWith(`${root.path}/`)
        ? path.slice(root.path.length + 1)
        : path;

      if (isExcluded(relative)) continue;

      const name = basename(path);
      // Directory portion only; the filename is already the label.
      const directory = relative.slice(0, Math.max(0, relative.length - name.length - 1));
      // Depth is the number of directory segments, so a root-level file is 0.
      const depth = directory === "" ? 0 : directory.split("/").length;

      const detail = qualify
        ? [root.name, directory].filter(Boolean).join("/")
        : directory;

      candidates.push({ path, name, detail, depth });
    }
  }

  return candidates;
});

