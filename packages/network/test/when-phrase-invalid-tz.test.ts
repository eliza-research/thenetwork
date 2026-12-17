import { describe, expect, test } from "vitest";
import { whenPhrase } from "../src/copy.ts";

describe("whenPhrase invalid timezone", () => {
  test("an unknown IANA zone falls back to the default instead of throwing", () => {
    const t = Date.UTC(2026, 11, 17, 0, 0);
    expect(whenPhrase(t, "America/New_York")).toContain("Wednesday");
    expect(whenPhrase(t, "Foo/Bar" as never)).toBe(whenPhrase(t, "America/New_York"));
  });
});
