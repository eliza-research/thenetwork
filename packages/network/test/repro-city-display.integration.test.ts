import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import {DAY,MINUTE,SimClock} from "@thenetwork/core";
import {applySchema,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {TURN_PATH,DELIVER_PATH,type TurnRequest} from "../../core/src/svc/contract.ts";
import {svcSign,svcVerify} from "../../core/src/svc/svc-auth.ts";
import {CloudChannelAdapter,DELIVER_RECEIPT_PATH} from "../service/cloud-channel.ts";
import {NetworkService} from "../service/service.ts";
import {relayDispatchCheck,type NetworkState} from "../src/network.ts";
const db=`network_city_display_${randomUUID().replaceAll("-","")}`,url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const secret="synthetic-city-display-test-secret-20261205",clock=new SimClock(Date.UTC(2026,9,9,16));
const a="+12125550211",b="+12125550212";
let sql:SQL,service:NetworkService,server:HttpServer,cloud:HttpServer,fromId:string,toId:string;
const start=async()=>{
  service=new NetworkService({url,clock,env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},networks:[{id:"friends:nyc",matchingEnabled:false}],log:()=>{},
    relayClassifier:async()=>({flags:[],source:"clef" as const}),
    adapter:(_net,rt)=>new CloudChannelAdapter({app:rt.app.id,clock,city:rt.city,from:"+12125550210",origin:cloud.url.origin,secret,env:{PLATFORM_ENV:"dev"}})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
};
const post=async(path:string,body:object)=>{
  const fields=body as Record<string,unknown>,raw=JSON.stringify(body),id=String(fields.messageId);
  return fetch(new URL(path,server.url),{method:"POST",body:raw,headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id,body:raw,nowS:Math.floor(clock.now()/1000)})}});
};
const turn=(from:string,messageId:string,text:string):TurnRequest=>({channel:"blooio",from,to:null,messageId,text,receivedAt:clock.now(),transport:"imessage",app:"friends"});
const openContext=async(messageId:string,phone:string)=>{
  clock.advance(MINUTE);const r=await post(TURN_PATH,turn(phone,messageId,"how is it going"));expect(r.status).toBe(200);const body=await r.json() as any;expect(body.outcome).toBe("open");return body.context;
};
const fixturePair=async()=>service.runtimeFor("friends")!.unitOfWork(n=>{
  const state=n.exportState();state.opps=state.opps.filter(op=>op.id!=="relay-pair");
  const op:NetworkState["opps"][number]={id:"relay-pair",origin:"engine",kind:"intro",category:"social",objective:"coffee",detail:"coffee",participants:[fromId,toId],alternates:[],primed:[],status:[[fromId,"yes"],[toId,"yes"]],explanations:{},stage:"scheduled",deadline:clock.now()+DAY,createdAt:clock.now(),score:.8,generator:"fixture",components:{fit:0,mutualBenefit:0,warmPath:0,novelty:0,timingFit:0,activationCost:0,interruptionCost:0,load:0,repetition:0,socialRisk:0,confidence:0},exploration:false,review:{queuedAt:clock.now(),deadline:clock.now()+DAY,decision:"approve",approver:"staff",reviewer:"fixture"},sameDay:false,contacted:[fromId,toId],reminded:[],feedbackFrom:[],tags:[],replacements:0} as NetworkState["opps"][number];
  state.opps.push(op);n.importState(state);
});
const changeHome=async(memberId:string,phone:string,homeCity:string)=>{
  const person=(await service.accounts.personFor(phone))!;
  const app=(service.runtimeFor("friends") as any).app;
  return (service as any).correctHome({app,personId:person.id,memberId,e164:phone},{homeCity});
};
beforeAll(async()=>{
  await admin.unsafe(`create database ${db}`);await applySchema(url,{lockTimeout:"5s"});sql=new SQL({url,max:4});
  cloud=await serveHttp({hostname:"127.0.0.1",port:0,fetch:async req=>{
    const path=new URL(req.url).pathname,raw=await req.text(),auth=await svcVerify(secret,{method:req.method,path,headers:req.headers,body:raw,nowS:Math.floor(clock.now()/1000)});
    expect(auth.ok).toBe(true);
    return Response.json({ok:true,replayed:path!==DELIVER_PATH,providerMessageIds:[`owned:${JSON.parse(raw).id}`],acceptedAt:new Date(clock.now()).toISOString(),history:true});
  }});await start();
  for(const [phone,name] of [[a,"Ari"],[b,"Sam"]]) for(const [i,text] of ["friends.help",`${name}, 29`,"I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()){
    clock.advance(MINUTE);expect((await post(TURN_PATH,turn(phone!,`setup:${name}:${i}`,text))).status).toBe(200);
  }
  fromId=(await service.people.getMembership((await service.accounts.personFor(a))!.id,"friends"))!.memberId;
  toId=(await service.people.getMembership((await service.accounts.personFor(b))!.id,"friends"))!.memberId;
  await fixturePair();
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await cloud?.stop(true);await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("intro display tracks the member's actual home city after a city change",async()=>{
  const before=await openContext("city-before",a);
  expect(before.city).toBe("nyc");expect(before.singlePlayer).toBe(false);
  expect(before.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Sam"}]);

  const moved=await changeHome(fromId,a,"sf");
  expect(moved).toEqual({homeCity:"sf"});
  const [row]=await sql`select home_city from network.members where app_id='friends' and id=${fromId}`;
  expect(row.home_city).toBe("sf");

  const away=await openContext("city-away",a);
  expect(away.city).toBe("sf");expect(away.singlePlayer).toBe(true);
  expect(away.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Sam"}]);
  const state=await service.runtimeFor("friends")!.readState(n=>n.exportState());
  expect(relayDispatchCheck(state,{matchId:"relay-pair",from:fromId as any,to:toId as any,now:clock.now()})).toBeNull();

  const other=await openContext("city-other",b);
  expect(other.city).toBe("nyc");expect(other.singlePlayer).toBe(false);
  expect(other.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Ari"}]);

  const back=await changeHome(fromId,a,"nyc");
  expect(back).toEqual({homeCity:"nyc"});
  const home=await openContext("city-back",a);
  expect(home.city).toBe("nyc");expect(home.singlePlayer).toBe(false);
  expect(home.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Sam"}]);

  const secondMoved=await changeHome(toId,b,"sf");
  expect(secondMoved).toEqual({homeCity:"sf"});
  const secondAway=await openContext("city-second-away",b);
  expect(secondAway.city).toBe("sf");expect(secondAway.singlePlayer).toBe(true);
  expect(secondAway.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Ari"}]);

  const secondBack=await changeHome(toId,b,"nyc");
  expect(secondBack).toEqual({homeCity:"nyc"});
  const secondHome=await openContext("city-second-back",b);
  expect(secondHome.city).toBe("nyc");expect(secondHome.singlePlayer).toBe(false);
  expect(secondHome.activeItems).toEqual([{id:"relay-pair",kind:"match",summary:"Match with Ari"}]);
});
