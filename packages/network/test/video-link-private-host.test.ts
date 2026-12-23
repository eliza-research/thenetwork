import { describe, expect, test } from "vitest";
import { isValidWorkVideoLink } from "../src/network.ts";

describe("isValidWorkVideoLink private hosts", () => {
  test("a private or link-local https host is not a work video link", () => {
    expect(isValidWorkVideoLink("https://192.168.1.10/room")).toBe(false);
    expect(isValidWorkVideoLink("https://10.0.0.5/room")).toBe(false);
    expect(isValidWorkVideoLink("https://172.16.0.9/room")).toBe(false);
    expect(isValidWorkVideoLink("https://169.254.1.1/room")).toBe(false);
    expect(isValidWorkVideoLink("https://100.64.0.1/room")).toBe(false);
    expect(isValidWorkVideoLink("https://[fd00::1]/room")).toBe(false);
    expect(isValidWorkVideoLink("https://[fe80::1]/room")).toBe(false);
  });

  test("public https links keep their reading", () => {
    expect(isValidWorkVideoLink("https://meet.example.com/room")).toBe(true);
    expect(isValidWorkVideoLink("https://feast.example.com/room")).toBe(true);
    expect(isValidWorkVideoLink("https://fc.example.com/room")).toBe(true);
    expect(isValidWorkVideoLink("https://fd.example.com/room")).toBe(true);
    expect(isValidWorkVideoLink("https://fe8.example.com/room")).toBe(true);
    expect(isValidWorkVideoLink("https://8.8.8.8/room")).toBe(true);
    expect(isValidWorkVideoLink("https://172.32.0.9/room")).toBe(true);
    expect(isValidWorkVideoLink("http://meet.example.com/room")).toBe(false);
    expect(isValidWorkVideoLink("https://user@meet.example.com/room")).toBe(false);
  });
});
