import { describe, expect, test } from "vitest";
import { GithubHttpClient } from "../src/http.ts";

describe("corp-github-pull-number", () => {
  test("corp-github-pull-number", () => {
    let calls = 0;
    const client = new GithubHttpClient({ fetch: async () => { calls += 1; return new Response("{}", { status: 200 }); } } as never);
    expect(() => client.getPullRequest("o", "r", 1.5)).toThrow(/pullNumber/);
    expect(() => client.getPullRequest("o", "r", Number.NaN)).toThrow(/pullNumber/);
    expect(calls).toBe(0);
  });
});
