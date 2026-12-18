// SD-083 (observatory D02): the console's database login check in real mode, on Postgres. A login
// that is not fit for the app (loginProblem) must never serve the console, also when the first check
// fails with an error: the console reads nothing until the check answers, and it checks again on the
// next poll. Skipped without Postgres.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { APP_IDS, type AppId } from "../src/apps.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import { RealSource } from "../src/sources/real.ts";
import type { ObsState } from "../src/types.ts";
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";

describe.skipIf(!pgAvailable)("console login check after a check error (Postgres)", () => {
  let url: string;
  let sql: SQL;
  // career's read login, given to the love console: not a member of network_observatory_love, so unfit.
  const LOGIN = `obs_check_career_${process.pid}`;

  beforeAll(async () => {
    url = await testDb();
    sql = new SQL(url);
    await sql.unsafe(`drop role if exists ${LOGIN}`);
    await sql.unsafe(`create role ${LOGIN} login in role network_observatory_career`);
  }, 120_000);

  afterAll(async () => {
    await sql?.unsafe(`drop role if exists ${LOGIN}`).catch(() => {});
    await sql?.close();
    await dropTestDb();
  });

  test("an unfit login whose first check fails is refused when the check answers, and serves nothing before", async () => {
    // The login check reads pg_roles: in this test database it fails for the login until the grant comes back.
    await sql.unsafe("revoke select on pg_catalog.pg_roles from public");
    const real = new RealSource({ url, app: "love", appUrl: url.replace(/\/\/[^@]+@/, `//${LOGIN}@`), pollMs: 3_600_000, pushMs: 3_600_000, service: false });
    try {
      await real.init();
      expect(real.state().env.error).toContain("Could not check the database login");
      await sql.unsafe("grant select on pg_catalog.pg_roles to public");
      await (real as any).reload();
      expect(real.state().env.error).toContain("network_observatory_love");
      expect(real.state().members).toEqual([]);
    } finally {
      await sql.unsafe("grant select on pg_catalog.pg_roles to public");
      await real.dispose();
    }
  });

  test("LT-OBS-10 the four app logins read their own rows through the real Observatory", async () => {
    const created: string[] = [];
    const accounts = APP_IDS.map(app => {
      const login = `obs_isolation_${app}_${process.pid}`;
      const account = new URL(url);
      account.username = login;
      return { app, login, url: account.href };
    });
    const appUrls = Object.fromEntries(accounts.map(account => [account.app, account.url]));
    const token = "fixture-observatory-read-login-admin-token";
    let obs: ObservatoryServer | undefined;
    let misconfigured: ObservatoryServer | undefined;
    const memberId = (app: AppId) => `read-login-fixture-${app}`;
    const server = (sources: Partial<Record<AppId, string>>) => createServer({
      hostname: "127.0.0.1", port: 0, mode: "real", realOnly: true, platformEnv: "dev", development: false,
      trustCfAccess: false, token, peopleUrl: false, staffRolesUrl: false, audit: { url },
      real: { url, appUrls: sources, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
    });
    const read = async (consoleServer: ObservatoryServer, app: AppId) => {
      const response = await fetch(new URL(`/api/state?app=${app}`, consoleServer.url), { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      const state: ObsState = await response.json();
      return state;
    };
    try {
      for (const { app, login } of accounts) {
        await sql.unsafe(`create role ${login} login nosuperuser nobypassrls in role network_observatory_${app}`);
        created.push(login);
        await sql`insert into network.members (app_id, id, name, home_city, account_status, age, joined_at)
          values (${app}, ${memberId(app)}, ${`Synthetic ${app} member`}, 'nyc', 'active', 30, now())`;
      }
      for (const account of accounts) {
        const { app } = account;
        const roleSession = new SQL({ url: account.url, max: 1, connection: { default_transaction_read_only: "on" } });
        try {
          expect(await roleSession`
            select r.rolsuper, r.rolbypassrls, current_setting('default_transaction_read_only') as default_read_only,
              current_setting('transaction_read_only') as read_only,
              pg_has_role(current_user, ${`network_observatory_${app}`}, 'member') as app_role,
              has_any_column_privilege(current_user, 'network.channel_identities', 'select') as raw_identities
            from pg_roles r where r.rolname = current_user
          `).toEqual([{ rolsuper: false, rolbypassrls: false, default_read_only: "on", read_only: "on", app_role: true, raw_identities: false }]);
          expect(await roleSession`select app_id, id from network.members order by id`).toEqual([{ app_id: app, id: memberId(app) }]);
        } finally {
          await roleSession.close();
        }
      }

      obs = await server(appUrls);
      for (const app of APP_IDS) {
        const state = await read(obs, app);
        expect(state.env).toMatchObject({ app, appIsolation: "rls_role", capabilities: { readOnly: true, staffActions: false } });
        expect(state.env.error).toBeUndefined();
        expect(state.members.map(member => member.id)).toEqual([memberId(app)]);
      }
      expect(await sql`select distinct application_name, usename from pg_stat_activity
        where datname=current_database() and usename like 'obs_isolation_%' order by application_name`).toEqual(
        accounts.map(({ app, login }) => ({ application_name: `network-observatory-${app}`, usename: login }))
          .sort((left, right) => left.application_name.localeCompare(right.application_name)),
      );
      misconfigured = await server({ ...appUrls, love: appUrls.career });
      const refused = await read(misconfigured, "love");
      expect(refused.env.error).toContain("network_observatory_love");
      expect(refused.members).toEqual([]);
    } finally {
      try {
        try { await obs?.stop(); }
        finally { await misconfigured?.stop(); }
      } finally {
        for (const login of created) await sql.unsafe(`drop role ${login}`);
      }
    }
  }, 120_000);
});
