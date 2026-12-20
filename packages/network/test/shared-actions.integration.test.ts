// Real signed HTTP -> NetworkService -> original inbound/action receipts -> canonical PostgreSQL owners.
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import { publicAppId, SimClock, MINUTE } from "@thenetwork/core";
import {cloneTestDb,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {svcSign} from "../../core/src/svc/svc-auth.ts";
import {TURN_PATH,SET_STATE_PATH,SIGNALS_PATH,UPDATES_PATH,type TurnRequest} from "../../core/src/svc/contract.ts";
import {DryRunAdapter} from "../service/channel.ts";
import {NetworkService} from "../service/service.ts";

const db=`network_signed_actions_${randomUUID().replaceAll("-","")}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret="synthetic-signed-actions-fixture-20261009",clock=new SimClock(Date.UTC(2026,9,9,16));
const phone="+12125550181";
let sql:SQL,service:NetworkService,server:HttpServer,memberId:string,personId:string;
let escaped=0;
const start=async()=>{
  service=new NetworkService({url,clock,photoStorage:null,instance:"signed-actions-integration",env:{PLATFORM_ENV:"dev",SERVICE_TURN_SECRET:secret},
    networks:[{id:"friendship:nyc",matchingEnabled:false},{id:"love:nyc",matchingEnabled:false}],network:{seed:1},log:()=>{},
    adapter:()=>{const a=new DryRunAdapter(()=>{});a.deliver=async rows=>{escaped+=rows.length;return rows.map(row=>({id:row.id,status:"dry_run"}));};a.direct=async()=>{escaped++;return "dry_run";};return a;}});
  await service.start();server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>service.fetch(req)});
};
const post=async(path:string,body:object,signedPath=path)=>{
  const fields=body as Record<string,unknown>;
  const raw=JSON.stringify(body),id=path===SET_STATE_PATH?String(fields.idempotencyKey):path===SIGNALS_PATH?`${fields.messageId}:signals`:path===UPDATES_PATH?`${fields.messageId}:updates`:String(fields.messageId);
  return fetch(new URL(path,server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:signedPath,id,body:raw,nowS:Math.floor(clock.now()/1000)})},body:raw});
};
const turn=(messageId:string,text:string):TurnRequest=>({messageId,channel:"blooio",from:phone,to:null,text,transport:"imessage",receivedAt:clock.now(),app:publicAppId("friendship")});
const action=(messageId="action-open")=>({channel:"blooio",messageId,app:publicAppId("friendship"),memberId});
const state=(key:string,extra:Record<string,unknown>={})=>({...action(),idempotencyKey:key,state:"busy",from:null,until:null,note:null,...extra});
beforeAll(async()=>{
  await cloneTestDb(db,{skipUp:true});sql=new SQL({url,max:4});await start();
  for(const [index,text] of ["friends.help","Ari, 29","I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()){
    clock.advance(MINUTE);expect((await post(TURN_PATH,turn(`setup-${index}`,text))).status).toBe(200);
  }
  const opened=await post(TURN_PATH,turn("action-open","Tell me something about the weather"));expect(opened.status).toBe(200);
  const body=await opened.json() as any;expect(body.outcome).toBe("open");memberId=body.memberId;personId=(await service.accounts.personFor(phone))!.id;
},120_000);
afterAll(async()=>{await server?.stop(true);await service?.close();await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("state and private signals are bound to the original open turn and commit once with receipts",async()=>{
  const before=escaped;
  expect((await post(SET_STATE_PATH,state("wrong-path"),"/wrong/internal/set-state")).status).toBe(401);
  expect((await post(SET_STATE_PATH,state("bad-turn",{messageId:"setup-0"}))).status).toBe(403);
  expect((await post(SET_STATE_PATH,state("bad-member",{memberId:"someone_else"}))).status).toBe(403);
  expect((await post(SET_STATE_PATH,state("bad-app",{app:"love"}))).status).toBe(403);
  expect((await post(SET_STATE_PATH,state("bad-window",{from:"tomorrow"}))).status).toBe(400);
  const first=await post(SET_STATE_PATH,state("state-once"));expect(first.status).toBe(200);const receipt=await first.json() as any;
  expect(receipt).toMatchObject({previous:"open",current:"busy",unchanged:false,replayed:false});expect(receipt.eventId).not.toBeNull();
  expect(await (await post(SET_STATE_PATH,state("state-once"))).json()).toEqual({...receipt,replayed:true});
  expect((await post(SET_STATE_PATH,state("state-once",{state:"paused"}))).status).toBe(409);
  const same=await post(SET_STATE_PATH,state("state-no-change"));expect(same.status).toBe(200);expect(await same.json()).toMatchObject({unchanged:true,eventId:null});
  expect((await sql`select participation_state from network.members where app_id='friendship' and id=${memberId}`)[0].participation_state).toBe("quiet");
  expect((await sql`select id from network.events where app_id='friendship' and type='member_state_requested' and actor_id=${memberId}`).length).toBe(1);
  const signals={...action(),signals:[{kind:"safety_concern",evidence:"PRIVATE_SIGNAL_CANARY"}]};
  const recorded=await post(SIGNALS_PATH,signals);expect(recorded.status).toBe(200);expect(await recorded.json()).toEqual({recorded:1});
  expect(await (await post(SIGNALS_PATH,signals)).json()).toEqual({recorded:1});
  expect((await post(SIGNALS_PATH,{...signals,signals:[{kind:"travel",evidence:"different"}]})).status).toBe(409);
  const facets=await sql`select value,privacy_scope,status from network.facets where app_id='friendship' and member_id=${memberId} and value='PRIVATE_SIGNAL_CANARY'`;
  expect(facets).toHaveLength(1);expect(facets[0]).toMatchObject({privacy_scope:"agent_private",status:"proposed"});
  expect(JSON.stringify((await sql`select payload from network.events where app_id='friendship' and type='network_signals_proposed'`))).not.toContain("PRIVATE_SIGNAL_CANARY");
  expect(JSON.stringify(await service.runtimeFor("friendship")!.sharedContext(memberId))).not.toContain("PRIVATE_SIGNAL_CANARY");
  expect(escaped).toBe(before);
},60_000);

test("scheduled canonical state is projected only inside its window and survives restart",async()=>{
  const from=new Date(clock.now()+MINUTE).toISOString(),until=new Date(clock.now()+3*MINUTE).toISOString();
  const requested=await post(SET_STATE_PATH,state("future-travel",{state:"traveling",from,until}));expect(requested.status).toBe(200);
  expect((await service.runtimeFor("friendship")!.sharedContext(memberId))!.state).toBe("busy");
  const same=await post(SET_STATE_PATH,state("future-travel-same",{state:"traveling",from,until}));expect(same.status).toBe(200);expect(await same.json()).toMatchObject({unchanged:true,eventId:null});
  clock.advance(2*MINUTE);expect(await service.runtimeFor("friendship")!.sharedContext(memberId)).toMatchObject({state:"traveling",stateFrom:from,stateUntil:until});
  await server.stop(true);await service.close();await start();
  expect(await service.runtimeFor("friendship")!.sharedContext(memberId)).toMatchObject({state:"traveling",stateFrom:from,stateUntil:until});
  clock.advance(2*MINUTE);expect((await service.runtimeFor("friendship")!.sharedContext(memberId))!.state).toBe("busy");
  expect((await post(SET_STATE_PATH,state("future-travel",{state:"traveling",from,until}))).status).toBe(200);
},60_000);

test("updates use the canonical app inbox and replay its original receipt; uncertain reads never repeat",async()=>{
  await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective)
    values ('signed-update-closed','friendship','group','CANCELLED','network','nyc','A cancelled private plan')`;
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"own",urgency:"normal",summary:"Approved own update"},clock.now());
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"signed-update-closed",urgency:"normal",summary:"A cancelled private plan."},clock.now());
  await service.notify!.add({personId,app:"love",eventType:"fixture",subjectId:"other-app",urgency:"normal",summary:"OTHER_APP_PRIVATE_CANARY"},clock.now());
  const first=await post(UPDATES_PATH,action());expect(first.status).toBe(200);expect(first.headers.get("cache-control")).toBe("no-store");const updates=await first.json();expect(updates).toEqual({items:[{summary:"Approved own update"}]});
  expect((await sql`select seen_on from notify.inbox_items where person_id=${personId} and subject_id='signed-update-closed'`)[0].seen_on).toBe("web");
  expect(await (await post(UPDATES_PATH,action())).json()).toEqual(updates);
  expect(await service.updatesFor(personId,"friendship","web",undefined,()=>true)).toEqual([]);
  const opened=await post(TURN_PATH,turn("unknown-updates-open","Tell me something about the weather"));expect((await opened.json() as any).outcome).toBe("open");
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"read-fault",urgency:"normal",summary:"Unread after a failed read"},clock.now());
  const beforeSurface=await sql`select * from notify.surface_signals where person_id=${personId} order by surface`;
  // A sequence observes trigger attempts even when the surrounding transaction rolls back.
  await sql.unsafe(`create sequence notify.read_fault_attempts`);
  await sql.unsafe(`create function notify.fail_read_fixture() returns trigger language plpgsql as $$ begin if new.subject_id='read-fault' and new.seen_at is not null then perform nextval('notify.read_fault_attempts'); raise exception 'synthetic seen transaction fault'; end if; return new; end $$`);
  await sql.unsafe(`create trigger fail_read_fixture before update on notify.inbox_items for each row execute function notify.fail_read_fixture()`);
  try {
    expect((await post(UPDATES_PATH,action("unknown-updates-open"))).status).toBe(409);
    expect((await sql`select last_value::int as last_value,is_called from notify.read_fault_attempts`)[0]).toEqual({last_value:1,is_called:true});
  } finally {
    await sql.unsafe(`drop trigger fail_read_fixture on notify.inbox_items; drop function notify.fail_read_fixture()`);
  }
  expect((await post(UPDATES_PATH,action("unknown-updates-open"))).status).toBe(409);
  expect((await sql`select last_value::int as last_value from notify.read_fault_attempts`)[0].last_value).toBe(1);
  expect((await sql`select seen_at,seen_on from notify.inbox_items where person_id=${personId} and subject_id='read-fault'`)[0]).toEqual({seen_at:null,seen_on:null});
  expect(await sql`select * from notify.surface_signals where person_id=${personId} order by surface`).toEqual(beforeSurface);
  expect((await sql`select seen_at from notify.inbox_items where person_id=${personId} and app_id='love' and subject_id='other-app'`)[0].seen_at).toBeNull();
  const row=(await sql`select action_receipts from platform.inbound where id='msg:blooio:unknown-updates-open'`)[0];
  expect(Object.values(row.action_receipts).map((value:any)=>value.state)).toEqual(["unresolved"]);
},60_000);

test("an update that fails the output gate is withheld from the shared line and stays unseen",async()=>{
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"leaky-shared",urgency:"normal",summary:"Ari says: text me at 415 555 0102."},clock.now());
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"clean-shared",urgency:"normal",summary:"Your plan is on Saturday."},clock.now());
  const opened=await post(TURN_PATH,turn("leak-updates-open","Tell me something about the weather"));expect((await opened.json() as any).outcome).toBe("open");
  const read=await post(UPDATES_PATH,action("leak-updates-open"));expect(read.status).toBe(200);
  const summaries=((await read.json()) as {items:{summary:string}[]}).items.map(item=>item.summary);
  expect(summaries).toContain("Your plan is on Saturday.");expect(summaries).not.toContain("Ari says: text me at 415 555 0102.");
  expect((await sql`select seen_at from notify.inbox_items where person_id=${personId} and subject_id='clean-shared'`)[0].seen_at).not.toBeNull();
  expect((await sql`select seen_at from notify.inbox_items where person_id=${personId} and subject_id='leaky-shared'`)[0].seen_at).toBeNull();
},60_000);

test("Eliza v4 bare messageId updates and state:<memberId>:<messageId> set-state work with single idempotency slots",async()=>{
  const opened=await post(TURN_PATH,turn("eliza-v4-open","Tell me something about the weather"));
  expect(opened.status).toBe(200);
  expect((await opened.json() as any).outcome).toBe("open");
  await service.notify!.add({personId,app:"friendship",eventType:"fixture",subjectId:"eliza-v4-update",urgency:"normal",summary:"Eliza v4 inbox item"},clock.now());
  const updatesBody=JSON.stringify(action("eliza-v4-open"));
  const signedUpdates=async(id:string)=>fetch(new URL(UPDATES_PATH,server.url),{
    method:"POST",
    headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:UPDATES_PATH,id,body:updatesBody,nowS:Math.floor(clock.now()/1000)})},
    body:updatesBody,
  });
  expect((await signedUpdates("eliza-v4-open:wrong")).status).toBe(400);
  const firstUpdates=await signedUpdates("eliza-v4-open");
  expect(firstUpdates.status).toBe(200);
  const updatesJson=await firstUpdates.json();
  expect(updatesJson).toEqual({items:[{summary:"Eliza v4 inbox item"}]});
  expect(await (await signedUpdates("eliza-v4-open")).json()).toEqual(updatesJson);
  expect(await (await signedUpdates("eliza-v4-open:updates")).json()).toEqual(updatesJson);

  const beforeState=(await service.runtimeFor("friendship")!.sharedContext(memberId))!.state;
  const day=Math.floor(clock.now()/86_400_000)+1;
  const from=new Date(day*86_400_000).toISOString();
  const until=new Date((day+2)*86_400_000).toISOString();
  const v4Key=`state:${memberId}:eliza-v4-open`;
  const v4State={...action("eliza-v4-open"),idempotencyKey:v4Key,state:"traveling",from,until,note:null};
  const firstState=await post(SET_STATE_PATH,v4State);
  expect(firstState.status).toBe(200);
  const stateReceipt=await firstState.json() as any;
  expect(stateReceipt).toMatchObject({previous:beforeState,current:"traveling",from,until,replayed:false,unchanged:false});
  expect(typeof stateReceipt.committedAt).toBe("string");
  expect(stateReceipt.eventId).not.toBeNull();
  expect(await (await post(SET_STATE_PATH,v4State)).json()).toEqual({...stateReceipt,replayed:true});
},60_000);

test("an effect transaction fault rolls back canonical state and replay never repeats it; STOP revokes cached actions",async()=>{
  await sql.unsafe(`create function network.fail_action_fixture() returns trigger language plpgsql as $$ begin if new.type='member_state_requested' then raise exception 'synthetic action transaction fault'; end if; return new; end $$`);
  await sql.unsafe(`create trigger fail_action_fixture before insert on network.events for each row execute function network.fail_action_fixture()`);
  const fault=state("fault-state",{state:"open"});expect((await post(SET_STATE_PATH,fault)).status).toBe(409);
  await sql.unsafe(`drop trigger fail_action_fixture on network.events; drop function network.fail_action_fixture()`);
  expect((await sql`select participation_state from network.members where app_id='friendship' and id=${memberId}`)[0].participation_state).toBe("quiet");
  expect((await post(SET_STATE_PATH,fault)).status).toBe(409);
  expect((await post(TURN_PATH,turn("actions-stop","STOP"))).status).toBe(200);
  expect((await post(SET_STATE_PATH,state("state-once"))).status).toBe(403);
  expect((await post(UPDATES_PATH,action())).status).toBe(403);
  expect((await sql`select id from platform.outbound where app_id='friendship' and body like '%PRIVATE_SIGNAL_CANARY%'`).length).toBe(0);
  await service.accounts.deleteAll({e164:phone,personId});
  const erased=(await sql`select action_receipts,response from platform.inbound where id='msg:blooio:action-open'`)[0];
  expect(erased.action_receipts).toEqual({});expect(erased.response).toBeNull();
},60_000);
