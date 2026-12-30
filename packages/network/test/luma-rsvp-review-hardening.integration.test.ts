import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { cloneTestDb, devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import {
  lumaContactEligible,
  parseLumaRsvpCommand,
  reviewLumaRsvp,
} from "../service/luma-rsvp-review.ts";

const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);
const DB = `luma_rsvp_review_hardening_${process.pid}`;
const BASE = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;

let sql: SQL;

function makeAccounts(tx: SQL) {
  return new Accounts(new PgPeopleStore(tx), {
    hashKey: "luma-rsvp-hardening-test-key",
    now: () => NOW,
    apps: (id) => APPS[id],
  });
}

describe("luma-rsvp-review contract hardening", () => {
  beforeAll(async () => {
    await devPgUp();
  });

  beforeEach(async () => {
    await sql?.close();
    await cloneTestDb(DB);
    sql = new SQL(`${BASE}/${DB}`);
  });

  afterAll(async () => {
    await sql?.close();
  });

  test("parseLumaRsvpCommand rejects excess properties and non-plain objects", () => {
    expect(
      parseLumaRsvpCommand({
        action: "reconcile",
        guestId: "gst-12345",
        unexpected: true,
      }),
    ).toBeUndefined();
    expect(
      parseLumaRsvpCommand({
        action: "prepare",
        guestId: "gst-12345",
        verifiedPhone: "+14155552671",
        extra: "injected",
      }),
    ).toBeUndefined();
    expect(parseLumaRsvpCommand(new Date())).toBeUndefined();
  });

  test("lumaContactEligible rejects mismatched phone/phoneHash bindings and non-canonical phone strings", async () => {
    await sql.begin(async (tx) => {
      const accounts = makeAccounts(tx);
      const cleanPhone = "+14155552671";
      const bannedPhone = "+14155552672";
      const bannedPerson = await accounts.createPerson(bannedPhone, "inbound_message", 29);
      await accounts.store.ban({
        id: `ban_luma_${process.pid}`,
        scope: "phone",
        personId: bannedPerson.id,
        phoneHash: accounts.phoneHash(bannedPhone),
        reason: "policy",
        reportId: null,
        bannedBy: "staff",
        at: NOW,
      });

      // Mismatched pair: clean phone passed alongside a different phoneHash must fail closed.
      const mismatched = await lumaContactEligible({
        tx,
        accounts,
        app: "friendship",
        phone: cleanPhone,
        phoneHash: accounts.phoneHash("+14155552679"),
        statedAge: 29,
        nowMs: NOW,
      });
      expect(mismatched).toBe(false);

      // Non-canonical E.164 phone must fail closed instead of hashing a different representation
      // that misses bans/holds/suppressions stored under the canonical E.164 hash.
      const nonCanonical = "+1 (415) 555-2672";
      const bypassedBan = await lumaContactEligible({
        tx,
        accounts,
        app: "friendship",
        phone: nonCanonical,
        phoneHash: accounts.phoneHash(nonCanonical),
        statedAge: 29,
        nowMs: NOW,
      });
      expect(bypassedBan).toBe(false);
    });
  });

  test("lumaContactEligible rejects invalid app, clock bounds, statedAge, and blank phoneHash", async () => {
    await sql.begin(async (tx) => {
      const accounts = makeAccounts(tx);
      const phone = "+14155552671";
      const phoneHash = accounts.phoneHash(phone);

      expect(
        await lumaContactEligible({
          tx,
          accounts,
          app: "unknown-app" as AppId,
          phone,
          phoneHash,
          statedAge: 28,
          nowMs: NOW,
        }),
      ).toBe(false);

      expect(
        await lumaContactEligible({
          tx,
          accounts,
          app: "friendship",
          phone,
          phoneHash,
          statedAge: 28.5,
          nowMs: NOW,
        }),
      ).toBe(false);

      expect(
        await lumaContactEligible({
          tx,
          accounts,
          app: "friendship",
          phone,
          phoneHash,
          statedAge: 28,
          nowMs: Number.NaN,
        }),
      ).toBe(false);

      expect(
        await lumaContactEligible({
          tx,
          accounts,
          app: "friendship",
          phoneHash: "   ",
          statedAge: 28,
          nowMs: NOW,
        }),
      ).toBe(false);
    });
  });

  test("reviewLumaRsvp fails closed before SQL on invalid guestId, clock, reviewer, verifiedPhone, or scope", async () => {
    await sql.begin(async (tx) => {
      const accounts = makeAccounts(tx);
      let readGuestCalled = false;
      const readGuest = async () => {
        readGuestCalled = true;
        return { kind: "unavailable" as const };
      };

      const badClock = await reviewLumaRsvp({
        tx,
        accounts,
        scope: { app: "friendship", city: "nyc", eventId: "evt-1" },
        guestId: "gst-valid1",
        now: () => Number.NaN,
        readGuest,
        action: { kind: "reconcile" },
      });
      expect(badClock).toEqual({ ok: false, reason: "provider_unavailable" });

      const badGuest = await reviewLumaRsvp({
        tx,
        accounts,
        scope: { app: "friendship", city: "nyc", eventId: "evt-1" },
        guestId: "bad-guest-id",
        now: () => NOW,
        readGuest,
        action: { kind: "reconcile" },
      });
      expect(badGuest).toEqual({ ok: false, reason: "not_found" });

      const badPrepare = await reviewLumaRsvp({
        tx,
        accounts,
        scope: { app: "friendship", city: "nyc", eventId: "evt-1" },
        guestId: "gst-valid1",
        now: () => NOW,
        readGuest,
        action: { kind: "prepare", reviewer: "   ", verifiedPhone: "+14155552671" },
      });
      expect(badPrepare).toEqual({ ok: false, reason: "guest_ineligible" });

      const badPhone = await reviewLumaRsvp({
        tx,
        accounts,
        scope: { app: "friendship", city: "nyc", eventId: "evt-1" },
        guestId: "gst-valid1",
        now: () => NOW,
        readGuest,
        action: { kind: "prepare", reviewer: "staff-1", verifiedPhone: "+1 (415) 555-2671" },
      });
      expect(badPhone).toEqual({ ok: false, reason: "approval_binding_conflict" });
      expect(readGuestCalled).toBe(false);
    });
  });
});
