import { describe, expect, test } from "vitest";
import { scrubIds } from "../src/judgeCommon.ts";

const refOf = new Map([["nyc-1-1234", "P1"], ["sf-2-5678", "P2"]]) as never;

describe("scrubIds case variants", () => {
  test("a capitalised or mixed-case member id scrubs to the same ref", () => {
    expect(scrubIds("ask NYC-1-1234 and Sf-2-5678", refOf)).toBe("ask P1 and P2");
  });

  test("a plain id and an unknown id keep their reading", () => {
    expect(scrubIds("ask nyc-1-1234", refOf)).toBe("ask P1");
    expect(scrubIds("ask NYC-9-9999", refOf)).toBe("ask another member");
    expect(scrubIds("no ids here", refOf)).toBe("no ids here");
  });
});
