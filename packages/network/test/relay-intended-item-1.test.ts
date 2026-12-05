import {expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {ask,post,sharesQueued,pendingNumberSwaps,startNumberSwap,intendedItemRows,useRelayFixture} from "./relay-fixture.ts";

useRelayFixture();

test.each(intendedItemRows.slice(0, 85))("a signed number request respects the intended item: $text", async ({ text, shares, photoRefused }) => {
  const id = "scoped-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();

  const response = await post(await ask("bo", id + "-action", text));
  expect(response.status).toBe(200);
  expect({ decision: (await response.json()).decision, newShares: await sharesQueued() - before,
    pending: (await pendingNumberSwaps()).find(swap => swap.matchId === id) })
    .toEqual({ decision: shares ? "pass" : photoRefused ? "block" : "none", newShares: shares ? 2 : 0, pending: shares ? undefined : original });
}, 60_000);
