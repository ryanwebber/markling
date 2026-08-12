/**
 * The traversal seam on the JS side.
 *
 * Traversal is the one component to assume is wrong in v1: a trivial walk is
 * fine for a notes folder and unacceptable for a 50k-file monorepo. The goal
 * isn't a fast implementation now — it's making the fast one a drop-in later.
 *
 * Actions depend on this interface, never on `ipc.readFolder` directly, so
 * swapping providers touches one line in `main.ts`.
 */

import type { Ipc } from "./ipc.ts";
import type { FolderTree, ScanOptions, TreeNode } from "./types.ts";

export interface WorkspaceCapabilities {
  /** Can return one directory level at a time, filling in on expand. */
  lazy: boolean;
  /** Can deliver partial results progressively. */
  streaming: boolean;
}

export interface WorkspaceProvider {
  scan(path: string, opts?: ScanOptions): Promise<FolderTree>;

  /**
   * Children of one directory. Only meaningful when `capabilities.lazy`.
   *
   * This is what lets the sidebar ask "can you give me one level?" instead of a
   * lazy provider having to fake a full tree.
   */
  scanChildren?(path: string): Promise<TreeNode[]>;

  readonly capabilities: WorkspaceCapabilities;
}

/**
 * v1: delegates to Rust's `read_folder`, which walks eagerly and prunes.
 *
 * Eager means `toggleExpanded` never touches IPC — the whole tree is already in
 * the store, so expansion is pure state.
 */
export function createRustWorkspace(ipc: Ipc): WorkspaceProvider {
  return {
    scan: (path) => ipc.readFolder(path),
    capabilities: { lazy: false, streaming: false },
  };
}
