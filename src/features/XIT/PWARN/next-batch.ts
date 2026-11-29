interface BatchEvent {
  time: number;
  kind: 'completion' | 'queue';
  lineId: string;
  materials: PrunApi.MaterialAmount[];
}

export function findNextBatchShortages(
  lines: PrunApi.ProductionLine[],
  stock: ReadonlyMap<string, number>,
  now: number,
) {
  const events: BatchEvent[] = [];
  for (const line of lines) {
    const active = line.orders.filter(x => x.started !== null && !x.halted);
    for (const order of active) {
      const completion = order.completion?.timestamp;
      if (completion !== undefined && Number.isFinite(completion) && completion >= now) {
        events.push({
          time: completion,
          kind: 'completion',
          lineId: line.id,
          materials: order.outputs,
        });
      }
    }

    const queued = line.orders.find(x => x.started === null);
    if (queued === undefined || line.capacity <= 0) {
      continue;
    }
    const firstFree =
      active.length < line.capacity
        ? now
        : Math.min(...active.map(x => x.completion?.timestamp ?? Infinity));
    if (Number.isFinite(firstFree)) {
      events.push({
        time: Math.max(now, firstFree),
        kind: 'queue',
        lineId: line.id,
        materials: queued.inputs,
      });
    }
  }

  events.sort((a, b) => {
    const byTime = a.time - b.time;
    if (byTime !== 0 || a.kind === b.kind) {
      return byTime;
    }
    return a.kind === 'completion' ? -1 : 1;
  });
  const available = new Map(stock);
  const shortages: {
    lineId: string;
    time: number;
    materials: { ticker: string; needed: number; missing: number }[];
  }[] = [];
  for (const event of events) {
    const amounts = new Map<string, number>();
    for (const { material, amount } of event.materials) {
      amounts.set(material.ticker, (amounts.get(material.ticker) ?? 0) + amount);
    }
    if (event.kind === 'completion') {
      for (const [ticker, amount] of amounts) {
        available.set(ticker, (available.get(ticker) ?? 0) + amount);
      }
      continue;
    }

    const missing: { ticker: string; needed: number; missing: number }[] = [];
    for (const [ticker, needed] of amounts) {
      const shortfall = needed - (available.get(ticker) ?? 0);
      if (shortfall > 0) {
        missing.push({ ticker, needed, missing: shortfall });
      }
    }
    if (missing.length > 0) {
      shortages.push({ lineId: event.lineId, time: event.time, materials: missing });
      continue;
    }
    for (const [ticker, needed] of amounts) {
      available.set(ticker, (available.get(ticker) ?? 0) - needed);
    }
  }
  return shortages;
}
