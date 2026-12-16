import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand curtail suggestions", () => {
  test("curtail reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curtail dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("curtail work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("curtail without a category opens nothing", () => {
    expect(participationCommand("curtail my photos")).toBeUndefined();
    expect(participationCommand("curtail sam")).toBeUndefined();
  });
});
