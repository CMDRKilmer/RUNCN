import { starsStore } from '@src/infrastructure/prun-api/data/stars';
import { getSystemLineFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import {
  ensureOrbitData,
  snapshotOrbitInputs,
  getNativePlanetEnvironment,
} from '@src/infrastructure/fio/orbit';
import { routesStore } from '@src/infrastructure/fio/routes';
import type { FlightEndpoint, FlightInputs } from '@src/infrastructure/fio/flight-formula';
import { fetchPlanetEnv } from '@src/infrastructure/fio/planet-environment';
import { resolveFormulaEndpoint } from './formula-endpoint';

export interface FormulaBatchInputs {
  motionFactor: number;
  simulationIntervalS: number;
  endpoints: Map<string, { encoded: string; naturalId: string; endpoint: FlightEndpoint }>;
  environments: Map<string, { env?: { radiusKm: number; pressure?: number } }>;
  errors: Map<string, string>;
  stars: FlightInputs['stars'];
  starPositions: Map<string, { x: number; y: number; z: number }>;
  gateways: FlightInputs['gateways'];
  gatewayConnections: FlightInputs['gatewayConnections'];
  gatewayEndpoints: FlightInputs['gatewayEndpoints'];
}

export async function loadFormulaBatchInputs(
  naturalIds: readonly string[],
  useGateways: boolean,
): Promise<FormulaBatchInputs> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of naturalIds) {
    const trimmed = id.trim();
    const key = trimmed.toUpperCase();
    if (key !== '' && !seen.has(key)) {
      seen.add(key);
      uniqueIds.push(trimmed);
    }
  }

  const errors = new Map<string, string>();
  const resolvedList: {
    key: string;
    encoded: string;
    naturalId: string;
    systemId: string;
  }[] = [];

  await Promise.all(
    uniqueIds.map(async id => {
      const key = id.toUpperCase();
      try {
        const ep = await resolveFormulaEndpoint(id);
        resolvedList.push({
          key,
          encoded: ep.encoded,
          naturalId: ep.naturalId,
          systemId: ep.systemId,
        });
      } catch (error) {
        errors.set(key, error instanceof Error ? error.message : String(error));
      }
    }),
  );

  const gateways = useGateways ? routesStore.getAllGateways().map(x => ({ ...x })) : [];
  // All 4,155 planets and star masses are loaded from bundled extension assets inside
  // ensureOrbitData; only await the actual route endpoints here so an unknown gateway body
  // elsewhere in the galaxy never stalls route calculation on FIO HTTP timeouts.
  await ensureOrbitData(resolvedList.map(x => x.naturalId));

  const environments = new Map<string, { env?: { radiusKm: number; pressure?: number } }>();
  await Promise.all(
    resolvedList.map(async x => {
      const env = getNativePlanetEnvironment(x.naturalId) ?? (await fetchPlanetEnv(x.naturalId));
      environments.set(x.key, { env });
    }),
  );

  const orbitSnap = snapshotOrbitInputs(resolvedList);
  const endpoints = new Map<
    string,
    { encoded: string; naturalId: string; endpoint: FlightEndpoint }
  >();
  for (let i = 0; i < resolvedList.length; i++) {
    const item = resolvedList[i]!;
    const ep = orbitSnap.endpoints[i];
    if (ep !== undefined) {
      endpoints.set(item.key, {
        encoded: item.encoded,
        naturalId: item.naturalId,
        endpoint: ep,
      });
    }
  }

  const stars: FlightInputs['stars'] = [];
  const starPositions = new Map<string, { x: number; y: number; z: number }>();
  for (const x of starsStore.all.value ?? []) {
    const naturalId = getSystemLineFromAddress(x.address)?.entity.naturalId;
    if (naturalId === undefined) {
      continue;
    }
    const position = { ...x.position };
    stars.push({
      naturalId,
      systemId: x.systemId,
      position,
      connections: [...x.connections],
    });
    starPositions.set(naturalId, position);
  }

  const gatewayConnections = useGateways
    ? routesStore.getGatewayConnections().map(x => ({ ...x }))
    : [];
  const gatewayEndpoints: FlightInputs['gatewayEndpoints'] = {};
  if (gateways.length > 0) {
    const validGateways = gateways.filter(x => x.planetId !== undefined);
    const gwSnap = snapshotOrbitInputs(
      validGateways.map(x => ({ naturalId: x.planetId!, systemId: x.systemId })),
    );
    for (let i = 0; i < validGateways.length; i++) {
      const ep = gwSnap.endpoints[i];
      if (ep !== undefined) {
        gatewayEndpoints[validGateways[i]!.naturalId] = ep;
      }
    }
  }

  return {
    motionFactor: orbitSnap.motionFactor,
    simulationIntervalS: orbitSnap.simulationIntervalS,
    endpoints,
    environments,
    errors,
    stars,
    starPositions,
    gateways,
    gatewayConnections,
    gatewayEndpoints,
  };
}

export function pairInputsFromBatch(
  batch: FormulaBatchInputs,
  from: string,
  to: string,
  useGateways: boolean,
): { input: FlightInputs; origin: string; destination: string } | { error: string } {
  const fromKey = from.trim().toUpperCase();
  const toKey = to.trim().toUpperCase();
  const fromErr = batch.errors.get(fromKey);
  if (fromErr !== undefined) {
    return { error: fromErr };
  }
  const toErr = batch.errors.get(toKey);
  if (toErr !== undefined) {
    return { error: toErr };
  }
  const fromEp = batch.endpoints.get(fromKey);
  const toEp = batch.endpoints.get(toKey);
  if (fromEp === undefined || toEp === undefined) {
    return { error: `缺少起终点轨道参数（${from} → ${to}）` };
  }
  return {
    origin: fromEp.encoded,
    destination: toEp.encoded,
    input: {
      orbit: {
        motionFactor: batch.motionFactor,
        simulationIntervalS: batch.simulationIntervalS,
        endpoints: [fromEp.endpoint, toEp.endpoint],
      },
      environment: [batch.environments.get(fromKey) ?? {}, batch.environments.get(toKey) ?? {}],
      stars: batch.stars,
      gateways: useGateways ? batch.gateways : [],
      gatewayConnections: useGateways ? batch.gatewayConnections : [],
      gatewayEndpoints: useGateways ? batch.gatewayEndpoints : {},
    },
  };
}

export async function loadFormulaInputs(from: string, to: string, useGateways: boolean) {
  // 端点解析（含「SFC 把空间站规范化成星系 id」的反查）见 formula-endpoint.ts。
  const endpoints = await Promise.all([resolveFormulaEndpoint(from), resolveFormulaEndpoint(to)]);
  // FTC 通过网关加载器预读。共享输入组装只取已入库的连接。
  const gateways = useGateways ? routesStore.getAllGateways().map(x => ({ ...x })) : [];
  await ensureOrbitData(endpoints.map(x => x.naturalId));
  const environment = await Promise.all(
    endpoints.map(async x => ({
      env: getNativePlanetEnvironment(x.naturalId) ?? (await fetchPlanetEnv(x.naturalId)),
    })),
  );
  const stars = (starsStore.all.value ?? []).flatMap(x => {
    const naturalId = getSystemLineFromAddress(x.address)?.entity.naturalId;
    return naturalId === undefined
      ? []
      : [
          {
            naturalId,
            systemId: x.systemId,
            position: { ...x.position },
            connections: [...x.connections],
          },
        ];
  });
  const input: FlightInputs = {
    orbit: snapshotOrbitInputs(endpoints),
    environment,
    stars,
    gateways,
    gatewayConnections: useGateways ? routesStore.getGatewayConnections().map(x => ({ ...x })) : [],
    gatewayEndpoints: Object.fromEntries(
      gateways.flatMap(x =>
        x.planetId === undefined
          ? []
          : [
              [
                x.naturalId,
                snapshotOrbitInputs([{ naturalId: x.planetId, systemId: x.systemId }]).endpoints[0],
              ],
            ],
      ),
    ),
  };
  return {
    input,
    origin: endpoints[0].encoded,
    destination: endpoints[1].encoded,
    from: endpoints[0].naturalId,
    to: endpoints[1].naturalId,
  };
}
