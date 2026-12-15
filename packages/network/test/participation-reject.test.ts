import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reject suggestions", () => {
  test("reject reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("reject dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("reject work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("reject without a category opens nothing", () => {
    expect(participationCommand("reject my photos")).toBeUndefined();
    expect(participationCommand("reject sam")).toBeUndefined();
  });
});
