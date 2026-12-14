import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unmute category", () => {
  test("unmute reads like turn on for a category", () => {
    expect(participationCommand("mute dating")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmute dating")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unmute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unmute work")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a refusal or a non-category stays unread", () => {
    expect(participationCommand("don't unmute dating")).toBeUndefined();
    expect(participationCommand("unmute the tv")).toBeUndefined();
  });
});
