import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand banish suggestions", () => {
  test("banish reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("banish dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("banish work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("banish without a category opens nothing", () => {
    expect(participationCommand("banish my photos")).toBeUndefined();
    expect(participationCommand("banish sam")).toBeUndefined();
  });
});
