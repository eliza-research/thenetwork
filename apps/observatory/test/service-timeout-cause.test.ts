import { describe, expect, it } from "vitest";
import { isTimeout } from "../src/sources/service.ts";

const withCode = (code: string) => Object.assign(new Error(code), { code });

describe("isTimeout wrapped causes", () => {
  it("reads a connect timeout wrapped as a fetch failure", () => {
    expect(isTimeout(new TypeError("fetch failed", { cause: withCode("UND_ERR_CONNECT_TIMEOUT") }))).toBe(true);
    expect(isTimeout(new TypeError("fetch failed", { cause: withCode("ETIMEDOUT") }))).toBe(true);
    const abort = new Error("aborted", { cause: Object.assign(new Error("timed out"), { name: "TimeoutError" }) });
    expect(isTimeout(abort)).toBe(true);
  });

  it("keeps other failures and the direct timeout reading", () => {
    expect(isTimeout(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe(true);
    expect(isTimeout(new TypeError("fetch failed", { cause: withCode("ECONNREFUSED") }))).toBe(false);
    expect(isTimeout(new Error("boom"))).toBe(false);
    expect(isTimeout(undefined)).toBe(false);
    const cyclic = new Error("loop") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isTimeout(cyclic)).toBe(false);
  });
});
