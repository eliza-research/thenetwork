import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { step as stepProfileRead } from "../../core/src/generated/savedProfileRead.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { profileReadRequest, savedProfileText } from "../service/profile-read.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)("saved profile read hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;

  beforeAll(async () => {
    url = await migratedDb("profile_read_hardening");
    sql = new SQL(url);
  });

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  });

  test("normalizes padded fields, omits blank interests and non-finite ages, and resolves trimmed homeCity labels from PostgreSQL memberships", async () => {
    const store = new PgPeopleStore(sql);
    const personA = randomUUID();
    const personB = randomUUID();
    await sql`insert into platform.people (id, created_at) values (${personA}::uuid, ${new Date(START)}), (${personB}::uuid, ${new Date(START)})`;

    await store.putMembership({
      app: "friendship",
      personId: personA,
      memberId: "mem_padded_a",
      state: "active",
      review: null,
      firstName: "  Maya  ",
      profile: {
        homeCity: " SF ",
        neighborhood: "  Mission District  ",
        about: "  Trail runner and baker  ",
        interests: ["  hiking  ", "   ", "", "coffee  "],
        zip: " 94110 ",
      },
      joinedAt: START,
      leftAt: null,
    });
    const loadedA = await store.getMembership(personA, "friendship");
    expect(loadedA).toBeDefined();
    expect(savedProfileText(APPS.friendship, loadedA!, 31)).toBe(
      [
        "Here is your saved friends profile:",
        "Maya · 31 · Mission District",
        "Trail runner and baker",
        "Interests: hiking, coffee",
        "Postal code: 94110",
        "",
        "I left it unchanged.",
      ].join("\n"),
    );

    await store.putMembership({
      app: "love",
      personId: personB,
      memberId: "mem_blank_b",
      state: "active",
      review: null,
      firstName: "   ",
      profile: {
        homeCity: " NYC ",
        neighborhood: "   ",
        about: "   ",
        interests: ["  ", ""],
        zip: "   ",
      },
      joinedAt: START,
      leftAt: null,
    });
    const loadedB = await store.getMembership(personB, "love");
    expect(loadedB).toBeDefined();
    expect(savedProfileText(APPS.love, loadedB!, Number.NaN)).toBe(
      [
        "Here is your saved slop profile:",
        "New York City",
        "",
        "I left it unchanged.",
      ].join("\n"),
    );
    expect(savedProfileText(APPS.love, loadedB!, -5)).not.toContain("-5");
  });
});

describe("saved profile read hardening (pure)", () => {
  test("recognizes The Network multi-word brand in own, multi-app unclear, and other-person profile read requests", () => {
    for (const ownNamed of [
      "Show my The Network profile",
      "What does my saved The Network profile say?",
      "Show me the The Network profile you saved",
      "Let me check my current The Network profile, please.",
    ]) {
      const parsed = profileReadRequest(ownNamed);
      expect(parsed).toBeDefined();
      expect(parsed?.decision.intent).toBe("NamedRead");
      expect(parsed?.app).toBe("ntwrk");
    }

    const unclear = profileReadRequest("Show my Friendship and The Network profiles");
    expect(unclear?.decision.intent).toBe("UnclearRead");
    expect(unclear?.app).toBeUndefined();

    for (const otherNamed of [
      "Show Maya's The Network profile",
      "Show my friend's The Network profile",
    ]) {
      const parsed = profileReadRequest(otherNamed);
      expect(parsed?.decision.intent).toBe("OtherProfile");
      expect(parsed?.app).toBeUndefined();
    }
  });

  test("preserves read classification when trailing courtesy words follow no-change clauses or use contractions while rejecting real edits", () => {
    expect(profileReadRequest("Show my Friendship profile, do not change anything, thanks.")).toMatchObject({
      app: "friendship",
      decision: { phase: "AwaitingAuthority", intent: "NamedRead" },
    });
    expect(profileReadRequest("Show my saved profile; leave it unchanged please!")).toMatchObject({
      decision: { phase: "AwaitingAuthority", intent: "OwnRead" },
    });
    expect(profileReadRequest("What does my Friendship profile say? Don't change anything.")).toMatchObject({
      app: "friendship",
      decision: { phase: "AwaitingAuthority", intent: "NamedRead" },
    });
    expect(profileReadRequest("Could you check my Love profile? Keep it unchanged, thank you!")).toMatchObject({
      app: "love",
      decision: { phase: "AwaitingAuthority", intent: "NamedRead" },
    });

    expect(profileReadRequest("Show my Friendship profile and change my job, thanks.")).toBeUndefined();
    expect(profileReadRequest("Show my profile and leave Friendship, please.")).toBeUndefined();
  });

  test("routes plural s-apostrophe and multi-word given-name possessives to OtherProfile refusal", () => {
    for (const foreign of [
      "Show Chris' Friendship profile",
      "Show James' saved profile",
      "What does Mary Jane's Friendship profile say?",
      "Show Mary Jane Watson's profile",
      "What does Ana Maria Silva's Friendship profile say?",
      "Show Jean Luc Picard's The Network profile",
      "Show the friend's profile you saved",
      "Show the boss's Friendship profile you saved",
    ]) {
      const parsed = profileReadRequest(foreign);
      expect(parsed).toBeDefined();
      expect(parsed?.decision.intent).toBe("OtherProfile");
      const resolved = stepProfileRead(parsed!.decision, {
        type: "resolveRead",
        sameMember: true,
        optedOut: false,
        requestedAppMatches: true,
      });
      expect(resolved.phase).toBe("RefuseOtherProfile");
    }
  });
});
