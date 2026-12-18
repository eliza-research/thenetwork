// Integration: the deployed backend's service login (ensureServiceLogin on the first deploy, then the
// boot check serviceLoginProblem) on the dev Postgres (:54339), in a database of its own. A crash in the
// middle of the first deploy must not leave a login that passes the boot check but cannot use the
// network_service grants (every later boot would fail the same way). SD-163. Skipped without Postgres.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/db/test/pg.ts";
import { ensureServiceLogin, serviceLoginProblem } from "./backend.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");
const run = randomUUID().replaceAll("-", "");
const crashed = `svc_login_crash_${run}`;
const manual = `svc_login_manual_${run}`;
const createdRoles: string[] = [];
let url = "";

async function asOwner<T>(fn: (sql: SQL) => Promise<T>): Promise<T> { const sql = new SQL({ url, max: 1 }); try { return await fn(sql); } finally { await sql.close(); } }
const loginUrl = (role: string, password = "p".repeat(30)) => Object.assign(new URL(url), { username: role, password }).toString();
const bootCheck = async (role: string) => { const sql = new SQL({ url: loginUrl(role), max: 1 }); try { return await serviceLoginProblem(q => sql.unsafe(q)); } finally { await sql.close(); } };
const isMember = (role: string) => asOwner(async sql => (await sql`select pg_has_role(${role}, 'network_service', 'MEMBER') as m`)[0].m as boolean);

describe.skipIf(!pgAvailable)("service login on the first deploy (SD-163)", () => {
  beforeAll(async () => {
    url = await migratedDb("svc_login");
  });

  afterAll(async () => {
    if (!url) return;
    await dropDb(url);
    if (!createdRoles.length) return;
    const admin = new SQL({ url: new URL("/postgres", url).toString(), max: 1 });
    try {
      await admin.unsafe(`drop role if exists ${createdRoles.join(", ")}`);
    } finally {
      await admin.close();
    }
  });

  test("a crash after create role leaves no half-made login; the next boot makes a complete one", async () => {
    await expect(asOwner(first => ensureServiceLogin(async q => {
      if (q.startsWith("grant network_service")) {
        createdRoles.push(crashed);
        await first.close();
        throw new Error("process killed");
      }
      return first.unsafe(q);
    }, loginUrl(crashed)))).rejects.toThrow("process killed");
    const login = await asOwner(sql => ensureServiceLogin(q => sql.unsafe(q), loginUrl(crashed)));
    expect(login.created).toBe(true);
    expect(await isMember(crashed)).toBe(true);
    expect(await bootCheck(crashed)).toBeUndefined();
  }, 60_000);

  test("the boot check refuses a login that is not a member of network_service", async () => {
    await asOwner(async sql => {
      await sql.unsafe(`create role ${manual} login nosuperuser nobypassrls`);
      createdRoles.push(manual);
      await sql.unsafe(`grant connect on database ${new URL(url).pathname.slice(1)} to ${manual}`);
    });
    expect(await bootCheck(manual)).toMatch(/network_service/);
  }, 60_000);
});
