/**
 * Path-hint elision in the quick-open palette.
 *
 * @vitest-environment jsdom
 *
 * jsdom because importing the module defines a custom element. `elidePath` itself is
 * pure.
 */
import { describe, expect, test } from "vitest";

import { elidePath, pathHint, type MkPalette, type PaletteItem } from "./mk-palette.ts";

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
