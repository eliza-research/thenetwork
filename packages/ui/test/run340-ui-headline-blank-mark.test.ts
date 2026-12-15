import { describe, expect, test } from "vitest";
import { Headline } from "../src/components/Headline.tsx";

describe("ui-headline-blank-mark", () => {
  test("ui-headline-blank-mark", () => {
    const out = JSON.stringify(Headline({ lead: "Find your ", mark: "  ", tail: "people" })); expect(out).toContain("people"); expect(out).not.toContain("\"mark\"");
    expect(JSON.stringify(Headline({ lead: "Find your ", mark: "people", tail: "" }))).toContain("people");
  });
});
