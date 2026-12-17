import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand glue off suggestions", () => {
  test("glue off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("glue off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("glue off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("glue off without a category opens nothing", () => {
    expect(participationCommand("glue off my photos")).toBeUndefined();
    expect(participationCommand("glue off sam")).toBeUndefined();
  });
});
