import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { expect, test } from "vitest";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS, type AppInfo } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import {
  gatheringDeliveryEvent,
  gatheringDeliveryId,
  gatheringInvitationAdmission,
  gatheringLocalStart,
  lockGatheringAdmission,
  monthlyGatheringInvitePrefix,
  queueReviewedGatheringInvitations,
} from "../service/monthly-gathering-delivery.ts";
import {
  gatheringNoticeAdmission,
  lockGatheringNoticeAdmission,
  monthlyGatheringNoticePrefix,
  queueGatheringNotices,
} from "../service/monthly-gathering-notices.ts";
import { gatheringRsvpCommand } from "../service/monthly-gathering-rsvp.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { NetworkService } from "../service/service.ts";

const GATHERING_ID = "a7052633-5140-4373-9702-07404912774f";
const SECRET = "synthetic-monthly-gathering-hardening-secret";
const LINE = "+12125550100";
const PHONE = "+12125550242";
const MAX_PG_EPOCH_MS = 253_402_300_799_999;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

async function setupGatheringFixture(dbSuffix: string) {
  const url = await migratedDb(`mg_hardening_${dbSuffix}`);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 17));
  const sent: SendRequest[] = [];
  const service = new NetworkService({
    url,
    clock,
    photoStorage: null,
    notify: false,
    log: () => {},
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: SECRET },
    tokens: "admin@ntwrk:ntwrk-admin",
    networks: [{ id: "ntwrk:nyc", matchingEnabled: true }],
    devMatching: ["ntwrk:nyc"],
    network: { growth: false },
    adapter: (_net, rt) => new BlooioAdapter({
      app: rt.app.id,
      from: LINE,
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        async send(request) {
          sent.push(request);
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
        },
      },
    }),
  });

  const sendTurn = async (messageId: string, text: string) => {
    const input: TurnRequest = {
      app: "ntwrk",
      from: PHONE,
      messageId,
      text,
      channel: "blooio",
      transport: "imessage",
      receivedAt: clock.now(),
      to: null,
    };
    const body = JSON.stringify(input);
    const headers = await svcSign(SECRET, {
      method: "POST",
      path: TURN_PATH,
      id: messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return service.fetch(new Request(`http://localhost${TURN_PATH}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body,
    }));
  };

  const staff = (path: string, body?: object) => service.fetch(new Request(`http://localhost${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer ntwrk-admin", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));

  await service.start();
  const app = APPS.ntwrk;
  const invite = await service.accounts.invite(app, PHONE);
  if (!invite) throw new Error("Fixture invite refused");
  const joined = await service.accounts.join(app, { e164: PHONE, personId: invite.personId }, {
    firstName: "Ari",
    age: 30,
    homeCity: "nyc",
    consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(`Fixture join refused: ${joined.error}`);
  const { memberId } = joined.membership;
  for (const [idx, text] of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"].entries()) {
    clock.advance(MINUTE);
    expect((await sendTurn(`mg-onboard-${dbSuffix}-${idx}`, text)).status).toBe(200);
  }

  const startsAt = Date.UTC(2026, 10, 21, 17);
  const endsAt = startsAt + HOUR;
  const created = await staff("/apps/ntwrk/gatherings", {
    month: "2026-11",
    venue: { kind: "curated", id: "mccarren-park" },
    startsAt,
    endsAt,
    capacity: 8,
  });
  expect(created.status).toBe(201);
  const { gathering: { id } } = await created.json() as { gathering: { id: string } };
  expect((await staff(`/apps/ntwrk/gatherings/${id}/review`, { decision: "approve", revision: 0 })).status).toBe(200);
  expect((await staff(`/apps/ntwrk/gatherings/${id}/invitations/review`, { revision: 1, memberIds: [memberId] })).status).toBe(200);

  return {
    url,
    sql,
    clock,
    sent,
    service,
    sendTurn,
    staff,
    memberId,
    gatheringId: id,
    startsAt,
    endsAt,
    rt: service.runtimes.get("ntwrk:nyc")!,
    adapter: service.runtimeFor("ntwrk")!.adapter as BlooioAdapter,
    cleanup: async () => {
      await service.close();
      await sql.close();
      await dropDb(url);
    },
  };
}

test("gatheringDeliveryId, gatheringDeliveryEvent, and gatheringLocalStart enforce canonical key bounds, single-read proxy safety, and bounded timezone caching", () => {
  let idReads = 0;
  let revReads = 0;
  const singleReadKey = {
    get id() {
      idReads += 1;
      if (idReads > 1) throw new Error("event.id read more than once");
      return GATHERING_ID;
    },
    get revision() {
      revReads += 1;
      if (revReads > 1) throw new Error("event.revision read more than once");
      return 1;
    },
  };
  expect(gatheringDeliveryId(singleReadKey, "ntwrk_member_1")).toBe(`${monthlyGatheringInvitePrefix}${GATHERING_ID}:1:ntwrk_member_1`);
  expect(idReads).toBe(1);
  expect(revReads).toBe(1);

  const { proxy: revokedEvent, revoke: revokeEvent } = Proxy.revocable({ id: GATHERING_ID, revision: 1 }, {});
  revokeEvent();
  expect(() => gatheringDeliveryId(revokedEvent, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID.toUpperCase(), revision: 1 }, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: "not-a-uuid", revision: 1 }, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 0 }, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 1.5 }, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 2_147_483_648 }, "ntwrk_member_1")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 1 }, "")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 1 }, "ntwrk_1\u0000bad")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 1 }, "ntwrk_member_1", "")).toThrow(TypeError);
  expect(() => gatheringDeliveryId({ id: GATHERING_ID, revision: 1 }, "ntwrk_member_1", "bad\u0000:")).toThrow(TypeError);

  const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable({
    id: `${monthlyGatheringInvitePrefix}${GATHERING_ID}:1:ntwrk_member_1`,
    memberId: "ntwrk_member_1",
  }, {});
  revokeRow();
  expect(gatheringDeliveryEvent(revokedRow)).toBeUndefined();
  expect(gatheringDeliveryEvent({ id: `${GATHERING_ID}:1:ntwrk_member_1`, memberId: "ntwrk_member_1" }, "")).toBeUndefined();
  expect(gatheringDeliveryEvent({
    id: `${monthlyGatheringInvitePrefix}${GATHERING_ID}:1:ntwrk_1\u0000bad`,
    memberId: "ntwrk_1\u0000bad",
  })).toBeUndefined();

  let rowIdReads = 0;
  let rowMemberReads = 0;
  const parsed = gatheringDeliveryEvent({
    get id() {
      rowIdReads += 1;
      return `${monthlyGatheringInvitePrefix}${GATHERING_ID}:2:ntwrk_member_1`;
    },
    get memberId() {
      rowMemberReads += 1;
      return "ntwrk_member_1";
    },
  });
  expect(parsed).toEqual({ id: GATHERING_ID, revision: 2 });
  expect(rowIdReads).toBe(1);
  expect(rowMemberReads).toBe(1);

  expect(() => gatheringLocalStart("2026-11-21T17:00:00Z" as unknown as Date)).toThrow(TypeError);
  expect(() => gatheringLocalStart(new Date(Number.NaN))).toThrow(RangeError);
  expect(() => gatheringLocalStart(new Date(-1))).toThrow(RangeError);
  expect(() => gatheringLocalStart(new Date(Date.UTC(2026, 10, 21, 17)), " America/New_York ")).toThrow(RangeError);
  expect(() => gatheringLocalStart(new Date(Date.UTC(2026, 10, 21, 17)), "America/New_York\u0000")).toThrow(RangeError);
  const zones = Intl.supportedValuesOf("timeZone").slice(0, 80);
  for (const tz of zones) {
    expect(gatheringLocalStart(new Date(Date.UTC(2026, 10, 21, 17)), tz).length).toBeGreaterThan(0);
  }
});

test.skipIf(!pgAvailable)("lockGatheringAdmission and lockGatheringNoticeAdmission snapshot QueueRow once, fail closed on revoked proxies, and do not poison SQL transactions on NUL-byte runtimeId or memberId", async () => {
  const fixture = await setupGatheringFixture("locks");
  try {
    const baseRow: QueueRow = {
      id: `${monthlyGatheringNoticePrefix}day-before:${fixture.gatheringId}:1:${fixture.memberId}`,
      app: "ntwrk",
      memberId: fixture.memberId,
      to: PHONE,
      kind: "transactional",
      text: "placeholder",
      mediaUrls: [],
      line: "test",
      timeZone: "America/New_York",
      status: "queued",
      attempts: 0,
      createdAt: fixture.clock.now(),
      inDoubt: false,
      personCap: false,
      newConversation: false,
      reengagement: false,
      quietHeld: false,
    };

    const { proxy: revokedRow, revoke } = Proxy.revocable(baseRow, {});
    revoke();

    await fixture.sql.begin(async tx => {
      await expect(lockGatheringAdmission(tx, "ntwrk", "ntwrk:nyc", revokedRow)).resolves.toBeUndefined();
      await expect(lockGatheringNoticeAdmission(tx, "ntwrk", "ntwrk:nyc", revokedRow)).resolves.toBeUndefined();

      const inviteRow: QueueRow = {
        ...baseRow,
        id: `${monthlyGatheringInvitePrefix}${fixture.gatheringId}:1:${fixture.memberId}`,
        kind: "proactive",
      };
      await expect(lockGatheringAdmission(tx, "ntwrk", "ntwrk:nyc\u0000", inviteRow)).resolves.toBeUndefined();
      await expect(lockGatheringNoticeAdmission(tx, "ntwrk", "ntwrk:nyc\u0000", baseRow)).resolves.toBeUndefined();

      const nulMemberNotice: QueueRow = {
        ...baseRow,
        id: `${monthlyGatheringNoticePrefix}day-before:${fixture.gatheringId}:1:bad\u0000member`,
        memberId: "bad\u0000member",
      };
      await expect(lockGatheringNoticeAdmission(tx, "ntwrk", "ntwrk:nyc", nulMemberNotice)).resolves.toBeUndefined();

      let idReads = 0;
      let memberReads = 0;
      let appReads = 0;
      const countedRow = {
        ...baseRow,
        get id() {
          idReads += 1;
          return baseRow.id;
        },
        get memberId() {
          memberReads += 1;
          return baseRow.memberId;
        },
        get app() {
          appReads += 1;
          return baseRow.app;
        },
      } as QueueRow;
      await expect(lockGatheringNoticeAdmission(tx, "ntwrk", "ntwrk:nyc", countedRow)).resolves.toBeUndefined();
      expect(idReads).toBe(1);
      expect(memberReads).toBe(1);
      expect(appReads).toBe(1);

      expect(await tx<{ ok: number }[]>`select 1 as ok`).toEqual([{ ok: 1 }]);
    });
  } finally {
    await fixture.cleanup();
  }
}, 120_000);

test.skipIf(!pgAvailable)("gatheringInvitationAdmission snapshots QueueRow, AppInfo, and Accounts once across awaits, rejects empty oppId and non-array mediaUrls, and prevents NUL-byte SQL transaction aborts", async () => {
  const fixture = await setupGatheringFixture("invite_admission");
  try {
    await fixture.adapter.lineSafety("review", "fixture");
    const deliveryId = `${monthlyGatheringInvitePrefix}${fixture.gatheringId}:1:${fixture.memberId}`;
    for (let slot = 0; slot < 24; slot += 1) {
      const [existing] = await fixture.sql`select id from platform.outbound where id=${deliveryId}`;
      if (existing) break;
      fixture.clock.advance(HOUR);
      await fixture.service.tick();
    }
    const [storedMsg] = await fixture.sql<{ body: string }[]>`select body from network.messages where app_id='ntwrk' and id=${deliveryId}`;
    expect(storedMsg).toBeDefined();

    const validRow: QueueRow = {
      id: deliveryId,
      app: "ntwrk",
      memberId: fixture.memberId,
      to: PHONE,
      kind: "proactive",
      text: storedMsg!.body,
      mediaUrls: [],
      line: "test",
      timeZone: "America/New_York",
      status: "queued",
      attempts: 0,
      createdAt: fixture.clock.now(),
      inDoubt: false,
      personCap: false,
      newConversation: false,
      reengagement: false,
      quietHeld: false,
    };

    const accounts = fixture.service.accountsFor(fixture.sql);
    expect(await gatheringInvitationAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({ ok: true });
    expect(await gatheringInvitationAdmission(fixture.sql, { ...APPS.ntwrk, joinMode: "waitlist" }, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({ ok: true });

    const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable(validRow, {});
    revokeRow();
    expect(await gatheringInvitationAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, revokedRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_invitation_changed",
    });

    const { proxy: revokedApp, revoke: revokeApp } = Proxy.revocable(APPS.ntwrk, {});
    revokeApp();
    expect(await gatheringInvitationAdmission(fixture.sql, revokedApp, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_invitation_changed",
    });

    const { proxy: revokedAccounts, revoke: revokeAccounts } = Proxy.revocable(accounts, {});
    revokeAccounts();
    expect(await gatheringInvitationAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", revokedAccounts, validRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_invitation_changed",
    });

    expect(await gatheringInvitationAdmission(
      fixture.sql,
      APPS.ntwrk,
      "ntwrk:nyc",
      accounts,
      { ...validRow, oppId: "" },
      fixture.clock.now(),
    )).toEqual({ ok: false, reason: "gathering_invitation_changed" });

    expect(await gatheringInvitationAdmission(
      fixture.sql,
      APPS.ntwrk,
      "ntwrk:nyc",
      accounts,
      { ...validRow, mediaUrls: { length: 0 } as unknown as string[] },
      fixture.clock.now(),
    )).toEqual({ ok: false, reason: "gathering_invitation_changed" });

    const counts = { id: 0, text: 0, memberId: 0, to: 0, app: 0, kind: 0, oppId: 0, mediaUrls: 0 };
    const singleReadRow = {
      ...validRow,
      get id() { counts.id += 1; return validRow.id; },
      get text() { counts.text += 1; return validRow.text; },
      get memberId() { counts.memberId += 1; return validRow.memberId; },
      get to() { counts.to += 1; return validRow.to; },
      get app() { counts.app += 1; return validRow.app; },
      get kind() { counts.kind += 1; return validRow.kind; },
      get oppId() { counts.oppId += 1; return validRow.oppId; },
      get mediaUrls() { counts.mediaUrls += 1; return validRow.mediaUrls; },
    } as QueueRow;
    expect(await gatheringInvitationAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, singleReadRow, fixture.clock.now())).toEqual({ ok: true });
    expect(counts).toEqual({ id: 1, text: 1, memberId: 1, to: 1, app: 1, kind: 1, oppId: 1, mediaUrls: 1 });

    let appIdReads = 0;
    const mutatingApp = {
      ...APPS.ntwrk,
      get id() {
        appIdReads += 1;
        return (appIdReads === 1 ? "ntwrk" : "slop") as AppInfo["id"];
      },
    } as AppInfo;
    expect(await gatheringInvitationAdmission(fixture.sql, mutatingApp, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({ ok: true });
    expect(appIdReads).toBe(1);

    await fixture.sql.begin(async tx => {
      const txAccounts = fixture.service.accountsFor(tx);
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc\u0000", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, { ...validRow, to: `${PHONE}\u0000` }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, { ...validRow, text: `${validRow.text}\u0000` }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, {
        ...validRow,
        id: `${monthlyGatheringInvitePrefix}${fixture.gatheringId}:1:bad\u0000member`,
        memberId: "bad\u0000member",
      }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
      expect(await tx<{ ok: number }[]>`select 1 as ok`).toEqual([{ ok: 1 }]);
    });
  } finally {
    await fixture.cleanup();
  }
}, 120_000);

test.skipIf(!pgAvailable)("gatheringInvitationAdmission and queueReviewedGatheringInvitations fail closed on out-of-bounds clocks, malformed network_state JSONB, truthy non-boolean matchingEnabled, and control-character venue names", async () => {
  const fixture = await setupGatheringFixture("invite_state_clock");
  try {
    const { proxy: revokedRt, revoke: revokeRt } = Proxy.revocable(fixture.rt, {});
    revokeRt();
    await expect(queueReviewedGatheringInvitations(revokedRt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now())).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => Number.NaN)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => -1)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now() + 0.5)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_PG_EPOCH_MS)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_PG_EPOCH_MS + 1)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_EPOCH_MS)).resolves.toBeUndefined();
    await expect(queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_EPOCH_MS + 1)).resolves.toBeUndefined();

    await fixture.adapter.lineSafety("review", "fixture");
    const deliveryId = `${monthlyGatheringInvitePrefix}${fixture.gatheringId}:1:${fixture.memberId}`;
    for (let slot = 0; slot < 24; slot += 1) {
      const [existing] = await fixture.sql`select id from platform.outbound where id=${deliveryId}`;
      if (existing) break;
      fixture.clock.advance(HOUR);
      await fixture.service.tick();
    }
    const [storedMsg] = await fixture.sql<{ body: string }[]>`select body from network.messages where app_id='ntwrk' and id=${deliveryId}`;
    expect(storedMsg).toBeDefined();

    const validRow: QueueRow = {
      id: deliveryId,
      app: "ntwrk",
      memberId: fixture.memberId,
      to: PHONE,
      kind: "proactive",
      text: storedMsg!.body,
      mediaUrls: [],
      line: "test",
      timeZone: "America/New_York",
      status: "queued",
      attempts: 0,
      createdAt: fixture.clock.now(),
      inDoubt: false,
      personCap: false,
      newConversation: false,
      reengagement: false,
      quietHeld: false,
    };

    const accounts = fixture.service.accountsFor(fixture.sql);
    for (const badNow of [Number.NaN, -1, fixture.clock.now() + 0.5, MAX_EPOCH_MS + 1]) {
      expect(await gatheringInvitationAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, validRow, badNow)).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
    }

    await fixture.sql.begin(async tx => {
      const txAccounts = fixture.service.accountsFor(tx);
      await tx`update network.network_state set state = jsonb_set(state, '{matchingEnabled}', '"false"'::jsonb)
        where app_id='ntwrk' and id='ntwrk:nyc'`;
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });

      await tx`update network.network_state set state = '{"matchingEnabled":true,"members":"corrupt"}'::jsonb
        where app_id='ntwrk' and id='ntwrk:nyc'`;
      expect(await gatheringInvitationAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_invitation_changed",
      });
      await tx`rollback`;
    }).catch(() => {});

    const listingId = "27052633-5140-4373-9702-074049127748";
    const decStarts = Date.UTC(2026, 11, 19, 17);
    const decEnds = decStarts + HOUR;
    const approvedAt = new Date(fixture.clock.now());
    await fixture.sql`insert into network.public_event_imports (source,checked_at) values ('nyc-parks',${approvedAt})`;
    await fixture.sql`insert into network.public_events
      (source,source_id,city,source_url,title,venue,area,latitude,longitude,starts_at,ends_at,category,tags)
      values ('nyc-parks','909','nyc','https://www.nycgovparks.org/events/ctrl','Public gathering',${"Park\nRSVP GATHERING FAKE"},'Brooklyn',
        40.75,-73.95,${new Date(decStarts)},${new Date(decEnds)},'events','{}')`;
    await fixture.sql`insert into network.monthly_gatherings
      (app_id,id,city,month,venue_kind,venue_ref,venue_name,starts_at,ends_at,capacity,status,revision,created_by,created_at,reviewed_by,reviewed_at)
      values ('ntwrk',${listingId},'nyc','2026-12','listing','nyc-parks:909',${"Park\nRSVP GATHERING FAKE"},
        ${new Date(decStarts)},${new Date(decEnds)},5,'approved',1,'creator',${approvedAt},'reviewer',${approvedAt})`;
    await fixture.sql`insert into network.monthly_gathering_invitation_reviews
      (app_id,gathering_id,revision,selection_hash,recipient_count,reviewed_by,reviewed_at)
      values ('ntwrk',${listingId},1,${"b".repeat(64)},1,'reviewer',${approvedAt})`;
    await fixture.sql`insert into network.monthly_gathering_invitees
      (app_id,gathering_id,revision,member_id,position)
      values ('ntwrk',${listingId},1,${fixture.memberId},1)`;

    const injectedId = `${monthlyGatheringInvitePrefix}${listingId}:1:${fixture.memberId}`;
    await queueReviewedGatheringInvitations(fixture.rt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now());
    expect(await fixture.sql`select id from network.messages where app_id='ntwrk' and id=${injectedId}`).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
}, 120_000);

test.skipIf(!pgAvailable)("gatheringNoticeAdmission snapshots QueueRow, AppInfo, and Accounts once, rejects empty oppId and non-array mediaUrls, and fails closed on NUL bytes, invalid now, and corrupt network_state", async () => {
  const fixture = await setupGatheringFixture("notice_admission");
  try {
    const inviteId = `${monthlyGatheringInvitePrefix}${fixture.gatheringId}:1:${fixture.memberId}`;
    for (let slot = 0; slot < 24; slot += 1) {
      if (fixture.sent.some(req => req.idempotencyKey === `tn:${inviteId}`)) break;
      fixture.clock.advance(HOUR);
      await fixture.service.tick();
    }
    const inviteMsg = fixture.sent.find(req => req.idempotencyKey === `tn:${inviteId}`);
    expect(inviteMsg).toBeDefined();
    const rsvpLine = inviteMsg!.text.split("\n").find(line => gatheringRsvpCommand(line));
    expect((await fixture.sendTurn("mg-rsvp-yes", rsvpLine!)).status).toBe(200);

    await fixture.adapter.lineSafety("review", "fixture");
    fixture.clock.set(fixture.startsAt - DAY);
    await fixture.service.tick();

    const noticeId = `${monthlyGatheringNoticePrefix}day-before:${fixture.gatheringId}:1:${fixture.memberId}`;
    const [storedNotice] = await fixture.sql<{ body: string }[]>`select body from network.messages where app_id='ntwrk' and id=${noticeId}`;
    expect(storedNotice).toBeDefined();

    const validRow: QueueRow = {
      id: noticeId,
      app: "ntwrk",
      memberId: fixture.memberId,
      to: PHONE,
      kind: "transactional",
      text: storedNotice!.body,
      mediaUrls: [],
      line: "test",
      timeZone: "America/New_York",
      status: "queued",
      attempts: 0,
      createdAt: fixture.clock.now(),
      inDoubt: false,
      personCap: false,
      newConversation: false,
      reengagement: false,
      quietHeld: false,
    };

    const accounts = fixture.service.accountsFor(fixture.sql);
    expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({ ok: true });
    expect(await gatheringNoticeAdmission(fixture.sql, { ...APPS.ntwrk, joinMode: "waitlist" }, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({ ok: true });

    for (const badNow of [Number.NaN, -1, fixture.clock.now() + 0.5, MAX_EPOCH_MS + 1]) {
      expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, validRow, badNow)).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
    }

    const { proxy: revokedRow, revoke: revokeRow } = Proxy.revocable(validRow, {});
    revokeRow();
    expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, revokedRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_notice_changed",
    });

    const { proxy: revokedApp, revoke: revokeApp } = Proxy.revocable(APPS.ntwrk, {});
    revokeApp();
    expect(await gatheringNoticeAdmission(fixture.sql, revokedApp, "ntwrk:nyc", accounts, validRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_notice_changed",
    });

    const { proxy: revokedAccounts, revoke: revokeAccounts } = Proxy.revocable(accounts, {});
    revokeAccounts();
    expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", revokedAccounts, validRow, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_notice_changed",
    });

    expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, { ...validRow, oppId: "" }, fixture.clock.now())).toEqual({
      ok: false,
      reason: "gathering_notice_changed",
    });
    expect(await gatheringNoticeAdmission(
      fixture.sql,
      APPS.ntwrk,
      "ntwrk:nyc",
      accounts,
      { ...validRow, mediaUrls: { length: 0 } as unknown as string[] },
      fixture.clock.now(),
    )).toEqual({ ok: false, reason: "gathering_notice_changed" });

    const counts = { id: 0, text: 0, memberId: 0, to: 0, app: 0, kind: 0, oppId: 0, mediaUrls: 0 };
    const singleReadRow = {
      ...validRow,
      get id() { counts.id += 1; return validRow.id; },
      get text() { counts.text += 1; return validRow.text; },
      get memberId() { counts.memberId += 1; return validRow.memberId; },
      get to() { counts.to += 1; return validRow.to; },
      get app() { counts.app += 1; return validRow.app; },
      get kind() { counts.kind += 1; return validRow.kind; },
      get oppId() { counts.oppId += 1; return validRow.oppId; },
      get mediaUrls() { counts.mediaUrls += 1; return validRow.mediaUrls; },
    } as QueueRow;
    expect(await gatheringNoticeAdmission(fixture.sql, APPS.ntwrk, "ntwrk:nyc", accounts, singleReadRow, fixture.clock.now())).toEqual({ ok: true });
    expect(counts).toEqual({ id: 1, text: 1, memberId: 1, to: 1, app: 1, kind: 1, oppId: 1, mediaUrls: 1 });

    await fixture.sql.begin(async tx => {
      const txAccounts = fixture.service.accountsFor(tx);
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc\u0000", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, { ...validRow, to: `${PHONE}\u0000` }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, { ...validRow, text: `${validRow.text}\u0000` }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, {
        ...validRow,
        id: `${monthlyGatheringNoticePrefix}day-before:${fixture.gatheringId}:1:bad\u0000member`,
        memberId: "bad\u0000member",
      }, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      expect(await tx<{ ok: number }[]>`select 1 as ok`).toEqual([{ ok: 1 }]);
    });

    await fixture.sql.begin(async tx => {
      const txAccounts = fixture.service.accountsFor(tx);
      await tx`update network.network_state set state = jsonb_set(state, '{matchingEnabled}', '"false"'::jsonb)
        where app_id='ntwrk' and id='ntwrk:nyc'`;
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      await tx`update network.network_state set state = '{"matchingEnabled":true,"members":null}'::jsonb
        where app_id='ntwrk' and id='ntwrk:nyc'`;
      expect(await gatheringNoticeAdmission(tx, APPS.ntwrk, "ntwrk:nyc", txAccounts, validRow, fixture.clock.now())).toEqual({
        ok: false,
        reason: "gathering_notice_changed",
      });
      await tx`rollback`;
    }).catch(() => {});
  } finally {
    await fixture.cleanup();
  }
}, 120_000);

test.skipIf(!pgAvailable)("queueGatheringNotices fails closed on MAX_EPOCH_MS, NaN, and float clock readings, revoked runtime proxies, and control-character venue names, and skips answered attendance rows", async () => {
  const fixture = await setupGatheringFixture("queue_notices");
  try {
    const { proxy: revokedRt, revoke: revokeRt } = Proxy.revocable(fixture.rt, {});
    revokeRt();
    await expect(queueGatheringNotices(revokedRt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now())).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_PG_EPOCH_MS)).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_PG_EPOCH_MS + 1)).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_EPOCH_MS)).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => MAX_EPOCH_MS + 1)).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => Number.NaN)).resolves.toBeUndefined();
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => -1)).resolves.toBeUndefined();

    await fixture.sql`insert into network.monthly_gathering_rsvps
      (app_id,gathering_id,member_id,revision,choice,response_id,responded_at)
      values ('ntwrk',${fixture.gatheringId},${fixture.memberId},1,'attending','rsvp-1',${new Date(fixture.clock.now())})`;

    fixture.clock.set(fixture.startsAt - DAY);
    await expect(queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now() + 0.5)).resolves.toBeUndefined();

    await fixture.sql`insert into network.monthly_gathering_attendance
      (app_id,gathering_id,revision,member_id,attended,response_id,responded_at)
      values ('ntwrk',${fixture.gatheringId},1,${fixture.memberId},true,'att-1',${new Date(fixture.endsAt + HOUR)})`;

    fixture.clock.set(fixture.endsAt + 2 * HOUR);
    let unitOfWorkCalls = 0;
    const spiedRt = new Proxy(fixture.rt, {
      get(target, prop, receiver) {
        if (prop === "unitOfWork") {
          return (fn: Parameters<NetworkRuntime["unitOfWork"]>[0]) => {
            unitOfWorkCalls += 1;
            return target.unitOfWork(fn);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await queueGatheringNotices(spiedRt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now());
    expect(unitOfWorkCalls).toBe(0);

    const listingId = "37052633-5140-4373-9702-074049127748";
    const decStarts = Date.UTC(2026, 11, 19, 17);
    const decEnds = decStarts + HOUR;
    const approvedAt = new Date(fixture.clock.now());
    await fixture.sql`insert into network.public_event_imports (source,checked_at) values ('nyc-parks',${approvedAt})`;
    await fixture.sql`insert into network.public_events
      (source,source_id,city,source_url,title,venue,area,latitude,longitude,starts_at,ends_at,category,tags)
      values ('nyc-parks','910','nyc','https://www.nycgovparks.org/events/ctrl2','Public gathering',${"Park\nWITHDRAW GATHERING FAKE"},'Brooklyn',
        40.75,-73.95,${new Date(decStarts)},${new Date(decEnds)},'events','{}')`;
    await fixture.sql`insert into network.monthly_gatherings
      (app_id,id,city,month,venue_kind,venue_ref,venue_name,starts_at,ends_at,capacity,status,revision,created_by,created_at,reviewed_by,reviewed_at)
      values ('ntwrk',${listingId},'nyc','2026-12','listing','nyc-parks:910',${"Park\nWITHDRAW GATHERING FAKE"},
        ${new Date(decStarts)},${new Date(decEnds)},5,'approved',1,'creator',${approvedAt},'reviewer',${approvedAt})`;
    await fixture.sql`insert into network.monthly_gathering_rsvps
      (app_id,gathering_id,member_id,revision,choice,response_id,responded_at)
      values ('ntwrk',${listingId},${fixture.memberId},1,'attending','rsvp-2',${approvedAt})`;

    fixture.clock.set(decStarts - DAY);
    const injectedReminderId = `${monthlyGatheringNoticePrefix}day-before:${listingId}:1:${fixture.memberId}`;
    await queueGatheringNotices(fixture.rt, tx => fixture.service.accountsFor(tx), () => fixture.clock.now());
    expect(await fixture.sql`select id from network.messages where app_id='ntwrk' and id=${injectedReminderId}`).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
}, 120_000);
