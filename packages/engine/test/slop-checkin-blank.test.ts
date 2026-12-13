import { describe, expect, test } from "vitest";
import { slopCheckInText } from "../src/packs/dating/copy.ts";

describe("slopCheckInText blank name", () => {
  test("blank falls back, a real name is kept", () => {
    expect(slopCheckInText("  ")).toContain("How did your date with your date go?");
    expect(slopCheckInText("Maya")).toContain("How did your date with Maya go?");
    expect(slopCheckInText(" Maya. ")).toContain("How did your date with Maya go?");
  });
});
