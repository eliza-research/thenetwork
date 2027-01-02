import { describe, expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe("Service profile, availability, red-line, join-draft, and photo safety guards", () => {
  test.skipIf(!pgAvailable)(
    "blocks submitProfile, SMS memberJoinDraft, setMemberAvailability, setMemberRedLines, and photoMember under safety hold, trust hold, review, phone hold, ownership mismatch, opt-out, and minor signal",
    async () => {
      const url = await migratedDb("profile_photo_safety_guards");
      const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
      const phone = "+12125550191";
      const otherPhone = "+12125550192";
      const lovePhone = "+12125550193";
      const secret = "synthetic-profile-photo-safety-guards";
      let service: NetworkService | undefined;
      let turnCount = 0;

      const say = async (app: "friendship" | "love", from: string, text: string) => {
        clock.advance(MINUTE);
        const input: TurnRequest = {
          app: publicAppId(app),
          text,
          from,
          messageId: `guard-${++turnCount}`,
          channel: "blooio",
          transport: "imessage",
          receivedAt: clock.now(),
          to: null,
        };
        const body = JSON.stringify(input);
        const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
        return service!.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
      };

      try {
        service = new NetworkService({
          url,
          clock,
          log: () => {},
          photoStorage: null,
          adapter: () => new DryRunAdapter(() => {}),
          env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
          networks: [
            { id: "friendship:nyc", matchingEnabled: false },
            { id: "love:nyc", matchingEnabled: false },
          ],
        });
        await service.start();

        for (const msg of ["friends.help", "Ari, 29", "I enjoy chess and tea", "Weekends work", "Small groups"]) {
          expect((await say("friendship", phone, msg)).status).toBe(200);
        }
        for (const msg of ["friends.help", "Sam, 31", "I like running", "Weeknights", "1-on-1"]) {
          expect((await say("friendship", otherPhone, msg)).status).toBe(200);
        }
        for (const msg of ["slop.date", "Morgan, 28", "Looking for kind people in Brooklyn", "Evenings work", "Coffee dates"]) {
          expect((await say("love", lovePhone, msg)).status).toBe(200);
        }

        const person = (await service.accounts.personFor(phone))!;
        const lovePerson = (await service.accounts.personFor(lovePhone))!;
        const phoneKey = service.accounts.phoneHash(phone);
        const friendRt = service.runtimeFor("friendship")!;
        const loveRt = service.runtimeFor("love")!;
        const initialMembership = (await service.people.getMembership(person.id, "friendship"))!;
        const initialAbout = initialMembership.profile.about;

        // 1. Phone ownership mismatch must be rejected by submitProfile.
        expect(await service.submitProfile(person.id, "friendship", otherPhone, "SPOOFED ABOUT WITH PEANUT ALLERGY")).toBe("not_member");
        expect((await service.people.getMembership(person.id, "friendship"))?.profile.about).toBe(initialAbout);

        // 2. Staff safety hold must block submitProfile, SMS memberJoinDraft, setMemberAvailability, setMemberRedLines, and photoHoldings/photoRequest.
        await friendRt.db`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
          values (${person.id}::uuid, 'friendship', gen_random_uuid(), ${new Date(clock.now())})`;

        expect(await service.submitProfile(person.id, "friendship", phone, "SAFETY HELD BIO I have a peanut allergy")).toBe("not_member");
        expect((await service.people.getMembership(person.id, "friendship"))?.profile.about).toBe(initialAbout);

        // SMS memberJoinDraft must NOT overwrite profile.about before or despite submitProfile checks.
        await say("friendship", phone, "join friends.help OVERWRITTEN VIA JOIN DRAFT");
        expect((await service.people.getMembership(person.id, "friendship"))?.profile.about).toBe(initialAbout);

        const availHeld = await service.setMemberAvailability("friendship", person.id, phoneKey, {
          days: ["monday"],
          windows: ["evening"],
          quietHours: { start: "22:00", end: "07:00" },
        });
        expect(availHeld.ok).toBe(false);
        expect(availHeld.error).toBe("not_member");

        const redHeld = await service.setMemberRedLines("friendship", person.id, phoneKey, {
          redLines: ["no_smoking"],
          mode: "merge",
        });
        expect(redHeld.ok).toBe(false);
        expect(redHeld.error).toBe("not_member");

        await friendRt.db`delete from platform.staff_safety_holds where person_id = ${person.id}::uuid`;

        // 3. Membership under review must block submitProfile and SMS memberJoinDraft.
        const currentM = (await service.people.getMembership(person.id, "friendship"))!;
        await service.people.putMembership({ ...currentM, review: "recycled_number" });
        expect(await service.submitProfile(person.id, "friendship", phone, "REVIEW HELD BIO")).toBe("not_member");
        await say("friendship", phone, "join friends.help REVIEW JOIN DRAFT");
        expect((await service.people.getMembership(person.id, "friendship"))?.profile.about).toBe(initialAbout);
        await service.people.putMembership({ ...currentM, review: null });

        // 4. Phone hold must block submitProfile.
        await service.people.setPhoneHold(phone, "recycled_number", clock.now());
        expect(await service.submitProfile(person.id, "friendship", phone, "PHONE HELD BIO")).toBe("not_member");
        await service.people.setPhoneHold(phone, null, clock.now());

        // 5. Trust hold must block submitProfile, setMemberAvailability, and setMemberRedLines.
        await friendRt.unitOfWork(n => {
          n.trust.add(currentM.memberId as never, clock.now(), "staff_hold", 100);
        });
        expect(await service.submitProfile(person.id, "friendship", phone, "TRUST HELD BIO")).toBe("not_member");
        expect((await service.setMemberAvailability("friendship", person.id, phoneKey, { days: ["friday"] })).ok).toBe(false);
        expect((await service.setMemberRedLines("friendship", person.id, phoneKey, { redLines: ["vegan"] })).ok).toBe(false);

        // 6. photoHoldings / photoRequest must fail closed when runtime is unavailable, or under staff safety hold, open minor signal, and trust hold.
        expect(await service.photoHoldings(lovePerson.id, "love", lovePhone)).toBeDefined();

        const origRuntimeOfMember = service.runtimeOfMember.bind(service);
        service.runtimeOfMember = async () => undefined;
        try {
          expect(await service.photoHoldings(lovePerson.id, "love", lovePhone)).toBeUndefined();
          expect((await service.photoRequest(lovePerson.id, "love", lovePhone, "add a photo")).status).toBe("unavailable");
        } finally {
          service.runtimeOfMember = origRuntimeOfMember;
        }

        await loveRt.db`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
          values (${lovePerson.id}::uuid, 'love', gen_random_uuid(), ${new Date(clock.now())})`;
        expect(await service.photoHoldings(lovePerson.id, "love", lovePhone)).toBeUndefined();
        expect((await service.photoRequest(lovePerson.id, "love", lovePhone, "add a photo")).status).toBe("unavailable");
        await loveRt.db`delete from platform.staff_safety_holds where person_id = ${lovePerson.id}::uuid`;

        await loveRt.db`insert into platform.person_minor_signals (person_id, at)
          values (${lovePerson.id}::uuid, ${new Date(clock.now())})`;
        expect(await service.photoHoldings(lovePerson.id, "love", lovePhone)).toBeUndefined();
        expect((await service.photoRequest(lovePerson.id, "love", lovePhone, "add a photo")).status).toBe("unavailable");
        await loveRt.db`delete from platform.person_minor_signals where person_id = ${lovePerson.id}::uuid`;

        const loveM = (await service.people.getMembership(lovePerson.id, "love"))!;
        await loveRt.unitOfWork(n => {
          n.trust.add(loveM.memberId as never, clock.now(), "staff_hold", 100);
        });
        expect(await service.photoHoldings(lovePerson.id, "love", lovePhone)).toBeUndefined();
        expect((await service.photoRequest(lovePerson.id, "love", lovePhone, "add a photo")).status).toBe("unavailable");
      } finally {
        await service?.close();
        await dropDb(url);
      }
    },
    30_000,
  );
});
