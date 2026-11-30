import {
  getLocationLineFromAddress,
  isPlanetLine,
} from '@src/infrastructure/prun-api/data/addresses';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';

export function correctXitWinv(parts: string[]) {
  if (parts[0].toUpperCase() !== 'XIT' || parts[1]?.toUpperCase() !== 'WINV') {
    return;
  }

  const query = parts.slice(2).join(' ').trim();
  const warehouse = warehousesStore.getByEntityNaturalIdOrName(query);
  if (warehouse !== undefined && isPlanetLine(getLocationLineFromAddress(warehouse.address))) {
    parts.splice(0, parts.length, 'INV', warehouse.storeId);
  }
}
