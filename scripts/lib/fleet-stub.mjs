import { reactive, ref } from 'vue';
export default () => {};
export const fixture = {
  bills: {},
  burns: {},
  products: {},
  supply: {},
  ships: {},
  stores: {},
  production: {},
  analyses: {},
  materials: {},
  stations: {},
  stationSystems: {},
  exchanges: {},
  warehouses: {},
  addresses: {},
  bodyPositions: {},
  gateways: [],
  gatewayConnections: [],
  bundledNeighbors: {},
  shortestPaths: {},
};
export const userData = reactive({ actionPackages: [], triggers: [] });
export const sitesStore = {
  all: ref([]),
  getByPlanetNaturalId: id => sitesStore.all.value.find(x => x.siteId === id),
  getByPlanetNaturalIdOrName: id => sitesStore.all.value.find(x => x.siteId === id),
};
export const shipsStore = { all: ref([]), fetched: ref(true), getById: id => fixture.ships[id] };
export const blueprintsStore = {
  getByNaturalId: id => fixture.blueprints?.[id],
};
export const flightsStore = { all: ref([]), getById: () => undefined };
export const stationsStore = {
  all: ref([]),
  getByNaturalId: id => fixture.stations[id],
};
export const exchangesStore = {
  all: ref([]),
  getByNaturalId: id => fixture.exchanges[id],
  getByCode: code => fixture.exchanges[code],
};
export const starsVersion = ref(0);
export const starsStore = {
  all: ref([]),
  getByNaturalId: id =>
    starsStore.all.value.find(
      x =>
        (x.address?.lines?.[0]?.entity?.naturalId ?? x.systemId)?.toUpperCase() ===
        id?.toUpperCase(),
    ),
  getByPlanetNaturalId: id => {
    const prefix = id?.slice(0, -1)?.toUpperCase();
    return starsStore.all.value.find(
      x => (x.address?.lines?.[0]?.entity?.naturalId ?? x.systemId)?.toUpperCase() === prefix,
    );
  },
};
export const warehousesStore = {
  all: ref([]),
  getByEntityNaturalId: id => fixture.warehouses[id],
};
export const getStarNaturalId = star =>
  star.address?.lines?.[0]?.entity?.naturalId ?? star.systemId;
export const getStationSystem = id => fixture.stationSystems[id];
export const routesVersion = ref(0);
export const routesStore = {
  get version() {
    return routesVersion.value;
  },
  getAllGateways: () => fixture.gateways,
  getGatewayConnections: () => fixture.gatewayConnections,
  getBundledNeighbors: id => fixture.bundledNeighbors[id.toUpperCase()] ?? [],
  findShortestPath: (from, to) =>
    fixture.shortestPaths[`${from}|${to}`] ?? fixture.shortestPaths[`${to}|${from}`],
};
export const encodeAddress = address => address?.encoded;
export const storagesStore = { getByAddressableId: () => [], getById: id => fixture.stores[id] };
export const productionStore = { getBySiteId: id => fixture.production[id] };
export const materialsStore = {
  getByTicker: ticker => fixture.materials[ticker] ?? { weight: 1, volume: 1 },
};
export const cxobStore = {
  getByTicker: id =>
    fixture.supply[id] === undefined ? undefined : { supply: fixture.supply[id] },
};
export const getPlanetBurn = id => fixture.burns[id];
export const getBaseProducts = id => fixture.products[id];
export const comparePlanets = (a, b) => a.localeCompare(b);
export const getBaseStorageAnalysis = site =>
  fixture.analyses[site?.siteId] ?? { suppliesCapDays: Infinity };
export const combinedBaseBill = (id, config) => {
  const bill = fixture.bills[id];
  return { ...(typeof bill === 'function' ? bill(config) : bill) };
};
export const getEntityNaturalIdFromAddress = address => address?.id;
export const getEntityNameFromAddress = address => address?.id;
export const getSystemLineFromAddress = address =>
  address?.lines?.find(line => line.type === 'SYSTEM') ??
  (address?.systemId ? { type: 'SYSTEM', entity: { naturalId: address.systemId } } : undefined);
export const gameNow = () => 1_000_000;
export const orbitVersion = ref(0);
export const predictPosition = id =>
  fixture.bodyPositions[id?.toUpperCase()] ?? fixture.bodyPositions[id];
export const windows = [];
export const showBuffer = async (command, options) => {
  windows.push({ command, options });
};
export const onApiMessage = () => {};
// 回执通道与真实 api-messages 同语义：航线 socket 靠它判断每条请求有没有到服务端。
const ackHandlers = [];
export const onActionAck = handler => {
  ackHandlers.push(handler);
};
export function dispatchActionAck(ack) {
  for (const handler of ackHandlers) {
    handler(ack);
  }
}
// 强制通道按真实 api-messages 的注册/派发语义实现：航线 socket 写入靠它收响应。
const forceHandlers = new Map();
export const onApiMessageForce = handlers => {
  for (const type of Object.keys(handlers)) {
    const list = forceHandlers.get(type) ?? [];
    list.push(handlers[type]);
    forceHandlers.set(type, list);
  }
};
export function dispatchForce(message) {
  let changed = false;
  for (const handler of forceHandlers.get(message.type) ?? []) {
    if (handler(message.data, message.actionId)) {
      changed = true;
    }
  }
  return changed;
}
export const companyContextId = { value: 'CTX' };
export const userDataStore = reactive({ companyId: '' });
// 客户端→服务器的请求按原样录下，供报文断言；真实发送在这里不发生。
export const socketMessages = [];
export function sendServerMessage(message) {
  socketMessages.push(message);
  return true;
}
export const resolveEntity = async naturalId => fixture.addresses[naturalId];
export const sleep = () => Promise.resolve();
export const estimation = {
  calls: [],
  pending: null,
  result: null,
  matrixCalls: [],
  matrixPending: null,
  matrixResult: null,
};
export async function estimateChainFlightTimes(input) {
  estimation.calls.push(input);
  if (estimation.pending !== null) {
    return estimation.pending;
  }
  if (estimation.result !== null) {
    return estimation.result(input);
  }
  return { ok: false, legs: [], totalHours: 0, approximatedLegs: 0 };
}
export async function estimateChainFlightTimeMatrix(input) {
  estimation.matrixCalls.push(input);
  if (estimation.matrixPending !== null) {
    return estimation.matrixPending;
  }
  if (estimation.matrixResult !== null) {
    return estimation.matrixResult(input);
  }
  return { ok: false, hours: {}, error: '未配置耗时矩阵桩' };
}
export async function findOptimalFlightTimeOrder(input) {
  estimation.matrixCalls.push(input);
  if (estimation.matrixPending !== null) {
    return estimation.matrixPending;
  }
  if (estimation.matrixResult !== null) {
    return estimation.matrixResult(input);
  }
  return { ok: false, order: [], totalHours: 0, hours: {}, error: '未配置最优飞行时间桩' };
}
export const fixed0 = n => String(Math.round(n));
export const fixed02 = n => String(Math.round(n * 100) / 100);
export const getInvStore = () => undefined;
export const tilesStore = {};
