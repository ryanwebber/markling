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

import { basename, canGoBack, canGoForward, rootContaining } from "./selectors.ts";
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
}

export function createCommands(deps: CommandDeps): Command<never>[] {
  const { actions, copyText, openPalette, openFind } = deps;

  /** Commands taking a right-clicked path; typed loosely to fit the registry. */
  const pathCommand = (command: Command<PathTarget>): Command<never> =>
    command as unknown as Command<never>;

  return [
    {
      id: COMMAND_IDS.openFile,
      label: "Open File…",
      binding: "mod+o",
      surfaces: ["toolbar", "palette"],
      run: () => actions.openViaDialog(false),
    },
    {
      id: COMMAND_IDS.openFolder,
      label: "Open Folder…",
      binding: "mod+shift+o",
      surfaces: ["palette"],
      run: () => actions.openViaDialog(true),
    },
    {
      id: COMMAND_IDS.quickOpen,
      label: "Quick Open…",
      binding: "mod+j",
      // Absent from the palette itself: opening it from inside it is a no-op that
      // just occupies a row.
      surfaces: [],
      enabled: () => openPalette !== undefined,
      run: () => openPalette?.(),
    },
    {
      id: COMMAND_IDS.find,
      label: "Find in Document…",
      binding: "mod+f",
      surfaces: ["palette"],
      // Nothing to search with no document showing.
      enabled: ({ state }) => openFind !== undefined && state.activePath !== null,
      run: () => openFind?.(),
    },
    {
      id: COMMAND_IDS.goBack,
      label: "Back",
      binding: "mod+[",
      surfaces: ["toolbar"],
      enabled: ({ state }) => canGoBack(state),
      run: () => actions.goBack(),
    },
    {
      id: COMMAND_IDS.goForward,
      label: "Forward",
      binding: "mod+]",
      surfaces: ["toolbar"],
      enabled: ({ state }) => canGoForward(state),
      run: () => actions.goForward(),
    },
    {
      id: COMMAND_IDS.toggleSidebar,
      label: "Toggle Sidebar",
      binding: "mod+\\",
      surfaces: ["toolbar", "palette"],
      // Only meaningful once something is open.
      enabled: ({ state }) => state.roots.length > 0,
      run: ({ state }) =>
        actions.setSidebarCollapsed(!state.ui.sidebarCollapsed),
    },
    {
      id: COMMAND_IDS.editDocument,
      label: "Edit Document",
      binding: "mod+e",
      surfaces: ["toolbar", "palette"],
      // Nothing to edit with no document showing.
      enabled: ({ state }) => state.activePath !== null,
      run: () => actions.editActiveDocument(),
    },
    {
      id: COMMAND_IDS.editStylesheet,
      label: "Edit Custom CSS",
      // Lives in the theme menu rather than the toolbar: it's a styling action,
      // and the toolbar slot it used to occupy now edits the document.
      surfaces: ["palette"],
      run: () => actions.editStylesheet(),
    },
    {
      id: COMMAND_IDS.revealPlugins,
      label: "Open Plugins Folder",
      // The only way most users will find the folder at all. Seeds the example on first
      // call, so the folder always exists and documents itself.
      surfaces: ["palette"],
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
