import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidRequestCounter } from './invalidRequests.js';
import { fakeLogger } from './testUtils.js';

/**
 * Discord bans an IP that makes too many 401, 403 and 429 responses in ten
 * minutes, and every process on one address shares that allowance. Nothing
 * counted them, so the combined rate of several processes on one host was
 * unknown.
 */

const TEN_MINUTES = 10 * 60_000;

function build() {
  const logger = fakeLogger();
  const warn = vi.fn();
  (logger as unknown as Record<string, unknown>).warn = warn;
  const rest = new EventEmitter();
  const counter = new InvalidRequestCounter({ logger });
  counter.attach(rest);
  return { counter, rest, warn };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('InvalidRequestCounter', () => {
  it('counts every invalid request the REST client warns about', () => {
    const { counter, rest } = build();
    counter.start();
    rest.emit('invalidRequestWarning', { count: 1, remainingTime: 1 });
    rest.emit('invalidRequestWarning', { count: 2, remainingTime: 1 });
    expect(counter.stats.currentWindowCount).toBe(2);
    counter.stop();
  });

  it('logs the count per ten minutes at warn, with no request detail', async () => {
    const { counter, rest, warn } = build();
    counter.start();
    for (let i = 0; i < 7; i += 1) rest.emit('invalidRequestWarning', { count: i + 1 });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(warn).toHaveBeenCalledTimes(1);
    const [context, message] = warn.mock.calls[0]!;
    expect(context).toEqual({ invalidRequests: 7, windowMinutes: 10 });
    expect(message).toMatch(/invalid/i);
    expect(counter.stats).toMatchObject({
      currentWindowCount: 0,
      lastWindowCount: 7,
      lastWindowEndedAt: expect.any(String),
      total: 7,
    });
    counter.stop();
  });

  /** A quiet window is the normal case, and a warn every ten minutes would be noise. */
  it('does not log a window with none, but still records it', async () => {
    const { counter, rest, warn } = build();
    counter.start();
    rest.emit('invalidRequestWarning', { count: 1 });
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(counter.stats.lastWindowCount).toBe(0);
    expect(counter.stats.total).toBe(1);
    counter.stop();
  });

  it('stops its timer and its listener', () => {
    const { counter, rest } = build();
    counter.start();
    counter.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(rest.listenerCount('invalidRequestWarning')).toBe(0);
  });
});
