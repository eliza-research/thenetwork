import { afterEach, describe, expect, it, vi } from "vitest";
import { readApp } from "../src/api/join.ts";

const appAnswer = (joinMode: unknown, minJoinAge: unknown = 18) => () =>
  Promise.resolve(new Response(JSON.stringify({ joinMode, minJoinAge }), { status: 200, headers: { "content-type": "application/json" } }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("app join mode", () => {
  it("a padded invite mode reads as the invite-only app it names", async () => {
    vi.stubGlobal("fetch", appAnswer(" invite "));
    expect(await readApp()).toEqual({ read: true, inviteOnly: true, minJoinAge: 18 });
  });

  it("padded open and waitlist modes read as not invite-only", async () => {
    vi.stubGlobal("fetch", appAnswer("\topen\n"));
    expect(await readApp()).toEqual({ read: true, inviteOnly: false, minJoinAge: 18 });
    vi.stubGlobal("fetch", appAnswer(" waitlist", 13));
    expect(await readApp()).toEqual({ read: true, inviteOnly: false, minJoinAge: 13 });
  });

  it("exact, unknown, blank and non-string modes are unchanged", async () => {
    vi.stubGlobal("fetch", appAnswer("invite"));
    expect(await readApp()).toEqual({ read: true, inviteOnly: true, minJoinAge: 18 });
    for (const joinMode of [" invite only ", "   ", "", undefined, 42]) {
      vi.stubGlobal("fetch", appAnswer(joinMode));
      expect(await readApp()).toEqual({ read: false, unreachable: false });
    }
  });
});
