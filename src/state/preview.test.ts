import { beforeEach, describe, expect, test, vi } from "vitest";

import { createPreviewController, type PreviewState } from "./preview.ts";
import { createFakeIpc } from "../test/fake-ipc.ts";
import { createFakeRenderer } from "../test/fake-renderer.ts";

const ANCHOR = { left: 100, top: 200, right: 180, bottom: 216 };

const FILES = {
  "/w/index.md": "# Index\n\nSee [notes](./notes.md).",
  "/w/notes.md": "# Notes",
  "/w/guide/deep.md": "# Deep",
  "/w/logo.png": "PNG",
  "/elsewhere/outside.md": "# Outside",
};

/** A controller plus the states it emitted, driven by fake timers. */
function setup(options: { current?: string; roots?: string[] } = {}) {
  const ipc = createFakeIpc({ files: FILES });
  const states: PreviewState[] = [];

  const controller = createPreviewController({
    ipc,
    renderer: createFakeRenderer(),
    currentPath: () => options.current ?? "/w/index.md",
    roots: () => options.roots ?? ["/w"],
    onChange: (state) => states.push(state),
  });

  return { controller, states, ipc };
}

/** Advance past the intent delay and let the resolution settle. */
async function rest(): Promise<void> {
  await vi.advanceTimersByTimeAsync(400);
  // Resolution and read are separate awaits; a couple of turns covers both.
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  return () => vi.useRealTimers();
});

describe("hover intent", () => {
  test("does nothing until the pointer rests", async () => {
    // A pointer crossing a paragraph of links must not read a file per link.
    const { controller, states, ipc } = setup();

    controller.enter("./notes.md", ANCHOR);
    await vi.advanceTimersByTimeAsync(100);

    expect(states).toHaveLength(0);
    expect(ipc.calls.readDocuments).toHaveLength(0);
  });

  test("previews once the pointer has rested", async () => {
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(states.at(-1)).toMatchObject({ status: "ready" });
  });

  test("leaving before the delay cancels the read entirely", async () => {
    // The common case: a sweep across text. Nothing should be read at all.
    const { controller, states, ipc } = setup();

    controller.enter("./notes.md", ANCHOR);
    await vi.advanceTimersByTimeAsync(100);
    controller.leave();
    await rest();

    expect(states).toHaveLength(0);
    expect(ipc.calls.readDocuments).toHaveLength(0);
  });

  test("a second link supersedes the first", async () => {
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await vi.advanceTimersByTimeAsync(100);
    controller.enter("./guide/deep.md", ANCHOR);
    await rest();

    const last = states.at(-1);
    expect(last?.status).toBe("ready");
    if (last?.status === "ready") expect(last.content.path).toBe("/w/guide/deep.md");
  });
});

describe("what is previewable", () => {
  test("previews a link inside an open root", async () => {
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();

    const last = states.at(-1);
    if (last?.status !== "ready") throw new Error("expected ready");
    expect(last.content.path).toBe("/w/notes.md");
    expect(last.content.name).toBe("notes.md");
  });

  test("previews a nested link", async () => {
    const { controller, states } = setup();

    controller.enter("./guide/deep.md", ANCHOR);
    await rest();

    expect(states.at(-1)).toMatchObject({ status: "ready" });
  });

  test("does not preview a link outside every root", async () => {
    // Outside-root links prompt and open a new window; previewing one would imply
    // it's just another document in this folder.
    const { controller, states } = setup();

    controller.enter("../elsewhere/outside.md", ANCHOR);
    await rest();

    expect(states).toHaveLength(0);
  });

  test("does not preview a missing target", async () => {
    const { controller, states } = setup();

    controller.enter("./ghost.md", ANCHOR);
    await rest();

    expect(states).toHaveLength(0);
  });

  test("does not preview a non-markdown target", async () => {
    const { controller, states } = setup();

    controller.enter("./logo.png", ANCHOR);
    await rest();

    expect(states).toHaveLength(0);
  });

  test("does not preview an external link", async () => {
    const { controller, states } = setup();

    controller.enter("https://tauri.app", ANCHOR);
    await rest();

    expect(states).toHaveLength(0);
  });

  test("does nothing with no active document", async () => {
    // There's nothing to resolve a relative link against.
    const { controller, states } = setup({ current: undefined });
    const orphan = createPreviewController({
      ipc: createFakeIpc({ files: FILES }),
      renderer: createFakeRenderer(),
      currentPath: () => null,
      roots: () => ["/w"],
      onChange: (s) => states.push(s),
    });

    orphan.enter("./notes.md", ANCHOR);
    await rest();

    expect(states).toHaveLength(0);
    void controller;
  });
});

describe("loading states", () => {
  test("reports loading before content is ready", async () => {
    // The card shows a placeholder from this, so it must arrive before the content.
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(states[0]).toMatchObject({ status: "loading", name: "notes.md" });
    expect(states.at(-1)).toMatchObject({ status: "ready" });
  });

  test("skips the loading state for a cached preview", async () => {
    // Re-hovering should be instant; a placeholder flash would be noise.
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.dismiss();
    states.length = 0;

    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ status: "ready" });
  });

  test("reads a document only once across repeat hovers", async () => {
    const { controller, ipc } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.dismiss();
    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(ipc.calls.readDocuments).toEqual(["/w/notes.md"]);
  });

  test("invalidate forces a re-read", async () => {
    // Wired to the watcher, so an edited document is never previewed stale.
    const { controller, ipc } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.dismiss();

    controller.invalidate("/w/notes.md");
    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(ipc.calls.readDocuments).toHaveLength(2);
  });

  test("a read failure dismisses rather than showing an error", async () => {
    // The user only pointed at something; an error card would be disproportionate.
    const { controller, states, ipc } = setup();
    ipc.failNext("readDocument", { kind: "io", message: "boom" });

    controller.enter("./notes.md", ANCHOR);
    await rest();

    expect(states.at(-1)).toMatchObject({ status: "none" });
  });
});

describe("dismissal", () => {
  test("leaving dismisses after a grace period", async () => {
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.leave();

    // Still visible immediately after leaving, so the pointer can reach the card.
    expect(states.at(-1)).toMatchObject({ status: "ready" });

    await vi.advanceTimersByTimeAsync(300);
    expect(states.at(-1)).toMatchObject({ status: "none" });
  });

  test("keep cancels a pending dismissal", async () => {
    // What makes the card scrollable: moving into it must not dismiss it.
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.leave();
    controller.keep();

    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toMatchObject({ status: "ready" });
  });

  test("dismiss is immediate", async () => {
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await rest();
    controller.dismiss();

    expect(states.at(-1)).toMatchObject({ status: "none" });
  });

  test("an in-flight load cannot resurrect a dismissed card", async () => {
    // Leaving during the read must not pop the preview up afterwards.
    const { controller, states } = setup();

    controller.enter("./notes.md", ANCHOR);
    await vi.advanceTimersByTimeAsync(400);
    controller.dismiss();
    await rest();

    expect(states.at(-1)).toMatchObject({ status: "none" });
  });

  test("leaving with nothing shown does not emit", async () => {
    const { controller, states } = setup();

    controller.leave();

    expect(states).toHaveLength(0);
  });
});
