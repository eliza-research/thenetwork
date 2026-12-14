import { describe, expect, test } from "vitest";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId } from "../src/group-late-arrival.ts";

describe("late-arrival-self-delivery", () => {
  test("late-arrival-self-delivery", () => {
    const self = lateArrivalDeliveryId({ app: "friends", oppId: "o1", meetingAt: 1000, revision: 1, from: "m1", to: "m1" } as never);
    expect(parseLateArrivalDeliveryId(self)).toBeUndefined();
    const ok = lateArrivalDeliveryId({ app: "friends", oppId: "o1", meetingAt: 1000, revision: 1, from: "m1", to: "m2" } as never);
    expect(parseLateArrivalDeliveryId(ok)?.to).toBe("m2");
  });
});
