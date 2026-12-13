import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("email recipient trimming", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42 }); });
  afterAll(async () => { await mock.stop(true); });
  it("padded, duplicate and blank recipients collapse to one", async () => {
    const res = await fetch(`${mock.url}/email/smtp/send`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: " ops@ntwrk.party ", to: [" person@example.test ", "person@example.test", ""], subject: "Hi", text: "Hello" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { accepted: string[] };
    expect(body.accepted).toEqual(["person@example.test"]);
    const blank = await fetch(`${mock.url}/email/smtp/send`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: ["  "], subject: "Hi", text: "Hello" }),
    });
    expect(blank.status).toBe(400);
  });
});
