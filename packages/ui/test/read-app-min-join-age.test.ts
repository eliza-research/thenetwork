import { afterEach, describe, expect, test } from "vitest";
import { readApp } from "../src/api/join.ts";

const answer = (minJoinAge: number) => {
  globalThis.fetch = (async () => Response.json({ joinMode: "open", minJoinAge })) as never;
};

afterEach(() => {
  delete (globalThis as Record<string, unknown>).fetch;
});

describe("readApp minimum join age", () => {
  test("impossible ages read as unreadable", async () => {
    for (const minJoinAge of [-5, 0, 121, 1000]) {
      answer(minJoinAge);
      await expect(readApp()).resolves.toEqual({ read: false, unreachable: false });
    }
  });

  test("real minimum ages are kept", async () => {
    answer(13);
    await expect(readApp()).resolves.toEqual({ read: true, inviteOnly: false, minJoinAge: 13 });
    answer(18);
    await expect(readApp()).resolves.toEqual({ read: true, inviteOnly: false, minJoinAge: 18 });
  });
});
