import type { Config, Logger, PgNotifier, SettingsCache } from '@avc/core';
import type { Client } from 'discord.js';
import type { GuildDispatcher } from './dispatcher.js';
import type { ShardLeaseManager } from './shardLeaseManager.js';
import type { HealthServer } from '../ops/health.js';
import type { Reconciler } from '../features/voice/index.js';
import type { BillingReconciler, EntitlementGate } from '../features/billing/index.js';
import type { AlertScheduler } from './alertScheduler.js';
import type { TopggScheduler } from './topggScheduler.js';
import type { BackupScheduler } from './backupScheduler.js';
import type { MetricsCollector } from './metricsCollector.js';
import type { SupporterRoles } from '../features/support/supporterRoles.js';

export interface ShutdownDeps {
  logger: Logger;
  config: Config;
  leaseManager: ShardLeaseManager;
  dispatcher: GuildDispatcher;
  reconciler: Reconciler;
  health: HealthServer;
  client: Client;
  settingsCache: SettingsCache;
  notifier: PgNotifier;
  dbPingTimer: ReturnType<typeof setInterval>;
  disposeVoiceGateway: () => void;
  disposeJoinRequests: () => void;
  disposeInteractions: () => void;
  disposeOnboarding: () => void;
  disposeGuildIdentity: () => void;
  /** Undefined when SELF_HOSTED (the job never exists there). */
  billingReconciler: BillingReconciler | undefined;
  backupScheduler: BackupScheduler | undefined;
  /** Undefined unless the supporter-role group is configured (hosted only). */
  supporterRoles: SupporterRoles | undefined;
  /** Unsubscribes the supporter NOTIFY listener. Undefined when unconfigured. */
  disposeSupporterSync: (() => void) | undefined;
  /** Always present: the watcher runs on self-host too. */
  alertScheduler: AlertScheduler;
  /** Absent without a `TOPGG_TOKEN`. */
  topggScheduler: TopggScheduler | undefined;
  /**
   * Stopped early in the drain. A holder rather than the instance itself,
   * because the drain handler has to exist before the supervisor is built (the
   * supervisor's whole action is to call this handler).
   */
  gatewaySupervisor?: { stop: () => void } | undefined;
  /**
   * Ends any in-flight gateway login retry. Optional so a test harness and the
   * self-host path need not supply one.
   */
  stopGatewayLogin?: (() => void) | undefined;
  /** Absent without a fence configured. Its marker checks stop first. */
  fence?: { stop: () => void } | undefined;
  /** The invalid-request counter's window timer. */
  invalidRequests?: { stop: () => void } | undefined;
  /** The event-loop histogram, stopped after the final metrics flush has read it. */
  eventLoopDelay?: { stop: () => void } | undefined;
  /** Always present: the collector runs on self-host too. */
  metricsCollector: MetricsCollector;
  entitlementGate: EntitlementGate;
  closeDb: () => Promise<void>;
}

/**
 * The graceful-drain sequence, ordered so in-flight work finishes before the
 * resources it depends on go away: stop new work (timers/sweep/listeners) →
 * finish in-flight per-guild queues → destroy the gateway → release shard
 * leases → tear down settings cache/notifier, health server, and finally the
 * DB pool.
 *
 * Pure (no `process.exit`) so the ordering is unit-testable; {@link installShutdown}
 * wraps it with the exit.
 */
export async function gracefulDrain(deps: ShutdownDeps): Promise<void> {
  /**
   * The watcher stops FIRST, before anything is torn down.
   *
   * Everything below this line makes the instance look unhealthy on purpose:
   * the gateway goes away, leases are released, the pool closes. A watcher
   * still evaluating during that would confirm `gateway.down`, post a critical
   * to the admin channel and withhold the watchdog ping, so every routine
   * deploy would page someone about a machine that is shutting down exactly as
   * designed.
   */
  await deps.alertScheduler.stop();
  /**
   * The fence's marker checks stop with the watcher. During a stand-down they
   * have already stopped themselves; during any other drain a check landing
   * mid-drain could only start a second one.
   */
  deps.fence?.stop();
  deps.invalidRequests?.stop();
  /**
   * Stopped with the watcher, and for a sharper version of the same reason.
   *
   * `client.destroy()` below makes the gateway genuinely down, so a supervisor
   * still ticking during a slow drain confirms it, posts "Gateway confirmed
   * down, instance is restarting" about a machine that is already shutting down
   * on purpose, and writes an `instance.self_restart` row that spends the real
   * hourly allowance the next boot has to respect.
   */
  deps.gatewaySupervisor?.stop();
  /**
   * Stopped here for a third version of the same reason: `client.destroy()`
   * below tears the gateway down on purpose, and a login retry landing after it
   * would spawn and identify every shard again on a client with no listeners,
   * while `releaseAll()` is handing those shards to a replacement.
   */
  deps.stopGatewayLogin?.();
  // Stopped alongside the watcher, and for the same reason: it talks to a third
  // party, and a machine on its way out should stop doing that first.
  await deps.topggScheduler?.stop();
  clearInterval(deps.dbPingTimer);
  deps.reconciler.stopSweep();
  // Awaited: an in-flight billing pass must finish (or bail at its next
  // per-guild checkpoint) before the DB pool goes away.
  await deps.billingReconciler?.stop();
  // Awaited, not aborted: a half-uploaded object with no manifest is worse than
  // a slower deploy, and the next boot could not tell it from a good one.
  await deps.backupScheduler?.stop();
  /**
   * Awaited for the same reason as the two above: a reconcile is a sequence of
   * independent role writes, so stopping between two of them is consistent and
   * abandoning one mid-write is not.
   */
  await deps.supporterRoles?.stop();
  deps.disposeInteractions();
  deps.disposeJoinRequests();
  deps.disposeVoiceGateway();
  deps.disposeOnboarding();
  deps.disposeGuildIdentity();
  deps.disposeSupporterSync?.();
  deps.client.removeAllListeners();
  await deps.dispatcher.drainAll();
  /**
   * After the queues drain, so rooms cleaned up during the drain are counted, and
   * well before the pool closes. Without this final flush every instance would
   * silently discard up to a flush interval of counters on every release, which
   * is a systematic downward bias on exactly the metrics nothing can recover, not
   * a random one.
   */
  await deps.metricsCollector.stop();
  deps.eventLoopDelay?.stop();
  /**
   * The gateway is destroyed BEFORE leases are released, not after.
   *
   * Releasing first frees the shard ids in the database while this process
   * still holds their live WebSocket sessions, and a booting peer retries its
   * claim every 2s — a window where a replacement
   * could legitimately claim a shard this instance is still actively serving.
   * Destroying first closes those sessions before the rows go free, so
   * nothing is ever claimable while still live here. Confirmed safe to
   * reorder: nothing between here and `releaseAll` reads from Discord, and
   * `client.destroy()` doesn't touch shard leases.
   */
  await deps.client.destroy();
  await deps.leaseManager.releaseAll();
  await deps.settingsCache.stop();
  deps.entitlementGate.stop();
  await deps.notifier.close();
  await deps.health.stop();
  await deps.closeDb();
}

/**
 * Installs the graceful-drain handler on SIGINT/SIGTERM (rolling deploys → exit 0)
 * and returns it so callers can trigger a drain programmatically — e.g. a
 * lease-loss reaction drains then exits non-zero so the orchestrator restarts us
 * into a clean re-claim. Re-entrant calls are ignored.
 */
/**
 * How long a self-initiated drain may take before the process exits regardless.
 *
 * **Nothing else bounds one.** Fly's `kill_timeout` (30s on both bot fleets)
 * SIGKILLs a drain Fly started, which is what keeps a rolling deploy honest, and
 * it does not apply to a drain this process started itself. Those drains are the
 * two failover paths, a lost lease and a dead gateway, and both await work with
 * no timeout of its own: `backupScheduler.stop()` waits for an in-flight dump
 * that `fly.prod.toml` itself notes "can run for minutes", `dispatcher.drainAll()`
 * has no deadline, and `client.destroy()` is being asked to tear down the very
 * WebSocket that wedged.
 *
 * So a self-heal firing during a backup window used to block indefinitely, having
 * already posted "instance is restarting" to the admin channel, which reads as
 * handled. Matched to `kill_timeout` deliberately: this is the guarantee Fly
 * would have given if Fly had asked for the stop.
 */
export const SELF_DRAIN_DEADLINE_MS = 30_000;

/**
 * How a drain was asked for. `selfInitiated` marks a drain this process started
 * for a reason of its own that exits 0 (a fence stand-down): it gets the same
 * deadline as the non-zero self-initiated drains, and keeps its exit code even
 * when the drain fails, because a stood-down process must not be restarted.
 */
export interface DrainRequest {
  selfInitiated?: boolean;
}

export type ShutdownHandler = (reason: string, exitCode: number, request?: DrainRequest) => void;

export function installShutdown(deps: ShutdownDeps): ShutdownHandler {
  let shuttingDown = false;
  const handler = (reason: string, exitCode = 0, request: DrainRequest = {}): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    deps.logger.info({ reason, exitCode }, 'shutting down (graceful drain)');
    const selfInitiated = exitCode !== 0 || request.selfInitiated === true;
    /**
     * Armed only for a drain this process started itself, which is exactly the
     * set Fly did not ask for and is therefore not policing. A SIGTERM drain
     * keeps the existing behaviour, because Fly's own timer already guarantees
     * the exit and cutting a deploy's drain shorter than `kill_timeout` would
     * lose work Fly was willing to wait for.
     */
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (selfInitiated) {
      deadline = setTimeout(() => {
        deps.logger.error(
          { reason, deadlineMs: SELF_DRAIN_DEADLINE_MS },
          'drain did not finish in time, exiting anyway',
        );
        process.exit(exitCode);
      }, SELF_DRAIN_DEADLINE_MS);
      /**
       * Deliberately NOT unref'd. This timer is the exit guarantee, and an
       * unref'd one would let the process fall out of the event loop instead:
       * a hung drain whose other handles are all unref'd exits 0, which Fly's
       * `on-failure` policy does not restart. The wrong exit code on a failover
       * path is the one outcome worse than a slow one.
       */
    }
    // Cleared once the drain settles: the exit below is the guarantee from there.
    void gracefulDrain(deps).then(
      () => {
        clearTimeout(deadline);
        deps.logger.info('shutdown complete');
        process.exit(exitCode);
      },
      (err: unknown) => {
        clearTimeout(deadline);
        deps.logger.error({ err }, 'error during shutdown');
        process.exit(request.selfInitiated === true ? exitCode : 1);
      },
    );
  };
  process.once('SIGINT', () => handler('SIGINT', 0));
  process.once('SIGTERM', () => handler('SIGTERM', 0));
  return handler;
}

/** What boot has built so far, for a stand-down before the drain handler exists. */
export interface BootResources {
  stopGatewayLogin?: (() => void) | undefined;
  client?: { removeAllListeners: () => unknown; destroy: () => Promise<void> } | undefined;
  dispatcher?: { drainAll: () => Promise<void> } | undefined;
  leaseManager?: { releaseAll: () => Promise<unknown> } | undefined;
  logger: Logger;
}

/**
 * The part of {@link gracefulDrain} that matters for a fence stand-down landing
 * mid-boot, before {@link installShutdown} has run.
 *
 * Boot can sit in gateway login for a long time, and shards that are already
 * ready handle commands and voice events meanwhile, so "nothing to drain yet"
 * is not true. This stops login, drains the guild queues, destroys the gateway
 * and only then releases the leases, in the full drain's order. Each step is
 * optional because boot may not have built it yet, and each contains its own
 * failure so a later step still runs. Never rejects; the caller bounds it and
 * exits.
 */
export async function drainBeforeHandler(parts: BootResources): Promise<void> {
  const step = async (label: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      parts.logger.warn({ err, step: label }, 'early drain step failed');
    }
  };
  if (parts.stopGatewayLogin) await step('stopGatewayLogin', parts.stopGatewayLogin);
  const client = parts.client;
  if (client) await step('removeAllListeners', () => client.removeAllListeners());
  const dispatcher = parts.dispatcher;
  if (dispatcher) await step('drainAll', () => dispatcher.drainAll());
  if (client) await step('client.destroy', () => client.destroy());
  const leaseManager = parts.leaseManager;
  if (leaseManager) await step('releaseAll', () => leaseManager.releaseAll());
}
