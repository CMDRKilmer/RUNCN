# Refined PrUn MCP Server

A standalone local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server (`stdio` transport) that exposes Refined PrUn **XIT FLEET** logistics planning, native route management, origin purchase packages, and player base queries via a localhost-only WebSocket bridge (`127.0.0.1`) to the **Refined PrUn** browser extension.

## Prerequisites

- **Node.js** `>= 22.16.0`
- **pnpm** (or npm)
- **Refined PrUn** extension loaded in Chrome / Edge / Firefox with Prosperous Universe (`https://apex.prosperousuniverse.com`) open.

## Build

```bash
cd mcp
pnpm install
pnpm build
```

`pnpm build` type-checks with `tsc` and then bundles the server together with its
runtime dependencies into a single self-contained ESM file: `mcp/dist/index.js`
(~1.5 MB). Client configs can point at it directly without keeping
`mcp/node_modules` around at runtime.

The repository root `pnpm build` also runs `scripts/build-mcp.mjs`, which
rebuilds `mcp/dist/index.js` (installing `mcp` dependencies first when
`mcp/node_modules` is missing). This keeps the extension and the MCP server
protocol version in sync: whenever the extension protocol version changes, a
single root build refreshes both sides.

Run tests:

```bash
cd mcp
pnpm test
```

> After upgrading the repository, restart any MCP client (e.g. CherryStudio) that
> launches `mcp/dist/index.js` so it picks up the new bundle.

## Extension Setup (in Prosperous Universe)

1. Open Prosperous Universe (`https://apex.prosperousuniverse.com`).
2. Open the Refined PrUn settings tile: `XIT SET`, then switch to the **MCP** tab.
3. Enable **启用 MCP 桥接** (Enable MCP Bridge).
4. Copy the generated **Token** (or click the one-click copy config JSON button).
5. (Optional) Leave **允许写操作** (`allowWrite`) **OFF** unless you intentionally want the AI agent to create/modify/delete native RT routes, execute FLEET purchase packages, or update FLEET dispatch configuration.

## MCP Client Configuration

Replace `<REPO_PATH>` with the absolute path to this repository (e.g. `C:/Users/you/code/RUNCN` on Windows or `/home/you/code/RUNCN` on macOS/Linux) and `<YOUR_TOKEN>` with the token from `XIT SET -> MCP`.

### Claude Code

Add to `.mcp.json` (project) or `~/.claude.json` (user):

```json
{
  "mcpServers": {
    "refined-prun": {
      "command": "node",
      "args": ["<REPO_PATH>/mcp/dist/index.js"],
      "env": {
        "RPRUN_MCP_PORT": "24785",
        "RPRUN_MCP_TOKEN": "<YOUR_TOKEN>"
      }
    }
  }
}
```

Or via CLI:

```bash
claude mcp add refined-prun \
  -e RPRUN_MCP_PORT=24785 \
  -e RPRUN_MCP_TOKEN=<YOUR_TOKEN> \
  -- node "<REPO_PATH>/mcp/dist/index.js"
```

### Antigravity

Add an MCP server entry in Antigravity's MCP configuration (`mcp_config.json`):

```json
{
  "mcpServers": {
    "refined-prun": {
      "command": "node",
      "args": ["<REPO_PATH>/mcp/dist/index.js"],
      "env": {
        "RPRUN_MCP_PORT": "24785",
        "RPRUN_MCP_TOKEN": "<YOUR_TOKEN>"
      }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` (workspace) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "refined-prun": {
      "command": "node",
      "args": ["<REPO_PATH>/mcp/dist/index.js"],
      "env": {
        "RPRUN_MCP_PORT": "24785",
        "RPRUN_MCP_TOKEN": "<YOUR_TOKEN>"
      }
    }
  }
}
```

### Visual Studio Code (GitHub Copilot)

Add to `.vscode/mcp.json` (workspace):

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "rprun-mcp-token",
      "description": "Refined PrUn MCP token (from XIT SET -> MCP in game)",
      "password": true
    }
  ],
  "servers": {
    "refined-prun": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/mcp/dist/index.js"],
      "env": {
        "RPRUN_MCP_PORT": "24785",
        "RPRUN_MCP_TOKEN": "${input:rprun-mcp-token}"
      }
    }
  }
}
```

VS Code prompts for the token on first start and stores it securely, so the token never has to be committed. This repository already ships this configuration in `.vscode/mcp.json`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RPRUN_MCP_PORT` | `24785` | Localhost port on `127.0.0.1` for the WebSocket bridge. Must match `XIT SET -> MCP`. |
| `RPRUN_MCP_TOKEN` | _(required)_ | Shared secret token validated with `crypto.timingSafeEqual`. Connections are rejected with close code `4001` if unset or mismatched. |
| `RPRUN_MCP_ALLOW_ANY_ORIGIN` | _(unset)_ | Set to `1` **only for automated tests** to bypass the strict `Origin: https://apex.prosperousuniverse.com` WebSocket upgrade check. |

## Security Model

- **Loopback only**: The WebSocket bridge binds strictly to `127.0.0.1`.
- **Origin enforcement**: WebSocket upgrades require `Origin: https://apex.prosperousuniverse.com` (HTTP `403` otherwise).
- **Constant-time authentication**: Every extension connection must authenticate immediately via a `hello` handshake checked with `crypto.timingSafeEqual` (close code `4001` on failure).
- **Default read-only**: Mutating tools (`prun_fleet_create_route`, `prun_fleet_manage_route`, `prun_fleet_update_config`, `prun_fleet_purchase` with `mode: "execute"`, `prun_contracts_draft` with `mode: "create"`/`"update"`, `prun_contracts_prepare_depart`, and `prun_contracts_fulfill` with `mode: "execute"`) are rejected by the extension with `WRITE_DISABLED` unless explicitly enabled by the user in `XIT SET -> MCP`.
- **Origin stock guard before ship assignment**: Assigning a ship checks origin warehouse stock against the route's departure bill first. `prun_fleet_create_route` (`assignShip: true`) creates the route but skips assignment with `assignBlocked: { code: "INSUFFICIENT_ORIGIN_STOCK", shortfall, ... }` when stock is short; `prun_fleet_manage_route` (`action: "assign_ship"`) rejects with `INSUFFICIENT_ORIGIN_STOCK` (including `shortfall`). Pass `forceAssign: true` only when intentionally overriding the stock check.
- **High-price confirmation guard on purchases**: `prun_fleet_purchase` evaluates market/order-book pricing against reference averages and returns a `pricing` breakdown (`items`, `highPriceItems`, `totalEstimatedCost`, `requiresPriceConfirmation`) in all modes. Any item priced more than `maxPremiumPercent` (default `20%`) above its reference average sets `requiresPriceConfirmation: true`, and `mode: "execute"` rejects with `PRICE_TOO_HIGH` (including `quantity`, `unitPrice`, `totalPrice`, `referenceAverage`, and `premiumPercent` for each high-price item) unless `confirmHighPrice: true` is passed after explicit user confirmation.
- **Contract draft price-deviation guard**: `prun_contracts_draft` compares `BUY`/`SELL` unit prices against same-currency CX reference averages (`maxDeviationPercent`, default `20%`; cross-currency exchanges and FIO `UNIVERSE` averages are excluded). `mode: "create"`/`"update"` reject with `PRICE_TOO_HIGH` (on `BUY`), `PRICE_TOO_LOW` (on `SELL`), or `PRICE_UNKNOWN` (missing same-currency reference price) unless `confirmPriceDeviation: true` is passed. Drafts are never auto-sent to partners, and there is no delete-draft WebSocket command (so post-create failures return `DRAFT_FAILED` with `stage`/`outcome`/`draftId`/`naturalId` rather than silently retrying).
- **Contract fulfillment confirmation & DOM caveat**: `prun_contracts_fulfill` (`mode: "execute"`) requires both `allowWrite` and `confirm: true` and runs under a single-flight lock. It reuses the existing `CONT` DOM-click logic from `cont-confirm-all.ts` (Chinese `/^完成/` buttons and `/操作成功/` toasts only — English UI buttons are unsupported, individual `conditionId` targeting is unavailable, `OPEN` contracts cannot be accepted, and there is no WebSocket ACK). It re-reads `contractsStore` afterward and returns before/after condition status diffs so callers verify actual state.

## Available Tools (16)

- **Connection & Bases**:
  - `prun_status` — Bridge connection status, extension version, company identity, `allowWrite` state, and store readiness including `contracts` and `contractDrafts` (also works while disconnected).
  - `prun_get_bases` — Query player bases: planet metadata, building summary, workforce, aggregated production orders, storage/capacity analysis, and BURN days-left. Returns a compact summary by default (buildings grouped per ticker, identical production orders grouped by recipe with `count`/`active`/`nextCompletion` and halted orders excluded from `active`, populated workforce tiers and consumed needs without `category`/`remainingAllocation`, storage items without weight/volume and slim storage analysis, BURN with `minDaysLeft` + `lowMaterials` at or below the burn yellow threshold). Production lines keep `id` and storage keeps `storeId` to correlate resources across snapshots. Opt in with `detailedBuildings` (per-building `id`/`name`/`type`), `includeReclaimable`, `aggregateOrders: false`, `includeWorkforceDetails` (all tiers plus `category`/`remainingAllocation`/satisfaction), `includeStorageDetails` (per-item `weight`/`volume` and full analysis), or `includeBurnMaterials` (full burn map including `remainingAllocation`) for full detail.
- **FLEET State & Planning (Read-Only)**:
  - `prun_fleet_get_state` — FLEET dispatch config, base groups, ship-base mappings, fleet ships (id, registration, name, location, cargo, STL/FTL fuel, active flight), origin warehouse stock, and native routes. `routes.list` has one entry per route and ship (`routeId` is not unique across ships): live rows carry the current `shipId` plus `source`/`registered`/`running` flags and `registeredShipId` when a local planning snapshot matches; opaque waypoint `encoded` blobs are dropped by default. Local planning snapshots (`routes.registered`), encoded waypoints, extra ship fields (`blueprintNaturalId`, cargo item `weight`/`volume`), game server `definitions`, and per-tile `fleetTiles` config are opt-in via `includeRegistered`, `includeEncodedWaypoints`, `includeShipDetails`, `includeDefinitions`, and `includeFleetTiles`.
  - `prun_fleet_plan_chain` — Plan a single-trip FLEET chain route (cargo unload/load/purchase bills, origin readiness gaps, capacity utilization, optional flight-time & fuel estimate).
  - `prun_fleet_plan_loop` — Plan a closed-loop native RT route (converged cycle hours, first-round vs steady-state bills, origin shortfall, per-leg waypoint fuel/reactor settings, fuel per round).
- **FLEET Route Management, Purchasing & Config**:
  - `prun_fleet_create_route` _(requires `allowWrite`)_ — Plan, validate, compute fuel tiers, write a native RT route via FLEET socket, optionally enable loop and assign ship, and register it in FLEET. Checks origin warehouse stock before assigning when `assignShip: true` (skips assignment with `assignBlocked: INSUFFICIENT_ORIGIN_STOCK` unless `forceAssign: true`).
  - `prun_fleet_manage_route` _(requires `allowWrite`)_ — Manage an existing native RT route (`rename`, `set_repeats`, `assign_ship`, `delete`, or `update_cargo`). `assign_ship` checks origin warehouse stock and rejects with `INSUFFICIENT_ORIGIN_STOCK` unless `forceAssign: true`.
  - `prun_fleet_purchase` _(`mode: "execute"` requires `allowWrite`)_ — Calculate origin purchase shortfall, return a `pricing` breakdown against reference averages (`maxPremiumPercent`, default `20`), and build a FLEETACT purchase package (`plan`, `preview` in `XIT FLEETACT`, or `execute` via ACT queue; `execute` rejects with `PRICE_TOO_HIGH` unless `confirmHighPrice: true`).
  - `prun_fleet_update_config` _(requires `allowWrite`)_ — Update persisted FLEET dispatch configuration (`set_base_group`, `delete_base_group`, `set_base_config`, `set_ship_config`, `set_settings`).
- **Contracts (Read, Draft & Assisted Execution)**:
  - `prun_contracts_list` — Filter contracts by `status`, `category` (`all|accept|haul|loan|faction`), `party`, `partner`, or `search`; returns compact rows, multi-currency totals, depart targets, delivery ETAs, and optional haul/loan/faction rollups. Returns `DATA_NOT_READY` until `CONTS` is opened.
  - `prun_contracts_get` — Full single-contract detail by `contractId` or `localId`, including conditions, dependency readiness, calculated deadlines, depart targets, ETAs, and termination/extension flags.
  - `prun_contracts_pending_actions` — Actionable self conditions (deps fulfilled) and overdue count, with optional upcoming self conditions, partner current conditions, and per-partner ledger outstanding items.
  - `prun_contracts_list_drafts` — List saved `CONTD` drafts or inspect one by `naturalId` (falls back to single-draft push cache with `listIncomplete: true` before the full list loads).
  - `prun_contracts_draft` _(`mode: "create"`/`"update"` require `allowWrite`)_ — Validate (`plan`, allowed when `allowWrite: false`), create, or update a single contract draft (`BUY`/`SELL`/`SHIP`/`LOAN_STABLE`/`LOAN_ANNUITY`/`LOAN_INTEREST`) via the `CONTD` WebSocket protocol. Supports `openBuffer` and `toGenerator` (for `create`; cannot be combined with `openBuffer: false`), pre-validates before empty-draft creation, enforces same-currency CX price-deviation guards (`PRICE_TOO_HIGH`/`PRICE_TOO_LOW`/`PRICE_UNKNOWN` unless `confirmPriceDeviation: true`), and never sends drafts to partners.
  - `prun_contracts_prepare_depart` _(requires `allowWrite`)_ — Open `SFC` for a ship carrying a ready contract shipment and prefill the destination (never submits flight).
  - `prun_contracts_fulfill` _(`mode: "execute"` requires `allowWrite` and `confirm: true`)_ — Preview actionable self conditions (`mode: "preview"`, read-only) or execute `CONT` Chinese DOM fulfillment clicks (`/^完成/` + `/操作成功/` toast) with a single-flight lock and before/after `contractsStore` status diff. Does not support English button labels, individual `conditionId` targeting, or accepting `OPEN` contracts.

## Example Usage

Query base burn and storage status:

```json
{
  "tool": "prun_get_bases",
  "arguments": {
    "planet": "Montem",
    "includeBurn": true,
    "includeStorage": true
  }
}
```

Plan a closed-loop FLEET route for a base group:

```json
{
  "tool": "prun_fleet_plan_loop",
  "arguments": {
    "ship": "SHIP-01",
    "origin": "BEN",
    "groupName": "Core Loop"
  }
}
```

Check origin purchase shortfall for 2 rounds of a route (read-only plan):

```json
{
  "tool": "prun_fleet_purchase",
  "arguments": {
    "mode": "plan",
    "routeId": "route-123",
    "rounds": 2
  }
}
```
