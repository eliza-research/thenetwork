import { describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";

const SESSION = { "x-mock-session": "lever-postings-page" };

async function seedBoard(baseUrl: string): Promise<void> {
  const jobs = [
    { text: "First Role", team: "Engineering", location: "New York" },
    { text: "Second Role", team: "Product", location: "San Francisco" },
    { text: "Third Role", team: "Engineering", location: "San Francisco" },
  ];
  for (const job of jobs) {
    const res = await fetch(`${baseUrl}/ats/lever/v0/postings/lever-page-board`, {
      method: "POST",
      headers: { ...SESSION, "content-type": "application/json" },
      body: JSON.stringify(job),
    });
    expect(res.status).toBe(201);
  }
}

async function postingTitles(baseUrl: string, query: string): Promise<string[]> {
  const res = await fetch(
    `${baseUrl}/ats/lever/v0/postings/lever-page-board?mode=json${query}`,
    { headers: SESSION },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as Array<{ text: string }>;
  return body.map((posting) => posting.text);
}

describe("lever twin postings paging and filters", () => {
  it("honors skip and limit", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    try {
      await seedBoard(mock.url);
      expect(await postingTitles(mock.url, "")).toEqual(["First Role", "Second Role", "Third Role"]);
      expect(await postingTitles(mock.url, "&skip=1&limit=1")).toEqual(["Second Role"]);
      expect(await postingTitles(mock.url, "&skip=2&limit=100")).toEqual(["Third Role"]);
      expect(await postingTitles(mock.url, "&limit=0")).toEqual([]);
    } finally {
      await mock.stop(true);
    }
  });

  it("filters by repeated team and location values", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    try {
      await seedBoard(mock.url);
      expect(await postingTitles(mock.url, "&team=Engineering")).toEqual(["First Role", "Third Role"]);
      expect(
        await postingTitles(mock.url, "&team=Engineering&team=Product&location=San%20Francisco"),
      ).toEqual(["Second Role", "Third Role"]);
    } finally {
      await mock.stop(true);
    }
  });
});
