import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand narrow suggestions", () => {
  test("narrow reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("narrow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("narrow work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("narrow without a category opens nothing", () => {
    expect(participationCommand("narrow my photos")).toBeUndefined();
    expect(participationCommand("narrow sam")).toBeUndefined();
  });
});
