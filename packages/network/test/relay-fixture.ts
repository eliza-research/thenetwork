import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import { publicAppId, SimClock, MINUTE, DAY, HOUR } from "@thenetwork/core";
import {cloneTestDb,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {svcSign} from "../../core/src/svc/svc-auth.ts";
import {TURN_PATH,RELAY_PATH,type RelaySendRequest,type TurnRequest} from "../../core/src/svc/contract.ts";
import {DryRunAdapter} from "../service/channel.ts";
import {NetworkService} from "../service/service.ts";
import {simulatedRelayClassifier} from "../../engine/src/relay.ts";
import type {NetworkState} from "../src/network.ts";

const db=`network_relay_${randomUUID().replaceAll("-","")}`;
const secret="synthetic-relay-fixture-secret-20261009";
export const clock=new SimClock(Date.UTC(2026,9,9,16));
export const phones={ari:"+12125550181",bo:"+12125550182"};
export const logs:string[]=[];
let url:string;
export let sql:SQL,service:NetworkService,server:HttpServer,ari:string,bo:string,swapMatchTemplate:Readonly<NetworkState["opps"][number]>;
export const start=async()=>{
  service=new NetworkService({url,clock,photoStorage:null,instance:"relay-integration",tokens:"safety:saf-tok,reviewer:rev-tok",
    env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},relayClassifier:simulatedRelayClassifier,
    networks:[{id:"friendship:nyc",matchingEnabled:false}],network:{seed:1},log:line=>{logs.push(line);},adapter:()=>new DryRunAdapter(()=>{})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
};
export const signed=async(path:string,id:string,raw:string)=>fetch(new URL(path,server.url),{method:"POST",body:raw,
  headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id,body:raw,nowS:Math.floor(clock.now()/1000)})}});
export const turn=(from:string,messageId:string,text:string):TurnRequest=>({messageId,channel:"blooio",from,to:null,text,transport:"imessage",receivedAt:clock.now(),app:publicAppId("friendship")});
export const open=async(from:string,messageId:string,text="Tell me something about the weather")=>{
  clock.advance(MINUTE);
  const r=await signed(TURN_PATH,messageId,JSON.stringify(turn(from,messageId,text)));expect(r.status).toBe(200);
  const body=await r.json() as any;expect(body.outcome).toBe("open");return body.memberId as string;
};
/** One open turn whose own message is the relay request, and Cloud's RelaySendRequest for it. */
export const ask=async(who:"ari"|"bo",messageId:string,text:string):Promise<RelaySendRequest>=>{
  const memberId=await open(phones[who],messageId,text);return {channel:"blooio",messageId,app:publicAppId("friendship"),memberId,itemId:null,text};
};
export const post=async(body:RelaySendRequest)=>signed(RELAY_PATH,`${body.messageId}:relay`,JSON.stringify(body));
export const staff=(path:string,token:string,method="GET",b?:object)=>service.fetch(new Request(`http://127.0.0.1${path}`,{method,headers:{authorization:`Bearer ${token}`,...(b?{"content-type":"application/json"}:{})},...(b?{body:JSON.stringify(b)}:{})}));

export async function enrollRelayMember(phone: string, nameAndAge: string, prefix: string) {
  for (const [index, text] of ["friends.help", nameAndAge, "I enjoy hiking and cooking",
    "Saturday afternoons work for me", "Small groups are good"].entries()) {
    clock.advance(MINUTE);
    const id = prefix + "-" + index;
    expect((await signed(TURN_PATH, id, JSON.stringify(turn(phone, id, text)))).status).toBe(200);
  }
}

export const sharesQueued = async () => (await sql`select id from network.messages where app_id='friendship'
  and direction='outbound' and body like '%asked me to send you%'`).length;
export const pendingNumberSwaps = () => service.runtimeFor("friendship")!.unitOfWork(net => net.exportState().relay?.swaps ?? []);

export async function resetSwapMatch(id: string) {
  await service.runtimeFor("friendship")!.unitOfWork(net => {
    const state = net.exportState();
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

export async function startNumberSwap(id: string, who: "ari" | "bo") {
  await resetSwapMatch(id);
  const recipient = who === "ari" ? "Bo" : "Ari";
  expect(await (await post(await ask(who, id + "-first", "send " + recipient + " my number"))).json())
    .toMatchObject({ decision: "hold", delivered: false });
}

export const intendedItemRows = [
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
];

export function useRelayFixture() {
  beforeAll(async()=>{
    url=await cloneTestDb(db);sql=new SQL({url,max:4});await start();
    for (const [who, name] of [["ari", "Ari, 29"], ["bo", "Bo, 31"]] as const)
      await enrollRelayMember(phones[who], name, who + "-setup");
    ari=await open(phones.ari,"ari-open");bo=await open(phones.bo,"bo-open");
    // A plan both said yes to (the matching path itself is covered elsewhere): the relay opens on it.
    const now=clock.now();
    await service.runtimeFor("friendship")!.unitOfWork(net=>{
      const st=net.exportState();
      st.opps.push({id:"relay-op",origin:"engine",kind:"intro",category:"hobby",objective:"a hike",detail:"",participants:[ari,bo],alternates:[],primed:[],
        status:[[ari,"yes"],[bo,"yes"]],explanations:{},stage:"scheduled",deadline:now+DAY,createdAt:now,score:0.5,
        components:{fit:0,mutualBenefit:0,warmPath:0,novelty:0,timingFit:0,activationCost:0,interruptionCost:0,load:0,repetition:0,socialRisk:0,confidence:0},
        generator:"fixture",exploration:false,sameDay:false,contacted:[ari,bo],reminded:[],tags:[],replacements:0,feedbackFrom:[],meetingAt:now+DAY} as any);
      net.importState(st);
    });
    swapMatchTemplate=Object.freeze(await service.runtimeFor("friendship")!.unitOfWork(net=>net.exportState().opps.find(opp=>opp.id==="relay-op")!));
  },120_000);
  afterAll(async()=>{await server?.stop(true);await service?.close();await sql?.close();const admin=new SQL({url:`postgres://${encodeURIComponent(process.env.USER?.trim()||"postgres")}@localhost:${DEV_PG_PORT}/postgres`,max:1});await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});
}
