import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand surrender suggestions", () => {
  test("surrender reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("surrender dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("surrender work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("surrender without a category opens nothing", () => {
    expect(participationCommand("surrender my photos")).toBeUndefined();
    expect(participationCommand("surrender sam")).toBeUndefined();
  });
});
