import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("soloConciergeRequest spacing", () => {
  test("repeated spaces do not void the request", () => {
    expect(soloConciergeRequest("anything  fun   today")?.period).toBe("today");
    expect(soloConciergeRequest("what's  happening  tonight")?.period).toBe("tonight");
  });
  test("a plain request still parses", () => {
    expect(soloConciergeRequest("anything fun today")?.period).toBe("today");
  });
});
