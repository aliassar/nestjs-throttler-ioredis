# nestjs-throttler-ioredis

Redis storage for [@nestjs/throttler](https://github.com/nestjs/throttler) with [ioredis](https://github.com/redis/ioredis). It shares the rate limits between all instances of your application.

It works with NestJS 11 and 12, and replaces `@nest-lab/throttler-storage-redis`.

## Install

Not on npm yet, the first release follows soon.

```bash
npm install nestjs-throttler-ioredis @nestjs/throttler ioredis
```

## Use

```ts
import { ThrottlerModule } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from 'nestjs-throttler-ioredis';

@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{ limit: 10, ttl: 60_000 }],
      storage: new ThrottlerStorageRedisService('redis://localhost:6379'),
    }),
  ],
})
export class AppModule {}
```

It takes the same arguments as ioredis: a URL, options, or both. Without arguments it connects to `localhost:6379`. The connection is closed with the application, if you call `app.enableShutdownHooks()` or `app.close()`.

You can also pass your own client, for example for a cluster or for a connection that you already have. You close that one yourself.

```ts
new ThrottlerStorageRedisService(new Redis({ host: 'redis', keyPrefix: 'my-app:' }));
new ThrottlerStorageRedisService(new Cluster([{ host: 'redis-1', port: 6379 }]));
```

## Move from @nest-lab/throttler-storage-redis

```diff
-import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
+import { ThrottlerStorageRedisService } from 'nestjs-throttler-ioredis';
```

The class, its arguments and the Redis keys are the same (only `scriptSrc` and `getScriptSrc()` are gone), so old and new instances can share a Redis server while you deploy. Two things behave differently:

- **Requests during a block no longer extend it.** The other package counts them, so a client that retries can be blocked again right after the time in `Retry-After` ([nest-lab#74](https://github.com/jmcdo29/nest-lab/issues/74)).
- **`blockDuration: 0` works.** It rejects requests until the window ends, and causes a Redis error in the other package.

## How it counts

It uses fixed windows, like the other package. A window starts with the first request of a client and lasts for `ttl`. (Without Redis, `@nestjs/throttler` counts each request for its own `ttl`, so results can differ slightly between the two.) The request that goes over the `limit` starts a block of `blockDuration`, which is as long as the `ttl` unless you set it. After the block, the count starts at zero.

Each request is one round trip to Redis, and the counting is done in a Lua script, so parallel requests are never counted wrong.

If Redis can't be reached, requests wait or fail as set in your [ioredis options](https://github.com/redis/ioredis#auto-reconnect), such as `maxRetriesPerRequest` and `enableOfflineQueue`. They are not let through.

## Test

The tests need a Redis server, at `redis://127.0.0.1:6379` or at `REDIS_URL`.

```bash
REDIS_URL=redis://127.0.0.1:6379 npm test
```

## License

MIT
