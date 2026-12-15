import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wind up suggestions", () => {
  test("wind up reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind up work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("wind up without a category opens nothing", () => {
    expect(participationCommand("wind up my photos")).toBeUndefined();
    expect(participationCommand("wind up sam")).toBeUndefined();
  });
});
