import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand let up suggestions", () => {
  test("let up reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("let up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("let up work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("let up without a category opens nothing", () => {
    expect(participationCommand("let up my photos")).toBeUndefined();
    expect(participationCommand("let up sam")).toBeUndefined();
  });
});
