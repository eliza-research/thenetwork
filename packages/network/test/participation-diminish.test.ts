import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand diminish suggestions", () => {
  test("diminish reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("diminish dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("diminish work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("diminish without a category opens nothing", () => {
    expect(participationCommand("diminish my photos")).toBeUndefined();
    expect(participationCommand("diminish sam")).toBeUndefined();
  });
});
