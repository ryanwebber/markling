/**
 * The article-width drag handle.
 *
 * @vitest-environment jsdom
 *
 * Drags are driven with synthetic `PointerEvent`s, which is the only way to test
 * the interesting part — the conversion from pointer travel to a width in `rem`.
 */
import { beforeEach, describe, expect, test } from "vitest";

import { CONTENT_WIDTH_MAX, CONTENT_WIDTH_MIN } from "../bridge/types.ts";
import "./mk-width-handle.ts";

interface Handle extends HTMLElement {
  width: number | null;
  defaultWidth: number;
  scale: number;
  dragging: boolean;
  updateComplete: Promise<unknown>;
}

interface WidthChange {
  width: number | null;
  persist: boolean;
}

/** jsdom has no PointerEvent, and the handle reads `clientX` and `pointerId`. */
class FakePointerEvent extends MouseEvent {
  pointerId = 1;
  constructor(type: string, init: MouseEventInit = {}) {
    super(type, { bubbles: true, cancelable: true, ...init });
  }
}

/** 1rem, matching the root font size jsdom reports. */
const REM = 16;

async function setup(
  width: number | null = null,
  scale = 1,
): Promise<{ handle: Handle; hit: HTMLElement; changes: WidthChange[] }> {
  const handle = document.createElement("mk-width-handle") as Handle;
  handle.width = width;
  handle.defaultWidth = 44;
  handle.scale = scale;

  const changes: WidthChange[] = [];
  handle.addEventListener("mk-content-width", (event) => {
    changes.push((event as CustomEvent<WidthChange>).detail);
  });

  document.body.replaceChildren(handle);
  await handle.updateComplete;

  const hit = handle.shadowRoot?.querySelector<HTMLElement>(".hit");
  if (!hit) throw new Error("no hit area rendered");

  // jsdom doesn't implement pointer capture; the handle calls it unconditionally.
  hit.setPointerCapture = () => {};
  hit.releasePointerCapture = () => {};

  return { handle, hit, changes };
}

/** Press, move by `deltaPx`, release. */
function drag(hit: HTMLElement, deltaPx: number, options: { release?: boolean } = {}) {
  hit.dispatchEvent(new FakePointerEvent("pointerdown", { button: 0, clientX: 100 }));
  hit.dispatchEvent(
    new FakePointerEvent("pointermove", { clientX: 100 + deltaPx }),
  );
  if (options.release !== false) {
    hit.dispatchEvent(new FakePointerEvent("pointerup", { clientX: 100 + deltaPx }));
  }
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe("dragging", () => {
  test("widens by twice the pointer travel", async () => {
    // The article is centred, so its box grows on both sides at once. Applying the
    // raw delta would feel like the handle sliding out from under the pointer.
    const { hit, changes } = await setup(44);

    drag(hit, 2 * REM);

    expect(changes[0].width).toBe(44 + 4);
  });

  test("narrows when dragged inward", async () => {
    const { hit, changes } = await setup(44);

    drag(hit, -2 * REM);

    expect(changes[0].width).toBe(44 - 4);
  });

  test("accounts for zoom when converting pointer travel to rem", async () => {
    // A `rem` of measure occupies `zoom × root font size` screen pixels, so at 200% the
    // same pointer travel is half as many rem. Ignoring the scale makes the article's
    // edge move twice as far as the cursor — the grip slides out from under the pointer,
    // which is exactly the 1:1 tracking this component exists to preserve.
    const { hit, changes } = await setup(44, 2);

    drag(hit, 2 * REM);

    // Half the unzoomed result (+4), because each screen pixel now buys half a rem.
    expect(changes[0].width).toBe(44 + 2);
  });

  test("zooming out makes the same travel worth more rem", async () => {
    const { hit, changes } = await setup(44, 0.5);

    drag(hit, 2 * REM);

    expect(changes[0].width).toBe(44 + 8);
  });

  test("a nonsensical scale falls back to 1:1 rather than collapsing the article", async () => {
    // A zero or negative scale would divide by zero and send the width to a clamp on the
    // first pointer move. Unreachable through the UI, but the property is public.
    const { hit, changes } = await setup(44, 0);

    drag(hit, 2 * REM);

    expect(changes[0].width).toBe(44 + 4);
  });

  test("starts from the default width when none is set", async () => {
    // Until the user has ever dragged, there is no width in state — the drag has to
    // continue from what's on screen rather than from 0.
    const { hit, changes } = await setup(null);

    drag(hit, REM);

    expect(changes[0].width).toBe(46);
  });

  test("does not persist mid-drag", async () => {
    // A settings write per pointer-move would hammer the disk for values the user
    // is passing through rather than choosing.
    const { hit, changes } = await setup(44);

    drag(hit, REM, { release: false });

    expect(changes).toHaveLength(1);
    expect(changes[0].persist).toBe(false);
  });

  test("persists once on release", async () => {
    // Without this the width is applied and never written — lost on next launch.
    const { hit, changes } = await setup(44);

    drag(hit, REM);

    expect(changes.at(-1)).toEqual({ width: 46, persist: true });
    expect(changes.filter((c) => c.persist)).toHaveLength(1);
  });

  test("clamps at the maximum", async () => {
    // Past this, line length passes the point where the eye loses its place
    // returning to the left margin.
    const { hit, changes } = await setup(44);

    drag(hit, 200 * REM);

    expect(changes[0].width).toBe(CONTENT_WIDTH_MAX);
  });

  test("clamps at the minimum", async () => {
    // Below this, code blocks and tables overflow on every document.
    const { hit, changes } = await setup(44);

    drag(hit, -200 * REM);

    expect(changes[0].width).toBe(CONTENT_WIDTH_MIN);
  });

  test("emits whole numbers", async () => {
    // So the persisted value and the readout agree, and a drag doesn't emit dozens
    // of distinct sub-pixel widths.
    const { hit, changes } = await setup(44);

    drag(hit, 7);

    expect(Number.isInteger(changes[0].width)).toBe(true);
  });

  test("reflects a dragging attribute for styling", async () => {
    const { handle, hit } = await setup(44);

    hit.dispatchEvent(new FakePointerEvent("pointerdown", { button: 0, clientX: 100 }));
    // Awaited because Lit reflects properties to attributes on its update cycle
    // rather than synchronously on assignment.
    await handle.updateComplete;
    expect(handle.hasAttribute("dragging")).toBe(true);

    hit.dispatchEvent(new FakePointerEvent("pointerup", { clientX: 100 }));
    await handle.updateComplete;
    expect(handle.hasAttribute("dragging")).toBe(false);
  });

  test("shows a readout only while dragging", async () => {
    // The handle otherwise gives no indication of what it's setting; the article's
    // own reflow is too subtle to read as a number.
    const { handle, hit } = await setup(44);
    expect(handle.shadowRoot?.querySelector(".readout")).toBeNull();

    hit.dispatchEvent(new FakePointerEvent("pointerdown", { button: 0, clientX: 100 }));
    await handle.updateComplete;

    expect(handle.shadowRoot?.querySelector(".readout")?.textContent).toContain("44rem");
  });

  test("ignores a non-primary button", async () => {
    // A right-click drag would otherwise resize while the context menu is up.
    const { handle, hit, changes } = await setup(44);

    hit.dispatchEvent(new FakePointerEvent("pointerdown", { button: 2, clientX: 100 }));
    hit.dispatchEvent(new FakePointerEvent("pointermove", { clientX: 300 }));

    expect(changes).toHaveLength(0);
    expect(handle.dragging).toBe(false);
  });

  test("ignores movement before a press", async () => {
    // pointermove fires on plain hover; without the guard the article would resize
    // as the cursor passed the gutter.
    const { hit, changes } = await setup(44);

    hit.dispatchEvent(new FakePointerEvent("pointermove", { clientX: 400 }));

    expect(changes).toHaveLength(0);
  });

  test("commits rather than reverting when the gesture is cancelled", async () => {
    // A system gesture must not leave the handle stuck dragging — and the user has
    // already seen the width they dragged to, so snapping back is the surprise.
    const { handle, hit, changes } = await setup(44);

    hit.dispatchEvent(new FakePointerEvent("pointerdown", { button: 0, clientX: 100 }));
    hit.dispatchEvent(new FakePointerEvent("pointermove", { clientX: 100 + REM }));
    hit.dispatchEvent(new FakePointerEvent("pointercancel", { clientX: 100 + REM }));

    expect(handle.dragging).toBe(false);
    expect(changes.at(-1)).toEqual({ width: 46, persist: true });
  });

  test("a second drag starts from the updated width", async () => {
    // The component holds no width of its own, so this is really asserting that it
    // re-reads the property rather than accumulating internally.
    const { handle, hit, changes } = await setup(44);

    drag(hit, REM);
    handle.width = 46;
    await handle.updateComplete;
    drag(hit, REM);

    expect(changes.at(-1)?.width).toBe(48);
  });
});

describe("resetting", () => {
  test("double-click clears the override", async () => {
    // Null rather than the default number, so a theme's width takes effect again.
    const { hit, changes } = await setup(70);

    hit.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));

    expect(changes.at(-1)).toEqual({ width: null, persist: true });
  });
});

describe("keyboard", () => {
  function press(hit: HTMLElement, key: string, shiftKey = false): void {
    hit.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
  }

  test("arrow keys nudge the width", async () => {
    // A resize affordance reachable only by pointer is one a keyboard user simply
    // doesn't have.
    const { hit, changes } = await setup(44);

    press(hit, "ArrowRight");
    expect(changes.at(-1)).toEqual({ width: 46, persist: true });

    press(hit, "ArrowLeft");
    expect(changes.at(-1)).toEqual({ width: 42, persist: true });
  });

  test("shift takes a coarser step", async () => {
    const { hit, changes } = await setup(44);

    press(hit, "ArrowRight", true);

    expect(changes.at(-1)?.width).toBe(52);
  });

  test("nudging clamps like dragging does", async () => {
    const { hit, changes } = await setup(CONTENT_WIDTH_MAX);

    press(hit, "ArrowRight");

    expect(changes.at(-1)?.width).toBe(CONTENT_WIDTH_MAX);
  });

  test("escape resets", async () => {
    const { hit, changes } = await setup(70);

    press(hit, "Escape");

    expect(changes.at(-1)).toEqual({ width: null, persist: true });
  });

  test("leaves other keys alone", async () => {
    // The handle is in the tab order, so it receives keys meant for the app —
    // swallowing them would break shortcuts while it happens to be focused.
    const { hit, changes } = await setup(44);

    press(hit, "j");

    expect(changes).toHaveLength(0);
  });
});

describe("accessibility", () => {
  test("exposes its range as a separator", async () => {
    const { handle } = await setup(52);
    const hit = handle.shadowRoot?.querySelector(".hit");

    expect(hit?.getAttribute("role")).toBe("separator");
    expect(hit?.getAttribute("aria-valuenow")).toBe("52");
    expect(hit?.getAttribute("aria-valuemin")).toBe(String(CONTENT_WIDTH_MIN));
    expect(hit?.getAttribute("aria-valuemax")).toBe(String(CONTENT_WIDTH_MAX));
  });

  test("is focusable", async () => {
    const { handle } = await setup();

    expect(handle.shadowRoot?.querySelector(".hit")?.getAttribute("tabindex")).toBe("0");
  });

  test("reports the default width when none is set", async () => {
    // Rather than an empty or zero valuenow, which would be read out as such.
    const { handle } = await setup(null);

    expect(handle.shadowRoot?.querySelector(".hit")?.getAttribute("aria-valuenow")).toBe(
      "44",
    );
  });
});
