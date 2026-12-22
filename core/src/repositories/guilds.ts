import { and, asc, eq, gt, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { guildAuthEvents, guilds, opsAudit } from '../db/schema.js';
import { AUTH_STATUSES, type AuthStatus, isEntitled } from '../domain/auth.js';
import {
  MAX_MEMBER_SAMPLES,
  parseBillingMeta,
  sanitizeMemberCountSample,
  utcDayKey,
  type BillingMeta,
} from '../domain/billing.js';
import { TIER_IDS, type TierId } from '../domain/tiers.js';
import { wellFormedJson } from '../template/wellFormed.js';

/** zod schema validating a guild row read from the DB (boundary validation). */
export const guildRowSchema = z.object({
  guildId: z.string(),
  authStatus: z.enum(AUTH_STATUSES),
  authExpiresAt: z.date().nullable(),
  graceUntil: z.date().nullable(),
  /**
   * Null = the bot is in the guild. Set when it is removed, cleared on re-add.
   *
   * `.nullish()` rather than `.nullable()` on purpose: web and bot deploy
   * independently, so a build carrying this field can read rows before the
   * migration that adds the column has run. A missing key must degrade to
   * "unknown", not throw and blank the caller's entire guild list.
   */
  botRemovedAt: z.date().nullish(),
  /**
   * Denormalized guild identity. `.nullish()` for the same reason as
   * `botRemovedAt`: a build carrying these fields can read rows written before
   * the migration that adds the columns has run, and a missing key must degrade
   * to "unknown" rather than throw and blank the caller's whole list.
   */
  name: z.string().nullish(),
  iconHash: z.string().nullish(),
  ownerId: z.string().nullish(),
  /**
   * Guild locale signals for measuring localization demand (`preferred_locale`
   * from Discord, `first_command_locale` from the first command run in this
   * guild). `.nullish()` for the same rolling-deploy reason as the identity
   * columns above.
   */
  preferredLocale: z.string().nullish(),
  firstCommandLocale: z.string().nullish(),
  memberCount: z.number().int().nullable(),
  memberCountUpdatedAt: z.date().nullable(),
  tier: z.enum(TIER_IDS).nullable(),
  /**
   * The member pool this guild bills through, or null for ordinary per-guild
   * billing. `.nullish()` for the usual reason: web and bot deploy
   * independently, and a build carrying this field can read rows written
   * before the migration that adds the column has run.
   */
  poolId: z.string().nullish(),
  settings: z.record(z.unknown()),
  metadata: z.record(z.unknown()),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type GuildRow = z.infer<typeof guildRowSchema>;

export interface TransitionAuthInput {
  guildId: string;
  toStatus: AuthStatus;
  reason?: string;
  actor?: string;
  expiresAt?: Date | null;
  /**
   * Sets `authExpiresAt` ONLY when it is currently null — the DB-level
   * "trial window is set exactly once" invariant (the clock starts at FIRST add). Ignored when
   * `expiresAt` is also given.
   */
  expiresAtIfNull?: Date;
  /** New grace-window end. Omit to leave unchanged; null clears it. */
  graceUntil?: Date | null;
  /**
   * Return the row untouched when this transition would change nothing.
   *
   * **Opt-in, and it has to be.** Callers like an admin re-blocking an
   * already-blocked guild with an updated reason WANT a fresh audit row for a
   * deliberate no-op, so a short circuit here cannot be unconditional.
   *
   * The one caller that needs it is the pool fan-out, whose diff-before-write
   * is a read followed by a write and so is not atomic: two concurrent advance
   * passes converging the same guild could each decide a write was due and each
   * insert a `guild_auth_events` and an `ops_audit` row. Setting this closes that, because
   * the check runs inside this method's own transaction, after its
   * `SELECT... FOR UPDATE`: the second pass blocks on the row lock, then reads
   * the state the first one committed and returns without writing.
   */
  skipIfUnchanged?: boolean;
}

/** Whether two nullable instants differ. `null` and a date always differ. */
function instantsDiffer(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a !== b;
  return a.getTime() !== b.getTime();
}

export interface RecordSampleResult {
  row: GuildRow;
  /** False when the anomaly clamps held the value back. */
  accepted: boolean;
}

/**
 * Repository for the `guilds` table and its auth-state audit log.
 *
 * Validation: rows are validated with zod at the boundary; a corrupt row throws
 * and quarantines to its guild rather than corrupting shared state.
 */
export class GuildRepository {
  constructor(private readonly db: Database) {}

  /** Ensures a guild row exists (idempotent). Returns the (validated) row. */
  async ensure(guildId: string): Promise<GuildRow> {
    const [row] = await this.db
      .insert(guilds)
      .values({ guildId })
      .onConflictDoNothing({ target: guilds.guildId })
      .returning();
    if (row) return guildRowSchema.parse(row);
    return this.getOrThrow(guildId);
  }

  async get(guildId: string): Promise<GuildRow | undefined> {
    const [row] = await this.db.select().from(guilds).where(eq(guilds.guildId, guildId)).limit(1);
    return row ? guildRowSchema.parse(row) : undefined;
  }

  /**
   * Records that the bot was removed from (or re-added to) a guild.
   *
   * The row itself is deliberately NOT deleted on removal. A removed guild can
   * still carry a live paid subscription, and the dashboard resolves a guild's
   * plan from this row: delete it and the card falls back to "AVC isn't in this
   * server yet", which hides the cancel button from someone still being billed.
   * Marking is also what lets the dashboard say so explicitly.
   *
   * Idempotent, and a no-op for a guild we have never seen (nothing to mark).
   */
  async setBotPresence(guildId: string, removedAt: Date | null): Promise<void> {
    await this.db
      .update(guilds)
      .set({ botRemovedAt: removedAt, updatedAt: new Date() })
      .where(eq(guilds.guildId, guildId));
  }

  /**
   * Clears the removal marker for every guild the bot can currently see.
   *
   * The event-driven writer above cannot do this. `guildCreate` is guarded on
   * `client.isReady()`, and discord.js does not emit it for the initial guild
   * batch at all, so a guild that was re-added while the fleet was down keeps
   * `bot_removed_at` set **forever**. `attentionFor` reads that column and
   * tells the owner, at `critical`, that they are paying for a server AVC is
   * not in, while the bot sits in it working perfectly.
   *
   * Latent since the column existed and harmless at three test guilds. It
   * stopped being harmless on 2026-08-19, when the beta fleet inherited 1004
   * real ones, some of them paying.
   *
   * Only ever clears, never sets: an instance owning a subset of shards sees a
   * subset of guilds, so "not in my cache" is not evidence of removal. Marking
   * removal stays with `guildDelete`, which is per-guild and unambiguous.
   *
   * Returns how many rows actually changed, so a boot that clears hundreds is
   * visible in the logs rather than inferred later from a support ticket.
   */
  async clearBotRemovedFor(guildIds: readonly string[]): Promise<number> {
    const ids = [...new Set(guildIds)];
    if (ids.length === 0) return 0;
    const cleared = await this.db
      .update(guilds)
      .set({ botRemovedAt: null, updatedAt: new Date() })
      .where(
        and(
          isNotNull(guilds.botRemovedAt),
          // A single JSON parameter rather than one bind per guild: `inArray`
          // expands to `IN ($1, $2, ...)` and walks into Postgres's 65535
          // parameter ceiling at cutover scale.
          sql`${guilds.guildId} = ANY(
            ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
          )`,
        ),
      )
      .returning({ guildId: guilds.guildId });
    return cleared.length;
  }

  /**
   * Upserts the denormalized guild identity (name / icon / owner) from a
   * gateway payload.
   *
   * Writes only when something actually changed. `GUILD_UPDATE` fires for every
   * kind of guild edit, most of which touch none of these three fields, and an
   * unconditional UPDATE would bump `updated_at` fleet-wide on every one of them
   * for no information gain.
   *
   * Creates the row if it is missing, so a guild the bot was already in when
   * this shipped gets its identity on the next gateway event rather than waiting
   * for a backfill.
   */
  async recordIdentity(
    guildId: string,
    identity: {
      name: string;
      iconHash: string | null;
      ownerId: string | null;
      preferredLocale?: string | null;
    },
  ): Promise<void> {
    const preferredLocale =
      identity.preferredLocale === undefined
        ? undefined
        : identity.preferredLocale?.trim().slice(0, 32) || null;
    const [current] = await this.db
      .select({
        name: guilds.name,
        iconHash: guilds.iconHash,
        ownerId: guilds.ownerId,
        preferredLocale: guilds.preferredLocale,
      })
      .from(guilds)
      .where(eq(guilds.guildId, guildId))
      .limit(1);

    if (
      current &&
      current.name === identity.name &&
      current.iconHash === identity.iconHash &&
      current.ownerId === identity.ownerId &&
      (preferredLocale === undefined || current.preferredLocale === preferredLocale)
    ) {
      return;
    }

    const patch = {
      name: identity.name,
      iconHash: identity.iconHash,
      ownerId: identity.ownerId,
      ...(preferredLocale !== undefined ? { preferredLocale } : {}),
    };

    await this.db
      .insert(guilds)
      .values({ guildId, ...patch })
      .onConflictDoUpdate({
        target: guilds.guildId,
        set: { ...patch, updatedAt: new Date() },
      });
  }

  /**
   * Stamps the Discord `interaction.locale` of the first slash command that ran
   * in this guild. Write-once: concurrent or later calls for a guild that
   * already has a value are a DB-side no-op (`WHERE first_command_locale IS NULL`).
   */
  async recordFirstCommandLocale(guildId: string, locale: string): Promise<void> {
    const trimmed = locale.trim().slice(0, 32);
    if (!trimmed) return;
    await this.db
      .insert(guilds)
      .values({ guildId, firstCommandLocale: trimmed })
      .onConflictDoUpdate({
        target: guilds.guildId,
        set: { firstCommandLocale: trimmed, updatedAt: new Date() },
        setWhere: isNull(guilds.firstCommandLocale),
      });
  }

  async getOrThrow(guildId: string): Promise<GuildRow> {
    const row = await this.get(guildId);
    if (!row) throw new Error(`Guild ${guildId} not found`);
    return row;
  }

  /** Fast entitlement gate. Unknown guilds default to a fresh `trial`. */
  async isEntitled(guildId: string, selfHosted: boolean): Promise<boolean> {
    const row = await this.get(guildId);
    const status: AuthStatus = row?.authStatus ?? 'trial';
    return isEntitled({ status, selfHosted });
  }

  /**
   * Keyset-paginated listing for the billing reconcile job: guilds ordered by
   * id, starting strictly after `afterGuildId`. Rows that fail validation are
   * skipped (quarantined) rather than aborting the whole sweep.
   */
  async listBatch(
    afterGuildId: string | undefined,
    limit: number,
  ): Promise<{ rows: GuildRow[]; lastGuildId: string | undefined }> {
    const rows = await this.db
      .select()
      .from(guilds)
      .where(afterGuildId !== undefined ? gt(guilds.guildId, afterGuildId) : undefined)
      .orderBy(asc(guilds.guildId))
      .limit(limit);
    const parsed: GuildRow[] = [];
    for (const row of rows) {
      const result = guildRowSchema.safeParse(row);
      if (result.success) parsed.push(result.data);
    }
    const last = rows[rows.length - 1];
    return { rows: parsed, lastGuildId: last ? (last.guildId as string) : undefined };
  }

  /**
   * Guilds whose trial ended and whose ladder never moved.
   *
   * The outcome check, deliberately blind to the mechanism. Every other signal
   * around the leniency ladder reports something the job NOTICED — a deferred
   * transition, a failed delivery, a queue depth — and each one is silent
   * about the ways the ladder can fail to run at all: a reservation nobody
   * claims, a kill switch left set after an incident, a sweep that throws on
   * page one, a guild skipped by a filter that was wrong about it. Every one
   * of those has happened here, and each looked healthy from the inside. This
   * asks the only question a customer would: is anybody sitting past the end
   * of their trial with nothing having happened?
   *
   * Excluded, because they are each a deliberate state rather than a fault:
   * guilds under the free ceiling (the trial clock runs but is dormant, so the
   * date passing means nothing), guilds with no count at all (nothing has ever
   * sampled them, so there is nothing to bill or to judge), and pooled guilds
   * (the pool's own ladder governs them; a pool-side check of the same shape
   * is still owed). Guilds held in `grace` past `grace_until` are not counted
   * either — that is what `billing.hard_gate_disabled` is for, and counting
   * them would alarm about a deliberate hold.
   *
   * **`member_count_updated_at` must be older than `before` as well, and that
   * is the subtle one.** A small guild's trial expires quietly while it is
   * free forever, so the whole dormant population carries a years-old
   * `auth_expires_at`. The hour one of them crosses 100 members it matches
   * every other predicate here instantly, and it is not stuck at all — the
   * ladder moves it on the very next walk. Without this clause, the most
   * ordinary event in the install base raises an alarm. With it, a guild only
   * counts once the evidence that it is billable has itself outlived the
   * tolerance, which is what the tolerance was always meant to mean.
   *
   * One count per reservation window, on one fleet. It is a sequential scan:
   * `guilds` carries no index but its primary key, which is affordable at this
   * size and once an hour, and is the thing to revisit before it is called
   * more often or the install base grows an order of magnitude.
   */
  async countTrialsPastDue(input: {
    /** Anything that expired before this is overdue. Usually now − a tolerance. */
    before: Date;
    /** The free-forever ceiling, from the tier table rather than a literal. */
    minMemberCount: number;
  }): Promise<{ count: number; examples: string[] }> {
    const [row] = await this.db
      .select({
        count: sql<number>`count(*)::int`,
        // The five longest-overdue ids, enough to start an investigation from.
        // A literal slice, because an alert does not need a page size and a
        // computed one would be the only interpolation in this statement.
        examples: sql<
          string[] | null
        >`(array_agg(${guilds.guildId} ORDER BY ${guilds.authExpiresAt}))[1:5]`,
      })
      .from(guilds)
      .where(
        and(
          eq(guilds.authStatus, 'trial'),
          isNotNull(guilds.authExpiresAt),
          lt(guilds.authExpiresAt, input.before),
          isNull(guilds.poolId),
          gte(guilds.memberCount, input.minMemberCount),
          lt(guilds.memberCountUpdatedAt, input.before),
        ),
      );
    return { count: row?.count ?? 0, examples: row?.examples ?? [] };
  }

  /**
   * Transitions a guild's auth state and appends an audit event in the SAME
   * transaction (atomic). Idempotent for a no-op transition to the same status.
   */
  async transitionAuth(input: TransitionAuthInput): Promise<GuildRow> {
    return this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId: input.guildId }).onConflictDoNothing();
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, input.guildId))
        .for('update');
      if (!current) throw new Error(`Guild ${input.guildId} not found`);

      const fromStatus = current.authStatus as AuthStatus;
      const setExpiresAt =
        input.expiresAt !== undefined
          ? { authExpiresAt: input.expiresAt }
          : input.expiresAtIfNull !== undefined && current.authExpiresAt === null
            ? { authExpiresAt: input.expiresAtIfNull }
            : {};

      /**
       * Nothing to do. Checked here rather than at the call site so the
       * comparison happens under the row lock taken above, which is what makes
       * it a real guard against a concurrent writer instead of another
       * read-then-write.
       *
       * Conservative on the expiry axis: an explicit `expiresAt` equal to what
       * is already stored still counts as a change and still writes. Erring
       * toward an extra audit row is the safe direction, and no caller passing
       * `skipIfUnchanged` passes an expiry at all.
       */
      if (input.skipIfUnchanged) {
        const graceSame =
          input.graceUntil === undefined || !instantsDiffer(current.graceUntil, input.graceUntil);
        const expiresSame = Object.keys(setExpiresAt).length === 0;
        if (fromStatus === input.toStatus && graceSame && expiresSame) {
          return guildRowSchema.parse(current);
        }
      }

      const [updated] = await tx
        .update(guilds)
        .set({
          authStatus: input.toStatus,
          ...setExpiresAt,
          ...(input.graceUntil !== undefined ? { graceUntil: input.graceUntil } : {}),
          updatedAt: new Date(),
        })
        .where(eq(guilds.guildId, input.guildId))
        .returning();

      await tx.insert(guildAuthEvents).values({
        guildId: input.guildId,
        fromStatus,
        toStatus: input.toStatus,
        reason: input.reason ?? null,
        actor: input.actor ?? 'system',
        /**
         * The expiry either side, because this method overwrites that column in
         * place and nothing recorded it. Read from
         * `updated` rather than recomputed, so it is what actually landed and
         * not what the caller intended.
         */
        fromExpiresAt: current.authExpiresAt,
        toExpiresAt: updated?.authExpiresAt ?? null,
      });

      // Also record it in the operational audit log so auth changes — notably
      // `blocked` (the per-guild kill-switch) — surface in `v_recent_ops`, the view
      // an operator/agent queries for recent operational actions.
      await tx.insert(opsAudit).values({
        actor: input.actor ?? 'system',
        action: `guild.auth.${input.toStatus}`,
        target: input.guildId,
        details: {
          from: fromStatus,
          to: input.toStatus,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });

      return guildRowSchema.parse(updated);
    });
  }

  /**
   * Merges partial settings into the guild's settings jsonb. The merge happens
   * **DB-side** (`settings || $patch`) in a single statement — so concurrent
   * writers (e.g. a future dashboard alongside the bot) can't clobber each other
   * the way a read-modify-write would. Shallow, like the previous JS spread:
   * top-level keys in the patch replace existing ones.
   *
   * Every settings write here passes the patch through `wellFormedJson`: settings carry
   * text from Discord (a game alias is keyed by the game's reported name), which can hold
   * half of a surrogate pair, and Postgres refuses that in jsonb.
   */
  async updateSettings(guildId: string, patch: Record<string, unknown>): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({
        settings: sql`${guilds.settings} || ${JSON.stringify(wellFormedJson(patch))}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }

  /**
   * Writes only the keys the guild does not already have, in one statement.
   *
   * The operand order IS the policy: `patch || settings` lets the stored value
   * win every collision, which is {@link updateSettings}'s rule reversed and the
   * same first-writer-wins rule `migrate/merge.ts` applies to an import. Doing
   * it DB-side rather than read-then-write is what makes it safe to run against
   * guilds a live fleet is serving: there is no window in which an admin's
   * `/setup` change can land between the read and the write and be lost.
   *
   * Added for the companion backfill (`migrate/backfillCompanion.ts`), which
   * restores two settings for guilds imported before those keys were mapped and
   * must not overwrite anything an admin has set since.
   *
   * **This does not invalidate the settings cache, and neither does any other
   * write on this class.** A caller inside the bot runtime must go through
   * `SettingsCache.fillSettingsGaps`, which wraps this one exactly as it wraps
   * `updateSettings`; a caller outside it (the backfill CLI has no notifier)
   * must broadcast `avc_settings_invalidate` itself, or every instance serves
   * the old values for up to the cache TTL.
   */
  async fillSettingsGaps(guildId: string, patch: Record<string, unknown>): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({
        settings: sql`${JSON.stringify(wellFormedJson(patch))}::jsonb || ${guilds.settings}`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }

  /**
   * Read-modify-write on `settings`, under the row lock, with the decision
   * supplied by the caller.
   *
   * `updateSettings` above merges DB-side precisely so concurrent writers cannot
   * clobber each other. The legacy importer's merge (`migrate/merge.ts`) cannot
   * use that: it needs to see what is already stored in order to decide what to
   * write, and it merges `aliases` / `custom_nicks` one level deeper than a
   * top-level `||` reaches. So the read and the write go in one transaction with
   * `FOR UPDATE`, the same shape `recordMemberCountSample` uses below and for the
   * same reason.
   *
   * A bulk import can run against guilds a live fleet is serving. An `/alias`
   * edit landing mid-pass must survive the import's merge.
   *
   * `decide` receives `undefined` when the guild had no row, which is how the
   * caller tells "nobody has imported this guild" from "a row exists with empty
   * settings". The row is created either way, since the channel rows that follow
   * need it.
   */
  async mergeSettings<T>(
    guildId: string,
    decide: (
      existing: { authStatus: AuthStatus; settings: Record<string, unknown> } | undefined,
    ) => { patch: Record<string, unknown>; remove?: readonly string[]; result: T },
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(guilds)
        .values({ guildId })
        .onConflictDoNothing({ target: guilds.guildId })
        .returning();
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      if (!current) throw new Error(`Guild ${guildId} not found`);

      const { patch, remove, result } = decide(
        // A row this statement just inserted is not a pre-existing one, however
        // much it looks like one by the time the SELECT reads it.
        inserted
          ? undefined
          : {
              authStatus: current.authStatus as AuthStatus,
              settings: (current.settings ?? {}) as Record<string, unknown>,
            },
      );

      const removeKeys = remove ?? [];
      if (Object.keys(patch).length > 0 || removeKeys.length > 0) {
        /**
         * Concat cannot DELETE a key, and four settings keys have no writable
         * "off" value: `general`, `channel_name_template`,
         * `channel_status_template` and `problem_alerts` all fall back to a
         * default when absent, so writing today's default in place of removing
         * the key would pin the guild to it forever. `/import` restoring a
         * pre-import snapshot has to be able to put a key back to absent, so the minus is not
         * optional.
         *
         * Applied after the concat, so a key in both is removed: no caller does
         * that, and "the patch wins" would make an unnoticed collision silent.
         */
        // One `- key` per key rather than `- text[]`: drizzle expands a JS array
        // into a tuple of placeholders, which Postgres reads as a record and
        // refuses to cast. The keys are few (at most the settings keys),
        // and each stays a bound parameter this way.
        let next = sql`${guilds.settings} || ${JSON.stringify(wellFormedJson(patch))}::jsonb`;
        for (const key of removeKeys) next = sql`(${next}) - ${key}::text`;
        await tx
          .update(guilds)
          .set({ settings: next, updatedAt: new Date() })
          .where(eq(guilds.guildId, guildId));
      }
      return result;
    });
  }

  /**
   * Records a member-count sample: updates `member_count` (+timestamp) and
   * appends/replaces the day's entry in the rolling daily history kept in
   * `metadata.billing.samples`. The anomaly clamps run inside — a lone
   * ~0 sample or >50% single-day swing is held back as `pendingAnomaly` until
   * a later sample confirms it. `authoritative: true` (a fresh REST
   * `with_counts` read) bypasses the clamps — it IS ground truth.
   *
   * Runs read-modify-write under `FOR UPDATE` so concurrent writers (the
   * owning shard's sampler vs. the reconcile job) can't clobber the history.
   */
  async recordMemberCountSample(
    guildId: string,
    count: number,
    opts: { at?: Date; authoritative?: boolean } = {},
  ): Promise<RecordSampleResult> {
    const at = opts.at ?? new Date();
    const day = utcDayKey(at);
    return this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId }).onConflictDoNothing();
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      if (!current) throw new Error(`Guild ${guildId} not found`);

      const metadata = (current.metadata ?? {}) as Record<string, unknown>;
      const billing = parseBillingMeta(metadata);
      const lastSample = billing.samples[billing.samples.length - 1];
      const previous = lastSample?.count ?? (current.memberCount as number | null);

      const decision = opts.authoritative
        ? { accept: true as const, clamped: false as const }
        : sanitizeMemberCountSample(previous, count, day, billing.pendingAnomaly);

      let next: BillingMeta;
      if (decision.accept) {
        const samples = billing.samples.filter((s) => s.day !== day);
        samples.push({ day, count });
        next = {
          ...billing,
          samples: samples.slice(-MAX_MEMBER_SAMPLES),
        };
        delete next.pendingAnomaly;
      } else {
        next = { ...billing, pendingAnomaly: { day, count } };
      }

      const [updated] = await tx
        .update(guilds)
        .set({
          ...(decision.accept ? { memberCount: count, memberCountUpdatedAt: at } : {}),
          metadata: sql`${guilds.metadata} || ${JSON.stringify({ billing: next })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(guilds.guildId, guildId))
        .returning();
      return { row: guildRowSchema.parse(updated), accepted: decision.accept };
    });
  }

  /**
   * Marks a billing notification as delivered (dedupe bookkeeping in
   * `metadata.billing.notifications`), pruning the map to the most recent
   * entries so it stays bounded.
   */
  async recordBillingNotification(guildId: string, key: string, at = new Date()): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      if (!current) return;
      const billing = parseBillingMeta((current.metadata ?? {}) as Record<string, unknown>);
      const notifications = { ...billing.notifications, [key]: at.toISOString() };
      const keys = Object.keys(notifications);
      if (keys.length > 40) {
        keys
          .sort((a, b) => Date.parse(notifications[a] ?? '') - Date.parse(notifications[b] ?? ''))
          .slice(0, keys.length - 40)
          .forEach((k) => delete notifications[k]);
      }
      await tx
        .update(guilds)
        .set({
          metadata: sql`${guilds.metadata} || ${JSON.stringify({ billing: { ...billing, notifications } })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(guilds.guildId, guildId));
    });
  }

  /**
   * Records that a one-off announcement was delivered to this guild
   * (`metadata.announcements.<key>`).
   *
   * Separate from `metadata.billing` on purpose: that object is parsed by
   * `parseBillingMeta` and round-tripped by the reconcile job, so putting
   * unrelated keys in it risks them being dropped by a schema that does not
   * know about them. Announcements are their own namespace.
   *
   * Idempotent, and the caller should only stamp on a CONFIRMED delivery, so a
   * re-run retries the guilds that failed rather than skipping them forever.
   */
  async markAnnounced(guildId: string, key: string, at = new Date()): Promise<void> {
    await this.db
      .update(guilds)
      .set({
        /**
         * Merged with `||`, NOT `jsonb_set`.
         *
         * `jsonb_set(metadata, '{announcements,key}', v, true)` looks right and
         * silently does nothing when `metadata` has no `announcements` object:
         * `create_missing` creates only the FINAL key, never an intermediate
         * level, and a path that cannot be walked returns the input unchanged.
         * No error, no row skipped, just a stamp that was never written. This
         * shipped and meant an interrupted broadcast would have re-sent to every
         * guild it had already reached.
         *
         * `||` creates the object when absent and preserves sibling keys when
         * present.
         */
        metadata: sql`${guilds.metadata} || jsonb_build_object(
          'announcements',
          coalesce(${guilds.metadata} -> 'announcements', '{}'::jsonb)
            || jsonb_build_object(${key}::text, ${at.toISOString()}::text)
        )`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId));
  }

  /**
   * Records that a permission-problem notice went out to this guild
   * (`metadata.problems`), with how many have gone out in the current run of
   * the condition so the sender can back off and eventually stop.
   *
   * Its own namespace, not `metadata.billing` (which `parseBillingMeta`
   * round-trips and would drop unknown keys) and not `metadata.announcements`
   * (whose values are bare timestamps, and whose contract is one-off sends).
   *
   * Merged with `||`, NOT `jsonb_set`, for the reason spelled out on
   * {@link markAnnounced}: `create_missing` creates only the final key, so a
   * guild whose metadata has no `problems` object yet, which is every guild the
   * first time, would silently not be written at all.
   *
   * Written on ATTEMPT rather than on confirmed delivery, which is the opposite
   * of `markAnnounced`. A guild whose permissions are broken is exactly the
   * guild every rung can fail for, and it is also the guild the sweep re-tests
   * every five minutes, so stamping on success alone would re-walk the whole
   * delivery ladder forever for the guilds least able to receive it.
   */
  async markProblemNotified(guildId: string, at: Date, sends: number): Promise<void> {
    await this.db
      .update(guilds)
      .set({
        metadata: sql`${guilds.metadata} || jsonb_build_object(
          'problems',
          coalesce(${guilds.metadata} -> 'problems', '{}'::jsonb)
            || jsonb_build_object(
                 'lastNotifiedAt', ${at.toISOString()}::text,
                 'sends', ${sends}::int
               )
        )`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId));
  }

  /**
   * Forgets a guild's notice history, once its problems have all cleared, so
   * the next unrelated problem starts from the shortest interval again.
   */
  async clearProblemNotified(guildId: string): Promise<void> {
    await this.db
      .update(guilds)
      .set({
        metadata: sql`${guilds.metadata} - 'problems'`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId));
  }

  /** Marks the one-time new-guild onboarding as done (`metadata.billing.onboardedAt`). */
  async markOnboarded(guildId: string, at = new Date()): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      if (!current) return;
      const billing = parseBillingMeta((current.metadata ?? {}) as Record<string, unknown>);
      if (billing.onboardedAt) return;
      await tx
        .update(guilds)
        .set({
          metadata: sql`${guilds.metadata} || ${JSON.stringify({ billing: { ...billing, onboardedAt: at.toISOString() } })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(guilds.guildId, guildId));
    });
  }

  /** Sets the billed-tier cache (what the guild's subscription covers). */
  async setBilledTier(guildId: string, tier: TierId | null): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({ tier, updatedAt: new Date() })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }

  /**
   * Sets or clears which pool this guild bills through, and the tier cache
   * together, in one statement. `poolId: null` is the leaving-a-pool case.
   */
  async setPoolId(guildId: string, poolId: string | null, tier: TierId | null): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({ poolId, tier, updatedAt: new Date() })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }
}
