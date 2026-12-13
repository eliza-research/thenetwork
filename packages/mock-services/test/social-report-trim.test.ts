import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock social report trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("a padded target is reported under its clean handle", async () => {
    const mock = await startMockServices({ seed: 276 });
    servers.push(mock);
    const post = (body: unknown) => fetch(`${mock.url}/social/x/reports`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const res = await post({ targetHandle: " @Alice ", reporterHandle: " @Bob " });
    expect(res.status).toBe(201);
    expect((await res.json() as { targetHandle: string }).targetHandle).toBe("alice");
    const blank = await post({ targetHandle: "   " });
    expect((await blank.json() as { targetHandle: string }).targetHandle).not.toBe("");
  });
});
