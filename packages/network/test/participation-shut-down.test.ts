import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shut down suggestions", () => {
  test("shut down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shut down without a category opens nothing", () => {
    expect(participationCommand("shut down my photos")).toBeUndefined();
    expect(participationCommand("shut down sam")).toBeUndefined();
  });
});
