# perf

Performance scenarios for lightpanda, compared between binaries by
instruction count instead of wall time.

## Against a browser you started

```
# browser repo, terminal 1
zig build -Doptimize=fast run -- serve --port 9222

# demo repo, terminal 2
cd perf
go run . -connect 127.0.0.1:9222 -out main.json

# switch branch, rebuild, restart the browser, then
go run . -connect 127.0.0.1:9222 -out mybranch.json
go run . -compare main.json,mybranch.json
```

The harness finds the process listening on the port and attaches
`perf stat -p` to it for the duration of each scenario. What a scenario loads
(iframes, workers, stylesheets, images) is set over CDP with
`LP.configureLoading`, so no extra serve flags are needed. `style-anim` is
skipped: `--experimental-features animation` has no CDP switch.

A debug build works, but its numbers only compare with another debug build,
and safety checks can hide or exaggerate a change. Use `-Doptimize=fast` for
anything you'd report. RSS is less meaningful in this mode: the process keeps
the memory of earlier scenarios, and the peak only resets to the current RSS.

## Two binaries, A/B (what CI does)

```
cd perf
go run . -bin main=/path/to/main/lightpanda,pr=/path/to/pr/lightpanda [-rounds 3] [-scenarios style,layout] [-out results.json] [-v]
```

`-args name=ARGS` adds `serve` arguments to the `-bin` with that name
(repeatable; quotes group a value with spaces). The same binary under two
names compares flags:

```
go run . -bin on=./lightpanda,off=./lightpanda -args 'off=--v8-initial-heap-mb 0'
```

The first binary is the baseline. Rounds run the binaries interleaved. For
each run, the harness starts `perf stat -e instructions:u,task-clock --
lightpanda serve`, drives one scenario with `driver.js` (puppeteer), reads
the peak RSS, then kills the browser. `work Mins` is the median instruction
count minus the `idle` scenario, which is process startup plus the CDP
connection (only the connection with `-connect`).

Exit status 1 when, against the baseline:
- a scenario's instructions grow more than `-max-ins-pct` (default 3%),
- the network scenario's wall time grows more than `-max-wall-pct` (default 15%),
- the number of requests the browser made changes.

Needs `perf` with user-space counters (`kernel.perf_event_paranoid` ≤ 2) and
`npm install` at the repo root.

## Scenarios

Pages live in `public/perf/<name>/`. Each exposes `window.__perf`, a promise
that resolves with counters once the page's work is done, so the driver waits
with a single Runtime.evaluate and no polling.

Every page that loads `common.js` (all but `network` and `frames`) gets a
base theme first in `<head>`: Bootstrap's reboot, a token layer through
`var()` and a few utilities (box-sizing, a 62.5% root with the body set by
the `font` shorthand, rem/em/vw sizes, line-height). A scenario still adds
the rules its feature needs, but none of them runs on a page without the
declarations every real site has. A cascade group that skips its work when no
rule declares its properties would otherwise look free in every scenario but
its own. Added 2026-12-15: history before that date isn't comparable.

| scenario | what | gate |
|---|---|---|
| idle | connect, open and close a page | baseline only |
| campfire | the old `puppeteer/cdp.js` flow | instructions |
| network | scripts (sync, defer, async, module, inserted), stylesheets around a blocking script, images, fetch + XHR; every subresource delayed 40ms (`?delay=40`, built-in server) | wall time |
| frames | src, nested, srcdoc and document.write iframes, a worker, postMessage round trips | instructions |
| style | class toggles, inline styles, insertRule, replaceSync, `<style>` churn, custom properties, each followed by a read; `?only=<step>` runs one step | instructions |
| style-anim | same page with `--experimental-features animation` | instructions |
| layout | geometry reads mixed with mutations, IntersectionObserver while scrolling; two web components (a shadow root each) on the page | instructions |
| gbcr | getBoundingClientRect over every element of one wide parent (4000 cards): cold pass, warm pass, append + measure, 2000 inline siblings, IntersectionObserver on every card (#4576) | instructions |
| observed | steady-state IntersectionObserver cost: 975 cards under two observers (a rootMargin lazy loader and a 0/0.5/1 impression tracker), then a 200-frame rAF slideshow and a 100-tick 10ms clock that keep changing the DOM after the page settles | instructions |
| grid | getBoundingClientRect over grids that wrap: 3000 cards (each a single-column grid) in a 4-column grid, a 12-column grid of spanning items, an auto-fill grid; cold and warm passes, early rows growing, append + measure, reverse pass | instructions |
| floats | getBoundingClientRect (top and left) over floats: 3000 cards floated left four to a row in a container that holds them, a 400-paragraph article with an image floated right every tenth paragraph and a `clear: both` every fiftieth, a floated sidebar beside 1000 rows; cold and warm passes, early cards growing, append + measure, reverse pass | instructions |
| flex | growing flex items with a zero basis (`flex: 1`, Bootstrap `.col` = `flex: 1 0 0%`): a 2000-row inbox ([icon][subject flex:1][date]), 300 column rows, a 200-item `flex: 1` strip where every tenth item's content is wider than its share, nested `flex: 1` app panes; cold and warm passes, the strip resized 20 times with every item read, a column added to and removed from 100 rows | instructions |
| wrap | rows that wrap (`flex-wrap: wrap`): a 600-card product grid whose cards stretch to their line, 150 Bootstrap `.row`s of col-12/col-6/col-4, a 300-chip tag cloud; cold and warm passes, 5 pages of 40 cards appended and measured, the grid resized 5 times with every card read, an IntersectionObserver on every card | instructions |
| heights | heights that come from around a box: an app shell `height: 100%` of the viewport, flex columns whose growing items fill them (a sidebar's scrolling nav list, the pane), card rows whose thumbnail stretches with a `height: 100%` placeholder, 12 levels of nested auto-height flex; cold and warm passes, 150 accordion opens in cards, 100 heights written on cards (flex rows), the sidebar header resized 50 times, the shell's header grown 5 times, each followed by reads | instructions |
| lines | `<br>` where sites put it: 400 forum comments (paragraphs as text between `<br><br>`, links, emphasis and a signature between breaks), 300 product titles broken over two lines in a wrapping flex grid, 150 table rows with breaks in their cells, 90 addresses floated three to a row closed by `<br style="clear: both">`, a 400-line poem; cold and warm passes (top, left, height), 10 pages of 20 comments appended and the last read, 100 comment edits, 60 "show more" expansions, 80 breaks removed, each followed by reads; `?only=<step>` runs one step | instructions |
| fonts | font sizes from style sheets, as sites ship them: a 62.5% root, the body set with the `font` shorthand, a rem type scale, fluid `calc(rem + vw)` headlines, em-relative `small`/`code`/badges, 600 product cards with title/meta/body/price/button sizes and size utilities, 300 component classes that each set a size (a third used), next to addStylesheet's rules; cold and warm passes (top, height), 10 body class toggles that resize all text, 100 featured-card toggles, 10 pages of 20 cards appended, 10 inserted font-size rules, `getComputedStyle().fontSize` on every fourth element; `?only=<step>` runs one step | instructions |
| positioned | boxes sized by their insets (top + bottom, height auto): a stretched-link cover in each of 1500 `position:relative` cards read cold, warm and while the cards grow; a fixed `inset:0` modal with a pinned panel, hit tested open, scrolled and toggled (#4263); `covered` = hits that land in the modal | instructions |
| computed | getComputedStyle with `--experimental-features computedstyle`: 40 panels 16 levels deep under a theme stylesheet (typography inherited from the top, component and utility rules declaring visual properties) next to addStylesheet's rules; `color` on every element, a 12-property snapshot of every leaf, the `background` shorthand's color, image and position on every leaf, nine box properties (padding, margin, insets, min/max widths, vertical-align, text-indent, border width) of every leaf under component and spacing-utility rules, reads interleaved with inline writes, with data-* writes no selector reads, and with class and `data-theme` toggles that change matches; `?only=<step>` runs one step | instructions |
| shrink | shrink-to-fit boxes whose text is wider than their space, so it wraps there: 600 tab buttons in column flex items (sanity.io), 600 chips in a sidebar, 200 absolute dropdown menus, 300 floated figures with captions, 400 inline links around block teasers (nrk.no), long links in 300 paragraphs, 150 table rows; cold and warm passes (width, top), the sidebar resized 10 times with every third chip read, 100 button descriptions edited, 300 centre hit tests after `scrollIntoView`, 10 pages of tab groups and teasers appended; `probe` = centre hits landing in their own element; `?only=<step>` runs one step | instructions |
| generated | `::before` and `::after` boxes next to an icon font's 600 `content` rules: 400 cards with ratio spacers, title rules and clearfixes in block flows, spacers in flex rows and columns, overlays and icons; cold and warm passes (top, height), 400 widths the ratio spacers follow, 100 titles and icons toggled, 40 `content` rules inserted with a read after each, 40 cards appended; `probe` = boxes where Chrome has them (1120 there); `?only=<step>` runs one step | instructions |
| scroll | scroll containers as apps use them (#4171): a 300-message chat pane in a flex shell stuck to the bottom as 200 messages arrive (each with an absolute timestamp), 200 sidebar links scrolled into view (`block: nearest`) and hit tested at their centre, a virtualized list of 30 absolute rows recycled over 300 scroll steps, a carousel scrolled 150 slides by `scrollBy`, a panel that loads 20 posts when scrolled to its end, 40 times; `probe` = where each lands; `?only=<step>` runs one step | instructions |
| vars | layout through custom properties, Tailwind v4 style: every spacing utility a `calc(var(--spacing) * N)` next to a theme of 200 colour variables, a variable defined from another, fallbacks, one set per section by a style attribute, one redefined by a class; reads after writes that should drop nothing (a colour variable, the same value, an appended colour-only rule) and writes that must (the root's `--spacing`, a section's, a class toggle); `probe` = what the variables resolve to | instructions |
| hittest | elementFromPoint / elementsFromPoint, then 40 clicks and 20 hovers through CDP Input events, on a page whose rules read `:focus` and `:focus-within` | instructions |
| dom | innerHTML, cloneNode, selectors, MutationObserver, TreeWalker, serialization | instructions |
| render | framework commits: components built off-DOM (detached attribute writes, innerHTML), batched inserts/removals/moves/text/class updates into live lists, form controls, keyed `:has`, then one measure phase; two web components (a shadow root each) on the page | instructions |
| shadow | web components, styles inside shadow roots: 300 cards each with its own `<style>` (`:host`, `:host(.x)`, `::slotted`), badges sharing one adopted sheet, 20 icons with a `<link>` to one stylesheet, next to a document stylesheet; `:host(.open)` toggles, class changes inside the trees, computed reads of shadow content and hosts, cards removed and added (each bringing a `<style>`), no layout reads (a change in a shadow tree relayouts everything); `probe` = shadow badges hidden, 0 while shadow rules don't apply; `?only=<step>` runs one step | instructions |
| cdp | DOM.getDocument, AX tree, LP.getMarkdown / getSemanticTree / getInteractiveElements, page.content() | instructions |
| converge | loops sites run until a layout condition holds, to completion: a ticker doubling until it overflows, an aspect-ratio placeholder waited on until it has a size, lazy loading while scrolling two screens, text shrunk until it fits, infinite scroll until three screens tall; the result holds each loop's iterations and whether it converged | none (advisory: a more realistic layout should lower it) |

## Noise

Same binary against itself, 5 rounds (2026-11-11, laptop): instructions
within 0.18% on every scenario, wall time up to 14%. Network wall time
within 0.1%, since latency dominates it. `-connect` vs `-bin` on the same
binary: work within 0.25% on every scenario (worker threads started after
perf attaches are counted).
