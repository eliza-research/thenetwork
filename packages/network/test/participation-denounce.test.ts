import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand denounce suggestions", () => {
  test("denounce reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("denounce dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("denounce work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("denounce without a category opens nothing", () => {
    expect(participationCommand("denounce my photos")).toBeUndefined();
    expect(participationCommand("denounce sam")).toBeUndefined();
  });
});
