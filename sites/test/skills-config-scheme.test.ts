import { expect, test } from "vitest";
import { skillsConfig } from "../skills.config.ts";

test("a non-http scheme on localhost is not a backend origin", () => {
  expect(() => skillsConfig({ BACKEND_ORIGIN: "ftp://localhost:2121" })).toThrow(/must use https/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "file://localhost/etc" })).toThrow(/must use https/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "ws://127.0.0.1:8787" })).toThrow(/must use https/);
  expect(() => skillsConfig({ BACKEND_ORIGIN: "http://api.example.com" })).toThrow(/must use https/);
});

test("https anywhere and http on loopback are kept", () => {
  expect(skillsConfig({ BACKEND_ORIGIN: "https://api.example.com" }).BACKEND_ORIGIN).toBe("https://api.example.com");
  expect(skillsConfig({ BACKEND_ORIGIN: "http://localhost:8787" }).BACKEND_ORIGIN).toBe("http://localhost:8787");
  expect(skillsConfig({ BACKEND_ORIGIN: "http://127.0.0.1:8787" }).BACKEND_ORIGIN).toBe("http://127.0.0.1:8787");
  expect(skillsConfig({ BACKEND_ORIGIN: "http://[::1]:8787" }).BACKEND_ORIGIN).toBe("http://[::1]:8787");
});
