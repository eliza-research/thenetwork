import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand scale down suggestions", () => {
  test("scale down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scale down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scale down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("scale down without a category opens nothing", () => {
    expect(participationCommand("scale down my photos")).toBeUndefined();
    expect(participationCommand("scale down sam")).toBeUndefined();
  });
});
