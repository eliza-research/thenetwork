import { afterAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock, publicAppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("googleConnectionCommand 18+ minor/safety gates and replyingTo cleanup (Postgres)", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  test("blocks /connect link for minors and safety-held members, and resets rt.replyingTo after handling Google commands", async () => {
    const url = await migratedDb("google_cmd_safety_replying_to");
    urls.push(url);
    const sql = new SQL({ url, max: 4 });
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const secret = "google-cmd-safety-secret-2026-0123456789abcdef";
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
      network: { seed: 1 },
    });
    await service.start();
    try {
      let seq = 0;
      const sendTurn = async (from: string, text: string): Promise<TurnResponse> => {
        clock.advance(MINUTE);
        const input: TurnRequest = {
          messageId: `gcmd-${++seq}`,
          from,
          text,
          channel: "blooio",
          to: null,
          transport: "imessage",
          receivedAt: clock.now(),
          app: publicAppId("friendship"),
        };
        const body = JSON.stringify(input);
        const auth = await svcSign(secret, {
          method: "POST",
          path: TURN_PATH,
          id: input.messageId,
          body,
          nowS: Math.floor(clock.now() / 1000),
        });
        const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body,
        }));
        expect(res.status).toBe(200);
        return res.json() as Promise<TurnResponse>;
      };

      const onboardMember = async (phone: string, name: string, age: number) => {
        const lines = ["friends.help", `${name}, ${age}`, "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"];
        for (const text of lines) await sendTurn(phone, text);
        const person = (await service.accounts.personFor(phone))!;
        const mem = (await service.people.getMembership(person.id, "friendship"))!;
        return { person, mem };
      };

      const outboundBodies = async (memberId: string) =>
        (await sql<{ body: string }[]>`select body from network.messages where app_id = 'friendship' and member_id = ${memberId} and direction = 'outbound' order by ts asc, id asc`).map(r => r.body);

      // 1. Member with an open minor signal must NOT get /connect link
      const minorPhone = "+12125550731";
      const { person: minorPerson, mem: minorMem } = await onboardMember(minorPhone, "Young", 25);
      await sql`insert into platform.person_minor_signals (person_id, at) values (${minorPerson.id}::uuid, now())`;
      const minorRes = await sendTurn(minorPhone, "connect google");
      expect(minorRes.outcome).toBe("handled");
      const minorReply = (await outboundBodies(minorMem.memberId)).at(-1) ?? "";
      expect(minorReply).not.toContain("/connect");
      expect(minorReply).toContain("18+");

      // 2. Adult-stated member with confirmed verify:age:fail facet must NOT get /connect link
      const ageFailPhone = "+12125550734";
      const { mem: ageFailMem } = await onboardMember(ageFailPhone, "AgeFail", 25);
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
        values ('friendship', ${ageFailMem.memberId + ":verify:age"}, ${ageFailMem.memberId}, 'fact', 'failed', array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now())})`;
      const ageFailRes = await sendTurn(ageFailPhone, "connect google");
      expect(ageFailRes.outcome).toBe("handled");
      const ageFailReply = (await outboundBodies(ageFailMem.memberId)).at(-1) ?? "";
      expect(ageFailReply).not.toContain("/connect");
      expect(ageFailReply).toContain("18+");

      // 3. Safety-quarantined adult must NOT get /connect link
      const heldPhone = "+12125550732";
      const { person: heldPerson, mem: heldMem } = await onboardMember(heldPhone, "Held", 28);
      await service.accounts.recordSafetyQuarantine(heldPerson.id, "test_hold", "friendship", "rep-g1", clock.now());
      const heldRes = await sendTurn(heldPhone, "is my google connected?");
      expect(heldRes.outcome).toBe("handled");
      const heldReply = (await outboundBodies(heldMem.memberId)).at(-1) ?? "";
      expect(heldReply).not.toContain("/connect");

      // 3. Eligible adult receives /connect link AND rt.replyingTo is cleared afterward
      const adultPhone = "+12125550733";
      const { mem: adultMem } = await onboardMember(adultPhone, "Adult", 29);
      const adultRes = await sendTurn(adultPhone, "is my google connected?");
      expect(adultRes.outcome).toBe("handled");
      const adultReply = (await outboundBodies(adultMem.memberId)).at(-1) ?? "";
      expect(adultReply).toContain("/connect");
      const rt = service.runtimeFor("friendship")!;
      expect(rt.replyingTo).toBeUndefined();
    } finally {
      await service.close();
      await sql.close();
    }
  });
});
