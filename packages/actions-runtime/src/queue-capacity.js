import { DURABLE_MAX_BYTES, DURABLE_MAX_ENTRIES, QUEUE_MAX_BYTES, QUEUE_MAX_ENTRIES } from './constants.js';

const account = (row) => JSON.stringify([
  row.owner?.tenantId ?? row.envelope?.identity?.tenantId,
  row.owner?.accountType, row.owner?.accountId, row.owner?.person
].map((part) => String(part ?? '')));

export function queueCapacity(rows, input) {
  const durable = input.durable === true;
  const owner = durable ? account(input) : null;
  const entriesCap = durable ? DURABLE_MAX_ENTRIES : QUEUE_MAX_ENTRIES;
  const bytesCap = durable ? DURABLE_MAX_BYTES : QUEUE_MAX_BYTES;
  let entries = 0;
  let bytes = 0;
  for (const row of rows) {
    if ((row.durable === true) !== durable) continue;
    if (durable ? account(row) !== owner : row.sourceMpId !== input.sourceMpId) continue;
    entries += 1;
    bytes += row.bytes || 0;
  }
  return {
    entries, bytes, entriesCap, bytesCap,
    full: entries >= entriesCap || bytes + (input.bytes || 0) > bytesCap,
    nearLimit: entries >= entriesCap * 0.8 || bytes >= bytesCap * 0.8
  };
}
