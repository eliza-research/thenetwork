import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand douse off suggestions", () => {
  test("douse off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("douse off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("douse off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("douse off without a category opens nothing", () => {
    expect(participationCommand("douse off my photos")).toBeUndefined();
    expect(participationCommand("douse off sam")).toBeUndefined();
  });
});
