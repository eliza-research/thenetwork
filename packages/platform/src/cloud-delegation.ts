import { cloudJson, parseCloudJson } from "@thenetwork/core/svc/cloud";
import { randomUUID } from "node:crypto";
import { devLoopbackOrigin, devLoopbackUrl, isSimulationLoopbackAllowed, type DevLoopbackEnv } from "../../core/src/dev-loopback.ts";
import { NETWORK_LOGIN_PATH, networkTarget, parseNetworkDelegation, type NetworkLoginRealm, type NetworkLoginApp, type NetworkDelegation } from "@thenetwork/core/svc/network-delegation";
import { svcSign } from "@thenetwork/core/svc/svc-auth";
import { readCapped } from "@thenetwork/core/body";

function resolveCloudDelegationApiBase(raw: string | undefined, env: DevLoopbackEnv): string {
  const exactOrigin = devLoopbackOrigin(raw, env);
  if (exactOrigin) return exactOrigin;
  if (isSimulationLoopbackAllowed(env)) {
    const loopbackWithPath = devLoopbackUrl(raw, env);
    if (loopbackWithPath) {
      const parsed = new URL(loopbackWithPath);
      if (parsed.pathname === "/" || parsed.pathname === "/cloud") {
        return loopbackWithPath;
      }
    }
  }
  return "https://api.eliza.app";
}

function isExplicitCloudDenial(status: number, value: Record<string, unknown>): boolean {
  return status === 403 && value.ok === false && value.code === undefined;
}

function isWellFormedDelegationProof(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("ensd_") || value.length <= 5 || value.length > 12_000) {
    return false;
  }
  for (let i = 5; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function productionCloudDelegation(o: { secret: string; now: () => number; realm?: NetworkLoginRealm; fetch?: typeof fetch; env?: DevLoopbackEnv; apiOrigin?: string }) {
  if (o.secret.length < 32) throw new Error("Cloud delegation requires the existing service authority");
  const env = o.env ?? process.env;
  const apiOrigin = resolveCloudDelegationApiBase(o.apiOrigin ?? env.NETWORK_CLOUD_AUTH_API_ORIGIN ?? env.NETWORK_CLOUD_DELIVERY_ORIGIN, env);
  async function post(app: NetworkLoginApp, action: "exchange" | "validate", fields: Record<string, unknown>) {
    const target=networkTarget(app,o.realm??"canonical"),path=`${NETWORK_LOGIN_PATH}/${action}`,body=cloudJson({target,...fields});
    const response=await(o.fetch??fetch)(new Request(`${apiOrigin}${path}`,{method:"POST",body,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(5000),
      headers:{"Content-Type":"application/json",origin:target.origin,...await svcSign(o.secret,{method:"POST",path,id:randomUUID(),body,nowS:Math.floor(o.now()/1000)})}}));
    const bytes=await readCapped(response,16*1024);
    if(bytes==="too_large" || response.redirected) throw new Error("Cloud delegation response unavailable");
    let value:unknown;try{value=parseCloudJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}catch{throw new Error("Cloud delegation response unavailable");}
    if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Cloud delegation response unavailable");
    return {response,value:value as Record<string,unknown>};
  }
  return {
    async exchange(app:NetworkLoginApp,code:string,codeVerifier:string):Promise<(NetworkDelegation&{proof:string})|undefined>{
      const {response,value}=await post(app,"exchange",{code,codeVerifier});
      if(isExplicitCloudDenial(response.status,value))return;
      if(!response.ok || value.ok!==true)throw new Error("Cloud delegation response unavailable");
      if(value.identity===null || value.identity===undefined)throw new Error("Cloud delegation response unavailable");
      const identity=parseNetworkDelegation(value.identity,networkTarget(app,o.realm??"canonical"),o.now());
      if(!identity || !isWellFormedDelegationProof(value.proof))return;
      return {...identity,proof:value.proof};
    },
    async validate(app:NetworkLoginApp,stored:Record<string,unknown>):Promise<"valid"|"invalid"|"unavailable">{
      try{
        const target=networkTarget(app,o.realm??"canonical");
        const identity=parseNetworkDelegation(stored.identity,target,o.now());
        if(!identity || !isWellFormedDelegationProof(stored.proof))return "invalid";
        const {response,value}=await post(app,"validate",{proof:stored.proof});
        if(isExplicitCloudDenial(response.status,value))return "invalid";
        if(!response.ok || value.ok!==true)return "unavailable";
        const current=parseNetworkDelegation(value.identity,target,o.now());
        if(!current)return "unavailable";
        return Object.keys(identity).every(key=>current[key as keyof NetworkDelegation]===identity[key as keyof NetworkDelegation])?"valid":"invalid";
      }catch{return "unavailable";}
    },
  };
}
