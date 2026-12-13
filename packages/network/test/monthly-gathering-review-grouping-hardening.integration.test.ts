import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import type { StaffUser } from "../../../apps/observatory/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { rankGatheringInvitees } from "../service/monthly-gathering-rsvp.ts";
import { eligibleGatheringInvitees } from "../service/monthly-gathering-priority.ts";
import { handleMonthlyGatheringGrouping, type GatheringGroupingEvidence } from "../service/monthly-gathering-grouping.ts";
import { handleMonthlyGatheringInvitationReview } from "../service/monthly-gathering-invitation-review.ts";
import { NetworkService } from "../service/service.ts";

type InvitationReviewCtx = Parameters<typeof handleMonthlyGatheringInvitationReview>[2];
type GroupingCtx = Parameters<typeof handleMonthlyGatheringGrouping>[2];

const ADMIN_USER: StaffUser = {
  id: "staff@example.test",
  roles: ["admin"],
  grants: [{ role: "admin", app: "ntwrk" }],
  via: "sso",
};

async function createFixture(dbSuffix: string, memberCount: number) {
  const url = await migratedDb(dbSuffix);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const secret = `synthetic-review-grouping-hardening-${dbSuffix}`;
  const service = new NetworkService({
    url,
    clock,
    log: () => {},
    photoStorage: null,
    notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    tokens: "admin@ntwrk:ntwrk-admin,reviewer@ntwrk:ntwrk-reviewer,admin@friends:friends-admin",
    consoleToken: "ntwrk-admin",
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friends:nyc", matchingEnabled: false }],
  });
  let seq = 0;
  const turn = async (phone: string, text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      app: "ntwrk",
      from: phone,
      messageId: `hardening-${dbSuffix}-${++seq}`,
      text,
      channel: "blooio",
      transport: "imessage",
      receivedAt: clock.now(),
      to: null,
    };
    const body = JSON.stringify(input);
    const headers = await svcSign(secret, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }));
  };
  const staff = (path: string, payload?: object, token = "ntwrk-admin", staffId = "staff@example.test") =>
    service.fetch(new Request(`http://localhost${path}`, {
      method: payload ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "x-network-staff-id": staffId,
        ...(payload ? { "content-type": "application/json" } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    }));

  await service.start();
  const app = APPS.ntwrk;
  const people: { phone: string; personId: string; memberId: string }[] = [];
  for (let i = 0; i < memberCount; i++) {
    const phone = `+121255507${String(i).padStart(2, "0")}`;
    const invitation = await service.accounts.invite(app, phone);
    if (!invitation) throw new Error("Fixture invitation refused");
    const joined = await service.accounts.join(
      app,
      { e164: phone, personId: invitation.personId },
      { firstName: `Member${i}`, age: 29 + (i % 5), homeCity: "nyc", consent: { sms: true, wording: app.consent.text } },
    );
    if (!joined.ok) throw new Error(`Fixture join refused: ${joined.error}`);
    people.push({ phone, personId: invitation.personId, memberId: joined.membership.memberId });
    for (const text of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
      expect((await turn(phone, text)).status).toBe(200);
    }
  }
  const startsAt = Date.UTC(2026, 10, 21, 17);
  const created = await staff("/apps/ntwrk/gatherings", {
    month: "2026-11",
    venue: { kind: "curated", id: "mccarren-park" },
    startsAt,
    endsAt: startsAt + HOUR,
    capacity: 8,
  });
  expect(created.status).toBe(201);
  const { gathering: { id } } = await created.json() as { gathering: { id: string } };
  expect((await staff(`/apps/ntwrk/gatherings/${id}/review`, { revision: 0, decision: "approve" })).status).toBe(200);
  const rt = service.runtimes.get("ntwrk:nyc")!;

  const makeInvitationCtx = (overrides: Partial<InvitationReviewCtx> = {}): InvitationReviewCtx => ({
    app: rt.app,
    city: rt.city,
    staff: ADMIN_USER,
    now: () => clock.now(),
    scoped: run => rt.scoped(run),
    withRecommendation: async run => await rt.readState(net => run((tx, key, capacity) => {
      const now = clock.now();
      const ranked = rankGatheringInvitees(net.gatheringPriorityEvidence(now));
      return eligibleGatheringInvitees(tx, service.accounts, rt.app, key, ranked, capacity, now);
    })),
    ...overrides,
  });

  const makeGroupingCtx = (overrides: Partial<GroupingCtx> = {}): GroupingCtx => ({
    app: rt.app,
    city: rt.city,
    staff: ADMIN_USER,
    now: () => clock.now(),
    scoped: run => rt.scoped(run),
    accountsFor: () => service.accounts,
    withGroupingEvidence: async run => await rt.readState(net => run((ids, now) => net.gatheringGroupingEvidence(ids, now))),
    ...overrides,
  });

  const close = async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  };

  return { url, sql, clock, service, rt, people, id, startsAt, turn, staff, makeInvitationCtx, makeGroupingCtx, close };
}

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringInvitationReview snapshots context and StaffUser once, fails closed on revoked proxies, and rejects blank, NUL-byte, or control-character staff IDs",
  async () => {
    const fx = await createFixture("inv_rev_ctx", 3);
    try {
      const path = `/gatherings/${fx.id}/invitations/review`;
      const mkReq = (memberIds: string[]) => new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, memberIds }),
      });

      const revokedCtx = Proxy.revocable(fx.makeInvitationCtx(), {});
      revokedCtx.revoke();
      const resRevokedCtx = await handleMonthlyGatheringInvitationReview(mkReq([]), path, revokedCtx.proxy);
      expect(resRevokedCtx?.status).toBe(403);

      const revokedStaff = Proxy.revocable({ ...ADMIN_USER }, {});
      revokedStaff.revoke();
      const resRevokedStaff = await handleMonthlyGatheringInvitationReview(
        mkReq([]),
        path,
        fx.makeInvitationCtx({ staff: revokedStaff.proxy }),
      );
      expect(resRevokedStaff?.status).toBe(403);

      for (const badId of ["", "   ", "staff\u0000@example.test", "staff\u0007@example.test", "staff\n@example.test", "s".repeat(201)]) {
        const resBadStaff = await handleMonthlyGatheringInvitationReview(
          mkReq([]),
          path,
          fx.makeInvitationCtx({ staff: { ...ADMIN_USER, id: badId } }),
        );
        expect(resBadStaff?.status).toBe(403);
      }
      expect(await fx.sql`select count(*)::int as n from network.monthly_gathering_invitation_reviews where gathering_id=${fx.id}`).toEqual([{ n: 0 }]);

      let staffIdReads = 0;
      let grantsReads = 0;
      let appIdReads = 0;
      const toctouStaff = {
        get id() {
          staffIdReads += 1;
          return staffIdReads === 1 ? "single-read@example.test" : "mutated\u0000@example.test";
        },
        roles: ["admin"] as StaffUser["roles"],
        get grants() {
          grantsReads += 1;
          return grantsReads === 1 ? [{ role: "admin" as const, app: "ntwrk" }] : [{ role: "reviewer" as const, app: "ntwrk" }];
        },
        via: "sso" as const,
      };
      const toctouApp = new Proxy(fx.rt.app, {
        get(target, prop, receiver) {
          if (prop === "id") {
            appIdReads += 1;
            return appIdReads === 1 ? "ntwrk" : "friends";
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const resOk = await handleMonthlyGatheringInvitationReview(
        mkReq([]),
        path,
        fx.makeInvitationCtx({ app: toctouApp, staff: toctouStaff }),
      );
      expect(resOk?.status).toBe(200);
      expect(staffIdReads).toBe(1);
      expect(grantsReads).toBe(1);
      expect(appIdReads).toBe(1);
      expect(await resOk!.json()).toMatchObject({
        ok: true,
        replayed: false,
        review: { id: fx.id, revision: 1, count: 0, reviewedBy: "single-read@example.test" },
      });
      expect(await fx.sql`select actor,roles from network.staff_audit where target_id=${fx.id} and action='approve_monthly_gathering_invitees'`)
        .toEqual([{ actor: "single-read@example.test", roles: ["admin"] }]);
    } finally {
      await fx.close();
    }
  },
  120_000,
);

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringInvitationReview enforces canonical MEMBER_ID, fatal UTF-8 body decoding, and clean request URLs without invoking SQL",
  async () => {
    const fx = await createFixture("inv_rev_parse", 2);
    try {
      const path = `/gatherings/${fx.id}/invitations/review`;
      let scopedCalls = 0;
      const countingCtx = fx.makeInvitationCtx({
        scoped: async run => {
          scopedCalls += 1;
          return fx.rt.scoped(run);
        },
      });

      for (const badMemberId of [":leading-colon", ".leading-dot", "-leading-dash", "_leading-underscore", "member.with.dot"]) {
        const res = await handleMonthlyGatheringInvitationReview(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ revision: 1, memberIds: [badMemberId] }),
          }),
          path,
          countingCtx,
        );
        expect(res?.status).toBe(400);
        expect(await res!.json()).toEqual({ ok: false, error: "invalid_review" });
      }
      expect(scopedCalls).toBe(0);

      const invalidUtf8 = new Uint8Array([
        ...new TextEncoder().encode('{"revision":1,"memberIds":["m'),
        0xff,
        ...new TextEncoder().encode('"]}'),
      ]);
      const resUtf8 = await handleMonthlyGatheringInvitationReview(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: invalidUtf8,
        }),
        path,
        countingCtx,
      );
      expect(resUtf8?.status).toBe(400);
      expect(await resUtf8!.json()).toEqual({ ok: false, error: "invalid_request" });

      for (const badUrl of [
        `http://localhost${path}?unexpected=1`,
        `http://localhost${path}?app=friends`,
        `http://localhost${path}?city=sf`,
        `http://localhost${path}#frag`,
      ]) {
        const resUrl = await handleMonthlyGatheringInvitationReview(
          new Request(badUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ revision: 1, memberIds: [] }),
          }),
          path,
          countingCtx,
        );
        expect(resUrl?.status).toBe(400);
        expect(await resUrl!.json()).toEqual({ ok: false, error: "invalid_request" });
      }
      expect(scopedCalls).toBe(0);

      const resAllowedScopeParams = await handleMonthlyGatheringInvitationReview(
        new Request(`http://localhost${path}?app=ntwrk&city=nyc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: 1, memberIds: [] }),
        }),
        path,
        countingCtx,
      );
      expect(resAllowedScopeParams?.status).toBe(200);
      expect(scopedCalls).toBe(1);
    } finally {
      await fx.close();
    }
  },
  120_000,
);

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringInvitationReview rejects float, out-of-bounds, or regressed clocks, isolates recommendation key/output, and enforces active local SQL member eligibility",
  async () => {
    const fx = await createFixture("inv_rev_clock", 3);
    try {
      const path = `/gatherings/${fx.id}/invitations/review`;
      const priorityRes = await fx.staff(`/apps/ntwrk/gatherings/${fx.id}/priority?revision=1`);
      const { items: ranked } = await priorityRes.json() as { items: string[] };
      expect(ranked.length).toBeGreaterThanOrEqual(2);
      const chosen = [ranked[0]!];

      const mkReq = (memberIds = chosen) => new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1, memberIds }),
      });

      for (const badNow of [fx.clock.now() + 0.5, Number.NaN, -1, 253_402_300_800_000]) {
        const res = await handleMonthlyGatheringInvitationReview(
          mkReq(),
          path,
          fx.makeInvitationCtx({ now: () => badNow }),
        );
        expect(res?.status).toBe(409);
      }

      let tick = 0;
      const baseNow = fx.clock.now() + 5_000;
      const resRegressed = await handleMonthlyGatheringInvitationReview(
        mkReq(),
        path,
        fx.makeInvitationCtx({
          now: () => {
            tick += 1;
            return tick === 1 ? baseNow : baseNow - 1;
          },
        }),
      );
      expect(resRegressed?.status).toBe(409);

      const revokedList = Proxy.revocable([...ranked], {});
      revokedList.revoke();
      const resRevokedRec = await handleMonthlyGatheringInvitationReview(
        mkReq(),
        path,
        fx.makeInvitationCtx({
          withRecommendation: async run => run(async () => revokedList.proxy),
        }),
      );
      expect(resRevokedRec?.status).toBeGreaterThanOrEqual(409);

      const resDupRec = await handleMonthlyGatheringInvitationReview(
        mkReq(),
        path,
        fx.makeInvitationCtx({
          withRecommendation: async run => run(async () => [ranked[0]!, ranked[0]!]),
        }),
      );
      expect(resDupRec?.status).toBe(409);

      await fx.sql`update network.members set opted_out=true where app_id='ntwrk' and id=${chosen[0]!}`;
      const resOptedOut = await handleMonthlyGatheringInvitationReview(
        mkReq(),
        path,
        fx.makeInvitationCtx({
          withRecommendation: async run => run(async () => ranked),
        }),
      );
      expect(resOptedOut?.status).toBe(409);
      await fx.sql`update network.members set opted_out=false where app_id='ntwrk' and id=${chosen[0]!}`;

      const resMutatingKey = await handleMonthlyGatheringInvitationReview(
        mkReq(),
        path,
        fx.makeInvitationCtx({
          withRecommendation: async run => run(async (_tx, key) => {
            (key as { id: string; revision: number }).revision = 999;
            return ranked;
          }),
        }),
      );
      expect(resMutatingKey?.status).toBe(200);
      expect(await resMutatingKey!.json()).toMatchObject({
        ok: true,
        replayed: false,
        review: { id: fx.id, revision: 1, count: 1 },
      });
    } finally {
      await fx.close();
    }
  },
  120_000,
);

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringGrouping snapshots context, StaffUser, and Accounts once, fails closed on revoked proxies and malformed URLs, and rejects invalid staff IDs",
  async () => {
    const fx = await createFixture("grp_ctx", 3);
    try {
      for (const person of fx.people) {
        expect((await fx.turn(person.phone, `RSVP GATHERING ${fx.id} 1 YES WITH GROUPING`)).status).toBe(200);
      }
      const readPath = `/gatherings/${fx.id}/grouping`;
      const reviewPath = `${readPath}/review`;

      const revokedCtx = Proxy.revocable(fx.makeGroupingCtx(), {});
      revokedCtx.revoke();
      const resRevokedCtx = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        revokedCtx.proxy,
      );
      expect(resRevokedCtx?.status).toBe(403);

      for (const badId of ["", "   ", "op\u0000@example.test", "op\u001b@example.test", "op\r\n@example.test", "o".repeat(201)]) {
        const resBadStaff = await handleMonthlyGatheringGrouping(
          new Request(`http://localhost${readPath}?revision=1`),
          readPath,
          fx.makeGroupingCtx({ staff: { ...ADMIN_USER, id: badId } }),
        );
        expect(resBadStaff?.status).toBe(403);
      }

      const relativeReq = { method: "GET", url: `${readPath}?revision=1`, headers: new Headers(), body: null } as unknown as Request;
      const resRelative = await handleMonthlyGatheringGrouping(relativeReq, readPath, fx.makeGroupingCtx());
      expect(resRelative?.status).toBe(400);
      expect(await resRelative!.json()).toEqual({ ok: false, error: "invalid_request" });

      for (const badReadUrl of [
        `http://localhost${readPath}?revision=1&unexpected=1`,
        `http://localhost${readPath}?revision=1&app=friends`,
        `http://localhost${readPath}?revision=1#frag`,
      ]) {
        const resUrl = await handleMonthlyGatheringGrouping(new Request(badReadUrl), readPath, fx.makeGroupingCtx());
        expect(resUrl?.status).toBe(400);
        expect(await resUrl!.json()).toEqual({ ok: false, error: "invalid_request" });
      }

      const revokedAccounts = Proxy.revocable(fx.service.accounts, {});
      revokedAccounts.revoke();
      const resRevokedAccounts = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx({ accountsFor: () => revokedAccounts.proxy }),
      );
      expect(resRevokedAccounts?.status).toBe(503);

      let staffIdReads = 0;
      let grantsReads = 0;
      const toctouStaff = {
        get id() {
          staffIdReads += 1;
          return staffIdReads === 1 ? "grouping-admin@example.test" : "hijacked\u0000@example.test";
        },
        roles: ["admin"] as StaffUser["roles"],
        get grants() {
          grantsReads += 1;
          return grantsReads === 1 ? [{ role: "admin" as const, app: "ntwrk" }] : [];
        },
        via: "sso" as const,
      };
      const previewRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1&app=ntwrk&city=nyc`),
        readPath,
        fx.makeGroupingCtx({ staff: toctouStaff }),
      );
      expect(previewRes?.status).toBe(200);
      expect(staffIdReads).toBe(1);
      expect(grantsReads).toBe(1);
      const preview = await previewRes!.json() as { fingerprint: string; groups: string[][] };
      expect(preview.groups).toHaveLength(1);

      const badPostUrl = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${reviewPath}?extra=1`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: 1, fingerprint: preview.fingerprint }),
        }),
        reviewPath,
        fx.makeGroupingCtx(),
      );
      expect(badPostUrl?.status).toBe(400);
      expect(await badPostUrl!.json()).toEqual({ ok: false, error: "invalid_request" });
    } finally {
      await fx.close();
    }
  },
  120_000,
);

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringGrouping fails closed on sparse or revoked GatheringGroupingEvidence and computes order-independent conservative pair weights",
  async () => {
    const fx = await createFixture("grp_evidence", 4);
    try {
      for (const person of fx.people) {
        expect((await fx.turn(person.phone, `RSVP GATHERING ${fx.id} 1 YES WITH GROUPING`)).status).toBe(200);
      }
      const readPath = `/gatherings/${fx.id}/grouping`;
      const ids = fx.people.map(p => p.memberId).sort();
      const [a, b, c, d] = ids as [string, string, string, string];

      const sparsePairs = new Array(1) as GatheringGroupingEvidence["pairs"];
      const resSparse = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx({
          withGroupingEvidence: async run => run(() => ({ members: ids, pairs: sparsePairs })),
        }),
      );
      expect(resSparse?.status).toBe(503);

      const revokedEvidence = Proxy.revocable<GatheringGroupingEvidence>({ members: ids, pairs: [] }, {});
      revokedEvidence.revoke();
      const resRevoked = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx({
          withGroupingEvidence: async run => run(() => revokedEvidence.proxy),
        }),
      );
      expect(resRevoked?.status).toBe(503);
      expect(await fx.sql`select count(*)::int as n from network.staff_audit where target_id=${fx.id} and action='read_monthly_gathering_grouping'`)
        .toEqual([{ n: 0 }]);

      const basePairs = [
        { first: a, second: c, value: 5 },
        { first: b, second: c, value: 5 },
        { first: a, second: d, value: 4 },
        { first: b, second: d, value: 4 },
        { first: c, second: d, value: 4 },
      ];
      const forwardPairs = [...basePairs, { first: a, second: b, value: 9 }, { first: b, second: a, value: 1 }];
      const reversePairs = [...basePairs, { first: b, second: a, value: 1 }, { first: a, second: b, value: 9 }];

      const resForward = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx({
          withGroupingEvidence: async run => run(() => ({ members: ids, pairs: forwardPairs })),
        }),
      );
      const resReverse = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx({
          withGroupingEvidence: async run => run(() => ({ members: ids, pairs: reversePairs })),
        }),
      );
      expect(resForward?.status).toBe(200);
      expect(resReverse?.status).toBe(200);
      const bodyForward = await resForward!.json() as { fingerprint: string; groups: string[][] };
      const bodyReverse = await resReverse!.json() as { fingerprint: string; groups: string[][] };
      expect(bodyForward.groups).toEqual(bodyReverse.groups);
      expect(bodyForward.fingerprint).toEqual(bodyReverse.fingerprint);
    } finally {
      await fx.close();
    }
  },
  120_000,
);

test.skipIf(!pgAvailable)(
  "handleMonthlyGatheringGrouping rejects float or non-monotonic clocks and prevents PostgreSQL 23514 superseded_at constraint crashes under wall-clock skew",
  async () => {
    const fx = await createFixture("grp_clock", 5);
    try {
      for (const person of fx.people) {
        expect((await fx.turn(person.phone, `RSVP GATHERING ${fx.id} 1 YES WITH GROUPING`)).status).toBe(200);
      }
      const readPath = `/gatherings/${fx.id}/grouping`;
      const reviewPath = `${readPath}/review`;

      for (const badNow of [fx.clock.now() + 0.5, Number.NaN, -1, 253_402_300_800_000]) {
        const resRead = await handleMonthlyGatheringGrouping(
          new Request(`http://localhost${readPath}?revision=1`),
          readPath,
          fx.makeGroupingCtx({ now: () => badNow }),
        );
        expect(resRead?.status).toBe(404);
      }

      fx.clock.advance(20 * MINUTE);
      const approvedAtT1 = fx.clock.now();
      const firstPreviewRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx(),
      );
      expect(firstPreviewRes?.status).toBe(200);
      const firstPreview = await firstPreviewRes!.json() as { fingerprint: string };

      const firstApproveRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${reviewPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: 1, fingerprint: firstPreview.fingerprint }),
        }),
        reviewPath,
        fx.makeGroupingCtx({ app: { ...APPS.ntwrk, joinMode: "waitlist" } }),
      );
      expect(firstApproveRes?.status).toBe(200);
      expect(await firstApproveRes!.json()).toMatchObject({ ok: true, replayed: false });

      const regressedExactReplayRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${reviewPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: 1, fingerprint: firstPreview.fingerprint }),
        }),
        reviewPath,
        fx.makeGroupingCtx({
          app: { ...APPS.ntwrk, joinMode: "waitlist" },
          now: () => approvedAtT1 - 1_000,
        }),
      );
      expect(regressedExactReplayRes?.status).toBe(200);
      expect(await regressedExactReplayRes!.json()).toMatchObject({
        ok: true,
        replayed: true,
        review: { fingerprint: firstPreview.fingerprint, reviewedAt: approvedAtT1 },
      });

      const blockedPair = fx.people.slice(0, 2).map(p => p.memberId).sort();
      await fx.rt.unitOfWork(net => {
        const state = net.exportState();
        net.importState({ ...state, blocks: [...state.blocks, blockedPair.join("|")] });
      });

      const secondPreviewRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${readPath}?revision=1`),
        readPath,
        fx.makeGroupingCtx(),
      );
      expect(secondPreviewRes?.status).toBe(200);
      const secondPreview = await secondPreviewRes!.json() as { fingerprint: string; approved: boolean };
      expect(secondPreview.approved).toBe(false);

      const skewedBeforePreviousApproval = approvedAtT1 - 1_000;
      const skewedApproveRes = await handleMonthlyGatheringGrouping(
        new Request(`http://localhost${reviewPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: 1, fingerprint: secondPreview.fingerprint }),
        }),
        reviewPath,
        fx.makeGroupingCtx({ now: () => skewedBeforePreviousApproval }),
      );
      expect(skewedApproveRes?.status).toBe(409);
      expect(await skewedApproveRes!.json()).toEqual({ ok: false, error: "gathering_grouping_review_conflict" });

      expect(await fx.sql`select fingerprint,superseded_at from network.monthly_gathering_grouping_reviews where gathering_id=${fx.id}`)
        .toEqual([{ fingerprint: firstPreview.fingerprint, superseded_at: null }]);
    } finally {
      await fx.close();
    }
  },
  120_000,
);
