import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand condemn suggestions", () => {
  test("condemn reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("condemn dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("condemn work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("condemn without a category opens nothing", () => {
    expect(participationCommand("condemn my photos")).toBeUndefined();
    expect(participationCommand("condemn sam")).toBeUndefined();
  });
});
