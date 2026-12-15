import { describe, expect, test } from "vitest";
import { firstNameOf } from "../src/photo-relay.ts";

describe("plat-firstname-long-truncate", () => {
  test("plat-firstname-long-truncate", () => {
    expect(firstNameOf("A".repeat(31))).toBe("A".repeat(30));
    expect(firstNameOf("Sarah Smith")).toBe("Sarah");
    expect(firstNameOf("")).toBe("Your match");
  });
});
