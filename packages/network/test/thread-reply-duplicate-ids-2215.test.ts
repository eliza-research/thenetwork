import { describe, expect, test } from "vitest";
import { threadUpdateReceipt, threadUpdateReplyId } from "../service/thread-updates.ts";

const item = (id: string) => ({ id }) as never;

describe("threadUpdateReplyId duplicated items", () => {
  test("a duplicated item is named once, so its own receipt reads back", () => {
    const replyId = threadUpdateReplyId("hash1", [item("inb_1"), item("inb_2"), item("inb_1")], 3);
    expect(replyId).toBe("thread-updates:hash1:3:inb_1,inb_2");
    expect(threadUpdateReceipt(replyId, "hash1")).toEqual({ ids: ["inb_1", "inb_2"], remaining: 3 });
  });

  test("distinct items keep their order", () => {
    expect(threadUpdateReplyId("hash1", [item("inb_2"), item("inb_1")], 0))
      .toBe("thread-updates:hash1:0:inb_2,inb_1");
  });
});
