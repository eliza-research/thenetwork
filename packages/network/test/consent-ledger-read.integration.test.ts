import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { ledgerOptedOut, personLedgerOptedOut } from "../service/consent-ledger-read.ts";

describe.skipIf(!pgAvailable)("consent ledger read hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const now = Date.UTC(2026, 10, 18, 15, 0, 0);

  beforeAll(async () => {
    url = await migratedDb("consent_ledger_read_hardening");
    sql = new SQL(url);
  }, 120_000);

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("personLedgerOptedOut fails closed without PostgreSQL 22P02 or 22021 on non-UUID, NUL-byte, or invalid AppId inputs and normalizes uppercase UUIDs", async () => {
    const personId = randomUUID();
    const phone = "+12125550191";
    await sql`insert into platform.people (id, lowest_age, phone_hash) values (${personId}, 28, 'hash-consent-uuid-case')`;
    await sql`insert into platform.phone_identities (e164, person_id, verified_at, method)
      values (${phone}, ${personId}, ${new Date(now)}, 'inbound_message')`;

    await sql.begin(async tx => {
      for (const badPersonId of ["", "not-a-uuid", `${personId}\u0000`, ` ${personId} `, "12345"]) {
        expect(await personLedgerOptedOut(tx, badPersonId, "friends")).toBe(true);
      }
      expect(await personLedgerOptedOut(tx, personId, "invalid-app" as AppId)).toBe(true);
      expect(await personLedgerOptedOut(tx, personId, "friends\u0000" as AppId)).toBe(true);

      expect(await personLedgerOptedOut(tx, personId.toUpperCase(), "friends")).toBe(false);
      await tx`insert into platform.consent_events (e164, app_id, state, source, at)
        values (${phone}, 'friends', 'opted_out', 'leave', ${new Date(now)})`;
      expect(await personLedgerOptedOut(tx, personId.toUpperCase(), "friends")).toBe(true);
    });
  });

  test("ledgerOptedOut fails closed without PostgreSQL 22021 on NUL-byte, malformed, or invalid-app inputs and canonicalizes formatted NANP phones", async () => {
    const canonical = "+12125550192";
    await sql`insert into platform.consent_events (e164, app_id, state, source, at)
      values (${canonical}, null, 'opted_out', 'keyword:stop', ${new Date(now)})`;

    await sql.begin(async tx => {
      for (const badPhone of ["", "not-a-phone", `${canonical}\u0000`, "alice@example.com", "+1212555\ud800"]) {
        expect(await ledgerOptedOut(tx, badPhone, "friends")).toBe(true);
      }
      expect(await ledgerOptedOut(tx, canonical, "unknown-app" as AppId)).toBe(true);
      expect(await ledgerOptedOut(tx, canonical, "friends\u0000" as AppId)).toBe(true);

      expect(await ledgerOptedOut(tx, "+1 (212) 555-0192", "friends")).toBe(true);
      expect(await ledgerOptedOut(tx, "212-555-0192", "friends")).toBe(true);
      expect(await ledgerOptedOut(tx, " +12125550192 ", "friends")).toBe(true);

      await tx`insert into platform.consent_events (e164, app_id, state, source, at)
        values (${canonical}, 'friends', 'opted_in', 'keyword:start', ${new Date(now + 1000)})`;
      expect(await ledgerOptedOut(tx, "+1 (212) 555-0192", "friends")).toBe(false);
      expect(await ledgerOptedOut(tx, "+1 (212) 555-0192", "ntwrk")).toBe(true);
    });
  });

  test("personLedgerOptedOut fails closed on unknown people and erased platform.people tombstones whose phone_identities were deleted", async () => {
    const unknownPersonId = randomUUID();
    const deletedPersonId = randomUUID();
    await sql`insert into platform.people (id, lowest_age, phone_hash, deleted_at)
      values (${deletedPersonId}, null, 'hash-consent-deleted', ${new Date(now)})`;

    await sql.begin(async tx => {
      expect(await personLedgerOptedOut(tx, unknownPersonId, "friends")).toBe(true);
      expect(await personLedgerOptedOut(tx, deletedPersonId, "friends")).toBe(true);
    });
  });

  test("personLedgerOptedOut fails closed when a person phone_hash is suppressed or any bound phone identity carries a recycled_number hold", async () => {
    const suppressedPersonId = randomUUID();
    const suppressedHash = "hash-consent-suppressed-1";
    await sql`insert into platform.people (id, lowest_age, phone_hash)
      values (${suppressedPersonId}, 31, ${suppressedHash})`;
    await sql`insert into platform.phone_identities (e164, person_id, verified_at, method)
      values ('+12125550193', ${suppressedPersonId}, ${new Date(now)}, 'inbound_message')`;

    const heldPersonId = randomUUID();
    await sql`insert into platform.people (id, lowest_age, phone_hash)
      values (${heldPersonId}, 31, 'hash-consent-held-1')`;
    await sql`insert into platform.phone_identities (e164, person_id, verified_at, method, hold, hold_at)
      values ('+12125550194', ${heldPersonId}, ${new Date(now)}, 'inbound_message', 'recycled_number', ${new Date(now)})`;

    await sql.begin(async tx => {
      expect(await personLedgerOptedOut(tx, suppressedPersonId, "friends")).toBe(false);
      await tx`insert into platform.suppression (phone_hash, reason, at)
        values (${suppressedHash}, 'carrier_stop', ${new Date(now)})`;
      expect(await personLedgerOptedOut(tx, suppressedPersonId, "friends")).toBe(true);
      expect(await personLedgerOptedOut(tx, heldPersonId, "friends")).toBe(true);
    });
  });
});
