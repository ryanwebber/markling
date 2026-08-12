/**
 * Tests for the fake.
 *
 * The fake encodes the Rust scanner's invariants, and every session test trusts
 * it. If it drifted — permitting unpruned directories, or ordering files before
 * dirs — tests would pass against a shape the real app never produces. So the
 * fake gets held to the same contract as `WalkdirScanner`.
 */

import { describe, expect, test } from "vitest";

import type { TreeNode } from "../bridge/types.ts";
import { buildFakeTree, createFakeIpc } from "./fake-ipc.ts";

const FILES = {
  "/w/index.md": "# Index",
  "/w/Beta.md": "# Beta",
  "/w/alpha.md": "# Alpha",
  "/w/guide/nested.md": "# Nested",
  "/w/empty/notes.txt": "not markdown",
  "/w/logo.png": "PNG",
};

function names(nodes: readonly TreeNode[]): string[] {
  return nodes.map((n) => n.name);
}

describe("buildFakeTree", () => {
  test("includes only markdown files", () => {
    const tree = buildFakeTree(FILES, "/w");
    expect(JSON.stringify(tree)).not.toContain("logo.png");
    expect(JSON.stringify(tree)).not.toContain("notes.txt");
  });

  test("omits directories with no markdown descendant", () => {
    // The pruning invariant: without it you get a tree full of empty
    // node_modules-shaped noise.
    expect(names(buildFakeTree(FILES, "/w").children)).not.toContain("empty");
  });

  test("orders directories before files, then case-insensitively", () => {
    expect(names(buildFakeTree(FILES, "/w").children)).toEqual([
      "guide",
      "alpha.md",
      "Beta.md",
      "index.md",
    ]);
  });

  test("marks directories as loaded, matching the eager scanner", () => {
    const guide = buildFakeTree(FILES, "/w").children[0];
    expect(guide).toMatchObject({ kind: "dir", loaded: true });
  });

  test("tolerates a trailing slash on the root", () => {
    expect(buildFakeTree(FILES, "/w/").path).toBe("/w");
  });

  test("nests children under their directory", () => {
    const guide = buildFakeTree(FILES, "/w").children[0];
    if (guide.kind !== "dir") throw new Error("expected a directory");
    expect(names(guide.children)).toEqual(["nested.md"]);
  });
});

describe("createFakeIpc", () => {
  test("each instance has its own filesystem", () => {
    // No module-level state, so tests can run in parallel without interference.
    const a = createFakeIpc({ files: { "/a.md": "A" } });
    const b = createFakeIpc({ files: { "/b.md": "B" } });

    a.mutate("/a.md", "changed");

    return Promise.all([
      expect(a.readDocument("/a.md")).resolves.toMatchObject({ text: "changed" }),
      expect(b.readDocument("/b.md")).resolves.toMatchObject({ text: "B" }),
    ]);
  });

  test("rejects with a Rust-shaped error for a missing file", async () => {
    // Shape must match Rust's serialized Error so `asIpcError` treats it alike.
    const ipc = createFakeIpc();
    await expect(ipc.readDocument("/ghost.md")).rejects.toMatchObject({
      kind: "notFound",
    });
  });

  test("records watch requests as immutable snapshots", async () => {
    // The caller may hold and mutate the sets it passed; recorded history must
    // not change underneath the assertion.
    const ipc = createFakeIpc();
    const files = ["/a.md"];
    await ipc.watch({ files, folders: [] });
    files.push("/b.md");

    expect(ipc.lastWatch()).toEqual({ files: ["/a.md"], folders: [] });
  });

  test("failNext applies once, then recovers", async () => {
    const ipc = createFakeIpc({ files: { "/a.md": "A" } });
    ipc.failNext("readDocument", { kind: "io", message: "boom" });

    await expect(ipc.readDocument("/a.md")).rejects.toMatchObject({ kind: "io" });
    await expect(ipc.readDocument("/a.md")).resolves.toMatchObject({ text: "A" });
  });

  test("takeLaunchPaths drains, mirroring the Rust queue", async () => {
    const ipc = createFakeIpc({ launchPaths: ["/a.md"] });

    expect(await ipc.takeLaunchPaths()).toEqual(["/a.md"]);
    expect(await ipc.takeLaunchPaths()).toEqual([]);
  });

  test("launch paths are empty by default, so tests opt in", async () => {
    expect(await createFakeIpc().takeLaunchPaths()).toEqual([]);
  });

  test("classifyPaths distinguishes files, folders, unsupported, and missing", async () => {
    const ipc = createFakeIpc({ files: FILES });

    expect(
      await ipc.classifyPaths(["/w/index.md", "/w/guide", "/w/logo.png", "/w/ghost.md"]),
    ).toEqual([
      { kind: "file", path: "/w/index.md", name: "index.md" },
      { kind: "folder", path: "/w/guide", name: "guide" },
      { kind: "unsupported", path: "/w/logo.png", name: "logo.png" },
      { kind: "missing", path: "/w/ghost.md" },
    ]);
  });

  test("remove makes a file missing", async () => {
    const ipc = createFakeIpc({ files: { "/a.md": "A" } });
    ipc.remove("/a.md");

    expect(await ipc.classifyPaths(["/a.md"])).toEqual([
      { kind: "missing", path: "/a.md" },
    ]);
  });
});
