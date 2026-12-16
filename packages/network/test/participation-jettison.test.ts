import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand jettison suggestions", () => {
  test("jettison reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("jettison dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("jettison work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("jettison without a category opens nothing", () => {
    expect(participationCommand("jettison my photos")).toBeUndefined();
    expect(participationCommand("jettison sam")).toBeUndefined();
  });
});
