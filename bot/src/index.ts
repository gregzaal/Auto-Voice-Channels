import {
  AiUsageRepository,
  AutoChannelRepository,
  BillingNotificationRepository,
  BillingRunRepository,
  createDatabase,
  createLogger,
  GuildFleetPresenceRepository,
  GuildRepository,
  AlertRepository,
  isEntitled,
  CompanionChannelRepository,
  JoinChannelRepository,
  loadConfig,
  ManagedChannelRepository,
  MemberAccessListRepository,
  MEMBER_PREFS_ORPHAN_GRACE_MS,
  MEMBER_PREFS_ORPHAN_SWEEP_LIMIT,
  MemberPoolGuildRepository,
  MemberPoolRepository,
  MemberRoomPrefsRepository,
  METRICS,
  MetricsRepository,
  OpsAuditRepository,
  DEFAULT_FLEET,
  probeForManifest,
  resolveDiscordUserId,
  PgNotifier,
  runMigrations,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  SecondaryChannelRepository,
  SettingsCache,
  shardCapFor,
  ShardLeaseRepository,
  SubscriptionRepository,
  SUPPORTER_SYNC_CHANNEL,
  type Logger,
} from '@avc/core';
import v8 from 'node:v8';
import { REST, Routes, type Client } from 'discord.js';
import { GuildDispatcher } from './runtime/dispatcher.js';
import { DEFAULT_TASK_TIMEOUT_MS } from './runtime/guildQueue.js';
import { RuntimeCreationGate } from './runtime/creationGate.js';
import { ShardLeaseManager } from './runtime/shardLeaseManager.js';
import { runIdle } from './runtime/idle.js';
import { PgIdentifyThrottler } from './runtime/identifyThrottler.js';
import {
  drainBeforeHandler,
  installShutdown,
  SELF_DRAIN_DEADLINE_MS,
  type BootResources,
  type ShutdownHandler,
} from './runtime/shutdown.js';
import { passFence } from './runtime/fenceBoot.js';
import { EventLoopDelay } from './runtime/eventLoopDelay.js';
import { InvalidRequestCounter } from './runtime/invalidRequests.js';
import { AlertScheduler } from './runtime/alertScheduler.js';
import { GatewaySupervisor } from './runtime/gatewaySupervisor.js';
import { connectGateway } from './runtime/gatewayLogin.js';
import { BackupScheduler } from './runtime/backupScheduler.js';
import { TopggScheduler } from './runtime/topggScheduler.js';
import { SupporterRoles } from './features/support/supporterRoles.js';
import { buildWatchChecks } from './runtime/watchChecks.js';
import { MetricsCollector, type GatewayLimits } from './runtime/metricsCollector.js';
import { categorizeError } from './ops/describeError.js';
import { TopggClient } from './ops/topgg.js';
import { HealthServer, type HealthReport, type SubsystemStatus } from './ops/health.js';
import {
  AdminChannelReporter,
  NullErrorReporter,
  PersistentErrorReporter,
  RecordingErrorReporter,
  type ErrorReporter,
} from './ops/errorReporter.js';
import { ServerLogger } from './ops/serverLog.js';
import { PermissionProblemNotifier } from './ops/permissionProblemNotifier.js';
import { buildGatewayClient } from './gateway/client.js';
import { createGatewayHealth } from './gateway/gatewayHealth.js';
import {
  AccessCommands,
  ChannelLimitTracker,
  CompanionTextService,
  ControlPanelPoster,
  DiscordVoiceActions,
  DiscordVoiceView,
  GuildSettingsService,
  PermissionProblemTracker,
  PrivacyService,
  Reconciler,
  registerJoinRequests,
  registerVoiceGateway,
  VoiceCommands,
  VoiceFeature,
  VoteKickManager,
} from './features/voice/index.js';
import { buildCommandDefinitions, registerCommands } from './commands/definitions.js';
import { registerInteractionHandler } from './commands/interactions.js';
import { createImportSessionStore } from './commands/importCommand.js';
import { OpenAiCompatClient, TemplateAssistant } from './features/templateAssistant/index.js';
import {
  BillingReconciler,
  DiscordBillingNotifier,
  EntitlementGate,
  ExpiredJoinNotifier,
  registerGuildOnboarding,
} from './features/billing/index.js';
import {
  backfillGuildIdentities,
  preferredLocaleHistogram,
  registerGuildIdentity,
} from './features/guildIdentity.js';
import { readCommandAccess } from './features/voice/commandAccess.js';
import { readTextChannelRole } from './features/voice/guildSettings.js';
import { COMMIT, VERSION } from './version.js';

/**
 * How often each instance re-derives its fleet's guild presence.
 *
 * Cheap (one bulk upsert plus one narrowing update) and only has to be
 * faster than the notification TTL, since its job is to stop a queued
 * notification being handed to a fleet that has been kicked out.
 */
const PRESENCE_SYNC_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Composition root. Wires config → logging → DB (+ migrations) → shard leases →
 * dispatcher → health server, and installs a graceful-drain shutdown.
 *
 * The same binary serves the scaled hosted service and a self-hosted instance;
 * only config differs. At a single instance the lease manager claims all shards.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
    base: { instanceId: config.instanceId, version: VERSION, commit: COMMIT },
  });

  logger.info({ selfHosted: config.selfHosted, totalShards: config.totalShards }, 'starting bot');
  installProcessGuards(logger);

  const {
    db,
    pool,
    close: closeDb,
  } = createDatabase({
    connectionString: config.databaseUrl,
    applicationName: `avc-bot-${config.fleet}`,
    onPoolError: (err) => logger.warn({ err }, 'idle database client errored, pool discarded it'),
  });

  // Populated once the shutdown handler is installed; lets the lease-loss reaction
  // and a fence stand-down reuse the graceful-drain path. Until then a lease-loss
  // falls back to exit(1) and a stand-down to exit(0).
  const shutdown: { request?: ShutdownHandler } = {};
  /**
   * The lease manager's alert sink, filled in once the Discord client exists:
   * the reporter needs a client to post with, and the client needs the lease
   * manager to know which shards to connect. A condition raised before the
   * reporter is built is logged and not reported, which only covers the
   * boot-time claim.
   */
  const opsReport: {
    report?: (kind: string, message: string, context: Record<string, unknown>) => void;
  } = {};

  /**
   * The fence, before migrations and before the gateway logs in. Unconfigured
   * (every self-host) this returns at once and does nothing. Configured, it
   * holds boot until the marker names this node and the database accepts
   * writes: a standby's or an old primary's database must not be migrated, and
   * slash commands are handled whether or not leases are proven, so a fenced
   * process must never reach `client.login()`.
   */
  const fence = await passFence({ config, logger, pool, closeDb });
  /**
   * What boot has built so far, for a stand-down that lands before the drain
   * handler exists. Filled in as each piece is constructed.
   */
  const bootResources: BootResources = { logger };
  /** Set once a mid-boot stand-down has begun, so boot does not carry on past it. */
  const earlyStandDown = { started: false };
  /**
   * Watching from here on, with no blind window: a marker naming another node
   * stands the process down through the same drain a SIGTERM uses (stop new
   * work, drain guild queues, destroy the gateway, release leases) and exits 0,
   * which an `on-failure` restart policy does not restart.
   *
   * Before the drain handler exists, boot may already be in gateway login with
   * ready shards handling commands, so it runs the boot-time subset of the
   * drain instead, bounded by the same deadline, and exits 0 either way.
   */
  fence?.startMonitoring({
    report: (kind, message, context) => opsReport.report?.(kind, message, context),
    onStandDown: () => {
      if (shutdown.request) {
        shutdown.request('fence-stand-down', 0, { selfInitiated: true });
        return;
      }
      if (earlyStandDown.started) return;
      earlyStandDown.started = true;
      logger.info('standing down mid-boot, before the drain handler exists');
      // Ref'd on purpose, like the full drain's deadline: it is the exit guarantee.
      setTimeout(() => process.exit(0), SELF_DRAIN_DEADLINE_MS);
      void drainBeforeHandler(bootResources).finally(() => process.exit(0));
    },
  });

  let dbStatus: SubsystemStatus = 'unknown';
  /**
   * Last gateway limits seen, for the supervisor's identify-budget guard.
   *
   * Stamped with the observation time, because a frozen reading is worse than an
   * absent one: `GET /gateway/bot` fails during exactly the Discord incident the
   * guard exists for, so an unstamped cache would understate identify
   * consumption precisely while a fleet is cycling.
   */
  let lastGatewayLimits: (GatewayLimits & { observedAt: number }) | undefined;
  /**
   * Built late (it needs the drain handler, whose whole job it calls) but read
   * early by `/diagnostics`.
   *
   * A holder, not a `const`. The diagnostics closure is installed before
   * `client.login()`, so reading a `const` declared after login threw a
   * temporal-dead-zone `ReferenceError` on every request for the whole gateway
   * connect: `/diagnostics` answered 500 on all four machines during precisely
   * the window an operator watching a slow boot would ask it anything.
   */
  const gatewaySupervisorHolder: { current?: GatewaySupervisor } = {};
  /**
   * Retried for a couple of minutes before boot gives up.
   *
   * **A transient dependency must not be able to spend a finite restart
   * budget.** Fly's `on-failure` policy stops restarting after `max_retries`,
   * and a boot that dies in seconds burns all of them inside two minutes -- on
   * 2026-09-15 a prod machine did exactly that against Discord and then sat
   * stopped for seventeen hours, long after the outage ended, because nothing
   * retries once the budget is gone. The database can be unavailable for the
   * same kind of reason (a failover, a pooler restart), and this is the first
   * thing boot does with it.
   *
   * Bounded rather than endless, because the other reason this throws is a
   * migration that is genuinely broken, and that has to fail the deploy rather
   * than hang it. Two minutes rides out a failover and costs a bad migration
   * two minutes it was going to lose to a rollback anyway.
   */
  const migrationsBy = Date.now() + 2 * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runMigrations(db);
      dbStatus = 'up';
      logger.info({ attempt }, 'migrations applied');
      break;
    } catch (err) {
      dbStatus = 'down';
      if (Date.now() >= migrationsBy) {
        logger.error({ err, attempt }, 'migrations failed');
        throw err;
      }
      const waitMs = Math.min(15_000, 2_000 * attempt);
      logger.warn({ err, attempt, waitMs }, 'migrations failed, retrying before giving up on boot');
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  const leaseRepo = new ShardLeaseRepository(db, config.fleet);
  /**
   * The flags repository, for readers built before it exists.
   *
   * Same holder idiom and the same reason as `opsReport` above: the dispatcher
   * is constructed before the database repositories, and its task timeout wants
   * to follow a runtime flag. Absent means the compiled default, which is the
   * safe direction for a guard.
   */
  const flagsHolder: { current?: RuntimeFlagsRepository } = {};
  // Distribute shards across the fleet: each instance claims up to its cap. At one
  // instance (self-host) the cap is the full shard count, so it claims everything.
  const maxShards = shardCapFor(config.totalShards, config.expectedInstances);
  const leaseManager = new ShardLeaseManager({
    repo: leaseRepo,
    logger,
    instanceId: config.instanceId,
    totalShards: config.totalShards,
    maxShards,
    // Orchestrator-driven failover: if a lease is stolen out from under us, drain
    // and exit *non-zero* so the orchestrator restarts us into a clean re-claim
    // (a clean exit could read as "completed" and not restart). The drain still
    // releases our remaining leases and finishes in-flight work first.
    onLeaseLost: (lost) => {
      logger.error({ lost }, 'shard lease lost — draining for clean re-claim on restart');
      (shutdown.request ?? ((_r, code) => process.exit(code)))('lease-loss', 1);
    },
    report: (kind, message, context) => opsReport.report?.(kind, message, context),
  });
  bootResources.leaseManager = leaseManager;

  /**
   * The dispatcher's error sink, filled in once the metrics collector exists.
   * Late-bound rather than reordered because the two point at each other: the
   * dispatcher reports failures to the collector, which samples the
   * dispatcher's queue depth. A failure raised before the collector is built
   * is simply not counted, not a crash.
   */
  const countError: { record?: (err: unknown) => void } = {};
  /**
   * The task timeout, live-overridable by `queue.task_timeout_ms`.
   *
   * Read through a holder because the flags repository is built well below
   * this, and refreshed in the BACKGROUND rather than awaited: this is called
   * once per task on the hot path, and a queue that has to wait on a database
   * read before it can start work would be a worse version of the problem the
   * timeout exists to solve. The stamp is taken before the read so a slow
   * database cannot stampede it, and a failed read keeps the last good value.
   */
  const taskTimeout = { ms: DEFAULT_TASK_TIMEOUT_MS, readAt: 0 };
  const taskTimeoutMs = (): number => {
    const now = Date.now();
    if (now - taskTimeout.readAt >= 60_000 && flagsHolder.current) {
      taskTimeout.readAt = now;
      void flagsHolder.current
        .getAll()
        .then((all) => {
          const raw = all[RUNTIME_FLAGS.QUEUE_TASK_TIMEOUT_MS];
          taskTimeout.ms = typeof raw === 'number' && raw >= 0 ? raw : DEFAULT_TASK_TIMEOUT_MS;
        })
        .catch(() => {
          /* keep the last good value: a flag read failing must not un-guard the queue */
        });
    }
    return taskTimeout.ms;
  };

  const dispatcher = new GuildDispatcher({
    logger,
    taskTimeoutMs,
    // The per-guild boundary is the only place that sees every isolated failure.
    onTaskFailure: (err) => countError.record?.(err),
    /**
     * A task abandoned for running too long is reported by name.
     *
     * Through the holder, because the reporter needs a Discord client and this
     * is built long before one exists; a timeout in that window is logged by
     * the queue and nothing else, which is the same trade every other early
     * boot condition makes.
     */
    onTaskTimeout: (guildId, task, ranForMs) => {
      opsReport.report?.(
        'queue.task_timeout',
        'A guild task ran too long and was abandoned so its queue could continue',
        // Seconds, not minutes: the bound is the only value this can take in
        // whole minutes, so minutes carry no information at all.
        { guildId, task, ranForSeconds: Math.round(ranForMs / 1_000) },
      );
    },
  });
  bootResources.dispatcher = dispatcher;

  // Boot-time claim retries across the lease-expiry window so a replacement
  // instance reliably picks up a dead peer's orphaned shards.
  const claimed = await leaseManager.claimWithRetry();
  // A mid-boot stand-down owns the exit from here; boot must not carry on past it.
  if (earlyStandDown.started) return new Promise<never>(() => {});

  /**
   * A surplus machine, including one created ahead of a scaling config change,
   * can end boot-time claiming with zero owned shards. discord.js cannot
   * represent that: `buildGatewayClient` would pass `shards: []`, which `Client._validateOptions` rejects outright
   * (`ClientInvalidProvidedShards`), crash-looping the process forever. Every
   * subsystem below this point is built around a live gateway client, so
   * there is no cheap partial bring-up - idle instead, without building one.
   */
  if (claimed.length === 0) {
    await runIdle({ config, logger, leaseManager, pool, closeDb, fence });
    return;
  }

  /**
   * Started here, immediately after the claim, and NOT after `client.login()`
   * where it used to be.
   *
   * `leasesProven` accepts the claim itself as proof for exactly one 30s TTL, and
   * everything between here and login has to fit inside it: a REST call, the
   * notifier connect, the caches, the identify wait (5s per bucket, serialized
   * cluster-wide, so ~15s for the last of four machines booting together), then
   * the WebSocket connect. On a rolling deploy that is ~14s and fine. On a
   * fleet-wide stop-and-start it is ~29s and lands the wrong side of the TTL, at
   * which point a perfectly healthy machine reports `/health` down as Fly's grace
   * period ends, declines every ownership-scoped path, and refuses to create a
   * room on any join.
   *
   * Safe this early by construction: the heartbeat only refreshes shards already
   * in `owned`, so it cannot claim anything, and `onLeaseLost` already falls back
   * to `process.exit(1)` while the drain handler does not exist, which is the
   * right outcome during boot anyway.
   */
  leaseManager.startHeartbeat();

  // Serialize identifies cluster-wide so a multi-instance deploy can't exceed
  // Discord's max_concurrency. We read the live concurrency from the gateway and
  // back the throttler with the Postgres-coordinated per-bucket spacing.
  const boot = await fetchGatewayBoot(config.discordToken, logger);
  const maxConcurrency = boot.maxConcurrency;
  /**
   * Seeded here, from a call boot already makes, so the identify-budget guard is
   * armed from the first second of the process.
   *
   * Without this the only writer was the metrics collector's five-minute tick,
   * which left a five-minute hole on every boot and a permanent one whenever
   * `global.pause` or `metrics.disabled` was set. The guard treats an unknown
   * budget as a refusal, so an unseeded process could not self-heal at all.
   */
  if (boot.limits) lastGatewayLimits = { ...boot.limits, observedAt: Date.now() };
  const identifyThrottler = new PgIdentifyThrottler({ repo: leaseRepo, maxConcurrency, logger });

  // Gateway + voice feature. The lease manager decides which shards this
  // instance owns; the gateway client connects only those.
  const client = buildGatewayClient({
    totalShards: config.totalShards,
    shardIds: leaseManager.ownedShards,
    buildIdentifyThrottler: () => identifyThrottler,
  });
  bootResources.client = client;
  /**
   * Discord's invalid-request allowance is per IP and shared by every process on
   * the address, so each one logs its own count per ten minutes. Counts this
   * client's REST traffic, which is nearly all of it; the short-lived REST
   * clients for command registration and the boot-time gateway lookup are not
   * included. The window timer is unref'd and stopped by the drain.
   */
  const invalidRequests = new InvalidRequestCounter({ logger });
  invalidRequests.attach(client.rest);
  invalidRequests.start();
  /**
   * Read and reset by the metrics collector once per flush, and stopped by the
   * drain after the final flush has read it. Started with the collector's
   * timers, after login, so the first window does not carry boot's own load.
   */
  const eventLoopDelay = new EventLoopDelay();
  const autoChannels = new AutoChannelRepository(db, config.fleet);
  const secondaries = new SecondaryChannelRepository(db, config.fleet);
  const managed = new ManagedChannelRepository(db, config.fleet);
  const joinChannelsRepo = new JoinChannelRepository(db, config.fleet);
  // No fleet: an owner's saved lists are customer data every fleet reads, like `aliases`.
  const memberAccessListsRepo = new MemberAccessListRepository(db);
  // No fleet either: what a member chose for their rooms is keyed by a creator channel, which
  // already belongs to one fleet, and every fleet serving the guild must read the same rows.
  const memberRoomPrefsRepo = new MemberRoomPrefsRepository(db);
  const companionsRepo = new CompanionChannelRepository(db, config.fleet);
  const guildsRepo = new GuildRepository(db);
  const presenceRepo = new GuildFleetPresenceRepository(db, config.fleet ?? DEFAULT_FLEET);
  const memberPoolGuildsRepo = new MemberPoolGuildRepository(db);
  const memberPoolsRepo = new MemberPoolRepository(db);
  const flags = new RuntimeFlagsRepository(db, config.fleet);
  flagsHolder.current = flags;
  const actions = new DiscordVoiceActions(client, logger);
  const voice = new DiscordVoiceView(client);
  // Significant errors are reported to the admin channel when configured; a seam
  // for a Sentry-style sink later. No admin channel (self-host default) → no-op.
  /**
   * Hosted gets both: a persisted row AND a Discord message. Neither replaces
   * the other, a row nobody sees wakes nobody, and a Discord message is not
   * queryable next month. Self-host gets the channel alone: the `alerts`
   * table exists there too (one set of migrations) and just stays empty,
   * same as the billing tables, since persisting for no reader is pointless.
   */
  const adminChannel = config.adminChannelId
    ? new AdminChannelReporter({
        client,
        channelId: config.adminChannelId,
        logger,
        fleet: config.fleet,
        instanceId: config.instanceId,
      })
    : undefined;
  const channelReporter: ErrorReporter = adminChannel ?? new NullErrorReporter();
  /** One repository, shared with the watcher below. Undefined (unused) on self-host. */
  const alertRepo = config.selfHosted ? undefined : new AlertRepository(db, config.fleet);
  /**
   * Hosted posts AND records, correlated, so the row knows what happened to
   * the post instead of every row
   * reading permanently undelivered. A plain `Tee` (fire both, no
   * correlation) is still right when there's no channel to correlate with: a
   * persisted row alone beats nothing.
   */
  const errorReporter: ErrorReporter = !alertRepo
    ? channelReporter
    : adminChannel
      ? new RecordingErrorReporter({
          alerts: alertRepo,
          channel: adminChannel,
          logger,
          instanceId: config.instanceId,
        })
      : new PersistentErrorReporter({ alerts: alertRepo, logger });
  opsReport.report = (kind, message, context) => errorReporter.report(kind, message, context);
  const creationGate = new RuntimeCreationGate({
    // Guard live creation too: `ownsGuild` scopes the sweep and nothing else, so
    // without this an instance with a stale lease keeps creating rooms while a
    // peer that legitimately claimed the shard creates them too.
    leasesProven: () => leaseManager.leasesProven(),
    flags,
    logger,
  });
  // Guild settings cache: avoids a Postgres read/write on every voice event, with
  // cross-instance invalidation over LISTEN/NOTIFY (the DB stays source of truth).
  // Reads on the hot path go through it; writes (settings/auth) route through it so
  // every instance evicts. A TTL + reconnect-resync bound staleness if a NOTIFY is
  // missed. Self-host (one instance) just talks to its own cache + DB.
  const notifier = new PgNotifier(config.databaseUrl, logger);
  await notifier.connect();
  const settingsCache = new SettingsCache(guildsRepo, notifier);
  await settingsCache.start();
  const serverLogger = new ServerLogger({ client, guilds: settingsCache, logger });
  // Sync entitlement answers for the hot paths (presence/voice intake): the
  // monetization hard gate's short-circuit. Serves cached booleans, refreshes
  // in the background, and evicts on the same NOTIFY channel as the settings
  // cache so auth transitions apply promptly cluster-wide.
  const entitlementGate = new EntitlementGate({
    guilds: settingsCache,
    notifier,
    selfHosted: config.selfHosted,
    logger,
  });
  await entitlementGate.start();
  // Tracks "I lost access to this channel" incidents, surfaced in /setup + /logging.
  const permissionProblems = new PermissionProblemTracker();
  /**
   * ...and pushed to the guild. `/setup` and `/logging` together reach almost
   * nobody, since the log channel is opt-in and rarely configured, so this is
   * the surface that actually reaches an admin. Runs on self-host too (the
   * same 50013 happens there), degrading to "post in the system channel",
   * which needs nothing configured. Gated per fleet by `problems.notify_disabled`.
   */
  const problemNotifier = new PermissionProblemNotifier({
    client,
    guilds: settingsCache,
    store: guildsRepo,
    problems: permissionProblems,
    autoChannels,
    flags,
    selfHosted: config.selfHosted,
    report: (kind, message, context) => errorReporter.report(kind, message, context),
    logger: logger.child({ component: 'problem-notifier' }),
  });
  // Late-bound both ways: the notifier renders from the tracker, so one of the
  // two has to be wired after the other exists.
  permissionProblems.onRecord = (guildId) => problemNotifier.record(guildId);
  permissionProblems.onResolved = (guildId) => problemNotifier.resolved(guildId);
  /**
   * Creator channels Discord refused a room for because a category or the server is full: the
   * short cooldown that stops a refused create per join, and the one message in the creator
   * channel's own chat that tells the waiting members why. Pings only the members it names who
   * were not told lately, and nobody else, and is switched off with the problem notices (`problems.notify_disabled`).
   */
  const channelLimits = new ChannelLimitTracker({
    chat: {
      send: async (channelId, content, pingIds) => {
        const channel = await client.channels.fetch(channelId);
        if (!channel?.isTextBased() || !('send' in channel)) {
          throw new Error(`channel ${channelId} has no chat`);
        }
        const message = await channel.send({
          content,
          allowedMentions: { users: [...pingIds] },
        });
        return message.id;
      },
      remove: async (channelId, messageId) => {
        const channel = await client.channels.fetch(channelId);
        if (!channel?.isTextBased() || !('messages' in channel)) return;
        await channel.messages.delete(messageId);
      },
    },
    noticesDisabled: () => problemNotifier.noticesDisabled(),
    // An incident that ends after this instance gave up the guild's shard must not clear the
    // shared notice history of a guild another instance now speaks for.
    serves: (guildId) => leaseManager.ownsGuild(guildId),
    logger: logger.child({ component: 'channel-limits' }),
  });
  // Private-channel "⇩ Join" mechanism. Wired into the feature's cleanup hook so
  // a private channel's companion is deleted whenever the channel goes away.
  const privacy = new PrivacyService({
    secondaries,
    joinChannels: joinChannelsRepo,
    actions,
    voice,
    logger,
    // Deferred through a closure because `voiceFeature` is constructed below
    // and already reaches back the other way (`makePrivateOnCreate`). Only ever
    // called from a live command, long after both exist.
    // The explicit return type is load-bearing: without it `privacy` and
    // `voiceFeature` infer through each other (privacy -> rerender ->
    // voiceFeature -> onSecondaryRemoved -> privacy) and both collapse to `any`.
    rerender: (gid: string, cid: string): Promise<unknown> =>
      voiceFeature.rerenderSecondary(gid, cid),
    // Only known once the client has logged in, which is long before a command runs.
    botUserId: () => client.user?.id,
    // The owners' saved lists, which the knock card's Block and Always allow save to, a
    // handover applies, and `/access` lets a member see, change and erase.
    memberAccessLists: memberAccessListsRepo,
    // The same setting companion text reads: a hidden room shows to this role too.
    moderatorRoleId: async (gid: string) =>
      readTextChannelRole((await settingsCache.ensure(gid)).settings),
    // Late-bound like `rerender`, for the same cycle.
    ownerName: (gid: string, member): Promise<string> => voiceFeature.nameFor(gid, member),
    permissionProblems,
    // No Join channel asked for where a room was just refused for a full category or server.
    channelLimitCooling: (creatorId) => channelLimits.isCoolingDown(creatorId),
    // For the plain name a "⇩ Join" channel takes when Discord refuses a rename it held back.
    dispatcher,
    serverLog: (gid, level, message) => serverLogger.log(gid, level, message),
    // The `room_access.disabled` lever, through the creation gate's cached snapshot.
    roomAccessDisabled: () => creationGate.roomAccessDisabled(),
    // What an owner's `/private`, `/hide`, `/unhide` and `/public` are remembered in, and the
    // lever that stops them being stored (never `/public`, which takes it back out).
    memberPrefs: memberRoomPrefsRepo,
    memberPrefsDisabled: () => creationGate.memberPrefsDisabled(),
    // The one `/restrict` rule that reaches saved lists: a member denied Saved lists has
    // lists that apply to nothing. Withdrawn while `command_access.disabled` is on, and the
    // lever is only asked when a rule names the feature, so a server with none pays nothing.
    commandAccess: async (gid: string) => {
      const rules = readCommandAccess((await settingsCache.ensure(gid)).settings, gid);
      if (rules.access === undefined) return {};
      return (await creationGate.commandAccessDisabled()) ? {} : rules;
    },
  });
  /**
   * Per-room companion text channels. Constructed before the feature because
   * the feature holds it, and it reaches nothing that reaches back.
   */
  const companionText = new CompanionTextService({
    companions: companionsRepo,
    secondaries,
    autoChannels,
    guilds: settingsCache,
    actions,
    voice,
    logger,
    permissionProblems,
    serverLog: (gid, level, message) => serverLogger.log(gid, level, message),
    count: (outcome, guildId) => {
      if (outcome === 'created') metricsCollector.increment(METRICS.COMPANION_TEXT_CREATED);
      else if (outcome === 'deleted') metricsCollector.increment(METRICS.COMPANION_TEXT_DELETED);
      else metricsCollector.increment(METRICS.COMPANION_TEXT_FAILED);
      void guildId;
    },
  });
  /**
   * The room control panel, posted into a new room's chat.
   *
   * `send` is a closure over the client rather than a `Client` on the service,
   * so the service unit-tests in one line and `VoiceFeature` keeps knowing
   * nothing about discord.js. Mentions are suppressed: the panel names nobody,
   * and a default-mentions send from a message the bot composes in every room
   * is the shape of accident that pings a whole server.
   */
  const controlPanel = new ControlPanelPoster({
    send: async (channelId, payload) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased() || !('send' in channel)) {
        throw new Error(`channel ${channelId} cannot carry a control panel`);
      }
      const message = await channel.send({ ...payload, allowedMentions: { parse: [] } });
      return message.id;
    },
    /**
     * Edits a posted panel in place.
     *
     * `messages.edit` rather than fetching the message first: one request
     * instead of two, and a message that is gone rejects either way, which is
     * exactly what the caller needs to hear. `allowedMentions` is carried here
     * too - an embed mention never notifies, but the option is what makes that
     * true rather than incidental.
     */
    edit: async (channelId, messageId, payload) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased() || !('messages' in channel)) {
        throw new Error(`channel ${channelId} cannot carry a control panel`);
      }
      await channel.messages.edit(messageId, {
        ...payload,
        /**
         * Always sent, never omitted, for the reason `toUpdate` in the
         * interaction router carries the same line: an omitted `content` is
         * dropped from the request body rather than cleared. Without this, a
         * panel switched off and then back on would keep "the room controls
         * were switched off" sitting above the restored buttons forever.
         */
        content: payload.content ?? '',
        allowedMentions: { parse: [] },
      });
    },
    guilds: settingsCache,
    secondaries,
    logger: logger.child({ component: 'control-panel' }),
    permissionProblems,
    serverLog: (gid, level, message) => serverLogger.log(gid, level, message),
    // Whether `/restrict` still hides buttons: the same cached lever the guards read.
    commandAccessDisabled: () => creationGate.commandAccessDisabled(),
    count: (outcome) => {
      metricsCollector.increment(
        outcome === 'posted'
          ? METRICS.CONTROL_PANEL_POSTED
          : outcome === 'updated'
            ? METRICS.CONTROL_PANEL_UPDATED
            : METRICS.CONTROL_PANEL_FAILED,
      );
    },
  });
  const voiceFeature = new VoiceFeature({
    autoChannels,
    secondaries,
    managed,
    guilds: settingsCache,
    actions,
    voice,
    selfHosted: config.selfHosted,
    gate: creationGate,
    // Counts what members saved, for the creator channel editor and `/channelinfo`.
    memberPrefs: memberRoomPrefsRepo,
    companionText,
    controlPanel,
    /**
     * Both companions hang off the one hook, in this order: the text channel
     * first, because it is the one whose failure is recoverable, and the "⇩ Join"
     * channel second, since it is what the hook was built for.
     */
    onSecondaryRemoved: async (gid, cid) => {
      await companionText.removeForRoom(gid, cid);
      await privacy.cleanupForSecondary(gid, cid);
    },
    onOwnerChanged: (gid, cid, ownerId, ownerName, opts) =>
      privacy.handleOwnerChanged(gid, cid, ownerId, ownerName, opts),
    joinCompanionFor: async (cid) =>
      (await joinChannelsRepo.getBySecondary(cid))?.channelId ?? undefined,
    makePrivateOnCreate: (gid, cid, ownerId, ownerName, mode) =>
      privacy.makePrivateForCreation(gid, cid, ownerId, ownerName, mode),
    // A privacy the member remembered goes through the method that answers, so a failure
    // makes a plain room and never deletes one. Only the admin's own default may do that.
    tryMakePrivateOnCreate: (gid, cid, ownerId, ownerName, mode, opts) =>
      privacy.tryMakePrivateForCreation(gid, cid, ownerId, ownerName, mode, opts),
    // The creator's saved lists on the room they just made, and the sweep's pass that keeps
    // every room in line with them. Both are the privacy service's, and neither throws.
    applyAccessLists: (gid, cid, creator) => privacy.applyAccessLists(gid, cid, { creator }),
    readSavedLists: (gid, ownerId) => privacy.readSavedLists(gid, ownerId),
    roomAccess: privacy,
    serverLog: (gid, level, message) => serverLogger.log(gid, level, message),
    permissionProblems,
    channelLimits,
    countRoom: (event, guildId) => {
      metricsCollector.increment(
        event === 'created' ? METRICS.ROOMS_CREATED : METRICS.ROOMS_DELETED,
      );
      // Creations only. "Has this server used AVC lately" is answered by rooms
      // appearing; a cleanup is the bot tidying up after one that already
      // counted, so counting both would double every guild's activity and add
      // a second per-guild series for nothing.
      if (event === 'created') {
        metricsCollector.increment(METRICS.ROOMS_CREATED_BY_GUILD, guildId);
      }
    },
    // Defense in depth against a direct reconcile call for a guild this
    // instance's shards don't cover — see the deps doc in handler.ts.
    ownsGuild: (guildId) => leaseManager.ownsGuild(guildId),
    logger,
  });
  // The one carve-out from the hard-gate short-circuit: joining a creator
  // channel in a gated guild posts a throttled "AVC is paused here" notice.
  const expiredJoinNotifier = new ExpiredJoinNotifier({
    autoChannels,
    guilds: settingsCache,
    client,
    logger,
  });
  const disposeVoiceGateway = registerVoiceGateway({
    client,
    dispatcher,
    feature: voiceFeature,
    logger,
    entitled: (guildId) => entitlementGate.check(guildId),
    /**
     * Guard live gateway events too. `ownsGuild` reaches only the
     * reconcile paths, so without this an instance whose lease has aged out keeps
     * receiving joins on a shard a peer has legitimately claimed and creates a
     * second room for each one.
     */
    serving: () => leaseManager.leasesProven(),
    onGatedJoin: (guildId, channelId) => expiredJoinNotifier.handleGatedJoin(guildId, channelId),
    // Gated guilds still get their emptied temp channels tidied away, through
    // the per-guild dispatcher so it stays ordered and fault-isolated like
    // every other write. Failures are contained: a gated guild must never be
    // able to make noise in the logs on every leave.
    onGatedLeave: (guildId, channelId) => {
      void dispatcher
        .dispatch(guildId, 'gatedCleanup', () =>
          voiceFeature.cleanupEmptySecondary(guildId, channelId),
        )
        .catch((err: unknown) => {
          logger.debug({ err, guildId, channelId }, 'gated cleanup failed');
        });
    },
  });
  const disposeJoinRequests = registerJoinRequests({
    client,
    privacy,
    logger,
    entitled: (guildId) => entitlementGate.check(guildId),
    // The knock check can move a member out of voice, so it is ordered with the rest
    // of the guild's work and counted by its breaker like every other write.
    run: (guildId, name, task) => dispatcher.dispatch(guildId, name, task),
  });

  // Command / interaction surface (slash commands + /settings panel).
  const voiceCommands = new VoiceCommands({
    secondaries,
    actions,
    voice,
    feature: voiceFeature,
    logger,
    // What `/limit` and `/name` are remembered in, and the lever that stops them being stored
    // (never a name reset, which takes it back out).
    memberPrefs: memberRoomPrefsRepo,
    memberPrefsDisabled: () => creationGate.memberPrefsDisabled(),
    dispatcher,
  });
  const settingsService = new GuildSettingsService({
    guilds: settingsCache,
    autoChannels,
    secondaries,
    actions,
    logger,
    // The editor's "Clear saved settings".
    memberPrefs: memberRoomPrefsRepo,
  });
  const votekick = new VoteKickManager({ secondaries, voice, actions, logger, access: privacy });
  // `/access trust`, `block`, `remove`, `clear` and `list`, over the same lists the service reads.
  const accessCommands = new AccessCommands({
    lists: memberAccessListsRepo,
    secondaries,
    privacy,
    voice,
    logger,
    // The `room_access.disabled` lever, through the creation gate's cached snapshot.
    roomAccessDisabled: () => creationGate.roomAccessDisabled(),
  });
  // The natural-language template assistant. One OpenAI-compatible endpoint,
  // enabled iff a key is configured — the self-host default is off, and in that
  // case `/templateassistant` is never even registered (see registerCommands).
  // Deliberately NOT entitlement-gated: free on every tier, including
  // free-forever guilds.
  const assistant = config.aiApiKey
    ? new TemplateAssistant({
        client: new OpenAiCompatClient({
          baseUrl: config.aiBaseUrl,
          apiKey: config.aiApiKey,
          model: config.aiModel,
          timeoutMs: config.aiTimeoutMs,
        }),
        usage: new AiUsageRepository(db),
        flags,
        selfHosted: config.selfHosted,
        prices: {
          inputPerMTok: config.aiPriceInputPerMTok,
          outputPerMTok: config.aiPriceOutputPerMTok,
        },
        // One kind for both assistant alerts: they fire at most a few times a
        // day, so they cannot throttle each other in practice.
        reportAlert: (message, context) => errorReporter.report('ai.alert', message, context),
        logger,
      })
    : undefined;
  /**
   * The reconciler is built below this point, so `/import` reaches it through a
   * holder rather than a direct reference.
   *
   * It is invoked only AFTER the import's queued write task has returned, never
   * awaited from inside one: `dispatch` runs a guild's tasks strictly
   * sequentially with no timeout, so a nested dispatch on the same guild would
   * wait for a task that cannot start until the awaiting one finishes, hanging
   * that guild's queue until the process restarted.
   */
  let reconcileAfterImport: (guildId: string) => Promise<void> = async () => {};
  const importSessions = createImportSessionStore();
  const disposeInteractions = registerInteractionHandler({
    client,
    dispatcher,
    voiceCommands,
    settings: settingsService,
    votekick,
    privacy,
    access: accessCommands,
    feature: voiceFeature,
    guilds: guildsRepo,
    managed,
    autoChannels,
    permissionProblems,
    flags,
    ...(assistant ? { assistant } : {}),
    configTransfer: {
      db,
      fleet: config.fleet ?? DEFAULT_FLEET,
      flags,
      opsAudit: new OpsAuditRepository(db, config.fleet),
      serverLog: (guildId, level, message) => serverLogger.log(guildId, level, message),
      reconcileGuild: (guildId) => reconcileAfterImport(guildId),
      sessions: importSessions,
      membersInChannel: (channelId) =>
        voice
          .membersInChannel(channelId)
          .filter((m) => !m.bot)
          .map((m) => m.id),
      counters: {
        previewed: () => metricsCollector.increment(METRICS.CONFIG_IMPORTS, 'previewed'),
        applied: () => metricsCollector.increment(METRICS.CONFIG_IMPORTS, 'applied'),
        partiallyApplied: () => metricsCollector.increment(METRICS.CONFIG_IMPORTS, 'partial'),
        refused: (reason) =>
          metricsCollector.increment(METRICS.CONFIG_IMPORTS, `refused:${reason}`),
      },
    },
    serverLog: (guildId, level, message) => serverLogger.log(guildId, level, message),
    // The `/restrict` lever, through the creation gate's cached snapshot.
    commandAccessDisabled: () => creationGate.commandAccessDisabled(),
    // The blocked words lever, the same way: the typed doors and `/blockedwords` ask it.
    wordFilterDisabled: () => creationGate.wordFilterDisabled(),
    selfHosted: config.selfHosted,
    clientId: config.clientId,
    // Its own kind: interaction failures are the one of these that can storm.
    reportError: (message, context) => errorReporter.report('interaction.failed', message, context),
    countCommand: (commandName) =>
      metricsCollector.increment(METRICS.COMMANDS_INVOKED, commandName),
    countCommandLocale: (locale) => metricsCollector.increment(METRICS.COMMANDS_LOCALE, locale),
    recordFirstCommandLocale: (guildId, locale) => {
      void guildsRepo.recordFirstCommandLocale(guildId, locale).catch((err: unknown) => {
        logger.warn({ err, guildId }, 'failed to record first command locale');
      });
    },
    logger,
  });

  // Reconciler: converge each owned guild on (re)connect, then run a thin
  // periodic safety-net sweep scoped to guilds with managed channels.
  const reconciler = new Reconciler({
    feature: voiceFeature,
    dispatcher,
    secondaries,
    autoChannels,
    managed,
    flags,
    logger,
    report: (kind, message, context) => errorReporter.report(kind, message, context),
    // Skip hard-gated guilds: the gate is non-destructive, so reconcile must
    // never clean up a gated guild's now-unmanaged channels. Authoritative
    // (cache-backed) read rather than the sync gate — reconcile isn't hot.
    entitled: async (guildId) => {
      const row = await settingsCache.ensure(guildId);
      return isEntitled({ status: row.authStatus, selfHosted: config.selfHosted });
    },
    // Scopes the sweep to this instance's own shards — see the deps doc in
    // reconciler.ts. A no-op at one instance, where every shard is owned.
    ownsGuild: (guildId) => leaseManager.ownsGuild(guildId),
    /**
     * Deliberately NOT scoped by `ownsGuild`: the rows this reaches belong to
     * guilds no instance owns a shard for any more, which is exactly why no
     * per-guild pass can see them. It is a bounded SQL existence check, so
     * every instance running it costs one cheap query and the work is
     * idempotent.
     */
    sweepCompanionOrphans: () => companionText.sweepOrphans(),
    /**
     * The same reasoning, and the same lack of `ownsGuild`: a row here is a remembered
     * setting of a creator channel that exists in no fleet, so no instance owns it. Bounded
     * passes behind a grace period that runs from when the creator channel went (see
     * `MEMBER_PREFS_ORPHAN_GRACE_MS` for why), idempotent, and throttled to once an hour in
     * the reconciler. Only what it deleted is reported: stamping a row is bookkeeping.
     */
    sweepMemberPrefsOrphans: async () => ({
      removed: (
        await memberRoomPrefsRepo.sweepOrphans({
          graceMs: MEMBER_PREFS_ORPHAN_GRACE_MS,
          limit: MEMBER_PREFS_ORPHAN_SWEEP_LIMIT,
        })
      ).removed,
    }),
  });

  /**
   * Now that the reconciler exists, let `/import` converge the guild it wrote.
   *
   * Three things need it and none takes effect without it: members already
   * sitting in a newly imported creator channel get no room until the catch-up
   * loop, an adopted channel keeps its pre-import Discord name until
   * `rerenderManaged`, and an imported `groups` map does not renumber or
   * reposition existing rooms. The sweep converges it within five minutes
   * anyway, but only if `sweep.disabled` and `global.pause` are both unset, and
   * until then the reply says "imported" while nothing visible has changed.
   */
  reconcileAfterImport = async (guildId: string): Promise<void> => {
    await reconciler.reconcileGuild(guildId);
  };

  // Monetization (dormant when SELF_HOSTED): new-guild onboarding + the
  // advisory-locked trial/billing reconcile job (samples member counts,
  // advances the leniency ladder, sends billing notifications).
  const subscriptionsRepo = new SubscriptionRepository(db);
  const billingNotifier = new DiscordBillingNotifier({
    client,
    logger,
    // The two extra rungs: the guild's recorded contact ahead of its owner,
    // and this fleet's creator channels as a last resort. Both are always
    // wired here — they read through optional seams so the notifier can be
    // constructed without a database in tests, not because any deployment
    // runs without them.
    guilds: settingsCache,
    creatorChannels: autoChannels,
  });
  const disposeOnboarding = config.selfHosted
    ? (): void => undefined
    : registerGuildOnboarding({
        client,
        dispatcher,
        guilds: guildsRepo,
        store: settingsCache,
        notifier: billingNotifier,
        logger,
      });
  /**
   * Denormalize guild name/icon/owner so the service can be operated. Runs on
   * self-host too: it costs one conditional UPDATE per guild edit and it is what
   * makes a self-hoster's own `/diagnostics` output readable.
   */
  const disposeGuildIdentity = registerGuildIdentity({ client, guilds: guildsRepo, logger });

  /**
   * Scheduled Postgres backups. Absent unless the operator
   * configured storage, which is the whole enablement switch: `config.backup`
   * is undefined until every required BACKUP_S3_* var is set. Runs on self-host
   * too, deliberately, so a self-hoster gets backups from the same image.
   */
  const backupScheduler = config.backup
    ? new BackupScheduler({
        // The pool, so leader election can pin one client (`withBackupLock`).
        pool,
        fleet: config.fleet ?? DEFAULT_FLEET,
        flags,
        opsAudit: new OpsAuditRepository(db, config.fleet),
        logger: logger.child({ component: 'backup' }),
        config: {
          databaseUrl: config.databaseUrl,
          instanceId: config.instanceId,
          nodeEnv: config.nodeEnv,
          backup: config.backup,
        },
        appVersion: VERSION,
        commit: COMMIT,
        /**
         * The four backup conditions keep distinct kinds: a failed drill is
         * never reported as a failed backup. Collapsing them onto one key would
         * also make each occurrence
         * overwrite the previous message on the same alert row.
         */
        report: (kind, message, context) => errorReporter.report(kind, message, context),
        probe: () => probeForManifest(db),
      })
    : undefined;
  /**
   * The metric store's collector.
   * Unconditional, like the backup scheduler and unlike the billing job: what
   * it counts is deleted-with-the-row or leaves no trace at all, so an
   * uncounted event is unrecoverable, on self-host too. `metrics.disabled` is
   * the off switch.
   *
   * `countRoom`/`countCommand` close over this binding safely because they're
   * only called after `client.login`, well after this exists. `countError`
   * can fire earlier (the dispatcher exists long before this line), which is
   * why it alone goes through a holder instead.
   */
  const metricsCollector = new MetricsCollector({
    metrics: new MetricsRepository(db),
    // Retention for the audit log rides on this job: it is already the cluster
    // singleton for hourly table tidying and already holds the reservation.
    opsAudit: new OpsAuditRepository(db, config.fleet),
    runs: new BillingRunRepository(db),
    flags,
    fleet: config.fleet ?? DEFAULT_FLEET,
    instanceId: config.instanceId,
    logger: logger.child({ component: 'metrics' }),
    sample: () => ({
      queueDepth: dispatcher.totalDepth(),
      trippedCircuits: dispatcher.trippedCount(),
    }),
    /**
     * The slowest shard's heartbeat round trip, not `client.ws.ping` (what
     * `/diagnostics` reports as `gatewayPingMs`): that is the average across
     * shards, counting a shard with no heartbeat yet as -1, so on a
     * multi-shard instance it understates the worst one. -1 when no shard has
     * a heartbeat, which the collector skips.
     */
    readGatewayPing: () => Math.max(-1, ...client.ws.shards.map((shard) => shard.ping)),
    eventLoopDelay,
    report: (kind, message, context) => errorReporter.report(kind, message, context),
    /**
     * Polled on the flush tick (5 minutes), not the sample tick (30 seconds):
     * these numbers change on the order of hours, so more frequent polling
     * would be waste. Uses the client's own REST handler (existing token,
     * existing rate-limit bucket), so no second credential anywhere.
     */
    pollGateway: async () => {
      const limits = await fetchGatewayLimits(client, logger);
      // Cached rather than re-fetched: the supervisor needs the identify budget
      // to decide whether it may spend one, and the collector is already asking
      // hourly. A second caller would be a second REST call for the same answer.
      if (limits) lastGatewayLimits = { ...limits, observedAt: Date.now() };
      return limits;
    },
  });
  countError.record = (err) => metricsCollector.increment(METRICS.ERRORS, categorizeError(err));
  /**
   * Called here, before the gateway connects, and that ordering is the whole
   * correctness argument: `hydrate` reloads this instance's already-flushed
   * counters, and the accumulator holds running totals, not deltas. A room
   * created between `client.login` and this resolving would leave the stored
   * total and the live count as disjoint numbers with no way to combine them.
   * Awaiting it before login keeps the accumulator provably empty. Timers
   * still start later, once the drain handler is installed.
   */
  await metricsCollector.hydrate();

  const billingReconciler = config.selfHosted
    ? undefined
    : new BillingReconciler({
        guilds: guildsRepo,
        store: settingsCache,
        subscriptions: subscriptionsRepo,
        runs: new BillingRunRepository(db),
        notifications: new BillingNotificationRepository(db),
        flags,
        memberPools: memberPoolsRepo,
        memberPoolGuilds: memberPoolGuildsRepo,
        presence: presenceRepo,
        db,
        resolveDiscordUserId: (userId) => resolveDiscordUserId(db, userId),
        opsAudit: new OpsAuditRepository(db, config.fleet),
        notifier: billingNotifier,
        listCachedGuildCounts: () =>
          [...client.guilds.cache.values()].map((g) => ({
            guildId: g.id,
            memberCount: g.memberCount ?? 0,
          })),
        // The authoritative tie-breaker before any billing-affecting
        // transition. REST works for any guild the bot is in, on any shard.
        fetchAuthoritativeCount: async (guildId) => {
          try {
            const guild = (await client.rest.get(Routes.guild(guildId), {
              query: new URLSearchParams({ with_counts: 'true' }),
            })) as { approximate_member_count?: number };
            return guild.approximate_member_count ?? null;
          } catch {
            return null;
          }
        },
        logger,
        instanceId: config.instanceId,
        // Decides which queued notifications this instance may deliver.
        fleet: config.fleet ?? DEFAULT_FLEET,
        report: (kind, message, context) => errorReporter.report(kind, message, context),
      });

  /**
   * Supporter roles in the support guild.
   *
   * Hosted-only by configuration, not by a `selfHosted` branch: the group is
   * undefined unless somebody set `SUPPORT_GUILD_ID`, and a self-hoster never
   * does. Also fleet-scoped by the same means -- both bots are in the support
   * guild, so exactly one fleet is given the env and the other never writes.
   */
  const supporterRoles = config.supporterRoles
    ? new SupporterRoles({
        client,
        guildId: config.supporterRoles.guildId,
        byTier: config.supporterRoles.byTier,
        writeSpacingMs: config.supporterRoles.writeSpacingMs,
        reconcileIntervalHours: config.supporterRoles.reconcileIntervalHours,
        lookup: (ids) => subscriptionsRepo.listSupporterTiersFor(ids),
        flags,
        logger,
        report: (kind, message, context) => errorReporter.report(kind, message, context),
      })
    : undefined;

  /**
   * The live path: one Paddle webhook, one snowflake, one role write. The
   * reconcile below exists for the deliveries this misses, not for this.
   */
  const disposeSupporterSync = supporterRoles
    ? await notifier.listen(SUPPORTER_SYNC_CHANNEL, (discordUserId) => {
        if (!discordUserId) return;
        void supporterRoles.syncMember(discordUserId).catch((err: unknown) => {
          supporterRoles.noteFailure(err, 'supporter role sync failed', { discordUserId });
        });
      })
    : undefined;

  /**
   * The safety net that matches the live path's actual failure mode.
   *
   * `PgNotifier.notify` drops a publish outright while disconnected, and this
   * connection reconnects often enough to matter (28 cycles in 4.5 hours on
   * beta). Neither `clientReady` (bound with `once`) nor `guildCreate`
   * (discord.js emits `guildAvailable` for an already-cached guild) fires again
   * on a reconnect, so without this the daily timer was the only thing that
   * would ever notice. Floored internally so a flapping connection cannot turn
   * the net into the load.
   */
  if (supporterRoles) {
    notifier.onReconnect(() => {
      void supporterRoles.reconcileAfterReconnect().catch((err: unknown) => {
        supporterRoles.noteFailure(err, 'supporter role reconcile-on-reconnect failed');
      });
    });
  }

  /**
   * The in-process watcher.
   * Unconditional, like the metrics collector: its conditions are as true on
   * self-host as here, and the watchdog ping is the only down-detection a
   * self-hoster has. `alerts.disabled` is the off switch, `global.pause`
   * stops it too.
   *
   * Notifies through the CHANNEL reporter, not the tee'd one: it writes its
   * own rows with a real severity and audience, so routing through the tee
   * would persist the same condition twice per tick, once mislabelled `warn`.
   */
  const alertScheduler = new AlertScheduler({
    alerts: alertRepo,
    flags,
    logger: logger.child({ component: 'watcher' }),
    notify: (kind, message, context) => channelReporter.report(kind, message, context),
    /**
     * Absent without an admin channel, which switches the retry loop off
     * entirely. There is nowhere to deliver to, so claiming rows would only
     * burn attempts against a destination that does not exist.
     */
    ...(adminChannel ? { deliver: (content: string) => adminChannel.sendDirect(content) } : {}),
    instanceId: config.instanceId,
    // Optional, and only ever attached to a reminder: see the config field.
    ...(config.adminMention ? { mention: config.adminMention } : {}),
    checks: buildWatchChecks({
      client,
      snapshot: () => dispatcher.snapshot(),
      dbStatus: () => dbStatus,
      // Declared below this line and only ever called from a tick, which starts
      // at the end of boot. The same closure `/health` and the supervisor read,
      // deliberately: three signals, one derivation.
      gatewayStatus: () => currentGatewayStatus(),
      heartbeat: () => leaseManager.heartbeatHealth,
      shardHeadroom: () =>
        lastGatewayLimits
          ? { running: config.totalShards, recommended: lastGatewayLimits.recommendedShards }
          : undefined,
      /**
       * `heap_size_limit` is what `--max-old-space-size` sets, which is
       * deliberately below the container's memory so V8 collects harder instead
       * of the container being OOM-killed. That makes it the wall worth
       * measuring against, and it makes the number climb visibly before
       * anything dies.
       */
      heapUsage: () => {
        const stats = v8.getHeapStatistics();
        return { usedBytes: stats.used_heap_size, limitBytes: stats.heap_size_limit };
      },
      selfHosted: config.selfHosted,
      /**
       * Read by the self-host check only. Passed unconditionally because the
       * gating lives in `buildWatchChecks`, where the reason for it can be
       * written down next to the check it gates.
       */
      permissionProblems: (sinceMs) => permissionProblems.activeGuilds(sinceMs),
    }),
    watchdogPingUrl: config.watchdogPingUrl,
  });

  /**
   * The top.gg listing publisher. Absent unless a token is configured, which is
   * every self-host and any fleet not given the secret.
   */
  const topggScheduler = config.topggToken
    ? new TopggScheduler({
        client: new TopggClient({ token: config.topggToken }),
        flags,
        presence: presenceRepo,
        logger: logger.child({ component: 'topgg' }),
        totalShards: config.totalShards,
        /**
         * Shard 0's instance owns every outward-facing publication, the same
         * gate global command registration uses. Read at publish time rather
         * than captured, because shard ownership changes while the process runs.
         */
        ownsListing: () => leaseManager.ownedShards.includes(0),
        /**
         * The GLOBAL command set, so the listing shows what a real server gets.
         * `includeDebug` is deliberately absent: `/debug` exists only in a dev
         * guild and is not part of the product.
         */
        commands: () => buildCommandDefinitions({ includeAssistant: Boolean(assistant) }),
        /**
         * Only for a failure that will not fix itself. A stale listing is not
         * worth a message; a rejected token retries forever and changes
         * nothing, so it has to reach a human.
         */
        report: (kind, message, context) => errorReporter.report(kind, message, context),
      })
    : undefined;

  /**
   * The gateway subsystem, derived per shard rather than latched.
   *
   * See `gatewayHealth.ts` for why: the variable this replaced reported `up`
   * for 3h37m while shard 0 was wedged in `Connecting`, because it was set once
   * on ready and cleared only by a client-level `error` that a stuck shard
   * never fires.
   */
  const currentGatewayStatus = createGatewayHealth({
    readyAt: () => client.readyAt,
    shardStatuses: () => [...client.ws.shards.values()].map((shard) => shard.status),
  });
  // After READY, a `guildCreate` means either a brand-new guild join or a guild
  // re-delivered on reconnect — reconcile it to catch up on missed events. The
  // *initial* batch (cold cache before READY) is handled once by the READY
  // handler below, so we skip those here to avoid double work.
  client.on('guildCreate', (guild) => {
    if (!client.isReady()) return;
    // Clear any removal marker: the bot is demonstrably back in this guild.
    // Both the shared column and this fleet's presence row, while the former
    // still exists (expand/contract — the dashboard and admin console read it).
    void guildsRepo.setBotPresence(guild.id, null).catch((err: unknown) => {
      logger.warn({ err, guildId: guild.id }, 'failed to clear bot-removed marker');
    });
    void presenceRepo.markPresent(guild.id).catch((err: unknown) => {
      logger.warn({ err, guildId: guild.id }, 'failed to record fleet presence');
    });
    void reconciler.reconcileGuild(guild.id).catch((err: unknown) => {
      logger.error({ err, guildId: guild.id }, 'reconcile-on-guildCreate failed');
    });
    /**
     * The bot being ADDED to the support guild. Not the reconnect case, despite
     * the name: discord.js emits `guildAvailable`, not `guildCreate`, for a
     * guild already in cache, which a re-IDENTIFY always leaves it. The
     * notifier's `onReconnect` covers that.
     */
    if (guild.id === config.supporterRoles?.guildId) {
      void supporterRoles?.reconcile().catch((err: unknown) => {
        supporterRoles.noteFailure(err, 'supporter role reconcile-on-guildCreate failed');
      });
    }
  });
  /**
   * The bot was removed from a guild (kicked, banned, or the guild deleted).
   * Record it, delete NOTHING: a removed guild can still have a live paid
   * subscription, and dropping the row would hide the cancel button from
   * someone still being charged. `guildDelete` also fires on an
   * outage-driven unavailability, so ignore those - `guild.available ===
   * false` means Discord lost the guild, not that we were removed.
   *
   * **Deliberately does nothing else.** A pooled guild's exit used to be
   * decided right here, immediately, which is exactly what broke it: a bot
   * swap invites the new fleet's identity days after removing the old one,
   * not at the same instant, so any decision made at THIS moment can only
   * ever see the old fleet gone and the new one not yet arrived. The billing
   * reconciler's pool-advance pass (`features/billing/reconciler.ts`) is the
   * only place that decides a pool exit now, on a grace window
   * (`guildDepartedLongEnough`) long enough
   * to cover a deliberate swap, checked fresh on every tick rather than once
   * at the moment of departure.
   */
  client.on('guildDelete', (guild) => {
    if (guild.available === false) return;
    const removedAt = new Date();
    void guildsRepo.setBotPresence(guild.id, removedAt).catch((err: unknown) => {
      logger.warn({ err, guildId: guild.id }, 'failed to record bot removal');
    });
    void presenceRepo.markRemoved(guild.id, removedAt).catch((err: unknown) => {
      logger.warn({ err, guildId: guild.id }, 'failed to record fleet removal');
    });
    logger.info({ guildId: guild.id }, 'removed from guild');
  });
  client.once('clientReady', () => {
    logger.info({ shards: leaseManager.ownedShards }, 'gateway ready');
    // Reconcile everything already in cache at ready, then start the sweep.
    void reconciler
      .reconcileGuilds(client.guilds.cache.keys())
      .catch((err: unknown) => logger.error({ err }, 'initial reconcile failed'));
    reconciler.startSweep();
    /**
     * The supporter-role safety net, on the same trigger as every other
     * reconcile here: whatever a NOTIFY missed while this process was down or
     * mid-reconnect converges now. A no-op on every instance except the one
     * whose shard owns the support guild.
     */
    void supporterRoles
      ?.reconcile()
      .catch((err: unknown) => supporterRoles.noteFailure(err, 'supporter role reconcile failed'));
    /**
     * Presence, from the guild list rather than from the event stream.
     *
     * `guildCreate`/`guildDelete` are missable: a kick while the process is
     * down is never replayed, and neither is one that lands during a gateway
     * outage, because a re-IDENTIFY does not diff the new guild list against
     * the old cache. So this repeats on a timer rather than running once at
     * boot. Narrowing (marking guilds removed) is only correct when this
     * instance holds every shard, because a partial-shard instance sees a
     * partial guild list and "not in my cache" would read as "not in the
     * guild". Widening is always safe, so a sharded fleet still self-heals on
     * the add side and relies on `guildDelete` for removals.
     */
    const syncPresence = async (): Promise<void> => {
      const guildIds = [...client.guilds.cache.keys()];
      /**
       * `leasesProven` as well as the shard count, because narrowing is the one
       * ownership-derived write here that REMOVES something.
       *
       * An instance that cannot prove it owns one shard certainly cannot prove it
       * owns all of them, and a guild wrongly stamped `removed_at` is a guild the
       * `billing_notifications` claim join hands to no fleet, so it silently
       * stops being told its trial or grace window is ending. The fallback
       * (`markManyPresent`) is documented as always safe, so this costs nothing
       * but a slower self-heal on the remove side.
       */
      const holdsEveryShard =
        leaseManager.ownedShards.length >= config.totalShards && leaseManager.leasesProven();
      const result = holdsEveryShard
        ? await presenceRepo.reconcilePresence(guildIds)
        : await presenceRepo.markManyPresent(guildIds);
      if (result.removed > 0 || result.added > 0) {
        logger.info(
          { ...result, narrowed: holdsEveryShard, fleet: config.fleet ?? DEFAULT_FLEET },
          'fleet presence reconciled',
        );
      }

      /**
       * The shared column too, while it still exists (expand/contract).
       * `guildCreate` clears it, but that's guarded on `isReady()` and never
       * fires for the initial batch, so a guild re-added while this fleet was
       * down would keep the marker forever and the dashboard would wrongly
       * tell a paying owner they're paying for a server the bot isn't in.
       * Clearing only, never setting: removal stays with `guildDelete`.
       */
      const cleared = await guildsRepo.clearBotRemovedFor(guildIds);
      if (cleared > 0) logger.info({ cleared }, 'cleared stale bot-removed markers');
    };
    const presenceReady = syncPresence().catch((err: unknown) =>
      logger.error({ err }, 'fleet presence reconcile failed'),
    );
    const presenceTimer = setInterval(() => {
      void syncPresence().catch((err: unknown) =>
        logger.error({ err }, 'fleet presence reconcile failed'),
      );
    }, PRESENCE_SYNC_INTERVAL_MS);
    presenceTimer.unref();
    // The identity listeners only see *changes*; the guilds already in cache at
    // READY have never fired one. Catch them up once.
    void backfillGuildIdentities({ client, guilds: guildsRepo, logger })
      .then((recorded) => {
        if (recorded > 0) logger.info({ recorded }, 'guild identities backfilled');
      })
      .catch((err: unknown) => logger.error({ err }, 'guild identity backfill failed'));
    // Billing job only makes sense once the guild cache is populated. Hourly
    // ticks + one immediate pass.
    if (billingReconciler) {
      /**
       * The timer starts now; only the FIRST pass waits on the presence
       * write. The deliver phase claims by joining `guild_fleet_presence`, so
       * a first pass that raced it would find no rows for guilds joined since
       * the 0017 backfill and quietly deliver nothing (harmless, since the
       * queue is durable and the next tick catches up, but it makes the
       * first hour after every deploy look broken). Making `start()` itself
       * wait would risk a hung presence write silently leaving the job with
       * no timer at all, forever, so only the first pass is gated, not the
       * timer.
       */
      billingReconciler.start();
      void presenceReady.then(() =>
        billingReconciler.runOnce().catch((err: unknown) => {
          logger.error({ err }, 'initial billing reconcile failed');
        }),
      );
    }
  });
  client.on('error', (err) => {
    logger.error({ err }, 'gateway error');
    errorReporter.report('gateway.error', 'Gateway error', { error: err });
  });
  client.on('shardDisconnect', (event, shardId) => {
    // Logged with the close code, which is the first thing anyone reading a
    // gateway incident wants and which used to be dropped.
    logger.warn({ shardId, code: event?.code, reason: event?.reason }, 'shard disconnected');
  });
  client.on('shardReady', (shardId) => logger.info({ shardId }, 'shard ready'));
  client.on('shardResume', (shardId, replayed) =>
    logger.info({ shardId, replayed }, 'shard resumed'),
  );

  const health = new HealthServer({
    port: config.httpPort,
    logger,
    // Undefined only on a self-host: the config schema refuses to boot a
    // hosted instance without one, so the fleet cannot fail open.
    diagnosticsToken: config.diagnosticsToken,
    health: (): HealthReport => {
      const gateway = currentGatewayStatus();
      return {
        status:
          dbStatus === 'up' &&
          leaseManager.ownedShards.length > 0 &&
          leaseManager.leasesProven() &&
          gateway !== 'down'
            ? 'up'
            : 'down',
        subsystems: {
          gateway,
          /**
           * Held AND provable. An instance whose heartbeat has not landed inside
           * the lease TTL has stopped serving those shards,
           * so reporting the leases up would be the same lie `gateway` used to
           * tell: a machine that looks healthy and is doing nothing.
           */
          leases:
            leaseManager.ownedShards.length > 0 && leaseManager.leasesProven() ? 'up' : 'down',
          db: dbStatus,
        },
        version: VERSION,
        commit: COMMIT,
        instanceId: config.instanceId,
      };
    },
    diagnostics: async () => {
      // Surface the live control-plane state so the agent can debug by query.
      const runtimeFlags = await flags.getAll().catch((): Record<string, unknown> => ({}));
      return {
        instanceId: config.instanceId,
        version: VERSION,
        commit: COMMIT,
        claimedShards: leaseManager.ownedShards,
        // Without these, `claimedShards: [0]` is byte-identical whether this
        // is a healthy single-shard fleet or one machine of a misconfigured
        // multi-instance one silently serving half the guilds.
        totalShards: config.totalShards,
        expectedInstances: config.expectedInstances,
        /**
         * Whether this instance can currently PROVE it owns its shards, which
         * is a different question from holding them.
         *
         * `leasesProven` gates the creation gate, live voice intake, presence
         * narrowing and `/health` all at once, so an instance that is up,
         * connected and holding leases can still be serving nothing. Without
         * this field that state is invisible from outside the process and
         * reads as an unexplained drop in room creation on a quarter of the
         * fleet.
         */
        leasesProven: leaseManager.leasesProven(),
        /**
         * Heartbeat round trip to the gateway node actually serving us: the
         * one latency number that can't be measured from outside the
         * process, and the one that decides whether this app belongs in its
         * current region. Discord's REST and gateway edges are both
         * Cloudflare anycast and answer equally fast from anywhere, so they
         * say nothing about where Discord itself is. `-1` means no shard is
         * connected yet.
         */
        gatewayPingMs: Math.round(client.ws.ping),
        queueDepth: dispatcher.totalDepth(),
        trippedCircuits: dispatcher.trippedCount(),
        queues: dispatcher.snapshot(),
        recentErrors: [],
        paused: runtimeFlags[RUNTIME_FLAGS.GLOBAL_PAUSE] === true,
        sweepEnabled: runtimeFlags[RUNTIME_FLAGS.SWEEP_DISABLED] !== true,
        runtimeFlags,
        billing: billingReconciler ? { ...billingReconciler.stats } : null,
        ai: assistant ? { ...assistant.stats } : null,
        backup: backupScheduler ? { ...backupScheduler.stats } : { enabled: false },
        problems: problemNotifier.snapshot(),
        channelLimits: channelLimits.snapshot(),
        metrics: { ...metricsCollector.stats },
        alerts: { ...alertScheduler.stats },
        topgg: topggScheduler ? { ...topggScheduler.stats } : { configured: false },
        supporterRoles: supporterRoles ? { ...supporterRoles.stats } : { enabled: false },
        /**
         * `/import`, which is the largest thing this process holds in memory
         * that nothing else can see.
         *
         * The interaction handler has no stats block at all, so
         * `assistantSessions` and `createRetries` are already invisible, and
         * held import plans are bigger than either. At 3am with a memory alarm
         * the only question is what is being held, and the flag list above
         * answers whether a lever is set, not whether the feature is hurting.
         *
         * `disabled` is read across every fleet, matching what the command
         * actually does, so this field answers "can anyone import right now"
         * rather than "is the row for my fleet set".
         */
        gatewaySupervisor: gatewaySupervisorHolder.current
          ? { ...gatewaySupervisorHolder.current.stats }
          : { running: false },
        configImport: {
          disabled: await flags.getBoolAnyFleet(RUNTIME_FLAGS.IMPORT_DISABLED).catch(() => null),
          announceDisabled: runtimeFlags[RUNTIME_FLAGS.IMPORT_ANNOUNCE_DISABLED] === true,
          ...importSessions.stats(),
        },
        /**
         * Companion text channels.
         *
         * `orphaned` is the number that matters and the reason the repository
         * has a counting method at all: a companion outliving its room is
         * invisible everywhere else, and the in-house precedent for this shape
         * (`join_channels`) accumulated exactly that with nothing reporting it.
         * A non-zero figure that does not fall across a few sweeps means the
         * sweep cannot delete them, which is a permissions answer, not a bug.
         *
         * The lever is reported beside it, per fleet, because the real failure
         * mode of a freeze switch is being left on for months.
         */
        companionText: {
          disabled: runtimeFlags[RUNTIME_FLAGS.COMPANION_TEXT_DISABLED] === true,
          ...(await companionsRepo.counts().catch(() => ({ tracked: null, orphaned: null }))),
        },
        /**
         * The room control panel. Only the lever, because there is nothing
         * else here to observe: the panel is a message in a channel that dies
         * with its room, so there is no table to count and nothing that can be
         * orphaned. How many are posted and how many fail are counters, which
         * the metric store answers over time rather than this snapshot.
         */
        controlPanel: {
          disabled: runtimeFlags[RUNTIME_FLAGS.CONTROL_PANEL_DISABLED] === true,
        },
        /**
         * Whether `/restrict` rules are being enforced. A rule that refuses
         * somebody is only ever seen from their side, so the lever is reported
         * here, per fleet, because the failure mode of a freeze switch is being
         * left on after the thing it was thrown for has been fixed.
         */
        commandAccess: {
          disabled: runtimeFlags[RUNTIME_FLAGS.COMMAND_ACCESS_DISABLED] === true,
        },
        /**
         * Whether hiding and saved lists are switched off. A refusal here is only
         * ever seen from a member's side, so the lever is reported per fleet, for
         * the reason the one above is: a freeze switch is dangerous when it is
         * left on after the thing it was thrown for has been fixed.
         */
        roomAccess: {
          disabled: runtimeFlags[RUNTIME_FLAGS.ROOM_ACCESS_DISABLED] === true,
        },
        /**
         * Whether remembered room settings are switched off. A room that starts without
         * what a member chose last time is only ever seen from their side, so the lever is
         * reported per fleet, because the failure mode of a freeze switch is being left on
         * after the thing it was thrown for has been fixed.
         */
        memberPrefs: {
          disabled: runtimeFlags[RUNTIME_FLAGS.MEMBER_PREFS_DISABLED] === true,
        },
        /**
         * Whether blocked words are being refused and masked. A list that stopped working
         * is only ever seen as a word that should have been masked, so the lever is reported
         * per fleet, because the failure mode of a freeze switch is being left on after the
         * thing it was thrown for has been fixed.
         */
        wordFilter: {
          disabled: runtimeFlags[RUNTIME_FLAGS.WORD_FILTER_DISABLED] === true,
        },
        /** `{ configured: false }` without a fence, which is every self-host. */
        fence: fence ? { ...fence.stats } : { configured: false },
        invalidRequests: { ...invalidRequests.stats },
        guildPreferredLocales: preferredLocaleHistogram(client.guilds.cache.values()),
      };
    },
  });
  await health.start();

  /**
   * Restarts this machine when its gateway is confirmed dead and nothing else
   * will (2026-09-01: shard 0 wedged for 3h37m, and peers never poach a live
   * lease, so nothing was going to take it).
   *
   * **Started BEFORE `client.login()`, which is the only place it can cover the
   * worst case.** `login` does not resolve until every shard reaches ready, so a
   * shard that wedges on its first connect parks boot forever: built after login
   * this would never exist, and the machine would sit dark with no supervisor, no
   * alert row, and therefore invisible to the fleet-wide watchdog too. Boot is
   * when a gateway connection is most likely to fail and was the one case with
   * zero coverage.
   *
   * `requestRestart` resolves the drain handler at call time, so building this
   * before `installShutdown` is safe: the confirmation window is minutes and the
   * handler exists within seconds of login, and in the pre-login wedge there is
   * nothing to drain, so the `process.exit(1)` fallback is the correct path.
   *
   * Its guards are in `gatewaySupervisor.ts`, all of them fail closed, and every
   * one is there because the unguarded version is worse than the bug.
   */
  const gatewaySupervisor = new GatewaySupervisor({
    gatewayStatus: currentGatewayStatus,
    leasesProven: () => leaseManager.leasesProven(),
    sessionBudget: () =>
      lastGatewayLimits
        ? {
            used: lastGatewayLimits.sessionUsed,
            total: lastGatewayLimits.sessionTotal,
            observedAt: lastGatewayLimits.observedAt,
          }
        : undefined,
    opsAudit: new OpsAuditRepository(db, config.fleet),
    flags,
    instanceId: config.instanceId,
    requestRestart: (reason) => (shutdown.request ?? ((_r, code) => process.exit(code)))(reason, 1),
    report: (kind, message, context) => errorReporter.report(kind, message, context),
    logger,
  });
  gatewaySupervisorHolder.current = gatewaySupervisor;
  gatewaySupervisor.start();

  // Keep the DB subsystem status live (it was only set at boot, so a post-boot
  // outage would otherwise still read "up"). A cheap periodic ping gates deploys
  // and readiness on the *current* DB state.
  const dbPingTimer = setInterval(() => {
    pool.query('SELECT 1').then(
      () => {
        dbStatus = 'up';
      },
      (err: unknown) => {
        dbStatus = 'down';
        logger.warn({ err }, 'db health ping failed');
        /**
         * The database going away takes everything with it, because the
         * entitlement gate reads it before any voice event or interaction is
         * handled, so this failure must reach the admin channel, not just a
         * log line nobody is tailing.
         */
        errorReporter.report('db.ping', 'Database health ping failed', {
          error: err,
        });
      },
    );
  }, 15_000);
  dbPingTimer.unref();

  // Self-register the global slash commands (idempotent upsert). A failure here
  // shouldn't take the bot down — log and continue; the next boot retries.
  //
  // Gated to the instance holding shard 0 (always claimed first, low->high
  // packing — `ShardLeaseRepository.claimAvailable`'s doc). This is a full
  // `PUT` replacement of the global command set on every boot, so with two
  // instances an old-image machine restarting mid-rolling-deploy would
  // otherwise re-register the OLD command body over the new one the other
  // instance just registered. At one instance,
  // shard 0 is always in `ownedShards`, so this is a no-op restriction.
  if (leaseManager.ownedShards.includes(0)) {
    try {
      await registerCommands(config.discordToken, config.clientId, logger, config.devGuildId, {
        includeAssistant: Boolean(assistant),
      });
    } catch (err) {
      logger.error({ err }, 'slash-command registration failed');
    }
  } else {
    logger.info('skipping slash-command registration: this instance does not hold shard 0');
  }

  /**
   * Supervised, and the rest of boot no longer depends on it. See
   * `gatewayLogin.ts` for the two ways a bare `await client.login()` cost a
   * fleet seventeen hours on 2026-09-15: one by never settling, one by
   * rejecting into `process.exit(1)` and Fly's finite restart budget.
   */
  const gatewayRetries = new AbortController();
  bootResources.stopGatewayLogin = () => gatewayRetries.abort();
  // A stand-down that began before this point owns the exit; do not log in.
  if (earlyStandDown.started) return new Promise<never>(() => {});
  const gatewayOutcome = await connectGateway({
    login: () => client.login(config.discordToken),
    hasConnected: () => client.isReady(),
    /**
     * `client.login()` destroys the client when it rejects, and discord.js
     * never un-sets that flag, so without this one failed login leaves
     * `isReady()` false forever -- and `guildCreate` below, the drain's
     * `client.destroy()` and the `gateway.down` condition all read it. See the
     * dep's own doc for the full consequence list.
     */
    beforeAttempt: () => {
      (client.ws as unknown as { destroyed: boolean }).destroyed = false;
    },
    signal: gatewayRetries.signal,
    logger,
    report: (kind, message, context) => errorReporter.report(kind, message, context),
  });

  // Login returns early when a mid-boot stand-down aborts it; that drain owns the exit.
  if (earlyStandDown.started) return new Promise<never>(() => {});
  logger.info({ claimedShards: claimed, gateway: gatewayOutcome }, 'bot ready');

  shutdown.request = installShutdown({
    logger,
    config,
    leaseManager,
    dispatcher,
    reconciler,
    health,
    client,
    settingsCache,
    notifier,
    dbPingTimer,
    disposeVoiceGateway,
    disposeJoinRequests,
    disposeInteractions,
    disposeOnboarding,
    disposeGuildIdentity,
    billingReconciler,
    backupScheduler,
    supporterRoles,
    disposeSupporterSync,
    metricsCollector,
    alertScheduler,
    topggScheduler,
    entitlementGate,
    gatewaySupervisor,
    fence,
    invalidRequests,
    eventLoopDelay,
    // Ends any in-flight gateway retry, so one cannot re-identify every shard
    // in the middle of the drain that is tearing the client down.
    stopGatewayLogin: () => gatewayRetries.abort(),
    closeDb,
  });

  // Both start only now that the graceful-drain handler is installed: a
  // lease-loss reaction must always drain cleanly, and a backup must never
  // begin during a drain it cannot be part of.
  if (backupScheduler) {
    await backupScheduler.hydrate();
    backupScheduler.start();
  }
  /**
   * Arms the daily timer and the `guildMemberAdd` listener. The boot reconcile
   * on `clientReady` is deliberately NOT gated on this: it has to run whether
   * or not the guild is already available, and it is short enough that the
   * drain awaiting it is not a risk worth reordering boot for.
   */
  supporterRoles?.start();
  /**
   * Started after the drain handler for the same reason as the backup scheduler:
   * the drain performs a final flush, and a collector ticking before that handler
   * exists could be killed mid-flush with nothing to write its accumulators.
   * (`hydrate` already ran, much earlier, before the gateway connected.)
   */
  metricsCollector.start();
  eventLoopDelay.start();
  /**
   * Started here for the opposite reason to the others: the drain STOPS it
   * first, before anything is torn down, so a deploy never pages about a
   * machine that is shutting down on purpose. Starting it before the drain
   * handler existed would leave a window where that guarantee does not hold.
   */
  alertScheduler.start();

  /**
   * Started with the others, after the drain handler. Nothing here is
   * latency-critical and the first tick is deliberate: a deploy that changed the
   * command list publishes it now rather than up to a quarter of an hour later.
   */
  topggScheduler?.start();
}

/**
 * This application's gateway limits, for the metric store.
 *
 * Separate from {@link fetchIdentifyConcurrency} rather than a widening of it,
 * because the two want opposite things on failure. Boot needs a number and
 * falls back to the safe floor of 1; this needs to write nothing, since a 1 in
 * the store is indistinguishable from Discord genuinely cutting the identify
 * budget to one.
 */
async function fetchGatewayLimits(
  client: Client,
  logger: Logger,
): Promise<GatewayLimits | undefined> {
  try {
    const info = (await client.rest.get(Routes.gatewayBot())) as {
      shards?: number;
      session_start_limit?: { max_concurrency?: number; remaining?: number; total?: number };
    };
    const limit = info.session_start_limit;
    if (!limit || typeof limit.total !== 'number' || typeof limit.remaining !== 'number') {
      return undefined;
    }
    return {
      recommendedShards: info.shards ?? 0,
      maxConcurrency: limit.max_concurrency ?? 1,
      // Recorded as USED so the daily peak is the worst moment of the day. A
      // remaining-style gauge would summarise to its last hourly sample, which
      // lands after the reset has restored the budget and hides the whole
      // restart loop.
      sessionUsed: Math.max(0, limit.total - limit.remaining),
      sessionTotal: limit.total,
    };
  } catch (err) {
    logger.debug({ err }, 'gateway limits poll failed');
    return undefined;
  }
}

/**
 * One `GET /gateway/bot` at boot, answering two questions.
 *
 * `maxConcurrency` (how many shards may identify per 5s window) is what the
 * throttler needs, and it falls back to 1 — the safe universal floor — so a
 * failed call still serializes.
 *
 * `limits` is the same body's identify budget, returned rather than discarded so
 * `GatewaySupervisor`'s budget guard is armed from boot. That guard refuses when
 * the budget is unknown, and its only other writer is a five-minute metrics
 * tick, so discarding this left every process unable to self-heal for its first
 * five minutes and forever whenever a metrics kill switch was set. Undefined
 * here is honest: the call failed, and the guard treats that as a refusal.
 */
async function fetchGatewayBoot(
  token: string,
  logger: Logger,
): Promise<{ maxConcurrency: number; limits: GatewayLimits | undefined }> {
  try {
    const rest = new REST({ version: '10' }).setToken(token);
    const info = (await rest.get(Routes.gatewayBot())) as {
      shards?: number;
      session_start_limit?: { max_concurrency?: number; remaining?: number; total?: number };
    };
    const limit = info.session_start_limit;
    const maxConcurrency = Math.max(1, limit?.max_concurrency ?? 1);
    logger.info({ maxConcurrency }, 'fetched gateway identify concurrency');
    const limits =
      limit && typeof limit.total === 'number' && typeof limit.remaining === 'number'
        ? {
            recommendedShards: info.shards ?? 0,
            maxConcurrency,
            sessionUsed: Math.max(0, limit.total - limit.remaining),
            sessionTotal: limit.total,
          }
        : undefined;
    return { maxConcurrency, limits };
  } catch (err) {
    logger.warn({ err }, 'failed to fetch gateway bot info; defaulting max_concurrency=1');
    return { maxConcurrency: 1, limits: undefined };
  }
}

/**
 * Last-resort process guards: per-handler code already `.catch`es its own work,
 * so these only fire on a genuinely-missed rejection or a synchronous throw
 * outside any handler. A stray rejection is logged (the bot stays up); an
 * uncaught exception leaves the process in an undefined state, so we log and exit
 * non-zero for the orchestrator to restart cleanly.
 */
function installProcessGuards(logger: Logger): void {
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaught exception — exiting');
    process.exit(1);
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal startup error:', err);
  process.exit(1);
});
