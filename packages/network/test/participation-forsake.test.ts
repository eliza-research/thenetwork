import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand forsake suggestions", () => {
  test("forsake reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forsake dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forsake work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("forsake without a category opens nothing", () => {
    expect(participationCommand("forsake my photos")).toBeUndefined();
    expect(participationCommand("forsake sam")).toBeUndefined();
  });
});
