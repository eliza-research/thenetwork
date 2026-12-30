import { expect, test } from "vitest";
import { readPhotoMessage, type ReaderContext } from "../service/photoReference.ts";

const ctx: ReaderContext = {
  photos: [
    { n: 1, id: "p1", addedAt: 1000, batch: "b1", label: null, sharedWith: [] },
    { n: 2, id: "p2", addedAt: 2000, batch: "b1", label: "beach", sharedWith: [] },
  ],
  now: 100000,
  timeZone: "America/New_York",
  threads: [
    { threadId: "t1", recipientMemberId: "alex", firstName: "Alex" },
    { threadId: "t2", recipientMemberId: "maya", firstName: "Maya" },
  ],
  currentThreadId: null,
  draft: { recipientMemberId: "alex", shown: [1, 2], proposed: [1], wantsSet: false, listed: true },
};

test("negated draft replies naming another match must not redirect a photo send to them", () => {
  const negated = [
    "don't send it to Maya",
    "no, don't send it to Maya",
    "do not send it to Maya",
    "never send it to Maya",
    "not to Maya",
    "no, not to Maya",
    "no, not Maya",
    "could you not send it to Maya",
    "cancel sending to Maya",
    "stop sending to Maya",
    "hold off sending to Maya",
    "don't share with Maya",
    "not sending to Maya",
    "changed my mind, don't send to Maya",
    "don't send #1 to Maya",
    "never send #1 to Maya",
  ];
  for (const text of negated) {
    const reading = readPhotoMessage(text, ctx);
    expect(reading.kind, text).not.toBe("send");
    if (reading.kind === "draft") {
      expect(reading.yes, text).toBe(false);
      expect(reading.hasReference, text).toBe(false);
    }
  }
});

test("affirmative draft redirects to another match still work, including photo exclusions", () => {
  expect(readPhotoMessage("actually send it to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("no, send it to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("send #1 not #2 to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("send it to Maya instead", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("scratch that, send it to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("never mind Alex, send it to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("don't send #2, send #1 to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("changed my mind, send it to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1],
  });
  expect(readPhotoMessage("send #1, #2 to Maya", ctx)).toMatchObject({
    kind: "send",
    target: { kind: "one", thread: { recipientMemberId: "maya" } },
    numbers: [1, 2],
  });
});
