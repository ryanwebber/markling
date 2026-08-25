# markling

A minimal markdown viewer. Tauri + Lit.

![markling](./design/screenshot.png)

Jump to [Testing](#testing), [Custom CSS](#custom-css), or
[Architecture](#architecture) — those links exercise in-document anchors, and the
image above exercises local asset loading.

## Running

```sh
npm install
npm run tauri dev        # full app
npm run dev              # browser only, against a mock filesystem
```

`npm run dev` serves the UI with `bridge/mock.ts` standing in for Rust — useful
for iterating on components and CSS without a Rust rebuild.

## Testing

```sh
npm test                 # frontend (vitest, node environment)
npm run test:watch
npm run test:rust        # cargo test
npm run check            # tsc + both suites — run this before committing
```

Tests are colocated (`src/state/tree.test.ts`, `#[cfg(test)] mod tests`), matching
the Rust convention on both sides.

**There is no browser test environment, deliberately.** The frontend suite runs in
node because that's where the logic worth testing lives: `state/`, `bridge/`, and
`markdown/` are pure. Components are thin — they select a slice and render it — and
the parts of them a headless DOM *could* exercise (layout, hit-testing) are exactly
the parts it would get wrong. If a component grows logic worth testing, extract it
into `state/` rather than reaching for a browser.

`jsdom` appears as a dev dependency but is used as a *library* by one test file:
DOMPurify needs a `window`, and sanitization is too security-critical to leave
uncovered.

### Test doubles

Everything in `src/test/` is a constructor-injected fake — no module state, so
tests run in parallel without interference:

| Fake | Purpose |
|---|---|
| `createFakeIpc` | In-memory filesystem. Records `watch` calls, can `failNext`, can `mutate` a file to simulate an external edit. |
| `createFakeEvents` | Lets a test *cause* a native event at a chosen moment. |
| `createFakeRenderer` | Records render calls without pulling in a DOM. |
| `createHarness` | Assembles a wired session from the above. |

`bridge/mock.ts` (the dev-loop fake) is a thin wrapper over `createFakeIpc`, so the
browser dev loop and the test suite share one implementation of the Rust wire
invariants — pruning, ordering, markdown-only — rather than drifting apart.

Because `createSessionActions` takes every collaborator as a parameter, no
production code needs modifying to be testable. Keep it that way: reach for a
parameter before a module-level import.

## Architecture

Full design notes in `working/architecture.md`. The short version:

**JS owns all state. Rust is a stateless service layer.** The only mutable state
in Rust is a watcher handle, and it's a pure function of what JS last asked it to
watch. Every input — CLI args, Finder open, drag-drop, the file dialog — funnels
through `actions.openPaths()`, and `syncWatches()` re-derives the whole watch set
from state rather than patching it.

```
src/
  bridge/       the ONLY importers of @tauri-apps/api
  state/        store, Lit controller, session actions, selectors, commands
  markdown/     MarkdownRenderer interface + marked/DOMPurify impl
  theme/        layered stylesheet adoption
  components/   Lit components
  styles/       tokens, reset, article defaults
  test/         injectable fakes + harness
src-tauri/src/
  document.rs   read a file, or just its head (for previews)
  workspace.rs  FolderScanner trait + walkdir impl
  links.rs      resolve relative links; inside/outside a root
  watcher.rs    debounced watching, keyed by window label
  launch.rs     LaunchQueue + new-window creation
  settings.rs   settings.json (preferences only)
  stylesheet.rs custom.css + themes
```

### Things worth knowing before you change something

- **`bridge/` is a hard boundary.** No component, action, or store file imports
  `@tauri-apps/api` directly. That's what makes the mock dev loop and unit-testable
  actions possible.
- **`mk-content` renders into the light DOM**, and must stay a slotted child of
  `mk-app` rather than being templated into its shadow root. Both halves are
  required for `custom.css` to reach the article with plain selectors.
- **Components never call `store.update`.** They call actions or emit DOM events
  that `mk-app` translates.
- **`navigate()` is the only way to show a document.** Sidebar, links, and
  back/forward all funnel through it, so history and scroll behaviour can't
  diverge by entry point. Its `reason` decides whether history records the move.
- **Commands are declared once** in `state/app-commands.ts` and dispatched by
  shortcuts, the toolbar, and the context menu. Adding a verb means adding an
  entry, not wiring three surfaces.
- **Behaviour rules live in selectors**, one per function: `sidebarVisible`,
  `defaultDocumentFor`, `visibleRows`.
- **Selectors that allocate are memoized.** An unmemoized `visibleRows` returns a
  fresh array every notification, so every sidebar row re-renders — including when
  the change was unrelated document text.
- **Rows carry no `active` flag.** Selection is a separate scalar, so moving it
  re-renders two rows instead of all of them.
- **Rust state is keyed by window label** and events use `emit_to`, never `emit`.
  A global watcher or a broadcast would make two windows interfere.
- **Event payloads carry identity, not content.** Rust says *what* changed; JS
  decides whether it still cares and re-fetches.


## Custom CSS

`custom.css` in the app config dir (`~/Library/Application Support/ca.ryanwebber.markling/`
on macOS), created on first launch. Watched and hot-reloaded. It's adopted last,
so it always wins:

```css
h1 { font-family: "Iowan Old Style", serif; }
blockquote { border-left: 2px solid #444; }
```

Design tokens are `--mk-*` custom properties on `:root` — override
`--mk-content-width` or `--mk-font-body` to restyle broadly. `--mk-zoom` is one of them,
so a theme can ship a larger default reading size; the user's own ⌘+/⌘- choice still wins,
because it's applied as an inline property on `<html>`.

Themes are plain CSS files in `themes/` next to it, seeded with an example on
first use. A theme is applied *before* `custom.css`, so your own tweaks always
override the theme. Prefer overriding tokens in a theme rather than styling
elements directly — tokens compose, element rules fight with `custom.css`.

## Settings

`settings.json` in the same config dir, hand-editable. Every field defaults to `null`,
which means "use the built-in behaviour":

```json
{
  "theme": "default.css",
  "editorCommand": "code -w",
  "contentWidth": 45,
  "zoom": 110
}
```

- **`theme`** — filename in `themes/`. Null selects `default.css`.
- **`editorCommand`** — program used to open a document for editing (⌘E). Takes priority
  over `$EDITOR`; if neither is set, the file goes to the OS default handler, which for a
  `.md` file is often markling itself — so the edit button is hidden when no editor is
  named. Arguments are supported, and a path containing spaces can be double-quoted:
  `"\"/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl\" -w"`. Not run
  through a shell, so globs and pipes won't work — the document path is appended as the
  final argument.
- **`contentWidth`** — article width in `rem`, 24–90. Set by dragging the width handle;
  null uses the theme's own width.
- **`zoom`** — article zoom as a whole percentage, 50–300. Set from the View menu or
  ⌘+ / ⌘- / ⌘0, and it scales **only the article** — the titlebar and sidebar stay at
  native size, the way a browser's page zoom leaves its toolbar alone. Null means 100%
  *and* "no override", which is what lets a theme set its own `--mk-zoom`.

  Zoom and `contentWidth` are independent and compose: the width sets the measure in
  `rem`, and the zoom scales that measure along with the type, padding, and images. So
  zooming magnifies the page rather than reflowing it into a narrower column, which is
  what a font-size change would do.

## Local images

`![](./diagram.png)` works: the renderer resolves relative paths against the
document's directory and rewrites them through Tauri's asset protocol, which is how
the webview loads local files under a strict CSP.

Two settings make that possible and **must stay in step** — the Tauri build script
fails if only one is set:

1. `src-tauri/Cargo.toml` → `tauri = { features = ["protocol-asset"] }`
2. `src-tauri/tauri.conf.json` → `app.security.assetProtocol`

The scope is `$HOME/**` with credential directories denied (`.ssh`, `.aws`,
`.gnupg`, `.config`, `Library/Keychains`). Worth understanding the tradeoff: a
markdown file can reference any image under your home directory, and since files
arrive from Finder and drag-drop, that's untrusted input choosing what to load.
Narrow it further if you only ever view notes from one folder.

**Don't reach for `ADD_URI_SAFE_ATTR: ["src"]`** in the sanitizer to make an image
URL survive. It marks the attribute as needing no URL validation at all, which lets
`javascript:` through. The `asset:` scheme is allowed by widening
`ALLOWED_URI_REGEXP` instead, so every other URL stays checked; there's a test
asserting `javascript:` is still rejected.

## App icon

`design/icon/AppIcon.icon` is the source of truth — an [Icon Composer][ic] document.
Everything under `src-tauri/icons/` plus `src-tauri/Info.plist` is generated from it and
safe to delete. Edit the document, then:

```sh
npm run icons
```

macOS-only, because it drives two tools that ship inside Xcode: `actool` compiles the
document into `Assets.car` (the only form macOS 26+ reads to pick an appearance at
runtime), and `ictool` renders individual appearances to PNG for the legacy fallbacks.
That's why this isn't a `beforeBuildCommand` — a Linux or Windows build couldn't run it.
The outputs are committed so those builds still work.

`npm run tauri build` does **not** regenerate icons. If you change the document and
forget to run the script, the build silently ships the old icon.

Three settings make the appearance-aware icon work, and **must stay in step**:

1. `design/icon/AppIcon.icon` — the filename sets the asset name (`AppIcon`), which is
   what `CFBundleIconName` has to match. Renaming the document means regenerating.
2. `src-tauri/Info.plist` → `CFBundleIconName` — tells macOS to look in `Assets.car`.
   Tauri merges this over its own generated plist.
3. `src-tauri/tauri.conf.json` → `bundle.macOS.files` — copies `Assets.car` into
   `Contents/Resources/`, where macOS expects it.

Note that `Info.plist` deliberately carries *only* `CFBundleIconName`. `actool` also
emits `CFBundleIconFile: AppIcon`, but Tauri names the bundled fallback `icon.icns` and
sets that key itself — copying actool's value over would point pre-26 macOS at a file
the bundle doesn't contain.

Verified working: on macOS 26+ the Dock icon follows light/dark/tinted appearance from
`Assets.car`; older versions fall back to `icon.icns`.

### What gets generated

| Output | Consumer |
| --- | --- |
| `icons/Assets.car` | macOS 26+, all appearances |
| `icons/icon.icns` | macOS fallback pre-26, Finder/Get Info |
| `icons/icon.ico` | Windows |
| `icons/*.png` | Linux, Tauri window-icon APIs, Windows Store logos |
| `icons/variants/*.png` | Rendered appearances, for docs — not bundled |

Two details the script handles that are easy to get wrong by hand:

- **The macOS inset.** Apple insets app icons to 816pt on a 1024pt grid so the shadow
  and neighbouring Dock icons have room. `ictool` renders edge-to-edge regardless of
  `--platform`, so the script applies the inset itself — only to `.icns`, since Windows
  and Linux want full bleed.
- **Colour space.** `ictool` emits 16-bit Display P3. ICO has no colour management and
  Linux PNG consumers are inconsistent about honouring a P3 profile, so everything is
  converted to 8-bit sRGB.

[ic]: https://developer.apple.com/documentation/xcode/creating-your-app-icon-using-icon-composer

## Recommended IDE setup

[VS Code](https://code.visualstudio.com/) +
[Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) +
[rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
