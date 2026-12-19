import { describe, expect, it } from "vitest";
import { requestLabel } from "../src/events.ts";

describe("requestLabel blank tags", () => {
  it("skips a blank first tag and reads the next real one", () => {
    expect(requestLabel({ tags: ["  ", "trail_running"] })).toBe("someone into trail running");
  });
  it("falls back to a social request when tag and category are blank", () => {
    expect(requestLabel({ tags: ["   "], category: "  " })).toBe("a social request");
  });
  it("keeps a real tag as before", () => {
    expect(requestLabel({ tags: ["climbing"], category: "sport" })).toBe("someone into climbing");
  });
});
