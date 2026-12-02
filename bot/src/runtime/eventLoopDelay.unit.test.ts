import { afterEach, describe, expect, it } from 'vitest';
import { EventLoopDelay } from './eventLoopDelay.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function block(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* hold the event loop */
  }
}

describe('EventLoopDelay', () => {
  let monitor: EventLoopDelay | undefined;

  afterEach(() => {
    monitor?.stop();
    monitor = undefined;
  });

  it('reads nothing before it is started', () => {
    monitor = new EventLoopDelay();
    expect(monitor.takeP99Ms()).toBeUndefined();
  });

  /**
   * The histogram's own timer fires every 10 ms, so an idle loop reads about
   * 10 ms. That baseline is subtracted: an idle process reports close to 0.
   */
  it('reports the delay beyond its own timer resolution, and resets per take', async () => {
    monitor = new EventLoopDelay();
    monitor.start();
    await sleep(100);
    const idle = monitor.takeP99Ms();
    expect(idle).toBeDefined();
    expect(idle!).toBeLessThan(25);

    await sleep(30);
    block(150);
    await sleep(50);
    const busy = monitor.takeP99Ms();
    expect(busy!).toBeGreaterThanOrEqual(100);

    await sleep(100);
    // The block above belonged to the previous window.
    expect(monitor.takeP99Ms()!).toBeLessThan(100);
  });

  it('reads nothing once stopped', async () => {
    monitor = new EventLoopDelay();
    monitor.start();
    await sleep(50);
    monitor.stop();
    expect(monitor.takeP99Ms()).toBeUndefined();
  });
});
