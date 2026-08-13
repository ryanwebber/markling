/**
 * The app's commands.
 *
 * Separate from `commands.ts` (the mechanism) so the registry stays generic and
 * this file reads as a manifest: every verb the app has, what it's bound to, and
 * where it appears.
 *
 * Adding a feature means adding an entry here — not wiring a shortcut, a toolbar
 * button, and a menu item in three places.
 */

import {
  basename,
  canEditActive,
  canGoBack,
  canGoForward,
  rootContaining,
} from "./selectors.ts";
import type { Command } from "./commands.ts";
import type { SessionActions } from "./session.ts";

/** What the sidebar context menu passes as a target. */
export interface PathTarget {
  path: string;
  kind: "file" | "dir";
  rootPath: string;
}

export const COMMAND_IDS = {
  openFile: "file.open",
  openFolder: "file.openFolder",
  quickOpen: "view.quickOpen",
  outline: "view.outline",
  find: "view.find",
  goBack: "nav.back",
  goForward: "nav.forward",
  toggleSidebar: "view.toggleSidebar",
  editDocument: "document.edit",
  editStylesheet: "theme.editStylesheet",
  revealPlugins: "plugins.reveal",
  copyPath: "path.copy",
  copyRelativePath: "path.copyRelative",
  revealInFileManager: "path.reveal",
  revealActive: "path.revealActive",
  closeRoot: "file.closeRoot",
} as const;

/**
 * What the OS calls its file manager.
 *
 * Users know the app by name, so "Reveal in Finder" reads as native while
 * "Reveal in File Manager" reads as generic software. Resolved from the platform
 * rather than hardcoded to macOS.
 */
function fileManagerName(): string {
  const platform =
    typeof navigator === "undefined" ? "" : navigator.platform.toLowerCase();
  if (platform.includes("mac")) return "Finder";
  if (platform.includes("win")) return "Explorer";
  return "File Manager";
}

export interface CommandDeps {
  actions: SessionActions;
  /** Copy to the clipboard. Injected so this file stays DOM-free and testable. */
  copyText(text: string): Promise<void>;
  /** Open the quick-open palette. Injected: the shell owns the overlay. */
  openPalette?(): void;
  /** Open the find bar. Injected: the shell owns the overlay. */
  openFind?(): void;
  /** Open the document outline panel. Injected: the shell owns the panel. */
  openOutline?(): void;
}

export function createCommands(deps: CommandDeps): Command<never>[] {
  const { actions, copyText, openPalette, openFind, openOutline } = deps;

  /** Commands taking a right-clicked path; typed loosely to fit the registry. */
  const pathCommand = (command: Command<PathTarget>): Command<never> =>
    command as unknown as Command<never>;

  return [
    {
      id: COMMAND_IDS.openFile,
      label: "Open File…",
      binding: "mod+o",
      surfaces: ["toolbar", "palette", "menu"],
      run: () => actions.openViaDialog(false),
    },
    {
      id: COMMAND_IDS.openFolder,
      label: "Open Folder…",
      binding: "mod+shift+o",
      surfaces: ["palette", "menu"],
      run: () => actions.openViaDialog(true),
    },
    {
      id: COMMAND_IDS.quickOpen,
      label: "Quick Open…",
      binding: "mod+j",
      // Absent from the palette itself: opening it from inside it is a no-op that
      // just occupies a row. Present in the menu, where discoverability is the point.
      surfaces: ["menu"],
      enabled: () => openPalette !== undefined,
      run: () => openPalette?.(),
    },
    {
      id: COMMAND_IDS.outline,
      label: "Jump to Section…",
      binding: "mod+shift+j",
      surfaces: ["menu", "palette"],
      // The outline is read from the rendered article, so it needs a *complete*
      // document — mirroring the titlebar button's own gate.
      enabled: ({ state }) => {
        if (openOutline === undefined || state.activePath === null) return false;
        const doc = state.documents.get(state.activePath);
        return doc?.status === "loaded" && doc.complete;
      },
      run: () => openOutline?.(),
    },
    {
      id: COMMAND_IDS.find,
      label: "Find in Document…",
      binding: "mod+f",
      surfaces: ["palette", "menu"],
      // Nothing to search with no document showing.
      enabled: ({ state }) => openFind !== undefined && state.activePath !== null,
      run: () => openFind?.(),
    },
    {
      id: COMMAND_IDS.goBack,
      label: "Back",
      binding: "mod+[",
      surfaces: ["toolbar", "menu"],
      enabled: ({ state }) => canGoBack(state),
      run: () => actions.goBack(),
    },
    {
      id: COMMAND_IDS.goForward,
      label: "Forward",
      binding: "mod+]",
      surfaces: ["toolbar", "menu"],
      enabled: ({ state }) => canGoForward(state),
      run: () => actions.goForward(),
    },
    {
      id: COMMAND_IDS.toggleSidebar,
      label: "Toggle Sidebar",
      binding: "mod+\\",
      surfaces: ["toolbar", "palette", "menu"],
      // Only meaningful once something is open.
      enabled: ({ state }) => state.roots.length > 0,
      run: ({ state }) =>
        actions.setSidebarCollapsed(!state.ui.sidebarCollapsed),
    },
    {
      id: COMMAND_IDS.editDocument,
      label: "Edit Document",
      binding: "mod+e",
      surfaces: ["toolbar", "palette", "menu"],
      // Needs a document *and* a configured editor — without one the action would
      // fall through to the OS default handler and appear to do nothing. Gating the
      // command rather than just the button also keeps `mod+e` and the palette entry
      // consistent with the toolbar.
      enabled: ({ state }) => canEditActive(state),
      run: () => actions.editActiveDocument(),
    },
    {
      id: COMMAND_IDS.editStylesheet,
      label: "Edit Custom CSS",
      // Lives in the theme menu rather than the toolbar: it's a styling action,
      // and the toolbar slot it used to occupy now edits the document.
      surfaces: ["palette", "menu"],
      run: () => actions.editStylesheet(),
    },
    {
      id: COMMAND_IDS.revealPlugins,
      label: "Open Plugins Folder",
      // The only way most users will find the folder at all. Seeds the example on first
      // call, so the folder always exists and documents itself.
      surfaces: ["palette", "menu"],
      run: () => actions.revealPluginsDir(),
    },

    pathCommand({
      id: COMMAND_IDS.copyPath,
      label: "Copy Path",
      surfaces: ["sidebarContext"],
      run: ({ target }) => copyText(target.path),
    }),
    pathCommand({
      id: COMMAND_IDS.copyRelativePath,
      label: "Copy Relative Path",
      surfaces: ["sidebarContext"],
      // Only meaningful inside a folder root; a lone file root has no useful
      // relative form.
      enabled: ({ state, target }) =>
        rootContaining(state, target.path)?.kind === "folder",
      run: ({ state, target }) => {
        const root = rootContaining(state, target.path);
        const relative =
          root && target.path.startsWith(`${root.path}/`)
            ? target.path.slice(root.path.length + 1)
            : basename(target.path);
        return copyText(relative);
      },
    }),
    {
      id: COMMAND_IDS.revealActive,
      label: `Reveal in ${fileManagerName()}`,
      binding: "mod+shift+r",
      // A separate command from `path.reveal`, which takes the right-clicked path from
      // the sidebar. The menu has no target to pass, so it acts on the active document —
      // the same verb, but sourcing its path from state rather than from a click.
      surfaces: ["menu"],
      enabled: ({ state }) => state.activePath !== null,
      run: ({ state }) =>
        state.activePath === null
          ? undefined
          : actions.revealInFileManager(state.activePath),
    },

    pathCommand({
      id: COMMAND_IDS.revealInFileManager,
      label: `Reveal in ${fileManagerName()}`,
      surfaces: ["sidebarContext"],
      run: ({ target }) => actions.revealInFileManager(target.path),
    }),
    pathCommand({
      id: COMMAND_IDS.closeRoot,
      label: "Close",
      surfaces: ["sidebarContext"],
      // Only root rows can be closed — closing a nested file is meaningless.
      enabled: ({ state, target }) =>
        state.roots.some((r) => r.path === target.path),
      run: ({ target }) => actions.closeRoot(target.path),
    }),
  ];
}
