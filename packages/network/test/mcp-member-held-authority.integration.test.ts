import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { PgOAuthStore } from "../../mcp/src/pg-store.ts";
import { call, connect, setup } from "../../mcp/test/harness.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { createServiceMcp } from "../service/serve.ts";
import { NetworkService } from "../service/service.ts";

const domain = "friends.help";
const origin = `https://${domain}`;

type HoldScenario = "staff_held" | "report_held" | "quarantined" | "staff_held_unloaded_city";

test.skipIf(!pgAvailable).each(["staff_held", "report_held", "quarantined", "staff_held_unloaded_city"] as HoldScenario[])(
  "createServiceMcp memberHeld enforces DB %s authority even when runtime trust level is ok",
  async scenario => {
    const url = await migratedDb(`mcp_member_held_${scenario}`);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const harness = setup();
    const phone = "+12125550197";
    const homeCity = scenario === "staff_held_unloaded_city" ? "sf" : "nyc";
    const service = new NetworkService({
      url,
      clock,
      instance: `mcp-held-${scenario}`,
      log: () => {},
      photoStorage: null,
      notify: false,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
      publicApi: { minStartMs: 0, minVerifyMs: 0, otp: harness.provider },
    });
    try {
      await service.start();
      const connector = await createServiceMcp(service, {
        databaseUrl: url,
        migrate: false,
        log: () => {},
        env: { PLATFORM_ENV: "dev" },
        now: () => clock.now(),
      });
      if (!connector || !(connector.store instanceof PgOAuthStore)) throw new Error("Expected PG-backed connector");
      const server = await serveHttp({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req, socket) {
          return (await connector.fetch(req, socket)) ?? service.publicFetch(req, socket);
        },
      });
      try {
        const joined = await service.accounts.join(
          APPS.friendship,
          { e164: phone, personId: null },
          { firstName: "Sora", age: 30, homeCity, consent: { sms: true, wording: APPS.friendship.consent.text } },
        );
        if (!joined.ok) throw new Error("join failed");
        const personId = joined.membership.personId;
        const memberId = joined.membership.memberId;

        if (scenario === "staff_held_unloaded_city") {
          await sql`insert into network.members (app_id, id, person_id, name, home_city, account_status, opted_out)
            values ('friendship', ${memberId}, ${personId}, 'Sora', 'sf', 'active', false)
            on conflict (app_id, id) do update set home_city = 'sf'`;
        }

        await service.people.putMembership({
          ...joined.membership,
          profile: { ...joined.membership.profile, about: "Weekend climber" },
        });
        await service.accounts.recordConsent({ e164: phone, app: "friendship", state: "opted_in", source: "keyword:start", at: clock.now() });

        const env = {
          ...harness,
          clock: {
            get t() { return clock.now(); },
            set t(v: number) { clock.set(v); },
          },
          fetch: async (req: Request) => {
            const target = new URL(req.url);
            const headers = new Headers(req.headers);
            headers.set("host", target.host);
            return fetchWithHost(new URL(target.pathname + target.search, server.url), {
              headers,
              method: req.method,
              redirect: "manual",
              ...(req.body ? { body: await req.arrayBuffer() } : {}),
            });
          },
        };

        const c = await connect(env, domain, phone, { scope: "membership:read profile:read profile:write" });
        const token = c.token.access_token as string;
        expect(token).toBeTruthy();

        // Baseline: clean member with trust level "ok" reads active and can read profile.
        const beforeStatus = await call(env, `${origin}/mcp`, "check_status", {}, { token });
        expect(beforeStatus.body!.result.structuredContent.status).toBe("active");
        const beforeProfile = await call(env, `${origin}/mcp`, "read_profile", {}, { token });
        expect(beforeProfile.body!.result.structuredContent.profile).toMatchObject({ about: "Weekend climber" });

        // Apply canonical DB safety hold / quarantine without mutating in-memory runtime trust.
        if (scenario === "staff_held" || scenario === "staff_held_unloaded_city") {
          await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
            values (${personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(clock.now())})`;
        } else if (scenario === "report_held") {
          await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
            values ('friendship', 'friendship:sf', 'rep-cross-city-1', ${personId}::uuid)`;
        } else if (scenario === "quarantined") {
          await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
            values (${personId}, 'cross_app_safety_hold', 'love', true, ${clock.now()})`;
        }

        const afterStatus = await call(env, `${origin}/mcp`, "check_status", {}, { token });
        expect(afterStatus.body!.result.structuredContent.status).toBe("on_hold");

        const afterProfile = await call(env, `${origin}/mcp`, "read_profile", {}, { token });
        expect(afterProfile.body!.result.structuredContent.profile).toBeNull();

        const afterSubmit = await call(env, `${origin}/mcp`, "submit_profile", { about: "Bypassed edit" }, { token });
        expect(afterSubmit.body!.result.structuredContent).toMatchObject({ submitted: false, status: "on_hold" });

        // Once cleared, a quarantined member returns to active.
        if (scenario === "quarantined") {
          await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${clock.now()} where person_id = ${personId}`;
          const clearedStatus = await call(env, `${origin}/mcp`, "check_status", {}, { token });
          expect(clearedStatus.body!.result.structuredContent.status).toBe("active");
          const clearedProfile = await call(env, `${origin}/mcp`, "read_profile", {}, { token });
          expect(clearedProfile.body!.result.structuredContent.profile).toMatchObject({ about: "Weekend climber" });
        }
        expect(memberId).toBeTruthy();
      } finally {
        await server.stop(true);
        await connector.store.close();
      }
    } finally {
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  },
);
