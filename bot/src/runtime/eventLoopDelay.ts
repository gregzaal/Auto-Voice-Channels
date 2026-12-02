import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/** The histogram's timer interval. Every sample includes it, so it is subtracted. */
const RESOLUTION_MS = 10;

/**
 * How late this process's event loop runs, as a p99 per window.
 *
 * Node's `monitorEventLoopDelay` fires a native timer every 10 ms and records
 * how long each interval actually took. An idle loop therefore reads about
 * 10 ms; the excess is the delay, which is what is reported. On a host that
 * reports no CPU steal this, with gateway ping, is the only sign of a noisy
 * neighbour.
 *
 * The native timer is unref'd by Node, so a running monitor never holds the
 * process open.
 */
export class EventLoopDelay {
  private histogram: IntervalHistogram | undefined;

  start(): void {
    if (this.histogram) return;
    this.histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    this.histogram.enable();
  }

  /**
   * The p99 delay in ms since the previous take, then a reset. Undefined when
   * not started or when the window holds no samples.
   */
  takeP99Ms(): number | undefined {
    const histogram = this.histogram;
    if (!histogram || histogram.count === 0) return undefined;
    const p99Ms = histogram.percentile(99) / 1e6;
    histogram.reset();
    return Math.max(0, Math.round(p99Ms - RESOLUTION_MS));
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = undefined;
  }
}
