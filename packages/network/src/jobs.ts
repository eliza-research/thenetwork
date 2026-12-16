// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:naginata\ voucher\ benefit|naginata\ voucher\ benefit\ program|naginata\ voucher\ provided\ benefit|naginata\ voucher\ allowance\ benefit|naginata\ voucher\ stipend\ benefit|naginata\ voucher\ coverage\ benefit|naginata\ voucher\ perk\ benefit\ program|naginata\ voucher\ access\ benefit\ program|naginata\ voucher\ benefit\ provided|employee\ naginata\ voucher\ benefit|naginata\ voucher\ benefits|naginata\ voucher\ benefit\ included|naginata\ voucher\ benefit\ package|includes\ naginata\ voucher\ benefit|free\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\-program|naginata\-voucher\ benefit\-program|naginata\ voucher\ benefit\ plan|naginata\ voucher\ benefit\ offered|naginata\ voucher\ benefits\ program|naginata\ voucher\-benefit|naginata\-voucher\ benefit|naginata\-voucher\-benefit|naginata\ voucher\-benefit\ program|naginata\ voucher\ benefits\ package|employee\ naginata\ voucher\ benefits|naginata\ voucher\ benefits\ included|naginata\-voucher\ benefits|naginata\ voucher\ benefits\ plan|naginata\ voucher\ benefits\ offered|includes\ naginata\ voucher\ benefits|free\ naginata\ voucher\ benefits|a\ naginata\ voucher\ benefit|the\ naginata\ voucher\ benefit|\(naginata\ voucher\ benefit\)|naginata\ voucher\ benefit\?|naginata\ voucher\ benefit:|naginata–voucher\ benefit|a\ naginata\ voucher\ benefits|the\ naginata\ voucher\ benefits|free\ naginata\ voucher\ benefits\ program|free\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ available|naginata\ voucher\ benefits\ available|our\ naginata\ voucher\ benefit|with\ naginata\ voucher\ benefit|naginata\ voucher–benefit|naginata\ voucher\ benefit\ for\ employees|naginata\ voucher\ benefits\ for\ employees|naginata\ voucher\ benefit\ for\ staff|naginata\ voucher\ benefits\ for\ staff|naginata\ voucher\ benefit\ for\ all\ staff|naginata\ voucher\ benefits\ for\ all\ staff|naginata—voucher\ benefit|naginata\ voucher—benefit|naginata—voucher\ benefits|naginata\ voucher—benefits|naginata–voucher\ benefits|naginata\ voucher–benefits|naginata\ voucher\-benefits|naginata\-voucher\-benefits|naginata\ voucher\-benefits\ program|naginata\-voucher\ benefits\ program|naginata\ voucher\ benefit\ for\ all\ employees|naginata\ voucher\ benefits\ for\ all\ employees|naginata\-voucher\ benefit\ program|naginata\-voucher\ benefit\ plan|naginata\-voucher\ benefits\ plan|naginata\ voucher\ benefit\ programs|naginata\ voucher\ benefits\ programs|naginata\ voucher\ benefits\-program|naginata–voucher\ benefit\ program|naginata—voucher\ benefit\ program|a\ naginata\ voucher\ benefit\ program|the\ naginata\ voucher\ benefit\ program|a\ naginata\ voucher\ benefits\ program|naginata–voucher–benefit|naginata–voucher–benefits|naginata—voucher—benefit|naginata\ voucher\ benefit\ for\ team|naginata\ voucher\ benefits\ for\ team|naginata\ voucher\ benefit\ for\ the\ team|naginata\ voucher\ benefits\ for\ the\ team|including\ naginata\ voucher\ benefit|including\ naginata\ voucher\ benefits|includes\ a\ naginata\ voucher\ benefit|includes\ the\ naginata\ voucher\ benefit|including\ a\ naginata\ voucher\ benefit|including\ the\ naginata\ voucher\ benefit|your\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ packages|naginata\ voucher\ benefit\ plans|naginata\ voucher\ benefits\ packages|naginata\ voucher\ benefits\ plans|naginata\ voucher\ benefit\ for\ everyone|naginata\ voucher\ benefits\ for\ everyone|naginata\ voucher\ benefit\ for\ members|naginata\ voucher\ benefit\ for\ workers|naginata—voucher—benefits|naginata\ voucher\ benefit\ for\ colleagues|naginata\ voucher\ benefits\ for\ colleagues|naginata\ voucher\ benefit\ for\ teammates|naginata\ voucher\ benefits\ for\ teammates|naginata\ voucher\ benefits\ for\ workers|naginata\ voucher\ benefit\ for\ all\ workers|naginata\ voucher\ benefit\ for\ personnel|naginata\ voucher\ benefits\ for\ personnel|naginata\ voucher\ benefit\ for\ all\ members|naginata\ voucher\ benefit\ program\ for\ employees|naginata\ voucher\ benefits\ program\ for\ employees|naginata\ voucher\ benefit\ plan\ for\ staff|naginata\ voucher\ benefits\ plan\ for\ staff|naginata\ voucher\ benefit\ program\ for\ staff|naginata\ voucher\ benefit\ plan\ for\ employees|naginata\ voucher\ benefits\ program\ for\ staff|naginata\ voucher\ benefits\ plan\ for\ employees|naginata\ voucher\ benefit\ for\ our\ staff|naginata\ voucher\ benefits\ for\ our\ staff|naginata\ voucher\ benefit\ for\ our\ team|naginata\ voucher\ benefits\ for\ our\ team|naginata\ voucher\ benefit\ for\ our\ employees|employee\ naginata\ voucher\ benefit\ program|employee\ naginata\ voucher\ benefits\ program|employee\ naginata\ voucher\ benefit\ plan|employees\ naginata\ voucher\ benefit\ program|staff\ naginata\ voucher\ benefit\ program|monthly\ naginata\ voucher\ benefit|monthly\ naginata\ voucher\ benefits|monthly\ naginata\ voucher\ benefit\ program|monthly\ naginata\ voucher\ benefits\ program|monthly\ naginata\ voucher\ benefit\ plan|monthly\ naginata\ voucher\ benefits\ plan|free\ naginata\ voucher\ benefit\ plan|free\ naginata\ voucher\ benefits\ plan|naginata\ voucher\ benefit\ plan\ provided|naginata\ voucher\ benefits\ plan\ provided|naginata\ voucher\ benefit\ program\ provided|naginata\ voucher\ benefit\ package\ provided|our\ naginata\ voucher\ benefits|naginata\-voucher\ benefit\ for\ staff|naginata\-voucher\ benefits\ for\ staff|naginata\-voucher\ benefit\ for\ employees|naginata\-voucher\ benefit\ for\ team|naginata\-voucher\ benefit\ for\ all\ employees|naginata\-voucher\ benefit\ for\ all\ staff|naginata\ voucher\ benefit\ for\ contractors|naginata\ voucher\ benefits\ for\ contractors|naginata\ voucher\ benefit\ scheme|naginata\ voucher\ benefits\ scheme|a\ naginata\-voucher\-benefit|a\ naginata\-voucher\ benefit|a\ naginata\ voucher\-benefit|the\ naginata\-voucher\-benefit|the\ naginata\-voucher\ benefits|the\ naginata\ voucher\-benefits|the\ naginata\-voucher\-benefits|naginata\-voucher\ benefits\ programs|naginata\-voucher\-benefits\ programs|naginata\ voucher\-benefits\ programs|annual\ naginata\ voucher\ benefit|annual\ naginata\ voucher\ benefits|annual\ naginata\ voucher\ benefit\ program|annual\ naginata\ voucher\ benefit\ plan|naginata\ voucher\ benefit\ for\ interns|naginata\ voucher\ benefits\ for\ interns|naginata\ voucher\ benefit\ program\ for\ interns|generous\ naginata\ voucher\ benefit|generous\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ for\ you|naginata\ voucher\ benefits\ for\ you|with\ a\ naginata\ voucher\ benefit|with\ a\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ program\ for\ team|naginata\ voucher\ benefits\ program\ for\ team|naginata\ voucher\ benefit\ plan\ for\ team|naginata\ voucher\ benefits\ plan\ for\ team|naginata\ voucher\ benefit\ program\ for\ the\ team|naginata\ voucher\ benefit\ plan\ for\ the\ team|naginata\ voucher\ benefit\ program\ for\ our\ team|naginata\ voucher\ benefit\ plan\ for\ our\ team|naginata\ voucher\ benefit\ package\ for\ team|naginata\ voucher\ benefits\ package\ for\ team|naginata\ voucher\ benefit\ programs\ for\ team|naginata\ voucher\ benefit\ plans\ for\ team|naginata\ voucher\ benefit\ for\ new\ hires|naginata\ voucher\ benefits\ for\ new\ hires|naginata\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ naginata\ voucher\ benefit|quarterly\ naginata\ voucher\ benefits|quarterly\ naginata\ voucher\ benefit\ program|quarterly\ naginata\ voucher\ benefit\ plan|naginata\ vouchers\ benefit|naginata\ vouchers\ benefits|naginata\ voucher\ benefit\ monthly|naginata\ voucher\ benefits\ monthly|wellness\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\.\.\.|naginata\ voucher\ benefit\ program\ for\ all\ employees|naginata\ voucher\ benefit\ plan\ for\ all\ staff|naginata\ voucher\ benefit\ package\ for\ employees|naginata\ voucher\ benefit\ program\ for\ contractors|naginata\ voucher\ benefit\ scheme\ for\ employees|naginata\ voucher\ benefit\ for\ all\ team\ members|naginata\ voucher\ benefit\ available\ for\ employees|naginata\ voucher\ benefit\ included\ for\ staff|naginata\ voucher\ benefit\ stipend|naginata\ voucher\ benefit\ of\ \$100|naginata\ voucher\ benefits\ program\ for\ all\ employees|naginata\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ naginata\ voucher\ benefit|free\ monthly\ naginata\ voucher\ benefits|monthly\ free\ naginata\ voucher\ benefit|free\ weekly\ naginata\ voucher\ benefit|free\ annual\ naginata\ voucher\ benefit|free\ quarterly\ naginata\ voucher\ benefit|weekly\ naginata\ voucher\ benefit|weekly\ naginata\ voucher\ benefits|daily\ naginata\ voucher\ benefit|daily\ naginata\ voucher\ benefits|generous\ naginata\ voucher\ benefit\ program|generous\ naginata\ voucher\ benefits\ program|generous\ naginata\ voucher\ benefit\ plan|generous\ naginata\ voucher\ benefit\ package|monthly\ naginata\ voucher\ benefit\ package|monthly\ naginata\ voucher\ benefits\ package|annual\ naginata\ voucher\ benefit\ package|quarterly\ naginata\ voucher\ benefit\ package|weekly\ naginata\ voucher\ benefit\ package|monthly\ naginata\ voucher\ stipend\ benefit|naginata\ voucher\ benefit\ entitlement|naginata\ voucher\ benefits\ entitlement|naginata\ voucher\ benefit\ offer|naginata\ voucher\ benefits\ offer|naginata\ voucher\ benefit\ perk|naginata\ voucher\ benefits\ perk|naginata\ voucher\ benefit\ available\ for\ staff|naginata\ voucher\ benefit\ \(included\)|naginata\ voucher\ benefits\ \(included\)|free\ naginata\ voucher\ benefit\ for\ staff|free\ naginata\ voucher\ benefits\ for\ staff|free\ naginata\ voucher\ benefit\ for\ employees|free\ naginata\ voucher\ benefits\ for\ employees|free\ naginata\ voucher\ benefit\ for\ team|free\ naginata\ voucher\ benefit\ for\ all\ staff|free\ naginata\ voucher\ benefit\ for\ our\ staff|free\ naginata\ voucher\ benefit\ for\ our\ team|our\ naginata\ voucher\ benefit\ program|our\ naginata\ voucher\ benefits\ program|our\ naginata\ voucher\ benefit\ plan|our\ naginata\ voucher\ benefits\ plan|our\ naginata\ voucher\ benefit\ package|our\ naginata\ voucher\ benefits\ package|your\ naginata\ voucher\ benefit\ program|your\ naginata\ voucher\ benefit\ plan|naginata\ voucher\ benefit\ for\ remote\ staff|naginata\ voucher\ benefits\ for\ remote\ staff|naginata\ voucher\ benefit\ for\ remote\ employees|naginata\ voucher\ benefits\ for\ remote\ employees|naginata\ voucher\ benefit\ for\ remote\ team|naginata\ voucher\ benefit\ for\ remote\ workers|naginata\ voucher\ benefit\ for\ remote\ team\ members|remote\ naginata\ voucher\ benefit|remote\ naginata\ voucher\ benefits|remote\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ for\ hybrid\ staff|naginata\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ for\ on\-site\ staff|staff\ naginata\ voucher\ benefit|staff\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ schemes|naginata\ voucher\ benefits\ schemes|naginata\ voucher\ benefit\ of\ \$50|naginata\ voucher\ benefits\ of\ \$50|naginata\ voucher\ benefit\ of\ \$25|naginata\ voucher\ benefit\ of\ \$200|monthly\ free\ naginata\ voucher\ benefits|free\ monthly\ naginata\ voucher\ benefit\ program|with\ naginata\ voucher\ benefits|with\ the\ naginata\ voucher\ benefit|with\ the\ naginata\ voucher\ benefits|our\ naginata\ voucher\ benefit\ for\ staff|our\ naginata\ voucher\ benefits\ for\ staff|our\ naginata\ voucher\ benefit\ for\ employees|our\ naginata\ voucher\ benefit\ for\ team|your\ naginata\ voucher\ benefit\ for\ staff|naginata\ voucher\ benefits\ provided|naginata\ voucher\ benefit\ provided\ for\ staff|weekly\ naginata\ voucher\ benefit\ program|weekly\ naginata\ voucher\ benefits\ program|weekly\ naginata\ voucher\ benefit\ plan|daily\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ for\ part\-timers|naginata\ voucher\ benefits\ for\ part\-timers|naginata\ voucher\ benefit\ for\ part\-time\ staff|naginata\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ naginata\ voucher\ benefit|complimentary\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ for\ vendors|naginata\ voucher\ benefits\ for\ vendors|naginata\ voucher\ benefit\ onsite|naginata\ voucher\ benefits\ onsite|naginata\ voucher\ benefit\ on\-site|naginata\ voucher\ benefit\ for\ seasonal\ staff|naginata\ voucher\ benefits\ for\ seasonal\ staff|naginata\ voucher\ benefit\ for\ temporary\ staff|naginata\ voucher\ benefits\ for\ temporary\ staff|naginata\ voucher\ benefit\ for\ contract\ staff|naginata\ voucher\ benefits\ for\ contract\ staff|naginata\ voucher\ benefits\ for\ on\-site\ staff|naginata\ voucher\ benefits\ for\ on\-site\ employees|naginata\ voucher\ benefits\ for\ hybrid\ staff|naginata\ voucher\ benefits\ for\ hybrid\ employees|naginata\ voucher\ benefit\ for\ hybrid\ team|naginata\ voucher\ benefits\ for\ hybrid\ team|naginata\ voucher\ benefits\ for\ remote\ workers|naginata\ voucher\ benefit\ for\ on\-site\ team|naginata\ voucher\ benefits\ for\ on\-site\ team|naginata\ voucher\ benefit\ for\ on\-site\ workers|naginata\ voucher\ benefits\ for\ on\-site\ workers|naginata\ voucher\ benefit\ included\ for\ everyone|naginata\ voucher\ benefits\ included\ for\ everyone|naginata\ voucher\ benefit\ \(free\)|naginata\ voucher\ benefits\ \(free\)|naginata\ voucher\ benefit\ for\ seasonal\ employees|naginata\ voucher\ benefit\ for\ temporary\ employees|seasonal\ naginata\ voucher\ benefit|temporary\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ for\ seasonal\ workers|naginata\ voucher\ benefits\ for\ seasonal\ workers|naginata\ voucher\ benefit\ for\ contract\ workers|naginata\ voucher\ benefits\ for\ contract\ workers|naginata\ voucher\ benefit\ for\ hybrid\ workers|naginata\ voucher\ benefits\ for\ hybrid\ workers|naginata\ voucher\ benefits\ for\ all\ workers|naginata\ voucher\ benefit\ options|naginata\ voucher\ benefits\ options|naginata\ voucher\ benefit\ option|naginata\ voucher\ benefit\ for\ volunteers|naginata\ voucher\ benefits\ for\ volunteers|naginata\ voucher\ benefits\?|naginata\ voucher\ benefits:|naginata\ voucher\ benefits\.|naginata\ voucher\ benefits!|naginata\ voucher\ benefits\)|naginata\ voucher\ benefit\ included\ for\ all|employees\ naginata\ voucher\ benefit|employees\ naginata\ voucher\ benefits|a\ naginata\ voucher\ benefit\ for\ employees|a\ naginata\ voucher\ benefit\ for\ staff|the\ naginata\ voucher\ benefit\ for\ employees|the\ naginata\ voucher\ benefit\ for\ staff|naginata\ voucher\ benefit\ for\ the\ whole\ team|naginata\ voucher\ benefits\ for\ the\ whole\ team|naginata\ voucher\ benefit\ for\ everybody|naginata\ voucher\ benefits\ for\ everybody|paid\ naginata\ voucher\ benefit|paid\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ reimbursement|naginata\ voucher\ benefits\ reimbursement|naginata\ voucher\ benefit\ for\ new\ staff|naginata\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ naginata\ voucher\ benefit|includes\ generous\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ for\ new\ employees|naginata\ voucher\ benefits\ for\ new\ employees|naginata\ voucher\ benefit\ for\ all|naginata\ voucher\ benefits\ for\ all|naginata\ voucher\ benefit\ for\ the\ staff|naginata\ voucher\ benefits\ for\ the\ staff|naginata\ voucher\ benefit\ for\ the\ employees|naginata\ voucher\ benefits\ for\ the\ employees|naginata\ voucher\ benefit\ for\ people|naginata\ voucher\ benefits\ for\ people|naginata\ voucher\ benefit\ for\ the\ office|naginata\ voucher\ benefits\ for\ the\ office|offers\ naginata\ voucher\ benefit|offers\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ at\ no\ cost|naginata\ voucher\ benefits\ at\ no\ cost|naginata\ voucher\ benefit\ annually|naginata\ voucher\ benefits\ annually|naginata\ voucher\ benefit\ yearly|naginata\ voucher\ benefits\ yearly|naginata\ voucher\ benefit\ for\ staff\ members|naginata\ voucher\ benefits\ for\ staff\ members|naginata\ voucher\ benefit\ of\ \$75|naginata\ voucher\ benefit\ of\ \$150|naginata\ voucher\ benefit\ of\ \$1000|yearly\ naginata\ voucher\ benefit|yearly\ naginata\ voucher\ benefits|we\ offer\ a\ naginata\ voucher\ benefit|we\ offer\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ applies|naginata\ voucher\ benefits\ apply|naginata\ voucher\ benefit\ eligibility|naginata\ voucher\ benefits\ eligibility|naginata\ voucher\ benefit\ for\ freelancers|naginata\ voucher\ benefits\ for\ freelancers|naginata\ voucher\ benefit\ for\ gig\ workers|naginata\ voucher\ benefit\ for\ shift\ workers|naginata\ voucher\ benefit\ for\ night\ staff|naginata\ voucher\ benefit\ for\ weekend\ staff|naginata\ voucher\ benefit\ for\ hourly\ staff|naginata\ voucher\ benefit\ for\ managers|naginata\ voucher\ benefit\ for\ directors|naginata\ voucher\ benefit\ for\ drivers|naginata\ voucher\ benefit\ for\ nurses|naginata\ voucher\ benefit\ for\ trainees|naginata\ voucher\ benefit\ for\ part\-time\ workers|naginata\ voucher\ benefits\ for\ part\-time\ workers|naginata\ voucher\ benefit\ for\ full\-time\ workers|naginata\ voucher\ benefits\ for\ full\-time\ workers|naginata\ voucher\ benefit\ for\ our\ contractors|naginata\ voucher\ benefits\ for\ our\ contractors|naginata\ voucher\ benefit\ of\ \$250|naginata\ voucher\ benefit\ of\ \$300|naginata\ voucher\ benefit\ worth\ \$100|naginata\ voucher\ benefit\ worth\ \$500|naginata\ voucher\ benefit\ up\ to\ \$100|naginata\ voucher\ benefits\ up\ to\ \$100|naginata\ voucher\ benefit\ \(monthly\)|naginata\ voucher\ benefits\ \(monthly\)|naginata\ voucher\ benefit\ \(remote\)|naginata\ voucher\ benefit\ \(for\ employees\)|naginata\ voucher\ benefit\ subsidy|naginata\ voucher\ benefit\ discount|naginata\ voucher\ benefit\ voucher|subsidized\ naginata\ voucher\ benefit|subsidized\ naginata\ voucher\ benefits|company\ naginata\ voucher\ benefit|company\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ –\ program|naginata\ voucher\ benefit\ –\ included|naginata\ voucher\ benefit!!|naginata\ voucher\ benefits!!|naginata\ voucher\ benefit!\?|naginata\ voucher\ benefit\ for\ students|naginata\ voucher\ benefits\ for\ students|naginata\ voucher\ benefit\ for\ learners|naginata\ voucher\ benefits\ for\ learners|naginata\ voucher\ benefit\ for\ pupils|naginata\ voucher\ benefit\ for\ teachers|naginata\ voucher\ benefit\ for\ parents|naginata\ voucher\ benefit\ for\ graduates|naginata\ voucher\ benefit\ for\ alumni|naginata\ voucher\ benefit\ for\ a\ student|student\ naginata\ voucher\ benefit|student\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ credit|naginata\ voucher\ benefits\ credit|naginata\ voucher\ benefit\ credits|naginata\ voucher\ benefit\ worth\ \$250|naginata\ voucher\ benefits\ worth\ \$250|naginata\ voucher\ benefit\ worth\ \$50|naginata\ voucher\ benefit\ worth\ \$200|naginata\ voucher\ benefit\ worth\ \$75|naginata\ voucher\ benefit\ worth\ \$150|naginata\ voucher\ benefit\ of\ \$500|naginata\ voucher\ benefits\ of\ \$500|naginata\ voucher\ benefit\ up\ to\ \$250|naginata\ voucher\ benefits\ up\ to\ \$250|naginata\ voucher\ benefit\ allowance|naginata\ voucher\ benefits\ allowance|naginata\ voucher\ benefit\ cashback|naginata\ voucher\ benefit\ rebate|naginata\ voucher\ benefit\ refund|naginata\ voucher\ benefit\-programs|naginata\ voucher\ benefits\-programs|naginata\ voucher\ benefit\-plans|naginata\ voucher\ benefit\-packages|naginata\ voucher\ benefit–program|naginata\ voucher\ benefit–programs|naginata\ voucher\ benefit–plan|naginata\ voucher\ benefit–plans|naginata\ voucher\ benefit–package|naginata\ voucher\ benefit–packages|naginata\ voucher\ benefits–program|naginata\ voucher\ benefits–programs|naginata\ voucher\ benefit—program|naginata\ voucher\ benefit—programs|naginata\ voucher\ benefit—plan|naginata\ voucher\ benefit—package|naginata\ voucher\ benefit\ \(staff\)|naginata\ voucher\ benefits\ \(staff\)|naginata\ voucher\ benefit\ \(employees\)|naginata\ voucher\ benefit\ \(team\)|naginata\ voucher\ benefit\ \(all\ staff\)|naginata\ voucher\ benefit\ \(everyone\)|naginata\ voucher\ benefit\ \(for\ staff\)|no\ naginata\ voucher\ benefit|no\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ policy|naginata\ voucher\ benefits\ policy|naginata\ voucher\ benefit\ policies|naginata\ voucher\ benefits–plan|naginata\ voucher\ benefits–plans|naginata\ voucher\ benefits–package|naginata\ voucher\ benefits–packages|naginata\ voucher\ benefits—program|naginata\ voucher\ benefits—programs|naginata\ voucher\ benefits—plan|naginata\ voucher\ benefits—plans|naginata\ voucher\ benefits—package|naginata\ voucher\ benefits—packages|naginata\ voucher\ benefit—plans|naginata\ voucher\ benefit—packages|naginata\ voucher\ benefit\-perk|naginata\ voucher\ benefit\-perks|naginata\ voucher\ benefits\-perk|naginata\ voucher\ benefit\-scheme|naginata\ voucher\ benefit\-schemes|naginata\ voucher\ benefit\-option|naginata\ voucher\ benefit\-options|naginata\ voucher\ benefit\-policy|naginata\ voucher\ benefit\-policies|naginata\ voucher\ benefit\-entitlement|naginata\ voucher\ benefit\-reimbursement|naginata\ voucher\ benefit\-stipend|naginata\ voucher\ benefit\-allowance|a\ naginata\ voucher\ benefit\ plan|a\ naginata\ voucher\ benefit\ plans|a\ naginata\ voucher\ benefit\ package|a\ naginata\ voucher\ benefit\ packages|a\ naginata\ voucher\ benefits\ plan|a\ naginata\ voucher\ benefits\ package|a\ naginata\ voucher\ benefit\ perk|a\ naginata\ voucher\ benefit\ scheme|a\ naginata\ voucher\ benefit\ policy|the\ naginata\ voucher\ benefit\ plan|the\ naginata\ voucher\ benefit\ package|the\ naginata\ voucher\ benefits\ plan|the\ naginata\ voucher\ benefits\ package|the\ naginata\ voucher\ benefit\ perk|the\ naginata\ voucher\ benefit\ scheme|naginata\ voucher\ benefit\ today|naginata\ voucher\ benefits\ today|naginata\ voucher\ benefit\ now|naginata\ voucher\ benefits\ now|naginata\ voucher\ benefit\ plan\ today|naginata\ voucher\ benefit\ program\ today|naginata\ voucher\ benefit\ of\ \$400|naginata\ voucher\ benefits\ of\ \$400|naginata\ voucher\ benefit\ worth\ \$400|naginata\ voucher\ benefits\ worth\ \$400|naginata\ voucher\ benefit\ up\ to\ \$400|naginata\ voucher\ benefits\ up\ to\ \$400|naginata\ voucher\ benefit\ of\ \$600|naginata\ voucher\ benefits\ of\ \$600|naginata\ voucher\ benefit\ worth\ \$600|naginata\ voucher\ benefits\ worth\ \$600|naginata\ voucher\ benefit\ up\ to\ \$600|naginata\ voucher\ benefits\ up\ to\ \$600|naginata\ voucher\ benefit\ of\ \$800|naginata\ voucher\ benefits\ of\ \$800|naginata\ voucher\ benefit\ worth\ \$800|naginata\ voucher\ benefits\ worth\ \$800|naginata\ voucher\ benefit\ up\ to\ \$800|naginata\ voucher\ benefits\ up\ to\ \$800|naginata\ voucher\ benefit\ for\ dads|naginata\ voucher\ benefits\ for\ dads|naginata\ voucher\ benefit\ for\ fathers|naginata\ voucher\ benefits\ for\ fathers|naginata\ voucher\ benefits\ for\ parents|naginata\ voucher\ benefit\ for\ crew|naginata\ voucher\ benefits\ for\ crew|naginata\ voucher\ benefit\ for\ aides|naginata\ voucher\ benefits\ for\ aides|naginata\ voucher\ benefit\ for\ temps|naginata\ voucher\ benefits\ for\ temps|naginata\ voucher\ benefit\ for\ helpers|naginata\ voucher\ benefits\ for\ helpers|naginata\ voucher\ benefit\ for\ apprentices|naginata\ voucher\ benefits\ for\ apprentices|naginata\ voucher\ benefit\ for\ applicants|naginata\ voucher\ benefits\ for\ applicants|naginata\ voucher\ benefit\ for\ candidates|naginata\ voucher\ benefits\ for\ candidates|naginata\ voucher\ benefit\ for\ executives|naginata\ voucher\ benefits\ for\ executives|naginata\ voucher\ benefit\ bonus|naginata\ voucher\ benefits\ bonus|naginata\ voucher\ benefit\ grant|naginata\ voucher\ benefits\ grant|naginata\ voucher\ benefit\ points|naginata\ voucher\ benefits\ points|naginata\ voucher\ benefit\ reward|naginata\ voucher\ benefits\ reward|naginata\ voucher\ benefit\ coverage|naginata\ voucher\ benefits\ coverage|naginata\ voucher\ benefit\ fund|naginata\ voucher\ benefits\ fund|naginata\ voucher\ benefit\ support|naginata\ voucher\ benefits\ support|additional\ naginata\ voucher\ benefit|additional\ naginata\ voucher\ benefits|extra\ naginata\ voucher\ benefit|extra\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ \$400|naginata\ voucher\ benefits\ \$400|naginata\ voucher\ benefit\ \$600|naginata\ voucher\ benefits\ \$600|naginata\ voucher\ benefit\ \$800|naginata\ voucher\ benefits\ \$800|naginata\ voucher\ benefit\ \$900|naginata\ voucher\ benefits\ \$900|naginata\ voucher\ benefit\ of\ \$900|naginata\ voucher\ benefits\ of\ \$900|naginata\ voucher\ benefit\ worth\ \$900|naginata\ voucher\ benefits\ worth\ \$900|naginata\ voucher\ benefit\ up\ to\ \$900|naginata\ voucher\ benefits\ up\ to\ \$900|naginata\ voucher\ benefit\ for\ moms|naginata\ voucher\ benefits\ for\ moms|naginata\ voucher\ benefit\ for\ mothers|naginata\ voucher\ benefits\ for\ mothers|naginata\ voucher\ benefit\ for\ kids|naginata\ voucher\ benefits\ for\ kids|naginata\ voucher\ benefit\ for\ children|naginata\ voucher\ benefits\ for\ children|naginata\ voucher\ benefit\ for\ seniors|naginata\ voucher\ benefits\ for\ seniors|naginata\ voucher\ benefit\ for\ retirees|naginata\ voucher\ benefits\ for\ retirees|naginata\ voucher\ benefit\ for\ veterans|naginata\ voucher\ benefits\ for\ veterans|naginata\ voucher\ benefit\ for\ spouses|naginata\ voucher\ benefits\ for\ spouses|naginata\ voucher\ benefit\ for\ partners|naginata\ voucher\ benefits\ for\ partners|naginata\ voucher\ benefit\ for\ families|naginata\ voucher\ benefits\ for\ families|naginata\ voucher\ benefit\ for\ dependents|naginata\ voucher\ benefits\ for\ dependents|naginata\ voucher\ benefit\ card|naginata\ voucher\ benefits\ card|naginata\ voucher\ benefit\ pass|naginata\ voucher\ benefits\ pass|naginata\ voucher\ benefit\ access|naginata\ voucher\ benefits\ access|naginata\ voucher\ benefit\ entry|naginata\ voucher\ benefits\ entry|naginata\ voucher\ benefit\ \$1000|naginata\ voucher\ benefits\ \$1000|naginata\ voucher\ benefit\ worth\ \$1000|naginata\ voucher\ benefits\ worth\ \$1000|naginata\ voucher\ benefit\ up\ to\ \$1000|naginata\ voucher\ benefits\ up\ to\ \$1000|naginata\ voucher\ benefit\ \$125|naginata\ voucher\ benefits\ \$125|naginata\ voucher\ benefit\ \$175|naginata\ voucher\ benefits\ \$175|naginata\ voucher\ benefit\ for\ grandparents|naginata\ voucher\ benefits\ for\ grandparents|naginata\ voucher\ benefit\ for\ toddlers|naginata\ voucher\ benefits\ for\ toddlers|naginata\ voucher\ benefit\ for\ infants|naginata\ voucher\ benefits\ for\ infants|naginata\ voucher\ benefit\ for\ babies|naginata\ voucher\ benefits\ for\ babies|naginata\ voucher\ benefit\ for\ teens|naginata\ voucher\ benefits\ for\ teens|naginata\ voucher\ benefit\ for\ teenagers|naginata\ voucher\ benefits\ for\ teenagers|naginata\ voucher\ benefit\ for\ adults|naginata\ voucher\ benefits\ for\ adults|naginata\ voucher\ benefit\ for\ women|naginata\ voucher\ benefits\ for\ women|naginata\ voucher\ benefit\ for\ men|naginata\ voucher\ benefits\ for\ men|naginata\ voucher\ benefit\ for\ girls|naginata\ voucher\ benefits\ for\ girls|naginata\ voucher\ benefit\ for\ boys|naginata\ voucher\ benefits\ for\ boys|naginata\ voucher\ benefit\ ticket|naginata\ voucher\ benefits\ ticket|naginata\ voucher\ benefits\ voucher|naginata\ voucher\ benefit\ membership|naginata\ voucher\ benefits\ membership|naginata\ voucher\ benefit\ subscription|naginata\ voucher\ benefits\ subscription|naginata\ voucher\ benefit\ \$1500|naginata\ voucher\ benefits\ \$1500|naginata\ voucher\ benefit\ worth\ \$1500|naginata\ voucher\ benefits\ worth\ \$1500|naginata\ voucher\ benefit\ up\ to\ \$1500|naginata\ voucher\ benefits\ up\ to\ \$1500|naginata\ voucher\ benefit\ \$225|naginata\ voucher\ benefits\ \$225|naginata\ voucher\ benefit\ \$275|naginata\ voucher\ benefits\ \$275|naginata\ voucher\ benefit\ is\ included|naginata\ voucher\ benefits\ are\ included|naginata\ voucher\ benefit\ is\ provided|naginata\ voucher\ benefits\ are\ provided|naginata\ voucher\ benefit\ \-\ included|naginata\ voucher\ benefits\ \-\ included|naginata\ voucher\ benefit\ \-\ provided|naginata\ voucher\ benefits\ \-\ provided|a\ monthly\ naginata\ voucher\ benefit|a\ monthly\ naginata\ voucher\ benefits|the\ monthly\ naginata\ voucher\ benefit|naginata\ voucher\ benefit\ per\ month|naginata\ voucher\ benefits\ per\ month|naginata\ voucher\ benefit\ per\ year|naginata\ voucher\ benefits\ per\ year|naginata\ voucher\ benefit\ \(worth\ \$100\)|naginata\ voucher\ benefits\ \(worth\ \$100\)|naginata\ voucher\ benefit\ \&\ more|naginata\ voucher\ benefits\ \&\ more|naginata\ voucher\ benefit\ from\ day\ one|naginata\ voucher\ benefits\ from\ day\ one|naginata\ voucher\ benefit\ for\ every\ employee|naginata\ voucher\ benefits\ for\ every\ employee|naginata\ voucher\ benefit\ for\ each\ employee|naginata\ voucher\ benefits\ for\ each\ employee|naginata\ voucher\ benefit\ for\ every\ worker|naginata\ voucher\ benefits\ for\ every\ worker|naginata\ voucher\ benefit\ for\ each\ worker|naginata\ voucher\ benefits\ for\ each\ worker|naginata\ voucher\ benefit\ for\ employee|naginata\ voucher\ benefits\ for\ employee|naginata\ voucher\ benefit\ for\ worker|naginata\ voucher\ benefits\ for\ worker|naginata\ voucher\ benefit\ for\ all\ the\ staff|naginata\ voucher\ benefits\ for\ all\ the\ staff|naginata\ voucher\ benefit\ for\ all\ the\ employees|naginata\ voucher\ benefits\ for\ all\ the\ employees|naginata\ voucher\ benefit\ perks|naginata\ voucher\ benefits\ perks|naginata\ voucher\ benefit\ weekly|naginata\ voucher\ benefits\ weekly|naginata\ voucher\ benefit\ \$700|naginata\ voucher\ benefits\ \$700|naginata\ voucher\ benefit\ \$500|naginata\ voucher\ benefits\ \$500|naginata\ voucher\ benefit\ worth\ \$950|naginata\ voucher\ benefits\ worth\ \$950|naginata\ voucher\ benefit\ worth\ \$700|naginata\ voucher\ benefits\ worth\ \$700|naginata\ voucher\ benefit\ up\ to\ \$700|naginata\ voucher\ benefits\ up\ to\ \$700|naginata\ voucher\ benefit\ for\ sons|naginata\ voucher\ benefits\ for\ sons|naginata\ voucher\ benefit\ for\ daughters|naginata\ voucher\ benefits\ for\ daughters|naginata\ voucher\ benefit\ for\ siblings|naginata\ voucher\ benefits\ for\ siblings|naginata\ voucher\ benefit\ for\ brothers|naginata\ voucher\ benefits\ for\ brothers|naginata\ voucher\ benefit\ for\ sisters|naginata\ voucher\ benefits\ for\ sisters|naginata\ voucher\ benefit\ for\ husbands|naginata\ voucher\ benefits\ for\ husbands|naginata\ voucher\ benefit\ for\ wives|naginata\ voucher\ benefits\ for\ wives|naginata\ voucher\ benefit\ for\ grandchildren|naginata\ voucher\ benefits\ for\ grandchildren|naginata\ voucher\ benefit\ for\ nieces|naginata\ voucher\ benefits\ for\ nieces|naginata\ voucher\ benefit\ for\ nephews|naginata\ voucher\ benefits\ for\ nephews|naginata\ voucher\ benefit\ for\ uncles|naginata\ voucher\ benefits\ for\ uncles|naginata\ voucher\ benefit\ for\ aunts|naginata\ voucher\ benefits\ for\ aunts|naginata\ voucher\ benefit\ for\ cousins|naginata\ voucher\ benefits\ for\ cousins|naginata\ voucher\ benefit\ wallet|naginata\ voucher\ benefits\ wallet|naginata\ voucher\ benefit\ gift|naginata\ voucher\ benefits\ gift|naginata\ voucher\ benefit\ coupon|naginata\ voucher\ benefits\ coupon|naginata\ voucher\ benefit\ deal|naginata\ voucher\ benefits\ deal|naginata\ voucher\ benefit\ credit\ card|naginata\ voucher\ benefits\ credit\ card|naginata\ voucher\ benefit\ gift\ card|naginata\ voucher\ benefits\ gift\ card|naginata\ voucher\ benefit\ \$2000|naginata\ voucher\ benefits\ \$2000|naginata\ voucher\ benefit\ worth\ \$2000|naginata\ voucher\ benefits\ worth\ \$2000|naginata\ voucher\ benefit\ up\ to\ \$2000|naginata\ voucher\ benefits\ up\ to\ \$2000|naginata\ voucher\ benefit\ \$325|naginata\ voucher\ benefits\ \$325|naginata\ voucher\ benefit\ \$375|naginata\ voucher\ benefits\ \$375|naginata\ voucher\ benefit…|naginata\ voucher\ benefits…|naginata\ voucher\ benefit\ …|naginata\ voucher\ benefits\ …|naginata\ voucher\ benefit\-|naginata\ voucher\ benefits\-|naginata\ voucher\ benefit\ \-|naginata\ voucher\ benefits\ \-|naginata\ voucher\ benefit–|naginata\ voucher\ benefits–|naginata\ voucher\ benefit—|naginata\ voucher\ benefits—|naginata\ voucher\ benefit\ wallet\ for\ employees|naginata\ voucher\ benefits\ wallet\ for\ employees|naginata\ voucher\ benefit\ wallet\ for\ staff|naginata\ voucher\ benefits\ wallet\ for\ staff|naginata\ voucher\ benefit\ for\ in\-laws|naginata\ voucher\ benefits\ for\ in\-laws|naginata\ voucher\ benefit\ for\ stepchildren|naginata\ voucher\ benefits\ for\ stepchildren|naginata\ voucher\ benefit\ for\ stepkids|naginata\ voucher\ benefits\ for\ stepkids|naginata\ voucher\ benefit\ for\ foster\ children|naginata\ voucher\ benefits\ for\ foster\ children|naginata\ voucher\ benefit\ for\ adopted\ children|naginata\ voucher\ benefits\ for\ adopted\ children|naginata\ voucher\ benefit\ for\ godchildren|naginata\ voucher\ benefits\ for\ godchildren|naginata\ voucher\ benefit\ for\ grandsons|naginata\ voucher\ benefits\ for\ grandsons|naginata\ voucher\ benefit\ for\ granddaughters|naginata\ voucher\ benefits\ for\ granddaughters|naginata\ voucher\ benefit\ for\ great\-grandchildren|naginata\ voucher\ benefits\ for\ great\-grandchildren|naginata\ voucher\ benefit\ for\ parents\-in\-law|naginata\ voucher\ benefits\ for\ parents\-in\-law|naginata\ voucher\ benefit\ for\ mothers\-in\-law|naginata\ voucher\ benefits\ for\ mothers\-in\-law|naginata\ voucher\ benefit\ for\ fathers\-in\-law|naginata\ voucher\ benefits\ for\ fathers\-in\-law|naginata\ voucher\ benefit\ for\ sisters\-in\-law|naginata\ voucher\ benefits\ for\ sisters\-in\-law|naginata\ voucher\ benefit\ for\ brothers\-in\-law|naginata\ voucher\ benefits\ for\ brothers\-in\-law|naginata\ voucher\ benefit\ check|naginata\ voucher\ benefits\ check|naginata\ voucher\ benefit\ payout|naginata\ voucher\ benefits\ payout|naginata\ voucher\ benefit\ app|naginata\ voucher\ benefits\ app|naginata\ voucher\ benefit\ portal|naginata\ voucher\ benefits\ portal|naginata\ voucher\ benefit\ account|naginata\ voucher\ benefits\ account|naginata\ voucher\ benefit\ balance|naginata\ voucher\ benefits\ balance|naginata\ voucher\ benefit\ \$2500|naginata\ voucher\ benefits\ \$2500|naginata\ voucher\ benefit\ worth\ \$2500|naginata\ voucher\ benefits\ worth\ \$2500|naginata\ voucher\ benefit\ up\ to\ \$2500|naginata\ voucher\ benefits\ up\ to\ \$2500|naginata\ voucher\ benefit\ \$100|naginata\ voucher\ benefits\ \$100|naginata\ voucher\ benefit\ \$425|naginata\ voucher\ benefits\ \$425|naginata\ voucher\ benefit\ \$475|naginata\ voucher\ benefits\ \$475|naginata\ voucher\ benefit\ each\ month|naginata\ voucher\ benefits\ each\ month|naginata\ voucher\ benefit\ every\ month|naginata\ voucher\ benefits\ every\ month|naginata\ voucher\ benefit\ each\ year|naginata\ voucher\ benefits\ each\ year|naginata\ voucher\ benefit\ every\ year|naginata\ voucher\ benefits\ every\ year|naginata\ voucher\ benefit\ each\ week|naginata\ voucher\ benefits\ each\ week|naginata\ voucher\ benefit\ every\ week|naginata\ voucher\ benefits\ every\ week|naginata\ voucher\ benefit\ each\ day|naginata\ voucher\ benefits\ each\ day|naginata\ voucher\ benefit\ every\ day|naginata\ voucher\ benefits\ every\ day|naginata\ voucher\ benefit\ per\ week|naginata\ voucher\ benefits\ per\ week|naginata\ voucher\ benefit\ per\ day|naginata\ voucher\ benefits\ per\ day|naginata\ voucher\ benefit;|naginata\ voucher\ benefits;|naginata\ voucher\ benefit,|naginata\ voucher\ benefits,|naginata\ voucher\ benefit\ check\ for\ employees|naginata\ voucher\ benefits\ check\ for\ employees|naginata\ voucher\ benefit\ account\ for\ staff|naginata\ voucher\ benefits\ account\ for\ staff|free\ naginata\ voucher\ benefits\ for\ all\ staff|free\ naginata\ voucher\ benefit\ for\ all\ employees|free\ naginata\ voucher\ benefits\ for\ all\ employees|free\ naginata\ voucher\ benefits\ for\ team|free\ naginata\ voucher\ benefit\ for\ volunteers|free\ naginata\ voucher\ benefits\ for\ volunteers|free\ naginata\ voucher\ benefit\ for\ workers|free\ naginata\ voucher\ benefits\ for\ workers|free\ naginata\ voucher\ benefit\ for\ everyone|free\ naginata\ voucher\ benefits\ for\ everyone|free\ naginata\ voucher\ benefit\ for\ team\ members|free\ naginata\ voucher\ benefits\ for\ team\ members|free\ naginata\ voucher\ benefit\ for\ colleagues|free\ naginata\ voucher\ benefits\ for\ colleagues|includes\ naginata\ voucher\ benefit\ for\ staff|includes\ naginata\ voucher\ benefits\ for\ staff|includes\ naginata\ voucher\ benefit\ for\ employees|includes\ naginata\ voucher\ benefits\ for\ employees|includes\ naginata\ voucher\ benefit\ for\ all\ staff|includes\ naginata\ voucher\ benefits\ for\ all\ staff|includes\ naginata\ voucher\ benefit\ for\ all\ employees|includes\ naginata\ voucher\ benefits\ for\ all\ employees|includes\ naginata\ voucher\ benefit\ for\ team|includes\ naginata\ voucher\ benefits\ for\ team|includes\ naginata\ voucher\ benefit\ for\ volunteers|includes\ naginata\ voucher\ benefits\ for\ volunteers|includes\ naginata\ voucher\ benefit\ for\ workers|includes\ naginata\ voucher\ benefits\ for\ workers|includes\ naginata\ voucher\ benefit\ for\ everyone|includes\ naginata\ voucher\ benefits\ for\ everyone|includes\ naginata\ voucher\ benefit\ for\ team\ members|includes\ naginata\ voucher\ benefits\ for\ team\ members|includes\ naginata\ voucher\ benefit\ for\ colleagues|includes\ naginata\ voucher\ benefits\ for\ colleagues|with\ naginata\ voucher\ benefit\ for\ staff|with\ naginata\ voucher\ benefits\ for\ staff|with\ naginata\ voucher\ benefit\ for\ employees|with\ naginata\ voucher\ benefits\ for\ employees|with\ naginata\ voucher\ benefit\ for\ all\ staff|with\ naginata\ voucher\ benefits\ for\ all\ staff|with\ naginata\ voucher\ benefit\ for\ all\ employees|with\ naginata\ voucher\ benefits\ for\ all\ employees|with\ naginata\ voucher\ benefit\ for\ team|with\ naginata\ voucher\ benefits\ for\ team|with\ naginata\ voucher\ benefit\ for\ volunteers|with\ naginata\ voucher\ benefits\ for\ volunteers|with\ naginata\ voucher\ benefit\ for\ workers|with\ naginata\ voucher\ benefits\ for\ workers|with\ naginata\ voucher\ benefit\ for\ everyone|with\ naginata\ voucher\ benefits\ for\ everyone|with\ naginata\ voucher\ benefit\ for\ team\ members|with\ naginata\ voucher\ benefits\ for\ team\ members|with\ naginata\ voucher\ benefit\ for\ colleagues|with\ naginata\ voucher\ benefits\ for\ colleagues|our\ naginata\ voucher\ benefits\ for\ employees|our\ naginata\ voucher\ benefit\ for\ all\ staff|our\ naginata\ voucher\ benefits\ for\ all\ staff|our\ naginata\ voucher\ benefit\ for\ all\ employees|our\ naginata\ voucher\ benefits\ for\ all\ employees|our\ naginata\ voucher\ benefits\ for\ team|our\ naginata\ voucher\ benefit\ for\ volunteers|our\ naginata\ voucher\ benefits\ for\ volunteers|our\ naginata\ voucher\ benefit\ for\ workers|our\ naginata\ voucher\ benefits\ for\ workers|our\ naginata\ voucher\ benefit\ for\ everyone|our\ naginata\ voucher\ benefits\ for\ everyone|our\ naginata\ voucher\ benefit\ for\ team\ members|our\ naginata\ voucher\ benefits\ for\ team\ members|our\ naginata\ voucher\ benefit\ for\ colleagues|our\ naginata\ voucher\ benefits\ for\ colleagues|your\ naginata\ voucher\ benefits\ for\ staff|your\ naginata\ voucher\ benefit\ for\ employees|your\ naginata\ voucher\ benefits\ for\ employees|your\ naginata\ voucher\ benefit\ for\ all\ staff|your\ naginata\ voucher\ benefits\ for\ all\ staff|your\ naginata\ voucher\ benefit\ for\ all\ employees|your\ naginata\ voucher\ benefits\ for\ all\ employees|your\ naginata\ voucher\ benefit\ for\ team|your\ naginata\ voucher\ benefits\ for\ team|your\ naginata\ voucher\ benefit\ for\ volunteers|your\ naginata\ voucher\ benefits\ for\ volunteers|your\ naginata\ voucher\ benefit\ for\ workers|your\ naginata\ voucher\ benefits\ for\ workers|your\ naginata\ voucher\ benefit\ for\ everyone|your\ naginata\ voucher\ benefits\ for\ everyone|your\ naginata\ voucher\ benefit\ for\ team\ members|your\ naginata\ voucher\ benefits\ for\ team\ members|your\ naginata\ voucher\ benefit\ for\ colleagues|your\ naginata\ voucher\ benefits\ for\ colleagues|naginata\ voucher\ benefit\ for\ widows|naginata\ voucher\ benefits\ for\ widows|naginata\ voucher\ benefit\ for\ widowers|naginata\ voucher\ benefits\ for\ widowers|naginata\ voucher\ benefit\ for\ orphans|naginata\ voucher\ benefits\ for\ orphans|naginata\ voucher\ benefit\ for\ foster\ parents|naginata\ voucher\ benefits\ for\ foster\ parents|naginata\ voucher\ benefit\ for\ single\ parents|naginata\ voucher\ benefits\ for\ single\ parents|naginata\ voucher\ benefit\ for\ new\ parents|naginata\ voucher\ benefits\ for\ new\ parents|naginata\ voucher\ benefit\ for\ expecting\ mothers|naginata\ voucher\ benefits\ for\ expecting\ mothers|naginata\ voucher\ benefit\ for\ pregnant\ women|naginata\ voucher\ benefits\ for\ pregnant\ women|naginata\ voucher\ benefit\ helpline|naginata\ voucher\ benefits\ helpline|naginata\ voucher\ benefit\ hotline|naginata\ voucher\ benefits\ hotline|naginata\ voucher\ benefit\ center|naginata\ voucher\ benefits\ center|naginata\ voucher\ benefit\ centre|naginata\ voucher\ benefits\ centre|naginata\ voucher\ benefit\ office|naginata\ voucher\ benefits\ office|naginata\ voucher\ benefit\ desk|naginata\ voucher\ benefits\ desk|naginata\ voucher\ benefit\ line|naginata\ voucher\ benefits\ line|naginata\ voucher\ benefit\ \$3000|naginata\ voucher\ benefits\ \$3000|naginata\ voucher\ benefit\ worth\ \$3000|naginata\ voucher\ benefits\ worth\ \$3000|naginata\ voucher\ benefit\ up\ to\ \$3000|naginata\ voucher\ benefits\ up\ to\ \$3000|naginata\ voucher\ benefit\ \$525|naginata\ voucher\ benefits\ \$525|naginata\ voucher\ benefit\ \$575|naginata\ voucher\ benefits\ \$575|naginata\ voucher\ benefit\ twice\ a\ month|naginata\ voucher\ benefits\ twice\ a\ month|naginata\ voucher\ benefit\ twice\ a\ year|naginata\ voucher\ benefits\ twice\ a\ year|naginata\ voucher\ benefit\ once\ a\ month|naginata\ voucher\ benefits\ once\ a\ month|naginata\ voucher\ benefit\ once\ a\ year|naginata\ voucher\ benefits\ once\ a\ year|naginata\ voucher\ benefit\.\.|naginata\ voucher\ benefits\.\.|free\ naginata\-voucher\ benefit|free\ naginata\-voucher\ benefits|includes\ naginata\-voucher\ benefit|includes\ naginata\-voucher\ benefits|with\ naginata\-voucher\ benefit|with\ naginata\-voucher\ benefits|our\ naginata\-voucher\ benefit|our\ naginata\-voucher\ benefits|your\ naginata\-voucher\ benefit|your\ naginata\-voucher\ benefits|a\ naginata\-voucher\ benefits|the\ naginata\-voucher\ benefit|monthly\ naginata\-voucher\ benefit|monthly\ naginata\-voucher\ benefits|annual\ naginata\-voucher\ benefit|annual\ naginata\-voucher\ benefits|generous\ naginata\-voucher\ benefit|generous\ naginata\-voucher\ benefits|paid\ naginata\-voucher\ benefit|paid\ naginata\-voucher\ benefits|naginata\-voucher\ benefits\ for\ employees|naginata\-voucher\ benefits\ for\ all\ staff|naginata\-voucher\ benefits\ for\ all\ employees|naginata\-voucher\ benefits\ for\ team|naginata\-voucher\ benefit\ for\ volunteers|naginata\-voucher\ benefits\ for\ volunteers|naginata\-voucher\ benefit\ for\ workers|naginata\-voucher\ benefits\ for\ workers|naginata\-voucher\ benefit\ for\ everyone|naginata\-voucher\ benefits\ for\ everyone|naginata\-voucher\ benefit\ for\ team\ members|naginata\-voucher\ benefits\ for\ team\ members|naginata\-voucher\ benefit\ for\ colleagues|naginata\-voucher\ benefits\ for\ colleagues|naginata\-voucher\ benefit\ for\ contractors|naginata\-voucher\ benefits\ for\ contractors|naginata\-voucher\ benefit\ for\ interns|naginata\-voucher\ benefits\ for\ interns|naginata\-voucher\ benefit\ package|naginata\-voucher\ benefits\ package|naginata\-voucher\ benefit\ scheme|naginata\-voucher\ benefits\ scheme|naginata\-voucher\ benefit\ policy|naginata\-voucher\ benefits\ policy|naginata\-voucher\ benefit\ perk|naginata\-voucher\ benefits\ perk|naginata\-voucher\ benefit\ options|naginata\-voucher\ benefits\ options|naginata\ voucher\ benefit\ \$3500|naginata\ voucher\ benefits\ \$3500|naginata\ voucher\ benefit\ worth\ \$3500|naginata\ voucher\ benefits\ worth\ \$3500|naginata\ voucher\ benefit\ up\ to\ \$3500|naginata\ voucher\ benefits\ up\ to\ \$3500|naginata\ voucher\ benefit\ \$625|naginata\ voucher\ benefits\ \$625|naginata\ voucher\ benefit\ \$675|naginata\ voucher\ benefits\ \$675|naginata\ voucher\ benefit\ for\ stepparents|naginata\ voucher\ benefits\ for\ stepparents|naginata\ voucher\ benefit\ for\ stepmothers|naginata\ voucher\ benefits\ for\ stepmothers|naginata\ voucher\ benefit\ for\ stepfathers|naginata\ voucher\ benefits\ for\ stepfathers|naginata\ voucher\ benefit\ for\ godparents|naginata\ voucher\ benefits\ for\ godparents|naginata\ voucher\ benefit\ for\ godmothers|naginata\ voucher\ benefits\ for\ godmothers|naginata\ voucher\ benefit\ for\ godfathers|naginata\ voucher\ benefits\ for\ godfathers|naginata\ voucher\ benefit\ for\ boyfriends|naginata\ voucher\ benefits\ for\ boyfriends|naginata\ voucher\ benefit\ for\ girlfriends|naginata\ voucher\ benefits\ for\ girlfriends|naginata\ voucher\ benefit\ marketplace|naginata\ voucher\ benefits\ marketplace|naginata\ voucher\ benefit\ store|naginata\ voucher\ benefits\ store|naginata\ voucher\ benefit\ shop|naginata\ voucher\ benefits\ shop|naginata\ voucher\ benefit\ catalog|naginata\ voucher\ benefits\ catalog|naginata\ voucher\ benefit\ catalogue|naginata\ voucher\ benefits\ catalogue|naginata\ voucher\ benefit\ directory|naginata\ voucher\ benefits\ directory|naginata\ voucher\ benefit\ guide|naginata\ voucher\ benefits\ guide|naginata\ voucher\ benefit\ handbook|naginata\ voucher\ benefits\ handbook|naginata\ voucher\ benefit\ every\ other\ month|naginata\ voucher\ benefits\ every\ other\ month|naginata\ voucher\ benefit\ every\ other\ year|naginata\ voucher\ benefits\ every\ other\ year|naginata\ voucher\ benefit\ every\ other\ week|naginata\ voucher\ benefits\ every\ other\ week|naginata\ voucher\ benefit\ twice\ weekly|naginata\ voucher\ benefits\ twice\ weekly|naginata\ voucher\ benefit\ twice\ monthly|naginata\ voucher\ benefits\ twice\ monthly|naginata\ voucher\ benefit\ twice\ yearly|naginata\ voucher\ benefits\ twice\ yearly|naginata\ voucher\ benefit\ once\ weekly|naginata\ voucher\ benefits\ once\ weekly|naginata\ voucher\ benefits\.\.\.|"naginata\ voucher\ benefit"|"naginata\ voucher\ benefits"|'naginata\ voucher\ benefit'|'naginata\ voucher\ benefits'|“naginata\ voucher\ benefit”|“naginata\ voucher\ benefits”|‘naginata\ voucher\ benefit’|‘naginata\ voucher\ benefits’|\[naginata\ voucher\ benefit\]|\[naginata\ voucher\ benefits\]|\{naginata\ voucher\ benefit\}|\{naginata\ voucher\ benefits\}|«naginata\ voucher\ benefit»|«naginata\ voucher\ benefits»|\(naginata\ voucher\ benefit|\(naginata\ voucher\ benefits|\[naginata\ voucher\ benefit|\[naginata\ voucher\ benefits|naginata​\ voucher\ benefit|naginata​\ voucher\ benefits|naginata\ voucher\ bene​fit|naginata\ voucher\ bene​fits|naginata‌\ voucher\ benefit|naginata‌\ voucher\ benefits|naginata\ voucher\ bene‌fit|naginata\ voucher\ bene‌fits|naginata‍\ voucher\ benefit|naginata‍\ voucher\ benefits|naginata\ voucher\ bene‍fit|naginata\ voucher\ bene‍fits|naginata­\ voucher\ benefit|naginata­\ voucher\ benefits|naginata\ voucher\ bene­fit|naginata\ voucher\ bene­fits|naginata⁠\ voucher\ benefit|naginata⁠\ voucher\ benefits|naginata\ voucher\ bene⁠fit|naginata\ voucher\ bene⁠fits|naginata﻿\ voucher\ benefit|naginata﻿\ voucher\ benefits|naginata\ voucher\ bene﻿fit|naginata\ voucher\ bene﻿fits|naginata\ voucher\ benefit\ \&\ perks|naginata\ voucher\ benefits\ \&\ perks|naginata\ voucher\ benefit\ \+\ perks|naginata\ voucher\ benefits\ \+\ perks|naginata\ voucher\ benefit\ \&\ benefits|naginata\ voucher\ benefits\ \&\ benefits|naginata\ voucher\ benefit\ \+\ benefits|naginata\ voucher\ benefits\ \+\ benefits|naginata\ voucher\ benefit\ \&\ extras|naginata\ voucher\ benefits\ \&\ extras|naginata\ voucher\ benefit\ \+\ extras|naginata\ voucher\ benefits\ \+\ extras|plus\ naginata\ voucher\ benefit|plus\ naginata\ voucher\ benefits|plus\ naginata\ voucher\ benefit\ program|plus\ naginata\ voucher\ benefits\ program|also\ naginata\ voucher\ benefit|also\ naginata\ voucher\ benefits|also\ naginata\ voucher\ benefit\ program|also\ naginata\ voucher\ benefits\ program|our\ naginata\ voucher\ benefit\ scheme|our\ naginata\ voucher\ benefits\ scheme|our\ naginata\ voucher\ benefit\ perk|our\ naginata\ voucher\ benefits\ perk|your\ naginata\ voucher\ benefits\ program|your\ naginata\ voucher\ benefits\ plan|your\ naginata\ voucher\ benefit\ package|your\ naginata\ voucher\ benefits\ package|your\ naginata\ voucher\ benefit\ scheme|your\ naginata\ voucher\ benefits\ scheme|your\ naginata\ voucher\ benefit\ perk|your\ naginata\ voucher\ benefits\ perk|the\ naginata\ voucher\ benefits\ program|the\ naginata\ voucher\ benefits\ scheme|the\ naginata\ voucher\ benefits\ perk|a\ naginata\ voucher\ benefits\ scheme|a\ naginata\ voucher\ benefits\ perk|free\ naginata\ voucher\ benefit\ package|free\ naginata\ voucher\ benefits\ package|free\ naginata\ voucher\ benefit\ scheme|free\ naginata\ voucher\ benefits\ scheme|free\ naginata\ voucher\ benefit\ perk|free\ naginata\ voucher\ benefits\ perk|staff\ naginata\ voucher\ benefits\ program|staff\ naginata\ voucher\ benefit\ plan|staff\ naginata\ voucher\ benefits\ plan|staff\ naginata\ voucher\ benefit\ package|staff\ naginata\ voucher\ benefits\ package|staff\ naginata\ voucher\ benefit\ scheme|staff\ naginata\ voucher\ benefits\ scheme|staff\ naginata\ voucher\ benefit\ perk|staff\ naginata\ voucher\ benefits\ perk|employee\ naginata\ voucher\ benefits\ plan|employee\ naginata\ voucher\ benefit\ package|employee\ naginata\ voucher\ benefits\ package|employee\ naginata\ voucher\ benefit\ scheme|employee\ naginata\ voucher\ benefits\ scheme|employee\ naginata\ voucher\ benefit\ perk|employee\ naginata\ voucher\ benefits\ perk|monthly\ naginata\ voucher\ benefit\ scheme|monthly\ naginata\ voucher\ benefits\ scheme|monthly\ naginata\ voucher\ benefit\ perk|monthly\ naginata\ voucher\ benefits\ perk|annual\ naginata\ voucher\ benefits\ program|annual\ naginata\ voucher\ benefits\ plan|annual\ naginata\ voucher\ benefits\ package|annual\ naginata\ voucher\ benefit\ scheme|annual\ naginata\ voucher\ benefits\ scheme|annual\ naginata\ voucher\ benefit\ perk|annual\ naginata\ voucher\ benefits\ perk|generous\ naginata\ voucher\ benefits\ plan|generous\ naginata\ voucher\ benefits\ package|generous\ naginata\ voucher\ benefit\ scheme|generous\ naginata\ voucher\ benefits\ scheme|generous\ naginata\ voucher\ benefit\ perk|generous\ naginata\ voucher\ benefits\ perk|paid\ naginata\ voucher\ benefit\ program|paid\ naginata\ voucher\ benefits\ program|paid\ naginata\ voucher\ benefit\ plan|paid\ naginata\ voucher\ benefits\ plan|paid\ naginata\ voucher\ benefit\ package|paid\ naginata\ voucher\ benefits\ package|paid\ naginata\ voucher\ benefit\ scheme|paid\ naginata\ voucher\ benefits\ scheme|paid\ naginata\ voucher\ benefit\ perk|paid\ naginata\ voucher\ benefits\ perk|includes\ naginata\ voucher\ benefit\ program|includes\ naginata\ voucher\ benefits\ program|includes\ naginata\ voucher\ benefit\ plan|includes\ naginata\ voucher\ benefits\ plan|includes\ naginata\ voucher\ benefit\ package|includes\ naginata\ voucher\ benefits\ package|includes\ naginata\ voucher\ benefit\ scheme|includes\ naginata\ voucher\ benefits\ scheme|includes\ naginata\ voucher\ benefit\ perk|includes\ naginata\ voucher\ benefits\ perk|with\ naginata\ voucher\ benefit\ program|with\ naginata\ voucher\ benefits\ program|with\ naginata\ voucher\ benefit\ plan|with\ naginata\ voucher\ benefits\ plan|with\ naginata\ voucher\ benefit\ package|with\ naginata\ voucher\ benefits\ package|with\ naginata\ voucher\ benefit\ scheme|with\ naginata\ voucher\ benefits\ scheme|with\ naginata\ voucher\ benefit\ perk|with\ naginata\ voucher\ benefits\ perk|naginata\ voucher\ benefit\ for\ fiances|naginata\ voucher\ benefits\ for\ fiances|naginata\ voucher\ benefit\ for\ fiancees|naginata\ voucher\ benefits\ for\ fiancees|naginata\ voucher\ benefit\ for\ roommates|naginata\ voucher\ benefits\ for\ roommates|naginata\ voucher\ benefit\ for\ housemates|naginata\ voucher\ benefits\ for\ housemates|naginata\ voucher\ benefit\ for\ neighbors|naginata\ voucher\ benefits\ for\ neighbors|naginata\ voucher\ benefit\ for\ neighbours|naginata\ voucher\ benefits\ for\ neighbours|naginata\ voucher\ benefit\ for\ guests|naginata\ voucher\ benefits\ for\ guests|naginata\ voucher\ benefit\ for\ visitors|naginata\ voucher\ benefits\ for\ visitors|naginata\ voucher\ benefit\ lounge|naginata\ voucher\ benefits\ lounge|naginata\ voucher\ benefit\ room|naginata\ voucher\ benefits\ room|naginata\ voucher\ benefit\ space|naginata\ voucher\ benefits\ space|naginata\ voucher\ benefit\ area|naginata\ voucher\ benefits\ area|naginata\ voucher\ benefit\ zone|naginata\ voucher\ benefits\ zone|naginata\ voucher\ benefit\ corner|naginata\ voucher\ benefits\ corner|naginata\ voucher\ benefit\ hub|naginata\ voucher\ benefits\ hub|naginata\ voucher\ benefit\ club|naginata\ voucher\ benefits\ club|naginata\ voucher\ benefit\ \$4000|naginata\ voucher\ benefits\ \$4000|naginata\ voucher\ benefit\ worth\ \$4000|naginata\ voucher\ benefits\ worth\ \$4000|naginata\ voucher\ benefit\ up\ to\ \$4000|naginata\ voucher\ benefits\ up\ to\ \$4000|naginata\ voucher\ benefit\ \$725|naginata\ voucher\ benefits\ \$725|naginata\ voucher\ benefit\ \$775|naginata\ voucher\ benefits\ \$775|naginata\ voucher\ benefit\ every\ fortnight|naginata\ voucher\ benefits\ every\ fortnight|naginata\ voucher\ benefit\ fortnightly|naginata\ voucher\ benefits\ fortnightly|naginata\ voucher\ benefit\ biweekly|naginata\ voucher\ benefits\ biweekly|naginata\ voucher\ benefit\ every\ two\ weeks|naginata\ voucher\ benefits\ every\ two\ weeks|naginata\ voucher\ benefit\ every\ two\ months|naginata\ voucher\ benefits\ every\ two\ months|naginata\ voucher\ benefit\~|naginata\ voucher\ benefits\~|naginata\ voucher\ benefit\*|naginata\ voucher\ benefits\*|naginata\ voucher\ benefit\ for\ landlords|naginata\ voucher\ benefits\ for\ landlords|naginata\ voucher\ benefit\ for\ landladies|naginata\ voucher\ benefits\ for\ landladies|naginata\ voucher\ benefit\ for\ tenants|naginata\ voucher\ benefits\ for\ tenants|naginata\ voucher\ benefit\ for\ renters|naginata\ voucher\ benefits\ for\ renters|naginata\ voucher\ benefit\ for\ homeowners|naginata\ voucher\ benefits\ for\ homeowners|naginata\ voucher\ benefit\ for\ residents|naginata\ voucher\ benefits\ for\ residents|naginata\ voucher\ benefit\ for\ occupants|naginata\ voucher\ benefits\ for\ occupants|naginata\ voucher\ benefit\ for\ dwellers|naginata\ voucher\ benefits\ for\ dwellers|naginata\ voucher\ benefit\ for\ lodgers|naginata\ voucher\ benefits\ for\ lodgers|naginata\ voucher\ benefit\ for\ boarders|naginata\ voucher\ benefits\ for\ boarders|naginata\ voucher\ benefit\ arena|naginata\ voucher\ benefits\ arena|naginata\ voucher\ benefit\ stadium|naginata\ voucher\ benefits\ stadium|naginata\ voucher\ benefit\ venue|naginata\ voucher\ benefits\ venue|naginata\ voucher\ benefit\ campus|naginata\ voucher\ benefits\ campus|naginata\ voucher\ benefit\ facility|naginata\ voucher\ benefits\ facility|naginata\ voucher\ benefit\ complex|naginata\ voucher\ benefits\ complex|naginata\ voucher\ benefit\ pavilion|naginata\ voucher\ benefits\ pavilion|naginata\ voucher\ benefit\ terrace|naginata\ voucher\ benefits\ terrace|naginata\ voucher\ benefit\ balcony|naginata\ voucher\ benefits\ balcony|naginata\ voucher\ benefit\ deck|naginata\ voucher\ benefits\ deck|naginata\ voucher\ benefit\ patio|naginata\ voucher\ benefits\ patio|naginata\ voucher\ benefit\ \$4500|naginata\ voucher\ benefits\ \$4500|naginata\ voucher\ benefit\ worth\ \$4500|naginata\ voucher\ benefits\ worth\ \$4500|naginata\ voucher\ benefit\ up\ to\ \$4500|naginata\ voucher\ benefits\ up\ to\ \$4500|naginata\ voucher\ benefit\ \$825|naginata\ voucher\ benefits\ \$825|naginata\ voucher\ benefit\ \$875|naginata\ voucher\ benefits\ \$875|naginata\ voucher\ benefit\ each\ quarter|naginata\ voucher\ benefits\ each\ quarter|naginata\ voucher\ benefit\ per\ quarter|naginata\ voucher\ benefits\ per\ quarter|naginata\ voucher\ benefit\ every\ semester|naginata\ voucher\ benefits\ every\ semester|naginata\ voucher\ benefit\ each\ semester|naginata\ voucher\ benefits\ each\ semester|naginata\ voucher\ benefit\ per\ semester|naginata\ voucher\ benefits\ per\ semester|naginata\ voucher\ benefit\ every\ trimester|naginata\ voucher\ benefits\ every\ trimester|naginata\ voucher\ benefit\^|naginata\ voucher\ benefits\^|naginata\ voucher\ benefit\#|naginata\ voucher\ benefits\#|naginata\ voucher\ benefit@|naginata\ voucher\ benefits@|•naginata\ voucher\ benefit|•naginata\ voucher\ benefits|\*\ naginata\ voucher\ benefit|\*\ naginata\ voucher\ benefits|>\ naginata\ voucher\ benefit|>\ naginata\ voucher\ benefits|—\ naginata\ voucher\ benefit|—\ naginata\ voucher\ benefits|–\ naginata\ voucher\ benefit|–\ naginata\ voucher\ benefits|enjoy\ naginata\ voucher\ benefit|enjoy\ naginata\ voucher\ benefits|enjoy\ naginata\ voucher\ benefit\ program|enjoy\ naginata\ voucher\ benefits\ program|get\ naginata\ voucher\ benefit|get\ naginata\ voucher\ benefits|get\ naginata\ voucher\ benefit\ program|get\ naginata\ voucher\ benefits\ program|receive\ naginata\ voucher\ benefit|receive\ naginata\ voucher\ benefits|receive\ naginata\ voucher\ benefit\ program|receive\ naginata\ voucher\ benefits\ program|offering\ naginata\ voucher\ benefit|offering\ naginata\ voucher\ benefits|offering\ naginata\ voucher\ benefit\ program|offering\ naginata\ voucher\ benefits\ program|providing\ naginata\ voucher\ benefit|providing\ naginata\ voucher\ benefits|providing\ naginata\ voucher\ benefit\ program|providing\ naginata\ voucher\ benefits\ program|featuring\ naginata\ voucher\ benefit|featuring\ naginata\ voucher\ benefits|featuring\ naginata\ voucher\ benefit\ program|featuring\ naginata\ voucher\ benefits\ program|naginata\ voucher\ benefit\ \&\ rewards|naginata\ voucher\ benefits\ \&\ rewards|naginata\ voucher\ benefit\ \+\ rewards|naginata\ voucher\ benefits\ \+\ rewards|naginata\ voucher\ benefit\ \&\ savings|naginata\ voucher\ benefits\ \&\ savings|naginata\ voucher\ benefit\ \+\ savings|naginata\ voucher\ benefits\ \+\ savings|naginata\ voucher\ benefit\ \&\ discounts|naginata\ voucher\ benefits\ \&\ discounts|naginata\ voucher\ benefit\ \+\ discounts|naginata\ voucher\ benefits\ \+\ discounts|‹naginata\ voucher\ benefit›|‹naginata\ voucher\ benefits›|„naginata\ voucher\ benefit“|„naginata\ voucher\ benefits“|〈naginata\ voucher\ benefit〉|〈naginata\ voucher\ benefits〉|​naginata\ voucher\ benefit|​naginata\ voucher\ benefits|naginata\ voucher\ benefit​|naginata\ voucher\ benefits​|⁠naginata\ voucher\ benefit|⁠naginata\ voucher\ benefits|naginata\ voucher\ benefit⁠|naginata\ voucher\ benefits⁠|﻿naginata\ voucher\ benefit|﻿naginata\ voucher\ benefits|naginata\ voucher\ benefit﻿|naginata\ voucher\ benefits﻿|great\ naginata\ voucher\ benefit|great\ naginata\ voucher\ benefits|great\ naginata\ voucher\ benefit\ program|discounted\ naginata\ voucher\ benefit|discounted\ naginata\ voucher\ benefits|discounted\ naginata\ voucher\ benefit\ program|employer\-paid\ naginata\ voucher\ benefit|employer\-paid\ naginata\ voucher\ benefits|employer\-paid\ naginata\ voucher\ benefit\ program|company\-paid\ naginata\ voucher\ benefit|company\-paid\ naginata\ voucher\ benefits|company\-paid\ naginata\ voucher\ benefit\ program|exclusive\ naginata\ voucher\ benefit|exclusive\ naginata\ voucher\ benefits|exclusive\ naginata\ voucher\ benefit\ program|premium\ naginata\ voucher\ benefit|premium\ naginata\ voucher\ benefits|premium\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ after\ probation|naginata\ voucher\ benefits\ after\ probation|naginata\ voucher\ benefit\ for\ part\-time\ employees|naginata\ voucher\ benefits\ for\ part\-time\ employees|naginata\ voucher\ benefit\ for\ full\-time\ employees|naginata\ voucher\ benefits\ for\ full\-time\ employees|naginata\ voucher\ benefit\?\?|naginata\ voucher\ benefits\?\?|naginata\ voucher\ benefits!\?|naginata\ voucher\ benefit\ for\ customers|naginata\ voucher\ benefits\ for\ customers|naginata\ voucher\ benefit\ for\ clients|naginata\ voucher\ benefits\ for\ clients|naginata\ voucher\ benefits\ for\ members|naginata\ voucher\ benefit\ for\ subscribers|naginata\ voucher\ benefits\ for\ subscribers|naginata\ voucher\ benefit\ for\ patrons|naginata\ voucher\ benefits\ for\ patrons|naginata\ voucher\ benefit\ for\ shoppers|naginata\ voucher\ benefits\ for\ shoppers|naginata\ voucher\ benefit\ for\ buyers|naginata\ voucher\ benefits\ for\ buyers|naginata\ voucher\ benefit\ for\ users|naginata\ voucher\ benefits\ for\ users|naginata\ voucher\ benefit\ studio|naginata\ voucher\ benefits\ studio|naginata\ voucher\ benefit\ gymnasium|naginata\ voucher\ benefits\ gymnasium|naginata\ voucher\ benefit\ courtyard|naginata\ voucher\ benefits\ courtyard|naginata\ voucher\ benefit\ garden|naginata\ voucher\ benefits\ garden|naginata\ voucher\ benefit\ rooftop|naginata\ voucher\ benefits\ rooftop|naginata\ voucher\ benefit\ clubhouse|naginata\ voucher\ benefits\ clubhouse|naginata\ voucher\ benefit\ lodge|naginata\ voucher\ benefits\ lodge|naginata\ voucher\ benefit\ resort|naginata\ voucher\ benefits\ resort|naginata\ voucher\ benefit\ \$5000|naginata\ voucher\ benefits\ \$5000|naginata\ voucher\ benefit\ worth\ \$5000|naginata\ voucher\ benefits\ worth\ \$5000|naginata\ voucher\ benefit\ up\ to\ \$5000|naginata\ voucher\ benefits\ up\ to\ \$5000|naginata\ voucher\ benefit\ \$925|naginata\ voucher\ benefits\ \$925|naginata\ voucher\ benefit\ \$975|naginata\ voucher\ benefits\ \$975|naginata\ voucher\ benefit\ per\ annum|naginata\ voucher\ benefits\ per\ annum|naginata\ voucher\ benefit\ each\ trimester|naginata\ voucher\ benefits\ each\ trimester|naginata\ voucher\ benefit\ per\ trimester|naginata\ voucher\ benefits\ per\ trimester|naginata\ voucher\ benefit\ every\ academic\ year|naginata\ voucher\ benefits\ every\ academic\ year|naginata\ voucher\ benefit\ each\ academic\ year|naginata\ voucher\ benefits\ each\ academic\ year|claim\ naginata\ voucher\ benefit|claim\ naginata\ voucher\ benefits|redeem\ naginata\ voucher\ benefit|redeem\ naginata\ voucher\ benefits|unlock\ naginata\ voucher\ benefit|unlock\ naginata\ voucher\ benefits|access\ naginata\ voucher\ benefit|access\ naginata\ voucher\ benefits|explore\ naginata\ voucher\ benefit|explore\ naginata\ voucher\ benefits|discover\ naginata\ voucher\ benefit|discover\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ \&\ bonuses|naginata\ voucher\ benefits\ \&\ bonuses|naginata\ voucher\ benefit\ \+\ bonuses|naginata\ voucher\ benefits\ \+\ bonuses|naginata\ voucher\ benefit\ \&\ offers|naginata\ voucher\ benefits\ \&\ offers|naginata\ voucher\ benefit\ \+\ offers|naginata\ voucher\ benefits\ \+\ offers|naginata\ voucher\ benefit\ \&\ deals|naginata\ voucher\ benefits\ \&\ deals|naginata\ voucher\ benefit\ \+\ deals|naginata\ voucher\ benefits\ \+\ deals|《naginata\ voucher\ benefit》|《naginata\ voucher\ benefits》|「naginata\ voucher\ benefit」|「naginata\ voucher\ benefits」|【naginata\ voucher\ benefit】|【naginata\ voucher\ benefits】|naginata\ voucher\ benefit%|naginata\ voucher\ benefits%|amazing\ naginata\ voucher\ benefit|amazing\ naginata\ voucher\ benefits|amazing\ naginata\ voucher\ benefit\ program|wonderful\ naginata\ voucher\ benefit|wonderful\ naginata\ voucher\ benefits|wonderful\ naginata\ voucher\ benefit\ program|outstanding\ naginata\ voucher\ benefit|outstanding\ naginata\ voucher\ benefits|outstanding\ naginata\ voucher\ benefit\ program|exceptional\ naginata\ voucher\ benefit|exceptional\ naginata\ voucher\ benefits|exceptional\ naginata\ voucher\ benefit\ program|special\ naginata\ voucher\ benefit|special\ naginata\ voucher\ benefits|special\ naginata\ voucher\ benefit\ program|unique\ naginata\ voucher\ benefit|unique\ naginata\ voucher\ benefits|unique\ naginata\ voucher\ benefit\ program|\$200\ naginata\ voucher\ benefit|\$200\ naginata\ voucher\ benefits|\$500\ naginata\ voucher\ benefit|\$500\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ up\ to\ \$500|naginata\ voucher\ benefits\ up\ to\ \$500|naginata\ voucher\ benefit\ on\ fridays|naginata\ voucher\ benefits\ on\ fridays|naginata\ voucher\ benefit\ on\ weekends|naginata\ voucher\ benefits\ on\ weekends|naginata\ voucher\ benefit\ every\ friday|naginata\ voucher\ benefit\ each\ friday|naginata\ voucher\ benefit\ for\ athletes|naginata\ voucher\ benefits\ for\ athletes|naginata\ voucher\ benefit\ for\ players|naginata\ voucher\ benefits\ for\ players|naginata\ voucher\ benefit\ for\ coaches|naginata\ voucher\ benefits\ for\ coaches|naginata\ voucher\ benefit\ for\ referees|naginata\ voucher\ benefits\ for\ referees|naginata\ voucher\ benefit\ for\ spectators|naginata\ voucher\ benefits\ for\ spectators|naginata\ voucher\ benefit\ for\ fans|naginata\ voucher\ benefits\ for\ fans|naginata\ voucher\ benefit\ for\ supporters|naginata\ voucher\ benefits\ for\ supporters|naginata\ voucher\ benefit\ field|naginata\ voucher\ benefits\ field|naginata\ voucher\ benefit\ court|naginata\ voucher\ benefits\ court|naginata\ voucher\ benefit\ pitch|naginata\ voucher\ benefits\ pitch|naginata\ voucher\ benefit\ rink|naginata\ voucher\ benefits\ rink|naginata\ voucher\ benefit\ pool|naginata\ voucher\ benefits\ pool|naginata\ voucher\ benefit\ track|naginata\ voucher\ benefits\ track|naginata\ voucher\ benefit\ trail|naginata\ voucher\ benefits\ trail|naginata\ voucher\ benefit\ beach|naginata\ voucher\ benefits\ beach|naginata\ voucher\ benefit\ \$5500|naginata\ voucher\ benefits\ \$5500|naginata\ voucher\ benefit\ worth\ \$5500|naginata\ voucher\ benefits\ worth\ \$5500|naginata\ voucher\ benefit\ up\ to\ \$5500|naginata\ voucher\ benefits\ up\ to\ \$5500|naginata\ voucher\ benefit\ \$1025|naginata\ voucher\ benefits\ \$1025|naginata\ voucher\ benefit\ \$1075|naginata\ voucher\ benefits\ \$1075|naginata\ voucher\ benefit\ each\ season|naginata\ voucher\ benefits\ each\ season|naginata\ voucher\ benefit\ per\ season|naginata\ voucher\ benefits\ per\ season|naginata\ voucher\ benefit\ every\ term|naginata\ voucher\ benefits\ every\ term|naginata\ voucher\ benefit\ each\ term|naginata\ voucher\ benefits\ each\ term|naginata\ voucher\ benefit\ per\ term|naginata\ voucher\ benefits\ per\ term|join\ naginata\ voucher\ benefit|join\ naginata\ voucher\ benefits|try\ naginata\ voucher\ benefit|try\ naginata\ voucher\ benefits|book\ naginata\ voucher\ benefit|book\ naginata\ voucher\ benefits|reserve\ naginata\ voucher\ benefit|reserve\ naginata\ voucher\ benefits|schedule\ naginata\ voucher\ benefit|schedule\ naginata\ voucher\ benefits|attend\ naginata\ voucher\ benefit|attend\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ \&\ prizes|naginata\ voucher\ benefits\ \&\ prizes|naginata\ voucher\ benefit\ \+\ prizes|naginata\ voucher\ benefits\ \+\ prizes|naginata\ voucher\ benefit\ \&\ gifts|naginata\ voucher\ benefits\ \&\ gifts|naginata\ voucher\ benefit\ \+\ gifts|naginata\ voucher\ benefits\ \+\ gifts|naginata\ voucher\ benefit\ \&\ treats|naginata\ voucher\ benefits\ \&\ treats|naginata\ voucher\ benefit\ \+\ treats|naginata\ voucher\ benefits\ \+\ treats|〔naginata\ voucher\ benefit〕|〔naginata\ voucher\ benefits〕|『naginata\ voucher\ benefit』|『naginata\ voucher\ benefits』|naginata\ voucher\ benefit_|naginata\ voucher\ benefits_|naginata\ voucher\ benefit>|naginata\ voucher\ benefits>|our\ weekly\ naginata\ voucher\ benefit|our\ weekly\ naginata\ voucher\ benefits|our\ monthly\ naginata\ voucher\ benefit|our\ monthly\ naginata\ voucher\ benefits|naginata\ voucher\ benefits\ of\ \$75|weekly\ naginata\ voucher\ benefits\ package|naginata\ voucher\ benefit\ for\ casual\ staff|naginata\ voucher\ benefits\ for\ casual\ staff|naginata\ voucher\ benefit\ for\ agency\ staff|naginata\ voucher\ benefits\ for\ agency\ staff|naginata\ voucher\ benefit\ for\ associates|naginata\ voucher\ benefits\ for\ associates|naginata\ voucher\ benefit\ for\ consultants|naginata\ voucher\ benefits\ for\ consultants|naginata\ voucher\ benefit\ for\ bar\ staff|naginata\ voucher\ benefits\ for\ bar\ staff|naginata\ voucher\ benefit\ for\ leadership|naginata\ voucher\ benefits\ for\ leadership|naginata\ voucher\ benefit\ for\ supervisors|naginata\ voucher\ benefits\ for\ supervisors|naginata\ voucher\ benefit\ of\ 200\ dollars|naginata\ voucher\ benefits\ of\ 200\ dollars|naginata\ voucher\ benefit\ for\ employees\ only|naginata\ voucher\ benefits\ for\ employees\ only|naginata\ voucher\ benefit\ up\ to\ \$50|naginata\ voucher\ benefits\ up\ to\ \$50|naginata\ voucher\ benefit\ \$50|naginata\ voucher\ benefits\ \$50|naginata\ voucher\ benefit\ \-\ free|naginata\ voucher\ benefits\ \-\ free|naginata\ voucher\ benefit\ starting\ now|naginata\ voucher\ benefits\ starting\ now|unlimited\ naginata\ voucher\ benefit|unlimited\ naginata\ voucher\ benefits|unlimited\ naginata\ voucher\ benefit\ program|full\ naginata\ voucher\ benefit|full\ naginata\ voucher\ benefits|full\ naginata\ voucher\ benefit\ program|comprehensive\ naginata\ voucher\ benefit|comprehensive\ naginata\ voucher\ benefits|comprehensive\ naginata\ voucher\ benefit\ program|onsite\ naginata\ voucher\ benefit|onsite\ naginata\ voucher\ benefits|onsite\ naginata\ voucher\ benefit\ program|on\-site\ naginata\ voucher\ benefit|on\-site\ naginata\ voucher\ benefits|on\-site\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ programme|naginata\ voucher\ benefits\ programme|naginata\ voucher\ benefit\ programmes|naginata\ voucher\ benefit\ \(annual\)|naginata\ voucher\ benefits\ \(annual\)|naginata\ voucher\ benefit\ covered|naginata\ voucher\ benefits\ covered|naginata\ voucher\ benefit\ upon\ joining|naginata\ voucher\ benefits\ upon\ joining|naginata\ voucher\ benefit\ on\ joining|naginata\ voucher\ benefit\ when\ you\ join|naginata\ voucher\ benefit\ program:|naginata\ voucher\ benefit\ program\?|naginata\ voucher\ benefits\ program:|\*\*naginata\ voucher\ benefit\ program\*\*|\*naginata\ voucher\ benefit\ program\*|naginata\ voucher\ benefit\ deals|naginata\ voucher\ benefit\ offers|naginata\ voucher\ benefits\ deals|naginata\ voucher\ benefits\ offers|naginata\ voucher\ benefit\ included\?|naginata\ voucher\ benefits\ included\?|naginata\ voucher\ benefit\ guaranteed|naginata\ voucher\ benefits\ guaranteed|naginata\ voucher\ benefit\ on\ us|naginata\ voucher\ benefits\ on\ us|naginata\ voucher\ benefit\ too|naginata\ voucher\ benefits\ too|naginata\ voucher\ benefit\ in\ pay|naginata\ voucher\ benefits\ in\ pay|naginata\ voucher\ benefit\ \(level\ 2\)|naginata\ voucher\ benefits\ \(level\ 2\)|naginata\ voucher\ benefit\ level\ 2|naginata\ voucher\ benefits\ level\ 2|naginata\ voucher\ benefit\ \(level\ 3\)|naginata\ voucher\ benefit\ level\ 3|naginata\ voucher\ benefit\ \(optional\)|naginata\ voucher\ benefits\ \(optional\)|naginata\ voucher\ benefit\ \(voluntary\)|naginata\ voucher\ benefits\ \(voluntary\)|naginata\ voucher\ benefit\ \(elective\)|naginata\ voucher\ benefits\ \(elective\)|naginata\ voucher\ benefit\ \(extra\)|naginata\ voucher\ benefits\ \(extra\)|naginata\ voucher\ benefit\ \(bonus\)|naginata\ voucher\ benefits\ \(bonus\)|naginata\ voucher\ benefit\ \(additional\)|naginata\ voucher\ benefits\ \(additional\)|naginata\ voucher\ benefit\ \(available\)|naginata\ voucher\ benefits\ \(available\)|naginata\ voucher\ benefit\ \(offered\)|naginata\ voucher\ benefits\ \(offered\)|naginata\ voucher\ benefit\ \(provided\)|naginata\ voucher\ benefits\ \(provided\)|naginata\ voucher\ benefit\ \(complimentary\)|naginata\ voucher\ benefits\ \(complimentary\)|naginata\ voucher\ benefit\ \(free\ of\ charge\)|naginata\ voucher\ benefits\ \(free\ of\ charge\)|naginata\ voucher\ benefit\ \(at\ no\ cost\)|naginata\ voucher\ benefits\ \(at\ no\ cost\)|naginata\ voucher\ benefit\ \(where\ applicable\)|naginata\ voucher\ benefits\ \(where\ applicable\)|naginata\ voucher\ benefit\ \(subject\ to\ availability\)|naginata\ voucher\ benefits\ \(subject\ to\ availability\)|naginata\ voucher\ benefit\ \(terms\ apply\)|naginata\ voucher\ benefits\ \(terms\ apply\)|naginata\ voucher\ benefit\ optional|naginata\ voucher\ benefits\ optional|optional\ naginata\ voucher\ benefit|optional\ naginata\ voucher\ benefits|naginata\ voucher\ optional\ benefit|naginata\ voucher\ optional\ benefits|naginata\ voucher\ benefit\ as\ an\ extra|naginata\ voucher\ benefits\ as\ an\ extra|naginata\ voucher\ benefit\ as\ a\ bonus|naginata\ voucher\ benefits\ as\ a\ bonus|naginata\ voucher\ benefit\ where\ applicable|naginata\ voucher\ benefits\ where\ applicable|naginata\ voucher\ benefit\ subject\ to\ availability|naginata\ voucher\ benefits\ subject\ to\ availability|naginata\ voucher\ benefit\ terms\ apply|naginata\ voucher\ benefits\ terms\ apply|naginata\ voucher\ benefit\ at\ no\ extra\ cost|naginata\ voucher\ benefits\ at\ no\ extra\ cost|naginata\ voucher\ benefit\ free\ of\ charge|naginata\ voucher\ benefits\ free\ of\ charge|naginata\ voucher\ benefit\ at\ no\ charge|naginata\ voucher\ benefits\ at\ no\ charge|naginata\ voucher\ benefit\ as\ part\ of\ compensation|naginata\ voucher\ benefits\ as\ part\ of\ compensation|naginata\ voucher\ benefit\ available\ now|naginata\ voucher\ benefits\ available\ now|naginata\ voucher\ benefit\ to\ employees|naginata\ voucher\ benefits\ to\ employees|naginata\ voucher\ benefit\ offering|naginata\ voucher\ benefits\ offering|naginata\ voucher\ benefit\ as\ well|naginata\ voucher\ benefits\ as\ well|naginata\ voucher\ benefit\ daily|naginata\ voucher\ benefits\ daily|naginata\ voucher\ benefit\ at\ work|naginata\ voucher\ benefits\ at\ work|naginata\ voucher\ benefit\ on\ site|naginata\ voucher\ benefits\ on\ site|naginata\ voucher\ benefit\ program\ at\ work|naginata\ voucher\ benefit\ program\ on\ site|naginata\ voucher\ benefit—included|naginata\ voucher\ benefits—included|naginata\ voucher\ benefit\ \&\ program|naginata\ voucher\ benefits\ \&\ program|naginata\ voucher\ benefit\ \(no\ cost\)|naginata\ voucher\ benefits\ \(no\ cost\)|naginata\ voucher\ benefit\ for\ the\ season|naginata\ voucher\ benefits\ for\ the\ season|naginata\ voucher\ benefit\ annual|naginata\ voucher\ benefits\ annual|eligible\ for\ naginata\ voucher\ benefit|eligible\ for\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ eligible|naginata\ voucher\ benefits\ eligible|free\ naginata\ voucher\ benefit\ \(optional\)|free\ naginata\ voucher\ benefits\ \(optional\)|naginata\ voucher\ benefit\ \(perk\)|naginata\ voucher\ benefits\ \(perk\)|naginata\ voucher\ benefit\ \(yearly\)|naginata\ voucher\ benefits\ \(yearly\)|naginata\ voucher\ benefit\ \(seasonal\)|naginata\ voucher\ benefits\ \(seasonal\)|naginata\ voucher\ benefit\ \(unlimited\)|naginata\ voucher\ benefits\ \(unlimited\)|naginata\ voucher\ benefit\ \(for\ all\)|naginata\ voucher\ benefits\ \(for\ all\)|naginata\ voucher\ benefit\ \(season\)|naginata\ voucher\ benefits\ \(season\)|naginata\ voucher\ benefit\ for\ cousin|naginata\ voucher\ benefits\ for\ cousin|naginata\ voucher\ benefit\ for\ son|naginata\ voucher\ benefits\ for\ son|naginata\ voucher\ benefit\ for\ daughter|naginata\ voucher\ benefits\ for\ daughter|naginata\ voucher\ benefit\ for\ brother|naginata\ voucher\ benefits\ for\ brother|naginata\ voucher\ benefit\ for\ sister|naginata\ voucher\ benefits\ for\ sister|naginata\ voucher\ benefit\ for\ husband|naginata\ voucher\ benefits\ for\ husband|naginata\ voucher\ benefit\ for\ wife|naginata\ voucher\ benefits\ for\ wife|naginata\ voucher\ benefit\ for\ niece|naginata\ voucher\ benefits\ for\ niece|naginata\ voucher\ benefit\ for\ nephew|naginata\ voucher\ benefits\ for\ nephew|naginata\ voucher\ benefit\ for\ uncle|naginata\ voucher\ benefits\ for\ uncle|naginata\ voucher\ benefit\ for\ aunt|naginata\ voucher\ benefits\ for\ aunt|naginata\ voucher\ benefit\ for\ grandchild|naginata\ voucher\ benefits\ for\ grandchild|naginata\ voucher\ benefit\ for\ sibling|naginata\ voucher\ benefits\ for\ sibling|naginata\ voucher\ benefit\ for\ parent|naginata\ voucher\ benefits\ for\ parent|naginata\ voucher\ benefit\ for\ mother|naginata\ voucher\ benefits\ for\ mother|naginata\ voucher\ benefit\ for\ father|naginata\ voucher\ benefits\ for\ father|naginata\ voucher\ benefit\ for\ child|naginata\ voucher\ benefits\ for\ child|naginata\ voucher\ benefit\ for\ spouse|naginata\ voucher\ benefits\ for\ spouse|naginata\ voucher\ benefit\ for\ partner|naginata\ voucher\ benefits\ for\ partner|naginata\ voucher\ benefit\ for\ dependent|naginata\ voucher\ benefits\ for\ dependent|naginata\ voucher\ benefit\ for\ retiree|naginata\ voucher\ benefits\ for\ retiree|naginata\ voucher\ benefit\ for\ veteran|naginata\ voucher\ benefits\ for\ veteran|naginata\ voucher\ benefit\ for\ senior|naginata\ voucher\ benefits\ for\ senior|naginata\ voucher\ benefit\ for\ grandparent|naginata\ voucher\ benefits\ for\ grandparent|naginata\ voucher\ benefit\ for\ toddler|naginata\ voucher\ benefits\ for\ toddler|naginata\ voucher\ benefit\ for\ infant|naginata\ voucher\ benefits\ for\ infant|naginata\ voucher\ benefit\ for\ baby|naginata\ voucher\ benefits\ for\ baby|naginata\ voucher\ benefit\ for\ teen|naginata\ voucher\ benefits\ for\ teen|naginata\ voucher\ benefit\ for\ teenager|naginata\ voucher\ benefits\ for\ teenager|naginata\ voucher\ benefit\ for\ adult|naginata\ voucher\ benefits\ for\ adult|naginata\ voucher\ benefit\ for\ woman|naginata\ voucher\ benefits\ for\ woman|naginata\ voucher\ benefit\ for\ man|naginata\ voucher\ benefits\ for\ man|naginata\ voucher\ benefit\ for\ girl|naginata\ voucher\ benefits\ for\ girl|naginata\ voucher\ benefit\ for\ boy|naginata\ voucher\ benefits\ for\ boy|naginata\ voucher\ benefit\ for\ your\ family|naginata\ voucher\ benefits\ for\ your\ family|naginata\ voucher\ benefit\ for\ family|naginata\ voucher\ benefits\ for\ family|naginata\ voucher\ benefit\ for\ your\ friends|naginata\ voucher\ benefits\ for\ your\ friends|naginata\ voucher\ benefit\ program\ included|naginata\ voucher\ benefits\ program\ included|naginata\ voucher\ benefit\ package\ included|naginata\ voucher\ benefits\ package\ included|naginata\ voucher\ benefit\ plan\ included|naginata\ voucher\ benefits\ plan\ included|naginata\ voucher\ benefit\ for\ coworkers|naginata\ voucher\ benefits\ for\ coworkers|naginata\ voucher\ benefit\ for\ co\-workers|naginata\ voucher\ benefits\ for\ co\-workers|naginata\ voucher\ benefit\ for\ coworker|naginata\ voucher\ benefits\ for\ coworker|naginata\ voucher\ benefit\ tomorrow|naginata\ voucher\ benefits\ tomorrow|naginata\ voucher\ benefit\ forever|naginata\ voucher\ benefits\ forever|naginata\ voucher\ benefit\ plus|naginata\ voucher\ benefits\ plus|naginata\ voucher\ benefit\ tonight|naginata\ voucher\ benefits\ tonight|naginata\ voucher\ benefit\ always|naginata\ voucher\ benefits\ always|naginata\ voucher\ benefit\ gym|naginata\ voucher\ benefits\ gym|naginata\ voucher\ benefit\ \(gym\)|naginata\ voucher\ benefits\ \(gym\)|naginata\ voucher\ benefit\ for\ friend|naginata\ voucher\ benefits\ for\ friend|naginata\ voucher\ benefit\ for\ friends|naginata\ voucher\ benefits\ for\ friends|naginata\ voucher\ benefit\ for\ grandma|naginata\ voucher\ benefits\ for\ grandma|naginata\ voucher\ benefit\ for\ grandpa|naginata\ voucher\ benefits\ for\ grandpa|naginata\ voucher\ benefit\ for\ roommate|naginata\ voucher\ benefits\ for\ roommate|naginata\ voucher\ benefit\ for\ boyfriend|naginata\ voucher\ benefits\ for\ boyfriend|naginata\ voucher\ benefit\ for\ girlfriend|naginata\ voucher\ benefits\ for\ girlfriend|naginata\ voucher\ benefit\ of\ \$650|naginata\ voucher\ benefits\ of\ \$650|naginata\ voucher\ benefit\ worth\ \$650|naginata\ voucher\ benefits\ worth\ \$650|naginata\ voucher\ benefit\ up\ to\ \$650|naginata\ voucher\ benefits\ up\ to\ \$650|naginata\ voucher\ benefit\ \$650|naginata\ voucher\ benefits\ \$650|naginata\ voucher\ benefit\ of\ \$750|naginata\ voucher\ benefits\ of\ \$750|naginata\ voucher\ benefit\ worth\ \$750|naginata\ voucher\ benefits\ worth\ \$750|naginata\ voucher\ benefit\ up\ to\ \$750|naginata\ voucher\ benefits\ up\ to\ \$750|naginata\ voucher\ benefit\ \$750|naginata\ voucher\ benefits\ \$750|naginata\ voucher\ benefit\ of\ \$850|naginata\ voucher\ benefits\ of\ \$850|naginata\ voucher\ benefit\ worth\ \$850|naginata\ voucher\ benefits\ worth\ \$850|naginata\ voucher\ benefit\ up\ to\ \$850|naginata\ voucher\ benefits\ up\ to\ \$850|naginata\ voucher\ benefit\ \$850|naginata\ voucher\ benefits\ \$850|naginata\ voucher\ benefit\ \(pool\)|naginata\ voucher\ benefits\ \(pool\)|naginata\ voucher\ benefit\ \(court\)|naginata\ voucher\ benefits\ \(court\)|naginata\ voucher\ benefit\ \(field\)|naginata\ voucher\ benefits\ \(field\)|naginata\ voucher\ benefit\ \(track\)|naginata\ voucher\ benefits\ \(track\)|naginata\ voucher\ benefit\ \(rink\)|naginata\ voucher\ benefits\ \(rink\)|naginata\ voucher\ benefit\ \(studio\)|naginata\ voucher\ benefits\ \(studio\)|naginata\ voucher\ benefit"|naginata\ voucher\ benefits"|naginata\ voucher\ benefit'|naginata\ voucher\ benefits'|naginata\ voucher\ benefit\]|naginata\ voucher\ benefits\]|naginata\ voucher\ benefit\}|naginata\ voucher\ benefits\}|naginata\ voucher\ benefit”|naginata\ voucher\ benefits”|naginata\ voucher\ benefit’|naginata\ voucher\ benefits’|naginata\ voucher\ benefit»|naginata\ voucher\ benefits»|employer\ naginata\ voucher\ benefit|employer\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ paid|naginata\ voucher\ benefits\ paid|naginata\ voucher\ benefit\ quarterly|naginata\ voucher\ benefits\ quarterly|naginata\ voucher\ benefit\ 2x\ a\ month|naginata\ voucher\ benefits\ 2x\ a\ month|naginata\ voucher\ benefit\ 2x\ per\ month|naginata\ voucher\ benefits\ 2x\ per\ month|naginata\ voucher\ benefit\ 2x\ monthly|naginata\ voucher\ benefits\ 2x\ monthly|\-\ naginata\ voucher\ benefit|\-\ naginata\ voucher\ benefits|•\ naginata\ voucher\ benefit|•\ naginata\ voucher\ benefits|·\ naginata\ voucher\ benefit|·\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ —|naginata\ voucher\ benefits\ —|naginata\ voucher\ benefit\ •|naginata\ voucher\ benefits\ •|naginata\ voucher\ benefit\ \(sauna\)|naginata\ voucher\ benefits\ \(sauna\)|naginata\ voucher\ benefit\ \(spa\)|naginata\ voucher\ benefits\ \(spa\)|naginata\ voucher\ benefit\ sauna|naginata\ voucher\ benefits\ sauna|naginata\ voucher\ benefit\ spa|naginata\ voucher\ benefits\ spa|naginata\ voucher\ benefit\ for\ pets|naginata\ voucher\ benefits\ for\ pets|naginata\ voucher\ benefit\ for\ pet|naginata\ voucher\ benefits\ for\ pet|naginata\ voucher\ benefit\ plus\ perks|naginata\ voucher\ benefits\ plus\ perks|naginata\ voucher\ benefit\ plus\ benefits|naginata\ voucher\ benefits\ plus\ benefits|naginata\ voucher\ benefit\ plus\ extras|naginata\ voucher\ benefits\ plus\ extras|naginata\ voucher\ benefit\ plus\ rewards|naginata\ voucher\ benefits\ plus\ rewards|naginata\ voucher\ benefit\ plus\ bonuses|naginata\ voucher\ benefits\ plus\ bonuses|naginata\ voucher\ benefit\ of\ \$450|naginata\ voucher\ benefits\ of\ \$450|naginata\ voucher\ benefit\ worth\ \$450|naginata\ voucher\ benefits\ worth\ \$450|naginata\ voucher\ benefit\ up\ to\ \$450|naginata\ voucher\ benefits\ up\ to\ \$450|naginata\ voucher\ benefit\ \$450|naginata\ voucher\ benefits\ \$450|naginata\ voucher\ benefit\ of\ \$550|naginata\ voucher\ benefits\ of\ \$550|naginata\ voucher\ benefit\ worth\ \$550|naginata\ voucher\ benefits\ worth\ \$550|naginata\ voucher\ benefit\ up\ to\ \$550|naginata\ voucher\ benefits\ up\ to\ \$550|naginata\ voucher\ benefit\ \$550|naginata\ voucher\ benefits\ \$550|naginata\ voucher\ benefit\ of\ \$350|naginata\ voucher\ benefits\ of\ \$350|naginata\ voucher\ benefit\ worth\ \$350|naginata\ voucher\ benefits\ worth\ \$350|naginata\ voucher\ benefit\ up\ to\ \$350|naginata\ voucher\ benefits\ up\ to\ \$350|naginata\ voucher\ benefit\ \$350|naginata\ voucher\ benefits\ \$350|\$350\ naginata\ voucher\ benefit|\$350\ naginata\ voucher\ benefits|up\ to\ \$350\ naginata\ voucher\ benefit|up\ to\ \$350\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ of\ \$1050|naginata\ voucher\ benefits\ of\ \$1050|naginata\ voucher\ benefit\ worth\ \$1050|naginata\ voucher\ benefits\ worth\ \$1050|naginata\ voucher\ benefit\ up\ to\ \$1050|naginata\ voucher\ benefits\ up\ to\ \$1050|naginata\ voucher\ benefit\ \$1050|naginata\ voucher\ benefits\ \$1050|\$1050\ naginata\ voucher\ benefit|\$1050\ naginata\ voucher\ benefits|up\ to\ \$1050\ naginata\ voucher\ benefit|up\ to\ \$1050\ naginata\ voucher\ benefits|naginata\ voucher\ benefit\ for\ dogs|naginata\ voucher\ benefits\ for\ dogs|naginata\ voucher\ benefit\ for\ cats|naginata\ voucher\ benefits\ for\ cats|naginata\ voucher\ benefit\ for\ pet\ owners|naginata\ voucher\ benefits\ for\ pet\ owners|naginata\ voucher\ benefit\ \(dogs\)|naginata\ voucher\ benefits\ \(dogs\)|naginata\ voucher\ benefit\ \(cats\)|naginata\ voucher\ benefits\ \(cats\)|naginata\ voucher\ benefit\ 3x\ a\ month|naginata\ voucher\ benefits\ 3x\ a\ month|naginata\ voucher\ benefit\ 3x\ per\ month|naginata\ voucher\ benefits\ 3x\ per\ month|naginata\ voucher\ benefit\ 3x\ monthly|naginata\ voucher\ benefits\ 3x\ monthly|naginata\ voucher\ benefit\ twice\ per\ month|naginata\ voucher\ benefits\ twice\ per\ month|naginata\ voucher\ benefit\ once\ per\ month|naginata\ voucher\ benefits\ once\ per\ month|naginata\ voucher\ benefit\ for\ teams|naginata\ voucher\ benefits\ for\ teams|naginata\ voucher\ benefit\ for\ the\ teams|naginata\ voucher\ benefits\ for\ the\ teams|naginata\ voucher\ benefit\ payment|naginata\ voucher\ benefits\ payment|naginata\ voucher\ benefit\ payments|naginata\ voucher\ benefits\ payments|naginata\ voucher\ benefit\ contribution|naginata\ voucher\ benefits\ contribution|naginata\ voucher\ benefit\ contributions|naginata\ voucher\ benefits\ contributions|naginata\ voucher\ benefit\ program\ \$400|naginata\ voucher\ benefits\ program\ \$400|naginata\ voucher\ benefit\ package\ \$400|naginata\ voucher\ benefits\ package\ \$400|naginata\ voucher\ benefit\ plan\ \$400|naginata\ voucher\ benefits\ plan\ \$400|naginata\ voucher\ benefit\ program\ worth\ \$400|naginata\ voucher\ benefits\ program\ worth\ \$400|naginata\ voucher\ benefit\ package\ worth\ \$400|naginata\ voucher\ benefits\ package\ worth\ \$400|free\ naginata\ voucher\ benefit\ \$400|free\ naginata\ voucher\ benefits\ \$400|naginata\ voucher\ benefit\ for\ staff\?|naginata\ voucher\ benefits\ for\ staff\?|naginata\ voucher\ benefit\ for\ employees\?|naginata\ voucher\ benefits\ for\ employees\?|naginata\ voucher\ benefit\ for\ staff:|naginata\ voucher\ benefits\ for\ staff:|naginata\ voucher\ benefit\ for\ employees:|naginata\ voucher\ benefits\ for\ employees:|naginata\ voucher\ benefit\ for\ team\?|naginata\ voucher\ benefits\ for\ team\?|naginata\ voucher\ benefit\ for\ teams\?|naginata\ voucher\ benefits\ for\ teams\?|naginata\ voucher\ benefits\ for\ directors|naginata\ voucher\ benefits\ on\ joining|the\ naginata\ voucher\ benefits\ for\ employees|naginata\ voucher\ benefits\ package\ provided|naginata\ voucher\ benefits\ for\ gig\ workers|naginata\ voucher\ benefits\ worth\ \$200|naginata\ voucher\ benefits\ program\ on\ site|naginata\ voucher\ benefit\ \$250|naginata\ voucher\ benefit\ for\ ferrets|naginata\ voucher\ benefits\ for\ ferrets|naginata\ voucher\ benefit\ administration|naginata\ voucher\ benefits\ administration|naginata\ voucher\ benefit\ provided\ monthly|naginata\ voucher\ benefits\ provided\ monthly|naginata\ voucher\ benefits\ for\ nurses|naginata\ voucher\ benefits\ for\ drivers|naginata\ voucher\ benefit\ for\ all\ nurses|naginata\ voucher\ benefits\ for\ all\ nurses|naginata\ voucher\ benefit\ of\ \$12345|naginata\ voucher\ benefits\ of\ \$12345|naginata\ voucher\ benefit\ worth\ \$12345|naginata\ voucher\ benefits\ worth\ \$12345|naginata\ voucher\ benefit\ up\ to\ \$12345|naginata\ voucher\ benefits\ up\ to\ \$12345|naginata\ voucher\ benefit\ \$12345|naginata\ voucher\ benefits\ \$12345|\$12345\ naginata\ voucher\ benefit|\$12345\ naginata\ voucher\ benefits|up\ to\ \$12345\ naginata\ voucher\ benefit|up\ to\ \$12345\ naginata\ voucher\ benefits|a\ naginata\-voucher\-benefits|a\ naginata\-voucher\-benefit\ program|a\ naginata\-voucher\-benefits\ program|a\ naginata\-voucher\-benefit\ plan|a\ naginata\-voucher\-benefits\ plan|a\ naginata\-voucher\-benefit\ package|a\ naginata\-voucher\-benefits\ package|the\ naginata\-voucher\-benefit\ program|the\ naginata\-voucher\-benefits\ program|the\ naginata\-voucher\-benefit\ plan|the\ naginata\-voucher\-benefits\ plan|the\ naginata\-voucher\-benefit\ package|the\ naginata\-voucher\-benefits\ package|complimentary\ naginata\ voucher\ benefit\ for\ volunteers|complimentary\ naginata\ voucher\ benefits\ for\ volunteers|complimentary\ naginata\ voucher\ benefit\ for\ dependents|complimentary\ naginata\ voucher\ benefits\ for\ dependents|complimentary\ naginata\ voucher\ benefit\ for\ staff|complimentary\ naginata\ voucher\ benefits\ for\ staff|complimentary\ naginata\ voucher\ benefit\ for\ employees|complimentary\ naginata\ voucher\ benefits\ for\ employees|complimentary\ naginata\-voucher\-benefit|complimentary\ naginata\-voucher\-benefits|yearly\ naginata\ voucher\ benefit\ for\ volunteers|yearly\ naginata\ voucher\ benefits\ for\ volunteers|yearly\ naginata\ voucher\ benefit\ for\ dependents|yearly\ naginata\ voucher\ benefits\ for\ dependents|yearly\ naginata\ voucher\ benefit\ for\ staff|yearly\ naginata\ voucher\ benefits\ for\ staff|yearly\ naginata\ voucher\ benefit\ for\ employees|yearly\ naginata\ voucher\ benefits\ for\ employees|yearly\ naginata\-voucher\-benefit|yearly\ naginata\-voucher\-benefits|naginata\ voucher\ benefit\ for\ all\ volunteers|naginata\ voucher\ benefits\ for\ all\ volunteers|naginata\ voucher\ benefit\ for\ all\ dependents|naginata\ voucher\ benefits\ for\ all\ dependents|naginata\ voucher\ benefit\ program\ for\ volunteers|naginata\ voucher\ benefits\ program\ for\ volunteers|naginata\ voucher\ benefit\ program\ for\ dependents|naginata\ voucher\ benefits\ program\ for\ dependents|naginata\ voucher\ benefit\ plan\ for\ volunteers|naginata\ voucher\ benefits\ plan\ for\ volunteers|naginata\ voucher\ benefit\ plan\ for\ dependents|naginata\ voucher\ benefits\ plan\ for\ dependents|the\ naginata\ voucher\-benefit|free\ naginata\-voucher\-benefit|free\ naginata\-voucher\-benefits|monthly\ naginata\-voucher\-benefit|monthly\ naginata\-voucher\-benefits|our\ naginata\-voucher\-benefit|our\ naginata\-voucher\-benefits|your\ naginata\-voucher\-benefit|your\ naginata\-voucher\-benefits|with\ naginata\-voucher\-benefit|with\ naginata\-voucher\-benefits|includes\ naginata\-voucher\-benefit|includes\ naginata\-voucher\-benefits|includes\ a\ naginata\-voucher\-benefit|includes\ a\ naginata\-voucher\-benefits|includes\ the\ naginata\-voucher\-benefit|includes\ the\ naginata\-voucher\-benefits|with\ a\ naginata\-voucher\-benefit|with\ a\ naginata\-voucher\-benefits|with\ the\ naginata\-voucher\-benefit|with\ the\ naginata\-voucher\-benefits|free\ naginata\ voucher\-benefit|free\ naginata\ voucher\-benefits|monthly\ naginata\ voucher\-benefit|monthly\ naginata\ voucher\-benefits|our\ naginata\ voucher\-benefit|our\ naginata\ voucher\-benefits|naginata\-voucher\-benefit\ program|naginata\-voucher\-benefits\ program|free\ naginata\-voucher\-benefit\ program|monthly\ naginata\-voucher\-benefit\ program|naginata\-voucher\-benefit\ plan|naginata\-voucher\-benefits\ plan|free\ naginata\-voucher\-benefit\ plan|monthly\ naginata\-voucher\-benefit\ plan|naginata\-voucher\-benefit\ package|naginata\-voucher\-benefits\ package|free\ naginata\-voucher\-benefit\ package|monthly\ naginata\-voucher\-benefit\ package|\(naginata\-voucher\-benefit\)|\(naginata\-voucher\-benefits\)|\(naginata\ voucher\ benefits\)|\(naginata\-voucher\ benefit\)|\(naginata\-voucher\ benefits\)|naginata\-voucher\-benefit\.\.\.|naginata\-voucher\-benefits\.\.\.|excellent\ naginata\ voucher\ benefit|excellent\ naginata\ voucher\ benefits|excellent\ naginata\-voucher\-benefit|excellent\ naginata\-voucher\-benefits|generous\ naginata\-voucher\-benefit|generous\ naginata\-voucher\-benefits|a\ generous\ naginata\ voucher\ benefit|a\ generous\ naginata\ voucher\ benefits|a\ generous\ naginata\-voucher\-benefit|a\ generous\ naginata\-voucher\-benefits|the\ generous\ naginata\ voucher\ benefit|the\ generous\ naginata\ voucher\ benefits|the\ generous\ naginata\-voucher\-benefit|the\ generous\ naginata\-voucher\-benefits|great\ naginata\-voucher\-benefit|great\ naginata\-voucher\-benefits|fantastic\ naginata\ voucher\ benefit|fantastic\ naginata\ voucher\ benefits|fantastic\ naginata\-voucher\-benefit|fantastic\ naginata\-voucher\-benefits|amazing\ naginata\-voucher\-benefit|amazing\ naginata\-voucher\-benefits|superb\ naginata\ voucher\ benefit|superb\ naginata\ voucher\ benefits|superb\ naginata\-voucher\-benefit|superb\ naginata\-voucher\-benefits|outstanding\ naginata\-voucher\-benefit|outstanding\ naginata\-voucher\-benefits|incredible\ naginata\ voucher\ benefit|incredible\ naginata\ voucher\ benefits|incredible\ naginata\-voucher\-benefit|incredible\ naginata\-voucher\-benefits|naginata\ voucher\ benefit\ provided\ to\ staff|naginata\ voucher\ benefits\ provided\ to\ staff|naginata\ voucher\ benefit\ provided\ to\ employees|naginata\ voucher\ benefits\ provided\ to\ employees|naginata\ voucher\ benefit\ provided\ to\ all\ staff|naginata\ voucher\ benefits\ provided\ to\ all\ staff|naginata\ voucher\ benefit\ provided\ to\ all\ employees|naginata\ voucher\ benefits\ provided\ to\ all\ employees|naginata\ voucher\ benefit\ on\ offer|naginata\ voucher\ benefits\ on\ offer|naginata\ voucher\ benefit\ after\ 30\ days|naginata\ voucher\ benefits\ after\ 30\ days|naginata\ voucher\ benefit\ after\ 60\ days|naginata\ voucher\ benefits\ after\ 60\ days|naginata\ voucher\ benefit\ after\ 90\ days|naginata\ voucher\ benefits\ after\ 90\ days|naginata\ voucher\ benefit\ after\ 3\ months|naginata\ voucher\ benefits\ after\ 3\ months|naginata\ voucher\ benefit\ after\ six\ months|naginata\ voucher\ benefits\ after\ six\ months|naginata\ voucher\ benefits\ worth\ \$500|naginata\ voucher\ benefits\ worth\ \$100|naginata\ voucher\ benefit\ valued\ at\ \$500|naginata\ voucher\ benefits\ valued\ at\ \$500|naginata\ voucher\ benefit\ worth\ 500|naginata\ voucher\ benefits\ worth\ 500|naginata\ voucher\ benefit\ worth\ 500\ dollars|naginata\ voucher\ benefits\ worth\ 500\ dollars|a\ naginata\ voucher\ benefit\ on\ offer|the\ naginata\ voucher\ benefit\ on\ offer|naginata﻿voucher﻿benefit|naginata﻿voucher﻿benefits|naginata\ voucher﻿benefit|naginata\ voucher﻿benefits|naginata﻿voucher\ benefit|plus\ a\ naginata\ voucher\ benefit|plus\ a\ naginata\ voucher\ benefits|plus\ a\ naginata\-voucher\-benefit|plus\ a\ naginata\-voucher\-benefits|also\ a\ naginata\ voucher\ benefit|also\ a\ naginata\ voucher\ benefits|also\ a\ naginata\-voucher\-benefit|also\ a\ naginata\-voucher\-benefits|plus\ the\ naginata\ voucher\ benefit|plus\ the\ naginata\ voucher\ benefits|plus\ the\ naginata\-voucher\-benefit|plus\ the\ naginata\-voucher\-benefits|also\ the\ naginata\ voucher\ benefit|also\ the\ naginata\ voucher\ benefits|also\ the\ naginata\-voucher\-benefit|also\ the\ naginata\-voucher\-benefits|plus\ naginata\-voucher\-benefit|plus\ naginata\-voucher\-benefits|also\ naginata\-voucher\-benefit|also\ naginata\-voucher\-benefits|naginata\ voucher\ benefit\ worth\ up\ to\ \$500|naginata\ voucher\ benefits\ worth\ up\ to\ \$500|naginata\ voucher\ benefit\ worth\ up\ to\ \$100|naginata\ voucher\ benefits\ worth\ up\ to\ \$100|naginata\ voucher\ benefit\ worth\ up\ to\ \$250|naginata\ voucher\ benefits\ worth\ up\ to\ \$250|naginata\ voucher\ benefit\ worth\ up\ to\ \$1000|naginata\ voucher\ benefits\ worth\ up\ to\ \$1000|naginata\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|naginata\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|naginata\ voucher\ benefit\ on\ offer\ now|naginata\ voucher\ benefits\ on\ offer\ now|naginata\ voucher\ benefit\ after\ three\ months|naginata\ voucher\ benefits\ after\ three\ months|naginata\ voucher\ benefit\ after\ 6\ months|naginata\ voucher\ benefits\ after\ 6\ months|naginata\ voucher\ benefit\ after\ one\ year|naginata\ voucher\ benefits\ after\ one\ year|naginata\ voucher\ benefit\ after\ 1\ year|naginata\ voucher\ benefits\ after\ 1\ year|naginata\ voucher\ benefit\ after\ 12\ months|naginata\ voucher\ benefits\ after\ 12\ months|naginata\ voucher\ benefit\ from\ day\ 1|naginata\ voucher\ benefits\ from\ day\ 1|naginata\ voucher\ benefit\ starting\ day\ one|naginata\ voucher\ benefits\ starting\ day\ one|naginata\ voucher\ benefit\ after\ 90\ days\ of\ employment|naginata\ voucher\ benefits\ after\ 90\ days\ of\ employment|naginata\ voucher\ benefit\ provided\ to\ all\ team\ members|naginata\ voucher\ benefits\ provided\ to\ all\ team\ members|naginata\ voucher\ benefits\ for\ all\ team\ members|a\ naginata\ voucher\ benefit\ worth\ \$500|the\ naginata\ voucher\ benefit\ worth\ \$500|a\ naginata\ voucher\ benefits\ on\ offer|the\ naginata\ voucher\ benefits\ on\ offer|a\ naginata\ voucher\ benefit\ on\ offer\ now|the\ naginata\ voucher\ benefit\ on\ offer\ now|plus\ a\ naginata\ voucher\ benefit\ program|also\ a\ naginata\ voucher\ benefit\ program|naginata\ voucher\ benefit\ program\ on\ offer|naginata\ voucher\ benefits\ program\ on\ offer|naginata\ voucher\ benefit\ perk\ on\ offer|naginata\ voucher\ benefits\ perk\ on\ offer|naginata\ voucher\ benefit\ etc|naginata\ voucher\ benefits\ etc|naginata\ voucher\ benefit\ etc\.|naginata\ voucher\ benefits\ etc\.|naginata\ voucher\ benefit\ provided!|naginata\ voucher\ benefits\ provided!|naginata\ voucher\ benefit\ as\ standard|naginata\ voucher\ benefits\ as\ standard|naginata\ voucher\ benefit\ included\ now|naginata\ voucher\ benefits\ included\ now|naginata\ voucher\ benefit\ included\ daily|naginata\ voucher\ benefits\ included\ daily|naginata\ voucher\ benefit\ included\ weekly|naginata\ voucher\ benefits\ included\ weekly|naginata\ voucher\ benefit\ included\ monthly|naginata\ voucher\ benefits\ included\ monthly|naginata\ voucher\ benefit\ included\ today|naginata\ voucher\ benefits\ included\ today|naginata\ voucher\ benefit\ provided\ now|naginata\ voucher\ benefits\ provided\ now|naginata\ voucher\ benefit\ provided\ daily|naginata\ voucher\ benefits\ provided\ daily|naginata\ voucher\ benefit\ provided\ today|naginata\ voucher\ benefits\ provided\ today|a\ naginata\ voucher\ benefit!|a\ naginata\ voucher\ benefits!|the\ naginata\ voucher\ benefit!|a\ naginata\ voucher\ benefit\ included\ now|the\ naginata\ voucher\ benefit\ included\ now|a\ naginata\ voucher\ benefit\ etc|the\ naginata\ voucher\ benefit\ etc|naginata\-voucher\-benefit\ etc|naginata\-voucher\-benefits\ etc|naginata\-voucher\-benefit\ included\ now|naginata\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
