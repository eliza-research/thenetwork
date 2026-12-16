import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strangle suggestions", () => {
  test("strangle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strangle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strangle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("strangle without a category opens nothing", () => {
    expect(participationCommand("strangle my photos")).toBeUndefined();
    expect(participationCommand("strangle sam")).toBeUndefined();
  });
});
