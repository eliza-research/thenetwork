import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand jilt suggestions", () => {
  test("jilt reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("jilt dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("jilt work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("jilt without a category opens nothing", () => {
    expect(participationCommand("jilt my photos")).toBeUndefined();
    expect(participationCommand("jilt sam")).toBeUndefined();
  });
});
