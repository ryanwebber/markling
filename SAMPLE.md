# Markdown Sample

A short document exercising every kind of content markling might be asked to
render. Open it in the app to eyeball the renderer, the sanitizer, or
`styles/markdown.css` after a change — it's for looking at, not for automated
tests.

Jump to a section: [Tables](#tables) · [Code](#code-blocks) ·
[Diagrams](#mermaid-diagrams) · [Math](#latex) · [Edge cases](#edge-cases)

---

## Headings

# Heading 1
## Heading 2
### Heading 3
#### Heading 4
##### Heading 5
###### Heading 6

## Text styles

Plain body text, *italic*, **bold**, ***bold italic***, ~~struck through~~,
`inline code`, and a footnote-ish <sub>subscript</sub> / <sup>superscript</sup>
pair. Press <kbd>Cmd</kbd> + <kbd>F</kbd> to find, <kbd>Cmd</kbd> + <kbd>J</kbd>
to jump. Some <mark>highlighted text</mark> for good measure.

A line ending in two spaces  
forces a hard break without starting a new paragraph.

## Lists

- Unordered item
- Another item, this one long enough to wrap onto a second line so line height
  and hanging indentation are both visible
  - Nested one level
    - And two levels
- Back to the top level

1. Ordered item
2. Second item
3. Third item
   1. Nested ordinal
   2. Sibling

- [ ] An unchecked task
- [x] A completed task

Term-style list, written as a plain nested list since definition lists aren't
part of GFM:

- **Root** — a folder or single file you've opened
- **Document** — one markdown file, parsed and sanitized
- **Preview** — a scaled miniature shown on link hover

## Links

An [external link](https://tauri.app) opens in the browser. A
[relative document link](./README.md) navigates in place, and hovering it should
raise a preview card. A [link to a heading](#text-styles) scrolls without
navigating. A [reference-style link][repo] resolves from a definition at the
bottom of the file. An <https://example.com> autolink. Mail:
<hello@example.com>.

[repo]: https://github.com/tauri-apps/tauri "Tauri on GitHub"

## Images

A relative image, resolved against this file's directory and rewritten to
Tauri's asset protocol:

![The markling window](./design/screenshot.png)

An image with no alt text and a title: ![](./design/screenshot.png "Same screenshot")

A broken reference, which should degrade quietly rather than breaking layout:

![Missing](./does-not-exist.png)

## Block quotes

> A single-line quote.

> A longer quote spanning two paragraphs.
>
> The second paragraph, containing **bold text**, `code`, and a
> [link](https://example.com).
>
> > And a nested quote inside it.

## Code blocks

Indented, with no language:

```
$ markling ./notes
opening 1 root
```

TypeScript, which is what most of this repo is:

```ts
export const PREVIEW_SCALE = 0.55;

/** Convert a miniature's scroll offset into the real document's space. */
function realOffset(offset: number): number {
  return Math.round(offset / PREVIEW_SCALE);
}
```

Rust, for the service layer:

```rust
#[tauri::command]
fn read_document(path: String) -> Result<String, Error> {
    std::fs::read_to_string(&path).map_err(Error::from)
}
```

A long line, to check horizontal overflow behaviour rather than wrapping:

```sh
cargo tauri build --target universal-apple-darwin --config src-tauri/tauri.conf.json --verbose
```

## Tables

| Feature | Status | Notes |
| --- | --- | --- |
| Rendering | Done | Progressive, chunked |
| Hover previews | Done | Scaled miniature |
| Find in document | Done | `CSS.highlights` |
| Outline | Planned | Sidebar panel |

Alignment, and cells containing inline markup:

| Left | Center | Right |
| :--- | :----: | ----: |
| `code` | **bold** | 1 |
| [link](#tables) | *italic* | 22 |
| plain | ~~struck~~ | 333 |

## Mermaid diagrams

Rendered by the mermaid plugin, which loads on first use — a document with no diagrams
never pays for it.

```mermaid
graph TD
  A[Click a link] --> B{Inside a root?}
  B -->|Yes| C[Preview card]
  B -->|No| D[Prompt, then new window]
  C --> E[Click to open at position]
```

```mermaid
sequenceDiagram
  JS->>Rust: read_document(path)
  Rust-->>JS: text
  JS->>JS: parse + sanitize
```

A deliberately malformed diagram, which should show its source rather than vanishing:

```mermaid
graph TD
  A-->
```

## LaTeX

Not yet rendered — the plugin interface supports inline delimiters, but no LaTeX plugin is
registered yet.

Inline: the mass–energy relation $E = mc^2$ sits in a sentence.

## Plugins

The example plugin seeded into your plugins folder claims this fence. If plugin loading is
working, the block below renders as a bordered note; if not, it stays visible as source.

```example-plugin
Hello from a plugin.
This is the seeded example, rendering real content.
```

An unclaimed language, which must stay an ordinary code block:

```not-a-plugin
plain code
```

Block:

$$
\frac{\partial}{\partial t} \Psi = \frac{i\hbar}{2m} \nabla^2 \Psi
$$

$$
\sum_{i=1}^{n} i = \frac{n(n+1)}{2}
$$

## Inline HTML

A raw <em>emphasis</em> tag, an <a href="https://example.com">anchor</a>, and a
<code>code</code> element, all passed through the sanitizer.

<details>
<summary>A collapsed section</summary>

Content inside a `<details>` block, including a list:

- One
- Two

</details>

<blockquote>
  A quote written as raw HTML.
</blockquote>

These are stripped deliberately, and should leave no trace:

<style>body { background: red }</style>
<script>alert("xss")</script>
<a href="javascript:alert(1)">A javascript: link</a>
<img src="x" onerror="alert(1)">

## Edge cases

An empty block quote:

>

Adjacent horizontal rules:

---

***

___

Characters needing escapes: \*not italic\*, \_not emphasis\_, a literal
backtick `` ` ``, an ampersand &amp;, and angle brackets &lt;like this&gt;.

Unicode and emoji: café, naïve, 日本語, Ελληνικά, עברית, 🎉 🚀 ✅

A very long unbroken string, to check that it doesn't force the article wider
than its container:
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

The last element in the document, to check bottom spacing.
