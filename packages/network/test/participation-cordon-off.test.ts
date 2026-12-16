import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cordon off suggestions", () => {
  test("cordon off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cordon off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cordon off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cordon off without a category opens nothing", () => {
    expect(participationCommand("cordon off my photos")).toBeUndefined();
    expect(participationCommand("cordon off sam")).toBeUndefined();
  });
});
