import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn away suggestions", () => {
  test("turn away reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn away dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn away work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("turn away without a category opens nothing", () => {
    expect(participationCommand("turn away my photos")).toBeUndefined();
    expect(participationCommand("turn away sam")).toBeUndefined();
  });
});
