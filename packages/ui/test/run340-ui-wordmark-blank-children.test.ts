import { describe, expect, test } from "vitest";
import { Wordmark } from "../src/components/Wordmark.tsx";

describe("ui-wordmark-blank-children", () => {
  test("ui-wordmark-blank-children", () => {
    const brand = { name: "slop.date", logo: "HeartMark" } as never; expect(JSON.stringify(Wordmark({ brand, children: "  ", href: " " }))).toContain("slop.date");
    expect(JSON.stringify(Wordmark({ brand, children: "slop" }))).toContain("slop");
  });
});
