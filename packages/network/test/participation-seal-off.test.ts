import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand seal off suggestions", () => {
  test("seal off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("seal off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("seal off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("seal off without a category opens nothing", () => {
    expect(participationCommand("seal off my photos")).toBeUndefined();
    expect(participationCommand("seal off sam")).toBeUndefined();
  });
});
