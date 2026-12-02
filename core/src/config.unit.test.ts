import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const baseEnv = {
  DISCORD_TOKEN: 'token',
  CLIENT_ID: 'client',
  DATABASE_URL: 'postgres://localhost/avc',
};

describe('loadConfig', () => {
  it('loads valid config with defaults', () => {
    const config = loadConfig(baseEnv);
    expect(config.discordToken).toBe('token');
    // Self-host is the default; the hosted service opts out explicitly.
    expect(config.selfHosted).toBe(true);
    expect(config.totalShards).toBe(1);
    expect(config.httpPort).toBe(8080);
    expect(config.logLevel).toBe('info');
  });

  it('parses booleanish SELF_HOSTED values', () => {
    // Hosted (SELF_HOSTED=false) additionally requires a diagnostics token
    // and an explicit fleet.
    const hosted = {
      ...baseEnv,
      DIAGNOSTICS_TOKEN: 'x'.repeat(32),
      FLEET: 'prod',
      ADMIN_CHANNEL_ID: '601348321566654475',
    };
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).selfHosted).toBe(true);
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: '1' }).selfHosted).toBe(true);
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'yes' }).selfHosted).toBe(true);
    expect(loadConfig({ ...hosted, SELF_HOSTED: 'false' }).selfHosted).toBe(false);
    expect(loadConfig({ ...hosted, SELF_HOSTED: 'off' }).selfHosted).toBe(false);
  });

  /**
   * `/diagnostics` shipped unauthenticated and publicly reachable on the beta
   * fleet. Fail fast rather than fail open: a hosted instance must not be able
   * to boot without a token, and self-host must stay zero-config.
   */
  describe('diagnostics token', () => {
    it('is required when SELF_HOSTED=false', () => {
      expect(() => loadConfig({ ...baseEnv, SELF_HOSTED: 'false' })).toThrow(/DIAGNOSTICS_TOKEN/);
    });

    it('is optional on a self-host', () => {
      expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).diagnosticsToken).toBeUndefined();
    });

    it('rejects a token short enough to guess', () => {
      expect(() =>
        loadConfig({ ...baseEnv, SELF_HOSTED: 'false', FLEET: 'prod', DIAGNOSTICS_TOKEN: 'short' }),
      ).toThrow();
    });

    it('accepts a long token on either deployment', () => {
      const token = 'y'.repeat(40);
      expect(
        loadConfig({
          ...baseEnv,
          SELF_HOSTED: 'false',
          FLEET: 'prod',
          ADMIN_CHANNEL_ID: '1',
          DIAGNOSTICS_TOKEN: token,
        }).diagnosticsToken,
      ).toBe(token);
      expect(
        loadConfig({ ...baseEnv, SELF_HOSTED: 'true', DIAGNOSTICS_TOKEN: token }).diagnosticsToken,
      ).toBe(token);
    });
  });

  // One OpenAI-compatible endpoint, three knobs, no per-provider adapters:
  // pointing at OpenRouter, Groq, or a local Ollama is a config change only.
  it('defaults the AI knobs and enables the assistant only when a key is set', () => {
    const off = loadConfig(baseEnv);
    expect(off.aiApiKey).toBeUndefined();
    expect(off.aiBaseUrl).toBe('https://api.openai.com/v1');
    expect(off.aiModel).toBe('gpt-5.4-mini');
    expect(off.aiTimeoutMs).toBe(30_000);

    const local = loadConfig({
      ...baseEnv,
      AVC_AI_API_KEY: 'sk-x',
      AVC_AI_BASE_URL: 'http://localhost:11434/v1',
      AVC_AI_MODEL: 'llama3.2',
      AVC_AI_PRICE_INPUT_PER_MTOK: '0',
      AVC_AI_PRICE_OUTPUT_PER_MTOK: '0',
    });
    expect(local.aiApiKey).toBe('sk-x');
    expect(local.aiBaseUrl).toBe('http://localhost:11434/v1');
    expect(local.aiModel).toBe('llama3.2');
    expect(local.aiPriceInputPerMTok).toBe(0);
  });

  it('coerces numeric env vars', () => {
    const config = loadConfig({ ...baseEnv, TOTAL_SHARDS: '4', HTTP_PORT: '9000' });
    expect(config.totalShards).toBe(4);
    expect(config.httpPort).toBe(9000);
  });

  it('resolves instanceId: explicit > FLY_MACHINE_ID > "local"', () => {
    expect(loadConfig(baseEnv).instanceId).toBe('local');
    expect(loadConfig({ ...baseEnv, FLY_MACHINE_ID: 'mach-1' }).instanceId).toBe('mach-1');
    // An explicit INSTANCE_ID always wins over the Fly fallback.
    expect(
      loadConfig({ ...baseEnv, INSTANCE_ID: 'selfhost', FLY_MACHINE_ID: 'mach-1' }).instanceId,
    ).toBe('selfhost');
  });

  it('throws ConfigError listing all missing required fields', () => {
    try {
      loadConfig({});
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.map((i) => i.path.join('.'));
      expect(issues).toContain('discordToken');
      expect(issues).toContain('clientId');
      expect(issues).toContain('databaseUrl');
    }
  });

  it('rejects invalid log level', () => {
    expect(() => loadConfig({ ...baseEnv, LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
  });

  it('rejects non-positive shard counts', () => {
    expect(() => loadConfig({ ...baseEnv, TOTAL_SHARDS: '0' })).toThrow(ConfigError);
  });
});

/**
 * Same fail-fast reasoning as the diagnostics token, different blast radius: a
 * hosted instance that silently defaulted to `prod` would let the beta bot claim
 * production's shard leases and read production's runtime flags. Wrong rows,
 * written plausibly, which is far harder to notice than a refused boot.
 */
describe('fleet', () => {
  const hostedBase = {
    DISCORD_TOKEN: 'token',
    CLIENT_ID: 'client',
    DATABASE_URL: 'postgres://localhost/avc',
    SELF_HOSTED: 'false',
    DIAGNOSTICS_TOKEN: 'z'.repeat(32),
    ADMIN_CHANNEL_ID: '601348321566654475',
  };

  it('is required when SELF_HOSTED=false', () => {
    expect(() => loadConfig(hostedBase)).toThrow(/FLEET is required/);
  });

  it('accepts each known fleet when hosted', () => {
    expect(loadConfig({ ...hostedBase, FLEET: 'prod' }).fleet).toBe('prod');
    expect(loadConfig({ ...hostedBase, FLEET: 'beta' }).fleet).toBe('beta');
  });

  /**
   * The beta fleet ran for weeks with this unset, so every operational alert
   * was silently discarded by NullErrorReporter with nothing saying so. A
   * hosted fleet must not be able to boot that way.
   */
  it('refuses to boot hosted without an admin channel', () => {
    const { ADMIN_CHANNEL_ID: _omitted, ...noChannel } = hostedBase;
    expect(() => loadConfig({ ...noChannel, FLEET: 'prod' })).toThrow(/ADMIN_CHANNEL_ID/);
  });

  it('still lets a self-hoster run without one', () => {
    expect(loadConfig({ ...baseEnv, SELF_HOSTED: 'true' }).adminChannelId).toBeUndefined();
  });

  it('rejects an unknown fleet', () => {
    expect(() => loadConfig({ ...hostedBase, FLEET: 'staging' })).toThrow(ConfigError);
  });

  /** Self-host is the only fleet in its own database, so it never configures one. */
  it('defaults to prod on a self-host, with no configuration', () => {
    expect(loadConfig({ ...hostedBase, SELF_HOSTED: 'true', FLEET: undefined }).fleet).toBe('prod');
  });
});

/**
 * The regression that shipped: `docker compose up`, the one self-hosting command
 * the README and the website both advertise, could not boot.
 *
 * Compose forwards the optional vars as `${AVC_AI_BASE_URL:-}`, which sets them
 * to the empty string rather than leaving them unset. zod applies `.default()`
 * and `.optional()` only to `undefined`, so all three reached `.min(1)` and the
 * process failed fast on keys the user had been told to leave alone.
 */
describe('empty env vars are treated as absent', () => {
  /** Exactly what compose injects for a .env holding only the two required keys. */
  const composeEnv: NodeJS.ProcessEnv = {
    DISCORD_TOKEN: 'token',
    CLIENT_ID: 'client',
    DATABASE_URL: 'postgres://postgres:postgres@postgres:5432/avc',
    DEV_GUILD_ID: '',
    AVC_AI_BASE_URL: '',
    AVC_AI_API_KEY: '',
    AVC_AI_MODEL: '',
    TOTAL_SHARDS: '1',
    INSTANCE_ID: 'selfhost',
    HTTP_PORT: '8080',
    LOG_LEVEL: 'info',
    NODE_ENV: 'production',
  };

  it('boots the documented self-host command', () => {
    expect(() => loadConfig(composeEnv)).not.toThrow();
  });

  it('falls back to the declared defaults rather than the empty string', () => {
    const config = loadConfig(composeEnv);
    expect(config.aiBaseUrl).toBe('https://api.openai.com/v1');
    expect(config.aiModel).toBe('gpt-5.4-mini');
  });

  /** An empty key must not switch a feature on: no key means no assistant. */
  it('leaves an optional key undefined, not empty', () => {
    const config = loadConfig(composeEnv);
    expect(config.aiApiKey).toBeUndefined();
    expect(config.devGuildId).toBeUndefined();
  });

  /** Whitespace is the same mistake wearing a hat. */
  it('treats whitespace as absent too', () => {
    expect(loadConfig({ ...composeEnv, AVC_AI_API_KEY: '   ' }).aiApiKey).toBeUndefined();
  });

  /** A required key set to empty still fails, just with the clearer message. */
  it('still rejects a required key that is blank', () => {
    expect(() => loadConfig({ ...composeEnv, DISCORD_TOKEN: '' })).toThrow(
      /DISCORD_TOKEN is required/,
    );
  });
});

describe('supporter roles', () => {
  const GUILD = '601015720200896512';
  const ROLE = '1542450265217695834';

  /** The whole feature is off unless somebody asks for it. Self-host never does. */
  it('is undefined when nothing is set', () => {
    expect(loadConfig(baseEnv).supporterRoles).toBeUndefined();
  });

  it('parses a configured group', () => {
    const config = loadConfig({ ...baseEnv, SUPPORT_GUILD_ID: GUILD, SUPPORT_ROLE_M: ROLE });
    expect(config.supporterRoles?.guildId).toBe(GUILD);
    expect(config.supporterRoles?.byTier.m).toBe(ROLE);
    expect(config.supporterRoles?.byTier.epicegendary).toBeUndefined();
    expect(config.supporterRoles?.writeSpacingMs).toBe(250);
    expect(config.supporterRoles?.reconcileIntervalHours).toBe(24);
  });

  /**
   * All-or-nothing by shape, like the backup group. A half-set group badging
   * nobody looks exactly like a quiet week, so it has to fail the boot instead.
   */
  it('rejects roles with no guild', () => {
    expect(() => loadConfig({ ...baseEnv, SUPPORT_ROLE_M: ROLE })).toThrow(ConfigError);
  });

  it('rejects a guild with no roles', () => {
    expect(() => loadConfig({ ...baseEnv, SUPPORT_GUILD_ID: GUILD })).toThrow(
      /SUPPORT_ROLE_<TIER>/,
    );
  });

  /**
   * A typo'd id is a 404 from Discord on every write, per member, forever. That
   * is a worse way to find out than a boot failure naming the variable.
   */
  it('rejects an id that is not a snowflake', () => {
    expect(() =>
      loadConfig({ ...baseEnv, SUPPORT_GUILD_ID: GUILD, SUPPORT_ROLE_M: 'not-a-snowflake' }),
    ).toThrow(/snowflake/);
  });
});

describe('fence', () => {
  const FENCE: NodeJS.ProcessEnv = {
    FENCE_S3_ENDPOINT: 'https://s3.example.com',
    FENCE_S3_REGION: 'us-west-002',
    FENCE_S3_BUCKET: 'fence-bucket',
    FENCE_S3_ACCESS_KEY_ID: 'key-id',
    FENCE_S3_SECRET_ACCESS_KEY: 'secret',
    FENCE_OBJECT_KEY: 'active.json',
    FENCE_NODE: 'node-a',
  };

  /** Off unless somebody asks for it, so a self-hoster's `docker compose up` is unchanged. */
  it('is undefined when nothing is set', () => {
    expect(loadConfig(baseEnv).fence).toBeUndefined();
  });

  it('stays off for the documented self-host env, blanks included', () => {
    const blanks = Object.fromEntries(Object.keys(FENCE).map((k) => [k, '']));
    expect(loadConfig({ ...baseEnv, ...blanks, FENCE_ASSUME_ACTIVE: '' }).fence).toBeUndefined();
  });

  it('parses a configured group with its defaults', () => {
    const fence = loadConfig({ ...baseEnv, ...FENCE }).fence;
    expect(fence).toEqual({
      endpoint: 'https://s3.example.com',
      region: 'us-west-002',
      bucket: 'fence-bucket',
      accessKeyId: 'key-id',
      secretAccessKey: 'secret',
      objectKey: 'active.json',
      node: 'node-a',
      intervalMs: 15_000,
      assumeActive: false,
    });
  });

  it('reads the interval and the override', () => {
    const fence = loadConfig({
      ...baseEnv,
      ...FENCE,
      FENCE_INTERVAL_MS: '30000',
      FENCE_ASSUME_ACTIVE: '1',
    }).fence;
    expect(fence?.intervalMs).toBe(30_000);
    expect(fence?.assumeActive).toBe(true);
  });

  /**
   * All-or-nothing by shape, like the backup group. A half-set fence that
   * silently switched itself off would leave a box able to serve without ever
   * checking which box is primary.
   */
  it.each(Object.keys(FENCE))('rejects a group missing %s', (missing) => {
    const env = { ...baseEnv, ...FENCE };
    delete env[missing];
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });

  /** An override with nothing to override is a misconfiguration, not a no-op. */
  it('rejects the override on its own', () => {
    expect(() => loadConfig({ ...baseEnv, FENCE_ASSUME_ACTIVE: '1' })).toThrow(ConfigError);
  });

  it('rejects an interval under a second', () => {
    expect(() => loadConfig({ ...baseEnv, ...FENCE, FENCE_INTERVAL_MS: '500' })).toThrow(
      ConfigError,
    );
  });
});
