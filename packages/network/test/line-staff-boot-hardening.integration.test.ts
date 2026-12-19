import { afterAll, describe, expect, test } from "vitest";
import { RealClock } from "@thenetwork/core";
import { loadConfig } from "../../../deploy/backend/backend.ts";
import { BlooioAdapter as ProviderAdapter } from "../../blooio/src/adapters/blooio-adapter.ts";
import { BlooioClient } from "../../blooio/src/blooio/client.ts";
import { resolveSenderLine } from "../../blooio/src/line.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { migrate } from "../../db/migrate.ts";
import { dropDb, emptyDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { CloudChannelAdapter } from "../service/cloud-channel.ts";
import { configuredChannel, lineAndStaffFacts } from "../service/line-staff-boot.ts";
import { NetworkService } from "../service/service.ts";

const SECRET = "s".repeat(40);
const ADMIN_TOKEN = "a".repeat(40);
const TURN_SECRET = "t".repeat(40);

const DEPLOYED: Record<string, string> = {
  PLATFORM_ENV: "staging",
  DATABASE_URL: "postgres://svc@db.invalid/x",
  MIGRATION_DATABASE_URL: "postgres://owner@db.invalid/x",
  PLATFORM_HASH_KEY: "h".repeat(40),
  LEAK_LABEL_KEY: "l".repeat(40),
  PLATFORM_PROXY_SECRET: SECRET,
  TURNSTILE_SECRET_KEY: "fake",
  TURNSTILE_SITE_KEY: "fake-site",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "ACfake",
  TWILIO_AUTH_TOKEN: "fake",
  TWILIO_VERIFY_SERVICE_SID: "VAfake",
  SERVICE_TURN_SECRET: TURN_SECRET,
  NETWORK_SERVICE_TOKENS: `admin@*:${ADMIN_TOKEN}`,
  NETWORK_PUBLIC_EVENTS_DATABASE_URL: "postgres://events@db.invalid/x",
  PLATFORM_SESSION_SECRET: "e".repeat(40),
  PHOTO_STORAGE: "r2",
  CLOUDFLARE_AI_TOKEN: "synthetic-ai-token",
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  SURPLUS_API_KEY: "synthetic-surplus-key",
  R2_ENDPOINT: "https://r2.example.test",
  R2_BUCKET: "synthetic-bucket",
  R2_ACCESS_KEY_ID: "synthetic-access-key",
  R2_SECRET_ACCESS_KEY: "synthetic-secret-key",
};

const urls: string[] = [];
const openServices: NetworkService[] = [];

async function bootBackendAgainstPg(env: Record<string, string | undefined>, argv: string[] = []) {
  const c = loadConfig(env, argv);
  if (c.migrateOnBoot) {
    await migrate(c.migrationUrl, { lockTimeout: "60s", log: () => {} });
  }
  if (c.deployed && env.PLATFORM_DB_ENVIRONMENT_INIT === "1") {
    const sql = new SQL({ url: c.migrationUrl, max: 1 });
    try {
      await sql`update platform.settings set value = ${c.env} where key = 'environment' and value = 'dev'`;
    } finally {
      await sql.close();
    }
  }
  const clock = new RealClock();
  const svc = await NetworkService.fromDatabase({
    url: c.databaseUrl,
    clock,
    instance: "line-staff-boot-pg",
    tokens: env.NETWORK_SERVICE_TOKENS,
    consoleToken: env.NETWORK_SERVICE_CONSOLE_TOKEN,
    env,
    log: () => {},
    adapter:
      c.channel === "eliza_cloud"
        ? (_net, rt) =>
            new CloudChannelAdapter({
              clock,
              from: resolveSenderLine(env),
              app: rt.app.id,
              city: rt.city,
              env,
              origin: env.NETWORK_CLOUD_DELIVERY_ORIGIN!,
              secret: env.SERVICE_TURN_SECRET!,
            })
        : c.channel === "blooio"
          ? (_net, rt) => {
              const from = resolveSenderLine(env);
              return new BlooioAdapter({
                provider: new ProviderAdapter(new BlooioClient({ apiKey: env.BLOOIO_API_KEY!, env }), from),
                clock,
                from,
                app: rt.app.id,
                city: rt.city,
              });
            }
          : undefined,
  });
  openServices.push(svc);
  await svc.start();
  return { config: c, svc };
}

describe.skipIf(!pgAvailable)("line and staff boot hardening against PostgreSQL 16", () => {
  afterAll(async () => {
    for (const s of openServices) await s.close().catch(() => {});
    for (const u of urls) await dropDb(u);
  });

  test("backend boot against PostgreSQL 16 refuses a real Blooio channel with whitespace-only BLOOIO_API_KEY or BLOOIO_FROM", async () => {
    const url = await migratedDb("line_staff_boot_blooio");
    urls.push(url);

    await expect(
      bootBackendAgainstPg({
        PLATFORM_ENV: "dev",
        DATABASE_URL: url,
        MIGRATE_ON_BOOT: "0",
        NETWORK_CHANNEL: "blooio",
        BLOOIO_API_KEY: "   ",
        BLOOIO_FROM: "+12125550100",
      }),
    ).rejects.toThrow(/NETWORK_CHANNEL=blooio needs BLOOIO_API_KEY and BLOOIO_FROM/);

    await expect(
      bootBackendAgainstPg({
        PLATFORM_ENV: "dev",
        DATABASE_URL: url,
        MIGRATE_ON_BOOT: "0",
        NETWORK_CHANNEL: "blooio",
        BLOOIO_API_KEY: "synthetic-key",
        BLOOIO_FROM: "   ",
      }),
    ).rejects.toThrow(/NETWORK_CHANNEL=blooio needs BLOOIO_API_KEY and BLOOIO_FROM/);
  }, 60_000);

  test("backend boot rejects malformed sender lines and invalid Cloud delivery origins before migrating an empty PostgreSQL 16 database", async () => {
    const url = await emptyDb("line_staff_boot_premigrate");
    urls.push(url);

    await expect(
      bootBackendAgainstPg({
        PLATFORM_ENV: "dev",
        DATABASE_URL: url,
        MIGRATE_ON_BOOT: "1",
        NETWORK_CHANNEL: "eliza_cloud",
        BLOOIO_FROM: "+12125550100",
        SERVICE_TURN_SECRET: TURN_SECRET,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "http://cloud.example.test",
      }),
    ).rejects.toThrow(/NETWORK_CLOUD_DELIVERY_ORIGIN/);

    await expect(
      bootBackendAgainstPg({
        PLATFORM_ENV: "dev",
        DATABASE_URL: url,
        MIGRATE_ON_BOOT: "1",
        NETWORK_CHANNEL: "blooio",
        BLOOIO_API_KEY: "synthetic-key",
        BLOOIO_FROM: "not-a-phone",
      }),
    ).rejects.toThrow(/BLOOIO_FROM is not a valid E\.164 phone number/);

    const sql = new SQL({ url, max: 1 });
    try {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n
        from information_schema.tables
        where table_schema in ('platform', 'network')
      `;
      expect(row?.n).toBe(0);
    } finally {
      await sql.close();
    }
  }, 60_000);

  test("backend boot refuses a deployed whitespace-padded SERVICE_TURN_SECRET that authenticates on NetworkService staff routes before mutating platform.settings", async () => {
    const paddedTurnSecret = `  ${ADMIN_TOKEN}  `;
    const url = await migratedDb("line_staff_boot_staff_reuse");
    urls.push(url);

    const probe = new NetworkService({
      url,
      clock: new RealClock(),
      instance: "staff-bearer-probe",
      photoStorage: null,
      notify: false,
      tokens: `admin@*:${ADMIN_TOKEN}`,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
      network: { seed: 1 },
      log: () => {},
    });
    openServices.push(probe);
    await probe.start();
    const staffHealth = await probe.fetch(
      new Request("http://staff.local/apps/ntwrk/health", {
        headers: { authorization: `Bearer ${paddedTurnSecret}` },
      }),
    );
    expect(staffHealth.status).toBe(200);
    await probe.close();

    await expect(
      bootBackendAgainstPg({
        ...DEPLOYED,
        DATABASE_URL: url,
        MIGRATION_DATABASE_URL: `${url}?application_name=boot_migration`,
        MIGRATE_ON_BOOT: "0",
        PLATFORM_DB_ENVIRONMENT_INIT: "1",
        SERVICE_TURN_SECRET: paddedTurnSecret,
      }),
    ).rejects.toThrow(/a SERVICE_TURN_SECRET that is not also a NETWORK_SERVICE_TOKENS token/);

    const sql = new SQL({ url, max: 1 });
    try {
      const [setting] = await sql<{ value: string }[]>`
        select value from platform.settings where key = 'environment'
      `;
      expect(setting?.value).toBe("dev");
    } finally {
      await sql.close();
    }
  }, 60_000);
});

describe("lineAndStaffFacts and configuredChannel credential validation", () => {
  test("configuredChannel and loadConfig validate sender line normalization, alias conflicts, and non-blank Blooio keys", () => {
    const baseBlooio = {
      ...DEPLOYED,
      NETWORK_CHANNEL: "blooio",
      BLOOIO_API_KEY: "synthetic-key",
      BLOOIO_FROM: "+12125550100",
    };

    expect(() => configuredChannel({ ...baseBlooio, BLOOIO_API_KEY: "   " }, [])).toThrow(/BLOOIO_API_KEY/);
    expect(() => configuredChannel({ ...baseBlooio, BLOOIO_FROM: "   " }, [])).toThrow(/BLOOIO_FROM/);
    expect(() => configuredChannel({ ...baseBlooio, BLOOIO_FROM: undefined, BLOOIO_FROM_NUMBER: "   " }, [])).toThrow(/BLOOIO_FROM/);
    expect(() => configuredChannel({ ...baseBlooio, BLOOIO_FROM: "not-a-phone" }, [])).toThrow(/BLOOIO_FROM is not a valid E\.164 phone number/);
    expect(() => configuredChannel({ ...baseBlooio, BLOOIO_FROM: undefined, BLOOIO_FROM_NUMBER: "123" }, [])).toThrow(/BLOOIO_FROM_NUMBER is not a valid E\.164 phone number/);
    expect(() =>
      loadConfig({
        ...baseBlooio,
        BLOOIO_FROM: "+12125550100",
        BLOOIO_FROM_NUMBER: "+12125550199",
      }),
    ).toThrow(/both set and differ/);

    expect(
      configuredChannel(
        {
          ...baseBlooio,
          BLOOIO_FROM: "+1 (212) 555-0100",
          BLOOIO_FROM_NUMBER: "+12125550100",
        },
        [],
      ),
    ).toBe("blooio");
    expect(
      configuredChannel(
        {
          ...baseBlooio,
          BLOOIO_FROM: undefined,
          BLOOIO_FROM_NUMBER: "+12125550100",
        },
        [],
      ),
    ).toBe("blooio");
    expect(configuredChannel({ ...baseBlooio, BLOOIO_FROM: "not-a-phone" }, ["--dry-run"])).toBe("dry-run");
  });

  test("configuredChannel and loadConfig enforce exact HTTPS or dev-loopback Cloud origins and trimmed turn-secret length", () => {
    const baseCloud = {
      ...DEPLOYED,
      NETWORK_CHANNEL: "eliza_cloud",
      NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test",
      BLOOIO_FROM: "+12125550100",
      SERVICE_TURN_SECRET: TURN_SECRET,
    };

    for (const badOrigin of [
      "   ",
      "not-a-url",
      "http://cloud.example.test",
      "https://cloud.example.test/api",
      "https://cloud.example.test?x=1",
      "https://cloud.example.test#frag",
      "https://user:pass@cloud.example.test",
      "http://127.0.0.1:45555",
      "https://127.0.0.1:45555",
    ]) {
      expect(() => loadConfig({ ...baseCloud, NETWORK_CLOUD_DELIVERY_ORIGIN: badOrigin }), badOrigin).toThrow(
        /NETWORK_CLOUD_DELIVERY_ORIGIN/,
      );
    }

    expect(() =>
      configuredChannel(
        {
          PLATFORM_ENV: "dev",
          NODE_ENV: "production",
          NETWORK_CHANNEL: "eliza_cloud",
          NETWORK_CLOUD_DELIVERY_ORIGIN: "http://127.0.0.1:45555",
          BLOOIO_FROM: "+12125550100",
          SERVICE_TURN_SECRET: TURN_SECRET,
        },
        [],
      ),
    ).toThrow(/NETWORK_CLOUD_DELIVERY_ORIGIN/);

    expect(
      configuredChannel(
        {
          PLATFORM_ENV: "dev",
          NETWORK_CHANNEL: "eliza_cloud",
          NETWORK_CLOUD_DELIVERY_ORIGIN: "http://127.0.0.1:45555",
          BLOOIO_FROM: "+12125550100",
          SERVICE_TURN_SECRET: TURN_SECRET,
        },
        [],
      ),
    ).toBe("eliza_cloud");

    expect(() =>
      configuredChannel(
        {
          PLATFORM_ENV: "dev",
          NETWORK_CHANNEL: "eliza_cloud",
          NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test",
          BLOOIO_FROM: "+12125550100",
          SERVICE_TURN_SECRET: " ".repeat(32),
        },
        [],
      ),
    ).toThrow(/SERVICE_TURN_SECRET of at least 32 characters/);

    expect(() =>
      configuredChannel(
        {
          PLATFORM_ENV: "dev",
          NETWORK_CHANNEL: "eliza_cloud",
          NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test",
          BLOOIO_FROM: "+12125550100",
          SERVICE_TURN_SECRET: `  ${"t".repeat(20)}${" ".repeat(15)}`,
        },
        [],
      ),
    ).toThrow(/SERVICE_TURN_SECRET of at least 32 characters/);
  });

  test("lineAndStaffFacts and loadConfig measure trimmed SERVICE_TURN_SECRET length and detect whitespace-padded staff token reuse", () => {
    const spacesOnly = lineAndStaffFacts(
      {
        SERVICE_TURN_SECRET: " ".repeat(32),
        NETWORK_SERVICE_TOKENS: `admin@*:${ADMIN_TOKEN}`,
      },
      true,
    );
    expect(spacesOnly.turnSecretLength).toBe(0);
    expect(spacesOnly.turnSecretIsStaffToken).toBe(false);

    const paddedShort = lineAndStaffFacts(
      {
        SERVICE_TURN_SECRET: `  ${"t".repeat(20)}${" ".repeat(15)}`,
        NETWORK_SERVICE_TOKENS: `admin@*:${ADMIN_TOKEN}`,
      },
      true,
    );
    expect(paddedShort.turnSecretLength).toBe(20);

    const paddedReused = lineAndStaffFacts(
      {
        SERVICE_TURN_SECRET: `  ${ADMIN_TOKEN}  `,
        NETWORK_SERVICE_TOKENS: `admin@*:${ADMIN_TOKEN}`,
      },
      true,
    );
    expect(paddedReused.turnSecretIsStaffToken).toBe(true);

    for (const environment of ["staging", "production"] as const) {
      expect(() =>
        loadConfig({
          ...DEPLOYED,
          PLATFORM_ENV: environment,
          SERVICE_TURN_SECRET: " ".repeat(32),
        }),
      ).toThrow(/SERVICE_TURN_SECRET of at least 32 characters/);

      expect(() =>
        loadConfig({
          ...DEPLOYED,
          PLATFORM_ENV: environment,
          SERVICE_TURN_SECRET: `  ${ADMIN_TOKEN}  `,
        }),
      ).toThrow(/not also a NETWORK_SERVICE_TOKENS token/);
    }
  });
});
