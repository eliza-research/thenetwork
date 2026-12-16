import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dull suggestions", () => {
  test("dull reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dull dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dull work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dull without a category opens nothing", () => {
    expect(participationCommand("dull my photos")).toBeUndefined();
    expect(participationCommand("dull sam")).toBeUndefined();
  });
});
