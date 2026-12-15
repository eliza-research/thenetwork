import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quell suggestions", () => {
  test("quell reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quell dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quell work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quell without a category opens nothing", () => {
    expect(participationCommand("quell my photos")).toBeUndefined();
    expect(participationCommand("quell sam")).toBeUndefined();
  });
});
