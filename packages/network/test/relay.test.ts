import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import {SimClock,MINUTE,DAY,HOUR} from "@thenetwork/core";
import {applySchema} from "../../db/dev-pg.ts";
import {svcSign} from "../../core/src/svc/svc-auth.ts";
import {TURN_PATH,RELAY_PATH,type RelaySendRequest,type TurnRequest} from "../../core/src/svc/contract.ts";
import {DryRunAdapter} from "../service/channel.ts";
import {NetworkService} from "../service/service.ts";
import {simulatedRelayClassifier, withdrawsRelaySwap} from "../../engine/src/relay.ts";
import {ServiceClient} from "../../../apps/observatory/src/sources/service.ts";
import type {NetworkState} from "../src/network.ts";

const db=`network_relay_${randomUUID().replaceAll("-","")}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:54339/postgres`,max:1});
const url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:54339/${db}`;
const secret="synthetic-relay-fixture-secret-20261009",clock=new SimClock(Date.UTC(2026,9,9,16));
const phones={ari:"+12125550181",bo:"+12125550182"};
const logs:string[]=[];
let sql:SQL,service:NetworkService,server:HttpServer,ari:string,bo:string;
const start=async()=>{
  service=new NetworkService({url,clock,photoStorage:null,instance:"relay-integration",tokens:"safety:saf-tok,reviewer:rev-tok",
    env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},relayClassifier:simulatedRelayClassifier,
    networks:[{id:"friends:nyc",matchingEnabled:false}],network:{seed:1},log:line=>{logs.push(line);},adapter:()=>new DryRunAdapter(()=>{})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
};
const signed=async(path:string,id:string,raw:string)=>fetch(new URL(path,server.url),{method:"POST",body:raw,
  headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id,body:raw,nowS:Math.floor(clock.now()/1000)})}});
const turn=(from:string,messageId:string,text:string):TurnRequest=>({messageId,channel:"blooio",from,to:null,text,transport:"imessage",receivedAt:clock.now(),app:"friends"});
const open=async(from:string,messageId:string,text="Tell me something about the weather")=>{
  clock.advance(MINUTE);
  const r=await signed(TURN_PATH,messageId,JSON.stringify(turn(from,messageId,text)));expect(r.status).toBe(200);
  const body=await r.json() as any;expect(body.outcome).toBe("open");return body.memberId as string;
};
/** One open turn whose own message is the relay request, and Cloud's RelaySendRequest for it. */
const ask=async(who:"ari"|"bo",messageId:string,text:string):Promise<RelaySendRequest>=>{
  const memberId=await open(phones[who],messageId,text);return {channel:"blooio",messageId,app:"friends",memberId,itemId:null,text};
};
const post=async(body:RelaySendRequest)=>signed(RELAY_PATH,`${body.messageId}:relay`,JSON.stringify(body));
const staff=(path:string,token:string,method="GET",b?:object)=>service.fetch(new Request(`http://127.0.0.1${path}`,{method,headers:{authorization:`Bearer ${token}`,...(b?{"content-type":"application/json"}:{})},...(b?{body:JSON.stringify(b)}:{})}));

async function enrollRelayMember(phone: string, nameAndAge: string, prefix: string) {
  for (const [index, text] of ["friends.help", nameAndAge, "I enjoy hiking and cooking",
    "Saturday afternoons work for me", "Small groups are good"].entries()) {
    clock.advance(MINUTE);
    const id = prefix + "-" + index;
    expect((await signed(TURN_PATH, id, JSON.stringify(turn(phone, id, text)))).status).toBe(200);
  }
}

beforeAll(async()=>{
  await admin.unsafe(`create database ${db}`);await applySchema(url,{lockTimeout:"5s"});sql=new SQL({url,max:4});await start();
  for (const [who, name] of [["ari", "Ari, 29"], ["bo", "Bo, 31"]] as const)
    await enrollRelayMember(phones[who], name, who + "-setup");
  ari=await open(phones.ari,"ari-open");bo=await open(phones.bo,"bo-open");
  // A plan both said yes to (the matching path itself is covered elsewhere): the relay opens on it.
  const now=clock.now();
  await service.runtimeFor("friends")!.unitOfWork(net=>{
    const st=net.exportState();
    st.opps.push({id:"relay-op",origin:"engine",kind:"intro",category:"hobby",objective:"a hike",detail:"",participants:[ari,bo],alternates:[],primed:[],
      status:[[ari,"yes"],[bo,"yes"]],explanations:{},stage:"scheduled",deadline:now+DAY,createdAt:now,score:0.5,
      components:{fit:0,mutualBenefit:0,warmPath:0,novelty:0,timingFit:0,activationCost:0,interruptionCost:0,load:0,repetition:0,socialRisk:0,confidence:0},
      generator:"fixture",exploration:false,sameDay:false,contacted:[ari,bo],reminded:[],tags:[],replacements:0,feedbackFrom:[],meetingAt:now+DAY} as any);
    net.importState(st);
  });
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("a relayed text is signed, size-checked, bound to the open turn, idempotent, and only the engine wording goes out",async()=>{
  expect(logs.filter(l=>l.startsWith("relay classifier:"))).toEqual([]);
  const ok=await ask("ari","relay-1","tell Bo running 10 min late, see you at the trailhead");
  expect((await post({...ok,memberId:bo})).status).toBe(403);
  expect((await signed(RELAY_PATH,"relay-1:updates",JSON.stringify(ok))).status).toBe(400);
  expect((await signed(RELAY_PATH,"other-key",JSON.stringify(ok))).status).toBe(400);
  expect((await post({...ok,messageId:"ari-setup-0"})).status).toBe(403);
  expect((await post({...ok,text:"tell Bo something the model invented"})).status).toBe(403);
  const [offered]=await sql`select response from platform.inbound where id='msg:blooio:relay-1'`;
  expect(offered.response.context.activeItems).toEqual([{id:"relay-op",kind:"match",summary:"Match with Bo"}]);
  expect((await post({...ok,itemId:"relay-op-not-offered"})).status).toBe(403);
  const fixtureOpps=async(edit:(opps:any[])=>any[])=>service.runtimeFor("friends")!.unitOfWork(net=>{const st=net.exportState();st.opps=edit(st.opps as any[]) as any;net.importState(st);});
  await fixtureOpps(opps=>[...opps,{...opps.find(o=>o.id==="relay-op"),id:"relay-op-2",objective:"a picnic",createdAt:clock.now()}]);
  expect((await service.runtimeFor("friends")!.readState(n=>n.relayLiveMatches(ari as any).map(x=>x.match.id))).sort()).toEqual(["relay-op","relay-op-2"]);
  expect((await post({...ok,itemId:"relay-op-2"})).status).toBe(403);
  await fixtureOpps(opps=>opps.filter(o=>o.id!=="relay-op-2"));
  expect((await post({...ok,allow:["+12125550100"]} as RelaySendRequest)).status).toBe(400);
  expect((await post({...ok,text:"x".repeat(20_000)})).status).toBe(413);
  const unsigned=await fetch(new URL(RELAY_PATH,server.url),{method:"POST",body:JSON.stringify(ok),headers:{"content-type":"application/json"}});expect(unsigned.status).toBe(401);
  const first=await post(ok);expect(first.status).toBe(200);
  // A dry run accepts nothing at a provider: passed, never reported as delivered.
  const passed=await first.json() as any;
  expect(passed).toMatchObject({decision:"pass",delivered:false,replayed:false});expect(passed.senderNotice).not.toBe("Sent.");
  expect(await (await post(ok)).json()).toEqual({...passed,replayed:true});
  const rows=await sql`select id,member_id,body,type from network.messages where app_id='friends' and id like 'relay:%'`;
  expect(rows.map((r:any)=>[r.member_id,r.body,r.type])).toEqual([[bo,'Ari says: "running 10 min late, see you at the trailhead"',"relay"]]);
  const records=await sql`select * from network.relay_records where app_id='friends'`;
  expect(records).toHaveLength(1);expect(records[0]).toMatchObject({from_member:ari,to_member:bo,decision:"pass",kind:"text"});
  expect(JSON.stringify(records)).not.toContain("trailhead");
  // Nothing to relay is answered with "none"; a photo is not on this wire and is refused. Neither queues anything.
  expect(await (await post(await ask("ari","relay-none","what should I wear tonight?"))).json()).toEqual({decision:"none",senderNotice:"",delivered:false,replayed:false});
  expect(await (await post(await ask("ari","relay-photo","send Bo this photo"))).json()).toMatchObject({decision:"block",delivered:false});
  expect((await sql`select id from network.messages where app_id='friends' and id like 'relay:%'`).length).toBe(1);
  const pending = await post(await ask("ari", "refusal-pending", "send Bo my number"));
  expect(await pending.json()).toMatchObject({ decision: "hold" });
  const refused = await post(await ask("bo", "refusal-deny", "I will not give Ari my number"));
  expect(await refused.json()).toMatchObject({ decision: "none", delivered: false });
  expect(await (await post(await ask("bo", "refusal-would", "I would not give Ari my number"))).json()).toMatchObject({ decision: "none", delivered: false });
  expect(await sql`select id from network.messages where app_id='friends' and body like '%asked me to send you%'`).toHaveLength(0);
  await open(phones.ari, "refusal-cleanup", "don't send my number");
},60_000);

test("a scam is blocked at once and the sender is told; no staff queue holds it and staff cannot release it, also after a restart",async()=>{
  const blocked=await post(await ask("ari","relay-scam","tell Bo can you venmo me 200 for the tickets? my card got frozen"));
  expect(await blocked.json()).toEqual({decision:"block",senderNotice:"I didn't send that, so it didn't reach them.",delivered:false,replayed:false});
  expect((await staff("/staff/relay/held?app=friends","nobody")).status).toBe(401);
  const reviewerRead=await staff("/staff/relay/held?app=friends","rev-tok");
  expect(reviewerRead.status).toBe(403);
  expect(await reviewerRead.json()).toMatchObject({code:"forbidden"});
  expect(await (await staff("/staff/relay/held?app=friends","saf-tok")).json()).toMatchObject({ok:true,items:[]});
  const [record]=await sql`select item_id,decision,reasons,review from network.relay_records where app_id='friends' and from_member=${ari} order by at desc limit 1`;
  expect(record).toMatchObject({decision:"block",review:null});
  expect((record.reasons as string[]).some(r=>r.startsWith("scam:"))).toBe(true);
  const id=record.item_id as string;
  expect((await sql`select id from network.messages where app_id='friends' and id=${`relay:${id}`}`).length).toBe(0);
  expect(await (await staff(`/staff/relay/${id}/release?app=friends`,"saf-tok","POST",{note:"release it anyway"})).json()).toMatchObject({ok:false,reason:"not_held"});
  expect(await (await staff(`/staff/relay/${id}/reject?app=friends`,"saf-tok","POST",{note:"asks for money: a scam"})).json()).toMatchObject({ok:false,reason:"not_held"});
  await server.stop(true);await service.close();await start();
  expect((await (await staff("/staff/relay/held?app=friends","saf-tok")).json() as any).items).toEqual([]);
  const console_=new ServiceClient({url:server.url.href,token:"saf-tok",app:"friends"});
  expect(await console_.held("safety@example.org","relay")).toEqual({ok:true,items:[]});
  expect(await console_.held("safety@example.org","leak")).toMatchObject({ok:false,code:"not_available"});
  expect((await sql`select actor from network.staff_audit where action='read_relay_held' and app_id='friends'`).length).toBeGreaterThanOrEqual(3);
  const [row]=await sql`select state from network.network_state where id='friends:nyc'`;
  const state=typeof row.state==="string"?JSON.parse(row.state):row.state;
  expect(JSON.stringify(state)).not.toContain("venmo");
  expect(Object.keys(state.relay).sort()).toEqual(["log","swaps","threads"]);
  expect((await sql`select id from network.messages where app_id='friends' and direction='outbound' and body like '%venmo%'`).length).toBe(0);
},60_000);

test("a swap request lasts only as long as the engine's consent (15 min, never backdated) and a member can take it back",async()=>{
  const numbers=async()=>(await sql`select id from network.messages where app_id='friends' and (body like ${"%"+phones.ari.slice(2)+"%"} or body like ${"%"+phones.bo.slice(2)+"%"})`).length;
  clock.advance(10*MINUTE);
  expect(await (await post(await ask("ari","ttl-ari","send Bo my number"))).json()).toMatchObject({decision:"hold"});
  // 16 minutes later Bo asks: Ari's consent is stale, so nothing is shared; Bo's request now waits for Ari instead.
  clock.advance(16*MINUTE);
  expect(await (await post(await ask("bo","ttl-bo","send Ari my number"))).json()).toMatchObject({decision:"hold"});
  expect(await numbers()).toBe(0);
  clock.advance(MINUTE);
  expect((await signed(TURN_PATH,"bo-withdraw",JSON.stringify(turn(phones.bo,"bo-withdraw","actually please don't send it")))).status).toBe(200);
  expect(await (await post(await ask("ari","ttl-ari-2","send Bo my number"))).json()).toMatchObject({decision:"hold"});
  expect(await numbers()).toBe(0);
  // Ari takes theirs back through the relay action ("don't send my number" is nothing to relay, and confirmed).
  expect(await (await post(await ask("ari","ttl-ari-cancel","actually don't send my number"))).json()).toEqual({decision:"none",senderNotice:"Okay, I won't share your number.",delivered:false,replayed:false});
  clock.advance(10*MINUTE);
  expect(await (await post(await ask("bo","ttl-bo-2","send Ari my number"))).json()).toMatchObject({decision:"hold"});
  expect(await (await post(await ask("bo","ttl-bo-refuse","don't delay, my number is off limits"))).json()).toEqual({decision:"none",senderNotice:"Okay, I won't share your number.",delivered:false,replayed:false});
  expect(await numbers()).toBe(0);
  // Clean slate for the next test: Bo's request is withdrawn too.
  expect(await (await post(await ask("bo","ttl-bo-cancel","never mind, don't send my number"))).json()).toMatchObject({decision:"none"});
},60_000);

test("a number goes out only after both members asked for the swap",async()=>{
  clock.advance(10*MINUTE);
  const first=await post(await ask("ari","swap-ari","send Bo my number"));
  expect(await first.json()).toMatchObject({decision:"hold",delivered:false});
  expect((await sql`select id from network.messages where app_id='friends' and body like ${"%"+phones.ari.slice(2)+"%"}`).length).toBe(0);
  await open(phones.ari, "swap-go-ahead", "Don't hesitate, send my number");
  const second=await post(await ask("bo","swap-bo","send Ari my number"));
  expect(await second.json()).toMatchObject({decision:"pass",delivered:false});
  const shares=await sql<{ member_id: string; body: string }[]>`select member_id,body from network.messages where app_id='friends' and id like 'relay:%' and body like '%asked me to send you%' order by member_id`;
  expect(shares.map(r=>r.member_id).sort()).toEqual([ari,bo].sort());
  expect(shares.find(r=>r.member_id===bo)?.body).toContain(phones.ari);
  expect(shares.find(r=>r.member_id===ari)?.body).toContain(phones.bo);
  expect(JSON.stringify(await sql`select * from network.relay_records where app_id='friends'`)).not.toContain(phones.ari.slice(2));
  // The relay thread (stored state, and the classifier's context) keeps that a number was shared, never the number.
  const [{state}]=await sql`select state from network.network_state where id='friends:nyc'`;
  const threads=JSON.stringify((typeof state==="string"?JSON.parse(state):state).relay.threads);
  expect(threads).toContain("shared their number.");
  for(const p of Object.values(phones))expect(threads).not.toContain(p.slice(2));
  // Relay rows carry their network (migration 0031).
  expect((await sql`select distinct network_id from network.relay_records where app_id='friends'`).map((r:any)=>r.network_id)).toEqual(["friends:nyc"]);
},60_000);

test("the thread persists after the date: a text 9 days after the meeting is still relayed (founder decision P7, #22)",async()=>{
  // The fixture's meeting was one day after setup; the numbers were already swapped above, and the thread keeps working.
  clock.advance(10*DAY);
  const late=await post(await ask("ari","relay-late","tell Bo thanks again for the hike, want to go again next weekend?"));
  expect(late.status).toBe(200);
  expect(await late.json()).toMatchObject({decision:"pass",delivered:false});
  const rows=await sql`select body from network.messages where app_id='friends' and id like 'relay:%' and member_id=${bo} order by ts desc limit 1`;
  expect(rows[0]?.body).toContain("want to go again next weekend");
},60_000);

test("a polite signed relay keeps the payload's negation and uses the named match", async () => {
  const modal = await post(await ask("ari", "relay-modal-text", "Could you tell Bo I don't eat dairy?"));
  expect(modal.status).toBe(200);
  expect(await modal.json()).toMatchObject({ decision: "pass", delivered: false });
  const delivered = await sql<{ member_id: string; body: string }[]>`select member_id, body from network.messages
    where app_id='friends' and direction='outbound' and body like '%dairy%'`;
  expect([...delivered]).toEqual([{ member_id: bo, body: 'Ari says: "I don\'t eat dairy"' }]);

  const wrong = await post(await ask("ari", "relay-named-other", "Could you tell Charlie I don't eat meat?"));
  expect(wrong.status).toBe(200);
  expect(await wrong.json()).toMatchObject({ decision: "block", delivered: false });
  expect(await sql`select id from network.messages where app_id='friends' and direction='outbound' and body like '%eat meat%'`).toHaveLength(0);
});

const namedRelayPhones = ["+12125550183", "+12125550184"] as const;
let namedRelayMembers: [string, string] | undefined;

async function namedRelaySams(): Promise<[string, string]> {
  if (namedRelayMembers) return namedRelayMembers;
  const members: string[] = [];
  for (const [index, phone] of namedRelayPhones.entries()) {
    const id = "named-relay-sam-" + index;
    await enrollRelayMember(phone, "Sam, 29", id);
    members.push(await open(phone, id + "-open"));
  }
  return namedRelayMembers = [members[0]!, members[1]!];
}

async function setNamedRelayMatches(matches: { id: string; other: string; dayOffset: number }[]) {
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    swapMatchTemplate ??= state.opps.find(opp => opp.id === "relay-op")!;
    const nextDay = Math.floor(clock.now() / DAY) + 1;
    clock.set(nextDay * DAY + 16 * HOUR);
    const now = clock.now();
    state.opps = matches.map(({ id, other, dayOffset }) => ({
      ...swapMatchTemplate!, id, participants: [bo, other], status: [[bo, "yes"], [other, "yes"]],
      contacted: [bo, other], createdAt: now, meetingAt: now + dayOffset * DAY, deadline: now + dayOffset * DAY,
    }));
    if (state.relay) state.relay.swaps = [];
    net.importState(state);
  });
}

test("an unselected named relay refuses two different counterparts with the same name", async () => {
  const [older, newer] = await namedRelaySams();
  await setNamedRelayMatches([
    { id: "same-name-text-old", other: older, dayOffset: 1 },
    { id: "same-name-text-new", other: newer, dayOffset: 1 },
  ]);
  const outgoing = () => sql`select id from network.messages where app_id='friends' and direction='outbound' and type='relay' and body like '%shellfish%'`;
  const before = (await outgoing()).length;
  const request = await ask("bo", "same-name-text", "Could you tell Sam I don't eat shellfish?");
  expect((await post({ ...request, itemId: "same-name-text-old" })).status).toBe(403);
  const response = await post(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ decision: "block", delivered: false });
  expect(await outgoing()).toHaveLength(before);
}, 60_000);

test("an unselected named number refusal preserves the other member's existing match consent", async () => {
  const [older, newer] = await namedRelaySams();
  const newestMatch = "same-name-number-new";
  await setNamedRelayMatches([
    { id: "same-name-number-old", other: older, dayOffset: 1 },
    { id: newestMatch, other: newer, dayOffset: 2 },
  ]);
  const messageId = "same-name-sam-first", text = "Please send Bo my number.";
  expect(await open(namedRelayPhones[1], messageId, text)).toBe(newer);
  const first = await post({ channel: "blooio", messageId, app: "friends", itemId: null, memberId: newer, text });
  expect(await first.json()).toMatchObject({ decision: "hold", delivered: false });
  const original = await pendingNumberSwaps();
  expect(original).toEqual([expect.objectContaining({ from: newer, matchId: newestMatch })]);

  const before = await sharesQueued();
  const response = await post(await ask("bo", "same-name-number-reply", "Please send Sam my number."));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ decision: "block", delivered: false });
  expect(await pendingNumberSwaps()).toEqual(original);
  expect(await sharesQueued()).toBe(before);
}, 60_000);

test("an unselected named relay uses the newest opportunity with the same person", async () => {
  const [sam] = await namedRelaySams();
  await setNamedRelayMatches([
    { id: "same-person-old", other: sam, dayOffset: 1 },
    { id: "same-person-new", other: sam, dayOffset: 2 },
  ]);
  const response = await post(await ask("bo", "same-person-text", "Could you tell Sam I don't drink milk?"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ decision: "pass", delivered: false });
  const sent = await sql`select member_id, opportunity_id from network.messages
    where app_id='friends' and direction='outbound' and type='relay' and body like '%drink milk%'`;
  expect([...sent]).toEqual([{ member_id: sam, opportunity_id: "same-person-new" }]);
  const number = await post(await ask("bo", "same-person-number", "Please send Sam my number."));
  expect(await number.json()).toMatchObject({ decision: "hold", delivered: false });
  expect(await pendingNumberSwaps()).toEqual([expect.objectContaining({ to: sam, matchId: "same-person-new" })]);
}, 60_000);

test("an unselected named relay does not switch from the newest match to an older person", async () => {
  const [sam] = await namedRelaySams();
  await setNamedRelayMatches([
    { id: "other-person-old", other: sam, dayOffset: 1 },
    { id: "other-person-new", other: ari, dayOffset: 2 },
  ]);
  const response = await post(await ask("bo", "other-person-text", "Could you tell Sam I am nearby?"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ decision: "block", delivered: false });
  const number = await post(await ask("bo", "other-person-number", "Please send Sam my number."));
  expect(await number.json()).toMatchObject({ decision: "block", delivered: false });
  expect(await pendingNumberSwaps()).toEqual([]);
}, 60_000);

const sharesQueued = async () => (await sql`select id from network.messages where app_id='friends'
  and direction='outbound' and body like '%asked me to send you%'`).length;
const pendingNumberSwaps = () => service.runtimeFor("friends")!.unitOfWork(net => net.exportState().relay?.swaps ?? []);
let swapMatchTemplate: NetworkState["opps"][number] | undefined;

async function resetSwapMatch(id: string) {
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    swapMatchTemplate ??= state.opps.find(opp => opp.id === "relay-op")!;
    // Keep at least one day between cases and start each one during New York daytime.
    const earliest = clock.now() + DAY;
    const daytime = Math.floor(earliest / DAY) * DAY + 16 * HOUR;
    clock.set(daytime < earliest ? daytime + DAY : daytime);
    const now = clock.now();
    state.opps = [{ ...swapMatchTemplate, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY }];
    if (state.relay) state.relay.swaps = [];
    net.importState(state);
  });
}

async function startNumberSwap(id: string, who: "ari" | "bo") {
  await resetSwapMatch(id);
  const recipient = who === "ari" ? "Bo" : "Ari";
  expect(await (await post(await ask(who, id + "-first", "send " + recipient + " my number"))).json())
    .toMatchObject({ decision: "hold", delivered: false });
}

test.each([
  "Give him my number if he asks.",
  "Send him my number. Scratch that. Send it. If he asks.",
  "Give Ari my number if Ari asks.",
  "Give him my number unless he objects.",
  "Give him my number if it's okay with him.",
  "Give him my number if you can, after he asks.",
  "Send him my number. If he asks.",
  "Send him my number, please — if he asks.",
  "Send him my number whenever he asks.",
  "Give him my number every time he asks.",
  "Send him my number each time he requests it.",
  "Send him my number anytime he asks for it.",
  "Send him my number. Let me think about it first",
  "Send him my number. Let me think it over first.",
  "Send him my number. Hmm idk.",
  "Send him my number. Lol nevermind he's weird.",
  "Give him my number, should he ask.",
  "Give Ari my number should Ari ask.",
  "Give him my number in the event that he asks.",
  "Give him my number, assuming he asks.",
  "Give him my number as soon as he asks.",
])("a trailing condition cannot arm or complete a signed number swap: %s", async text => {
  const id = "conditional-swap-" + randomUUID();
  await resetSwapMatch(id);
  const before = await sharesQueued();
  const conditional = await post(await ask("bo", id + "-conditional", text));
  expect(conditional.status).toBe(200);
  const requested = await conditional.json();
  const pending = (await pendingNumberSwaps()).filter(swap => swap.matchId === id).length;
  const counterpart = await post(await ask("ari", id + "-counterpart", "Send Bo my number."));
  expect(counterpart.status).toBe(200);
  expect({ requested, pending, counterpart: await counterpart.json(), newShares: await sharesQueued() - before })
    .toMatchObject({ requested: { decision: "none", delivered: false }, pending: 0,
      counterpart: { decision: "hold", delivered: false }, newShares: 0 });
}, 60_000);

test.each([
  ["Please send Sam my number.", "block"],
  ["Please send my number to Sam.", "block"],
  ["Yes, send it to Sam.", "block"],
  ["Yes, send it, to Sam.", "block"],
  ["Yes, send it - to Sam.", "block"],
  ["Yes, send it over to Sam.", "block"],
  ["Yes, send it? To Sam.", "none"],
  ["Yes, send it “to Sam”.", "none"],
  ["Please send him my number. Directly to Sam.", "none"],
  ["Please send Ari my number. To be clear, I'll be there at seven. To Sam.", "none"],
  ["Please send Ari my number. To be clear, tell them I'll be there at seven. To Sam.", "none"],
  ["Yes, send it to Herman.", "block"],
  ["Yes, send it to Ari9.", "none"],
  ["Yes, send it (to Sam).", "none"],
  ["Yes, send it. To Sam.", "none"],
  ["Yes, send it to Ari Smith.", "none"],
  ["Please send my number to her and Sam.", "none"],
  ["Please send her my number, to Sam.", "none"],
  ["Please send my number to Sam when you can.", "block"],
  ["Please send my number to Ari Smith.", "none"],
  ["Please send my number to Ari Smith when you can.", "none"],
  ["Please send my number to Ari if he asks.", "none"],
])("a named private request keeps the selected swap pending: %s", async (text, decision) => {
  const id = "named-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();
  const response = await post(await ask("bo", id + "-reply", text));
  expect(response.status).toBe(200);
  expect({
    response: await response.json(),
    newShares: await sharesQueued() - before,
    pending: (await pendingNumberSwaps()).find(swap => swap.matchId === id),
  }).toMatchObject({ response: { decision, delivered: false }, newShares: 0, pending: original });
}, 60_000);

test.each([
  "Please send my number to Ari, thanks.",
  "Please send my number to Ari when you can.",
  "Yes, send it to Ari.",
  "Yes, send it: to Ari, thanks.",
  "Yes, send it - to Ari.",
  "Yes, send it over to Ari.",
  "Please send Ari my number with thanks.",
  "Please send Ari my number. To be clear, I'll be there at seven.",
  "Please send Ari my number. With that settled, I'll be there at seven.",
  "Yes, send it to my match.",
])("a complete recipient can finish the selected swap: %s", async text => {
  const id = "named-number-match-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  expect(await (await post(await ask("bo", id + "-reply", text))).json()).toMatchObject({ decision: "pass", delivered: false });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test.each([
  "Send him my number. He can have it if he asks.",
  "Send him my number. Give it to him if he asks.",
  "Send him my number. Give it to him when dinner is ready.",
  "Send him my number. Send it to him after I finish work.",
  "Send him my number. He can have it once Ari approves.",
  "Send him my number. Only give it to him if he asks.",
  "Send him my number. Give it to him on Friday.",
  "Send him my number. Thanks. Give it to him once I confirm.",
  "Send him my number. She can have it when she asks.",
  "Send him my number. He can have it unless he says no.",
])("a condition in the next sentence cannot arm or complete a signed number swap: %s", async text => {
  const id = "conditional-next-sentence-" + randomUUID();
  await resetSwapMatch(id);
  const before = await sharesQueued();
  const conditional = await post(await ask("bo", id + "-conditional", text));
  expect(conditional.status).toBe(200);
  const requested = await conditional.json();
  const pending = (await pendingNumberSwaps()).filter(swap => swap.matchId === id).length;
  const counterpart = await post(await ask("ari", id + "-counterpart", "Send Bo my number."));
  expect(counterpart.status).toBe(200);
  expect({ requested, pending, counterpart: await counterpart.json(), newShares: await sharesQueued() - before })
    .toMatchObject({ requested: { decision: "none", delivered: false }, pending: 0,
      counterpart: { decision: "hold", delivered: false }, newShares: 0 });
}, 60_000);

test.each([
  "I would not give Ari my number",
  "I could not give Ari my number",
  "I did not give Ari my number",
  "I mustn't give Ari my number",
  "I'll not give Ari my number",
  "My number is off limits, send Ari my number",
  "I can't believe it, “send Ari my number”",
  "I would not send Ari my number. I can still make Saturday.",
  "Give Ari my phone charger",
  "Give Ari my email password",
  "He can have my number one spot in line",
  "He can have my number?",
  "She can have my phone number, please?",
])("the relay does not send a private item after %s", async (text) => {
  const id = "refused-share-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const action = await (await post(await ask("bo", id + "-refusal", text))).json();
  expect({ action, newShares: await sharesQueued() - before })
    .toMatchObject({ action: { decision: "none", delivered: false }, newShares: 0 });
}, 60_000);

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
  "I won't lie, send Ari my number",
  "I can't believe it, send Ari my number",
  "I can't find my phone, but send Ari my number",
  "I can't get my phone, but send Ari my number",
  "I would not miss it, send Ari my number",
  "I could not find parking, send Ari my number",
  "I did not miss your message, send Ari my number",
  "I mustn't be late, send Ari my number",
  "I'll not lie, send Ari my number",
  "Ari said “I would not send them my number.” Send Ari my number.",
  "Ari said 'I won't send them my number.' Send Ari my number.",
  "I would not send that calendar invite, but send Ari my number.",
])("the signed action preserves the same pending request after %s", async (text) => {
  const id = "affirmed-swap-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "bo");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();
  const affirmation = await ask("bo", id + "-go-ahead", text);
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(original);
  expect(await (await post(affirmation)).json()).toMatchObject({ decision: "hold", delivered: false });
  expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(original);
  expect(await (await post(await ask("ari", id + "-second", "send Bo my number"))).json())
    .toMatchObject({ decision: "pass", delivered: false });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test.each(["Ari said “Don't send my number.”", "Ari said ‘don't send it please’."])(
  "a quoted refusal keeps the pending number swap after %s", async (text) => {
    const id = "quoted-swap-" + randomUUID();
    const before = await sharesQueued();
    await startNumberSwap(id, "bo");
    const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
    expect(original).toBeDefined();
    const report = await ask("bo", id + "-quotation", text);
    expect(await (await post(report)).json()).toMatchObject({ decision: "none", senderNotice: "" });
    expect((await pendingNumberSwaps()).find(swap => swap.matchId === id)).toEqual(original);
    expect(await (await post(await ask("ari", id + "-second", "send Bo my number"))).json())
      .toMatchObject({ decision: "pass", delivered: false });
    expect(await sharesQueued()).toBe(before + 2);
  }, 60_000,
);
test("a swap question that cannot go to the other person now is not recorded, and the asker is told it did not go (SD-138)", async () => {
  const id = "quiet-swap-" + randomUUID();
  const swapQuestions = async () => (await sql`select id from network.messages where app_id='friends' and member_id=${bo} and body like '%would like to swap numbers%'`).length;
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    clock.advance(DAY - ((clock.now() - Date.UTC(2026, 0, 1, 7)) % DAY));
    const now = clock.now();
    state.opps = [{ ...swapMatchTemplate!, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY }];
    if (state.relay) state.relay.swaps = [];
    net.importState(state);
  });
  const before = await swapQuestions();
  expect(await (await post(await ask("ari", id + "-night", "send Bo my number"))).json())
    .toMatchObject({ decision: "block", senderNotice: "I can't swap numbers right now.", delivered: false });
  expect((await pendingNumberSwaps()).filter(swap => swap.matchId === id)).toEqual([]);
  expect(await swapQuestions()).toBe(before);
  clock.advance(9 * 60 * MINUTE);
  expect(await (await post(await ask("ari", id + "-day", "send Bo my number"))).json())
    .toMatchObject({ decision: "hold", senderNotice: "I'll share your number as soon as they say they want to swap numbers too.", delivered: false });
  expect((await pendingNumberSwaps()).filter(swap => swap.matchId === id)).toHaveLength(1);
  expect(await swapQuestions()).toBe(before + 1);
}, 60_000);
test("a swap asked again less than 10 minutes after the same question went to the other person does not wait, and one asked 10 minutes after it does", async () => {
  const id = "reask-swap-" + randomUUID();
  const swapQuestions = async () => (await sql`select id from network.messages where app_id='friends' and member_id=${bo} and body like '%would like to swap numbers%'`).length;
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    clock.advance(DAY - ((clock.now() - Date.UTC(2026, 0, 1, 7)) % DAY) + 9 * 60 * MINUTE);
    const now = clock.now();
    state.opps = [{ ...swapMatchTemplate!, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY }];
    state.members = state.members.map(member => member.id === bo ? { ...member, outbound: 0, unsol: {}, unsolStreak: 0, lastOutUnsol: false } : member);
    if (state.relay) state.relay.swaps = [];
    net.importState(state);
  });
  const before = await swapQuestions();
  expect(await (await post(await ask("ari", id + "-1", "send Bo my number"))).json()).toMatchObject({ decision: "hold" });
  const askedAt = clock.now();
  expect(await swapQuestions()).toBe(before + 1);
  expect(await (await post(await ask("ari", id + "-cancel", "actually don't send my number"))).json()).toMatchObject({ decision: "none" });
  clock.advance(askedAt + 9 * MINUTE - MINUTE - clock.now());
  expect(await (await post(await ask("ari", id + "-2", "send Bo my number"))).json())
    .toMatchObject({ decision: "block", senderNotice: "I can't swap numbers right now.", delivered: false });
  expect(clock.now() - askedAt).toBe(9 * MINUTE);
  expect((await pendingNumberSwaps()).filter(swap => swap.matchId === id)).toEqual([]);
  expect(await swapQuestions()).toBe(before + 1);
  expect(await (await post(await ask("ari", id + "-3", "send Bo my number"))).json()).toMatchObject({ decision: "hold" });
  expect(clock.now() - askedAt).toBe(10 * MINUTE);
  expect((await pendingNumberSwaps()).filter(swap => swap.matchId === id)).toHaveLength(1);
  expect(await swapQuestions()).toBe(before + 2);
  expect(await (await post(await ask("ari", id + "-end", "never mind, don't send my number"))).json()).toMatchObject({ decision: "none" });
}, 60_000);
test.each([
  "Tell Ana to send him my number",
  "Tell Ari to send my number to Sam9.",
  "Tell Ari to send my photo to Sam9.",
  "Ask Ana to text him my number",
  "Could you tell Ana to please give him my number?",
  "Let Ana share my number with him",
  "Ana says to send him my number",
  "Ana tells me to send him my number",
  "Ask Mary Jane to send him my number",
  "Tell them you can send him my number",
  "Tell Ana to show him this photo and send him my number",
  "I want Ana to, send him my number",
  "I would not want Ana to, send him my number",
])("a signed delegated request cannot finish a number swap: %s", async text => {
  const id = "delegated-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const original = (await pendingNumberSwaps()).find(swap => swap.matchId === id);
  expect(original).toBeDefined();

  const refused = await post(await ask("bo", id + "-delegated", text));
  expect(refused.status).toBe(200);
  expect({ decision: (await refused.json()).decision, shares: await sharesQueued() - before,
    pending: (await pendingNumberSwaps()).find(swap => swap.matchId === id) })
    .toEqual({ decision: "none", shares: 0, pending: original });

  const accepted = await post(await ask("bo", id + "-direct", "Please send Ari my number."));
  expect(await accepted.json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

test("a reported delegation beside a direct sentence can finish a signed number swap", async () => {
  const id = "reported-delegation-number-" + randomUUID();
  const before = await sharesQueued();
  await startNumberSwap(id, "ari");
  const text = "Tell them I asked Ana to send him my number. Please send Ari my number.";
  expect(await (await post(await ask("bo", id + "-direct", text))).json()).toMatchObject({ decision: "pass" });
  expect(await sharesQueued()).toBe(before + 2);
}, 60_000);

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
    where app_id='friends' and direction='outbound' and member_id=${ari} and ts>${after} and body like 'Bo says:%'`;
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
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    swapMatchTemplate ??= state.opps.find(opp => opp.id === "relay-op")!;
    const now = clock.now();
    state.opps.push({ ...swapMatchTemplate, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY,
      participants: [sender, recipient], status: [[sender, "yes"], [recipient, "yes"]], contacted: [sender, recipient] });
    net.importState(state);
  });

  async function action(messageId: string, ownText: string): Promise<RelaySendRequest> {
    expect(await open(senderPhone, messageId, ownText)).toBe(sender);
    return { channel: "blooio", messageId, app: "friends", memberId: sender, itemId: null, text: ownText };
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
    where app_id='friends' and direction='outbound' and member_id=${recipient} and opportunity_id=${id}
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

test.each([
  { text: "Don't send him my photo. Send him my number.", shares: true },
  { text: "I won't send my photo. Send him my number.", shares: true },
  { text: "Don't send my photo. Could you kindly send him my number?", shares: true },
  { text: "Scratch that. Send him my number.", shares: true },
  { text: "Send him my number. Ana says, scratch that.", shares: true },
  { text: "Send him my photo, Ana said. Please send him my number.", shares: true },
  { text: "Send them my number, she already asked.", shares: true },
  { text: "Send them my number if you can.", shares: true },
  { text: "Send him my number whenever you can, thanks.", shares: true },
  { text: "Send him my number every time you can, thanks.", shares: true },
  { text: "Give him my number if it's okay.", shares: true },
  { text: "Send him my number. If he asks where dinner is, the address is on the invite.", shares: true },
  { text: "Send him my number, and if he asks about parking, tell him it's free.", shares: true },
  { text: "Send him my number now. Whenever he replies, tell me.", shares: true },
  { text: "Send him my number now. Every time he replies, tell me.", shares: true },
  { text: "Send him my number now. Every time he reports a problem, tell me.", shares: true },
  { text: "Send him my number. Give it to him every single time Ari asks.", shares: false },
  { text: "Send him my number. Oh no, I'm late.", shares: true },
  { text: "Send him my number now. Lol nevermind dinner, let's make coffee.", shares: true },
  { text: "Send him my number whenever you can get approval.", shares: false },
  { text: "Send him my number. Whenever he asks, tell me before you send it.", shares: false },
  { text: "Send him my number. Every time he asks, tell me before you send it.", shares: false },
  { text: "Send him my number. Every time he asks, tell me.", shares: false },
  { text: "Send him my number. Every time he asks, he can have it.", shares: false },
  { text: "Send him my number. Every time he asks, he can have my photo.", shares: true },
  { text: "Send him my number. Every time he asks, he can have my photo and my number.", shares: false },
  { text: "Send him my number. Let me think it over first.", shares: false },
  { text: "Send him my number. Lemme think.", shares: false },
  { text: "Send him my number. Let me think for a sec.", shares: false },
  { text: "Send him my number. Let me think about it some more.", shares: false },
  { text: "Send him my number. Haha nevermind he's weird.", shares: false },
  { text: "Send him my number. Ok nevermind about the number.", shares: false },
  { text: "Send him my number. Ok nevermind about the photo.", shares: true },
  { text: "Send him my number. Ok nevermind about dinner.", shares: true },
  { text: "Send him my number. He can have it if he asks.", shares: false },
  { text: "Send him my number. Give it to him if he asks.", shares: false },
  { text: "Send him my number. Give it to him when dinner is ready.", shares: false },
  { text: "Send him my number. Give it to him after dinner.", shares: false },
  { text: "Send him my number. Send it to him after I finish work.", shares: false },
  { text: "Send him my number. He can have it once Ari approves.", shares: false },
  { text: "He has to consent first. Share my number with him.", shares: false },
  { text: "Wait until I confirm the number swap. Share my number with him.", shares: false },
  { text: "Wait for Ana to approve sharing my number with Ari. Share my number with Ari.", shares: false },
  { text: "Wait for Ana to approve sharing my number with Bo. Share my number with Ari.", shares: true },
  { text: "Ari has to approve my number first. Ari already approved my photo. Share my number with him.", shares: false },
  { text: "Ari has to approve my number first. Ari already approved my number. Share my number with him.", shares: true },
  { text: "Ari must approve this first. Ari already approved that. Share my number with him.", shares: false },
  { text: "Ari must approve sharing my number with him first. Ari already approved sharing my number with her. Share my number with him.", shares: false },
  { text: "Wait for Ana to agree to share my number with Ari. Share my number with Ari.", shares: false },
  { text: "Ana must approve sharing my number with Ari first. Ana already approved sharing my number with Ari. Share my number with Ari.", shares: true },
  { text: "Ana has to agree first. Share my number with him.", shares: false },
  { text: "Ana agrees first. Share my number with him.", shares: false },
  { text: "Ana needs to say yes first. Share my number with him.", shares: false },
  { text: "He has to ask first. Share my number with him.", shares: false },
  { text: "He asks first. Share my number with him.", shares: false },
  { text: "Wait for Ana to agree. Share my number with him.", shares: false },
  { text: "Only after Ana agrees. Share my number with him.", shares: false },
  { text: "Ana has to agree first; share my number with him.", shares: false },
  { text: "Unless he asks first. Share my number with him.", shares: false },
  { text: "Ana agrees. Share my number with him.", shares: true },
  { text: "He asked already. Share my number with him.", shares: true },
  { text: "No need to wait for Ana to agree. Please send Ari my number.", shares: true },
  { text: "I heard Ana has to ask first about the venue. Please send Ari my number.", shares: true },
  { text: "He has to ask the venue about opening hours. Please send Ari my number.", shares: true },
  { text: "Ari said “Wait for Ana to agree.” Please send Ari my number.", shares: true },
  { text: "He has to ask for my photo first. Share my number with him.", shares: false },
  { text: "Wait for Ari to agree. Ari has already agreed. Share my number with him.", shares: true },
  { text: "Wait for Ari to agree. Bo has already agreed. Share my number with him.", shares: false },
  { text: "Wait for Ari to approve. Ari has already agreed. Share my number with him.", shares: false },
  { text: "Wait for him to agree. He has already agreed. Share my number with him.", shares: false },
  { text: "Wait until Ari asks again. Ari asked. Share my number with him.", shares: false },
  { text: "Wait until Ari asks again. Ari asked again. Share my number with him.", shares: true },
  { text: "Only if he requests my number explicitly. Send him my number.", shares: false },
  { text: "Wait until he asks why, tell him we can talk Friday. Send him my number.", shares: true },
  { text: "Send him my number. It is for him when he asks.", shares: false },
  { text: "Send him my number. It is for work on Friday.", shares: true },
  { text: "Wait for Ari to agree, please. Share my number with him.", shares: false },
  { text: "Ana has to agree first, but I can send you the schedule. Share my number with him.", shares: false },
  { text: "Wait for Ana to agree, but Ari said “I am at work.” Share my number with him.", shares: false },
  { text: "Wait for Ari to agree. Ari has already agreed!? Share my number with him.", shares: false },
  { text: "Wait for Ari to agree. Ari has already agreed. ? Share my number with him.", shares: false },
  { text: "He has to ask me first. Share my number with him.", shares: false },
  { text: "Ana must approve it first. Share my number with him.", shares: false },
  { text: "Wait for Ana to agree to it. Share my number with him.", shares: false },
  { text: "Send him my number. Give it to him, and tell me if he asks.", shares: true },
  { text: "Send him my number. Give it to him, and tell me when dinner is ready.", shares: true },
  { text: "Send him my number. Dinner will be ready after I finish work.", shares: true },
  { text: "Send him my number. Let me know if he asks.", shares: true },
  { text: "Send him my number. He asked if he can have it.", shares: true },
  { text: "Send him my number. Don't send my photo. Or my number.", shares: false },
  { text: "Don't send my photo. My number neither. Send him my number.", shares: false },
  { text: "Send him my number. Don't send my photo. Same goes for my cell.", shares: false },
  { text: "Send him my number. Scratch that.", shares: false },
  { text: "Send him my number. Scratch that, I'll tell him myself.", shares: false },
  { text: "Send him my number. Hold on, let me ask him first.", shares: false },
  { text: "Send him my number. Hold on, send it.", shares: true },
  { text: "Send him my number. Hold on, SEND IT!", shares: true },
  { text: "Send him my number. Hold on, send it, no rush.", shares: true },
  { text: "Send him my number. Hold on, please send him my number now.", shares: true },
  { text: "Send him my number. No worries.", shares: true },
  { text: "Send him my number. No rush at all.", shares: true },
  { text: "Send him my number. Hold on, I'll send it myself.", shares: false },
  { text: "Send him my number. Hold on, Ana said send it.", shares: false },
  { text: "Send him my number. Hold on, \"send it\".", shares: false },
  { text: "Send him my number. Hold on, maybe send it.", shares: false },
  { text: "Send him my number. Hold on, send it if he asks.", shares: false },
  { text: "Send him my number. Hold on, send it 'to me instead'.", shares: false },
  { text: "Send him my number. Hold on, send him my photo.", shares: false, photoRefused: true },
  { text: "Send him my number. Hold on, send her my number.", shares: false },
  { text: "Send him my number. Scratch that. Send it.", shares: true },
  { text: "Send him my number. Scratch that. Send it. I'm running late.", shares: true },
  { text: "Send him my number. Scratch that. Send it. I'm at work.", shares: true },
  { text: "Send him my number. Scratch that. Send it. Ok nevermind about the photo.", shares: true },
  { text: "Send him my number. Scratch that. Send it. Don't send my photo.", shares: true },
  { text: "Send him my number. Scratch that. Send it, please.", shares: true },
  { text: "Send him my number. Hold on. Send it.", shares: true },
  { text: "Send him my number. Scratch that. Send him my number now.", shares: true },
  { text: "Send him my number. Scratch that. Send him my number now. Tell him I'm running late.", shares: true },
  { text: "Send him my number. Wait. Actually, send it.", shares: true },
  { text: "Send him my number. Scratch that. Please send it.", shares: true },
  { text: "Send him my number. No. Send it.", shares: true },
  { text: "Send him my number. Scratch that. Hold on, send it.", shares: true },
  { text: "Send him my number. Scratch that. Send it. Scratch that.", shares: false },
  { text: "Send him my number. Scratch that. Send it. The photo.", shares: false },
  { text: "Send him my number. Scratch that. Send it. To me instead.", shares: false },
  { text: "Send him my number. Scratch that. Ok nevermind about the photo. Send it.", shares: false },
  { text: "Send him my number. Scratch that. Send it. Ok nevermind about my number.", shares: false },
  { text: "Send him my number. Scratch that. Send it. Ok nevermind about the photo. Or my number.", shares: false },
  { text: "Send him my number. Scratch that. Send it. Don't send my photo. Or my number.", shares: false },
  { text: "Send him my number. Scratch that. Send it. I will delay.", shares: false },
  { text: "Send him my number. Scratch that. Send it. I will get back to you.", shares: false },
  { text: "Send him my number. Scratch that. Send it. I will do the transfer myself.", shares: false },
  { text: "Send him my number. Scratch that. Send it if he asks.", shares: false },
  { text: "Send him my number. Scratch that. Send it?", shares: false },
  { text: "Send him my number. Scratch that. Send it \"to me instead\".", shares: false },
  { text: "Send him my number. Scratch that. Send it. Whenever he asks.", shares: false },
  { text: "Send him my number. Scratch that. I have a photo for him. Send it.", shares: false },
  { text: "Send him my number. Scratch that. Send it. Maybe later.", shares: false },
  { text: "Send him my number. Scratch that. Send it. Let me think it over first.", shares: false },
  { text: "Send him my number. Scratch that. Send him my photo.", shares: false },
  { text: "Send him my number. Never mind. Send it.", shares: false },
  { text: "Send him my number. Haha nevermind. Send him my number now.", shares: false },
  { text: "Send him my number. Wait.", shares: false },
  { text: "Send him my number. Let me think.", shares: false },
  { text: "Send him my number. Keep it private.", shares: false },
  { text: "Send him my number. ??", shares: false },
  { text: "Send him my number. Don't send my photo. ❌", shares: false },
  { text: "Send him my number. ❌", shares: false },
  { text: "Send him my number. Don't send my photo. 🚫📞", shares: false },
  { text: "Send him my number. Don't send my photo. Instead, send her my email.", shares: false },
  { text: "Send him my number, Ana said.", shares: false },
  { text: "Don't send him my photo. I'm not sure what time it is. Send him my number.", shares: true },
  { text: "Don't send him my photo. I'm not sure whether to send it. Send him my number.", shares: false },
  { text: "Don't send my photo. I'm not sure about sending it while Dad is here. Send him my number.", shares: false },
  { text: "Don't send my photo. I have second thoughts. Send him my number.", shares: false },
  { text: "Don't send my photo. I'm not comfortable sharing my number. Send him my number.", shares: false },
  { text: "Don't send my photo. I'm not comfortable. Send him my number.", shares: false },
  { text: "Don't send my photo. I'm not sure about sending him this calendar invite. Send him my number.", shares: true },
  { text: "Don't send him my number. Send him my number.", shares: false },
  { text: "Don't send it while the photo is blurry. Send him my number.", shares: false },
  { text: "Don't send him my photo, or the number. Send him my number.", shares: false },
  { text: "Don't send anything except my photo. Send him my number.", shares: false },
  { text: "Don't send the phone number on my photo. Send him my number.", shares: false },
  { text: "Ana said, don't send it while the photo is blurry. Send him my number.", shares: false },
  { text: "Don't send him my photo or the number. Send him my number.", shares: false },
  { text: "Don't send it. Send him my number.", shares: false },
  { text: "I won't. Send him my number.", shares: false },
  { text: "Don't send him my photo. Send him my number tomorrow.", shares: false },
  { text: "Don't send him my photo. If you want to, send him my number.", shares: false },
  { text: "Don't send him my photo. Envíale mi número.", shares: false },
])("a signed number request respects the intended item: $text", async ({ text, shares, photoRefused }) => {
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

let ageEstimatePair = 0;
test.each([
  { label: "first-person near adult birthday on TURN", body: "I'm turning 18 next month", minor: true, incomingAge: 17 },
  { label: "first-person mid-teen birthday on TURN", body: "I'm turning 16 next month", minor: true, incomingAge: 15 },
  { label: "first-person school year on TURN", body: "I'm in seventh grade", minor: true, incomingAge: 13 },
  { label: "adult teacher role", body: "I'm in 12th grade, as a teacher.", minor: false },
  { label: "decimal measurement", body: "I'm turning 16.5 degrees", minor: false },
  { label: "grouped measurement", body: "I'm almost 15,000 feet away", minor: false },
  { label: "measurement beside genuine youth estimate", body: "I'm turning 16.5 degrees, but I'm almost 18.", minor: true, incomingAge: 17 },
  { label: "grade followed by teacher attribution", body: "I'm in seventh grade, as a teacher told me.", minor: true, incomingAge: 13 },
  { label: "near birthday tomorrow on TURN", body: "I turn 18 tomorrow", minor: true, incomingAge: 17 },
  { label: "near birthday tomorrow will-be on TURN", body: "I'll be 18 tomorrow", minor: true, incomingAge: 17 },
  { label: "near birthday tonight will-be on TURN", body: "I'll be 18 tonight", minor: true, incomingAge: 17 },
  { label: "short birthday tomorrow", body: "18 tomorrow", minor: true },
  { label: "short birthday tonight", body: "18 tonight", minor: true },
  { label: "quoted birthday tomorrow", body: 'She said "I turn 18 tomorrow".', minor: false },
  { label: "hypothetical birthday tomorrow", body: "What if I turn 18 tomorrow?", minor: false },
  { label: "short birthday today", body: "turning 18 today", minor: true },
  { label: "short birthday this month", body: "turning 18 this month", minor: true },
  { label: "measurement in miles", body: "I'm almost 150 miles away.", minor: false },
  { label: "turn in degrees", body: "I'm turning 165 degrees clockwise.", minor: false },
  { label: "quoted birthday", body: 'She said "I\'m turning 16 next month".', minor: false },
  { label: "unfinished reported birthday", body: "She said “I'm turning 16 next month", minor: false },
  { label: "indirect grade", body: "My cousin said I am in seventh grade.", minor: false },
  { label: "quoted grade", body: "She said ‘I'm in seventh grade’.", minor: false },
  { label: "adult school role", body: "I'm in 12th grade as a teacher.", minor: false },
  { label: "distant birthday", body: "I'm turning 16 in two years.", minor: false },
  { label: "hypothetical birthday", body: "What if I'm turning 16 next month?", minor: false },
  { label: "short almost age", body: "almost 16", minor: true },
  { label: "short turning age", body: "turning 16 next month", minor: true },
  { label: "short birthday", body: "16 next month", minor: true },
  { label: "own birthday quotation", body: "I said “I'm turning 16 next month”", minor: true },
  { label: "own grade quotation", body: "I said ‘I'm in seventh grade’", minor: true },
  { label: "own grade quotation with teacher attribution", body: "I said ‘I'm in seventh grade, as a teacher told me.’", minor: true },
  { label: "own grade quotation with qualified teacher role", body: "I said ‘I'm in 12th grade, as a teacher at the school.’", minor: false },
  { label: "another speaker quotes a grade with teacher attribution", body: "She said ‘I'm in seventh grade, as a teacher told me.’", minor: false },
  { label: "unfinished casual birthday", body: "“I'm turning 16 next month", minor: true },
  { label: "short under-13 birthday today", body: "turning 12 today", minor: true },
  { label: "elementary grade on relay", body: "I'm in 5th grade", minor: true },
  { label: "spelled grader on relay", body: "I'm a tenth grader", minor: true },
  { label: "middle school student on relay", body: "I'm a middle school student", minor: true },
  { label: "clock time control", body: "almost 12", minor: false },
  { label: "quoted spelled grader", body: 'She said "I\'m a tenth grader".', minor: false },
  { label: "adult elementary teacher", body: "I'm in 5th grade as a teacher.", minor: false },
])("signed TURN and relay classify age at their own boundary: $label", async ({ label, body, minor, incomingAge }) => {
  if (new Date(clock.now()).getUTCHours() < 14) {
    clock.set(Math.floor(clock.now() / DAY) * DAY + 14 * HOUR);
  }
  const id = "relay-age-estimate-" + randomUUID();
  const pair = ++ageEstimatePair;
  const senderPhone = "+1917555" + (2000 + 2 * pair);
  const recipientPhone = "+1917555" + (2001 + 2 * pair);
  await enrollRelayMember(senderPhone, "Ari, 29", id + "-ari");
  await enrollRelayMember(recipientPhone, "Bo, 29", id + "-bo");
  const sender = await open(senderPhone, id + "-ari-open"), recipient = await open(recipientPhone, id + "-bo-open");
  await service.runtimeFor("friends")!.unitOfWork(net => {
    const state = net.exportState();
    swapMatchTemplate ??= state.opps.find(opp => opp.id === "relay-op")!;
    const now = clock.now();
    state.opps.push({ ...swapMatchTemplate!, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY,
      participants: [sender, recipient], status: [[sender, "yes"], [recipient, "yes"]], contacted: [sender, recipient] });
    net.importState(state);
  });
  const before = (await service.accounts.personFor(senderPhone))?.lowestAge;
  expect(before).toBe(29);

  const text = "tell Bo " + body, messageId = id + "-text";
  if (incomingAge !== undefined) {
    clock.advance(MINUTE);
    const response = await signed(TURN_PATH, messageId, JSON.stringify(turn(senderPhone, messageId, text)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "handled" });
    expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(incomingAge);
    expect(await service.runtimeFor("friends")!.unitOfWork(net =>
      net.exportState().opps.find(opp => opp.id === id)?.stage)).toBe("closed");
    expect((await post({ channel: "blooio", messageId, app: "friends", memberId: sender, itemId: null, text })).status).toBe(403);
    clock.advance(MINUTE);
    const followupId = id + "-minor-followup";
    const followup = await signed(TURN_PATH, followupId, JSON.stringify(turn(senderPhone, followupId, "tell Bo the coffee shop is open.")));
    expect(await followup.json()).toMatchObject({ outcome: "handled" });
    expect(await sql`select id from network.messages
      where app_id='friends' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`).toHaveLength(0);
    return;
  }
  expect(await open(senderPhone, messageId, text)).toBe(sender);
  expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(before);
  const response = await post({ channel: "blooio", messageId, app: "friends", memberId: sender, itemId: null, text });
  expect(response.status).toBe(200);
  const decision = minor ? "block" : "pass";
  expect(await response.json()).toMatchObject({ decision, delivered: false });
  const records = await sql`select decision, age_signal from network.relay_records
    where app_id='friends' and opportunity_id=${id} and from_member=${sender}`;
  expect([...records]).toEqual([{ decision, age_signal: minor }]);
  const sent = await sql`select body from network.messages
    where app_id='friends' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`;
  expect(sent).toHaveLength(minor ? 0 : 1);
  expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(before);
  const after = await service.runtimeFor("friends")!.unitOfWork(net => net.exportState());
  expect(after.opps.find(opp => opp.id === id)?.stage).toBe(minor ? "closed" : "scheduled");
  expect(!!after.members.find(member => member.id === sender)?.minorSignal).toBe(minor);
  if (label === "short turning age") {
    const messageId = id + "-followup", text = "tell Bo the coffee shop is open.";
    clock.advance(MINUTE);
    const turned = await signed(TURN_PATH, messageId, JSON.stringify(turn(senderPhone, messageId, text)));
    expect(await turned.json()).toMatchObject({ outcome: "handled", memberId: sender });
    expect((await post({ channel: "blooio", messageId, app: "friends", memberId: sender, itemId: null, text })).status).toBe(403);
    expect(await sql`select id from network.messages
      where app_id='friends' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`).toHaveLength(0);
  }
}, 60_000);
test("a relayed text that says the sender is under 18 is blocked and starts the minors policy: the minor signal on the person, a safety case, and the match closed (audit ST-D2)",async()=>{
  await service.runtimeFor("friends")!.unitOfWork(net=>{
    const st=net.exportState();
    if(st.opps.some(o=>o.id==="relay-op"))return;
    const now=clock.now();
    st.opps=[{...swapMatchTemplate!,id:"relay-op",createdAt:now,meetingAt:now+DAY,deadline:now+DAY}];
    if(st.relay)st.relay.swaps=[];
    net.importState(st);
  });
  const relayed=async()=>(await sql`select id from network.messages where app_id='friends' and id like 'relay:%'`).length,before=await relayed();
  const state=async()=>{const [{state:s}]=await sql`select state from network.network_state where id='friends:nyc'`;return typeof s==="string"?JSON.parse(s):s;};
  const req=await ask("ari","relay-minor","tell Bo I have homeroom on weekday mornings so only weekends work for me");
  const prior=(await state()).members.find((m:any)=>m.id===ari);
  expect([!!prior.minor,!!prior.minorSignal]).toEqual([false,false]);
  expect((await state()).opps.find((o:any)=>o.id==="relay-op").stage).not.toBe("closed");
  const r=await post(req);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({decision:"block",delivered:false,replayed:false});
  expect(await relayed()).toBe(before);
  expect((await sql`select age_signal,decision from network.relay_records where app_id='friends' and from_member=${ari} order by at desc limit 1`)[0]).toMatchObject({age_signal:true,decision:"block"});
  const st=await state();
  expect(st.members.find((m:any)=>m.id===ari)).toMatchObject({minor:true,minorSignal:true});
  const kinds=(id:string)=>st.cases.filter((c:any)=>c.memberId===id).flatMap((c:any)=>c.events.map((e:any)=>e.kind));
  expect(kinds(ari)).toEqual(expect.arrayContaining(["relay_age_signal","minor_after_contact"]));
  expect(kinds(ari)).not.toContain("age_review");
  expect(kinds(bo)).toContain("contact_with_minor");
  expect(st.opps.find((o:any)=>o.id==="relay-op").stage).toBe("closed");
  expect(JSON.stringify(st.cases)).not.toContain("homeroom");
  const [{person_id:person}]=await sql`select person_id::text from network.members where app_id='friends' and id=${ari}`;
  expect(person).toBeTruthy();
  expect((await sql`select person_id::text from platform.person_minor_signals where person_id=${person}::uuid`).map((x:any)=>x.person_id)).toEqual([person]);
},60_000);
