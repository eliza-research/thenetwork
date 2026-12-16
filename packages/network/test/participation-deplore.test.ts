import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deplore suggestions", () => {
  test("deplore reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deplore dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deplore work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deplore without a category opens nothing", () => {
    expect(participationCommand("deplore my photos")).toBeUndefined();
    expect(participationCommand("deplore sam")).toBeUndefined();
  });
});
