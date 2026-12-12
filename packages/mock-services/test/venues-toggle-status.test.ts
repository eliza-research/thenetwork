import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("venue closure toggle status validation", () => {
  let server: MockServicesServer;
  const headers = { "content-type": "application/json", "x-mock-session": "venues-toggle" };
  const placeId = "gp_nyc_bleecker_roasters";
  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });
  afterAll(async () => { await server?.stop(true); });

  async function toggle(status: unknown) {
    return fetch(`${server.url}/_mock/venues/${placeId}/status`, {
      method: "POST", headers, body: JSON.stringify({ status }),
    });
  }

  test("an unknown status is refused and does not reopen a closed venue", async () => {
    const closed = await toggle("CLOSED_TEMPORARILY");
    expect(closed.status).toBe(200);
    const garbage = await toggle("GARBAGE");
    expect(garbage.status).toBe(400);
    const place = await fetch(`${server.url}/google/places/v1/places/${placeId}`, { headers });
    expect(place.status).toBe(200);
    const payload = (await place.json()) as { businessStatus: string };
    expect(payload.businessStatus).toBe("CLOSED_TEMPORARILY");
    const reopened = await toggle("OPERATIONAL");
    expect(reopened.status).toBe(200);
  });
});
