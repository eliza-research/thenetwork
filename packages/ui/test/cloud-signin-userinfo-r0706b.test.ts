import { afterEach, describe, expect, test, vi } from "vitest";
import { startCloud } from "../src/api/join.ts";

afterEach(() => { vi.unstubAllGlobals(); });

const stubUrl = (url: string) => {
  vi.stubGlobal("window", { location: { href: "https://ntwrk.party/join" } });
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ url }))));
};

describe("startCloud", () => {
  test("a sign-in address with embedded credentials is refused", async () => {
    stubUrl("https://ntwrk.party@evil.example/signin");
    expect(await startCloud("/join")).toEqual({ ok: false, error: "unknown" });
  });
  test("an ordinary https sign-in address is accepted", async () => {
    stubUrl("https://cloud.example/signin");
    expect(await startCloud("/join")).toEqual({ ok: true, url: "https://cloud.example/signin" });
  });
});
