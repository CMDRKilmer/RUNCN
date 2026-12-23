import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BridgeRpcError, SERVER_VERSION } from './protocol.js';
import type { WsBridge } from './ws-bridge.js';

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  annotations?: ToolAnnotations;
}

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'prun_status',
    description:
      'Check Refined PrUn MCP bridge connection status, extension version, company identity, write permission state, and store readiness (including contracts and contractDrafts). Also works when the browser extension is not connected.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_get_bases',
    description:
      'Query player base information: planet metadata, building summary, workforce, aggregated production orders, storage/capacity analysis, and BURN days-left. Returns a compact summary by default: buildings grouped per ticker, identical production orders grouped by recipe (count/active/nextCompletion, halted orders excluded from active), populated workforce tiers and consumed needs without category/remainingAllocation, storage items without weight/volume and slim storage analysis, and BURN with minDaysLeft plus lowMaterials at or below the burn yellow threshold. Production lines keep their line id and storage keeps storeId so the same resources can be correlated across snapshots. Opt in with detailedBuildings (per-building id/name/type) / includeReclaimable / aggregateOrders:false / includeWorkforceDetails (all tiers, category, remainingAllocation) / includeStorageDetails (per-item weight/volume and full analysis) / includeBurnMaterials for full detail.',
    inputSchema: {
      siteId: z.string().optional().describe('Exact site ID filter.'),
      planet: z.string().optional().describe('Planet name or naturalId filter (case-insensitive).'),
      includeBuildings: z
        .boolean()
        .optional()
        .describe('Include buildings summary grouped per ticker (default true).'),
      includeReclaimable: z
        .boolean()
        .optional()
        .describe(
          'Include reclaimable materials (summed per ticker group, or per building with detailedBuildings; default false).',
        ),
      detailedBuildings: z
        .boolean()
        .optional()
        .describe(
          'Return one entry per building (id, ticker, name, type, condition, area) instead of per-ticker groups (default false).',
        ),
      includeProduction: z
        .boolean()
        .optional()
        .describe('Include production lines and orders (default true).'),
      aggregateOrders: z
        .boolean()
        .optional()
        .describe(
          'Group identical orders by recipe into count/active/nextCompletion rows (default true). Set false for raw order rows with order ids and timestamps.',
        ),
      includeWorkforce: z
        .boolean()
        .optional()
        .describe('Include populated workforce tiers and their needs (default true).'),
      includeWorkforceDetails: z
        .boolean()
        .optional()
        .describe(
          'Include all workforce tiers and full needs (category, satisfaction, remainingAllocation) instead of filtering empty tiers/needs (default false).',
        ),
      includeBurn: z
        .boolean()
        .optional()
        .describe(
          'Include BURN summary: minDaysLeft, resupplyDays, configuredProducts and lowMaterials (default true).',
        ),
      includeBurnMaterials: z
        .boolean()
        .optional()
        .describe(
          'Include the full per-material burn map instead of only lowMaterials (an empty map when BURN data is not loaded; default false).',
        ),
      includeStorage: z
        .boolean()
        .optional()
        .describe(
          'Include base storage inventory, capacity, storage analysis, and storeId (default true).',
        ),
      includeStorageDetails: z
        .boolean()
        .optional()
        .describe(
          'Include per-item weight/volume in base storage items and the full storage analysis object (default false).',
        ),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_fleet_get_state',
    description:
      'Read FLEET overview: dispatch config, base groups, ship-base mappings, fleet ships (id, registration, name, location, cargo capacity/used, STL/FTL fuel, active flight), origin station warehouse stock, and native routes. routes.list has one entry per route and ship (routeId is not unique across ships): live rows carry the current shipId and source/registered/running flags plus registeredShipId when a local plan snapshot matches, while opaque waypoint encoding is dropped by default. Opt in with includeRegistered for separate local planning snapshots, includeEncodedWaypoints for encoded waypoints, includeShipDetails for blueprintNaturalId, and includeDefinitions / includeFleetTiles for game server definitions and per-tile config.',
    inputSchema: {
      refreshRoutes: z
        .boolean()
        .optional()
        .describe(
          'When true, refresh native route definitions from the game server before returning. Requires allowWrite in extension settings because it sends a game server request.',
        ),
      ship: z.string().optional().describe('Optional ship registration, name, or shipId filter.'),
      routeId: z.string().optional().describe('Optional native route ID or naturalId filter.'),
      includeDefinitions: z
        .boolean()
        .optional()
        .describe('Include full game server route definitions (large; default false).'),
      includeFleetTiles: z
        .boolean()
        .optional()
        .describe(
          'Include per-tile FLEET dispatch config such as baseConfigs and chain settings (default false).',
        ),
      includeRegistered: z
        .boolean()
        .optional()
        .describe(
          'Include the separate local planning snapshots (routes.registered) alongside routes.list (default false).',
        ),
      includeEncodedWaypoints: z
        .boolean()
        .optional()
        .describe('Keep opaque waypoint encoded blobs in route outputs (default false).'),
      includeShipDetails: z
        .boolean()
        .optional()
        .describe(
          'Include extra ship fields (blueprintNaturalId, cargo item weight/volume); registration is always included for config mapping (default false).',
        ),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_fleet_plan_chain',
    description:
      'Plan a single-trip FLEET chain route: cargo unload/load/purchase bills, origin warehouse readiness gaps, capacity utilization, and optional flight-time and fuel estimate.',
    inputSchema: {
      origin: z.string().describe('Origin CX/station/planet name or naturalId.'),
      planets: z
        .array(z.string())
        .optional()
        .describe('Target planet names or naturalIds. Optional when groupName is provided.'),
      groupName: z
        .string()
        .optional()
        .describe('FLEET base group name to resolve target planets from.'),
      ship: z
        .string()
        .optional()
        .describe(
          'Ship registration, name, or shipId for capacity and optional flight-time estimation.',
        ),
      shipCapacityWeight: z
        .number()
        .positive()
        .optional()
        .describe('Explicit ship cargo weight capacity in tonnes.'),
      shipCapacityVolume: z
        .number()
        .positive()
        .optional()
        .describe('Explicit ship cargo volume capacity in m3.'),
      exchangeCode: z
        .string()
        .optional()
        .describe('Exchange code override for sourcing/pricing (e.g. CI1, NC1, AI1, IC1).'),
      manualBaseOrder: z
        .boolean()
        .optional()
        .describe('Preserve the provided planet order instead of auto-sorting.'),
      estimateFlightTime: z
        .boolean()
        .optional()
        .describe('Estimate flight time and fuel usage when ship is provided (default true).'),
      maxSupplyDays: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Optional maximum single-trip supply days cap. Defaults to FLEET chainSupplyDays or auto-fits maximum days to ship cargo capacity and base storage cap.',
        ),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_fleet_plan_loop',
    description:
      'Plan a closed-loop native RT route: converged cycle hours, first-round vs steady-state bills, origin warehouse shortfall, per-leg waypoint fuel/reactor settings, and fuel per round.',
    inputSchema: {
      ship: z.string().describe('Ship registration, name, or shipId.'),
      origin: z.string().describe('Origin CX/station/planet name or naturalId.'),
      planets: z
        .array(z.string())
        .optional()
        .describe('Target planet names or naturalIds. Optional when groupName is provided.'),
      groupName: z
        .string()
        .optional()
        .describe('FLEET base group name to resolve target planets from.'),
      manualBaseOrder: z
        .boolean()
        .optional()
        .describe('Preserve the provided planet order instead of auto-sorting.'),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_fleet_create_route',
    description:
      'Plan, validate (checkNativeRoute), compute fuel tiers, write a native RT route via FLEET socket, optionally enable loop and assign ship, and register it in FLEET. When assignShip is true, origin warehouse stock is checked first and ship assignment is skipped (assignBlocked: INSUFFICIENT_ORIGIN_STOCK) if stock is insufficient unless forceAssign is true. Requires MCP write permission (allowWrite) enabled in XIT SET -> MCP.',
    inputSchema: {
      ship: z.string().describe('Ship registration, name, or shipId.'),
      origin: z.string().describe('Origin CX/station/planet name or naturalId.'),
      planets: z
        .array(z.string())
        .optional()
        .describe('Target planet names or naturalIds. Optional when groupName is provided.'),
      groupName: z
        .string()
        .optional()
        .describe('FLEET base group name to resolve target planets from.'),
      chainName: z.string().optional().describe('Optional custom name for the route/chain.'),
      exchangeCode: z
        .string()
        .optional()
        .describe(
          'Exchange code override for single-trip sourcing when loop is false (e.g. CI1, NC1, AI1, IC1).',
        ),
      manualBaseOrder: z
        .boolean()
        .optional()
        .describe('Preserve the provided planet order instead of auto-sorting.'),
      loop: z
        .boolean()
        .optional()
        .describe('Enable closed-loop planning and set route repeats to true.'),
      assignShip: z
        .boolean()
        .optional()
        .describe(
          'Assign the ship to the newly created route immediately (skipped with assignBlocked: INSUFFICIENT_ORIGIN_STOCK if origin warehouse stock is insufficient unless forceAssign is true).',
        ),
      forceAssign: z
        .boolean()
        .optional()
        .describe(
          'Bypass the origin warehouse stock check when assignShip is true (default false).',
        ),
      maxSupplyDays: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Optional maximum single-trip supply days cap when loop is false. Defaults to FLEET chainSupplyDays or auto-fits maximum days to ship cargo capacity and base storage cap (matching XIT FLEET UI).',
        ),
      allowPartialCargo: z
        .boolean()
        .optional()
        .describe(
          'Allow ranged partial load/unload steps instead of exact amounts. Defaults to FLEET chainAllowPartialCargo (false).',
        ),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_fleet_manage_route',
    description:
      'Manage an existing native RT route via FLEET socket: rename, toggle repeats/loop, assign ship, delete route and registry entry, or recompute and update cargo steps. action="assign_ship" checks origin warehouse stock first and rejects with INSUFFICIENT_ORIGIN_STOCK if stock is insufficient unless forceAssign is true. Requires MCP write permission (allowWrite) enabled in XIT SET -> MCP.',
    inputSchema: {
      routeId: z.string().describe('Target native route ID or naturalId.'),
      action: z
        .enum(['rename', 'set_repeats', 'assign_ship', 'delete', 'update_cargo'])
        .describe('Action to perform: rename, set_repeats, assign_ship, delete, or update_cargo.'),
      name: z.string().optional().describe('New route name (for action="rename").'),
      repeats: z
        .boolean()
        .optional()
        .describe('Whether the route repeats/loops (for action="set_repeats").'),
      ship: z
        .string()
        .optional()
        .describe(
          'Ship registration, name, or shipId (for action="assign_ship" or "update_cargo").',
        ),
      forceAssign: z
        .boolean()
        .optional()
        .describe(
          'Bypass the origin warehouse stock check for action="assign_ship" (default false).',
        ),
      origin: z.string().optional().describe('Origin override for action="update_cargo".'),
      planets: z
        .array(z.string())
        .optional()
        .describe('Target planet names or naturalIds override for action="update_cargo".'),
      groupName: z
        .string()
        .optional()
        .describe('FLEET base group name override for action="update_cargo".'),
      exchangeCode: z
        .string()
        .optional()
        .describe('Exchange code override for action="update_cargo".'),
      manualBaseOrder: z
        .boolean()
        .optional()
        .describe('Preserve the provided planet order for action="update_cargo".'),
      loop: z
        .boolean()
        .optional()
        .describe('Recompute as a closed-loop route for action="update_cargo".'),
      maxSupplyDays: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Optional maximum single-trip supply days cap for action="update_cargo" when loop is false (auto-fits to ship capacity by default).',
        ),
      allowPartialCargo: z
        .boolean()
        .optional()
        .describe(
          'Allow ranged partial load/unload steps for action="update_cargo". Defaults to FLEET chainAllowPartialCargo.',
        ),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'prun_fleet_purchase',
    description:
      'Calculate origin purchase shortfall for a FLEET route or material bill, evaluate market pricing against reference averages, and build a FLEETACT purchase package. All modes return a pricing breakdown (items, highPriceItems, totalEstimatedCost, requiresPriceConfirmation). mode="plan" (default) returns shortfall, pricing, and package JSON; mode="preview" stages it and opens XIT FLEETACT for confirmation; mode="execute" executes via ACT queue (requires allowWrite in XIT SET -> MCP) and rejects with PRICE_TOO_HIGH (containing quantity, unitPrice, totalPrice, referenceAverage, and premiumPercent) when any item exceeds maxPremiumPercent above reference average unless confirmHighPrice is true.',
    inputSchema: {
      mode: z
        .enum(['plan', 'preview', 'execute'])
        .optional()
        .describe('Execution mode: plan (default), preview, or execute (requires allowWrite).'),
      routeId: z.string().optional().describe('Native route ID to derive origin and bill from.'),
      naturalId: z
        .string()
        .optional()
        .describe('Native route naturalId to derive origin and bill from.'),
      rounds: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Number of loop rounds to stock at origin (default 1).'),
      origin: z
        .string()
        .optional()
        .describe('Origin station/CX naturalId or name (when supplying a manual bill).'),
      bill: z
        .record(z.string(), z.number())
        .optional()
        .describe(
          'Manual material bill mapping ticker to quantity (e.g. { "RAT": 500, "DW": 500 }).',
        ),
      exchangeCode: z
        .string()
        .optional()
        .describe(
          'Exchange code override for single-trip sourcing when loop is false (e.g. CI1, NC1, AI1, IC1).',
        ),
      maxPremiumPercent: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Threshold percentage above reference average price that flags overpriced materials (default 20).',
        ),
      confirmHighPrice: z
        .boolean()
        .optional()
        .describe(
          'Required (true) to proceed with mode="execute" when any item exceeds maxPremiumPercent above reference average; otherwise rejected with PRICE_TOO_HIGH (default false).',
        ),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_fleet_update_config',
    description:
      'Update FLEET persisted dispatch configuration: base groups, per-base supply/product config, per-ship dispatch config, or general FLEET dispatch settings. Requires MCP write permission (allowWrite) enabled in XIT SET -> MCP.',
    inputSchema: {
      action: z
        .enum([
          'set_base_group',
          'delete_base_group',
          'set_base_config',
          'set_ship_config',
          'set_settings',
        ])
        .describe(
          'Config update action: set_base_group, delete_base_group, set_base_config, set_ship_config, or set_settings.',
        ),
      name: z
        .string()
        .optional()
        .describe('Base group name (for set_base_group / delete_base_group).'),
      planets: z
        .array(z.string())
        .optional()
        .describe('Ordered planet names or naturalIds in the base group (for set_base_group).'),
      planet: z
        .string()
        .optional()
        .describe('Target planet name or naturalId (for set_base_config).'),
      ship: z
        .string()
        .optional()
        .describe('Target ship registration, name, or shipId (for set_ship_config).'),
      config: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Configuration object for set_base_config, set_ship_config, or set_settings.'),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_contracts_list',
    description:
      'List player and faction contracts with filtering by status, category (all/accept/haul/loan/faction), party, partner, or search text (localId/name/partner/ticker). Returns compact rows with progress, receivable, next self deadline, shipment depart targets, delivery ETAs, multi-currency-aware totals, and optional haul/loan/faction summary rollups. Scalar totals and summary.{transport,loans} sums are invalid when hasMixedCurrency is true (use totalsByCurrency instead). Throws DATA_NOT_READY if contracts have not been loaded yet (open CONTS in game first).',
    inputSchema: {
      status: z
        .array(
          z.enum([
            'OPEN',
            'CLOSED',
            'CANCELLED',
            'FULFILLED',
            'PARTIALLY_FULFILLED',
            'REJECTED',
            'DEADLINE_EXCEEDED',
            'BREACHED',
            'TERMINATED',
          ]),
        )
        .optional()
        .describe(
          'Contract statuses to include. Defaults to active statuses: OPEN, CLOSED, PARTIALLY_FULFILLED, DEADLINE_EXCEEDED.',
        ),
      category: z
        .enum(['all', 'accept', 'haul', 'loan', 'faction'])
        .optional()
        .describe('Category filter: all (default), accept, haul, loan, or faction.'),
      party: z
        .enum(['CUSTOMER', 'PROVIDER'])
        .optional()
        .describe('Filter by own contract party role (CUSTOMER or PROVIDER).'),
      partner: z
        .string()
        .optional()
        .describe('Case-insensitive partner id, code, or name substring filter.'),
      search: z
        .string()
        .optional()
        .describe('Case-insensitive filter matching localId, id, name, partner, or item ticker.'),
      includeTotals: z
        .boolean()
        .optional()
        .describe(
          'Include aggregate receivable/payable totals and per-currency breakdown (default true).',
        ),
      includeSummary: z
        .boolean()
        .optional()
        .describe(
          'Include transport (carrying/shipping), loan (borrowed/lent), and faction rollups (default false).',
        ),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_contracts_get',
    description:
      'Get full details for a single contract by contractId or localId, including all conditions, dependency readiness (depsFulfilled/actionable), calculated deadlines, shipment depart targets, delivery ETAs, and extension/termination flags. Throws DATA_NOT_READY if contracts have not been loaded yet (open CONTS in game first).',
    inputSchema: {
      contractId: z.string().optional().describe('Exact contract ID.'),
      localId: z.string().optional().describe('Contract localId (e.g. "CONT-123").'),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_contracts_pending_actions',
    description:
      'List actionable self contract conditions (all dependencies fulfilled) and overdue count, with optional upcoming non-current conditions, partner current conditions, and per-partner ledger outstanding items. Throws DATA_NOT_READY if contracts have not been loaded yet (open CONTS in game first).',
    inputSchema: {
      partner: z
        .string()
        .optional()
        .describe('Optional case-insensitive partner id, code, or name substring filter.'),
      includeUpcoming: z
        .boolean()
        .optional()
        .describe('Include non-current / future self conditions (default false).'),
      includePartner: z
        .boolean()
        .optional()
        .describe('Include current partner conditions (default false).'),
      includeLedger: z
        .boolean()
        .optional()
        .describe(
          'Include per-partner outstanding payable/receivable/material items (default false).',
        ),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_contracts_list_drafts',
    description:
      'List saved contract drafts (CONTD) or inspect a single draft by naturalId. Falls back to the single-draft push cache when naturalId is provided before the full list is loaded (returning listIncomplete: true); otherwise throws DATA_NOT_READY (open CONTD in game first).',
    inputSchema: {
      naturalId: z
        .string()
        .optional()
        .describe('Optional draft naturalId filter (e.g. "CD-XXXX-1234").'),
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'prun_contracts_draft',
    description:
      'Validate, create, or update a single contract draft (BUY, SELL, SHIP, LOAN_STABLE, LOAN_ANNUITY, LOAN_INTEREST) via the CONTD WebSocket protocol. Never sends the draft to a partner. mode="plan" (default) validates, resolves material IDs/addresses (including read-only NOMENCLATURE_QUERY_ADDRESSES when uncached), and reports CX price-deviation checks even when allowWrite is false. mode="create" and mode="update" require allowWrite in XIT SET -> MCP and enforce a CX price-deviation guard on BUY (PRICE_TOO_HIGH), SELL (PRICE_TOO_LOW), and missing same-currency reference prices (PRICE_UNKNOWN) unless confirmPriceDeviation: true is passed.',
    inputSchema: {
      mode: z
        .enum(['plan', 'create', 'update'])
        .optional()
        .describe(
          'Operation mode: plan (default, read-only), create, or update (create/update require allowWrite).',
        ),
      draftId: z.string().optional().describe('Existing draft id (for mode="update").'),
      naturalId: z.string().optional().describe('Existing draft naturalId (for mode="update").'),
      config: z
        .object({
          template: z
            .enum(['BUY', 'SELL', 'SHIP', 'LOAN_STABLE', 'LOAN_ANNUITY', 'LOAN_INTEREST'])
            .describe('Contract template type.'),
          currency: z.string().describe('Currency code (e.g. "ICA", "NCC", "CIS", "AIC").'),
          items: z
            .array(
              z.object({
                commodity: z.string().describe('Material ticker, name, or ID.'),
                amount: z.number().positive().describe('Positive item quantity.'),
                price: z
                  .number()
                  .min(0)
                  .optional()
                  .describe('Unit price for BUY/SELL (falls back to top-level price).'),
              }),
            )
            .optional()
            .describe('Items list (required for BUY, SELL, and SHIP).'),
          location: z
            .string()
            .optional()
            .describe('Trade location code/name/naturalId (required for BUY/SELL).'),
          origin: z
            .string()
            .optional()
            .describe('Origin location code/name/naturalId (required for SHIP).'),
          destination: z
            .string()
            .optional()
            .describe('Destination location code/name/naturalId (required for SHIP).'),
          price: z
            .number()
            .min(0)
            .optional()
            .describe('Total freight price for SHIP, or default unit price for BUY/SELL items.'),
          deadline: z
            .number()
            .positive()
            .optional()
            .describe('Deadline in days (defaults to 3 for BUY/SELL/SHIP when omitted).'),
          name: z.string().optional().describe('Optional contract draft name.'),
          role: z
            .enum(['LENDER', 'BORROWER'])
            .optional()
            .describe('Loan role (for LOAN_* templates; defaults to LENDER).'),
          amount: z
            .number()
            .optional()
            .describe('Loan principal amount (>= 100 for LOAN_* templates).'),
          interestRate: z
            .number()
            .min(0)
            .optional()
            .describe('Per-period decimal interest rate (e.g. 0.02 = 2%).'),
          interval: z
            .number()
            .optional()
            .describe('Installment interval in days (>= 1 for LOAN_*).'),
          duration: z.number().optional().describe('Number of installments (for LOAN_INTEREST).'),
          repaymentRate: z
            .number()
            .optional()
            .describe('Decimal principal repayment rate per period (for LOAN_STABLE).'),
          initialRepaymentRate: z
            .number()
            .optional()
            .describe('Initial decimal repayment rate (for LOAN_ANNUITY).'),
        })
        .describe('Contract draft configuration matching DraftConfig.'),
      openBuffer: z
        .boolean()
        .optional()
        .describe(
          'Open CONTD <naturalId> after write (default true for create, false for update).',
        ),
      toGenerator: z
        .boolean()
        .optional()
        .describe(
          'For mode="create": pre-validate, create an empty draft, and stage config into the embedded CONTGEN editor instead of saving a VALID template (default false; cannot be combined with openBuffer: false).',
        ),
      maxDeviationPercent: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Maximum allowed deviation percent vs same-currency CX reference average on BUY/SELL drafts before requiring confirmPriceDeviation (default 20).',
        ),
      confirmPriceDeviation: z
        .boolean()
        .optional()
        .describe(
          'Explicit confirmation to bypass PRICE_TOO_HIGH / PRICE_TOO_LOW / PRICE_UNKNOWN guards on create/update (default false).',
        ),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_contracts_prepare_depart',
    description:
      'Open the SFC flight-control window for a ship carrying a ready freight contract shipment and prefill its destination address. Never submits the flight. Requires allowWrite in XIT SET -> MCP.',
    inputSchema: {
      contractId: z.string().optional().describe('Exact contract ID.'),
      localId: z.string().optional().describe('Contract localId.'),
      conditionId: z
        .string()
        .optional()
        .describe('Optional DELIVERY_SHIPMENT condition ID to disambiguate multiple targets.'),
      registration: z
        .string()
        .optional()
        .describe('Optional ship registration to disambiguate multiple targets.'),
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'prun_contracts_fulfill',
    description:
      'Preview or execute fulfillment clicks for a single active contract using the existing cont-confirm-all DOM matching rules in CONT. mode="preview" (default) lists actionable self conditions and works with allowWrite: false. mode="execute" requires allowWrite in XIT SET -> MCP AND confirm: true, enforces a single-flight lock, clicks Chinese CONT "完成" buttons (dismissing "操作成功" toasts), and re-reads contractsStore to report before/after condition status diffs. CAVEAT: Does not support English UI button labels, cannot target individual conditionIds, does not accept OPEN contracts, and has no WebSocket ACK guarantee.',
    inputSchema: {
      mode: z
        .enum(['preview', 'execute'])
        .optional()
        .describe(
          'Execution mode: preview (default, read-only) or execute (requires allowWrite and confirm: true).',
        ),
      contractId: z.string().optional().describe('Exact contract ID.'),
      localId: z.string().optional().describe('Contract localId.'),
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Required (true) for mode="execute" after reviewing preview output (default false).',
        ),
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

function formatSuccess(payload: unknown): CallToolResult {
  const serialized = payload === undefined ? 'null' : JSON.stringify(payload);
  return {
    content: [
      {
        type: 'text',
        text: serialized,
      },
    ],
  };
}

function formatError(err: unknown): CallToolResult {
  if (err instanceof BridgeRpcError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              code: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
          }),
        },
      ],
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message,
          },
        }),
      },
    ],
  };
}

function buildDisconnectedStatus(bridge: WsBridge): Record<string, unknown> {
  const state = bridge.getConnectionState();
  const hint = state.tokenConfigured
    ? `Open Prosperous Universe (https://apex.prosperousuniverse.com), open XIT SET -> MCP, enable MCP bridge, and verify port ${state.port} and token match RPRUN_MCP_TOKEN.`
    : `RPRUN_MCP_TOKEN is not set. Copy the token from XIT SET -> MCP in Prosperous Universe, set RPRUN_MCP_TOKEN in your MCP client config, and restart this MCP server.`;

  return {
    connected: false,
    port: state.port,
    tokenConfigured: state.tokenConfigured,
    serverVersion: state.serverVersion,
    hint,
  };
}

export function registerPrunTools(server: McpServer, bridge: WsBridge): void {
  for (const spec of TOOL_SPECS) {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
      },
      async (args: Record<string, unknown>) => {
        if (spec.name === 'prun_status') {
          if (!bridge.isConnected()) {
            return formatSuccess(buildDisconnectedStatus(bridge));
          }
          try {
            const extStatus = await bridge.call('prun_status', {});
            const state = bridge.getConnectionState();
            if (typeof extStatus === 'object' && extStatus !== null && !Array.isArray(extStatus)) {
              return formatSuccess({
                ...(extStatus as Record<string, unknown>),
                connected: true,
                port: state.port,
                serverVersion: state.serverVersion,
                activeTabs: state.activeTabs,
              });
            }
            return formatSuccess({
              connected: true,
              port: state.port,
              serverVersion: state.serverVersion,
              activeTabs: state.activeTabs,
              status: extStatus,
            });
          } catch (err) {
            if (err instanceof BridgeRpcError && err.code === 'NOT_CONNECTED') {
              return formatSuccess(buildDisconnectedStatus(bridge));
            }
            return formatError(err);
          }
        }

        try {
          const result = await bridge.call(spec.name, args);
          return formatSuccess(result);
        } catch (err) {
          return formatError(err);
        }
      },
    );
  }
}

export function createPrunMcpServer(bridge: WsBridge): McpServer {
  const server = new McpServer({
    name: 'refined-prun-mcp',
    version: SERVER_VERSION,
  });
  registerPrunTools(server, bridge);
  return server;
}
