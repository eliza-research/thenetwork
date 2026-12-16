import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hop in suggestions", () => {
  test("hop in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hop in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hop in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hop in without a category opens nothing", () => {
    expect(participationCommand("hop in my photos")).toBeUndefined();
    expect(participationCommand("hop in sam")).toBeUndefined();
  });
});
