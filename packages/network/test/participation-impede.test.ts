import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand impede suggestions", () => {
  test("impede reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("impede dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("impede work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("impede without a category opens nothing", () => {
    expect(participationCommand("impede my photos")).toBeUndefined();
    expect(participationCommand("impede sam")).toBeUndefined();
  });
});
