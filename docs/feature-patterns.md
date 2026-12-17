# Feature Patterns

## Feature types

- **Basic** (`src/features/basic/`): enhances UI without removing information; loaded for all users.
- **Advanced** (`src/features/advanced/`): removes, shortens, or hides information; loaded only in FULL mode.

## Registration and naming

- Register features with `features.add(import.meta.url, init, '...')` and import the file in `src/features/{basic,advanced}/index.ts` (enforced by test).
- XIT commands use `xit.add({...})` and are imported in `src/features/XIT/index.ts` (enforced by test). User-facing names and descriptions are in Chinese. Add an alias only for compatibility or strong demand.
- Prefix a feature ID with its buffer command only if the feature targets one command; otherwise use a generic description.
- If a feature has more than a `.ts` + `.module.css` pair, put it in a folder. Vue component filenames should match the imported name (legacy mismatches exist; don't add new ones).
- A tile command that always has a parameter (e.g. `PRODQ`) does not need a missing-parameter guard.

## Tile state handoff

- `tileStatePlugin` keys state by non-persistent numeric tile ID. Named string keys (`getTileState('my-workspace')`) persist.
- To pass data between XIT commands, sender writes to a named workspace then calls `showBuffer`; receiver reads it on setup, copies into its own tile state, then clears it. Non-Vue features read and delete the workspace directly.
- Multi-select lists store `string[] | undefined` where `undefined` means "default: all selected". Use `RadioItem` as a checkbox with `:model-value` + `@update:model-value`.

## DOM and automated inputs

- `$` / `$$` wait and observe (prefer); `_$` / `_$$` are synchronous snapshots for elements already rendered. Selectors are `C.X.y` or tag names, not CSS strings.
- Never identify game entities by localized text; use API store IDs (`sitesStore`, `getEntityNaturalIdFromAddress`) and `PrunI18N` lookups.
- Prefer `computed` over `watch`/`watchEffect`. ETA timestamps must stay reactive (`timestampEachMinute`, not `Date.now()`).
- Avoid `onApiMessage` in features; entity stores already subscribe. Low-level bridge modules (e.g. FLEET native-route socket) are existing exceptions.
- PrUn forms are React-controlled: use `changeInputValue`; focus before opening react-autosuggest; the suggestion listbox may render in a document-level portal (`aria-controls` → `[role="listbox"]` → `suggestionsList`); only one listbox can be open at a time; wait for a matching item instead of fixed sleeps; select with native `.click()`, not synthetic pointer sequences. `setSliderValue` writes rc-slider values via keyboard events (mousedown alone does not trigger React state).
- Hidden windows: `showBuffer(cmd, { force, autoClose, closeWhen })`. Off-screen automation windows must use `transform: translate(-200vw, -200vh)`, never `display: none`.
- `StepMachine` cancellation rejects `waitAct`; clean up opened windows in `finally` and check `ctx.isCancelled()` in long loops.

## Vue, CSS and formatting

- Extract DOM wiring into the feature `.ts`; Vue components handle rendering; pass values back via callback props.
- `watchEffectWhileNodeAlive` runs immediately; don't duplicate initialization before it.
- `createReactiveSpan` / `createReactiveDiv` for light reactive text; `refTextContent`, `refAttributeValue`, `refValue`, `refAnimationFrame`, `getPrunId`, `refPrunId` for DOM-backed values.
- `C` maps runtime-hashed PrUn class names; always prefer `C` over hardcoded hashes.
- CSS: call `applyCssRule('CMD', selector, style)` for command-scoped rules during `init()`; import CSS modules as `$style`; reuse `css.hidden`; don't borrow native confirmation/feedback classes (auto-click conflicts); use CSS nesting for hover/focus states.
- Theme tokens: source of truth is `src/features/basic/theme-registry.ts` plus `themes/<id>.css`; component rules use `var(--rp-cc-*)`, color literals only inside the exact theme block; run `pnpm run verify:themes`.
- Format dates and numbers with `@src/utils/format`; always use the formatters in UI. Number formatters never accept `undefined`.

## URL handling

- Never validate hosts with substring/`endsWith`; parse with `new URL()` and compare `.hostname`.
- For DOM-text → URL sinks, use `isSafeUrl(text, host)` and route the value through `new URL(x).href` (satisfies CodeQL `js/xss-through-dom`). Image-only helpers should validate extensions against `URL.pathname`, not the raw input.
