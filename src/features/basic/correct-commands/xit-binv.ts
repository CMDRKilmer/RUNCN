import { getBaseStoreCommand } from '@src/core/base-store-map';

export function correctXitBinv(parts: string[]) {
  if (parts[0].toUpperCase() !== 'XIT' || parts[1]?.toUpperCase() !== 'BINV') {
    return;
  }

  const command = getBaseStoreCommand(parts.slice(2).join(' '));
  if (command) {
    parts.splice(0, parts.length, ...command.split(' '));
  }
}
