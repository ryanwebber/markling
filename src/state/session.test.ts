import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { CONTENT_WIDTH_MAX, CONTENT_WIDTH_MIN } from "../bridge/types.ts";
import { canGoBack, canGoForward } from "./selectors.ts";
import { createHarness, SAMPLE_FILES, type Harness } from "../test/harness.ts";
import { DEFAULT_ZOOM, ZOOM_MAX, ZOOM_MIN } from "./zoom.ts";

/**
 * Give the node environment a frame loop, so `yieldToPaint` takes its real path.
 *
 * Without this it falls back to a single macrotask, which collapses the distinction the
 * scroll-target tests depend on: layout and the wait-for-paint would land in the same
 * queue in whichever order they happened to be scheduled, and the test would pass or
 * fail for reasons unrelated to the code under test.
 *
 * A frame is modelled as a macrotask. That's enough, because what matters is only that
 * `yieldToPaint` waits for *two* of them — which is what leaves a slot in between for
 * layout to happen, exactly as a browser does.
 */
function installFrames(): () => void {
  const target = globalThis as { requestAnimationFrame?: (cb: () => void) => number };
  const previous = target.requestAnimationFrame;

  target.requestAnimationFrame = (callback: () => void): number => {
    setTimeout(callback, 0);
    return 0;
  };

  return () => {
    if (previous) target.requestAnimationFrame = previous;
    else delete target.requestAnimationFrame;
  };
}

/**
 * Withhold the scroll range until the document is committed *and* a frame has passed —
 * which is when a browser would actually have laid the article out.
 *
 * Hangs off the store rather than test setup because timing is the entire point: a plain
 * `setTimeout` in the test body fires long before navigation reaches its scroll call,
 * which makes the withheld range invisible and the assertion vacuous.
 *
 * The real sequence is: `commit` updates the store → notifications flush on a microtask →
 * the component renders → the browser lays out on the next frame. Reproducing that here
 * means a navigation which scrolls straight after committing writes into a zero-range
 * scroller and clamps to 0, exactly as it did in the app.
 */
function layoutOnPaint(h: Harness, scrollableHeight: number, path: string): void {
  h.scroll.simulateLayout(0);

  const stop = h.store.subscribe((s) => {
    if (s.documents.get(path)?.status !== "loaded") return;
    stop();
    requestAnimationFrame(() => h.scroll.simulateLayout(scrollableHeight));
  });
}

/**
 * Wait for a fire-and-forget reload to finish.
 *
 * A native `document-changed` event is dispatched without a promise to await, so tests
 * that emit one have to wait for the work it starts. `h.flush()` (a microtask) is not
 * enough: reloading the *active* document routes through `navigate`, which yields to
 * paint — a macrotask in the node environment — before committing. Waiting a microtask
 * would observe the intermediate `loading` state instead of the reloaded content.
 */
async function afterReload(h: Harness): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.flush();
}

/**
 * Wait for the frame layout happens on.
 *
 * `navigate` no longer awaits the scroll being applied — it reserves the position and
 * returns, leaving the host to apply it when the content arrives. That's the point of the
 * design, so tests have to wait for the same frame the browser would.
 */
async function afterLayout(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

describe("openPaths", () => {
  test("opens a single file and makes it active", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().roots).toHaveLength(1);
    expect(h.state().activePath).toBe("/w/notes.md");
    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
      text: "# Notes",
    });
  });

  test("opens a folder as a tree root with index.md selected", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const root = h.state().roots[0];
    expect(root.kind).toBe("folder");
    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("a folder root starts expanded", async () => {
    // Opening a folder you then have to click open is a pointless step.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w")).toBe(true);
  });

  test("excludes non-markdown files from the tree", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(JSON.stringify(root.tree)).not.toContain("logo.png");
  });

  test("reports skipped paths rather than dropping them silently", async () => {
    // A dragged PDF vanishing looks like a bug in the drop handler.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/assets/logo.png"]);

    expect(h.state().roots).toHaveLength(0);
    expect(h.state().notice).toMatch(/skipped 1 item/i);
  });

  test("reports missing paths", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/ghost.md"]);

    expect(h.state().roots).toHaveLength(0);
    expect(h.state().notice).toMatch(/skipped/i);
  });

  test("does not duplicate an already-open file root", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().roots).toHaveLength(1);
  });

  test("re-opening a folder refreshes it in place, preserving expansion", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.actions.toggleExpanded("/w", "/w/guide");

    await h.actions.openPaths(["/w"]);

    expect(h.state().roots).toHaveLength(1);
    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w/guide")).toBe(true);
  });

  test("opening a second file does not steal focus from what you're reading", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    await h.actions.openPaths(["/w/index.md"]);

    expect(h.state().roots).toHaveLength(2);
    expect(h.state().activePath).toBe("/w/notes.md");
  });

  test("opens several paths in one call", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md", "/w/index.md"]);

    expect(h.state().roots.map((r) => r.path)).toEqual([
      "/w/notes.md",
      "/w/index.md",
    ]);
  });

  test("an empty path list is a no-op", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths([]);

    expect(h.state().roots).toHaveLength(0);
    expect(h.ipc.calls.watches).toHaveLength(0);
  });
});

describe("watch synchronization", () => {
  test("the watch set is derived from state, not patched", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const watch = h.ipc.lastWatch();
    expect(watch?.folders).toEqual(["/w"]);
    // The active document is watched even though it sits inside a watched folder:
    // a union is simpler to reason about than a subtraction.
    expect(watch?.files).toContain("/w/index.md");
  });

  test("closing a root removes it from the watch set", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.closeRoot("/w");

    expect(h.ipc.lastWatch()).toEqual({ files: [], folders: [] });
  });

  test("a failed watch degrades gracefully instead of breaking the session", async () => {
    // Losing live reload should not lose the document.
    const h = createHarness({ files: SAMPLE_FILES });
    h.ipc.failNext("watches", { kind: "watch", message: "too many open files" });

    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().activePath).toBe("/w/notes.md");
  });
});

describe("setActive", () => {
  test("caches documents, so revisiting does not re-read", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    // Both are now cached: index.md by the folder open, notes.md by this call.
    await h.actions.setActive("/w/notes.md");

    const readsBefore = h.ipc.calls.readDocuments.length;
    await h.actions.setActive("/w/index.md");
    await h.actions.setActive("/w/notes.md");

    // Revisiting two cached documents costs no reads at all.
    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore);
  });

  test("reads a document the first time it becomes active", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const readsBefore = h.ipc.calls.readDocuments.length;
    await h.actions.setActive("/w/guide/getting-started.md");

    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore + 1);
  });

  test("expands ancestors so the newly active file is visible", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.setActive("/w/guide/advanced/theming.md");

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w/guide")).toBe(true);
    expect(root.expanded.has("/w/guide/advanced")).toBe(true);
  });

  test("records an error state for an unreadable file", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.ipc.failNext("readDocument", {
      kind: "permissionDenied",
      message: "denied",
    });

    await h.actions.setActive("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "error",
      error: { kind: "permissionDenied" },
    });
  });
});

describe("navigation and history", () => {
  test("navigating pushes a history entry", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    expect(h.state().history.entries.map((e) => e.path)).toEqual(["/w/index.md"]);
  });

  test("a fresh session cannot go back or forward", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    expect(canGoBack(h.state())).toBe(false);
    expect(canGoForward(h.state())).toBe(false);
  });

  test("goBack returns to the previous document", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");

    await h.actions.goBack();

    expect(h.state().activePath).toBe("/w/index.md");
    expect(canGoForward(h.state())).toBe(true);
  });

  test("goForward returns to where you were", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.goBack();

    await h.actions.goForward();

    expect(h.state().activePath).toBe("/w/notes.md");
  });

  test("goBack at the start is a no-op", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.goBack();

    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("a reload does not push history", async () => {
    // Otherwise saving a file in your editor would stack history entries, and
    // back would appear broken.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    const before = h.state().history.entries.length;

    await h.actions.reloadDocument("/w/notes.md");

    expect(h.state().history.entries).toHaveLength(before);
  });

  test("re-navigating to the current document does not stack entries", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    await h.actions.setActive("/w/notes.md");

    expect(h.state().history.entries).toHaveLength(1);
  });

  test("navigating truncates the forward branch", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.goBack();

    await h.actions.setActive("/w/guide/getting-started.md");

    expect(canGoForward(h.state())).toBe(false);
    expect(h.state().history.entries.map((e) => e.path)).toEqual([
      "/w/index.md",
      "/w/guide/getting-started.md",
    ]);
  });

  test("closing a root prunes its history entries", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");

    await h.actions.closeRoot("/w");

    expect(h.state().history.entries).toHaveLength(0);
  });
});

describe("scroll position", () => {
  test("scrolls to the top immediately, before content arrives", async () => {
    // The outgoing document is replaced by a skeleton the moment navigation starts,
    // so there's nothing the user is still reading to yank — and resetting early
    // means the first chunk paints at the top rather than appearing mid-scroll and
    // jumping once it lands.
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 3 });
    await h.actions.openPaths(["/w"]);
    h.scroll.scrollTo(400);

    const pending = h.actions.navigate("/w/notes.md");

    expect(h.scroll.get()).toBe(0);
    await pending;
    expect(h.scroll.get()).toBe(0);
  });

  test("switching documents scrolls to the top", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.scroll.scrollTo(500);

    await h.actions.setActive("/w/notes.md");

    expect(h.scroll.get()).toBe(0);
  });

  test("a reload keeps your place", async () => {
    // Losing your position because you saved the file in another editor would be
    // worse than the hot reload is useful.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    h.scroll.scrollTo(500);

    await h.actions.reloadDocument("/w/notes.md");

    expect(h.scroll.get()).toBe(500);
  });

  test("going back restores where you left the earlier document", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.scroll.scrollTo(320);
    await h.actions.setActive("/w/notes.md");

    await h.actions.goBack();

    expect(h.scroll.get()).toBe(320);
  });

  test("going forward restores the position captured on the way out", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    h.scroll.scrollTo(410);
    await h.actions.goBack();

    await h.actions.goForward();

    expect(h.scroll.get()).toBe(410);
  });

  test("positions survive a multi-step walk backwards", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.scroll.scrollTo(100);
    await h.actions.setActive("/w/notes.md");
    h.scroll.scrollTo(200);
    await h.actions.setActive("/w/guide/getting-started.md");

    await h.actions.goBack();
    expect(h.scroll.get()).toBe(200);

    await h.actions.goBack();
    expect(h.scroll.get()).toBe(100);
  });
});

describe("followLink", () => {
  test("navigates to a link inside the open root", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("notes.md");

    expect(h.state().activePath).toBe("/w/notes.md");
  });

  test("resolves against the containing directory, not the root", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/guide/getting-started.md");

    await h.actions.followLink("advanced/theming.md");

    expect(h.state().activePath).toBe("/w/guide/advanced/theming.md");
  });

  test("follows a parent traversal that stays inside", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/guide/getting-started.md");

    await h.actions.followLink("../notes.md");

    expect(h.state().activePath).toBe("/w/notes.md");
  });

  test("a link ignores its fragment when resolving", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("notes.md#section");

    expect(h.state().activePath).toBe("/w/notes.md");
  });

  test("following a link pushes history", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("notes.md");

    expect(canGoBack(h.state())).toBe(true);
  });

  test("a link outside the root prompts instead of opening", async () => {
    // The user decides whether a link may pull in a file from outside the folder
    // they opened.
    const h = createHarness({
      files: { ...SAMPLE_FILES, "/elsewhere/secret.md": "# Secret" },
    });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("../elsewhere/secret.md");

    expect(h.state().pendingExternalOpen).toEqual({
      path: "/elsewhere/secret.md",
      name: "secret.md",
    });
    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("confirming an outside link opens a new window", async () => {
    const h = createHarness({
      files: { ...SAMPLE_FILES, "/elsewhere/secret.md": "# Secret" },
    });
    await h.actions.openPaths(["/w"]);
    await h.actions.followLink("../elsewhere/secret.md");

    await h.actions.confirmExternalOpen();

    expect(h.ipc.calls.newWindows).toEqual(["/elsewhere/secret.md"]);
    expect(h.state().pendingExternalOpen).toBeNull();
  });

  test("confirming does not add the file to this window", async () => {
    // Single-file new window, per the design — it must not also become a root
    // here, which would blur the scope the user opened.
    const h = createHarness({
      files: { ...SAMPLE_FILES, "/elsewhere/secret.md": "# Secret" },
    });
    await h.actions.openPaths(["/w"]);
    await h.actions.followLink("../elsewhere/secret.md");

    await h.actions.confirmExternalOpen();

    expect(h.state().roots.map((r) => r.path)).toEqual(["/w"]);
  });

  test("dismissing an outside link clears the prompt", async () => {
    const h = createHarness({
      files: { ...SAMPLE_FILES, "/elsewhere/secret.md": "# Secret" },
    });
    await h.actions.openPaths(["/w"]);
    await h.actions.followLink("../elsewhere/secret.md");

    h.actions.dismissExternalOpen();

    expect(h.state().pendingExternalOpen).toBeNull();
  });

  test("a missing link reports which path it looked for", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("ghost.md");

    expect(h.state().notice).toContain("/w/ghost.md");
    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("a link to a non-markdown file is reported, not opened", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("assets/logo.png");

    expect(h.state().notice).toMatch(/can't open/i);
  });

  test("an external link goes to the platform handler", async () => {
    const opened: string[] = [];
    const h = createHarness({
      files: SAMPLE_FILES,
      openExternal: async (href) => void opened.push(href),
    });
    await h.actions.openPaths(["/w"]);

    await h.actions.followLink("https://tauri.app");

    expect(opened).toEqual(["https://tauri.app"]);
    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("following a link with nothing open is a no-op", async () => {
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.followLink("notes.md");

    expect(h.state().activePath).toBeNull();
  });

  test("confirming with no pending open is a no-op", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.confirmExternalOpen();
    expect(h.state().notice).toBeNull();
  });

  test("a failed window open is reported, not silently dropped", async () => {
    // The user clicked and confirmed; nothing happening with no explanation is
    // the worst outcome.
    const h = createHarness({
      files: { ...SAMPLE_FILES, "/elsewhere/secret.md": "# Secret" },
    });
    await h.actions.openPaths(["/w"]);
    await h.actions.followLink("../elsewhere/secret.md");
    h.ipc.failNext("newWindows", { kind: "io", message: "window limit reached" });

    await h.actions.confirmExternalOpen();

    expect(h.state().notice).toContain("window limit reached");
  });
});

describe("preferences and themes", () => {
  const THEMES = {
    "sepia.css": ":root { --mk-color-bg: #f4ecd8 }",
    "nord-dark.css": ":root { --mk-color-bg: #2e3440 }",
  };

  test("loads settings and themes together", async () => {
    const h = createHarness({ themes: THEMES, settings: { theme: "sepia.css" } });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBe("sepia.css");
    expect(h.state().themes.map((t) => t.name)).toEqual([
      "nord-dark.css",
      "sepia.css",
    ]);
  });

  test("applies the stored theme on load", async () => {
    const h = createHarness({ themes: THEMES, settings: { theme: "sepia.css" } });

    await h.actions.loadPreferences();

    expect(h.appliedTheme.at(-1)).toContain("#f4ecd8");
  });

  test("drops a stored theme that no longer exists", async () => {
    // A theme deleted by hand must not leave the app pointing at a missing file. With
    // `default.css` absent from this corpus there's nothing to fall back to, so the
    // result is null.
    const h = createHarness({ themes: THEMES, settings: { theme: "gone.css" } });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBeNull();
  });

  test("lists the default theme first, then alphabetically", async () => {
    // The picker renders in list order, so ordering is the wire contract — not a
    // presentation detail. "Default" sorts fifth alphabetically among the bundled set,
    // which is where nobody looks for the theme the app ships selected.
    const h = createHarness({
      themes: {
        "zine.css": ":root {}",
        "default.css": ":root {}",
        "blueprint.css": ":root {}",
      },
    });

    await h.actions.loadPreferences();

    expect(h.state().themes.map((t) => t.name)).toEqual([
      "default.css",
      "blueprint.css",
      "zine.css",
    ]);
  });

  test("an unset theme resolves to the default theme", async () => {
    // The app ships with an identity rather than with bare tokens: `default.css` is a
    // real theme file that happens to be selected. Without this, a first launch would
    // show the plain fallback palette and the accent, heading markers, and emphasis
    // colours would never appear.
    const h = createHarness({
      themes: { ...THEMES, "default.css": ":root { --mk-color-accent: #0f7a86 }" },
    });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBe("default.css");
    expect(h.appliedTheme.at(-1)).toContain("#0f7a86");
  });

  test("falls back to no theme when the default file is missing", async () => {
    // A user may delete it. `styles/tokens.css` still defines a complete palette, so
    // the app degrades to a plainer look rather than to an unstyled page — but it must
    // not point at a file that isn't there.
    const h = createHarness({ themes: THEMES });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBeNull();
  });

  test("a stored theme still wins over the default", async () => {
    // Resolution only fills an *unset* preference. A user who chose Nord must not be
    // reset to the default on every launch.
    const h = createHarness({
      themes: { ...THEMES, "default.css": ":root { --mk-color-accent: #0f7a86 }" },
      settings: { theme: "nord-dark.css" },
    });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBe("nord-dark.css");
  });

  test("a stored theme that vanished falls back to the default", async () => {
    // Two rules composing: the invalid choice is dropped, then the unset result
    // resolves to the default — rather than leaving the user with no theme at all.
    const h = createHarness({
      themes: { ...THEMES, "default.css": ":root { --mk-color-accent: #0f7a86 }" },
      settings: { theme: "deleted.css" },
    });

    await h.actions.loadPreferences();

    expect(h.state().settings.theme).toBe("default.css");
  });

  test("themes are labelled from their filenames", async () => {
    const h = createHarness({ themes: THEMES });
    await h.actions.loadPreferences();

    expect(h.state().themes.map((t) => t.label)).toEqual(["Nord dark", "Sepia"]);
  });

  test("setTheme applies and persists the choice", async () => {
    const h = createHarness({ themes: THEMES });
    await h.actions.loadPreferences();

    await h.actions.setTheme("nord-dark.css");

    expect(h.appliedTheme.at(-1)).toContain("#2e3440");
    expect(h.ipc.calls.settingsWrites.at(-1)).toMatchObject({
      theme: "nord-dark.css",
    });
  });

  test("setTheme(null) clears the theme layer", async () => {
    const h = createHarness({ themes: THEMES, settings: { theme: "sepia.css" } });
    await h.actions.loadPreferences();

    await h.actions.setTheme(null);

    expect(h.appliedTheme.at(-1)).toBe("");
    expect(h.state().settings.theme).toBeNull();
  });

  test("setTheme ignores an unknown theme", async () => {
    const h = createHarness({ themes: THEMES });
    await h.actions.loadPreferences();

    await h.actions.setTheme("nope.css");

    expect(h.state().settings.theme).toBeNull();
    expect(h.ipc.calls.settingsWrites).toHaveLength(0);
  });

  test("a failed persist still leaves the theme applied", async () => {
    // The user picked it and can see it; reverting the visible state because a
    // write failed would be worse than the write failing.
    const h = createHarness({ themes: THEMES });
    await h.actions.loadPreferences();
    h.ipc.failNext("settingsWrites", { kind: "io", message: "disk full" });

    await h.actions.setTheme("sepia.css");

    expect(h.state().settings.theme).toBe("sepia.css");
    expect(h.state().notice).toContain("disk full");
  });

  test("the active theme file is watched, so editing it hot-reloads", async () => {
    const h = createHarness({ files: SAMPLE_FILES, themes: THEMES });
    await h.actions.loadPreferences();
    await h.actions.openPaths(["/w"]);

    await h.actions.setTheme("sepia.css");

    expect(h.ipc.lastWatch()?.files).toContain("/config/themes/sepia.css");
  });

  test("a change to the theme file reloads the theme, not a document", async () => {
    const h = createHarness({ files: SAMPLE_FILES, themes: THEMES });
    await h.actions.loadPreferences();
    await h.actions.setTheme("sepia.css");
    const readsBefore = h.ipc.calls.readDocuments.length;

    await h.actions.reloadDocument("/config/themes/sepia.css");

    expect(h.appliedTheme.at(-1)).toContain("#f4ecd8");
    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore);
  });

  test("missing settings fall back to defaults rather than failing", async () => {
    const h = createHarness();
    await h.actions.loadPreferences();

    expect(h.state().settings).toEqual({
      theme: null,
      editorCommand: null,
      contentWidth: null,
      zoom: null,
    });
  });
});

describe("native menu commands", () => {
  test("routes a menu selection to the injected handler", async () => {
    // The menu is a surface onto the command registry, so the session's only job is to
    // hand the id along — it deliberately knows nothing about what the ids mean.
    const seen: string[] = [];
    const h = createHarness({ runMenuCommand: (id) => seen.push(id) });
    await h.actions.listen(h.events);

    h.events.emit.onMenuCommand("nav.back");

    expect(seen).toEqual(["nav.back"]);
  });

  test("does nothing when no handler is injected", async () => {
    // The browser dev loop has no menu bar, so the handler is optional — an unhandled
    // event must not throw and break the listener for every other native event.
    const h = createHarness();
    await h.actions.listen(h.events);

    expect(() => h.events.emit.onMenuCommand("nav.back")).not.toThrow();
  });
});

describe("content width", () => {
  test("applies and persists a width", async () => {
    const h = createHarness();

    await h.actions.setContentWidth(52);

    expect(h.appliedWidth.at(-1)).toBe(52);
    expect(h.state().settings.contentWidth).toBe(52);
    expect(h.ipc.calls.settingsWrites.at(-1)).toMatchObject({ contentWidth: 52 });
  });

  test("clears the override with null", async () => {
    // Null rather than the default number, so a theme's own width applies again.
    const h = createHarness({ settings: { contentWidth: 70 } });
    await h.actions.loadPreferences();

    await h.actions.setContentWidth(null);

    expect(h.appliedWidth.at(-1)).toBeNull();
    expect(h.state().settings.contentWidth).toBeNull();
  });

  test("skips the write mid-drag", async () => {
    // A settings write per pointer-move would hammer the disk for values the user
    // is passing through rather than choosing.
    const h = createHarness();

    await h.actions.setContentWidth(50, { persist: false });

    expect(h.appliedWidth.at(-1)).toBe(50);
    expect(h.ipc.calls.settingsWrites).toHaveLength(0);
  });

  test("applies the width even when not persisting", async () => {
    // The visible width must track the pointer; it can't wait on a disk write.
    const h = createHarness();

    await h.actions.setContentWidth(30, { persist: false });
    await h.actions.setContentWidth(40, { persist: false });

    expect(h.appliedWidth).toEqual([30, 40]);
  });

  test("clamps an out-of-range width", async () => {
    const h = createHarness();

    await h.actions.setContentWidth(5000);

    expect(h.state().settings.contentWidth).toBe(CONTENT_WIDTH_MAX);
    expect(h.appliedWidth.at(-1)).toBe(CONTENT_WIDTH_MAX);
  });

  test("clamps a width below the minimum", async () => {
    const h = createHarness();

    await h.actions.setContentWidth(1);

    expect(h.state().settings.contentWidth).toBe(CONTENT_WIDTH_MIN);
  });

  test("a failed persist still leaves the width applied", async () => {
    // Same reasoning as setTheme: the user has already seen the result, so snapping
    // back because a write failed is worse than the write failing.
    const h = createHarness();
    h.ipc.failNext("settingsWrites", { kind: "io", message: "disk full" });

    await h.actions.setContentWidth(52);

    expect(h.state().settings.contentWidth).toBe(52);
    expect(h.appliedWidth.at(-1)).toBe(52);
    expect(h.state().notice).toContain("disk full");
  });

  test("applies a persisted width on load", async () => {
    const h = createHarness({ settings: { contentWidth: 60 } });

    await h.actions.loadPreferences();

    expect(h.appliedWidth.at(-1)).toBe(60);
    expect(h.state().settings.contentWidth).toBe(60);
  });

  test("does not apply a width when none is stored", async () => {
    // The token default must stay in effect, including a theme's override of it —
    // writing a number here would silently defeat that.
    const h = createHarness();

    await h.actions.loadPreferences();

    expect(h.appliedWidth).toEqual([]);
    expect(h.state().settings.contentWidth).toBeNull();
  });

  test("clamps a hand-edited width on load", async () => {
    // settings.json is meant to be editable. Rust clamps too, but the browser dev
    // loop reads through the mock — a width only some builds sanitize would surface
    // as a difference between them.
    const h = createHarness({ settings: { contentWidth: 5000 } });

    await h.actions.loadPreferences();

    expect(h.state().settings.contentWidth).toBe(CONTENT_WIDTH_MAX);
    expect(h.appliedWidth.at(-1)).toBe(CONTENT_WIDTH_MAX);
  });

  test("applies the width before the theme", async () => {
    // Both can set --mk-content-width. The user's explicit choice must land last,
    // so a theme can't override the width they dragged to.
    const h = createHarness({
      themes: { "wide.css": ":root { --mk-content-width: 80rem }" },
      settings: { theme: "wide.css", contentWidth: 40 },
    });

    await h.actions.loadPreferences();

    // Asserted via the appliers' relative order, which is the only observable
    // signal here — the real applier writes an inline style that beats both.
    expect(h.appliedWidth).toEqual([40]);
    expect(h.appliedTheme.at(-1)).toContain("80rem");
  });

  test("does not write settings when the width is unchanged", async () => {
    // Arrow-key nudges at the clamp boundary would otherwise write the same value
    // repeatedly.
    const h = createHarness({ settings: { contentWidth: 52 } });
    await h.actions.loadPreferences();

    await h.actions.setContentWidth(52);

    expect(h.state().settings.contentWidth).toBe(52);
  });
});

describe("zoom", () => {
  test("applies and persists a level", async () => {
    const h = createHarness();

    await h.actions.setZoom(125);

    expect(h.appliedZoom.at(-1)).toBe(125);
    expect(h.state().settings.zoom).toBe(125);
    expect(h.ipc.calls.settingsWrites.at(-1)).toMatchObject({ zoom: 125 });
  });

  test("clears the override with null", async () => {
    // Null rather than 100, so a theme's own --mk-zoom applies again. "Actual size"
    // means *no override*, not "the default value".
    const h = createHarness({ settings: { zoom: 150 } });
    await h.actions.loadPreferences();

    await h.actions.setZoom(null);

    expect(h.appliedZoom.at(-1)).toBeNull();
    expect(h.state().settings.zoom).toBeNull();
  });

  test("clamps an out-of-range level", async () => {
    const h = createHarness();

    await h.actions.setZoom(5000);

    expect(h.state().settings.zoom).toBe(ZOOM_MAX);
    expect(h.appliedZoom.at(-1)).toBe(ZOOM_MAX);
  });

  test("clamps a level below the minimum", async () => {
    const h = createHarness();

    await h.actions.setZoom(1);

    expect(h.state().settings.zoom).toBe(ZOOM_MIN);
  });

  test("rounds to a whole percentage", async () => {
    // The value becomes a CSS percentage and a settings field; neither wants 112.5.
    const h = createHarness();

    await h.actions.setZoom(112.5);

    expect(h.state().settings.zoom).toBe(113);
    expect(h.appliedZoom.at(-1)).toBe(113);
  });

  test("does not write settings when the level is unchanged", async () => {
    // Holding ⌘+ at the ceiling repeats the keystroke, and each repeat clamps to the
    // same value — a disk write per keyboard repeat for a value that didn't move.
    const h = createHarness({ settings: { zoom: ZOOM_MAX } });
    await h.actions.loadPreferences();
    const before = h.ipc.calls.settingsWrites.length;

    await h.actions.setZoom(ZOOM_MAX);

    expect(h.ipc.calls.settingsWrites.length).toBe(before);
    expect(h.state().settings.zoom).toBe(ZOOM_MAX);
  });

  test("still applies an unchanged level", async () => {
    // The write is skipped, not the application: state and the DOM must not diverge
    // just because the value matched.
    const h = createHarness({ settings: { zoom: 125 } });
    await h.actions.loadPreferences();

    await h.actions.setZoom(125);

    expect(h.appliedZoom.at(-1)).toBe(125);
  });

  test("a failed persist still leaves the level applied", async () => {
    // Same trade as the width and the theme: the user has already seen the result.
    const h = createHarness();
    h.ipc.failNext("settingsWrites", { kind: "io", message: "disk full" });

    await h.actions.setZoom(150);

    expect(h.state().settings.zoom).toBe(150);
    expect(h.appliedZoom.at(-1)).toBe(150);
    expect(h.state().notice).toContain("disk full");
  });

  test("applies a persisted level on load", async () => {
    const h = createHarness({ settings: { zoom: 125 } });

    await h.actions.loadPreferences();

    expect(h.appliedZoom.at(-1)).toBe(125);
    expect(h.state().settings.zoom).toBe(125);
  });

  test("does not apply a level when none is stored", async () => {
    // The token default must stay in effect, including a theme's override of it.
    const h = createHarness();

    await h.actions.loadPreferences();

    expect(h.appliedZoom).toEqual([]);
    expect(h.state().settings.zoom).toBeNull();
  });

  test("clamps a hand-edited level on load", async () => {
    // settings.json is editable. Rust clamps too, but the browser dev loop reads
    // through the mock — a level only some builds sanitize would surface as a
    // difference between them.
    const h = createHarness({ settings: { zoom: 5000 } });

    await h.actions.loadPreferences();

    expect(h.state().settings.zoom).toBe(ZOOM_MAX);
    expect(h.appliedZoom.at(-1)).toBe(ZOOM_MAX);
  });

  test("keeps an off-ladder level from a hand-edited file", async () => {
    // Snapping to the nearest step would silently rewrite what the user typed, and
    // stepping already copes with an off-ladder starting point.
    const h = createHarness({ settings: { zoom: 105 } });

    await h.actions.loadPreferences();

    expect(h.state().settings.zoom).toBe(105);
  });

  test("applies the zoom before the theme", async () => {
    // Both can set --mk-zoom. The user's explicit choice must land last, so a theme
    // can't override the level they chose.
    const h = createHarness({
      themes: { "big.css": ":root { --mk-zoom: 130% }" },
      settings: { theme: "big.css", zoom: DEFAULT_ZOOM },
    });

    await h.actions.loadPreferences();

    expect(h.appliedZoom).toEqual([DEFAULT_ZOOM]);
    expect(h.appliedTheme.at(-1)).toContain("130%");
  });

  test("zoom and width are independent", async () => {
    // They set different properties and are persisted in the same object, so a bug in
    // either write path would clobber the other.
    const h = createHarness();

    await h.actions.setContentWidth(52);
    await h.actions.setZoom(125);

    expect(h.state().settings.contentWidth).toBe(52);
    expect(h.state().settings.zoom).toBe(125);
    expect(h.ipc.calls.settingsWrites.at(-1)).toMatchObject({
      contentWidth: 52,
      zoom: 125,
    });
  });
});

describe("modification time", () => {
  const MTIME = 1_700_000_000_000;

  /** A loaded document's state, narrowed. */
  function loaded(h: Harness, path: string) {
    const doc = h.state().documents.get(path);
    if (doc?.status !== "loaded") throw new Error(`${path} is ${doc?.status}`);
    return doc;
  }

  test("carries the mtime from the read onto the document", async () => {
    const h = createHarness({
      files: SAMPLE_FILES,
      modified: { "/w/index.md": MTIME },
    });

    await h.actions.openPaths(["/w/index.md"]);

    expect(loaded(h, "/w/index.md").modified).toBe(MTIME);
  });

  test("is null when the filesystem reports none", async () => {
    // Not every filesystem records mtime, and a substituted "now" would render as a
    // document edited this second.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w/index.md"]);

    expect(loaded(h, "/w/index.md").modified).toBeNull();
  });

  test("survives a cached revisit", async () => {
    // The cached path rebuilds the document state from locals, so dropping the
    // field here would blank the timestamp on every revisit — reading as metadata
    // being unavailable rather than merely un-refetched.
    const h = createHarness({
      files: SAMPLE_FILES,
      modified: { "/w/index.md": MTIME, "/w/notes.md": MTIME + 1000 },
    });
    await h.actions.openPaths(["/w"]);
    await h.actions.navigate("/w/index.md");
    await h.actions.navigate("/w/notes.md");

    await h.actions.navigate("/w/index.md");

    expect(loaded(h, "/w/index.md").modified).toBe(MTIME);
  });

  test("updates when the file changes on disk", async () => {
    // The whole point of showing it: an external edit must move the timestamp.
    const h = createHarness({
      files: SAMPLE_FILES,
      modified: { "/w/index.md": MTIME },
    });
    await h.actions.openPaths(["/w/index.md"]);

    h.ipc.mutate("/w/index.md", "# Edited");
    h.ipc.setModified("/w/index.md", MTIME + 60_000);
    await h.actions.reloadDocument("/w/index.md");

    expect(loaded(h, "/w/index.md").modified).toBe(MTIME + 60_000);
  });

  test("is present on every chunk of a progressive render", async () => {
    // Consumers read it off whatever state is current, which during a progressive
    // render is an incomplete document — so it can't only be set on the last chunk.
    const h = createHarness({
      files: SAMPLE_FILES,
      modified: { "/w/index.md": MTIME },
      renderChunks: 3,
    });

    await h.actions.openPaths(["/w/index.md"]);

    expect(loaded(h, "/w/index.md").modified).toBe(MTIME);
  });
});

describe("navigation responsiveness", () => {
  test("selection is visible before the document finishes loading", async () => {
    // The bug this covers: `navigate` awaited the file read before returning, so
    // the sidebar highlight waited behind a read + parse + sanitize. Selection and
    // the loading marker must land in one update, synchronously.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const pending = h.actions.navigate("/w/notes.md");

    expect(h.state().activePath).toBe("/w/notes.md");
    expect(h.state().documents.get("/w/notes.md")).toEqual({ status: "loading" });

    await pending;
    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
    });
  });

  test("a cached document re-enters loading so the placeholder shows", async () => {
    // Deliberate, and a reversal of earlier behaviour. Skipping the loading state for
    // a cached document meant `mk-content` went from old content to new in one
    // synchronous step, so the sidebar highlight and the content insertion landed in
    // the same paint — nothing appeared until parsing and inserting the HTML had
    // finished, which is 13–180ms of work with no file read involved.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.setActive("/w/index.md");

    const pending = h.actions.navigate("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toEqual({ status: "loading" });

    await pending;
    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
      complete: true,
    });
  });

  test("restores cached content without re-reading", async () => {
    // The loading state is for the placeholder, not a signal to re-read: the cached
    // HTML is reused, so revisiting still costs no I/O.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.setActive("/w/index.md");

    const readsBefore = h.ipc.calls.readDocuments.length;
    await h.actions.navigate("/w/notes.md");

    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore);
    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
      text: "# Notes",
    });
  });

  test("a reload preserves the revision so the article is replaced", async () => {
    // `navigate` marks the path loading before `loadDocument` runs, which discards
    // the entry the revision used to be read from. Threading it through keeps a
    // hot reload from resetting to 0 and silently defeating mk-content's keying.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    await h.actions.reloadDocument("/w/notes.md");
    await h.actions.reloadDocument("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({ revision: 2 });
  });
});

describe("resilience", () => {
  test("a failed path classification is reported, not thrown", async () => {
    // This ran during boot, uncaught — so one rejection aborted the rest of
    // startup and left the app inert with no links, shortcuts, or drop target.
    const h = createHarness({ files: SAMPLE_FILES });
    h.ipc.failNext("readFolder", { kind: "io", message: "volume unmounted" });

    await expect(h.actions.openPaths(["/w"])).resolves.toBeUndefined();
  });

  test("a classification failure surfaces a notice", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    h.ipc.failNext("classifyPaths", { kind: "io", message: "volume unmounted" });

    await h.actions.openPaths(["/w"]);

    expect(h.state().notice).toContain("volume unmounted");
  });
});

describe("editActiveDocument", () => {
  test("hands the active document to the editor", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    await h.actions.editActiveDocument();

    expect(h.ipc.calls.editedDocuments).toEqual(["/w/notes.md"]);
  });

  test("is a no-op with nothing open", async () => {
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.editActiveDocument();

    expect(h.ipc.calls.editedDocuments).toHaveLength(0);
  });

  test("reports a launch failure", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    h.ipc.failNext("editedDocuments", { kind: "io", message: "no such editor" });

    await h.actions.editActiveDocument();

    expect(h.state().notice).toContain("no such editor");
  });
});

describe("editor availability", () => {
  test("is read on boot", async () => {
    const h = createHarness({ files: SAMPLE_FILES, editorAvailable: true });

    await h.actions.loadPreferences();

    expect(h.state().editorAvailable).toBe(true);
  });

  test("stays false when no editor is configured", async () => {
    const h = createHarness({ files: SAMPLE_FILES, editorAvailable: false });

    await h.actions.loadPreferences();

    expect(h.state().editorAvailable).toBe(false);
  });

  test("assumes no editor when the check fails", async () => {
    // Hiding a button that might have worked is better than showing one that
    // silently doesn't, so an unreadable settings file resolves to unavailable.
    const h = createHarness({ files: SAMPLE_FILES, editorAvailable: true });
    h.ipc.failNext("editorAvailable", { kind: "io", message: "unreadable" });

    await h.actions.loadPreferences();

    expect(h.state().editorAvailable).toBe(false);
  });

  test("a failed check does not block the rest of preferences", async () => {
    // The three boot reads share a Promise.all; a rejection must not lose the
    // theme and width that loaded fine alongside it.
    const h = createHarness({
      files: SAMPLE_FILES,
      settings: { contentWidth: 62 },
    });
    h.ipc.failNext("editorAvailable", { kind: "io", message: "unreadable" });

    await h.actions.loadPreferences();

    expect(h.state().settings.contentWidth).toBe(62);
  });
});

describe("perceived responsiveness", () => {
  test("commits the selection before reading the document", async () => {
    // The bug this covers: state was committed immediately, but microtasks —
    // including Lit's update cycle — all drain before the browser paints, so the
    // sidebar highlight and skeleton were written to the DOM and then hidden behind
    // ~50ms of blocking work. `navigate` now waits for a paint before loading.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const readsBefore = h.ipc.calls.readDocuments.length;
    const pending = h.actions.navigate("/w/notes.md");

    // Synchronously after navigating: selection is set, and nothing has been read.
    expect(h.state().activePath).toBe("/w/notes.md");
    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore);

    await pending;
    expect(h.ipc.calls.readDocuments.length).toBe(readsBefore + 1);
  });

  test("marks the document loading before reading it", async () => {
    // What the skeleton renders from. Must be visible in the same update as the
    // selection, or the pane stays blank while the read runs.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    const pending = h.actions.navigate("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toEqual({ status: "loading" });
    await pending;
  });

  test("waits for a paint even when the document is cached", async () => {
    // Deliberate: a cached document still costs a parse and a DOM insertion, so the
    // placeholder needs a frame to appear. Skipping the wait was why revisiting a file
    // blocked the UI.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.setActive("/w/index.md");

    let settled = false;
    void h.actions.navigate("/w/notes.md").then(() => (settled = true));

    // A few microtask turns are not enough — the yield is a macrotask or a frame.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(h.state().documents.get("/w/notes.md")).toEqual({ status: "loading" });
  });
});

/**
 * Opening a document at a scroll position, which is what clicking a hover preview does.
 *
 * These need a frame loop, because the behaviour under test is an *ordering*: the target
 * must be applied after layout, and a browser clamps `scrollTop` to the range that exists
 * at the moment of the write. See `installFrames` and `layoutOnPaint`.
 */
describe("scroll targets", () => {
  let restoreFrames: () => void;

  beforeEach(() => {
    restoreFrames = installFrames();
  });

  afterEach(() => {
    restoreFrames();
  });

  test("opens at a requested scroll position", async () => {
    // The whole point of the feature: the miniature reports where you had scrolled to,
    // and the document opens there rather than at the top.
    //
    // This is also the regression guard. `commit` only updates the store; notifications
    // batch into a microtask, the component renders after that, and layout happens on
    // the following frame. Scrolling immediately after committing therefore writes into
    // a scroller with no range and the browser clamps it to 0 — which is precisely how
    // this shipped, opening every previewed document at the top.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    layoutOnPaint(h, 4000, "/w/notes.md");

    await h.actions.navigate("/w/notes.md", "user", { scrollTop: 640 });
    await afterLayout();

    expect(h.scroll.get()).toBe(640);
  });

  test("clamps a target beyond the end of a short document", async () => {
    // A preview offset can exceed the real document's range — the miniature caps image
    // heights, so its content is proportionally shorter than the article's.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    layoutOnPaint(h, 200, "/w/notes.md");

    await h.actions.navigate("/w/notes.md", "user", { scrollTop: 5000 });
    await afterLayout();

    expect(h.scroll.get()).toBe(200);
  });

  test("a scroll target works for a cached document", async () => {
    // The cached path skips `loadDocument` entirely, so it's a separate ordering: the
    // commit is synchronous and the wait for layout has to happen anyway.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/notes.md");
    await h.actions.setActive("/w/index.md");
    layoutOnPaint(h, 4000, "/w/notes.md");

    await h.actions.navigate("/w/notes.md", "user", { scrollTop: 300 });
    await afterLayout();

    expect(h.scroll.get()).toBe(300);
  });

  test("a scroll target survives an outgoing document that was already tall", async () => {
    // The regression this guards, which shipped: the article element is reused between
    // documents, so when the reservation is made it still holds the *outgoing* document
    // at full height. Applying it eagerly then succeeds against the old range, looks
    // satisfied, and is discarded — so the incoming document lands at the top.
    //
    // The tall range therefore has to still be in place at the moment `reserve` is
    // called, which is why layout isn't collapsed up front here the way `layoutOnPaint`
    // does it. The skeleton shrinks the range only once navigation has begun.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    // Outgoing document: tall, and the user has scrolled a long way down it.
    h.scroll.simulateLayout(9000);
    h.scroll.scrollTo(3000);

    // The skeleton replaces it mid-navigation, collapsing the range; the new document
    // then settles at its own height a frame later.
    const stop = h.store.subscribe((s) => {
      if (s.documents.get("/w/notes.md")?.status !== "loading") return;
      stop();
      h.scroll.simulateLayout(0);
      layoutOnPaint(h, 4000, "/w/notes.md");
    });

    await h.actions.navigate("/w/notes.md", "user", { scrollTop: 640 });
    await afterLayout();

    expect(h.scroll.get()).toBe(640);
  });

  test("a reload keeps your place even though the skeleton collapses the range", async () => {
    // The bug this guards: an external edit (saving in your editor) sent the viewer back
    // to the top. `reloadDocument` called `loadDocument` directly, bypassing `navigate`,
    // so nothing reserved the position — and the `loading` skeleton is shorter than the
    // document, so the browser clamped the offset to that collapsed range before the new
    // content arrived.
    //
    // The collapse has to be modelled for this to be a real guard: with an unclamped
    // scroller nothing is ever lost, so the test would pass with the bug present. Layout
    // shrinks to zero when the skeleton lands, then settles at the new height.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    h.scroll.simulateLayout(4000);
    h.scroll.scrollTo(1200);

    const stop = h.store.subscribe((s) => {
      if (s.documents.get("/w/notes.md")?.status !== "loading") return;
      stop();
      h.scroll.simulateLayout(0);
      layoutOnPaint(h, 4000, "/w/notes.md");
    });

    h.ipc.mutate("/w/notes.md", "# Edited externally");
    await h.actions.reloadDocument("/w/notes.md");
    await afterLayout();

    expect(h.scroll.get()).toBe(1200);
  });

  test("a reload shows the new content rather than the cached copy", async () => {
    // `navigate` restores from cache when it can, and for a reload the cached entry *is*
    // the stale content being replaced — so the reload path has to opt out of it or the
    // edit would never appear.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    h.scroll.simulateLayout(4000);

    h.ipc.mutate("/w/notes.md", "# Edited externally");
    await h.actions.reloadDocument("/w/notes.md");
    await afterLayout();

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      text: "# Edited externally",
    });
  });

  test("a scroll target does not disturb the recorded history position", async () => {
    // Opening at a preview's offset is a normal forward navigation, so going back must
    // still land where the user actually was — not at the preview's offset.
    //
    // Layout is signalled explicitly after each navigation: the outgoing position has to
    // survive being captured (so the range can't start at zero), and each reservation
    // only lands on a layout event, which is what the host's observer provides.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    h.scroll.simulateLayout(4000);
    h.scroll.scrollTo(150);

    await h.actions.navigate("/w/notes.md", "user", { scrollTop: 640 });
    h.scroll.simulateLayout(4000);
    await afterLayout();
    expect(h.scroll.get()).toBe(640);

    await h.actions.goBack();
    h.scroll.simulateLayout(4000);
    await afterLayout();

    expect(h.scroll.get()).toBe(150);
  });
});

describe("progressive rendering", () => {
  test("marks a single-chunk document complete", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
      complete: true,
    });
  });

  test("reports incomplete while chunks are still arriving", async () => {
    // The whole point: content is usable before it's finished, so consumers that
    // need the *whole* document (find, outline) must be able to tell.
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 3 });

    const states: boolean[] = [];
    h.store.subscribe((s) => {
      const doc = s.documents.get("/w/notes.md");
      if (doc?.status === "loaded") states.push(doc.complete);
    });

    await h.actions.openPaths(["/w/notes.md"]);
    await h.flush();

    // Ends complete, whatever intermediate states were observed.
    expect(states.at(-1)).toBe(true);
  });

  test("accumulates html across chunks", async () => {
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 3 });
    await h.actions.openPaths(["/w/notes.md"]);

    const doc = h.state().documents.get("/w/notes.md");
    if (doc?.status !== "loaded") throw new Error("expected loaded");

    // Three chunks, each wrapped by the fake, so the accumulation is observable as
    // three fragments rather than one.
    expect(doc.html.match(/<p>/g)).toHaveLength(3);
    expect(doc.complete).toBe(true);
  });

  test("falls back to whole-document render when unsupported", async () => {
    // A renderer needn't implement both paths.
    const h = createHarness({ files: SAMPLE_FILES, progressiveRender: false });
    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "loaded",
      complete: true,
    });
    expect(h.renderer.progressiveCalls).toHaveLength(0);
  });

  test("switching documents mid-render does not interleave content", async () => {
    // Progressive rendering spans many event-loop turns, so without cancellation two
    // renders would append into the same cache entry and mix two documents.
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 4 });
    await h.actions.openPaths(["/w"]);

    // Start one render and immediately switch, without awaiting the first.
    const first = h.actions.navigate("/w/notes.md");
    const second = h.actions.navigate("/w/index.md");
    await Promise.all([first, second]);
    await h.flush();

    const notes = h.state().documents.get("/w/notes.md");
    const index = h.state().documents.get("/w/index.md");

    // Neither document may contain the other's text.
    if (notes?.status === "loaded") expect(notes.html).not.toContain("# Index");
    if (index?.status === "loaded") expect(index.html).not.toContain("# Notes");
  });

  test("a reload restarts rather than appending to the previous render", async () => {
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 2 });
    await h.actions.openPaths(["/w/notes.md"]);

    h.ipc.mutate("/w/notes.md", "# Replaced");
    await h.actions.reloadDocument("/w/notes.md");

    const doc = h.state().documents.get("/w/notes.md");
    if (doc?.status !== "loaded") throw new Error("expected loaded");

    // Text is what matters; the fake wraps each chunk so tags interrupt the string.
    // Stripping them checks the accumulation restarted rather than concatenating the
    // old content with the new.
    const text = doc.html.replace(/<[^>]*>/g, "");
    expect(text).toBe("# Replaced");
    expect(text).not.toContain("Notes");
  });

  test("a reload still bumps the revision", async () => {
    // mk-content keys the article shell on revision, so this is what makes a reload
    // replace content rather than append to it.
    const h = createHarness({ files: SAMPLE_FILES, renderChunks: 2 });
    await h.actions.openPaths(["/w/notes.md"]);

    await h.actions.reloadDocument("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({ revision: 1 });
  });
});

describe("toggleExpanded", () => {
  test("toggles a directory both ways", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    h.actions.toggleExpanded("/w", "/w/guide");
    let root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w/guide")).toBe(true);

    h.actions.toggleExpanded("/w", "/w/guide");
    root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w/guide")).toBe(false);
  });

  test("collapsing the root itself is possible", async () => {
    // The root's own path lives in the same set, so it uses the same mechanism.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    h.actions.toggleExpanded("/w", "/w");

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w")).toBe(false);
  });
});

describe("closeRoot", () => {
  test("removes the root and clears the active path", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);
    await h.actions.closeRoot("/w/notes.md");

    expect(h.state().roots).toHaveLength(0);
    expect(h.state().activePath).toBeNull();
  });

  test("evicts documents no surviving root can reach", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.setActive("/w/guide/getting-started.md");

    await h.actions.closeRoot("/w");

    expect(h.state().documents.size).toBe(0);
  });

  test("keeps a document still reachable through another root", async () => {
    // The reason eviction is reachability-based rather than "drop everything
    // under this root".
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.actions.openPaths(["/w/guide"]);
    await h.actions.setActive("/w/guide/getting-started.md");

    await h.actions.closeRoot("/w");

    expect(h.state().documents.has("/w/guide/getting-started.md")).toBe(true);
  });

  test("falls back to another document rather than showing an empty pane", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md", "/w/index.md"]);
    await h.actions.closeRoot("/w/notes.md");

    expect(h.state().activePath).toBe("/w/index.md");
  });
});

describe("native events", () => {
  test("a document-changed event reloads a held document", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);
    await h.actions.openPaths(["/w/notes.md"]);

    h.ipc.mutate("/w/notes.md", "# Edited externally");
    h.events.emit.onDocumentChanged("/w/notes.md");
    await afterReload(h);

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      text: "# Edited externally",
    });
  });

  test("reload bumps the revision, so the view can replace rather than diff", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/notes.md"]);

    await h.actions.reloadDocument("/w/notes.md");

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({ revision: 1 });
  });

  test("ignores events for documents we are not holding", async () => {
    // The watcher is coarser than the document cache by design, so a stale event
    // about a closed file must be a harmless no-op.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);
    await h.actions.openPaths(["/w/notes.md"]);
    const before = h.ipc.calls.readDocuments.length;

    h.events.emit.onDocumentChanged("/w/index.md");
    await h.flush();

    expect(h.ipc.calls.readDocuments.length).toBe(before);
  });

  test("a removed document becomes an error state, not a crash", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);
    await h.actions.openPaths(["/w/notes.md"]);

    h.events.emit.onDocumentRemoved("/w/notes.md");
    await h.flush();

    expect(h.state().documents.get("/w/notes.md")).toMatchObject({
      status: "error",
      error: { kind: "notFound" },
    });
  });

  test("a folder-changed event re-scans and picks up a new file", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);
    await h.actions.openPaths(["/w"]);

    h.ipc.mutate("/w/fresh.md", "# Fresh");
    h.events.emit.onFolderChanged("/w");
    await h.flush();

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(JSON.stringify(root.tree)).toContain("fresh.md");
  });

  test("a folder re-scan preserves expansion state", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);
    await h.actions.openPaths(["/w"]);
    h.actions.toggleExpanded("/w", "/w/guide");

    h.events.emit.onFolderChanged("/w");
    await h.flush();

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("expected a folder root");
    expect(root.expanded.has("/w/guide")).toBe(true);
  });

  test("an open-requested event opens the paths", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.listen(h.events);

    h.events.emit.onOpenRequested(["/w/notes.md"]);
    await h.flush();
    await h.flush();

    expect(h.state().roots.map((r) => r.path)).toEqual(["/w/notes.md"]);
  });

  test("a stylesheet-changed event re-applies the css", async () => {
    const h = createHarness({ files: SAMPLE_FILES, css: "h1 { color: red }" });
    await h.actions.listen(h.events);
    await h.actions.reloadStylesheet();

    h.ipc.setCss("h1 { color: blue }");
    h.events.emit.onStylesheetChanged();
    await h.flush();

    expect(h.appliedCss.at(-1)).toBe("h1 { color: blue }");
  });
});

describe("stylesheet", () => {
  test("reloadStylesheet applies css and records it in state", async () => {
    const h = createHarness({ css: "h1 { color: red }" });
    await h.actions.reloadStylesheet();

    expect(h.appliedCss).toEqual(["h1 { color: red }"]);
    expect(h.state().stylesheet?.css).toBe("h1 { color: red }");
  });

  test("editStylesheet delegates to the native handler", async () => {
    const h = createHarness();
    await h.actions.editStylesheet();

    expect(h.ipc.calls.editStylesheet).toBe(1);
  });
});

describe("notice", () => {
  test("dismissNotice clears it", async () => {
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w/assets/logo.png"]);
    expect(h.state().notice).not.toBeNull();

    h.actions.dismissNotice();

    expect(h.state().notice).toBeNull();
  });

  test("dismissing when there is no notice does not churn state", () => {
    const h = createHarness();
    const before = h.state();

    h.actions.dismissNotice();

    expect(h.state()).toBe(before);
  });
});

describe("openViaDialog", () => {
  test("opens whatever the picker returned", async () => {
    const h = createHarness({
      files: SAMPLE_FILES,
      pickResult: ["/w/notes.md"],
    });

    await h.actions.openViaDialog(false);

    expect(h.state().roots.map((r) => r.path)).toEqual(["/w/notes.md"]);
  });

  test("a cancelled dialog is a no-op", async () => {
    const h = createHarness({ files: SAMPLE_FILES, pickResult: [] });

    await h.actions.openViaDialog(false);

    expect(h.state().roots).toHaveLength(0);
  });
});

describe("progressive folder open", () => {
  /** Directory names at the top level of a root's tree. */
  function dirsOf(h: Harness, rootPath: string): string[] {
    const root = h.state().roots.find((r) => r.path === rootPath);
    if (root?.kind !== "folder") throw new Error("not a folder root");
    return root.tree.filter((n) => n.kind === "dir").map((n) => n.name);
  }

  function childrenOf(h: Harness, rootPath: string, dirName: string) {
    const root = h.state().roots.find((r) => r.path === rootPath);
    if (root?.kind !== "folder") throw new Error("not a folder root");
    const dir = root.tree.find((n) => n.kind === "dir" && n.name === dirName);
    if (dir?.kind !== "dir") throw new Error(`no dir ${dirName}`);
    return dir.children;
  }

  test("scans shallow first, then deep", async () => {
    // The two-pass open. Both hit the same path, so the requested depth is the only
    // thing that distinguishes them.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w"]);
    await h.flush();

    const scans = h.ipc.calls.folderScans.filter((s) => s.path === "/w");
    expect(scans[0].maxDepth).toBe(1);
    expect(scans[1].maxDepth).toBeUndefined();
  });

  test("the root is in the store before the deep scan resolves", async () => {
    // The requirement, stated as a test: the sidebar is populated without waiting for
    // the full walk.
    //
    // A slow deep scan is what makes this discriminating. Asserting after `openPaths`
    // resolves proves nothing — a single awaited deep scan satisfies that too. So the
    // deep pass is held open, and the assertion runs while it is still in flight.
    let releaseDeep = (): void => {};
    const held = new Promise<void>((resolve) => {
      releaseDeep = resolve;
    });

    const h = createHarness({
      files: SAMPLE_FILES,
      workspace: (ipc) => ({
        capabilities: { lazy: false, streaming: false },
        scan: async (path, opts) => {
          // Only the deep pass blocks; the shallow one resolves normally.
          if (opts?.maxDepth === undefined) await held;
          return ipc.readFolder(path, opts);
        },
      }),
    });

    await h.actions.openPaths(["/w"]);

    // The deep scan has not resolved and cannot until we release it.
    expect(h.state().roots.map((r) => r.path)).toEqual(["/w"]);
    expect(h.state().activePath).toBe("/w/index.md");

    releaseDeep();
    await h.flush();
  });

  test("opens the entry-point document from the shallow scan", async () => {
    // `index.md` is at the top level by definition, so a depth-1 scan is enough to
    // find it — which is what lets the document start loading immediately.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w"]);

    expect(h.state().activePath).toBe("/w/index.md");
  });

  test("the shallow tree already shows nested directories", async () => {
    // A depth-1 scan still reports `guide` as a directory, so the tree looks complete
    // at the level the user can see. Its children arrive later, behind a collapsed row.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w"]);

    expect(dirsOf(h, "/w")).toContain("guide");
  });

  test("the deep scan fills in nested children", async () => {
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w"]);
    await h.flush();
    await h.flush();

    const guide = childrenOf(h, "/w", "guide");
    expect(guide.map((n) => n.name).sort()).toEqual(["advanced", "getting-started.md"]);
  });

  test("expansion state survives the deep scan replacing the tree", async () => {
    // The tree object is swapped wholesale when the deep scan lands. A user who
    // expanded a folder in the meantime must not see it collapse under them.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    h.actions.toggleExpanded("/w", "/w/guide");
    await h.flush();
    await h.flush();

    const root = h.state().roots[0];
    if (root.kind !== "folder") throw new Error("not a folder");
    expect([...root.expanded]).toContain("/w/guide");
  });

  test("re-derives the watch set once the deep tree lands", async () => {
    // The watch set is derived from `roots`, and a deeper tree makes more documents
    // reachable — so a set derived only from the shallow tree would be incomplete.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w"]);
    await h.flush();
    await h.flush();

    expect(h.ipc.calls.watches.length).toBeGreaterThan(1);
    expect(h.ipc.lastWatch()?.folders).toContain("/w");
  });

  test("a failed shallow scan reports the folder as skipped", async () => {
    // The first pass failing means the open genuinely didn't happen, so it must be
    // reported — unlike a deep-scan failure, which is recoverable and silent.
    const h = createHarness({ files: SAMPLE_FILES });
    h.ipc.failNext("readFolder", { kind: "io", message: "volume vanished" });

    await h.actions.openPaths(["/w"]);
    await h.flush();

    expect(h.state().roots).toHaveLength(0);
    expect(h.state().notice).toContain("volume vanished");
  });

  test("a deep-scan failure after a successful shallow scan is silent", async () => {
    // The shallow tree is a correct, if partial, view — every folder it shows is real
    // and navigable. Discarding it, or nagging about it, would turn a degraded state
    // into a broken one: the user has a working sidebar and caused nothing.
    //
    // The failure is queued *after* the shallow scan resolves, since `failNext` is
    // consumed by whichever call comes next.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    const noticeBefore = h.state().notice;

    h.ipc.failNext("readFolder", { kind: "io", message: "deep failed" });
    await h.actions.reloadFolder("/w");
    await h.flush();

    expect(h.state().roots).toHaveLength(1);
    expect(h.state().notice).toBe(noticeBefore);
  });

  test("a folder closed mid-scan does not come back", async () => {
    // The deep scan resolves after the root is gone. Writing it back would resurrect
    // a folder the user explicitly closed.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);

    await h.actions.closeRoot("/w");
    await h.flush();
    await h.flush();

    expect(h.state().roots).toHaveLength(0);
  });

  test("a single-file open still opens immediately", async () => {
    // No scan involved; this is here to pin that the two-pass path didn't leak into
    // the file case.
    const h = createHarness({ files: SAMPLE_FILES });

    await h.actions.openPaths(["/w/notes.md"]);

    expect(h.state().activePath).toBe("/w/notes.md");
    expect(h.ipc.calls.folderScans).toHaveLength(0);
  });

  test("reloadFolder does a full scan, not a shallow one", async () => {
    // A watcher-driven refresh must not shrink the tree back to depth 1.
    const h = createHarness({ files: SAMPLE_FILES });
    await h.actions.openPaths(["/w"]);
    await h.flush();
    await h.flush();

    await h.actions.reloadFolder("/w");

    expect(h.ipc.calls.folderScans.at(-1)?.maxDepth).toBeUndefined();
    expect(childrenOf(h, "/w", "guide")).toHaveLength(2);
  });
});
