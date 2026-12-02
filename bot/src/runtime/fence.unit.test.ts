import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Fence, parseFenceMarker, type FenceDeps } from './fence.js';
import { fakeLogger } from './testUtils.js';

/**
 * The fence decides whether a process may serve at all, so both of its failure
 * directions are outages or worse: serving when it should not is a split brain
 * (two machines on the same shards writing two databases), and standing down
 * when it should not takes a healthy primary off the air. The rules are
 * asymmetric on purpose and each half has its own block.
 */

const ME = 'node-a';
const OTHER = 'node-b';

const marker = (active: string, epoch: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ active, epoch, ...extra });

interface World {
  marker: string | Error;
  inRecovery: boolean | Error;
  markerReads: number;
  recoveryReads: number;
}

function build(over: Partial<FenceDeps> = {}, world: Partial<World> = {}) {
  const w: World = {
    marker: marker(ME, 1),
    inRecovery: false,
    markerReads: 0,
    recoveryReads: 0,
    ...world,
  };
  const logger = fakeLogger();
  const warn = vi.fn();
  const error = vi.fn();
  (logger as unknown as Record<string, unknown>).warn = warn;
  (logger as unknown as Record<string, unknown>).error = error;
  const report = vi.fn();
  const onStandDown = vi.fn();
  const fence = new Fence({
    node: ME,
    assumeActive: false,
    intervalMs: 15_000,
    readMarker: async () => {
      w.markerReads += 1;
      if (w.marker instanceof Error) throw w.marker;
      return w.marker;
    },
    readInRecovery: async () => {
      w.recoveryReads += 1;
      if (w.inRecovery instanceof Error) throw w.inRecovery;
      return w.inRecovery;
    },
    logger,
    report,
    onStandDown,
    ...over,
  });
  return { fence, w, warn, error, report, onStandDown };
}

/** Lets the waiting loops run for `ms` of fake time, settling their promises. */
async function elapse(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parseFenceMarker', () => {
  it('reads active and epoch and ignores every other field', () => {
    expect(parseFenceMarker(marker(ME, 7, { setAt: 'x', setBy: 'y', reason: 'z' }))).toEqual({
      active: ME,
      epoch: 7,
    });
  });

  it.each([
    ['not json', '{active'],
    ['no epoch', JSON.stringify({ active: ME })],
    ['a string epoch', JSON.stringify({ active: ME, epoch: '7' })],
    ['a fractional epoch', JSON.stringify({ active: ME, epoch: 1.5 })],
    ['a negative epoch', JSON.stringify({ active: ME, epoch: -1 })],
    ['an empty active', JSON.stringify({ active: '', epoch: 1 })],
    ['an array', '[]'],
  ])('refuses %s', (_label, text) => {
    expect(() => parseFenceMarker(text)).toThrow();
  });
});

describe('Fence at boot', () => {
  it('waits while the marker names another node, then proceeds once it names this one', async () => {
    const { fence, w } = build({}, { marker: marker(OTHER, 3) });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));

    await elapse(30_000);
    expect(passed).toBeUndefined();
    expect(fence.stats.state).toBe('waiting');
    expect(fence.waitingFor()).toEqual(['marker']);

    w.marker = marker(ME, 4);
    await elapse(5_000);
    expect(passed).toBe(true);
    expect(fence.stats).toMatchObject({ state: 'serving', active: ME, epoch: 4 });
    fence.stop();
  });

  /**
   * A standby's database is in recovery and an old primary's must not be
   * migrated. The marker alone is not enough.
   */
  it('waits while the database is in recovery and proceeds within a second of promotion', async () => {
    const { fence, w } = build({}, { inRecovery: true });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));

    await elapse(20_000);
    expect(passed).toBeUndefined();
    expect(fence.waitingFor()).toEqual(['writable']);

    w.inRecovery = false;
    await elapse(1_000);
    expect(passed).toBe(true);
    fence.stop();
  });

  it('re-reads the marker every 5 s and the recovery state every second', async () => {
    const { fence, w } = build({}, { marker: marker(OTHER, 1), inRecovery: true });
    void fence.waitUntilActive();
    await elapse(10_000);
    // One read at once, then one per interval.
    expect(w.markerReads).toBe(3);
    expect(w.recoveryReads).toBe(11);
    fence.stop();
  });

  /** A crash during a storage outage leaves that process down, never serving blind. */
  it('counts a marker read failure as not yet', async () => {
    const { fence, w } = build({}, { marker: new Error('storage down') });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));
    await elapse(60_000);
    expect(passed).toBeUndefined();
    expect(fence.stats.consecutiveFailures).toBeGreaterThan(5);
    expect(fence.stats.lastError).toMatch(/storage down/);

    w.marker = marker(ME, 1);
    await elapse(5_000);
    expect(passed).toBe(true);
    fence.stop();
  });

  it('counts a recovery read failure as not yet', async () => {
    const { fence, w } = build({}, { inRecovery: new Error('connection refused') });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));
    await elapse(10_000);
    expect(passed).toBeUndefined();
    expect(fence.dbStatus).toBe('down');

    w.inRecovery = false;
    await elapse(1_000);
    expect(passed).toBe(true);
    fence.stop();
  });

  /**
   * A marker that has stopped naming this node must not be overruled by a
   * stale copy that still does.
   */
  it('ignores a marker with a lower epoch than one already seen', async () => {
    const { fence, w } = build({}, { marker: marker(OTHER, 8) });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));
    await elapse(1_000);

    w.marker = marker(ME, 7);
    await elapse(30_000);
    expect(passed).toBeUndefined();
    expect(fence.stats.lowerEpochReads).toBeGreaterThan(0);
    expect(fence.stats).toMatchObject({ active: OTHER, epoch: 8 });

    w.marker = marker(ME, 9);
    await elapse(5_000);
    expect(passed).toBe(true);
    fence.stop();
  });

  it('logs the waiting state once a minute, not once a poll', async () => {
    const { fence, warn } = build({}, { marker: marker(OTHER, 1) });
    void fence.waitUntilActive();
    await elapse(150_000);
    const waiting = warn.mock.calls.filter((c) => /fenced/.test(String(c[1])));
    expect(waiting).toHaveLength(3);
    fence.stop();
  });

  it('skips the marker but not the recovery condition when told to assume it is active', async () => {
    const { fence, w, error } = build(
      { assumeActive: true },
      { marker: new Error('storage down'), inRecovery: true },
    );
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));
    await elapse(10_000);
    expect(passed).toBeUndefined();
    expect(fence.waitingFor()).toEqual(['writable']);
    expect(error).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/FENCE_ASSUME_ACTIVE/),
    );

    w.inRecovery = false;
    await elapse(1_000);
    expect(passed).toBe(true);
    fence.stop();
  });

  it('stops cleanly while waiting and leaves no timer behind', async () => {
    const { fence } = build({}, { marker: marker(OTHER, 1) });
    const result = fence.waitUntilActive();
    await elapse(3_000);
    fence.stop();
    await expect(result).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** A read that never settles must not wedge the loop it runs in. */
  it('times out a read that hangs', async () => {
    const { fence, w } = build({
      readMarker: () => new Promise<string>(() => {}),
      readTimeoutMs: 2_000,
    });
    let passed: boolean | undefined;
    void fence.waitUntilActive().then((v) => (passed = v));
    await elapse(10_000);
    expect(passed).toBeUndefined();
    expect(fence.stats.lastError).toMatch(/timed out/);
    void w;
    fence.stop();
  });
});

/** Boots a fence straight into serving: the marker names this node at epoch 5. */
async function serving(over: Partial<FenceDeps> = {}, world: Partial<World> = {}) {
  const built = build(over, { marker: marker(ME, 5), ...world });
  const passed = built.fence.waitUntilActive();
  await elapse(0);
  await expect(passed).resolves.toBe(true);
  built.fence.startMonitoring();
  return built;
}

describe('Fence while serving', () => {
  it('re-reads the marker on its interval', async () => {
    const { fence, w } = await serving();
    const before = w.markerReads;
    await elapse(45_000);
    expect(w.markerReads - before).toBe(3);
    fence.stop();
  });

  it('stands down once, and reports once, on a marker naming another node', async () => {
    const { fence, w, onStandDown, report } = await serving();
    w.marker = marker(OTHER, 6);
    await elapse(15_000);
    expect(onStandDown).toHaveBeenCalledTimes(1);
    expect(onStandDown).toHaveBeenCalledWith({ active: OTHER, epoch: 6 });
    expect(report).toHaveBeenCalledWith(
      'fence.stand_down',
      expect.any(String),
      expect.objectContaining({ active: OTHER, epoch: 6, node: ME }),
    );
    expect(fence.stats.state).toBe('standing-down');

    // No more reads, and nothing that could un-fence it.
    const reads = w.markerReads;
    w.marker = marker(ME, 7);
    await elapse(60_000);
    expect(w.markerReads).toBe(reads);
    expect(onStandDown).toHaveBeenCalledTimes(1);
    expect(fence.stats.state).toBe('standing-down');
    expect(vi.getTimerCount()).toBe(0);
  });

  /** The fence exists before the reporter and the drain do, so they arrive late. */
  it('uses the handlers given when monitoring starts', async () => {
    const { fence, w, onStandDown, report } = await serving();
    const lateStandDown = vi.fn();
    const lateReport = vi.fn();
    fence.startMonitoring({ onStandDown: lateStandDown, report: lateReport });
    w.marker = marker(OTHER, 6);
    await fence.checkOnce();
    expect(lateStandDown).toHaveBeenCalledTimes(1);
    expect(lateReport).toHaveBeenCalledWith(
      'fence.stand_down',
      expect.any(String),
      expect.anything(),
    );
    expect(onStandDown).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('stands down on an equal epoch naming another node', async () => {
    const { fence, w, onStandDown } = await serving();
    w.marker = marker(OTHER, 5);
    await fence.checkOnce();
    expect(onStandDown).toHaveBeenCalledTimes(1);
  });

  it('ignores a lower epoch naming another node, and counts it', async () => {
    const { fence, w, onStandDown } = await serving();
    w.marker = marker(OTHER, 4);
    await fence.checkOnce();
    await fence.checkOnce();
    expect(onStandDown).not.toHaveBeenCalled();
    expect(fence.stats).toMatchObject({
      state: 'serving',
      active: ME,
      epoch: 5,
      lowerEpochReads: 2,
      consecutiveFailures: 2,
    });
    fence.stop();
  });

  /** A storage outage must never take a healthy primary down. */
  it('changes nothing on read or parse failures, and counts them', async () => {
    const { fence, w, onStandDown } = await serving();
    w.marker = new Error('storage down');
    await fence.checkOnce();
    w.marker = 'not json';
    await fence.checkOnce();
    expect(onStandDown).not.toHaveBeenCalled();
    expect(fence.stats).toMatchObject({ state: 'serving', consecutiveFailures: 2, active: ME });

    w.marker = marker(ME, 5);
    await fence.checkOnce();
    expect(fence.stats.consecutiveFailures).toBe(0);
    fence.stop();
  });

  it('reports once per episode when the last good read is older than five minutes', async () => {
    const { fence, w, report } = await serving();
    w.marker = new Error('storage down');
    await elapse(4 * 60_000);
    expect(report).not.toHaveBeenCalled();

    await elapse(2 * 60_000);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('fence.stale', expect.any(String), expect.any(Object));

    await elapse(30 * 60_000);
    expect(report).toHaveBeenCalledTimes(1);

    // A good read ends the episode; the next outage is a new one.
    w.marker = marker(ME, 5);
    await elapse(15_000);
    w.marker = new Error('storage down again');
    await elapse(6 * 60_000);
    expect(report).toHaveBeenCalledTimes(2);
    fence.stop();
  });

  /** Nothing the fence calls out to may throw into a timer and crash the process. */
  it('contains a throwing stand-down handler and reporter', async () => {
    const { fence, w } = await serving({
      onStandDown: () => {
        throw new Error('handler broke');
      },
      report: () => {
        throw new Error('reporter broke');
      },
    });
    w.marker = marker(OTHER, 9);
    await expect(fence.checkOnce()).resolves.toBeUndefined();
    expect(fence.stats.state).toBe('standing-down');
  });

  /**
   * The override exists for a failover during a storage outage, when the
   * marker could not be rewritten. When storage comes back it still names the
   * old primary, and standing down then would take the only live box off air.
   */
  it('never stands down while told to assume it is active, and reports that once', async () => {
    const { fence, w, onStandDown, report } = await serving({ assumeActive: true });
    w.marker = marker(OTHER, 6);
    await fence.checkOnce();
    await fence.checkOnce();
    expect(onStandDown).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('fence.override', expect.any(String), expect.any(Object));
    expect(fence.stats.state).toBe('serving');
    fence.stop();
  });

  it('exposes its state for /diagnostics', async () => {
    const { fence } = await serving();
    expect(fence.stats).toEqual({
      configured: true,
      node: ME,
      state: 'serving',
      assumeActive: false,
      active: ME,
      epoch: 5,
      lastOkAt: expect.any(String),
      consecutiveFailures: 0,
      failedReads: 0,
      lowerEpochReads: 0,
      lastError: null,
      inRecovery: false,
    });
    fence.stop();
  });

  it('clears its timer on stop', async () => {
    const { fence } = await serving();
    fence.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(fence.stats.state).toBe('stopped');
  });
});
