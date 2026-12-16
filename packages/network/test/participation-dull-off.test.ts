import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dull off suggestions", () => {
  test("dull off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dull off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dull off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dull off without a category opens nothing", () => {
    expect(participationCommand("dull off my photos")).toBeUndefined();
    expect(participationCommand("dull off sam")).toBeUndefined();
  });
});
