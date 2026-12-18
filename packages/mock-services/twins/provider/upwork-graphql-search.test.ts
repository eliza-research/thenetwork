import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

interface Connection {
  totalCount: number;
  edges: Array<{ node: { id: string } }>;
}

describe("upwork GraphQL job search", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const search = async (variables: Record<string, unknown>): Promise<Connection> => {
    const res = await fetch(`${mock.url}/exchange/upwork/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "query { marketplaceJobPostings { totalCount edges { node { id } } } }", variables }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { marketplaceJobPostings: Connection } };
    return body.data.marketplaceJobPostings;
  };

  it("returns no jobs when the search expression matches nothing", async () => {
    const connection = await search({ query: "zxqvbnm" });
    expect(connection.totalCount).toBe(0);
    expect(connection.edges).toEqual([]);
  });

  it("reports the full match count, not the page size, in totalCount", async () => {
    const listed = (await (await fetch(`${mock.url}/exchange/upwork/jobs?limit=50`)).json()) as { total: number };
    expect(listed.total).toBeGreaterThan(1);

    const connection = await search({ limit: 1 });
    expect(connection.edges).toHaveLength(1);
    expect(connection.totalCount).toBe(listed.total);
  });
});
