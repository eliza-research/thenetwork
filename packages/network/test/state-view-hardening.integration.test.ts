import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { StateView } from "../service/state-view.ts";

describe.skipIf(!pgAvailable)("StateView hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;

  beforeAll(async () => {
    url = await migratedDb("state_view_hardening");
    sql = new SQL(url);
  });

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  });

  test("fails closed without PostgreSQL 22021 crashes or false-positive none===none matches on blank, untrimmed, control-character, lone-surrogate, or NUL network IDs", async () => {
    await sql`insert into network.network_state (id, version, state)
      values ('friends:nyc', 1, '{"members": []}'::jsonb)
      on conflict (id) do update set version = network.network_state.version + 1`;

    for (const invalidId of ["", "   ", " friends:nyc ", "friends:nyc\n", "friends:nyc\u0000", `friends:nyc${String.fromCharCode(0xd800)}`]) {
      const view = new StateView(invalidId);
      await expect(view.isCurrent(sql)).resolves.toBe(false);
      await expect(view.load(sql)).resolves.toBeUndefined();
      view.imported();
      await expect(view.isCurrent(sql)).resolves.toBe(false);
      await expect(view.saved(sql)).resolves.toBeUndefined();
      await expect(view.isCurrent(sql)).resolves.toBe(false);
    }

    await sql.begin(async tx => {
      const nulView = new StateView("friends:nyc\u0000");
      await expect(nulView.load(tx)).resolves.toBeUndefined();
      nulView.imported();
      await expect(nulView.isCurrent(tx)).resolves.toBe(false);
      await expect(nulView.saved(tx)).resolves.toBeUndefined();
      expect(await tx<{ ok: number }[]>`select 1 as ok`).toEqual([{ ok: 1 }]);
    });
  });

  test("load clears stale loaded snapshot version before querying PostgreSQL so a rejected load cannot be promoted by imported", async () => {
    await sql`insert into network.network_state (id, version, state)
      values ('ntwrk:nyc', 1, '{"members": []}'::jsonb)
      on conflict (id) do update set version = network.network_state.version + 1`;

    const view = new StateView("ntwrk:nyc");
    await view.load(sql);
    view.imported();
    expect(await view.isCurrent(sql)).toBe(true);

    await expect(
      sql.begin(async tx => {
        await tx.unsafe("select 1 / 0").catch(() => {});
        await view.load(tx);
      }),
    ).rejects.toThrow();

    view.imported();
    expect(await view.isCurrent(sql)).toBe(false);
  });

  test("saved clears current and loaded versions before querying PostgreSQL so a failed transaction rollback never retains a stale current version", async () => {
    await sql`insert into network.network_state (id, version, state)
      values ('slop:nyc', 1, '{"members": []}'::jsonb)
      on conflict (id) do update set version = network.network_state.version + 1`;

    const view = new StateView("slop:nyc");
    await view.load(sql);
    view.imported();
    expect(await view.isCurrent(sql)).toBe(true);

    await expect(
      sql.begin(async tx => {
        await tx.unsafe("select 1 / 0").catch(() => {});
        await view.saved(tx);
      }),
    ).rejects.toThrow();

    view.imported();
    expect(await view.isCurrent(sql)).toBe(false);
  });

  test("saved clears pre-save loaded snapshot and imported ignores empty loaded state instead of clobbering saved current version", async () => {
    await sql`insert into network.network_state (id, version, state)
      values ('peon:nyc', 1, '{"members": []}'::jsonb)
      on conflict (id) do update set version = network.network_state.version + 1`;

    const view = new StateView("peon:nyc");
    view.imported();
    expect(await view.isCurrent(sql)).toBe(false);

    await view.load(sql);
    expect(await view.isCurrent(sql)).toBe(false);

    await sql`update network.network_state set version = version + 1 where id = 'peon:nyc'`;
    await view.saved(sql);
    expect(await view.isCurrent(sql)).toBe(true);

    view.imported();
    expect(await view.isCurrent(sql)).toBe(true);
  });
});
