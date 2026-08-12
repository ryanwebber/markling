/**
 * Preview scrubbing.
 *
 * @vitest-environment jsdom
 *
 * jsdom is enough here despite having no layout engine: this pass is pure DOM
 * traversal and attribute removal, with nothing to measure.
 */
import { describe, expect, test } from "vitest";

import { sterilizePreview } from "./preview-dom.ts";

/** Parse a fragment, scrub it, and hand back the result for inspection. */
function scrub(html: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html;
  sterilizePreview(template.content);
  return template.content;
}

describe("sterilizePreview", () => {
  test("removes heading ids", () => {
    // Belt-and-braces: the card's shadow root already scopes ids out of
    // `getElementById`, which is how anchor scrolling finds its target. Cheap enough
    // to do anyway so the collision can't come back if the content ever moves out.
    const out = scrub('<h2 id="user-content-setup">Setup</h2>');

    expect(out.querySelector("h2")?.hasAttribute("id")).toBe(false);
    expect(out.querySelector("h2")?.textContent).toBe("Setup");
  });

  test("removes ids from any element, not just headings", () => {
    const out = scrub('<div id="a"><p id="b">text</p><a id="c">link</a></div>');

    expect(out.querySelectorAll("[id]")).toHaveLength(0);
  });

  test("removes link targets but keeps the text", () => {
    // The case the shadow root does *not* cover. Shadow content is keyboard-reachable
    // and `pointer-events: none` doesn't change that, so a preview link could be tabbed
    // to and activated. Retargeting then hides it from the document-level interceptor,
    // which declines to preventDefault — leaving the browser to navigate the webview
    // away from the app natively, which is unrecoverable. No href, nowhere to go.
    const out = scrub('<p><a href="./other.md">Other</a></p>');

    const anchor = out.querySelector("a");
    expect(anchor?.hasAttribute("href")).toBe(false);
    expect(anchor?.textContent).toBe("Other");
  });

  test("leaves the anchor element in place so it still looks like a link", () => {
    // `.mk-article a` styles the element, not the attribute — so dropping `href`
    // costs nothing visually.
    const out = scrub('<p><a href="https://example.com">Docs</a></p>');

    expect(out.querySelector("a")).not.toBeNull();
  });

  test("strips the other navigational attributes too", () => {
    const out = scrub(
      '<a href="https://x.test" target="_blank" rel="noopener" download name="n" ping="/p">x</a>',
    );

    const anchor = out.querySelector("a");
    for (const attr of ["href", "target", "rel", "download", "name", "ping"]) {
      expect(anchor?.hasAttribute(attr)).toBe(false);
    }
  });

  test("keeps image sources, which are what a preview is mostly showing", () => {
    const out = scrub('<img src="asset://localhost/w/shot.png" alt="Shot">');

    const image = out.querySelector("img");
    expect(image?.getAttribute("src")).toBe("asset://localhost/w/shot.png");
    expect(image?.getAttribute("alt")).toBe("Shot");
  });

  test("marks images for async decoding", () => {
    // A preview appears under the pointer; decoding a large image on the main thread
    // would stall the frame that shows the card.
    const out = scrub('<img src="a.png"><img src="b.png">');

    for (const image of out.querySelectorAll("img")) {
      expect(image.getAttribute("decoding")).toBe("async");
    }
  });

  test("leaves structural content untouched", () => {
    // Tables, code, and quotes are the content most worth previewing; scrubbing must
    // not flatten them.
    const out = scrub(
      "<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>C</td></tr></tbody></table>" +
        '<pre><code class="language-ts">const x = 1;</code></pre>' +
        "<blockquote><p>quoted</p></blockquote>",
    );

    expect(out.querySelector("th")?.textContent).toBe("H");
    expect(out.querySelector("td")?.textContent).toBe("C");
    expect(out.querySelector("code")?.className).toBe("language-ts");
    expect(out.querySelector("blockquote p")?.textContent).toBe("quoted");
  });

  test("is safe on empty content", () => {
    expect(() => scrub("")).not.toThrow();
  });
});
