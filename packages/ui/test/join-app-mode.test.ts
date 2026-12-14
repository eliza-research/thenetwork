// spec/browserJoin.md, "Join in the browser"
import { afterEach, describe, expect, it, vi } from "vitest";
import { readApp } from "../src/api/join.ts";

const answerWith = (data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => data })));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("app join mode reading", () => {
  it("a padded join mode reads as the mode it names", async () => {
    answerWith({ joinMode: " open ", minJoinAge: 13 });
    expect(await readApp()).toEqual({ read: true, inviteOnly: false, minJoinAge: 13 });
    answerWith({ joinMode: "\tinvite\n", minJoinAge: 18 });
    expect(await readApp()).toEqual({ read: true, inviteOnly: true, minJoinAge: 18 });
    answerWith({ joinMode: " waitlist ", minJoinAge: 13 });
    expect(await readApp()).toEqual({ read: true, inviteOnly: false, minJoinAge: 13 });
  });

  it("exact modes are unchanged", async () => {
    answerWith({ joinMode: "invite", minJoinAge: 13 });
    expect(await readApp()).toEqual({ read: true, inviteOnly: true, minJoinAge: 13 });
  });

  it("another, blank or non-string mode stays unreadable", async () => {
    for (const joinMode of ["Open", "open now", "closed", "", "   ", undefined, null, 42, ["open"]]) {
      answerWith({ joinMode, minJoinAge: 13 });
      expect(await readApp()).toEqual({ read: false, unreachable: false });
    }
  });
});
