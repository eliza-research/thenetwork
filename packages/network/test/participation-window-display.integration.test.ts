import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

test.skipIf(!pgAvailable)("site settings show the base state before a scheduled window starts", async () => {
  // spec/participationWindow.md, "A window starts inclusively and ends exclusively":
  // windowIsActive requires startAt <= asOf, and participationOverride keeps the base
  // setting while the window is inactive. spec/sharedContext.md, "Only the canonical
  // member of the requested app can receive context": an active window supplies its
  // state, otherwise the base state is mapped.
  const url = await migratedDb("participation_window_display");
  const sql = new SQL(url);
  const start = Date.UTC(2026, 10, 16, 16);
  const clock = new SimClock(start);
  const app = APPS.friends;
  const phone = "+12125550291";
  const codes = new Map<string, string>();
  const otp = { name: "fake", send: async (e164: string) => { codes.set(e164, "246810"); return { code: "246810" }; } };
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
    publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: "synthetic-window-display-fixture" },
    networks: [{ id: "friends:nyc", matchingEnabled: false }],
  });
  const siteParticipation = async () => {
    let cookie = "";
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await service.publicFetch(new Request(`http://127.0.0.1:8790${path}`, { method,
        headers: { host: app.domain, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      cookie = res.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      return res.json() as Promise<any>;
    };
    await call("POST", "/api/auth/otp/start", { phone });
    await call("POST", "/api/auth/otp/verify", { phone, code: codes.get(phone) });
    return (await call("GET", "/api/me")).participation;
  };

  try {
    await service.start();
    const rt = service.runtimes.get("friends:nyc")!;
    const joined = await service.accounts.join(app, { e164: phone, personId: null }, { firstName: "Ari", age: 30, consent: { sms: true, wording: app.consent.text } });
    if (!joined.ok) throw new Error("Fixture join refused");
    const id = joined.membership.memberId;
    const reviewer = { id: "window-display-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
    expect([await service.verify(reviewer, rt, id, "age", "pass", "fixture"), await service.verify(reviewer, rt, id, "liveness", "pass", "fixture")]).toEqual([{ ok: true }, { ok: true }]);

    const from = "2026-11-18T00:00:00.000Z", until = "2026-11-20T00:00:00.000Z";
    await sql`update network.members set participation_state='normal',
      participation_window=${{ state: "paused", from, until, note: null }}::jsonb where app_id=${app.id} and id=${id}`;

    // Before the window starts, Settings shows the base (open) state.
    expect(await siteParticipation()).toMatchObject({ state: "open", from, until });
    // At the inclusive start, the window state applies.
    clock.set(Date.parse(from));
    expect(await siteParticipation()).toMatchObject({ state: "paused", from, until });
    // At the exclusive end, the base state applies again.
    clock.set(Date.parse(until));
    expect(await siteParticipation()).toMatchObject({ state: "open" });
  } finally {
    await service.close().catch(() => {});
    await sql.close().catch(() => {});
    await dropDb(url);
  }
}, 120_000);
