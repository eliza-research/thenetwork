import { describe, expect, it } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

describe("cityTzLabel prototype-named cities", () => {
  it("treats Object member names as unknown cities instead of crashing", () => {
    for (const city of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"]) {
      expect(cityTzLabel(city)).toBe("local time");
    }
  });

  it("controls: spelled-out and unknown cities keep their labels", () => {
    expect(cityTzLabel("San Francisco")).toBe("Pacific time");
    expect(cityTzLabel("Los Angeles")).toBe("Pacific time");
    expect(cityTzLabel("atlantis")).toBe("local time");
  });
});
