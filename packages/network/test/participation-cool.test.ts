import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cool suggestions", () => {
  test("cool reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cool dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cool work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cool without a category opens nothing", () => {
    expect(participationCommand("cool my photos")).toBeUndefined();
    expect(participationCommand("cool sam")).toBeUndefined();
  });
});
