import { describe, expect, test } from "vitest";
import { MockStateRegistry } from "../src/state.ts";
import { createWebSession, readWebSession } from "../src/web/layout.ts";
import type { ServiceContext } from "../src/http-helpers.ts";

function context(): ServiceContext {
  const registry = new MockStateRegistry({ seed: 76 });
  return { registry, state: registry.session("b76"), baseUrl: "http://127.0.0.1" } as ServiceContext;
}

describe("web twin sessions", () => {
  test("the same mailbox and handle in another case keep one identity and replace the old token", () => {
    const ctx = context();
    const first = createWebSession(ctx, "x", "  Agent@Example.COM ", "@@Network_Bot");
    const second = createWebSession(ctx, "x", "agent@example.com", "network_bot");
    expect(first.session.email).toBe("agent@example.com");
    expect(first.session.handle).toBe("network_bot");
    expect(second.session.email).toBe(first.session.email);
    expect(second.session.handle).toBe(first.session.handle);
    const oldReq = new Request("http://127.0.0.1/", { headers: { cookie: first.cookieHeader.split(";")[0]! } });
    const newReq = new Request("http://127.0.0.1/", { headers: { cookie: second.cookieHeader.split(";")[0]! } });
    expect(readWebSession(ctx, oldReq, "x")).toBeNull();
    expect(readWebSession(ctx, newReq, "x")?.token).toBe(second.session.token);
  });

  test("another site keeps its own session", () => {
    const ctx = context();
    const first = createWebSession(ctx, "x", "agent@example.com", "network_bot");
    createWebSession(ctx, "linkedin", "agent@example.com", "network_bot");
    const req = new Request("http://127.0.0.1/", { headers: { cookie: first.cookieHeader.split(";")[0]! } });
    expect(readWebSession(ctx, req, "x")?.token).toBe(first.session.token);
  });
});
