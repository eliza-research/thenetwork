import { describe, expect, it } from "vitest";
import { smoke } from "./smoke.ts";

const fetchFn = async () => new Response("no", { status: 404 });
describe("smoke base origin", () => {
  it("refuses a base that is not a bare origin", async () => {
    await expect(smoke("https://ntwrk.party/join", "ntwrk", { fetchFn })).rejects.toThrow("origin");
    await expect(smoke("https://ntwrk.party?x=1", "ntwrk", { fetchFn })).rejects.toThrow("origin");
    await expect(smoke("https://user:pass@ntwrk.party", "ntwrk", { fetchFn })).rejects.toThrow("origin");
  });
  it("still checks a bare origin with a trailing slash", async () => {
    const checks = await smoke("https://ntwrk.party/", "ntwrk", { fetchFn });
    expect(checks.length).toBeGreaterThan(0);
  });
});
