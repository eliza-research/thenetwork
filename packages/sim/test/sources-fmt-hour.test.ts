import { describe, expect, test } from "vitest";
import { fmtH } from "../src/sources.ts";

describe("fmtH", () => {
  test("a time rounding up to the next hour carries into that hour", () => {
    expect(fmtH(7.999)).toBe("8am");
    expect(fmtH(11.999)).toBe("12pm");
    expect(fmtH(23.999)).toBe("12am");
  });

  test("midnight at the end of the day is 12am, not 12pm", () => {
    expect(fmtH(24)).toBe("12am");
    expect(fmtH(0)).toBe("12am");
    expect(fmtH(12)).toBe("12pm");
  });

  test("ordinary fractional hours are unchanged", () => {
    expect(fmtH(9.5)).toBe("9:30am");
    expect(fmtH(17.5)).toBe("5:30pm");
    expect(fmtH(7)).toBe("7am");
  });
});
