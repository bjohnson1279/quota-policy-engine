import { setTimeout as sleep } from 'node:timers/promises';
import { RedisQuotaStateStore } from '../../src/infrastructure/state/index.js';
import { describeStateStoreContract } from './state-store-contract.js';

// Runs against a real Redis when REDIS_URL is set (CI starts one); skipped otherwise.
const url = process.env.REDIS_URL;

describeStateStoreContract(
  'redis',
  async () => ({
    store: new RedisQuotaStateStore({ url: url!, keyPrefix: 'qpe:test:' }),
    elapse: (ms) => sleep(ms),
  }),
  { skip: !url },
);
