import { createSecretKey, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BoundedHomeHelp, type HomeHelpDraft, type HomeHelpReviewPlan } from "../src/bounded-help.ts";
import { BoundedHomeHelpConsent, type HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";
import { BoundedHomeHelpVenue } from "../src/bounded-home-help-venue.ts";
import { homeHelpAddressReply, homeHelpAddressStatus, homeHelpAddressStepOf } from "../service/bounded-home-help-address.ts";
import { homeHelpPlanCode } from "../service/bounded-home-help-consent-command.ts";

describe.skipIf(!pgAvailable)("bounded home-help private address step hardening (Postgres)", () => {
  const start = Date.UTC(2026, 9, 5, 17);
  const clock = new SimClock(start);
  const owner = { app: "ntwrk", memberId: "requester", e164: "+12125550101" } as const;
  const helperA = { app: "ntwrk", memberId: "helper-a", e164: "+12125550102" } as const;
  const helperB = { app: "ntwrk", memberId: "helper-b", e164: "+12125550103" } as const;
  const helperIds = [helperA.memberId, helperB.memberId];
  const actors = [owner, helperA, helperB];
  const address = "15 Fictional Street Apt 2, Brooklyn NY 11222";
  const draft: HomeHelpDraft = {
    task: "CarryBoxes",
    area: "Greenpoint",
    alternative: "ServiceUnavailable",
    effortMinutes: 30,
    startsAt: start + 2 * HOUR,
    endsAt: start + 3 * HOUR,
    expiresAt: start + HOUR,
  };

  let url = "";
  let sql: SQL;

  const useApp = <T>(run: (tx: SQL) => Promise<T>, app: AppId = owner.app) =>
    sql.begin(async tx => {
      await tx.unsafe("set local role network_service");
      await tx`select set_config('app.app_id', ${app}, true)`;
      return run(tx);
    });

  const plans = new BoundedHomeHelp(
    {
      ownerEligible: async (tx, value) =>
        !!(
          await tx`select 1 from network.members where app_id=${value.app}
            and id=${value.requesterId} and not opted_out`
        ).length,
      reviewerAuthorized: async (_tx, value) => value.app === owner.app && value.staffId === "safety-reviewer",
      rosterEligibility: async (tx, value) => {
        const ids = [value.owner.requesterId, ...value.helperIds];
        const eligible = await tx`select 1 from network.members
          where app_id=${value.owner.app} and id in ${tx(ids)} and not opted_out`;
        return { everyoneEligible: eligible.length === ids.length, singletonPreviouslyMet: false };
      },
    },
    () => clock.now(),
  );

  const consents = new BoundedHomeHelpConsent(
    plans,
    async (_tx, app, actor) =>
      actors.some(candidate => app === candidate.app && actor.memberId === candidate.memberId && actor.e164 === candidate.e164),
    () => clock.now(),
  );

  const venue = new BoundedHomeHelpVenue(
    consents.currentConsent.bind(consents),
    createSecretKey(Buffer.alloc(32, 7)),
    () => clock.now(),
  );

  async function approvedAndAcceptedPlan(id: string): Promise<HomeHelpConsentKey> {
    const plan = { app: owner.app, id };
    expect(
      await useApp(tx =>
        plans.submit(tx, { ...plan, requesterId: owner.memberId, draft, detailsConfirmed: true, alternativeChecked: true }),
      ),
    ).toMatchObject({ revision: 1, phase: "AwaitingHelpers" });
    expect(await useApp(tx => plans.proposeRoster(tx, { ...plan, revision: 1, helperIds }))).toMatchObject({
      revision: 2,
      phase: "AwaitingReview",
    });
    const approved = { ...plan, revision: 2 };
    expect(await useApp(tx => plans.approve(tx, { ...approved, staffId: "safety-reviewer", helperIds }))).toMatchObject({
      phase: "Approved",
    });
    expect(await useApp(tx => consents.stage(tx, approved))).toBe(true);
    for (const actor of actors) {
      const notice = await useApp(tx => consents.pendingNotice(tx, { ...approved, recipientId: actor.memberId }));
      if (!notice) throw new Error("Expected pending notice");
      expect(await useApp(tx => consents.recordSent(tx, notice))).toBe(true);
      expect(await useApp(tx => consents.respond(tx, { ...approved, actor, decision: "accept" }))).toBe("Accepted");
    }
    return approved;
  }

  beforeAll(async () => {
    url = await migratedDb("bounded_home_help_address_hardening");
    sql = new SQL(url);
    for (const [index, actor] of actors.entries()) {
      const person = `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`;
      await sql`insert into platform.people (id, lowest_age) values (${person}, 32)`;
      await sql`insert into network.members (app_id, id, age, person_id) values (${actor.app}, ${actor.memberId}, 32, ${person})`;
      await sql`insert into platform.memberships (app_id, person_id, member_id, state)
        values (${actor.app}, ${person}, ${actor.memberId}, 'active')`;
    }
  }, 120_000);

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("homeHelpAddressStepOf fails closed without PostgreSQL 22P02 or 22021 transaction aborts on malformed keys, member IDs, clocks, or non-UUID plan IDs", async () => {
    const planKey = await approvedAndAcceptedPlan("00000000-0000-0000-0000-0000000000a1");
    const realPlan = await useApp(tx => consents.currentConsent(tx, planKey));
    if (!realPlan) throw new Error("Expected active consent plan");

    await useApp(async tx => {
      for (const badId of ["", "not-a-uuid", `${planKey.id}\u0000`]) {
        expect(await homeHelpAddressStepOf(tx, consents, { ...planKey, id: badId }, owner.memberId, start)).toBe("AddressStepClosed");
        const malformedPlanConsent = {
          currentConsent: async (): Promise<HomeHelpReviewPlan | undefined> => ({ ...realPlan, id: badId }),
        };
        expect(await homeHelpAddressStepOf(tx, malformedPlanConsent, planKey, owner.memberId, start)).toBe("AddressStepClosed");
      }

      const nulAppConsent = {
        currentConsent: async (): Promise<HomeHelpReviewPlan | undefined> => ({ ...realPlan, app: "ntwrk\u0000" as AppId }),
      };
      expect(await homeHelpAddressStepOf(tx, nulAppConsent, planKey, owner.memberId, start)).toBe("AddressStepClosed");

      expect(await homeHelpAddressStepOf(tx, consents, { ...planKey, app: "unknown" as AppId }, owner.memberId, start)).toBe(
        "AddressStepClosed",
      );
      expect(await homeHelpAddressStepOf(tx, consents, { ...planKey, revision: 0 }, owner.memberId, start)).toBe("AddressStepClosed");
      expect(await homeHelpAddressStepOf(tx, consents, { ...planKey, revision: 2_147_483_648 }, owner.memberId, start)).toBe(
        "AddressStepClosed",
      );

      for (const badMember of ["", "   ", ` ${owner.memberId} `, `${owner.memberId}\u0000`]) {
        expect(await homeHelpAddressStepOf(tx, consents, planKey, badMember, start)).toBe("AddressStepClosed");
      }

      for (const badNow of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -1, 1.5, 253_402_300_800_000]) {
        expect(await homeHelpAddressStepOf(tx, consents, planKey, owner.memberId, badNow)).toBe("AddressStepClosed");
      }

      expect(await homeHelpAddressStepOf(tx, consents, planKey, owner.memberId, start)).toBe("RequesterAddsAddress");
    });
  });

  test("homeHelpAddressStepOf enforces BoundedHomeHelpVenue authority parity on plan phase, approval, app, id, revision, and draft expiry", async () => {
    const planKey = await approvedAndAcceptedPlan("00000000-0000-0000-0000-0000000000b2");
    const realPlan = await useApp(tx => consents.currentConsent(tx, planKey));
    if (!realPlan) throw new Error("Expected active consent plan");
    const otherUuid = randomUUID();

    const consentForRejectedPlans: HomeHelpReviewPlan[] = [
      { ...realPlan, phase: "AwaitingReview", approval: undefined },
      { ...realPlan, approval: undefined },
      { ...realPlan, app: "friends" },
      { ...realPlan, id: otherUuid },
      { ...realPlan, revision: realPlan.revision + 1 },
    ];

    await useApp(async tx => {
      for (const candidate of consentForRejectedPlans) {
        const mismatchVenue = new BoundedHomeHelpVenue(
          async () => candidate,
          createSecretKey(Buffer.alloc(32, 9)),
          () => clock.now(),
        );
        expect(
          await mismatchVenue.submit(tx, { app: planKey.app, memberId: owner.memberId }, { ...planKey, address }),
        ).toBe(false);
        expect(
          await homeHelpAddressStepOf(tx, { currentConsent: async () => candidate }, planKey, owner.memberId, start),
        ).toBe("AddressStepClosed");
      }

      for (const badDraftExpiry of [Number.NaN, Number.POSITIVE_INFINITY, -1, 253_402_300_800_000]) {
        const badExpiryPlan: HomeHelpReviewPlan = {
          ...realPlan,
          draft: { ...realPlan.draft, expiresAt: badDraftExpiry },
        };
        expect(
          await homeHelpAddressStepOf(tx, { currentConsent: async () => badExpiryPlan }, planKey, owner.memberId, start),
        ).toBe("AddressStepClosed");
      }

      const emptyRequesterPlan: HomeHelpReviewPlan = { ...realPlan, requesterId: "" };
      expect(await homeHelpAddressStepOf(tx, { currentConsent: async () => emptyRequesterPlan }, planKey, "", start)).toBe(
        "AddressStepClosed",
      );
    });
  });

  test("homeHelpAddressReply canonicalizes HTTP(S) origins, rejects malformed or unsafe origins fail-closed, and formats links from authoritative plan identity", async () => {
    const planKey = await approvedAndAcceptedPlan("00000000-0000-0000-0000-0000000000c3");
    const expectedLink = `https://ntwrk.app/home-help#${homeHelpPlanCode(planKey.id)}-${planKey.revision}`;

    await useApp(async tx => {
      const trailingSlash = await homeHelpAddressReply(tx, consents, planKey, owner.memberId, "  https://ntwrk.app///  ", start);
      expect(trailingSlash.link).toBe(expectedLink);
      expect(trailingSlash.body).toContain(expectedLink);
      expect(trailingSlash.body).not.toContain("//home-help#");

      const paddedUpperKey = { ...planKey, id: `  ${planKey.id.toUpperCase()}  ` };
      const canonicalizedReply = await homeHelpAddressReply(tx, consents, paddedUpperKey, owner.memberId, "https://ntwrk.app/", start);
      expect(canonicalizedReply.link).toBe(expectedLink);

      for (const loopbackOrigin of ["http://localhost:5101/", "http://127.0.0.1:5101/", "http://[::1]:5101/"]) {
        const expectedBase = loopbackOrigin.slice(0, -1);
        const devLocal = await homeHelpAddressReply(tx, consents, planKey, owner.memberId, loopbackOrigin, start);
        expect(devLocal.link).toBe(`${expectedBase}/home-help#${homeHelpPlanCode(planKey.id)}-${planKey.revision}`);
      }

      for (const badOrigin of [
        "",
        "   ",
        "/relative",
        "javascript:alert(1)",
        "ftp://ntwrk.app",
        "http://ntwrk.app",
        "http://ntwrk.app:8080/",
        "http://0.0.0.0:5101",
        "http://192.168.1.10:5101",
        "https://ntwrk.app.",
        "https://user:pass@ntwrk.app",
        "https://ntwrk.app/extra-path",
        "https://ntwrk.app?x=1",
        "https://ntwrk.app#frag",
        "https://ntwrk.app\u0000",
      ]) {
        const closed = await homeHelpAddressReply(tx, consents, planKey, owner.memberId, badOrigin, start);
        expect(closed.link).toBeUndefined();
        expect(closed.body).toBe(
          "The private address step for that home-help plan is not open. It opens only when everyone on the current plan agrees.",
        );
      }
    });
  });

  test("uppercase UUID keys resolve end-to-end across PostgreSQL submission, helper reveal status, revocation, and expiry", async () => {
    const planKey = await approvedAndAcceptedPlan("00000000-0000-0000-0000-0000000000d4");
    const upperKey: HomeHelpConsentKey = { ...planKey, id: planKey.id.toUpperCase() };

    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, owner.memberId, start))).toBe("RequesterAddsAddress");
    expect(homeHelpAddressStatus("RequesterAddsAddress")).toEqual({ role: "requester", addressSaved: false });
    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, helperA.memberId, start))).toBe("AddressStepClosed");

    expect(await useApp(tx => venue.submit(tx, owner, { ...planKey, address }))).toBe(true);
    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, owner.memberId, start))).toBe("RequesterAddressSaved");
    expect(homeHelpAddressStatus("RequesterAddressSaved")).toEqual({ role: "requester", addressSaved: true });
    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, helperA.memberId, start))).toBe("HelperReadsAddress");
    expect(homeHelpAddressStatus("HelperReadsAddress")).toEqual({ role: "helper", addressSaved: true });

    const helperReply = await useApp(tx => homeHelpAddressReply(tx, consents, upperKey, helperA.memberId, "https://ntwrk.app/", start));
    expect(helperReply.link).toBe(`https://ntwrk.app/home-help#${homeHelpPlanCode(planKey.id)}-${planKey.revision}`);
    expect(helperReply.body).not.toContain(address);

    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, helperA.memberId, draft.expiresAt))).toBe(
      "AddressStepClosed",
    );
    expect(await useApp(tx => venue.revoke(tx, owner, planKey))).toBe(true);
    expect(await useApp(tx => homeHelpAddressStepOf(tx, consents, upperKey, owner.memberId, start))).toBe("AddressStepClosed");
    expect(homeHelpAddressStatus("AddressStepClosed")).toBeUndefined();
  });
});
