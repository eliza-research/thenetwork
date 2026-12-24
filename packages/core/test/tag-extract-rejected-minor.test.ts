import { expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

test("a protected rejection for a minor is not also a minor rejection", () => {
  const res = extractTagsDeterministic("Looking for a furnished sublet, only South Asian roommates", {
    lane: "Housing", isMinor: true, culturalOptIn: true,
  });
  expect(res.rejectedProtected).toContain("ethnicity:south_asian");
  expect(res.rejectedMinor).not.toContain("ethnicity:south_asian");
  const minor = extractTagsDeterministic("I like ceramics, 420 friendly", { lane: "Friend", isMinor: true });
  expect(minor.rejectedMinor).toContain("lifestyle:420_friendly");
});
