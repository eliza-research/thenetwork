import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand moderate suggestions", () => {
  test("moderate reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("moderate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("moderate work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("moderate without a category opens nothing", () => {
    expect(participationCommand("moderate my photos")).toBeUndefined();
    expect(participationCommand("moderate sam")).toBeUndefined();
  });
});
