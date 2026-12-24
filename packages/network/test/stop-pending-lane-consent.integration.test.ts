import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("STOP and leave clear in-memory pending lane consents and join drafts (Postgres)", () => {
  const secret = "synthetic-stop-pending-lane-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 11, 10, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;

  const sendTurn = async (from: string, text: string, app?: AppId) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `splc-${++seq}`,
      from,
      text,
      channel: "blooio",
      to: null,
      transport: "imessage",
      receivedAt: clock.now(),
      ...(app ? { app: publicAppId(app) } : {}),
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
    return res.json() as Promise<{ outcome: string; reason?: string; app?: string; replies?: string[] }>;
  };

  beforeAll(async () => {
    url = await migratedDb("stop_pending_lane_consent");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("STOP clears keyed pendingLaneConsents and pendingJoinDrafts so a later YES after START must re-prompt consent and drops pre-STOP draft", async () => {
    const phone = "+12125550191";
    // Enroll existing adult member in friendship.
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Maya, 29, New York");
    const person = await service.accounts.personFor(phone);
    expect(person).toBeDefined();

    // Start adding love lane with a join draft -> populates pendingJoinDrafts and pendingLaneConsents under `${pKey}:love`.
    const askLove = await sendTurn(phone, "join slop.date I love late night jazz clubs");
    expect(askLove.outcome).toBe("handled");
    expect(askLove.reason).toBe("join_asked");
    expect((askLove.replies ?? []).join(" ")).toContain(APPS.love.consent.text);

    const internal = service as unknown as {
      pendingJoinDrafts: Map<string, unknown>;
      pendingLaneConsents: Map<string, unknown>;
    };
    const pKey = service.accounts.phoneHash(phone);
    expect(internal.pendingJoinDrafts.has(`${pKey}:love`)).toBe(true);
    expect(internal.pendingLaneConsents.has(`${pKey}:love`)).toBe(true);

    // Text STOP: must clear all `${pKey}:*` entries from both in-memory Maps as well as platform.pending.
    await sendTurn(phone, "STOP");
    expect(internal.pendingJoinDrafts.has(`${pKey}:love`)).toBe(false);
    expect(internal.pendingLaneConsents.has(`${pKey}:love`)).toBe(false);

    // Resume with START on love -> must re-prompt fresh consent (not reuse pre-STOP pending state or draft).
    await sendTurn(phone, "START");
    const startLove = await sendTurn(phone, "START", "love");
    expect(startLove.outcome).toBe("handled");
    expect(startLove.reason).toBe("join_asked");
    expect((startLove.replies ?? []).join(" ")).toContain(APPS.love.consent.text);
    expect(await service.people.getMembership(person!.id, "love")).toBeUndefined();

    // Confirming YES now enrolls cleanly without carrying over the pre-STOP jazz draft.
    const confirmed = await sendTurn(phone, "YES", "love");
    expect(confirmed.outcome).toBe("handled");
    expect(confirmed.reason).toBe("joined");
    const loveMembership = await service.people.getMembership(person!.id, "love");
    expect(loveMembership?.state).toBe("active");
    expect(loveMembership?.profile?.about ?? "").not.toContain("late night jazz clubs");
  });

  test("stale in-memory pendingLaneConsents is evicted if DB pending row was already cleared", async () => {
    const phone = "+12125550192";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Noah, 31, New York");
    const person = await service.accounts.personFor(phone);
    expect(person).toBeDefined();

    const askCareer = await sendTurn(phone, "join peon");
    expect(askCareer.outcome).toBe("handled");
    expect(askCareer.reason).toBe("join_asked");

    const internal = service as unknown as {
      pendingLaneConsents: Map<string, unknown>;
    };
    const pKey = service.accounts.phoneHash(phone);
    expect(internal.pendingLaneConsents.has(`${pKey}:career`)).toBe(true);

    // Simulate another worker/process clearing platform.pending while this instance still holds in-memory state.
    await service.people.deletePending(pKey, "join", "career");

    // Sending YES must NOT enroll silently; it must evict stale memory and re-prompt consent.
    const res = await sendTurn(phone, "YES", "career");
    expect(res.outcome).toBe("handled");
    expect(res.reason).toBe("join_asked");
    expect((res.replies ?? []).join(" ")).toContain(APPS.career.consent.text);
    expect(await service.people.getMembership(person!.id, "career")).toBeUndefined();
  });
});
