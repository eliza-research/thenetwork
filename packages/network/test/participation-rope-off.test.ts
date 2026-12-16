import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rope off suggestions", () => {
  test("rope off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rope off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rope off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rope off without a category opens nothing", () => {
    expect(participationCommand("rope off my photos")).toBeUndefined();
    expect(participationCommand("rope off sam")).toBeUndefined();
  });
});
