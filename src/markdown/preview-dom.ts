/**
 * Scrubbing for preview content.
 *
 * A preview shows a document the user hasn't opened — they only pointed at a link. It is
 * a *picture* of that document, never a live participant in the page.
 *
 * The shadow root the card renders into already does most of this work, and it's worth
 * being precise about which parts, so this pass isn't mistaken for load-bearing security:
 *
 *   - **`id` is already scoped.** `document.getElementById` and `querySelector` do not
 *     cross a shadow boundary, so a preview's copy of `user-content-setup` cannot win
 *     the lookup that anchor scrolling performs. Stripping ids is belt-and-braces; it
 *     costs one pass and removes the question entirely.
 *   - **Pointer activation is already handled.** Events crossing a shadow boundary are
 *     retargeted to the host, so `event.target.closest("a")` in the document-level link
 *     interceptor sees the card, not the anchor.
 *
 * What the shadow root does *not* do is make the content unreachable by keyboard.
 * Shadow content participates in sequential focus navigation, and `pointer-events: none`
 * has no effect on focusability — so a preview's links can be tabbed to and activated
 * with Enter. That activation is the dangerous case: because the event is retargeted,
 * the interceptor's `closest("a")` returns null and it declines to call
 * `preventDefault()`, leaving the browser to perform a *native* navigation on the raw
 * href. Navigating the webview away from the app is unrecoverable — there's no back
 * button — so that path must not exist.
 *
 * The card marks the miniature `inert`, which is the declarative fix: inert content is
 * neither focusable nor clickable. Removing `href` here is the second layer, so the
 * unrecoverable case stays impossible even if the attribute is ever dropped or lands in
 * an engine that doesn't support it. Links keep their appearance either way, since
 * `.mk-article a` matches the element, not the attribute.
 *
 * Operates on a `DocumentFragment` rather than an HTML string: the markup has already
 * been parsed at this point, so a regex pass over it would be both slower and the
 * classic way to reintroduce a parsing mismatch.
 */

/** Attributes that turn a picture of a document into a navigable one. */
const INTERACTIVE_ATTRS = ["href", "target", "rel", "download", "ping", "name"];

/**
 * Strip identity and interactivity from already-sanitized preview markup.
 *
 * Mutates in place and returns nothing: the caller owns the fragment and is about to
 * insert it, so there's nothing to hand back.
 */
export function sterilizePreview(root: ParentNode): void {
  // Any element can carry an id, not just headings — `<a id>` and `<div id>` both
  // appear in hand-written HTML inside markdown.
  for (const element of root.querySelectorAll("[id]")) {
    element.removeAttribute("id");
  }

  for (const anchor of root.querySelectorAll("a")) {
    for (const attr of INTERACTIVE_ATTRS) anchor.removeAttribute(attr);
  }

  for (const image of root.querySelectorAll("img")) {
    // Decoding off the main thread: a preview appears under the pointer, so a large
    // image must not stall the frame that shows the card.
    image.setAttribute("decoding", "async");
  }
}
