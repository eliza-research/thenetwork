import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dial down suggestions", () => {
  test("dial down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dial down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dial down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dial down without a category opens nothing", () => {
    expect(participationCommand("dial down my photos")).toBeUndefined();
    expect(participationCommand("dial down sam")).toBeUndefined();
  });
});
