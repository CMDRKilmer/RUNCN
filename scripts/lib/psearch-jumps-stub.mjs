// 测试用 routesStore 替身，服务 scripts/verify-psearch-jumps.mjs。
// 仅提供可注入的无向邻接表与 version；BFS 距离计算与起点解析保留真实 psearch-jumps.ts。
const neighbors = new Map();
let version = 0;

function addEdge(a, b) {
  const ka = a.toUpperCase();
  const kb = b.toUpperCase();
  if (ka === kb) {
    return;
  }
  if (!neighbors.has(ka)) {
    neighbors.set(ka, new Set());
  }
  if (!neighbors.has(kb)) {
    neighbors.set(kb, new Set());
  }
  neighbors.get(ka).add(kb);
  neighbors.get(kb).add(ka);
}

export function stubReset() {
  neighbors.clear();
  version++;
}

export function stubLoadGraph(graph) {
  neighbors.clear();
  for (const [sys, list] of Object.entries(graph)) {
    for (const next of list) {
      addEdge(sys, next);
    }
  }
  version++;
}

export function stubAddEdge(a, b) {
  addEdge(a, b);
  version++;
}

export const routesStore = {
  get version() {
    return version;
  },
  getNeighbors(systemNaturalId) {
    return [...(neighbors.get(systemNaturalId.toUpperCase()) ?? [])];
  },
};
