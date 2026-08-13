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
 * How deep the first scan of a folder goes.
 *
 * One level, because that's all the UI needs to be usable: the root's own rows are
 * visible, and `index.md`/`readme.md` — the entry point a folder opens to — live at
 * the top level by definition. A depth-1 scan of any folder is sub-millisecond,
 * against 114ms for a deep one on a 24k-file tree.
 *
 * The deep scan follows immediately and replaces it. See `openPaths`.
 */
export const SHALLOW_DEPTH = 1;

/**
 * v1: delegates to Rust's `read_folder`, which walks eagerly and prunes.
 *
 * Eager means `toggleExpanded` never touches IPC — the whole tree is already in
 * the store, so expansion is pure state.
 *
 * The scan runs off Rust's main thread (`#[tauri::command(async)]` on `read_folder`),
 * so its duration costs the user nothing as long as nothing awaits it before showing
 * the UI — which is what the two-pass open in `openPaths` ensures.
 */
export function createRustWorkspace(ipc: Ipc): WorkspaceProvider {
  return {
    scan: (path, opts) => ipc.readFolder(path, opts),
    capabilities: { lazy: false, streaming: false },
  };
}
