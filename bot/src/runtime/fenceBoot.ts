import { BackupStorage, type Config, type Logger } from '@avc/core';
import { HealthServer, type HealthReport } from '../ops/health.js';
import { COMMIT, VERSION } from '../version.js';
import { Fence } from './fence.js';

/**
 * Bound on one marker request, retries included. Under the fence's own read
 * timeout, so the request is abandoned at the client before the loop gives up
 * on it.
 */
const MARKER_REQUEST_TIMEOUT_MS = 8_000;

export interface PassFenceDeps {
  config: Config;
  logger: Logger;
  /** The database pool, for `pg_is_in_recovery()`. Already created, not yet migrated. */
  pool: { query: (text: string) => Promise<unknown> };
  closeDb: () => Promise<void>;
  /** Test seam. Defaults to reading the configured object from the configured bucket. */
  readMarker?: () => Promise<string>;
  /** Test seam: the port the fenced health server bound. */
  onListen?: (port: number) => void;
  /** Test seams for the boot intervals. */
  bootMarkerIntervalMs?: number;
  bootRecoveryIntervalMs?: number;
}

/**
 * Holds boot until the fence passes, or returns at once when there is no
 * fence. Runs before migrations and before gateway login.
 *
 * **Unconfigured, this does nothing at all**: no early health server, no
 * query, no storage client. That is every self-host.
 *
 * Configured, the process stays up while it waits, with its config loaded and
 * the pool open, so a container started ahead of a switchover proceeds within
 * about a second of the last condition becoming true. `/health` answers 503
 * with `reason: "fenced"` meanwhile, and `/diagnostics` (behind the usual
 * token) carries the fence's state. That server is closed before this returns,
 * so the normal one can bind the port later in boot.
 *
 * A signal while waiting exits 0 straight away: there is nothing to drain.
 */
export async function passFence(deps: PassFenceDeps): Promise<Fence | undefined> {
  const { config, logger } = deps;
  const fenceConfig = config.fence;
  if (!fenceConfig) return undefined;

  let readMarker = deps.readMarker;
  if (!readMarker) {
    const storage = new BackupStorage({
      endpoint: fenceConfig.endpoint,
      region: fenceConfig.region,
      bucket: fenceConfig.bucket,
      accessKeyId: fenceConfig.accessKeyId,
      secretAccessKey: fenceConfig.secretAccessKey,
    });
    readMarker = () =>
      storage.getText(fenceConfig.objectKey, {
        abortSignal: AbortSignal.timeout(MARKER_REQUEST_TIMEOUT_MS),
      });
  }

  const fence = new Fence({
    node: fenceConfig.node,
    assumeActive: fenceConfig.assumeActive,
    intervalMs: fenceConfig.intervalMs,
    readMarker,
    readInRecovery: async () => {
      const result = (await deps.pool.query('SELECT pg_is_in_recovery() AS in_recovery')) as {
        rows?: { in_recovery?: unknown }[];
      };
      const value = result.rows?.[0]?.in_recovery;
      if (typeof value !== 'boolean') throw new Error('pg_is_in_recovery() returned no boolean');
      return value;
    },
    logger: logger.child({ component: 'fence' }),
    ...(deps.bootMarkerIntervalMs !== undefined
      ? { bootMarkerIntervalMs: deps.bootMarkerIntervalMs }
      : {}),
    ...(deps.bootRecoveryIntervalMs !== undefined
      ? { bootRecoveryIntervalMs: deps.bootRecoveryIntervalMs }
      : {}),
  });

  const health = new HealthServer({
    port: config.httpPort,
    logger,
    diagnosticsToken: config.diagnosticsToken,
    health: (): HealthReport => fencedHealthReport(config, fence),
    diagnostics: () => ({
      instanceId: config.instanceId,
      version: VERSION,
      commit: COMMIT,
      claimedShards: [],
      totalShards: config.totalShards,
      expectedInstances: config.expectedInstances,
      queueDepth: 0,
      trippedCircuits: 0,
      queues: [],
      recentErrors: [],
      paused: false,
      runtimeFlags: {},
      sweepEnabled: false,
      billing: null,
      ai: null,
      backup: { enabled: false },
      problems: {},
      topgg: { configured: false },
      supporterRoles: { enabled: false },
      fence: { ...fence.stats },
    }),
  });
  await health.start();
  if (health.boundPort !== undefined) deps.onListen?.(health.boundPort);

  const onSignal = (signal: NodeJS.Signals): void => {
    logger.info({ signal }, 'signal while fenced, exiting');
    fence.stop();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  let passed: boolean;
  try {
    passed = await fence.waitUntilActive();
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
  await health.stop().catch((err: unknown) => {
    logger.warn({ err }, 'fenced health server did not close cleanly');
  });

  if (!passed) {
    await deps.closeDb().catch(() => {});
    process.exit(0);
  }
  return fence;
}

/** `/health` while waiting at the fence: down, with the reason and what is missing. */
export function fencedHealthReport(config: Config, fence: Fence): HealthReport {
  return {
    status: 'down',
    reason: 'fenced',
    waitingFor: fence.waitingFor(),
    subsystems: { gateway: 'down', leases: 'down', db: fence.dbStatus },
    version: VERSION,
    commit: COMMIT,
    instanceId: config.instanceId,
  };
}
