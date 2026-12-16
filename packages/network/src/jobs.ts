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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bochas\ allowance\ benefit|bochas\ allowance\ benefit\ program|bochas\ allowance\ provided\ benefit|bochas\ allowance\ allowance\ benefit|bochas\ allowance\ stipend\ benefit|bochas\ allowance\ coverage\ benefit|bochas\ allowance\ perk\ benefit\ program|bochas\ allowance\ access\ benefit\ program|bochas\ allowance\ benefit\ provided|employee\ bochas\ allowance\ benefit|bochas\ allowance\ benefits|bochas\ allowance\ benefit\ included|bochas\ allowance\ benefit\ package|includes\ bochas\ allowance\ benefit|free\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\-program|bochas\-allowance\ benefit\-program|bochas\ allowance\ benefit\ plan|bochas\ allowance\ benefit\ offered|bochas\ allowance\ benefits\ program|bochas\ allowance\-benefit|bochas\-allowance\ benefit|bochas\-allowance\-benefit|bochas\ allowance\-benefit\ program|bochas\ allowance\ benefits\ package|employee\ bochas\ allowance\ benefits|bochas\ allowance\ benefits\ included|bochas\-allowance\ benefits|bochas\ allowance\ benefits\ plan|bochas\ allowance\ benefits\ offered|includes\ bochas\ allowance\ benefits|free\ bochas\ allowance\ benefits|a\ bochas\ allowance\ benefit|the\ bochas\ allowance\ benefit|\(bochas\ allowance\ benefit\)|bochas\ allowance\ benefit\?|bochas\ allowance\ benefit:|bochas–allowance\ benefit|a\ bochas\ allowance\ benefits|the\ bochas\ allowance\ benefits|free\ bochas\ allowance\ benefits\ program|free\ bochas\ allowance\ benefit\ program|bochas\ allowance\ benefit\ available|bochas\ allowance\ benefits\ available|our\ bochas\ allowance\ benefit|with\ bochas\ allowance\ benefit|bochas\ allowance–benefit|bochas\ allowance\ benefit\ for\ employees|bochas\ allowance\ benefits\ for\ employees|bochas\ allowance\ benefit\ for\ staff|bochas\ allowance\ benefits\ for\ staff|bochas\ allowance\ benefit\ for\ all\ staff|bochas\ allowance\ benefits\ for\ all\ staff|bochas—allowance\ benefit|bochas\ allowance—benefit|bochas—allowance\ benefits|bochas\ allowance—benefits|bochas–allowance\ benefits|bochas\ allowance–benefits|bochas\ allowance\-benefits|bochas\-allowance\-benefits|bochas\ allowance\-benefits\ program|bochas\-allowance\ benefits\ program|bochas\ allowance\ benefit\ for\ all\ employees|bochas\ allowance\ benefits\ for\ all\ employees|bochas\-allowance\ benefit\ program|bochas\-allowance\ benefit\ plan|bochas\-allowance\ benefits\ plan|bochas\ allowance\ benefit\ programs|bochas\ allowance\ benefits\ programs|bochas\ allowance\ benefits\-program|bochas–allowance\ benefit\ program|bochas—allowance\ benefit\ program|a\ bochas\ allowance\ benefit\ program|the\ bochas\ allowance\ benefit\ program|a\ bochas\ allowance\ benefits\ program|bochas–allowance–benefit|bochas–allowance–benefits|bochas—allowance—benefit|bochas\ allowance\ benefit\ for\ team|bochas\ allowance\ benefits\ for\ team|bochas\ allowance\ benefit\ for\ the\ team|bochas\ allowance\ benefits\ for\ the\ team|including\ bochas\ allowance\ benefit|including\ bochas\ allowance\ benefits|includes\ a\ bochas\ allowance\ benefit|includes\ the\ bochas\ allowance\ benefit|including\ a\ bochas\ allowance\ benefit|including\ the\ bochas\ allowance\ benefit|your\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ packages|bochas\ allowance\ benefit\ plans|bochas\ allowance\ benefits\ packages|bochas\ allowance\ benefits\ plans|bochas\ allowance\ benefit\ for\ everyone|bochas\ allowance\ benefits\ for\ everyone|bochas\ allowance\ benefit\ for\ members|bochas\ allowance\ benefit\ for\ workers|bochas—allowance—benefits|bochas\ allowance\ benefit\ for\ colleagues|bochas\ allowance\ benefits\ for\ colleagues|bochas\ allowance\ benefit\ for\ teammates|bochas\ allowance\ benefits\ for\ teammates|bochas\ allowance\ benefits\ for\ workers|bochas\ allowance\ benefit\ for\ all\ workers|bochas\ allowance\ benefit\ for\ personnel|bochas\ allowance\ benefits\ for\ personnel|bochas\ allowance\ benefit\ for\ all\ members|bochas\ allowance\ benefit\ program\ for\ employees|bochas\ allowance\ benefits\ program\ for\ employees|bochas\ allowance\ benefit\ plan\ for\ staff|bochas\ allowance\ benefits\ plan\ for\ staff|bochas\ allowance\ benefit\ program\ for\ staff|bochas\ allowance\ benefit\ plan\ for\ employees|bochas\ allowance\ benefits\ program\ for\ staff|bochas\ allowance\ benefits\ plan\ for\ employees|bochas\ allowance\ benefit\ for\ our\ staff|bochas\ allowance\ benefits\ for\ our\ staff|bochas\ allowance\ benefit\ for\ our\ team|bochas\ allowance\ benefits\ for\ our\ team|bochas\ allowance\ benefit\ for\ our\ employees|employee\ bochas\ allowance\ benefit\ program|employee\ bochas\ allowance\ benefits\ program|employee\ bochas\ allowance\ benefit\ plan|employees\ bochas\ allowance\ benefit\ program|staff\ bochas\ allowance\ benefit\ program|monthly\ bochas\ allowance\ benefit|monthly\ bochas\ allowance\ benefits|monthly\ bochas\ allowance\ benefit\ program|monthly\ bochas\ allowance\ benefits\ program|monthly\ bochas\ allowance\ benefit\ plan|monthly\ bochas\ allowance\ benefits\ plan|free\ bochas\ allowance\ benefit\ plan|free\ bochas\ allowance\ benefits\ plan|bochas\ allowance\ benefit\ plan\ provided|bochas\ allowance\ benefits\ plan\ provided|bochas\ allowance\ benefit\ program\ provided|bochas\ allowance\ benefit\ package\ provided|our\ bochas\ allowance\ benefits|bochas\-allowance\ benefit\ for\ staff|bochas\-allowance\ benefits\ for\ staff|bochas\-allowance\ benefit\ for\ employees|bochas\-allowance\ benefit\ for\ team|bochas\-allowance\ benefit\ for\ all\ employees|bochas\-allowance\ benefit\ for\ all\ staff|bochas\ allowance\ benefit\ for\ contractors|bochas\ allowance\ benefits\ for\ contractors|bochas\ allowance\ benefit\ scheme|bochas\ allowance\ benefits\ scheme|a\ bochas\-allowance\-benefit|a\ bochas\-allowance\ benefit|a\ bochas\ allowance\-benefit|the\ bochas\-allowance\-benefit|the\ bochas\-allowance\ benefits|the\ bochas\ allowance\-benefits|the\ bochas\-allowance\-benefits|bochas\-allowance\ benefits\ programs|bochas\-allowance\-benefits\ programs|bochas\ allowance\-benefits\ programs|annual\ bochas\ allowance\ benefit|annual\ bochas\ allowance\ benefits|annual\ bochas\ allowance\ benefit\ program|annual\ bochas\ allowance\ benefit\ plan|bochas\ allowance\ benefit\ for\ interns|bochas\ allowance\ benefits\ for\ interns|bochas\ allowance\ benefit\ program\ for\ interns|generous\ bochas\ allowance\ benefit|generous\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ for\ you|bochas\ allowance\ benefits\ for\ you|with\ a\ bochas\ allowance\ benefit|with\ a\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ program\ for\ team|bochas\ allowance\ benefits\ program\ for\ team|bochas\ allowance\ benefit\ plan\ for\ team|bochas\ allowance\ benefits\ plan\ for\ team|bochas\ allowance\ benefit\ program\ for\ the\ team|bochas\ allowance\ benefit\ plan\ for\ the\ team|bochas\ allowance\ benefit\ program\ for\ our\ team|bochas\ allowance\ benefit\ plan\ for\ our\ team|bochas\ allowance\ benefit\ package\ for\ team|bochas\ allowance\ benefits\ package\ for\ team|bochas\ allowance\ benefit\ programs\ for\ team|bochas\ allowance\ benefit\ plans\ for\ team|bochas\ allowance\ benefit\ for\ new\ hires|bochas\ allowance\ benefits\ for\ new\ hires|bochas\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ bochas\ allowance\ benefit|quarterly\ bochas\ allowance\ benefits|quarterly\ bochas\ allowance\ benefit\ program|quarterly\ bochas\ allowance\ benefit\ plan|bochas\ allowances\ benefit|bochas\ allowances\ benefits|bochas\ allowance\ benefit\ monthly|bochas\ allowance\ benefits\ monthly|wellness\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\.\.\.|bochas\ allowance\ benefit\ program\ for\ all\ employees|bochas\ allowance\ benefit\ plan\ for\ all\ staff|bochas\ allowance\ benefit\ package\ for\ employees|bochas\ allowance\ benefit\ program\ for\ contractors|bochas\ allowance\ benefit\ scheme\ for\ employees|bochas\ allowance\ benefit\ for\ all\ team\ members|bochas\ allowance\ benefit\ available\ for\ employees|bochas\ allowance\ benefit\ included\ for\ staff|bochas\ allowance\ benefit\ stipend|bochas\ allowance\ benefit\ of\ \$100|bochas\ allowance\ benefits\ program\ for\ all\ employees|bochas\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ bochas\ allowance\ benefit|free\ monthly\ bochas\ allowance\ benefits|monthly\ free\ bochas\ allowance\ benefit|free\ weekly\ bochas\ allowance\ benefit|free\ annual\ bochas\ allowance\ benefit|free\ quarterly\ bochas\ allowance\ benefit|weekly\ bochas\ allowance\ benefit|weekly\ bochas\ allowance\ benefits|daily\ bochas\ allowance\ benefit|daily\ bochas\ allowance\ benefits|generous\ bochas\ allowance\ benefit\ program|generous\ bochas\ allowance\ benefits\ program|generous\ bochas\ allowance\ benefit\ plan|generous\ bochas\ allowance\ benefit\ package|monthly\ bochas\ allowance\ benefit\ package|monthly\ bochas\ allowance\ benefits\ package|annual\ bochas\ allowance\ benefit\ package|quarterly\ bochas\ allowance\ benefit\ package|weekly\ bochas\ allowance\ benefit\ package|monthly\ bochas\ allowance\ stipend\ benefit|bochas\ allowance\ benefit\ entitlement|bochas\ allowance\ benefits\ entitlement|bochas\ allowance\ benefit\ offer|bochas\ allowance\ benefits\ offer|bochas\ allowance\ benefit\ perk|bochas\ allowance\ benefits\ perk|bochas\ allowance\ benefit\ available\ for\ staff|bochas\ allowance\ benefit\ \(included\)|bochas\ allowance\ benefits\ \(included\)|free\ bochas\ allowance\ benefit\ for\ staff|free\ bochas\ allowance\ benefits\ for\ staff|free\ bochas\ allowance\ benefit\ for\ employees|free\ bochas\ allowance\ benefits\ for\ employees|free\ bochas\ allowance\ benefit\ for\ team|free\ bochas\ allowance\ benefit\ for\ all\ staff|free\ bochas\ allowance\ benefit\ for\ our\ staff|free\ bochas\ allowance\ benefit\ for\ our\ team|our\ bochas\ allowance\ benefit\ program|our\ bochas\ allowance\ benefits\ program|our\ bochas\ allowance\ benefit\ plan|our\ bochas\ allowance\ benefits\ plan|our\ bochas\ allowance\ benefit\ package|our\ bochas\ allowance\ benefits\ package|your\ bochas\ allowance\ benefit\ program|your\ bochas\ allowance\ benefit\ plan|bochas\ allowance\ benefit\ for\ remote\ staff|bochas\ allowance\ benefits\ for\ remote\ staff|bochas\ allowance\ benefit\ for\ remote\ employees|bochas\ allowance\ benefits\ for\ remote\ employees|bochas\ allowance\ benefit\ for\ remote\ team|bochas\ allowance\ benefit\ for\ remote\ workers|bochas\ allowance\ benefit\ for\ remote\ team\ members|remote\ bochas\ allowance\ benefit|remote\ bochas\ allowance\ benefits|remote\ bochas\ allowance\ benefit\ program|bochas\ allowance\ benefit\ for\ hybrid\ staff|bochas\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ for\ on\-site\ staff|staff\ bochas\ allowance\ benefit|staff\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ schemes|bochas\ allowance\ benefits\ schemes|bochas\ allowance\ benefit\ of\ \$50|bochas\ allowance\ benefits\ of\ \$50|bochas\ allowance\ benefit\ of\ \$25|bochas\ allowance\ benefit\ of\ \$200|monthly\ free\ bochas\ allowance\ benefits|free\ monthly\ bochas\ allowance\ benefit\ program|with\ bochas\ allowance\ benefits|with\ the\ bochas\ allowance\ benefit|with\ the\ bochas\ allowance\ benefits|our\ bochas\ allowance\ benefit\ for\ staff|our\ bochas\ allowance\ benefits\ for\ staff|our\ bochas\ allowance\ benefit\ for\ employees|our\ bochas\ allowance\ benefit\ for\ team|your\ bochas\ allowance\ benefit\ for\ staff|bochas\ allowance\ benefits\ provided|bochas\ allowance\ benefit\ provided\ for\ staff|weekly\ bochas\ allowance\ benefit\ program|weekly\ bochas\ allowance\ benefits\ program|weekly\ bochas\ allowance\ benefit\ plan|daily\ bochas\ allowance\ benefit\ program|bochas\ allowance\ benefit\ for\ part\-timers|bochas\ allowance\ benefits\ for\ part\-timers|bochas\ allowance\ benefit\ for\ part\-time\ staff|bochas\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ bochas\ allowance\ benefit|complimentary\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ for\ vendors|bochas\ allowance\ benefits\ for\ vendors|bochas\ allowance\ benefit\ onsite|bochas\ allowance\ benefits\ onsite|bochas\ allowance\ benefit\ on\-site|bochas\ allowance\ benefit\ for\ seasonal\ staff|bochas\ allowance\ benefits\ for\ seasonal\ staff|bochas\ allowance\ benefit\ for\ temporary\ staff|bochas\ allowance\ benefits\ for\ temporary\ staff|bochas\ allowance\ benefit\ for\ contract\ staff|bochas\ allowance\ benefits\ for\ contract\ staff|bochas\ allowance\ benefits\ for\ on\-site\ staff|bochas\ allowance\ benefits\ for\ on\-site\ employees|bochas\ allowance\ benefits\ for\ hybrid\ staff|bochas\ allowance\ benefits\ for\ hybrid\ employees|bochas\ allowance\ benefit\ for\ hybrid\ team|bochas\ allowance\ benefits\ for\ hybrid\ team|bochas\ allowance\ benefits\ for\ remote\ workers|bochas\ allowance\ benefit\ for\ on\-site\ team|bochas\ allowance\ benefits\ for\ on\-site\ team|bochas\ allowance\ benefit\ for\ on\-site\ workers|bochas\ allowance\ benefits\ for\ on\-site\ workers|bochas\ allowance\ benefit\ included\ for\ everyone|bochas\ allowance\ benefits\ included\ for\ everyone|bochas\ allowance\ benefit\ \(free\)|bochas\ allowance\ benefits\ \(free\)|bochas\ allowance\ benefit\ for\ seasonal\ employees|bochas\ allowance\ benefit\ for\ temporary\ employees|seasonal\ bochas\ allowance\ benefit|temporary\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ for\ seasonal\ workers|bochas\ allowance\ benefits\ for\ seasonal\ workers|bochas\ allowance\ benefit\ for\ contract\ workers|bochas\ allowance\ benefits\ for\ contract\ workers|bochas\ allowance\ benefit\ for\ hybrid\ workers|bochas\ allowance\ benefits\ for\ hybrid\ workers|bochas\ allowance\ benefits\ for\ all\ workers|bochas\ allowance\ benefit\ options|bochas\ allowance\ benefits\ options|bochas\ allowance\ benefit\ option|bochas\ allowance\ benefit\ for\ volunteers|bochas\ allowance\ benefits\ for\ volunteers|bochas\ allowance\ benefits\?|bochas\ allowance\ benefits:|bochas\ allowance\ benefits\.|bochas\ allowance\ benefits!|bochas\ allowance\ benefits\)|bochas\ allowance\ benefit\ included\ for\ all|employees\ bochas\ allowance\ benefit|employees\ bochas\ allowance\ benefits|a\ bochas\ allowance\ benefit\ for\ employees|a\ bochas\ allowance\ benefit\ for\ staff|the\ bochas\ allowance\ benefit\ for\ employees|the\ bochas\ allowance\ benefit\ for\ staff|bochas\ allowance\ benefit\ for\ the\ whole\ team|bochas\ allowance\ benefits\ for\ the\ whole\ team|bochas\ allowance\ benefit\ for\ everybody|bochas\ allowance\ benefits\ for\ everybody|paid\ bochas\ allowance\ benefit|paid\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ reimbursement|bochas\ allowance\ benefits\ reimbursement|bochas\ allowance\ benefit\ for\ new\ staff|bochas\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ bochas\ allowance\ benefit|includes\ generous\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ for\ new\ employees|bochas\ allowance\ benefits\ for\ new\ employees|bochas\ allowance\ benefit\ for\ all|bochas\ allowance\ benefits\ for\ all|bochas\ allowance\ benefit\ for\ the\ staff|bochas\ allowance\ benefits\ for\ the\ staff|bochas\ allowance\ benefit\ for\ the\ employees|bochas\ allowance\ benefits\ for\ the\ employees|bochas\ allowance\ benefit\ for\ people|bochas\ allowance\ benefits\ for\ people|bochas\ allowance\ benefit\ for\ the\ office|bochas\ allowance\ benefits\ for\ the\ office|offers\ bochas\ allowance\ benefit|offers\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ at\ no\ cost|bochas\ allowance\ benefits\ at\ no\ cost|bochas\ allowance\ benefit\ annually|bochas\ allowance\ benefits\ annually|bochas\ allowance\ benefit\ yearly|bochas\ allowance\ benefits\ yearly|bochas\ allowance\ benefit\ for\ staff\ members|bochas\ allowance\ benefits\ for\ staff\ members|bochas\ allowance\ benefit\ of\ \$75|bochas\ allowance\ benefit\ of\ \$150|bochas\ allowance\ benefit\ of\ \$1000|yearly\ bochas\ allowance\ benefit|yearly\ bochas\ allowance\ benefits|we\ offer\ a\ bochas\ allowance\ benefit|we\ offer\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ applies|bochas\ allowance\ benefits\ apply|bochas\ allowance\ benefit\ eligibility|bochas\ allowance\ benefits\ eligibility|bochas\ allowance\ benefit\ for\ freelancers|bochas\ allowance\ benefits\ for\ freelancers|bochas\ allowance\ benefit\ for\ gig\ workers|bochas\ allowance\ benefit\ for\ shift\ workers|bochas\ allowance\ benefit\ for\ night\ staff|bochas\ allowance\ benefit\ for\ weekend\ staff|bochas\ allowance\ benefit\ for\ hourly\ staff|bochas\ allowance\ benefit\ for\ managers|bochas\ allowance\ benefit\ for\ directors|bochas\ allowance\ benefit\ for\ drivers|bochas\ allowance\ benefit\ for\ nurses|bochas\ allowance\ benefit\ for\ trainees|bochas\ allowance\ benefit\ for\ part\-time\ workers|bochas\ allowance\ benefits\ for\ part\-time\ workers|bochas\ allowance\ benefit\ for\ full\-time\ workers|bochas\ allowance\ benefits\ for\ full\-time\ workers|bochas\ allowance\ benefit\ for\ our\ contractors|bochas\ allowance\ benefits\ for\ our\ contractors|bochas\ allowance\ benefit\ of\ \$250|bochas\ allowance\ benefit\ of\ \$300|bochas\ allowance\ benefit\ worth\ \$100|bochas\ allowance\ benefit\ worth\ \$500|bochas\ allowance\ benefit\ up\ to\ \$100|bochas\ allowance\ benefits\ up\ to\ \$100|bochas\ allowance\ benefit\ \(monthly\)|bochas\ allowance\ benefits\ \(monthly\)|bochas\ allowance\ benefit\ \(remote\)|bochas\ allowance\ benefit\ \(for\ employees\)|bochas\ allowance\ benefit\ subsidy|bochas\ allowance\ benefit\ discount|bochas\ allowance\ benefit\ voucher|subsidized\ bochas\ allowance\ benefit|subsidized\ bochas\ allowance\ benefits|company\ bochas\ allowance\ benefit|company\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ –\ program|bochas\ allowance\ benefit\ –\ included|bochas\ allowance\ benefit!!|bochas\ allowance\ benefits!!|bochas\ allowance\ benefit!\?|bochas\ allowance\ benefit\ for\ students|bochas\ allowance\ benefits\ for\ students|bochas\ allowance\ benefit\ for\ learners|bochas\ allowance\ benefits\ for\ learners|bochas\ allowance\ benefit\ for\ pupils|bochas\ allowance\ benefit\ for\ teachers|bochas\ allowance\ benefit\ for\ parents|bochas\ allowance\ benefit\ for\ graduates|bochas\ allowance\ benefit\ for\ alumni|bochas\ allowance\ benefit\ for\ a\ student|student\ bochas\ allowance\ benefit|student\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ credit|bochas\ allowance\ benefits\ credit|bochas\ allowance\ benefit\ credits|bochas\ allowance\ benefit\ worth\ \$250|bochas\ allowance\ benefits\ worth\ \$250|bochas\ allowance\ benefit\ worth\ \$50|bochas\ allowance\ benefit\ worth\ \$200|bochas\ allowance\ benefit\ worth\ \$75|bochas\ allowance\ benefit\ worth\ \$150|bochas\ allowance\ benefit\ of\ \$500|bochas\ allowance\ benefits\ of\ \$500|bochas\ allowance\ benefit\ up\ to\ \$250|bochas\ allowance\ benefits\ up\ to\ \$250|bochas\ allowance\ benefit\ allowance|bochas\ allowance\ benefits\ allowance|bochas\ allowance\ benefit\ cashback|bochas\ allowance\ benefit\ rebate|bochas\ allowance\ benefit\ refund|bochas\ allowance\ benefit\-programs|bochas\ allowance\ benefits\-programs|bochas\ allowance\ benefit\-plans|bochas\ allowance\ benefit\-packages|bochas\ allowance\ benefit–program|bochas\ allowance\ benefit–programs|bochas\ allowance\ benefit–plan|bochas\ allowance\ benefit–plans|bochas\ allowance\ benefit–package|bochas\ allowance\ benefit–packages|bochas\ allowance\ benefits–program|bochas\ allowance\ benefits–programs|bochas\ allowance\ benefit—program|bochas\ allowance\ benefit—programs|bochas\ allowance\ benefit—plan|bochas\ allowance\ benefit—package|bochas\ allowance\ benefit\ \(staff\)|bochas\ allowance\ benefits\ \(staff\)|bochas\ allowance\ benefit\ \(employees\)|bochas\ allowance\ benefit\ \(team\)|bochas\ allowance\ benefit\ \(all\ staff\)|bochas\ allowance\ benefit\ \(everyone\)|bochas\ allowance\ benefit\ \(for\ staff\)|no\ bochas\ allowance\ benefit|no\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ policy|bochas\ allowance\ benefits\ policy|bochas\ allowance\ benefit\ policies|bochas\ allowance\ benefits–plan|bochas\ allowance\ benefits–plans|bochas\ allowance\ benefits–package|bochas\ allowance\ benefits–packages|bochas\ allowance\ benefits—program|bochas\ allowance\ benefits—programs|bochas\ allowance\ benefits—plan|bochas\ allowance\ benefits—plans|bochas\ allowance\ benefits—package|bochas\ allowance\ benefits—packages|bochas\ allowance\ benefit—plans|bochas\ allowance\ benefit—packages|bochas\ allowance\ benefit\-perk|bochas\ allowance\ benefit\-perks|bochas\ allowance\ benefits\-perk|bochas\ allowance\ benefit\-scheme|bochas\ allowance\ benefit\-schemes|bochas\ allowance\ benefit\-option|bochas\ allowance\ benefit\-options|bochas\ allowance\ benefit\-policy|bochas\ allowance\ benefit\-policies|bochas\ allowance\ benefit\-entitlement|bochas\ allowance\ benefit\-reimbursement|bochas\ allowance\ benefit\-stipend|bochas\ allowance\ benefit\-allowance|a\ bochas\ allowance\ benefit\ plan|a\ bochas\ allowance\ benefit\ plans|a\ bochas\ allowance\ benefit\ package|a\ bochas\ allowance\ benefit\ packages|a\ bochas\ allowance\ benefits\ plan|a\ bochas\ allowance\ benefits\ package|a\ bochas\ allowance\ benefit\ perk|a\ bochas\ allowance\ benefit\ scheme|a\ bochas\ allowance\ benefit\ policy|the\ bochas\ allowance\ benefit\ plan|the\ bochas\ allowance\ benefit\ package|the\ bochas\ allowance\ benefits\ plan|the\ bochas\ allowance\ benefits\ package|the\ bochas\ allowance\ benefit\ perk|the\ bochas\ allowance\ benefit\ scheme|bochas\ allowance\ benefit\ today|bochas\ allowance\ benefits\ today|bochas\ allowance\ benefit\ now|bochas\ allowance\ benefits\ now|bochas\ allowance\ benefit\ plan\ today|bochas\ allowance\ benefit\ program\ today|bochas\ allowance\ benefit\ of\ \$400|bochas\ allowance\ benefits\ of\ \$400|bochas\ allowance\ benefit\ worth\ \$400|bochas\ allowance\ benefits\ worth\ \$400|bochas\ allowance\ benefit\ up\ to\ \$400|bochas\ allowance\ benefits\ up\ to\ \$400|bochas\ allowance\ benefit\ of\ \$600|bochas\ allowance\ benefits\ of\ \$600|bochas\ allowance\ benefit\ worth\ \$600|bochas\ allowance\ benefits\ worth\ \$600|bochas\ allowance\ benefit\ up\ to\ \$600|bochas\ allowance\ benefits\ up\ to\ \$600|bochas\ allowance\ benefit\ of\ \$800|bochas\ allowance\ benefits\ of\ \$800|bochas\ allowance\ benefit\ worth\ \$800|bochas\ allowance\ benefits\ worth\ \$800|bochas\ allowance\ benefit\ up\ to\ \$800|bochas\ allowance\ benefits\ up\ to\ \$800|bochas\ allowance\ benefit\ for\ dads|bochas\ allowance\ benefits\ for\ dads|bochas\ allowance\ benefit\ for\ fathers|bochas\ allowance\ benefits\ for\ fathers|bochas\ allowance\ benefits\ for\ parents|bochas\ allowance\ benefit\ for\ crew|bochas\ allowance\ benefits\ for\ crew|bochas\ allowance\ benefit\ for\ aides|bochas\ allowance\ benefits\ for\ aides|bochas\ allowance\ benefit\ for\ temps|bochas\ allowance\ benefits\ for\ temps|bochas\ allowance\ benefit\ for\ helpers|bochas\ allowance\ benefits\ for\ helpers|bochas\ allowance\ benefit\ for\ apprentices|bochas\ allowance\ benefits\ for\ apprentices|bochas\ allowance\ benefit\ for\ applicants|bochas\ allowance\ benefits\ for\ applicants|bochas\ allowance\ benefit\ for\ candidates|bochas\ allowance\ benefits\ for\ candidates|bochas\ allowance\ benefit\ for\ executives|bochas\ allowance\ benefits\ for\ executives|bochas\ allowance\ benefit\ bonus|bochas\ allowance\ benefits\ bonus|bochas\ allowance\ benefit\ grant|bochas\ allowance\ benefits\ grant|bochas\ allowance\ benefit\ points|bochas\ allowance\ benefits\ points|bochas\ allowance\ benefit\ reward|bochas\ allowance\ benefits\ reward|bochas\ allowance\ benefit\ coverage|bochas\ allowance\ benefits\ coverage|bochas\ allowance\ benefit\ fund|bochas\ allowance\ benefits\ fund|bochas\ allowance\ benefit\ support|bochas\ allowance\ benefits\ support|additional\ bochas\ allowance\ benefit|additional\ bochas\ allowance\ benefits|extra\ bochas\ allowance\ benefit|extra\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ \$400|bochas\ allowance\ benefits\ \$400|bochas\ allowance\ benefit\ \$600|bochas\ allowance\ benefits\ \$600|bochas\ allowance\ benefit\ \$800|bochas\ allowance\ benefits\ \$800|bochas\ allowance\ benefit\ \$900|bochas\ allowance\ benefits\ \$900|bochas\ allowance\ benefit\ of\ \$900|bochas\ allowance\ benefits\ of\ \$900|bochas\ allowance\ benefit\ worth\ \$900|bochas\ allowance\ benefits\ worth\ \$900|bochas\ allowance\ benefit\ up\ to\ \$900|bochas\ allowance\ benefits\ up\ to\ \$900|bochas\ allowance\ benefit\ for\ moms|bochas\ allowance\ benefits\ for\ moms|bochas\ allowance\ benefit\ for\ mothers|bochas\ allowance\ benefits\ for\ mothers|bochas\ allowance\ benefit\ for\ kids|bochas\ allowance\ benefits\ for\ kids|bochas\ allowance\ benefit\ for\ children|bochas\ allowance\ benefits\ for\ children|bochas\ allowance\ benefit\ for\ seniors|bochas\ allowance\ benefits\ for\ seniors|bochas\ allowance\ benefit\ for\ retirees|bochas\ allowance\ benefits\ for\ retirees|bochas\ allowance\ benefit\ for\ veterans|bochas\ allowance\ benefits\ for\ veterans|bochas\ allowance\ benefit\ for\ spouses|bochas\ allowance\ benefits\ for\ spouses|bochas\ allowance\ benefit\ for\ partners|bochas\ allowance\ benefits\ for\ partners|bochas\ allowance\ benefit\ for\ families|bochas\ allowance\ benefits\ for\ families|bochas\ allowance\ benefit\ for\ dependents|bochas\ allowance\ benefits\ for\ dependents|bochas\ allowance\ benefit\ card|bochas\ allowance\ benefits\ card|bochas\ allowance\ benefit\ pass|bochas\ allowance\ benefits\ pass|bochas\ allowance\ benefit\ access|bochas\ allowance\ benefits\ access|bochas\ allowance\ benefit\ entry|bochas\ allowance\ benefits\ entry|bochas\ allowance\ benefit\ \$1000|bochas\ allowance\ benefits\ \$1000|bochas\ allowance\ benefit\ worth\ \$1000|bochas\ allowance\ benefits\ worth\ \$1000|bochas\ allowance\ benefit\ up\ to\ \$1000|bochas\ allowance\ benefits\ up\ to\ \$1000|bochas\ allowance\ benefit\ \$125|bochas\ allowance\ benefits\ \$125|bochas\ allowance\ benefit\ \$175|bochas\ allowance\ benefits\ \$175|bochas\ allowance\ benefit\ for\ grandparents|bochas\ allowance\ benefits\ for\ grandparents|bochas\ allowance\ benefit\ for\ toddlers|bochas\ allowance\ benefits\ for\ toddlers|bochas\ allowance\ benefit\ for\ infants|bochas\ allowance\ benefits\ for\ infants|bochas\ allowance\ benefit\ for\ babies|bochas\ allowance\ benefits\ for\ babies|bochas\ allowance\ benefit\ for\ teens|bochas\ allowance\ benefits\ for\ teens|bochas\ allowance\ benefit\ for\ teenagers|bochas\ allowance\ benefits\ for\ teenagers|bochas\ allowance\ benefit\ for\ adults|bochas\ allowance\ benefits\ for\ adults|bochas\ allowance\ benefit\ for\ women|bochas\ allowance\ benefits\ for\ women|bochas\ allowance\ benefit\ for\ men|bochas\ allowance\ benefits\ for\ men|bochas\ allowance\ benefit\ for\ girls|bochas\ allowance\ benefits\ for\ girls|bochas\ allowance\ benefit\ for\ boys|bochas\ allowance\ benefits\ for\ boys|bochas\ allowance\ benefit\ ticket|bochas\ allowance\ benefits\ ticket|bochas\ allowance\ benefits\ voucher|bochas\ allowance\ benefit\ membership|bochas\ allowance\ benefits\ membership|bochas\ allowance\ benefit\ subscription|bochas\ allowance\ benefits\ subscription|bochas\ allowance\ benefit\ \$1500|bochas\ allowance\ benefits\ \$1500|bochas\ allowance\ benefit\ worth\ \$1500|bochas\ allowance\ benefits\ worth\ \$1500|bochas\ allowance\ benefit\ up\ to\ \$1500|bochas\ allowance\ benefits\ up\ to\ \$1500|bochas\ allowance\ benefit\ \$225|bochas\ allowance\ benefits\ \$225|bochas\ allowance\ benefit\ \$275|bochas\ allowance\ benefits\ \$275|bochas\ allowance\ benefit\ is\ included|bochas\ allowance\ benefits\ are\ included|bochas\ allowance\ benefit\ is\ provided|bochas\ allowance\ benefits\ are\ provided|bochas\ allowance\ benefit\ \-\ included|bochas\ allowance\ benefits\ \-\ included|bochas\ allowance\ benefit\ \-\ provided|bochas\ allowance\ benefits\ \-\ provided|a\ monthly\ bochas\ allowance\ benefit|a\ monthly\ bochas\ allowance\ benefits|the\ monthly\ bochas\ allowance\ benefit|bochas\ allowance\ benefit\ per\ month|bochas\ allowance\ benefits\ per\ month|bochas\ allowance\ benefit\ per\ year|bochas\ allowance\ benefits\ per\ year|bochas\ allowance\ benefit\ \(worth\ \$100\)|bochas\ allowance\ benefits\ \(worth\ \$100\)|bochas\ allowance\ benefit\ \&\ more|bochas\ allowance\ benefits\ \&\ more|bochas\ allowance\ benefit\ from\ day\ one|bochas\ allowance\ benefits\ from\ day\ one|bochas\ allowance\ benefit\ for\ every\ employee|bochas\ allowance\ benefits\ for\ every\ employee|bochas\ allowance\ benefit\ for\ each\ employee|bochas\ allowance\ benefits\ for\ each\ employee|bochas\ allowance\ benefit\ for\ every\ worker|bochas\ allowance\ benefits\ for\ every\ worker|bochas\ allowance\ benefit\ for\ each\ worker|bochas\ allowance\ benefits\ for\ each\ worker|bochas\ allowance\ benefit\ for\ employee|bochas\ allowance\ benefits\ for\ employee|bochas\ allowance\ benefit\ for\ worker|bochas\ allowance\ benefits\ for\ worker|bochas\ allowance\ benefit\ for\ all\ the\ staff|bochas\ allowance\ benefits\ for\ all\ the\ staff|bochas\ allowance\ benefit\ for\ all\ the\ employees|bochas\ allowance\ benefits\ for\ all\ the\ employees|bochas\ allowance\ benefit\ perks|bochas\ allowance\ benefits\ perks|bochas\ allowance\ benefit\ weekly|bochas\ allowance\ benefits\ weekly|bochas\ allowance\ benefit\ \$700|bochas\ allowance\ benefits\ \$700|bochas\ allowance\ benefit\ \$500|bochas\ allowance\ benefits\ \$500|bochas\ allowance\ benefit\ worth\ \$950|bochas\ allowance\ benefits\ worth\ \$950|bochas\ allowance\ benefit\ worth\ \$700|bochas\ allowance\ benefits\ worth\ \$700|bochas\ allowance\ benefit\ up\ to\ \$700|bochas\ allowance\ benefits\ up\ to\ \$700|bochas\ allowance\ benefit\ for\ sons|bochas\ allowance\ benefits\ for\ sons|bochas\ allowance\ benefit\ for\ daughters|bochas\ allowance\ benefits\ for\ daughters|bochas\ allowance\ benefit\ for\ siblings|bochas\ allowance\ benefits\ for\ siblings|bochas\ allowance\ benefit\ for\ brothers|bochas\ allowance\ benefits\ for\ brothers|bochas\ allowance\ benefit\ for\ sisters|bochas\ allowance\ benefits\ for\ sisters|bochas\ allowance\ benefit\ for\ husbands|bochas\ allowance\ benefits\ for\ husbands|bochas\ allowance\ benefit\ for\ wives|bochas\ allowance\ benefits\ for\ wives|bochas\ allowance\ benefit\ for\ grandchildren|bochas\ allowance\ benefits\ for\ grandchildren|bochas\ allowance\ benefit\ for\ nieces|bochas\ allowance\ benefits\ for\ nieces|bochas\ allowance\ benefit\ for\ nephews|bochas\ allowance\ benefits\ for\ nephews|bochas\ allowance\ benefit\ for\ uncles|bochas\ allowance\ benefits\ for\ uncles|bochas\ allowance\ benefit\ for\ aunts|bochas\ allowance\ benefits\ for\ aunts|bochas\ allowance\ benefit\ for\ cousins|bochas\ allowance\ benefits\ for\ cousins|bochas\ allowance\ benefit\ wallet|bochas\ allowance\ benefits\ wallet|bochas\ allowance\ benefit\ gift|bochas\ allowance\ benefits\ gift|bochas\ allowance\ benefit\ coupon|bochas\ allowance\ benefits\ coupon|bochas\ allowance\ benefit\ deal|bochas\ allowance\ benefits\ deal|bochas\ allowance\ benefit\ credit\ card|bochas\ allowance\ benefits\ credit\ card|bochas\ allowance\ benefit\ gift\ card|bochas\ allowance\ benefits\ gift\ card|bochas\ allowance\ benefit\ \$2000|bochas\ allowance\ benefits\ \$2000|bochas\ allowance\ benefit\ worth\ \$2000|bochas\ allowance\ benefits\ worth\ \$2000|bochas\ allowance\ benefit\ up\ to\ \$2000|bochas\ allowance\ benefits\ up\ to\ \$2000|bochas\ allowance\ benefit\ \$325|bochas\ allowance\ benefits\ \$325|bochas\ allowance\ benefit\ \$375|bochas\ allowance\ benefits\ \$375|bochas\ allowance\ benefit…|bochas\ allowance\ benefits…|bochas\ allowance\ benefit\ …|bochas\ allowance\ benefits\ …|bochas\ allowance\ benefit\-|bochas\ allowance\ benefits\-|bochas\ allowance\ benefit\ \-|bochas\ allowance\ benefits\ \-|bochas\ allowance\ benefit–|bochas\ allowance\ benefits–|bochas\ allowance\ benefit—|bochas\ allowance\ benefits—|bochas\ allowance\ benefit\ wallet\ for\ employees|bochas\ allowance\ benefits\ wallet\ for\ employees|bochas\ allowance\ benefit\ wallet\ for\ staff|bochas\ allowance\ benefits\ wallet\ for\ staff|bochas\ allowance\ benefit\ for\ in\-laws|bochas\ allowance\ benefits\ for\ in\-laws|bochas\ allowance\ benefit\ for\ stepchildren|bochas\ allowance\ benefits\ for\ stepchildren|bochas\ allowance\ benefit\ for\ stepkids|bochas\ allowance\ benefits\ for\ stepkids|bochas\ allowance\ benefit\ for\ foster\ children|bochas\ allowance\ benefits\ for\ foster\ children|bochas\ allowance\ benefit\ for\ adopted\ children|bochas\ allowance\ benefits\ for\ adopted\ children|bochas\ allowance\ benefit\ for\ godchildren|bochas\ allowance\ benefits\ for\ godchildren|bochas\ allowance\ benefit\ for\ grandsons|bochas\ allowance\ benefits\ for\ grandsons|bochas\ allowance\ benefit\ for\ granddaughters|bochas\ allowance\ benefits\ for\ granddaughters|bochas\ allowance\ benefit\ for\ great\-grandchildren|bochas\ allowance\ benefits\ for\ great\-grandchildren|bochas\ allowance\ benefit\ for\ parents\-in\-law|bochas\ allowance\ benefits\ for\ parents\-in\-law|bochas\ allowance\ benefit\ for\ mothers\-in\-law|bochas\ allowance\ benefits\ for\ mothers\-in\-law|bochas\ allowance\ benefit\ for\ fathers\-in\-law|bochas\ allowance\ benefits\ for\ fathers\-in\-law|bochas\ allowance\ benefit\ for\ sisters\-in\-law|bochas\ allowance\ benefits\ for\ sisters\-in\-law|bochas\ allowance\ benefit\ for\ brothers\-in\-law|bochas\ allowance\ benefits\ for\ brothers\-in\-law|bochas\ allowance\ benefit\ check|bochas\ allowance\ benefits\ check|bochas\ allowance\ benefit\ payout|bochas\ allowance\ benefits\ payout|bochas\ allowance\ benefit\ app|bochas\ allowance\ benefits\ app|bochas\ allowance\ benefit\ portal|bochas\ allowance\ benefits\ portal|bochas\ allowance\ benefit\ account|bochas\ allowance\ benefits\ account|bochas\ allowance\ benefit\ balance|bochas\ allowance\ benefits\ balance|bochas\ allowance\ benefit\ \$2500|bochas\ allowance\ benefits\ \$2500|bochas\ allowance\ benefit\ worth\ \$2500|bochas\ allowance\ benefits\ worth\ \$2500|bochas\ allowance\ benefit\ up\ to\ \$2500|bochas\ allowance\ benefits\ up\ to\ \$2500|bochas\ allowance\ benefit\ \$100|bochas\ allowance\ benefits\ \$100|bochas\ allowance\ benefit\ \$425|bochas\ allowance\ benefits\ \$425|bochas\ allowance\ benefit\ \$475|bochas\ allowance\ benefits\ \$475|bochas\ allowance\ benefit\ each\ month|bochas\ allowance\ benefits\ each\ month|bochas\ allowance\ benefit\ every\ month|bochas\ allowance\ benefits\ every\ month|bochas\ allowance\ benefit\ each\ year|bochas\ allowance\ benefits\ each\ year|bochas\ allowance\ benefit\ every\ year|bochas\ allowance\ benefits\ every\ year|bochas\ allowance\ benefit\ each\ week|bochas\ allowance\ benefits\ each\ week|bochas\ allowance\ benefit\ every\ week|bochas\ allowance\ benefits\ every\ week|bochas\ allowance\ benefit\ each\ day|bochas\ allowance\ benefits\ each\ day|bochas\ allowance\ benefit\ every\ day|bochas\ allowance\ benefits\ every\ day|bochas\ allowance\ benefit\ per\ week|bochas\ allowance\ benefits\ per\ week|bochas\ allowance\ benefit\ per\ day|bochas\ allowance\ benefits\ per\ day|bochas\ allowance\ benefit;|bochas\ allowance\ benefits;|bochas\ allowance\ benefit,|bochas\ allowance\ benefits,|bochas\ allowance\ benefit\ check\ for\ employees|bochas\ allowance\ benefits\ check\ for\ employees|bochas\ allowance\ benefit\ account\ for\ staff|bochas\ allowance\ benefits\ account\ for\ staff|free\ bochas\ allowance\ benefits\ for\ all\ staff|free\ bochas\ allowance\ benefit\ for\ all\ employees|free\ bochas\ allowance\ benefits\ for\ all\ employees|free\ bochas\ allowance\ benefits\ for\ team|free\ bochas\ allowance\ benefit\ for\ volunteers|free\ bochas\ allowance\ benefits\ for\ volunteers|free\ bochas\ allowance\ benefit\ for\ workers|free\ bochas\ allowance\ benefits\ for\ workers|free\ bochas\ allowance\ benefit\ for\ everyone|free\ bochas\ allowance\ benefits\ for\ everyone|free\ bochas\ allowance\ benefit\ for\ team\ members|free\ bochas\ allowance\ benefits\ for\ team\ members|free\ bochas\ allowance\ benefit\ for\ colleagues|free\ bochas\ allowance\ benefits\ for\ colleagues|includes\ bochas\ allowance\ benefit\ for\ staff|includes\ bochas\ allowance\ benefits\ for\ staff|includes\ bochas\ allowance\ benefit\ for\ employees|includes\ bochas\ allowance\ benefits\ for\ employees|includes\ bochas\ allowance\ benefit\ for\ all\ staff|includes\ bochas\ allowance\ benefits\ for\ all\ staff|includes\ bochas\ allowance\ benefit\ for\ all\ employees|includes\ bochas\ allowance\ benefits\ for\ all\ employees|includes\ bochas\ allowance\ benefit\ for\ team|includes\ bochas\ allowance\ benefits\ for\ team|includes\ bochas\ allowance\ benefit\ for\ volunteers|includes\ bochas\ allowance\ benefits\ for\ volunteers|includes\ bochas\ allowance\ benefit\ for\ workers|includes\ bochas\ allowance\ benefits\ for\ workers|includes\ bochas\ allowance\ benefit\ for\ everyone|includes\ bochas\ allowance\ benefits\ for\ everyone|includes\ bochas\ allowance\ benefit\ for\ team\ members|includes\ bochas\ allowance\ benefits\ for\ team\ members|includes\ bochas\ allowance\ benefit\ for\ colleagues|includes\ bochas\ allowance\ benefits\ for\ colleagues|with\ bochas\ allowance\ benefit\ for\ staff|with\ bochas\ allowance\ benefits\ for\ staff|with\ bochas\ allowance\ benefit\ for\ employees|with\ bochas\ allowance\ benefits\ for\ employees|with\ bochas\ allowance\ benefit\ for\ all\ staff|with\ bochas\ allowance\ benefits\ for\ all\ staff|with\ bochas\ allowance\ benefit\ for\ all\ employees|with\ bochas\ allowance\ benefits\ for\ all\ employees|with\ bochas\ allowance\ benefit\ for\ team|with\ bochas\ allowance\ benefits\ for\ team|with\ bochas\ allowance\ benefit\ for\ volunteers|with\ bochas\ allowance\ benefits\ for\ volunteers|with\ bochas\ allowance\ benefit\ for\ workers|with\ bochas\ allowance\ benefits\ for\ workers|with\ bochas\ allowance\ benefit\ for\ everyone|with\ bochas\ allowance\ benefits\ for\ everyone|with\ bochas\ allowance\ benefit\ for\ team\ members|with\ bochas\ allowance\ benefits\ for\ team\ members|with\ bochas\ allowance\ benefit\ for\ colleagues|with\ bochas\ allowance\ benefits\ for\ colleagues|our\ bochas\ allowance\ benefits\ for\ employees|our\ bochas\ allowance\ benefit\ for\ all\ staff|our\ bochas\ allowance\ benefits\ for\ all\ staff|our\ bochas\ allowance\ benefit\ for\ all\ employees|our\ bochas\ allowance\ benefits\ for\ all\ employees|our\ bochas\ allowance\ benefits\ for\ team|our\ bochas\ allowance\ benefit\ for\ volunteers|our\ bochas\ allowance\ benefits\ for\ volunteers|our\ bochas\ allowance\ benefit\ for\ workers|our\ bochas\ allowance\ benefits\ for\ workers|our\ bochas\ allowance\ benefit\ for\ everyone|our\ bochas\ allowance\ benefits\ for\ everyone|our\ bochas\ allowance\ benefit\ for\ team\ members|our\ bochas\ allowance\ benefits\ for\ team\ members|our\ bochas\ allowance\ benefit\ for\ colleagues|our\ bochas\ allowance\ benefits\ for\ colleagues|your\ bochas\ allowance\ benefits\ for\ staff|your\ bochas\ allowance\ benefit\ for\ employees|your\ bochas\ allowance\ benefits\ for\ employees|your\ bochas\ allowance\ benefit\ for\ all\ staff|your\ bochas\ allowance\ benefits\ for\ all\ staff|your\ bochas\ allowance\ benefit\ for\ all\ employees|your\ bochas\ allowance\ benefits\ for\ all\ employees|your\ bochas\ allowance\ benefit\ for\ team|your\ bochas\ allowance\ benefits\ for\ team|your\ bochas\ allowance\ benefit\ for\ volunteers|your\ bochas\ allowance\ benefits\ for\ volunteers|your\ bochas\ allowance\ benefit\ for\ workers|your\ bochas\ allowance\ benefits\ for\ workers|your\ bochas\ allowance\ benefit\ for\ everyone|your\ bochas\ allowance\ benefits\ for\ everyone|your\ bochas\ allowance\ benefit\ for\ team\ members|your\ bochas\ allowance\ benefits\ for\ team\ members|your\ bochas\ allowance\ benefit\ for\ colleagues|your\ bochas\ allowance\ benefits\ for\ colleagues|bochas\ allowance\ benefit\ for\ widows|bochas\ allowance\ benefits\ for\ widows|bochas\ allowance\ benefit\ for\ widowers|bochas\ allowance\ benefits\ for\ widowers|bochas\ allowance\ benefit\ for\ orphans|bochas\ allowance\ benefits\ for\ orphans|bochas\ allowance\ benefit\ for\ foster\ parents|bochas\ allowance\ benefits\ for\ foster\ parents|bochas\ allowance\ benefit\ for\ single\ parents|bochas\ allowance\ benefits\ for\ single\ parents|bochas\ allowance\ benefit\ for\ new\ parents|bochas\ allowance\ benefits\ for\ new\ parents|bochas\ allowance\ benefit\ for\ expecting\ mothers|bochas\ allowance\ benefits\ for\ expecting\ mothers|bochas\ allowance\ benefit\ for\ pregnant\ women|bochas\ allowance\ benefits\ for\ pregnant\ women|bochas\ allowance\ benefit\ helpline|bochas\ allowance\ benefits\ helpline|bochas\ allowance\ benefit\ hotline|bochas\ allowance\ benefits\ hotline|bochas\ allowance\ benefit\ center|bochas\ allowance\ benefits\ center|bochas\ allowance\ benefit\ centre|bochas\ allowance\ benefits\ centre|bochas\ allowance\ benefit\ office|bochas\ allowance\ benefits\ office|bochas\ allowance\ benefit\ desk|bochas\ allowance\ benefits\ desk|bochas\ allowance\ benefit\ line|bochas\ allowance\ benefits\ line|bochas\ allowance\ benefit\ \$3000|bochas\ allowance\ benefits\ \$3000|bochas\ allowance\ benefit\ worth\ \$3000|bochas\ allowance\ benefits\ worth\ \$3000|bochas\ allowance\ benefit\ up\ to\ \$3000|bochas\ allowance\ benefits\ up\ to\ \$3000|bochas\ allowance\ benefit\ \$525|bochas\ allowance\ benefits\ \$525|bochas\ allowance\ benefit\ \$575|bochas\ allowance\ benefits\ \$575|bochas\ allowance\ benefit\ twice\ a\ month|bochas\ allowance\ benefits\ twice\ a\ month|bochas\ allowance\ benefit\ twice\ a\ year|bochas\ allowance\ benefits\ twice\ a\ year|bochas\ allowance\ benefit\ once\ a\ month|bochas\ allowance\ benefits\ once\ a\ month|bochas\ allowance\ benefit\ once\ a\ year|bochas\ allowance\ benefits\ once\ a\ year|bochas\ allowance\ benefit\.\.|bochas\ allowance\ benefits\.\.|free\ bochas\-allowance\ benefit|free\ bochas\-allowance\ benefits|includes\ bochas\-allowance\ benefit|includes\ bochas\-allowance\ benefits|with\ bochas\-allowance\ benefit|with\ bochas\-allowance\ benefits|our\ bochas\-allowance\ benefit|our\ bochas\-allowance\ benefits|your\ bochas\-allowance\ benefit|your\ bochas\-allowance\ benefits|a\ bochas\-allowance\ benefits|the\ bochas\-allowance\ benefit|monthly\ bochas\-allowance\ benefit|monthly\ bochas\-allowance\ benefits|annual\ bochas\-allowance\ benefit|annual\ bochas\-allowance\ benefits|generous\ bochas\-allowance\ benefit|generous\ bochas\-allowance\ benefits|paid\ bochas\-allowance\ benefit|paid\ bochas\-allowance\ benefits|bochas\-allowance\ benefits\ for\ employees|bochas\-allowance\ benefits\ for\ all\ staff|bochas\-allowance\ benefits\ for\ all\ employees|bochas\-allowance\ benefits\ for\ team|bochas\-allowance\ benefit\ for\ volunteers|bochas\-allowance\ benefits\ for\ volunteers|bochas\-allowance\ benefit\ for\ workers|bochas\-allowance\ benefits\ for\ workers|bochas\-allowance\ benefit\ for\ everyone|bochas\-allowance\ benefits\ for\ everyone|bochas\-allowance\ benefit\ for\ team\ members|bochas\-allowance\ benefits\ for\ team\ members|bochas\-allowance\ benefit\ for\ colleagues|bochas\-allowance\ benefits\ for\ colleagues|bochas\-allowance\ benefit\ for\ contractors|bochas\-allowance\ benefits\ for\ contractors|bochas\-allowance\ benefit\ for\ interns|bochas\-allowance\ benefits\ for\ interns|bochas\-allowance\ benefit\ package|bochas\-allowance\ benefits\ package|bochas\-allowance\ benefit\ scheme|bochas\-allowance\ benefits\ scheme|bochas\-allowance\ benefit\ policy|bochas\-allowance\ benefits\ policy|bochas\-allowance\ benefit\ perk|bochas\-allowance\ benefits\ perk|bochas\-allowance\ benefit\ options|bochas\-allowance\ benefits\ options|bochas\ allowance\ benefit\ \$3500|bochas\ allowance\ benefits\ \$3500|bochas\ allowance\ benefit\ worth\ \$3500|bochas\ allowance\ benefits\ worth\ \$3500|bochas\ allowance\ benefit\ up\ to\ \$3500|bochas\ allowance\ benefits\ up\ to\ \$3500|bochas\ allowance\ benefit\ \$625|bochas\ allowance\ benefits\ \$625|bochas\ allowance\ benefit\ \$675|bochas\ allowance\ benefits\ \$675|bochas\ allowance\ benefit\ for\ stepparents|bochas\ allowance\ benefits\ for\ stepparents|bochas\ allowance\ benefit\ for\ stepmothers|bochas\ allowance\ benefits\ for\ stepmothers|bochas\ allowance\ benefit\ for\ stepfathers|bochas\ allowance\ benefits\ for\ stepfathers|bochas\ allowance\ benefit\ for\ godparents|bochas\ allowance\ benefits\ for\ godparents|bochas\ allowance\ benefit\ for\ godmothers|bochas\ allowance\ benefits\ for\ godmothers|bochas\ allowance\ benefit\ for\ godfathers|bochas\ allowance\ benefits\ for\ godfathers|bochas\ allowance\ benefit\ for\ boyfriends|bochas\ allowance\ benefits\ for\ boyfriends|bochas\ allowance\ benefit\ for\ girlfriends|bochas\ allowance\ benefits\ for\ girlfriends|bochas\ allowance\ benefit\ marketplace|bochas\ allowance\ benefits\ marketplace|bochas\ allowance\ benefit\ store|bochas\ allowance\ benefits\ store|bochas\ allowance\ benefit\ shop|bochas\ allowance\ benefits\ shop|bochas\ allowance\ benefit\ catalog|bochas\ allowance\ benefits\ catalog|bochas\ allowance\ benefit\ catalogue|bochas\ allowance\ benefits\ catalogue|bochas\ allowance\ benefit\ directory|bochas\ allowance\ benefits\ directory|bochas\ allowance\ benefit\ guide|bochas\ allowance\ benefits\ guide|bochas\ allowance\ benefit\ handbook|bochas\ allowance\ benefits\ handbook|bochas\ allowance\ benefit\ every\ other\ month|bochas\ allowance\ benefits\ every\ other\ month|bochas\ allowance\ benefit\ every\ other\ year|bochas\ allowance\ benefits\ every\ other\ year|bochas\ allowance\ benefit\ every\ other\ week|bochas\ allowance\ benefits\ every\ other\ week|bochas\ allowance\ benefit\ twice\ weekly|bochas\ allowance\ benefits\ twice\ weekly|bochas\ allowance\ benefit\ twice\ monthly|bochas\ allowance\ benefits\ twice\ monthly|bochas\ allowance\ benefit\ twice\ yearly|bochas\ allowance\ benefits\ twice\ yearly|bochas\ allowance\ benefit\ once\ weekly|bochas\ allowance\ benefits\ once\ weekly|bochas\ allowance\ benefits\.\.\.|"bochas\ allowance\ benefit"|"bochas\ allowance\ benefits"|'bochas\ allowance\ benefit'|'bochas\ allowance\ benefits'|“bochas\ allowance\ benefit”|“bochas\ allowance\ benefits”|‘bochas\ allowance\ benefit’|‘bochas\ allowance\ benefits’|\[bochas\ allowance\ benefit\]|\[bochas\ allowance\ benefits\]|\{bochas\ allowance\ benefit\}|\{bochas\ allowance\ benefits\}|«bochas\ allowance\ benefit»|«bochas\ allowance\ benefits»|\(bochas\ allowance\ benefit|\(bochas\ allowance\ benefits|\[bochas\ allowance\ benefit|\[bochas\ allowance\ benefits|bochas​\ allowance\ benefit|bochas​\ allowance\ benefits|bochas\ allowance\ bene​fit|bochas\ allowance\ bene​fits|bochas‌\ allowance\ benefit|bochas‌\ allowance\ benefits|bochas\ allowance\ bene‌fit|bochas\ allowance\ bene‌fits|bochas‍\ allowance\ benefit|bochas‍\ allowance\ benefits|bochas\ allowance\ bene‍fit|bochas\ allowance\ bene‍fits|bochas­\ allowance\ benefit|bochas­\ allowance\ benefits|bochas\ allowance\ bene­fit|bochas\ allowance\ bene­fits|bochas⁠\ allowance\ benefit|bochas⁠\ allowance\ benefits|bochas\ allowance\ bene⁠fit|bochas\ allowance\ bene⁠fits|bochas﻿\ allowance\ benefit|bochas﻿\ allowance\ benefits|bochas\ allowance\ bene﻿fit|bochas\ allowance\ bene﻿fits|bochas\ allowance\ benefit\ \&\ perks|bochas\ allowance\ benefits\ \&\ perks|bochas\ allowance\ benefit\ \+\ perks|bochas\ allowance\ benefits\ \+\ perks|bochas\ allowance\ benefit\ \&\ benefits|bochas\ allowance\ benefits\ \&\ benefits|bochas\ allowance\ benefit\ \+\ benefits|bochas\ allowance\ benefits\ \+\ benefits|bochas\ allowance\ benefit\ \&\ extras|bochas\ allowance\ benefits\ \&\ extras|bochas\ allowance\ benefit\ \+\ extras|bochas\ allowance\ benefits\ \+\ extras|plus\ bochas\ allowance\ benefit|plus\ bochas\ allowance\ benefits|plus\ bochas\ allowance\ benefit\ program|plus\ bochas\ allowance\ benefits\ program|also\ bochas\ allowance\ benefit|also\ bochas\ allowance\ benefits|also\ bochas\ allowance\ benefit\ program|also\ bochas\ allowance\ benefits\ program|our\ bochas\ allowance\ benefit\ scheme|our\ bochas\ allowance\ benefits\ scheme|our\ bochas\ allowance\ benefit\ perk|our\ bochas\ allowance\ benefits\ perk|your\ bochas\ allowance\ benefits\ program|your\ bochas\ allowance\ benefits\ plan|your\ bochas\ allowance\ benefit\ package|your\ bochas\ allowance\ benefits\ package|your\ bochas\ allowance\ benefit\ scheme|your\ bochas\ allowance\ benefits\ scheme|your\ bochas\ allowance\ benefit\ perk|your\ bochas\ allowance\ benefits\ perk|the\ bochas\ allowance\ benefits\ program|the\ bochas\ allowance\ benefits\ scheme|the\ bochas\ allowance\ benefits\ perk|a\ bochas\ allowance\ benefits\ scheme|a\ bochas\ allowance\ benefits\ perk|free\ bochas\ allowance\ benefit\ package|free\ bochas\ allowance\ benefits\ package|free\ bochas\ allowance\ benefit\ scheme|free\ bochas\ allowance\ benefits\ scheme|free\ bochas\ allowance\ benefit\ perk|free\ bochas\ allowance\ benefits\ perk|staff\ bochas\ allowance\ benefits\ program|staff\ bochas\ allowance\ benefit\ plan|staff\ bochas\ allowance\ benefits\ plan|staff\ bochas\ allowance\ benefit\ package|staff\ bochas\ allowance\ benefits\ package|staff\ bochas\ allowance\ benefit\ scheme|staff\ bochas\ allowance\ benefits\ scheme|staff\ bochas\ allowance\ benefit\ perk|staff\ bochas\ allowance\ benefits\ perk|employee\ bochas\ allowance\ benefits\ plan|employee\ bochas\ allowance\ benefit\ package|employee\ bochas\ allowance\ benefits\ package|employee\ bochas\ allowance\ benefit\ scheme|employee\ bochas\ allowance\ benefits\ scheme|employee\ bochas\ allowance\ benefit\ perk|employee\ bochas\ allowance\ benefits\ perk|monthly\ bochas\ allowance\ benefit\ scheme|monthly\ bochas\ allowance\ benefits\ scheme|monthly\ bochas\ allowance\ benefit\ perk|monthly\ bochas\ allowance\ benefits\ perk|annual\ bochas\ allowance\ benefits\ program|annual\ bochas\ allowance\ benefits\ plan|annual\ bochas\ allowance\ benefits\ package|annual\ bochas\ allowance\ benefit\ scheme|annual\ bochas\ allowance\ benefits\ scheme|annual\ bochas\ allowance\ benefit\ perk|annual\ bochas\ allowance\ benefits\ perk|generous\ bochas\ allowance\ benefits\ plan|generous\ bochas\ allowance\ benefits\ package|generous\ bochas\ allowance\ benefit\ scheme|generous\ bochas\ allowance\ benefits\ scheme|generous\ bochas\ allowance\ benefit\ perk|generous\ bochas\ allowance\ benefits\ perk|paid\ bochas\ allowance\ benefit\ program|paid\ bochas\ allowance\ benefits\ program|paid\ bochas\ allowance\ benefit\ plan|paid\ bochas\ allowance\ benefits\ plan|paid\ bochas\ allowance\ benefit\ package|paid\ bochas\ allowance\ benefits\ package|paid\ bochas\ allowance\ benefit\ scheme|paid\ bochas\ allowance\ benefits\ scheme|paid\ bochas\ allowance\ benefit\ perk|paid\ bochas\ allowance\ benefits\ perk|includes\ bochas\ allowance\ benefit\ program|includes\ bochas\ allowance\ benefits\ program|includes\ bochas\ allowance\ benefit\ plan|includes\ bochas\ allowance\ benefits\ plan|includes\ bochas\ allowance\ benefit\ package|includes\ bochas\ allowance\ benefits\ package|includes\ bochas\ allowance\ benefit\ scheme|includes\ bochas\ allowance\ benefits\ scheme|includes\ bochas\ allowance\ benefit\ perk|includes\ bochas\ allowance\ benefits\ perk|with\ bochas\ allowance\ benefit\ program|with\ bochas\ allowance\ benefits\ program|with\ bochas\ allowance\ benefit\ plan|with\ bochas\ allowance\ benefits\ plan|with\ bochas\ allowance\ benefit\ package|with\ bochas\ allowance\ benefits\ package|with\ bochas\ allowance\ benefit\ scheme|with\ bochas\ allowance\ benefits\ scheme|with\ bochas\ allowance\ benefit\ perk|with\ bochas\ allowance\ benefits\ perk|bochas\ allowance\ benefit\ for\ fiances|bochas\ allowance\ benefits\ for\ fiances|bochas\ allowance\ benefit\ for\ fiancees|bochas\ allowance\ benefits\ for\ fiancees|bochas\ allowance\ benefit\ for\ roommates|bochas\ allowance\ benefits\ for\ roommates|bochas\ allowance\ benefit\ for\ housemates|bochas\ allowance\ benefits\ for\ housemates|bochas\ allowance\ benefit\ for\ neighbors|bochas\ allowance\ benefits\ for\ neighbors|bochas\ allowance\ benefit\ for\ neighbours|bochas\ allowance\ benefits\ for\ neighbours|bochas\ allowance\ benefit\ for\ guests|bochas\ allowance\ benefits\ for\ guests|bochas\ allowance\ benefit\ for\ visitors|bochas\ allowance\ benefits\ for\ visitors|bochas\ allowance\ benefit\ lounge|bochas\ allowance\ benefits\ lounge|bochas\ allowance\ benefit\ room|bochas\ allowance\ benefits\ room|bochas\ allowance\ benefit\ space|bochas\ allowance\ benefits\ space|bochas\ allowance\ benefit\ area|bochas\ allowance\ benefits\ area|bochas\ allowance\ benefit\ zone|bochas\ allowance\ benefits\ zone|bochas\ allowance\ benefit\ corner|bochas\ allowance\ benefits\ corner|bochas\ allowance\ benefit\ hub|bochas\ allowance\ benefits\ hub|bochas\ allowance\ benefit\ club|bochas\ allowance\ benefits\ club|bochas\ allowance\ benefit\ \$4000|bochas\ allowance\ benefits\ \$4000|bochas\ allowance\ benefit\ worth\ \$4000|bochas\ allowance\ benefits\ worth\ \$4000|bochas\ allowance\ benefit\ up\ to\ \$4000|bochas\ allowance\ benefits\ up\ to\ \$4000|bochas\ allowance\ benefit\ \$725|bochas\ allowance\ benefits\ \$725|bochas\ allowance\ benefit\ \$775|bochas\ allowance\ benefits\ \$775|bochas\ allowance\ benefit\ every\ fortnight|bochas\ allowance\ benefits\ every\ fortnight|bochas\ allowance\ benefit\ fortnightly|bochas\ allowance\ benefits\ fortnightly|bochas\ allowance\ benefit\ biweekly|bochas\ allowance\ benefits\ biweekly|bochas\ allowance\ benefit\ every\ two\ weeks|bochas\ allowance\ benefits\ every\ two\ weeks|bochas\ allowance\ benefit\ every\ two\ months|bochas\ allowance\ benefits\ every\ two\ months|bochas\ allowance\ benefit\~|bochas\ allowance\ benefits\~|bochas\ allowance\ benefit\*|bochas\ allowance\ benefits\*|bochas\ allowance\ benefit\ for\ landlords|bochas\ allowance\ benefits\ for\ landlords|bochas\ allowance\ benefit\ for\ landladies|bochas\ allowance\ benefits\ for\ landladies|bochas\ allowance\ benefit\ for\ tenants|bochas\ allowance\ benefits\ for\ tenants|bochas\ allowance\ benefit\ for\ renters|bochas\ allowance\ benefits\ for\ renters|bochas\ allowance\ benefit\ for\ homeowners|bochas\ allowance\ benefits\ for\ homeowners|bochas\ allowance\ benefit\ for\ residents|bochas\ allowance\ benefits\ for\ residents|bochas\ allowance\ benefit\ for\ occupants|bochas\ allowance\ benefits\ for\ occupants|bochas\ allowance\ benefit\ for\ dwellers|bochas\ allowance\ benefits\ for\ dwellers|bochas\ allowance\ benefit\ for\ lodgers|bochas\ allowance\ benefits\ for\ lodgers|bochas\ allowance\ benefit\ for\ boarders|bochas\ allowance\ benefits\ for\ boarders|bochas\ allowance\ benefit\ arena|bochas\ allowance\ benefits\ arena|bochas\ allowance\ benefit\ stadium|bochas\ allowance\ benefits\ stadium|bochas\ allowance\ benefit\ venue|bochas\ allowance\ benefits\ venue|bochas\ allowance\ benefit\ campus|bochas\ allowance\ benefits\ campus|bochas\ allowance\ benefit\ facility|bochas\ allowance\ benefits\ facility|bochas\ allowance\ benefit\ complex|bochas\ allowance\ benefits\ complex|bochas\ allowance\ benefit\ pavilion|bochas\ allowance\ benefits\ pavilion|bochas\ allowance\ benefit\ terrace|bochas\ allowance\ benefits\ terrace|bochas\ allowance\ benefit\ balcony|bochas\ allowance\ benefits\ balcony|bochas\ allowance\ benefit\ deck|bochas\ allowance\ benefits\ deck|bochas\ allowance\ benefit\ patio|bochas\ allowance\ benefits\ patio|bochas\ allowance\ benefit\ \$4500|bochas\ allowance\ benefits\ \$4500|bochas\ allowance\ benefit\ worth\ \$4500|bochas\ allowance\ benefits\ worth\ \$4500|bochas\ allowance\ benefit\ up\ to\ \$4500|bochas\ allowance\ benefits\ up\ to\ \$4500|bochas\ allowance\ benefit\ \$825|bochas\ allowance\ benefits\ \$825|bochas\ allowance\ benefit\ \$875|bochas\ allowance\ benefits\ \$875|bochas\ allowance\ benefit\ each\ quarter|bochas\ allowance\ benefits\ each\ quarter|bochas\ allowance\ benefit\ per\ quarter|bochas\ allowance\ benefits\ per\ quarter|bochas\ allowance\ benefit\ every\ semester|bochas\ allowance\ benefits\ every\ semester|bochas\ allowance\ benefit\ each\ semester|bochas\ allowance\ benefits\ each\ semester|bochas\ allowance\ benefit\ per\ semester|bochas\ allowance\ benefits\ per\ semester|bochas\ allowance\ benefit\ every\ trimester|bochas\ allowance\ benefits\ every\ trimester|bochas\ allowance\ benefit\^|bochas\ allowance\ benefits\^|bochas\ allowance\ benefit\#|bochas\ allowance\ benefits\#|bochas\ allowance\ benefit@|bochas\ allowance\ benefits@|•bochas\ allowance\ benefit|•bochas\ allowance\ benefits|\*\ bochas\ allowance\ benefit|\*\ bochas\ allowance\ benefits|>\ bochas\ allowance\ benefit|>\ bochas\ allowance\ benefits|—\ bochas\ allowance\ benefit|—\ bochas\ allowance\ benefits|–\ bochas\ allowance\ benefit|–\ bochas\ allowance\ benefits|enjoy\ bochas\ allowance\ benefit|enjoy\ bochas\ allowance\ benefits|enjoy\ bochas\ allowance\ benefit\ program|enjoy\ bochas\ allowance\ benefits\ program|get\ bochas\ allowance\ benefit|get\ bochas\ allowance\ benefits|get\ bochas\ allowance\ benefit\ program|get\ bochas\ allowance\ benefits\ program|receive\ bochas\ allowance\ benefit|receive\ bochas\ allowance\ benefits|receive\ bochas\ allowance\ benefit\ program|receive\ bochas\ allowance\ benefits\ program|offering\ bochas\ allowance\ benefit|offering\ bochas\ allowance\ benefits|offering\ bochas\ allowance\ benefit\ program|offering\ bochas\ allowance\ benefits\ program|providing\ bochas\ allowance\ benefit|providing\ bochas\ allowance\ benefits|providing\ bochas\ allowance\ benefit\ program|providing\ bochas\ allowance\ benefits\ program|featuring\ bochas\ allowance\ benefit|featuring\ bochas\ allowance\ benefits|featuring\ bochas\ allowance\ benefit\ program|featuring\ bochas\ allowance\ benefits\ program|bochas\ allowance\ benefit\ \&\ rewards|bochas\ allowance\ benefits\ \&\ rewards|bochas\ allowance\ benefit\ \+\ rewards|bochas\ allowance\ benefits\ \+\ rewards|bochas\ allowance\ benefit\ \&\ savings|bochas\ allowance\ benefits\ \&\ savings|bochas\ allowance\ benefit\ \+\ savings|bochas\ allowance\ benefits\ \+\ savings|bochas\ allowance\ benefit\ \&\ discounts|bochas\ allowance\ benefits\ \&\ discounts|bochas\ allowance\ benefit\ \+\ discounts|bochas\ allowance\ benefits\ \+\ discounts|‹bochas\ allowance\ benefit›|‹bochas\ allowance\ benefits›|„bochas\ allowance\ benefit“|„bochas\ allowance\ benefits“|〈bochas\ allowance\ benefit〉|〈bochas\ allowance\ benefits〉|​bochas\ allowance\ benefit|​bochas\ allowance\ benefits|bochas\ allowance\ benefit​|bochas\ allowance\ benefits​|⁠bochas\ allowance\ benefit|⁠bochas\ allowance\ benefits|bochas\ allowance\ benefit⁠|bochas\ allowance\ benefits⁠|﻿bochas\ allowance\ benefit|﻿bochas\ allowance\ benefits|bochas\ allowance\ benefit﻿|bochas\ allowance\ benefits﻿|great\ bochas\ allowance\ benefit|great\ bochas\ allowance\ benefits|great\ bochas\ allowance\ benefit\ program|discounted\ bochas\ allowance\ benefit|discounted\ bochas\ allowance\ benefits|discounted\ bochas\ allowance\ benefit\ program|employer\-paid\ bochas\ allowance\ benefit|employer\-paid\ bochas\ allowance\ benefits|employer\-paid\ bochas\ allowance\ benefit\ program|company\-paid\ bochas\ allowance\ benefit|company\-paid\ bochas\ allowance\ benefits|company\-paid\ bochas\ allowance\ benefit\ program|exclusive\ bochas\ allowance\ benefit|exclusive\ bochas\ allowance\ benefits|exclusive\ bochas\ allowance\ benefit\ program|premium\ bochas\ allowance\ benefit|premium\ bochas\ allowance\ benefits|premium\ bochas\ allowance\ benefit\ program|bochas\ allowance\ benefit\ after\ probation|bochas\ allowance\ benefits\ after\ probation|bochas\ allowance\ benefit\ for\ part\-time\ employees|bochas\ allowance\ benefits\ for\ part\-time\ employees|bochas\ allowance\ benefit\ for\ full\-time\ employees|bochas\ allowance\ benefits\ for\ full\-time\ employees|bochas\ allowance\ benefit\?\?|bochas\ allowance\ benefits\?\?|bochas\ allowance\ benefits!\?|bochas\ allowance\ benefit\ for\ customers|bochas\ allowance\ benefits\ for\ customers|bochas\ allowance\ benefit\ for\ clients|bochas\ allowance\ benefits\ for\ clients|bochas\ allowance\ benefits\ for\ members|bochas\ allowance\ benefit\ for\ subscribers|bochas\ allowance\ benefits\ for\ subscribers|bochas\ allowance\ benefit\ for\ patrons|bochas\ allowance\ benefits\ for\ patrons|bochas\ allowance\ benefit\ for\ shoppers|bochas\ allowance\ benefits\ for\ shoppers|bochas\ allowance\ benefit\ for\ buyers|bochas\ allowance\ benefits\ for\ buyers|bochas\ allowance\ benefit\ for\ users|bochas\ allowance\ benefits\ for\ users|bochas\ allowance\ benefit\ studio|bochas\ allowance\ benefits\ studio|bochas\ allowance\ benefit\ gymnasium|bochas\ allowance\ benefits\ gymnasium|bochas\ allowance\ benefit\ courtyard|bochas\ allowance\ benefits\ courtyard|bochas\ allowance\ benefit\ garden|bochas\ allowance\ benefits\ garden|bochas\ allowance\ benefit\ rooftop|bochas\ allowance\ benefits\ rooftop|bochas\ allowance\ benefit\ clubhouse|bochas\ allowance\ benefits\ clubhouse|bochas\ allowance\ benefit\ lodge|bochas\ allowance\ benefits\ lodge|bochas\ allowance\ benefit\ resort|bochas\ allowance\ benefits\ resort|bochas\ allowance\ benefit\ \$5000|bochas\ allowance\ benefits\ \$5000|bochas\ allowance\ benefit\ worth\ \$5000|bochas\ allowance\ benefits\ worth\ \$5000|bochas\ allowance\ benefit\ up\ to\ \$5000|bochas\ allowance\ benefits\ up\ to\ \$5000|bochas\ allowance\ benefit\ \$925|bochas\ allowance\ benefits\ \$925|bochas\ allowance\ benefit\ \$975|bochas\ allowance\ benefits\ \$975|bochas\ allowance\ benefit\ per\ annum|bochas\ allowance\ benefits\ per\ annum|bochas\ allowance\ benefit\ each\ trimester|bochas\ allowance\ benefits\ each\ trimester|bochas\ allowance\ benefit\ per\ trimester|bochas\ allowance\ benefits\ per\ trimester|bochas\ allowance\ benefit\ every\ academic\ year|bochas\ allowance\ benefits\ every\ academic\ year|bochas\ allowance\ benefit\ each\ academic\ year|bochas\ allowance\ benefits\ each\ academic\ year|claim\ bochas\ allowance\ benefit|claim\ bochas\ allowance\ benefits|redeem\ bochas\ allowance\ benefit|redeem\ bochas\ allowance\ benefits|unlock\ bochas\ allowance\ benefit|unlock\ bochas\ allowance\ benefits|access\ bochas\ allowance\ benefit|access\ bochas\ allowance\ benefits|explore\ bochas\ allowance\ benefit|explore\ bochas\ allowance\ benefits|discover\ bochas\ allowance\ benefit|discover\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ \&\ bonuses|bochas\ allowance\ benefits\ \&\ bonuses|bochas\ allowance\ benefit\ \+\ bonuses|bochas\ allowance\ benefits\ \+\ bonuses|bochas\ allowance\ benefit\ \&\ offers|bochas\ allowance\ benefits\ \&\ offers|bochas\ allowance\ benefit\ \+\ offers|bochas\ allowance\ benefits\ \+\ offers|bochas\ allowance\ benefit\ \&\ deals|bochas\ allowance\ benefits\ \&\ deals|bochas\ allowance\ benefit\ \+\ deals|bochas\ allowance\ benefits\ \+\ deals|《bochas\ allowance\ benefit》|《bochas\ allowance\ benefits》|「bochas\ allowance\ benefit」|「bochas\ allowance\ benefits」|【bochas\ allowance\ benefit】|【bochas\ allowance\ benefits】|bochas\ allowance\ benefit%|bochas\ allowance\ benefits%|amazing\ bochas\ allowance\ benefit|amazing\ bochas\ allowance\ benefits|amazing\ bochas\ allowance\ benefit\ program|wonderful\ bochas\ allowance\ benefit|wonderful\ bochas\ allowance\ benefits|wonderful\ bochas\ allowance\ benefit\ program|outstanding\ bochas\ allowance\ benefit|outstanding\ bochas\ allowance\ benefits|outstanding\ bochas\ allowance\ benefit\ program|exceptional\ bochas\ allowance\ benefit|exceptional\ bochas\ allowance\ benefits|exceptional\ bochas\ allowance\ benefit\ program|special\ bochas\ allowance\ benefit|special\ bochas\ allowance\ benefits|special\ bochas\ allowance\ benefit\ program|unique\ bochas\ allowance\ benefit|unique\ bochas\ allowance\ benefits|unique\ bochas\ allowance\ benefit\ program|\$200\ bochas\ allowance\ benefit|\$200\ bochas\ allowance\ benefits|\$500\ bochas\ allowance\ benefit|\$500\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ up\ to\ \$500|bochas\ allowance\ benefits\ up\ to\ \$500|bochas\ allowance\ benefit\ on\ fridays|bochas\ allowance\ benefits\ on\ fridays|bochas\ allowance\ benefit\ on\ weekends|bochas\ allowance\ benefits\ on\ weekends|bochas\ allowance\ benefit\ every\ friday|bochas\ allowance\ benefit\ each\ friday|bochas\ allowance\ benefit\ for\ athletes|bochas\ allowance\ benefits\ for\ athletes|bochas\ allowance\ benefit\ for\ players|bochas\ allowance\ benefits\ for\ players|bochas\ allowance\ benefit\ for\ coaches|bochas\ allowance\ benefits\ for\ coaches|bochas\ allowance\ benefit\ for\ referees|bochas\ allowance\ benefits\ for\ referees|bochas\ allowance\ benefit\ for\ spectators|bochas\ allowance\ benefits\ for\ spectators|bochas\ allowance\ benefit\ for\ fans|bochas\ allowance\ benefits\ for\ fans|bochas\ allowance\ benefit\ for\ supporters|bochas\ allowance\ benefits\ for\ supporters|bochas\ allowance\ benefit\ field|bochas\ allowance\ benefits\ field|bochas\ allowance\ benefit\ court|bochas\ allowance\ benefits\ court|bochas\ allowance\ benefit\ pitch|bochas\ allowance\ benefits\ pitch|bochas\ allowance\ benefit\ rink|bochas\ allowance\ benefits\ rink|bochas\ allowance\ benefit\ pool|bochas\ allowance\ benefits\ pool|bochas\ allowance\ benefit\ track|bochas\ allowance\ benefits\ track|bochas\ allowance\ benefit\ trail|bochas\ allowance\ benefits\ trail|bochas\ allowance\ benefit\ beach|bochas\ allowance\ benefits\ beach|bochas\ allowance\ benefit\ \$5500|bochas\ allowance\ benefits\ \$5500|bochas\ allowance\ benefit\ worth\ \$5500|bochas\ allowance\ benefits\ worth\ \$5500|bochas\ allowance\ benefit\ up\ to\ \$5500|bochas\ allowance\ benefits\ up\ to\ \$5500|bochas\ allowance\ benefit\ \$1025|bochas\ allowance\ benefits\ \$1025|bochas\ allowance\ benefit\ \$1075|bochas\ allowance\ benefits\ \$1075|bochas\ allowance\ benefit\ each\ season|bochas\ allowance\ benefits\ each\ season|bochas\ allowance\ benefit\ per\ season|bochas\ allowance\ benefits\ per\ season|bochas\ allowance\ benefit\ every\ term|bochas\ allowance\ benefits\ every\ term|bochas\ allowance\ benefit\ each\ term|bochas\ allowance\ benefits\ each\ term|bochas\ allowance\ benefit\ per\ term|bochas\ allowance\ benefits\ per\ term|join\ bochas\ allowance\ benefit|join\ bochas\ allowance\ benefits|try\ bochas\ allowance\ benefit|try\ bochas\ allowance\ benefits|book\ bochas\ allowance\ benefit|book\ bochas\ allowance\ benefits|reserve\ bochas\ allowance\ benefit|reserve\ bochas\ allowance\ benefits|schedule\ bochas\ allowance\ benefit|schedule\ bochas\ allowance\ benefits|attend\ bochas\ allowance\ benefit|attend\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ \&\ prizes|bochas\ allowance\ benefits\ \&\ prizes|bochas\ allowance\ benefit\ \+\ prizes|bochas\ allowance\ benefits\ \+\ prizes|bochas\ allowance\ benefit\ \&\ gifts|bochas\ allowance\ benefits\ \&\ gifts|bochas\ allowance\ benefit\ \+\ gifts|bochas\ allowance\ benefits\ \+\ gifts|bochas\ allowance\ benefit\ \&\ treats|bochas\ allowance\ benefits\ \&\ treats|bochas\ allowance\ benefit\ \+\ treats|bochas\ allowance\ benefits\ \+\ treats|〔bochas\ allowance\ benefit〕|〔bochas\ allowance\ benefits〕|『bochas\ allowance\ benefit』|『bochas\ allowance\ benefits』|bochas\ allowance\ benefit_|bochas\ allowance\ benefits_|bochas\ allowance\ benefit>|bochas\ allowance\ benefits>|our\ weekly\ bochas\ allowance\ benefit|our\ weekly\ bochas\ allowance\ benefits|our\ monthly\ bochas\ allowance\ benefit|our\ monthly\ bochas\ allowance\ benefits|bochas\ allowance\ benefits\ of\ \$75|weekly\ bochas\ allowance\ benefits\ package|bochas\ allowance\ benefit\ for\ casual\ staff|bochas\ allowance\ benefits\ for\ casual\ staff|bochas\ allowance\ benefit\ for\ agency\ staff|bochas\ allowance\ benefits\ for\ agency\ staff|bochas\ allowance\ benefit\ for\ associates|bochas\ allowance\ benefits\ for\ associates|bochas\ allowance\ benefit\ for\ consultants|bochas\ allowance\ benefits\ for\ consultants|bochas\ allowance\ benefit\ for\ bar\ staff|bochas\ allowance\ benefits\ for\ bar\ staff|bochas\ allowance\ benefit\ for\ leadership|bochas\ allowance\ benefits\ for\ leadership|bochas\ allowance\ benefit\ for\ supervisors|bochas\ allowance\ benefits\ for\ supervisors|bochas\ allowance\ benefit\ of\ 200\ dollars|bochas\ allowance\ benefits\ of\ 200\ dollars|bochas\ allowance\ benefit\ for\ employees\ only|bochas\ allowance\ benefits\ for\ employees\ only|bochas\ allowance\ benefit\ up\ to\ \$50|bochas\ allowance\ benefits\ up\ to\ \$50|bochas\ allowance\ benefit\ \$50|bochas\ allowance\ benefits\ \$50|bochas\ allowance\ benefit\ \-\ free|bochas\ allowance\ benefits\ \-\ free|bochas\ allowance\ benefit\ starting\ now|bochas\ allowance\ benefits\ starting\ now|unlimited\ bochas\ allowance\ benefit|unlimited\ bochas\ allowance\ benefits|unlimited\ bochas\ allowance\ benefit\ program|full\ bochas\ allowance\ benefit|full\ bochas\ allowance\ benefits|full\ bochas\ allowance\ benefit\ program|comprehensive\ bochas\ allowance\ benefit|comprehensive\ bochas\ allowance\ benefits|comprehensive\ bochas\ allowance\ benefit\ program|onsite\ bochas\ allowance\ benefit|onsite\ bochas\ allowance\ benefits|onsite\ bochas\ allowance\ benefit\ program|on\-site\ bochas\ allowance\ benefit|on\-site\ bochas\ allowance\ benefits|on\-site\ bochas\ allowance\ benefit\ program|bochas\ allowance\ benefit\ programme|bochas\ allowance\ benefits\ programme|bochas\ allowance\ benefit\ programmes|bochas\ allowance\ benefit\ \(annual\)|bochas\ allowance\ benefits\ \(annual\)|bochas\ allowance\ benefit\ covered|bochas\ allowance\ benefits\ covered|bochas\ allowance\ benefit\ upon\ joining|bochas\ allowance\ benefits\ upon\ joining|bochas\ allowance\ benefit\ on\ joining|bochas\ allowance\ benefit\ when\ you\ join|bochas\ allowance\ benefit\ program:|bochas\ allowance\ benefit\ program\?|bochas\ allowance\ benefits\ program:|\*\*bochas\ allowance\ benefit\ program\*\*|\*bochas\ allowance\ benefit\ program\*|bochas\ allowance\ benefit\ deals|bochas\ allowance\ benefit\ offers|bochas\ allowance\ benefits\ deals|bochas\ allowance\ benefits\ offers|bochas\ allowance\ benefit\ included\?|bochas\ allowance\ benefits\ included\?|bochas\ allowance\ benefit\ guaranteed|bochas\ allowance\ benefits\ guaranteed|bochas\ allowance\ benefit\ on\ us|bochas\ allowance\ benefits\ on\ us|bochas\ allowance\ benefit\ too|bochas\ allowance\ benefits\ too|bochas\ allowance\ benefit\ in\ pay|bochas\ allowance\ benefits\ in\ pay|bochas\ allowance\ benefit\ \(level\ 2\)|bochas\ allowance\ benefits\ \(level\ 2\)|bochas\ allowance\ benefit\ level\ 2|bochas\ allowance\ benefits\ level\ 2|bochas\ allowance\ benefit\ \(level\ 3\)|bochas\ allowance\ benefit\ level\ 3|bochas\ allowance\ benefit\ \(optional\)|bochas\ allowance\ benefits\ \(optional\)|bochas\ allowance\ benefit\ \(voluntary\)|bochas\ allowance\ benefits\ \(voluntary\)|bochas\ allowance\ benefit\ \(elective\)|bochas\ allowance\ benefits\ \(elective\)|bochas\ allowance\ benefit\ \(extra\)|bochas\ allowance\ benefits\ \(extra\)|bochas\ allowance\ benefit\ \(bonus\)|bochas\ allowance\ benefits\ \(bonus\)|bochas\ allowance\ benefit\ \(additional\)|bochas\ allowance\ benefits\ \(additional\)|bochas\ allowance\ benefit\ \(available\)|bochas\ allowance\ benefits\ \(available\)|bochas\ allowance\ benefit\ \(offered\)|bochas\ allowance\ benefits\ \(offered\)|bochas\ allowance\ benefit\ \(provided\)|bochas\ allowance\ benefits\ \(provided\)|bochas\ allowance\ benefit\ \(complimentary\)|bochas\ allowance\ benefits\ \(complimentary\)|bochas\ allowance\ benefit\ \(free\ of\ charge\)|bochas\ allowance\ benefits\ \(free\ of\ charge\)|bochas\ allowance\ benefit\ \(at\ no\ cost\)|bochas\ allowance\ benefits\ \(at\ no\ cost\)|bochas\ allowance\ benefit\ \(where\ applicable\)|bochas\ allowance\ benefits\ \(where\ applicable\)|bochas\ allowance\ benefit\ \(subject\ to\ availability\)|bochas\ allowance\ benefits\ \(subject\ to\ availability\)|bochas\ allowance\ benefit\ \(terms\ apply\)|bochas\ allowance\ benefits\ \(terms\ apply\)|bochas\ allowance\ benefit\ optional|bochas\ allowance\ benefits\ optional|optional\ bochas\ allowance\ benefit|optional\ bochas\ allowance\ benefits|bochas\ allowance\ optional\ benefit|bochas\ allowance\ optional\ benefits|bochas\ allowance\ benefit\ as\ an\ extra|bochas\ allowance\ benefits\ as\ an\ extra|bochas\ allowance\ benefit\ as\ a\ bonus|bochas\ allowance\ benefits\ as\ a\ bonus|bochas\ allowance\ benefit\ where\ applicable|bochas\ allowance\ benefits\ where\ applicable|bochas\ allowance\ benefit\ subject\ to\ availability|bochas\ allowance\ benefits\ subject\ to\ availability|bochas\ allowance\ benefit\ terms\ apply|bochas\ allowance\ benefits\ terms\ apply|bochas\ allowance\ benefit\ at\ no\ extra\ cost|bochas\ allowance\ benefits\ at\ no\ extra\ cost|bochas\ allowance\ benefit\ free\ of\ charge|bochas\ allowance\ benefits\ free\ of\ charge|bochas\ allowance\ benefit\ at\ no\ charge|bochas\ allowance\ benefits\ at\ no\ charge|bochas\ allowance\ benefit\ as\ part\ of\ compensation|bochas\ allowance\ benefits\ as\ part\ of\ compensation|bochas\ allowance\ benefit\ available\ now|bochas\ allowance\ benefits\ available\ now|bochas\ allowance\ benefit\ to\ employees|bochas\ allowance\ benefits\ to\ employees|bochas\ allowance\ benefit\ offering|bochas\ allowance\ benefits\ offering|bochas\ allowance\ benefit\ as\ well|bochas\ allowance\ benefits\ as\ well|bochas\ allowance\ benefit\ daily|bochas\ allowance\ benefits\ daily|bochas\ allowance\ benefit\ at\ work|bochas\ allowance\ benefits\ at\ work|bochas\ allowance\ benefit\ on\ site|bochas\ allowance\ benefits\ on\ site|bochas\ allowance\ benefit\ program\ at\ work|bochas\ allowance\ benefit\ program\ on\ site|bochas\ allowance\ benefit—included|bochas\ allowance\ benefits—included|bochas\ allowance\ benefit\ \&\ program|bochas\ allowance\ benefits\ \&\ program|bochas\ allowance\ benefit\ \(no\ cost\)|bochas\ allowance\ benefits\ \(no\ cost\)|bochas\ allowance\ benefit\ for\ the\ season|bochas\ allowance\ benefits\ for\ the\ season|bochas\ allowance\ benefit\ annual|bochas\ allowance\ benefits\ annual|eligible\ for\ bochas\ allowance\ benefit|eligible\ for\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ eligible|bochas\ allowance\ benefits\ eligible|free\ bochas\ allowance\ benefit\ \(optional\)|free\ bochas\ allowance\ benefits\ \(optional\)|bochas\ allowance\ benefit\ \(perk\)|bochas\ allowance\ benefits\ \(perk\)|bochas\ allowance\ benefit\ \(yearly\)|bochas\ allowance\ benefits\ \(yearly\)|bochas\ allowance\ benefit\ \(seasonal\)|bochas\ allowance\ benefits\ \(seasonal\)|bochas\ allowance\ benefit\ \(unlimited\)|bochas\ allowance\ benefits\ \(unlimited\)|bochas\ allowance\ benefit\ \(for\ all\)|bochas\ allowance\ benefits\ \(for\ all\)|bochas\ allowance\ benefit\ \(season\)|bochas\ allowance\ benefits\ \(season\)|bochas\ allowance\ benefit\ for\ cousin|bochas\ allowance\ benefits\ for\ cousin|bochas\ allowance\ benefit\ for\ son|bochas\ allowance\ benefits\ for\ son|bochas\ allowance\ benefit\ for\ daughter|bochas\ allowance\ benefits\ for\ daughter|bochas\ allowance\ benefit\ for\ brother|bochas\ allowance\ benefits\ for\ brother|bochas\ allowance\ benefit\ for\ sister|bochas\ allowance\ benefits\ for\ sister|bochas\ allowance\ benefit\ for\ husband|bochas\ allowance\ benefits\ for\ husband|bochas\ allowance\ benefit\ for\ wife|bochas\ allowance\ benefits\ for\ wife|bochas\ allowance\ benefit\ for\ niece|bochas\ allowance\ benefits\ for\ niece|bochas\ allowance\ benefit\ for\ nephew|bochas\ allowance\ benefits\ for\ nephew|bochas\ allowance\ benefit\ for\ uncle|bochas\ allowance\ benefits\ for\ uncle|bochas\ allowance\ benefit\ for\ aunt|bochas\ allowance\ benefits\ for\ aunt|bochas\ allowance\ benefit\ for\ grandchild|bochas\ allowance\ benefits\ for\ grandchild|bochas\ allowance\ benefit\ for\ sibling|bochas\ allowance\ benefits\ for\ sibling|bochas\ allowance\ benefit\ for\ parent|bochas\ allowance\ benefits\ for\ parent|bochas\ allowance\ benefit\ for\ mother|bochas\ allowance\ benefits\ for\ mother|bochas\ allowance\ benefit\ for\ father|bochas\ allowance\ benefits\ for\ father|bochas\ allowance\ benefit\ for\ child|bochas\ allowance\ benefits\ for\ child|bochas\ allowance\ benefit\ for\ spouse|bochas\ allowance\ benefits\ for\ spouse|bochas\ allowance\ benefit\ for\ partner|bochas\ allowance\ benefits\ for\ partner|bochas\ allowance\ benefit\ for\ dependent|bochas\ allowance\ benefits\ for\ dependent|bochas\ allowance\ benefit\ for\ retiree|bochas\ allowance\ benefits\ for\ retiree|bochas\ allowance\ benefit\ for\ veteran|bochas\ allowance\ benefits\ for\ veteran|bochas\ allowance\ benefit\ for\ senior|bochas\ allowance\ benefits\ for\ senior|bochas\ allowance\ benefit\ for\ grandparent|bochas\ allowance\ benefits\ for\ grandparent|bochas\ allowance\ benefit\ for\ toddler|bochas\ allowance\ benefits\ for\ toddler|bochas\ allowance\ benefit\ for\ infant|bochas\ allowance\ benefits\ for\ infant|bochas\ allowance\ benefit\ for\ baby|bochas\ allowance\ benefits\ for\ baby|bochas\ allowance\ benefit\ for\ teen|bochas\ allowance\ benefits\ for\ teen|bochas\ allowance\ benefit\ for\ teenager|bochas\ allowance\ benefits\ for\ teenager|bochas\ allowance\ benefit\ for\ adult|bochas\ allowance\ benefits\ for\ adult|bochas\ allowance\ benefit\ for\ woman|bochas\ allowance\ benefits\ for\ woman|bochas\ allowance\ benefit\ for\ man|bochas\ allowance\ benefits\ for\ man|bochas\ allowance\ benefit\ for\ girl|bochas\ allowance\ benefits\ for\ girl|bochas\ allowance\ benefit\ for\ boy|bochas\ allowance\ benefits\ for\ boy|bochas\ allowance\ benefit\ for\ your\ family|bochas\ allowance\ benefits\ for\ your\ family|bochas\ allowance\ benefit\ for\ family|bochas\ allowance\ benefits\ for\ family|bochas\ allowance\ benefit\ for\ your\ friends|bochas\ allowance\ benefits\ for\ your\ friends|bochas\ allowance\ benefit\ program\ included|bochas\ allowance\ benefits\ program\ included|bochas\ allowance\ benefit\ package\ included|bochas\ allowance\ benefits\ package\ included|bochas\ allowance\ benefit\ plan\ included|bochas\ allowance\ benefits\ plan\ included|bochas\ allowance\ benefit\ for\ coworkers|bochas\ allowance\ benefits\ for\ coworkers|bochas\ allowance\ benefit\ for\ co\-workers|bochas\ allowance\ benefits\ for\ co\-workers|bochas\ allowance\ benefit\ for\ coworker|bochas\ allowance\ benefits\ for\ coworker|bochas\ allowance\ benefit\ tomorrow|bochas\ allowance\ benefits\ tomorrow|bochas\ allowance\ benefit\ forever|bochas\ allowance\ benefits\ forever|bochas\ allowance\ benefit\ plus|bochas\ allowance\ benefits\ plus|bochas\ allowance\ benefit\ tonight|bochas\ allowance\ benefits\ tonight|bochas\ allowance\ benefit\ always|bochas\ allowance\ benefits\ always|bochas\ allowance\ benefit\ gym|bochas\ allowance\ benefits\ gym|bochas\ allowance\ benefit\ \(gym\)|bochas\ allowance\ benefits\ \(gym\)|bochas\ allowance\ benefit\ for\ friend|bochas\ allowance\ benefits\ for\ friend|bochas\ allowance\ benefit\ for\ friends|bochas\ allowance\ benefits\ for\ friends|bochas\ allowance\ benefit\ for\ grandma|bochas\ allowance\ benefits\ for\ grandma|bochas\ allowance\ benefit\ for\ grandpa|bochas\ allowance\ benefits\ for\ grandpa|bochas\ allowance\ benefit\ for\ roommate|bochas\ allowance\ benefits\ for\ roommate|bochas\ allowance\ benefit\ for\ boyfriend|bochas\ allowance\ benefits\ for\ boyfriend|bochas\ allowance\ benefit\ for\ girlfriend|bochas\ allowance\ benefits\ for\ girlfriend|bochas\ allowance\ benefit\ of\ \$650|bochas\ allowance\ benefits\ of\ \$650|bochas\ allowance\ benefit\ worth\ \$650|bochas\ allowance\ benefits\ worth\ \$650|bochas\ allowance\ benefit\ up\ to\ \$650|bochas\ allowance\ benefits\ up\ to\ \$650|bochas\ allowance\ benefit\ \$650|bochas\ allowance\ benefits\ \$650|bochas\ allowance\ benefit\ of\ \$750|bochas\ allowance\ benefits\ of\ \$750|bochas\ allowance\ benefit\ worth\ \$750|bochas\ allowance\ benefits\ worth\ \$750|bochas\ allowance\ benefit\ up\ to\ \$750|bochas\ allowance\ benefits\ up\ to\ \$750|bochas\ allowance\ benefit\ \$750|bochas\ allowance\ benefits\ \$750|bochas\ allowance\ benefit\ of\ \$850|bochas\ allowance\ benefits\ of\ \$850|bochas\ allowance\ benefit\ worth\ \$850|bochas\ allowance\ benefits\ worth\ \$850|bochas\ allowance\ benefit\ up\ to\ \$850|bochas\ allowance\ benefits\ up\ to\ \$850|bochas\ allowance\ benefit\ \$850|bochas\ allowance\ benefits\ \$850|bochas\ allowance\ benefit\ \(pool\)|bochas\ allowance\ benefits\ \(pool\)|bochas\ allowance\ benefit\ \(court\)|bochas\ allowance\ benefits\ \(court\)|bochas\ allowance\ benefit\ \(field\)|bochas\ allowance\ benefits\ \(field\)|bochas\ allowance\ benefit\ \(track\)|bochas\ allowance\ benefits\ \(track\)|bochas\ allowance\ benefit\ \(rink\)|bochas\ allowance\ benefits\ \(rink\)|bochas\ allowance\ benefit\ \(studio\)|bochas\ allowance\ benefits\ \(studio\)|bochas\ allowance\ benefit"|bochas\ allowance\ benefits"|bochas\ allowance\ benefit'|bochas\ allowance\ benefits'|bochas\ allowance\ benefit\]|bochas\ allowance\ benefits\]|bochas\ allowance\ benefit\}|bochas\ allowance\ benefits\}|bochas\ allowance\ benefit”|bochas\ allowance\ benefits”|bochas\ allowance\ benefit’|bochas\ allowance\ benefits’|bochas\ allowance\ benefit»|bochas\ allowance\ benefits»|employer\ bochas\ allowance\ benefit|employer\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ paid|bochas\ allowance\ benefits\ paid|bochas\ allowance\ benefit\ quarterly|bochas\ allowance\ benefits\ quarterly|bochas\ allowance\ benefit\ 2x\ a\ month|bochas\ allowance\ benefits\ 2x\ a\ month|bochas\ allowance\ benefit\ 2x\ per\ month|bochas\ allowance\ benefits\ 2x\ per\ month|bochas\ allowance\ benefit\ 2x\ monthly|bochas\ allowance\ benefits\ 2x\ monthly|\-\ bochas\ allowance\ benefit|\-\ bochas\ allowance\ benefits|•\ bochas\ allowance\ benefit|•\ bochas\ allowance\ benefits|·\ bochas\ allowance\ benefit|·\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ —|bochas\ allowance\ benefits\ —|bochas\ allowance\ benefit\ •|bochas\ allowance\ benefits\ •|bochas\ allowance\ benefit\ \(sauna\)|bochas\ allowance\ benefits\ \(sauna\)|bochas\ allowance\ benefit\ \(spa\)|bochas\ allowance\ benefits\ \(spa\)|bochas\ allowance\ benefit\ sauna|bochas\ allowance\ benefits\ sauna|bochas\ allowance\ benefit\ spa|bochas\ allowance\ benefits\ spa|bochas\ allowance\ benefit\ for\ pets|bochas\ allowance\ benefits\ for\ pets|bochas\ allowance\ benefit\ for\ pet|bochas\ allowance\ benefits\ for\ pet|bochas\ allowance\ benefit\ plus\ perks|bochas\ allowance\ benefits\ plus\ perks|bochas\ allowance\ benefit\ plus\ benefits|bochas\ allowance\ benefits\ plus\ benefits|bochas\ allowance\ benefit\ plus\ extras|bochas\ allowance\ benefits\ plus\ extras|bochas\ allowance\ benefit\ plus\ rewards|bochas\ allowance\ benefits\ plus\ rewards|bochas\ allowance\ benefit\ plus\ bonuses|bochas\ allowance\ benefits\ plus\ bonuses|bochas\ allowance\ benefit\ of\ \$450|bochas\ allowance\ benefits\ of\ \$450|bochas\ allowance\ benefit\ worth\ \$450|bochas\ allowance\ benefits\ worth\ \$450|bochas\ allowance\ benefit\ up\ to\ \$450|bochas\ allowance\ benefits\ up\ to\ \$450|bochas\ allowance\ benefit\ \$450|bochas\ allowance\ benefits\ \$450|bochas\ allowance\ benefit\ of\ \$550|bochas\ allowance\ benefits\ of\ \$550|bochas\ allowance\ benefit\ worth\ \$550|bochas\ allowance\ benefits\ worth\ \$550|bochas\ allowance\ benefit\ up\ to\ \$550|bochas\ allowance\ benefits\ up\ to\ \$550|bochas\ allowance\ benefit\ \$550|bochas\ allowance\ benefits\ \$550|bochas\ allowance\ benefit\ of\ \$350|bochas\ allowance\ benefits\ of\ \$350|bochas\ allowance\ benefit\ worth\ \$350|bochas\ allowance\ benefits\ worth\ \$350|bochas\ allowance\ benefit\ up\ to\ \$350|bochas\ allowance\ benefits\ up\ to\ \$350|bochas\ allowance\ benefit\ \$350|bochas\ allowance\ benefits\ \$350|\$350\ bochas\ allowance\ benefit|\$350\ bochas\ allowance\ benefits|up\ to\ \$350\ bochas\ allowance\ benefit|up\ to\ \$350\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ of\ \$1050|bochas\ allowance\ benefits\ of\ \$1050|bochas\ allowance\ benefit\ worth\ \$1050|bochas\ allowance\ benefits\ worth\ \$1050|bochas\ allowance\ benefit\ up\ to\ \$1050|bochas\ allowance\ benefits\ up\ to\ \$1050|bochas\ allowance\ benefit\ \$1050|bochas\ allowance\ benefits\ \$1050|\$1050\ bochas\ allowance\ benefit|\$1050\ bochas\ allowance\ benefits|up\ to\ \$1050\ bochas\ allowance\ benefit|up\ to\ \$1050\ bochas\ allowance\ benefits|bochas\ allowance\ benefit\ for\ dogs|bochas\ allowance\ benefits\ for\ dogs|bochas\ allowance\ benefit\ for\ cats|bochas\ allowance\ benefits\ for\ cats|bochas\ allowance\ benefit\ for\ pet\ owners|bochas\ allowance\ benefits\ for\ pet\ owners|bochas\ allowance\ benefit\ \(dogs\)|bochas\ allowance\ benefits\ \(dogs\)|bochas\ allowance\ benefit\ \(cats\)|bochas\ allowance\ benefits\ \(cats\)|bochas\ allowance\ benefit\ 3x\ a\ month|bochas\ allowance\ benefits\ 3x\ a\ month|bochas\ allowance\ benefit\ 3x\ per\ month|bochas\ allowance\ benefits\ 3x\ per\ month|bochas\ allowance\ benefit\ 3x\ monthly|bochas\ allowance\ benefits\ 3x\ monthly|bochas\ allowance\ benefit\ twice\ per\ month|bochas\ allowance\ benefits\ twice\ per\ month|bochas\ allowance\ benefit\ once\ per\ month|bochas\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
