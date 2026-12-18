import { expect, test } from "vitest";
import { containsUrlOrBrandSpam } from "../src/externalMatchmaker.ts";

test("a bare link-in-bio lure is brand spam", () => {
  for (const sample of [
    "link in bio",
    "links in bio",
    "link in the bio",
    "my link is in my bio",
    "bio link",
    "link in my bio",
  ]) {
    expect(containsUrlOrBrandSpam(sample), sample).toBe(true);
  }
});

test("plain bio mentions stay clean", () => {
  for (const sample of [
    "the bio you saved",
    "my bio mentions climbing",
    "update my bio",
    "the link between us",
  ]) {
    expect(containsUrlOrBrandSpam(sample), sample).toBe(false);
  }
});
