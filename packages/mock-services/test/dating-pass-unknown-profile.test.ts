import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${mock.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function feedProfileId(app: string): Promise<string> {
  const res = await fetch(`${mock.url}/dating/${app}/v1/feed?city=nyc`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, any>;
  return body.profiles[0].id as string;
}

describe("dating pass rejects unknown or cross-app profiles", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await post("/_mock/reset", { seed: 42, startMs });
  });

  it("rejects passing an unknown profile by path id", async () => {
    const res = await post("/dating/hinge/v1/pass/profile_nope_99", {});
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("profile_not_found");
    expect(res.body.profileId).toBe("profile_nope_99");
  });

  it("rejects passing a profile from another app", async () => {
    const bumbleProfileId = await feedProfileId("bumble");
    const res = await post(`/dating/hinge/v1/pass/${bumbleProfileId}`, {});
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("profile_not_found");
    expect(res.body.profileId).toBe(bumbleProfileId);
  });

  it("rejects passing an unknown profile by body profileId", async () => {
    const res = await post("/dating/hinge/v1/pass", { profileId: "profile_nope_99" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("profile_not_found");
    expect(res.body.profileId).toBe("profile_nope_99");
  });

  it("still passes a real same-app profile", async () => {
    const hingeProfileId = await feedProfileId("hinge");
    const res = await post(`/dating/hinge/v1/pass/${hingeProfileId}`, {});
    expect(res.status).toBe(200);
    expect(res.body.action).toBe("passed");
    expect(res.body.profileId).toBe(hingeProfileId);
  });
});
