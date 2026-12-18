import { describe, expect, it } from "vitest";
import { requestLabel } from "../src/events.ts";

describe("requestLabel code fields", () => {
  it("keeps ordinary category and tag codes", () => {
    expect(requestLabel({ category: "social" })).toBe("a social request");
    expect(requestLabel({ category: "local_services" })).toBe("a local services request");
    expect(requestLabel({ tags: ["tennis_partner"] })).toBe("someone into tennis partner");
    expect(requestLabel({ kind: "plans" })).toBe("plans nearby");
  });

  it("never carries free text from a category or tag into the staff line", () => {
    expect(requestLabel({ category: "x\nFAKE phone 212-555-0100" })).toBe("a social request");
    expect(requestLabel({ category: "call me at 2125550100" })).toBe("a social request");
    expect(requestLabel({ tags: ["phone:2125550100"], category: "social" })).toBe("a social request");
    expect(requestLabel({ tags: ["line one\nline two"] })).toBe("a social request");
  });
});
