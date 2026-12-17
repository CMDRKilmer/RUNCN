interface FlightRouteStar {
  naturalId: string;
  systemId: string;
  position: { x: number; y: number; z: number };
  connections?: readonly string[];
}

interface FlightRouteLeg<Gateway> {
  from: string;
  to: string;
  gate?: Gateway;
}

interface FlightRouteCandidate<Gateway> {
  id: string;
  hops: number;
  gatewayHops: number;
  distance: number;
  parent?: FlightRouteCandidate<Gateway>;
  leg?: FlightRouteLeg<Gateway>;
}

function reconstructLegs<Gateway>(goal: FlightRouteCandidate<Gateway>): FlightRouteLeg<Gateway>[] {
  const legs: FlightRouteLeg<Gateway>[] = [];
  let cursor: FlightRouteCandidate<Gateway> | undefined = goal;
  while (cursor?.leg !== undefined) {
    legs.push(cursor.leg);
    cursor = cursor.parent;
  }
  legs.reverse();
  return legs;
}

export function createFlightRouteFinder<Gateway>(
  stars: readonly FlightRouteStar[],
  gatewayLegs: readonly (FlightRouteLeg<Gateway> & { gate: Gateway })[],
  preference: 'LEAST_JUMPS' | 'SHORTEST_FTL',
) {
  const compare = (a: FlightRouteCandidate<Gateway>, b: FlightRouteCandidate<Gateway>) => {
    if (preference === 'LEAST_JUMPS') {
      if (a.hops !== b.hops) {
        return a.hops - b.hops;
      }
      if (a.gatewayHops !== b.gatewayHops) {
        return a.gatewayHops - b.gatewayHops;
      }
    }
    return a.distance - b.distance;
  };
  const starsByName = new Map<string, FlightRouteStar>();
  const namesById = new Map<string, string>();
  for (const star of stars) {
    starsByName.set(star.naturalId, star);
    namesById.set(star.systemId, star.naturalId);
  }
  const gatewaysByOrigin = new Map<string, FlightRouteLeg<Gateway>[]>();
  for (const leg of gatewayLegs) {
    const group = gatewaysByOrigin.get(leg.from);
    if (group === undefined) {
      gatewaysByOrigin.set(leg.from, [leg]);
    } else {
      group.push(leg);
    }
  }

  // Caches single-source Dijkstra trees by origin system so querying all targets from `from`
  // only traverses the star graph once per unique origin.
  const trees = new Map<string, Map<string, FlightRouteCandidate<Gateway>>>();

  const buildTree = (from: string) => {
    const departure: FlightRouteCandidate<Gateway> = {
      id: from,
      hops: 0,
      gatewayHops: 0,
      distance: 0,
    };
    const heap: FlightRouteCandidate<Gateway>[] = [departure];
    const pushHeap = (item: FlightRouteCandidate<Gateway>) => {
      heap.push(item);
      let idx = heap.length - 1;
      while (idx > 0) {
        const parentIdx = (idx - 1) >> 1;
        if (compare(heap[idx]!, heap[parentIdx]!) >= 0) {
          break;
        }
        const tmp = heap[parentIdx]!;
        heap[parentIdx] = heap[idx]!;
        heap[idx] = tmp;
        idx = parentIdx;
      }
    };
    const popHeap = () => {
      const top = heap[0]!;
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        let idx = 0;
        const len = heap.length;
        while (true) {
          const left = (idx << 1) + 1;
          const right = left + 1;
          let smallest = idx;
          if (left < len && compare(heap[left]!, heap[smallest]!) < 0) {
            smallest = left;
          }
          if (right < len && compare(heap[right]!, heap[smallest]!) < 0) {
            smallest = right;
          }
          if (smallest === idx) {
            break;
          }
          const tmp = heap[idx]!;
          heap[idx] = heap[smallest]!;
          heap[smallest] = tmp;
          idx = smallest;
        }
      }
      return top;
    };

    const best = new Map([[from, departure]]);
    while (heap.length > 0) {
      const current = popHeap();
      const { id } = current;
      if (current !== best.get(id)) {
        continue;
      }
      const star = starsByName.get(id);
      if (star === undefined) {
        continue;
      }
      const relax = (leg: FlightRouteLeg<Gateway>) => {
        const next = starsByName.get(leg.to);
        if (next === undefined) {
          return;
        }
        const a = star.position;
        const b = next.position;
        const distance = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) / 12;
        if (!Number.isFinite(distance)) {
          throw new RangeError('星图缺少有效跃迁距离');
        }
        const candidate: FlightRouteCandidate<Gateway> = {
          id: leg.to,
          hops: current.hops + 1,
          gatewayHops: current.gatewayHops + Number(leg.gate !== undefined),
          distance: current.distance + distance,
          parent: current,
          leg,
        };
        const earlier = best.get(leg.to);
        if (earlier === undefined || compare(candidate, earlier) < 0) {
          best.set(leg.to, candidate);
          pushHeap(candidate);
        }
      };
      if (star.connections !== undefined) {
        for (const systemId of star.connections) {
          const name = namesById.get(systemId);
          if (name !== undefined) {
            relax({ from: id, to: name });
          }
        }
      }
      const gates = gatewaysByOrigin.get(id);
      if (gates !== undefined) {
        for (const leg of gates) {
          relax(leg);
        }
      }
    }
    return best;
  };

  return (from: string, to: string): FlightRouteLeg<Gateway>[] | undefined => {
    if (from === to) {
      return [];
    }
    let tree = trees.get(from);
    if (tree === undefined) {
      tree = buildTree(from);
      trees.set(from, tree);
    }
    const goal = tree.get(to);
    return goal === undefined ? undefined : reconstructLegs(goal);
  };
}

export function findFlightRoute<Gateway>(
  stars: readonly FlightRouteStar[],
  gatewayLegs: readonly (FlightRouteLeg<Gateway> & { gate: Gateway })[],
  from: string,
  to: string,
  preference: 'LEAST_JUMPS' | 'SHORTEST_FTL',
) {
  const compare = (a: FlightRouteCandidate<Gateway>, b: FlightRouteCandidate<Gateway>) => {
    if (preference === 'LEAST_JUMPS') {
      if (a.hops !== b.hops) {
        return a.hops - b.hops;
      }
      if (a.gatewayHops !== b.gatewayHops) {
        return a.gatewayHops - b.gatewayHops;
      }
    }
    return a.distance - b.distance;
  };
  const starsByName = new Map<string, FlightRouteStar>();
  const namesById = new Map<string, string>();
  for (const star of stars) {
    starsByName.set(star.naturalId, star);
    namesById.set(star.systemId, star.naturalId);
  }
  const gatewaysByOrigin = new Map<string, FlightRouteLeg<Gateway>[]>();
  for (const leg of gatewayLegs) {
    const group = gatewaysByOrigin.get(leg.from);
    if (group === undefined) {
      gatewaysByOrigin.set(leg.from, [leg]);
    } else {
      group.push(leg);
    }
  }

  const departure: FlightRouteCandidate<Gateway> = {
    id: from,
    hops: 0,
    gatewayHops: 0,
    distance: 0,
  };
  const heap: FlightRouteCandidate<Gateway>[] = [departure];
  const pushHeap = (item: FlightRouteCandidate<Gateway>) => {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      if (compare(heap[idx], heap[parentIdx]) >= 0) {
        break;
      }
      const tmp = heap[parentIdx];
      heap[parentIdx] = heap[idx];
      heap[idx] = tmp;
      idx = parentIdx;
    }
  };
  const popHeap = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let idx = 0;
      const len = heap.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && compare(heap[left], heap[smallest]) < 0) {
          smallest = left;
        }
        if (right < len && compare(heap[right], heap[smallest]) < 0) {
          smallest = right;
        }
        if (smallest === idx) {
          break;
        }
        const tmp = heap[idx];
        heap[idx] = heap[smallest];
        heap[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  };

  const best = new Map([[from, departure]]);
  while (heap.length > 0) {
    const current = popHeap();
    const { id } = current;
    if (current !== best.get(id)) {
      continue;
    }
    if (id === to) {
      return reconstructLegs(current);
    }
    const star = starsByName.get(id);
    if (star === undefined) {
      continue;
    }
    const relax = (leg: FlightRouteLeg<Gateway>) => {
      const next = starsByName.get(leg.to);
      if (next === undefined) {
        return;
      }
      const a = star.position;
      const b = next.position;
      const distance = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) / 12;
      if (!Number.isFinite(distance)) {
        throw new RangeError('星图缺少有效跃迁距离');
      }
      const candidate: FlightRouteCandidate<Gateway> = {
        id: leg.to,
        hops: current.hops + 1,
        gatewayHops: current.gatewayHops + Number(leg.gate !== undefined),
        distance: current.distance + distance,
        parent: current,
        leg,
      };
      const earlier = best.get(leg.to);
      if (earlier === undefined || compare(candidate, earlier) < 0) {
        best.set(leg.to, candidate);
        pushHeap(candidate);
      }
    };
    if (star.connections !== undefined) {
      for (const systemId of star.connections) {
        const name = namesById.get(systemId);
        if (name !== undefined) {
          relax({ from: id, to: name });
        }
      }
    }
    const gates = gatewaysByOrigin.get(id);
    if (gates !== undefined) {
      for (const leg of gates) {
        relax(leg);
      }
    }
  }
  return undefined;
}
