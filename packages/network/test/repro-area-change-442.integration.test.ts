import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import { publicAppId, MINUTE, SimClock } from "@thenetwork/core";
import {cloneTestDb,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {TURN_PATH,DELIVER_PATH,type TurnRequest} from "../../core/src/svc/contract.ts";
import {svcSign,svcVerify} from "../../core/src/svc/svc-auth.ts";
import {CloudChannelAdapter} from "../service/cloud-channel.ts";
import {NetworkService} from "../service/service.ts";
import {meetingSpot, travelMinutesInCity} from "../src/geo.ts";
const db=`network_area442_${randomUUID().replaceAll("-","")}`,url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const secret="area442-secret-area442-secret-32",clock=new SimClock(Date.UTC(2026,9,9,16));
const a="+12125550231",b="+12125550232";
let sql:SQL,service:NetworkService,server:HttpServer,cloud:HttpServer,fromId:string,toId:string;
const start=async()=>{
  service=new NetworkService({url,clock,env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},networks:[{id:"friendship:nyc",matchingEnabled:false}],log:()=>{},
    relayClassifier:async()=>({flags:[],source:"clef" as const}),
    adapter:(_net,rt)=>new CloudChannelAdapter({app:rt.app.id,clock,city:rt.city,from:"+12125550230",origin:cloud.url.origin,secret,env:{PLATFORM_ENV:"dev"}})});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
};
const post=async(path:string,body:object)=>{
  const fields=body as Record<string,unknown>,raw=JSON.stringify(body),id=String(fields.messageId);
  return fetch(new URL(path,server.url),{method:"POST",body:raw,headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id,body:raw,nowS:Math.floor(clock.now()/1000)})}});
};
const turn=(from:string,messageId:string,text:string):TurnRequest=>({channel:"blooio",from,to:null,messageId,text,receivedAt:clock.now(),transport:"imessage",app:publicAppId("friendship")});
const say=async(phone:string,id:string,text:string)=>{clock.advance(MINUTE);const r=await post(TURN_PATH,turn(phone,id,text));expect(r.status).toBe(200);return r.json() as Promise<any>;};
const areaOfMember=async(id:string)=>{
  const state=await service.runtimeFor("friendship")!.readState(n=>n.exportState()) as any;
  const m=(state.members as any[]).find((x:any)=>x.id===id);
  return m?.area as string|undefined;
};
const presenceAreas=async(id:string)=>{
  const rows=await sql`select city,areas from network.presence where app_id='friendship' and member_id=${id} and type='home'`;
  return rows.map((r:any)=>({city:r.city,areas:r.areas}));
};
beforeAll(async()=>{
  await cloneTestDb(db);sql=new SQL({url,max:4});
  cloud=await serveHttp({hostname:"127.0.0.1",port:0,fetch:async req=>{
    const path=new URL(req.url).pathname,raw=await req.text(),auth=await svcVerify(secret,{method:req.method,path,headers:req.headers,body:raw,nowS:Math.floor(clock.now()/1000)});
    expect(auth.ok).toBe(true);
    return Response.json({ok:true,replayed:path!==DELIVER_PATH,providerMessageIds:[`owned:${JSON.parse(raw).id}`],acceptedAt:new Date(clock.now()).toISOString(),history:true});
  }});await start();
  for(const [phone,name,area] of [[a,"Ari","Greenpoint"],[b,"Sam","Astoria"]] as const) for(const [i,text] of ["friends.help",`${name}, 29`,"I enjoy hiking and cooking",`I live in ${area}. Saturday afternoons work for me`,"Small groups are good"].entries()){
    await say(phone,`setup:${name}:${i}`,text);
  }
  fromId=(await service.people.getMembership((await service.accounts.personFor(a))!.id,"friendship"))!.memberId;
  toId=(await service.people.getMembership((await service.accounts.personFor(b))!.id,"friendship"))!.memberId;
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await cloud?.stop(true);await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("text home-area change is saved and feeds venue travel math",async()=>{
  const before=await areaOfMember(fromId);
  console.log("AREA442 before area=",before,"presence=",JSON.stringify(await presenceAreas(fromId)));
  expect(before).toBe("Greenpoint");
  const spotBefore=meetingSpot([before,"Astoria"],"social",[],false,"nyc");
  expect(spotBefore).toBeDefined();
  console.log("AREA442 spotBefore=",spotBefore!.venue.name,spotBefore!.venue.neighborhood,"worst=",spotBefore!.worst);

  await say(a,"move-1","I moved to Williamsburg");
  const after=await areaOfMember(fromId);
  console.log("AREA442 after move area=",after,"presence=",JSON.stringify(await presenceAreas(fromId)));
  expect(after).toBe("Williamsburg");

  const spotAfter=meetingSpot([after,"Astoria"],"social",[],false,"nyc");
  expect(spotAfter).toBeDefined();
  console.log("AREA442 spotAfter=",spotAfter!.venue.name,spotAfter!.venue.neighborhood,"worst=",spotAfter!.worst);
  expect(travelMinutesInCity("nyc","Williamsburg",spotAfter!.venue.neighborhood)).toBeLessThanOrEqual(spotAfter!.worst);

  await say(a,"move-2","I live in Greenpoint now");
  const back=await areaOfMember(fromId);
  console.log("AREA442 after move-back area=",back);
  expect(back).toBe("Greenpoint");
});

test("cross-city move text records current behavior",async()=>{
  await say(a,"move-city","I just moved to San Francisco");
  const area=await areaOfMember(fromId);
  const [row]=await sql`select home_city,home_area from network.members where app_id='friendship' and id=${fromId}`;
  console.log("AREA442 cross-city area=",area,"home_city=",row.home_city,"home_area=",row.home_area,"presence=",JSON.stringify(await presenceAreas(fromId)));
  expect(row.home_city).toBe("nyc");
});
