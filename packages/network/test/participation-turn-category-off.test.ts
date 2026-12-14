import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand split turn on/off", () => {
  test("the split phrasal form reads like turn off/on", () => {
    expect(participationCommand("turn off dating")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn dating off")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn dating back on")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn back on dating")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn work off")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a refusal or a non-category stays unread", () => {
    expect(participationCommand("don't turn dating off")).toBeUndefined();
    expect(participationCommand("turn the tv off")).toBeUndefined();
  });
});
