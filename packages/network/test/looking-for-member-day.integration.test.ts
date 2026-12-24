import { expect, test } from "vitest";
import { publicAppId, DAY, HOUR, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import { addMember, call, connect, origin, setup } from "../../mcp/test/harness.ts";

// spec/connectorTools.md, "The agent can list the person's standing things and pause or resume one, but never close one":
// the list gives the same end day as the text list the member gets, in the member's own time zone.
test.skipIf(!pgAvailable)("list_looking_for dates a want created on a New York evening on the member's day", async () => {
  const url = await migratedDb("looking_for_member_day");
  // Monday 16 November 2026, 9:30 PM in New York (02:30 UTC on 17 November).
  const clock = new SimClock(Date.UTC(2026, 10, 17, 2, 30));
  const secret = "synthetic-looking-for-member-day-turn-secret";
  const app = APPS.friendship;
  const phone = "+12125550481";
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, networks: [{ id: "friendship:nyc", matchingEnabled: false }],
  });
  const text = async (messageId: string, body: string) => {
    const input: TurnRequest = { app: publicAppId(app.id), channel: "blooio", from: phone, to: null, messageId, transport: "imessage", receivedAt: clock.now(), text: body };
    const raw = JSON.stringify(input);
    const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(clock.now() / 1000) });
    const response = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body: raw }));
    expect(response.status).toBe(200);
    return (await response.json()) as { replies?: string[] };
  };
  try {
    await service.start();
    const joined = await service.accounts.join(app, { e164: phone, personId: null }, { firstName: "Ari", age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text } });
    if (!joined.ok) throw new Error("Fixture join refused");
    const personId = joined.membership.personId;
    await service.people.putMembership({ ...joined.membership, state: "active" });
    expect(await service.submitProfile(personId, app.id, phone, "Find me a climbing partner.")).toBe("accepted");

    // The MCP endpoint reads this member's standing things from the Network service, as serve.ts wires it.
    const env = setup({
      lookingFor: () => service.lookingFor(personId, app.id, phone),
      changeLookingFor: (_person, _app, _key, grantId, ref, change) => service.changeLookingFor(personId, app.id, phone, grantId, ref, change),
    });
    await addMember(env, phone, [{ app: app.id, state: "active" }]);
    const host = "friends.help";
    const mcpUrl = `${origin(host)}/mcp`;
    const token = (await connect(env, host, phone, { resource: mcpUrl, scope: "membership:read profile:write profile:read" })).token.access_token as string;
    const tool = async (name: string, args: Record<string, unknown> = {}) => (await call(env, mcpUrl, name, { app: app.id, ...args }, { token })).body!.result.structuredContent;

    const [listed] = (await tool("list_looking_for")).looking_for as { ref: string; ends_on: string }[];
    expect(listed).toBeDefined();

    // Near the end the member's own text list names the end day.
    clock.advance(57 * DAY);
    const smsList = (await text("what-am-i-looking-for", "what am I looking for")).replies?.join("\n") ?? "";
    expect(smsList).toContain(listed!.ref);
    expect(smsList).toContain("ends Jan 15");
    expect.soft(listed!.ends_on, "list_looking_for ends_on").toBe("2027-01-15");

    // The changed item that pause_looking_for returns uses the same day.
    clock.advance(HOUR);
    const paused = await tool("pause_looking_for", { ref: listed!.ref });
    expect(paused).toMatchObject({ changed: true, item: { ref: listed!.ref, status: "paused" } });
    expect.soft(paused.item.ends_on, "pause_looking_for item ends_on").toBe("2027-01-15");

    // A want closed at 10 PM in New York was closed on that New York day.
    clock.set(Date.UTC(2027, 0, 14, 3, 0));
    expect((await text("close-it", `close ${listed!.ref}`)).replies?.join("\n")).toMatch(/^Closed:/);
    const [closed] = (await tool("list_looking_for")).closed_recently as { ref: string; closed_on: string }[];
    expect(closed?.ref).toBe(listed!.ref);
    expect.soft(closed?.closed_on, "list_looking_for closed_on").toBe("2027-01-13");
  } finally {
    await service.close();
    await dropDb(url);
  }
}, 120_000);
