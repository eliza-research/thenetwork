import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tone down suggestions", () => {
  test("tone down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tone down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tone down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tone down without a category opens nothing", () => {
    expect(participationCommand("tone down my photos")).toBeUndefined();
    expect(participationCommand("tone down sam")).toBeUndefined();
  });
});
