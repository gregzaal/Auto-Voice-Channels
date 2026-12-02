import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@avc/core';
import { passFence } from './fenceBoot.js';
import { fakeLogger } from './testUtils.js';

const baseEnv = {
  DISCORD_TOKEN: 'token',
  CLIENT_ID: 'client',
  DATABASE_URL: 'postgres://localhost/avc',
  HTTP_PORT: '0',
};

const fenceEnv = {
  FENCE_S3_ENDPOINT: 'https://s3.example.com',
  FENCE_S3_REGION: 'us-west-002',
  FENCE_S3_BUCKET: 'fence-bucket',
  FENCE_S3_ACCESS_KEY_ID: 'key-id',
  FENCE_S3_SECRET_ACCESS_KEY: 'secret',
  FENCE_OBJECT_KEY: 'active.json',
  FENCE_NODE: 'node-a',
};

function pool(inRecovery: () => boolean) {
  return {
    query: vi.fn(async () => ({ rows: [{ in_recovery: inRecovery() }] })),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('passFence', () => {
  /**
   * Self-hosters never configure a fence, and for them nothing may change: no
   * early health server, no database query, no storage client.
   */
  it('does nothing at all when the fence is not configured', async () => {
    const config = loadConfig(baseEnv);
    const db = pool(() => false);
    const readMarker = vi.fn();
    const onListen = vi.fn();
    const result = await passFence({
      config,
      logger: fakeLogger(),
      pool: db,
      closeDb: async () => {},
      readMarker,
      onListen,
    });
    expect(result).toBeUndefined();
    expect(db.query).not.toHaveBeenCalled();
    expect(readMarker).not.toHaveBeenCalled();
    expect(onListen).not.toHaveBeenCalled();
  });

  it('serves /health as 503 fenced while waiting, then closes it and returns the fence', async () => {
    const config = loadConfig({ ...baseEnv, ...fenceEnv });
    let active = 'node-b';
    let port: number | undefined;
    const done = passFence({
      config,
      logger: fakeLogger(),
      pool: pool(() => false),
      closeDb: async () => {},
      readMarker: async () => JSON.stringify({ active, epoch: 2 }),
      onListen: (p) => (port = p),
      bootMarkerIntervalMs: 50,
      bootRecoveryIntervalMs: 20,
    });

    await vi.waitFor(() => expect(port).toBeDefined());
    await vi.waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        status: 'down',
        reason: 'fenced',
        waitingFor: ['marker'],
        subsystems: { gateway: 'down', leases: 'down', db: 'up' },
      });
    });

    active = 'node-a';
    const fence = await done;
    expect(fence?.stats.state).toBe('serving');
    // The port is free again for the real health server.
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    fence?.stop();
  });

  it('reports the database as down while it cannot be asked', async () => {
    const config = loadConfig({ ...baseEnv, ...fenceEnv });
    let port: number | undefined;
    let reachable = false;
    const done = passFence({
      config,
      logger: fakeLogger(),
      pool: {
        query: async () => {
          if (!reachable) throw new Error('connection refused');
          return { rows: [{ in_recovery: false }] };
        },
      },
      closeDb: async () => {},
      readMarker: async () => JSON.stringify({ active: 'node-a', epoch: 1 }),
      onListen: (p) => (port = p),
      bootMarkerIntervalMs: 50,
      bootRecoveryIntervalMs: 20,
    });
    await vi.waitFor(() => expect(port).toBeDefined());
    await vi.waitFor(async () => {
      const body = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        subsystems: { db: string };
        waitingFor: string[];
      };
      expect(body.subsystems.db).toBe('down');
      expect(body.waitingFor).toEqual(['writable']);
    });
    reachable = true;
    const fence = await done;
    fence?.stop();
  });
});
