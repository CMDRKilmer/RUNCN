# Contributing Guidelines

## Code style

Lint and `vue-tsc` enforce braces, strict boolean checks, no `.forEach` (use `for..of`), no redundant single-variable template literals, import direction (`core/` and `infrastructure/` must not import `features/`), Prettier/LF formatting, and the `-->` regex guard for CodeQL. Run `pnpm check`; do not restate machine-checked rules in prose.

Remaining conventions (not machine-checkable):

- Invert conditions early to reduce nesting.
- Single-parameter lambdas use `x`; `subscribe` callbacks use the selected class name (e.g. `negative`).
- Let TypeScript infer parameter/property types from context; don't add redundant annotations.
- Prefer `!` for DOM properties guaranteed at DOM-appearance time over `as` casts.
- Convert `| null` API fields to `| undefined` with `?? undefined` instead of disabling types.
- Comments: separate line, capital first letter, full stop. Explain invariants, external constraints, workarounds, or test scope only; no history, dates, round narratives, old implementations, or duplicated docs.
- Prefer `\uXXXX` escapes for non-standard/Font Awesome codepoints; standard symbols may be literal.
- Omit `px` on zero CSS values.
- Don't enable editor auto-import-sorting (merge conflicts); sorting stays project-wide if ever added.

## Feature design

- `basic/` enhances UI without removing information; `advanced/` removes, shortens, or hides information and loads only in FULL mode.
- One feature, one responsibility. Don't make one feature depend on another; merge tightly coupled behavior into one feature.
- Fixes for base-game bugs belong in `src/features/basic/prun-bugs.ts`.
- Features are enabled by default. Minimize settings; put settings beside the feature.
- New features that take vertical space or are controversial need a Discord poll; below ~75% yes means rejection.

## UI / UX

- Minimize new elements; every element must be justified by its context.
- Use PrUn's palette (e.g. game red `rgb(217, 83, 79)`, not `rgb(255, 0, 0)`).
- Tooltips: use `data-tooltip` or the body-portal `<Tooltip>` / `vFloatingTip` / `attachFloatingTooltip`. Never use native `title`. Never place `data-tooltip` on `th`/`td` (it overrides `display: table-cell` and shifts columns); overflow-clipped ancestors and table cells/tile edges need the portal variants. Put `pointer-events: none` on a native tooltip bubble that must not steal neighbour clicks. Don't hang hints on inputs; move them to the column header ⓘ.
- Server communication and ToS: every action that triggers game-server communication requires a user click. Known exceptions are documented in code (FTC gateway preload, NEWS release fetch, opt-in MCP writes, BURN/FLT/FLEET/GOVH/pli-cogc-label reads); do not add exceptions without maintainer discussion. No polling.

## Workflow

- Keep changes focused; update every doc or comment that asserts changed behavior.
- Do not modify `CHANGELOG.md` in PRs (CI rejects); maintainers update it before merge.
- Never edit `PROJECT_MEMORY.md` or `MEMORY.md` (CI rejects).
- Releases are cut by CI; never tag or zip by hand.
- Check `gh pr list --state open` before starting overlapping feature work.
- Dead code removal: unimport auto-imports (see `vite.config.mts`), store object property exports, and local same-name shadowing can hide usage; verify with `pnpm check`.
- Reuse `src/components/` (`PrunButton`, `PrunLink`, `ContextControls`, `ContextControlsItem`). Pass custom content through Vue slots instead of adding new props.
- Regression scripts (`scripts/verify-*.mjs`, exit-code checked):
  - Drive real modules via `scripts/lib/*-loader.mjs`; stub only browser-side deps and never re-implement logic in stubs.
  - Loaders fail loudly on unmapped `@src/*` imports; add new dependencies to the loader map in the same commit, with stubs that have an observable difference.
  - Assert literal expected values; never import the production constant under test into the assertion.
  - Each check sets up its own state; await debounced persistence before reading.
  - When changing an assertion or fixture, print the actual value, add a negative assertion, and corroborate with an independent source. Check old wording with `git grep -E` (default BRE treats `|` literally).
  - A write path and its lookup path wrong in the same way stay green; check first/last jump and origin/destination symmetry.
  - Verify model assumptions against real rendered data before changing code.
