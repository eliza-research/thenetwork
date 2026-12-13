import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock social id trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("a tweet is readable by its padded id", async () => {
    const mock = await startMockServices({ seed: 275 });
    servers.push(mock);
    const posted = await fetch(`${mock.url}/social/x/2/tweets`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }),
    });
    const postedJson = await posted.json() as { data: { id: string } };
    const res = await fetch(`${mock.url}/social/x/2/tweets/%20${postedJson.data.id}%20`);
    expect(res.status).toBe(200);
    const json = await res.json() as { data: { id: string } };
    expect(json.data.id).toBe(postedJson.data.id);
  });
});
