import { describe, expect, test } from "vitest";
import { underMinAgeDeclineEs } from "../src/copy.ts";

describe("net-copy-underminage-es-blank", () => {
  test("net-copy-underminage-es-blank", () => {
    expect(underMinAgeDeclineEs(" ", Number.NaN)).toContain("esta app"); expect(underMinAgeDeclineEs(" ", Number.NaN)).toContain("mayores de 13");
    expect(underMinAgeDeclineEs("friends.help", 18)).toContain("mayores de 18");
  });
});
