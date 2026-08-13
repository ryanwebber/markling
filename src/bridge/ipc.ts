/**
 * Typed `invoke` wrappers — one of only two modules that may import
 * `@tauri-apps/api`.
 *
 * Everything native is behind the `Ipc` interface, which buys three things:
 * `mock.ts` gives a plain-browser dev loop with no Rust rebuild, every action
 * becomes unit-testable, and a Tauri API change touches exactly one file.
 */

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import {
  MARKDOWN_EXTENSIONS,
  asIpcError,
  type Document,
  type FolderTree,
  type PathKind,
  type PluginInfo,
  type Resolved,
  type ScanOptions,
  type Settings,
  type Stylesheet,
  type ThemeInfo,
  type WatchRequest,
} from "./types.ts";

export interface Ipc {
  readDocument(path: string): Promise<Document>;
  /** First `maxBytes` of a document, for hover previews. */
  readHead(path: string, maxBytes: number): Promise<Document>;
  readFolder(path: string, opts?: ScanOptions): Promise<FolderTree>;
  classifyPaths(paths: string[]): Promise<PathKind[]>;
  /** Resolve a markdown link target against the open roots. */
  resolveRelative(from: string, href: string, roots: string[]): Promise<Resolved>;
  watch(request: WatchRequest): Promise<void>;
  userStylesheet(): Promise<Stylesheet>;
  editUserStylesheet(): Promise<void>;
  /** Open a document in an external editor. */
  editDocument(path: string): Promise<void>;
  /**
   * Whether a named external editor is configured.
   *
   * False means `editDocument` would fall through to the OS default handler, which
   * for markdown is often markling itself — so the UI hides its edit affordance
   * rather than offering an action that appears to do nothing. See `editor.rs`.
   */
  editorAvailable(): Promise<boolean>;
  /** Show a path in the OS file manager. */
  revealInFileManager(path: string): Promise<void>;
  listThemes(): Promise<ThemeInfo[]>;
  readTheme(name: string): Promise<Stylesheet>;
  /** User plugin files in the config dir. Seeds an example on first call. */
  listPlugins(): Promise<PluginInfo[]>;
  /** One plugin's source text, by filename. */
  readPlugin(name: string): Promise<string>;
  /** Reveal the plugins folder, so the feature is findable at all. */
  revealPluginsDir(): Promise<string>;
  /**
   * Enable or disable native menu items, keyed by command id.
   *
   * The menu lives in Rust but every `enabled` predicate lives in the command registry, so
   * this is how that knowledge reaches the menu bar. Batched: one state change costs one
   * round-trip rather than one per item.
   */
  setMenuEnabled(enabled: Record<string, boolean>): Promise<void>;
  readSettings(): Promise<Settings>;
  writeSettings(settings: Settings): Promise<void>;
  takeLaunchPaths(): Promise<string[]>;
  /** Open one document in a new single-file window. */
  openInNewWindow(path: string): Promise<void>;
  /** Native file/folder picker. Resolves to `[]` when cancelled. */
  pickPaths(options: { directory: boolean }): Promise<string[]>;
}

/**
 * Rethrow as a normalized `IpcError`.
 *
 * Without this, every call site has to cope with both Rust's `{kind, message}`
 * and JS `Error`s. Normalizing at the boundary means the store only handles one
 * shape.
 */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw asIpcError(err);
  }
}

export function createTauriIpc(): Ipc {
  return {
    readDocument: (path) => call(() => invoke<Document>("read_document", { path })),

    readHead: (path, maxBytes) =>
      call(() => invoke<Document>("read_head", { path, maxBytes })),

    readFolder: (path, opts) =>
      call(() => invoke<FolderTree>("read_folder", { path, opts })),

    classifyPaths: (paths) =>
      call(() => invoke<PathKind[]>("classify_paths", { pathsIn: paths })),

    resolveRelative: (from, href, roots) =>
      call(() => invoke<Resolved>("resolve_relative", { from, href, roots })),

    watch: (request) => call(() => invoke<void>("watch", { request })),

    userStylesheet: () => call(() => invoke<Stylesheet>("user_stylesheet")),

    editUserStylesheet: () => call(() => invoke<void>("edit_user_stylesheet")),

    editDocument: (path) => call(() => invoke<void>("edit_document", { path })),

    editorAvailable: () => call(() => invoke<boolean>("editor_available")),

    revealInFileManager: (path) =>
      call(async () => {
        const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
        await revealItemInDir(path);
      }),

    listThemes: () => call(() => invoke<ThemeInfo[]>("list_themes")),

    readTheme: (name) => call(() => invoke<Stylesheet>("read_theme", { name })),

    listPlugins: () => call(() => invoke<PluginInfo[]>("list_plugins")),

    readPlugin: (name) => call(() => invoke<string>("read_plugin", { name })),

    revealPluginsDir: () => call(() => invoke<string>("reveal_plugins_dir")),

    setMenuEnabled: (enabled) =>
      call(() => invoke<void>("set_menu_enabled", { enabled })),

    readSettings: () => call(() => invoke<Settings>("read_settings")),

    writeSettings: (settings) =>
      call(() => invoke<void>("write_settings", { settings })),

    takeLaunchPaths: () => call(() => invoke<string[]>("take_launch_paths")),

    openInNewWindow: (path) =>
      call(() => invoke<void>("open_in_new_window", { path })),

    pickPaths: ({ directory }) =>
      call(async () => {
        const result = await openDialog({
          multiple: !directory,
          directory,
          filters: directory
            ? undefined
            : [{ name: "Markdown", extensions: [...MARKDOWN_EXTENSIONS] }],
        });
        if (result === null) return [];
        return Array.isArray(result) ? result : [result];
      }),
  };
}

/** One entry in a native context menu. */
export interface NativeMenuItem {
  id: string;
  label: string;
  enabled?: boolean;
  /** Renders a separator; `label`, `id`, and `run` are ignored. */
  separator?: boolean;
  run?(): void;
}

/**
 * Show a native context menu at the pointer.
 *
 * Native rather than an HTML popup: a right-click menu is an OS affordance, and a
 * custom one gets details wrong in ways users notice — it can't extend past the
 * window bounds, doesn't match system appearance or animation, and ignores
 * platform conventions for ordering and keyboard behaviour.
 *
 * Each item's `run` is invoked when chosen. Callback rather than a resolved id
 * because Tauri gives no "menu dismissed" signal: `popup()` resolves once the menu
 * is *shown*, so a promise-of-selection would either hang on dismissal or need a
 * timeout racing the user's click.
 *
 * Kept here so `@tauri-apps/api` stays confined to this module.
 */
export async function showContextMenu(
  items: readonly NativeMenuItem[],
): Promise<void> {
  const { Menu } = await import("@tauri-apps/api/menu");

  const menu = await Menu.new({
    items: items.map((item) =>
      item.separator
        ? { item: "Separator" }
        : {
            id: item.id,
            text: item.label,
            enabled: item.enabled ?? true,
            action: () => item.run?.(),
          },
    ),
  });

  // No position argument: Tauri pops at the current mouse location, which is
  // where a context menu belongs and saves converting coordinates.
  await menu.popup();
}

/** True when running inside the Tauri webview rather than a plain browser. */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Convert a filesystem path into a URL the webview may load.
 *
 * Kept here rather than in the renderer so `@tauri-apps/api` stays confined to
 * this module. Under a strict CSP a bare `file://` URL is blocked, so local
 * images need the `asset:` protocol.
 */
export function resolveAssetUrl(path: string): string {
  return convertFileSrc(path);
}
