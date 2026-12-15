import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand refuse suggestions", () => {
  test("refuse reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("refuse dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("refuse work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("refuse without a category opens nothing", () => {
    expect(participationCommand("refuse my photos")).toBeUndefined();
    expect(participationCommand("refuse sam")).toBeUndefined();
  });
});
