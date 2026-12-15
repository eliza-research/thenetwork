import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand forbid suggestions", () => {
  test("forbid reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forbid dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forbid work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("forbid without a category opens nothing", () => {
    expect(participationCommand("forbid my photos")).toBeUndefined();
    expect(participationCommand("forbid sam")).toBeUndefined();
  });
});
