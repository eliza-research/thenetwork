import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deter suggestions", () => {
  test("deter reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deter dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deter work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deter without a category opens nothing", () => {
    expect(participationCommand("deter my photos")).toBeUndefined();
    expect(participationCommand("deter sam")).toBeUndefined();
  });
});
