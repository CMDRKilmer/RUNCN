# AGENTS.md

Refined PrUn — browser extension for Prosperous Universe (TypeScript, Vue 3, Vite, pnpm).

## Rules

- Never assume game mechanics or UI behavior; verify in `docs/game/` or ask the user.
- Reuse existing modules/components before creating new ones (`src/components/`, `src/utils/`, `src/core/`).
- For non-trivial changes, analyze relevant code/docs and state a short plan before editing.
- Report broken or questionable code/requests instead of working around them.
- Be concise.
- Never edit `PROJECT_MEMORY.md` or `MEMORY.md` (CI-enforced).
- Run `pnpm check` before reporting completion; if `node_modules` is missing, run `pnpm install --frozen-lockfile` first.

## Docs

- `docs/feature-patterns.md` — implementation patterns and non-obvious platform rules.
- `docs/contributing.md` — design, UI/ToS and workflow rules.
- `docs/architecture.md` — module boundaries and runtime invariants.
- `docs/game/` — game mechanics and APEX UI reference.
