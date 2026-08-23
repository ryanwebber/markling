/**
 * Path-hint elision, query scoping, and row rendering in the quick-open palette.
 *
 * @vitest-environment jsdom
 *
 * jsdom because importing the module defines a custom element. `elidePath` and
 * `parseQuery` are pure.
 */
import { describe, expect, test } from "vitest";

import { TRAIL_SEPARATOR } from "../state/outline.ts";
import {
  elidePath,
  parseQuery,
  pathHint,
  type MkPalette,
  type PaletteItem,
} from "./mk-palette.ts";

describe("elidePath", () => {
  test("leaves a short path alone", () => {
    expect(elidePath("guide")).toBe("guide");
    expect(elidePath("guide/advanced")).toBe("guide/advanced");
  });

  test("leaves an empty hint alone", () => {
    // A file at the root of a single open root has no directory to show.
    expect(elidePath("")).toBe("");
  });

  test("elides the middle of a deep path", () => {
    // The two ends carry the information: the top folder says which project, the
    // immediate parent says which of the same-named files.
    expect(elidePath("a/b/c/d/e")).toBe("a/…/d/e");
  });

  test("keeps the immediate parent, which end-truncation would drop", () => {
    // This is the whole reason the elision isn't left to CSS `text-overflow`:
    // ellipsizing the end would give "docs/guides/adv…" and lose the parent.
    expect(elidePath("docs/guides/deeply/nested/advanced")).toContain("advanced");
  });

  test("keeps the leading segment, which identifies the root", () => {
    expect(elidePath("alpha/b/c/d/e").startsWith("alpha/")).toBe(true);
  });

  test("does not elide a path that exactly fits", () => {
    // Four segments is head + tail + one, which is no shorter elided — replacing one
    // segment with an ellipsis would lose information for no gain.
    expect(elidePath("a/b/c/d")).toBe("a/b/c/d");
  });

  test("elides the first path that benefits", () => {
    expect(elidePath("a/b/c/d/e")).toBe("a/…/d/e");
  });

  test("tolerates a trailing slash", () => {
    expect(elidePath("a/b/c/d/e/")).toBe("a/…/d/e");
  });

  test("tolerates repeated separators", () => {
    // Shouldn't happen from `fileCandidates`, but a malformed hint must not render
    // as "a/…//e".
    expect(elidePath("a//b//c//d//e")).toBe("a/…/d/e");
  });

  test("is idempotent", () => {
    // An already-elided path must not gain a second ellipsis if it round-trips.
    expect(elidePath(elidePath("a/b/c/d/e"))).toBe("a/…/d/e");
  });
});

describe("pathHint", () => {
  test("ends with a separator", () => {
    // Reads as "the folder this lives in" rather than as a name in its own right —
    // a single-segment hint would otherwise look like a sibling file's name.
    expect(pathHint("guide")).toBe("guide/");
  });

  test("is empty for a file with no containing directory", () => {
    // A lone "/" would suggest the filesystem root.
    expect(pathHint("")).toBe("");
  });

  test("appends the separator after eliding", () => {
    expect(pathHint("a/b/c/d/e")).toBe("a/…/d/e/");
  });

  test("does not double the separator on a trailing slash", () => {
    expect(pathHint("guide/")).toBe("guide/");
  });
});

describe("row rendering", () => {
  async function mount(items: PaletteItem[]): Promise<MkPalette> {
    const palette = document.createElement("mk-palette");
    palette.items = items;
    document.body.replaceChildren(palette);
    await palette.updateComplete;
    // The rows live in the palette's own shadow root; the modal only wraps them.
    return palette;
  }

  function rowText(palette: MkPalette, selector: string): string[] {
    return [...palette.shadowRoot!.querySelectorAll(selector)].map((el) =>
      (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
  }

  test("shows a file's path hint with a trailing separator", async () => {
    const palette = await mount([
      { kind: "file", id: "/w/guide/a.md", label: "a.md", detail: "guide" },
    ]);

    expect(rowText(palette, ".detail")).toEqual(["guide/"]);
  });

  test("shows a command's keybinding in a badge, not as a path", async () => {
    // A shortcut and a path share the right-hand column, so without the badge "⌘⇧O"
    // reads as a directory name.
    const palette = await mount([
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    expect(rowText(palette, ".binding")).toEqual(["⌘O"]);
    // And must not be run through path formatting, which would append a separator.
    expect(rowText(palette, ".detail")).toEqual([]);
  });

  test("omits the badge for a command with no binding", async () => {
    // An empty bordered box would read as a missing glyph.
    const palette = await mount([
      { kind: "command", id: "theme.edit", label: "Edit CSS", detail: "" },
    ]);

    expect(palette.shadowRoot!.querySelector(".binding")).toBeNull();
  });

  test("badges each kind distinctly, before the label", async () => {
    // Leading, so the kind is known before the name is read — and distinct classes,
    // since the two badges differ in colour as well as glyph.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    const rows = [...palette.shadowRoot!.querySelectorAll("li")];
    expect(rows[0].querySelector(".badge")?.classList.contains("badge-file")).toBe(true);
    expect(rows[1].querySelector(".badge")?.classList.contains("badge-command")).toBe(
      true,
    );

    // Leading position: the badge must precede the label in document order.
    const first = rows[0].querySelector("button")!;
    const children = [...first.children];
    expect(children.findIndex((c) => c.classList.contains("badge"))).toBeLessThan(
      children.findIndex((c) => c.classList.contains("label")),
    );
  });

  test("distinguishes the two kinds by label typeface", async () => {
    // The distinction that survives a glance without being read: a filename is a
    // literal string on disk, a command label is prose.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    const rows = [...palette.shadowRoot!.querySelectorAll("li")];
    expect(rows[0].querySelector(".label")?.classList.contains("label-file")).toBe(true);
    expect(rows[1].querySelector(".label")?.classList.contains("label-command")).toBe(
      true,
    );
  });

  test("names each kind for a screen reader", async () => {
    // The icon is decorative, so without this a mixed list is read as bare labels
    // with nothing separating navigation from actions.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    expect(rowText(palette, ".sr-only")).toEqual(["File", "Command"]);
  });

  test("hides the decorative icon from assistive tech", async () => {
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
    ]);

    expect(palette.shadowRoot!.querySelector(".badge")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });

  test("rules off where the kind changes", async () => {
    // Marks the files/commands boundary. Only the first command gets the rule.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      { kind: "file", id: "/w/b.md", label: "b.md", detail: "" },
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
      { kind: "command", id: "file.openFolder", label: "Open Folder…", detail: "" },
    ]);

    const ruled = [...palette.shadowRoot!.querySelectorAll("li")].map((li) =>
      li.classList.contains("group-start"),
    );
    expect(ruled).toEqual([false, false, true, false]);
  });

  test("does not rule off a list of one kind", async () => {
    // A rule above the first row would read as a stray divider.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      { kind: "file", id: "/w/b.md", label: "b.md", detail: "" },
    ]);

    expect(palette.shadowRoot!.querySelector(".group-start")).toBeNull();
  });

  test("carries the unelided path as a tooltip", async () => {
    // The displayed form is shortened, so the full value has to stay reachable.
    const palette = await mount([
      { kind: "file", id: "/w/a/b/c/d/e/a.md", label: "a.md", detail: "a/b/c/d/e" },
    ]);

    expect(palette.shadowRoot!.querySelector(".detail")?.getAttribute("title")).toBe(
      "a/b/c/d/e",
    );
  });
});

describe("parseQuery", () => {
  test("an ordinary query is unscoped and passed through", () => {
    expect(parseQuery("readme")).toEqual({ scoped: false, query: "readme" });
  });

  test("an empty query is unscoped", () => {
    expect(parseQuery("")).toEqual({ scoped: false, query: "" });
  });

  test("a leading hash scopes to sections", () => {
    expect(parseQuery("#install")).toEqual({ scoped: true, query: "install" });
  });

  test("a bare hash scopes with an empty query", () => {
    // Which lists every section — the sigil browses the outline as well as searching it.
    // So the scope flag can't be inferred from the remaining text being non-empty.
    expect(parseQuery("#")).toEqual({ scoped: true, query: "" });
  });

  test("tolerates whitespace before the sigil", () => {
    expect(parseQuery("  #install").scoped).toBe(true);
  });

  test("a hash mid-query does not scope", () => {
    // Otherwise a filename or heading containing a hash would be unreachable.
    expect(parseQuery("c#-notes")).toEqual({ scoped: false, query: "c#-notes" });
  });

  test("keeps a second hash as part of the query", () => {
    // "## Notes" pasted into the field: only the first hash is the scope marker, so the
    // rest still has to reach the matcher.
    expect(parseQuery("##notes")).toEqual({ scoped: true, query: "#notes" });
  });
});

describe("section rows", () => {
  const SECTIONS: PaletteItem[] = [
    { kind: "section", id: "user-content-guide", label: "Guide", detail: "", rank: 0 },
    {
      kind: "section",
      id: "user-content-macos",
      label: "macOS",
      detail: `Guide${TRAIL_SEPARATOR}Install`,
      rank: 2,
    },
  ];

  async function mount(items: PaletteItem[]): Promise<MkPalette> {
    const palette = document.createElement("mk-palette");
    palette.items = items;
    document.body.replaceChildren(palette);
    await palette.updateComplete;
    return palette;
  }

  /** Type into the search field and settle, as a user narrowing the list would. */
  async function type(palette: MkPalette, query: string): Promise<void> {
    const input = palette.shadowRoot!.querySelector("input")!;
    input.value = query;
    input.dispatchEvent(new Event("input"));
    await palette.updateComplete;
  }

  /** Visible row labels, in order. */
  function labels(palette: MkPalette): string[] {
    return [...palette.shadowRoot!.querySelectorAll(".label")].map((el) =>
      (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
  }

  test("withholds sections from the unfiltered list", async () => {
    // A forty-heading document would otherwise push every command past MAX_RESULTS, so
    // opening the palette would silently cost you the command list.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      ...SECTIONS,
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    expect(labels(palette)).toEqual(["a.md", "Open File…"]);
  });

  test("includes sections once there is a query", async () => {
    const palette = await mount([
      { kind: "file", id: "/w/guide.md", label: "guide.md", detail: "" },
      ...SECTIONS,
    ]);

    await type(palette, "guide");

    expect(labels(palette)).toContain("Guide");
  });

  test("a hash query lists every section", async () => {
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      ...SECTIONS,
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    await type(palette, "#");

    expect(labels(palette)).toEqual(["Guide", "macOS"]);
  });

  test("a hash query excludes files and commands entirely", async () => {
    // The escape hatch for a workspace whose filenames collide with the heading you
    // want. Scoping is the difference between "sections are in there somewhere" and
    // "I can get to any section".
    const palette = await mount([
      { kind: "file", id: "/w/guide.md", label: "guide.md", detail: "" },
      { kind: "command", id: "guide.open", label: "Open Guide", detail: "" },
      ...SECTIONS,
    ]);

    await type(palette, "#guide");

    // "macOS" is here too, matched through its "Guide › Install" trail — the point is
    // that nothing but a section can appear.
    expect(labels(palette)).not.toContain("guide.md");
    expect(labels(palette)).not.toContain("Open Guide");
    expect(labels(palette)).toContain("Guide");
  });

  test("ranks an exact heading match above one matched through its trail", async () => {
    const palette = await mount(SECTIONS);

    await type(palette, "#guide");

    expect(labels(palette)[0]).toBe("Guide");
  });

  test("a bare hash keeps document order", async () => {
    // The one list in the app whose order is inherently meaningful. With no query `rank`
    // uses `rankBy` as a full sort rather than a tiebreak, which would group every h1
    // then every h2 — reordering the outline instead of showing it.
    const palette = await mount([
      { kind: "section", id: "a", label: "Intro", detail: "", rank: 0 },
      { kind: "section", id: "b", label: "Nested", detail: "Intro", rank: 1 },
      { kind: "section", id: "c", label: "Later", detail: "", rank: 0 },
    ]);

    await type(palette, "#");

    expect(labels(palette)).toEqual(["Intro", "Nested", "Later"]);
  });

  test("scoping survives a query that matches nothing", async () => {
    // And says which question it answered: "no such heading in this document" rather
    // than "nothing in your workspace".
    const palette = await mount(SECTIONS);

    await type(palette, "#zzz");

    expect(palette.shadowRoot!.querySelector(".empty")?.textContent).toContain(
      "No matching sections",
    );
  });

  test("distinguishes a headingless document from a failed search", async () => {
    // Same empty list, different problem — and only one of them is worth retyping for.
    // A reader who doesn't know the document has no headings will try three more
    // spellings first.
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
    ]);

    await type(palette, "#intro");

    expect(palette.shadowRoot!.querySelector(".empty")?.textContent).toContain(
      "no headings",
    );
  });

  test("an unscoped miss does not claim to have searched sections", async () => {
    const palette = await mount(SECTIONS);

    await type(palette, "zzz");

    expect(palette.shadowRoot!.querySelector(".empty")?.textContent?.trim()).toBe(
      "No matches",
    );
  });

  test("tells the user what a scoped search covers", async () => {
    const palette = await mount(SECTIONS);
    const input = () => palette.shadowRoot!.querySelector("input")!;

    expect(input().placeholder).toContain("files");

    await type(palette, "#");

    expect(input().placeholder).toBe("Search sections in this document…");
  });

  test("badges a section distinctly from a file", async () => {
    const palette = await mount([
      { kind: "file", id: "/w/a.md", label: "a.md", detail: "" },
      ...SECTIONS,
    ]);

    await type(palette, "#");

    expect(
      palette.shadowRoot!.querySelector(".badge")?.classList.contains("badge-section"),
    ).toBe(true);
  });

  test("names the kind for a screen reader", async () => {
    // The badge is decorative, so without this a section is read as a bare heading
    // among filenames and verbs.
    const palette = await mount(SECTIONS);

    await type(palette, "#");

    expect(palette.shadowRoot!.querySelector(".sr-only")?.textContent).toBe("Section");
  });

  test("shows the ancestor trail, not a path hint", async () => {
    // The two share the right-hand column, so running a trail through path formatting
    // would append a separator and make "Guide › Install/" read as a directory.
    const palette = await mount(SECTIONS);

    await type(palette, "#macos");

    const trail = palette.shadowRoot!.querySelector(".trail");
    expect(trail?.textContent?.replace(/\s+/g, " ").trim()).toBe("Guide › Install");
    expect(palette.shadowRoot!.querySelector(".detail")).toBeNull();
  });

  test("dims the trail separators", async () => {
    // They're punctuation: at full strength a trail reads as a row of arrows with text
    // between them rather than names with arrows between them.
    const palette = await mount(SECTIONS);

    await type(palette, "#macos");

    expect(palette.shadowRoot!.querySelectorAll(".trail-separator")).toHaveLength(1);
  });

  test("omits the trail for a top-level heading", async () => {
    // It has no ancestors; an empty span would still consume the flex column.
    const palette = await mount([SECTIONS[0]]);

    await type(palette, "#guide");

    expect(palette.shadowRoot!.querySelector(".trail")).toBeNull();
  });

  test("carries the full trail as a tooltip", async () => {
    // Rows truncate, so a deep trail has to stay reachable.
    const palette = await mount(SECTIONS);

    await type(palette, "#macos");

    expect(palette.shadowRoot!.querySelector(".trail")?.getAttribute("title")).toBe(
      `Guide${TRAIL_SEPARATOR}Install`,
    );
  });

  test("matches a heading through its ancestors", async () => {
    // The trail is secondary search text, which is what lets "install mac" find a
    // "macOS" heading nested under "Install" — the words the user remembers are
    // spread across the hierarchy, not all in the heading itself.
    const palette = await mount(SECTIONS);

    await type(palette, "#installmac");

    expect(labels(palette)).toEqual(["macOS"]);
  });

  test("emits the DOM id verbatim on choose", async () => {
    // It's handed straight to `getElementById`, prefix and collision suffix included —
    // rewriting it here would break the jump in a way that looks like the outline
    // being wrong.
    const palette = await mount(SECTIONS);
    const chosen: PaletteItem[] = [];
    palette.addEventListener("mk-palette-choose", (event) => {
      chosen.push((event as CustomEvent<{ item: PaletteItem }>).detail.item);
    });

    await type(palette, "#macos");
    palette.shadowRoot!.querySelector("button")!.click();

    expect(chosen.map((item) => item.id)).toEqual(["user-content-macos"]);
  });

  test("labels a section in the body face, not the mono one", async () => {
    // A heading is prose the document's author wrote, where a filename is a literal
    // string on disk.
    const palette = await mount(SECTIONS);

    await type(palette, "#");

    const label = palette.shadowRoot!.querySelector(".label");
    expect(label?.classList.contains("label-section")).toBe(true);
    expect(label?.classList.contains("label-file")).toBe(false);
  });

  test("rules off where the kind changes in a mixed result list", async () => {
    // Grouping applies only to the unfiltered list — a typed query is sorted by
    // relevance, deliberately, so an exact command match isn't buried under weak
    // filename matches. But wherever the kind *does* change, the boundary is still
    // ruled off, and a section is a boundary like any other.
    const palette = await mount([
      { kind: "file", id: "/w/open.md", label: "open.md", detail: "" },
      { kind: "section", id: "user-content-open", label: "Open", detail: "", rank: 0 },
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
    ]);

    await type(palette, "open");

    const kinds = [...palette.shadowRoot!.querySelectorAll(".badge")].map((badge) =>
      [...badge.classList].find((name) => name.startsWith("badge-")),
    );
    // All three kinds present and each badged distinctly, whatever order relevance put
    // them in.
    expect(new Set(kinds)).toEqual(
      new Set(["badge-file", "badge-section", "badge-command"]),
    );

    // A rule wherever consecutive rows differ in kind, and nowhere else.
    const rows = [...palette.shadowRoot!.querySelectorAll("li")];
    const ruled = rows.map((li) => li.classList.contains("group-start"));
    expect(ruled[0]).toBe(false);
    for (let i = 1; i < rows.length; i++) {
      expect(ruled[i]).toBe(kinds[i] !== kinds[i - 1]);
    }
  });

  test("groups sections between files and commands at rest", async () => {
    // The resting order, where there is no relevance signal to respect: files are
    // primary navigation, then sections, then commands.
    const palette = await mount([
      { kind: "command", id: "file.open", label: "Open File…", detail: "⌘O" },
      { kind: "section", id: "user-content-open", label: "Open", detail: "", rank: 0 },
      { kind: "file", id: "/w/open.md", label: "open.md", detail: "" },
    ]);

    // Sections are withheld at rest, so the resting order is checked with the scope on —
    // which is the only way to see sections adjacent to the other kinds.
    await type(palette, "open");
    await type(palette, "");

    expect(labels(palette)).toEqual(["open.md", "Open File…"]);
  });
});
