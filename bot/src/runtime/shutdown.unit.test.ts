import { describe, expect, it, vi } from 'vitest';
import {
  drainBeforeHandler,
  gracefulDrain,
  installShutdown,
  SELF_DRAIN_DEADLINE_MS,
  type ShutdownDeps,
} from './shutdown.js';
import { fakeLogger } from './testUtils.js';

/** Builds ShutdownDeps whose every teardown step records its label in `order`. */
function depsRecording(order: string[]): ShutdownDeps {
  const step = (label: string) => async () => void order.push(label);
  const dbPingTimer = setInterval(() => {}, 1_000);
  dbPingTimer.unref();
  return {
    logger: fakeLogger(),
    config: {} as ShutdownDeps['config'],
    dbPingTimer,
    reconciler: {
      stopSweep: () => order.push('stopSweep'),
    } as unknown as ShutdownDeps['reconciler'],
    disposeInteractions: () => order.push('disposeInteractions'),
    disposeJoinRequests: () => order.push('disposeJoinRequests'),
    disposeVoiceGateway: () => order.push('disposeVoiceGateway'),
    disposeOnboarding: () => order.push('disposeOnboarding'),
    disposeGuildIdentity: () => order.push('disposeGuildIdentity'),
    billingReconciler: {
      stop: () => order.push('billingReconciler.stop'),
    } as unknown as ShutdownDeps['billingReconciler'],
    entitlementGate: {
      stop: () => order.push('entitlementGate.stop'),
    } as unknown as ShutdownDeps['entitlementGate'],
    client: {
      removeAllListeners: () => order.push('removeAllListeners'),
      destroy: step('client.destroy'),
    } as unknown as ShutdownDeps['client'],
    dispatcher: { drainAll: step('drainAll') } as unknown as ShutdownDeps['dispatcher'],
    metricsCollector: {
      stop: step('metricsCollector.stop'),
    } as unknown as ShutdownDeps['metricsCollector'],
    alertScheduler: {
      stop: step('alertScheduler.stop'),
    } as unknown as ShutdownDeps['alertScheduler'],
    gatewaySupervisor: { stop: () => order.push('gatewaySupervisor.stop') },
    stopGatewayLogin: () => order.push('stopGatewayLogin'),
    leaseManager: { releaseAll: step('releaseAll') } as unknown as ShutdownDeps['leaseManager'],
    settingsCache: { stop: step('settingsCache.stop') } as unknown as ShutdownDeps['settingsCache'],
    notifier: { close: step('notifier.close') } as unknown as ShutdownDeps['notifier'],
    health: { stop: step('health.stop') } as unknown as ShutdownDeps['health'],
    closeDb: step('closeDb'),
  };
}

describe('gracefulDrain', () => {
  it('tears down in dependency order: stop work → drain → gateway → release → caches → db', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));

    expect(order).toEqual([
      'alertScheduler.stop',
      'gatewaySupervisor.stop',
      'stopGatewayLogin',
      'stopSweep',
      'billingReconciler.stop',
      'disposeInteractions',
      'disposeJoinRequests',
      'disposeVoiceGateway',
      'disposeOnboarding',
      'disposeGuildIdentity',
      'removeAllListeners',
      'drainAll',
      'metricsCollector.stop',
      'client.destroy',
      'releaseAll',
      'settingsCache.stop',
      'entitlementGate.stop',
      'notifier.close',
      'health.stop',
      'closeDb',
    ]);
  });

  /**
   * Everything after this line makes the instance look unhealthy on purpose, so
   * a watcher still evaluating would post a critical and withhold the watchdog
   * ping on every routine deploy.
   */
  it('stops the watcher before anything starts tearing down', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));
    expect(order[0]).toBe('alertScheduler.stop');
  });

  it('drains in-flight work before releasing leases (no stranded work)', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));
    expect(order.indexOf('drainAll')).toBeLessThan(order.indexOf('releaseAll'));
    /**
     * The final metrics flush sits between the drain and the pool teardown: work
     * finished during the drain still gets counted, and the flush still has a
     * database to write to.
     */
    expect(order.indexOf('drainAll')).toBeLessThan(order.indexOf('metricsCollector.stop'));
    expect(order.indexOf('metricsCollector.stop')).toBeLessThan(order.indexOf('closeDb'));
    // And the DB pool closes last (everything that might query it is gone first).
    expect(order.indexOf('closeDb')).toBe(order.length - 1);
  });

  /**
   * The old order released a shard's lease row while
   * this process still held its live WebSocket session, so a booting peer's
   * 2s-interval claim retry could poach it while both were momentarily "live"
   * for the same shard. Destroying the gateway first closes those sessions
   * before the rows go free, so nothing is ever claimable while still served
   * here.
   */
  it('destroys the gateway before releasing shard leases', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));
    expect(order.indexOf('client.destroy')).toBeLessThan(order.indexOf('releaseAll'));
  });

  it('clears the db-ping timer (no leak after shutdown)', async () => {
    const order: string[] = [];
    const deps = depsRecording(order);
    const spy = vi.spyOn(globalThis, 'clearInterval');
    await gracefulDrain(deps);
    expect(spy).toHaveBeenCalledWith(deps.dbPingTimer);
    spy.mockRestore();
  });
  /**
   * **`client.destroy()` below makes the gateway genuinely down.**
   *
   * A supervisor still ticking through a slow drain therefore confirms it, posts
   * "instance is restarting" about a machine already shutting down on purpose,
   * and writes an `instance.self_restart` row that spends the real hourly
   * allowance the next boot has to respect. Same reasoning as stopping the
   * watcher first, with a durable side effect on top.
   */
  it('stops the gateway supervisor before destroying the gateway', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));
    expect(order.indexOf('gatewaySupervisor.stop')).toBeLessThan(order.indexOf('client.destroy'));
    expect(order.indexOf('gatewaySupervisor.stop')).toBeLessThan(order.indexOf('drainAll'));
  });

  /**
   * A login retry landing after `client.destroy()` would spawn and identify
   * every shard again on a client with no listeners, while `releaseAll` is
   * handing those shards to a replacement.
   */
  it('stops gateway login retries before destroying the gateway', async () => {
    const order: string[] = [];
    await gracefulDrain(depsRecording(order));
    expect(order.indexOf('stopGatewayLogin')).toBeLessThan(order.indexOf('client.destroy'));
    expect(order.indexOf('stopGatewayLogin')).toBeLessThan(order.indexOf('releaseAll'));
  });

  /** Absent on a self-host build that never constructed one. */
  it('does not require a supervisor', async () => {
    const order: string[] = [];
    const deps = depsRecording(order);
    await expect(gracefulDrain({ ...deps, gatewaySupervisor: undefined })).resolves.toBeUndefined();
  });
});

describe('gracefulDrain with a fence', () => {
  /**
   * The fence's own timer must not outlive the drain, and must stop before the
   * gateway goes: a check landing mid-drain would only report a stand-down
   * that is already happening.
   */
  it('stops the fence and the invalid-request counter before the gateway goes', async () => {
    const order: string[] = [];
    await gracefulDrain({
      ...depsRecording(order),
      fence: { stop: () => order.push('fence.stop') },
      invalidRequests: { stop: () => order.push('invalidRequests.stop') },
      eventLoopDelay: { stop: () => order.push('eventLoopDelay.stop') },
    });
    expect(order).toContain('fence.stop');
    expect(order).toContain('invalidRequests.stop');
    expect(order).toContain('eventLoopDelay.stop');
    expect(order.indexOf('fence.stop')).toBeLessThan(order.indexOf('drainAll'));
    expect(order.indexOf('fence.stop')).toBeLessThan(order.indexOf('client.destroy'));
    expect(order.indexOf('invalidRequests.stop')).toBeLessThan(order.indexOf('closeDb'));
    // After the final metrics flush, which takes the last event-loop window.
    expect(order.indexOf('eventLoopDelay.stop')).toBeGreaterThan(
      order.indexOf('metricsCollector.stop'),
    );
  });
});

describe('installShutdown', () => {
  /** Leaves the process's signal listeners as they were found. */
  function withSignals<T>(fn: () => T): T {
    const before = {
      SIGINT: process.listeners('SIGINT'),
      SIGTERM: process.listeners('SIGTERM'),
    };
    try {
      return fn();
    } finally {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        for (const l of process.listeners(signal)) {
          if (!before[signal].includes(l)) process.off(signal, l);
        }
      }
    }
  }

  /**
   * A fence stand-down exits 0, which an `on-failure` restart policy does not
   * restart, and only once the drain is done: the gateway destroyed and the
   * leases released.
   */
  it('exits 0 after the drain on a stand-down', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const order: string[] = [];
    const deps = depsRecording(order);
    const handler = withSignals(() => installShutdown(deps));
    handler('fence-stand-down', 0, { selfInitiated: true });
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(exit).toHaveBeenCalledWith(0);
    expect(order).toContain('client.destroy');
    expect(order).toContain('releaseAll');
    expect(order.at(-1)).toBe('closeDb');
    exit.mockRestore();
  });

  /**
   * Nothing outside bounds a drain the process started itself, and exit 0 on a
   * hung drain is still the right code: the process must not come back.
   */
  it('bounds a stand-down drain and still exits 0', async () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const deps = depsRecording([]);
    deps.dispatcher = {
      drainAll: () => new Promise<void>(() => {}),
    } as unknown as ShutdownDeps['dispatcher'];
    const handler = withSignals(() => installShutdown(deps));
    handler('fence-stand-down', 0, { selfInitiated: true });
    await vi.advanceTimersByTimeAsync(SELF_DRAIN_DEADLINE_MS);
    expect(exit).toHaveBeenCalledWith(0);
    exit.mockRestore();
    vi.useRealTimers();
  });

  it('exits 0 even when a stand-down drain fails', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const deps = depsRecording([]);
    deps.closeDb = async () => {
      throw new Error('pool already gone');
    };
    const handler = withSignals(() => installShutdown(deps));
    handler('fence-stand-down', 0, { selfInitiated: true });
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(exit).toHaveBeenCalledWith(0);
    exit.mockRestore();
  });

  /** The existing contract for a signal: a failed drain is still a failure. */
  it('keeps exiting 1 when a signal-driven drain fails', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const deps = depsRecording([]);
    deps.closeDb = async () => {
      throw new Error('pool already gone');
    };
    const handler = withSignals(() => installShutdown(deps));
    handler('SIGTERM', 0);
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});

describe('drainBeforeHandler', () => {
  /**
   * A stand-down can land while boot is still logging in, before the full drain
   * handler exists. Ready shards are already handling commands by then, so the
   * gateway still has to close before the leases go, in the same order the full
   * drain uses.
   */
  it('stops login, drains, destroys the gateway, then releases leases', async () => {
    const order: string[] = [];
    await drainBeforeHandler({
      stopGatewayLogin: () => order.push('stopGatewayLogin'),
      client: {
        removeAllListeners: () => order.push('removeAllListeners'),
        destroy: async () => void order.push('client.destroy'),
      },
      dispatcher: { drainAll: async () => void order.push('drainAll') },
      leaseManager: { releaseAll: async () => void order.push('releaseAll') },
      logger: fakeLogger(),
    });
    expect(order).toEqual([
      'stopGatewayLogin',
      'removeAllListeners',
      'drainAll',
      'client.destroy',
      'releaseAll',
    ]);
  });

  /** During migrations none of it exists yet, and there is nothing to do. */
  it('copes with nothing built yet', async () => {
    await expect(drainBeforeHandler({ logger: fakeLogger() })).resolves.toBeUndefined();
  });

  it('keeps going past a step that fails', async () => {
    const order: string[] = [];
    await drainBeforeHandler({
      client: {
        removeAllListeners: () => order.push('removeAllListeners'),
        destroy: async () => {
          throw new Error('already destroyed');
        },
      },
      leaseManager: { releaseAll: async () => void order.push('releaseAll') },
      logger: fakeLogger(),
    });
    expect(order).toEqual(['removeAllListeners', 'releaseAll']);
  });
});
