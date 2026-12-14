import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("dub tag case variants", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });
  const create = async (body: Record<string, unknown>) => {
    const res = await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { tagNames: string[]; tags: unknown[] };
  };
  it("collapses the same tag in different cases across fields into one tag", async () => {
    const link = await create({ url: "https://ntwrk.party/a", key: "tag-case-a", tagIds: ["News"], tagNames: [{ name: "news" }], tags: " NEWS " });
    expect(link.tagNames).toEqual(["News"]);
    expect(link.tags).toHaveLength(1);
  });
  it("keeps distinct tags", async () => {
    const link = await create({ url: "https://ntwrk.party/b", key: "tag-case-b", tags: ["News", "Sports"] });
    expect(link.tagNames).toEqual(["News", "Sports"]);
  });
});
