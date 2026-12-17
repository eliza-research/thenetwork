import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("dub link external ids", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a second link with an externalId that is already taken, on create and on rename", async () => {
    const create = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/ops/dub/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const first = await create({
      url: "https://ntwrk.party/first",
      key: "ext-first",
      externalId: "campaign-1",
    });
    expect(first.status).toBe(200);

    const duplicate = await create({
      url: "https://example.com/hijack",
      key: "ext-duplicate",
      externalId: "campaign-1",
    });
    expect(duplicate.status).toBe(409);

    const byExternalId = await fetch(`${mock.url}/ops/dub/links/ext_campaign-1`);
    expect(byExternalId.status).toBe(200);
    expect(((await byExternalId.json()) as { key: string }).key).toBe("ext-first");

    const other = (await (
      await create({ url: "https://ntwrk.party/other", key: "ext-other" })
    ).json()) as { id: string };
    const rename = await fetch(`${mock.url}/ops/dub/links/${other.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ externalId: "campaign-1" }),
    });
    expect(rename.status).toBe(409);

    const stillFirst = await fetch(`${mock.url}/ops/dub/links/ext_campaign-1`);
    expect(((await stillFirst.json()) as { key: string }).key).toBe("ext-first");
  });
});
