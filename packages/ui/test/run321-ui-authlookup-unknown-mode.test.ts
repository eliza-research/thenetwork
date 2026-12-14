import { describe, expect, test } from "vitest";
import { readAuthLookup } from "../src/api/join.ts";

describe("ui-authlookup-unknown-mode", () => {
  test("ui-authlookup-unknown-mode", () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ mode: "banana" }), { status: 200 })) as never;
    await expect(readAuthLookup()).resolves.toBe("LookupFailed");
    globalThis.fetch = (async () => new Response(JSON.stringify({ mode: "otp" }), { status: 200 })) as never;
    await expect(readAuthLookup()).resolves.toBe("ModeOtp");
    globalThis.fetch = (async () => new Response(JSON.stringify({ mode: "cloud" }), { status: 200 })) as never;
    await expect(readAuthLookup()).resolves.toBe("ModeCloud");
  });
});
