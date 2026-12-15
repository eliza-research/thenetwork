import { describe, expect, test } from "vitest";
import { GithubHttpClient } from "../src/http.ts";

describe("corp-github-pull-number", () => {
  test("corp-github-pull-number", async () => {
    let calls = 0;
    const client = new GithubHttpClient({ fetch: async () => { calls += 1; return new Response("{}", { status: 200 }); } } as never);
    await expect(client.getPullRequest("o", "r", 1.5)).rejects.toThrow(/pullNumber/);
    await expect(client.getPullRequest("o", "r", Number.NaN)).rejects.toThrow(/pullNumber/);
    expect(calls).toBe(0);
  });
});
