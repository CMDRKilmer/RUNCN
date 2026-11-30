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
    if (line.capacity <= 0) {
      continue;
    }
    let active = 0;
    let firstCompletion = Infinity;
    let nextRecurring: PrunApi.ProductionOrder | undefined;
    let recurringReady = Infinity;
    for (const order of line.orders) {
      if (order.started === null || order.halted) {
        continue;
      }
      active++;
      const completion =
        order.completion?.timestamp ??
        order.started.timestamp + (order.duration?.millis ?? Infinity);
      if (!Number.isFinite(completion)) {
        continue;
      }
      firstCompletion = Math.min(firstCompletion, completion);
      if (order.recurring && completion < recurringReady) {
        nextRecurring = order;
        recurringReady = completion;
      }
      if (completion >= now) {
        events.push({
          time: completion,
          kind: 'completion',
          lineId: line.id,
          materials: order.outputs,
        });
      }
    }

    const queued = line.orders.find(x => x.started === null && !x.halted);
    const next = queued ?? nextRecurring;
    const firstFree = active < line.capacity ? now : firstCompletion;
    const start = Math.max(now, firstFree, queued === undefined ? recurringReady : now);
    if (next !== undefined && Number.isFinite(start)) {
      events.push({
        time: start,
        kind: 'queue',
        lineId: line.id,
        materials: next.inputs,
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
