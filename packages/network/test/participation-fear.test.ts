import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fear suggestions", () => {
  test("fear reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fear dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fear work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fear without a category opens nothing", () => {
    expect(participationCommand("fear my photos")).toBeUndefined();
    expect(participationCommand("fear sam")).toBeUndefined();
  });
});
