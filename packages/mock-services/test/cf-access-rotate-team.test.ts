import { describe, expect, test } from "vitest";
import {
  ensureCfAccessKeys,
  rotateCfAccessKey,
  summarizeCfAccessState,
} from "../src/services/cf-access.ts";
import type { MockSessionState } from "../src/state.ts";

describe("CF Access key rotation for a new team", () => {
  test("rotating with a team moves the twin identity to that team", async () => {
    const state = { startMs: 1_700_000_000_000 } as unknown as MockSessionState;
    await ensureCfAccessKeys(state, state.startMs, "acme");
    expect(summarizeCfAccessState(state)).toMatchObject({
      team: "acme",
      domain: "acme.cloudflareaccess.com",
      issuer: "https://acme.cloudflareaccess.com",
    });

    await rotateCfAccessKey(state, state.startMs + 1_000, { team: "globex" });
    expect(summarizeCfAccessState(state)).toMatchObject({
      team: "globex",
      domain: "globex.cloudflareaccess.com",
      issuer: "https://globex.cloudflareaccess.com",
    });
  });

  test("rotating with a blank team keeps the current identity", async () => {
    const state = { startMs: 1_700_000_000_000 } as unknown as MockSessionState;
    await ensureCfAccessKeys(state, state.startMs, "acme");
    await rotateCfAccessKey(state, state.startMs + 1_000, { team: "   " });
    expect(summarizeCfAccessState(state)).toMatchObject({
      team: "acme",
      domain: "acme.cloudflareaccess.com",
      issuer: "https://acme.cloudflareaccess.com",
    });
  });
});
