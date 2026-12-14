import { describe, expect, it } from "vitest";
import { handleYcRequest } from "./yc.ts";
const ctx = {
  state: { startMs: 0, sessionId: "t" },
  chaos: { checkRateLimit: () => ({ result: { allowed: true } }) },
  registry: { clock: { now: () => 0 } },
} as never;
const get = async (qs: string) => {
  const url = new URL(`http://mock/jobs/yc/jobs?${qs}`);
  const res = await handleYcRequest(ctx, new Request(url), url);
  return res!.response.json() as Promise<{ page: number; jobs: unknown[]; total: number }>;
};
describe("YC page and limit parsing", () => {
  it("falls back for a fractional or infinite page and limit", async () => {
    const frac = await get("page=1.5&limit=2.5");
    expect(frac.page).toBe(1);
    expect(frac.jobs.length).toBe(Math.min(20, frac.total));
    const inf = await get("page=Infinity&limit=1e2");
    expect(inf.page).toBe(1);
    expect(inf.jobs.length).toBe(Math.min(20, inf.total));
  });
});
