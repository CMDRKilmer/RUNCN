export const RECIPE_QUOTE_PARAM = 'RECIPE';

export interface RecipeQuotePayload {
  /** 单调递增的清单实例标识，用于 CBUY 区分物料代码相同但属于不同方案/批次的采购清单。 */
  quoteId?: number;
  ticker: string;
  items: { ticker: string; name: string; amount: number }[];
}

let nextRecipeQuoteId = 1;

export const recipeQuoteRef = shallowRef<RecipeQuotePayload>();

export function setRecipeQuote(payload: Omit<RecipeQuotePayload, 'quoteId'>): RecipeQuotePayload {
  const next: RecipeQuotePayload = {
    ...payload,
    quoteId: nextRecipeQuoteId++,
  };
  recipeQuoteRef.value = next;
  return next;
}
