import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand renew suggestions", () => {
  test("renew reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("renew dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("renew work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("renew without a category opens nothing", () => {
    expect(participationCommand("renew my photos")).toBeUndefined();
    expect(participationCommand("renew sam")).toBeUndefined();
  });
});
