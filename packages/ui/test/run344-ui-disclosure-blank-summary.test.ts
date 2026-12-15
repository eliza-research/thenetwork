import { describe, expect, test } from "vitest";
import { Disclosure } from "../src/components/Disclosure.tsx";

describe("ui-disclosure-blank-summary", () => {
  test("ui-disclosure-blank-summary", () => {
    { expect(JSON.stringify(Disclosure({ summary: "   ", children: "Body" }))).toContain("Details"); }
    { expect(JSON.stringify(Disclosure({ summary: " More ", children: "Body" }))).toContain("More"); }
  });
});
