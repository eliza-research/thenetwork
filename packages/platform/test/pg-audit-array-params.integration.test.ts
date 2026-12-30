import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { PgAudit } from "../src/staff.ts";

const T = 120_000;

describe.skipIf(!pgAvailable)("PgAudit parameterized text[] bindings (Postgres)", () => {
  let url: string;
  let audit: PgAudit;

  beforeAll(async () => {
    url = await migratedDb("pg_audit_array_params");
    audit = new PgAudit(url);
  }, T);

  afterAll(async () => {
    await audit?.close();
    if (url) await dropDb(url);
  });

  test("handles commas, quotes, and braces in roles, actions, and apps without 22P02 or array splitting", async () => {
    const now = Date.UTC(2026, 9, 10, 15);
    const specialRole = 'admin,with,"{braces}';
    const specialAction = 'review,action,"{special}';

    await audit.write({
      at: now,
      actor: "staff-1",
      roles: ["admin", specialRole] as Parameters<PgAudit["write"]>[0]["roles"],
      action: specialAction,
      targetType: "member",
      targetId: "m1",
      mode: "real",
      ok: true,
      app: "love",
      detail: { note: "array-test" },
    });

    const exact = await audit.list({ actions: [specialAction], apps: ["love"] });
    expect(exact).toHaveLength(1);
    expect(exact[0]!.action).toBe(specialAction);
    expect(exact[0]!.roles).toEqual(["admin", specialRole]);

    // A comma inside a single element MUST NOT split into two array elements ("love" and "career").
    const noSplitApp = await audit.list({ apps: ["love,career"] });
    expect(noSplitApp).toHaveLength(0);

    const noSplitAction = await audit.list({ actions: [`${specialAction},other`] });
    expect(noSplitAction).toHaveLength(0);
  }, T);
});
