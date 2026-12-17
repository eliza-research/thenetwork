import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;
beforeAll(async () => {
  mock = await startMockServices({ port: 0 });
});
afterAll(async () => {
  await mock.stop();
});

async function call(path: string, init?: RequestInit) {
  const res = await fetch(mock.url + path, init);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const post = (path: string, body: Record<string, unknown>) =>
  call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("social DM request decision", () => {
  it("refuses to flip or replay a decided DM request", async () => {
    const people = await call("/social/linkedin/v2/people?limit=10");
    const elements = people.body.elements as Array<{ handle?: string }>;
    let requestId = "";
    for (const person of elements) {
      if (!person.handle) continue;
      const sent = await post("/social/x/2/dm_conversations/with/" + encodeURIComponent(person.handle) + "/messages", { text: "hello" });
      const data = sent.body.data as { dm_request_id?: string } | undefined;
      if (data?.dm_request_id) {
        requestId = data.dm_request_id;
        break;
      }
    }
    expect(requestId).not.toBe("");
    const accepted = await post("/social/x/dm_requests/" + requestId + "/accept", {});
    expect(accepted.status).toBe(200);
    expect((accepted.body.request as { status?: string }).status).toBe("accepted");
    for (const verb of ["accept", "ignore", "block"]) {
      const again = await post("/social/x/dm_requests/" + requestId + "/" + verb, {});
      expect(again.status).toBe(409);
      expect(again.body.error).toBe("dm_request_not_pending");
      expect(again.body.status).toBe("accepted");
    }
  });
});
