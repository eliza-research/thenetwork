import { SimClock } from "@thenetwork/core";
import { expect, test } from "vitest";
import { OutboundQueue, recipientWindowHasher } from "../../blooio/src/outbound-queue.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { MockStateRegistry } from "../../mock-services/src/state.ts";
import { createPublicApi } from "../../platform/src/api.ts";
import { APPS } from "../../platform/src/apps.ts";
import { MemoryPeopleStore } from "../../platform/src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { expandMemberLane, FullAppActorDriver } from "../src/fullAppActorDriver.ts";
import { buildFullAppPopulation } from "../src/fullAppActors.ts";
import { fullAppRunTotals } from "../src/fullAppWorldSim.ts";

test("already delivered welcome still gets an actor reply, only unmatched and unconfirmed receipts get sent", async () => {
  const seed = 7;
  const clock = new SimClock();
  const mockState = new MockStateRegistry({ seed, clock }).session();
  const { user1 } = buildFullAppPopulation({ seed });
  const sent: string[] = [];
  const replies: string[] = [];
  const driver = new FullAppActorDriver({
    clock, seed, mockState,
    sendInbound: async (phone, text) => { expect(phone).toBe(user1.phone); replies.push(text); return 200; },
    sendReceipt: async (id, chat) => { expect(chat).toBe(user1.phone); sent.push(id); return 200; },
  });
  driver.registerActor(user1, "ntwrk");
  for (const id of ["welcome", "retry", "elsewhere"]) {
    mockState.blooioMessages.set(id, {
      id, chatId: user1.phone, to: user1.phone, from: "+13125550143",
      text: id === "welcome" ? "What would you like more of in your life?" : "Update received.",
      attachments: [], protocol: "imessage", status: "sent", createdAtMs: clock.now(), direction: "outbound",
    });
    clock.advance(1000);
  }
  const confirmedDeliveries = new Map([["welcome", user1.phone], ["elsewhere", "+13125550144"]]);
  const first = await driver.pollAndRespond({ confirmedDeliveries });
  expect(sent).toEqual(["retry", "elsewhere"]);
  expect(first).toMatchObject({ outboundDelivered: 3, receiptsConfirmed: 3, repliesSent: 1 });
  expect(replies).toHaveLength(1);
  expect((await driver.pollAndRespond()).receiptsConfirmed).toBe(0);
  expect(driver.totalReceiptsConfirmed).toBe(3);
  expect(sent).toHaveLength(2);
});

test.each(["ntwrk", "friends"] as const)("the %s actor only counts new lanes confirmed by the signed-in site", async app => {
  const clock = new SimClock();
  const api = createPublicApi({
    store: new MemoryPeopleStore(), env: { PLATFORM_ENV: "dev" }, now: () => clock.now(),
    otp: { name: "test", send: async () => ({ code: "538762" }) }, minStartMs: 0, minVerifyMs: 0,
  });
  const host = app === "ntwrk" ? "localhost:5101" : "localhost:5104";
  const phone = "+13125550147";
  let cookie = "";
  const call = async (path: string, json?: object) => {
    const res = await api.fetch(new Request(`http://${host}${path}`, {
      method: json ? "POST" : "GET", headers: { host, cookie, "content-type": "application/json" },
      body: json && JSON.stringify(json),
    }));
    expect(res?.status).toBe(200);
    cookie = res!.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return res!;
  };
  if (app === "ntwrk") await api.accounts.invite(APPS.ntwrk, phone);
  await call("/api/auth/otp/start", { phone });
  await call("/api/auth/otp/verify", { phone, code: "538762" });
  await call("/api/join", { firstName: "Jo", age: 27, consent: { sms: true, version: APPS[app].consent.version } });
  expect.soft(await expandMemberLane("friends", call)).toBe(0);
  expect.soft(await expandMemberLane("work", call)).toBe(app === "ntwrk" ? 0 : 1);
  expect.soft(await expandMemberLane("work", call)).toBe(0);
  expect(await expandMemberLane("exchange", call)).toBe(1);
  expect.soft(await (await call("/api/me/domains?details=1")).json()).toMatchObject({ exchangeEnabled: true });
  expect.soft(await expandMemberLane("exchange", call)).toBe(0);
});

test.skipIf(!pgAvailable)("a relay request counts separately from each confirmed outbound relay", async () => {
  const url = await migratedDb("full_app_relay_totals");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 9, 8, 17));
  try {
    const seed = 7;
    const driver = new FullAppActorDriver({
      clock, seed, mockState: new MockStateRegistry({ seed, clock }).session(),
      sendInbound: async () => 200, sendReceipt: async () => 200,
    });
    driver.registerActor(buildFullAppPopulation({ seed }).user1, "ntwrk").bookedCount = 1;
    expect(await driver.sendBookedRelayMessage()).toBe(true);
    const totals = () => fullAppRunTotals(sql, driver.totalRelaysSent);
    expect.soft(await totals()).toMatchObject({ actorRelayRequests: 1, relaysDeliveredTotal: 0 });

    const queue = new OutboundQueue({
      sql, clock, app: "ntwrk", line: "+12125550100", checks: { live: () => true },
      recipientWindowKey: recipientWindowHasher("simulated-relay-receipt"),
      provider: { kind: "sim", send: async () => { throw new Error("No new sends expected"); } },
    });
    const at = new Date(clock.now());
    await sql`insert into network.members (app_id,id,age) values ('ntwrk','sender',32),('ntwrk','recipient',31)`;
    for (const item of ["actor", "agent", "other"]) {
      const id = `relay:${item}`;
      await sql`insert into network.relay_records (app_id,network_id,item_id,opportunity_id,kind,from_member,to_member,at,decision,policy)
        values ('ntwrk','ntwrk:nyc',${item},${item === "other" ? "other-booking" : "booking"},'text','sender','recipient',${at},'pass','relay-1.0.0')`;
      await sql`insert into network.messages (id,app_id,member_id,direction,body,type,opportunity_id,ts)
        values (${id},'ntwrk','recipient','outbound','See you there','relay','booking',${at})`;
      await sql`insert into platform.outbound (id,app_id,member_id,line,to_address,kind,body,fingerprint,time_zone,status,next_attempt_at,created_at,updated_at,provider_message_id,opportunity_id)
        values (${id},'ntwrk','recipient','+12125550100','+12125550101','transactional','See you there',${id},'America/New_York','accepted',${at},${at},${at},${item},'booking')`;
    }
    const receipt = (providerMessageId: string, status: "sent" | "delivered" | "read") =>
      queue.applyStatus({ kind: "status", channel: "sim", providerMessageId, status, at: clock.now() });
    await receipt("other", "delivered");
    await receipt("actor", "sent");
    expect.soft(await totals()).toEqual({ membersEndOfPhase2: 2, actorRelayRequests: 1, relaysDeliveredTotal: 0 });
    await receipt("actor", "delivered");
    expect((await totals()).relaysDeliveredTotal).toBe(1);
    await receipt("actor", "read");
    await receipt("agent", "read");
    expect(await totals()).toEqual({ membersEndOfPhase2: 2, actorRelayRequests: 1, relaysDeliveredTotal: 2 });
  } finally {
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
