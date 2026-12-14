import { describe, expect, test } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

describe("cityTzLabel separator spellings", () => {
  test("hyphen, underscore and repeated-space city names resolve", () => {
    expect(cityTzLabel("san-francisco")).toBe("Pacific time");
    expect(cityTzLabel("los_angeles")).toBe("Pacific time");
    expect(cityTzLabel("new-york")).toBe("New York time");
    expect(cityTzLabel("San  Francisco")).toBe("Pacific time");
  });
  test("ids, spelled names and unknown cities keep their labels", () => {
    expect(cityTzLabel("sf")).toBe("Pacific time");
    expect(cityTzLabel("Chicago")).toBe("Central time");
    expect(cityTzLabel("Miami")).toBe("Eastern time");
    expect(cityTzLabel("atlantis")).toBe("local time");
  });
});
