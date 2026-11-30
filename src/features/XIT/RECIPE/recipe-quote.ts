export const RECIPE_QUOTE_PARAM = 'RECIPE';

export const recipeQuoteRef = shallowRef<{
  ticker: string;
  items: { ticker: string; name: string; amount: number }[];
}>();
