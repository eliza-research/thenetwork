import { describe, expect, test } from "vitest";
import { isLoopbackWebSocketUrl } from "../src/browser-agent.ts";

describe("isLoopbackWebSocketUrl host spellings", () => {
  test("trailing-dot localhost and the 127/8 range are loopback", () => {
    expect(isLoopbackWebSocketUrl("ws://localhost.:9222/devtools")).toBe(true);
    expect(isLoopbackWebSocketUrl("ws://127.0.0.2:9222/devtools")).toBe(true);
    expect(isLoopbackWebSocketUrl("wss://127.255.0.1:9222/devtools")).toBe(true);
  });

  test("canonical loopback stays and public hosts stay refused", () => {
    expect(isLoopbackWebSocketUrl("ws://127.0.0.1:9222/devtools")).toBe(true);
    expect(isLoopbackWebSocketUrl("ws://[::1]:9222/devtools")).toBe(true);
    expect(isLoopbackWebSocketUrl("ws://localhost.evil.example:9222/devtools")).toBe(false);
    expect(isLoopbackWebSocketUrl("ws://128.0.0.1:9222/devtools")).toBe(false);
    expect(isLoopbackWebSocketUrl("http://127.0.0.1:9222/devtools")).toBe(false);
  });
});
