import type { ThrottlerStorage } from '@nestjs/throttler';
// The named export only exists since 5.2.5.
import Redis, { type Cluster, type RedisOptions } from 'ioredis';

/**
 * Counts the hits of a fixed window. The keys are the same as those of
 * @nest-lab/throttler-storage-redis, so both can run during a deployment.
 */
const SCRIPT = `
local hitKey, blockKey = KEYS[1], KEYS[2]
local ttl, limit, blockDuration = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])

-- Requests during a block are not counted, so they can't cause the next one.
local blockExpire = redis.call('PTTL', blockKey)
if blockExpire > 0 then
  return { tonumber(redis.call('GET', blockKey)), blockExpire, 1, blockExpire }
end

local hits = tonumber(redis.call('GET', hitKey) or 0)
local expire = redis.call('PTTL', hitKey)

-- Without a block duration, requests are rejected until the window ends.
if blockDuration <= 0 and hits >= limit and expire > 0 then
  return { hits + 1, expire, 1, expire }
end

-- A key can still exist in its last millisecond.
if expire <= 0 then
  redis.call('DEL', hitKey)
end
hits = redis.call('INCR', hitKey)
if expire <= 0 then
  redis.call('PEXPIRE', hitKey, ttl)
  expire = ttl
end

if hits <= limit then
  return { hits, expire, 0, 0 }
end
if blockDuration <= 0 then
  return { hits, expire, 1, expire }
end

-- The count starts again after the block.
redis.call('SET', blockKey, hits, 'PX', blockDuration)
redis.call('DEL', hitKey)
return { hits, blockDuration, 1, blockDuration }
`;

const COMMAND = 'nestThrottlerIncrement';
type Result = [totalHits: number, timeToExpire: number, isBlocked: number, timeToBlockExpire: number];
type Increment = (hitKey: string, blockKey: string, ttl: number, limit: number, blockDuration: number) => Promise<Result>;

const toSeconds = (milliseconds: number) => Math.ceil(milliseconds / 1000);

/** An injection token and its type, as in @nest-lab/throttler-storage-redis. */
export interface ThrottlerStorageRedis {
  redis: Redis | Cluster;
  increment: ThrottlerStorage['increment'];
}
export const ThrottlerStorageRedis = Symbol('ThrottlerStorageRedis');

/** Shares the counters of @nestjs/throttler between instances, in Redis. */
export class ThrottlerStorageRedisService implements ThrottlerStorageRedis {
  readonly redis: Redis | Cluster;
  /** Whether the connection was opened here, and is closed with the application. */
  readonly disconnectRequired: boolean;

  constructor(redis?: Redis | Cluster);
  constructor(options?: RedisOptions);
  constructor(url?: string, options?: RedisOptions);
  constructor(connection?: Redis | Cluster | RedisOptions | string, options: RedisOptions = {}) {
    // Not `instanceof`, because the application can have its own copy of ioredis.
    if (connection && typeof connection === 'object' && 'defineCommand' in connection) {
      this.redis = connection;
      this.disconnectRequired = false;
    } else {
      this.redis = typeof connection === 'string' ? new Redis(connection, options) : new Redis({ ...connection, ...options });
      this.disconnectRequired = true;
    }
    this.redis.defineCommand(COMMAND, { numberOfKeys: 2, lua: SCRIPT });
  }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string) {
    // The braces keep both keys in the same slot of a cluster.
    const prefix = `{${key}:${throttlerName}}`;
    const redis = this.redis as unknown as Record<typeof COMMAND, Increment>;
    // Redis only takes whole milliseconds.
    const result = await redis[COMMAND](`${prefix}:hits`, `${prefix}:blocked`, Math.ceil(ttl), limit, Math.ceil(blockDuration));
    // With the option `stringNumbers`, ioredis returns strings.
    const [totalHits, timeToExpire, isBlocked, timeToBlockExpire] = result.map(Number) as Result;
    return {
      totalHits,
      timeToExpire: toSeconds(timeToExpire),
      isBlocked: isBlocked === 1,
      timeToBlockExpire: toSeconds(timeToBlockExpire),
    };
  }

  onModuleDestroy() {
    if (this.disconnectRequired) this.redis.disconnect();
  }
}
