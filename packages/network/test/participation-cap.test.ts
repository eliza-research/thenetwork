import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cap suggestions", () => {
  test("cap reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cap dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cap work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cap without a category opens nothing", () => {
    expect(participationCommand("cap my photos")).toBeUndefined();
    expect(participationCommand("cap sam")).toBeUndefined();
  });
});
