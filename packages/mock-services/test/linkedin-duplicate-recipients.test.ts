import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("mock LinkedIn duplicate recipients", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("sends one DM when a recipient is listed repeatedly", async () => {
    const mock = await startMockServices({ seed: 269 });
    servers.push(mock);
    const res = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipients: ["li_dup_target", " li_dup_target ", "LI_DUP_TARGET"], body: "hello" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ids: string[]; recipients: string[] };
    expect(body.ids).toHaveLength(1);
    expect(body.recipients).toEqual(["li_dup_target"]);
  });
});
