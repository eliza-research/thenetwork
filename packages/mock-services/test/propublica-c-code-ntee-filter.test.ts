import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";

type ProPublicaResponse = {
  total_results: number;
  organizations: Array<{ subseccd: number; ntee_code: string }>;
};

describe("discovery ProPublica c_code[id] and ntee[id] filters", () => {
  let mock: Awaited<ReturnType<typeof startMockServices>>;
  const session = "propublica-c-code-ntee-filter";

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    const seed = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-session": session,
      },
      body: JSON.stringify({
        profile: "default",
        cities: ["nyc", "sf", "la", "chicago", "miami"],
      }),
    });
    expect(seed.status).toBe(200);
  });

  afterAll(async () => {
    await mock.close();
  });

  async function propublica(query: string): Promise<ProPublicaResponse> {
    const response = await fetch(
      `${mock.url}/discovery/propublica?per_page=50${query}`,
      { headers: { "x-mock-session": session } },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as ProPublicaResponse;
  }

  it("honors the documented c_code[id] and ntee[id] filters", async () => {
    const all = await propublica("");
    expect(all.organizations.length).toBeGreaterThan(0);
    expect(all.total_results).toBe(all.organizations.length);
    expect(all.organizations.every((o) => o.subseccd === 3)).toBe(true);
    expect(all.organizations.every((o) => o.ntee_code === "A20")).toBe(true);

    const cCode3 = await propublica("&c_code%5Bid%5D=3");
    expect(cCode3.total_results).toBe(all.total_results);
    expect(cCode3.organizations).toHaveLength(all.organizations.length);

    const ntee1 = await propublica("&ntee%5Bid%5D=1");
    expect(ntee1.total_results).toBe(all.total_results);
    expect(ntee1.organizations).toHaveLength(all.organizations.length);

    const cCode4 = await propublica("&c_code%5Bid%5D=4");
    expect(cCode4.organizations).toHaveLength(0);
    expect(cCode4.total_results).toBe(0);

    const ntee2 = await propublica("&ntee%5Bid%5D=2");
    expect(ntee2.organizations).toHaveLength(0);
    expect(ntee2.total_results).toBe(0);
  });
});
