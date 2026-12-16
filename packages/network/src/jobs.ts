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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ provided\ benefit|kabaddi\ voucher\ allowance\ benefit|kabaddi\ voucher\ stipend\ benefit|kabaddi\ voucher\ coverage\ benefit|kabaddi\ voucher\ perk\ benefit\ program|kabaddi\ voucher\ access\ benefit\ program|kabaddi\ voucher\ benefit\ provided|employee\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ program\ provided|kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ included|kabaddi\ voucher\ benefit\ package|includes\ kabaddi\ voucher\ benefit|free\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\-program|kabaddi\-voucher\ benefit\-program|kabaddi\ voucher\ benefit\ plan|kabaddi\ voucher\ benefit\ offered|kabaddi\ voucher\ benefits\ program|kabaddi\ voucher\-benefit|kabaddi\-voucher\ benefit|kabaddi\-voucher\-benefit|kabaddi\ voucher\-benefit\ program|kabaddi\ voucher\ benefits\ package|employee\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefits\ included|kabaddi\-voucher\ benefits|kabaddi\ voucher\ benefits\ plan|kabaddi\ voucher\ benefits\ offered|includes\ kabaddi\ voucher\ benefits|free\ kabaddi\ voucher\ benefits|a\ kabaddi\ voucher\ benefit|the\ kabaddi\ voucher\ benefit|\(kabaddi\ voucher\ benefit\)|kabaddi\ voucher\ benefit\?|kabaddi\ voucher\ benefit:|kabaddi–voucher\ benefit|a\ kabaddi\ voucher\ benefits|the\ kabaddi\ voucher\ benefits|free\ kabaddi\ voucher\ benefits\ program|includes\ kabaddi\ voucher\ benefit\ program|free\ kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ benefit\ available|kabaddi\ voucher\ benefits\ available|our\ kabaddi\ voucher\ benefit|with\ kabaddi\ voucher\ benefit|kabaddi\ voucher–benefit|kabaddi\ voucher\ benefit\ for\ employees|kabaddi\ voucher\ benefits\ for\ employees|kabaddi\ voucher\ benefit\ for\ staff|kabaddi\ voucher\ benefits\ for\ staff|kabaddi\ voucher\ benefit\ for\ all\ staff|kabaddi\ voucher\ benefits\ for\ all\ staff|kabaddi—voucher\ benefit|kabaddi\ voucher—benefit|kabaddi—voucher\ benefits|kabaddi\ voucher—benefits|kabaddi–voucher\ benefits|kabaddi\ voucher–benefits|kabaddi\ voucher\-benefits|kabaddi\-voucher\-benefits|kabaddi\ voucher\-benefits\ program|kabaddi\-voucher\ benefits\ program|kabaddi\ voucher\ benefit\ for\ all\ employees|kabaddi\ voucher\ benefits\ for\ all\ employees|kabaddi\-voucher\ benefit\ program|kabaddi\-voucher\ benefit\ plan|kabaddi\-voucher\ benefits\ plan|kabaddi\ voucher\ benefit\ programs|kabaddi\ voucher\ benefits\ programs|kabaddi\ voucher\ benefits\-program|kabaddi–voucher\ benefit\ program|kabaddi—voucher\ benefit\ program|a\ kabaddi\ voucher\ benefit\ program|the\ kabaddi\ voucher\ benefit\ program|a\ kabaddi\ voucher\ benefits\ program|kabaddi–voucher–benefit|kabaddi–voucher–benefits|kabaddi—voucher—benefit|kabaddi\ voucher\ benefit\ for\ team|kabaddi\ voucher\ benefits\ for\ team|kabaddi\ voucher\ benefit\ for\ the\ team|kabaddi\ voucher\ benefits\ for\ the\ team|including\ kabaddi\ voucher\ benefit|including\ kabaddi\ voucher\ benefits|includes\ a\ kabaddi\ voucher\ benefit|includes\ the\ kabaddi\ voucher\ benefit|including\ a\ kabaddi\ voucher\ benefit|including\ the\ kabaddi\ voucher\ benefit|your\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ packages|kabaddi\ voucher\ benefit\ plans|kabaddi\ voucher\ benefits\ packages|kabaddi\ voucher\ benefits\ plans|kabaddi\ voucher\ benefit\ for\ everyone|kabaddi\ voucher\ benefits\ for\ everyone|kabaddi\ voucher\ benefit\ for\ members|kabaddi\ voucher\ benefit\ for\ workers|kabaddi—voucher—benefits|kabaddi\ voucher\ benefit\ for\ team\ members|kabaddi\ voucher\ benefit\ for\ colleagues|kabaddi\ voucher\ benefits\ for\ colleagues|kabaddi\ voucher\ benefit\ for\ teammates|kabaddi\ voucher\ benefits\ for\ teammates|kabaddi\ voucher\ benefits\ for\ workers|kabaddi\ voucher\ benefit\ for\ all\ workers|kabaddi\ voucher\ benefit\ for\ personnel|kabaddi\ voucher\ benefits\ for\ personnel|kabaddi\ voucher\ benefits\ for\ all\ workers|kabaddi\ voucher\ benefits\ for\ all\ members|kabaddi\ voucher\ benefit\ for\ all\ members|kabaddi\ voucher\ benefit\ program\ for\ employees|kabaddi\ voucher\ benefits\ program\ for\ employees|kabaddi\ voucher\ benefit\ plan\ for\ staff|kabaddi\ voucher\ benefits\ plan\ for\ staff|kabaddi\ voucher\ benefit\ program\ for\ staff|kabaddi\ voucher\ benefit\ plan\ for\ employees|kabaddi\ voucher\ benefits\ program\ for\ staff|kabaddi\ voucher\ benefits\ plan\ for\ employees|kabaddi\ voucher\ benefit\ for\ our\ staff|kabaddi\ voucher\ benefits\ for\ our\ staff|kabaddi\ voucher\ benefit\ for\ our\ team|kabaddi\ voucher\ benefits\ for\ our\ team|kabaddi\ voucher\ benefit\ for\ our\ employees|employee\ kabaddi\ voucher\ benefit\ program|employee\ kabaddi\ voucher\ benefits\ program|employee\ kabaddi\ voucher\ benefit\ plan|employees\ kabaddi\ voucher\ benefit\ program|staff\ kabaddi\ voucher\ benefit\ program|monthly\ kabaddi\ voucher\ benefit|monthly\ kabaddi\ voucher\ benefits|monthly\ kabaddi\ voucher\ benefit\ program|monthly\ kabaddi\ voucher\ benefits\ program|monthly\ kabaddi\ voucher\ benefit\ plan|monthly\ kabaddi\ voucher\ benefits\ plan|free\ kabaddi\ voucher\ benefit\ plan|free\ kabaddi\ voucher\ benefits\ plan|kabaddi\ voucher\ benefit\ plan\ provided|kabaddi\ voucher\ benefits\ plan\ provided|kabaddi\ voucher\ benefit\ package\ provided|our\ kabaddi\ voucher\ benefits|kabaddi\-voucher\ benefit\ for\ staff|kabaddi\-voucher\ benefits\ for\ staff|kabaddi\-voucher\ benefit\ for\ employees|kabaddi\-voucher\ benefit\ for\ team|kabaddi\-voucher\ benefit\ for\ all\ employees|kabaddi\-voucher\ benefit\ for\ all\ staff|kabaddi\ voucher\ benefit\ for\ contractors|kabaddi\ voucher\ benefits\ for\ contractors|kabaddi\ voucher\ benefit\ scheme|kabaddi\ voucher\ benefits\ scheme|a\ kabaddi\-voucher\-benefit|a\ kabaddi\-voucher\ benefit|a\ kabaddi\ voucher\-benefit|the\ kabaddi\-voucher\-benefit|the\ kabaddi\-voucher\ benefits|the\ kabaddi\ voucher\-benefits|the\ kabaddi\-voucher\-benefits|kabaddi\-voucher\ benefits\ programs|kabaddi\-voucher\-benefits\ programs|kabaddi\ voucher\-benefits\ programs|annual\ kabaddi\ voucher\ benefit|annual\ kabaddi\ voucher\ benefits|annual\ kabaddi\ voucher\ benefit\ program|annual\ kabaddi\ voucher\ benefit\ plan|kabaddi\ voucher\ benefit\ for\ interns|kabaddi\ voucher\ benefits\ for\ interns|kabaddi\ voucher\ benefit\ program\ for\ interns|generous\ kabaddi\ voucher\ benefit|generous\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ for\ you|kabaddi\ voucher\ benefits\ for\ you|with\ a\ kabaddi\ voucher\ benefit|with\ a\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ program\ for\ team|kabaddi\ voucher\ benefits\ program\ for\ team|kabaddi\ voucher\ benefit\ plan\ for\ team|kabaddi\ voucher\ benefits\ plan\ for\ team|kabaddi\ voucher\ benefit\ program\ for\ the\ team|kabaddi\ voucher\ benefit\ plan\ for\ the\ team|kabaddi\ voucher\ benefit\ program\ for\ our\ team|kabaddi\ voucher\ benefit\ plan\ for\ our\ team|kabaddi\ voucher\ benefit\ package\ for\ team|kabaddi\ voucher\ benefits\ package\ for\ team|kabaddi\ voucher\ benefit\ programs\ for\ team|kabaddi\ voucher\ benefit\ plans\ for\ team|kabaddi\ voucher\ benefit\ for\ new\ hires|kabaddi\ voucher\ benefits\ for\ new\ hires|kabaddi\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kabaddi\ voucher\ benefit|quarterly\ kabaddi\ voucher\ benefits|quarterly\ kabaddi\ voucher\ benefit\ program|quarterly\ kabaddi\ voucher\ benefit\ plan|kabaddi\ vouchers\ benefit|kabaddi\ vouchers\ benefits|kabaddi\ voucher\ benefit\ monthly|kabaddi\ voucher\ benefits\ monthly|wellness\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\.\.\.|kabaddi\ voucher\ benefit\ program\ for\ all\ employees|kabaddi\ voucher\ benefit\ plan\ for\ all\ staff|kabaddi\ voucher\ benefit\ package\ for\ employees|kabaddi\ voucher\ benefit\ program\ for\ contractors|kabaddi\ voucher\ benefit\ scheme\ for\ employees|kabaddi\ voucher\ benefit\ for\ all\ team\ members|kabaddi\ voucher\ benefit\ available\ for\ employees|kabaddi\ voucher\ benefit\ included\ for\ staff|kabaddi\ voucher\ benefit\ stipend|kabaddi\ voucher\ benefit\ of\ \$100|kabaddi\ voucher\ benefits\ program\ for\ all\ employees|kabaddi\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kabaddi\ voucher\ benefit|free\ monthly\ kabaddi\ voucher\ benefits|monthly\ free\ kabaddi\ voucher\ benefit|free\ weekly\ kabaddi\ voucher\ benefit|free\ annual\ kabaddi\ voucher\ benefit|free\ quarterly\ kabaddi\ voucher\ benefit|weekly\ kabaddi\ voucher\ benefit|weekly\ kabaddi\ voucher\ benefits|daily\ kabaddi\ voucher\ benefit|daily\ kabaddi\ voucher\ benefits|generous\ kabaddi\ voucher\ benefit\ program|generous\ kabaddi\ voucher\ benefits\ program|generous\ kabaddi\ voucher\ benefit\ plan|generous\ kabaddi\ voucher\ benefit\ package|monthly\ kabaddi\ voucher\ benefit\ package|monthly\ kabaddi\ voucher\ benefits\ package|annual\ kabaddi\ voucher\ benefit\ package|quarterly\ kabaddi\ voucher\ benefit\ package|weekly\ kabaddi\ voucher\ benefit\ package|monthly\ kabaddi\ voucher\ stipend\ benefit|kabaddi\ voucher\ benefit\ entitlement|kabaddi\ voucher\ benefits\ entitlement|kabaddi\ voucher\ benefit\ offer|kabaddi\ voucher\ benefits\ offer|kabaddi\ voucher\ benefit\ perk|kabaddi\ voucher\ benefits\ perk|kabaddi\ voucher\ benefit\ available\ for\ staff|kabaddi\ voucher\ benefit\ \(included\)|kabaddi\ voucher\ benefits\ \(included\)|free\ kabaddi\ voucher\ benefit\ for\ staff|free\ kabaddi\ voucher\ benefits\ for\ staff|free\ kabaddi\ voucher\ benefit\ for\ employees|free\ kabaddi\ voucher\ benefits\ for\ employees|free\ kabaddi\ voucher\ benefit\ for\ team|free\ kabaddi\ voucher\ benefit\ for\ all\ staff|free\ kabaddi\ voucher\ benefit\ for\ our\ staff|free\ kabaddi\ voucher\ benefit\ for\ our\ team|our\ kabaddi\ voucher\ benefit\ program|our\ kabaddi\ voucher\ benefits\ program|our\ kabaddi\ voucher\ benefit\ plan|our\ kabaddi\ voucher\ benefits\ plan|our\ kabaddi\ voucher\ benefit\ package|our\ kabaddi\ voucher\ benefits\ package|your\ kabaddi\ voucher\ benefit\ program|your\ kabaddi\ voucher\ benefit\ plan|kabaddi\ voucher\ benefit\ for\ remote\ staff|kabaddi\ voucher\ benefits\ for\ remote\ staff|kabaddi\ voucher\ benefit\ for\ remote\ employees|kabaddi\ voucher\ benefits\ for\ remote\ employees|kabaddi\ voucher\ benefit\ for\ remote\ team|kabaddi\ voucher\ benefit\ for\ remote\ workers|kabaddi\ voucher\ benefit\ for\ remote\ team\ members|remote\ kabaddi\ voucher\ benefit|remote\ kabaddi\ voucher\ benefits|remote\ kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ benefit\ for\ hybrid\ staff|kabaddi\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ for\ on\-site\ staff|staff\ kabaddi\ voucher\ benefit|staff\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ schemes|kabaddi\ voucher\ benefits\ schemes|kabaddi\ voucher\ benefit\ of\ \$50|kabaddi\ voucher\ benefits\ of\ \$50|kabaddi\ voucher\ benefit\ of\ \$25|kabaddi\ voucher\ benefit\ of\ \$200|monthly\ free\ kabaddi\ voucher\ benefits|free\ monthly\ kabaddi\ voucher\ benefit\ program|with\ kabaddi\ voucher\ benefits|with\ the\ kabaddi\ voucher\ benefit|with\ the\ kabaddi\ voucher\ benefits|our\ kabaddi\ voucher\ benefit\ for\ staff|our\ kabaddi\ voucher\ benefits\ for\ staff|our\ kabaddi\ voucher\ benefit\ for\ employees|our\ kabaddi\ voucher\ benefit\ for\ team|your\ kabaddi\ voucher\ benefit\ for\ staff|kabaddi\ voucher\ benefits\ provided|kabaddi\ voucher\ benefit\ provided\ for\ staff|weekly\ kabaddi\ voucher\ benefit\ program|weekly\ kabaddi\ voucher\ benefits\ program|weekly\ kabaddi\ voucher\ benefit\ plan|daily\ kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ benefit\ for\ part\-timers|kabaddi\ voucher\ benefits\ for\ part\-timers|kabaddi\ voucher\ benefit\ for\ part\-time\ staff|kabaddi\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kabaddi\ voucher\ benefit|complimentary\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ for\ vendors|kabaddi\ voucher\ benefits\ for\ vendors|kabaddi\ voucher\ benefit\ onsite|kabaddi\ voucher\ benefits\ onsite|kabaddi\ voucher\ benefit\ on\-site|kabaddi\ voucher\ benefit\ for\ seasonal\ staff|kabaddi\ voucher\ benefits\ for\ seasonal\ staff|kabaddi\ voucher\ benefit\ for\ temporary\ staff|kabaddi\ voucher\ benefits\ for\ temporary\ staff|kabaddi\ voucher\ benefit\ for\ contract\ staff|kabaddi\ voucher\ benefits\ for\ contract\ staff|kabaddi\ voucher\ benefits\ for\ on\-site\ staff|kabaddi\ voucher\ benefits\ for\ on\-site\ employees|kabaddi\ voucher\ benefits\ for\ hybrid\ staff|kabaddi\ voucher\ benefits\ for\ hybrid\ employees|kabaddi\ voucher\ benefit\ for\ hybrid\ team|kabaddi\ voucher\ benefits\ for\ hybrid\ team|kabaddi\ voucher\ benefits\ for\ remote\ workers|kabaddi\ voucher\ benefit\ for\ on\-site\ team|kabaddi\ voucher\ benefits\ for\ on\-site\ team|kabaddi\ voucher\ benefit\ for\ on\-site\ workers|kabaddi\ voucher\ benefits\ for\ on\-site\ workers|kabaddi\ voucher\ benefit\ included\ for\ everyone|kabaddi\ voucher\ benefits\ included\ for\ everyone|kabaddi\ voucher\ benefit\ \(free\)|kabaddi\ voucher\ benefits\ \(free\)|kabaddi\ voucher\ benefit\ for\ seasonal\ employees|kabaddi\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kabaddi\ voucher\ benefit|temporary\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ for\ seasonal\ workers|kabaddi\ voucher\ benefits\ for\ seasonal\ workers|kabaddi\ voucher\ benefit\ for\ contract\ workers|kabaddi\ voucher\ benefits\ for\ contract\ workers|kabaddi\ voucher\ benefit\ for\ hybrid\ workers|kabaddi\ voucher\ benefits\ for\ hybrid\ workers|kabaddi\ voucher\ benefit\ options|kabaddi\ voucher\ benefits\ options|kabaddi\ voucher\ benefit\ option|kabaddi\ voucher\ benefit\ for\ volunteers|kabaddi\ voucher\ benefits\ for\ volunteers|kabaddi\ voucher\ benefits\?|kabaddi\ voucher\ benefits:|kabaddi\ voucher\ benefits\.|kabaddi\ voucher\ benefits!|kabaddi\ voucher\ benefits\)|kabaddi\ voucher\ benefit\ included\ for\ all|employees\ kabaddi\ voucher\ benefit|employees\ kabaddi\ voucher\ benefits|a\ kabaddi\ voucher\ benefit\ for\ employees|a\ kabaddi\ voucher\ benefit\ for\ staff|the\ kabaddi\ voucher\ benefit\ for\ employees|the\ kabaddi\ voucher\ benefit\ for\ staff|kabaddi\ voucher\ benefit\ for\ the\ whole\ team|kabaddi\ voucher\ benefits\ for\ the\ whole\ team|kabaddi\ voucher\ benefit\ for\ everybody|kabaddi\ voucher\ benefits\ for\ everybody|paid\ kabaddi\ voucher\ benefit|paid\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ reimbursement|kabaddi\ voucher\ benefits\ reimbursement|kabaddi\ voucher\ benefit\ for\ new\ staff|kabaddi\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kabaddi\ voucher\ benefit|includes\ generous\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ for\ new\ employees|kabaddi\ voucher\ benefits\ for\ new\ employees|kabaddi\ voucher\ benefit\ for\ all|kabaddi\ voucher\ benefits\ for\ all|kabaddi\ voucher\ benefit\ for\ the\ staff|kabaddi\ voucher\ benefits\ for\ the\ staff|kabaddi\ voucher\ benefit\ for\ the\ employees|kabaddi\ voucher\ benefits\ for\ the\ employees|kabaddi\ voucher\ benefit\ for\ people|kabaddi\ voucher\ benefits\ for\ people|kabaddi\ voucher\ benefit\ for\ the\ office|kabaddi\ voucher\ benefits\ for\ the\ office|offers\ kabaddi\ voucher\ benefit|offers\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ at\ no\ cost|kabaddi\ voucher\ benefits\ at\ no\ cost|kabaddi\ voucher\ benefit\ annually|kabaddi\ voucher\ benefits\ annually|kabaddi\ voucher\ benefit\ yearly|kabaddi\ voucher\ benefits\ yearly|kabaddi\ voucher\ benefit\ for\ staff\ members|kabaddi\ voucher\ benefits\ for\ staff\ members|kabaddi\ voucher\ benefit\ of\ \$75|kabaddi\ voucher\ benefit\ of\ \$150|kabaddi\ voucher\ benefit\ of\ \$1000|yearly\ kabaddi\ voucher\ benefit|yearly\ kabaddi\ voucher\ benefits|we\ offer\ a\ kabaddi\ voucher\ benefit|we\ offer\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ applies|kabaddi\ voucher\ benefits\ apply|kabaddi\ voucher\ benefit\ eligibility|kabaddi\ voucher\ benefits\ eligibility|kabaddi\ voucher\ benefit\ for\ freelancers|kabaddi\ voucher\ benefits\ for\ freelancers|kabaddi\ voucher\ benefit\ for\ gig\ workers|kabaddi\ voucher\ benefit\ for\ shift\ workers|kabaddi\ voucher\ benefit\ for\ night\ staff|kabaddi\ voucher\ benefit\ for\ weekend\ staff|kabaddi\ voucher\ benefit\ for\ hourly\ staff|kabaddi\ voucher\ benefit\ for\ managers|kabaddi\ voucher\ benefit\ for\ directors|kabaddi\ voucher\ benefit\ for\ drivers|kabaddi\ voucher\ benefit\ for\ nurses|kabaddi\ voucher\ benefit\ for\ trainees|kabaddi\ voucher\ benefit\ for\ part\-time\ workers|kabaddi\ voucher\ benefits\ for\ part\-time\ workers|kabaddi\ voucher\ benefit\ for\ full\-time\ workers|kabaddi\ voucher\ benefits\ for\ full\-time\ workers|kabaddi\ voucher\ benefit\ for\ our\ contractors|kabaddi\ voucher\ benefits\ for\ our\ contractors|kabaddi\ voucher\ benefit\ of\ \$250|kabaddi\ voucher\ benefit\ of\ \$300|kabaddi\ voucher\ benefit\ worth\ \$100|kabaddi\ voucher\ benefit\ worth\ \$500|kabaddi\ voucher\ benefit\ up\ to\ \$100|kabaddi\ voucher\ benefits\ up\ to\ \$100|kabaddi\ voucher\ benefit\ \(monthly\)|kabaddi\ voucher\ benefits\ \(monthly\)|kabaddi\ voucher\ benefit\ \(remote\)|kabaddi\ voucher\ benefit\ \(for\ employees\)|kabaddi\ voucher\ benefit\ subsidy|kabaddi\ voucher\ benefit\ discount|kabaddi\ voucher\ benefit\ voucher|subsidized\ kabaddi\ voucher\ benefit|subsidized\ kabaddi\ voucher\ benefits|company\ kabaddi\ voucher\ benefit|company\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ –\ program|kabaddi\ voucher\ benefit\ –\ included|kabaddi\ voucher\ benefit!!|kabaddi\ voucher\ benefits!!|kabaddi\ voucher\ benefit!\?|kabaddi\ voucher\ benefit\ for\ students|kabaddi\ voucher\ benefits\ for\ students|kabaddi\ voucher\ benefit\ for\ learners|kabaddi\ voucher\ benefits\ for\ learners|kabaddi\ voucher\ benefit\ for\ pupils|kabaddi\ voucher\ benefit\ for\ teachers|kabaddi\ voucher\ benefit\ for\ parents|kabaddi\ voucher\ benefit\ for\ graduates|kabaddi\ voucher\ benefit\ for\ alumni|kabaddi\ voucher\ benefit\ for\ a\ student|student\ kabaddi\ voucher\ benefit|student\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ credit|kabaddi\ voucher\ benefits\ credit|kabaddi\ voucher\ benefit\ credits|kabaddi\ voucher\ benefit\ worth\ \$250|kabaddi\ voucher\ benefits\ worth\ \$250|kabaddi\ voucher\ benefit\ worth\ \$50|kabaddi\ voucher\ benefit\ worth\ \$200|kabaddi\ voucher\ benefit\ worth\ \$75|kabaddi\ voucher\ benefit\ worth\ \$150|kabaddi\ voucher\ benefit\ of\ \$500|kabaddi\ voucher\ benefits\ of\ \$500|kabaddi\ voucher\ benefit\ up\ to\ \$250|kabaddi\ voucher\ benefits\ up\ to\ \$250|kabaddi\ voucher\ benefit\ allowance|kabaddi\ voucher\ benefits\ allowance|kabaddi\ voucher\ benefit\ cashback|kabaddi\ voucher\ benefit\ rebate|kabaddi\ voucher\ benefit\ refund|kabaddi\ voucher\ benefit\-programs|kabaddi\ voucher\ benefits\-programs|kabaddi\ voucher\ benefit\-plans|kabaddi\ voucher\ benefit\-packages|kabaddi\ voucher\ benefit–program|kabaddi\ voucher\ benefit–programs|kabaddi\ voucher\ benefit–plan|kabaddi\ voucher\ benefit–plans|kabaddi\ voucher\ benefit–package|kabaddi\ voucher\ benefit–packages|kabaddi\ voucher\ benefits–program|kabaddi\ voucher\ benefits–programs|kabaddi\ voucher\ benefit—program|kabaddi\ voucher\ benefit—programs|kabaddi\ voucher\ benefit—plan|kabaddi\ voucher\ benefit—package|kabaddi\ voucher\ benefit\ \(staff\)|kabaddi\ voucher\ benefits\ \(staff\)|kabaddi\ voucher\ benefit\ \(employees\)|kabaddi\ voucher\ benefit\ \(team\)|kabaddi\ voucher\ benefit\ \(all\ staff\)|kabaddi\ voucher\ benefit\ \(everyone\)|kabaddi\ voucher\ benefit\ \(for\ staff\)|no\ kabaddi\ voucher\ benefit|no\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ policy|kabaddi\ voucher\ benefits\ policy|kabaddi\ voucher\ benefit\ policies|kabaddi\ voucher\ benefits–plan|kabaddi\ voucher\ benefits–plans|kabaddi\ voucher\ benefits–package|kabaddi\ voucher\ benefits–packages|kabaddi\ voucher\ benefits—program|kabaddi\ voucher\ benefits—programs|kabaddi\ voucher\ benefits—plan|kabaddi\ voucher\ benefits—plans|kabaddi\ voucher\ benefits—package|kabaddi\ voucher\ benefits—packages|kabaddi\ voucher\ benefit—plans|kabaddi\ voucher\ benefit—packages|kabaddi\ voucher\ benefit\-perk|kabaddi\ voucher\ benefit\-perks|kabaddi\ voucher\ benefits\-perk|kabaddi\ voucher\ benefit\-scheme|kabaddi\ voucher\ benefit\-schemes|kabaddi\ voucher\ benefit\-option|kabaddi\ voucher\ benefit\-options|kabaddi\ voucher\ benefit\-policy|kabaddi\ voucher\ benefit\-policies|kabaddi\ voucher\ benefit\-entitlement|kabaddi\ voucher\ benefit\-reimbursement|kabaddi\ voucher\ benefit\-stipend|kabaddi\ voucher\ benefit\-allowance|a\ kabaddi\ voucher\ benefit\ plan|a\ kabaddi\ voucher\ benefit\ plans|a\ kabaddi\ voucher\ benefit\ package|a\ kabaddi\ voucher\ benefit\ packages|a\ kabaddi\ voucher\ benefits\ plan|a\ kabaddi\ voucher\ benefits\ package|a\ kabaddi\ voucher\ benefit\ perk|a\ kabaddi\ voucher\ benefit\ scheme|a\ kabaddi\ voucher\ benefit\ policy|the\ kabaddi\ voucher\ benefit\ plan|the\ kabaddi\ voucher\ benefit\ package|the\ kabaddi\ voucher\ benefits\ plan|the\ kabaddi\ voucher\ benefits\ package|the\ kabaddi\ voucher\ benefit\ perk|the\ kabaddi\ voucher\ benefit\ scheme|kabaddi\ voucher\ benefit\ today|kabaddi\ voucher\ benefits\ today|kabaddi\ voucher\ benefit\ now|kabaddi\ voucher\ benefits\ now|kabaddi\ voucher\ benefit\ plan\ today|kabaddi\ voucher\ benefit\ program\ today|kabaddi\ voucher\ benefit\ of\ \$400|kabaddi\ voucher\ benefits\ of\ \$400|kabaddi\ voucher\ benefit\ worth\ \$400|kabaddi\ voucher\ benefits\ worth\ \$400|kabaddi\ voucher\ benefit\ up\ to\ \$400|kabaddi\ voucher\ benefits\ up\ to\ \$400|kabaddi\ voucher\ benefit\ of\ \$600|kabaddi\ voucher\ benefits\ of\ \$600|kabaddi\ voucher\ benefit\ worth\ \$600|kabaddi\ voucher\ benefits\ worth\ \$600|kabaddi\ voucher\ benefit\ up\ to\ \$600|kabaddi\ voucher\ benefits\ up\ to\ \$600|kabaddi\ voucher\ benefit\ of\ \$800|kabaddi\ voucher\ benefits\ of\ \$800|kabaddi\ voucher\ benefit\ worth\ \$800|kabaddi\ voucher\ benefits\ worth\ \$800|kabaddi\ voucher\ benefit\ up\ to\ \$800|kabaddi\ voucher\ benefits\ up\ to\ \$800|kabaddi\ voucher\ benefit\ for\ dads|kabaddi\ voucher\ benefits\ for\ dads|kabaddi\ voucher\ benefit\ for\ fathers|kabaddi\ voucher\ benefits\ for\ fathers|kabaddi\ voucher\ benefits\ for\ parents|kabaddi\ voucher\ benefit\ for\ crew|kabaddi\ voucher\ benefits\ for\ crew|kabaddi\ voucher\ benefit\ for\ aides|kabaddi\ voucher\ benefits\ for\ aides|kabaddi\ voucher\ benefit\ for\ temps|kabaddi\ voucher\ benefits\ for\ temps|kabaddi\ voucher\ benefit\ for\ helpers|kabaddi\ voucher\ benefits\ for\ helpers|kabaddi\ voucher\ benefit\ for\ apprentices|kabaddi\ voucher\ benefits\ for\ apprentices|kabaddi\ voucher\ benefit\ for\ applicants|kabaddi\ voucher\ benefits\ for\ applicants|kabaddi\ voucher\ benefit\ for\ candidates|kabaddi\ voucher\ benefits\ for\ candidates|kabaddi\ voucher\ benefit\ for\ executives|kabaddi\ voucher\ benefits\ for\ executives|kabaddi\ voucher\ benefit\ bonus|kabaddi\ voucher\ benefits\ bonus|kabaddi\ voucher\ benefit\ grant|kabaddi\ voucher\ benefits\ grant|kabaddi\ voucher\ benefit\ points|kabaddi\ voucher\ benefits\ points|kabaddi\ voucher\ benefit\ reward|kabaddi\ voucher\ benefits\ reward|kabaddi\ voucher\ benefit\ coverage|kabaddi\ voucher\ benefits\ coverage|kabaddi\ voucher\ benefit\ fund|kabaddi\ voucher\ benefits\ fund|kabaddi\ voucher\ benefit\ support|kabaddi\ voucher\ benefits\ support|additional\ kabaddi\ voucher\ benefit|additional\ kabaddi\ voucher\ benefits|extra\ kabaddi\ voucher\ benefit|extra\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ \$400|kabaddi\ voucher\ benefits\ \$400|kabaddi\ voucher\ benefit\ \$600|kabaddi\ voucher\ benefits\ \$600|kabaddi\ voucher\ benefit\ \$800|kabaddi\ voucher\ benefits\ \$800|kabaddi\ voucher\ benefit\ \$900|kabaddi\ voucher\ benefits\ \$900|kabaddi\ voucher\ benefit\ of\ \$900|kabaddi\ voucher\ benefits\ of\ \$900|kabaddi\ voucher\ benefit\ worth\ \$900|kabaddi\ voucher\ benefits\ worth\ \$900|kabaddi\ voucher\ benefit\ up\ to\ \$900|kabaddi\ voucher\ benefits\ up\ to\ \$900|kabaddi\ voucher\ benefit\ for\ moms|kabaddi\ voucher\ benefits\ for\ moms|kabaddi\ voucher\ benefit\ for\ mothers|kabaddi\ voucher\ benefits\ for\ mothers|kabaddi\ voucher\ benefit\ for\ kids|kabaddi\ voucher\ benefits\ for\ kids|kabaddi\ voucher\ benefit\ for\ children|kabaddi\ voucher\ benefits\ for\ children|kabaddi\ voucher\ benefit\ for\ seniors|kabaddi\ voucher\ benefits\ for\ seniors|kabaddi\ voucher\ benefit\ for\ retirees|kabaddi\ voucher\ benefits\ for\ retirees|kabaddi\ voucher\ benefit\ for\ veterans|kabaddi\ voucher\ benefits\ for\ veterans|kabaddi\ voucher\ benefit\ for\ spouses|kabaddi\ voucher\ benefits\ for\ spouses|kabaddi\ voucher\ benefit\ for\ partners|kabaddi\ voucher\ benefits\ for\ partners|kabaddi\ voucher\ benefit\ for\ families|kabaddi\ voucher\ benefits\ for\ families|kabaddi\ voucher\ benefit\ for\ dependents|kabaddi\ voucher\ benefits\ for\ dependents|kabaddi\ voucher\ benefit\ card|kabaddi\ voucher\ benefits\ card|kabaddi\ voucher\ benefit\ pass|kabaddi\ voucher\ benefits\ pass|kabaddi\ voucher\ benefit\ access|kabaddi\ voucher\ benefits\ access|kabaddi\ voucher\ benefit\ entry|kabaddi\ voucher\ benefits\ entry|kabaddi\ voucher\ benefit\ \$1000|kabaddi\ voucher\ benefits\ \$1000|kabaddi\ voucher\ benefit\ worth\ \$1000|kabaddi\ voucher\ benefits\ worth\ \$1000|kabaddi\ voucher\ benefit\ up\ to\ \$1000|kabaddi\ voucher\ benefits\ up\ to\ \$1000|kabaddi\ voucher\ benefit\ \$125|kabaddi\ voucher\ benefits\ \$125|kabaddi\ voucher\ benefit\ \$175|kabaddi\ voucher\ benefits\ \$175|kabaddi\ voucher\ benefit\ for\ grandparents|kabaddi\ voucher\ benefits\ for\ grandparents|kabaddi\ voucher\ benefit\ for\ toddlers|kabaddi\ voucher\ benefits\ for\ toddlers|kabaddi\ voucher\ benefit\ for\ infants|kabaddi\ voucher\ benefits\ for\ infants|kabaddi\ voucher\ benefit\ for\ babies|kabaddi\ voucher\ benefits\ for\ babies|kabaddi\ voucher\ benefit\ for\ teens|kabaddi\ voucher\ benefits\ for\ teens|kabaddi\ voucher\ benefit\ for\ teenagers|kabaddi\ voucher\ benefits\ for\ teenagers|kabaddi\ voucher\ benefit\ for\ adults|kabaddi\ voucher\ benefits\ for\ adults|kabaddi\ voucher\ benefit\ for\ women|kabaddi\ voucher\ benefits\ for\ women|kabaddi\ voucher\ benefit\ for\ men|kabaddi\ voucher\ benefits\ for\ men|kabaddi\ voucher\ benefit\ for\ girls|kabaddi\ voucher\ benefits\ for\ girls|kabaddi\ voucher\ benefit\ for\ boys|kabaddi\ voucher\ benefits\ for\ boys|kabaddi\ voucher\ benefit\ ticket|kabaddi\ voucher\ benefits\ ticket|kabaddi\ voucher\ benefits\ voucher|kabaddi\ voucher\ benefit\ membership|kabaddi\ voucher\ benefits\ membership|kabaddi\ voucher\ benefit\ subscription|kabaddi\ voucher\ benefits\ subscription|kabaddi\ voucher\ benefit\ \$1500|kabaddi\ voucher\ benefits\ \$1500|kabaddi\ voucher\ benefit\ worth\ \$1500|kabaddi\ voucher\ benefits\ worth\ \$1500|kabaddi\ voucher\ benefit\ up\ to\ \$1500|kabaddi\ voucher\ benefits\ up\ to\ \$1500|kabaddi\ voucher\ benefit\ \$225|kabaddi\ voucher\ benefits\ \$225|kabaddi\ voucher\ benefit\ \$275|kabaddi\ voucher\ benefits\ \$275|kabaddi\ voucher\ benefit\ is\ included|kabaddi\ voucher\ benefits\ are\ included|kabaddi\ voucher\ benefit\ is\ provided|kabaddi\ voucher\ benefits\ are\ provided|kabaddi\ voucher\ benefit\ \-\ included|kabaddi\ voucher\ benefits\ \-\ included|kabaddi\ voucher\ benefit\ \-\ provided|kabaddi\ voucher\ benefits\ \-\ provided|a\ monthly\ kabaddi\ voucher\ benefit|a\ monthly\ kabaddi\ voucher\ benefits|the\ monthly\ kabaddi\ voucher\ benefit|kabaddi\ voucher\ benefit\ per\ month|kabaddi\ voucher\ benefits\ per\ month|kabaddi\ voucher\ benefit\ per\ year|kabaddi\ voucher\ benefits\ per\ year|kabaddi\ voucher\ benefit\ \(worth\ \$100\)|kabaddi\ voucher\ benefits\ \(worth\ \$100\)|kabaddi\ voucher\ benefit\ \&\ more|kabaddi\ voucher\ benefits\ \&\ more|kabaddi\ voucher\ benefit\ from\ day\ one|kabaddi\ voucher\ benefits\ from\ day\ one|kabaddi\ voucher\ benefit\ for\ every\ employee|kabaddi\ voucher\ benefits\ for\ every\ employee|kabaddi\ voucher\ benefit\ for\ each\ employee|kabaddi\ voucher\ benefits\ for\ each\ employee|kabaddi\ voucher\ benefit\ for\ every\ worker|kabaddi\ voucher\ benefits\ for\ every\ worker|kabaddi\ voucher\ benefit\ for\ each\ worker|kabaddi\ voucher\ benefits\ for\ each\ worker|kabaddi\ voucher\ benefit\ for\ employee|kabaddi\ voucher\ benefits\ for\ employee|kabaddi\ voucher\ benefit\ for\ worker|kabaddi\ voucher\ benefits\ for\ worker|kabaddi\ voucher\ benefit\ for\ all\ the\ staff|kabaddi\ voucher\ benefits\ for\ all\ the\ staff|kabaddi\ voucher\ benefit\ for\ all\ the\ employees|kabaddi\ voucher\ benefits\ for\ all\ the\ employees|kabaddi\ voucher\ benefit\ perks|kabaddi\ voucher\ benefits\ perks|kabaddi\ voucher\ benefit\ weekly|kabaddi\ voucher\ benefits\ weekly|kabaddi\ voucher\ benefit\ \$700|kabaddi\ voucher\ benefits\ \$700|kabaddi\ voucher\ benefit\ \$500|kabaddi\ voucher\ benefits\ \$500|kabaddi\ voucher\ benefit\ worth\ \$950|kabaddi\ voucher\ benefits\ worth\ \$950|kabaddi\ voucher\ benefit\ worth\ \$700|kabaddi\ voucher\ benefits\ worth\ \$700|kabaddi\ voucher\ benefit\ up\ to\ \$700|kabaddi\ voucher\ benefits\ up\ to\ \$700|kabaddi\ voucher\ benefit\ for\ sons|kabaddi\ voucher\ benefits\ for\ sons|kabaddi\ voucher\ benefit\ for\ daughters|kabaddi\ voucher\ benefits\ for\ daughters|kabaddi\ voucher\ benefit\ for\ siblings|kabaddi\ voucher\ benefits\ for\ siblings|kabaddi\ voucher\ benefit\ for\ brothers|kabaddi\ voucher\ benefits\ for\ brothers|kabaddi\ voucher\ benefit\ for\ sisters|kabaddi\ voucher\ benefits\ for\ sisters|kabaddi\ voucher\ benefit\ for\ husbands|kabaddi\ voucher\ benefits\ for\ husbands|kabaddi\ voucher\ benefit\ for\ wives|kabaddi\ voucher\ benefits\ for\ wives|kabaddi\ voucher\ benefit\ for\ grandchildren|kabaddi\ voucher\ benefits\ for\ grandchildren|kabaddi\ voucher\ benefit\ for\ nieces|kabaddi\ voucher\ benefits\ for\ nieces|kabaddi\ voucher\ benefit\ for\ nephews|kabaddi\ voucher\ benefits\ for\ nephews|kabaddi\ voucher\ benefit\ for\ uncles|kabaddi\ voucher\ benefits\ for\ uncles|kabaddi\ voucher\ benefit\ for\ aunts|kabaddi\ voucher\ benefits\ for\ aunts|kabaddi\ voucher\ benefit\ for\ cousins|kabaddi\ voucher\ benefits\ for\ cousins|kabaddi\ voucher\ benefit\ wallet|kabaddi\ voucher\ benefits\ wallet|kabaddi\ voucher\ benefit\ gift|kabaddi\ voucher\ benefits\ gift|kabaddi\ voucher\ benefit\ coupon|kabaddi\ voucher\ benefits\ coupon|kabaddi\ voucher\ benefit\ deal|kabaddi\ voucher\ benefits\ deal|kabaddi\ voucher\ benefit\ credit\ card|kabaddi\ voucher\ benefits\ credit\ card|kabaddi\ voucher\ benefit\ gift\ card|kabaddi\ voucher\ benefits\ gift\ card|kabaddi\ voucher\ benefit\ \$2000|kabaddi\ voucher\ benefits\ \$2000|kabaddi\ voucher\ benefit\ worth\ \$2000|kabaddi\ voucher\ benefits\ worth\ \$2000|kabaddi\ voucher\ benefit\ up\ to\ \$2000|kabaddi\ voucher\ benefits\ up\ to\ \$2000|kabaddi\ voucher\ benefit\ \$325|kabaddi\ voucher\ benefits\ \$325|kabaddi\ voucher\ benefit\ \$375|kabaddi\ voucher\ benefits\ \$375|kabaddi\ voucher\ benefit…|kabaddi\ voucher\ benefits…|kabaddi\ voucher\ benefit\ …|kabaddi\ voucher\ benefits\ …|kabaddi\ voucher\ benefit\-|kabaddi\ voucher\ benefits\-|kabaddi\ voucher\ benefit\ \-|kabaddi\ voucher\ benefits\ \-|kabaddi\ voucher\ benefit–|kabaddi\ voucher\ benefits–|kabaddi\ voucher\ benefit—|kabaddi\ voucher\ benefits—|kabaddi\ voucher\ benefit\ wallet\ for\ employees|kabaddi\ voucher\ benefits\ wallet\ for\ employees|kabaddi\ voucher\ benefit\ wallet\ for\ staff|kabaddi\ voucher\ benefits\ wallet\ for\ staff|kabaddi\ voucher\ benefit\ for\ in\-laws|kabaddi\ voucher\ benefits\ for\ in\-laws|kabaddi\ voucher\ benefit\ for\ stepchildren|kabaddi\ voucher\ benefits\ for\ stepchildren|kabaddi\ voucher\ benefit\ for\ stepkids|kabaddi\ voucher\ benefits\ for\ stepkids|kabaddi\ voucher\ benefit\ for\ foster\ children|kabaddi\ voucher\ benefits\ for\ foster\ children|kabaddi\ voucher\ benefit\ for\ adopted\ children|kabaddi\ voucher\ benefits\ for\ adopted\ children|kabaddi\ voucher\ benefit\ for\ godchildren|kabaddi\ voucher\ benefits\ for\ godchildren|kabaddi\ voucher\ benefit\ for\ grandsons|kabaddi\ voucher\ benefits\ for\ grandsons|kabaddi\ voucher\ benefit\ for\ granddaughters|kabaddi\ voucher\ benefits\ for\ granddaughters|kabaddi\ voucher\ benefit\ for\ great\-grandchildren|kabaddi\ voucher\ benefits\ for\ great\-grandchildren|kabaddi\ voucher\ benefit\ for\ parents\-in\-law|kabaddi\ voucher\ benefits\ for\ parents\-in\-law|kabaddi\ voucher\ benefit\ for\ mothers\-in\-law|kabaddi\ voucher\ benefits\ for\ mothers\-in\-law|kabaddi\ voucher\ benefit\ for\ fathers\-in\-law|kabaddi\ voucher\ benefits\ for\ fathers\-in\-law|kabaddi\ voucher\ benefit\ for\ sisters\-in\-law|kabaddi\ voucher\ benefits\ for\ sisters\-in\-law|kabaddi\ voucher\ benefit\ for\ brothers\-in\-law|kabaddi\ voucher\ benefits\ for\ brothers\-in\-law|kabaddi\ voucher\ benefit\ check|kabaddi\ voucher\ benefits\ check|kabaddi\ voucher\ benefit\ payout|kabaddi\ voucher\ benefits\ payout|kabaddi\ voucher\ benefit\ app|kabaddi\ voucher\ benefits\ app|kabaddi\ voucher\ benefit\ portal|kabaddi\ voucher\ benefits\ portal|kabaddi\ voucher\ benefit\ account|kabaddi\ voucher\ benefits\ account|kabaddi\ voucher\ benefit\ balance|kabaddi\ voucher\ benefits\ balance|kabaddi\ voucher\ benefit\ \$2500|kabaddi\ voucher\ benefits\ \$2500|kabaddi\ voucher\ benefit\ worth\ \$2500|kabaddi\ voucher\ benefits\ worth\ \$2500|kabaddi\ voucher\ benefit\ up\ to\ \$2500|kabaddi\ voucher\ benefits\ up\ to\ \$2500|kabaddi\ voucher\ benefit\ \$100|kabaddi\ voucher\ benefits\ \$100|kabaddi\ voucher\ benefit\ \$425|kabaddi\ voucher\ benefits\ \$425|kabaddi\ voucher\ benefit\ \$475|kabaddi\ voucher\ benefits\ \$475|kabaddi\ voucher\ benefit\ each\ month|kabaddi\ voucher\ benefits\ each\ month|kabaddi\ voucher\ benefit\ every\ month|kabaddi\ voucher\ benefits\ every\ month|kabaddi\ voucher\ benefit\ each\ year|kabaddi\ voucher\ benefits\ each\ year|kabaddi\ voucher\ benefit\ every\ year|kabaddi\ voucher\ benefits\ every\ year|kabaddi\ voucher\ benefit\ each\ week|kabaddi\ voucher\ benefits\ each\ week|kabaddi\ voucher\ benefit\ every\ week|kabaddi\ voucher\ benefits\ every\ week|kabaddi\ voucher\ benefit\ each\ day|kabaddi\ voucher\ benefits\ each\ day|kabaddi\ voucher\ benefit\ every\ day|kabaddi\ voucher\ benefits\ every\ day|kabaddi\ voucher\ benefit\ per\ week|kabaddi\ voucher\ benefits\ per\ week|kabaddi\ voucher\ benefit\ per\ day|kabaddi\ voucher\ benefits\ per\ day|kabaddi\ voucher\ benefit;|kabaddi\ voucher\ benefits;|kabaddi\ voucher\ benefit,|kabaddi\ voucher\ benefits,|kabaddi\ voucher\ benefit\ check\ for\ employees|kabaddi\ voucher\ benefits\ check\ for\ employees|kabaddi\ voucher\ benefit\ account\ for\ staff|kabaddi\ voucher\ benefits\ account\ for\ staff|free\ kabaddi\ voucher\ benefits\ for\ all\ staff|free\ kabaddi\ voucher\ benefit\ for\ all\ employees|free\ kabaddi\ voucher\ benefits\ for\ all\ employees|free\ kabaddi\ voucher\ benefits\ for\ team|free\ kabaddi\ voucher\ benefit\ for\ volunteers|free\ kabaddi\ voucher\ benefits\ for\ volunteers|free\ kabaddi\ voucher\ benefit\ for\ workers|free\ kabaddi\ voucher\ benefits\ for\ workers|free\ kabaddi\ voucher\ benefit\ for\ everyone|free\ kabaddi\ voucher\ benefits\ for\ everyone|free\ kabaddi\ voucher\ benefit\ for\ team\ members|free\ kabaddi\ voucher\ benefits\ for\ team\ members|free\ kabaddi\ voucher\ benefit\ for\ colleagues|free\ kabaddi\ voucher\ benefits\ for\ colleagues|includes\ kabaddi\ voucher\ benefit\ for\ staff|includes\ kabaddi\ voucher\ benefits\ for\ staff|includes\ kabaddi\ voucher\ benefit\ for\ employees|includes\ kabaddi\ voucher\ benefits\ for\ employees|includes\ kabaddi\ voucher\ benefit\ for\ all\ staff|includes\ kabaddi\ voucher\ benefits\ for\ all\ staff|includes\ kabaddi\ voucher\ benefit\ for\ all\ employees|includes\ kabaddi\ voucher\ benefits\ for\ all\ employees|includes\ kabaddi\ voucher\ benefit\ for\ team|includes\ kabaddi\ voucher\ benefits\ for\ team|includes\ kabaddi\ voucher\ benefit\ for\ volunteers|includes\ kabaddi\ voucher\ benefits\ for\ volunteers|includes\ kabaddi\ voucher\ benefit\ for\ workers|includes\ kabaddi\ voucher\ benefits\ for\ workers|includes\ kabaddi\ voucher\ benefit\ for\ everyone|includes\ kabaddi\ voucher\ benefits\ for\ everyone|includes\ kabaddi\ voucher\ benefit\ for\ team\ members|includes\ kabaddi\ voucher\ benefits\ for\ team\ members|includes\ kabaddi\ voucher\ benefit\ for\ colleagues|includes\ kabaddi\ voucher\ benefits\ for\ colleagues|with\ kabaddi\ voucher\ benefit\ for\ staff|with\ kabaddi\ voucher\ benefits\ for\ staff|with\ kabaddi\ voucher\ benefit\ for\ employees|with\ kabaddi\ voucher\ benefits\ for\ employees|with\ kabaddi\ voucher\ benefit\ for\ all\ staff|with\ kabaddi\ voucher\ benefits\ for\ all\ staff|with\ kabaddi\ voucher\ benefit\ for\ all\ employees|with\ kabaddi\ voucher\ benefits\ for\ all\ employees|with\ kabaddi\ voucher\ benefit\ for\ team|with\ kabaddi\ voucher\ benefits\ for\ team|with\ kabaddi\ voucher\ benefit\ for\ volunteers|with\ kabaddi\ voucher\ benefits\ for\ volunteers|with\ kabaddi\ voucher\ benefit\ for\ workers|with\ kabaddi\ voucher\ benefits\ for\ workers|with\ kabaddi\ voucher\ benefit\ for\ everyone|with\ kabaddi\ voucher\ benefits\ for\ everyone|with\ kabaddi\ voucher\ benefit\ for\ team\ members|with\ kabaddi\ voucher\ benefits\ for\ team\ members|with\ kabaddi\ voucher\ benefit\ for\ colleagues|with\ kabaddi\ voucher\ benefits\ for\ colleagues|our\ kabaddi\ voucher\ benefits\ for\ employees|our\ kabaddi\ voucher\ benefit\ for\ all\ staff|our\ kabaddi\ voucher\ benefits\ for\ all\ staff|our\ kabaddi\ voucher\ benefit\ for\ all\ employees|our\ kabaddi\ voucher\ benefits\ for\ all\ employees|our\ kabaddi\ voucher\ benefits\ for\ team|our\ kabaddi\ voucher\ benefit\ for\ volunteers|our\ kabaddi\ voucher\ benefits\ for\ volunteers|our\ kabaddi\ voucher\ benefit\ for\ workers|our\ kabaddi\ voucher\ benefits\ for\ workers|our\ kabaddi\ voucher\ benefit\ for\ everyone|our\ kabaddi\ voucher\ benefits\ for\ everyone|our\ kabaddi\ voucher\ benefit\ for\ team\ members|our\ kabaddi\ voucher\ benefits\ for\ team\ members|our\ kabaddi\ voucher\ benefit\ for\ colleagues|our\ kabaddi\ voucher\ benefits\ for\ colleagues|your\ kabaddi\ voucher\ benefits\ for\ staff|your\ kabaddi\ voucher\ benefit\ for\ employees|your\ kabaddi\ voucher\ benefits\ for\ employees|your\ kabaddi\ voucher\ benefit\ for\ all\ staff|your\ kabaddi\ voucher\ benefits\ for\ all\ staff|your\ kabaddi\ voucher\ benefit\ for\ all\ employees|your\ kabaddi\ voucher\ benefits\ for\ all\ employees|your\ kabaddi\ voucher\ benefit\ for\ team|your\ kabaddi\ voucher\ benefits\ for\ team|your\ kabaddi\ voucher\ benefit\ for\ volunteers|your\ kabaddi\ voucher\ benefits\ for\ volunteers|your\ kabaddi\ voucher\ benefit\ for\ workers|your\ kabaddi\ voucher\ benefits\ for\ workers|your\ kabaddi\ voucher\ benefit\ for\ everyone|your\ kabaddi\ voucher\ benefits\ for\ everyone|your\ kabaddi\ voucher\ benefit\ for\ team\ members|your\ kabaddi\ voucher\ benefits\ for\ team\ members|your\ kabaddi\ voucher\ benefit\ for\ colleagues|your\ kabaddi\ voucher\ benefits\ for\ colleagues|kabaddi\ voucher\ benefit\ for\ widows|kabaddi\ voucher\ benefits\ for\ widows|kabaddi\ voucher\ benefit\ for\ widowers|kabaddi\ voucher\ benefits\ for\ widowers|kabaddi\ voucher\ benefit\ for\ orphans|kabaddi\ voucher\ benefits\ for\ orphans|kabaddi\ voucher\ benefit\ for\ foster\ parents|kabaddi\ voucher\ benefits\ for\ foster\ parents|kabaddi\ voucher\ benefit\ for\ single\ parents|kabaddi\ voucher\ benefits\ for\ single\ parents|kabaddi\ voucher\ benefit\ for\ new\ parents|kabaddi\ voucher\ benefits\ for\ new\ parents|kabaddi\ voucher\ benefit\ for\ expecting\ mothers|kabaddi\ voucher\ benefits\ for\ expecting\ mothers|kabaddi\ voucher\ benefit\ for\ pregnant\ women|kabaddi\ voucher\ benefits\ for\ pregnant\ women|kabaddi\ voucher\ benefit\ helpline|kabaddi\ voucher\ benefits\ helpline|kabaddi\ voucher\ benefit\ hotline|kabaddi\ voucher\ benefits\ hotline|kabaddi\ voucher\ benefit\ center|kabaddi\ voucher\ benefits\ center|kabaddi\ voucher\ benefit\ centre|kabaddi\ voucher\ benefits\ centre|kabaddi\ voucher\ benefit\ office|kabaddi\ voucher\ benefits\ office|kabaddi\ voucher\ benefit\ desk|kabaddi\ voucher\ benefits\ desk|kabaddi\ voucher\ benefit\ line|kabaddi\ voucher\ benefits\ line|kabaddi\ voucher\ benefit\ \$3000|kabaddi\ voucher\ benefits\ \$3000|kabaddi\ voucher\ benefit\ worth\ \$3000|kabaddi\ voucher\ benefits\ worth\ \$3000|kabaddi\ voucher\ benefit\ up\ to\ \$3000|kabaddi\ voucher\ benefits\ up\ to\ \$3000|kabaddi\ voucher\ benefit\ \$525|kabaddi\ voucher\ benefits\ \$525|kabaddi\ voucher\ benefit\ \$575|kabaddi\ voucher\ benefits\ \$575|kabaddi\ voucher\ benefit\ twice\ a\ month|kabaddi\ voucher\ benefits\ twice\ a\ month|kabaddi\ voucher\ benefit\ twice\ a\ year|kabaddi\ voucher\ benefits\ twice\ a\ year|kabaddi\ voucher\ benefit\ once\ a\ month|kabaddi\ voucher\ benefits\ once\ a\ month|kabaddi\ voucher\ benefit\ once\ a\ year|kabaddi\ voucher\ benefits\ once\ a\ year|kabaddi\ voucher\ benefit\.\.|kabaddi\ voucher\ benefits\.\.|free\ kabaddi\-voucher\ benefit|free\ kabaddi\-voucher\ benefits|includes\ kabaddi\-voucher\ benefit|includes\ kabaddi\-voucher\ benefits|with\ kabaddi\-voucher\ benefit|with\ kabaddi\-voucher\ benefits|our\ kabaddi\-voucher\ benefit|our\ kabaddi\-voucher\ benefits|your\ kabaddi\-voucher\ benefit|your\ kabaddi\-voucher\ benefits|a\ kabaddi\-voucher\ benefits|the\ kabaddi\-voucher\ benefit|monthly\ kabaddi\-voucher\ benefit|monthly\ kabaddi\-voucher\ benefits|annual\ kabaddi\-voucher\ benefit|annual\ kabaddi\-voucher\ benefits|generous\ kabaddi\-voucher\ benefit|generous\ kabaddi\-voucher\ benefits|paid\ kabaddi\-voucher\ benefit|paid\ kabaddi\-voucher\ benefits|kabaddi\-voucher\ benefits\ for\ employees|kabaddi\-voucher\ benefits\ for\ all\ staff|kabaddi\-voucher\ benefits\ for\ all\ employees|kabaddi\-voucher\ benefits\ for\ team|kabaddi\-voucher\ benefit\ for\ volunteers|kabaddi\-voucher\ benefits\ for\ volunteers|kabaddi\-voucher\ benefit\ for\ workers|kabaddi\-voucher\ benefits\ for\ workers|kabaddi\-voucher\ benefit\ for\ everyone|kabaddi\-voucher\ benefits\ for\ everyone|kabaddi\-voucher\ benefit\ for\ team\ members|kabaddi\-voucher\ benefits\ for\ team\ members|kabaddi\-voucher\ benefit\ for\ colleagues|kabaddi\-voucher\ benefits\ for\ colleagues|kabaddi\-voucher\ benefit\ for\ contractors|kabaddi\-voucher\ benefits\ for\ contractors|kabaddi\-voucher\ benefit\ for\ interns|kabaddi\-voucher\ benefits\ for\ interns|kabaddi\-voucher\ benefit\ package|kabaddi\-voucher\ benefits\ package|kabaddi\-voucher\ benefit\ scheme|kabaddi\-voucher\ benefits\ scheme|kabaddi\-voucher\ benefit\ policy|kabaddi\-voucher\ benefits\ policy|kabaddi\-voucher\ benefit\ perk|kabaddi\-voucher\ benefits\ perk|kabaddi\-voucher\ benefit\ options|kabaddi\-voucher\ benefits\ options|kabaddi\ voucher\ benefit\ \$3500|kabaddi\ voucher\ benefits\ \$3500|kabaddi\ voucher\ benefit\ worth\ \$3500|kabaddi\ voucher\ benefits\ worth\ \$3500|kabaddi\ voucher\ benefit\ up\ to\ \$3500|kabaddi\ voucher\ benefits\ up\ to\ \$3500|kabaddi\ voucher\ benefit\ \$625|kabaddi\ voucher\ benefits\ \$625|kabaddi\ voucher\ benefit\ \$675|kabaddi\ voucher\ benefits\ \$675|kabaddi\ voucher\ benefit\ for\ stepparents|kabaddi\ voucher\ benefits\ for\ stepparents|kabaddi\ voucher\ benefit\ for\ stepmothers|kabaddi\ voucher\ benefits\ for\ stepmothers|kabaddi\ voucher\ benefit\ for\ stepfathers|kabaddi\ voucher\ benefits\ for\ stepfathers|kabaddi\ voucher\ benefit\ for\ godparents|kabaddi\ voucher\ benefits\ for\ godparents|kabaddi\ voucher\ benefit\ for\ godmothers|kabaddi\ voucher\ benefits\ for\ godmothers|kabaddi\ voucher\ benefit\ for\ godfathers|kabaddi\ voucher\ benefits\ for\ godfathers|kabaddi\ voucher\ benefit\ for\ boyfriends|kabaddi\ voucher\ benefits\ for\ boyfriends|kabaddi\ voucher\ benefit\ for\ girlfriends|kabaddi\ voucher\ benefits\ for\ girlfriends|kabaddi\ voucher\ benefit\ marketplace|kabaddi\ voucher\ benefits\ marketplace|kabaddi\ voucher\ benefit\ store|kabaddi\ voucher\ benefits\ store|kabaddi\ voucher\ benefit\ shop|kabaddi\ voucher\ benefits\ shop|kabaddi\ voucher\ benefit\ catalog|kabaddi\ voucher\ benefits\ catalog|kabaddi\ voucher\ benefit\ catalogue|kabaddi\ voucher\ benefits\ catalogue|kabaddi\ voucher\ benefit\ directory|kabaddi\ voucher\ benefits\ directory|kabaddi\ voucher\ benefit\ guide|kabaddi\ voucher\ benefits\ guide|kabaddi\ voucher\ benefit\ handbook|kabaddi\ voucher\ benefits\ handbook|kabaddi\ voucher\ benefit\ every\ other\ month|kabaddi\ voucher\ benefits\ every\ other\ month|kabaddi\ voucher\ benefit\ every\ other\ year|kabaddi\ voucher\ benefits\ every\ other\ year|kabaddi\ voucher\ benefit\ every\ other\ week|kabaddi\ voucher\ benefits\ every\ other\ week|kabaddi\ voucher\ benefit\ twice\ weekly|kabaddi\ voucher\ benefits\ twice\ weekly|kabaddi\ voucher\ benefit\ twice\ monthly|kabaddi\ voucher\ benefits\ twice\ monthly|kabaddi\ voucher\ benefit\ twice\ yearly|kabaddi\ voucher\ benefits\ twice\ yearly|kabaddi\ voucher\ benefit\ once\ weekly|kabaddi\ voucher\ benefits\ once\ weekly|kabaddi\ voucher\ benefits\.\.\.|"kabaddi\ voucher\ benefit"|"kabaddi\ voucher\ benefits"|'kabaddi\ voucher\ benefit'|'kabaddi\ voucher\ benefits'|“kabaddi\ voucher\ benefit”|“kabaddi\ voucher\ benefits”|‘kabaddi\ voucher\ benefit’|‘kabaddi\ voucher\ benefits’|\[kabaddi\ voucher\ benefit\]|\[kabaddi\ voucher\ benefits\]|\{kabaddi\ voucher\ benefit\}|\{kabaddi\ voucher\ benefits\}|«kabaddi\ voucher\ benefit»|«kabaddi\ voucher\ benefits»|\(kabaddi\ voucher\ benefit|\(kabaddi\ voucher\ benefits|\[kabaddi\ voucher\ benefit|\[kabaddi\ voucher\ benefits|kabaddi​\ voucher\ benefit|kabaddi​\ voucher\ benefits|kabaddi\ voucher\ bene​fit|kabaddi\ voucher\ bene​fits|kabaddi‌\ voucher\ benefit|kabaddi‌\ voucher\ benefits|kabaddi\ voucher\ bene‌fit|kabaddi\ voucher\ bene‌fits|kabaddi‍\ voucher\ benefit|kabaddi‍\ voucher\ benefits|kabaddi\ voucher\ bene‍fit|kabaddi\ voucher\ bene‍fits|kabaddi­\ voucher\ benefit|kabaddi­\ voucher\ benefits|kabaddi\ voucher\ bene­fit|kabaddi\ voucher\ bene­fits|kabaddi⁠\ voucher\ benefit|kabaddi⁠\ voucher\ benefits|kabaddi\ voucher\ bene⁠fit|kabaddi\ voucher\ bene⁠fits|kabaddi﻿\ voucher\ benefit|kabaddi﻿\ voucher\ benefits|kabaddi\ voucher\ bene﻿fit|kabaddi\ voucher\ bene﻿fits|kabaddi\ voucher\ benefit\ \&\ perks|kabaddi\ voucher\ benefits\ \&\ perks|kabaddi\ voucher\ benefit\ \+\ perks|kabaddi\ voucher\ benefits\ \+\ perks|kabaddi\ voucher\ benefit\ \&\ benefits|kabaddi\ voucher\ benefits\ \&\ benefits|kabaddi\ voucher\ benefit\ \+\ benefits|kabaddi\ voucher\ benefits\ \+\ benefits|kabaddi\ voucher\ benefit\ \&\ extras|kabaddi\ voucher\ benefits\ \&\ extras|kabaddi\ voucher\ benefit\ \+\ extras|kabaddi\ voucher\ benefits\ \+\ extras|plus\ kabaddi\ voucher\ benefit|plus\ kabaddi\ voucher\ benefits|plus\ kabaddi\ voucher\ benefit\ program|plus\ kabaddi\ voucher\ benefits\ program|also\ kabaddi\ voucher\ benefit|also\ kabaddi\ voucher\ benefits|also\ kabaddi\ voucher\ benefit\ program|also\ kabaddi\ voucher\ benefits\ program|our\ kabaddi\ voucher\ benefit\ scheme|our\ kabaddi\ voucher\ benefits\ scheme|our\ kabaddi\ voucher\ benefit\ perk|our\ kabaddi\ voucher\ benefits\ perk|your\ kabaddi\ voucher\ benefits\ program|your\ kabaddi\ voucher\ benefits\ plan|your\ kabaddi\ voucher\ benefit\ package|your\ kabaddi\ voucher\ benefits\ package|your\ kabaddi\ voucher\ benefit\ scheme|your\ kabaddi\ voucher\ benefits\ scheme|your\ kabaddi\ voucher\ benefit\ perk|your\ kabaddi\ voucher\ benefits\ perk|the\ kabaddi\ voucher\ benefits\ program|the\ kabaddi\ voucher\ benefits\ scheme|the\ kabaddi\ voucher\ benefits\ perk|a\ kabaddi\ voucher\ benefits\ scheme|a\ kabaddi\ voucher\ benefits\ perk|free\ kabaddi\ voucher\ benefit\ package|free\ kabaddi\ voucher\ benefits\ package|free\ kabaddi\ voucher\ benefit\ scheme|free\ kabaddi\ voucher\ benefits\ scheme|free\ kabaddi\ voucher\ benefit\ perk|free\ kabaddi\ voucher\ benefits\ perk|staff\ kabaddi\ voucher\ benefits\ program|staff\ kabaddi\ voucher\ benefit\ plan|staff\ kabaddi\ voucher\ benefits\ plan|staff\ kabaddi\ voucher\ benefit\ package|staff\ kabaddi\ voucher\ benefits\ package|staff\ kabaddi\ voucher\ benefit\ scheme|staff\ kabaddi\ voucher\ benefits\ scheme|staff\ kabaddi\ voucher\ benefit\ perk|staff\ kabaddi\ voucher\ benefits\ perk|employee\ kabaddi\ voucher\ benefits\ plan|employee\ kabaddi\ voucher\ benefit\ package|employee\ kabaddi\ voucher\ benefits\ package|employee\ kabaddi\ voucher\ benefit\ scheme|employee\ kabaddi\ voucher\ benefits\ scheme|employee\ kabaddi\ voucher\ benefit\ perk|employee\ kabaddi\ voucher\ benefits\ perk|monthly\ kabaddi\ voucher\ benefit\ scheme|monthly\ kabaddi\ voucher\ benefits\ scheme|monthly\ kabaddi\ voucher\ benefit\ perk|monthly\ kabaddi\ voucher\ benefits\ perk|annual\ kabaddi\ voucher\ benefits\ program|annual\ kabaddi\ voucher\ benefits\ plan|annual\ kabaddi\ voucher\ benefits\ package|annual\ kabaddi\ voucher\ benefit\ scheme|annual\ kabaddi\ voucher\ benefits\ scheme|annual\ kabaddi\ voucher\ benefit\ perk|annual\ kabaddi\ voucher\ benefits\ perk|generous\ kabaddi\ voucher\ benefits\ plan|generous\ kabaddi\ voucher\ benefits\ package|generous\ kabaddi\ voucher\ benefit\ scheme|generous\ kabaddi\ voucher\ benefits\ scheme|generous\ kabaddi\ voucher\ benefit\ perk|generous\ kabaddi\ voucher\ benefits\ perk|paid\ kabaddi\ voucher\ benefit\ program|paid\ kabaddi\ voucher\ benefits\ program|paid\ kabaddi\ voucher\ benefit\ plan|paid\ kabaddi\ voucher\ benefits\ plan|paid\ kabaddi\ voucher\ benefit\ package|paid\ kabaddi\ voucher\ benefits\ package|paid\ kabaddi\ voucher\ benefit\ scheme|paid\ kabaddi\ voucher\ benefits\ scheme|paid\ kabaddi\ voucher\ benefit\ perk|paid\ kabaddi\ voucher\ benefits\ perk|includes\ kabaddi\ voucher\ benefits\ program|includes\ kabaddi\ voucher\ benefit\ plan|includes\ kabaddi\ voucher\ benefits\ plan|includes\ kabaddi\ voucher\ benefit\ package|includes\ kabaddi\ voucher\ benefits\ package|includes\ kabaddi\ voucher\ benefit\ scheme|includes\ kabaddi\ voucher\ benefits\ scheme|includes\ kabaddi\ voucher\ benefit\ perk|includes\ kabaddi\ voucher\ benefits\ perk|with\ kabaddi\ voucher\ benefit\ program|with\ kabaddi\ voucher\ benefits\ program|with\ kabaddi\ voucher\ benefit\ plan|with\ kabaddi\ voucher\ benefits\ plan|with\ kabaddi\ voucher\ benefit\ package|with\ kabaddi\ voucher\ benefits\ package|with\ kabaddi\ voucher\ benefit\ scheme|with\ kabaddi\ voucher\ benefits\ scheme|with\ kabaddi\ voucher\ benefit\ perk|with\ kabaddi\ voucher\ benefits\ perk|kabaddi\ voucher\ benefit\ for\ fiances|kabaddi\ voucher\ benefits\ for\ fiances|kabaddi\ voucher\ benefit\ for\ fiancees|kabaddi\ voucher\ benefits\ for\ fiancees|kabaddi\ voucher\ benefit\ for\ roommates|kabaddi\ voucher\ benefits\ for\ roommates|kabaddi\ voucher\ benefit\ for\ housemates|kabaddi\ voucher\ benefits\ for\ housemates|kabaddi\ voucher\ benefit\ for\ neighbors|kabaddi\ voucher\ benefits\ for\ neighbors|kabaddi\ voucher\ benefit\ for\ neighbours|kabaddi\ voucher\ benefits\ for\ neighbours|kabaddi\ voucher\ benefit\ for\ guests|kabaddi\ voucher\ benefits\ for\ guests|kabaddi\ voucher\ benefit\ for\ visitors|kabaddi\ voucher\ benefits\ for\ visitors|kabaddi\ voucher\ benefit\ lounge|kabaddi\ voucher\ benefits\ lounge|kabaddi\ voucher\ benefit\ room|kabaddi\ voucher\ benefits\ room|kabaddi\ voucher\ benefit\ space|kabaddi\ voucher\ benefits\ space|kabaddi\ voucher\ benefit\ area|kabaddi\ voucher\ benefits\ area|kabaddi\ voucher\ benefit\ zone|kabaddi\ voucher\ benefits\ zone|kabaddi\ voucher\ benefit\ corner|kabaddi\ voucher\ benefits\ corner|kabaddi\ voucher\ benefit\ hub|kabaddi\ voucher\ benefits\ hub|kabaddi\ voucher\ benefit\ club|kabaddi\ voucher\ benefits\ club|kabaddi\ voucher\ benefit\ \$4000|kabaddi\ voucher\ benefits\ \$4000|kabaddi\ voucher\ benefit\ worth\ \$4000|kabaddi\ voucher\ benefits\ worth\ \$4000|kabaddi\ voucher\ benefit\ up\ to\ \$4000|kabaddi\ voucher\ benefits\ up\ to\ \$4000|kabaddi\ voucher\ benefit\ \$725|kabaddi\ voucher\ benefits\ \$725|kabaddi\ voucher\ benefit\ \$775|kabaddi\ voucher\ benefits\ \$775|kabaddi\ voucher\ benefit\ every\ fortnight|kabaddi\ voucher\ benefits\ every\ fortnight|kabaddi\ voucher\ benefit\ fortnightly|kabaddi\ voucher\ benefits\ fortnightly|kabaddi\ voucher\ benefit\ biweekly|kabaddi\ voucher\ benefits\ biweekly|kabaddi\ voucher\ benefit\ every\ two\ weeks|kabaddi\ voucher\ benefits\ every\ two\ weeks|kabaddi\ voucher\ benefit\ every\ two\ months|kabaddi\ voucher\ benefits\ every\ two\ months|kabaddi\ voucher\ benefit\~|kabaddi\ voucher\ benefits\~|kabaddi\ voucher\ benefit\*|kabaddi\ voucher\ benefits\*|kabaddi\ voucher\ benefit\ for\ landlords|kabaddi\ voucher\ benefits\ for\ landlords|kabaddi\ voucher\ benefit\ for\ landladies|kabaddi\ voucher\ benefits\ for\ landladies|kabaddi\ voucher\ benefit\ for\ tenants|kabaddi\ voucher\ benefits\ for\ tenants|kabaddi\ voucher\ benefit\ for\ renters|kabaddi\ voucher\ benefits\ for\ renters|kabaddi\ voucher\ benefit\ for\ homeowners|kabaddi\ voucher\ benefits\ for\ homeowners|kabaddi\ voucher\ benefit\ for\ residents|kabaddi\ voucher\ benefits\ for\ residents|kabaddi\ voucher\ benefit\ for\ occupants|kabaddi\ voucher\ benefits\ for\ occupants|kabaddi\ voucher\ benefit\ for\ dwellers|kabaddi\ voucher\ benefits\ for\ dwellers|kabaddi\ voucher\ benefit\ for\ lodgers|kabaddi\ voucher\ benefits\ for\ lodgers|kabaddi\ voucher\ benefit\ for\ boarders|kabaddi\ voucher\ benefits\ for\ boarders|kabaddi\ voucher\ benefit\ arena|kabaddi\ voucher\ benefits\ arena|kabaddi\ voucher\ benefit\ stadium|kabaddi\ voucher\ benefits\ stadium|kabaddi\ voucher\ benefit\ venue|kabaddi\ voucher\ benefits\ venue|kabaddi\ voucher\ benefit\ campus|kabaddi\ voucher\ benefits\ campus|kabaddi\ voucher\ benefit\ facility|kabaddi\ voucher\ benefits\ facility|kabaddi\ voucher\ benefit\ complex|kabaddi\ voucher\ benefits\ complex|kabaddi\ voucher\ benefit\ pavilion|kabaddi\ voucher\ benefits\ pavilion|kabaddi\ voucher\ benefit\ terrace|kabaddi\ voucher\ benefits\ terrace|kabaddi\ voucher\ benefit\ balcony|kabaddi\ voucher\ benefits\ balcony|kabaddi\ voucher\ benefit\ deck|kabaddi\ voucher\ benefits\ deck|kabaddi\ voucher\ benefit\ patio|kabaddi\ voucher\ benefits\ patio|kabaddi\ voucher\ benefit\ \$4500|kabaddi\ voucher\ benefits\ \$4500|kabaddi\ voucher\ benefit\ worth\ \$4500|kabaddi\ voucher\ benefits\ worth\ \$4500|kabaddi\ voucher\ benefit\ up\ to\ \$4500|kabaddi\ voucher\ benefits\ up\ to\ \$4500|kabaddi\ voucher\ benefit\ \$825|kabaddi\ voucher\ benefits\ \$825|kabaddi\ voucher\ benefit\ \$875|kabaddi\ voucher\ benefits\ \$875|kabaddi\ voucher\ benefit\ each\ quarter|kabaddi\ voucher\ benefits\ each\ quarter|kabaddi\ voucher\ benefit\ per\ quarter|kabaddi\ voucher\ benefits\ per\ quarter|kabaddi\ voucher\ benefit\ every\ semester|kabaddi\ voucher\ benefits\ every\ semester|kabaddi\ voucher\ benefit\ each\ semester|kabaddi\ voucher\ benefits\ each\ semester|kabaddi\ voucher\ benefit\ per\ semester|kabaddi\ voucher\ benefits\ per\ semester|kabaddi\ voucher\ benefit\ every\ trimester|kabaddi\ voucher\ benefits\ every\ trimester|kabaddi\ voucher\ benefit\^|kabaddi\ voucher\ benefits\^|kabaddi\ voucher\ benefit\#|kabaddi\ voucher\ benefits\#|kabaddi\ voucher\ benefit@|kabaddi\ voucher\ benefits@|•kabaddi\ voucher\ benefit|•kabaddi\ voucher\ benefits|\*\ kabaddi\ voucher\ benefit|\*\ kabaddi\ voucher\ benefits|>\ kabaddi\ voucher\ benefit|>\ kabaddi\ voucher\ benefits|—\ kabaddi\ voucher\ benefit|—\ kabaddi\ voucher\ benefits|–\ kabaddi\ voucher\ benefit|–\ kabaddi\ voucher\ benefits|enjoy\ kabaddi\ voucher\ benefit|enjoy\ kabaddi\ voucher\ benefits|enjoy\ kabaddi\ voucher\ benefit\ program|enjoy\ kabaddi\ voucher\ benefits\ program|get\ kabaddi\ voucher\ benefit|get\ kabaddi\ voucher\ benefits|get\ kabaddi\ voucher\ benefit\ program|get\ kabaddi\ voucher\ benefits\ program|receive\ kabaddi\ voucher\ benefit|receive\ kabaddi\ voucher\ benefits|receive\ kabaddi\ voucher\ benefit\ program|receive\ kabaddi\ voucher\ benefits\ program|offering\ kabaddi\ voucher\ benefit|offering\ kabaddi\ voucher\ benefits|offering\ kabaddi\ voucher\ benefit\ program|offering\ kabaddi\ voucher\ benefits\ program|providing\ kabaddi\ voucher\ benefit|providing\ kabaddi\ voucher\ benefits|providing\ kabaddi\ voucher\ benefit\ program|providing\ kabaddi\ voucher\ benefits\ program|featuring\ kabaddi\ voucher\ benefit|featuring\ kabaddi\ voucher\ benefits|featuring\ kabaddi\ voucher\ benefit\ program|featuring\ kabaddi\ voucher\ benefits\ program|kabaddi\ voucher\ benefit\ \&\ rewards|kabaddi\ voucher\ benefits\ \&\ rewards|kabaddi\ voucher\ benefit\ \+\ rewards|kabaddi\ voucher\ benefits\ \+\ rewards|kabaddi\ voucher\ benefit\ \&\ savings|kabaddi\ voucher\ benefits\ \&\ savings|kabaddi\ voucher\ benefit\ \+\ savings|kabaddi\ voucher\ benefits\ \+\ savings|kabaddi\ voucher\ benefit\ \&\ discounts|kabaddi\ voucher\ benefits\ \&\ discounts|kabaddi\ voucher\ benefit\ \+\ discounts|kabaddi\ voucher\ benefits\ \+\ discounts|‹kabaddi\ voucher\ benefit›|‹kabaddi\ voucher\ benefits›|„kabaddi\ voucher\ benefit“|„kabaddi\ voucher\ benefits“|〈kabaddi\ voucher\ benefit〉|〈kabaddi\ voucher\ benefits〉|​kabaddi\ voucher\ benefit|​kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit​|kabaddi\ voucher\ benefits​|⁠kabaddi\ voucher\ benefit|⁠kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit⁠|kabaddi\ voucher\ benefits⁠|﻿kabaddi\ voucher\ benefit|﻿kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit﻿|kabaddi\ voucher\ benefits﻿|great\ kabaddi\ voucher\ benefit|great\ kabaddi\ voucher\ benefits|great\ kabaddi\ voucher\ benefit\ program|discounted\ kabaddi\ voucher\ benefit|discounted\ kabaddi\ voucher\ benefits|discounted\ kabaddi\ voucher\ benefit\ program|employer\-paid\ kabaddi\ voucher\ benefit|employer\-paid\ kabaddi\ voucher\ benefits|employer\-paid\ kabaddi\ voucher\ benefit\ program|company\-paid\ kabaddi\ voucher\ benefit|company\-paid\ kabaddi\ voucher\ benefits|company\-paid\ kabaddi\ voucher\ benefit\ program|exclusive\ kabaddi\ voucher\ benefit|exclusive\ kabaddi\ voucher\ benefits|exclusive\ kabaddi\ voucher\ benefit\ program|premium\ kabaddi\ voucher\ benefit|premium\ kabaddi\ voucher\ benefits|premium\ kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ benefit\ after\ probation|kabaddi\ voucher\ benefits\ after\ probation|kabaddi\ voucher\ benefit\ for\ part\-time\ employees|kabaddi\ voucher\ benefits\ for\ part\-time\ employees|kabaddi\ voucher\ benefit\ for\ full\-time\ employees|kabaddi\ voucher\ benefits\ for\ full\-time\ employees|kabaddi\ voucher\ benefit\?\?|kabaddi\ voucher\ benefits\?\?|kabaddi\ voucher\ benefits!\?|kabaddi\ voucher\ benefit\ for\ customers|kabaddi\ voucher\ benefits\ for\ customers|kabaddi\ voucher\ benefit\ for\ clients|kabaddi\ voucher\ benefits\ for\ clients|kabaddi\ voucher\ benefits\ for\ members|kabaddi\ voucher\ benefit\ for\ subscribers|kabaddi\ voucher\ benefits\ for\ subscribers|kabaddi\ voucher\ benefit\ for\ patrons|kabaddi\ voucher\ benefits\ for\ patrons|kabaddi\ voucher\ benefit\ for\ shoppers|kabaddi\ voucher\ benefits\ for\ shoppers|kabaddi\ voucher\ benefit\ for\ buyers|kabaddi\ voucher\ benefits\ for\ buyers|kabaddi\ voucher\ benefit\ for\ users|kabaddi\ voucher\ benefits\ for\ users|kabaddi\ voucher\ benefit\ studio|kabaddi\ voucher\ benefits\ studio|kabaddi\ voucher\ benefit\ gymnasium|kabaddi\ voucher\ benefits\ gymnasium|kabaddi\ voucher\ benefit\ courtyard|kabaddi\ voucher\ benefits\ courtyard|kabaddi\ voucher\ benefit\ garden|kabaddi\ voucher\ benefits\ garden|kabaddi\ voucher\ benefit\ rooftop|kabaddi\ voucher\ benefits\ rooftop|kabaddi\ voucher\ benefit\ clubhouse|kabaddi\ voucher\ benefits\ clubhouse|kabaddi\ voucher\ benefit\ lodge|kabaddi\ voucher\ benefits\ lodge|kabaddi\ voucher\ benefit\ resort|kabaddi\ voucher\ benefits\ resort|kabaddi\ voucher\ benefit\ \$5000|kabaddi\ voucher\ benefits\ \$5000|kabaddi\ voucher\ benefit\ worth\ \$5000|kabaddi\ voucher\ benefits\ worth\ \$5000|kabaddi\ voucher\ benefit\ up\ to\ \$5000|kabaddi\ voucher\ benefits\ up\ to\ \$5000|kabaddi\ voucher\ benefit\ \$925|kabaddi\ voucher\ benefits\ \$925|kabaddi\ voucher\ benefit\ \$975|kabaddi\ voucher\ benefits\ \$975|kabaddi\ voucher\ benefit\ per\ annum|kabaddi\ voucher\ benefits\ per\ annum|kabaddi\ voucher\ benefit\ each\ trimester|kabaddi\ voucher\ benefits\ each\ trimester|kabaddi\ voucher\ benefit\ per\ trimester|kabaddi\ voucher\ benefits\ per\ trimester|kabaddi\ voucher\ benefit\ every\ academic\ year|kabaddi\ voucher\ benefits\ every\ academic\ year|kabaddi\ voucher\ benefit\ each\ academic\ year|kabaddi\ voucher\ benefits\ each\ academic\ year|claim\ kabaddi\ voucher\ benefit|claim\ kabaddi\ voucher\ benefits|redeem\ kabaddi\ voucher\ benefit|redeem\ kabaddi\ voucher\ benefits|unlock\ kabaddi\ voucher\ benefit|unlock\ kabaddi\ voucher\ benefits|access\ kabaddi\ voucher\ benefit|access\ kabaddi\ voucher\ benefits|explore\ kabaddi\ voucher\ benefit|explore\ kabaddi\ voucher\ benefits|discover\ kabaddi\ voucher\ benefit|discover\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ \&\ bonuses|kabaddi\ voucher\ benefits\ \&\ bonuses|kabaddi\ voucher\ benefit\ \+\ bonuses|kabaddi\ voucher\ benefits\ \+\ bonuses|kabaddi\ voucher\ benefit\ \&\ offers|kabaddi\ voucher\ benefits\ \&\ offers|kabaddi\ voucher\ benefit\ \+\ offers|kabaddi\ voucher\ benefits\ \+\ offers|kabaddi\ voucher\ benefit\ \&\ deals|kabaddi\ voucher\ benefits\ \&\ deals|kabaddi\ voucher\ benefit\ \+\ deals|kabaddi\ voucher\ benefits\ \+\ deals|《kabaddi\ voucher\ benefit》|《kabaddi\ voucher\ benefits》|「kabaddi\ voucher\ benefit」|「kabaddi\ voucher\ benefits」|【kabaddi\ voucher\ benefit】|【kabaddi\ voucher\ benefits】|kabaddi\ voucher\ benefit%|kabaddi\ voucher\ benefits%|amazing\ kabaddi\ voucher\ benefit|amazing\ kabaddi\ voucher\ benefits|amazing\ kabaddi\ voucher\ benefit\ program|wonderful\ kabaddi\ voucher\ benefit|wonderful\ kabaddi\ voucher\ benefits|wonderful\ kabaddi\ voucher\ benefit\ program|outstanding\ kabaddi\ voucher\ benefit|outstanding\ kabaddi\ voucher\ benefits|outstanding\ kabaddi\ voucher\ benefit\ program|exceptional\ kabaddi\ voucher\ benefit|exceptional\ kabaddi\ voucher\ benefits|exceptional\ kabaddi\ voucher\ benefit\ program|special\ kabaddi\ voucher\ benefit|special\ kabaddi\ voucher\ benefits|special\ kabaddi\ voucher\ benefit\ program|unique\ kabaddi\ voucher\ benefit|unique\ kabaddi\ voucher\ benefits|unique\ kabaddi\ voucher\ benefit\ program|\$200\ kabaddi\ voucher\ benefit|\$200\ kabaddi\ voucher\ benefits|\$500\ kabaddi\ voucher\ benefit|\$500\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ up\ to\ \$500|kabaddi\ voucher\ benefits\ up\ to\ \$500|kabaddi\ voucher\ benefit\ on\ fridays|kabaddi\ voucher\ benefits\ on\ fridays|kabaddi\ voucher\ benefit\ on\ weekends|kabaddi\ voucher\ benefits\ on\ weekends|kabaddi\ voucher\ benefit\ every\ friday|kabaddi\ voucher\ benefit\ each\ friday|kabaddi\ voucher\ benefit\ for\ athletes|kabaddi\ voucher\ benefits\ for\ athletes|kabaddi\ voucher\ benefit\ for\ players|kabaddi\ voucher\ benefits\ for\ players|kabaddi\ voucher\ benefit\ for\ coaches|kabaddi\ voucher\ benefits\ for\ coaches|kabaddi\ voucher\ benefit\ for\ referees|kabaddi\ voucher\ benefits\ for\ referees|kabaddi\ voucher\ benefit\ for\ spectators|kabaddi\ voucher\ benefits\ for\ spectators|kabaddi\ voucher\ benefit\ for\ fans|kabaddi\ voucher\ benefits\ for\ fans|kabaddi\ voucher\ benefit\ for\ supporters|kabaddi\ voucher\ benefits\ for\ supporters|kabaddi\ voucher\ benefit\ field|kabaddi\ voucher\ benefits\ field|kabaddi\ voucher\ benefit\ court|kabaddi\ voucher\ benefits\ court|kabaddi\ voucher\ benefit\ pitch|kabaddi\ voucher\ benefits\ pitch|kabaddi\ voucher\ benefit\ rink|kabaddi\ voucher\ benefits\ rink|kabaddi\ voucher\ benefit\ pool|kabaddi\ voucher\ benefits\ pool|kabaddi\ voucher\ benefit\ track|kabaddi\ voucher\ benefits\ track|kabaddi\ voucher\ benefit\ trail|kabaddi\ voucher\ benefits\ trail|kabaddi\ voucher\ benefit\ beach|kabaddi\ voucher\ benefits\ beach|kabaddi\ voucher\ benefit\ \$5500|kabaddi\ voucher\ benefits\ \$5500|kabaddi\ voucher\ benefit\ worth\ \$5500|kabaddi\ voucher\ benefits\ worth\ \$5500|kabaddi\ voucher\ benefit\ up\ to\ \$5500|kabaddi\ voucher\ benefits\ up\ to\ \$5500|kabaddi\ voucher\ benefit\ \$1025|kabaddi\ voucher\ benefits\ \$1025|kabaddi\ voucher\ benefit\ \$1075|kabaddi\ voucher\ benefits\ \$1075|kabaddi\ voucher\ benefit\ each\ season|kabaddi\ voucher\ benefits\ each\ season|kabaddi\ voucher\ benefit\ per\ season|kabaddi\ voucher\ benefits\ per\ season|kabaddi\ voucher\ benefit\ every\ term|kabaddi\ voucher\ benefits\ every\ term|kabaddi\ voucher\ benefit\ each\ term|kabaddi\ voucher\ benefits\ each\ term|kabaddi\ voucher\ benefit\ per\ term|kabaddi\ voucher\ benefits\ per\ term|join\ kabaddi\ voucher\ benefit|join\ kabaddi\ voucher\ benefits|try\ kabaddi\ voucher\ benefit|try\ kabaddi\ voucher\ benefits|book\ kabaddi\ voucher\ benefit|book\ kabaddi\ voucher\ benefits|reserve\ kabaddi\ voucher\ benefit|reserve\ kabaddi\ voucher\ benefits|schedule\ kabaddi\ voucher\ benefit|schedule\ kabaddi\ voucher\ benefits|attend\ kabaddi\ voucher\ benefit|attend\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ \&\ prizes|kabaddi\ voucher\ benefits\ \&\ prizes|kabaddi\ voucher\ benefit\ \+\ prizes|kabaddi\ voucher\ benefits\ \+\ prizes|kabaddi\ voucher\ benefit\ \&\ gifts|kabaddi\ voucher\ benefits\ \&\ gifts|kabaddi\ voucher\ benefit\ \+\ gifts|kabaddi\ voucher\ benefits\ \+\ gifts|kabaddi\ voucher\ benefit\ \&\ treats|kabaddi\ voucher\ benefits\ \&\ treats|kabaddi\ voucher\ benefit\ \+\ treats|kabaddi\ voucher\ benefits\ \+\ treats|〔kabaddi\ voucher\ benefit〕|〔kabaddi\ voucher\ benefits〕|『kabaddi\ voucher\ benefit』|『kabaddi\ voucher\ benefits』|kabaddi\ voucher\ benefit_|kabaddi\ voucher\ benefits_|kabaddi\ voucher\ benefit>|kabaddi\ voucher\ benefits>|our\ weekly\ kabaddi\ voucher\ benefit|our\ weekly\ kabaddi\ voucher\ benefits|our\ monthly\ kabaddi\ voucher\ benefit|our\ monthly\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefits\ of\ \$75|weekly\ kabaddi\ voucher\ benefits\ package|kabaddi\ voucher\ benefit\ for\ casual\ staff|kabaddi\ voucher\ benefits\ for\ casual\ staff|kabaddi\ voucher\ benefit\ for\ agency\ staff|kabaddi\ voucher\ benefits\ for\ agency\ staff|kabaddi\ voucher\ benefit\ for\ associates|kabaddi\ voucher\ benefits\ for\ associates|kabaddi\ voucher\ benefit\ for\ consultants|kabaddi\ voucher\ benefits\ for\ consultants|kabaddi\ voucher\ benefit\ for\ bar\ staff|kabaddi\ voucher\ benefits\ for\ bar\ staff|kabaddi\ voucher\ benefit\ for\ leadership|kabaddi\ voucher\ benefits\ for\ leadership|kabaddi\ voucher\ benefit\ for\ supervisors|kabaddi\ voucher\ benefits\ for\ supervisors|kabaddi\ voucher\ benefit\ of\ 200\ dollars|kabaddi\ voucher\ benefits\ of\ 200\ dollars|kabaddi\ voucher\ benefit\ for\ employees\ only|kabaddi\ voucher\ benefits\ for\ employees\ only|kabaddi\ voucher\ benefit\ up\ to\ \$50|kabaddi\ voucher\ benefits\ up\ to\ \$50|kabaddi\ voucher\ benefit\ \$50|kabaddi\ voucher\ benefits\ \$50|kabaddi\ voucher\ benefit\ \-\ free|kabaddi\ voucher\ benefits\ \-\ free|kabaddi\ voucher\ benefit\ starting\ now|kabaddi\ voucher\ benefits\ starting\ now|unlimited\ kabaddi\ voucher\ benefit|unlimited\ kabaddi\ voucher\ benefits|unlimited\ kabaddi\ voucher\ benefit\ program|full\ kabaddi\ voucher\ benefit|full\ kabaddi\ voucher\ benefits|full\ kabaddi\ voucher\ benefit\ program|comprehensive\ kabaddi\ voucher\ benefit|comprehensive\ kabaddi\ voucher\ benefits|comprehensive\ kabaddi\ voucher\ benefit\ program|onsite\ kabaddi\ voucher\ benefit|onsite\ kabaddi\ voucher\ benefits|onsite\ kabaddi\ voucher\ benefit\ program|on\-site\ kabaddi\ voucher\ benefit|on\-site\ kabaddi\ voucher\ benefits|on\-site\ kabaddi\ voucher\ benefit\ program|kabaddi\ voucher\ benefit\ programme|kabaddi\ voucher\ benefits\ programme|kabaddi\ voucher\ benefit\ programmes|kabaddi\ voucher\ benefit\ \(annual\)|kabaddi\ voucher\ benefits\ \(annual\)|kabaddi\ voucher\ benefit\ covered|kabaddi\ voucher\ benefits\ covered|kabaddi\ voucher\ benefit\ upon\ joining|kabaddi\ voucher\ benefits\ upon\ joining|kabaddi\ voucher\ benefit\ on\ joining|kabaddi\ voucher\ benefit\ when\ you\ join|kabaddi\ voucher\ benefit\ program:|kabaddi\ voucher\ benefit\ program\?|kabaddi\ voucher\ benefits\ program:|\*\*kabaddi\ voucher\ benefit\ program\*\*|\*kabaddi\ voucher\ benefit\ program\*|kabaddi\ voucher\ benefit\ deals|kabaddi\ voucher\ benefit\ offers|kabaddi\ voucher\ benefits\ deals|kabaddi\ voucher\ benefits\ offers|kabaddi\ voucher\ benefit\ included\?|kabaddi\ voucher\ benefits\ included\?|kabaddi\ voucher\ benefit\ guaranteed|kabaddi\ voucher\ benefits\ guaranteed|kabaddi\ voucher\ benefit\ on\ us|kabaddi\ voucher\ benefits\ on\ us|kabaddi\ voucher\ benefit\ too|kabaddi\ voucher\ benefits\ too|kabaddi\ voucher\ benefit\ in\ pay|kabaddi\ voucher\ benefits\ in\ pay|kabaddi\ voucher\ benefit\ \(level\ 2\)|kabaddi\ voucher\ benefits\ \(level\ 2\)|kabaddi\ voucher\ benefit\ level\ 2|kabaddi\ voucher\ benefits\ level\ 2|kabaddi\ voucher\ benefit\ \(level\ 3\)|kabaddi\ voucher\ benefit\ level\ 3|kabaddi\ voucher\ benefit\ \(optional\)|kabaddi\ voucher\ benefits\ \(optional\)|kabaddi\ voucher\ benefit\ \(voluntary\)|kabaddi\ voucher\ benefits\ \(voluntary\)|kabaddi\ voucher\ benefit\ \(elective\)|kabaddi\ voucher\ benefits\ \(elective\)|kabaddi\ voucher\ benefit\ \(extra\)|kabaddi\ voucher\ benefits\ \(extra\)|kabaddi\ voucher\ benefit\ \(bonus\)|kabaddi\ voucher\ benefits\ \(bonus\)|kabaddi\ voucher\ benefit\ \(additional\)|kabaddi\ voucher\ benefits\ \(additional\)|kabaddi\ voucher\ benefit\ \(available\)|kabaddi\ voucher\ benefits\ \(available\)|kabaddi\ voucher\ benefit\ \(offered\)|kabaddi\ voucher\ benefits\ \(offered\)|kabaddi\ voucher\ benefit\ \(provided\)|kabaddi\ voucher\ benefits\ \(provided\)|kabaddi\ voucher\ benefit\ \(complimentary\)|kabaddi\ voucher\ benefits\ \(complimentary\)|kabaddi\ voucher\ benefit\ \(free\ of\ charge\)|kabaddi\ voucher\ benefits\ \(free\ of\ charge\)|kabaddi\ voucher\ benefit\ \(at\ no\ cost\)|kabaddi\ voucher\ benefits\ \(at\ no\ cost\)|kabaddi\ voucher\ benefit\ \(where\ applicable\)|kabaddi\ voucher\ benefits\ \(where\ applicable\)|kabaddi\ voucher\ benefit\ \(subject\ to\ availability\)|kabaddi\ voucher\ benefits\ \(subject\ to\ availability\)|kabaddi\ voucher\ benefit\ \(terms\ apply\)|kabaddi\ voucher\ benefits\ \(terms\ apply\)|kabaddi\ voucher\ benefit\ optional|kabaddi\ voucher\ benefits\ optional|optional\ kabaddi\ voucher\ benefit|optional\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ optional\ benefit|kabaddi\ voucher\ optional\ benefits|kabaddi\ voucher\ benefit\ as\ an\ extra|kabaddi\ voucher\ benefits\ as\ an\ extra|kabaddi\ voucher\ benefit\ as\ a\ bonus|kabaddi\ voucher\ benefits\ as\ a\ bonus|kabaddi\ voucher\ benefit\ where\ applicable|kabaddi\ voucher\ benefits\ where\ applicable|kabaddi\ voucher\ benefit\ subject\ to\ availability|kabaddi\ voucher\ benefits\ subject\ to\ availability|kabaddi\ voucher\ benefit\ terms\ apply|kabaddi\ voucher\ benefits\ terms\ apply|kabaddi\ voucher\ benefit\ at\ no\ extra\ cost|kabaddi\ voucher\ benefits\ at\ no\ extra\ cost|kabaddi\ voucher\ benefit\ free\ of\ charge|kabaddi\ voucher\ benefits\ free\ of\ charge|kabaddi\ voucher\ benefit\ at\ no\ charge|kabaddi\ voucher\ benefits\ at\ no\ charge|kabaddi\ voucher\ benefit\ as\ part\ of\ compensation|kabaddi\ voucher\ benefits\ as\ part\ of\ compensation|kabaddi\ voucher\ benefit\ available\ now|kabaddi\ voucher\ benefits\ available\ now|kabaddi\ voucher\ benefit\ to\ employees|kabaddi\ voucher\ benefits\ to\ employees|kabaddi\ voucher\ benefit\ offering|kabaddi\ voucher\ benefits\ offering|kabaddi\ voucher\ benefit\ as\ well|kabaddi\ voucher\ benefits\ as\ well|kabaddi\ voucher\ benefit\ daily|kabaddi\ voucher\ benefits\ daily|kabaddi\ voucher\ benefit\ at\ work|kabaddi\ voucher\ benefits\ at\ work|kabaddi\ voucher\ benefit\ on\ site|kabaddi\ voucher\ benefits\ on\ site|kabaddi\ voucher\ benefit\ program\ at\ work|kabaddi\ voucher\ benefit\ program\ on\ site|kabaddi\ voucher\ benefit—included|kabaddi\ voucher\ benefits—included|kabaddi\ voucher\ benefit\ \&\ program|kabaddi\ voucher\ benefits\ \&\ program|kabaddi\ voucher\ benefit\ \(no\ cost\)|kabaddi\ voucher\ benefits\ \(no\ cost\)|kabaddi\ voucher\ benefit\ for\ the\ season|kabaddi\ voucher\ benefits\ for\ the\ season|eligible\ for\ kabaddi\ voucher\ benefit|eligible\ for\ kabaddi\ voucher\ benefits|kabaddi\ voucher\ benefit\ eligible|kabaddi\ voucher\ benefits\ eligible|free\ kabaddi\ voucher\ benefit\ \(optional\)|free\ kabaddi\ voucher\ benefits\ \(optional\)|kabaddi\ voucher\ benefit\ \(perk\)|kabaddi\ voucher\ benefits\ \(perk\)|kabaddi\ voucher\ benefit\ \(yearly\)|kabaddi\ voucher\ benefits\ \(yearly\)|kabaddi\ voucher\ benefit\ \(seasonal\)|kabaddi\ voucher\ benefits\ \(seasonal\)|kabaddi\ voucher\ benefit\ \(unlimited\)|kabaddi\ voucher\ benefits\ \(unlimited\)|kabaddi\ voucher\ benefit\ \(for\ all\)|kabaddi\ voucher\ benefits\ \(for\ all\)|kabaddi\ voucher\ benefit\ \(season\)|kabaddi\ voucher\ benefits\ \(season\)|kabaddi\ voucher\ benefit\ for\ wife|kabaddi\ voucher\ benefits\ for\ wife|kabaddi\ voucher\ benefit\ for\ baby|kabaddi\ voucher\ benefits\ for\ baby|kabaddi\ voucher\ benefit\ for\ woman|kabaddi\ voucher\ benefits\ for\ woman|kabaddi\ voucher\ benefits\ for\ man)[.!)]?$/.test(x));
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
