import { describe, expect, test } from "vitest";

import { rank, score } from "./fuzzy.ts";

/** Just the score, for readability in comparison tests. */
const value = (text: string, query: string): number | null =>
  score(text, query)?.score ?? null;

describe("score", () => {
  test("matches an exact substring", () => {
    expect(score("readme.md", "read")).not.toBeNull();
  });

  test("matches a non-contiguous subsequence", () => {
    // The point of fuzzy matching: `gs` should find `getting-started`.
    expect(score("getting-started.md", "gs")).not.toBeNull();
  });

  test("is case-insensitive", () => {
    expect(score("README.md", "readme")).not.toBeNull();
    expect(score("readme.md", "README")).not.toBeNull();
  });

  test("returns null when a character is missing", () => {
    expect(score("readme.md", "xyz")).toBeNull();
  });

  test("returns null when characters are out of order", () => {
    // Subsequence, not bag-of-characters: order carries meaning.
    expect(score("abc", "cba")).toBeNull();
  });

  test("an empty query scores zero rather than failing", () => {
    expect(score("readme.md", "")).toEqual({ score: 0, positions: [] });
  });

  test("reports match positions for highlighting", () => {
    expect(score("readme.md", "rd")?.positions).toEqual([0, 0 + 3]);
  });

  test("ignores spaces in the query", () => {
    // So "get start" behaves like "getstart" rather than failing on the space.
    expect(score("getting-started.md", "get start")).not.toBeNull();
  });

  test("matches a query that runs to the end of the stem", () => {
    // Regression: the word-boundary preference used to jump the final character
    // past the `.` in `.md`, stranding the rest of the query — so most realistic
    // queries silently returned null.
    expect(score("readme.md", "readme")?.positions).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("never breaks a contiguous run to reach a boundary", () => {
    // Regression: "them" against "theming.md" matched t-h-e then leapt to the `m`
    // in ".md", scoring a scattered match above the obvious contiguous one.
    expect(score("theming.md", "them")?.positions).toEqual([0, 1, 2, 3]);
  });

  test("requires every occurrence a query asks for", () => {
    // `theme` needs two `e`s; `theming` has one. Correctly a non-match — this is
    // subsequence matching, not "contains these letters".
    expect(score("theming.md", "theme")).toBeNull();
    expect(score("themes.md", "theme")).not.toBeNull();
  });
});

describe("scoring preferences", () => {
  test("consecutive characters beat scattered ones", () => {
    expect(value("readme", "read")!).toBeGreaterThan(value("rxexaxd", "read")!);
  });

  test("a match at the start beats one in the middle", () => {
    expect(value("readme.md", "read")!).toBeGreaterThan(value("xxreadme.md", "read")!);
  });

  test("word-boundary matches beat mid-word ones", () => {
    // `gs` should rank `getting-started` (both letters start words) above a file
    // where the same letters fall mid-word.
    expect(value("getting-started", "gs")!).toBeGreaterThan(value("gossamer", "gs")!);
  });

  test("recognises separators as word boundaries", () => {
    for (const text of ["a-b", "a_b", "a.b", "a/b", "a b"]) {
      expect(score(text, "ab")).not.toBeNull();
      expect(value(text, "ab")!).toBeGreaterThan(value("axb", "ab")!);
    }
  });

  test("recognises camelCase humps as word boundaries", () => {
    expect(value("getStarted", "gs")!).toBeGreaterThan(value("gossamer", "gs")!);
  });

  test("a deep match still beats no match", () => {
    // The leading penalty is capped so a genuine hit late in a long path isn't
    // effectively excluded.
    expect(value("a/very/deep/nested/path/readme.md", "readme")).toBeGreaterThan(0);
  });
});

describe("rankBy tiebreak", () => {
  const opts = {
    primary: (p: string) => p.split("/").pop()!,
    secondary: (p: string) => p,
    rankBy: (p: string) => p.split("/").length - 2,
  };

  test("a shallower file wins among equal filenames", () => {
    // The motivating case: `README.md` at the root should beat `a/b/c/README.md`,
    // which scores identically because only the filename is matched.
    const items = ["/w/a/b/c/README.md", "/w/README.md"];
    expect(rank(items, "readme", opts)[0]).toMatchObject({ item: "/w/README.md" });
  });

  test("orders several depths correctly", () => {
    const items = ["/w/a/b/notes.md", "/w/notes.md", "/w/a/notes.md"];
    expect(rank(items, "notes", opts).map((m) => m.item)).toEqual([
      "/w/notes.md",
      "/w/a/notes.md",
      "/w/a/b/notes.md",
    ]);
  });

  test("does not let depth override a clearly better match", () => {
    // A tiebreak, not part of the score: a shallow poor match must not outrank a
    // deep excellent one, which would be worse than the problem it solves.
    const items = ["/w/rxexaxdxmxe.md", "/w/a/b/c/readme.md"];
    expect(rank(items, "readme", opts)[0]).toMatchObject({
      item: "/w/a/b/c/readme.md",
    });
  });

  test("sorts an empty query by depth", () => {
    // Opening the palette with no query should show the most likely candidates,
    // not raw tree order.
    const items = ["/w/a/b/deep.md", "/w/top.md"];
    expect(rank(items, "", opts).map((m) => m.item)).toEqual([
      "/w/top.md",
      "/w/a/b/deep.md",
    ]);
  });

  test("preserves caller order for an empty query without rankBy", () => {
    const items = ["/w/b.md", "/w/a.md"];
    expect(
      rank(items, "", { primary: opts.primary }).map((m) => m.item),
    ).toEqual(items);
  });
});

describe("groupBy", () => {
  interface Row {
    kind: "file" | "command";
    label: string;
    depth: number;
  }

  const file = (label: string, depth = 0): Row => ({ kind: "file", label, depth });
  const command = (label: string): Row => ({ kind: "command", label, depth: 0 });

  const opts = {
    primary: (r: Row) => r.label,
    groupBy: (r: Row) => (r.kind === "command" ? 1 : 0),
    rankBy: (r: Row) => r.depth,
  };

  test("keeps groups in blocks rather than interleaved", () => {
    // The motivating bug: commands rank as depth 0, so without grouping one landed
    // *between* a root-level file and a nested one — which is what made the two kinds
    // hard to tell apart at a glance.
    const items = [file("root.md"), file("nested.md", 1), command("Open Folder")];

    expect(rank(items, "", opts).map((r) => r.item.label)).toEqual([
      "root.md",
      "nested.md",
      "Open Folder",
    ]);
  });

  test("still applies the tiebreak within a group", () => {
    // Grouping is coarse; depth ordering must survive inside each block.
    const items = [file("deep.md", 2), file("top.md", 0), file("mid.md", 1)];

    expect(rank(items, "", opts).map((r) => r.item.label)).toEqual([
      "top.md",
      "mid.md",
      "deep.md",
    ]);
  });

  test("groups without a tiebreak", () => {
    // `rankBy` is optional, so grouping must not depend on it.
    const items = [command("B"), file("a.md"), command("A")];

    expect(
      rank(items, "", { primary: opts.primary, groupBy: opts.groupBy }).map(
        (r) => r.item.label,
      ),
    ).toEqual(["a.md", "B", "A"]);
  });

  test("does not group a filtered list", () => {
    // Once a query is typed, relevance is what's being asked about. Forcing commands
    // below every file would bury an exact command match under weak filename ones.
    const items = [file("openness.md"), command("Open Folder…")];

    const ranked = rank(items, "open folder", opts);

    expect(ranked[0].item.label).toBe("Open Folder…");
  });

  test("is unaffected by the order items arrive in", () => {
    const items = [command("Run"), file("a.md")];

    expect(rank(items, "", opts).map((r) => r.item.kind)).toEqual([
      "file",
      "command",
    ]);
  });
});

describe("rank", () => {
  const files = [
    "/w/index.md",
    "/w/notes.md",
    "/w/guide/getting-started.md",
    "/w/guide/advanced/theming.md",
  ];

  const options = {
    primary: (p: string) => p.split("/").pop()!,
    secondary: (p: string) => p,
  };

  test("returns everything in the caller's order for an empty query", () => {
    // Display order is meaningful for files; imposing a score-based order on no
    // input would shuffle the list for no reason.
    expect(rank(files, "", options).map((m) => m.item)).toEqual(files);
  });

  test("filters out non-matches", () => {
    expect(rank(files, "zzz", options)).toHaveLength(0);
  });

  test("ranks a filename match above a path match", () => {
    // Typing `notes` must not rank a file inside a `notes/` directory above
    // `notes.md` itself.
    const items = ["/w/notes.md", "/w/notes/deep/other.md"];
    expect(rank(items, "notes", options)[0].item).toBe("/w/notes.md");
  });

  test("finds a file by its path when the filename doesn't match", () => {
    const results = rank(files, "advanced", options);
    expect(results[0].item).toBe("/w/guide/advanced/theming.md");
  });

  test("prefers a shorter candidate on a tie", () => {
    // More specific to the query, so more likely to be what was meant.
    const items = ["/w/readme-supplementary-notes.md", "/w/readme.md"];
    expect(rank(items, "readme", options)[0].item).toBe("/w/readme.md");
  });

  test("respects a limit", () => {
    expect(rank(files, "e", { ...options, limit: 2 })).toHaveLength(2);
  });

  test("limits an empty query too", () => {
    // Otherwise opening the palette over a 5000-file tree renders every row.
    expect(rank(files, "", { ...options, limit: 2 })).toHaveLength(2);
  });

  test("positions index the primary text", () => {
    const [match] = rank(["/w/readme.md"], "rd", options);
    // "readme.md" — r at 0, d at 3.
    expect(match.positions).toEqual([0, 3]);
  });

  test("drops positions for a secondary match", () => {
    // They index the path, not the filename being highlighted — applying them to
    // the wrong string would highlight arbitrary characters.
    const [match] = rank(files, "advanced", options);
    expect(match.positions).toEqual([]);
  });

  test("works without a secondary accessor", () => {
    const results = rank(files, "notes", { primary: options.primary });
    expect(results.map((m) => m.item)).toEqual(["/w/notes.md"]);
  });

  test("an empty candidate list is empty", () => {
    expect(rank([], "anything", options)).toHaveLength(0);
  });
});
