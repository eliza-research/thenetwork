import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand despise suggestions", () => {
  test("despise reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("despise dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("despise work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("despise without a category opens nothing", () => {
    expect(participationCommand("despise my photos")).toBeUndefined();
    expect(participationCommand("despise sam")).toBeUndefined();
  });
});
