import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

const host = defaultApps().ntwrk;

describe("checkArgs fullwidth refs and tokens", () => {
  test("a fullwidth standing ref is accepted in its ASCII form", () => {
    expect(checkArgs("pause_looking_for", { ref: "ＩＮＴ－ＡＡＡＡＡＡＡＡＡＡＡＡ" }, [], host))
      .toEqual({ ok: true, app: "ntwrk", ref: "INT-AAAAAAAAAAAA" });
    expect(checkArgs("resume_looking_for", { ref: "ｉｎｔ－ａａａａａａａａａａａａ" }, [], host))
      .toEqual({ ok: true, app: "ntwrk", ref: "INT-AAAAAAAAAAAA" });
  });

  test("a fullwidth update token is accepted in its ASCII form", () => {
    expect(checkArgs("get_context", { update_token: "Ｔ－７Ｆ３Ｋ９Ｑ" }, [], host))
      .toEqual({ ok: true, app: "ntwrk", token: "T-7F3K9Q" });
    expect(checkArgs("get_updates", { update_token: "Ｔ－７Ｆ３Ｋ９Ｑ" }, [], host))
      .toEqual({ ok: true, app: "ntwrk", token: "T-7F3K9Q" });
  });

  test("a plain ref still works and an invalid ref is still refused", () => {
    expect(checkArgs("pause_looking_for", { ref: "INT-AAAAAAAAAAAA" }, [], host).ok).toBe(true);
    expect(checkArgs("pause_looking_for", { ref: "ＩＮＴ－ＺＺＺＺＺＺＺＺＺＺＺＺ" }, [], host).ok).toBe(false);
  });
});
