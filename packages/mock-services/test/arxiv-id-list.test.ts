import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("arXiv id_list", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await server.close();
  });

  async function listArxiv(query: string): Promise<{ ids: string[]; total: number }> {
    const response = await fetch(`${server.baseUrl}/discovery/arxiv?${query}`);
    expect(response.status).toBe(200);
    const body = await response.text();
    const ids = [...body.matchAll(/<id>https?:\/\/arxiv\.org\/abs\/([^<]+)<\/id>/g)].map((match) => match[1]!);
    const total = Number(body.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/)?.[1]);
    return { ids, total };
  }

  test("returns only the requested papers", async () => {
    const all = await listArxiv("search_query=all:cs&max_results=5");
    expect(all.ids.length).toBeGreaterThan(2);

    const one = await listArxiv(`id_list=${all.ids[1]}`);
    expect(one.ids).toEqual([all.ids[1]]);
    expect(one.total).toBe(1);

    const two = await listArxiv(`id_list=${all.ids[0]},${all.ids[2]}`);
    expect(two.ids).toEqual([all.ids[0], all.ids[2]]);
    expect(two.total).toBe(2);

    const versioned = await listArxiv(`id_list=${all.ids[1]}v1`);
    expect(versioned.ids).toEqual([all.ids[1]]);
    expect(versioned.total).toBe(1);
  });

  test("returns no papers for an unknown id", async () => {
    const unknown = await listArxiv("id_list=0000.00000");
    expect(unknown.ids).toEqual([]);
    expect(unknown.total).toBe(0);
  });
});
