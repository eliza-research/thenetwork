import { describe, expect, test } from "vitest";
import Ajv from "ajv";
import { addMember, call, connect, origin, PHONE_A, PHONE_B, rpc, setup } from "./harness.ts";

describe("MCP googleConnection outputSchema and safety/status gating", () => {
  test("check_status and get_context validate against advertised outputSchema when googleConnection is wired", async () => {
    const url = `${origin("ntwrk.party")}/mcp`;
    const env = setup({
      googleConnection: async () => ({
        connected: true,
        lastSyncedAt: "2026-10-08T11:30:00.000Z",
        connectUrl: "https://ntwrk.party/connect",
      }),
    });
    const listed = await rpc(env, url, "tools/list");
    expect(listed.res.status).toBe(200);
    const ajv = new Ajv({ strict: true, allErrors: true });
    const validators = new Map<string, ReturnType<typeof ajv.compile>>();
    for (const tool of listed.body!.result.tools) {
      validators.set(tool.name, ajv.compile(tool.outputSchema));
    }

    await addMember(env, PHONE_A, [{ app: "ntwrk", state: "active" }], 30);
    await env.accounts.recordConsent({ e164: PHONE_A, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });
    const token = (await connect(env, "ntwrk.party", PHONE_A, { resource: url, scope: "membership:read profile:read" })).token.access_token;

    for (const tool of ["check_status", "get_context"] as const) {
      const res = await call(env, url, tool, {}, { token });
      expect(res.res.status).toBe(200);
      const structured = res.body!.result.structuredContent;
      expect(structured).toMatchObject({
        google_connected: true,
        google_last_synced_at: "2026-10-08T11:30:00.000Z",
        connect_url: "https://ntwrk.party/connect",
      });
      const valid = validators.get(tool)!;
      expect(valid(structured), `${tool}: ${JSON.stringify(valid.errors)}`).toBe(true);
    }
  });

  test("minors, minor-signal holds, invited, onboarding, and stopped members never receive google_connected or connect_url", async () => {
    const url = `${origin("ntwrk.party")}/mcp`;
    let hookCalls = 0;
    const env = setup({
      googleConnection: async () => {
        hookCalls++;
        return {
          connected: true,
          lastSyncedAt: "2026-10-08T11:30:00.000Z",
          connectUrl: "https://ntwrk.party/connect",
        };
      },
    });

    // 1. Minor member (age 16) on active membership must never get googleConnection fields in check_status or get_context
    await addMember(env, PHONE_A, [{ app: "ntwrk", state: "active" }], 16);
    await env.accounts.recordConsent({ e164: PHONE_A, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });
    const minorToken = (await connect(env, "ntwrk.party", PHONE_A, { resource: url, scope: "membership:read profile:read" })).token.access_token;

    for (const tool of ["check_status", "get_context"] as const) {
      const res = await call(env, url, tool, {}, { token: minorToken });
      expect(res.res.status).toBe(200);
      const data = res.body!.result.structuredContent;
      expect(data.google_connected, `${tool} minor google_connected`).toBeUndefined();
      expect(data.google_last_synced_at, `${tool} minor google_last_synced_at`).toBeUndefined();
      expect(data.connect_url, `${tool} minor connect_url`).toBeUndefined();
    }
    expect(hookCalls).toBe(0);

    // 2. Adult member in non-active states (invited, onboarding, paused/stopped) must never get googleConnection fields
    const adultId = await addMember(env, PHONE_B, [{ app: "ntwrk", state: "active" }], 30);
    await env.accounts.recordConsent({ e164: PHONE_B, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });
    const adultToken = (await connect(env, "ntwrk.party", PHONE_B, { resource: url, scope: "membership:read profile:read" })).token.access_token;
    const baseMembership = (await env.people.getMembership(adultId, "ntwrk"))!;

    for (const state of ["invited", "onboarding", "paused"] as const) {
      await env.people.putMembership({ ...baseMembership, state });
      for (const tool of ["check_status", "get_context"] as const) {
        const res = await call(env, url, tool, {}, { token: adultToken });
        expect(res.res.status).toBe(200);
        const data = res.body!.result.structuredContent;
        expect(data.google_connected, `${tool} ${state} google_connected`).toBeUndefined();
        expect(data.google_last_synced_at, `${tool} ${state} google_last_synced_at`).toBeUndefined();
        expect(data.connect_url, `${tool} ${state} connect_url`).toBeUndefined();
      }
    }
    expect(hookCalls).toBe(0);

    // 3. Active adult with open minor signal fails closed at platformHooks.googleConnection
    await env.people.putMembership({ ...baseMembership, state: "active" });
    env.people.setMinorSignalOpen(adultId, true);
    for (const tool of ["check_status", "get_context"] as const) {
      const res = await call(env, url, tool, {}, { token: adultToken });
      expect(res.res.status).toBe(200);
      const data = res.body!.result.structuredContent;
      expect(data.google_connected, `${tool} minor_signal google_connected`).toBeUndefined();
      expect(data.connect_url, `${tool} minor_signal connect_url`).toBeUndefined();
    }
    expect(hookCalls).toBe(0);

    // 4. Once minor signal is cleared, the active adult receives googleConnection fields
    env.people.setMinorSignalOpen(adultId, false);
    const activeRes = await call(env, url, "check_status", {}, { token: adultToken });
    expect(activeRes.res.status).toBe(200);
    expect(activeRes.body!.result.structuredContent).toMatchObject({
      status: "active",
      google_connected: true,
      google_last_synced_at: "2026-10-08T11:30:00.000Z",
      connect_url: "https://ntwrk.party/connect",
    });
    expect(hookCalls).toBe(1);
  });
});
