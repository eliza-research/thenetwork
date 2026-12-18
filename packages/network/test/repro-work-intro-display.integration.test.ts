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

const db=`network_workintro_${randomUUID().replaceAll("-","")}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret="work-intro-secret-0123456789abcdef",clock=new SimClock(Date.UTC(2026,9,9,16));
const phones={ari:"+12125550191",bo:"+12125550192",bo2:"+12125550193"};
let sql:SQL,service:NetworkService,server:HttpServer,ari:string,bo:string,bo2:string;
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
const seedOpp=async(opp:any)=>service.runtimeFor("friendship")!.unitOfWork(net=>{
  const st=net.exportState() as any;
  st.opps.push(opp);
  net.importState(st);
});
const baseOpp=(id:string,participants:string[],over:any)=>({id,origin:"engine",kind:"intro",category:"hobby",objective:"a hike",detail:"",participants,alternates:[],primed:[],
  explanations:{},deadline:clock.now()+DAY,createdAt:clock.now()-2*DAY,score:0.5,
  components:{fit:0,mutualBenefit:0,warmPath:0,novelty:0,timingFit:0,activationCost:0,interruptionCost:0,load:0,repetition:0,socialRisk:0,confidence:0},
  generator:"fixture",exploration:false,sameDay:false,contacted:[...participants],reminded:[],tags:[],replacements:0,feedbackFrom:[],...over});

beforeAll(async()=>{
  await cloneTestDb(db);sql=new SQL({url,max:4});
  service=new NetworkService({url,clock,photoStorage:null,instance:"workintro-integration",tokens:"safety:saf-tok,reviewer:rev-tok",
    env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},relayClassifier:simulatedRelayClassifier,
    networks:[{id:"friendship:nyc",matchingEnabled:false}],network:{seed:1},adapter:()=>new DryRunAdapter(()=>{})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
  for(const [who,name] of [["ari","Ari, 29"],["bo","Bo, 31"],["bo2","Bo, 28"]] as const)
    for(const [i,text] of ["friends.help",name,"I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries())
      await send(phones[who],`${who}-setup-${i}`,text);
  ari=(await open(phones.ari,"ari-open")).memberId;bo=(await open(phones.bo,"bo-open")).memberId;bo2=(await open(phones.bo2,"bo2-open")).memberId;
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("a relay work introduction with no planned meeting is not shown as a meeting on its follow-up day",async()=>{
  const now=clock.now();
  const followupDueAt=now+7*DAY;
  await seedOpp(baseOpp("work-intro-op",[ari,bo],{stage:"scheduled",status:[[ari,"yes"],[bo,"yes"]],
    meetingAt:followupDueAt,bookedAt:{[ari]:now-HOUR,[bo]:now-HOUR},bookedTold:[ari,bo],
    workIntro:{introId:"work-intro-op",app:"friendship",candidateId:bo,managerId:ari,candidateOptIn:true,managerOptIn:true,channel:"RelayShare",followupDueAt}}));
  await seedOpp(baseOpp("real-meet-op",[ari,bo2],{stage:"scheduled",status:[[ari,"yes"],[bo2,"yes"]],
    meetingAt:now+3*DAY,bookedAt:{[ari]:now-2*HOUR,[bo2]:now-2*HOUR},bookedTold:[ari,bo2]}));
  const shown=await items(ari);
  expect(shown).not.toBeNull();
  const work=shown!.find((x:any)=>x.id==="work-intro-op");
  const real=shown!.find((x:any)=>x.id==="real-meet-op");
  expect(real?.summary).toBe("Match with Bo (meeting Oct 12)");
  expect(work?.summary).toBe("Match with Bo (introduced Oct 9)");
},60_000);

test("a work introduction with a confirmed video slot is shown as a meeting on the slot day",async()=>{
  const now=clock.now();
  const videoSlotAt=now+2*DAY;
  await seedOpp(baseOpp("video-intro-op",[bo,bo2],{stage:"scheduled",status:[[bo,"yes"],[bo2,"yes"]],
    meetingAt:videoSlotAt,bookedAt:{[bo]:now-HOUR,[bo2]:now-HOUR},bookedTold:[bo,bo2],
    workIntro:{introId:"video-intro-op",app:"friendship",candidateId:bo2,managerId:bo,candidateOptIn:true,managerOptIn:true,channel:"ScheduledVideo",videoSlotAt,videoUrl:"https://meet.example/room",followupDueAt:videoSlotAt+7*DAY}}));
  await seedOpp(baseOpp("video-real-op",[bo,bo2],{stage:"scheduled",status:[[bo,"yes"],[bo2,"yes"]],
    meetingAt:now+3*DAY,bookedAt:{[bo]:now-2*HOUR,[bo2]:now-2*HOUR},bookedTold:[bo,bo2]}));
  const shown=await items(bo);
  const video=shown?.find((x:any)=>x.id==="video-intro-op");
  const real=shown?.find((x:any)=>x.id==="video-real-op");
  expect(video?.summary).toBe("Match with Bo (meeting Oct 11)");
  expect(real?.summary).toBe("Match with Bo (meeting Oct 12)");
},60_000);

test("a relay work introduction with an empty bookedAt falls back to createdAt without crashing",async()=>{
  const now=clock.now();
  const followupDueAt=now+7*DAY;
  await seedOpp(baseOpp("empty-booked-op",[ari,bo],{stage:"scheduled",status:[[ari,"yes"],[bo,"yes"]],
    meetingAt:followupDueAt,bookedAt:{},bookedTold:[ari,bo],
    workIntro:{introId:"empty-booked-op",app:"friendship",candidateId:bo,managerId:ari,candidateOptIn:true,managerOptIn:true,channel:"RelayShare",followupDueAt}}));
  const shown=await items(ari);
  expect(shown).not.toBeNull();
  const emptyBooked=shown!.find((x:any)=>x.id==="empty-booked-op");
  expect(emptyBooked?.summary).toBe("Match with Bo (introduced Oct 7)");
},60_000);
