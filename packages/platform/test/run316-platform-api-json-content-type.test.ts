import { describe, expect, test } from "vitest";
import { createPublicApi, parseCookies } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-api-json-content-type", () => {
  test("platform-api-json-content-type", () => {
    const api = createPublicApi({ store: new MemoryPeopleStore(), otp: { name: "x", send: async () => ({}) }, env: { PLATFORM_ENV: "dev" } as never, minStartMs: 0 });
    const req = new Request("https://slop.date/api/auth/otp/start", { method: "POST", headers: { "content-type": "application/jsonx", host: "slop.date" }, body: "{}" });
    expect((await api.fetch(req))?.status).toBe(415);
  });
});
