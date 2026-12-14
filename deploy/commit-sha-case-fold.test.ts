import { afterEach, describe, expect, test } from "vitest";
import { resolveCommitSha } from "./alchemy-sites.ts";

const saved = { BUILD_ID: process.env.BUILD_ID, GITHUB_SHA: process.env.GITHUB_SHA };

afterEach(() => {
  if (saved.BUILD_ID === undefined) delete process.env.BUILD_ID;
  else process.env.BUILD_ID = saved.BUILD_ID;
  if (saved.GITHUB_SHA === undefined) delete process.env.GITHUB_SHA;
  else process.env.GITHUB_SHA = saved.GITHUB_SHA;
});

describe("resolveCommitSha", () => {
  test("an uppercase or mixed-case SHA is the same commit, read back in lower case", () => {
    process.env.BUILD_ID = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
    delete process.env.GITHUB_SHA;
    expect(resolveCommitSha()).toBe("abcdef0123456789abcdef0123456789abcdef01");
    process.env.BUILD_ID = "aBcDeF0123456789aBcDeF0123456789aBcDeF01";
    expect(resolveCommitSha()).toBe("abcdef0123456789abcdef0123456789abcdef01");
  });

  test("a short or non-hex value still falls back to the zero SHA", () => {
    process.env.BUILD_ID = "abcdef01";
    expect(resolveCommitSha()).toBe("0".repeat(40));
    process.env.BUILD_ID = "g".repeat(40);
    expect(resolveCommitSha()).toBe("0".repeat(40));
  });
});
