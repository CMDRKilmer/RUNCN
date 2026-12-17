# Architecture

TypeScript + Vue 3 + Vite content-script extension for Prosperous Universe. `src/main.ts` handles runtime startup.

## Layers

`features/ → core/ → infrastructure/ → utils/`; `store/` is shared reactive state.

- `core/` and `infrastructure/` must not import `features/` (lint-enforced).
- `utils/` currently has formatting/theme exceptions (`format.ts`, `chart-theme.ts`); don't add more.

## Runtime

- Three content scripts: `refined-prun-prepare.ts` (document_start, pauses app scripts), `refined-prun-startup.ts` (loads storage, injects CSS and main script), `refined-prun.ts` (page context, imports features and calls `main()`).
- Pass startup config through a sibling `<script type="application/json">`. Never put `src` and `textContent` on the same `<script>` element: `src` ignores inline content and browsers may clear `textContent`.
- Auto-imports are configured in `vite.config.mts` and typed in `src/types/unimport.d.ts`; don't duplicate the symbol list.

## Persistence and sync

- `userData` (`src/store/user-data.ts`) auto-syncs to `chrome.storage.local`. Secrets listed in `src/infrastructure/storage/secret-fields.ts` are stripped from backups, exports, and cloud sync.
- Migrations run on every load; add new migrations at the top of `src/store/user-data-migrations.ts`. When a migration normalizes a persisted shape, export the normalize function and reuse it on clipboard-import paths.
- Cloud sync is manual-only; pull forces a local backup and preserves local `settings.cloudSync` and secrets.

## External data quirks

- FIO habitation buildings return zero workforce fields; use game `buildOptions.workforceCapacities` or a fallback.
- FIO extraction buildings return one placeholder recipe; use planet resources + `materialsStore.getById()` or `productionTemplates`.
- FIO local-market data is community-uploaded and snapshot-like; HTTP 204 means "not captured", not "absent".
- Government context: `initializeApi()` must not wait for company-scoped stores in non-company contexts; `balancesStore` only accepts company-context balances (checks URL context) and falls back to the `rprun-cash-snapshot` snapshot.

## Feature modules

- Feature registry: `src/features/feature-registry.ts`. XIT registry: `src/features/XIT/xit-registry.ts`.
- ACT: add action types to `ActionType`/`ActionData` in `src/store/user-data.types.d.ts`; register steps via `act.addActionStep` and actions via `act.addAction`; editors expose `validate`/`save` and clear keys before saving.
- Built-in auto-refuel and NX auto-buy stay in their own fast engines, not trigger-engine event sources.
- Cross-window handoff uses module queues (`src/features/XIT/ACT/trigger-queue.ts`, `return-to-source.ts`), not tile state (tile IDs are unknown before opening).
- Generated ACT packages may contain empty material groups; never abort on an empty group. `OPEN SFC` reads the ship from an MTRA action's `dest`, so every flying package needs one MTRA with `dest`.
- FLEET planning is split into snapshot capture (`chain-data.ts`), pure math (`chain-plan-core.ts`, `chain-waypoint-order.ts`, `chain-allocation.ts`, `native-route-loop.ts`), reactive orchestration (`use-chain-planning.ts`, `use-chain-loop-planning.ts`), and UI (`ChainView.vue`). Pure modules take explicit inputs (no live stores/clock); pass formatting explicitly.
