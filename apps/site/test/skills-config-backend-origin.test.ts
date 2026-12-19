import { describe, expect, test } from "vitest";
import { skillsConfig } from "../skills.config.ts";

describe("skillsConfig BACKEND_ORIGIN", () => {
  test("a bare origin passes, with or without a trailing slash", () => {
    expect(skillsConfig({ BACKEND_ORIGIN: "https://api.example.com" }).BACKEND_ORIGIN).toBe("https://api.example.com");
    expect(skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/" }).BACKEND_ORIGIN).toBe("https://api.example.com");
    expect(skillsConfig({ BACKEND_ORIGIN: "http://127.0.0.1:8790" }).BACKEND_ORIGIN).toBe("http://127.0.0.1:8790");
  });

  test("credentials, a path, a query or a fragment are not an origin", () => {
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://user:secret@api.example.com" })).toThrow("bare origin");
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/base" })).toThrow("bare origin");
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/?x=1" })).toThrow("bare origin");
    expect(() => skillsConfig({ BACKEND_ORIGIN: "https://api.example.com/#frag" })).toThrow("bare origin");
  });
});
