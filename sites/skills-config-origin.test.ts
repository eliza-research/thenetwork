import { describe, expect, it } from "vitest";
import { skillsConfig } from "./skills.config.ts";
describe("skillsConfig backend origin", () => {
  it("refuses a path, query or credentials in BACKEND_ORIGIN", () => {
    expect(skillsConfig({ BACKEND_ORIGIN: "https://api.example.com" }).BACKEND_ORIGIN).toBe("https://api.example.com");
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/path" })).toThrow();
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/?x=1" })).toThrow();
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://user:pass@api.example.com" })).toThrow();
  });
});
