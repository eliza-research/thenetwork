import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("LinkedIn people search paging", () => {
  const servers: Array<MockServicesServer> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function spawnMock(seed = 42): Promise<MockServicesServer> {
    const mock = await startMockServices({ seed });
    servers.push(mock);
    return mock;
  }

  type PeoplePage = {
    elements: Array<{ citizenId: string; handle: string }>;
    total: number;
    page?: number;
  };

  async function people(mock: MockServicesServer, qs: string): Promise<PeoplePage> {
    const res = await fetch(`${mock.url}/social/linkedin/v2/people${qs}`);
    assert.equal(res.status, 200);
    return (await res.json()) as PeoplePage;
  }

  it("reports total as the full match count and pages past the limit", async () => {
    const mock = await spawnMock(42);
    const first = await people(mock, "?city=nyc&limit=2");
    assert.equal(first.elements.length, 2);
    assert.ok(first.total > 2, `expected total > 2, got ${first.total}`);
    const second = await people(mock, "?city=nyc&limit=2&page=2");
    assert.equal(second.elements.length, 2);
    assert.equal(second.total, first.total);
    assert.equal(second.page, 2);
    const firstIds = new Set(first.elements.map((e) => e.citizenId));
    assert.ok(second.elements.every((e) => !firstIds.has(e.citizenId)), "page 2 must not repeat page 1");
  });

  it("returns an empty page past the last page instead of repeating page 1", async () => {
    const mock = await spawnMock(42);
    const first = await people(mock, "?city=nyc&limit=2");
    const lastPage = Math.ceil(first.total / 2) + 1;
    const beyond = await people(mock, `?city=nyc&limit=2&page=${lastPage}`);
    assert.equal(beyond.elements.length, 0);
    assert.equal(beyond.total, first.total);
  });

  it("keeps the default first page unchanged", async () => {
    const mock = await spawnMock(42);
    const unpaged = await people(mock, "?city=nyc");
    const paged = await people(mock, "?city=nyc&limit=25&page=1");
    assert.deepEqual(
      paged.elements.map((e) => e.citizenId),
      unpaged.elements.map((e) => e.citizenId),
    );
    assert.equal(paged.total, unpaged.total);
  });
});
