import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ease back in suggestions", () => {
  test("ease back in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ease back in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ease back in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ease back in without a category opens nothing", () => {
    expect(participationCommand("ease back in my photos")).toBeUndefined();
    expect(participationCommand("ease back in sam")).toBeUndefined();
  });
});
