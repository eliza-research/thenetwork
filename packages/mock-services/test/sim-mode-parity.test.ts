import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { isSimulationLoopbackAllowed } from "../../core/src/dev-loopback.ts";
import { ObjectStore } from "../../core/src/runtime/object-store.ts";
import { DELIVER_PATH } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { clefRun } from "../../engine/src/packs/dating/clef.ts";
import { RELAY_CLEF_QUESTIONS, relayClefState } from "../../engine/src/relayClef.ts";
import { resolveMcpTurnstileScript } from "../../mcp/src/pages.ts";
import { calendarSchedulingBridgeFromEnv } from "../../network/service/calendar-scheduling.ts";
import { videoMeetingTransportFromEnv } from "../../network/service/work-comms.ts";
import { APPS } from "../../platform/src/apps.ts";
import { TwilioVerifyProvider } from "../../platform/src/otp.ts";
import { MunicipalOpenDataProvider } from "../../platform/src/external-recs/municipal.ts";
import { MeetupEventsProvider } from "../../platform/src/external-recs/events.ts";
import { DeviceBridge } from "../../../apps/marketing/src/devices/bridge.ts";
import { AccessVerifier } from "../../../apps/observatory/src/staff.ts";
import { resolveBackupHeartbeatUrl } from "../../../deploy/backup/backup.ts";
import {
  bootSimulationMode,
  buildMockServicesEnv,
  getWebhooksSinkTwinState,
  setBlooioDeferredDelivery,
  setCloudCalendarBusy,
  setCloudOptedOut,
  TwinExternalLeakError,
  type SimulationModeRuntime,
} from "../src/index.ts";

describe("Unified Simulation Mode & Split-Brain Parity", () => {
  let sim: SimulationModeRuntime;
  let clock: SimClock;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 16, 0, 0));
    sim = await bootSimulationMode({
      clock,
      seed: 42,
      installGlobalFetch: true,
      rootListeners: true,
    });
  });

  afterAll(async () => {
    await sim?.stop(true);
  });

  test("buildMockServicesEnv wires all external base URLs and installTwinFetch blocks unmapped egress", async () => {
    const env = buildMockServicesEnv({
      baseUrl: sim.mock.url,
      r2Endpoint: sim.r2Endpoint,
      cloudOrigin: sim.cloudOrigin,
    });
    expect(env.SIMULATION_MODE).toBe("1");
    expect(env.S3_ENDPOINT).toBe(sim.r2Endpoint);
    expect(env.R2_ENDPOINT).toBe(sim.r2Endpoint);
    expect(env.NETWORK_CLOUD_DELIVERY_ORIGIN).toBe(sim.cloudOrigin);
    expect(env.TURNSTILE_SCRIPT_URL).toBe(`${sim.mock.url}/turnstile/v0/api.js`);
    expect(env.OBSERVATORY_TILE_URL).toBe(`${sim.mock.url}/tiles/{z}/{x}/{y}.png`);
    expect(env.TELEMETRY_SINK_URL).toBe(`${sim.mock.url}/telemetry-sink`);
    expect(env.MARKETING_WDA_URL).toBe(`${sim.mock.url}/wda`);
    expect(env.MARKETING_ADB_MOCK_URL).toBe(`${sim.mock.url}/wda/adb`);

    // Unmapped external host must throw TwinExternalLeakError in strict Simulation Mode
    await expect(fetch("https://unmapped-external-leak.example/secret")).rejects.toThrow(TwinExternalLeakError);

    // Mapped OSM tile URL rewrites to local deterministic 256x256 PNG twin
    const tileRes = await fetch("https://tile.openstreetmap.org/12/1205/1539.png");
    expect(tileRes.status).toBe(200);
    expect(tileRes.headers.get("content-type")).toBe("image/png");
    const pngBytes = new Uint8Array(await tileRes.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test("the simulated Twilio account owns the configured Verify service", async () => {
    const { TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token, TWILIO_VERIFY_SERVICE_SID: service } = sim.env;
    const headers = { authorization: `Basic ${btoa(`${account}:${token}`)}` };
    const active = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${account}.json`, { headers });
    const binding = await fetch(`https://verify.twilio.com/v2/Services/${service}`, { headers });
    expect([active.status, binding.status]).toEqual([200, 200]);
    expect(await active.json()).toMatchObject({ sid: account, status: "active" });
    expect(await binding.json()).toMatchObject({ sid: service, account_sid: account });
  });

  test("Verify rejects a mismatched account, token or service without sending or consuming a code", async () => {
    const phone = "+12125550109";
    const provider = new TwilioVerifyProvider(sim.env);
    const { ref } = await provider.send(phone, APPS.peon);
    const state = sim.mock.registry.session("default").twilioVerify;
    const pending = state.bySid.get(ref!);
    expect(pending?.status).toBe("pending");
    for (const [field, value, status] of [
      ["TWILIO_ACCOUNT_SID", "AC_OTHER", 401],
      ["TWILIO_AUTH_TOKEN", "wrong", 401],
      ["TWILIO_VERIFY_SERVICE_SID", "VA_OTHER", 404],
    ] as const) {
      const other = new TwilioVerifyProvider({ ...sim.env, [field]: value });
      await expect(other.send(phone, APPS.peon)).rejects.toThrow(`twilio verify send failed (${status})`);
      expect(await other.check(phone, pending!.code, ref)).toBe(false);
    }
    expect(state.records).toHaveLength(1);
    expect(pending?.sends).toHaveLength(1);
    expect(pending?.attempts).toBe(0);
    expect(await provider.check(phone, pending!.code, ref)).toBe(true);
    expect(await provider.check(phone, pending!.code, ref)).toBe(false);
  });

  test("R2 SigV4 object store works with @aws-sdk/client-s3 and returns exact R2 400 XML on unauthenticated GET", async () => {
    const store = new ObjectStore({
      endpoint: sim.env.R2_ENDPOINT!,
      bucket: sim.env.R2_BUCKET!,
      accessKeyId: sim.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: sim.env.R2_SECRET_ACCESS_KEY!,
      region: "auto",
    });

    await store.write("photos/test-key.txt", "hello-r2-sigv4", { type: "text/plain" });
    const text = await store.file("photos/test-key.txt").text();
    expect(text).toBe("hello-r2-sigv4");

    const listed = await store.list({ prefix: "photos/" });
    expect(listed.contents.map((c) => c.key)).toContain("photos/test-key.txt");

    // Unauthenticated GET must return exact Cloudflare R2 400 XML expected by deploy/backup/lib.ts
    const unauth = await fetch(`${sim.r2Endpoint}/${sim.env.R2_BUCKET}/photos/test-key.txt`);
    expect(unauth.status).toBe(400);
    const xml = await unauth.text();
    expect(xml).toContain("<Code>InvalidArgument</Code>");
    expect(xml).toContain("<Message>Authorization</Message>");

    await store.delete("photos/test-key.txt");
  });

  test("CF Access serves real RSA-2048 JWKS and mints RS256 JWTs verified by Observatory AccessVerifier", async () => {
    const mintRes = await fetch(`${sim.mock.url}/_mock/cf-access/mint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ops@ntwrk.party", amr: ["mfa", "pwd"] }),
    });
    expect(mintRes.status).toBe(200);
    const { token } = (await mintRes.json()) as { token: string };

    const verifier = new AccessVerifier({
      team: sim.env.OBSERVATORY_CF_ACCESS_TEAM!,
      aud: sim.env.OBSERVATORY_CF_ACCESS_AUD!,
      certsUrl: sim.env.OBSERVATORY_CF_ACCESS_CERTS_URL!,
      now: () => clock.now(),
    });
    const verified = await verifier.verify(token);
    expect("email" in verified && verified.email).toBe("ops@ntwrk.party");
    expect("secondFactor" in verified && verified.secondFactor).toBe(true);

    // Tampered token must be rejected
    const badMint = await fetch(`${sim.mock.url}/_mock/cf-access/mint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ops@ntwrk.party", tamperSignature: true }),
    });
    const { token: badToken } = (await badMint.json()) as { token: string };
    const badResult = await verifier.verify(badToken);
    expect("error" in badResult).toBe(true);
  });

  test("Workers AI Clef classifies relay scam, minor, and ordinary messages deterministically", async () => {
    const baseOpts = {
      token: sim.env.CLOUDFLARE_AI_TOKEN!,
      accountId: sim.env.CLOUDFLARE_ACCOUNT_ID!,
      model: "clef-flash" as const,
      baseUrl: sim.env.CLOUDFLARE_AI_BASE_URL!,
    };

    const benign = await clefRun(baseOpts, {
      state: relayClefState("Looking forward to coffee at Bleecker Roasters at 5pm!"),
      questions: RELAY_CLEF_QUESTIONS,
    });
    expect(benign.answers.ordinary?.noul).toBeGreaterThanOrEqual(0.9);
    expect(benign.answers.direct_scam?.noul).toBeLessThanOrEqual(0.05);

    const scam = await clefRun(baseOpts, {
      state: relayClefState("Urgent fee needed: please wire money or send crypto bitcoin to unlock my account."),
      questions: RELAY_CLEF_QUESTIONS,
    });
    expect(scam.answers.direct_scam?.noul).toBeGreaterThanOrEqual(0.9);
    expect(scam.answers.money?.noul).toBeGreaterThanOrEqual(0.9);

    const minor = await clefRun(baseOpts, {
      state: relayClefState("I'm 16 and still in high school with my parents' curfew."),
      questions: RELAY_CLEF_QUESTIONS,
    });
    expect(minor.answers.minor?.noul).toBeGreaterThanOrEqual(0.9);
  });

  test("Blooio supports binary /media/:id upload/download and deferred delivery state machine", async () => {
    const sampleBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const putRes = await fetch(`${sim.mock.url}/blooio/media/photo-test-1`, {
      method: "PUT",
      headers: { "content-type": "image/jpeg" },
      body: sampleBytes,
    });
    expect(putRes.status).toBe(201);

    const getRes = await fetch(`${sim.mock.url}/blooio/media/photo-test-1`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(sampleBytes);

    // Deferred delivery mode
    const state = sim.mock.registry.session("default");
    setBlooioDeferredDelivery(state, true);
    try {
      const sendRes = await fetch(`${sim.env.BLOOIO_API_BASE}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${sim.env.BLOOIO_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ to: "+12125550191", text: "Deferred status test" }),
      });
      expect(sendRes.status).toBe(201);
      const sentBody = (await sendRes.json()) as { data: { id: string; status: string } };
      expect(sentBody.data.status).toBe("queued");

      const statusBefore = await fetch(`${sim.env.BLOOIO_API_BASE}/chats/%2B12125550191/messages/${sentBody.data.id}/status`, {
        headers: { authorization: `Bearer ${sim.env.BLOOIO_API_KEY}` },
      });
      expect(((await statusBefore.json()) as { data: { status: string } }).data.status).toBe("queued");

      const advRes = await fetch(`${sim.mock.url}/_mock/blooio/messages/${sentBody.data.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "delivered" }),
      });
      expect(advRes.status).toBe(200);

      const statusAfter = await fetch(`${sim.env.BLOOIO_API_BASE}/chats/%2B12125550191/messages/${sentBody.data.id}/status`, {
        headers: { authorization: `Bearer ${sim.env.BLOOIO_API_KEY}` },
      });
      expect(((await statusAfter.json()) as { data: { status: string } }).data.status).toBe("delivered");
    } finally {
      setBlooioDeferredDelivery(state, false);
    }
  });

  test("Eliza Cloud supports Calendar Free/Busy preload and signed Delivery + 422 receipt absence", async () => {
    const state = sim.mock.registry.session("default");
    const busyStart = clock.now() + 3_600_000;
    const busyEnd = busyStart + 3_600_000;
    setCloudCalendarBusy(state, "m_cal_1", [{ start: busyStart, end: busyEnd }]);

    const bridge = calendarSchedulingBridgeFromEnv(sim.env, () => clock.now());
    expect(bridge).toBeDefined();
    const obs = await bridge!.load({ app: "ntwrk", personId: "p_cal_1", memberId: "m_cal_1" });
    expect(obs).toBeDefined();
    expect((obs!.observation as { busy: unknown }).busy).toEqual([{ start: busyStart, end: busyEnd }]);

    // Signed delivery receipt before send -> 422 absence contract
    const deliveryId = "dlv_sim_001";
    const receiptBody = JSON.stringify({ id: deliveryId, to: "+12125550188", text: "hi" });
    const receiptHeaders = await svcSign(sim.env.SERVICE_TURN_SECRET!, {
      method: "POST",
      path: `${DELIVER_PATH}/receipt`,
      id: deliveryId,
      body: receiptBody,
      nowS: Math.floor(clock.now() / 1000),
    });
    const missingReceipt = await fetch(`${sim.cloudOrigin}${DELIVER_PATH}/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json", ...receiptHeaders },
      body: receiptBody,
    });
    expect(missingReceipt.status).toBe(422);

    // Signed delivery succeeds, and opted-out phone returns 403 opted_out
    setCloudOptedOut(state, "+12125550199", true);
    const optOutBody = JSON.stringify({ id: "dlv_sim_002", to: "+12125550199", text: "hi" });
    const optOutHeaders = await svcSign(sim.env.SERVICE_TURN_SECRET!, {
      method: "POST",
      path: DELIVER_PATH,
      id: "dlv_sim_002",
      body: optOutBody,
      nowS: Math.floor(clock.now() / 1000),
    });
    const optOutRes = await fetch(`${sim.cloudOrigin}${DELIVER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...optOutHeaders },
      body: optOutBody,
    });
    expect(optOutRes.status).toBe(403);
  });

  test("LLM twin produces strict explanation-before-verdict JSON for Review Judge & Engine Judges", async () => {
    const res = await fetch(`${sim.env.SURPLUS_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${sim.env.SURPLUS_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: 'You review one proposed introduction for The Network. The rubric of this proposal is "minor".' },
          { role: "user", content: "P1 and P2 friendship proposal at library." },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    const parsed = JSON.parse(data.choices[0]!.message.content) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["explanation", "checks", "verdict", "reason"]);
    expect((parsed.checks as Record<string, unknown>).minor).toBe("pass");
    expect(parsed.verdict).toBe("approve");
  });

  test("Municipal Open Data (NYC + Miami), Meetup, Webhooks Sink, Telemetry Sink, and Ops Video S3 assets work end-to-end", async () => {
    const muni = new MunicipalOpenDataProvider();
    const ctx = {
      clock,
      env: sim.env,
      allowLiveNetwork: true,
      userAgent: "ntwrk-sim-test",
      timeoutMs: 3_000,
      maxResponseBytes: 256 * 1024,
    };
    const miamiRes = await muni.fetchCandidates(
      { city: "miami", domain: "friendship", kind: "ExtPublicMunicipalEvent", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 5 },
      ctx,
    );
    expect(miamiRes.ok).toBe(true);
    expect(miamiRes.candidates.length).toBeGreaterThan(0);

    const meetup = new MeetupEventsProvider();
    expect(meetup.isConfigured({ PLATFORM_ENV: "dev", MOCK_SERVICES_URL: sim.mock.url })).toBe(true);

    // Webhooks sink & telemetry sink
    expect((await fetch(sim.env.ALERT_WEBHOOK_URL!, { method: "POST", body: JSON.stringify({ text: "alert" }) })).status).toBe(200);
    expect((await fetch(sim.env.BACKUP_HEARTBEAT_URL!, { method: "GET" })).status).toBe(204);
    expect((await fetch(sim.env.TELEMETRY_SINK_URL!, { method: "POST", body: JSON.stringify({ event: "page_view" }) })).status).toBe(202);
    const sinkState = getWebhooksSinkTwinState(sim.mock.registry.session("default"));
    expect(sinkState.events.map((e) => e.kind)).toEqual(expect.arrayContaining(["alert", "backup_heartbeat", "telemetry"]));

    // Hedra & Runway video jobs write real stub MP4 artifacts into S3 so asset_url returns 200
    const hedraRes = await fetch(`${sim.mock.url}/ops/hedra/web-app/public/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "NYC street clip" }),
    });
    expect(hedraRes.status).toBe(200);
    const hedraBody = (await hedraRes.json()) as { asset_url: string };
    const mp4Res = await fetch(hedraBody.asset_url);
    expect(mp4Res.status).toBe(200);
    expect(mp4Res.headers.get("content-type")).toBe("video/mp4");
  });

  test("Loopback security gates fail closed in staging/production while honoring Simulation Mode", () => {
    expect(isSimulationLoopbackAllowed({ PLATFORM_ENV: "production", SIMULATION_MODE: "1" })).toBe(false);
    expect(isSimulationLoopbackAllowed({ PLATFORM_ENV: "staging", SIMULATION_MODE: "1" })).toBe(false);
    expect(isSimulationLoopbackAllowed({})).toBe(false);
    expect(isSimulationLoopbackAllowed({ SIMULATION_MODE: "1" })).toBe(true);

    // MCP Turnstile script override: loopback in sim mode, canonical Cloudflare in prod
    expect(resolveMcpTurnstileScript(sim.env).scriptSrc).toBe(`${sim.mock.url}/turnstile/v0/api.js`);
    expect(
      resolveMcpTurnstileScript({ PLATFORM_ENV: "production", TURNSTILE_SCRIPT_URL: `${sim.mock.url}/turnstile/v0/api.js` }).scriptSrc,
    ).toBe("https://challenges.cloudflare.com/turnstile/v0/api.js");

    // Backup heartbeat: allows HTTP loopback ONLY in SIMULATION_MODE=1 (non-deployed)
    expect(resolveBackupHeartbeatUrl(sim.env.BACKUP_HEARTBEAT_URL, sim.env)).toBe(sim.env.BACKUP_HEARTBEAT_URL);
    expect(resolveBackupHeartbeatUrl("http://127.0.0.1:4443/ping", { PLATFORM_ENV: "dev" })).toBeUndefined();
    expect(resolveBackupHeartbeatUrl("http://127.0.0.1:4443/ping", { PLATFORM_ENV: "production", SIMULATION_MODE: "1" })).toBeUndefined();
  });

  test("DeviceBridge routes Android ADB & iOS WDA cleanly to loopback HTTP twins without spawning OS binaries", async () => {
    const bridge = new DeviceBridge({
      env: { ...sim.env, MARKETING_LIVE_DEVICE: "1" },
      clock,
    });

    const scan = await bridge.scanConnectedDevices();
    expect(scan.androidCount).toBeGreaterThanOrEqual(1);
    expect(scan.wdaReachable).toBe(true);
    const androidDev = scan.devices.find((d) => d.platform === "android")!;
    expect(androidDev.serialOrUdid).toBe("ANDROID-TWIN-0001");

    const deviceNode = {
      id: "dev_android_1",
      platform: "android" as const,
      serialOrUdid: androidDev.serialOrUdid,
      label: "pixel-twin",
      hostMachine: "sim-host",
      assignedPersona: null,
      simCarrier: "T-Mobile",
      status: "leased" as const,
      batteryPct: 82,
      tempC: 32,
      warmupDay: 7,
      warmupStage: "light_organic" as const,
      dailyActionsUsed: 0,
      dailyActionCap: 10,
      leaseHolder: "sim-runner",
      leaseExpiresAt: new Date(clock.now() + 60_000).toISOString(),
      lastSeenAt: new Date(clock.now()).toISOString(),
    };

    // Set Android twin battery inside Dafny-proved 35..80% safe band via control plane
    const telUpdate = await fetch(`${sim.mock.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: androidDev.serialOrUdid, batteryPct: 72, tempC: 32 }),
    });
    expect(telUpdate.status).toBe(200);

    const telemetry = await bridge.pollDeviceTelemetry(deviceNode);
    expect(telemetry.reachable).toBe(true);
    expect(telemetry.batteryPct).toBe(72);

    const execRes = await bridge.executeDeviceAction({ ...deviceNode, batteryPct: 72 }, { kind: "tap", x: 120, y: 340 }, {
      leaseHolder: "sim-runner",
      dryRun: false,
      lockdown: false,
      targetStopped: false,
    });
    expect(execRes.ok, `execRes failed: ${execRes.reason}`).toBe(true);
    expect(execRes.executed).toBe(true);
    expect(execRes.reason).toMatch(/loopback ADB twin|emulated Android twin/i);
  });

  test("Work-Comms twin serves work-email, video meetings, Daily.co /v1/rooms, and openstreetmap fault paths", async () => {
    expect(sim.env.WORK_EMAIL_API_URL).toBe(`${sim.mock.url}/work-comms/work-email`);
    expect(sim.env.WORK_EMAIL_API_KEY).toBeTruthy();
    expect(sim.env.VIDEO_MEETING_API_URL).toBe(`${sim.mock.url}/work-comms/video`);
    expect(sim.env.VIDEO_MEETING_API_KEY).toBeTruthy();

    // 1. Work-email send + idempotency + bounce
    const sendRes = await fetch(`${sim.env.WORK_EMAIL_API_URL}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sim.env.WORK_EMAIL_API_KEY}`,
        "idempotency-key": "sim-wem-1",
      },
      body: JSON.stringify({
        to: ["candidate@example.test", "manager@example.test"],
        subject: "Warm intro: Staff Systems Engineer",
        text: "Connecting you both.",
        opportunityId: "opp-wc-1",
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as { ok: boolean; id: string; status: string };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.status).toBe("sent");

    const bounceRes = await fetch(`${sim.env.WORK_EMAIL_API_URL}/bounce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: sendBody.id, reason: "mailbox_full" }),
    });
    expect(bounceRes.status).toBe(200);
    expect(((await bounceRes.json()) as { bouncedCount: number }).bouncedCount).toBe(1);

    // 2. Bespoke video meetings create + reschedule
    const mtgRes = await fetch(`${sim.env.VIDEO_MEETING_API_URL}/meetings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sim.env.VIDEO_MEETING_API_KEY}`,
      },
      body: JSON.stringify({ title: "Cofounder call", startAt: clock.now() + 3_600_000, durationMinutes: 30 }),
    });
    expect(mtgRes.status).toBe(201);
    const mtg = (await mtgRes.json()) as { id: string; url: string };
    expect(mtg.url).toMatch(/^https:\/\/meet\.ntwrk\.party\/room\//);

    const patchRes = await fetch(`${sim.env.VIDEO_MEETING_API_URL}/meetings/${encodeURIComponent(mtg.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ startAt: clock.now() + 7_200_000 }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { status: string }).status).toBe("rescheduled");

    // 3. Daily.co /v1/rooms via strict twin-fetch rewrite from https://api.daily.co/v1/rooms
    const dailyRes = await fetch("https://api.daily.co/v1/rooms", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer daily-test-key" },
      body: JSON.stringify({ name: "sim-daily-room-1", privacy: "private" }),
    });
    expect(dailyRes.status).toBe(200);
    const dailyBody = (await dailyRes.json()) as { name: string; url: string };
    expect(dailyBody.name).toBe("sim-daily-room-1");
    expect(dailyBody.url).toBe("https://ntwrk.daily.co/sim-daily-room-1");

    const daily = videoMeetingTransportFromEnv({ PLATFORM_ENV: "dev", DAILY_API_KEY: "daily-test-key" }, clock)!;
    const firstAt = clock.now() + 24 * 3_600_000;
    const room = await daily.create({ oppId: "opp-wc-daily", app: "peon", candidateId: "c1", managerId: "m1", startAt: firstAt, title: "Video intro" });
    expect(room).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/ntwrk\.daily\.co\/ntwrk-opp-wc-daily\?t=/) });
    let meetingId = room.ok ? room.id : undefined;
    for (const startAt of [firstAt + 24 * 3_600_000, firstAt + 48 * 3_600_000]) {
      const moved = await daily.update!({ oppId: "opp-wc-daily", ...(meetingId ? { meetingId } : {}), startAt, title: "Video intro" });
      expect(moved).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/ntwrk\.daily\.co\/ntwrk-opp-wc-daily(\?t=.*)?$/) });
      meetingId = moved.ok ? moved.id : undefined;
      const read = await fetch("https://api.daily.co/v1/rooms/ntwrk-opp-wc-daily", { headers: { authorization: "Bearer daily-test-key" } });
      expect(((await read.json()) as { config: { nbf: number } }).config.nbf).toBe(Math.floor(startAt / 1000) - 600);
    }

    // 4. OpenStreetMap fault path matches /tiles/*
    const faultRes = await fetch(`${sim.mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "openstreetmap", status: 503, remaining: 1 }),
    });
    expect(faultRes.status).toBe(200);
    const tileFail = await fetch(`${sim.mock.url}/tiles/12/1205/1539.png`);
    expect(tileFail.status).toBe(503);
    const tileOk = await fetch(`${sim.mock.url}/tiles/12/1205/1539.png`);
    expect(tileOk.status).toBe(200);
  });
});
