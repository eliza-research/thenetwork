import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import type { ExternalFallbackOrchestrator } from "../service/fallback.ts";
import { NetworkService } from "../service/service.ts";
import { readSoloConciergePlan, soloConciergeReply } from "../service/solo-concierge.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 10, 16);

describe.skipIf(!pgAvailable)("Solo concierge minorSignalOpen safety guard (Postgres)", () => {
  let url: string;
  let sql: SQL;

  beforeAll(async () => {
    url = await migratedDb("solo_concierge_minor_signal");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("clamps adult age to minor when minorSignalOpen is true, preventing adult venues and ExtLoveSingles", async () => {
    const clock = new SimClock(T0 + 5 * DAY);
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc", matchingEnabled: false }],
      tokens: "admin@love:tok-love-adm",
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });

    const api = (path: string, body: object, cookie?: string) =>
      svc.publicFetch(new Request(`http://slop.date${path}`, {
        method: "POST",
        headers: {
          host: "slop.date",
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }));

    try {
      await svc.start();
      const phone = "+12125550791";
      expect((await api("/api/auth/otp/start", { phone })).status).toBe(200);
      const ver = await api("/api/auth/otp/verify", { phone, code: "123456" });
      expect(ver.status).toBe(200);
      const cookie = (ver.headers.get("set-cookie") ?? "").split(";")[0]!;
      const joined = await api("/api/join", {
        firstName: "Casey",
        age: 24,
        homeCity: "nyc",
        consent: { sms: true, version: APPS.love.consent.version },
      }, cookie);
      expect(joined.status).toBe(200);

      const personId = (await svc.accounts.personFor(phone))!.id;
      const memberId = (await svc.people.getMembership(personId, "love"))!.memberId;

      // Open a minor safety signal for a member whose stated age is 24.
      await sql`insert into platform.person_minor_signals (person_id, at) values (${personId}::uuid, ${new Date(clock.now())})`;

      const owner = { app: APPS.love, memberId, e164: phone, personId };
      const plan = await readSoloConciergePlan(sql, svc.accounts, owner, { period: "tonight" }, clock.now(), clock.now());
      expect(plan).toBeDefined();
      expect(plan?.kind).toBe("venue");
      if (plan?.kind === "venue") {
        expect(plan.request.members[0]!.age).toBe(17);
        expect(plan.request.members[0]!.drinksAlcohol).toBe(false);
        expect(plan.request.members[0]!.strictSober).toBe(true);
      }

      let capturedRequest: { memberAge?: number; kind?: string; domain?: string } | undefined;
      const fakeFallback = {
        fetchRecommendations: async (_tx: unknown, req: { memberAge?: number; kind?: string; domain?: string }) => {
          capturedRequest = req;
          return {
            recs: [{ id: "r1" }],
            body: "Try a public museum exhibit tonight.",
            publicLinks: [],
          };
        },
      } as unknown as ExternalFallbackOrchestrator;

      const reply = await soloConciergeReply(
        sql,
        svc.accounts,
        owner,
        { period: "tonight" },
        clock.now(),
        clock.now(),
        fakeFallback,
      );
      expect(reply?.body).toContain("public museum exhibit");
      expect(capturedRequest?.memberAge).toBe(17);
      expect(capturedRequest?.kind).toBe("ExtPublicMunicipalEvent");
      expect(capturedRequest?.kind).not.toBe("ExtLoveSingles");
    } finally {
      await svc.close();
    }
  }, T);
});
