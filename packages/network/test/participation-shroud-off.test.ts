import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shroud off suggestions", () => {
  test("shroud off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shroud off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shroud off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shroud off without a category opens nothing", () => {
    expect(participationCommand("shroud off my photos")).toBeUndefined();
    expect(participationCommand("shroud off sam")).toBeUndefined();
  });
});
