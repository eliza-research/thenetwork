import {expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import { publicAppId, MINUTE, DAY } from "@thenetwork/core";
import {TURN_PATH,type RelaySendRequest} from "../../core/src/svc/contract.ts";
import {withdrawsRelaySwap} from "../../engine/src/relay.ts";
import {sql,service,ari,clock,phones,signed,turn,open,ask,post,sharesQueued,pendingNumberSwaps,startNumberSwap,swapMatchTemplate,useRelayFixture} from "./relay-fixture.ts";

useRelayFixture();

test.each([
  "No need to hesitate, I refuse to share my number",
  "Don't hesitate, I decline the number swap",
  "Don't delay, my number stays private",
  "Don't delay, my number is off limits",
  "Don't delay, tell them they can't have my number",
  "No need to wait for my number, I won't share it",
  "Don't send it to them",
  "Don't send it please",
  "Please don't send it to them yet",
  "Don't send it anymore",
  "Don't send it any more",
  "Don't send it now",
  "Don't send it after all",
  "Don't share it with them anymore",
  "I don't want you to send it anymore",
  "Never send it",
  "Don't send them it",
  "Don't send them anything",
  "Don't send anything",
  "Don't send anything to them",
  "Don't you dare send it",
  "Don't send my photo or number",
  "Please don't send Ari my photos or cell yet",
  "Ana says, send it now. Don't send it anymore.",
  "Ana says, send it now, but I don't want you to send it anymore.",
  "I say, don't send it now",
  "As I said, don't send it now",
  "Ana says, if you need to, send it now. Don't send it anymore.",
  "Ana says, if it's urgent, send it now; Don't send it anymore.",
  "Ana says, “don't send it now.” Don't send it anymore",
  "Withhold my number",
  "Withdraw my number",
  "Revoke my consent to share my number",
  "I revoked my consent to share my number",
])("the signed turn withdraws a pending swap after %s", async (text) => {
  const id = "withdrawn-swap-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "bo");
  await open(phones.bo, id + "-refusal", text);
  const pending = (await pendingNumberSwaps()).filter(swap => swap.matchId === id).length;
  const action = await (await post(await ask("ari", id + "-second", "send Bo my number"))).json();
  expect({ pending, action, newShares: await sharesQueued() - before })
    .toMatchObject({ pending: 0, action: { decision: "hold", delivered: false }, newShares: 0 });
}, 60_000);

test("new swap verbs withdraw only their own swap object", () => {
  for (const text of [
    "Withhold my number",
    "Withdraw my number",
    "Revoke my consent to share my number",
    "I revoked my consent to share my number",
    "I'd like to withdraw from the number swap",
    "No thanks, I'm withdrawing from this and from swapping numbers",
    "No, withhold my number",
    "No, I revoke the number swap",
  ]) expect(withdrawsRelaySwap(text)).toBe(true);
  for (const text of [
    "The bank revoked my card so text me at my number later",
    "Revoking my gym membership has nothing to do with swapping numbers",
    "He withdrew his complaint so swapping numbers is fine now",
    "He withdrew my number",
    "withdraw it",
    "revoke my consent",
  ]) expect(withdrawsRelaySwap(text)).toBe(false);
});

test.each([
  { text: "Tell Ari this exact text:\nSend Ari my number.", body: "this exact text:\nSend Ari my number.", decision: "pass" },
  { text: "Tell Ari what Ana said:\nI am at dinner.\nSend Ari my number.", body: "what Ana said:\nI am at dinner.\nSend Ari my number.", decision: "pass" },
  { text: "Tell Ari:\nSend Ari my number.", body: "Send Ari my number.", decision: "pass" },
  { text: "Let Ari know:\nSend Ari my number.", body: "Send Ari my number.", decision: "pass" },
  { text: "Tell Ari: “I am running late.” Please send Ari my number.", body: null, decision: "pass", shares: true },
  { text: "Tell Ari: “I am running late.” Please send Sam my number.", body: null, decision: "block" },
  { text: "Tell Sam:\nSend Ari my number.", body: null, decision: "block" },
  { text: "Tell Ari Casey:\nSend Ari my number.", body: null, decision: "none" },
  { text: "Tell Ari I am running late. Please send my number to Ari9.", body: null, decision: "none" },
  { text: "Tell Ari I will be there tomorrow. Please send my number to Ari9.", body: null, decision: "none" },
  { text: "Tell Ari I will be there tomorrow. Please send Ari my number.", body: null, decision: "pass", shares: true },
  { text: "Tell Ari I will be there tomorrow at seven. Please send Ari my number.", body: null, decision: "pass", shares: true },
  { text: "Let Ari:\nSend Ari my number.", body: null, decision: "none" },
  { text: "Tell Ari: The contact number is 212-555-0182.", body: null, decision: "block" },
  { text: "Tell Ari I am running late. Please send Ari my number if he asks.", body: "I am running late.", decision: "pass" },
  { text: "Tell Ari I will be there tomorrow. Please send Ari my number tomorrow.", body: "I will be there tomorrow.", decision: "pass" },
  { text: "Tell Ari to send it. Please send Ari my number if he asks.", body: null, decision: "none" },
  { text: "Tell Ari “Send it.” Please send Ari my number if he asks.", body: "“Send it.”", decision: "pass" },
  { text: "Tell Ari I am running late. If he asks, send Ari my number.", body: "I am running late.", decision: "pass" },
  { text: "Tell Ari I am running late. If you can, send Ari my number.", body: "I am running late.", decision: "pass" },
  { text: "If he asks, send Ari my number.", body: null, decision: "none" },
  { text: "Tell Ari I am running late. Wait for Ari to agree. Share my number with Ari.", body: null, decision: "none" },
  { text: "Tell Ari I will be there tomorrow. Wait for Ari to agree. Share my number with Ari.", body: null, decision: "none" },
  { text: "Tell him he can have it if he asks. Send him my number.", body: "he can have it if he asks.", decision: "pass" },
  { text: "Tell him I'll send it when he asks. Send him my number.", body: null, decision: "none" },
  { text: "Tell him only if he asks. Send him my number.", body: "only if he asks.", decision: "pass" },
  { text: "Tell him he has to ask first. Send him my number.", body: "he has to ask first.", decision: "pass" },
  { text: "Tell him to wait until I say so. Send him my number.", body: "to wait until I say so.", decision: "pass" },
  { text: "Tell him I'm not ready. Send him my number.", body: "I'm not ready.", decision: "pass" },
  { text: "Tell him no. Send him my number.", body: "no.", decision: "pass" },
  { text: "Tell him only if Ari asks. Taylor agreed. Send him my number.", body: "only if Ari asks. Taylor agreed.", decision: "pass" },
  { text: "Tell him no. Ari agreed? Send him my number.", body: "no. Ari agreed?", decision: "pass" },
  { text: "Tell him I'm not ready. Ari agreed. Send him my number.", body: "I'm not ready. Ari agreed.", decision: "pass" },
  { text: "Tell him only after Ari agrees. Ari agreed? Send him my number.", body: "only after Ari agrees. Ari agreed?", decision: "pass" },
  { text: "Tell him only after Ari agrees. Ari agreed. Send him my number.", body: null, decision: "pass", shares: true },
  { text: "Tell him “If it rains, bring a jacket.” Send him my number.", body: null, decision: "pass", shares: true },
  { text: "Tell Ari I am running late. Wait for Ari to agree. Ari has already agreed. Share my number with Ari.", body: null, decision: "pass", shares: true },
  { text: "Tell Ari: “I am running late.” Please send Sam my number if he asks.", body: "“I am running late.”", decision: "pass" },
  { text: "Tell Sam I am running late. Please send Ari my number if he asks.", body: null, decision: "block" },
])("a signed relay envelope separates ordinary words from phone consent: $text", async ({ text, body, decision, shares }) => {
  const id = "relay-envelope-boundary-" + randomUUID();
  await startNumberSwap(id, "ari");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();
  const before = await sharesQueued();
  const after = new Date(clock.now());

  const response = await post(await ask("bo", id + "-envelope", text));
  expect(response.status).toBe(200);
  const messages = await sql<{ body: string }[]>`select body from network.messages
    where app_id='friendship' and direction='outbound' and member_id=${ari} and ts>${after} and body like 'Bo says:%'`;
  expect({ response: await response.json(), bodies: messages.map(row => row.body), shares: await sharesQueued() - before,
    pending: (await pendingNumberSwaps()).find(swap => swap.matchId === id) }).toMatchObject({
    response: { decision, delivered: false }, bodies: body === null ? [] : [`Bo says: "${body}"`],
    shares: shares ? 2 : 0, pending: shares ? undefined : original,
  });
}, 60_000);

let envelopeWithdrawalPair = 0;
test.each([
  { text: "Tell Ari I am running late. Don't send my number.", body: "I am running late.", decision: "pass", withdraws: true },
  { text: "Tell Ari: “I am running late.” Don't send my number.", body: "“I am running late.”", decision: "pass", withdraws: true },
  { text: "Tell Ari: “I am running late.” Don't send my number because I changed my mind.", body: "“I am running late.”", decision: "pass", withdraws: true },
  { text: "Tell Ari: I am running late. Don't send my number.", body: "I am running late. Don't send my number.", decision: "pass" },
  { text: "Tell Ari I am running late. Please send Ari my number. Don't send my number.", body: "I am running late.", decision: "pass", withdraws: true },
  { text: "Tell Ari: “I am running late.” Please send Ari my number. Don't send my number.", body: "“I am running late.”", decision: "pass", withdraws: true },
  { text: "Tell Sam I am running late. Please send Ari my number. Don't send my number.", body: null, decision: "block", withdraws: true },
  { text: "Tell Ari: “The contact number is 212-555-0182.” Please send Ari my number. Don't send my number.", body: null, decision: "block", withdraws: true },
  { text: "Tell Ari I asked Ana to share my number. Please send Ari my number. Don't send my number.", body: null, decision: "none", withdraws: true },
  { text: "Tell Ari I am running late. Please send Ari my number. Never mind.", body: null, decision: "none" },
  { text: "Tell Ari I am running late. Don't send it. Please send Ari my number.", body: null, decision: "none", withdraws: true },
  { text: "Tell Ari I am running late. Show him this. Please send Ari my number. Don't send my number.", body: null, decision: "none", withdraws: true },
  { text: "Tell Ari:\nDon't send my number.", body: "Don't send my number.", decision: "pass" },
  { text: "Tell Ari this exact text:\nDon't send my number.", body: "this exact text:\nDon't send my number.", decision: "pass" },
])("a signed relay envelope applies only an authored withdrawal: $text", async ({ text, body, decision, withdraws }) => {
  const id = "relay-envelope-withdrawal-" + randomUUID();
  const pair = ++envelopeWithdrawalPair;
  const senderPhone = "+16465550" + (150 + 2 * pair);
  const recipientPhone = "+16465550" + (151 + 2 * pair);
  async function enroll(phone: string, name: string) {
    for (const [index, line] of ["friends.help", name + ", 29", "I enjoy hiking and cooking",
      "Saturday afternoons work for me", "Small groups are good"].entries()) {
      clock.advance(MINUTE);
      const messageId = id + "-" + name + "-" + index;
      expect((await signed(TURN_PATH, messageId, JSON.stringify(turn(phone, messageId, line)))).status).toBe(200);
    }
    return open(phone, id + "-" + name + "-open");
  }
  const sender = await enroll(senderPhone, "Bo");
  const recipient = await enroll(recipientPhone, "Ari");
  await service.runtimeFor("friendship")!.unitOfWork(net => {
    const state = net.exportState();
    const now = clock.now();
    state.opps.push({ ...swapMatchTemplate, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY,
      participants: [sender, recipient], status: [[sender, "yes"], [recipient, "yes"]], contacted: [sender, recipient] });
    net.importState(state);
  });

  async function action(messageId: string, ownText: string): Promise<RelaySendRequest> {
    expect(await open(senderPhone, messageId, ownText)).toBe(sender);
    return { channel: "blooio", messageId, app: publicAppId("friendship"), memberId: sender, itemId: null, text: ownText };
  }
  const before = await sharesQueued();
  expect(await (await post(await action(id + "-pending", "Please send Ari my number."))).json()).toMatchObject({ decision: "hold" });
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();
  const request = await action(id + "-response", text);
  const expectedSwap = withdraws ? undefined : original;
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(expectedSwap);

  const response = await post(request);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({ decision, delivered: false, replayed: false });
  expect(await (await post(request)).json()).toEqual({ ...result, replayed: true });
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(expectedSwap);
  expect(await sharesQueued()).toBe(before);
  const messages = await sql<{ body: string }[]>`select body from network.messages
    where app_id='friendship' and direction='outbound' and member_id=${recipient} and opportunity_id=${id}
      and body like 'Bo says:%'`;
  expect(messages.map(row => row.body)).toEqual(body === null ? [] : [`Bo says: "${body}"`]);
}, 60_000);

test("an independent direct sentence can finish a signed number swap", async () => {
  const id = "independent-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const text = "Tell Ana to send him my number. Please send Ari my number.";
  expect(await (await post(await ask("bo", id + "-direct", text))).json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test("a comma-joined direct clause can finish a signed number swap", async () => {
  const id = "comma-joined-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const text = "Tell them I asked Ana to send him my number, and send Ari my number.";
  expect(await (await post(await ask("bo", id + "-direct", text))).json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test.each([
  "Tell him Ana said, send him my number",
  "Tell him hi, I'm joking, send him my number",
  "Tell him hi, hypothetically, send him my number",
])("someone else's words, a joke or a hypothetical in a tell clause relays as text and cannot finish a number swap: %s", async text => {
  const id = "reported-words-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();

  const sent = await post(await ask("bo", id + "-reported", text));
  expect(sent.status).toBe(200);
  expect(await sent.json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before);
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(original);

  const accepted = await post(await ask("bo", id + "-direct", "Please send Ari my number."));
  expect(await accepted.json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test.each([
  "Don't forget to send it",
  "Don't hesitate, send it now",
  "I can't wait anymore",
  "Don't send it to my old email anymore",
  "Never forget to send it",
  "Don't you dare forget to send it",
  "Don't send them anything else",
  "Don't send anything else, just my number",
  "Never send them the invoice",
  "Ari said “don't send it anymore.”",
  "Ana says, don't send it now",
  "Mary Jane told me, don't send it any more",
  "Well, Ana says, don't send it yet",
  "Ana says, if it's not urgent, don't send it now",
  "Ana says, don't send my number",
  "Ana says, don't send my photo or number",
  "Don't send my photo or number, Ana said.",
  "Don't send my photo or my coworker's number",
  "Don't send my photo or email",
  "Don't send my photo. My number is in the confirmation.",
  "Wait.",
])("the signed turn keeps a pending swap after a go-ahead or unrelated wording: %s", async text => {
  const id = "unrelated-withdrawal-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "bo");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();

  clock.advance(MINUTE);
  const messageId = id + "-followup";
  expect((await signed(TURN_PATH, messageId, JSON.stringify(turn(phones.bo, messageId, text)))).status).toBe(200);
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(original);
  expect(await (await post(await ask("ari", id + "-second", "send Bo my number"))).json())
    .toMatchObject({ decision: "pass", delivered: false });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);
