import { describe, expect, it, vi } from 'vitest';
import type { Client, Guild } from 'discord.js';
import type { GuildRepository, Logger } from '@avc/core';
import {
  backfillGuildIdentities,
  preferredLocaleHistogram,
  registerGuildIdentity,
} from './guildIdentity.js';

function fakeLogger(): Logger {
  const noop = (): void => undefined;
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    child: () => fakeLogger(),
  } as unknown as Logger;
}

/** A minimal event-emitter stand-in for the discord.js client. */
function fakeClient(guilds: Guild[] = []) {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  return {
    on(event: string, fn: (...args: unknown[]) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((f) => f !== fn),
      );
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of handlers.get(event) ?? []) fn(...args);
    },
    guilds: { cache: { values: () => guilds.values() } },
    listenerCount: (event: string) => (handlers.get(event) ?? []).length,
  };
}

function guild(
  id: string,
  name: string,
  icon: string | null,
  ownerId: string,
  preferredLocale?: string,
  available = true,
): Guild {
  return { id, name, icon, ownerId, preferredLocale, available } as unknown as Guild;
}

describe('registerGuildIdentity', () => {
  it('records identity on guildCreate', async () => {
    const recordIdentity = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient();
    registerGuildIdentity({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    client.emit('guildCreate', guild('1', 'Test Server', 'abc123', '99', 'de'));
    await vi.waitFor(() => expect(recordIdentity).toHaveBeenCalledTimes(1));
    expect(recordIdentity).toHaveBeenCalledWith('1', {
      name: 'Test Server',
      iconHash: 'abc123',
      ownerId: '99',
      preferredLocale: 'de',
    });
  });

  it('records the AFTER guild on guildUpdate, not the stale one', async () => {
    const recordIdentity = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient();
    registerGuildIdentity({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    client.emit(
      'guildUpdate',
      guild('1', 'Old Name', null, '99', 'en-US'),
      guild('1', 'New Name', 'icon', '99', 'fr'),
    );
    await vi.waitFor(() => expect(recordIdentity).toHaveBeenCalledTimes(1));
    expect(recordIdentity).toHaveBeenCalledWith('1', {
      name: 'New Name',
      iconHash: 'icon',
      ownerId: '99',
      preferredLocale: 'fr',
    });
  });

  /**
   * The whole point of the per-guild boundary: a guild whose name we cannot
   * write must still get its voice channels. A rejected write here has to stay
   * swallowed, never escalate into an unhandled rejection.
   */
  it('swallows a repository failure', async () => {
    const recordIdentity = vi.fn().mockRejectedValue(new Error('db down'));
    const client = fakeClient();
    registerGuildIdentity({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    expect(() => client.emit('guildCreate', guild('1', 'Test', null, '9'))).not.toThrow();
    await vi.waitFor(() => expect(recordIdentity).toHaveBeenCalled());
  });

  it('skips unavailable guilds so an outage cannot wipe preferredLocale to null', () => {
    const recordIdentity = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient();
    registerGuildIdentity({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    client.emit('guildCreate', guild('1', 'Outage Guild', null, '9', undefined, false));
    client.emit(
      'guildUpdate',
      guild('1', 'Outage Guild', null, '9', 'de', true),
      guild('1', 'Outage Guild', null, '9', undefined, false),
    );
    expect(recordIdentity).not.toHaveBeenCalled();
  });

  it('detaches both listeners on dispose', () => {
    const client = fakeClient();
    const dispose = registerGuildIdentity({
      client: client as unknown as Client,
      guilds: { recordIdentity: vi.fn() } as unknown as GuildRepository,
      logger: fakeLogger(),
    });
    expect(client.listenerCount('guildCreate')).toBe(1);
    expect(client.listenerCount('guildUpdate')).toBe(1);
    dispose();
    expect(client.listenerCount('guildCreate')).toBe(0);
    expect(client.listenerCount('guildUpdate')).toBe(0);
  });
});

describe('backfillGuildIdentities', () => {
  it('records every cached guild', async () => {
    const recordIdentity = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient([guild('1', 'A', null, '9'), guild('2', 'B', 'ic', '8', 'ja')]);

    const recorded = await backfillGuildIdentities({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    expect(recorded).toBe(2);
    expect(recordIdentity).toHaveBeenCalledWith('1', {
      name: 'A',
      iconHash: null,
      ownerId: '9',
      preferredLocale: null,
    });
    expect(recordIdentity).toHaveBeenCalledWith('2', {
      name: 'B',
      iconHash: 'ic',
      ownerId: '8',
      preferredLocale: 'ja',
    });
  });

  /** One bad guild must not abort the backfill for every guild after it. */
  it('continues past a failing guild', async () => {
    const recordIdentity = vi
      .fn()
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValue(undefined);
    const client = fakeClient([guild('1', 'A', null, '9'), guild('2', 'B', null, '8')]);

    const recorded = await backfillGuildIdentities({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    expect(recorded).toBe(1);
    expect(recordIdentity).toHaveBeenCalledTimes(2);
  });

  it('skips unavailable guilds during backfill', async () => {
    const recordIdentity = vi.fn().mockResolvedValue(undefined);
    const client = fakeClient([
      guild('1', 'Down', null, '9', undefined, false),
      guild('2', 'Up', null, '8', 'fr', true),
    ]);

    const recorded = await backfillGuildIdentities({
      client: client as unknown as Client,
      guilds: { recordIdentity } as unknown as GuildRepository,
      logger: fakeLogger(),
    });

    expect(recorded).toBe(1);
    expect(recordIdentity).toHaveBeenCalledTimes(1);
    expect(recordIdentity).toHaveBeenCalledWith('2', {
      name: 'Up',
      iconHash: null,
      ownerId: '8',
      preferredLocale: 'fr',
    });
  });
});

describe('preferredLocaleHistogram', () => {
  it('tallies locales sorted by descending count with alphabetical tie-break', () => {
    const result = preferredLocaleHistogram([
      { preferredLocale: 'en-US' },
      { preferredLocale: 'de' },
      { preferredLocale: 'en-US' },
      { preferredLocale: 'fr' },
      { preferredLocale: 'de' },
      { preferredLocale: 'en-US' },
      { preferredLocale: 'ja' },
      { preferredLocale: '' },
      { preferredLocale: null },
    ]);
    expect(Object.entries(result)).toEqual([
      ['en-US', 3],
      ['de', 2],
      ['unknown', 2],
      ['fr', 1],
      ['ja', 1],
    ]);
  });

  it('returns an empty object for no guilds', () => {
    expect(preferredLocaleHistogram([])).toEqual({});
  });
});
