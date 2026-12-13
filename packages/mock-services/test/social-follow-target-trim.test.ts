import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("mock social follow target trimming", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => { while (servers.length > 0) await servers.pop()!.stop(true); });
  it("trims the target and refuses blanks", async () => {
    const mock = await startMockServices({ seed: 270 });
    servers.push(mock);
    const post = (path: string, payload: unknown) => fetch(`${mock.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const followed = await post("/social/x/follow", { targetHandle: " @Alice " });
    expect(followed.status).toBe(200);
    expect((await followed.json() as { target: string }).target).toBe("alice");
    expect((await post("/social/x/follow", { targetHandle: "   " })).status).toBe(400);
    expect((await post("/social/x/2/users/me/following", { target_user_id: "  " })).status).toBe(400);
    const blocked = await post("/social/x/block", { targetHandle: " @Bob " });
    expect((await blocked.json() as { target: string }).target).toBe("bob");
  });
});
