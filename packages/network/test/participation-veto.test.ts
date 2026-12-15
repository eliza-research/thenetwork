import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand veto suggestions", () => {
  test("veto reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("veto dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("veto work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("veto without a category opens nothing", () => {
    expect(participationCommand("veto my photos")).toBeUndefined();
    expect(participationCommand("veto sam")).toBeUndefined();
  });
});
