import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand curb suggestions", () => {
  test("curb reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curb dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curb work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("curb without a category opens nothing", () => {
    expect(participationCommand("curb my photos")).toBeUndefined();
    expect(participationCommand("curb sam")).toBeUndefined();
  });
});
