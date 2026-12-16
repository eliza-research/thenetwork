import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand throw off suggestions", () => {
  test("throw off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("throw off without a category opens nothing", () => {
    expect(participationCommand("throw off my photos")).toBeUndefined();
    expect(participationCommand("throw off sam")).toBeUndefined();
  });
});
