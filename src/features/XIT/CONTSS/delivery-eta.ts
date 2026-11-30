import { calculateDeadline } from '@src/core/balance/contract-conditions';
import { findShipmentLocation, type ShipmentIndex } from '@src/core/contract-shipment';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';

export function getDeliveryEstimates(
  contract: PrunApi.Contract,
  index: ShipmentIndex,
  now: number,
) {
  if (
    contract.status !== 'CLOSED' &&
    contract.status !== 'PARTIALLY_FULFILLED' &&
    contract.status !== 'DEADLINE_EXCEEDED'
  ) {
    return [];
  }
  return contract.conditions.flatMap(condition => {
    if (
      condition.type !== 'DELIVERY_SHIPMENT' ||
      condition.party !== contract.party ||
      condition.status === 'FULFILLED' ||
      condition.status === 'VIOLATED' ||
      !condition.shipmentItemId
    ) {
      return [];
    }

    const ship = findShipmentLocation(condition.shipmentItemId, index)?.ship;
    const flight = flightsStore.getById(ship?.flightId);
    const destination = getEntityNaturalIdFromAddress(condition.destination);
    if (
      !ship ||
      !flight ||
      flight.aborted ||
      flight.shipId !== ship.id ||
      !destination ||
      getEntityNaturalIdFromAddress(flight.destination) !== destination
    ) {
      return [];
    }

    const arrival = flight.arrival.timestamp;
    const deadline = calculateDeadline(contract, condition);
    if (!Number.isFinite(arrival) || !Number.isFinite(deadline) || arrival < now) {
      return [];
    }

    return [{ id: condition.id, margin: deadline - arrival, ship: ship.name || ship.registration }];
  });
}
