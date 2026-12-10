import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("venues runtime closure toggle", () => {
  let mock: MockServicesServer;
  const id = "gp_nyc_bleecker_roasters";

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const setStatus = (status: unknown) =>
    fetch(`${mock.url}/_mock/venues/${id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });

  it("refuses an unknown status instead of silently reopening a closed venue", async () => {
    const closed = await setStatus("CLOSED_PERMANENTLY");
    expect(closed.status).toBe(200);
    expect((await closed.json()).businessStatus).toBe("CLOSED_PERMANENTLY");

    for (const bad of ["CLOSED", "closed-permanently", 123]) {
      const res = await setStatus(bad);
      expect(res.status).toBe(400);
    }

    // A missing or unparseable body must not default to OPERATIONAL either.
    for (const raw of ["", "{}", "null", "status=CLOSED_PERMANENTLY", "{\"status\":"]) {
      const res = await fetch(`${mock.url}/_mock/venues/${id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw,
      });
      expect(res.status).toBe(400);
    }

    const place = await fetch(`${mock.url}/google/places/v1/places/${id}`);
    expect(place.status).toBe(200);
    expect((await place.json()).businessStatus).toBe("CLOSED_PERMANENTLY");

    const reopened = await setStatus(" OPERATIONAL ");
    expect(reopened.status).toBe(200);
    expect((await reopened.json()).businessStatus).toBe("OPERATIONAL");
  });
});
