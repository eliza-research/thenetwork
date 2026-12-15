import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enrol in suggestions", () => {
  test("enrol in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrol in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrol in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enrol in without a category opens nothing", () => {
    expect(participationCommand("enrol in my photos")).toBeUndefined();
    expect(participationCommand("enrol in sam")).toBeUndefined();
  });
});
