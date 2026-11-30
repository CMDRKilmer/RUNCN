import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';

export interface RecipeOption {
  id: string;
  building: string;
  recipe: FioRecipe;
  output: number;
}

export function indexRecipes(buildings: FioBuilding[]) {
  const result = new Map<string, RecipeOption[]>();
  for (const building of buildings) {
    for (const [index, recipe] of building.Recipes.entries()) {
      const outputs = new Map<string, number>();
      for (const item of recipe.Outputs) {
        if (item.CommodityTicker && item.Amount > 0) {
          outputs.set(item.CommodityTicker, (outputs.get(item.CommodityTicker) ?? 0) + item.Amount);
        }
      }
      for (const [ticker, produced] of outputs) {
        const ownInput = recipe.Inputs.reduce(
          (total, x) => total + (x.CommodityTicker === ticker ? x.Amount : 0),
          0,
        );
        if (produced <= ownInput) {
          continue;
        }
        const option = {
          id: `${building.Ticker}-${index}`,
          building: building.Ticker,
          recipe,
          output: produced - ownInput,
        };
        const found = result.get(ticker) ?? [];
        found.push(option);
        result.set(ticker, found);
      }
    }
  }
  return result;
}

export function breakDownRecipe(
  ticker: string,
  quantity: number,
  recipes: ReadonlyMap<string, RecipeOption[]>,
  choices: Readonly<Record<string, string>>,
) {
  const selected = new Map<string, RecipeOption | undefined>();
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const cycles = new Set<string>();
  const order: string[] = [];

  function visit(material: string) {
    if (visiting.has(material)) {
      const path = [...visiting];
      for (const active of path.slice(path.indexOf(material))) {
        cycles.add(active);
      }
      return;
    }
    if (visited.has(material)) {
      return;
    }
    visiting.add(material);
    const options = recipes.get(material) ?? [];
    const choice = choices[material];
    const option =
      choice === 'buy' ? undefined : (options.find(x => x.id === choice) ?? options[0]);
    selected.set(material, option);
    for (const item of option?.recipe.Inputs ?? []) {
      if (item.CommodityTicker && item.CommodityTicker !== material && item.Amount > 0) {
        visit(item.CommodityTicker);
      }
    }
    visiting.delete(material);
    visited.add(material);
    order.push(material);
  }

  visit(ticker);
  const needs = new Map([[ticker, quantity]]);
  const purchases = new Map<string, number>();
  const rows = order.reverse().map(material => {
    const needed = needs.get(material) ?? 0;
    const option = selected.get(material);
    const batches = option ? Math.ceil(needed / option.output) : 0;
    if (!option) {
      purchases.set(material, Math.ceil(needed));
    } else {
      for (const item of option.recipe.Inputs) {
        if (!item.CommodityTicker || item.Amount <= 0) {
          continue;
        }
        if (item.CommodityTicker === material) {
          purchases.set(material, (purchases.get(material) ?? 0) + Math.ceil(item.Amount));
          continue;
        }
        needs.set(
          item.CommodityTicker,
          (needs.get(item.CommodityTicker) ?? 0) + item.Amount * batches,
        );
      }
    }
    return { material, needed, option, batches };
  });
  return {
    rows,
    cycles: [...cycles],
    purchases: [...purchases].filter(([, amount]) => amount > 0),
  };
}
