import { describe, expect, test } from "vitest";
import { addMember, call, connect, origin, PHONE_A, PHONE_B, setup } from "./harness.ts";

describe("MCP platformHooks child-safety minorMember and readProfile guards", () => {
  test("confirmed minor never receives adult dealbreakers via read_profile or get_context", async () => {
    const url = `${origin("ntwrk.party")}/mcp`;
    const env = setup();

    const minorId = await addMember(env, PHONE_A, [{ app: "ntwrk", state: "active" }], 16);
    await env.accounts.recordConsent({ e164: PHONE_A, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });
    const base = (await env.people.getMembership(minorId, "ntwrk"))!;
    await env.people.putMembership({
      ...base,
      profile: {
        about: "High school chess club",
        homeCity: "nyc",
        dealbreakers: ["no smokers", "wants kids"],
        redLines: ["no_alcohol"],
      },
    });

    const token = (await connect(env, "ntwrk.party", PHONE_A, { resource: url, scope: "membership:read profile:read" })).token.access_token;

    const readRes = await call(env, url, "read_profile", {}, { token });
    expect(readRes.res.status).toBe(200);
    const readData = readRes.body!.result.structuredContent;
    expect(readData.profile?.about).toBe("High school chess club");
    expect(readData.profile?.dealbreakers).toBeUndefined();

    const ctxRes = await call(env, url, "get_context", {}, { token });
    expect(ctxRes.res.status).toBe(200);
    const ctxData = ctxRes.body!.result.structuredContent;
    expect(ctxData.profile?.dealbreakers).toBeUndefined();
  });

  test("open minor_signal enforces minorMember=true and strips dealbreakers, workModes, and exchangeEnabled in read_profile", async () => {
    const url = `${origin("ntwrk.party")}/mcp`;
    const env = setup();

    const adultId = await addMember(env, PHONE_B, [{ app: "ntwrk", state: "active" }], 28);
    await env.accounts.recordConsent({ e164: PHONE_B, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });
    const base = (await env.people.getMembership(adultId, "ntwrk"))!;
    await env.people.putMembership({
      ...base,
      profile: {
        about: "Product designer",
        homeCity: "nyc",
        dealbreakers: ["no smokers"],
        exchangeEnabled: true,
        workModes: {
          jobsSeeking: true,
          jobsOffering: false,
          gigsSeeking: false,
          gigsOffering: false,
          cofounderOpen: true,
        },
      },
    });

    const token = (await connect(env, "ntwrk.party", PHONE_B, { resource: url, scope: "membership:read profile:read" })).token.access_token;

    // With open minor signal, adult must be treated as minor across minorMember and readProfile
    env.people.setMinorSignalOpen(adultId, true);

    const statusRes = await call(env, url, "check_status", {}, { token });
    expect(statusRes.res.status).toBe(200);
    expect(String(statusRes.body!.result.structuredContent.next_step)).toMatch(/18|adult|waitlist/i);

    const readRes = await call(env, url, "read_profile", {}, { token });
    expect(readRes.res.status).toBe(200);
    const readData = readRes.body!.result.structuredContent;
    expect(readData.profile?.dealbreakers).toBeUndefined();
    expect(readData.profile?.work_modes).toBeUndefined();
    expect(readData.profile?.exchange_enabled).toBeUndefined();

    // Once minor signal is cleared, minor notice disappears and adult profile fields are visible again
    env.people.setMinorSignalOpen(adultId, false);
    const adultStatusRes = await call(env, url, "check_status", {}, { token });
    expect(adultStatusRes.res.status).toBe(200);
    expect(adultStatusRes.body!.result.structuredContent.next_step).not.toBe(statusRes.body!.result.structuredContent.next_step);
    const restoredRes = await call(env, url, "read_profile", {}, { token });
    expect(restoredRes.res.status).toBe(200);
    const restored = restoredRes.body!.result.structuredContent;
    expect(restored.profile?.dealbreakers).toEqual(["no smokers"]);
    expect(restored.profile?.exchange_enabled).toBe(true);
    expect(restored.profile?.work_modes?.jobsSeeking).toBe(true);

    // Safety-quarantined member fails closed on read_profile
    await env.accounts.recordSafetyQuarantine(adultId, "safety_review", "ntwrk");
    const heldRes = await call(env, url, "read_profile", {}, { token });
    expect(heldRes.res.status).toBe(200);
    expect(heldRes.body!.result.structuredContent.profile).toBeNull();
  });
});
