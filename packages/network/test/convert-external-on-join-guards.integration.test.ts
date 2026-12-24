import { describe, expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import { APPS } from "@thenetwork/platform";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe("convertExternalOnJoin quietProactive and safety guards", () => {
  test.skipIf(!pgAvailable)(
    "suppresses notify.inbox_items external_prospect_converted notifications when quietProactive is enabled",
    async () => {
      const url = await migratedDb("ext_conv_quiet_proactive");
      const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
      let svc: NetworkService | undefined;
      try {
        svc = new NetworkService({
          url,
          clock,
          log: () => {},
          photoStorage: null,
          adapter: () => new DryRunAdapter(() => {}),
          env: { PLATFORM_ENV: "dev", NETWORK_VOUCHING_MODE: "soft_priority_vouch", NETWORK_QUIET_PROACTIVE: "1" },
          networks: [{ id: "love:nyc", matchingEnabled: false }],
        });
        await svc.start();
        const rt = svc.runtimeFor("love")!;
        expect(rt.net.quietProactiveEnabled()).toBe(true);

        const waitingPhone = "+12125550311";
        const prospectPhone = "+12125550312";
        const waiting = await svc.accounts.join(APPS.love, { e164: waitingPhone, personId: null }, {
          firstName: "Avery",
          age: 29,
          homeCity: "nyc",
          consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(waiting.ok).toBe(true);
        if (!waiting.ok) return;

        const prospectHash = svc.accounts.phoneHash(prospectPhone);
        expect(await svc.meetup.upsertExternalProspect("love", {
          id: "ep-qp-1",
          city: "nyc",
          sourcePlatform: "bumble",
          assignedPersonaId: "nyc-f",
          dedupeHash: "dedupe-qp-1",
          phoneHash: prospectHash,
          firstName: "Liam",
          statedAge: 31,
          consentState: "intro_future_optin",
          expiresAt: clock.now() + 7 * DAY,
          recontactCount: 1,
        })).toEqual({ ok: true, id: "ep-qp-1" });

        expect(await svc.meetup.upsertSourcingTicket("love", {
          id: "tkt-qp-1",
          appId: "love",
          city: "nyc",
          memberId: waiting.membership.memberId,
          prospectId: "ep-qp-1",
          prospectDedupeHash: "dedupe-qp-1",
          assignedPersonaId: "nyc-f",
          state: "member_sparse",
          nowMs: clock.now(),
        })).toEqual({ ok: true, id: "tkt-qp-1" });

        const joined = await svc.accounts.join(APPS.love, { e164: prospectPhone, personId: null }, {
          firstName: "Liam",
          age: 31,
          homeCity: "nyc",
          consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(joined.ok).toBe(true);

        const inbox = await rt.db<{ event_type: string }[]>`
          select event_type from notify.inbox_items where person_id = ${waiting.membership.personId}
        `;
        expect(inbox.filter(r => r.event_type === "external_prospect_converted")).toEqual([]);
      } finally {
        await svc?.close();
        await dropDb(url);
      }
    },
    30_000,
  );

  test.skipIf(!pgAvailable)(
    "blocks proposals, requests, and notifications for safety-held, minor-signaled, opted-out, or under-review waiting members",
    async () => {
      const url = await migratedDb("ext_conv_safety_guards");
      const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
      let svc: NetworkService | undefined;
      try {
        svc = new NetworkService({
          url,
          clock,
          log: () => {},
          photoStorage: null,
          adapter: () => new DryRunAdapter(() => {}),
          env: { PLATFORM_ENV: "dev", NETWORK_QUIET_PROACTIVE: "0" },
          networks: [{ id: "love:nyc", matchingEnabled: false }],
        });
        await svc.start();
        const rt = svc.runtimeFor("love")!;
        expect(rt.net.quietProactiveEnabled()).toBe(false);

        const waitingHeldPhone = "+12125550321";
        const waitingMinorPhone = "+12125550322";
        const waitingOptedOutPhone = "+12125550323";
        const prospectPhone = "+12125550324";

        const wHeld = await svc.accounts.join(APPS.love, { e164: waitingHeldPhone, personId: null }, {
          firstName: "Blair", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
        });
        const wMinor = await svc.accounts.join(APPS.love, { e164: waitingMinorPhone, personId: null }, {
          firstName: "Casey", age: 27, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
        });
        const wOptOut = await svc.accounts.join(APPS.love, { e164: waitingOptedOutPhone, personId: null }, {
          firstName: "Drew", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(wHeld.ok && wMinor.ok && wOptOut.ok).toBe(true);
        if (!wHeld.ok || !wMinor.ok || !wOptOut.ok) return;

        // Place each waiting member into a distinct blocked standing state.
        await rt.db`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
          values (${wHeld.membership.personId}::uuid, 'love', gen_random_uuid(), ${new Date(clock.now())})`;
        await rt.db`insert into platform.person_minor_signals (person_id, at)
          values (${wMinor.membership.personId}::uuid, ${new Date(clock.now())})`;
        await svc.people.addConsent({
          e164: waitingOptedOutPhone,
          app: "love",
          line: "+12125550100",
          state: "opted_out",
          source: "keyword:stop",
          wording: "STOP",
          ref: "stop-ext-conv",
          at: clock.now() + 1,
        });

        const prospectHash = svc.accounts.phoneHash(prospectPhone);
        expect(await svc.meetup.upsertExternalProspect("love", {
          id: "ep-safety-1",
          city: "nyc",
          sourcePlatform: "hinge",
          assignedPersonaId: "nyc-f",
          dedupeHash: "dedupe-safety-1",
          phoneHash: prospectHash,
          firstName: "Jordan",
          statedAge: 31,
          consentState: "intro_future_optin",
          expiresAt: clock.now() + 7 * DAY,
          recontactCount: 1,
        })).toEqual({ ok: true, id: "ep-safety-1" });

        for (const [ticketId, memberId] of [
          ["tkt-held-1", wHeld.membership.memberId],
          ["tkt-minor-1", wMinor.membership.memberId],
          ["tkt-optout-1", wOptOut.membership.memberId],
        ] as const) {
          expect(await svc.meetup.upsertSourcingTicket("love", {
            id: ticketId,
            appId: "love",
            city: "nyc",
            memberId,
            prospectId: "ep-safety-1",
            prospectDedupeHash: "dedupe-safety-1",
            assignedPersonaId: "nyc-f",
            state: "member_sparse",
            nowMs: clock.now(),
          })).toEqual({ ok: true, id: ticketId });
        }

        const joined = await svc.accounts.join(APPS.love, { e164: prospectPhone, personId: null }, {
          firstName: "Jordan", age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(joined.ok).toBe(true);

        const blockedIds = [wHeld.membership.personId, wMinor.membership.personId, wOptOut.membership.personId];
        const inbox = await rt.db<{ person_id: string }[]>`
          select person_id from notify.inbox_items
          where event_type = 'external_prospect_converted' and person_id = any(${rt.db.array(blockedIds, "TEXT")})
        `;
        expect(inbox).toEqual([]);

        const requests = await rt.db<{ id: string }[]>`
          select id from network.requests where category = 'external_prospect_converted'
        `;
        expect(requests).toEqual([]);

        const oppIds = await rt.readState(net => [...net.opps.keys()].filter(k => k.startsWith("ext_conv:")));
        expect(oppIds).toEqual([]);
      } finally {
        await svc?.close();
        await dropDb(url);
      }
    },
    30_000,
  );

  test.skipIf(!pgAvailable)(
    "convertExternalOnJoin blocks cross-app conversion when the joiner is on trust hold in their own runtime",
    async () => {
      const url = await migratedDb("network_convert_ext_joiner_trust_hold");
      const clock = new SimClock(Date.UTC(2026, 9, 19, 17));
      let svc: NetworkService | undefined;
      try {
        svc = new NetworkService({
          url,
          clock,
          photoStorage: null,
          log: () => {},
          env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
          networks: [
            { id: "friendship:nyc", matchingEnabled: false },
            { id: "love:nyc", matchingEnabled: false },
          ],
        });
        await svc.start();
        const friendRt = svc.runtimeFor("friendship")!;
        const loveRt = svc.runtimeFor("love")!;

        const waiting = await svc.accounts.join(APPS.love, { e164: "+12125550791", personId: null }, {
          firstName: "Waiting", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS.love.consent.text },
        });
        if (!waiting.ok) throw new Error(`waiting join failed: ${waiting.error}`);

        const joinerPhone = "+12125550792";
        const joiner = await svc.accounts.join(APPS.friendship, { e164: joinerPhone, personId: null }, {
          firstName: "HeldJoiner", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
        });
        if (!joiner.ok) throw new Error(`joiner join failed: ${joiner.error}`);
        await friendRt.unitOfWork(n => { n.trust.add(joiner.membership.memberId as any, clock.now(), "staff_hold", 6); });

        const prospectHash = svc.accounts.phoneHash(joinerPhone);
        expect(await svc.meetup.upsertExternalProspect("love", {
          id: "ep-cross-hold-1",
          city: "nyc",
          sourcePlatform: "hinge",
          assignedPersonaId: "nyc-f",
          dedupeHash: "dedupe-cross-hold-1",
          phoneHash: prospectHash,
          firstName: "HeldJoiner",
          statedAge: 29,
          consentState: "intro_future_optin",
          expiresAt: clock.now() + 7 * DAY,
          recontactCount: 1,
        })).toEqual({ ok: true, id: "ep-cross-hold-1" });

        expect(await svc.meetup.upsertSourcingTicket("love", {
          id: "tkt-cross-hold-1",
          appId: "love",
          city: "nyc",
          memberId: waiting.membership.memberId,
          prospectId: "ep-cross-hold-1",
          prospectDedupeHash: "dedupe-cross-hold-1",
          assignedPersonaId: "nyc-f",
          state: "member_sparse",
          nowMs: clock.now(),
        })).toEqual({ ok: true, id: "tkt-cross-hold-1" });

        await (svc as any).convertExternalOnJoin(friendRt, joinerPhone, joiner.membership.memberId, 29);

        const inbox = await loveRt.db<{ person_id: string }[]>`
          select person_id from notify.inbox_items
          where event_type = 'external_prospect_converted' and person_id = ${waiting.membership.personId}
        `;
        expect(inbox).toEqual([]);
        const requests = await loveRt.db<{ id: string }[]>`
          select id from network.requests where category = 'external_prospect_converted'
        `;
        expect(requests).toEqual([]);
      } finally {
        await svc?.close();
        await dropDb(url);
      }
    },
    30_000,
  );
});
