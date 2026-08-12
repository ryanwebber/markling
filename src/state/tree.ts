/**
 * Shared tree operations.
 *
 * Ordering lives here rather than inside a provider because a future streaming
 * scanner receives results in arrival order and must sort by the same rule the
 * eager one uses. `TreeNode::sort_key` in `workspace.rs` mirrors this.
 */

import type { TreeNode } from "../bridge/types.ts";

/** Directories before files, then case-insensitive by name. */
export function compareNodes(a: TreeNode, b: TreeNode): number {
  const rank = (n: TreeNode) => (n.kind === "dir" ? 0 : 1);
  return (
    rank(a) - rank(b) || a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  );
}

export function sortTree(nodes: readonly TreeNode[]): TreeNode[] {
  const sorted = [...nodes].sort(compareNodes);
  return sorted.map((node) =>
    node.kind === "dir" ? { ...node, children: sortTree(node.children) } : node,
  );
}

/** Depth-first walk in display order. */
export function* walkTree(nodes: readonly TreeNode[]): Generator<TreeNode> {
  for (const node of nodes) {
    yield node;
    if (node.kind === "dir") yield* walkTree(node.children);
  }
}

export function findNode(
  nodes: readonly TreeNode[],
  path: string,
): TreeNode | undefined {
  for (const node of walkTree(nodes)) {
    if (node.path === path) return node;
  }
  return undefined;
}

/** Every markdown file in the tree, depth-first. */
export function collectFiles(nodes: readonly TreeNode[]): string[] {
  const files: string[] = [];
  for (const node of walkTree(nodes)) {
    if (node.kind === "file") files.push(node.path);
  }
  return files;
}

/** Filenames treated as a folder's entry point, in preference order. */
const ENTRY_POINT_NAMES = ["index.md", "readme.md"] as const;

/**
 * The document to show when a folder is opened.
 *
 * In order: a root-level entry point (`index.md`, then `readme.md`), else the
 * first root-level markdown file, else the first file depth-first.
 *
 * Root-level only, deliberately — a nested `guide/index.md` shouldn't win over a
 * top-level `notes.md`, since it isn't the folder's own entry point.
 */
export function defaultDocumentFor(nodes: readonly TreeNode[]): string | null {
  // Ordered by preference rather than by tree position: a folder containing both
  // should open index.md, whichever sorts first.
  for (const name of ENTRY_POINT_NAMES) {
    const match = nodes.find(
      (n) => n.kind === "file" && n.name.toLowerCase() === name,
    );
    if (match) return match.path;
  }

  // Prefer any root-level file before descending. Sorting puts directories
  // first, so `collectFiles` alone would return a nested file ahead of a
  // top-level one — which contradicts the rule above.
  const rootFile = nodes.find((n) => n.kind === "file");
  if (rootFile) return rootFile.path;

  return collectFiles(nodes)[0] ?? null;
}

/** Ancestor directory paths of a node, outermost first. */
export function ancestorsOf(
  nodes: readonly TreeNode[],
  path: string,
  trail: string[] = [],
): string[] | null {
  for (const node of nodes) {
    if (node.path === path) return trail;
    if (node.kind === "dir") {
      const found = ancestorsOf(node.children, path, [...trail, node.path]);
      if (found) return found;
    }
  }
  return null;
}
