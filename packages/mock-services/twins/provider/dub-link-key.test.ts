import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("dub link keys", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a second link with a key that is already taken, on create and on rename", async () => {
    const create = (body: Record<string, unknown>) =>
      fetch(`${mock.url}/ops/dub/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const first = await create({ url: "https://ntwrk.party/first", key: "qr-dup" });
    expect(first.status).toBe(200);

    const duplicate = await create({ url: "https://example.com/hijack", key: "qr-dup" });
    expect(duplicate.status).toBe(409);

    const redirect = await fetch(`${mock.url}/go/qr-dup`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://ntwrk.party/first");

    const other = (await (await create({ url: "https://ntwrk.party/other", key: "qr-other" })).json()) as {
      id: string;
    };
    const rename = await fetch(`${mock.url}/ops/dub/links/${other.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "qr-dup" }),
    });
    expect(rename.status).toBe(409);

    const otherRedirect = await fetch(`${mock.url}/go/qr-other`, { redirect: "manual" });
    expect(otherRedirect.status).toBe(302);
    expect(otherRedirect.headers.get("location")).toBe("https://ntwrk.party/other");
  });
});
