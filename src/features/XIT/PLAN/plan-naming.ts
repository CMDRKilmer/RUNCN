import { planetsStore } from '@src/infrastructure/prun-api/data/planets';

export function planetNaturalId(input: string | undefined) {
  const value = (input ?? '').trim();
  if (!value) {
    return '';
  }
  return planetsStore.find(value)?.naturalId ?? value;
}

export function planetToken(input: string | undefined) {
  return planetNaturalId(input).replace(/[\s_]+/g, '-');
}
