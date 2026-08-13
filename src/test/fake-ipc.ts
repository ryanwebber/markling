/**
 * An in-memory `Ipc` implementation, shared by tests and the browser dev loop.
 *
 * One implementation of the Rust wire invariants, two consumers. That matters:
 * if the fake permitted tree shapes the real scanner never produces (unpruned
 * empty dirs, files before dirs), tests would pass against a fiction.
 *
 * Everything is a constructor parameter — no module-level state — so tests can
 * run in parallel and each gets its own filesystem. `mutate()` exists so a test
 * can simulate an external edit and drive the watcher path.
 */

import type { Ipc } from "../bridge/ipc.ts";
import type {
  Document,
  FolderTree,
  PathKind,
  Resolved,
  ScanOptions,
  Settings,
  Stylesheet,
  ThemeInfo,
  TreeNode,
  WatchRequest,
} from "../bridge/types.ts";
import { DEFAULT_SETTINGS, DEFAULT_THEME, isMarkdownPath } from "../bridge/types.ts";
import type { PluginInfo } from "../bridge/types.ts";

export interface FakeIpcOptions {
  /** Absolute path -> file contents. Directories are implied by path structure. */
  files?: Record<string, string>;
  css?: string;
  /** Theme filename -> css. */
  themes?: Record<string, string>;
  /** Plugin filename -> JS source. */
  plugins?: Record<string, string>;
  /**
   * Absolute path -> mtime in epoch millis.
   *
   * Opt-in per file, and absent means `null` on the wire rather than a stand-in
   * timestamp — which is the case the UI has to handle, so it must be the default.
   */
  modified?: Record<string, number>;
  settings?: Partial<Settings>;
  /**
   * What `editorAvailable()` reports.
   *
   * Defaults to true so the common case — an editor is configured, the button shows
   * — needs no setup. Tests covering the hidden-button path opt out explicitly.
   */
  editorAvailable?: boolean;
  /** What `takeLaunchPaths()` returns. Empty by default: tests opt in. */
  launchPaths?: string[];
  /** What the file/folder picker returns next. */
  pickResult?: string[];
}

/**
 * Records what the subject asked the native layer to do.
 *
 * The watch set is the load-bearing one: "JS state is the truth and the watch set
 * is derived wholesale from it" is an invariant we can only verify by observing
 * the calls, so `watches` keeps every request rather than just the last.
 */
export interface FakeIpcCalls {
  watches: WatchRequest[];
  readDocuments: string[];
  readFolders: string[];
  /**
   * Every folder scan as `{ path, maxDepth }`, in order.
   *
   * Depth is recorded because the two-pass open is only observable through it: both
   * passes hit the same path, and only the requested depth distinguishes the fast
   * first pass from the deep one behind it.
   */
  folderScans: { path: string; maxDepth?: number }[];
  editStylesheet: number;
  /** Every settings object written, in order. */
  settingsWrites: Settings[];
  /** Paths opened in new windows, in order. */
  newWindows: string[];
  /** Paths handed to an external editor, in order. */
  editedDocuments: string[];
  /** Paths revealed in the file manager, in order. */
  revealed: string[];
  /** Every menu-enablement map pushed, in order. */
  menuEnabled: Record<string, boolean>[];
}

export interface FakeIpc extends Ipc {
  readonly calls: FakeIpcCalls;
  /** The most recent watch request, or null if `watch` was never called. */
  lastWatch(): WatchRequest | null;
  /** Simulate an external edit (or creation) of a file. */
  mutate(path: string, text: string): void;
  /** Simulate an external deletion. */
  remove(path: string): void;
  /** Set a file's mtime, as an external edit would. */
  setModified(path: string, millis: number): void;
  setCss(css: string): void;
  setPickResult(paths: string[]): void;
  /** Make the next matching call reject, for error-path tests. */
  failNext(
    command:
      | keyof FakeIpcCalls
      | "readDocument"
      | "readFolder"
      | "classifyPaths"
      | "editorAvailable",
    error: unknown,
  ): void;
}

function nameOf(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/**
 * Build a pruned tree from a flat file map.
 *
 * Mirrors `WalkdirScanner` in `src-tauri/src/workspace.rs`:
 *   - markdown files only
 *   - a directory with no markdown descendant at any depth is omitted
 *   - directories before files, then case-insensitive by name
 *   - `maxDepth` limits how deep the walk goes
 *
 * Because only markdown files are ever inserted, "has surviving children" is the
 * pruning test — same reasoning as the Rust post-order walk.
 *
 * `maxDepth` is modelled rather than ignored because the two-pass folder open depends
 * on a depth-1 scan differing from a full one. A fake that returned the whole tree
 * either way would make those tests pass against a fiction.
 */
export function buildFakeTree(
  files: Record<string, string>,
  root: string,
  maxDepth = Infinity,
): FolderTree {
  const normalizedRoot = root.replace(/\/+$/, "");
  const prefix = `${normalizedRoot}/`;
  const descendants = Object.keys(files)
    .filter((p) => p.startsWith(prefix))
    .filter((p) => isMarkdownPath(p))
    // Depth is the number of path segments below the root, so a root-level file is 1 —
    // matching walkdir, where `max_depth: 1` yields the root's immediate entries.
    .filter((p) => p.slice(prefix.length).split("/").length <= maxDepth);

  const dirs = new Map<string, TreeNode[]>();
  const ensure = (dir: string): TreeNode[] => {
    let entry = dirs.get(dir);
    if (!entry) {
      entry = [];
      dirs.set(dir, entry);
    }
    return entry;
  };
  ensure(normalizedRoot);

  for (const file of descendants) {
    const segments = file.slice(prefix.length).split("/");
    let parent = normalizedRoot;

    for (let i = 0; i < segments.length - 1; i++) {
      const dir = `${parent}/${segments[i]}`;
      if (!dirs.has(dir)) {
        ensure(dir);
        ensure(parent).push({
          kind: "dir",
          path: dir,
          name: segments[i],
          children: dirs.get(dir)!,
          loaded: true,
        });
      }
      parent = dir;
    }

    ensure(parent).push({ kind: "file", path: file, name: nameOf(file) });
  }

  const sort = (nodes: TreeNode[]): void => {
    nodes.sort((a, b) => {
      const rank = (n: TreeNode) => (n.kind === "dir" ? 0 : 1);
      return (
        rank(a) - rank(b) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      );
    });
    for (const node of nodes) if (node.kind === "dir") sort(node.children);
  };

  const children = dirs.get(normalizedRoot) ?? [];
  sort(children);

  return {
    path: normalizedRoot,
    name: nameOf(normalizedRoot),
    children,
    truncated: false,
  };
}

/**
 * Collapse `.` and `..` segments. Mirrors `lexical_normalize` in `links.rs`.
 *
 * Hand-written rather than using `URL`: the WHATWG URL parser lowercases hosts,
 * strips some characters, and requires a scheme — none of which is right for a
 * filesystem path. Rust does the real resolution; this only has to agree with it
 * for the fake's inputs.
 */
function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return (absolute ? "/" : "") + out.join("/");
}

/**
 * Mirrors `is_external` in `links.rs`, using the platform URL parser.
 *
 * A single-letter scheme is a Windows drive letter, not a protocol — same carve-
 * out as the Rust side.
 */
function isExternalHref(href: string): boolean {
  if (href === "" || href.startsWith("#") || href.startsWith("//")) return true;
  try {
    return new URL(href).protocol.replace(":", "").length > 1;
  } catch {
    return false;
  }
}

export function createFakeIpc(options: FakeIpcOptions = {}): FakeIpc {
  const files: Record<string, string> = { ...(options.files ?? {}) };
  const themes: Record<string, string> = { ...(options.themes ?? {}) };
  const plugins: Record<string, string> = { ...(options.plugins ?? {}) };
  const modified: Record<string, number> = { ...(options.modified ?? {}) };
  let css = options.css ?? "";
  let settings: Settings = { ...DEFAULT_SETTINGS, ...(options.settings ?? {}) };
  let pickResult = options.pickResult ?? [];
  const editorAvailable = options.editorAvailable ?? true;
  const launchPaths = [...(options.launchPaths ?? [])];

  const calls: FakeIpcCalls = {
    watches: [],
    readDocuments: [],
    readFolders: [],
    folderScans: [],
    editStylesheet: 0,
    settingsWrites: [],
    newWindows: [],
    editedDocuments: [],
    revealed: [],
    menuEnabled: [],
  };

  const failures = new Map<string, unknown>();

  function checkFailure(key: string): void {
    if (!failures.has(key)) return;
    const error = failures.get(key);
    failures.delete(key);
    throw error;
  }

  /** A directory exists if any known markdown file lives beneath it. */
  function isFolder(path: string): boolean {
    const prefix = `${path.replace(/\/+$/, "")}/`;
    return Object.keys(files).some((f) => f.startsWith(prefix));
  }

  return {
    calls,

    lastWatch() {
      return calls.watches.at(-1) ?? null;
    },

    mutate(path, text) {
      files[path] = text;
    },

    remove(path) {
      delete files[path];
      delete modified[path];
    },

    setModified(path, millis) {
      modified[path] = millis;
    },

    setCss(next) {
      css = next;
    },

    setPickResult(paths) {
      pickResult = paths;
    },

    failNext(command, error) {
      failures.set(command, error);
    },

    async readDocument(path: string): Promise<Document> {
      checkFailure("readDocument");
      calls.readDocuments.push(path);
      const text = files[path];
      if (text === undefined) {
        // Shape matches Rust's serialized Error, so `asIpcError` treats it the
        // same way it treats a real rejection.
        throw { kind: "notFound", message: `no such file: ${path}` };
      }
      return {
        path,
        name: nameOf(path),
        text,
        size: text.length,
        // Null unless a test set one. Mirrors a filesystem that doesn't report
        // mtime, which is the case the UI has to degrade gracefully for.
        modified: modified[path] ?? null,
      };
    },

    async readHead(path: string, maxBytes: number): Promise<Document> {
      checkFailure("readDocument");
      const text = files[path];
      if (text === undefined) {
        throw { kind: "notFound", message: `no such file: ${path}` };
      }
      return {
        path,
        name: nameOf(path),
        text: text.slice(0, maxBytes),
        // Full size, not the slice — the preview shows a fragment but the size is
        // about the file. Mirrors `read_head` in document.rs.
        size: text.length,
        modified: modified[path] ?? null,
      };
    },

    async readFolder(path: string, opts?: ScanOptions): Promise<FolderTree> {
      checkFailure("readFolder");
      calls.readFolders.push(path);
      calls.folderScans.push({ path, maxDepth: opts?.maxDepth });
      if (!isFolder(path)) {
        throw { kind: "notADirectory", message: `not a directory: ${path}` };
      }
      return buildFakeTree(files, path, opts?.maxDepth);
    },

    async classifyPaths(paths: string[]): Promise<PathKind[]> {
      checkFailure("classifyPaths");
      return paths.map((path) => {
        if (files[path] !== undefined) {
          return isMarkdownPath(path)
            ? { kind: "file", path, name: nameOf(path) }
            : { kind: "unsupported", path, name: nameOf(path) };
        }
        if (isFolder(path)) return { kind: "folder", path, name: nameOf(path) };
        return { kind: "missing", path };
      });
    },

    async resolveRelative(
      from: string,
      href: string,
      roots: string[],
    ): Promise<Resolved> {
      const [target] = href.split("#");
      if (isExternalHref(target)) return { kind: "external", href };

      const decoded = decodeURIComponent(target);
      // Join against the containing directory, and let an absolute target
      // replace the base — matching Rust's `Path::join` semantics.
      const baseDir = from.slice(0, from.lastIndexOf("/"));
      const path = normalizePath(
        decoded.startsWith("/") ? decoded : `${baseDir}/${decoded}`,
      );

      if (files[path] === undefined) {
        if (isFolder(path)) return { kind: "unsupported", path };
        return { kind: "missing", path };
      }
      if (!isMarkdownPath(path)) return { kind: "unsupported", path };

      for (const root of roots) {
        // Component-boundary comparison, not a raw prefix: `/w/notes` is not
        // inside `/w/note`.
        if (path === root || path.startsWith(`${root}/`)) {
          return { kind: "inside", path, root };
        }
      }
      return { kind: "outside", path };
    },

    async watch(request: WatchRequest): Promise<void> {
      // Cloned: the caller may hold and mutate the sets it passed.
      calls.watches.push({
        files: [...request.files],
        folders: [...request.folders],
      });
    },

    async userStylesheet(): Promise<Stylesheet> {
      return { path: "/config/custom.css", css };
    },

    async editUserStylesheet(): Promise<void> {
      calls.editStylesheet += 1;
    },

    async editDocument(path: string): Promise<void> {
      checkFailure("editedDocuments");
      if (files[path] === undefined) {
        throw { kind: "notFound", message: `no such file: ${path}` };
      }
      calls.editedDocuments.push(path);
    },

    async editorAvailable(): Promise<boolean> {
      checkFailure("editorAvailable");
      return editorAvailable;
    },

    async revealInFileManager(path: string): Promise<void> {
      checkFailure("revealed");
      calls.revealed.push(path);
    },

    async listThemes(): Promise<ThemeInfo[]> {
      return Object.keys(themes)
        .map((name) => ({
          name,
          // Mirrors `theme_label` in stylesheet.rs.
          label: name
            .replace(/\.css$/, "")
            .replace(/[-_]/g, " ")
            .replace(/^./, (c) => c.toUpperCase()),
          path: `/config/themes/${name}`,
          // The full source, which is what `read_preview` in stylesheet.rs is *designed*
          // to approximate — it extracts the token blocks precisely so a theme's dark
          // palette survives even when the file is large.
          //
          // Modelled as "everything the picker needs" rather than as a byte slice on
          // purpose: a fake that truncated at 2048 would fail for a long theme even
          // where the real Rust succeeds, which is the opposite of a useful fake. The
          // extraction itself is tested on the Rust side, against the real files.
          previewCss: themes[name],
        }))
        // Default first, then alphabetical — mirroring `list_themes` in stylesheet.rs.
        // The fake exists to model the Rust wire invariants, and ordering is one of
        // them: a picker tested against alphabetical-only ordering would pass here and
        // put the default fifth in the real app.
        .sort(
          (a, b) =>
            Number(a.name !== DEFAULT_THEME) - Number(b.name !== DEFAULT_THEME) ||
            a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
        );
    },

    async readTheme(name: string): Promise<Stylesheet> {
      const themeCss = themes[name];
      if (themeCss === undefined) {
        throw { kind: "notFound", message: `no such theme: ${name}` };
      }
      return { path: `/config/themes/${name}`, css: themeCss };
    },

    async listPlugins(): Promise<PluginInfo[]> {
      return Object.keys(plugins)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .map((name) => ({ name, path: `/config/plugins/${name}` }));
    },

    async readPlugin(name: string): Promise<string> {
      const source = plugins[name];
      if (source === undefined) {
        throw { kind: "notFound", message: `no such plugin: ${name}` };
      }
      return source;
    },

    async revealPluginsDir(): Promise<string> {
      return "/config/plugins";
    },

    async setMenuEnabled(enabled: Record<string, boolean>): Promise<void> {
      // Cloned: the caller may reuse the object it passed.
      calls.menuEnabled.push({ ...enabled });
    },

    async readSettings(): Promise<Settings> {
      return { ...settings };
    },

    async writeSettings(next: Settings): Promise<void> {
      checkFailure("settingsWrites");
      settings = { ...next };
      calls.settingsWrites.push({ ...next });
    },

    async takeLaunchPaths(): Promise<string[]> {
      return launchPaths.splice(0, launchPaths.length);
    },

    async openInNewWindow(path: string): Promise<void> {
      checkFailure("newWindows");
      if (files[path] === undefined) {
        throw { kind: "notFound", message: `no such file: ${path}` };
      }
      calls.newWindows.push(path);
    },

    async pickPaths(): Promise<string[]> {
      return pickResult;
    },
  };
}
