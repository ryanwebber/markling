/**
 * Loading user plugins from disk.
 *
 * Two steps, deliberately split:
 *
 *   1. **Rust reads the file** (`readPlugin`), so path validation lives where the filesystem
 *      access already does — the webview gains no new reach.
 *   2. **JS evaluates the text** as an ES module via a blob URL, because that's the only way
 *      to turn source into a module with real `export default` semantics. A user's plugin is
 *      then written exactly like a built-in one.
 *
 * Requires `script-src 'self' blob:` in the CSP. Deliberately *not* `asset:`: allowing that
 * would make every file under the asset scope (`$HOME/**`) script-loadable, which is a far
 * wider grant than "the plugins folder".
 *
 * ## Trust
 *
 * A loaded plugin runs in the app's realm. It can reach `window`, the store, and the Tauri
 * IPC bridge — and therefore every command, and therefore the filesystem. Installing one is
 * equivalent to running an unsandboxed program. That's an accepted trade for a tool where you
 * write your own plugins, and no amount of output sanitizing changes it: the sanitizer and the
 * shadow root defend against hostile *diagram source*, not hostile *plugin code*.
 *
 * What this module does guard against is *accidents* — a malformed plugin, a syntax error, a
 * missing export. Those are common and shouldn't break the app, so every failure is contained
 * to the plugin that caused it and reported rather than thrown.
 */

import type { Ipc } from "../bridge/ipc.ts";
import type { PluginRegistry } from "./registry.ts";
import type { ContentPlugin } from "./types.ts";

export interface PluginLoadFailure {
  /** Filename, since a plugin that failed to load may have no usable id. */
  name: string;
  reason: string;
}

export interface PluginLoadResult {
  loaded: readonly string[];
  failed: readonly PluginLoadFailure[];
}

export interface PluginLoaderDeps {
  ipc: Ipc;
  registry: PluginRegistry;
  /**
   * Turns source text into a module namespace.
   *
   * Injected because `import()` of a blob URL can't run in the node test environment — and
   * because the interesting logic here is *validation*, which shouldn't need a browser to
   * test. Production passes `importModule`.
   */
  evaluate?(source: string, name: string): Promise<unknown>;
}

/**
 * Evaluate source as an ES module.
 *
 * The blob URL is intentionally not revoked. Revoking it immediately can race the engine's
 * fetch of the module, and revoking it later would do nothing useful — the module is already
 * resident and can never be unloaded. One small leak per plugin, once per session.
 */
export async function importModule(source: string, name: string): Promise<unknown> {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    // `@vite-ignore` because the specifier is a runtime value; without it Vite tries to
    // resolve and bundle it at build time, which fails.
    return await import(/* @vite-ignore */ url);
  } catch (err) {
    // Syntax errors surface here, and the blob URL in the message is meaningless to a user —
    // so the filename is reattached.
    throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Check that a module's default export is usable as a plugin.
 *
 * Structural rather than nominal: a user's plugin is a plain object literal, so there's no
 * class or brand to check. Validating up front means a typo produces one clear message at
 * load, instead of a `TypeError` from deep inside `enhance` for every matching block.
 */
export function validatePlugin(candidate: unknown): ContentPlugin | string {
  if (typeof candidate !== "object" || candidate === null) {
    return "default export must be an object";
  }

  const plugin = candidate as Partial<ContentPlugin>;

  if (typeof plugin.id !== "string" || plugin.id.trim() === "") {
    return "missing a non-empty string `id`";
  }

  if (typeof plugin.render !== "function") {
    return "missing a `render` function";
  }

  const claim = plugin.claim;
  if (typeof claim !== "object" || claim === null) {
    return "missing a `claim` object";
  }

  const fences = claim.fences;
  const delimiters = claim.delimiters;
  const hasFences = Array.isArray(fences) && fences.length > 0;
  const hasDelimiters = Array.isArray(delimiters) && delimiters.length > 0;

  // A plugin claiming nothing would load cleanly and then never run, which reads as the
  // plugin system being broken rather than the plugin being incomplete.
  if (!hasFences && !hasDelimiters) {
    return "`claim` must list at least one of `fences` or `delimiters`";
  }

  if (hasFences && fences.some((f) => typeof f !== "string")) {
    return "`claim.fences` must contain only strings";
  }

  if (hasDelimiters) {
    for (const delimiter of delimiters) {
      if (
        typeof delimiter?.open !== "string" ||
        typeof delimiter?.close !== "string" ||
        delimiter.open === "" ||
        delimiter.close === ""
      ) {
        return "`claim.delimiters` entries need non-empty `open` and `close`";
      }
      if (delimiter.display !== "block" && delimiter.display !== "inline") {
        return "`claim.delimiters` entries need `display` of \"block\" or \"inline\"";
      }
    }
  }

  if (plugin.styles !== undefined && typeof plugin.styles !== "string") {
    return "`styles` must be a string when present";
  }

  return plugin as ContentPlugin;
}

/**
 * Load every plugin in the config folder.
 *
 * Never rejects. A user's plugin folder is exactly the sort of place where half-finished
 * files live, and one broken plugin must not stop the others loading or prevent the app
 * starting — so failures are collected and returned for the caller to surface.
 */
export async function loadUserPlugins(
  deps: PluginLoaderDeps,
): Promise<PluginLoadResult> {
  const { ipc, registry, evaluate = importModule } = deps;

  const loaded: string[] = [];
  const failed: PluginLoadFailure[] = [];

  let listing;
  try {
    listing = await ipc.listPlugins();
  } catch (err) {
    // No plugins folder is not an error worth surfacing — it's the default state.
    return { loaded, failed };
  }

  for (const info of listing) {
    try {
      const source = await ipc.readPlugin(info.name);
      const module = await evaluate(source, info.name);

      const candidate = (module as { default?: unknown } | null)?.default;
      if (candidate === undefined) {
        failed.push({ name: info.name, reason: "no `default` export" });
        continue;
      }

      const result = validatePlugin(candidate);
      if (typeof result === "string") {
        failed.push({ name: info.name, reason: result });
        continue;
      }

      // Built-ins are registered first, so a user plugin can't take over a language the app
      // already handles — the registry keeps the first claim on each fence.
      registry.register(result);
      loaded.push(result.id);
    } catch (err) {
      failed.push({
        name: info.name,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { loaded, failed };
}
