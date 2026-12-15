import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand exit suggestions", () => {
  test("exit reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exit work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("exit without a category opens nothing", () => {
    expect(participationCommand("exit my photos")).toBeUndefined();
    expect(participationCommand("exit sam")).toBeUndefined();
  });
});
