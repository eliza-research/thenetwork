import { expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { NetworkService } from "../service/service.ts";

// spec/connectorTools.md, "A reader who cannot be matched never reads an update about another member":
// for an item that is not a teen friendship item, the reader's age allows it when the reader can be
// matched. A co-participant whose recorded age later drops below 18 does not retire the adult
// reader's own update.
test.skipIf(!pgAvailable)("an adult reader still reads their update after a co-participant's age drops below 18", async () => {
  const url = await migratedDb("network_updates_adult_reader");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const service = new NetworkService({
    url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "friends:nyc", matchingEnabled: false }],
  });
  try {
    await service.start();
    const app = APPS.friends;
    const join = async (phone: string, firstName: string) => {
      const result = await service.accounts.join(app, { e164: phone, personId: null }, {
        firstName, age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!result.ok) throw new Error(`The fixture member did not join: ${result.error}`);
      return result.membership;
    };
    const reader = await join("+12125550401", "Ari");
    const other = await join("+12125550402", "Bo");
    await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective)
      values ('walk-opp','friends','group','SCHEDULED','network','nyc','A walk')`;
    await sql`insert into network.participations (app_id, opportunity_id, member_id, role, status) values
      ('friends','walk-opp',${reader.memberId},'participant','confirmed'),
      ('friends','walk-opp',${other.memberId},'participant','confirmed')`;
    const sentUpdate = async (id: string, summary: string) => {
      await sql`insert into network.messages (id,app_id,member_id,direction,channel,body,type,status,opportunity_id,proactive,ts)
        values (${id},'friends',${reader.memberId},'outbound','imessage',${summary},'reminder','queued','walk-opp',true,${new Date(clock.now())})`;
      await service.notify!.recordSent(
        { personId: reader.personId, app: "friends", eventType: "reminder", subjectId: `walk-opp#${id}`, urgency: "normal", summary },
        { deliveryId: `net:${id}`, channel: "imessage", countsTowardCap: true, sentAt: clock.now() },
      );
    };
    const read = async () => (await service.updatesFor(reader.personId, "friends", "claude", undefined, () => true)).map(u => u.summary);

    await sentUpdate("walk-one", "The walk is tomorrow.");
    expect(await read()).toEqual(["The walk is tomorrow."]);

    // The co-participant's recorded age drops below 18 (a stated age lowers the record).
    await service.accounts.recordAge("+12125550402", await service.accounts.store.getPerson(other.personId), 16);
    clock.advance(MINUTE);
    await sentUpdate("walk-two", "The walk is in two hours.");
    expect(await read()).toEqual(["The walk is in two hours."]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
