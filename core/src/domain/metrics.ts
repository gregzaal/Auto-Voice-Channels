/**
 * The metric store's vocabulary.
 *
 * Two narrow tables (`metrics_hourly`, `metrics_daily`) hold every operational
 * time series, and this module is the only place that says what a metric *means*.
 * Narrow and generic beats wide and typed: a new metric is a new string here, not
 * a migration.
 *
 * That is not the same as "any string works". Every write resolves its
 * definition, because two properties of a series cannot be inferred from a row:
 * how concurrent writers combine (`writeOperator`) and how 24 hourly rows become
 * one daily row (`rollupOperator`). A typo'd name with no definition would
 * silently become a parallel series nobody charts and the rollup could not
 * summarise, so an unknown name is an error rather than a new metric.
 */

import { DEFAULT_FLEET, type Fleet } from './fleets.js';

/**
 * How a metric aggregates. Declared per metric because these differ and getting
 * one wrong produces a chart that is confidently wrong rather than obviously
 * broken.
 *
 * | kind | within one bucket | hourly -> daily |
 * | --- | --- | --- |
 * | `gauge` | last value wins | last value in the day |
 * | `counter` | running total (monotonic) | sum |
 * | `peak` | max | max |
 * | `cumulative` | monotonic total | last value |
 */
export const METRIC_KINDS = ['gauge', 'counter', 'peak', 'cumulative'] as const;

export type MetricKind = (typeof METRIC_KINDS)[number];

/**
 * Who a metric row is about.
 *
 * - `fleet` — a fact about one bot's own operation. Beta created 40 rooms, prod
 *   created 900. Summing across fleets is meaningful, and so is filtering.
 * - `shared` — a fact about the customer base, derived from tables that have no
 *   fleet column at all (`guilds`, `subscriptions`). One entitlement per guild
 *   whichever bot it is running, so these are written **once** cluster-wide.
 *
 * The distinction has to be in the row, not in a convention, because the failure
 * mode is silent: two fleets each writing `guilds.installed = 1004` and a reader
 * summing them reports 2008 installs. Shared rows carry
 * {@link METRIC_SHARED_SCOPE} in the fleet column so that sum is impossible by
 * construction.
 */
export type MetricScope = 'fleet' | 'shared';

/**
 * The fleet-column value for a shared-scope row.
 *
 * `ops_audit.fleet` solves the same problem by being nullable - a web-console
 * action originates outside any fleet, and recording one would be a lie. This
 * column cannot be: it is part of the primary key, and Postgres primary keys are
 * NOT NULL. (A unique index over a nullable column is not a substitute: NULLs
 * compare distinct by default, so the idempotent upsert would insert a second
 * row instead of updating the first, and `NULLS NOT DISTINCT` needs Postgres 15+
 * which is not something a self-hoster's database is guaranteed to be.)
 *
 * So the column is plain `text` holding a {@link Fleet} or this sentinel, and
 * deliberately **not** the `FLEETS` enum. Widening `Fleet` itself to carry
 * `'shared'` would leak a non-fleet into `shard_leases`, `runtime_flags` and
 * `fleetOrdinal`, whose ordinals are baked into live advisory-lock keys.
 */
export const METRIC_SHARED_SCOPE = 'shared';

/** What a metric row's fleet column may hold. */
export type MetricFleet = Fleet | typeof METRIC_SHARED_SCOPE;

/**
 * Which table a metric lives in.
 *
 * **Cardinality discipline**: fleet-wide metrics are hourly, per-guild
 * metrics are **daily only**. At 10k guilds an hourly per-guild metric is 240k
 * rows a day and the table stops being cheap. A metric whose `key` is a guild id
 * must declare `daily`, and {@link metricDefinition} is what makes that a
 * checkable property rather than a note in a document.
 */
export type MetricResolution = 'hourly' | 'daily';

export interface MetricDefinition {
  kind: MetricKind;
  scope: MetricScope;
  /** Defaults to `hourly`. `daily` skips the hourly table entirely. */
  resolution?: MetricResolution;
  /** What the `key` dimension holds, or null when the metric has no dimension. */
  dimension: string | null;
  /** One line, for the operator console's own tooltips and for humans here. */
  describe: string;
}

/**
 * Every metric the collector writes.
 *
 * Adding one is a code change and not a migration, which is the point of the
 * narrow schema. Removing one needs no migration either: old rows keep their
 * name and simply stop being written, so history survives a rename as two
 * series rather than as a gap.
 */
export const METRICS = {
  // -- Shared: the customer base, written once cluster-wide -------------------
  /** Guilds the bot is in, by the shared removal marker. */
  GUILDS_INSTALLED: 'guilds.installed',
  /** Guilds per auth status: the entitlement distribution. */
  GUILDS_STATUS: 'guilds.status',
  /** Sum of the latest member-count sample across installed guilds. */
  GUILDS_MEMBER_REACH: 'guilds.member_reach',
  /** Subscriptions in good standing, per tier. */
  SUBSCRIPTIONS_ACTIVE: 'subscriptions.active',

  // -- Per fleet, derived centrally from the fleet-scoped tables --------------
  /** Guilds this fleet's bot is actually in (`guild_fleet_presence`). */
  GUILDS_PRESENT: 'guilds.present',
  /** Live secondary channels. A peak, not a gauge - see below. */
  ROOMS_TRACKED: 'rooms.tracked',
  /** Creator/primary channels configured. */
  CHANNELS_CREATOR: 'channels.creator',

  // -- Per fleet, accumulated in memory on the hot path and flushed ----------
  /** Secondary channels created. */
  ROOMS_CREATED: 'rooms.created',
  /**
   * Secondary channels created, keyed by guild. Daily only.
   *
   * The only durable per-guild record that AVC did anything for a server:
   * `secondary_channels` rows are deleted the moment a room empties, so that
   * table answers "which rooms are live now" and can never answer "did this
   * server use AVC this week". Nothing else survives a room's lifetime.
   */
  ROOMS_CREATED_BY_GUILD: 'rooms.created.by_guild',
  /** Secondary channels cleaned up. */
  ROOMS_DELETED: 'rooms.deleted',
  /** Companion text channels created. */
  COMPANION_TEXT_CREATED: 'companion_text.created',
  /** Companion text channels deleted, including orphans swept. */
  COMPANION_TEXT_DELETED: 'companion_text.deleted',
  /**
   * Companion text channels that could not be created.
   *
   * Separate from `errors` deliberately: a failure here is not a failure of the
   * room, so folding it into the error categories would make a guild whose
   * rooms all work look broken.
   */
  COMPANION_TEXT_FAILED: 'companion_text.failed',
  /** Room control panels posted into a new room's chat. */
  CONTROL_PANEL_POSTED: 'control_panel.posted',
  /**
   * Room control panels edited to match a room that changed.
   *
   * Counts EDITS ACTUALLY ISSUED, not re-renders considered: the panel is
   * re-derived on every rerender and a fingerprint stops the ones that would
   * change nothing, so this number is the traffic and the difference between it
   * and the rerender rate is what the fingerprint is saving.
   */
  CONTROL_PANEL_UPDATED: 'control_panel.updated',
  /**
   * Room control panels that could not be posted. The room itself still works.
   *
   * Counted separately from `errors` for the reason `companion_text.failed` is:
   * this failure is expected in any server whose category denies the bot Send
   * Messages, and folding it into the error series would make a fleet whose
   * rooms all work look broken.
   */
  CONTROL_PANEL_FAILED: 'control_panel.failed',
  /** Slash commands invoked, keyed by command name. */
  COMMANDS_INVOKED: 'commands.invoked',
  /** Slash commands invoked, keyed by the invoking user's Discord locale. */
  COMMANDS_LOCALE: 'commands.locale',
  /** Handled errors, keyed by coarse category. */
  ERRORS: 'errors',
  /**
   * Configuration imports, keyed by outcome.
   *
   * `commands.invoked` cannot answer this. It fires before the command switch,
   * so for `/import` it counts the PREVIEW: fifty admins reading a diff and
   * fifty configurations replaced are the same number there. `applied` and
   * `partial` are the two an operator actually needs and neither is recoverable
   * from any table afterwards.
   */
  CONFIG_IMPORTS: 'config.imports',
  /** Deepest total dispatcher queue depth seen in the bucket. */
  QUEUE_DEPTH_PEAK: 'queue.depth.peak',
  /** Most guilds with a tripped circuit-breaker seen in the bucket. */
  CIRCUITS_TRIPPED_PEAK: 'circuits.tripped.peak',
  /** Highest resident set size seen in the bucket, keyed by instance. */
  PROCESS_RSS_PEAK: 'process.rss_peak',
  /** Highest gateway heartbeat round trip seen in the bucket, keyed by instance. */
  GATEWAY_PING_PEAK: 'gateway.ping_peak',
  /** Worst per-flush p99 event-loop delay seen in the bucket, keyed by instance. */
  EVENT_LOOP_DELAY_P99_PEAK: 'process.event_loop_delay_p99_peak',

  // -- Per fleet, polled from Discord and written straight through -----------
  // Facts about the APPLICATION, not about a machine, so every instance polls
  // the same answer and writes it to the same row. See the gauge block below.
  /** Shards Discord currently recommends for this application. */
  GATEWAY_RECOMMENDED_SHARDS: 'gateway.recommended_shards',
  /** Shards this application may identify in parallel per 5s window. */
  GATEWAY_MAX_CONCURRENCY: 'gateway.max_concurrency',
  /** Identify sessions consumed out of the daily allowance. A peak. */
  GATEWAY_SESSION_USED: 'gateway.session_used',
  /** The daily identify allowance itself, so `used` has a denominator. */
  GATEWAY_SESSION_TOTAL: 'gateway.session_total',
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];

const DEFINITIONS: Record<MetricName, MetricDefinition> = {
  [METRICS.GUILDS_INSTALLED]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'Guilds with no removal marker on the shared row.',
  },
  [METRICS.GUILDS_STATUS]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: 'auth status',
    describe: 'Installed guilds per auth status.',
  },
  [METRICS.GUILDS_MEMBER_REACH]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'Sum of the latest member-count sample across installed guilds.',
  },
  [METRICS.SUBSCRIPTIONS_ACTIVE]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: 'tier',
    describe: 'Subscriptions in good standing, per tier.',
  },
  [METRICS.GUILDS_PRESENT]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: "Guilds this fleet's bot is present in.",
  },
  /**
   * `peak`, not `gauge`, and the reason is the daily rollup.
   *
   * A gauge's day is its last hourly sample, which for rooms is the value at
   * midnight UTC - the daily trough almost everywhere people play games. "Most
   * rooms live at once today" is both the more useful operator number and the
   * honest measure of peak concurrency. The hourly row is still an instantaneous sample; only the
   * summary differs.
   */
  [METRICS.ROOMS_TRACKED]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Live secondary channels, sampled hourly. Daily value is the peak sample.',
  },
  [METRICS.CHANNELS_CREATOR]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'Creator channels configured.',
  },
  [METRICS.ROOMS_CREATED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Secondary channels created.',
  },
  /**
   * `daily`, which the cardinality rule above makes mandatory rather than
   * preferred: at 10k guilds an hourly per-guild counter is 240k rows a day.
   *
   * `fleet` scope, like every other hot-path counter, even though the question
   * it answers ("is this server using AVC") is about the customer. A guild
   * running two of our bots gets a row per fleet, and the reader asks whether
   * ANY fleet created a room for it - the same treatment `/admin`'s channel
   * counts already give a two-bot guild. Writing it as `shared` would instead
   * have two fleets' hot paths racing over one row.
   */
  [METRICS.ROOMS_CREATED_BY_GUILD]: {
    kind: 'counter',
    scope: 'fleet',
    resolution: 'daily',
    dimension: 'guild id',
    describe:
      'Secondary channels created per guild, per day. The only durable proof a server uses AVC.',
  },
  [METRICS.ROOMS_DELETED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Secondary channels cleaned up.',
  },
  [METRICS.COMPANION_TEXT_CREATED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Companion text channels created for rooms whose creator channel opted in.',
  },
  [METRICS.COMPANION_TEXT_DELETED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Companion text channels deleted with their room, or swept as orphans.',
  },
  [METRICS.COMPANION_TEXT_FAILED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Companion text channels that could not be created. The room itself still works.',
  },
  [METRICS.CONTROL_PANEL_POSTED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: "Room control panels posted into a new room's chat.",
  },
  [METRICS.CONTROL_PANEL_UPDATED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Room control panels edited to match a room that changed.',
  },
  [METRICS.CONTROL_PANEL_FAILED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Room control panels that could not be posted. The room itself still works.',
  },
  [METRICS.COMMANDS_INVOKED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'command name',
    describe: 'Slash commands invoked. The one product metric nothing else can recover.',
  },
  [METRICS.COMMANDS_LOCALE]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'discord locale',
    describe: 'Slash commands invoked per Discord client locale, for localization sizing.',
  },
  [METRICS.ERRORS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'error category',
    describe: 'Handled errors by coarse category.',
  },
  [METRICS.CONFIG_IMPORTS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'outcome',
    describe:
      'Configuration imports by outcome: previewed, applied, partial, or refused with a reason.',
  },
  [METRICS.QUEUE_DEPTH_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Deepest total dispatcher queue depth in the bucket.',
  },
  [METRICS.CIRCUITS_TRIPPED_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Most guilds with a tripped circuit-breaker in the bucket.',
  },
  /**
   * Keyed by INSTANCE, which reads oddly next to the `instance` column and is
   * the only shape that answers the question this metric exists for.
   *
   * Both aggregation levels sum across instances before summarising: the daily
   * rollup does `sum(value) ... group by bucket, metric, fleet, key` and only
   * then takes `max`, and `readSeries` sums across instances too. That is right
   * for a fleet total like `rooms.tracked`, where each machine holds a share of
   * one number, and wrong for RSS, where each machine has its own. Summed, the
   * daily row would be total fleet memory, which is exactly not "how much did
   * the busiest machine use" -- the number the memory-headroom alert needs.
   *
   * `key` survives both aggregations and `instance` does not, so the instance id
   * goes in `key`. At one machine the two are the same number and nothing looks
   * wrong, which is precisely why this has to be decided now rather than at the
   * moment a second machine makes it wrong.
   */
  [METRICS.PROCESS_RSS_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe: 'Peak resident set size in bytes, per instance.',
  },
  /**
   * The two contention signals, keyed by instance for the reason above: a sum
   * of two machines' worst latency is nobody's latency.
   *
   * They exist for hosts that report no CPU steal, where a noisy neighbour shows
   * up only as this process running late. Gateway ping is Discord's heartbeat
   * round trip, which includes the time this process takes to notice the ACK;
   * event-loop delay is how late a 10ms timer fires, measured directly.
   */
  [METRICS.GATEWAY_PING_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe:
      "Highest gateway heartbeat round trip of the instance's slowest shard, in milliseconds.",
  },
  [METRICS.EVENT_LOOP_DELAY_P99_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe:
      'Worst p99 event-loop delay in milliseconds over any five-minute window, per instance.',
  },

  /**
   * The gateway block: facts about the Discord APPLICATION, not the machine.
   *
   * `scope: 'fleet'` rather than `'shared'`, because a Fleet *is* an
   * application and Discord's identify limits are per application. `shared`
   * would have two fleets overwriting one row with each other's numbers.
   *
   * Written directly through `writePoints` with an empty `instance`, not
   * through the accumulator. Every instance of a fleet polls the identical
   * answer, so an empty instance means one row per fleet per bucket and the
   * `gauge` write operator (`overwrite`) makes concurrent writers idempotent
   * by construction, with no leader election. Routing them through the flush
   * path instead would stamp each machine's own instance id and `readSeries`
   * would sum them into N times the real value.
   *
   * They are deliberately NOT in `DERIVED_METRICS`: the gauge sweep deletes
   * empty-instance rows for everything in that list before re-inserting, and
   * `collectGauges` is pure SQL with no REST client, so it could never produce
   * a replacement.
   */
  [METRICS.GATEWAY_RECOMMENDED_SHARDS]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'Shards Discord recommends for this application.',
  },
  [METRICS.GATEWAY_MAX_CONCURRENCY]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'Shards that may identify in parallel per 5s window.',
  },
  /**
   * `used`, not `remaining`, and a peak rather than a gauge.
   *
   * A gauge's day is its last hourly sample, so `session_remaining` would be
   * recorded as the budget at 23:00 UTC -- after the daily reset has very
   * likely restored it to full. That hides the restart loop this exists to
   * catch, which is the whole point of watching it. Peak `used` is the same
   * information the right way up: the maximum used is the minimum remaining,
   * and `peak` rolls up as `max`.
   */
  [METRICS.GATEWAY_SESSION_USED]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Identify sessions consumed out of the daily allowance. Peak in the bucket.',
  },
  [METRICS.GATEWAY_SESSION_TOTAL]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'The daily identify allowance, so used has a denominator.',
  },
};

/** Every defined metric name, for tooling that enumerates them. */
export const METRIC_NAMES = Object.keys(DEFINITIONS) as MetricName[];

/**
 * The definition for a metric name, or a throw.
 *
 * Throwing rather than defaulting is deliberate: a default kind would make a
 * typo look like a working metric right up to the point where its daily rollup
 * summarises it with the wrong operator, months later, in a chart.
 */
export function metricDefinition(name: string): MetricDefinition {
  const definition = DEFINITIONS[name as MetricName];
  if (!definition) throw new Error(`unknown metric: ${name}`);
  return definition;
}

/** Where a metric's rows live. */
export function metricResolution(name: string): MetricResolution {
  return metricDefinition(name).resolution ?? 'hourly';
}

/**
 * The fleet-column value a metric's rows carry.
 *
 * Shared metrics ignore the writing fleet entirely, which is what stops the
 * cluster singleton stamping `prod` on a fact it computed while running as beta.
 */
export function metricFleet(name: string, writer: Fleet = DEFAULT_FLEET): MetricFleet {
  return metricDefinition(name).scope === 'shared' ? METRIC_SHARED_SCOPE : writer;
}

/**
 * How two writes to the *same* row combine.
 *
 * Every write is an upsert on the full primary key, and the key includes the
 * writing instance precisely so this can be idempotent (golden rule 1 applied to
 * telemetry): each instance owns its own row per bucket and rewrites its own
 * running total, so a retried flush lands on the same number instead of doubling
 * it. Readers sum across instances.
 *
 * `greatest` for counters is the second half of that: an instance restarting
 * mid-bucket loses its in-memory accumulator, and a bare overwrite would replace
 * the pre-restart total with a smaller post-restart one, erasing counts that had
 * already been flushed. `greatest` makes a restart able to stall a counter but
 * never to walk it backwards. The collector also re-reads its own row on boot,
 * so in practice it resumes rather than stalls.
 */
export function writeOperator(kind: MetricKind): 'overwrite' | 'greatest' {
  return kind === 'gauge' ? 'overwrite' : 'greatest';
}

/**
 * The SQL aggregate that collapses a metric's hourly rows into its daily value.
 *
 * The kind decides it, and getting it wrong is how a chart becomes confidently
 * wrong rather than obviously broken: summing a gauge inflates it 24x, and taking
 * the last value of a counter reports one hour as a day. There is deliberately no
 * TypeScript twin of this reduction - one existed briefly, called by nothing but
 * its own test, which is a second implementation free to drift from the SQL that
 * actually runs. `metrics.integration.test.ts` pins each kind against real
 * Postgres instead.
 */
export function rollupAggregate(kind: MetricKind): 'sum' | 'max' | 'last' {
  switch (kind) {
    case 'counter':
      return 'sum';
    case 'peak':
      return 'max';
    case 'gauge':
    case 'cumulative':
      return 'last';
  }
}

/** UTC hour bucket for a moment. */
export function hourBucket(at: Date): Date {
  const bucket = new Date(at.getTime());
  bucket.setUTCMinutes(0, 0, 0);
  return bucket;
}

/** UTC day bucket for a moment. */
export function dayBucket(at: Date): Date {
  const bucket = new Date(at.getTime());
  bucket.setUTCHours(0, 0, 0, 0);
  return bucket;
}

/**
 * How long hourly rows are kept. Daily rows are kept forever, which is what
 * cohort charts need.
 *
 * That was free while every daily row was per fleet. `rooms.created.by_guild`
 * is the first per-guild one, so `metrics_daily` now grows by roughly one row
 * per active guild per FLEET per day, and nothing prunes it. Per fleet rather
 * than per machine, because a guild lives on exactly one shard and so is
 * counted by exactly one instance - but the instance id is in the primary key
 * and the rollup skips daily metrics, so a shard handoff mid-day does add a row
 * and those ids are never collapsed. `metricsDaily`'s own schema comment says
 * machine ids must not persist in this table; for this metric they currently
 * do, which is half of what `metrics.daily_retention` in `deadlines.ts` exists
 * to settle. At today's base this is a few hundred thousand rows a year, cheap
 * to store and indexed for every read the console makes - but it is the term
 * that decides when daily retention stops being free, and the thing to measure
 * before adding a second per-guild metric.
 *
 * Retention defaults to 90 days. Reassess storage cost before extending it or
 * adding per-guild metrics: retained rows grow with both duration and cardinality.
 */
export const METRICS_HOURLY_RETENTION_DAYS = 90;

/**
 * How stale the newest hourly bucket may be before the collector counts as
 * broken.
 *
 * A collector dying quietly is a dangerous failure mode, because every chart
 * downstream can read zero and look
 * like a real answer. Two buckets of slack absorbs a deploy and a missed tick;
 * past that, the reader must render staleness instead of a shape.
 */
export const METRICS_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
