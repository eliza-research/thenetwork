import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { call, connect, FakeOtp, type Env } from "../../mcp/test/harness.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { createServiceMcp } from "../service/serve.ts";
import { NetworkService } from "../service/service.ts";

const SCOPE = "membership:read profile:write profile:read";

describe.skipIf(!pgAvailable)("submit_profile keeps its own red-line change in the saved profile", () => {
  const secret = "synthetic-mcp-submit-red-lines-secret-2026-test";
  const clock = new SimClock(Date.UTC(2026, 11, 1, 16, 0, 0));
  const provider = new FakeOtp();
  let url = "", sql: SQL, service: NetworkService, env: Env, seq = 0;

  const turn = async (from: string, text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = { messageId: `msr-${++seq}`, from, text, channel: "blooio", to: null, transport: "imessage", receivedAt: clock.now() };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ outcome: string }>;
  };
  const join = async (phone: string) => {
    await turn(phone, "join friends Weekend climber who likes long walks and board games.");
    await turn(phone, "Sam, 29, New York");
  };
  const token = async (phone: string) => (await connect(env, "friends.help", phone, { scope: SCOPE })).token.access_token as string;
  const tool = async (t: string, name: string, args: Record<string, unknown> = {}) => {
    clock.advance(MINUTE);
    const r = await call(env, "https://friends.help/mcp", name, args, { token: t });
    expect(r.body?.result?.isError ?? false, r.text).toBe(false);
    return r.body!.result.structuredContent as Record<string, any>;
  };

  beforeAll(async () => {
    url = await migratedDb("mcp_submit_red_lines");
    sql = new SQL(url);
    service = new NetworkService({
      url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
      publicApi: { otp: provider, minStartMs: 0, minVerifyMs: 0 },
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: true }, { id: "friendship:nyc", matchingEnabled: true }, { id: "love:nyc", matchingEnabled: true }, { id: "career:nyc", matchingEnabled: true }],
      devMatching: ["ntwrk:nyc", "friendship:nyc"],
    });
    const mcp = (await createServiceMcp(service, { databaseUrl: url, migrate: false, log: () => {}, env: { PLATFORM_ENV: "dev" }, now: () => clock.now() } as never))!;
    await service.start();
    env = {
      clock: { get t() { return clock.now(); }, set t(v: number) { clock.advance(v - clock.now()); } },
      provider, fetch: async (r: Request) => (await mcp.fetch(r)) ?? new Response("not mine", { status: 418 }),
    } as unknown as Env;
  });
  afterAll(async () => { await service.close(); await sql.close(); await dropDb(url); });

  test("control: set_red_lines merge shows in read_profile", async () => {
    const phone = "+12125550171";
    await join(phone);
    const t = await token(phone);
    expect((await tool(t, "set_red_lines", { redLines: ["kosher"] })).red_lines).toEqual(["kosher"]);
    expect((await tool(t, "read_profile")).profile.red_lines).toEqual(["kosher"]);
  });

  test("a red line stated in submit_profile stays in the saved profile", async () => {
    const phone = "+12125550172";
    await join(phone);
    const t = await token(phone);
    const about = "I keep kosher and I like board games and hiking on weekends.";
    expect((await tool(t, "submit_profile", { about })).submitted).toBe(true);
    const profile = (await tool(t, "read_profile")).profile;
    expect(profile.red_lines).toEqual(["kosher"]);
    expect(profile.about).toBe(about);
  });

  test("an allergy withdrawn in submit_profile leaves the saved profile", async () => {
    const phone = "+12125550173";
    await join(phone);
    const t = await token(phone);
    await tool(t, "set_red_lines", { redLines: ["severe_allergen", "kosher"] });
    const about = "I like board games and hiking. I have no allergies.";
    await tool(t, "submit_profile", { about });
    const profile = (await tool(t, "read_profile")).profile;
    expect(profile.red_lines).toEqual(["kosher"]);
    expect(profile.about).toBe(about);
  });

  test("a failed membership re-read does not fail the submission", async () => {
    const phone = "+12125550174";
    await join(phone);
    const t = await token(phone);
    const about = "I like board games, hiking, and long weekend walks.";
    const people = service.people as unknown as { getMembership: (...args: unknown[]) => Promise<unknown> };
    const original = people.getMembership.bind(service.people);
    let calls = 0;
    people.getMembership = async (...args: unknown[]) => {
      calls += 1;
      // status check, submitProfile load, then the about-save re-read
      if (calls === 3) throw new Error("transient db failure");
      return original(...args);
    };
    try {
      expect((await tool(t, "submit_profile", { about })).submitted).toBe(true);
    } finally {
      people.getMembership = original as typeof people.getMembership;
    }
    expect((await tool(t, "read_profile")).profile.about).toBe(about);
  });
});
