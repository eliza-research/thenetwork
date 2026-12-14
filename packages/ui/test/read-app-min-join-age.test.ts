import { afterEach, describe, expect, it, vi } from "vitest";
import { readApp } from "../src/api/join.ts";

const appAnswer = (minJoinAge: unknown, joinMode: unknown = "open") => () =>
  Promise.resolve(new Response(JSON.stringify({ joinMode, minJoinAge }), { status: 200, headers: { "content-type": "application/json" } }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("app minimum join age", () => {
  it("a zero or negative minimum join age is not read as an app", async () => {
    for (const minJoinAge of [0, -1, -5]) {
      vi.stubGlobal("fetch", appAnswer(minJoinAge));
      expect(await readApp()).toEqual({ read: false, unreachable: false });
      vi.stubGlobal("fetch", appAnswer(minJoinAge, "invite"));
      expect(await readApp()).toEqual({ read: false, unreachable: false });
    }
  });

  it("a positive minimum join age reads as before", async () => {
    vi.stubGlobal("fetch", appAnswer(13));
    expect(await readApp()).toEqual({ read: true, inviteOnly: false, minJoinAge: 13 });
    vi.stubGlobal("fetch", appAnswer(18, "invite"));
    expect(await readApp()).toEqual({ read: true, inviteOnly: true, minJoinAge: 18 });
  });

  it("non-integer and non-number ages are still refused", async () => {
    for (const minJoinAge of [undefined, null, "18", 13.5]) {
      vi.stubGlobal("fetch", appAnswer(minJoinAge));
      expect(await readApp()).toEqual({ read: false, unreachable: false });
    }
  });
});
