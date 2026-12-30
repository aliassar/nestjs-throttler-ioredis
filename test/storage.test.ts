import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Controller, Get, Module, type INestApplication } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import Redis from 'ioredis';
import { ThrottlerStorageRedisService } from 'nestjs-throttler-ioredis';

// These tests need a Redis server. They only touch keys with this prefix.
const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const keyPrefix = `throttler-test:${process.pid}:`;
const redis = new Redis(URL, { keyPrefix });
const storage = new ThrottlerStorageRedisService(redis);
let id = 0;
const newKey = () => `key-${++id}`;

after(async () => {
  const admin = new Redis(URL);
  const keys = await admin.keys(`${keyPrefix}*`);
  if (keys.length) await admin.del(keys);
  admin.disconnect();
  redis.disconnect();
});

test('counts hits and blocks above the limit', async () => {
  const key = newKey();
  const hit = () => storage.increment(key, 10_000, 2, 5_000, 'default');
  assert.deepEqual(await hit(), { totalHits: 1, timeToExpire: 10, isBlocked: false, timeToBlockExpire: 0 });
  assert.deepEqual(await hit(), { totalHits: 2, timeToExpire: 10, isBlocked: false, timeToBlockExpire: 0 });
  assert.deepEqual(await hit(), { totalHits: 3, timeToExpire: 5, isBlocked: true, timeToBlockExpire: 5 });
  assert.deepEqual(await hit(), { totalHits: 3, timeToExpire: 5, isBlocked: true, timeToBlockExpire: 5 });
});

test('starts a new window after the ttl', async () => {
  const key = newKey();
  const hit = () => storage.increment(key, 150, 1, 150, 'default');
  assert.equal((await hit()).totalHits, 1);
  await sleep(200);
  assert.deepEqual(await hit(), { totalHits: 1, timeToExpire: 1, isBlocked: false, timeToBlockExpire: 0 });
});

test('lets a client in again after the block, even if it kept trying', async () => {
  const key = newKey();
  const hit = async () => (await storage.increment(key, 600, 1, 600, 'default')).isBlocked;
  assert.equal(await hit(), false);
  await sleep(200);
  assert.equal(await hit(), true); // blocked until 800
  await sleep(450);
  assert.equal(await hit(), true); // the first window has ended, the block has not
  await sleep(250);
  assert.equal(await hit(), false);
});

test('starts at zero after a block that is shorter than the window', async () => {
  const key = newKey();
  const hit = () => storage.increment(key, 60_000, 1, 100, 'default');
  await hit();
  assert.equal((await hit()).isBlocked, true);
  await sleep(150);
  assert.deepEqual(await hit(), { totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
});

test('rejects until the window ends when the block duration is 0', async () => {
  const key = newKey();
  const hit = () => storage.increment(key, 300, 1, 0, 'default');
  assert.equal((await hit()).isBlocked, false);
  assert.deepEqual(await hit(), { totalHits: 2, timeToExpire: 1, isBlocked: true, timeToBlockExpire: 1 });
  assert.equal((await hit()).totalHits, 2);
  await sleep(350);
  assert.equal((await hit()).isBlocked, false);
  assert.equal((await storage.increment(newKey(), 300, 0, 0, 'default')).isBlocked, true);
});

test('keeps clients and throttlers apart', async () => {
  const key = newKey();
  await storage.increment(key, 1000, 1, 1000, 'short');
  assert.equal((await storage.increment(key, 1000, 1, 1000, 'long')).totalHits, 1);
  assert.equal((await storage.increment(newKey(), 1000, 1, 1000, 'short')).totalHits, 1);
});

test('blocks with every ioredis option that changes the replies', async () => {
  for (const options of [{ stringNumbers: true }, { enableAutoPipelining: true }]) {
    const other = new ThrottlerStorageRedisService(URL, { keyPrefix, ...options });
    const key = newKey();
    await other.increment(key, 5_000, 1, 5_000, 'default');
    const result = await other.increment(key, 5_000, 1, 5_000, 'default');
    other.onModuleDestroy();
    assert.deepEqual(result, { totalHits: 2, timeToExpire: 5, isBlocked: true, timeToBlockExpire: 5 });
  }
});

test('takes a ttl and a block duration that are not whole numbers', async () => {
  const key = newKey();
  assert.equal((await storage.increment(key, 1000.5, 1, 1000.5, 'default')).totalHits, 1);
  assert.equal((await storage.increment(key, 1000.5, 1, 1000.5, 'default')).isBlocked, true);
});

test('uses options without a URL', () => {
  const lazy = { lazyConnect: true, port: 1234 };
  for (const service of [new ThrottlerStorageRedisService(lazy), new ThrottlerStorageRedisService(undefined, lazy)]) {
    assert.equal((service.redis as Redis).options.port, 1234);
  }
  assert.equal((new ThrottlerStorageRedisService(null as never, { lazyConnect: true }).redis as Redis).options.port, 6379);
});

test('counts parallel requests exactly once each', async () => {
  const key = newKey();
  const results = await Promise.all(Array.from({ length: 200 }, () => storage.increment(key, 5000, 50, 5000, 'default')));
  assert.equal(results.filter(r => !r.isBlocked).length, 50);
});

test('lets every key expire', async () => {
  const key = newKey();
  for (let i = 0; i < 3; i++) await storage.increment(key, 5000, 2, 5000, 'default');
  await storage.increment(newKey(), 5000, 2, 5000, 'default');
  const admin = new Redis(URL);
  for (const name of await admin.keys(`${keyPrefix}*`)) assert.ok((await admin.pttl(name)) !== -1, name);
  admin.disconnect();
});

test('works when Redis has forgotten the script', async () => {
  await redis.script('FLUSH');
  assert.equal((await storage.increment(newKey(), 1000, 1, 1000, 'default')).totalHits, 1);
});

test('only closes a connection that it opened', async () => {
  const own = new ThrottlerStorageRedisService(URL, { keyPrefix });
  assert.equal((await own.increment(newKey(), 1000, 1, 1000, 'default')).totalHits, 1);
  own.onModuleDestroy();
  await assert.rejects(own.redis.ping());
  storage.onModuleDestroy();
  assert.equal(await redis.ping(), 'PONG');
});

test('accepts a client from another copy of ioredis', () => {
  class OtherRedis { commands: string[] = []; defineCommand(name: string) { this.commands.push(name); } }
  const other = new OtherRedis();
  assert.equal(new ThrottlerStorageRedisService(other as unknown as Redis).redis, other as unknown as Redis);
  assert.equal(other.commands.length, 1);
});

describe('in applications', () => {
  @Controller() class AppController { @Get() get() { return 'ok'; } }
  const createModule = () => {
    @Module({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ limit: 3, ttl: 5000 }],
          storage: new ThrottlerStorageRedisService(URL, { keyPrefix: keyPrefix + 'app:' }),
        }),
      ],
      controllers: [AppController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    })
    class AppModule {}
    return AppModule;
  };
  let apps: INestApplication[];

  before(async () => {
    apps = await Promise.all([1, 2].map(async () => {
      const app = await NestFactory.create(createModule(), { logger: false });
      await app.listen(0, '127.0.0.1');
      return app;
    }));
  });
  after(() => Promise.all(apps.map(app => app.close())));

  test('shares the limit between instances', async () => {
    const statuses: number[] = [];
    let last!: Response;
    for (let i = 0; i < 5; i++) {
      last = await fetch(await apps[i % 2]!.getUrl());
      statuses.push(last.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    assert.equal(last.headers.get('retry-after'), '5');
  });
});
