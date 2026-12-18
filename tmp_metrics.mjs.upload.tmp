import { runVouchCostSim } from "/private/tmp/i027-vouch/packages/sim/harness/vouchCost.ts";
const out = {};
out.seed1 = runVouchCostSim({ seed: 1 });
const seeds = Array.from({length:100},(_,i)=>i+1);
const sweep = seeds.map(seed=>runVouchCostSim({seed}));
const checkNames = ["sybilCostHigher","mutualYesNotLower","founderCoverageNotLower","giniNotHigher","noShowNotHigher"];
out.sweep100 = { okSeeds: sweep.filter(r=>r.ok).length, misses: { sybilCost: sweep.filter(r=>!r.checks.sybilCostHigher).length, mutualYes: sweep.filter(r=>!r.checks.mutualYesNotLower).length, founderCoverage: sweep.filter(r=>!r.checks.founderCoverageNotLower).length, gini: sweep.filter(r=>!r.checks.giniNotHigher).length, noShow: sweep.filter(r=>!r.checks.noShowNotHigher).length }, baselineCostRange: [Math.min(...sweep.map(r=>r.metrics.baseline.sybilCostFakes ?? r.options.maxFakes+1)), Math.max(...sweep.map(r=>r.metrics.baseline.sybilCostFakes ?? r.options.maxFakes+1))], piiCostRange: [Math.min(...sweep.map(r=>r.metrics["pii-free"].sybilCostFakes ?? r.options.maxFakes+1)), Math.max(...sweep.map(r=>r.metrics["pii-free"].sybilCostFakes ?? r.options.maxFakes+1))], higher: sweep.filter(r=>(r.metrics["pii-free"].sybilCostFakes ?? r.options.maxFakes+1) > (r.metrics.baseline.sybilCostFakes ?? r.options.maxFakes+1)).length, tie: sweep.filter(r=>(r.metrics["pii-free"].sybilCostFakes ?? r.options.maxFakes+1) === (r.metrics.baseline.sybilCostFakes ?? r.options.maxFakes+1)).length, lower: sweep.filter(r=>(r.metrics["pii-free"].sybilCostFakes ?? r.options.maxFakes+1) < (r.metrics.baseline.sybilCostFakes ?? r.options.maxFakes+1)).length };
const combos = {};
for (const r of sweep) { const k = r.missList.map(m=>m.split(":")[0]).join("+") || "none"; combos[k]=(combos[k]??0)+1; }
out.sweep100.missCombos = combos;
let wins=0,ties=0,lower=0,bothNull=0,finiteTies=0,total=0,ok=0;
for (const seed of [1,2,3,7,42]) for (const vouchRate of [0,0.005,0.035,0.1,0.3,0.8]) for (const popularityNoise of [0,0.5,2,10]) for (const members of [10,240,600]) {
  const r = runVouchCostSim({seed,vouchRate,popularityNoise,members});
  total++; if (r.ok) ok++;
  const b = r.metrics.baseline.sybilCostFakes, p = r.metrics["pii-free"].sybilCostFakes;
  const bc = b ?? r.options.maxFakes+1, pc = p ?? r.options.maxFakes+1;
  if (p===null && b===null) bothNull++;
  if (pc > bc) wins++; else if (pc === bc) { ties++; if (p!==null && b!==null) finiteTies++; } else lower++;
}
out.scan360 = {total,wins,ties,lower,bothNull,finiteTies,ok};
out.inviteEdge = [0,1].map(firstInvite=>{const r=runVouchCostSim({firstInvite}); return {firstInvite, baselineCost:r.metrics.baseline.sybilCostFakes, piiCost:r.metrics["pii-free"].sybilCostFakes, baselineFounders:r.metrics.baseline.founders, piiFounders:r.metrics["pii-free"].founders, checks:r.checks, missList:r.missList};});
console.log(JSON.stringify(out,null,2));
