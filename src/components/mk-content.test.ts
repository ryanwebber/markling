/**
 * Loading placeholder behaviour.
 *
 * Worth testing in a DOM because the whole point is *what is on screen when*, which
 * the node-only suite can't observe. Three states, and the transitions between them,
 * are what the user experiences as responsiveness.
 *
 * @vitest-environment jsdom
 */
import { expect, test, describe } from "vitest";

import { createRustWorkspace } from "../bridge/workspace.ts";
import { createSessionActions, initialSession } from "../state/session.ts";
import { createStore } from "../state/store.ts";
import { createFakeIpc } from "../test/fake-ipc.ts";
import { createFakeRenderer } from "../test/fake-renderer.ts";
import "./mk-content.ts";

interface Mounted {
  el: HTMLElement & { configure(deps: unknown): void; updateComplete: Promise<unknown> };
  actions: ReturnType<typeof createSessionActions>;
  ipc: ReturnType<typeof createFakeIpc>;
  article(): HTMLElement | null;
  skeletons(): number;
  /** Release a gated read. */
  release(): void;
  /** Gate the next read, returning its release. */
  gate(): () => void;
}

function mount(
  options: {
    chunks?: number;
    holdReads?: boolean;
    files?: Record<string, string>;
  } = {},
): Mounted {
  const store = createStore(initialSession());
  const ipc = createFakeIpc({
    files: options.files ?? { "/w/a.md": "# A", "/w/b.md": "# B" },
  });

  // The fake resolves immediately, so a `loading` state would never survive long
  // enough to render — which is exactly the state under test. Gating reads lets a test
  // observe the placeholder deliberately rather than by luck of timing.
  //
  // Re-armable, because a test may need to gate a second navigation after the first
  // has completed.
  const original = ipc.readDocument.bind(ipc);
  let pendingGate: Promise<void> | null = null;
  let releaseGate: () => void = () => {};

  const arm = (): (() => void) => {
    pendingGate = new Promise<void>((resolve) => {
      releaseGate = () => {
        pendingGate = null;
        resolve();
      };
    });
    return releaseGate;
  };

  ipc.readDocument = async (path: string) => {
    if (pendingGate) await pendingGate;
    return original(path);
  };

  if (options.holdReads) arm();

  const renderer = createFakeRenderer({ chunks: options.chunks ?? 1 });
  const actions = createSessionActions({
    store,
    ipc,
    workspace: createRustWorkspace(ipc),
    renderer,
    applyStylesheet: () => {},
  });

  const el = document.createElement("mk-content") as Mounted["el"];
  el.configure({ store, renderer });
  document.body.appendChild(el);

  return {
    el,
    actions,
    ipc,
    release: () => releaseGate(),
    gate: () => arm(),
    article: () => el.querySelector<HTMLElement>(".mk-article"),
    skeletons: () => el.querySelectorAll(".mk-skeleton").length,
  };
}

/**
 * Let a deferred insertion complete.
 *
 * `yieldToPaint` waits two animation frames, so a test observing content that lands
 * after a deferral has to wait at least that long.
 */
async function paint(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Let the store notification and the resulting render both land.
 *
 * The store batches into a microtask, so `updateComplete` alone can resolve before
 * the component has even been told to update.
 */
async function settle(m: Mounted): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await m.el.updateComplete;
}

describe("loading placeholder", () => {
  test("shows a skeleton while a document loads", async () => {
    // Immediate feedback for the click is the requirement: holding the previous
    // document made the app feel unresponsive, and blanking flashed.
    const m = mount({ holdReads: true });

    const pending = m.actions.openPaths(["/w/a.md"]);
    await settle(m);

    expect(m.skeletons()).toBeGreaterThan(0);

    m.release();
    await pending;
  });

  test("replaces the skeleton with content once loaded", async () => {
    const m = mount();
    await m.actions.openPaths(["/w/a.md"]);
    await m.el.updateComplete;

    expect(m.skeletons()).toBe(0);
    expect(m.article()?.textContent).toContain("# A");
  });

  test("shows a skeleton again when switching documents", async () => {
    // The previous document must not linger — that's what read as a dead click.
    // Reads are gated so the intermediate state is observable; `/w/b.md` is opened
    // but never navigated to, so it isn't cached.
    const m = mount({ holdReads: true });

    const opening = m.actions.openPaths(["/w/a.md", "/w/b.md"]);
    m.release();
    await opening;
    await settle(m);
    expect(m.article()?.textContent).toContain("# A");

    // Gate the next read so the skeleton is visible mid-navigation.
    const gated = m.gate();
    const pending = m.actions.navigate("/w/b.md");
    await settle(m);

    expect(m.skeletons()).toBeGreaterThan(0);
    expect(m.article()?.textContent).not.toContain("# A");

    gated();
    await pending;
  });

  test("shows a skeleton for a cached document too", async () => {
    // Deliberate, and a reversal: skipping the placeholder on revisit meant the
    // content insertion — 13–180ms of parse and DOM work, with no file read — landed
    // in the same paint as the click, so nothing appeared until it finished.
    const m = mount();
    await m.actions.openPaths(["/w/a.md", "/w/b.md"]);
    await m.actions.navigate("/w/b.md");
    await settle(m);
    await paint();

    const pending = m.actions.navigate("/w/a.md");
    await settle(m);

    expect(m.skeletons()).toBeGreaterThan(0);

    await pending;
    await settle(m);
    expect(m.article()?.textContent).toContain("# A");
  });

  test("marks the article busy while loading", async () => {
    const m = mount({ holdReads: true });

    const pending = m.actions.openPaths(["/w/a.md"]);
    await settle(m);

    expect(m.article()?.getAttribute("aria-busy")).toBe("true");

    m.release();
    await pending;
    await m.el.updateComplete;
    expect(m.article()?.hasAttribute("aria-busy")).toBe(false);
  });

  test("skeleton bars are hidden from assistive tech", async () => {
    // `aria-busy` on the article already conveys the state; announcing each bar
    // would be noise.
    const m = mount({ holdReads: true });

    const pending = m.actions.openPaths(["/w/a.md"]);
    await settle(m);

    const bars = m.el.querySelectorAll(".mk-skeleton");
    for (const bar of bars) {
      expect(bar.getAttribute("aria-hidden")).toBe("true");
    }
    expect(bars.length).toBeGreaterThan(0);

    m.release();
    await pending;
  });

  test("renders an error in place of content", async () => {
    const m = mount();
    m.ipc.failNext("readDocument", { kind: "permissionDenied", message: "denied" });

    await m.actions.openPaths(["/w/a.md"]);
    await m.el.updateComplete;

    expect(m.skeletons()).toBe(0);
    expect(m.article()?.classList.contains("mk-error")).toBe(true);
    expect(m.article()?.textContent).toContain("denied");
  });

  test("clears the error class when a later document loads", async () => {
    const m = mount();
    m.ipc.failNext("readDocument", { kind: "io", message: "boom" });
    await m.actions.openPaths(["/w/a.md", "/w/b.md"]);
    await m.el.updateComplete;

    await m.actions.navigate("/w/b.md");
    await m.el.updateComplete;

    expect(m.article()?.classList.contains("mk-error")).toBe(false);
  });
});

describe("progressive append", () => {
  test("appends later chunks without rebuilding earlier ones", async () => {
    // The identity check is the point: rebuilding would lose scroll position and
    // make appending quadratic.
    const m = mount({ chunks: 3 });
    await m.actions.openPaths(["/w/a.md"]);
    await m.el.updateComplete;

    const first = m.article()?.firstElementChild;
    await m.el.updateComplete;

    expect(m.article()?.firstElementChild).toBe(first);
    expect(m.article()?.children.length).toBeGreaterThan(1);
  });

  test("a reload replaces rather than appending", async () => {
    const m = mount({ chunks: 2 });
    await m.actions.openPaths(["/w/a.md"]);
    await m.el.updateComplete;

    m.ipc.mutate("/w/a.md", "# Replaced");
    await m.actions.reloadDocument("/w/a.md");
    await m.el.updateComplete;

    const text = m.article()?.textContent ?? "";
    expect(text).toContain("# Replaced");
    expect(text).not.toContain("# A");
  });
});
