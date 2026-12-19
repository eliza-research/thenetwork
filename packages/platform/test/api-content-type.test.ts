import { describe, expect, test } from "vitest";
import { createPublicApi } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

function make() {
  const api = createPublicApi({
    store: new MemoryPeopleStore(),
    env: { PLATFORM_ENV: "dev" },
    now: () => Date.UTC(2026, 11, 19, 15),
    minStartMs: 0,
    minVerifyMs: 0,
    log: () => {},
    ipOf: req => req.headers.get("x-real-ip") ?? "198.51.100.200",
    otp: { name: "fake", send: async () => ({ code: "123456" }) },
  });
  return (phone: string, contentType: string, ip: string) =>
    api.fetch(new Request("http://localhost:5102/api/auth/otp/start", {
      method: "POST",
      headers: { host: "localhost:5102", "content-type": contentType, "x-real-ip": ip },
      body: JSON.stringify({ phone }),
    }));
}

describe("public API JSON content type", () => {
  test("a media type that merely starts with application/json is refused", async () => {
    const post = make();
    expect((await post("+13125550101", "application/jsonx", "203.0.113.1"))!.status).toBe(415);
    expect((await post("+13125550102", "application/json-malicious", "203.0.113.2"))!.status).toBe(415);
  });

  test("the exact JSON media type, with parameters or upper case, still passes", async () => {
    const post = make();
    expect((await post("+13125550103", "application/json; charset=utf-8", "203.0.113.3"))!.status).toBe(200);
    expect((await post("+13125550104", "APPLICATION/JSON", "203.0.113.4"))!.status).toBe(200);
  });
});
