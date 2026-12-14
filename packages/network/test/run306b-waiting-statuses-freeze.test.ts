import { describe, expect, test } from "vitest";
import { WAITING_STATUSES } from "../service/channel.ts";

describe("waiting statuses", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(WAITING_STATUSES)).toBe(true);
  });
});
