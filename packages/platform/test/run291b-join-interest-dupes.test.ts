import { describe, expect, it } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("parseJoin interest duplicates", () => {
  it("keeps each interest once, first spelling wins", () => {
    const joined = parseJoin({
      firstName: "Maya", age: 30,
      consent: { sms: true, wording: "Text me updates" },
      interests: ["Hiking", "hiking", " Hiking ", "Chess"],
    });
    expect(joined?.interests).toEqual(["Hiking", "Chess"]);
  });
});
