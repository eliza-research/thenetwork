import { describe, expect, test } from "vitest";
import { smoke } from "./smoke.ts";

const stub = () => {
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    urls.push(String(input));
    return new Response("Terms", { status: 200, headers: { "content-type": "text/html" } });
  };
  return { urls, fetchFn };
};

describe("smoke base origin", () => {
  test("a trailing-dot production origin runs the production checks", async () => {
    const { urls, fetchFn } = stub();
    const checks = await smoke("https://ntwrk.party./", "ntwrk", { fetchFn });
    expect(checks.find((c) => c.name === "/terms has no draft markers")?.ok).toBe(true);
    expect(urls.every((u) => u.startsWith("https://ntwrk.party/"))).toBe(true);
  });

  test("a base with a path or query is refused, not checked as another site", async () => {
    const { fetchFn } = stub();
    await expect(smoke("https://ntwrk.party/sub", "ntwrk", { fetchFn })).rejects.toThrow(/origin/);
    await expect(smoke("https://ntwrk.party/?x=1", "ntwrk", { fetchFn })).rejects.toThrow(/origin/);
  });

  test("a plain origin still runs its checks", async () => {
    const { urls, fetchFn } = stub();
    const checks = await smoke("https://ntwrk.party", "ntwrk", { fetchFn });
    expect(checks.length).toBeGreaterThan(0);
    expect(urls[0]).toBe("https://ntwrk.party/");
  });
});
