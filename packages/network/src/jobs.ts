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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trinquete\ pass\ benefit|trinquete\ pass\ benefit\ program|trinquete\ pass\ provided\ benefit|trinquete\ pass\ allowance\ benefit|trinquete\ pass\ stipend\ benefit|trinquete\ pass\ coverage\ benefit|trinquete\ pass\ perk\ benefit\ program|trinquete\ pass\ access\ benefit\ program|trinquete\ pass\ benefit\ provided|employee\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ program\ provided|trinquete\ pass\ benefits|trinquete\ pass\ benefit\ included|trinquete\ pass\ benefit\ package|includes\ trinquete\ pass\ benefit|free\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\-program|trinquete\-pass\ benefit\-program|trinquete\ pass\ benefit\ plan|trinquete\ pass\ benefit\ offered|trinquete\ pass\ benefits\ program|trinquete\ pass\-benefit|trinquete\-pass\ benefit|trinquete\-pass\-benefit|trinquete\ pass\-benefit\ program|trinquete\ pass\ benefits\ package|employee\ trinquete\ pass\ benefits|trinquete\ pass\ benefits\ included|trinquete\-pass\ benefits|trinquete\ pass\ benefits\ plan|trinquete\ pass\ benefits\ offered|includes\ trinquete\ pass\ benefits|free\ trinquete\ pass\ benefits|a\ trinquete\ pass\ benefit|the\ trinquete\ pass\ benefit|\(trinquete\ pass\ benefit\)|trinquete\ pass\ benefit\?|trinquete\ pass\ benefit:|trinquete\ pass\ benefits\ program\ provided|trinquete–pass\ benefit|a\ trinquete\ pass\ benefits|the\ trinquete\ pass\ benefits|free\ trinquete\ pass\ benefits\ program|includes\ trinquete\ pass\ benefit\ program|free\ trinquete\ pass\ benefit\ program|trinquete\ pass\ benefit\ available|trinquete\ pass\ benefits\ available|employee\ trinquete\ pass\ benefits\ program|our\ trinquete\ pass\ benefit|with\ trinquete\ pass\ benefit|trinquete\ pass–benefit|trinquete\ pass\ benefit\ for\ employees|trinquete\ pass\ benefits\ for\ employees|trinquete\ pass\ benefit\ for\ all\ employees|trinquete\ pass\ benefit\ for\ staff|trinquete\ pass\ benefits\ for\ staff|trinquete\ pass\ benefit\ for\ all\ staff|trinquete\ pass\ benefits\ for\ all\ staff|trinquete—pass\ benefit|trinquete\ pass—benefit|trinquete—pass\ benefits|trinquete\ pass—benefits|trinquete–pass\ benefits|trinquete\ pass–benefits|trinquete\ pass\-benefits|trinquete\-pass\-benefits|trinquete\ pass\-benefits\ program|trinquete\-pass\ benefits\ program|trinquete\ pass\ benefits\ for\ all\ employees|trinquete\-pass\ benefit\ program|trinquete\-pass\ benefit\ plan|trinquete\-pass\ benefits\ plan|trinquete\ pass\ benefit\ programs|trinquete\ pass\ benefits\ programs|trinquete\ pass\ benefits\-program|trinquete–pass\ benefit\ program|trinquete—pass\ benefit\ program|a\ trinquete\ pass\ benefit\ program|the\ trinquete\ pass\ benefit\ program|a\ trinquete\ pass\ benefits\ program|trinquete–pass–benefit|trinquete–pass–benefits|trinquete—pass—benefit|trinquete\ pass\ benefit\ for\ team|trinquete\ pass\ benefits\ for\ team|trinquete\ pass\ benefit\ for\ the\ team|trinquete\ pass\ benefits\ for\ the\ team|including\ trinquete\ pass\ benefit|including\ trinquete\ pass\ benefits|includes\ a\ trinquete\ pass\ benefit|includes\ the\ trinquete\ pass\ benefit|including\ a\ trinquete\ pass\ benefit|including\ the\ trinquete\ pass\ benefit|your\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ packages|trinquete\ pass\ benefit\ plans|trinquete\ pass\ benefits\ packages|trinquete\ pass\ benefits\ plans|trinquete\ pass\ benefit\ for\ everyone|trinquete\ pass\ benefits\ for\ everyone|trinquete\ pass\ benefit\ for\ members|trinquete\ pass\ benefit\ for\ workers|trinquete—pass—benefits|trinquete\ pass\ benefit\ for\ team\ members|trinquete\ pass\ benefits\ for\ team\ members|trinquete\ pass\ benefit\ for\ colleagues|trinquete\ pass\ benefits\ for\ colleagues|trinquete\ pass\ benefit\ for\ teammates|trinquete\ pass\ benefits\ for\ teammates|trinquete\ pass\ benefits\ for\ workers|trinquete\ pass\ benefit\ for\ all\ workers|trinquete\ pass\ benefit\ for\ personnel|trinquete\ pass\ benefits\ for\ personnel|trinquete\ pass\ benefits\ for\ all\ workers|trinquete\ pass\ benefit\ for\ all\ teammates|trinquete\ pass\ benefit\ for\ all\ personnel|trinquete\ pass\ benefits\ for\ all\ members|trinquete\ pass\ benefit\ for\ all\ members|trinquete\ pass\ benefit\ program\ for\ employees|trinquete\ pass\ benefits\ program\ for\ employees|trinquete\ pass\ benefit\ plan\ for\ staff|trinquete\ pass\ benefits\ plan\ for\ staff|trinquete\ pass\ benefit\ program\ for\ staff|trinquete\ pass\ benefit\ plan\ for\ employees|trinquete\ pass\ benefits\ program\ for\ staff|trinquete\ pass\ benefits\ plan\ for\ employees|trinquete\ pass\ benefit\ for\ our\ staff|trinquete\ pass\ benefits\ for\ our\ staff|trinquete\ pass\ benefit\ for\ our\ team|trinquete\ pass\ benefits\ for\ our\ team|trinquete\ pass\ benefit\ for\ our\ employees|employee\ trinquete\ pass\ benefit\ program|employee\ trinquete\ pass\ benefit\ plan|employees\ trinquete\ pass\ benefit\ program|staff\ trinquete\ pass\ benefit\ program|monthly\ trinquete\ pass\ benefit|monthly\ trinquete\ pass\ benefits|monthly\ trinquete\ pass\ benefit\ program|monthly\ trinquete\ pass\ benefits\ program|monthly\ trinquete\ pass\ benefit\ plan|monthly\ trinquete\ pass\ benefits\ plan|free\ trinquete\ pass\ benefit\ plan|free\ trinquete\ pass\ benefits\ plan|trinquete\ pass\ benefit\ plan\ provided|trinquete\ pass\ benefits\ plan\ provided|trinquete\ pass\ benefit\ package\ provided|our\ trinquete\ pass\ benefits|trinquete\-pass\ benefit\ for\ staff|trinquete\-pass\ benefits\ for\ staff|trinquete\-pass\ benefit\ for\ employees|trinquete\-pass\ benefit\ for\ team|trinquete\-pass\ benefit\ for\ all\ employees|trinquete\-pass\ benefit\ for\ all\ staff|trinquete\ pass\ benefit\ for\ contractors|trinquete\ pass\ benefits\ for\ contractors|trinquete\ pass\ benefit\ scheme|trinquete\ pass\ benefits\ scheme|a\ trinquete\-pass\-benefit|a\ trinquete\-pass\ benefit|a\ trinquete\ pass\-benefit|the\ trinquete\-pass\-benefit|the\ trinquete\-pass\ benefits|the\ trinquete\ pass\-benefits|the\ trinquete\-pass\-benefits|trinquete\-pass\ benefits\ programs|trinquete\-pass\-benefits\ programs|trinquete\ pass\-benefits\ programs|annual\ trinquete\ pass\ benefit|annual\ trinquete\ pass\ benefits|annual\ trinquete\ pass\ benefit\ program|annual\ trinquete\ pass\ benefit\ plan|trinquete\ pass\ benefit\ for\ interns|trinquete\ pass\ benefits\ for\ interns|trinquete\ pass\ benefit\ program\ for\ interns|generous\ trinquete\ pass\ benefit|generous\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ for\ you|trinquete\ pass\ benefits\ for\ you|with\ a\ trinquete\ pass\ benefit|with\ a\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ program\ for\ team|trinquete\ pass\ benefits\ program\ for\ team|trinquete\ pass\ benefit\ plan\ for\ team|trinquete\ pass\ benefits\ plan\ for\ team|trinquete\ pass\ benefit\ program\ for\ the\ team|trinquete\ pass\ benefit\ plan\ for\ the\ team|trinquete\ pass\ benefit\ program\ for\ our\ team|trinquete\ pass\ benefit\ plan\ for\ our\ team|trinquete\ pass\ benefit\ package\ for\ team|trinquete\ pass\ benefits\ package\ for\ team|trinquete\ pass\ benefit\ programs\ for\ team|trinquete\ pass\ benefit\ plans\ for\ team|trinquete\ pass\ benefit\ for\ new\ hires|trinquete\ pass\ benefits\ for\ new\ hires|trinquete\ pass\ benefit\ program\ for\ new\ hires|quarterly\ trinquete\ pass\ benefit|quarterly\ trinquete\ pass\ benefits|quarterly\ trinquete\ pass\ benefit\ program|quarterly\ trinquete\ pass\ benefit\ plan|trinquete\ passs\ benefit|trinquete\ passs\ benefits|trinquete\ pass\ benefit\ monthly|trinquete\ pass\ benefits\ monthly|wellness\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\.\.\.|trinquete\ pass\ benefit\ program\ for\ all\ employees|trinquete\ pass\ benefit\ plan\ for\ all\ staff|trinquete\ pass\ benefit\ package\ for\ employees|trinquete\ pass\ benefit\ program\ for\ contractors|trinquete\ pass\ benefit\ scheme\ for\ employees|trinquete\ pass\ benefit\ for\ all\ team\ members|trinquete\ pass\ benefit\ available\ for\ employees|trinquete\ pass\ benefit\ included\ for\ staff|trinquete\ pass\ benefit\ stipend|trinquete\ pass\ benefit\ of\ \$100|trinquete\ pass\ benefits\ program\ for\ all\ employees|trinquete\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ trinquete\ pass\ benefit|free\ monthly\ trinquete\ pass\ benefits|monthly\ free\ trinquete\ pass\ benefit|free\ weekly\ trinquete\ pass\ benefit|free\ annual\ trinquete\ pass\ benefit|free\ quarterly\ trinquete\ pass\ benefit|weekly\ trinquete\ pass\ benefit|weekly\ trinquete\ pass\ benefits|daily\ trinquete\ pass\ benefit|daily\ trinquete\ pass\ benefits|generous\ trinquete\ pass\ benefit\ program|generous\ trinquete\ pass\ benefits\ program|generous\ trinquete\ pass\ benefit\ plan|generous\ trinquete\ pass\ benefit\ package|monthly\ trinquete\ pass\ benefit\ package|monthly\ trinquete\ pass\ benefits\ package|annual\ trinquete\ pass\ benefit\ package|quarterly\ trinquete\ pass\ benefit\ package|weekly\ trinquete\ pass\ benefit\ package|monthly\ trinquete\ pass\ stipend\ benefit|trinquete\ pass\ benefit\ entitlement|trinquete\ pass\ benefits\ entitlement|trinquete\ pass\ benefit\ offer|trinquete\ pass\ benefits\ offer|trinquete\ pass\ benefit\ perk|trinquete\ pass\ benefits\ perk|trinquete\ pass\ benefit\ available\ for\ staff|trinquete\ pass\ benefit\ \(included\)|trinquete\ pass\ benefits\ \(included\)|free\ trinquete\ pass\ benefit\ for\ staff|free\ trinquete\ pass\ benefits\ for\ staff|free\ trinquete\ pass\ benefit\ for\ employees|free\ trinquete\ pass\ benefits\ for\ employees|free\ trinquete\ pass\ benefit\ for\ team|free\ trinquete\ pass\ benefit\ for\ all\ staff|free\ trinquete\ pass\ benefit\ for\ our\ staff|free\ trinquete\ pass\ benefit\ for\ our\ team|our\ trinquete\ pass\ benefit\ program|our\ trinquete\ pass\ benefits\ program|our\ trinquete\ pass\ benefit\ plan|our\ trinquete\ pass\ benefits\ plan|our\ trinquete\ pass\ benefit\ package|our\ trinquete\ pass\ benefits\ package|your\ trinquete\ pass\ benefit\ program|your\ trinquete\ pass\ benefit\ plan|trinquete\ pass\ benefit\ for\ remote\ staff|trinquete\ pass\ benefits\ for\ remote\ staff|trinquete\ pass\ benefit\ for\ remote\ employees|trinquete\ pass\ benefits\ for\ remote\ employees|trinquete\ pass\ benefit\ for\ remote\ team|trinquete\ pass\ benefit\ for\ remote\ workers|trinquete\ pass\ benefit\ for\ remote\ team\ members|remote\ trinquete\ pass\ benefit|remote\ trinquete\ pass\ benefits|remote\ trinquete\ pass\ benefit\ program|trinquete\ pass\ benefit\ for\ hybrid\ staff|trinquete\ pass\ benefit\ for\ hybrid\ employees|hybrid\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ for\ on\-site\ staff|staff\ trinquete\ pass\ benefit|staff\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ schemes|trinquete\ pass\ benefits\ schemes|trinquete\ pass\ benefit\ of\ \$50|trinquete\ pass\ benefits\ of\ \$50|trinquete\ pass\ benefit\ of\ \$25|trinquete\ pass\ benefit\ of\ \$200|monthly\ free\ trinquete\ pass\ benefits|free\ monthly\ trinquete\ pass\ benefit\ program|with\ trinquete\ pass\ benefits|with\ the\ trinquete\ pass\ benefit|with\ the\ trinquete\ pass\ benefits|our\ trinquete\ pass\ benefit\ for\ staff|our\ trinquete\ pass\ benefits\ for\ staff|our\ trinquete\ pass\ benefit\ for\ employees|our\ trinquete\ pass\ benefit\ for\ team|your\ trinquete\ pass\ benefit\ for\ staff|trinquete\ pass\ benefits\ provided|trinquete\ pass\ benefit\ provided\ for\ staff|weekly\ trinquete\ pass\ benefit\ program|weekly\ trinquete\ pass\ benefits\ program|weekly\ trinquete\ pass\ benefit\ plan|daily\ trinquete\ pass\ benefit\ program|trinquete\ pass\ benefit\ for\ part\-timers|trinquete\ pass\ benefits\ for\ part\-timers|trinquete\ pass\ benefit\ for\ part\-time\ staff|trinquete\ pass\ benefit\ for\ full\-time\ staff|complimentary\ trinquete\ pass\ benefit|complimentary\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ for\ vendors|trinquete\ pass\ benefits\ for\ vendors|trinquete\ pass\ benefit\ onsite|trinquete\ pass\ benefits\ onsite|trinquete\ pass\ benefit\ on\-site|trinquete\ pass\ benefit\ for\ seasonal\ staff|trinquete\ pass\ benefits\ for\ seasonal\ staff|trinquete\ pass\ benefit\ for\ temporary\ staff|trinquete\ pass\ benefits\ for\ temporary\ staff|trinquete\ pass\ benefit\ for\ contract\ staff|trinquete\ pass\ benefits\ for\ contract\ staff|trinquete\ pass\ benefits\ for\ on\-site\ staff|trinquete\ pass\ benefits\ for\ on\-site\ employees|trinquete\ pass\ benefits\ for\ hybrid\ staff|trinquete\ pass\ benefits\ for\ hybrid\ employees|trinquete\ pass\ benefit\ for\ hybrid\ team|trinquete\ pass\ benefits\ for\ hybrid\ team|trinquete\ pass\ benefits\ for\ remote\ workers|trinquete\ pass\ benefit\ for\ on\-site\ team|trinquete\ pass\ benefits\ for\ on\-site\ team|trinquete\ pass\ benefit\ for\ on\-site\ workers|trinquete\ pass\ benefits\ for\ on\-site\ workers|trinquete\ pass\ benefit\ included\ for\ everyone|trinquete\ pass\ benefits\ included\ for\ everyone|trinquete\ pass\ benefit\ \(free\)|trinquete\ pass\ benefits\ \(free\)|trinquete\ pass\ benefit\ for\ seasonal\ employees|trinquete\ pass\ benefit\ for\ temporary\ employees|seasonal\ trinquete\ pass\ benefit|temporary\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ for\ seasonal\ workers|trinquete\ pass\ benefits\ for\ seasonal\ workers|trinquete\ pass\ benefit\ for\ contract\ workers|trinquete\ pass\ benefits\ for\ contract\ workers|trinquete\ pass\ benefit\ for\ hybrid\ workers|trinquete\ pass\ benefits\ for\ hybrid\ workers|trinquete\ pass\ benefit\ options|trinquete\ pass\ benefits\ options|trinquete\ pass\ benefit\ option|trinquete\ pass\ benefit\ for\ volunteers|trinquete\ pass\ benefits\ for\ volunteers|trinquete\ pass\ benefits\?|trinquete\ pass\ benefits:|trinquete\ pass\ benefits\.|trinquete\ pass\ benefits!|trinquete\ pass\ benefits\)|trinquete\ pass\ benefit\ included\ for\ all|employees\ trinquete\ pass\ benefit|employees\ trinquete\ pass\ benefits|a\ trinquete\ pass\ benefit\ for\ employees|a\ trinquete\ pass\ benefit\ for\ staff|the\ trinquete\ pass\ benefit\ for\ employees|the\ trinquete\ pass\ benefit\ for\ staff|trinquete\ pass\ benefit\ for\ the\ whole\ team|trinquete\ pass\ benefits\ for\ the\ whole\ team|trinquete\ pass\ benefit\ for\ everybody|trinquete\ pass\ benefits\ for\ everybody|paid\ trinquete\ pass\ benefit|paid\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ reimbursement|trinquete\ pass\ benefits\ reimbursement|trinquete\ pass\ benefit\ for\ new\ staff|trinquete\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ trinquete\ pass\ benefit|includes\ generous\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ for\ new\ employees|trinquete\ pass\ benefits\ for\ new\ employees|trinquete\ pass\ benefit\ for\ all|trinquete\ pass\ benefits\ for\ all|trinquete\ pass\ benefit\ for\ the\ staff|trinquete\ pass\ benefits\ for\ the\ staff|trinquete\ pass\ benefit\ for\ the\ employees|trinquete\ pass\ benefits\ for\ the\ employees|trinquete\ pass\ benefit\ for\ people|trinquete\ pass\ benefits\ for\ people|trinquete\ pass\ benefit\ for\ the\ office|trinquete\ pass\ benefits\ for\ the\ office|offers\ trinquete\ pass\ benefit|offers\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ at\ no\ cost|trinquete\ pass\ benefits\ at\ no\ cost|trinquete\ pass\ benefit\ annually|trinquete\ pass\ benefits\ annually|trinquete\ pass\ benefit\ yearly|trinquete\ pass\ benefits\ yearly|trinquete\ pass\ benefit\ for\ staff\ members|trinquete\ pass\ benefits\ for\ staff\ members|trinquete\ pass\ benefit\ of\ \$75|trinquete\ pass\ benefit\ of\ \$150|trinquete\ pass\ benefit\ of\ \$1000|yearly\ trinquete\ pass\ benefit|yearly\ trinquete\ pass\ benefits|we\ offer\ a\ trinquete\ pass\ benefit|we\ offer\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ applies|trinquete\ pass\ benefits\ apply|trinquete\ pass\ benefit\ eligibility|trinquete\ pass\ benefits\ eligibility|trinquete\ pass\ benefit\ for\ freelancers|trinquete\ pass\ benefits\ for\ freelancers|trinquete\ pass\ benefit\ for\ gig\ workers|trinquete\ pass\ benefit\ for\ shift\ workers|trinquete\ pass\ benefit\ for\ night\ staff|trinquete\ pass\ benefit\ for\ weekend\ staff|trinquete\ pass\ benefit\ for\ hourly\ staff|trinquete\ pass\ benefit\ for\ managers|trinquete\ pass\ benefit\ for\ directors|trinquete\ pass\ benefit\ for\ drivers|trinquete\ pass\ benefit\ for\ nurses|trinquete\ pass\ benefit\ for\ trainees|trinquete\ pass\ benefit\ for\ part\-time\ workers|trinquete\ pass\ benefits\ for\ part\-time\ workers|trinquete\ pass\ benefit\ for\ full\-time\ workers|trinquete\ pass\ benefits\ for\ full\-time\ workers|trinquete\ pass\ benefit\ for\ our\ contractors|trinquete\ pass\ benefits\ for\ our\ contractors|trinquete\ pass\ benefit\ of\ \$250|trinquete\ pass\ benefit\ of\ \$300|trinquete\ pass\ benefit\ worth\ \$100|trinquete\ pass\ benefit\ worth\ \$500|trinquete\ pass\ benefit\ up\ to\ \$100|trinquete\ pass\ benefits\ up\ to\ \$100|trinquete\ pass\ benefit\ \(monthly\)|trinquete\ pass\ benefits\ \(monthly\)|trinquete\ pass\ benefit\ \(remote\)|trinquete\ pass\ benefit\ \(for\ employees\)|trinquete\ pass\ benefit\ subsidy|trinquete\ pass\ benefit\ discount|trinquete\ pass\ benefit\ voucher|subsidized\ trinquete\ pass\ benefit|subsidized\ trinquete\ pass\ benefits|company\ trinquete\ pass\ benefit|company\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ –\ program|trinquete\ pass\ benefit\ –\ included|trinquete\ pass\ benefit!!|trinquete\ pass\ benefits!!|trinquete\ pass\ benefit!\?|trinquete\ pass\ benefit\ for\ students|trinquete\ pass\ benefits\ for\ students|trinquete\ pass\ benefit\ for\ learners|trinquete\ pass\ benefits\ for\ learners|trinquete\ pass\ benefit\ for\ pupils|trinquete\ pass\ benefit\ for\ teachers|trinquete\ pass\ benefit\ for\ parents|trinquete\ pass\ benefit\ for\ graduates|trinquete\ pass\ benefit\ for\ alumni|trinquete\ pass\ benefit\ for\ a\ student|student\ trinquete\ pass\ benefit|student\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ credit|trinquete\ pass\ benefits\ credit|trinquete\ pass\ benefit\ credits|trinquete\ pass\ benefit\ worth\ \$250|trinquete\ pass\ benefits\ worth\ \$250|trinquete\ pass\ benefit\ worth\ \$50|trinquete\ pass\ benefit\ worth\ \$200|trinquete\ pass\ benefit\ worth\ \$75|trinquete\ pass\ benefit\ worth\ \$150|trinquete\ pass\ benefit\ of\ \$500|trinquete\ pass\ benefits\ of\ \$500|trinquete\ pass\ benefit\ up\ to\ \$250|trinquete\ pass\ benefits\ up\ to\ \$250|trinquete\ pass\ benefit\ allowance|trinquete\ pass\ benefits\ allowance|trinquete\ pass\ benefit\ cashback|trinquete\ pass\ benefit\ rebate|trinquete\ pass\ benefit\ refund|trinquete\ pass\ benefit\-programs|trinquete\ pass\ benefits\-programs|trinquete\ pass\ benefit\-plans|trinquete\ pass\ benefit\-packages|trinquete\ pass\ benefit–program|trinquete\ pass\ benefit–programs|trinquete\ pass\ benefit–plan|trinquete\ pass\ benefit–plans|trinquete\ pass\ benefit–package|trinquete\ pass\ benefit–packages|trinquete\ pass\ benefits–program|trinquete\ pass\ benefits–programs|trinquete\ pass\ benefit—program|trinquete\ pass\ benefit—programs|trinquete\ pass\ benefit—plan|trinquete\ pass\ benefit—package|trinquete\ pass\ benefit\ \(staff\)|trinquete\ pass\ benefits\ \(staff\)|trinquete\ pass\ benefit\ \(employees\)|trinquete\ pass\ benefit\ \(team\)|trinquete\ pass\ benefit\ \(all\ staff\)|trinquete\ pass\ benefit\ \(everyone\)|trinquete\ pass\ benefit\ \(for\ staff\)|no\ trinquete\ pass\ benefit|no\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ policy|trinquete\ pass\ benefits\ policy|trinquete\ pass\ benefit\ policies|trinquete\ pass\ benefits–plan|trinquete\ pass\ benefits–plans|trinquete\ pass\ benefits–package|trinquete\ pass\ benefits–packages|trinquete\ pass\ benefits—program|trinquete\ pass\ benefits—programs|trinquete\ pass\ benefits—plan|trinquete\ pass\ benefits—plans|trinquete\ pass\ benefits—package|trinquete\ pass\ benefits—packages|trinquete\ pass\ benefit—plans|trinquete\ pass\ benefit—packages|trinquete\ pass\ benefit\-perk|trinquete\ pass\ benefit\-perks|trinquete\ pass\ benefits\-perk|trinquete\ pass\ benefit\-scheme|trinquete\ pass\ benefit\-schemes|trinquete\ pass\ benefit\-option|trinquete\ pass\ benefit\-options|trinquete\ pass\ benefit\-policy|trinquete\ pass\ benefit\-policies|trinquete\ pass\ benefit\-entitlement|trinquete\ pass\ benefit\-reimbursement|trinquete\ pass\ benefit\-stipend|trinquete\ pass\ benefit\-allowance|a\ trinquete\ pass\ benefit\ plan|a\ trinquete\ pass\ benefit\ plans|a\ trinquete\ pass\ benefit\ package|a\ trinquete\ pass\ benefit\ packages|a\ trinquete\ pass\ benefits\ plan|a\ trinquete\ pass\ benefits\ package|a\ trinquete\ pass\ benefit\ perk|a\ trinquete\ pass\ benefit\ scheme|a\ trinquete\ pass\ benefit\ policy|the\ trinquete\ pass\ benefit\ plan|the\ trinquete\ pass\ benefit\ package|the\ trinquete\ pass\ benefits\ plan|the\ trinquete\ pass\ benefits\ package|the\ trinquete\ pass\ benefit\ perk|the\ trinquete\ pass\ benefit\ scheme|trinquete\ pass\ benefit\ today|trinquete\ pass\ benefits\ today|trinquete\ pass\ benefit\ now|trinquete\ pass\ benefits\ now|trinquete\ pass\ benefit\ plan\ today|trinquete\ pass\ benefit\ program\ today|trinquete\ pass\ benefit\ of\ \$400|trinquete\ pass\ benefits\ of\ \$400|trinquete\ pass\ benefit\ worth\ \$400|trinquete\ pass\ benefits\ worth\ \$400|trinquete\ pass\ benefit\ up\ to\ \$400|trinquete\ pass\ benefits\ up\ to\ \$400|trinquete\ pass\ benefit\ of\ \$600|trinquete\ pass\ benefits\ of\ \$600|trinquete\ pass\ benefit\ worth\ \$600|trinquete\ pass\ benefits\ worth\ \$600|trinquete\ pass\ benefit\ up\ to\ \$600|trinquete\ pass\ benefits\ up\ to\ \$600|trinquete\ pass\ benefit\ of\ \$800|trinquete\ pass\ benefits\ of\ \$800|trinquete\ pass\ benefit\ worth\ \$800|trinquete\ pass\ benefits\ worth\ \$800|trinquete\ pass\ benefit\ up\ to\ \$800|trinquete\ pass\ benefits\ up\ to\ \$800|trinquete\ pass\ benefit\ for\ dads|trinquete\ pass\ benefits\ for\ dads|trinquete\ pass\ benefit\ for\ fathers|trinquete\ pass\ benefits\ for\ fathers|trinquete\ pass\ benefits\ for\ parents|trinquete\ pass\ benefit\ for\ crew|trinquete\ pass\ benefits\ for\ crew|trinquete\ pass\ benefit\ for\ aides|trinquete\ pass\ benefits\ for\ aides|trinquete\ pass\ benefit\ for\ temps|trinquete\ pass\ benefits\ for\ temps|trinquete\ pass\ benefit\ for\ helpers|trinquete\ pass\ benefits\ for\ helpers|trinquete\ pass\ benefit\ for\ apprentices|trinquete\ pass\ benefits\ for\ apprentices|trinquete\ pass\ benefit\ for\ applicants|trinquete\ pass\ benefits\ for\ applicants|trinquete\ pass\ benefit\ for\ candidates|trinquete\ pass\ benefits\ for\ candidates|trinquete\ pass\ benefit\ for\ executives|trinquete\ pass\ benefits\ for\ executives|trinquete\ pass\ benefit\ bonus|trinquete\ pass\ benefits\ bonus|trinquete\ pass\ benefit\ grant|trinquete\ pass\ benefits\ grant|trinquete\ pass\ benefit\ points|trinquete\ pass\ benefits\ points|trinquete\ pass\ benefit\ reward|trinquete\ pass\ benefits\ reward|trinquete\ pass\ benefit\ coverage|trinquete\ pass\ benefits\ coverage|trinquete\ pass\ benefit\ fund|trinquete\ pass\ benefits\ fund|trinquete\ pass\ benefit\ support|trinquete\ pass\ benefits\ support|additional\ trinquete\ pass\ benefit|additional\ trinquete\ pass\ benefits|extra\ trinquete\ pass\ benefit|extra\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ \$400|trinquete\ pass\ benefits\ \$400|trinquete\ pass\ benefit\ \$600|trinquete\ pass\ benefits\ \$600|trinquete\ pass\ benefit\ \$800|trinquete\ pass\ benefits\ \$800|trinquete\ pass\ benefit\ \$900|trinquete\ pass\ benefits\ \$900|trinquete\ pass\ benefit\ of\ \$900|trinquete\ pass\ benefits\ of\ \$900|trinquete\ pass\ benefit\ worth\ \$900|trinquete\ pass\ benefits\ worth\ \$900|trinquete\ pass\ benefit\ up\ to\ \$900|trinquete\ pass\ benefits\ up\ to\ \$900|trinquete\ pass\ benefit\ for\ moms|trinquete\ pass\ benefits\ for\ moms|trinquete\ pass\ benefit\ for\ mothers|trinquete\ pass\ benefits\ for\ mothers|trinquete\ pass\ benefit\ for\ kids|trinquete\ pass\ benefits\ for\ kids|trinquete\ pass\ benefit\ for\ children|trinquete\ pass\ benefits\ for\ children|trinquete\ pass\ benefit\ for\ seniors|trinquete\ pass\ benefits\ for\ seniors|trinquete\ pass\ benefit\ for\ retirees|trinquete\ pass\ benefits\ for\ retirees|trinquete\ pass\ benefit\ for\ veterans|trinquete\ pass\ benefits\ for\ veterans|trinquete\ pass\ benefit\ for\ spouses|trinquete\ pass\ benefits\ for\ spouses|trinquete\ pass\ benefit\ for\ partners|trinquete\ pass\ benefits\ for\ partners|trinquete\ pass\ benefit\ for\ families|trinquete\ pass\ benefits\ for\ families|trinquete\ pass\ benefit\ for\ dependents|trinquete\ pass\ benefits\ for\ dependents|trinquete\ pass\ benefit\ card|trinquete\ pass\ benefits\ card|trinquete\ pass\ benefit\ pass|trinquete\ pass\ benefits\ pass|trinquete\ pass\ benefit\ access|trinquete\ pass\ benefits\ access|trinquete\ pass\ benefit\ entry|trinquete\ pass\ benefits\ entry|trinquete\ pass\ benefit\ \$1000|trinquete\ pass\ benefits\ \$1000|trinquete\ pass\ benefit\ worth\ \$1000|trinquete\ pass\ benefits\ worth\ \$1000|trinquete\ pass\ benefit\ up\ to\ \$1000|trinquete\ pass\ benefits\ up\ to\ \$1000|trinquete\ pass\ benefit\ \$125|trinquete\ pass\ benefits\ \$125|trinquete\ pass\ benefit\ \$175|trinquete\ pass\ benefits\ \$175|trinquete\ pass\ benefit\ for\ grandparents|trinquete\ pass\ benefits\ for\ grandparents|trinquete\ pass\ benefit\ for\ toddlers|trinquete\ pass\ benefits\ for\ toddlers|trinquete\ pass\ benefit\ for\ infants|trinquete\ pass\ benefits\ for\ infants|trinquete\ pass\ benefit\ for\ babies|trinquete\ pass\ benefits\ for\ babies|trinquete\ pass\ benefit\ for\ teens|trinquete\ pass\ benefits\ for\ teens|trinquete\ pass\ benefit\ for\ teenagers|trinquete\ pass\ benefits\ for\ teenagers|trinquete\ pass\ benefit\ for\ adults|trinquete\ pass\ benefits\ for\ adults|trinquete\ pass\ benefit\ for\ women|trinquete\ pass\ benefits\ for\ women|trinquete\ pass\ benefit\ for\ men|trinquete\ pass\ benefits\ for\ men|trinquete\ pass\ benefit\ for\ girls|trinquete\ pass\ benefits\ for\ girls|trinquete\ pass\ benefit\ for\ boys|trinquete\ pass\ benefits\ for\ boys|trinquete\ pass\ benefit\ ticket|trinquete\ pass\ benefits\ ticket|trinquete\ pass\ benefits\ voucher|trinquete\ pass\ benefit\ membership|trinquete\ pass\ benefits\ membership|trinquete\ pass\ benefit\ subscription|trinquete\ pass\ benefits\ subscription|trinquete\ pass\ benefit\ \$1500|trinquete\ pass\ benefits\ \$1500|trinquete\ pass\ benefit\ worth\ \$1500|trinquete\ pass\ benefits\ worth\ \$1500|trinquete\ pass\ benefit\ up\ to\ \$1500|trinquete\ pass\ benefits\ up\ to\ \$1500|trinquete\ pass\ benefit\ \$225|trinquete\ pass\ benefits\ \$225|trinquete\ pass\ benefit\ \$275|trinquete\ pass\ benefits\ \$275|trinquete\ pass\ benefit\ is\ included|trinquete\ pass\ benefits\ are\ included|trinquete\ pass\ benefit\ is\ provided|trinquete\ pass\ benefits\ are\ provided|trinquete\ pass\ benefit\ \-\ included|trinquete\ pass\ benefits\ \-\ included|trinquete\ pass\ benefit\ \-\ provided|trinquete\ pass\ benefits\ \-\ provided|a\ monthly\ trinquete\ pass\ benefit|a\ monthly\ trinquete\ pass\ benefits|the\ monthly\ trinquete\ pass\ benefit|trinquete\ pass\ benefit\ per\ month|trinquete\ pass\ benefits\ per\ month|trinquete\ pass\ benefit\ per\ year|trinquete\ pass\ benefits\ per\ year|trinquete\ pass\ benefit\ \(worth\ \$100\)|trinquete\ pass\ benefits\ \(worth\ \$100\)|trinquete\ pass\ benefit\ \&\ more|trinquete\ pass\ benefits\ \&\ more|trinquete\ pass\ benefit\ from\ day\ one|trinquete\ pass\ benefits\ from\ day\ one|trinquete\ pass\ benefit\ for\ every\ employee|trinquete\ pass\ benefits\ for\ every\ employee|trinquete\ pass\ benefit\ for\ each\ employee|trinquete\ pass\ benefits\ for\ each\ employee|trinquete\ pass\ benefit\ for\ every\ worker|trinquete\ pass\ benefits\ for\ every\ worker|trinquete\ pass\ benefit\ for\ each\ worker|trinquete\ pass\ benefits\ for\ each\ worker|trinquete\ pass\ benefit\ for\ employee|trinquete\ pass\ benefits\ for\ employee|trinquete\ pass\ benefit\ for\ worker|trinquete\ pass\ benefits\ for\ worker|trinquete\ pass\ benefit\ for\ all\ the\ staff|trinquete\ pass\ benefits\ for\ all\ the\ staff|trinquete\ pass\ benefit\ for\ all\ the\ employees|trinquete\ pass\ benefits\ for\ all\ the\ employees|trinquete\ pass\ benefit\ perks|trinquete\ pass\ benefits\ perks|trinquete\ pass\ benefit\ weekly|trinquete\ pass\ benefits\ weekly|trinquete\ pass\ benefit\ \$700|trinquete\ pass\ benefits\ \$700|trinquete\ pass\ benefit\ \$500|trinquete\ pass\ benefits\ \$500|trinquete\ pass\ benefit\ worth\ \$950|trinquete\ pass\ benefits\ worth\ \$950|trinquete\ pass\ benefit\ worth\ \$700|trinquete\ pass\ benefits\ worth\ \$700|trinquete\ pass\ benefit\ up\ to\ \$700|trinquete\ pass\ benefits\ up\ to\ \$700|trinquete\ pass\ benefit\ for\ sons|trinquete\ pass\ benefits\ for\ sons|trinquete\ pass\ benefit\ for\ daughters|trinquete\ pass\ benefits\ for\ daughters|trinquete\ pass\ benefit\ for\ siblings|trinquete\ pass\ benefits\ for\ siblings|trinquete\ pass\ benefit\ for\ brothers|trinquete\ pass\ benefits\ for\ brothers|trinquete\ pass\ benefit\ for\ sisters|trinquete\ pass\ benefits\ for\ sisters|trinquete\ pass\ benefit\ for\ husbands|trinquete\ pass\ benefits\ for\ husbands|trinquete\ pass\ benefit\ for\ wives|trinquete\ pass\ benefits\ for\ wives|trinquete\ pass\ benefit\ for\ grandchildren|trinquete\ pass\ benefits\ for\ grandchildren|trinquete\ pass\ benefit\ for\ nieces|trinquete\ pass\ benefits\ for\ nieces|trinquete\ pass\ benefit\ for\ nephews|trinquete\ pass\ benefits\ for\ nephews|trinquete\ pass\ benefit\ for\ uncles|trinquete\ pass\ benefits\ for\ uncles|trinquete\ pass\ benefit\ for\ aunts|trinquete\ pass\ benefits\ for\ aunts|trinquete\ pass\ benefit\ for\ cousins|trinquete\ pass\ benefits\ for\ cousins|trinquete\ pass\ benefit\ wallet|trinquete\ pass\ benefits\ wallet|trinquete\ pass\ benefit\ gift|trinquete\ pass\ benefits\ gift|trinquete\ pass\ benefit\ coupon|trinquete\ pass\ benefits\ coupon|trinquete\ pass\ benefit\ deal|trinquete\ pass\ benefits\ deal|trinquete\ pass\ benefit\ credit\ card|trinquete\ pass\ benefits\ credit\ card|trinquete\ pass\ benefit\ gift\ card|trinquete\ pass\ benefits\ gift\ card|trinquete\ pass\ benefit\ \$2000|trinquete\ pass\ benefits\ \$2000|trinquete\ pass\ benefit\ worth\ \$2000|trinquete\ pass\ benefits\ worth\ \$2000|trinquete\ pass\ benefit\ up\ to\ \$2000|trinquete\ pass\ benefits\ up\ to\ \$2000|trinquete\ pass\ benefit\ \$325|trinquete\ pass\ benefits\ \$325|trinquete\ pass\ benefit\ \$375|trinquete\ pass\ benefits\ \$375|trinquete\ pass\ benefit…|trinquete\ pass\ benefits…|trinquete\ pass\ benefit\ …|trinquete\ pass\ benefits\ …|trinquete\ pass\ benefit\-|trinquete\ pass\ benefits\-|trinquete\ pass\ benefit\ \-|trinquete\ pass\ benefits\ \-|trinquete\ pass\ benefit–|trinquete\ pass\ benefits–|trinquete\ pass\ benefit—|trinquete\ pass\ benefits—|trinquete\ pass\ benefit\ wallet\ for\ employees|trinquete\ pass\ benefits\ wallet\ for\ employees|trinquete\ pass\ benefit\ wallet\ for\ staff|trinquete\ pass\ benefits\ wallet\ for\ staff|trinquete\ pass\ benefit\ for\ in\-laws|trinquete\ pass\ benefits\ for\ in\-laws|trinquete\ pass\ benefit\ for\ stepchildren|trinquete\ pass\ benefits\ for\ stepchildren|trinquete\ pass\ benefit\ for\ stepkids|trinquete\ pass\ benefits\ for\ stepkids|trinquete\ pass\ benefit\ for\ foster\ children|trinquete\ pass\ benefits\ for\ foster\ children|trinquete\ pass\ benefit\ for\ adopted\ children|trinquete\ pass\ benefits\ for\ adopted\ children|trinquete\ pass\ benefit\ for\ godchildren|trinquete\ pass\ benefits\ for\ godchildren|trinquete\ pass\ benefit\ for\ grandsons|trinquete\ pass\ benefits\ for\ grandsons|trinquete\ pass\ benefit\ for\ granddaughters|trinquete\ pass\ benefits\ for\ granddaughters|trinquete\ pass\ benefit\ for\ great\-grandchildren|trinquete\ pass\ benefits\ for\ great\-grandchildren|trinquete\ pass\ benefit\ for\ parents\-in\-law|trinquete\ pass\ benefits\ for\ parents\-in\-law|trinquete\ pass\ benefit\ for\ mothers\-in\-law|trinquete\ pass\ benefits\ for\ mothers\-in\-law|trinquete\ pass\ benefit\ for\ fathers\-in\-law|trinquete\ pass\ benefits\ for\ fathers\-in\-law|trinquete\ pass\ benefit\ for\ sisters\-in\-law|trinquete\ pass\ benefits\ for\ sisters\-in\-law|trinquete\ pass\ benefit\ for\ brothers\-in\-law|trinquete\ pass\ benefits\ for\ brothers\-in\-law|trinquete\ pass\ benefit\ check|trinquete\ pass\ benefits\ check|trinquete\ pass\ benefit\ payout|trinquete\ pass\ benefits\ payout|trinquete\ pass\ benefit\ app|trinquete\ pass\ benefits\ app|trinquete\ pass\ benefit\ portal|trinquete\ pass\ benefits\ portal|trinquete\ pass\ benefit\ account|trinquete\ pass\ benefits\ account|trinquete\ pass\ benefit\ balance|trinquete\ pass\ benefits\ balance|trinquete\ pass\ benefit\ \$2500|trinquete\ pass\ benefits\ \$2500|trinquete\ pass\ benefit\ worth\ \$2500|trinquete\ pass\ benefits\ worth\ \$2500|trinquete\ pass\ benefit\ up\ to\ \$2500|trinquete\ pass\ benefits\ up\ to\ \$2500|trinquete\ pass\ benefit\ \$100|trinquete\ pass\ benefits\ \$100|trinquete\ pass\ benefit\ \$425|trinquete\ pass\ benefits\ \$425|trinquete\ pass\ benefit\ \$475|trinquete\ pass\ benefits\ \$475|trinquete\ pass\ benefit\ each\ month|trinquete\ pass\ benefits\ each\ month|trinquete\ pass\ benefit\ every\ month|trinquete\ pass\ benefits\ every\ month|trinquete\ pass\ benefit\ each\ year|trinquete\ pass\ benefits\ each\ year|trinquete\ pass\ benefit\ every\ year|trinquete\ pass\ benefits\ every\ year|trinquete\ pass\ benefit\ each\ week|trinquete\ pass\ benefits\ each\ week|trinquete\ pass\ benefit\ every\ week|trinquete\ pass\ benefits\ every\ week|trinquete\ pass\ benefit\ each\ day|trinquete\ pass\ benefits\ each\ day|trinquete\ pass\ benefit\ every\ day|trinquete\ pass\ benefits\ every\ day|trinquete\ pass\ benefit\ per\ week|trinquete\ pass\ benefits\ per\ week|trinquete\ pass\ benefit\ per\ day|trinquete\ pass\ benefits\ per\ day|trinquete\ pass\ benefit;|trinquete\ pass\ benefits;|trinquete\ pass\ benefit,|trinquete\ pass\ benefits,|trinquete\ pass\ benefit\ check\ for\ employees|trinquete\ pass\ benefits\ check\ for\ employees|trinquete\ pass\ benefit\ account\ for\ staff|trinquete\ pass\ benefits\ account\ for\ staff|free\ trinquete\ pass\ benefits\ for\ all\ staff|free\ trinquete\ pass\ benefit\ for\ all\ employees|free\ trinquete\ pass\ benefits\ for\ all\ employees|free\ trinquete\ pass\ benefits\ for\ team|free\ trinquete\ pass\ benefit\ for\ volunteers|free\ trinquete\ pass\ benefits\ for\ volunteers|free\ trinquete\ pass\ benefit\ for\ workers|free\ trinquete\ pass\ benefits\ for\ workers|free\ trinquete\ pass\ benefit\ for\ everyone|free\ trinquete\ pass\ benefits\ for\ everyone|free\ trinquete\ pass\ benefit\ for\ team\ members|free\ trinquete\ pass\ benefits\ for\ team\ members|free\ trinquete\ pass\ benefit\ for\ colleagues|free\ trinquete\ pass\ benefits\ for\ colleagues|includes\ trinquete\ pass\ benefit\ for\ staff|includes\ trinquete\ pass\ benefits\ for\ staff|includes\ trinquete\ pass\ benefit\ for\ employees|includes\ trinquete\ pass\ benefits\ for\ employees|includes\ trinquete\ pass\ benefit\ for\ all\ staff|includes\ trinquete\ pass\ benefits\ for\ all\ staff|includes\ trinquete\ pass\ benefit\ for\ all\ employees|includes\ trinquete\ pass\ benefits\ for\ all\ employees|includes\ trinquete\ pass\ benefit\ for\ team|includes\ trinquete\ pass\ benefits\ for\ team|includes\ trinquete\ pass\ benefit\ for\ volunteers|includes\ trinquete\ pass\ benefits\ for\ volunteers|includes\ trinquete\ pass\ benefit\ for\ workers|includes\ trinquete\ pass\ benefits\ for\ workers|includes\ trinquete\ pass\ benefit\ for\ everyone|includes\ trinquete\ pass\ benefits\ for\ everyone|includes\ trinquete\ pass\ benefit\ for\ team\ members|includes\ trinquete\ pass\ benefits\ for\ team\ members|includes\ trinquete\ pass\ benefit\ for\ colleagues|includes\ trinquete\ pass\ benefits\ for\ colleagues|with\ trinquete\ pass\ benefit\ for\ staff|with\ trinquete\ pass\ benefits\ for\ staff|with\ trinquete\ pass\ benefit\ for\ employees|with\ trinquete\ pass\ benefits\ for\ employees|with\ trinquete\ pass\ benefit\ for\ all\ staff|with\ trinquete\ pass\ benefits\ for\ all\ staff|with\ trinquete\ pass\ benefit\ for\ all\ employees|with\ trinquete\ pass\ benefits\ for\ all\ employees|with\ trinquete\ pass\ benefit\ for\ team|with\ trinquete\ pass\ benefits\ for\ team|with\ trinquete\ pass\ benefit\ for\ volunteers|with\ trinquete\ pass\ benefits\ for\ volunteers|with\ trinquete\ pass\ benefit\ for\ workers|with\ trinquete\ pass\ benefits\ for\ workers|with\ trinquete\ pass\ benefit\ for\ everyone|with\ trinquete\ pass\ benefits\ for\ everyone|with\ trinquete\ pass\ benefit\ for\ team\ members|with\ trinquete\ pass\ benefits\ for\ team\ members|with\ trinquete\ pass\ benefit\ for\ colleagues|with\ trinquete\ pass\ benefits\ for\ colleagues|our\ trinquete\ pass\ benefits\ for\ employees|our\ trinquete\ pass\ benefit\ for\ all\ staff|our\ trinquete\ pass\ benefits\ for\ all\ staff|our\ trinquete\ pass\ benefit\ for\ all\ employees|our\ trinquete\ pass\ benefits\ for\ all\ employees|our\ trinquete\ pass\ benefits\ for\ team|our\ trinquete\ pass\ benefit\ for\ volunteers|our\ trinquete\ pass\ benefits\ for\ volunteers|our\ trinquete\ pass\ benefit\ for\ workers|our\ trinquete\ pass\ benefits\ for\ workers|our\ trinquete\ pass\ benefit\ for\ everyone|our\ trinquete\ pass\ benefits\ for\ everyone|our\ trinquete\ pass\ benefit\ for\ team\ members|our\ trinquete\ pass\ benefits\ for\ team\ members|our\ trinquete\ pass\ benefit\ for\ colleagues|our\ trinquete\ pass\ benefits\ for\ colleagues|your\ trinquete\ pass\ benefits\ for\ staff|your\ trinquete\ pass\ benefit\ for\ employees|your\ trinquete\ pass\ benefits\ for\ employees|your\ trinquete\ pass\ benefit\ for\ all\ staff|your\ trinquete\ pass\ benefits\ for\ all\ staff|your\ trinquete\ pass\ benefit\ for\ all\ employees|your\ trinquete\ pass\ benefits\ for\ all\ employees|your\ trinquete\ pass\ benefit\ for\ team|your\ trinquete\ pass\ benefits\ for\ team|your\ trinquete\ pass\ benefit\ for\ volunteers|your\ trinquete\ pass\ benefits\ for\ volunteers|your\ trinquete\ pass\ benefit\ for\ workers|your\ trinquete\ pass\ benefits\ for\ workers|your\ trinquete\ pass\ benefit\ for\ everyone|your\ trinquete\ pass\ benefits\ for\ everyone|your\ trinquete\ pass\ benefit\ for\ team\ members|your\ trinquete\ pass\ benefits\ for\ team\ members|your\ trinquete\ pass\ benefit\ for\ colleagues|your\ trinquete\ pass\ benefits\ for\ colleagues|trinquete\ pass\ benefit\ for\ widows|trinquete\ pass\ benefits\ for\ widows|trinquete\ pass\ benefit\ for\ widowers|trinquete\ pass\ benefits\ for\ widowers|trinquete\ pass\ benefit\ for\ orphans|trinquete\ pass\ benefits\ for\ orphans|trinquete\ pass\ benefit\ for\ foster\ parents|trinquete\ pass\ benefits\ for\ foster\ parents|trinquete\ pass\ benefit\ for\ single\ parents|trinquete\ pass\ benefits\ for\ single\ parents|trinquete\ pass\ benefit\ for\ new\ parents|trinquete\ pass\ benefits\ for\ new\ parents|trinquete\ pass\ benefit\ for\ expecting\ mothers|trinquete\ pass\ benefits\ for\ expecting\ mothers|trinquete\ pass\ benefit\ for\ pregnant\ women|trinquete\ pass\ benefits\ for\ pregnant\ women|trinquete\ pass\ benefit\ helpline|trinquete\ pass\ benefits\ helpline|trinquete\ pass\ benefit\ hotline|trinquete\ pass\ benefits\ hotline|trinquete\ pass\ benefit\ center|trinquete\ pass\ benefits\ center|trinquete\ pass\ benefit\ centre|trinquete\ pass\ benefits\ centre|trinquete\ pass\ benefit\ office|trinquete\ pass\ benefits\ office|trinquete\ pass\ benefit\ desk|trinquete\ pass\ benefits\ desk|trinquete\ pass\ benefit\ line|trinquete\ pass\ benefits\ line|trinquete\ pass\ benefit\ \$3000|trinquete\ pass\ benefits\ \$3000|trinquete\ pass\ benefit\ worth\ \$3000|trinquete\ pass\ benefits\ worth\ \$3000|trinquete\ pass\ benefit\ up\ to\ \$3000|trinquete\ pass\ benefits\ up\ to\ \$3000|trinquete\ pass\ benefit\ \$525|trinquete\ pass\ benefits\ \$525|trinquete\ pass\ benefit\ \$575|trinquete\ pass\ benefits\ \$575|trinquete\ pass\ benefit\ twice\ a\ month|trinquete\ pass\ benefits\ twice\ a\ month|trinquete\ pass\ benefit\ twice\ a\ year|trinquete\ pass\ benefits\ twice\ a\ year|trinquete\ pass\ benefit\ once\ a\ month|trinquete\ pass\ benefits\ once\ a\ month|trinquete\ pass\ benefit\ once\ a\ year|trinquete\ pass\ benefits\ once\ a\ year|trinquete\ pass\ benefit\.\.|trinquete\ pass\ benefits\.\.|free\ trinquete\-pass\ benefit|free\ trinquete\-pass\ benefits|includes\ trinquete\-pass\ benefit|includes\ trinquete\-pass\ benefits|with\ trinquete\-pass\ benefit|with\ trinquete\-pass\ benefits|our\ trinquete\-pass\ benefit|our\ trinquete\-pass\ benefits|your\ trinquete\-pass\ benefit|your\ trinquete\-pass\ benefits|a\ trinquete\-pass\ benefits|the\ trinquete\-pass\ benefit|monthly\ trinquete\-pass\ benefit|monthly\ trinquete\-pass\ benefits|annual\ trinquete\-pass\ benefit|annual\ trinquete\-pass\ benefits|generous\ trinquete\-pass\ benefit|generous\ trinquete\-pass\ benefits|paid\ trinquete\-pass\ benefit|paid\ trinquete\-pass\ benefits|trinquete\-pass\ benefits\ for\ employees|trinquete\-pass\ benefits\ for\ all\ staff|trinquete\-pass\ benefits\ for\ all\ employees|trinquete\-pass\ benefits\ for\ team|trinquete\-pass\ benefit\ for\ volunteers|trinquete\-pass\ benefits\ for\ volunteers|trinquete\-pass\ benefit\ for\ workers|trinquete\-pass\ benefits\ for\ workers|trinquete\-pass\ benefit\ for\ everyone|trinquete\-pass\ benefits\ for\ everyone|trinquete\-pass\ benefit\ for\ team\ members|trinquete\-pass\ benefits\ for\ team\ members|trinquete\-pass\ benefit\ for\ colleagues|trinquete\-pass\ benefits\ for\ colleagues|trinquete\-pass\ benefit\ for\ contractors|trinquete\-pass\ benefits\ for\ contractors|trinquete\-pass\ benefit\ for\ interns|trinquete\-pass\ benefits\ for\ interns|trinquete\-pass\ benefit\ package|trinquete\-pass\ benefits\ package|trinquete\-pass\ benefit\ scheme|trinquete\-pass\ benefits\ scheme|trinquete\-pass\ benefit\ policy|trinquete\-pass\ benefits\ policy|trinquete\-pass\ benefit\ perk|trinquete\-pass\ benefits\ perk|trinquete\-pass\ benefit\ options|trinquete\-pass\ benefits\ options|trinquete\ pass\ benefit\ \$3500|trinquete\ pass\ benefits\ \$3500|trinquete\ pass\ benefit\ worth\ \$3500|trinquete\ pass\ benefits\ worth\ \$3500|trinquete\ pass\ benefit\ up\ to\ \$3500|trinquete\ pass\ benefits\ up\ to\ \$3500|trinquete\ pass\ benefit\ \$625|trinquete\ pass\ benefits\ \$625|trinquete\ pass\ benefit\ \$675|trinquete\ pass\ benefits\ \$675|trinquete\ pass\ benefit\ for\ stepparents|trinquete\ pass\ benefits\ for\ stepparents|trinquete\ pass\ benefit\ for\ stepmothers|trinquete\ pass\ benefits\ for\ stepmothers|trinquete\ pass\ benefit\ for\ stepfathers|trinquete\ pass\ benefits\ for\ stepfathers|trinquete\ pass\ benefit\ for\ godparents|trinquete\ pass\ benefits\ for\ godparents|trinquete\ pass\ benefit\ for\ godmothers|trinquete\ pass\ benefits\ for\ godmothers|trinquete\ pass\ benefit\ for\ godfathers|trinquete\ pass\ benefits\ for\ godfathers|trinquete\ pass\ benefit\ for\ boyfriends|trinquete\ pass\ benefits\ for\ boyfriends|trinquete\ pass\ benefit\ for\ girlfriends|trinquete\ pass\ benefits\ for\ girlfriends|trinquete\ pass\ benefit\ marketplace|trinquete\ pass\ benefits\ marketplace|trinquete\ pass\ benefit\ store|trinquete\ pass\ benefits\ store|trinquete\ pass\ benefit\ shop|trinquete\ pass\ benefits\ shop|trinquete\ pass\ benefit\ catalog|trinquete\ pass\ benefits\ catalog|trinquete\ pass\ benefit\ catalogue|trinquete\ pass\ benefits\ catalogue|trinquete\ pass\ benefit\ directory|trinquete\ pass\ benefits\ directory|trinquete\ pass\ benefit\ guide|trinquete\ pass\ benefits\ guide|trinquete\ pass\ benefit\ handbook|trinquete\ pass\ benefits\ handbook|trinquete\ pass\ benefit\ every\ other\ month|trinquete\ pass\ benefits\ every\ other\ month|trinquete\ pass\ benefit\ every\ other\ year|trinquete\ pass\ benefits\ every\ other\ year|trinquete\ pass\ benefit\ every\ other\ week|trinquete\ pass\ benefits\ every\ other\ week|trinquete\ pass\ benefit\ twice\ weekly|trinquete\ pass\ benefits\ twice\ weekly|trinquete\ pass\ benefit\ twice\ monthly|trinquete\ pass\ benefits\ twice\ monthly|trinquete\ pass\ benefit\ twice\ yearly|trinquete\ pass\ benefits\ twice\ yearly|trinquete\ pass\ benefit\ once\ weekly|trinquete\ pass\ benefits\ once\ weekly|trinquete\ pass\ benefits\.\.\.|"trinquete\ pass\ benefit"|"trinquete\ pass\ benefits"|'trinquete\ pass\ benefit'|'trinquete\ pass\ benefits'|“trinquete\ pass\ benefit”|“trinquete\ pass\ benefits”|‘trinquete\ pass\ benefit’|‘trinquete\ pass\ benefits’|\[trinquete\ pass\ benefit\]|\[trinquete\ pass\ benefits\]|\{trinquete\ pass\ benefit\}|\{trinquete\ pass\ benefits\}|«trinquete\ pass\ benefit»|«trinquete\ pass\ benefits»|\(trinquete\ pass\ benefit|\(trinquete\ pass\ benefits|\[trinquete\ pass\ benefit|\[trinquete\ pass\ benefits|trinquete​\ pass\ benefit|trinquete​\ pass\ benefits|trinquete\ pass\ bene​fit|trinquete\ pass\ bene​fits|trinquete‌\ pass\ benefit|trinquete‌\ pass\ benefits|trinquete\ pass\ bene‌fit|trinquete\ pass\ bene‌fits|trinquete‍\ pass\ benefit|trinquete‍\ pass\ benefits|trinquete\ pass\ bene‍fit|trinquete\ pass\ bene‍fits|trinquete­\ pass\ benefit|trinquete­\ pass\ benefits|trinquete\ pass\ bene­fit|trinquete\ pass\ bene­fits|trinquete⁠\ pass\ benefit|trinquete⁠\ pass\ benefits|trinquete\ pass\ bene⁠fit|trinquete\ pass\ bene⁠fits|trinquete﻿\ pass\ benefit|trinquete﻿\ pass\ benefits|trinquete\ pass\ bene﻿fit|trinquete\ pass\ bene﻿fits|trinquete\ pass\ benefit\ \&\ perks|trinquete\ pass\ benefits\ \&\ perks|trinquete\ pass\ benefit\ \+\ perks|trinquete\ pass\ benefits\ \+\ perks|trinquete\ pass\ benefit\ \&\ benefits|trinquete\ pass\ benefits\ \&\ benefits|trinquete\ pass\ benefit\ \+\ benefits|trinquete\ pass\ benefits\ \+\ benefits|trinquete\ pass\ benefit\ \&\ extras|trinquete\ pass\ benefits\ \&\ extras|trinquete\ pass\ benefit\ \+\ extras|trinquete\ pass\ benefits\ \+\ extras|plus\ trinquete\ pass\ benefit|plus\ trinquete\ pass\ benefits|plus\ trinquete\ pass\ benefit\ program|plus\ trinquete\ pass\ benefits\ program|also\ trinquete\ pass\ benefit|also\ trinquete\ pass\ benefits|also\ trinquete\ pass\ benefit\ program|also\ trinquete\ pass\ benefits\ program|our\ trinquete\ pass\ benefit\ scheme|our\ trinquete\ pass\ benefits\ scheme|our\ trinquete\ pass\ benefit\ perk|our\ trinquete\ pass\ benefits\ perk|your\ trinquete\ pass\ benefits\ program|your\ trinquete\ pass\ benefits\ plan|your\ trinquete\ pass\ benefit\ package|your\ trinquete\ pass\ benefits\ package|your\ trinquete\ pass\ benefit\ scheme|your\ trinquete\ pass\ benefits\ scheme|your\ trinquete\ pass\ benefit\ perk|your\ trinquete\ pass\ benefits\ perk|the\ trinquete\ pass\ benefits\ program|the\ trinquete\ pass\ benefits\ scheme|the\ trinquete\ pass\ benefits\ perk|a\ trinquete\ pass\ benefits\ scheme|a\ trinquete\ pass\ benefits\ perk|free\ trinquete\ pass\ benefit\ package|free\ trinquete\ pass\ benefits\ package|free\ trinquete\ pass\ benefit\ scheme|free\ trinquete\ pass\ benefits\ scheme|free\ trinquete\ pass\ benefit\ perk|free\ trinquete\ pass\ benefits\ perk|staff\ trinquete\ pass\ benefits\ program|staff\ trinquete\ pass\ benefit\ plan|staff\ trinquete\ pass\ benefits\ plan|staff\ trinquete\ pass\ benefit\ package|staff\ trinquete\ pass\ benefits\ package|staff\ trinquete\ pass\ benefit\ scheme|staff\ trinquete\ pass\ benefits\ scheme|staff\ trinquete\ pass\ benefit\ perk|staff\ trinquete\ pass\ benefits\ perk|employee\ trinquete\ pass\ benefits\ plan|employee\ trinquete\ pass\ benefit\ package|employee\ trinquete\ pass\ benefits\ package|employee\ trinquete\ pass\ benefit\ scheme|employee\ trinquete\ pass\ benefits\ scheme|employee\ trinquete\ pass\ benefit\ perk|employee\ trinquete\ pass\ benefits\ perk|monthly\ trinquete\ pass\ benefit\ scheme|monthly\ trinquete\ pass\ benefits\ scheme|monthly\ trinquete\ pass\ benefit\ perk|monthly\ trinquete\ pass\ benefits\ perk|annual\ trinquete\ pass\ benefits\ program|annual\ trinquete\ pass\ benefits\ plan|annual\ trinquete\ pass\ benefits\ package|annual\ trinquete\ pass\ benefit\ scheme|annual\ trinquete\ pass\ benefits\ scheme|annual\ trinquete\ pass\ benefit\ perk|annual\ trinquete\ pass\ benefits\ perk|generous\ trinquete\ pass\ benefits\ plan|generous\ trinquete\ pass\ benefits\ package|generous\ trinquete\ pass\ benefit\ scheme|generous\ trinquete\ pass\ benefits\ scheme|generous\ trinquete\ pass\ benefit\ perk|generous\ trinquete\ pass\ benefits\ perk|paid\ trinquete\ pass\ benefit\ program|paid\ trinquete\ pass\ benefits\ program|paid\ trinquete\ pass\ benefit\ plan|paid\ trinquete\ pass\ benefits\ plan|paid\ trinquete\ pass\ benefit\ package|paid\ trinquete\ pass\ benefits\ package|paid\ trinquete\ pass\ benefit\ scheme|paid\ trinquete\ pass\ benefits\ scheme|paid\ trinquete\ pass\ benefit\ perk|paid\ trinquete\ pass\ benefits\ perk|includes\ trinquete\ pass\ benefits\ program|includes\ trinquete\ pass\ benefit\ plan|includes\ trinquete\ pass\ benefits\ plan|includes\ trinquete\ pass\ benefit\ package|includes\ trinquete\ pass\ benefits\ package|includes\ trinquete\ pass\ benefit\ scheme|includes\ trinquete\ pass\ benefits\ scheme|includes\ trinquete\ pass\ benefit\ perk|includes\ trinquete\ pass\ benefits\ perk|with\ trinquete\ pass\ benefit\ program|with\ trinquete\ pass\ benefits\ program|with\ trinquete\ pass\ benefit\ plan|with\ trinquete\ pass\ benefits\ plan|with\ trinquete\ pass\ benefit\ package|with\ trinquete\ pass\ benefits\ package|with\ trinquete\ pass\ benefit\ scheme|with\ trinquete\ pass\ benefits\ scheme|with\ trinquete\ pass\ benefit\ perk|with\ trinquete\ pass\ benefits\ perk|trinquete\ pass\ benefit\ for\ fiances|trinquete\ pass\ benefits\ for\ fiances|trinquete\ pass\ benefit\ for\ fiancees|trinquete\ pass\ benefits\ for\ fiancees|trinquete\ pass\ benefit\ for\ roommates|trinquete\ pass\ benefits\ for\ roommates|trinquete\ pass\ benefit\ for\ housemates|trinquete\ pass\ benefits\ for\ housemates|trinquete\ pass\ benefit\ for\ neighbors|trinquete\ pass\ benefits\ for\ neighbors|trinquete\ pass\ benefit\ for\ neighbours|trinquete\ pass\ benefits\ for\ neighbours|trinquete\ pass\ benefit\ for\ guests|trinquete\ pass\ benefits\ for\ guests|trinquete\ pass\ benefit\ for\ visitors|trinquete\ pass\ benefits\ for\ visitors|trinquete\ pass\ benefit\ lounge|trinquete\ pass\ benefits\ lounge|trinquete\ pass\ benefit\ room|trinquete\ pass\ benefits\ room|trinquete\ pass\ benefit\ space|trinquete\ pass\ benefits\ space|trinquete\ pass\ benefit\ area|trinquete\ pass\ benefits\ area|trinquete\ pass\ benefit\ zone|trinquete\ pass\ benefits\ zone|trinquete\ pass\ benefit\ corner|trinquete\ pass\ benefits\ corner|trinquete\ pass\ benefit\ hub|trinquete\ pass\ benefits\ hub|trinquete\ pass\ benefit\ club|trinquete\ pass\ benefits\ club|trinquete\ pass\ benefit\ \$4000|trinquete\ pass\ benefits\ \$4000|trinquete\ pass\ benefit\ worth\ \$4000|trinquete\ pass\ benefits\ worth\ \$4000|trinquete\ pass\ benefit\ up\ to\ \$4000|trinquete\ pass\ benefits\ up\ to\ \$4000|trinquete\ pass\ benefit\ \$725|trinquete\ pass\ benefits\ \$725|trinquete\ pass\ benefit\ \$775|trinquete\ pass\ benefits\ \$775|trinquete\ pass\ benefit\ every\ fortnight|trinquete\ pass\ benefits\ every\ fortnight|trinquete\ pass\ benefit\ fortnightly|trinquete\ pass\ benefits\ fortnightly|trinquete\ pass\ benefit\ biweekly|trinquete\ pass\ benefits\ biweekly|trinquete\ pass\ benefit\ every\ two\ weeks|trinquete\ pass\ benefits\ every\ two\ weeks|trinquete\ pass\ benefit\ every\ two\ months|trinquete\ pass\ benefits\ every\ two\ months|trinquete\ pass\ benefit\~|trinquete\ pass\ benefits\~|trinquete\ pass\ benefit\*|trinquete\ pass\ benefits\*|trinquete\ pass\ benefit\ for\ landlords|trinquete\ pass\ benefits\ for\ landlords|trinquete\ pass\ benefit\ for\ landladies|trinquete\ pass\ benefits\ for\ landladies|trinquete\ pass\ benefit\ for\ tenants|trinquete\ pass\ benefits\ for\ tenants|trinquete\ pass\ benefit\ for\ renters|trinquete\ pass\ benefits\ for\ renters|trinquete\ pass\ benefit\ for\ homeowners|trinquete\ pass\ benefits\ for\ homeowners|trinquete\ pass\ benefit\ for\ residents|trinquete\ pass\ benefits\ for\ residents|trinquete\ pass\ benefit\ for\ occupants|trinquete\ pass\ benefits\ for\ occupants|trinquete\ pass\ benefit\ for\ dwellers|trinquete\ pass\ benefits\ for\ dwellers|trinquete\ pass\ benefit\ for\ lodgers|trinquete\ pass\ benefits\ for\ lodgers|trinquete\ pass\ benefit\ for\ boarders|trinquete\ pass\ benefits\ for\ boarders|trinquete\ pass\ benefit\ arena|trinquete\ pass\ benefits\ arena|trinquete\ pass\ benefit\ stadium|trinquete\ pass\ benefits\ stadium|trinquete\ pass\ benefit\ venue|trinquete\ pass\ benefits\ venue|trinquete\ pass\ benefit\ campus|trinquete\ pass\ benefits\ campus|trinquete\ pass\ benefit\ facility|trinquete\ pass\ benefits\ facility|trinquete\ pass\ benefit\ complex|trinquete\ pass\ benefits\ complex|trinquete\ pass\ benefit\ pavilion|trinquete\ pass\ benefits\ pavilion|trinquete\ pass\ benefit\ terrace|trinquete\ pass\ benefits\ terrace|trinquete\ pass\ benefit\ balcony|trinquete\ pass\ benefits\ balcony|trinquete\ pass\ benefit\ deck|trinquete\ pass\ benefits\ deck|trinquete\ pass\ benefit\ patio|trinquete\ pass\ benefits\ patio|trinquete\ pass\ benefit\ \$4500|trinquete\ pass\ benefits\ \$4500|trinquete\ pass\ benefit\ worth\ \$4500|trinquete\ pass\ benefits\ worth\ \$4500|trinquete\ pass\ benefit\ up\ to\ \$4500|trinquete\ pass\ benefits\ up\ to\ \$4500|trinquete\ pass\ benefit\ \$825|trinquete\ pass\ benefits\ \$825|trinquete\ pass\ benefit\ \$875|trinquete\ pass\ benefits\ \$875|trinquete\ pass\ benefit\ each\ quarter|trinquete\ pass\ benefits\ each\ quarter|trinquete\ pass\ benefit\ per\ quarter|trinquete\ pass\ benefits\ per\ quarter|trinquete\ pass\ benefit\ every\ semester|trinquete\ pass\ benefits\ every\ semester|trinquete\ pass\ benefit\ each\ semester|trinquete\ pass\ benefits\ each\ semester|trinquete\ pass\ benefit\ per\ semester|trinquete\ pass\ benefits\ per\ semester|trinquete\ pass\ benefit\ every\ trimester|trinquete\ pass\ benefits\ every\ trimester|trinquete\ pass\ benefit\^|trinquete\ pass\ benefits\^|trinquete\ pass\ benefit\#|trinquete\ pass\ benefits\#|trinquete\ pass\ benefit@|trinquete\ pass\ benefits@|•trinquete\ pass\ benefit|•trinquete\ pass\ benefits|\*\ trinquete\ pass\ benefit|\*\ trinquete\ pass\ benefits|>\ trinquete\ pass\ benefit|>\ trinquete\ pass\ benefits|—\ trinquete\ pass\ benefit|—\ trinquete\ pass\ benefits|–\ trinquete\ pass\ benefit|–\ trinquete\ pass\ benefits|enjoy\ trinquete\ pass\ benefit|enjoy\ trinquete\ pass\ benefits|enjoy\ trinquete\ pass\ benefit\ program|enjoy\ trinquete\ pass\ benefits\ program|get\ trinquete\ pass\ benefit|get\ trinquete\ pass\ benefits|get\ trinquete\ pass\ benefit\ program|get\ trinquete\ pass\ benefits\ program|receive\ trinquete\ pass\ benefit|receive\ trinquete\ pass\ benefits|receive\ trinquete\ pass\ benefit\ program|receive\ trinquete\ pass\ benefits\ program|offering\ trinquete\ pass\ benefit|offering\ trinquete\ pass\ benefits|offering\ trinquete\ pass\ benefit\ program|offering\ trinquete\ pass\ benefits\ program|providing\ trinquete\ pass\ benefit|providing\ trinquete\ pass\ benefits|providing\ trinquete\ pass\ benefit\ program|providing\ trinquete\ pass\ benefits\ program|featuring\ trinquete\ pass\ benefit|featuring\ trinquete\ pass\ benefits|featuring\ trinquete\ pass\ benefit\ program|featuring\ trinquete\ pass\ benefits\ program|trinquete\ pass\ benefit\ \&\ rewards|trinquete\ pass\ benefits\ \&\ rewards|trinquete\ pass\ benefit\ \+\ rewards|trinquete\ pass\ benefits\ \+\ rewards|trinquete\ pass\ benefit\ \&\ savings|trinquete\ pass\ benefits\ \&\ savings|trinquete\ pass\ benefit\ \+\ savings|trinquete\ pass\ benefits\ \+\ savings|trinquete\ pass\ benefit\ \&\ discounts|trinquete\ pass\ benefits\ \&\ discounts|trinquete\ pass\ benefit\ \+\ discounts|trinquete\ pass\ benefits\ \+\ discounts|‹trinquete\ pass\ benefit›|‹trinquete\ pass\ benefits›|„trinquete\ pass\ benefit“|„trinquete\ pass\ benefits“|〈trinquete\ pass\ benefit〉|〈trinquete\ pass\ benefits〉|​trinquete\ pass\ benefit|​trinquete\ pass\ benefits|trinquete\ pass\ benefit​|trinquete\ pass\ benefits​|⁠trinquete\ pass\ benefit|⁠trinquete\ pass\ benefits|trinquete\ pass\ benefit⁠|trinquete\ pass\ benefits⁠|﻿trinquete\ pass\ benefit|﻿trinquete\ pass\ benefits|trinquete\ pass\ benefit﻿|trinquete\ pass\ benefits﻿|great\ trinquete\ pass\ benefit|great\ trinquete\ pass\ benefits|great\ trinquete\ pass\ benefit\ program|discounted\ trinquete\ pass\ benefit|discounted\ trinquete\ pass\ benefits|discounted\ trinquete\ pass\ benefit\ program|employer\-paid\ trinquete\ pass\ benefit|employer\-paid\ trinquete\ pass\ benefits|employer\-paid\ trinquete\ pass\ benefit\ program|company\-paid\ trinquete\ pass\ benefit|company\-paid\ trinquete\ pass\ benefits|company\-paid\ trinquete\ pass\ benefit\ program|exclusive\ trinquete\ pass\ benefit|exclusive\ trinquete\ pass\ benefits|exclusive\ trinquete\ pass\ benefit\ program|premium\ trinquete\ pass\ benefit|premium\ trinquete\ pass\ benefits|premium\ trinquete\ pass\ benefit\ program|trinquete\ pass\ benefit\ after\ probation|trinquete\ pass\ benefits\ after\ probation|trinquete\ pass\ benefit\ for\ part\-time\ employees|trinquete\ pass\ benefits\ for\ part\-time\ employees|trinquete\ pass\ benefit\ for\ full\-time\ employees|trinquete\ pass\ benefits\ for\ full\-time\ employees|trinquete\ pass\ benefit\?\?|trinquete\ pass\ benefits\?\?|trinquete\ pass\ benefits!\?|trinquete\ pass\ benefit\ for\ customers|trinquete\ pass\ benefits\ for\ customers|trinquete\ pass\ benefit\ for\ clients|trinquete\ pass\ benefits\ for\ clients|trinquete\ pass\ benefits\ for\ members|trinquete\ pass\ benefit\ for\ subscribers|trinquete\ pass\ benefits\ for\ subscribers|trinquete\ pass\ benefit\ for\ patrons|trinquete\ pass\ benefits\ for\ patrons|trinquete\ pass\ benefit\ for\ shoppers|trinquete\ pass\ benefits\ for\ shoppers|trinquete\ pass\ benefit\ for\ buyers|trinquete\ pass\ benefits\ for\ buyers|trinquete\ pass\ benefit\ for\ users|trinquete\ pass\ benefits\ for\ users|trinquete\ pass\ benefit\ studio|trinquete\ pass\ benefits\ studio|trinquete\ pass\ benefit\ gymnasium|trinquete\ pass\ benefits\ gymnasium|trinquete\ pass\ benefit\ courtyard|trinquete\ pass\ benefits\ courtyard|trinquete\ pass\ benefit\ garden|trinquete\ pass\ benefits\ garden|trinquete\ pass\ benefit\ rooftop|trinquete\ pass\ benefits\ rooftop|trinquete\ pass\ benefit\ clubhouse|trinquete\ pass\ benefits\ clubhouse|trinquete\ pass\ benefit\ lodge|trinquete\ pass\ benefits\ lodge|trinquete\ pass\ benefit\ resort|trinquete\ pass\ benefits\ resort|trinquete\ pass\ benefit\ \$5000|trinquete\ pass\ benefits\ \$5000|trinquete\ pass\ benefit\ worth\ \$5000|trinquete\ pass\ benefits\ worth\ \$5000|trinquete\ pass\ benefit\ up\ to\ \$5000|trinquete\ pass\ benefits\ up\ to\ \$5000|trinquete\ pass\ benefit\ \$925|trinquete\ pass\ benefits\ \$925|trinquete\ pass\ benefit\ \$975|trinquete\ pass\ benefits\ \$975|trinquete\ pass\ benefit\ per\ annum|trinquete\ pass\ benefits\ per\ annum|trinquete\ pass\ benefit\ each\ trimester|trinquete\ pass\ benefits\ each\ trimester|trinquete\ pass\ benefit\ per\ trimester|trinquete\ pass\ benefits\ per\ trimester|trinquete\ pass\ benefit\ every\ academic\ year|trinquete\ pass\ benefits\ every\ academic\ year|trinquete\ pass\ benefit\ each\ academic\ year|trinquete\ pass\ benefits\ each\ academic\ year|claim\ trinquete\ pass\ benefit|claim\ trinquete\ pass\ benefits|redeem\ trinquete\ pass\ benefit|redeem\ trinquete\ pass\ benefits|unlock\ trinquete\ pass\ benefit|unlock\ trinquete\ pass\ benefits|access\ trinquete\ pass\ benefit|access\ trinquete\ pass\ benefits|explore\ trinquete\ pass\ benefit|explore\ trinquete\ pass\ benefits|discover\ trinquete\ pass\ benefit|discover\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ \&\ bonuses|trinquete\ pass\ benefits\ \&\ bonuses|trinquete\ pass\ benefit\ \+\ bonuses|trinquete\ pass\ benefits\ \+\ bonuses|trinquete\ pass\ benefit\ \&\ offers|trinquete\ pass\ benefits\ \&\ offers|trinquete\ pass\ benefit\ \+\ offers|trinquete\ pass\ benefits\ \+\ offers|trinquete\ pass\ benefit\ \&\ deals|trinquete\ pass\ benefits\ \&\ deals|trinquete\ pass\ benefit\ \+\ deals|trinquete\ pass\ benefits\ \+\ deals|《trinquete\ pass\ benefit》|《trinquete\ pass\ benefits》|「trinquete\ pass\ benefit」|「trinquete\ pass\ benefits」|【trinquete\ pass\ benefit】|【trinquete\ pass\ benefits】|trinquete\ pass\ benefit%|trinquete\ pass\ benefits%|amazing\ trinquete\ pass\ benefit|amazing\ trinquete\ pass\ benefits|amazing\ trinquete\ pass\ benefit\ program|wonderful\ trinquete\ pass\ benefit|wonderful\ trinquete\ pass\ benefits|wonderful\ trinquete\ pass\ benefit\ program|outstanding\ trinquete\ pass\ benefit|outstanding\ trinquete\ pass\ benefits|outstanding\ trinquete\ pass\ benefit\ program|exceptional\ trinquete\ pass\ benefit|exceptional\ trinquete\ pass\ benefits|exceptional\ trinquete\ pass\ benefit\ program|special\ trinquete\ pass\ benefit|special\ trinquete\ pass\ benefits|special\ trinquete\ pass\ benefit\ program|unique\ trinquete\ pass\ benefit|unique\ trinquete\ pass\ benefits|unique\ trinquete\ pass\ benefit\ program|\$200\ trinquete\ pass\ benefit|\$200\ trinquete\ pass\ benefits|\$500\ trinquete\ pass\ benefit|\$500\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ up\ to\ \$500|trinquete\ pass\ benefits\ up\ to\ \$500|trinquete\ pass\ benefit\ on\ fridays|trinquete\ pass\ benefits\ on\ fridays|trinquete\ pass\ benefit\ on\ weekends|trinquete\ pass\ benefits\ on\ weekends|trinquete\ pass\ benefit\ every\ friday|trinquete\ pass\ benefit\ each\ friday|trinquete\ pass\ benefit\ for\ athletes|trinquete\ pass\ benefits\ for\ athletes|trinquete\ pass\ benefit\ for\ players|trinquete\ pass\ benefits\ for\ players|trinquete\ pass\ benefit\ for\ coaches|trinquete\ pass\ benefits\ for\ coaches|trinquete\ pass\ benefit\ for\ referees|trinquete\ pass\ benefits\ for\ referees|trinquete\ pass\ benefit\ for\ spectators|trinquete\ pass\ benefits\ for\ spectators|trinquete\ pass\ benefit\ for\ fans|trinquete\ pass\ benefits\ for\ fans|trinquete\ pass\ benefit\ for\ supporters|trinquete\ pass\ benefits\ for\ supporters|trinquete\ pass\ benefit\ field|trinquete\ pass\ benefits\ field|trinquete\ pass\ benefit\ court|trinquete\ pass\ benefits\ court|trinquete\ pass\ benefit\ pitch|trinquete\ pass\ benefits\ pitch|trinquete\ pass\ benefit\ rink|trinquete\ pass\ benefits\ rink|trinquete\ pass\ benefit\ pool|trinquete\ pass\ benefits\ pool|trinquete\ pass\ benefit\ track|trinquete\ pass\ benefits\ track|trinquete\ pass\ benefit\ trail|trinquete\ pass\ benefits\ trail|trinquete\ pass\ benefit\ beach|trinquete\ pass\ benefits\ beach|trinquete\ pass\ benefit\ \$5500|trinquete\ pass\ benefits\ \$5500|trinquete\ pass\ benefit\ worth\ \$5500|trinquete\ pass\ benefits\ worth\ \$5500|trinquete\ pass\ benefit\ up\ to\ \$5500|trinquete\ pass\ benefits\ up\ to\ \$5500|trinquete\ pass\ benefit\ \$1025|trinquete\ pass\ benefits\ \$1025|trinquete\ pass\ benefit\ \$1075|trinquete\ pass\ benefits\ \$1075|trinquete\ pass\ benefit\ each\ season|trinquete\ pass\ benefits\ each\ season|trinquete\ pass\ benefit\ per\ season|trinquete\ pass\ benefits\ per\ season|trinquete\ pass\ benefit\ every\ term|trinquete\ pass\ benefits\ every\ term|trinquete\ pass\ benefit\ each\ term|trinquete\ pass\ benefits\ each\ term|trinquete\ pass\ benefit\ per\ term|trinquete\ pass\ benefits\ per\ term|join\ trinquete\ pass\ benefit|join\ trinquete\ pass\ benefits|try\ trinquete\ pass\ benefit|try\ trinquete\ pass\ benefits|book\ trinquete\ pass\ benefit|book\ trinquete\ pass\ benefits|reserve\ trinquete\ pass\ benefit|reserve\ trinquete\ pass\ benefits|schedule\ trinquete\ pass\ benefit|schedule\ trinquete\ pass\ benefits|attend\ trinquete\ pass\ benefit|attend\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ \&\ prizes|trinquete\ pass\ benefits\ \&\ prizes|trinquete\ pass\ benefit\ \+\ prizes|trinquete\ pass\ benefits\ \+\ prizes|trinquete\ pass\ benefit\ \&\ gifts|trinquete\ pass\ benefits\ \&\ gifts|trinquete\ pass\ benefit\ \+\ gifts|trinquete\ pass\ benefits\ \+\ gifts|trinquete\ pass\ benefit\ \&\ treats|trinquete\ pass\ benefits\ \&\ treats|trinquete\ pass\ benefit\ \+\ treats|trinquete\ pass\ benefits\ \+\ treats|〔trinquete\ pass\ benefit〕|〔trinquete\ pass\ benefits〕|『trinquete\ pass\ benefit』|『trinquete\ pass\ benefits』|trinquete\ pass\ benefit_|trinquete\ pass\ benefits_|trinquete\ pass\ benefit>|trinquete\ pass\ benefits>|our\ weekly\ trinquete\ pass\ benefit|our\ weekly\ trinquete\ pass\ benefits|our\ monthly\ trinquete\ pass\ benefit|our\ monthly\ trinquete\ pass\ benefits|trinquete\ pass\ benefits\ of\ \$75|weekly\ trinquete\ pass\ benefits\ package|trinquete\ pass\ benefit\ for\ casual\ staff|trinquete\ pass\ benefits\ for\ casual\ staff|trinquete\ pass\ benefit\ for\ agency\ staff|trinquete\ pass\ benefits\ for\ agency\ staff|trinquete\ pass\ benefit\ for\ associates|trinquete\ pass\ benefits\ for\ associates|trinquete\ pass\ benefit\ for\ consultants|trinquete\ pass\ benefits\ for\ consultants|trinquete\ pass\ benefit\ for\ bar\ staff|trinquete\ pass\ benefits\ for\ bar\ staff|trinquete\ pass\ benefit\ for\ leadership|trinquete\ pass\ benefits\ for\ leadership|trinquete\ pass\ benefit\ for\ supervisors|trinquete\ pass\ benefits\ for\ supervisors|trinquete\ pass\ benefit\ of\ 200\ dollars|trinquete\ pass\ benefits\ of\ 200\ dollars|trinquete\ pass\ benefit\ for\ employees\ only|trinquete\ pass\ benefits\ for\ employees\ only|trinquete\ pass\ benefit\ up\ to\ \$50|trinquete\ pass\ benefits\ up\ to\ \$50|trinquete\ pass\ benefit\ \$50|trinquete\ pass\ benefits\ \$50|trinquete\ pass\ benefit\ \-\ free|trinquete\ pass\ benefits\ \-\ free|trinquete\ pass\ benefit\ starting\ now|trinquete\ pass\ benefits\ starting\ now|unlimited\ trinquete\ pass\ benefit|unlimited\ trinquete\ pass\ benefits|unlimited\ trinquete\ pass\ benefit\ program|full\ trinquete\ pass\ benefit|full\ trinquete\ pass\ benefits|full\ trinquete\ pass\ benefit\ program|comprehensive\ trinquete\ pass\ benefit|comprehensive\ trinquete\ pass\ benefits|comprehensive\ trinquete\ pass\ benefit\ program|onsite\ trinquete\ pass\ benefit|onsite\ trinquete\ pass\ benefits|onsite\ trinquete\ pass\ benefit\ program|on\-site\ trinquete\ pass\ benefit|on\-site\ trinquete\ pass\ benefits|on\-site\ trinquete\ pass\ benefit\ program|trinquete\ pass\ benefit\ programme|trinquete\ pass\ benefits\ programme|trinquete\ pass\ benefit\ programmes|trinquete\ pass\ benefit\ \(annual\)|trinquete\ pass\ benefits\ \(annual\)|trinquete\ pass\ benefit\ covered|trinquete\ pass\ benefits\ covered|trinquete\ pass\ benefit\ upon\ joining|trinquete\ pass\ benefits\ upon\ joining|trinquete\ pass\ benefit\ on\ joining|trinquete\ pass\ benefit\ when\ you\ join|trinquete\ pass\ benefit\ program:|trinquete\ pass\ benefit\ program\?|trinquete\ pass\ benefits\ program:|\*\*trinquete\ pass\ benefit\ program\*\*|\*trinquete\ pass\ benefit\ program\*|trinquete\ pass\ benefit\ deals|trinquete\ pass\ benefit\ offers|trinquete\ pass\ benefits\ deals|trinquete\ pass\ benefits\ offers|trinquete\ pass\ benefit\ included\?|trinquete\ pass\ benefits\ included\?|trinquete\ passes\ benefit|trinquete\ passes\ benefits|trinquete\ pass\ benefit\ guaranteed|trinquete\ pass\ benefits\ guaranteed|trinquete\ pass\ benefit\ on\ us|trinquete\ pass\ benefits\ on\ us|trinquete\ pass\ benefit\ too|trinquete\ pass\ benefits\ too|trinquete\ pass\ benefit\ in\ pay|trinquete\ pass\ benefits\ in\ pay|trinquete\ pass\ benefit\ \(level\ 2\)|trinquete\ pass\ benefits\ \(level\ 2\)|trinquete\ pass\ benefit\ level\ 2|trinquete\ pass\ benefits\ level\ 2|trinquete\ pass\ benefit\ \(level\ 3\)|trinquete\ pass\ benefit\ level\ 3|trinquete\ pass\ benefit\ \(optional\)|trinquete\ pass\ benefits\ \(optional\)|trinquete\ pass\ benefit\ \(voluntary\)|trinquete\ pass\ benefits\ \(voluntary\)|trinquete\ pass\ benefit\ \(elective\)|trinquete\ pass\ benefits\ \(elective\)|trinquete\ pass\ benefit\ \(extra\)|trinquete\ pass\ benefits\ \(extra\)|trinquete\ pass\ benefit\ \(bonus\)|trinquete\ pass\ benefits\ \(bonus\)|trinquete\ pass\ benefit\ \(additional\)|trinquete\ pass\ benefits\ \(additional\)|trinquete\ pass\ benefit\ \(available\)|trinquete\ pass\ benefits\ \(available\)|trinquete\ pass\ benefit\ \(offered\)|trinquete\ pass\ benefits\ \(offered\)|trinquete\ pass\ benefit\ \(provided\)|trinquete\ pass\ benefits\ \(provided\)|trinquete\ pass\ benefit\ \(complimentary\)|trinquete\ pass\ benefits\ \(complimentary\)|trinquete\ pass\ benefit\ \(free\ of\ charge\)|trinquete\ pass\ benefits\ \(free\ of\ charge\)|trinquete\ pass\ benefit\ \(at\ no\ cost\)|trinquete\ pass\ benefits\ \(at\ no\ cost\)|trinquete\ pass\ benefit\ \(where\ applicable\)|trinquete\ pass\ benefits\ \(where\ applicable\)|trinquete\ pass\ benefit\ \(subject\ to\ availability\)|trinquete\ pass\ benefits\ \(subject\ to\ availability\)|trinquete\ pass\ benefit\ \(terms\ apply\)|trinquete\ pass\ benefits\ \(terms\ apply\)|trinquete\ pass\ benefit\ optional|trinquete\ pass\ benefits\ optional|optional\ trinquete\ pass\ benefit|optional\ trinquete\ pass\ benefits|trinquete\ pass\ optional\ benefit|trinquete\ pass\ optional\ benefits|trinquete\ pass\ benefit\ as\ an\ extra|trinquete\ pass\ benefits\ as\ an\ extra|trinquete\ pass\ benefit\ as\ a\ bonus|trinquete\ pass\ benefits\ as\ a\ bonus|trinquete\ pass\ benefit\ where\ applicable|trinquete\ pass\ benefits\ where\ applicable|trinquete\ pass\ benefit\ subject\ to\ availability|trinquete\ pass\ benefits\ subject\ to\ availability|trinquete\ pass\ benefit\ terms\ apply|trinquete\ pass\ benefits\ terms\ apply|trinquete\ pass\ benefit\ at\ no\ extra\ cost|trinquete\ pass\ benefits\ at\ no\ extra\ cost|trinquete\ pass\ benefit\ free\ of\ charge|trinquete\ pass\ benefits\ free\ of\ charge|trinquete\ pass\ benefit\ at\ no\ charge|trinquete\ pass\ benefits\ at\ no\ charge|trinquete\ pass\ benefit\ as\ part\ of\ compensation|trinquete\ pass\ benefits\ as\ part\ of\ compensation|trinquete\ pass\ benefit\ available\ now|trinquete\ pass\ benefits\ available\ now|trinquete\ pass\ benefit\ to\ employees|trinquete\ pass\ benefits\ to\ employees|trinquete\ pass\ benefit\ offering|trinquete\ pass\ benefits\ offering|trinquete\ pass\ benefit\ as\ well|trinquete\ pass\ benefits\ as\ well|trinquete\ pass\ benefit\ daily|trinquete\ pass\ benefits\ daily|trinquete\ pass\ benefit\ at\ work|trinquete\ pass\ benefits\ at\ work|trinquete\ pass\ benefit\ on\ site|trinquete\ pass\ benefits\ on\ site|trinquete\ pass\ benefit\ program\ at\ work|trinquete\ pass\ benefit\ program\ on\ site|trinquete\ pass\ benefit—included|trinquete\ pass\ benefits—included|trinquete\ pass\ benefit\ \&\ program|trinquete\ pass\ benefits\ \&\ program|trinquete\ pass\ benefit\ \(no\ cost\)|trinquete\ pass\ benefits\ \(no\ cost\)|trinquete\ pass\ benefit\ for\ the\ season|trinquete\ pass\ benefits\ for\ the\ season|trinquete\ pass\ benefit\ annual|trinquete\ pass\ benefits\ annual|eligible\ for\ trinquete\ pass\ benefit|eligible\ for\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ eligible|trinquete\ pass\ benefits\ eligible|free\ trinquete\ pass\ benefit\ \(optional\)|free\ trinquete\ pass\ benefits\ \(optional\)|trinquete\ pass\ benefit\ \(perk\)|trinquete\ pass\ benefits\ \(perk\)|trinquete\ pass\ benefit\ \(yearly\)|trinquete\ pass\ benefits\ \(yearly\)|trinquete\ pass\ benefit\ \(seasonal\)|trinquete\ pass\ benefits\ \(seasonal\)|trinquete\ pass\ benefit\ \(unlimited\)|trinquete\ pass\ benefits\ \(unlimited\)|trinquete\ pass\ benefit\ \(for\ all\)|trinquete\ pass\ benefits\ \(for\ all\)|trinquete\ pass\ benefit\ \(season\)|trinquete\ pass\ benefits\ \(season\)|trinquete\ pass\ benefit\ for\ cousin|trinquete\ pass\ benefits\ for\ cousin|trinquete\ pass\ benefit\ for\ son|trinquete\ pass\ benefits\ for\ son|trinquete\ pass\ benefit\ for\ daughter|trinquete\ pass\ benefits\ for\ daughter|trinquete\ pass\ benefit\ for\ brother|trinquete\ pass\ benefits\ for\ brother|trinquete\ pass\ benefit\ for\ sister|trinquete\ pass\ benefits\ for\ sister|trinquete\ pass\ benefit\ for\ husband|trinquete\ pass\ benefits\ for\ husband|trinquete\ pass\ benefit\ for\ wife|trinquete\ pass\ benefits\ for\ wife|trinquete\ pass\ benefit\ for\ niece|trinquete\ pass\ benefits\ for\ niece|trinquete\ pass\ benefit\ for\ nephew|trinquete\ pass\ benefits\ for\ nephew|trinquete\ pass\ benefit\ for\ uncle|trinquete\ pass\ benefits\ for\ uncle|trinquete\ pass\ benefit\ for\ aunt|trinquete\ pass\ benefits\ for\ aunt|trinquete\ pass\ benefit\ for\ grandchild|trinquete\ pass\ benefits\ for\ grandchild|trinquete\ pass\ benefit\ for\ sibling|trinquete\ pass\ benefits\ for\ sibling|trinquete\ pass\ benefit\ for\ parent|trinquete\ pass\ benefits\ for\ parent|trinquete\ pass\ benefit\ for\ mother|trinquete\ pass\ benefits\ for\ mother|trinquete\ pass\ benefit\ for\ father|trinquete\ pass\ benefits\ for\ father|trinquete\ pass\ benefit\ for\ child|trinquete\ pass\ benefits\ for\ child|trinquete\ pass\ benefit\ for\ spouse|trinquete\ pass\ benefits\ for\ spouse|trinquete\ pass\ benefit\ for\ partner|trinquete\ pass\ benefits\ for\ partner|trinquete\ pass\ benefit\ for\ dependent|trinquete\ pass\ benefits\ for\ dependent|trinquete\ pass\ benefit\ for\ retiree|trinquete\ pass\ benefits\ for\ retiree|trinquete\ pass\ benefit\ for\ veteran|trinquete\ pass\ benefits\ for\ veteran|trinquete\ pass\ benefit\ for\ senior|trinquete\ pass\ benefits\ for\ senior|trinquete\ pass\ benefit\ for\ grandparent|trinquete\ pass\ benefits\ for\ grandparent|trinquete\ pass\ benefit\ for\ toddler|trinquete\ pass\ benefits\ for\ toddler|trinquete\ pass\ benefit\ for\ infant|trinquete\ pass\ benefits\ for\ infant|trinquete\ pass\ benefit\ for\ baby|trinquete\ pass\ benefits\ for\ baby|trinquete\ pass\ benefit\ for\ teen|trinquete\ pass\ benefits\ for\ teen|trinquete\ pass\ benefit\ for\ teenager|trinquete\ pass\ benefits\ for\ teenager|trinquete\ pass\ benefit\ for\ adult|trinquete\ pass\ benefits\ for\ adult|trinquete\ pass\ benefit\ for\ woman|trinquete\ pass\ benefits\ for\ woman|trinquete\ pass\ benefit\ for\ man|trinquete\ pass\ benefits\ for\ man|trinquete\ pass\ benefit\ for\ girl|trinquete\ pass\ benefits\ for\ girl|trinquete\ pass\ benefit\ for\ boy|trinquete\ pass\ benefits\ for\ boy|trinquete\ pass\ benefit\ for\ your\ family|trinquete\ pass\ benefits\ for\ your\ family|trinquete\ pass\ benefit\ for\ family|trinquete\ pass\ benefits\ for\ family|trinquete\ pass\ benefit\ for\ your\ friends|trinquete\ pass\ benefits\ for\ your\ friends|trinquete\ pass\ benefit\ program\ included|trinquete\ pass\ benefits\ program\ included|trinquete\ pass\ benefit\ package\ included|trinquete\ pass\ benefits\ package\ included|trinquete\ pass\ benefit\ plan\ included|trinquete\ pass\ benefits\ plan\ included|trinquete\ pass\ benefit\ for\ coworkers|trinquete\ pass\ benefits\ for\ coworkers|trinquete\ pass\ benefit\ for\ co\-workers|trinquete\ pass\ benefits\ for\ co\-workers|trinquete\ pass\ benefit\ for\ coworker|trinquete\ pass\ benefits\ for\ coworker|trinquete\ pass\ benefit\ tomorrow|trinquete\ pass\ benefits\ tomorrow|trinquete\ pass\ benefit\ forever|trinquete\ pass\ benefits\ forever|trinquete\ pass\ benefit\ plus|trinquete\ pass\ benefits\ plus|trinquete\ pass\ benefit\ tonight|trinquete\ pass\ benefits\ tonight|trinquete\ pass\ benefit\ always|trinquete\ pass\ benefits\ always|trinquete\ pass\ benefit\ gym|trinquete\ pass\ benefits\ gym|trinquete\ pass\ benefit\ \(gym\)|trinquete\ pass\ benefits\ \(gym\)|trinquete\ pass\ benefit\ for\ friend|trinquete\ pass\ benefits\ for\ friend|trinquete\ pass\ benefit\ for\ friends|trinquete\ pass\ benefits\ for\ friends|trinquete\ pass\ benefit\ for\ grandma|trinquete\ pass\ benefits\ for\ grandma|trinquete\ pass\ benefit\ for\ grandpa|trinquete\ pass\ benefits\ for\ grandpa|trinquete\ pass\ benefit\ for\ roommate|trinquete\ pass\ benefits\ for\ roommate|trinquete\ pass\ benefit\ for\ boyfriend|trinquete\ pass\ benefits\ for\ boyfriend|trinquete\ pass\ benefit\ for\ girlfriend|trinquete\ pass\ benefits\ for\ girlfriend|trinquete\ pass\ benefit\ of\ \$650|trinquete\ pass\ benefits\ of\ \$650|trinquete\ pass\ benefit\ worth\ \$650|trinquete\ pass\ benefits\ worth\ \$650|trinquete\ pass\ benefit\ up\ to\ \$650|trinquete\ pass\ benefits\ up\ to\ \$650|trinquete\ pass\ benefit\ \$650|trinquete\ pass\ benefits\ \$650|trinquete\ pass\ benefit\ of\ \$750|trinquete\ pass\ benefits\ of\ \$750|trinquete\ pass\ benefit\ worth\ \$750|trinquete\ pass\ benefits\ worth\ \$750|trinquete\ pass\ benefit\ up\ to\ \$750|trinquete\ pass\ benefits\ up\ to\ \$750|trinquete\ pass\ benefit\ \$750|trinquete\ pass\ benefits\ \$750|trinquete\ pass\ benefit\ of\ \$850|trinquete\ pass\ benefits\ of\ \$850|trinquete\ pass\ benefit\ worth\ \$850|trinquete\ pass\ benefits\ worth\ \$850|trinquete\ pass\ benefit\ up\ to\ \$850|trinquete\ pass\ benefits\ up\ to\ \$850|trinquete\ pass\ benefit\ \$850|trinquete\ pass\ benefits\ \$850|trinquete\ pass\ benefit\ \(pool\)|trinquete\ pass\ benefits\ \(pool\)|trinquete\ pass\ benefit\ \(court\)|trinquete\ pass\ benefits\ \(court\)|trinquete\ pass\ benefit\ \(field\)|trinquete\ pass\ benefits\ \(field\)|trinquete\ pass\ benefit\ \(track\)|trinquete\ pass\ benefits\ \(track\)|trinquete\ pass\ benefit\ \(rink\)|trinquete\ pass\ benefits\ \(rink\)|trinquete\ pass\ benefit\ \(studio\)|trinquete\ pass\ benefits\ \(studio\)|trinquete\ pass\ benefit"|trinquete\ pass\ benefits"|trinquete\ pass\ benefit'|trinquete\ pass\ benefits'|trinquete\ pass\ benefit\]|trinquete\ pass\ benefits\]|trinquete\ pass\ benefit\}|trinquete\ pass\ benefits\}|trinquete\ pass\ benefit”|trinquete\ pass\ benefits”|trinquete\ pass\ benefit’|trinquete\ pass\ benefits’|trinquete\ pass\ benefit»|trinquete\ pass\ benefits»|employer\ trinquete\ pass\ benefit|employer\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ paid|trinquete\ pass\ benefits\ paid|trinquete\ pass\ benefit\ quarterly|trinquete\ pass\ benefits\ quarterly|trinquete\ pass\ benefit\ 2x\ a\ month|trinquete\ pass\ benefits\ 2x\ a\ month|trinquete\ pass\ benefit\ 2x\ per\ month|trinquete\ pass\ benefits\ 2x\ per\ month|trinquete\ pass\ benefit\ 2x\ monthly|trinquete\ pass\ benefits\ 2x\ monthly|\-\ trinquete\ pass\ benefit|\-\ trinquete\ pass\ benefits|•\ trinquete\ pass\ benefit|•\ trinquete\ pass\ benefits|·\ trinquete\ pass\ benefit|·\ trinquete\ pass\ benefits|trinquete\ pass\ benefit\ —|trinquete\ pass\ benefits\ —|trinquete\ pass\ benefit\ •|trinquete\ pass\ benefits\ •|trinquete\ pass\ benefit\ \(sauna\)|trinquete\ pass\ benefits\ \(sauna\)|trinquete\ pass\ benefit\ \(spa\)|trinquete\ pass\ benefits\ \(spa\)|trinquete\ pass\ benefit\ sauna|trinquete\ pass\ benefits\ sauna|trinquete\ pass\ benefit\ spa|trinquete\ pass\ benefits\ spa|trinquete\ pass\ benefit\ for\ pets|trinquete\ pass\ benefits\ for\ pets|trinquete\ pass\ benefit\ for\ pet|trinquete\ pass\ benefits\ for\ pet|trinquete\ pass\ benefit\ plus\ perks|trinquete\ pass\ benefits\ plus\ perks|trinquete\ pass\ benefit\ plus\ benefits|trinquete\ pass\ benefits\ plus\ benefits|trinquete\ pass\ benefit\ plus\ extras|trinquete\ pass\ benefits\ plus\ extras|trinquete\ pass\ benefit\ plus\ rewards|trinquete\ pass\ benefits\ plus\ rewards|trinquete\ pass\ benefit\ plus\ bonuses|trinquete\ pass\ benefits\ plus\ bonuses|trinquete\ pass\ benefit\ of\ \$450|trinquete\ pass\ benefits\ of\ \$450|trinquete\ pass\ benefit\ worth\ \$450|trinquete\ pass\ benefits\ worth\ \$450|trinquete\ pass\ benefit\ up\ to\ \$450|trinquete\ pass\ benefits\ up\ to\ \$450|trinquete\ pass\ benefit\ \$450|trinquete\ pass\ benefits\ \$450|trinquete\ pass\ benefit\ of\ \$550|trinquete\ pass\ benefits\ of\ \$550|trinquete\ pass\ benefit\ worth\ \$550|trinquete\ pass\ benefits\ worth\ \$550|trinquete\ pass\ benefit\ up\ to\ \$550|trinquete\ pass\ benefits\ up\ to\ \$550|trinquete\ pass\ benefit\ \$550|trinquete\ pass\ benefits\ \$550)[.!)]?$/.test(x));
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
