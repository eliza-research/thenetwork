import { describe, expect, it } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

describe("cityTzLabel spelled-out city names", () => {
  it("unknown cities named like Object.prototype members keep the local label", () => {
    expect(cityTzLabel("constructor")).toBe("local time");
    expect(cityTzLabel("__proto__")).toBe("local time");
    expect(cityTzLabel("San Francisco")).toBe("Pacific time");
  });
  it("labels the launch cities by their full names", () => {
    expect(cityTzLabel("San Francisco")).toBe("Pacific time");
    expect(cityTzLabel("Los Angeles")).toBe("Pacific time");
    expect(cityTzLabel("New York")).toBe("New York time");
    expect(cityTzLabel("New York City")).toBe("New York time");
  });
  it("controls: ids and unknown cities keep their labels", () => {
    expect(cityTzLabel("sf")).toBe("Pacific time");
    expect(cityTzLabel("nyc")).toBe("New York time");
    expect(cityTzLabel("atlantis")).toBe("local time");
  });
});
