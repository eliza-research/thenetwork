import { afterEach, describe, expect, it, vi } from "vitest";
import { readApp } from "../src/api/join.ts";

const jsonAnswer = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("app minimum join age", () => {
  it("a negative or absurd minimum age is unreadable", async () => {
    for (const minJoinAge of [-1, 9999]) {
      vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ joinMode: "open", minJoinAge })));
      await expect(readApp()).resolves.toEqual({ read: false, unreachable: false });
    }
  });
  it("a real minimum age still reads", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ joinMode: "invite", minJoinAge: 18 })));
    await expect(readApp()).resolves.toEqual({ read: true, inviteOnly: true, minJoinAge: 18 });
  });
});
