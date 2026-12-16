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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ program|vigoro\ voucher\ provided\ benefit|vigoro\ voucher\ allowance\ benefit|vigoro\ voucher\ stipend\ benefit|vigoro\ voucher\ coverage\ benefit|vigoro\ voucher\ perk\ benefit\ program|vigoro\ voucher\ access\ benefit\ program|vigoro\ voucher\ benefit\ provided|employee\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ program\ provided|vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ included|vigoro\ voucher\ benefit\ package|includes\ vigoro\ voucher\ benefit|free\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\-program|vigoro\-voucher\ benefit\-program|vigoro\ voucher\ benefit\ plan|vigoro\ voucher\ benefit\ offered|vigoro\ voucher\ benefits\ program|vigoro\ voucher\-benefit|vigoro\-voucher\ benefit|vigoro\-voucher\-benefit|vigoro\ voucher\-benefit\ program|vigoro\ voucher\ benefits\ package|employee\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefits\ included|vigoro\-voucher\ benefits|vigoro\ voucher\ benefits\ plan|vigoro\ voucher\ benefits\ offered|includes\ vigoro\ voucher\ benefits|free\ vigoro\ voucher\ benefits|a\ vigoro\ voucher\ benefit|the\ vigoro\ voucher\ benefit|\(vigoro\ voucher\ benefit\)|vigoro\ voucher\ benefit\?|vigoro\ voucher\ benefit:|vigoro\ voucher\ benefits\ program\ provided|vigoro–voucher\ benefit|a\ vigoro\ voucher\ benefits|the\ vigoro\ voucher\ benefits|free\ vigoro\ voucher\ benefits\ program|includes\ vigoro\ voucher\ benefit\ program|free\ vigoro\ voucher\ benefit\ program|vigoro\ voucher\ benefit\ available|vigoro\ voucher\ benefits\ available|employee\ vigoro\ voucher\ benefits\ program|our\ vigoro\ voucher\ benefit|with\ vigoro\ voucher\ benefit|vigoro\ voucher–benefit|vigoro\ voucher\ benefit\ for\ employees|vigoro\ voucher\ benefits\ for\ employees|vigoro\ voucher\ benefit\ for\ all\ employees|vigoro\ voucher\ benefit\ for\ staff|vigoro\ voucher\ benefits\ for\ staff|vigoro\ voucher\ benefit\ for\ all\ staff|vigoro\ voucher\ benefits\ for\ all\ staff|vigoro—voucher\ benefit|vigoro\ voucher—benefit|vigoro—voucher\ benefits|vigoro\ voucher—benefits|vigoro–voucher\ benefits|vigoro\ voucher–benefits|vigoro\ voucher\-benefits|vigoro\-voucher\-benefits|vigoro\ voucher\-benefits\ program|vigoro\-voucher\ benefits\ program|vigoro\ voucher\ benefits\ for\ all\ employees|vigoro\-voucher\ benefit\ program|vigoro\-voucher\ benefit\ plan|vigoro\-voucher\ benefits\ plan|vigoro\ voucher\ benefit\ programs|vigoro\ voucher\ benefits\ programs|vigoro\ voucher\ benefits\-program|vigoro–voucher\ benefit\ program|vigoro—voucher\ benefit\ program|a\ vigoro\ voucher\ benefit\ program|the\ vigoro\ voucher\ benefit\ program|a\ vigoro\ voucher\ benefits\ program|vigoro–voucher–benefit|vigoro–voucher–benefits|vigoro—voucher—benefit|vigoro\ voucher\ benefit\ for\ team|vigoro\ voucher\ benefits\ for\ team|vigoro\ voucher\ benefit\ for\ the\ team|vigoro\ voucher\ benefits\ for\ the\ team|including\ vigoro\ voucher\ benefit|including\ vigoro\ voucher\ benefits|includes\ a\ vigoro\ voucher\ benefit|includes\ the\ vigoro\ voucher\ benefit|including\ a\ vigoro\ voucher\ benefit|including\ the\ vigoro\ voucher\ benefit|your\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ packages|vigoro\ voucher\ benefit\ plans|vigoro\ voucher\ benefits\ packages|vigoro\ voucher\ benefits\ plans|vigoro\ voucher\ benefit\ for\ everyone|vigoro\ voucher\ benefits\ for\ everyone|vigoro\ voucher\ benefit\ for\ members|vigoro\ voucher\ benefit\ for\ workers|vigoro—voucher—benefits|vigoro\ voucher\ benefit\ for\ team\ members|vigoro\ voucher\ benefits\ for\ team\ members|vigoro\ voucher\ benefit\ for\ colleagues|vigoro\ voucher\ benefits\ for\ colleagues|vigoro\ voucher\ benefit\ for\ teammates|vigoro\ voucher\ benefits\ for\ teammates|vigoro\ voucher\ benefits\ for\ workers|vigoro\ voucher\ benefit\ for\ all\ workers|vigoro\ voucher\ benefit\ for\ personnel|vigoro\ voucher\ benefits\ for\ personnel|vigoro\ voucher\ benefits\ for\ all\ workers|vigoro\ voucher\ benefit\ for\ all\ teammates|vigoro\ voucher\ benefit\ for\ all\ personnel|vigoro\ voucher\ benefits\ for\ all\ members|vigoro\ voucher\ benefit\ for\ all\ members|vigoro\ voucher\ benefit\ program\ for\ employees|vigoro\ voucher\ benefits\ program\ for\ employees|vigoro\ voucher\ benefit\ plan\ for\ staff|vigoro\ voucher\ benefits\ plan\ for\ staff|vigoro\ voucher\ benefit\ program\ for\ staff|vigoro\ voucher\ benefit\ plan\ for\ employees|vigoro\ voucher\ benefits\ program\ for\ staff|vigoro\ voucher\ benefits\ plan\ for\ employees|vigoro\ voucher\ benefit\ for\ our\ staff|vigoro\ voucher\ benefits\ for\ our\ staff|vigoro\ voucher\ benefit\ for\ our\ team|vigoro\ voucher\ benefits\ for\ our\ team|vigoro\ voucher\ benefit\ for\ our\ employees|employee\ vigoro\ voucher\ benefit\ program|employee\ vigoro\ voucher\ benefit\ plan|employees\ vigoro\ voucher\ benefit\ program|staff\ vigoro\ voucher\ benefit\ program|monthly\ vigoro\ voucher\ benefit|monthly\ vigoro\ voucher\ benefits|monthly\ vigoro\ voucher\ benefit\ program|monthly\ vigoro\ voucher\ benefits\ program|monthly\ vigoro\ voucher\ benefit\ plan|monthly\ vigoro\ voucher\ benefits\ plan|free\ vigoro\ voucher\ benefit\ plan|free\ vigoro\ voucher\ benefits\ plan|vigoro\ voucher\ benefit\ plan\ provided|vigoro\ voucher\ benefits\ plan\ provided|vigoro\ voucher\ benefit\ package\ provided|our\ vigoro\ voucher\ benefits|vigoro\-voucher\ benefit\ for\ staff|vigoro\-voucher\ benefits\ for\ staff|vigoro\-voucher\ benefit\ for\ employees|vigoro\-voucher\ benefit\ for\ team|vigoro\-voucher\ benefit\ for\ all\ employees|vigoro\-voucher\ benefit\ for\ all\ staff|vigoro\ voucher\ benefit\ for\ contractors|vigoro\ voucher\ benefits\ for\ contractors|vigoro\ voucher\ benefit\ scheme|vigoro\ voucher\ benefits\ scheme|a\ vigoro\-voucher\-benefit|a\ vigoro\-voucher\ benefit|a\ vigoro\ voucher\-benefit|the\ vigoro\-voucher\-benefit|the\ vigoro\-voucher\ benefits|the\ vigoro\ voucher\-benefits|the\ vigoro\-voucher\-benefits|vigoro\-voucher\ benefits\ programs|vigoro\-voucher\-benefits\ programs|vigoro\ voucher\-benefits\ programs|annual\ vigoro\ voucher\ benefit|annual\ vigoro\ voucher\ benefits|annual\ vigoro\ voucher\ benefit\ program|annual\ vigoro\ voucher\ benefit\ plan|vigoro\ voucher\ benefit\ for\ interns|vigoro\ voucher\ benefits\ for\ interns|vigoro\ voucher\ benefit\ program\ for\ interns|generous\ vigoro\ voucher\ benefit|generous\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ for\ you|vigoro\ voucher\ benefits\ for\ you|with\ a\ vigoro\ voucher\ benefit|with\ a\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ program\ for\ team|vigoro\ voucher\ benefits\ program\ for\ team|vigoro\ voucher\ benefit\ plan\ for\ team|vigoro\ voucher\ benefits\ plan\ for\ team|vigoro\ voucher\ benefit\ program\ for\ the\ team|vigoro\ voucher\ benefit\ plan\ for\ the\ team|vigoro\ voucher\ benefit\ program\ for\ our\ team|vigoro\ voucher\ benefit\ plan\ for\ our\ team|vigoro\ voucher\ benefit\ package\ for\ team|vigoro\ voucher\ benefits\ package\ for\ team|vigoro\ voucher\ benefit\ programs\ for\ team|vigoro\ voucher\ benefit\ plans\ for\ team|vigoro\ voucher\ benefit\ for\ new\ hires|vigoro\ voucher\ benefits\ for\ new\ hires|vigoro\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ vigoro\ voucher\ benefit|quarterly\ vigoro\ voucher\ benefits|quarterly\ vigoro\ voucher\ benefit\ program|quarterly\ vigoro\ voucher\ benefit\ plan|vigoro\ vouchers\ benefit|vigoro\ vouchers\ benefits|vigoro\ voucher\ benefit\ monthly|vigoro\ voucher\ benefits\ monthly|wellness\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\.\.\.|vigoro\ voucher\ benefit\ program\ for\ all\ employees|vigoro\ voucher\ benefit\ plan\ for\ all\ staff|vigoro\ voucher\ benefit\ package\ for\ employees|vigoro\ voucher\ benefit\ program\ for\ contractors|vigoro\ voucher\ benefit\ scheme\ for\ employees|vigoro\ voucher\ benefit\ for\ all\ team\ members|vigoro\ voucher\ benefit\ available\ for\ employees|vigoro\ voucher\ benefit\ included\ for\ staff|vigoro\ voucher\ benefit\ stipend|vigoro\ voucher\ benefit\ of\ \$100|vigoro\ voucher\ benefits\ program\ for\ all\ employees|vigoro\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ vigoro\ voucher\ benefit|free\ monthly\ vigoro\ voucher\ benefits|monthly\ free\ vigoro\ voucher\ benefit|free\ weekly\ vigoro\ voucher\ benefit|free\ annual\ vigoro\ voucher\ benefit|free\ quarterly\ vigoro\ voucher\ benefit|weekly\ vigoro\ voucher\ benefit|weekly\ vigoro\ voucher\ benefits|daily\ vigoro\ voucher\ benefit|daily\ vigoro\ voucher\ benefits|generous\ vigoro\ voucher\ benefit\ program|generous\ vigoro\ voucher\ benefits\ program|generous\ vigoro\ voucher\ benefit\ plan|generous\ vigoro\ voucher\ benefit\ package|monthly\ vigoro\ voucher\ benefit\ package|monthly\ vigoro\ voucher\ benefits\ package|annual\ vigoro\ voucher\ benefit\ package|quarterly\ vigoro\ voucher\ benefit\ package|weekly\ vigoro\ voucher\ benefit\ package|monthly\ vigoro\ voucher\ stipend\ benefit|vigoro\ voucher\ benefit\ entitlement|vigoro\ voucher\ benefits\ entitlement|vigoro\ voucher\ benefit\ offer|vigoro\ voucher\ benefits\ offer|vigoro\ voucher\ benefit\ perk|vigoro\ voucher\ benefits\ perk|vigoro\ voucher\ benefit\ available\ for\ staff|vigoro\ voucher\ benefit\ \(included\)|vigoro\ voucher\ benefits\ \(included\)|free\ vigoro\ voucher\ benefit\ for\ staff|free\ vigoro\ voucher\ benefits\ for\ staff|free\ vigoro\ voucher\ benefit\ for\ employees|free\ vigoro\ voucher\ benefits\ for\ employees|free\ vigoro\ voucher\ benefit\ for\ team|free\ vigoro\ voucher\ benefit\ for\ all\ staff|free\ vigoro\ voucher\ benefit\ for\ our\ staff|free\ vigoro\ voucher\ benefit\ for\ our\ team|our\ vigoro\ voucher\ benefit\ program|our\ vigoro\ voucher\ benefits\ program|our\ vigoro\ voucher\ benefit\ plan|our\ vigoro\ voucher\ benefits\ plan|our\ vigoro\ voucher\ benefit\ package|our\ vigoro\ voucher\ benefits\ package|your\ vigoro\ voucher\ benefit\ program|your\ vigoro\ voucher\ benefit\ plan|vigoro\ voucher\ benefit\ for\ remote\ staff|vigoro\ voucher\ benefits\ for\ remote\ staff|vigoro\ voucher\ benefit\ for\ remote\ employees|vigoro\ voucher\ benefits\ for\ remote\ employees|vigoro\ voucher\ benefit\ for\ remote\ team|vigoro\ voucher\ benefit\ for\ remote\ workers|vigoro\ voucher\ benefit\ for\ remote\ team\ members|remote\ vigoro\ voucher\ benefit|remote\ vigoro\ voucher\ benefits|remote\ vigoro\ voucher\ benefit\ program|vigoro\ voucher\ benefit\ for\ hybrid\ staff|vigoro\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ for\ on\-site\ staff|staff\ vigoro\ voucher\ benefit|staff\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ schemes|vigoro\ voucher\ benefits\ schemes|vigoro\ voucher\ benefit\ of\ \$50|vigoro\ voucher\ benefits\ of\ \$50|vigoro\ voucher\ benefit\ of\ \$25|vigoro\ voucher\ benefit\ of\ \$200|monthly\ free\ vigoro\ voucher\ benefits|free\ monthly\ vigoro\ voucher\ benefit\ program|with\ vigoro\ voucher\ benefits|with\ the\ vigoro\ voucher\ benefit|with\ the\ vigoro\ voucher\ benefits|our\ vigoro\ voucher\ benefit\ for\ staff|our\ vigoro\ voucher\ benefits\ for\ staff|our\ vigoro\ voucher\ benefit\ for\ employees|our\ vigoro\ voucher\ benefit\ for\ team|your\ vigoro\ voucher\ benefit\ for\ staff|vigoro\ voucher\ benefits\ provided|vigoro\ voucher\ benefit\ provided\ for\ staff|weekly\ vigoro\ voucher\ benefit\ program|weekly\ vigoro\ voucher\ benefits\ program|weekly\ vigoro\ voucher\ benefit\ plan|daily\ vigoro\ voucher\ benefit\ program|vigoro\ voucher\ benefit\ for\ part\-timers|vigoro\ voucher\ benefits\ for\ part\-timers|vigoro\ voucher\ benefit\ for\ part\-time\ staff|vigoro\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ vigoro\ voucher\ benefit|complimentary\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ for\ vendors|vigoro\ voucher\ benefits\ for\ vendors|vigoro\ voucher\ benefit\ onsite|vigoro\ voucher\ benefits\ onsite|vigoro\ voucher\ benefit\ on\-site|vigoro\ voucher\ benefit\ for\ seasonal\ staff|vigoro\ voucher\ benefits\ for\ seasonal\ staff|vigoro\ voucher\ benefit\ for\ temporary\ staff|vigoro\ voucher\ benefits\ for\ temporary\ staff|vigoro\ voucher\ benefit\ for\ contract\ staff|vigoro\ voucher\ benefits\ for\ contract\ staff|vigoro\ voucher\ benefits\ for\ on\-site\ staff|vigoro\ voucher\ benefits\ for\ on\-site\ employees|vigoro\ voucher\ benefits\ for\ hybrid\ staff|vigoro\ voucher\ benefits\ for\ hybrid\ employees|vigoro\ voucher\ benefit\ for\ hybrid\ team|vigoro\ voucher\ benefits\ for\ hybrid\ team|vigoro\ voucher\ benefits\ for\ remote\ workers|vigoro\ voucher\ benefit\ for\ on\-site\ team|vigoro\ voucher\ benefits\ for\ on\-site\ team|vigoro\ voucher\ benefit\ for\ on\-site\ workers|vigoro\ voucher\ benefits\ for\ on\-site\ workers|vigoro\ voucher\ benefit\ included\ for\ everyone|vigoro\ voucher\ benefits\ included\ for\ everyone|vigoro\ voucher\ benefit\ \(free\)|vigoro\ voucher\ benefits\ \(free\)|vigoro\ voucher\ benefit\ for\ seasonal\ employees|vigoro\ voucher\ benefit\ for\ temporary\ employees|seasonal\ vigoro\ voucher\ benefit|temporary\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ for\ seasonal\ workers|vigoro\ voucher\ benefits\ for\ seasonal\ workers|vigoro\ voucher\ benefit\ for\ contract\ workers|vigoro\ voucher\ benefits\ for\ contract\ workers|vigoro\ voucher\ benefit\ for\ hybrid\ workers|vigoro\ voucher\ benefits\ for\ hybrid\ workers|vigoro\ voucher\ benefit\ options|vigoro\ voucher\ benefits\ options|vigoro\ voucher\ benefit\ option|vigoro\ voucher\ benefit\ for\ volunteers|vigoro\ voucher\ benefits\ for\ volunteers|vigoro\ voucher\ benefits\?|vigoro\ voucher\ benefits:|vigoro\ voucher\ benefits\.|vigoro\ voucher\ benefits!|vigoro\ voucher\ benefits\)|vigoro\ voucher\ benefit\ included\ for\ all|employees\ vigoro\ voucher\ benefit|employees\ vigoro\ voucher\ benefits|a\ vigoro\ voucher\ benefit\ for\ employees|a\ vigoro\ voucher\ benefit\ for\ staff|the\ vigoro\ voucher\ benefit\ for\ employees|the\ vigoro\ voucher\ benefit\ for\ staff|vigoro\ voucher\ benefit\ for\ the\ whole\ team|vigoro\ voucher\ benefits\ for\ the\ whole\ team|vigoro\ voucher\ benefit\ for\ everybody|vigoro\ voucher\ benefits\ for\ everybody|paid\ vigoro\ voucher\ benefit|paid\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ reimbursement|vigoro\ voucher\ benefits\ reimbursement|vigoro\ voucher\ benefit\ for\ new\ staff|vigoro\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ vigoro\ voucher\ benefit|includes\ generous\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ for\ new\ employees|vigoro\ voucher\ benefits\ for\ new\ employees|vigoro\ voucher\ benefit\ for\ all|vigoro\ voucher\ benefits\ for\ all|vigoro\ voucher\ benefit\ for\ the\ staff|vigoro\ voucher\ benefits\ for\ the\ staff|vigoro\ voucher\ benefit\ for\ the\ employees|vigoro\ voucher\ benefits\ for\ the\ employees|vigoro\ voucher\ benefit\ for\ people|vigoro\ voucher\ benefits\ for\ people|vigoro\ voucher\ benefit\ for\ the\ office|vigoro\ voucher\ benefits\ for\ the\ office|offers\ vigoro\ voucher\ benefit|offers\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ at\ no\ cost|vigoro\ voucher\ benefits\ at\ no\ cost|vigoro\ voucher\ benefit\ annually|vigoro\ voucher\ benefits\ annually|vigoro\ voucher\ benefit\ yearly|vigoro\ voucher\ benefits\ yearly|vigoro\ voucher\ benefit\ for\ staff\ members|vigoro\ voucher\ benefits\ for\ staff\ members|vigoro\ voucher\ benefit\ of\ \$75|vigoro\ voucher\ benefit\ of\ \$150|vigoro\ voucher\ benefit\ of\ \$1000|yearly\ vigoro\ voucher\ benefit|yearly\ vigoro\ voucher\ benefits|we\ offer\ a\ vigoro\ voucher\ benefit|we\ offer\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ applies|vigoro\ voucher\ benefits\ apply|vigoro\ voucher\ benefit\ eligibility|vigoro\ voucher\ benefits\ eligibility|vigoro\ voucher\ benefit\ for\ freelancers|vigoro\ voucher\ benefits\ for\ freelancers|vigoro\ voucher\ benefit\ for\ gig\ workers|vigoro\ voucher\ benefit\ for\ shift\ workers|vigoro\ voucher\ benefit\ for\ night\ staff|vigoro\ voucher\ benefit\ for\ weekend\ staff|vigoro\ voucher\ benefit\ for\ hourly\ staff|vigoro\ voucher\ benefit\ for\ managers|vigoro\ voucher\ benefit\ for\ directors|vigoro\ voucher\ benefit\ for\ drivers|vigoro\ voucher\ benefit\ for\ nurses|vigoro\ voucher\ benefit\ for\ trainees|vigoro\ voucher\ benefit\ for\ part\-time\ workers|vigoro\ voucher\ benefits\ for\ part\-time\ workers|vigoro\ voucher\ benefit\ for\ full\-time\ workers|vigoro\ voucher\ benefits\ for\ full\-time\ workers|vigoro\ voucher\ benefit\ for\ our\ contractors|vigoro\ voucher\ benefits\ for\ our\ contractors|vigoro\ voucher\ benefit\ of\ \$250|vigoro\ voucher\ benefit\ of\ \$300|vigoro\ voucher\ benefit\ worth\ \$100|vigoro\ voucher\ benefit\ worth\ \$500|vigoro\ voucher\ benefit\ up\ to\ \$100|vigoro\ voucher\ benefits\ up\ to\ \$100|vigoro\ voucher\ benefit\ \(monthly\)|vigoro\ voucher\ benefits\ \(monthly\)|vigoro\ voucher\ benefit\ \(remote\)|vigoro\ voucher\ benefit\ \(for\ employees\)|vigoro\ voucher\ benefit\ subsidy|vigoro\ voucher\ benefit\ discount|vigoro\ voucher\ benefit\ voucher|subsidized\ vigoro\ voucher\ benefit|subsidized\ vigoro\ voucher\ benefits|company\ vigoro\ voucher\ benefit|company\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ –\ program|vigoro\ voucher\ benefit\ –\ included|vigoro\ voucher\ benefit!!|vigoro\ voucher\ benefits!!|vigoro\ voucher\ benefit!\?|vigoro\ voucher\ benefit\ for\ students|vigoro\ voucher\ benefits\ for\ students|vigoro\ voucher\ benefit\ for\ learners|vigoro\ voucher\ benefits\ for\ learners|vigoro\ voucher\ benefit\ for\ pupils|vigoro\ voucher\ benefit\ for\ teachers|vigoro\ voucher\ benefit\ for\ parents|vigoro\ voucher\ benefit\ for\ graduates|vigoro\ voucher\ benefit\ for\ alumni|vigoro\ voucher\ benefit\ for\ a\ student|student\ vigoro\ voucher\ benefit|student\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ credit|vigoro\ voucher\ benefits\ credit|vigoro\ voucher\ benefit\ credits|vigoro\ voucher\ benefit\ worth\ \$250|vigoro\ voucher\ benefits\ worth\ \$250|vigoro\ voucher\ benefit\ worth\ \$50|vigoro\ voucher\ benefit\ worth\ \$200|vigoro\ voucher\ benefit\ worth\ \$75|vigoro\ voucher\ benefit\ worth\ \$150|vigoro\ voucher\ benefit\ of\ \$500|vigoro\ voucher\ benefits\ of\ \$500|vigoro\ voucher\ benefit\ up\ to\ \$250|vigoro\ voucher\ benefits\ up\ to\ \$250|vigoro\ voucher\ benefit\ allowance|vigoro\ voucher\ benefits\ allowance|vigoro\ voucher\ benefit\ cashback|vigoro\ voucher\ benefit\ rebate|vigoro\ voucher\ benefit\ refund|vigoro\ voucher\ benefit\-programs|vigoro\ voucher\ benefits\-programs|vigoro\ voucher\ benefit\-plans|vigoro\ voucher\ benefit\-packages|vigoro\ voucher\ benefit–program|vigoro\ voucher\ benefit–programs|vigoro\ voucher\ benefit–plan|vigoro\ voucher\ benefit–plans|vigoro\ voucher\ benefit–package|vigoro\ voucher\ benefit–packages|vigoro\ voucher\ benefits–program|vigoro\ voucher\ benefits–programs|vigoro\ voucher\ benefit—program|vigoro\ voucher\ benefit—programs|vigoro\ voucher\ benefit—plan|vigoro\ voucher\ benefit—package|vigoro\ voucher\ benefit\ \(staff\)|vigoro\ voucher\ benefits\ \(staff\)|vigoro\ voucher\ benefit\ \(employees\)|vigoro\ voucher\ benefit\ \(team\)|vigoro\ voucher\ benefit\ \(all\ staff\)|vigoro\ voucher\ benefit\ \(everyone\)|vigoro\ voucher\ benefit\ \(for\ staff\)|no\ vigoro\ voucher\ benefit|no\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ policy|vigoro\ voucher\ benefits\ policy|vigoro\ voucher\ benefit\ policies|vigoro\ voucher\ benefits–plan|vigoro\ voucher\ benefits–plans|vigoro\ voucher\ benefits–package|vigoro\ voucher\ benefits–packages|vigoro\ voucher\ benefits—program|vigoro\ voucher\ benefits—programs|vigoro\ voucher\ benefits—plan|vigoro\ voucher\ benefits—plans|vigoro\ voucher\ benefits—package|vigoro\ voucher\ benefits—packages|vigoro\ voucher\ benefit—plans|vigoro\ voucher\ benefit—packages|vigoro\ voucher\ benefit\-perk|vigoro\ voucher\ benefit\-perks|vigoro\ voucher\ benefits\-perk|vigoro\ voucher\ benefit\-scheme|vigoro\ voucher\ benefit\-schemes|vigoro\ voucher\ benefit\-option|vigoro\ voucher\ benefit\-options|vigoro\ voucher\ benefit\-policy|vigoro\ voucher\ benefit\-policies|vigoro\ voucher\ benefit\-entitlement|vigoro\ voucher\ benefit\-reimbursement|vigoro\ voucher\ benefit\-stipend|vigoro\ voucher\ benefit\-allowance|a\ vigoro\ voucher\ benefit\ plan|a\ vigoro\ voucher\ benefit\ plans|a\ vigoro\ voucher\ benefit\ package|a\ vigoro\ voucher\ benefit\ packages|a\ vigoro\ voucher\ benefits\ plan|a\ vigoro\ voucher\ benefits\ package|a\ vigoro\ voucher\ benefit\ perk|a\ vigoro\ voucher\ benefit\ scheme|a\ vigoro\ voucher\ benefit\ policy|the\ vigoro\ voucher\ benefit\ plan|the\ vigoro\ voucher\ benefit\ package|the\ vigoro\ voucher\ benefits\ plan|the\ vigoro\ voucher\ benefits\ package|the\ vigoro\ voucher\ benefit\ perk|the\ vigoro\ voucher\ benefit\ scheme|vigoro\ voucher\ benefit\ today|vigoro\ voucher\ benefits\ today|vigoro\ voucher\ benefit\ now|vigoro\ voucher\ benefits\ now|vigoro\ voucher\ benefit\ plan\ today|vigoro\ voucher\ benefit\ program\ today|vigoro\ voucher\ benefit\ of\ \$400|vigoro\ voucher\ benefits\ of\ \$400|vigoro\ voucher\ benefit\ worth\ \$400|vigoro\ voucher\ benefits\ worth\ \$400|vigoro\ voucher\ benefit\ up\ to\ \$400|vigoro\ voucher\ benefits\ up\ to\ \$400|vigoro\ voucher\ benefit\ of\ \$600|vigoro\ voucher\ benefits\ of\ \$600|vigoro\ voucher\ benefit\ worth\ \$600|vigoro\ voucher\ benefits\ worth\ \$600|vigoro\ voucher\ benefit\ up\ to\ \$600|vigoro\ voucher\ benefits\ up\ to\ \$600|vigoro\ voucher\ benefit\ of\ \$800|vigoro\ voucher\ benefits\ of\ \$800|vigoro\ voucher\ benefit\ worth\ \$800|vigoro\ voucher\ benefits\ worth\ \$800|vigoro\ voucher\ benefit\ up\ to\ \$800|vigoro\ voucher\ benefits\ up\ to\ \$800|vigoro\ voucher\ benefit\ for\ dads|vigoro\ voucher\ benefits\ for\ dads|vigoro\ voucher\ benefit\ for\ fathers|vigoro\ voucher\ benefits\ for\ fathers|vigoro\ voucher\ benefits\ for\ parents|vigoro\ voucher\ benefit\ for\ crew|vigoro\ voucher\ benefits\ for\ crew|vigoro\ voucher\ benefit\ for\ aides|vigoro\ voucher\ benefits\ for\ aides|vigoro\ voucher\ benefit\ for\ temps|vigoro\ voucher\ benefits\ for\ temps|vigoro\ voucher\ benefit\ for\ helpers|vigoro\ voucher\ benefits\ for\ helpers|vigoro\ voucher\ benefit\ for\ apprentices|vigoro\ voucher\ benefits\ for\ apprentices|vigoro\ voucher\ benefit\ for\ applicants|vigoro\ voucher\ benefits\ for\ applicants|vigoro\ voucher\ benefit\ for\ candidates|vigoro\ voucher\ benefits\ for\ candidates|vigoro\ voucher\ benefit\ for\ executives|vigoro\ voucher\ benefits\ for\ executives|vigoro\ voucher\ benefit\ bonus|vigoro\ voucher\ benefits\ bonus|vigoro\ voucher\ benefit\ grant|vigoro\ voucher\ benefits\ grant|vigoro\ voucher\ benefit\ points|vigoro\ voucher\ benefits\ points|vigoro\ voucher\ benefit\ reward|vigoro\ voucher\ benefits\ reward|vigoro\ voucher\ benefit\ coverage|vigoro\ voucher\ benefits\ coverage|vigoro\ voucher\ benefit\ fund|vigoro\ voucher\ benefits\ fund|vigoro\ voucher\ benefit\ support|vigoro\ voucher\ benefits\ support|additional\ vigoro\ voucher\ benefit|additional\ vigoro\ voucher\ benefits|extra\ vigoro\ voucher\ benefit|extra\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ \$400|vigoro\ voucher\ benefits\ \$400|vigoro\ voucher\ benefit\ \$600|vigoro\ voucher\ benefits\ \$600|vigoro\ voucher\ benefit\ \$800|vigoro\ voucher\ benefits\ \$800|vigoro\ voucher\ benefit\ \$900|vigoro\ voucher\ benefits\ \$900|vigoro\ voucher\ benefit\ of\ \$900|vigoro\ voucher\ benefits\ of\ \$900|vigoro\ voucher\ benefit\ worth\ \$900|vigoro\ voucher\ benefits\ worth\ \$900|vigoro\ voucher\ benefit\ up\ to\ \$900|vigoro\ voucher\ benefits\ up\ to\ \$900|vigoro\ voucher\ benefit\ for\ moms|vigoro\ voucher\ benefits\ for\ moms|vigoro\ voucher\ benefit\ for\ mothers|vigoro\ voucher\ benefits\ for\ mothers|vigoro\ voucher\ benefit\ for\ kids|vigoro\ voucher\ benefits\ for\ kids|vigoro\ voucher\ benefit\ for\ children|vigoro\ voucher\ benefits\ for\ children|vigoro\ voucher\ benefit\ for\ seniors|vigoro\ voucher\ benefits\ for\ seniors|vigoro\ voucher\ benefit\ for\ retirees|vigoro\ voucher\ benefits\ for\ retirees|vigoro\ voucher\ benefit\ for\ veterans|vigoro\ voucher\ benefits\ for\ veterans|vigoro\ voucher\ benefit\ for\ spouses|vigoro\ voucher\ benefits\ for\ spouses|vigoro\ voucher\ benefit\ for\ partners|vigoro\ voucher\ benefits\ for\ partners|vigoro\ voucher\ benefit\ for\ families|vigoro\ voucher\ benefits\ for\ families|vigoro\ voucher\ benefit\ for\ dependents|vigoro\ voucher\ benefits\ for\ dependents|vigoro\ voucher\ benefit\ card|vigoro\ voucher\ benefits\ card|vigoro\ voucher\ benefit\ pass|vigoro\ voucher\ benefits\ pass|vigoro\ voucher\ benefit\ access|vigoro\ voucher\ benefits\ access|vigoro\ voucher\ benefit\ entry|vigoro\ voucher\ benefits\ entry|vigoro\ voucher\ benefit\ \$1000|vigoro\ voucher\ benefits\ \$1000|vigoro\ voucher\ benefit\ worth\ \$1000|vigoro\ voucher\ benefits\ worth\ \$1000|vigoro\ voucher\ benefit\ up\ to\ \$1000|vigoro\ voucher\ benefits\ up\ to\ \$1000|vigoro\ voucher\ benefit\ \$125|vigoro\ voucher\ benefits\ \$125|vigoro\ voucher\ benefit\ \$175|vigoro\ voucher\ benefits\ \$175|vigoro\ voucher\ benefit\ for\ grandparents|vigoro\ voucher\ benefits\ for\ grandparents|vigoro\ voucher\ benefit\ for\ toddlers|vigoro\ voucher\ benefits\ for\ toddlers|vigoro\ voucher\ benefit\ for\ infants|vigoro\ voucher\ benefits\ for\ infants|vigoro\ voucher\ benefit\ for\ babies|vigoro\ voucher\ benefits\ for\ babies|vigoro\ voucher\ benefit\ for\ teens|vigoro\ voucher\ benefits\ for\ teens|vigoro\ voucher\ benefit\ for\ teenagers|vigoro\ voucher\ benefits\ for\ teenagers|vigoro\ voucher\ benefit\ for\ adults|vigoro\ voucher\ benefits\ for\ adults|vigoro\ voucher\ benefit\ for\ women|vigoro\ voucher\ benefits\ for\ women|vigoro\ voucher\ benefit\ for\ men|vigoro\ voucher\ benefits\ for\ men|vigoro\ voucher\ benefit\ for\ girls|vigoro\ voucher\ benefits\ for\ girls|vigoro\ voucher\ benefit\ for\ boys|vigoro\ voucher\ benefits\ for\ boys|vigoro\ voucher\ benefit\ ticket|vigoro\ voucher\ benefits\ ticket|vigoro\ voucher\ benefits\ voucher|vigoro\ voucher\ benefit\ membership|vigoro\ voucher\ benefits\ membership|vigoro\ voucher\ benefit\ subscription|vigoro\ voucher\ benefits\ subscription|vigoro\ voucher\ benefit\ \$1500|vigoro\ voucher\ benefits\ \$1500|vigoro\ voucher\ benefit\ worth\ \$1500|vigoro\ voucher\ benefits\ worth\ \$1500|vigoro\ voucher\ benefit\ up\ to\ \$1500|vigoro\ voucher\ benefits\ up\ to\ \$1500|vigoro\ voucher\ benefit\ \$225|vigoro\ voucher\ benefits\ \$225|vigoro\ voucher\ benefit\ \$275|vigoro\ voucher\ benefits\ \$275|vigoro\ voucher\ benefit\ is\ included|vigoro\ voucher\ benefits\ are\ included|vigoro\ voucher\ benefit\ is\ provided|vigoro\ voucher\ benefits\ are\ provided|vigoro\ voucher\ benefit\ \-\ included|vigoro\ voucher\ benefits\ \-\ included|vigoro\ voucher\ benefit\ \-\ provided|vigoro\ voucher\ benefits\ \-\ provided|a\ monthly\ vigoro\ voucher\ benefit|a\ monthly\ vigoro\ voucher\ benefits|the\ monthly\ vigoro\ voucher\ benefit|vigoro\ voucher\ benefit\ per\ month|vigoro\ voucher\ benefits\ per\ month|vigoro\ voucher\ benefit\ per\ year|vigoro\ voucher\ benefits\ per\ year|vigoro\ voucher\ benefit\ \(worth\ \$100\)|vigoro\ voucher\ benefits\ \(worth\ \$100\)|vigoro\ voucher\ benefit\ \&\ more|vigoro\ voucher\ benefits\ \&\ more|vigoro\ voucher\ benefit\ from\ day\ one|vigoro\ voucher\ benefits\ from\ day\ one|vigoro\ voucher\ benefit\ for\ every\ employee|vigoro\ voucher\ benefits\ for\ every\ employee|vigoro\ voucher\ benefit\ for\ each\ employee|vigoro\ voucher\ benefits\ for\ each\ employee|vigoro\ voucher\ benefit\ for\ every\ worker|vigoro\ voucher\ benefits\ for\ every\ worker|vigoro\ voucher\ benefit\ for\ each\ worker|vigoro\ voucher\ benefits\ for\ each\ worker|vigoro\ voucher\ benefit\ for\ employee|vigoro\ voucher\ benefits\ for\ employee|vigoro\ voucher\ benefit\ for\ worker|vigoro\ voucher\ benefits\ for\ worker|vigoro\ voucher\ benefit\ for\ all\ the\ staff|vigoro\ voucher\ benefits\ for\ all\ the\ staff|vigoro\ voucher\ benefit\ for\ all\ the\ employees|vigoro\ voucher\ benefits\ for\ all\ the\ employees|vigoro\ voucher\ benefit\ perks|vigoro\ voucher\ benefits\ perks|vigoro\ voucher\ benefit\ weekly|vigoro\ voucher\ benefits\ weekly|vigoro\ voucher\ benefit\ \$700|vigoro\ voucher\ benefits\ \$700|vigoro\ voucher\ benefit\ \$500|vigoro\ voucher\ benefits\ \$500|vigoro\ voucher\ benefit\ worth\ \$950|vigoro\ voucher\ benefits\ worth\ \$950|vigoro\ voucher\ benefit\ worth\ \$700|vigoro\ voucher\ benefits\ worth\ \$700|vigoro\ voucher\ benefit\ up\ to\ \$700|vigoro\ voucher\ benefits\ up\ to\ \$700|vigoro\ voucher\ benefit\ for\ sons|vigoro\ voucher\ benefits\ for\ sons|vigoro\ voucher\ benefit\ for\ daughters|vigoro\ voucher\ benefits\ for\ daughters|vigoro\ voucher\ benefit\ for\ siblings|vigoro\ voucher\ benefits\ for\ siblings|vigoro\ voucher\ benefit\ for\ brothers|vigoro\ voucher\ benefits\ for\ brothers|vigoro\ voucher\ benefit\ for\ sisters|vigoro\ voucher\ benefits\ for\ sisters|vigoro\ voucher\ benefit\ for\ husbands|vigoro\ voucher\ benefits\ for\ husbands|vigoro\ voucher\ benefit\ for\ wives|vigoro\ voucher\ benefits\ for\ wives|vigoro\ voucher\ benefit\ for\ grandchildren|vigoro\ voucher\ benefits\ for\ grandchildren|vigoro\ voucher\ benefit\ for\ nieces|vigoro\ voucher\ benefits\ for\ nieces|vigoro\ voucher\ benefit\ for\ nephews|vigoro\ voucher\ benefits\ for\ nephews|vigoro\ voucher\ benefit\ for\ uncles|vigoro\ voucher\ benefits\ for\ uncles|vigoro\ voucher\ benefit\ for\ aunts|vigoro\ voucher\ benefits\ for\ aunts|vigoro\ voucher\ benefit\ for\ cousins|vigoro\ voucher\ benefits\ for\ cousins|vigoro\ voucher\ benefit\ wallet|vigoro\ voucher\ benefits\ wallet|vigoro\ voucher\ benefit\ gift|vigoro\ voucher\ benefits\ gift|vigoro\ voucher\ benefit\ coupon|vigoro\ voucher\ benefits\ coupon|vigoro\ voucher\ benefit\ deal|vigoro\ voucher\ benefits\ deal|vigoro\ voucher\ benefit\ credit\ card|vigoro\ voucher\ benefits\ credit\ card|vigoro\ voucher\ benefit\ gift\ card|vigoro\ voucher\ benefits\ gift\ card|vigoro\ voucher\ benefit\ \$2000|vigoro\ voucher\ benefits\ \$2000|vigoro\ voucher\ benefit\ worth\ \$2000|vigoro\ voucher\ benefits\ worth\ \$2000|vigoro\ voucher\ benefit\ up\ to\ \$2000|vigoro\ voucher\ benefits\ up\ to\ \$2000|vigoro\ voucher\ benefit\ \$325|vigoro\ voucher\ benefits\ \$325|vigoro\ voucher\ benefit\ \$375|vigoro\ voucher\ benefits\ \$375|vigoro\ voucher\ benefit…|vigoro\ voucher\ benefits…|vigoro\ voucher\ benefit\ …|vigoro\ voucher\ benefits\ …|vigoro\ voucher\ benefit\-|vigoro\ voucher\ benefits\-|vigoro\ voucher\ benefit\ \-|vigoro\ voucher\ benefits\ \-|vigoro\ voucher\ benefit–|vigoro\ voucher\ benefits–|vigoro\ voucher\ benefit—|vigoro\ voucher\ benefits—|vigoro\ voucher\ benefit\ wallet\ for\ employees|vigoro\ voucher\ benefits\ wallet\ for\ employees|vigoro\ voucher\ benefit\ wallet\ for\ staff|vigoro\ voucher\ benefits\ wallet\ for\ staff|vigoro\ voucher\ benefit\ for\ in\-laws|vigoro\ voucher\ benefits\ for\ in\-laws|vigoro\ voucher\ benefit\ for\ stepchildren|vigoro\ voucher\ benefits\ for\ stepchildren|vigoro\ voucher\ benefit\ for\ stepkids|vigoro\ voucher\ benefits\ for\ stepkids|vigoro\ voucher\ benefit\ for\ foster\ children|vigoro\ voucher\ benefits\ for\ foster\ children|vigoro\ voucher\ benefit\ for\ adopted\ children|vigoro\ voucher\ benefits\ for\ adopted\ children|vigoro\ voucher\ benefit\ for\ godchildren|vigoro\ voucher\ benefits\ for\ godchildren|vigoro\ voucher\ benefit\ for\ grandsons|vigoro\ voucher\ benefits\ for\ grandsons|vigoro\ voucher\ benefit\ for\ granddaughters|vigoro\ voucher\ benefits\ for\ granddaughters|vigoro\ voucher\ benefit\ for\ great\-grandchildren|vigoro\ voucher\ benefits\ for\ great\-grandchildren|vigoro\ voucher\ benefit\ for\ parents\-in\-law|vigoro\ voucher\ benefits\ for\ parents\-in\-law|vigoro\ voucher\ benefit\ for\ mothers\-in\-law|vigoro\ voucher\ benefits\ for\ mothers\-in\-law|vigoro\ voucher\ benefit\ for\ fathers\-in\-law|vigoro\ voucher\ benefits\ for\ fathers\-in\-law|vigoro\ voucher\ benefit\ for\ sisters\-in\-law|vigoro\ voucher\ benefits\ for\ sisters\-in\-law|vigoro\ voucher\ benefit\ for\ brothers\-in\-law|vigoro\ voucher\ benefits\ for\ brothers\-in\-law|vigoro\ voucher\ benefit\ check|vigoro\ voucher\ benefits\ check|vigoro\ voucher\ benefit\ payout|vigoro\ voucher\ benefits\ payout|vigoro\ voucher\ benefit\ app|vigoro\ voucher\ benefits\ app|vigoro\ voucher\ benefit\ portal|vigoro\ voucher\ benefits\ portal|vigoro\ voucher\ benefit\ account|vigoro\ voucher\ benefits\ account|vigoro\ voucher\ benefit\ balance|vigoro\ voucher\ benefits\ balance|vigoro\ voucher\ benefit\ \$2500|vigoro\ voucher\ benefits\ \$2500|vigoro\ voucher\ benefit\ worth\ \$2500|vigoro\ voucher\ benefits\ worth\ \$2500|vigoro\ voucher\ benefit\ up\ to\ \$2500|vigoro\ voucher\ benefits\ up\ to\ \$2500|vigoro\ voucher\ benefit\ \$100|vigoro\ voucher\ benefits\ \$100|vigoro\ voucher\ benefit\ \$425|vigoro\ voucher\ benefits\ \$425|vigoro\ voucher\ benefit\ \$475|vigoro\ voucher\ benefits\ \$475|vigoro\ voucher\ benefit\ each\ month|vigoro\ voucher\ benefits\ each\ month|vigoro\ voucher\ benefit\ every\ month|vigoro\ voucher\ benefits\ every\ month|vigoro\ voucher\ benefit\ each\ year|vigoro\ voucher\ benefits\ each\ year|vigoro\ voucher\ benefit\ every\ year|vigoro\ voucher\ benefits\ every\ year|vigoro\ voucher\ benefit\ each\ week|vigoro\ voucher\ benefits\ each\ week|vigoro\ voucher\ benefit\ every\ week|vigoro\ voucher\ benefits\ every\ week|vigoro\ voucher\ benefit\ each\ day|vigoro\ voucher\ benefits\ each\ day|vigoro\ voucher\ benefit\ every\ day|vigoro\ voucher\ benefits\ every\ day|vigoro\ voucher\ benefit\ per\ week|vigoro\ voucher\ benefits\ per\ week|vigoro\ voucher\ benefit\ per\ day|vigoro\ voucher\ benefits\ per\ day|vigoro\ voucher\ benefit;|vigoro\ voucher\ benefits;|vigoro\ voucher\ benefit,|vigoro\ voucher\ benefits,|vigoro\ voucher\ benefit\ check\ for\ employees|vigoro\ voucher\ benefits\ check\ for\ employees|vigoro\ voucher\ benefit\ account\ for\ staff|vigoro\ voucher\ benefits\ account\ for\ staff|free\ vigoro\ voucher\ benefits\ for\ all\ staff|free\ vigoro\ voucher\ benefit\ for\ all\ employees|free\ vigoro\ voucher\ benefits\ for\ all\ employees|free\ vigoro\ voucher\ benefits\ for\ team|free\ vigoro\ voucher\ benefit\ for\ volunteers|free\ vigoro\ voucher\ benefits\ for\ volunteers|free\ vigoro\ voucher\ benefit\ for\ workers|free\ vigoro\ voucher\ benefits\ for\ workers|free\ vigoro\ voucher\ benefit\ for\ everyone|free\ vigoro\ voucher\ benefits\ for\ everyone|free\ vigoro\ voucher\ benefit\ for\ team\ members|free\ vigoro\ voucher\ benefits\ for\ team\ members|free\ vigoro\ voucher\ benefit\ for\ colleagues|free\ vigoro\ voucher\ benefits\ for\ colleagues|includes\ vigoro\ voucher\ benefit\ for\ staff|includes\ vigoro\ voucher\ benefits\ for\ staff|includes\ vigoro\ voucher\ benefit\ for\ employees|includes\ vigoro\ voucher\ benefits\ for\ employees|includes\ vigoro\ voucher\ benefit\ for\ all\ staff|includes\ vigoro\ voucher\ benefits\ for\ all\ staff|includes\ vigoro\ voucher\ benefit\ for\ all\ employees|includes\ vigoro\ voucher\ benefits\ for\ all\ employees|includes\ vigoro\ voucher\ benefit\ for\ team|includes\ vigoro\ voucher\ benefits\ for\ team|includes\ vigoro\ voucher\ benefit\ for\ volunteers|includes\ vigoro\ voucher\ benefits\ for\ volunteers|includes\ vigoro\ voucher\ benefit\ for\ workers|includes\ vigoro\ voucher\ benefits\ for\ workers|includes\ vigoro\ voucher\ benefit\ for\ everyone|includes\ vigoro\ voucher\ benefits\ for\ everyone|includes\ vigoro\ voucher\ benefit\ for\ team\ members|includes\ vigoro\ voucher\ benefits\ for\ team\ members|includes\ vigoro\ voucher\ benefit\ for\ colleagues|includes\ vigoro\ voucher\ benefits\ for\ colleagues|with\ vigoro\ voucher\ benefit\ for\ staff|with\ vigoro\ voucher\ benefits\ for\ staff|with\ vigoro\ voucher\ benefit\ for\ employees|with\ vigoro\ voucher\ benefits\ for\ employees|with\ vigoro\ voucher\ benefit\ for\ all\ staff|with\ vigoro\ voucher\ benefits\ for\ all\ staff|with\ vigoro\ voucher\ benefit\ for\ all\ employees|with\ vigoro\ voucher\ benefits\ for\ all\ employees|with\ vigoro\ voucher\ benefit\ for\ team|with\ vigoro\ voucher\ benefits\ for\ team|with\ vigoro\ voucher\ benefit\ for\ volunteers|with\ vigoro\ voucher\ benefits\ for\ volunteers|with\ vigoro\ voucher\ benefit\ for\ workers|with\ vigoro\ voucher\ benefits\ for\ workers|with\ vigoro\ voucher\ benefit\ for\ everyone|with\ vigoro\ voucher\ benefits\ for\ everyone|with\ vigoro\ voucher\ benefit\ for\ team\ members|with\ vigoro\ voucher\ benefits\ for\ team\ members|with\ vigoro\ voucher\ benefit\ for\ colleagues|with\ vigoro\ voucher\ benefits\ for\ colleagues|our\ vigoro\ voucher\ benefits\ for\ employees|our\ vigoro\ voucher\ benefit\ for\ all\ staff|our\ vigoro\ voucher\ benefits\ for\ all\ staff|our\ vigoro\ voucher\ benefit\ for\ all\ employees|our\ vigoro\ voucher\ benefits\ for\ all\ employees|our\ vigoro\ voucher\ benefits\ for\ team|our\ vigoro\ voucher\ benefit\ for\ volunteers|our\ vigoro\ voucher\ benefits\ for\ volunteers|our\ vigoro\ voucher\ benefit\ for\ workers|our\ vigoro\ voucher\ benefits\ for\ workers|our\ vigoro\ voucher\ benefit\ for\ everyone|our\ vigoro\ voucher\ benefits\ for\ everyone|our\ vigoro\ voucher\ benefit\ for\ team\ members|our\ vigoro\ voucher\ benefits\ for\ team\ members|our\ vigoro\ voucher\ benefit\ for\ colleagues|our\ vigoro\ voucher\ benefits\ for\ colleagues|your\ vigoro\ voucher\ benefits\ for\ staff|your\ vigoro\ voucher\ benefit\ for\ employees|your\ vigoro\ voucher\ benefits\ for\ employees|your\ vigoro\ voucher\ benefit\ for\ all\ staff|your\ vigoro\ voucher\ benefits\ for\ all\ staff|your\ vigoro\ voucher\ benefit\ for\ all\ employees|your\ vigoro\ voucher\ benefits\ for\ all\ employees|your\ vigoro\ voucher\ benefit\ for\ team|your\ vigoro\ voucher\ benefits\ for\ team|your\ vigoro\ voucher\ benefit\ for\ volunteers|your\ vigoro\ voucher\ benefits\ for\ volunteers|your\ vigoro\ voucher\ benefit\ for\ workers|your\ vigoro\ voucher\ benefits\ for\ workers|your\ vigoro\ voucher\ benefit\ for\ everyone|your\ vigoro\ voucher\ benefits\ for\ everyone|your\ vigoro\ voucher\ benefit\ for\ team\ members|your\ vigoro\ voucher\ benefits\ for\ team\ members|your\ vigoro\ voucher\ benefit\ for\ colleagues|your\ vigoro\ voucher\ benefits\ for\ colleagues|vigoro\ voucher\ benefit\ for\ widows|vigoro\ voucher\ benefits\ for\ widows|vigoro\ voucher\ benefit\ for\ widowers|vigoro\ voucher\ benefits\ for\ widowers|vigoro\ voucher\ benefit\ for\ orphans|vigoro\ voucher\ benefits\ for\ orphans|vigoro\ voucher\ benefit\ for\ foster\ parents|vigoro\ voucher\ benefits\ for\ foster\ parents|vigoro\ voucher\ benefit\ for\ single\ parents|vigoro\ voucher\ benefits\ for\ single\ parents|vigoro\ voucher\ benefit\ for\ new\ parents|vigoro\ voucher\ benefits\ for\ new\ parents|vigoro\ voucher\ benefit\ for\ expecting\ mothers|vigoro\ voucher\ benefits\ for\ expecting\ mothers|vigoro\ voucher\ benefit\ for\ pregnant\ women|vigoro\ voucher\ benefits\ for\ pregnant\ women|vigoro\ voucher\ benefit\ helpline|vigoro\ voucher\ benefits\ helpline|vigoro\ voucher\ benefit\ hotline|vigoro\ voucher\ benefits\ hotline|vigoro\ voucher\ benefit\ center|vigoro\ voucher\ benefits\ center|vigoro\ voucher\ benefit\ centre|vigoro\ voucher\ benefits\ centre|vigoro\ voucher\ benefit\ office|vigoro\ voucher\ benefits\ office|vigoro\ voucher\ benefit\ desk|vigoro\ voucher\ benefits\ desk|vigoro\ voucher\ benefit\ line|vigoro\ voucher\ benefits\ line|vigoro\ voucher\ benefit\ \$3000|vigoro\ voucher\ benefits\ \$3000|vigoro\ voucher\ benefit\ worth\ \$3000|vigoro\ voucher\ benefits\ worth\ \$3000|vigoro\ voucher\ benefit\ up\ to\ \$3000|vigoro\ voucher\ benefits\ up\ to\ \$3000|vigoro\ voucher\ benefit\ \$525|vigoro\ voucher\ benefits\ \$525|vigoro\ voucher\ benefit\ \$575|vigoro\ voucher\ benefits\ \$575|vigoro\ voucher\ benefit\ twice\ a\ month|vigoro\ voucher\ benefits\ twice\ a\ month|vigoro\ voucher\ benefit\ twice\ a\ year|vigoro\ voucher\ benefits\ twice\ a\ year|vigoro\ voucher\ benefit\ once\ a\ month|vigoro\ voucher\ benefits\ once\ a\ month|vigoro\ voucher\ benefit\ once\ a\ year|vigoro\ voucher\ benefits\ once\ a\ year|vigoro\ voucher\ benefit\.\.|vigoro\ voucher\ benefits\.\.|free\ vigoro\-voucher\ benefit|free\ vigoro\-voucher\ benefits|includes\ vigoro\-voucher\ benefit|includes\ vigoro\-voucher\ benefits|with\ vigoro\-voucher\ benefit|with\ vigoro\-voucher\ benefits|our\ vigoro\-voucher\ benefit|our\ vigoro\-voucher\ benefits|your\ vigoro\-voucher\ benefit|your\ vigoro\-voucher\ benefits|a\ vigoro\-voucher\ benefits|the\ vigoro\-voucher\ benefit|monthly\ vigoro\-voucher\ benefit|monthly\ vigoro\-voucher\ benefits|annual\ vigoro\-voucher\ benefit|annual\ vigoro\-voucher\ benefits|generous\ vigoro\-voucher\ benefit|generous\ vigoro\-voucher\ benefits|paid\ vigoro\-voucher\ benefit|paid\ vigoro\-voucher\ benefits|vigoro\-voucher\ benefits\ for\ employees|vigoro\-voucher\ benefits\ for\ all\ staff|vigoro\-voucher\ benefits\ for\ all\ employees|vigoro\-voucher\ benefits\ for\ team|vigoro\-voucher\ benefit\ for\ volunteers|vigoro\-voucher\ benefits\ for\ volunteers|vigoro\-voucher\ benefit\ for\ workers|vigoro\-voucher\ benefits\ for\ workers|vigoro\-voucher\ benefit\ for\ everyone|vigoro\-voucher\ benefits\ for\ everyone|vigoro\-voucher\ benefit\ for\ team\ members|vigoro\-voucher\ benefits\ for\ team\ members|vigoro\-voucher\ benefit\ for\ colleagues|vigoro\-voucher\ benefits\ for\ colleagues|vigoro\-voucher\ benefit\ for\ contractors|vigoro\-voucher\ benefits\ for\ contractors|vigoro\-voucher\ benefit\ for\ interns|vigoro\-voucher\ benefits\ for\ interns|vigoro\-voucher\ benefit\ package|vigoro\-voucher\ benefits\ package|vigoro\-voucher\ benefit\ scheme|vigoro\-voucher\ benefits\ scheme|vigoro\-voucher\ benefit\ policy|vigoro\-voucher\ benefits\ policy|vigoro\-voucher\ benefit\ perk|vigoro\-voucher\ benefits\ perk|vigoro\-voucher\ benefit\ options|vigoro\-voucher\ benefits\ options|vigoro\ voucher\ benefit\ \$3500|vigoro\ voucher\ benefits\ \$3500|vigoro\ voucher\ benefit\ worth\ \$3500|vigoro\ voucher\ benefits\ worth\ \$3500|vigoro\ voucher\ benefit\ up\ to\ \$3500|vigoro\ voucher\ benefits\ up\ to\ \$3500|vigoro\ voucher\ benefit\ \$625|vigoro\ voucher\ benefits\ \$625|vigoro\ voucher\ benefit\ \$675|vigoro\ voucher\ benefits\ \$675|vigoro\ voucher\ benefit\ for\ stepparents|vigoro\ voucher\ benefits\ for\ stepparents|vigoro\ voucher\ benefit\ for\ stepmothers|vigoro\ voucher\ benefits\ for\ stepmothers|vigoro\ voucher\ benefit\ for\ stepfathers|vigoro\ voucher\ benefits\ for\ stepfathers|vigoro\ voucher\ benefit\ for\ godparents|vigoro\ voucher\ benefits\ for\ godparents|vigoro\ voucher\ benefit\ for\ godmothers|vigoro\ voucher\ benefits\ for\ godmothers|vigoro\ voucher\ benefit\ for\ godfathers|vigoro\ voucher\ benefits\ for\ godfathers|vigoro\ voucher\ benefit\ for\ boyfriends|vigoro\ voucher\ benefits\ for\ boyfriends|vigoro\ voucher\ benefit\ for\ girlfriends|vigoro\ voucher\ benefits\ for\ girlfriends|vigoro\ voucher\ benefit\ marketplace|vigoro\ voucher\ benefits\ marketplace|vigoro\ voucher\ benefit\ store|vigoro\ voucher\ benefits\ store|vigoro\ voucher\ benefit\ shop|vigoro\ voucher\ benefits\ shop|vigoro\ voucher\ benefit\ catalog|vigoro\ voucher\ benefits\ catalog|vigoro\ voucher\ benefit\ catalogue|vigoro\ voucher\ benefits\ catalogue|vigoro\ voucher\ benefit\ directory|vigoro\ voucher\ benefits\ directory|vigoro\ voucher\ benefit\ guide|vigoro\ voucher\ benefits\ guide|vigoro\ voucher\ benefit\ handbook|vigoro\ voucher\ benefits\ handbook|vigoro\ voucher\ benefit\ every\ other\ month|vigoro\ voucher\ benefits\ every\ other\ month|vigoro\ voucher\ benefit\ every\ other\ year|vigoro\ voucher\ benefits\ every\ other\ year|vigoro\ voucher\ benefit\ every\ other\ week|vigoro\ voucher\ benefits\ every\ other\ week|vigoro\ voucher\ benefit\ twice\ weekly|vigoro\ voucher\ benefits\ twice\ weekly|vigoro\ voucher\ benefit\ twice\ monthly|vigoro\ voucher\ benefits\ twice\ monthly|vigoro\ voucher\ benefit\ twice\ yearly|vigoro\ voucher\ benefits\ twice\ yearly|vigoro\ voucher\ benefit\ once\ weekly|vigoro\ voucher\ benefits\ once\ weekly|vigoro\ voucher\ benefits\.\.\.|"vigoro\ voucher\ benefit"|"vigoro\ voucher\ benefits"|'vigoro\ voucher\ benefit'|'vigoro\ voucher\ benefits'|“vigoro\ voucher\ benefit”|“vigoro\ voucher\ benefits”|‘vigoro\ voucher\ benefit’|‘vigoro\ voucher\ benefits’|\[vigoro\ voucher\ benefit\]|\[vigoro\ voucher\ benefits\]|\{vigoro\ voucher\ benefit\}|\{vigoro\ voucher\ benefits\}|«vigoro\ voucher\ benefit»|«vigoro\ voucher\ benefits»|\(vigoro\ voucher\ benefit|\(vigoro\ voucher\ benefits|\[vigoro\ voucher\ benefit|\[vigoro\ voucher\ benefits|vigoro​\ voucher\ benefit|vigoro​\ voucher\ benefits|vigoro\ voucher\ bene​fit|vigoro\ voucher\ bene​fits|vigoro‌\ voucher\ benefit|vigoro‌\ voucher\ benefits|vigoro\ voucher\ bene‌fit|vigoro\ voucher\ bene‌fits|vigoro‍\ voucher\ benefit|vigoro‍\ voucher\ benefits|vigoro\ voucher\ bene‍fit|vigoro\ voucher\ bene‍fits|vigoro­\ voucher\ benefit|vigoro­\ voucher\ benefits|vigoro\ voucher\ bene­fit|vigoro\ voucher\ bene­fits|vigoro⁠\ voucher\ benefit|vigoro⁠\ voucher\ benefits|vigoro\ voucher\ bene⁠fit|vigoro\ voucher\ bene⁠fits|vigoro﻿\ voucher\ benefit|vigoro﻿\ voucher\ benefits|vigoro\ voucher\ bene﻿fit|vigoro\ voucher\ bene﻿fits|vigoro\ voucher\ benefit\ \&\ perks|vigoro\ voucher\ benefits\ \&\ perks|vigoro\ voucher\ benefit\ \+\ perks|vigoro\ voucher\ benefits\ \+\ perks|vigoro\ voucher\ benefit\ \&\ benefits|vigoro\ voucher\ benefits\ \&\ benefits|vigoro\ voucher\ benefit\ \+\ benefits|vigoro\ voucher\ benefits\ \+\ benefits|vigoro\ voucher\ benefit\ \&\ extras|vigoro\ voucher\ benefits\ \&\ extras|vigoro\ voucher\ benefit\ \+\ extras|vigoro\ voucher\ benefits\ \+\ extras|plus\ vigoro\ voucher\ benefit|plus\ vigoro\ voucher\ benefits|plus\ vigoro\ voucher\ benefit\ program|plus\ vigoro\ voucher\ benefits\ program|also\ vigoro\ voucher\ benefit|also\ vigoro\ voucher\ benefits|also\ vigoro\ voucher\ benefit\ program|also\ vigoro\ voucher\ benefits\ program|our\ vigoro\ voucher\ benefit\ scheme|our\ vigoro\ voucher\ benefits\ scheme|our\ vigoro\ voucher\ benefit\ perk|our\ vigoro\ voucher\ benefits\ perk|your\ vigoro\ voucher\ benefits\ program|your\ vigoro\ voucher\ benefits\ plan|your\ vigoro\ voucher\ benefit\ package|your\ vigoro\ voucher\ benefits\ package|your\ vigoro\ voucher\ benefit\ scheme|your\ vigoro\ voucher\ benefits\ scheme|your\ vigoro\ voucher\ benefit\ perk|your\ vigoro\ voucher\ benefits\ perk|the\ vigoro\ voucher\ benefits\ program|the\ vigoro\ voucher\ benefits\ scheme|the\ vigoro\ voucher\ benefits\ perk|a\ vigoro\ voucher\ benefits\ scheme|a\ vigoro\ voucher\ benefits\ perk|free\ vigoro\ voucher\ benefit\ package|free\ vigoro\ voucher\ benefits\ package|free\ vigoro\ voucher\ benefit\ scheme|free\ vigoro\ voucher\ benefits\ scheme|free\ vigoro\ voucher\ benefit\ perk|free\ vigoro\ voucher\ benefits\ perk|staff\ vigoro\ voucher\ benefits\ program|staff\ vigoro\ voucher\ benefit\ plan|staff\ vigoro\ voucher\ benefits\ plan|staff\ vigoro\ voucher\ benefit\ package|staff\ vigoro\ voucher\ benefits\ package|staff\ vigoro\ voucher\ benefit\ scheme|staff\ vigoro\ voucher\ benefits\ scheme|staff\ vigoro\ voucher\ benefit\ perk|staff\ vigoro\ voucher\ benefits\ perk|employee\ vigoro\ voucher\ benefits\ plan|employee\ vigoro\ voucher\ benefit\ package|employee\ vigoro\ voucher\ benefits\ package|employee\ vigoro\ voucher\ benefit\ scheme|employee\ vigoro\ voucher\ benefits\ scheme|employee\ vigoro\ voucher\ benefit\ perk|employee\ vigoro\ voucher\ benefits\ perk|monthly\ vigoro\ voucher\ benefit\ scheme|monthly\ vigoro\ voucher\ benefits\ scheme|monthly\ vigoro\ voucher\ benefit\ perk|monthly\ vigoro\ voucher\ benefits\ perk|annual\ vigoro\ voucher\ benefits\ program|annual\ vigoro\ voucher\ benefits\ plan|annual\ vigoro\ voucher\ benefits\ package|annual\ vigoro\ voucher\ benefit\ scheme|annual\ vigoro\ voucher\ benefits\ scheme|annual\ vigoro\ voucher\ benefit\ perk|annual\ vigoro\ voucher\ benefits\ perk|generous\ vigoro\ voucher\ benefits\ plan|generous\ vigoro\ voucher\ benefits\ package|generous\ vigoro\ voucher\ benefit\ scheme|generous\ vigoro\ voucher\ benefits\ scheme|generous\ vigoro\ voucher\ benefit\ perk|generous\ vigoro\ voucher\ benefits\ perk|paid\ vigoro\ voucher\ benefit\ program|paid\ vigoro\ voucher\ benefits\ program|paid\ vigoro\ voucher\ benefit\ plan|paid\ vigoro\ voucher\ benefits\ plan|paid\ vigoro\ voucher\ benefit\ package|paid\ vigoro\ voucher\ benefits\ package|paid\ vigoro\ voucher\ benefit\ scheme|paid\ vigoro\ voucher\ benefits\ scheme|paid\ vigoro\ voucher\ benefit\ perk|paid\ vigoro\ voucher\ benefits\ perk|includes\ vigoro\ voucher\ benefits\ program|includes\ vigoro\ voucher\ benefit\ plan|includes\ vigoro\ voucher\ benefits\ plan|includes\ vigoro\ voucher\ benefit\ package|includes\ vigoro\ voucher\ benefits\ package|includes\ vigoro\ voucher\ benefit\ scheme|includes\ vigoro\ voucher\ benefits\ scheme|includes\ vigoro\ voucher\ benefit\ perk|includes\ vigoro\ voucher\ benefits\ perk|with\ vigoro\ voucher\ benefit\ program|with\ vigoro\ voucher\ benefits\ program|with\ vigoro\ voucher\ benefit\ plan|with\ vigoro\ voucher\ benefits\ plan|with\ vigoro\ voucher\ benefit\ package|with\ vigoro\ voucher\ benefits\ package|with\ vigoro\ voucher\ benefit\ scheme|with\ vigoro\ voucher\ benefits\ scheme|with\ vigoro\ voucher\ benefit\ perk|with\ vigoro\ voucher\ benefits\ perk|vigoro\ voucher\ benefit\ for\ fiances|vigoro\ voucher\ benefits\ for\ fiances|vigoro\ voucher\ benefit\ for\ fiancees|vigoro\ voucher\ benefits\ for\ fiancees|vigoro\ voucher\ benefit\ for\ roommates|vigoro\ voucher\ benefits\ for\ roommates|vigoro\ voucher\ benefit\ for\ housemates|vigoro\ voucher\ benefits\ for\ housemates|vigoro\ voucher\ benefit\ for\ neighbors|vigoro\ voucher\ benefits\ for\ neighbors|vigoro\ voucher\ benefit\ for\ neighbours|vigoro\ voucher\ benefits\ for\ neighbours|vigoro\ voucher\ benefit\ for\ guests|vigoro\ voucher\ benefits\ for\ guests|vigoro\ voucher\ benefit\ for\ visitors|vigoro\ voucher\ benefits\ for\ visitors|vigoro\ voucher\ benefit\ lounge|vigoro\ voucher\ benefits\ lounge|vigoro\ voucher\ benefit\ room|vigoro\ voucher\ benefits\ room|vigoro\ voucher\ benefit\ space|vigoro\ voucher\ benefits\ space|vigoro\ voucher\ benefit\ area|vigoro\ voucher\ benefits\ area|vigoro\ voucher\ benefit\ zone|vigoro\ voucher\ benefits\ zone|vigoro\ voucher\ benefit\ corner|vigoro\ voucher\ benefits\ corner|vigoro\ voucher\ benefit\ hub|vigoro\ voucher\ benefits\ hub|vigoro\ voucher\ benefit\ club|vigoro\ voucher\ benefits\ club|vigoro\ voucher\ benefit\ \$4000|vigoro\ voucher\ benefits\ \$4000|vigoro\ voucher\ benefit\ worth\ \$4000|vigoro\ voucher\ benefits\ worth\ \$4000|vigoro\ voucher\ benefit\ up\ to\ \$4000|vigoro\ voucher\ benefits\ up\ to\ \$4000|vigoro\ voucher\ benefit\ \$725|vigoro\ voucher\ benefits\ \$725|vigoro\ voucher\ benefit\ \$775|vigoro\ voucher\ benefits\ \$775|vigoro\ voucher\ benefit\ every\ fortnight|vigoro\ voucher\ benefits\ every\ fortnight|vigoro\ voucher\ benefit\ fortnightly|vigoro\ voucher\ benefits\ fortnightly|vigoro\ voucher\ benefit\ biweekly|vigoro\ voucher\ benefits\ biweekly|vigoro\ voucher\ benefit\ every\ two\ weeks|vigoro\ voucher\ benefits\ every\ two\ weeks|vigoro\ voucher\ benefit\ every\ two\ months|vigoro\ voucher\ benefits\ every\ two\ months|vigoro\ voucher\ benefit\~|vigoro\ voucher\ benefits\~|vigoro\ voucher\ benefit\*|vigoro\ voucher\ benefits\*|vigoro\ voucher\ benefit\ for\ landlords|vigoro\ voucher\ benefits\ for\ landlords|vigoro\ voucher\ benefit\ for\ landladies|vigoro\ voucher\ benefits\ for\ landladies|vigoro\ voucher\ benefit\ for\ tenants|vigoro\ voucher\ benefits\ for\ tenants|vigoro\ voucher\ benefit\ for\ renters|vigoro\ voucher\ benefits\ for\ renters|vigoro\ voucher\ benefit\ for\ homeowners|vigoro\ voucher\ benefits\ for\ homeowners|vigoro\ voucher\ benefit\ for\ residents|vigoro\ voucher\ benefits\ for\ residents|vigoro\ voucher\ benefit\ for\ occupants|vigoro\ voucher\ benefits\ for\ occupants|vigoro\ voucher\ benefit\ for\ dwellers|vigoro\ voucher\ benefits\ for\ dwellers|vigoro\ voucher\ benefit\ for\ lodgers|vigoro\ voucher\ benefits\ for\ lodgers|vigoro\ voucher\ benefit\ for\ boarders|vigoro\ voucher\ benefits\ for\ boarders|vigoro\ voucher\ benefit\ arena|vigoro\ voucher\ benefits\ arena|vigoro\ voucher\ benefit\ stadium|vigoro\ voucher\ benefits\ stadium|vigoro\ voucher\ benefit\ venue|vigoro\ voucher\ benefits\ venue|vigoro\ voucher\ benefit\ campus|vigoro\ voucher\ benefits\ campus|vigoro\ voucher\ benefit\ facility|vigoro\ voucher\ benefits\ facility|vigoro\ voucher\ benefit\ complex|vigoro\ voucher\ benefits\ complex|vigoro\ voucher\ benefit\ pavilion|vigoro\ voucher\ benefits\ pavilion|vigoro\ voucher\ benefit\ terrace|vigoro\ voucher\ benefits\ terrace|vigoro\ voucher\ benefit\ balcony|vigoro\ voucher\ benefits\ balcony|vigoro\ voucher\ benefit\ deck|vigoro\ voucher\ benefits\ deck|vigoro\ voucher\ benefit\ patio|vigoro\ voucher\ benefits\ patio|vigoro\ voucher\ benefit\ \$4500|vigoro\ voucher\ benefits\ \$4500|vigoro\ voucher\ benefit\ worth\ \$4500|vigoro\ voucher\ benefits\ worth\ \$4500|vigoro\ voucher\ benefit\ up\ to\ \$4500|vigoro\ voucher\ benefits\ up\ to\ \$4500|vigoro\ voucher\ benefit\ \$825|vigoro\ voucher\ benefits\ \$825|vigoro\ voucher\ benefit\ \$875|vigoro\ voucher\ benefits\ \$875|vigoro\ voucher\ benefit\ each\ quarter|vigoro\ voucher\ benefits\ each\ quarter|vigoro\ voucher\ benefit\ per\ quarter|vigoro\ voucher\ benefits\ per\ quarter|vigoro\ voucher\ benefit\ every\ semester|vigoro\ voucher\ benefits\ every\ semester|vigoro\ voucher\ benefit\ each\ semester|vigoro\ voucher\ benefits\ each\ semester|vigoro\ voucher\ benefit\ per\ semester|vigoro\ voucher\ benefits\ per\ semester|vigoro\ voucher\ benefit\ every\ trimester|vigoro\ voucher\ benefits\ every\ trimester|vigoro\ voucher\ benefit\^|vigoro\ voucher\ benefits\^|vigoro\ voucher\ benefit\#|vigoro\ voucher\ benefits\#|vigoro\ voucher\ benefit@|vigoro\ voucher\ benefits@|•vigoro\ voucher\ benefit|•vigoro\ voucher\ benefits|\*\ vigoro\ voucher\ benefit|\*\ vigoro\ voucher\ benefits|>\ vigoro\ voucher\ benefit|>\ vigoro\ voucher\ benefits|—\ vigoro\ voucher\ benefit|—\ vigoro\ voucher\ benefits|–\ vigoro\ voucher\ benefit|–\ vigoro\ voucher\ benefits|enjoy\ vigoro\ voucher\ benefit|enjoy\ vigoro\ voucher\ benefits|enjoy\ vigoro\ voucher\ benefit\ program|enjoy\ vigoro\ voucher\ benefits\ program|get\ vigoro\ voucher\ benefit|get\ vigoro\ voucher\ benefits|get\ vigoro\ voucher\ benefit\ program|get\ vigoro\ voucher\ benefits\ program|receive\ vigoro\ voucher\ benefit|receive\ vigoro\ voucher\ benefits|receive\ vigoro\ voucher\ benefit\ program|receive\ vigoro\ voucher\ benefits\ program|offering\ vigoro\ voucher\ benefit|offering\ vigoro\ voucher\ benefits|offering\ vigoro\ voucher\ benefit\ program|offering\ vigoro\ voucher\ benefits\ program|providing\ vigoro\ voucher\ benefit|providing\ vigoro\ voucher\ benefits|providing\ vigoro\ voucher\ benefit\ program|providing\ vigoro\ voucher\ benefits\ program|featuring\ vigoro\ voucher\ benefit|featuring\ vigoro\ voucher\ benefits|featuring\ vigoro\ voucher\ benefit\ program|featuring\ vigoro\ voucher\ benefits\ program|vigoro\ voucher\ benefit\ \&\ rewards|vigoro\ voucher\ benefits\ \&\ rewards|vigoro\ voucher\ benefit\ \+\ rewards|vigoro\ voucher\ benefits\ \+\ rewards|vigoro\ voucher\ benefit\ \&\ savings|vigoro\ voucher\ benefits\ \&\ savings|vigoro\ voucher\ benefit\ \+\ savings|vigoro\ voucher\ benefits\ \+\ savings|vigoro\ voucher\ benefit\ \&\ discounts|vigoro\ voucher\ benefits\ \&\ discounts|vigoro\ voucher\ benefit\ \+\ discounts|vigoro\ voucher\ benefits\ \+\ discounts|‹vigoro\ voucher\ benefit›|‹vigoro\ voucher\ benefits›|„vigoro\ voucher\ benefit“|„vigoro\ voucher\ benefits“|〈vigoro\ voucher\ benefit〉|〈vigoro\ voucher\ benefits〉|​vigoro\ voucher\ benefit|​vigoro\ voucher\ benefits|vigoro\ voucher\ benefit​|vigoro\ voucher\ benefits​|⁠vigoro\ voucher\ benefit|⁠vigoro\ voucher\ benefits|vigoro\ voucher\ benefit⁠|vigoro\ voucher\ benefits⁠|﻿vigoro\ voucher\ benefit|﻿vigoro\ voucher\ benefits|vigoro\ voucher\ benefit﻿|vigoro\ voucher\ benefits﻿|great\ vigoro\ voucher\ benefit|great\ vigoro\ voucher\ benefits|great\ vigoro\ voucher\ benefit\ program|discounted\ vigoro\ voucher\ benefit|discounted\ vigoro\ voucher\ benefits|discounted\ vigoro\ voucher\ benefit\ program|employer\-paid\ vigoro\ voucher\ benefit|employer\-paid\ vigoro\ voucher\ benefits|employer\-paid\ vigoro\ voucher\ benefit\ program|company\-paid\ vigoro\ voucher\ benefit|company\-paid\ vigoro\ voucher\ benefits|company\-paid\ vigoro\ voucher\ benefit\ program|exclusive\ vigoro\ voucher\ benefit|exclusive\ vigoro\ voucher\ benefits|exclusive\ vigoro\ voucher\ benefit\ program|premium\ vigoro\ voucher\ benefit|premium\ vigoro\ voucher\ benefits|premium\ vigoro\ voucher\ benefit\ program|vigoro\ voucher\ benefit\ after\ probation|vigoro\ voucher\ benefits\ after\ probation|vigoro\ voucher\ benefit\ for\ part\-time\ employees|vigoro\ voucher\ benefits\ for\ part\-time\ employees|vigoro\ voucher\ benefit\ for\ full\-time\ employees|vigoro\ voucher\ benefits\ for\ full\-time\ employees|vigoro\ voucher\ benefit\?\?|vigoro\ voucher\ benefits\?\?|vigoro\ voucher\ benefits!\?|vigoro\ voucher\ benefit\ for\ customers|vigoro\ voucher\ benefits\ for\ customers|vigoro\ voucher\ benefit\ for\ clients|vigoro\ voucher\ benefits\ for\ clients|vigoro\ voucher\ benefits\ for\ members|vigoro\ voucher\ benefit\ for\ subscribers|vigoro\ voucher\ benefits\ for\ subscribers|vigoro\ voucher\ benefit\ for\ patrons|vigoro\ voucher\ benefits\ for\ patrons|vigoro\ voucher\ benefit\ for\ shoppers|vigoro\ voucher\ benefits\ for\ shoppers|vigoro\ voucher\ benefit\ for\ buyers|vigoro\ voucher\ benefits\ for\ buyers|vigoro\ voucher\ benefit\ for\ users|vigoro\ voucher\ benefits\ for\ users|vigoro\ voucher\ benefit\ studio|vigoro\ voucher\ benefits\ studio|vigoro\ voucher\ benefit\ gymnasium|vigoro\ voucher\ benefits\ gymnasium|vigoro\ voucher\ benefit\ courtyard|vigoro\ voucher\ benefits\ courtyard|vigoro\ voucher\ benefit\ garden|vigoro\ voucher\ benefits\ garden|vigoro\ voucher\ benefit\ rooftop|vigoro\ voucher\ benefits\ rooftop|vigoro\ voucher\ benefit\ clubhouse|vigoro\ voucher\ benefits\ clubhouse|vigoro\ voucher\ benefit\ lodge|vigoro\ voucher\ benefits\ lodge|vigoro\ voucher\ benefit\ resort|vigoro\ voucher\ benefits\ resort|vigoro\ voucher\ benefit\ \$5000|vigoro\ voucher\ benefits\ \$5000|vigoro\ voucher\ benefit\ worth\ \$5000|vigoro\ voucher\ benefits\ worth\ \$5000|vigoro\ voucher\ benefit\ up\ to\ \$5000|vigoro\ voucher\ benefits\ up\ to\ \$5000|vigoro\ voucher\ benefit\ \$925|vigoro\ voucher\ benefits\ \$925|vigoro\ voucher\ benefit\ \$975|vigoro\ voucher\ benefits\ \$975|vigoro\ voucher\ benefit\ per\ annum|vigoro\ voucher\ benefits\ per\ annum|vigoro\ voucher\ benefit\ each\ trimester|vigoro\ voucher\ benefits\ each\ trimester|vigoro\ voucher\ benefit\ per\ trimester|vigoro\ voucher\ benefits\ per\ trimester|vigoro\ voucher\ benefit\ every\ academic\ year|vigoro\ voucher\ benefits\ every\ academic\ year|vigoro\ voucher\ benefit\ each\ academic\ year|vigoro\ voucher\ benefits\ each\ academic\ year|claim\ vigoro\ voucher\ benefit|claim\ vigoro\ voucher\ benefits|redeem\ vigoro\ voucher\ benefit|redeem\ vigoro\ voucher\ benefits|unlock\ vigoro\ voucher\ benefit|unlock\ vigoro\ voucher\ benefits|access\ vigoro\ voucher\ benefit|access\ vigoro\ voucher\ benefits|explore\ vigoro\ voucher\ benefit|explore\ vigoro\ voucher\ benefits|discover\ vigoro\ voucher\ benefit|discover\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ \&\ bonuses|vigoro\ voucher\ benefits\ \&\ bonuses|vigoro\ voucher\ benefit\ \+\ bonuses|vigoro\ voucher\ benefits\ \+\ bonuses|vigoro\ voucher\ benefit\ \&\ offers|vigoro\ voucher\ benefits\ \&\ offers|vigoro\ voucher\ benefit\ \+\ offers|vigoro\ voucher\ benefits\ \+\ offers|vigoro\ voucher\ benefit\ \&\ deals|vigoro\ voucher\ benefits\ \&\ deals|vigoro\ voucher\ benefit\ \+\ deals|vigoro\ voucher\ benefits\ \+\ deals|《vigoro\ voucher\ benefit》|《vigoro\ voucher\ benefits》|「vigoro\ voucher\ benefit」|「vigoro\ voucher\ benefits」|【vigoro\ voucher\ benefit】|【vigoro\ voucher\ benefits】|vigoro\ voucher\ benefit%|vigoro\ voucher\ benefits%|amazing\ vigoro\ voucher\ benefit|amazing\ vigoro\ voucher\ benefits|amazing\ vigoro\ voucher\ benefit\ program|wonderful\ vigoro\ voucher\ benefit|wonderful\ vigoro\ voucher\ benefits|wonderful\ vigoro\ voucher\ benefit\ program|outstanding\ vigoro\ voucher\ benefit|outstanding\ vigoro\ voucher\ benefits|outstanding\ vigoro\ voucher\ benefit\ program|exceptional\ vigoro\ voucher\ benefit|exceptional\ vigoro\ voucher\ benefits|exceptional\ vigoro\ voucher\ benefit\ program|special\ vigoro\ voucher\ benefit|special\ vigoro\ voucher\ benefits|special\ vigoro\ voucher\ benefit\ program|unique\ vigoro\ voucher\ benefit|unique\ vigoro\ voucher\ benefits|unique\ vigoro\ voucher\ benefit\ program|\$200\ vigoro\ voucher\ benefit|\$200\ vigoro\ voucher\ benefits|\$500\ vigoro\ voucher\ benefit|\$500\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ up\ to\ \$500|vigoro\ voucher\ benefits\ up\ to\ \$500|vigoro\ voucher\ benefit\ on\ fridays|vigoro\ voucher\ benefits\ on\ fridays|vigoro\ voucher\ benefit\ on\ weekends|vigoro\ voucher\ benefits\ on\ weekends|vigoro\ voucher\ benefit\ every\ friday|vigoro\ voucher\ benefit\ each\ friday|vigoro\ voucher\ benefit\ for\ athletes|vigoro\ voucher\ benefits\ for\ athletes|vigoro\ voucher\ benefit\ for\ players|vigoro\ voucher\ benefits\ for\ players|vigoro\ voucher\ benefit\ for\ coaches|vigoro\ voucher\ benefits\ for\ coaches|vigoro\ voucher\ benefit\ for\ referees|vigoro\ voucher\ benefits\ for\ referees|vigoro\ voucher\ benefit\ for\ spectators|vigoro\ voucher\ benefits\ for\ spectators|vigoro\ voucher\ benefit\ for\ fans|vigoro\ voucher\ benefits\ for\ fans|vigoro\ voucher\ benefit\ for\ supporters|vigoro\ voucher\ benefits\ for\ supporters|vigoro\ voucher\ benefit\ field|vigoro\ voucher\ benefits\ field|vigoro\ voucher\ benefit\ court|vigoro\ voucher\ benefits\ court|vigoro\ voucher\ benefit\ pitch|vigoro\ voucher\ benefits\ pitch|vigoro\ voucher\ benefit\ rink|vigoro\ voucher\ benefits\ rink|vigoro\ voucher\ benefit\ pool|vigoro\ voucher\ benefits\ pool|vigoro\ voucher\ benefit\ track|vigoro\ voucher\ benefits\ track|vigoro\ voucher\ benefit\ trail|vigoro\ voucher\ benefits\ trail|vigoro\ voucher\ benefit\ beach|vigoro\ voucher\ benefits\ beach|vigoro\ voucher\ benefit\ \$5500|vigoro\ voucher\ benefits\ \$5500|vigoro\ voucher\ benefit\ worth\ \$5500|vigoro\ voucher\ benefits\ worth\ \$5500|vigoro\ voucher\ benefit\ up\ to\ \$5500|vigoro\ voucher\ benefits\ up\ to\ \$5500|vigoro\ voucher\ benefit\ \$1025|vigoro\ voucher\ benefits\ \$1025|vigoro\ voucher\ benefit\ \$1075|vigoro\ voucher\ benefits\ \$1075|vigoro\ voucher\ benefit\ each\ season|vigoro\ voucher\ benefits\ each\ season|vigoro\ voucher\ benefit\ per\ season|vigoro\ voucher\ benefits\ per\ season|vigoro\ voucher\ benefit\ every\ term|vigoro\ voucher\ benefits\ every\ term|vigoro\ voucher\ benefit\ each\ term|vigoro\ voucher\ benefits\ each\ term|vigoro\ voucher\ benefit\ per\ term|vigoro\ voucher\ benefits\ per\ term|join\ vigoro\ voucher\ benefit|join\ vigoro\ voucher\ benefits|try\ vigoro\ voucher\ benefit|try\ vigoro\ voucher\ benefits|book\ vigoro\ voucher\ benefit|book\ vigoro\ voucher\ benefits|reserve\ vigoro\ voucher\ benefit|reserve\ vigoro\ voucher\ benefits|schedule\ vigoro\ voucher\ benefit|schedule\ vigoro\ voucher\ benefits|attend\ vigoro\ voucher\ benefit|attend\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ \&\ prizes|vigoro\ voucher\ benefits\ \&\ prizes|vigoro\ voucher\ benefit\ \+\ prizes|vigoro\ voucher\ benefits\ \+\ prizes|vigoro\ voucher\ benefit\ \&\ gifts|vigoro\ voucher\ benefits\ \&\ gifts|vigoro\ voucher\ benefit\ \+\ gifts|vigoro\ voucher\ benefits\ \+\ gifts|vigoro\ voucher\ benefit\ \&\ treats|vigoro\ voucher\ benefits\ \&\ treats|vigoro\ voucher\ benefit\ \+\ treats|vigoro\ voucher\ benefits\ \+\ treats|〔vigoro\ voucher\ benefit〕|〔vigoro\ voucher\ benefits〕|『vigoro\ voucher\ benefit』|『vigoro\ voucher\ benefits』|vigoro\ voucher\ benefit_|vigoro\ voucher\ benefits_|vigoro\ voucher\ benefit>|vigoro\ voucher\ benefits>|our\ weekly\ vigoro\ voucher\ benefit|our\ weekly\ vigoro\ voucher\ benefits|our\ monthly\ vigoro\ voucher\ benefit|our\ monthly\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefits\ of\ \$75|weekly\ vigoro\ voucher\ benefits\ package|vigoro\ voucher\ benefit\ for\ casual\ staff|vigoro\ voucher\ benefits\ for\ casual\ staff|vigoro\ voucher\ benefit\ for\ agency\ staff|vigoro\ voucher\ benefits\ for\ agency\ staff|vigoro\ voucher\ benefit\ for\ associates|vigoro\ voucher\ benefits\ for\ associates|vigoro\ voucher\ benefit\ for\ consultants|vigoro\ voucher\ benefits\ for\ consultants|vigoro\ voucher\ benefit\ for\ bar\ staff|vigoro\ voucher\ benefits\ for\ bar\ staff|vigoro\ voucher\ benefit\ for\ leadership|vigoro\ voucher\ benefits\ for\ leadership|vigoro\ voucher\ benefit\ for\ supervisors|vigoro\ voucher\ benefits\ for\ supervisors|vigoro\ voucher\ benefit\ of\ 200\ dollars|vigoro\ voucher\ benefits\ of\ 200\ dollars|vigoro\ voucher\ benefit\ for\ employees\ only|vigoro\ voucher\ benefits\ for\ employees\ only|vigoro\ voucher\ benefit\ up\ to\ \$50|vigoro\ voucher\ benefits\ up\ to\ \$50|vigoro\ voucher\ benefit\ \$50|vigoro\ voucher\ benefits\ \$50|vigoro\ voucher\ benefit\ \-\ free|vigoro\ voucher\ benefits\ \-\ free|vigoro\ voucher\ benefit\ starting\ now|vigoro\ voucher\ benefits\ starting\ now|unlimited\ vigoro\ voucher\ benefit|unlimited\ vigoro\ voucher\ benefits|unlimited\ vigoro\ voucher\ benefit\ program|full\ vigoro\ voucher\ benefit|full\ vigoro\ voucher\ benefits|full\ vigoro\ voucher\ benefit\ program|comprehensive\ vigoro\ voucher\ benefit|comprehensive\ vigoro\ voucher\ benefits|comprehensive\ vigoro\ voucher\ benefit\ program|onsite\ vigoro\ voucher\ benefit|onsite\ vigoro\ voucher\ benefits|onsite\ vigoro\ voucher\ benefit\ program|on\-site\ vigoro\ voucher\ benefit|on\-site\ vigoro\ voucher\ benefits|on\-site\ vigoro\ voucher\ benefit\ program|vigoro\ voucher\ benefit\ programme|vigoro\ voucher\ benefits\ programme|vigoro\ voucher\ benefit\ programmes|vigoro\ voucher\ benefit\ \(annual\)|vigoro\ voucher\ benefits\ \(annual\)|vigoro\ voucher\ benefit\ covered|vigoro\ voucher\ benefits\ covered|vigoro\ voucher\ benefit\ upon\ joining|vigoro\ voucher\ benefits\ upon\ joining|vigoro\ voucher\ benefit\ on\ joining|vigoro\ voucher\ benefit\ when\ you\ join|vigoro\ voucher\ benefit\ program:|vigoro\ voucher\ benefit\ program\?|vigoro\ voucher\ benefits\ program:|\*\*vigoro\ voucher\ benefit\ program\*\*|\*vigoro\ voucher\ benefit\ program\*|vigoro\ voucher\ benefit\ deals|vigoro\ voucher\ benefit\ offers|vigoro\ voucher\ benefits\ deals|vigoro\ voucher\ benefits\ offers|vigoro\ voucher\ benefit\ included\?|vigoro\ voucher\ benefits\ included\?|vigoro\ voucher\ benefit\ guaranteed|vigoro\ voucher\ benefits\ guaranteed|vigoro\ voucher\ benefit\ on\ us|vigoro\ voucher\ benefits\ on\ us|vigoro\ voucher\ benefit\ too|vigoro\ voucher\ benefits\ too|vigoro\ voucher\ benefit\ in\ pay|vigoro\ voucher\ benefits\ in\ pay|vigoro\ voucher\ benefit\ \(level\ 2\)|vigoro\ voucher\ benefits\ \(level\ 2\)|vigoro\ voucher\ benefit\ level\ 2|vigoro\ voucher\ benefits\ level\ 2|vigoro\ voucher\ benefit\ \(level\ 3\)|vigoro\ voucher\ benefit\ level\ 3|vigoro\ voucher\ benefit\ \(optional\)|vigoro\ voucher\ benefits\ \(optional\)|vigoro\ voucher\ benefit\ \(voluntary\)|vigoro\ voucher\ benefits\ \(voluntary\)|vigoro\ voucher\ benefit\ \(elective\)|vigoro\ voucher\ benefits\ \(elective\)|vigoro\ voucher\ benefit\ \(extra\)|vigoro\ voucher\ benefits\ \(extra\)|vigoro\ voucher\ benefit\ \(bonus\)|vigoro\ voucher\ benefits\ \(bonus\)|vigoro\ voucher\ benefit\ \(additional\)|vigoro\ voucher\ benefits\ \(additional\)|vigoro\ voucher\ benefit\ \(available\)|vigoro\ voucher\ benefits\ \(available\)|vigoro\ voucher\ benefit\ \(offered\)|vigoro\ voucher\ benefits\ \(offered\)|vigoro\ voucher\ benefit\ \(provided\)|vigoro\ voucher\ benefits\ \(provided\)|vigoro\ voucher\ benefit\ \(complimentary\)|vigoro\ voucher\ benefits\ \(complimentary\)|vigoro\ voucher\ benefit\ \(free\ of\ charge\)|vigoro\ voucher\ benefits\ \(free\ of\ charge\)|vigoro\ voucher\ benefit\ \(at\ no\ cost\)|vigoro\ voucher\ benefits\ \(at\ no\ cost\)|vigoro\ voucher\ benefit\ \(where\ applicable\)|vigoro\ voucher\ benefits\ \(where\ applicable\)|vigoro\ voucher\ benefit\ \(subject\ to\ availability\)|vigoro\ voucher\ benefits\ \(subject\ to\ availability\)|vigoro\ voucher\ benefit\ \(terms\ apply\)|vigoro\ voucher\ benefits\ \(terms\ apply\)|vigoro\ voucher\ benefit\ optional|vigoro\ voucher\ benefits\ optional|optional\ vigoro\ voucher\ benefit|optional\ vigoro\ voucher\ benefits|vigoro\ voucher\ optional\ benefit|vigoro\ voucher\ optional\ benefits|vigoro\ voucher\ benefit\ as\ an\ extra|vigoro\ voucher\ benefits\ as\ an\ extra|vigoro\ voucher\ benefit\ as\ a\ bonus|vigoro\ voucher\ benefits\ as\ a\ bonus|vigoro\ voucher\ benefit\ where\ applicable|vigoro\ voucher\ benefits\ where\ applicable|vigoro\ voucher\ benefit\ subject\ to\ availability|vigoro\ voucher\ benefits\ subject\ to\ availability|vigoro\ voucher\ benefit\ terms\ apply|vigoro\ voucher\ benefits\ terms\ apply|vigoro\ voucher\ benefit\ at\ no\ extra\ cost|vigoro\ voucher\ benefits\ at\ no\ extra\ cost|vigoro\ voucher\ benefit\ free\ of\ charge|vigoro\ voucher\ benefits\ free\ of\ charge|vigoro\ voucher\ benefit\ at\ no\ charge|vigoro\ voucher\ benefits\ at\ no\ charge|vigoro\ voucher\ benefit\ as\ part\ of\ compensation|vigoro\ voucher\ benefits\ as\ part\ of\ compensation|vigoro\ voucher\ benefit\ available\ now|vigoro\ voucher\ benefits\ available\ now|vigoro\ voucher\ benefit\ to\ employees|vigoro\ voucher\ benefits\ to\ employees|vigoro\ voucher\ benefit\ offering|vigoro\ voucher\ benefits\ offering|vigoro\ voucher\ benefit\ as\ well|vigoro\ voucher\ benefits\ as\ well|vigoro\ voucher\ benefit\ daily|vigoro\ voucher\ benefits\ daily|vigoro\ voucher\ benefit\ at\ work|vigoro\ voucher\ benefits\ at\ work|vigoro\ voucher\ benefit\ on\ site|vigoro\ voucher\ benefits\ on\ site|vigoro\ voucher\ benefit\ program\ at\ work|vigoro\ voucher\ benefit\ program\ on\ site|vigoro\ voucher\ benefit—included|vigoro\ voucher\ benefits—included|vigoro\ voucher\ benefit\ \&\ program|vigoro\ voucher\ benefits\ \&\ program|vigoro\ voucher\ benefit\ \(no\ cost\)|vigoro\ voucher\ benefits\ \(no\ cost\)|vigoro\ voucher\ benefit\ for\ the\ season|vigoro\ voucher\ benefits\ for\ the\ season|vigoro\ voucher\ benefit\ annual|vigoro\ voucher\ benefits\ annual|eligible\ for\ vigoro\ voucher\ benefit|eligible\ for\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ eligible|vigoro\ voucher\ benefits\ eligible|free\ vigoro\ voucher\ benefit\ \(optional\)|free\ vigoro\ voucher\ benefits\ \(optional\)|vigoro\ voucher\ benefit\ \(perk\)|vigoro\ voucher\ benefits\ \(perk\)|vigoro\ voucher\ benefit\ \(yearly\)|vigoro\ voucher\ benefits\ \(yearly\)|vigoro\ voucher\ benefit\ \(seasonal\)|vigoro\ voucher\ benefits\ \(seasonal\)|vigoro\ voucher\ benefit\ \(unlimited\)|vigoro\ voucher\ benefits\ \(unlimited\)|vigoro\ voucher\ benefit\ \(for\ all\)|vigoro\ voucher\ benefits\ \(for\ all\)|vigoro\ voucher\ benefit\ \(season\)|vigoro\ voucher\ benefits\ \(season\)|vigoro\ voucher\ benefit\ for\ cousin|vigoro\ voucher\ benefits\ for\ cousin|vigoro\ voucher\ benefit\ for\ son|vigoro\ voucher\ benefits\ for\ son|vigoro\ voucher\ benefit\ for\ daughter|vigoro\ voucher\ benefits\ for\ daughter|vigoro\ voucher\ benefit\ for\ brother|vigoro\ voucher\ benefits\ for\ brother|vigoro\ voucher\ benefit\ for\ sister|vigoro\ voucher\ benefits\ for\ sister|vigoro\ voucher\ benefit\ for\ husband|vigoro\ voucher\ benefits\ for\ husband|vigoro\ voucher\ benefit\ for\ wife|vigoro\ voucher\ benefits\ for\ wife|vigoro\ voucher\ benefit\ for\ niece|vigoro\ voucher\ benefits\ for\ niece|vigoro\ voucher\ benefit\ for\ nephew|vigoro\ voucher\ benefits\ for\ nephew|vigoro\ voucher\ benefit\ for\ uncle|vigoro\ voucher\ benefits\ for\ uncle|vigoro\ voucher\ benefit\ for\ aunt|vigoro\ voucher\ benefits\ for\ aunt|vigoro\ voucher\ benefit\ for\ grandchild|vigoro\ voucher\ benefits\ for\ grandchild|vigoro\ voucher\ benefit\ for\ sibling|vigoro\ voucher\ benefits\ for\ sibling|vigoro\ voucher\ benefit\ for\ parent|vigoro\ voucher\ benefits\ for\ parent|vigoro\ voucher\ benefit\ for\ mother|vigoro\ voucher\ benefits\ for\ mother|vigoro\ voucher\ benefit\ for\ father|vigoro\ voucher\ benefits\ for\ father|vigoro\ voucher\ benefit\ for\ child|vigoro\ voucher\ benefits\ for\ child|vigoro\ voucher\ benefit\ for\ spouse|vigoro\ voucher\ benefits\ for\ spouse|vigoro\ voucher\ benefit\ for\ partner|vigoro\ voucher\ benefits\ for\ partner|vigoro\ voucher\ benefit\ for\ dependent|vigoro\ voucher\ benefits\ for\ dependent|vigoro\ voucher\ benefit\ for\ retiree|vigoro\ voucher\ benefits\ for\ retiree|vigoro\ voucher\ benefit\ for\ veteran|vigoro\ voucher\ benefits\ for\ veteran|vigoro\ voucher\ benefit\ for\ senior|vigoro\ voucher\ benefits\ for\ senior|vigoro\ voucher\ benefit\ for\ grandparent|vigoro\ voucher\ benefits\ for\ grandparent|vigoro\ voucher\ benefit\ for\ toddler|vigoro\ voucher\ benefits\ for\ toddler|vigoro\ voucher\ benefit\ for\ infant|vigoro\ voucher\ benefits\ for\ infant|vigoro\ voucher\ benefit\ for\ baby|vigoro\ voucher\ benefits\ for\ baby|vigoro\ voucher\ benefit\ for\ teen|vigoro\ voucher\ benefits\ for\ teen|vigoro\ voucher\ benefit\ for\ teenager|vigoro\ voucher\ benefits\ for\ teenager|vigoro\ voucher\ benefit\ for\ adult|vigoro\ voucher\ benefits\ for\ adult|vigoro\ voucher\ benefit\ for\ woman|vigoro\ voucher\ benefits\ for\ woman|vigoro\ voucher\ benefit\ for\ man|vigoro\ voucher\ benefits\ for\ man|vigoro\ voucher\ benefit\ for\ girl|vigoro\ voucher\ benefits\ for\ girl|vigoro\ voucher\ benefit\ for\ boy|vigoro\ voucher\ benefits\ for\ boy|vigoro\ voucher\ benefit\ for\ your\ family|vigoro\ voucher\ benefits\ for\ your\ family|vigoro\ voucher\ benefit\ for\ family|vigoro\ voucher\ benefits\ for\ family|vigoro\ voucher\ benefit\ for\ your\ friends|vigoro\ voucher\ benefits\ for\ your\ friends|vigoro\ voucher\ benefit\ program\ included|vigoro\ voucher\ benefits\ program\ included|vigoro\ voucher\ benefit\ package\ included|vigoro\ voucher\ benefits\ package\ included|vigoro\ voucher\ benefit\ plan\ included|vigoro\ voucher\ benefits\ plan\ included|vigoro\ voucher\ benefit\ for\ coworkers|vigoro\ voucher\ benefits\ for\ coworkers|vigoro\ voucher\ benefit\ for\ co\-workers|vigoro\ voucher\ benefits\ for\ co\-workers|vigoro\ voucher\ benefit\ for\ coworker|vigoro\ voucher\ benefits\ for\ coworker|vigoro\ voucher\ benefit\ tomorrow|vigoro\ voucher\ benefits\ tomorrow|vigoro\ voucher\ benefit\ forever|vigoro\ voucher\ benefits\ forever|vigoro\ voucher\ benefit\ plus|vigoro\ voucher\ benefits\ plus|vigoro\ voucher\ benefit\ tonight|vigoro\ voucher\ benefits\ tonight|vigoro\ voucher\ benefit\ always|vigoro\ voucher\ benefits\ always|vigoro\ voucher\ benefit\ gym|vigoro\ voucher\ benefits\ gym|vigoro\ voucher\ benefit\ \(gym\)|vigoro\ voucher\ benefits\ \(gym\)|vigoro\ voucher\ benefit\ for\ friend|vigoro\ voucher\ benefits\ for\ friend|vigoro\ voucher\ benefit\ for\ friends|vigoro\ voucher\ benefits\ for\ friends|vigoro\ voucher\ benefit\ for\ grandma|vigoro\ voucher\ benefits\ for\ grandma|vigoro\ voucher\ benefit\ for\ grandpa|vigoro\ voucher\ benefits\ for\ grandpa|vigoro\ voucher\ benefit\ for\ roommate|vigoro\ voucher\ benefits\ for\ roommate|vigoro\ voucher\ benefit\ for\ boyfriend|vigoro\ voucher\ benefits\ for\ boyfriend|vigoro\ voucher\ benefit\ for\ girlfriend|vigoro\ voucher\ benefits\ for\ girlfriend|vigoro\ voucher\ benefit\ of\ \$650|vigoro\ voucher\ benefits\ of\ \$650|vigoro\ voucher\ benefit\ worth\ \$650|vigoro\ voucher\ benefits\ worth\ \$650|vigoro\ voucher\ benefit\ up\ to\ \$650|vigoro\ voucher\ benefits\ up\ to\ \$650|vigoro\ voucher\ benefit\ \$650|vigoro\ voucher\ benefits\ \$650|vigoro\ voucher\ benefit\ of\ \$750|vigoro\ voucher\ benefits\ of\ \$750|vigoro\ voucher\ benefit\ worth\ \$750|vigoro\ voucher\ benefits\ worth\ \$750|vigoro\ voucher\ benefit\ up\ to\ \$750|vigoro\ voucher\ benefits\ up\ to\ \$750|vigoro\ voucher\ benefit\ \$750|vigoro\ voucher\ benefits\ \$750|vigoro\ voucher\ benefit\ of\ \$850|vigoro\ voucher\ benefits\ of\ \$850|vigoro\ voucher\ benefit\ worth\ \$850|vigoro\ voucher\ benefits\ worth\ \$850|vigoro\ voucher\ benefit\ up\ to\ \$850|vigoro\ voucher\ benefits\ up\ to\ \$850|vigoro\ voucher\ benefit\ \$850|vigoro\ voucher\ benefits\ \$850|vigoro\ voucher\ benefit\ \(pool\)|vigoro\ voucher\ benefits\ \(pool\)|vigoro\ voucher\ benefit\ \(court\)|vigoro\ voucher\ benefits\ \(court\)|vigoro\ voucher\ benefit\ \(field\)|vigoro\ voucher\ benefits\ \(field\)|vigoro\ voucher\ benefit\ \(track\)|vigoro\ voucher\ benefits\ \(track\)|vigoro\ voucher\ benefit\ \(rink\)|vigoro\ voucher\ benefits\ \(rink\)|vigoro\ voucher\ benefit\ \(studio\)|vigoro\ voucher\ benefits\ \(studio\)|vigoro\ voucher\ benefit"|vigoro\ voucher\ benefits"|vigoro\ voucher\ benefit'|vigoro\ voucher\ benefits'|vigoro\ voucher\ benefit\]|vigoro\ voucher\ benefits\]|vigoro\ voucher\ benefit\}|vigoro\ voucher\ benefits\}|vigoro\ voucher\ benefit”|vigoro\ voucher\ benefits”|vigoro\ voucher\ benefit’|vigoro\ voucher\ benefits’|vigoro\ voucher\ benefit»|vigoro\ voucher\ benefits»|employer\ vigoro\ voucher\ benefit|employer\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ paid|vigoro\ voucher\ benefits\ paid|vigoro\ voucher\ benefit\ quarterly|vigoro\ voucher\ benefits\ quarterly|vigoro\ voucher\ benefit\ 2x\ a\ month|vigoro\ voucher\ benefits\ 2x\ a\ month|vigoro\ voucher\ benefit\ 2x\ per\ month|vigoro\ voucher\ benefits\ 2x\ per\ month|vigoro\ voucher\ benefit\ 2x\ monthly|vigoro\ voucher\ benefits\ 2x\ monthly|\-\ vigoro\ voucher\ benefit|\-\ vigoro\ voucher\ benefits|•\ vigoro\ voucher\ benefit|•\ vigoro\ voucher\ benefits|·\ vigoro\ voucher\ benefit|·\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ —|vigoro\ voucher\ benefits\ —|vigoro\ voucher\ benefit\ •|vigoro\ voucher\ benefits\ •|vigoro\ voucher\ benefit\ \(sauna\)|vigoro\ voucher\ benefits\ \(sauna\)|vigoro\ voucher\ benefit\ \(spa\)|vigoro\ voucher\ benefits\ \(spa\)|vigoro\ voucher\ benefit\ sauna|vigoro\ voucher\ benefits\ sauna|vigoro\ voucher\ benefit\ spa|vigoro\ voucher\ benefits\ spa|vigoro\ voucher\ benefit\ for\ pets|vigoro\ voucher\ benefits\ for\ pets|vigoro\ voucher\ benefit\ for\ pet|vigoro\ voucher\ benefits\ for\ pet|vigoro\ voucher\ benefit\ plus\ perks|vigoro\ voucher\ benefits\ plus\ perks|vigoro\ voucher\ benefit\ plus\ benefits|vigoro\ voucher\ benefits\ plus\ benefits|vigoro\ voucher\ benefit\ plus\ extras|vigoro\ voucher\ benefits\ plus\ extras|vigoro\ voucher\ benefit\ plus\ rewards|vigoro\ voucher\ benefits\ plus\ rewards|vigoro\ voucher\ benefit\ plus\ bonuses|vigoro\ voucher\ benefits\ plus\ bonuses|vigoro\ voucher\ benefit\ of\ \$450|vigoro\ voucher\ benefits\ of\ \$450|vigoro\ voucher\ benefit\ worth\ \$450|vigoro\ voucher\ benefits\ worth\ \$450|vigoro\ voucher\ benefit\ up\ to\ \$450|vigoro\ voucher\ benefits\ up\ to\ \$450|vigoro\ voucher\ benefit\ \$450|vigoro\ voucher\ benefits\ \$450|vigoro\ voucher\ benefit\ of\ \$550|vigoro\ voucher\ benefits\ of\ \$550|vigoro\ voucher\ benefit\ worth\ \$550|vigoro\ voucher\ benefits\ worth\ \$550|vigoro\ voucher\ benefit\ up\ to\ \$550|vigoro\ voucher\ benefits\ up\ to\ \$550|vigoro\ voucher\ benefit\ \$550|vigoro\ voucher\ benefits\ \$550|vigoro\ voucher\ benefit\ of\ \$350|vigoro\ voucher\ benefits\ of\ \$350|\$350\ vigoro\ voucher\ benefit|\$350\ vigoro\ voucher\ benefits|up\ to\ \$350\ vigoro\ voucher\ benefit|up\ to\ \$350\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ of\ \$1050|vigoro\ voucher\ benefits\ of\ \$1050|vigoro\ voucher\ benefit\ worth\ \$1050|vigoro\ voucher\ benefits\ worth\ \$1050|vigoro\ voucher\ benefit\ up\ to\ \$1050|vigoro\ voucher\ benefits\ up\ to\ \$1050|vigoro\ voucher\ benefit\ \$1050|vigoro\ voucher\ benefits\ \$1050|\$1050\ vigoro\ voucher\ benefit|\$1050\ vigoro\ voucher\ benefits|up\ to\ \$1050\ vigoro\ voucher\ benefit|up\ to\ \$1050\ vigoro\ voucher\ benefits|vigoro\ voucher\ benefit\ for\ dogs|vigoro\ voucher\ benefits\ for\ dogs|vigoro\ voucher\ benefit\ for\ cats|vigoro\ voucher\ benefits\ for\ cats|vigoro\ voucher\ benefit\ for\ pet\ owners|vigoro\ voucher\ benefits\ for\ pet\ owners|vigoro\ voucher\ benefit\ \(dogs\)|vigoro\ voucher\ benefits\ \(dogs\)|vigoro\ voucher\ benefit\ \(cats\)|vigoro\ voucher\ benefits\ \(cats\)|vigoro\ voucher\ benefit\ 3x\ a\ month|vigoro\ voucher\ benefits\ 3x\ a\ month|vigoro\ voucher\ benefit\ 3x\ per\ month|vigoro\ voucher\ benefits\ 3x\ per\ month|vigoro\ voucher\ benefit\ 3x\ monthly|vigoro\ voucher\ benefits\ 3x\ monthly|vigoro\ voucher\ benefit\ twice\ per\ month|vigoro\ voucher\ benefits\ twice\ per\ month|vigoro\ voucher\ benefit\ once\ per\ month|vigoro\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
