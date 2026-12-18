import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import { publicAppId, SimClock, MINUTE, DAY, HOUR } from "@thenetwork/core";
import {cloneTestDb,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {svcSign} from "../../core/src/svc/svc-auth.ts";
import {TURN_PATH,type TurnRequest} from "../../core/src/svc/contract.ts";
import {DryRunAdapter} from "../service/channel.ts";
import {NetworkService} from "../service/service.ts";
import {simulatedRelayClassifier} from "../../engine/src/relay.ts";

const db=`network_late_reply_${randomUUID().replaceAll("-","")}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret="late-reply-test-secret-0123456789abcdef",clock=new SimClock(Date.UTC(2026,9,9,16));
const phones={ari:"+12125550191",bo:"+12125550192",cy:"+12125550193"};
let sql:SQL,service:NetworkService,server:HttpServer,ari:string,bo:string,cy:string;
const signed=async(path:string,id:string,raw:string)=>fetch(new URL(path,server.url),{method:"POST",body:raw,
  headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id,body:raw,nowS:Math.floor(clock.now()/1000)})}});
const turn=(from:string,messageId:string,text:string):TurnRequest=>({messageId,channel:"blooio",from,to:null,text,transport:"imessage",receivedAt:clock.now(),app:publicAppId("friendship")});
const send=async(from:string,messageId:string,text:string)=>{
  clock.advance(MINUTE);
  const r=await signed(TURN_PATH,messageId,JSON.stringify(turn(from,messageId,text)));expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const open=async(from:string,messageId:string,text="Tell me something about the weather")=>{
  const body=await send(from,messageId,text);expect(body.outcome).toBe("open");return body;
};
const items=async(memberId:string)=>{
  const ctx=await service.runtimeFor("friendship")!.sharedContext(memberId);
  return ctx?.activeItems ?? null;
};
const seedOpp=async(opp:any,awaiting?:Record<string,any>)=>service.runtimeFor("friendship")!.unitOfWork(net=>{
  const st=net.exportState() as any;
  st.opps.push(opp);
  if(awaiting) for(const [id,aw] of Object.entries(awaiting)) st.members.find((m:any)=>m.id===id).awaiting=aw;
  net.importState(st);
});
const oppState=async(id:string)=>service.runtimeFor("friendship")!.readState(n=>{
  const st=n.exportState() as any;const o=st.opps.find((x:any)=>x.id===id);
  return {stage:o?.stage,status:Object.fromEntries(o?.status??[]),liveAri:n.relayLiveMatches(ari as any).map(x=>x.match.id),liveBo:n.relayLiveMatches(bo as any).map(x=>x.match.id)};
});
const baseOpp=(id:string,over:any)=>({id,origin:"engine",kind:"intro",category:"hobby",objective:"a hike",detail:"",participants:[ari,bo],alternates:[],primed:[],
  explanations:{},deadline:clock.now()+DAY,createdAt:clock.now(),score:0.5,
  components:{fit:0,mutualBenefit:0,warmPath:0,novelty:0,timingFit:0,activationCost:0,interruptionCost:0,load:0,repetition:0,socialRisk:0,confidence:0},
  generator:"fixture",exploration:false,sameDay:false,contacted:[ari,bo],reminded:[],tags:[],replacements:0,feedbackFrom:[],...over});
const pendingFor=(list:any,id:string)=>(list??[]).filter((x:any)=>x.id===id&&x.kind==="probe");

beforeAll(async()=>{
  await cloneTestDb(db);sql=new SQL({url,max:4});
  service=new NetworkService({url,clock,photoStorage:null,instance:"late-reply-integration",tokens:"safety:saf-tok,reviewer:rev-tok",
    env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},relayClassifier:simulatedRelayClassifier,
    networks:[{id:"friendship:nyc",matchingEnabled:false}],network:{seed:1},adapter:()=>new DryRunAdapter(()=>{})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
  for(const [who,name] of [["ari","Ari, 29"],["bo","Bo, 31"],["cy","Cy, 33"]] as const)
    for(const [i,text] of ["friends.help",name,"I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries())
      await send(phones[who],`${who}-setup-${i}`,text);
  ari=(await open(phones.ari,"ari-open")).memberId;bo=(await open(phones.bo,"bo-open")).memberId;cy=(await open(phones.cy,"cy-open")).memberId;
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("a late yes after the reply window records no connection for either member",async()=>{
  const sentAt=clock.now()-49*HOUR;
  await seedOpp(baseOpp("late-yes-op",{stage:"probing",status:[[ari,"probing"],[bo,"available"]],
    createdAt:sentAt,deadline:sentAt+48*HOUR,turnAt:{[ari]:sentAt},sentAt:{[ari]:sentAt}}),
    {[ari]:{kind:"probe",oppId:"late-yes-op",at:sentAt}});
  await send(phones.ari,"late-yes","yes");
  const after=await oppState("late-yes-op");
  expect(after.stage).toBe("closed");
  expect(after.liveAri).toEqual([]);expect(after.liveBo).toEqual([]);
  expect(pendingFor(await items(ari),"late-yes-op")).toEqual([]);
  expect(pendingFor(await items(bo),"late-yes-op")).toEqual([]);
},60_000);

test("a late no after the reply window records no connection for either member",async()=>{
  const sentAt=clock.now()-49*HOUR;
  await seedOpp(baseOpp("late-no-op",{stage:"probing",status:[[ari,"probing"],[bo,"available"]],
    createdAt:sentAt,deadline:sentAt+48*HOUR,turnAt:{[ari]:sentAt},sentAt:{[ari]:sentAt}}),
    {[ari]:{kind:"probe",oppId:"late-no-op",at:sentAt}});
  await send(phones.ari,"late-no","no thanks");
  const after=await oppState("late-no-op");
  expect(after.stage).toBe("closed");
  expect(after.liveAri).toEqual([]);expect(after.liveBo).toEqual([]);
  expect(pendingFor(await items(ari),"late-no-op")).toEqual([]);
  expect(pendingFor(await items(bo),"late-no-op")).toEqual([]);
},60_000);

test("a counterpart asked again after a replacement is not shown as waiting for a reply before the new probe is sent",async()=>{
  await seedOpp(baseOpp("reprobe-op",{participants:[bo,cy],stage:"probing",status:[[bo,"probing"],[cy,"queued"]],
    contacted:[bo],turnAt:{[bo]:clock.now()},sentAt:{},probeDelivery:{},probeAbout:{[bo]:1,[cy]:1},roster:1,replacements:1}));
  expect(pendingFor(await items(bo),"reprobe-op")).toEqual([]);
  expect(pendingFor(await items(cy),"reprobe-op")).toEqual([]);
},60_000);

test("a counterpart whose new probe was sent is shown as waiting for a reply",async()=>{
  const sentAt=clock.now()-HOUR;
  await seedOpp(baseOpp("reprobe-sent-op",{participants:[bo,cy],stage:"probing",status:[[bo,"probing"],[cy,"queued"]],
    contacted:[bo],turnAt:{[bo]:sentAt},sentAt:{[bo]:sentAt},probeDelivery:{[bo]:"msg-1"},probeAbout:{[bo]:1,[cy]:1},roster:1,replacements:1}),
    {[bo]:{kind:"probe",oppId:"reprobe-sent-op",at:sentAt}});
  expect(pendingFor(await items(bo),"reprobe-sent-op")).toEqual([{id:"reprobe-sent-op",kind:"probe",summary:"Pending introduction waiting for your reply"}]);
},60_000);

test("a late answer to an expired time question leaves no waiting-for-reply display",async()=>{
  const sentAt=clock.now()-25*HOUR;
  await seedOpp(baseOpp("timeq-op",{stage:"probing",status:[[ari,"probing"],[bo,"available"]],
    createdAt:sentAt,deadline:sentAt+24*HOUR,turnAt:{[ari]:sentAt},sentAt:{[ari]:sentAt},timeRetry:[ari],
    offered:{[ari]:[{key:"a",start:clock.now()+2*DAY,end:clock.now()+2*DAY+2*HOUR,label:"Saturday"}]}}),
    {[ari]:{kind:"probe",oppId:"timeq-op",at:sentAt}});
  await send(phones.ari,"timeq-late-yes","yes");
  const after=await oppState("timeq-op");
  expect(after.status[ari]).not.toBe("probing");
  expect(pendingFor(await items(ari),"timeq-op")).toEqual([]);
  expect(pendingFor(await items(bo),"timeq-op")).toEqual([]);
},60_000);
