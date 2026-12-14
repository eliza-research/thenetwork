import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand restore suggestions", () => {
  test("restore turns a category back on like allow", () => {
    expect(participationCommand("allow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("restore dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("restore work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("restoring something that is not a category opens nothing", () => {
    expect(participationCommand("restore my photos")).toBeUndefined();
    expect(participationCommand("restore sam")).toBeUndefined();
  });
});
