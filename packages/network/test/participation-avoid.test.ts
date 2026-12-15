import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand avoid suggestions", () => {
  test("avoid reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("avoid dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("avoid work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("avoid without a category opens nothing", () => {
    expect(participationCommand("avoid my photos")).toBeUndefined();
    expect(participationCommand("avoid sam")).toBeUndefined();
  });
});
