import { describe, expect, test } from "vitest";

import type { TreeNode } from "../bridge/types.ts";
import {
  ancestorsOf,
  collectFiles,
  compareNodes,
  defaultDocumentFor,
  findNode,
  sortTree,
} from "./tree.ts";

function file(path: string): TreeNode {
  return { kind: "file", path, name: path.split("/").pop()! };
}

function dir(path: string, children: TreeNode[]): TreeNode {
  return {
    kind: "dir",
    path,
    name: path.split("/").pop()!,
    children,
    loaded: true,
  };
}

describe("compareNodes / sortTree", () => {
  test("directories sort before files", () => {
    const nodes = [file("/w/a.md"), dir("/w/z", [])];
    expect(sortTree(nodes).map((n) => n.path)).toEqual(["/w/z", "/w/a.md"]);
  });

  test("sorts case-insensitively within a kind", () => {
    const nodes = [file("/w/Beta.md"), file("/w/alpha.md")];
    expect(sortTree(nodes).map((n) => n.name)).toEqual(["alpha.md", "Beta.md"]);
  });

  test("sorts nested children too", () => {
    const tree = [dir("/w/g", [file("/w/g/b.md"), file("/w/g/a.md")])];
    const sorted = sortTree(tree);
    const nested = sorted[0] as Extract<TreeNode, { kind: "dir" }>;
    expect(nested.children.map((n) => n.name)).toEqual(["a.md", "b.md"]);
  });

  test("does not mutate its input", () => {
    const nodes = [file("/w/b.md"), file("/w/a.md")];
    sortTree(nodes);
    expect(nodes.map((n) => n.name)).toEqual(["b.md", "a.md"]);
  });

  test("ordering matches the Rust scanner's sort key", () => {
    // Mirrors TreeNode::sort_key in workspace.rs. A future streaming scanner
    // receives results in arrival order and must sort by this same rule, so the
    // two implementations agreeing is the actual contract.
    expect(compareNodes(dir("/w/z", []), file("/w/a.md"))).toBeLessThan(0);
  });
});

describe("collectFiles", () => {
  test("returns files depth-first, ignoring directories", () => {
    const tree = [
      dir("/w/g", [file("/w/g/one.md"), dir("/w/g/h", [file("/w/g/h/two.md")])]),
      file("/w/three.md"),
    ];
    expect(collectFiles(tree)).toEqual([
      "/w/g/one.md",
      "/w/g/h/two.md",
      "/w/three.md",
    ]);
  });
});

describe("defaultDocumentFor", () => {
  test("prefers index.md at the root", () => {
    const tree = [file("/w/apple.md"), file("/w/index.md")];
    expect(defaultDocumentFor(tree)).toBe("/w/index.md");
  });

  test("falls back to readme.md when there is no index.md", () => {
    const tree = [file("/w/apple.md"), file("/w/readme.md")];
    expect(defaultDocumentFor(tree)).toBe("/w/readme.md");
  });

  test("index.md beats readme.md regardless of sort order", () => {
    // `index.md` sorts after `README.md` case-insensitively, so preference has to
    // come from the name list rather than from tree position.
    const tree = [file("/w/README.md"), file("/w/index.md")];
    expect(defaultDocumentFor(tree)).toBe("/w/index.md");
  });

  test("matches entry points case-insensitively", () => {
    expect(defaultDocumentFor([file("/w/INDEX.md")])).toBe("/w/INDEX.md");
    expect(defaultDocumentFor([file("/w/README.md")])).toBe("/w/README.md");
  });

  test("ignores a nested index.md in favour of a root-level file", () => {
    // Deliberate: a nested guide/index.md is not the folder's own entry point,
    // so it shouldn't outrank a top-level readme.
    const tree = [dir("/w/guide", [file("/w/guide/index.md")]), file("/w/readme.md")];
    expect(defaultDocumentFor(tree)).toBe("/w/readme.md");
  });

  test("falls back to the first file depth-first", () => {
    const tree = [dir("/w/guide", [file("/w/guide/deep.md")])];
    expect(defaultDocumentFor(tree)).toBe("/w/guide/deep.md");
  });

  test("returns null for an empty tree", () => {
    expect(defaultDocumentFor([])).toBeNull();
  });
});

describe("findNode / ancestorsOf", () => {
  const tree = [
    dir("/w/g", [dir("/w/g/h", [file("/w/g/h/deep.md")])]),
    file("/w/top.md"),
  ];

  test("finds a nested node by path", () => {
    expect(findNode(tree, "/w/g/h/deep.md")?.name).toBe("deep.md");
  });

  test("returns undefined for an unknown path", () => {
    expect(findNode(tree, "/w/nope.md")).toBeUndefined();
  });

  test("returns ancestor directories outermost first", () => {
    expect(ancestorsOf(tree, "/w/g/h/deep.md")).toEqual(["/w/g", "/w/g/h"]);
  });

  test("returns an empty trail for a top-level node", () => {
    expect(ancestorsOf(tree, "/w/top.md")).toEqual([]);
  });

  test("distinguishes 'not found' (null) from 'no ancestors' (empty array)", () => {
    // The caller expands each returned path, so conflating these would mean
    // silently expanding nothing instead of reporting a miss.
    expect(ancestorsOf(tree, "/w/missing.md")).toBeNull();
  });
});
