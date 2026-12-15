import { describe, expect, test } from "vitest";
import { isLoopbackOrLocalUrl } from "./offline-firewall.ts";

describe("offline firewall loopback hosts", () => {
  test("the whole 127/8 block is loopback, not only 127.0.0.1", () => {
    expect(isLoopbackOrLocalUrl("http://127.0.0.1:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://127.0.0.2:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://127.1.2.3:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("ws://127.0.0.2:3000/socket")).toBe(true);
  });

  test("localhost names and the unspecified address are local", () => {
    expect(isLoopbackOrLocalUrl("http://localhost:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://app.localhost:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://localhost.:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://0.0.0.0:3000/")).toBe(true);
    expect(isLoopbackOrLocalUrl("http://[::1]:3000/")).toBe(true);
  });

  test("external hosts still count as external", () => {
    expect(isLoopbackOrLocalUrl("https://example.com/")).toBe(false);
    expect(isLoopbackOrLocalUrl("http://128.0.0.1:3000/")).toBe(false);
    expect(isLoopbackOrLocalUrl("http://localhost.example.com/")).toBe(false);
    expect(isLoopbackOrLocalUrl("http://notlocalhost/")).toBe(false);
    expect(isLoopbackOrLocalUrl("not a url")).toBe(false);
  });
});
