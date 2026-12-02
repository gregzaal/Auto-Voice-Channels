import { RESTEvents } from 'discord.js';
import type { Logger } from '@avc/core';

/** Discord's own window for invalid requests. */
const WINDOW_MS = 10 * 60_000;

/** The slice of an event emitter this needs, so a test can pass a plain one. */
interface RestEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface InvalidRequestStats {
  windowMinutes: number;
  /** Invalid requests in the window still open. */
  currentWindowCount: number;
  /** Invalid requests in the last closed window. */
  lastWindowCount: number | null;
  lastWindowEndedAt: string | null;
  /** Since the process started. */
  total: number;
}

/**
 * Counts Discord REST responses of 401, 403 and 429 per ten-minute window.
 *
 * Discord bans an IP that makes too many of these in ten minutes, and the
 * allowance is shared by every process behind one address. This is what makes
 * the combined rate knowable: each process logs its count once per window at
 * warn, with counts only (the logger's base fields carry the instance), and
 * `/diagnostics` shows the last window.
 *
 * Fed by `@discordjs/rest`'s `invalidRequestWarning` event, which fires every
 * `invalidRequestWarningInterval` invalid requests. The client is built with
 * that interval at 1 so every invalid request is an event. Short-lived REST
 * clients built elsewhere (command registration, the boot-time gateway lookup)
 * keep the default and are not counted.
 */
export class InvalidRequestCounter {
  private current = 0;
  private last: number | null = null;
  private lastEndedAt: Date | null = null;
  private total = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly attached: { rest: RestEmitter; listener: () => void }[] = [];

  constructor(private readonly deps: { logger: Logger }) {}

  /** Counts this REST client's invalid requests. */
  attach(rest: RestEmitter): void {
    const listener = (): void => {
      this.current += 1;
      this.total += 1;
    };
    rest.on(RESTEvents.InvalidRequestWarning, listener);
    this.attached.push({ rest, listener });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.closeWindow(), WINDOW_MS);
    this.timer.unref();
  }

  private closeWindow(): void {
    const count = this.current;
    this.current = 0;
    this.last = count;
    this.lastEndedAt = new Date();
    if (count > 0) {
      this.deps.logger.warn(
        { invalidRequests: count, windowMinutes: WINDOW_MS / 60_000 },
        'Discord invalid requests (401, 403, 429) in the last ten minutes',
      );
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const { rest, listener } of this.attached.splice(0)) {
      rest.off(RESTEvents.InvalidRequestWarning, listener);
    }
  }

  get stats(): InvalidRequestStats {
    return {
      windowMinutes: WINDOW_MS / 60_000,
      currentWindowCount: this.current,
      lastWindowCount: this.last,
      lastWindowEndedAt: this.lastEndedAt?.toISOString() ?? null,
      total: this.total,
    };
  }
}
