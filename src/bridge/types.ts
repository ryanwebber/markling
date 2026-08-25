/**
 * Payload types mirroring the Rust structs.
 *
 * These are the wire contract. Changing a shape here means changing it in
 * `src-tauri/src/` too — and more importantly, means auditing every consumer,
 * which is why the shapes were chosen for the *eventual* implementation rather
 * than the current one (see `working/architecture.md` §11.2).
 */

/** Machine-readable discriminant. Mirrors `Error::kind()` in `error.rs`. */
export type ErrorKind =
  | "notFound"
  | "permissionDenied"
  | "notAFile"
  | "notADirectory"
  | "notUtf8"
  | "noConfigDir"
  | "watch"
  | "io";

export interface IpcError {
  kind: ErrorKind;
  message: string;
}

export interface Document {
  path: string;
  name: string;
  text: string;
  size: number;
  /**
   * Last-modified time, as epoch milliseconds, or null when the filesystem
   * doesn't report one.
   *
   * Nullable rather than defaulted: substituting "now" would render as a document
   * edited this second, so the UI omits the timestamp instead of stating something
   * false.
   */
  modified: number | null;
}

export interface Stylesheet {
  path: string;
  css: string;
}

export interface ThemeInfo {
  /** Filename, which is also the identifier stored in settings. */
  name: string;
  /** Human-readable label, derived from the filename. */
  label: string;
  path: string;
  /** Leading slice of the theme CSS, for rendering a preview swatch. */
  previewCss: string;
}

/**
 * A user plugin file on disk.
 *
 * Source is deliberately absent: listing the folder shouldn't read every file, and the
 * loader fetches sources one at a time so a single unreadable plugin doesn't fail the batch.
 */
export interface PluginInfo {
  /** Filename, which is the identifier `readPlugin` takes. */
  name: string;
  path: string;
}

/**
 * Persisted preferences. Deliberately *not* the open-file session — that stays
 * in memory by design.
 */
export interface Settings {
  theme: string | null;
  editorCommand: string | null;
  /**
   * Article width in `rem`, or null for the token default.
   *
   * Persisted because a width you have to re-drag on every launch is worse than
   * not having the handle: the whole value is in setting it once. Null rather than
   * a number default so `--mk-content-width` stays the single source of truth for
   * the unset case — including when a theme overrides it.
   */
  contentWidth: number | null;
  /**
   * Article zoom as a whole percentage, or null for 100%.
   *
   * Persisted for the same reason as the width: a zoom level you have to re-apply on
   * every launch is worse than not having the feature. Null rather than `100` so an
   * untouched settings file stays free of a value that means "no change" — and so the
   * ladder in `state/zoom.ts` owns the default rather than this type.
   */
  zoom: number | null;
}

/**
 * Filename of the theme applied when the user hasn't chosen one.
 *
 * A real theme file in the themes folder, not a special case — so the look markling
 * ships with is editable, copyable, and visible in the picker like any other. `theme:
 * null` in settings resolves to this rather than meaning "no theme".
 *
 * If the file is missing (a user deleted it), the app falls back to `styles/tokens.css`,
 * which defines a complete if plainer palette. Mirrored in `stylesheet.rs`, which
 * guarantees the file exists by shipping it.
 */
export const DEFAULT_THEME = "default.css";

export const DEFAULT_SETTINGS: Settings = {
  theme: null,
  editorCommand: null,
  contentWidth: null,
  zoom: null,
};

/**
 * Bounds for the draggable article width, in `rem`.
 *
 * Both ends are real failure modes rather than defensive padding. Below the
 * minimum, code blocks and tables overflow on every document; above the maximum,
 * line length passes the point where the eye loses its place returning to the left
 * margin — which is the reason a measure is capped at all.
 *
 * Shared with Rust's clamp (see `settings.rs`): a hand-edited settings file gets
 * the same treatment as a drag, so the app can't be started in an unusable state.
 */
export const CONTENT_WIDTH_MIN = 24;
export const CONTENT_WIDTH_MAX = 90;

/** Clamp a width to the usable range. */
export function clampContentWidth(rem: number): number {
  return Math.min(CONTENT_WIDTH_MAX, Math.max(CONTENT_WIDTH_MIN, rem));
}

/**
 * A node in a pruned markdown tree.
 *
 * `loaded` on directories distinguishes "no markdown inside" from "not fetched
 * yet". The eager v1 scanner always sends `true` (and pruning means an empty
 * surviving directory can't occur), but a lazy provider needs to express the
 * difference without changing this type — which every tree component switches on.
 */
export type TreeNode =
  | { kind: "file"; path: string; name: string }
  | {
      kind: "dir";
      path: string;
      name: string;
      children: TreeNode[];
      loaded: boolean;
    };

export interface FolderTree {
  path: string;
  name: string;
  children: TreeNode[];
  /** A scan limit was hit, so this tree is incomplete. */
  truncated: boolean;
}

/** What a path on disk turned out to be. */
export type PathKind =
  | { kind: "file"; path: string; name: string }
  | { kind: "folder"; path: string; name: string }
  | { kind: "unsupported"; path: string; name: string }
  | { kind: "missing"; path: string };

/**
 * Where a markdown link points, once resolved.
 *
 * `inside` vs `outside` decides navigate-in-place vs prompt-and-new-window, so
 * Rust canonicalizes before deciding — a `..` traversal or a symlink can escape a
 * root while still looking like a child.
 */
export type Resolved =
  | { kind: "inside"; path: string; root: string }
  | { kind: "outside"; path: string }
  | { kind: "missing"; path: string }
  | { kind: "unsupported"; path: string }
  | { kind: "external"; href: string };

/** The complete watch set. `watch()` replaces, never patches. */
export interface WatchRequest {
  files: string[];
  folders: string[];
}

export interface ScanOptions {
  maxDepth?: number;
  maxEntries?: number;
  followSymlinks?: boolean;
  ignoreHidden?: boolean;
}

/** Extensions we render. Mirrors `paths::is_markdown` and the file associations. */
export const MARKDOWN_EXTENSIONS = ["md", "markdown", "mdown", "mkd"] as const;

export function isMarkdownPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase();
  return ext !== undefined && (MARKDOWN_EXTENSIONS as readonly string[]).includes(ext);
}

/**
 * Narrow an unknown thrown value into an IpcError.
 *
 * Tauri rejects with whatever Rust serialized, so a thrown value from `invoke`
 * is a plain object rather than an Error instance. Anything unrecognized —
 * a bug in our own code, a plugin failure — is normalized to `io` so callers
 * only ever handle one shape.
 */
export function asIpcError(err: unknown): IpcError {
  if (
    typeof err === "object" &&
    err !== null &&
    "kind" in err &&
    "message" in err &&
    typeof (err as IpcError).message === "string"
  ) {
    return err as IpcError;
  }
  if (err instanceof Error) {
    return { kind: "io", message: err.message };
  }
  return { kind: "io", message: String(err) };
}
