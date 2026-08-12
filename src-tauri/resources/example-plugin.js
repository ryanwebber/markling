// An example markling plugin.
//
// This is a real, working plugin — it's seeded into your plugins folder on first
// launch and claims the `example-plugin` fence.
//
//   ```example-plugin
//   Hello from a plugin.
//   ```
//
// COPY THIS FILE rather than editing it. markling keeps `example.js` in step with
// the version it ships, so it is overwritten whenever the shipped copy changes —
// your edits here would be lost on upgrade. Any other filename in this folder is
// yours and is never touched.
//
// Plugins load at startup, so restart markling after adding or editing one.
//
// The default export must be an object with { id, claim, render }.

export default {
  // Must be unique. Registering the same id twice is ignored, and built-in
  // plugins are registered first — so a plugin can't take over a content type
  // the app already handles, like `mermaid`.
  id: "example-plugin",

  // What this plugin claims. Either `fences` (code blocks, matched by the
  // language after the backticks) or `delimiters` (inline patterns such as
  // $$...$$), or both.
  claim: {
    fences: ["example-plugin"],
  },

  // Called once per matched block. Return an Element.
  //
  // The app sanitizes what you return and mounts it inside a shadow root, so
  // your styles and element ids can't affect the surrounding document, and the
  // document's CSS can't reach into yours.
  //
  // May be async — this one isn't, but a plugin that loads a library should be.
  // Throwing is a supported outcome: the original source block is left visible,
  // so a broken block shows its text instead of vanishing.
  render(match, context) {
    const box = document.createElement("div");
    box.className = "note";

    const label = document.createElement("div");
    label.className = "label";
    // `context.path` is the document being rendered, and `match.display` is
    // "block" for a fenced block or "inline" for a delimiter match.
    label.textContent = `rendered by example-plugin (${match.display})`;

    const body = document.createElement("div");
    body.className = "body";
    // `match.source` is the text inside the fence, already decoded — so `-->`
    // arrives as `-->` rather than `--&gt;`.
    body.textContent = match.source;

    box.append(label, body);

    // `context.theme.tokens` holds *resolved* theme values — real colours like
    // "#3b6ea5", not `var(--mk-color-accent)` references — so a plugin can
    // compute its own palette. `context.theme.dark` is true for dark themes.
    box.style.borderColor = context.theme.tokens.accent;

    return box;
  },

  // Optional CSS, adopted into this plugin's shadow root and nowhere else.
  // Bare selectors are safe here for exactly that reason.
  styles: `
    .note {
      margin: 1.1em 0;
      padding: 0.75em 1em;
      border-left: 3px solid;
      border-radius: 4px;
      background: rgb(128 128 128 / 8%);
    }
    .label {
      margin-bottom: 0.4em;
      font-size: 0.75em;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      opacity: 0.6;
    }
    .body {
      white-space: pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.875em;
    }
  `,
};
