import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuildRepository } from './guilds.js';
import type { PgTestEnv } from '../test/pgContainer.js';
import { startPostgres } from '../test/pgContainer.js';

describe('GuildRepository (integration)', () => {
  let env: PgTestEnv;
  let repo: GuildRepository;

  beforeAll(async () => {
    env = await startPostgres();
    repo = new GuildRepository(env.handle.db);
  });

  afterAll(async () => {
    await env?.stop();
  });

  it('ensure() is idempotent and creates a trial guild', async () => {
    const a = await repo.ensure('g-1');
    const b = await repo.ensure('g-1');
    expect(a.guildId).toBe('g-1');
    expect(a.authStatus).toBe('trial');
    expect(b.guildId).toBe('g-1');
    expect(b.createdAt.getTime()).toBe(a.createdAt.getTime());
  });

  it('isEntitled reflects auth status and SELF_HOSTED bypass', async () => {
    await repo.ensure('g-2');
    expect(await repo.isEntitled('g-2', false)).toBe(true); // trial
    await repo.transitionAuth({ guildId: 'g-2', toStatus: 'expired' });
    expect(await repo.isEntitled('g-2', false)).toBe(false);
    expect(await repo.isEntitled('g-2', true)).toBe(true); // self-hosted bypass
    await repo.transitionAuth({ guildId: 'g-2', toStatus: 'blocked' });
    expect(await repo.isEntitled('g-2', true)).toBe(false); // kill-switch wins
  });

  it('unknown guilds default to entitled trial', async () => {
    expect(await repo.isEntitled('never-seen', false)).toBe(true);
  });

  it('transitionAuth writes the guild and an audit event atomically', async () => {
    await repo.ensure('g-3');
    const updated = await repo.transitionAuth({
      guildId: 'g-3',
      toStatus: 'active',
      reason: 'payment',
      actor: 'agent',
    });
    expect(updated.authStatus).toBe('active');

    const events = await env.handle.db.query.guildAuthEvents.findMany({
      where: (e, { eq }) => eq(e.guildId, 'g-3'),
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.fromStatus).toBe('trial');
    expect(events[0]?.toStatus).toBe('active');
    expect(events[0]?.actor).toBe('agent');

    // The transition is also mirrored into ops_audit (so blocks/auth changes show
    // up in v_recent_ops, the operational audit view).
    const ops = await env.handle.db.query.opsAudit.findMany({
      where: (o, { eq }) => eq(o.target, 'g-3'),
    });
    expect(ops).toHaveLength(1);
    expect(ops[0]?.action).toBe('guild.auth.active');
    expect(ops[0]?.actor).toBe('agent');
    expect(ops[0]?.details).toMatchObject({ from: 'trial', to: 'active', reason: 'payment' });
  });

  it('updateSettings merges into the settings jsonb', async () => {
    await repo.ensure('g-4');
    await repo.updateSettings('g-4', { prefix: '!', limit: 5 });
    const after = await repo.updateSettings('g-4', { limit: 10 });
    expect(after.settings).toMatchObject({ prefix: '!', limit: 10 });
  });

  /**
   * A game alias is keyed by the game's name as Discord reported it, which can hold half of a
   * surrogate pair, and Postgres refuses that in jsonb (22P02), so the alias was never saved.
   */
  it('stores settings text holding half of a surrogate pair, with the half replaced', async () => {
    await repo.ensure('g-sur');
    await repo.updateSettings('g-sur', { aliases: { 'Game \uD83C': 'G' } });
    await repo.fillSettingsGaps('g-sur', { general: 'Voice \uDC00' });
    await repo.mergeSettings('g-sur', () => ({
      patch: { aliases: { 'Game \uD83C': 'G', 'Other \uD83D': 'O' } },
      result: null,
    }));
    expect((await repo.ensure('g-sur')).settings).toEqual({
      aliases: { 'Game \uFFFD': 'G', 'Other \uFFFD': 'O' },
      general: 'Voice \uFFFD',
    });
  });

  describe('mergeSettings key removal', () => {
    /**
     * Concat can add and overwrite and cannot DELETE, which matters because four
     * settings keys fall back to a default when absent
     * (`general`, `channel_name_template`, `channel_status_template`,
     * `problem_alerts`). Writing today's default in place of removing the key
     * would pin the guild to it, so `/import` restoring a snapshot has to be
     * able to put a key back to genuinely absent.
     */
    it('removes the named keys and leaves the rest alone', async () => {
      await repo.ensure('g-rm-1');
      await repo.updateSettings('g-rm-1', {
        general: 'Voice',
        channel_name_template: 'Room ##',
        enabled: true,
      });

      await repo.mergeSettings('g-rm-1', () => ({
        patch: { enabled: false },
        remove: ['general', 'channel_name_template'],
        result: null,
      }));

      const row = await repo.ensure('g-rm-1');
      expect(Object.keys(row.settings).sort()).toEqual(['enabled']);
      expect(row.settings.enabled).toBe(false);
    });

    it('is a no-op for a key that was not there', async () => {
      await repo.ensure('g-rm-2');
      await repo.updateSettings('g-rm-2', { enabled: true });

      await repo.mergeSettings('g-rm-2', () => ({
        patch: {},
        remove: ['general', 'problem_alerts'],
        result: null,
      }));

      expect((await repo.ensure('g-rm-2')).settings).toEqual({ enabled: true });
    });

    /** The existing shape has to keep working, since every other caller uses it. */
    it('still merges when nothing is removed', async () => {
      await repo.ensure('g-rm-3');
      await repo.mergeSettings('g-rm-3', () => ({ patch: { general: 'Voice' }, result: null }));
      await repo.mergeSettings('g-rm-3', () => ({ patch: { enabled: true }, result: null }));
      expect((await repo.ensure('g-rm-3')).settings).toEqual({ general: 'Voice', enabled: true });
    });

    /** Sees what is stored, so a caller can decide what to remove from it. */
    it('hands the decide callback the stored blob', async () => {
      await repo.ensure('g-rm-4');
      await repo.updateSettings('g-rm-4', { general: 'Voice', log_level: 3 });
      const seen = await repo.mergeSettings('g-rm-4', (existing) => ({
        patch: {},
        result: Object.keys(existing?.settings ?? {}).sort(),
      }));
      expect(seen).toEqual(['general', 'log_level']);
    });
  });

  describe('markAnnounced', () => {
    /**
     * The bug this pins: `jsonb_set` with `create_missing` does NOT create an
     * intermediate level, so stamping into a metadata with no `announcements`
     * object silently wrote nothing. A broadcast interrupted halfway would then
     * re-send to every guild it had already reached.
     */
    it('stamps a guild whose metadata has no announcements object yet', async () => {
      await repo.ensure('g-ann-1');
      await repo.markAnnounced('g-ann-1', 'rewrite_2026_08');
      const row = await repo.ensure('g-ann-1');
      const announcements = (row.metadata as Record<string, Record<string, string>>).announcements;
      expect(announcements?.rewrite_2026_08).toBeTruthy();
    });

    it('keeps sibling announcement keys', async () => {
      await repo.ensure('g-ann-2');
      await repo.markAnnounced('g-ann-2', 'first');
      await repo.markAnnounced('g-ann-2', 'second');
      const row = await repo.ensure('g-ann-2');
      const announcements = (row.metadata as Record<string, Record<string, string>>).announcements;
      expect(Object.keys(announcements).sort()).toEqual(['first', 'second']);
    });

    it('does not disturb metadata.billing, which another job round-trips', async () => {
      await repo.ensure('g-ann-3');
      await repo.recordMemberCountSample('g-ann-3', 42, { at: new Date('2026-08-19T00:00:00Z') });
      await repo.markAnnounced('g-ann-3', 'rewrite_2026_08');
      const row = await repo.ensure('g-ann-3');
      const meta = row.metadata as Record<string, Record<string, unknown>>;
      expect(meta.billing?.samples).toBeDefined();
      expect(meta.announcements?.rewrite_2026_08).toBeTruthy();
    });
  });
  /**
   * The outcome check behind the `billing.trials_past_due` alert. Asserted as
   * DELTAS rather than absolute counts: every test in this file shares one
   * database, and several leave a guild parked in some state on purpose.
   */
  describe('countTrialsPastDue', () => {
    const DAY_MS = 86_400_000;
    const before = new Date('2026-07-04T12:00:00.000Z');
    const lapsed = new Date('2026-07-01T12:00:00.000Z');

    async function overdue(): Promise<number> {
      const { count } = await repo.countTrialsPastDue({ before, minMemberCount: 100 });
      return count;
    }

    it('counts a billable guild whose trial ended and whose ladder never moved', async () => {
      const start = await overdue();
      await repo.ensure('past-due-1');
      await repo.recordMemberCountSample('past-due-1', 15_825, { at: lapsed });
      await repo.transitionAuth({
        guildId: 'past-due-1',
        toStatus: 'trial',
        expiresAt: lapsed,
      });
      expect(await overdue()).toBe(start + 1);
      const { examples } = await repo.countTrialsPastDue({ before, minMemberCount: 100 });
      expect(examples).toContain('past-due-1');

      // Moving it is what clears the alarm, not time passing.
      await repo.transitionAuth({ guildId: 'past-due-1', toStatus: 'grace' });
      expect(await overdue()).toBe(start);
    });

    it('ignores a dormant small guild, whose trial date means nothing', async () => {
      const start = await overdue();
      await repo.ensure('past-due-free');
      await repo.recordMemberCountSample('past-due-free', 40, { at: lapsed });
      await repo.transitionAuth({
        guildId: 'past-due-free',
        toStatus: 'trial',
        expiresAt: lapsed,
      });
      // Asserted, because a guild excluded by a NULL count would pass this
      // test while proving nothing about the threshold.
      expect((await repo.getOrThrow('past-due-free')).memberCount).toBe(40);
      expect(await overdue()).toBe(start);
    });

    /**
     * The one that keeps the alarm believable. A small guild's trial expires
     * quietly years before it ever becomes billable, so the hour it crosses
     * 100 members it looks exactly like a guild the ladder abandoned — until
     * the very next walk moves it, seconds later.
     */
    it('ignores a guild that only just became billable, however old its window', async () => {
      const start = await overdue();
      const laterWindow = new Date(before.getTime() + DAY_MS);
      const startLater = (
        await repo.countTrialsPastDue({ before: laterWindow, minMemberCount: 100 })
      ).count;
      await repo.ensure('past-due-grown');
      await repo.transitionAuth({
        guildId: 'past-due-grown',
        toStatus: 'trial',
        expiresAt: new Date('2025-01-01T00:00:00.000Z'), // dormant for a year
      });
      // Just under the ceiling. A bigger jump to cross it would be held back
      // by the anomaly clamps instead, which is a different story entirely.
      await repo.recordMemberCountSample('past-due-grown', 95, { at: lapsed });
      expect(await overdue()).toBe(start);

      // Crosses an hour before the check runs: billable, ancient window, and
      // not stuck at all — the ladder moves it on the very next walk.
      await repo.recordMemberCountSample('past-due-grown', 101, {
        at: new Date(before.getTime() + 6 * 3_600_000),
      });
      expect((await repo.getOrThrow('past-due-grown')).memberCount).toBe(101);
      expect(await overdue()).toBe(start);

      // A day on, nobody has moved it, and the same guild now counts.
      const { count } = await repo.countTrialsPastDue({
        before: laterWindow,
        minMemberCount: 100,
      });
      expect(count).toBe(startLater + 1);
    });

    /**
     * The examples are what an operator actually acts on, so the cap and the
     * order are behaviour, not decoration.
     */
    it('names the five longest-overdue guilds, oldest first', async () => {
      // Expiries well before anything else this file parks, so these six own
      // every slot and the assertion is about the query rather than the order
      // the tests happened to run in.
      const ancient = new Date('2020-01-01T00:00:00.000Z');
      for (let i = 0; i < 6; i += 1) {
        const guildId = `past-due-many-${i}`;
        await repo.ensure(guildId);
        await repo.recordMemberCountSample(guildId, 5_000, { at: lapsed });
        await repo.transitionAuth({
          guildId,
          toStatus: 'trial',
          // Descending age, so the loop order is the opposite of the expected
          // order and a query that simply kept insertion order would fail.
          expiresAt: new Date(ancient.getTime() - (6 - i) * DAY_MS),
        });
      }
      const { examples } = await repo.countTrialsPastDue({ before, minMemberCount: 100 });
      expect(examples).toHaveLength(5);
      expect(examples[0]).toBe('past-due-many-0');
      expect(examples).not.toContain('past-due-many-5');
    });

    it('ignores a guild whose ladder belongs to a pool', async () => {
      const start = await overdue();
      await repo.ensure('past-due-pooled');
      await repo.recordMemberCountSample('past-due-pooled', 15_825, { at: lapsed });
      await repo.transitionAuth({
        guildId: 'past-due-pooled',
        toStatus: 'trial',
        expiresAt: lapsed,
      });
      expect(await overdue()).toBe(start + 1);
      await env.handle.pool.query('UPDATE guilds SET pool_id = $1 WHERE guild_id = $2', [
        'pool-past-due',
        'past-due-pooled',
      ]);
      expect(await overdue()).toBe(start);
    });

    it('ignores a guild still inside its trial', async () => {
      const start = await overdue();
      await repo.ensure('past-due-current');
      await repo.recordMemberCountSample('past-due-current', 15_825, { at: lapsed });
      await repo.transitionAuth({
        guildId: 'past-due-current',
        toStatus: 'trial',
        expiresAt: new Date('2027-07-04T12:00:00.000Z'),
      });
      expect(await overdue()).toBe(start);
    });
  });

  describe('guild locale telemetry', () => {
    const PAST = new Date('2025-01-01T00:00:00.000Z');

    it('recordIdentity stores preferredLocale, skips no-op writes, trims/caps, and updates changes', async () => {
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: ' de ',
      });
      const first = await repo.getOrThrow('g-loc-1');
      expect(first.preferredLocale).toBe('de');

      // Backdate updated_at so a spurious UPDATE would visibly move it.
      await env.handle.pool.query('UPDATE guilds SET updated_at = $1 WHERE guild_id = $2', [
        PAST,
        'g-loc-1',
      ]);

      // Identical values are a no-op (updatedAt must stay at PAST).
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: 'de',
      });
      const unchanged = await repo.getOrThrow('g-loc-1');
      expect(unchanged.updatedAt.getTime()).toBe(PAST.getTime());

      // Changing only preferredLocale writes the new value (capped at 32 chars).
      const longLocale = 'x'.repeat(40);
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: longLocale,
      });
      const capped = await repo.getOrThrow('g-loc-1');
      expect(capped.preferredLocale).toBe('x'.repeat(32));
      expect(capped.updatedAt.getTime()).toBeGreaterThan(PAST.getTime());

      // Blank string normalizes to null.
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: '   ',
      });
      expect((await repo.getOrThrow('g-loc-1')).preferredLocale).toBeNull();

      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: 'ja',
      });

      // Omitting preferredLocale leaves the existing value untouched.
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha Renamed',
        iconHash: null,
        ownerId: '100',
      });
      const renamed = await repo.getOrThrow('g-loc-1');
      expect(renamed.name).toBe('Alpha Renamed');
      expect(renamed.preferredLocale).toBe('ja');
    });

    it('recordFirstCommandLocale creates a row if absent and is strictly write-once', async () => {
      await repo.recordFirstCommandLocale('g-loc-new', 'pt-BR');
      const created = await repo.getOrThrow('g-loc-new');
      expect(created.firstCommandLocale).toBe('pt-BR');

      await env.handle.pool.query('UPDATE guilds SET updated_at = $1 WHERE guild_id = $2', [
        PAST,
        'g-loc-new',
      ]);

      // A second call with a different locale must NOT overwrite it or touch updatedAt.
      await repo.recordFirstCommandLocale('g-loc-new', 'en-US');
      const after = await repo.getOrThrow('g-loc-new');
      expect(after.firstCommandLocale).toBe('pt-BR');
      expect(after.updatedAt.getTime()).toBe(PAST.getTime());
    });

    it('recordFirstCommandLocale stamps an existing row once, trims/caps, and ignores blanks', async () => {
      await repo.ensure('g-loc-existing');
      await repo.recordFirstCommandLocale('g-loc-existing', '   ');
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBeNull();

      await repo.recordFirstCommandLocale('g-loc-existing', ` ${'y'.repeat(40)} `);
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBe('y'.repeat(32));

      await repo.recordFirstCommandLocale('g-loc-existing', 'de');
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBe('y'.repeat(32));
    });

    it('recordFirstCommandLocale settles cleanly under concurrent first commands', async () => {
      await repo.ensure('g-loc-race');
      const candidates = ['de', 'fr', 'ja', 'ko', 'pl'];
      await Promise.all(
        candidates.map((locale) => repo.recordFirstCommandLocale('g-loc-race', locale)),
      );
      const winner = (await repo.getOrThrow('g-loc-race')).firstCommandLocale;
      expect(candidates).toContain(winner);

      // Once settled, later writes still cannot replace the winner.
      await repo.recordFirstCommandLocale('g-loc-race', 'en-US');
      expect((await repo.getOrThrow('g-loc-race')).firstCommandLocale).toBe(winner);
    });
  });
});
