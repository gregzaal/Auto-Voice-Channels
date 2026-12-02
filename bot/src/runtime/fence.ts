import { z } from 'zod';
import type { Logger } from '@avc/core';
import type { SubsystemStatus } from '../ops/health.js';

/**
 * The fence: which of two machines may serve.
 *
 * For a deployment that keeps a standby copy of the whole stack on a second
 * machine, with its own database replicating from the primary's. Shard leases
 * cannot decide this on their own: after the standby's database is promoted
 * there are two databases, and each machine's processes keep proving their
 * leases against their own copy. Discord does not stop a second session
 * identifying for the same shard, so both machines would serve the same guilds
 * and write diverging databases.
 *
 * So a small JSON object in S3-compatible storage, outside both machines, names
 * the primary: `{"active":"<node>","epoch":<int>}`. The rule is asymmetric on
 * purpose:
 *
 * - **At boot, serve only on positive evidence.** Wait until the marker names
 *   this node AND the database accepts writes. Anything else, including a
 *   failed read, is "not yet". This runs before migrations and before the
 *   gateway logs in, because a fenced machine's database is an old primary or a
 *   standby and must not be migrated, and slash commands are handled whether or
 *   not leases are proven.
 * - **While serving, stop only on positive evidence.** A marker naming another
 *   node stands the process down. A failed read, a parse failure or a stale
 *   epoch changes nothing: a storage outage must never take a healthy primary
 *   off the air. They are counted, and reported once when the last good read
 *   is more than five minutes old.
 * - **Never un-fence within a process.** Standing down is terminal; the owner
 *   drains and exits 0, which an `on-failure` restart policy does not restart.
 *
 * The epoch only ever increases. A read with a lower epoch than the highest
 * this process has seen is a stale copy and is ignored.
 *
 * Everything here contains its own failures: nothing it calls can throw into a
 * timer, and nothing about it touches a guild queue or a circuit breaker.
 */

export interface FenceMarker {
  active: string;
  epoch: number;
}

/** Extra fields are allowed and ignored: writers record who, when and why. */
const markerSchema = z
  .object({
    active: z.string().min(1),
    epoch: z.number().int().nonnegative(),
  })
  .passthrough();

/** Parses a marker object's body, or throws. */
export function parseFenceMarker(text: string): FenceMarker {
  const parsed = markerSchema.parse(JSON.parse(text));
  return { active: parsed.active, epoch: parsed.epoch };
}

export type FenceState = 'waiting' | 'serving' | 'standing-down' | 'stopped';

/** What the boot wait is still waiting for. */
export type FenceCondition = 'marker' | 'writable';

export interface FenceStats {
  configured: true;
  node: string;
  state: FenceState;
  assumeActive: boolean;
  /** The node the newest accepted marker names. */
  active: string | null;
  /** The highest epoch this process has accepted. */
  epoch: number | null;
  /** When a marker was last read, parsed and accepted. */
  lastOkAt: string | null;
  /** Reads since the last accepted one: failures, parse errors and stale epochs. */
  consecutiveFailures: number;
  /** Reads or parses that failed, over the process's life. */
  failedReads: number;
  /** Markers ignored for an epoch below the highest seen, over the process's life. */
  lowerEpochReads: number;
  lastError: string | null;
  /** The database's recovery state at the last successful check, while booting. */
  inRecovery: boolean | null;
}

export interface FenceDeps {
  /** This machine's name as the marker spells it. */
  node: string;
  /**
   * Skip the marker condition at boot and never stand down on the marker, for a
   * failover during a storage outage once an operator has proven the other
   * machine is off. The recovery condition still applies.
   */
  assumeActive: boolean;
  /** How often a serving process re-reads the marker. */
  intervalMs: number;
  /** The marker object's body. Throws on any failure. */
  readMarker: () => Promise<string>;
  /** `pg_is_in_recovery()`. Throws on any failure. */
  readInRecovery: () => Promise<boolean>;
  logger: Logger;
  /** The operational alert channel. Absent until it exists; never awaited. */
  report?: ((kind: string, message: string, context: Record<string, unknown>) => void) | undefined;
  /** Called once when the process must stand down. The owner drains and exits 0. */
  onStandDown?: ((marker: FenceMarker) => void) | undefined;
  /** Marker re-read interval while waiting at boot. Default 5 s. */
  bootMarkerIntervalMs?: number;
  /** Recovery re-check interval while waiting at boot. Default 1 s. */
  bootRecoveryIntervalMs?: number;
  /** How often the waiting state is logged. Default once a minute. */
  waitLogIntervalMs?: number;
  /** How old the last good read may get while serving before it is reported. Default 5 min. */
  staleAfterMs?: number;
  /** Bound on any one read, so a hung request cannot wedge a loop. Default 10 s. */
  readTimeoutMs?: number;
}

const DEFAULT_BOOT_MARKER_INTERVAL_MS = 5_000;
const DEFAULT_BOOT_RECOVERY_INTERVAL_MS = 1_000;
const DEFAULT_WAIT_LOG_INTERVAL_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 5 * 60_000;
const DEFAULT_READ_TIMEOUT_MS = 10_000;

/** Rejects if `promise` has not settled in `ms`, and leaves no timer behind either way. */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class Fence {
  private state: FenceState = 'waiting';
  private active: string | null = null;
  private highestEpoch: number | null = null;
  private lastOkAt: number | null = null;
  private consecutiveFailures = 0;
  private failedReads = 0;
  private lowerEpochReads = 0;
  private lastError: string | null = null;
  private inRecovery: boolean | null = null;
  private recoveryReadOk: boolean | null = null;

  /** At boot: whether the newest usable marker names this node. */
  private markerNamesMe = false;
  private servingSince: number | null = null;
  /** Whether the current stale-read episode has been reported. */
  private staleReported = false;
  /** The epoch whose override has been reported, so it is said once. */
  private overrideReportedEpoch: number | null = null;

  private markerTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private servingTimer: ReturnType<typeof setTimeout> | undefined;
  private finishWait: ((passed: boolean) => void) | undefined;
  private report: FenceDeps['report'];
  private onStandDown: FenceDeps['onStandDown'];

  private readonly bootMarkerIntervalMs: number;
  private readonly bootRecoveryIntervalMs: number;
  private readonly waitLogIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly readTimeoutMs: number;

  constructor(private readonly deps: FenceDeps) {
    this.bootMarkerIntervalMs = deps.bootMarkerIntervalMs ?? DEFAULT_BOOT_MARKER_INTERVAL_MS;
    this.bootRecoveryIntervalMs = deps.bootRecoveryIntervalMs ?? DEFAULT_BOOT_RECOVERY_INTERVAL_MS;
    this.waitLogIntervalMs = deps.waitLogIntervalMs ?? DEFAULT_WAIT_LOG_INTERVAL_MS;
    this.staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.readTimeoutMs = deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.report = deps.report;
    this.onStandDown = deps.onStandDown;
  }

  /* ---------------------------------------------------------------------- */
  /* Boot                                                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Resolves `true` once this process may serve, or `false` if {@link stop}
   * was called first. Never rejects.
   *
   * The two conditions are polled on their own loops, so the process proceeds
   * within about a second of the last one becoming true: containers can be
   * started ahead and left waiting here, which is what makes a switchover fast.
   *
   * The loop timers are deliberately ref'd. The owner keeps a health server
   * listening while this waits; should that ever not be true, an unref'd wait
   * would let the process fall out of the event loop and exit 0, which no
   * `on-failure` policy restarts.
   */
  waitUntilActive(): Promise<boolean> {
    if (this.state !== 'waiting') return Promise.resolve(this.state === 'serving');
    if (this.deps.assumeActive) {
      this.deps.logger.error(
        { node: this.deps.node },
        'FENCE_ASSUME_ACTIVE is set: serving without the marker naming this node. ' +
          'Only for a failover during a storage outage, after proving the other machine is off. ' +
          'Remove it once the marker is rewritten.',
      );
    }
    let lastLogAt = -Infinity;
    const logWaiting = (): void => {
      const now = Date.now();
      if (now - lastLogAt < this.waitLogIntervalMs) return;
      lastLogAt = now;
      this.deps.logger.warn(
        {
          node: this.deps.node,
          waitingFor: this.waitingFor(),
          active: this.active,
          epoch: this.highestEpoch,
          inRecovery: this.inRecovery,
          lastError: this.lastError,
        },
        'fenced: waiting for the marker to name this node and the database to accept writes',
      );
    };

    return new Promise<boolean>((resolve) => {
      this.finishWait = (passed) => {
        this.finishWait = undefined;
        this.clearTimers();
        resolve(passed);
      };
      const check = (): void => {
        if (!this.finishWait) return;
        if (this.waitingFor().length === 0) {
          this.state = 'serving';
          this.servingSince = Date.now();
          this.deps.logger.info(
            { node: this.deps.node, active: this.active, epoch: this.highestEpoch },
            'fence passed: this node is active and the database accepts writes',
          );
          this.finishWait(true);
          return;
        }
        logWaiting();
      };

      /**
       * Each pass contains its own failure and always reschedules while
       * waiting: a loop that died on an unexpected throw would hold this
       * process fenced forever with nothing saying why.
       */
      const markerLoop = async (): Promise<void> => {
        this.markerTimer = undefined;
        try {
          const marker = await this.readMarker();
          if (!this.isWaiting()) return;
          if (marker === 'failed') this.markerNamesMe = false;
          else if (marker !== 'stale') this.markerNamesMe = marker.active === this.deps.node;
          check();
        } catch (err) {
          this.deps.logger.error({ err }, 'fence marker check failed unexpectedly');
        }
        if (this.isWaiting()) {
          this.markerTimer = setTimeout(() => void markerLoop(), this.bootMarkerIntervalMs);
        }
      };
      const recoveryLoop = async (): Promise<void> => {
        this.recoveryTimer = undefined;
        try {
          await this.readRecovery();
          if (!this.isWaiting()) return;
          check();
        } catch (err) {
          this.deps.logger.error({ err }, 'fence recovery check failed unexpectedly');
        }
        if (this.isWaiting()) {
          this.recoveryTimer = setTimeout(() => void recoveryLoop(), this.bootRecoveryIntervalMs);
        }
      };
      void markerLoop();
      void recoveryLoop();
    });
  }

  /** A method, not a field read, because `check` can end the wait between two reads. */
  private isWaiting(): boolean {
    return this.finishWait !== undefined;
  }

  /** The boot conditions not yet met. Empty once the process may serve. */
  waitingFor(): FenceCondition[] {
    const missing: FenceCondition[] = [];
    if (!this.deps.assumeActive && !this.markerNamesMe) missing.push('marker');
    if (this.inRecovery !== false || this.recoveryReadOk !== true) missing.push('writable');
    return missing;
  }

  /** The database as the boot wait last saw it, for `/health` while fenced. */
  get dbStatus(): SubsystemStatus {
    if (this.recoveryReadOk === null) return 'unknown';
    return this.recoveryReadOk ? 'up' : 'down';
  }

  private async readRecovery(): Promise<void> {
    try {
      this.inRecovery = await withTimeout(
        this.deps.readInRecovery(),
        this.readTimeoutMs,
        'recovery check',
      );
      this.recoveryReadOk = true;
    } catch (err) {
      this.recoveryReadOk = false;
      this.deps.logger.debug({ err }, 'fence recovery check failed');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Serving                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Starts re-reading the marker every `intervalMs`. Call once the boot wait
   * has passed. The timer is unref'd like every other periodic job here.
   *
   * `handlers` replace the constructor's: the fence is built before anything it
   * reports to or drains exists, so the owner supplies them here.
   */
  startMonitoring(handlers: Pick<FenceDeps, 'report' | 'onStandDown'> = {}): void {
    if (handlers.report) this.report = handlers.report;
    if (handlers.onStandDown) this.onStandDown = handlers.onStandDown;
    if (this.state !== 'serving' || this.servingTimer) return;
    this.scheduleServing();
  }

  private scheduleServing(): void {
    if (this.state !== 'serving') return;
    this.servingTimer = setTimeout(() => {
      this.servingTimer = undefined;
      void this.checkOnce()
        .catch((err: unknown) => {
          this.deps.logger.error({ err }, 'fence check failed unexpectedly');
        })
        .finally(() => this.scheduleServing());
    }, this.deps.intervalMs);
    (this.servingTimer as { unref?: () => void }).unref?.();
  }

  /** One serving check. Exposed for tests. Never rejects. */
  async checkOnce(): Promise<void> {
    if (this.state !== 'serving') return;
    const marker = await this.readMarker();
    if (this.state !== 'serving') return;

    if (marker === 'failed' || marker === 'stale') {
      this.maybeReportStale();
      return;
    }

    if (this.staleReported) {
      this.staleReported = false;
      this.deps.logger.info({ node: this.deps.node }, 'fence marker readable again');
    }
    if (marker.active === this.deps.node) return;

    if (this.deps.assumeActive) {
      if (this.overrideReportedEpoch !== marker.epoch) {
        this.overrideReportedEpoch = marker.epoch;
        this.deps.logger.error(
          { node: this.deps.node, ...marker },
          'fence marker names another node, not standing down because FENCE_ASSUME_ACTIVE is set',
        );
        this.safeReport(
          'fence.override',
          'Fence marker names another node, but this instance is set to assume it is active',
          { node: this.deps.node, ...marker },
        );
      }
      return;
    }

    this.standDown(marker);
  }

  private maybeReportStale(): void {
    if (this.staleReported) return;
    const since = this.lastOkAt ?? this.servingSince ?? Date.now();
    const ageMs = Date.now() - since;
    if (ageMs <= this.staleAfterMs) return;
    this.staleReported = true;
    const context = {
      node: this.deps.node,
      lastOkAt: this.lastOkAt === null ? null : new Date(this.lastOkAt).toISOString(),
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
    };
    this.deps.logger.warn(context, 'fence marker unreadable for over five minutes, still serving');
    this.safeReport(
      'fence.stale',
      'Fence marker has not been read for over five minutes. Still serving',
      context,
    );
  }

  /** Terminal. Clears every timer, reports once and hands over to the owner. */
  private standDown(marker: FenceMarker): void {
    this.state = 'standing-down';
    this.clearTimers();
    const context = { node: this.deps.node, active: marker.active, epoch: marker.epoch };
    this.deps.logger.error(context, 'fence marker names another node, standing down');
    this.safeReport(
      'fence.stand_down',
      'Fence marker names another node. This instance is draining and exiting',
      context,
    );
    try {
      this.onStandDown?.(marker);
    } catch (err) {
      this.deps.logger.error({ err }, 'fence stand-down handler threw');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Shared                                                                 */
  /* ---------------------------------------------------------------------- */

  /**
   * One marker read: the accepted marker, `'stale'` for an epoch below the
   * highest seen, or `'failed'`. Both of the latter count against
   * `consecutiveFailures`, since neither is a usable read.
   */
  private async readMarker(): Promise<FenceMarker | 'failed' | 'stale'> {
    let parsed: FenceMarker;
    try {
      const text = await withTimeout(this.deps.readMarker(), this.readTimeoutMs, 'marker read');
      parsed = parseFenceMarker(text);
    } catch (err) {
      this.consecutiveFailures += 1;
      this.failedReads += 1;
      this.lastError = describe(err);
      this.deps.logger.debug({ err }, 'fence marker read failed');
      return 'failed';
    }
    if (this.highestEpoch !== null && parsed.epoch < this.highestEpoch) {
      this.consecutiveFailures += 1;
      this.lowerEpochReads += 1;
      this.lastError = `marker epoch ${parsed.epoch} is below ${this.highestEpoch}, ignored`;
      return 'stale';
    }
    this.highestEpoch = parsed.epoch;
    this.active = parsed.active;
    this.lastOkAt = Date.now();
    this.consecutiveFailures = 0;
    this.lastError = null;
    return parsed;
  }

  private safeReport(kind: string, message: string, context: Record<string, unknown>): void {
    try {
      this.report?.(kind, message, context);
    } catch (err) {
      this.deps.logger.warn({ err, kind }, 'fence report failed');
    }
  }

  private clearTimers(): void {
    if (this.markerTimer) clearTimeout(this.markerTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.servingTimer) clearTimeout(this.servingTimer);
    this.markerTimer = undefined;
    this.recoveryTimer = undefined;
    this.servingTimer = undefined;
  }

  /**
   * Stops every loop. A wait in progress resolves `false`. A stand-down already
   * under way stays a stand-down: stopping never un-fences.
   */
  stop(): void {
    this.clearTimers();
    if (this.state !== 'standing-down') this.state = 'stopped';
    this.finishWait?.(false);
  }

  get stats(): FenceStats {
    return {
      configured: true,
      node: this.deps.node,
      state: this.state,
      assumeActive: this.deps.assumeActive,
      active: this.active,
      epoch: this.highestEpoch,
      lastOkAt: this.lastOkAt === null ? null : new Date(this.lastOkAt).toISOString(),
      consecutiveFailures: this.consecutiveFailures,
      failedReads: this.failedReads,
      lowerEpochReads: this.lowerEpochReads,
      lastError: this.lastError,
      inRecovery: this.inRecovery,
    };
  }
}
