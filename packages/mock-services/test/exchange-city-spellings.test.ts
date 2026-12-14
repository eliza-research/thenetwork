import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("mock exchange city spellings", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 53 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const postCity = async (spelling: string): Promise<string> => {
    const res = await fetch(`${mock.url}/exchange/craigslist/${encodeURIComponent(spelling)}/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Bike" }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { listing: { city: string } };
    return json.listing.city;
  };

  test("city-and-state spellings land in their own city, not the nyc default", async () => {
    expect(await postCity("Chicago, IL")).toBe("chicago");
    expect(await postCity("Miami, FL")).toBe("miami");
    expect(await postCity("SF Bay Area")).toBe("sf");
    expect(await postCity("Los Angeles, CA")).toBe("la");
    expect(await postCity("New York, NY")).toBe("nyc");
  });

  test("plain codes and unknown places keep their verdicts", async () => {
    expect(await postCity("chicago")).toBe("chicago");
    expect(await postCity("mia")).toBe("miami");
    expect(await postCity("sf")).toBe("sf");
    expect(await postCity("Austin")).toBe("nyc");
  });
});
