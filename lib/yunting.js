import { createHash } from 'node:crypto';

// Signature used by the public Yunting web player.
export function yuntingHeaders(query) {
  const timestamp = Date.now().toString();
  const sign = createHash('md5')
    .update(`${query}&timestamp=${timestamp}&key=f0fc4c668392f9f9a447e48584c214ee`)
    .digest('hex').toUpperCase();
  return {
    sign, timestamp,
    'Content-Type': 'application/json',
    equipmentId: '0000',
    platformCode: 'WEB',
  };
}
