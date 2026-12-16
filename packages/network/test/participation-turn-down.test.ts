import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn down suggestions", () => {
  test("turn down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("turn down without a category opens nothing", () => {
    expect(participationCommand("turn down my photos")).toBeUndefined();
    expect(participationCommand("turn down sam")).toBeUndefined();
  });
});
