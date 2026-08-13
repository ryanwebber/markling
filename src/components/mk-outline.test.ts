/**
 * The outline panel.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, test } from "vitest";

import type { OutlineEntry } from "../state/outline.ts";
import type { MkOutline } from "./mk-outline.ts";
import "./mk-outline.ts";

/** An entry, with `depth` defaulting to `level - 1` as a flat document would give. */
function entry(
  text: string,
  level: number,
  depth = level - 1,
): OutlineEntry {
  return { id: `user-content-${text.toLowerCase().replace(/\s+/g, "-")}`, text, level, depth };
}

const SAMPLE: OutlineEntry[] = [
  entry("Top", 1),
  entry("Sub A", 2),
  entry("Deep", 3),
  entry("Sub B", 2),
];

async function mount(entries: OutlineEntry[] = SAMPLE): Promise<MkOutline> {
  const element = document.createElement("mk-outline");
  element.entries = entries;
  document.body.replaceChildren(element);
  await element.updateComplete;
  return element;
}

function rows(element: MkOutline): HTMLElement[] {
  return [...element.shadowRoot!.querySelectorAll<HTMLElement>("button")];
}

/** How many level markers each row draws, in order. */
function markerCounts(element: MkOutline): number[] {
  return rows(element).map((row) => row.querySelectorAll(".marker").length);
}

/** Chosen ids, in order. */
function watchChoices(element: MkOutline): string[] {
  const chosen: string[] = [];
  element.addEventListener("mk-outline-choose", (event) => {
    chosen.push((event as CustomEvent<{ id: string }>).detail.id);
  });
  return chosen;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("rendering", () => {
  test("shows one row per heading, in document order", async () => {
    const element = await mount();

    expect(rows(element).map((r) => r.textContent?.trim())).toEqual([
      "Top",
      "Sub A",
      "Deep",
      "Sub B",
    ]);
  });

  test("draws one level marker per heading level", async () => {
    // The markers *are* the indentation — they stand in for the hash characters that
    // produced the heading, so the count is the level itself and needs no arithmetic.
    // A top-level heading gets one square, not none.
    const element = await mount();

    expect(markerCounts(element)).toEqual([1, 2, 3, 2]);
  });

  test("draws every marker identically", async () => {
    // Uniform weight, so a row reads as a count rather than as a hierarchy of emphases
    // competing with the heading text beside it.
    const element = await mount();
    const classes = [...rows(element)[2].querySelectorAll(".marker")].map(
      (m) => m.className,
    );

    expect(new Set(classes).size).toBe(1);
  });

  test("a top-level heading gets a single marker", async () => {
    // One, not zero: the count is the level, which is only true if it starts at one.
    const element = await mount([entry("Top", 1, 0)]);

    expect(markerCounts(element)).toEqual([1]);
  });

  test("caps the marker trail for a pathologically deep document", async () => {
    // Six levels would spend the panel's width on squares and squeeze out the label.
    const element = await mount([entry("A", 1, 0), entry("F", 6, 5)]);

    expect(markerCounts(element)).toEqual([1, 5]);
  });

  test("hides the markers from assistive tech", async () => {
    // The level is already in each row's aria-label, so announcing three squares would
    // be noise.
    const element = await mount();

    expect(
      rows(element)[2].querySelector(".markers")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  test("names the panel and counts the headings", async () => {
    // An unlabelled list of text could be files, commands, or themes. The count also
    // sets expectations: a large number says to expect scrolling before you start.
    const element = await mount();
    const header = element.shadowRoot?.querySelector(".header");

    expect(header?.textContent).toContain("Sections");
    expect(header?.textContent).toContain("4 headings");
  });

  test("singularizes a one-heading count", async () => {
    // "1 headings" is the kind of detail that makes an app feel unfinished.
    const element = await mount([entry("Only", 1, 0)]);

    expect(element.shadowRoot?.querySelector(".header")?.textContent).toContain(
      "1 heading",
    );
  });

  test("weights top-level headings and mutes nested ones", async () => {
    // A scanning reader should find the document's skeleton first.
    const element = await mount();
    const [top, sub] = rows(element);

    expect(top.classList.contains("depth-0")).toBe(true);
    expect(sub.classList.contains("nested")).toBe(true);
  });

  test("carries the full text as a tooltip", async () => {
    // Rows truncate, so the whole heading has to remain reachable.
    const element = await mount([entry("A very long heading indeed", 2, 0)]);

    expect(rows(element)[0].getAttribute("title")).toBe("A very long heading indeed");
  });

  test("names the level for a screen reader", async () => {
    // Indentation is visual only; without this, nesting is invisible to a screen
    // reader — and it's the one cue the cap can take away.
    const element = await mount();

    expect(rows(element)[2].getAttribute("aria-label")).toBe("Heading level 3: Deep");
  });

  test("says so when there are no headings", async () => {
    // Not reachable through the UI (the button is disabled), but an empty panel with no
    // explanation would read as a failure.
    const element = await mount([]);

    expect(element.shadowRoot?.querySelector(".empty")?.textContent).toContain(
      "No headings",
    );
  });

  test("omits the header when there is nothing to count", async () => {
    // "Sections / 0 headings" above "No headings" states the same thing twice.
    const element = await mount([]);

    expect(element.shadowRoot?.querySelector(".header")).toBeNull();
  });

  test("exposes itself as a menu", async () => {
    const element = await mount();

    expect(element.shadowRoot?.querySelector("ul")?.getAttribute("role")).toBe("menu");
    expect(rows(element)[0].getAttribute("role")).toBe("menuitem");
  });
});

describe("choosing", () => {
  test("emits the heading id on click", async () => {
    const element = await mount();
    const chosen = watchChoices(element);

    rows(element)[2].click();

    expect(chosen).toEqual(["user-content-deep"]);
  });

  test("emits the id verbatim, prefix and all", async () => {
    // The id is what `getElementById` will be given; rewriting it here would break the
    // jump in a way that looks like the outline being wrong.
    const element = await mount([{ id: "user-content-notes-1", text: "Notes", level: 2, depth: 0 }]);
    const chosen = watchChoices(element);

    rows(element)[0].click();

    expect(chosen).toEqual(["user-content-notes-1"]);
  });
});

describe("keyboard", () => {
  function press(target: HTMLElement, key: string): void {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }

  /**
   * Wait for the render *and* the focus that follows it.
   *
   * `#moveTo` focuses in a callback on `updateComplete`, because setting the cursor
   * re-renders the rows — so a single await sees the new markup but not yet the new
   * focus.
   */
  async function settled(element: MkOutline): Promise<void> {
    await element.updateComplete;
    await Promise.resolve();
  }

  /** The focused row's text, or undefined. */
  function focused(element: MkOutline): string | undefined {
    return element.shadowRoot?.activeElement?.textContent?.trim();
  }

  test("arrow keys move through the rows", async () => {
    const element = await mount();
    const list = rows(element);

    press(list[0], "ArrowDown");
    await settled(element);

    expect(element.shadowRoot?.querySelectorAll('li[aria-selected="true"]')).toHaveLength(1);
  });

  test("moves focus with the cursor", async () => {
    // Otherwise arrows move a highlight while focus stays behind, and the next
    // keystroke is delivered somewhere the user isn't looking.
    const element = await mount();

    press(rows(element)[0], "ArrowDown");
    await settled(element);

    expect(focused(element)).toBe("Sub A");
  });

  test("the first ArrowDown moves off the first row", async () => {
    // The cursor starts at -1 but the *focused* row is already the first one, so
    // treating -1 as "before row 0" made the first press a no-op — two presses to move
    // one row. This is that off-by-one, pinned.
    const element = await mount();

    press(rows(element)[0], "ArrowDown");
    await settled(element);

    expect(focused(element)).not.toBe("Top");
  });

  test("stops at the last row rather than wrapping", async () => {
    const element = await mount();

    for (let i = 0; i < 10; i++) {
      press(element.shadowRoot?.activeElement as HTMLElement ?? rows(element)[0], "ArrowDown");
      await settled(element);
    }

    expect(focused(element)).toBe("Sub B");
  });

  test("stops at the first row going up", async () => {
    const element = await mount();

    press(rows(element)[0], "ArrowUp");
    await settled(element);

    expect(focused(element)).toBe("Top");
  });

  test("Home and End jump to the ends", async () => {
    const element = await mount();

    press(rows(element)[0], "End");
    await settled(element);
    expect(focused(element)).toBe("Sub B");

    press(element.shadowRoot?.activeElement as HTMLElement, "Home");
    await settled(element);
    expect(focused(element)).toBe("Top");
  });

  test("Enter chooses the cursor row", async () => {
    const element = await mount();
    const chosen = watchChoices(element);

    press(rows(element)[0], "ArrowDown");
    await settled(element);
    press(element.shadowRoot?.activeElement as HTMLElement, "Enter");

    expect(chosen).toEqual(["user-content-sub-a"]);
  });

  test("Enter with no cursor chooses the first row", async () => {
    // The cursor starts at -1: this is a jump list, not a search, so nothing is
    // preselected — but Enter should still do the obvious thing.
    const element = await mount();
    const chosen = watchChoices(element);

    press(rows(element)[0], "Enter");

    expect(chosen).toEqual(["user-content-top"]);
  });

  test("leaves other keys alone", async () => {
    // The panel is focused, so it receives keys meant for the app. Escape in
    // particular is the shell's, which owns dismissal for both panels.
    const element = await mount();
    const chosen = watchChoices(element);

    press(rows(element)[0], "Escape");
    press(rows(element)[0], "j");

    expect(chosen).toEqual([]);
  });
});
