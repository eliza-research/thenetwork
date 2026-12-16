import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hate suggestions", () => {
  test("hate reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hate work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hate without a category opens nothing", () => {
    expect(participationCommand("hate my photos")).toBeUndefined();
    expect(participationCommand("hate sam")).toBeUndefined();
  });
});
