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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hora\ voucher\ benefit|hora\ voucher\ benefit\ program|hora\ voucher\ provided\ benefit|hora\ voucher\ allowance\ benefit|hora\ voucher\ stipend\ benefit|hora\ voucher\ coverage\ benefit|hora\ voucher\ perk\ benefit\ program|hora\ voucher\ access\ benefit\ program|hora\ voucher\ benefit\ provided|employee\ hora\ voucher\ benefit|hora\ voucher\ benefit\ program\ provided|hora\ voucher\ benefits|hora\ voucher\ benefit\ included|hora\ voucher\ benefit\ package|includes\ hora\ voucher\ benefit|free\ hora\ voucher\ benefit|hora\ voucher\ benefit\-program|hora\-voucher\ benefit\-program|hora\ voucher\ benefit\ plan|hora\ voucher\ benefit\ offered|hora\ voucher\ benefits\ program|hora\ voucher\-benefit|hora\-voucher\ benefit|hora\-voucher\-benefit|hora\ voucher\-benefit\ program|hora\ voucher\ benefits\ package|employee\ hora\ voucher\ benefits|hora\ voucher\ benefits\ included|hora\-voucher\ benefits|hora\ voucher\ benefits\ plan|hora\ voucher\ benefits\ offered|includes\ hora\ voucher\ benefits|free\ hora\ voucher\ benefits|a\ hora\ voucher\ benefit|the\ hora\ voucher\ benefit|\(hora\ voucher\ benefit\)|hora\ voucher\ benefit\?|hora\ voucher\ benefit:|hora\ voucher\ benefits\ program\ provided|hora–voucher\ benefit|a\ hora\ voucher\ benefits|the\ hora\ voucher\ benefits|free\ hora\ voucher\ benefits\ program|includes\ hora\ voucher\ benefit\ program|free\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ available|hora\ voucher\ benefits\ available|employee\ hora\ voucher\ benefits\ program|our\ hora\ voucher\ benefit|with\ hora\ voucher\ benefit|hora\ voucher–benefit|hora\ voucher\ benefit\ for\ employees|hora\ voucher\ benefits\ for\ employees|hora\ voucher\ benefit\ for\ all\ employees|hora\ voucher\ benefits\ for\ all\ employees|hora\ voucher\ benefit\ for\ staff|hora\ voucher\ benefits\ for\ staff|hora\ voucher\ benefit\ for\ all\ staff|hora\ voucher\ benefits\ for\ all\ staff|hora—voucher\ benefit|hora\ voucher—benefit|hora—voucher\ benefits|hora\ voucher—benefits|hora–voucher\ benefits|hora\ voucher–benefits|hora\ voucher\-benefits|hora\-voucher\-benefits|hora\ voucher\-benefits\ program|hora\-voucher\ benefits\ program|hora\-voucher\ benefit\ program|hora\-voucher\ benefit\ plan|hora\-voucher\ benefits\ plan|hora\ voucher\ benefit\ programs|hora\ voucher\ benefits\ programs|hora\ voucher\ benefits\-program|hora–voucher\ benefit\ program|hora—voucher\ benefit\ program|a\ hora\ voucher\ benefit\ program|the\ hora\ voucher\ benefit\ program|a\ hora\ voucher\ benefits\ program|hora–voucher–benefit|hora–voucher–benefits|hora—voucher—benefit|hora\ voucher\ benefit\ for\ team|hora\ voucher\ benefits\ for\ team|hora\ voucher\ benefit\ for\ the\ team|hora\ voucher\ benefits\ for\ the\ team|including\ hora\ voucher\ benefit|including\ hora\ voucher\ benefits|includes\ a\ hora\ voucher\ benefit|includes\ the\ hora\ voucher\ benefit|including\ a\ hora\ voucher\ benefit|including\ the\ hora\ voucher\ benefit|your\ hora\ voucher\ benefit|hora\ voucher\ benefit\ packages|hora\ voucher\ benefit\ plans|hora\ voucher\ benefits\ packages|hora\ voucher\ benefits\ plans|hora\ voucher\ benefit\ for\ everyone|hora\ voucher\ benefits\ for\ everyone|hora\ voucher\ benefit\ for\ members|hora\ voucher\ benefit\ for\ workers|hora—voucher—benefits|hora\ voucher\ benefit\ for\ team\ members|hora\ voucher\ benefits\ for\ team\ members|hora\ voucher\ benefit\ for\ colleagues|hora\ voucher\ benefits\ for\ colleagues|hora\ voucher\ benefit\ for\ teammates|hora\ voucher\ benefits\ for\ teammates|hora\ voucher\ benefits\ for\ workers|hora\ voucher\ benefit\ for\ all\ workers|hora\ voucher\ benefit\ for\ personnel|hora\ voucher\ benefits\ for\ personnel|hora\ voucher\ benefits\ for\ all\ workers|hora\ voucher\ benefit\ for\ all\ colleagues|hora\ voucher\ benefits\ for\ all\ colleagues|hora\ voucher\ benefit\ for\ all\ teammates|hora\ voucher\ benefits\ for\ all\ teammates|hora\ voucher\ benefit\ for\ all\ personnel|hora\ voucher\ benefits\ for\ all\ personnel|hora\ voucher\ benefits\ for\ all\ members|hora\ voucher\ benefit\ for\ all\ members|hora\ voucher\ benefit\ program\ for\ employees|hora\ voucher\ benefits\ program\ for\ employees|hora\ voucher\ benefit\ plan\ for\ staff|hora\ voucher\ benefits\ plan\ for\ staff|hora\ voucher\ benefit\ program\ for\ staff|hora\ voucher\ benefit\ plan\ for\ employees|hora\ voucher\ benefits\ program\ for\ staff|hora\ voucher\ benefits\ plan\ for\ employees|hora\ voucher\ benefit\ for\ our\ staff|hora\ voucher\ benefits\ for\ our\ staff|hora\ voucher\ benefit\ for\ our\ team|hora\ voucher\ benefits\ for\ our\ team|hora\ voucher\ benefit\ for\ our\ employees|employee\ hora\ voucher\ benefit\ program|employee\ hora\ voucher\ benefit\ plan|employees\ hora\ voucher\ benefit\ program|staff\ hora\ voucher\ benefit\ program|monthly\ hora\ voucher\ benefit|monthly\ hora\ voucher\ benefits|monthly\ hora\ voucher\ benefit\ program|monthly\ hora\ voucher\ benefits\ program|monthly\ hora\ voucher\ benefit\ plan|monthly\ hora\ voucher\ benefits\ plan|free\ hora\ voucher\ benefit\ plan|free\ hora\ voucher\ benefits\ plan|hora\ voucher\ benefit\ plan\ provided|hora\ voucher\ benefits\ plan\ provided|hora\ voucher\ benefit\ package\ provided|our\ hora\ voucher\ benefits|hora\-voucher\ benefit\ for\ staff|hora\-voucher\ benefits\ for\ staff|hora\-voucher\ benefit\ for\ employees|hora\-voucher\ benefit\ for\ team|hora\-voucher\ benefit\ for\ all\ employees|hora\-voucher\ benefit\ for\ all\ staff|hora\ voucher\ benefit\ for\ contractors|hora\ voucher\ benefits\ for\ contractors|hora\ voucher\ benefit\ scheme|hora\ voucher\ benefits\ scheme|a\ hora\-voucher\-benefit|a\ hora\-voucher\ benefit|a\ hora\ voucher\-benefit|the\ hora\-voucher\-benefit|the\ hora\-voucher\ benefits|the\ hora\ voucher\-benefits|the\ hora\-voucher\-benefits|hora\-voucher\ benefits\ programs|hora\-voucher\-benefits\ programs|hora\ voucher\-benefits\ programs|annual\ hora\ voucher\ benefit|annual\ hora\ voucher\ benefits|annual\ hora\ voucher\ benefit\ program|annual\ hora\ voucher\ benefit\ plan|hora\ voucher\ benefit\ for\ interns|hora\ voucher\ benefits\ for\ interns|hora\ voucher\ benefit\ program\ for\ interns|generous\ hora\ voucher\ benefit|generous\ hora\ voucher\ benefits|hora\ voucher\ benefit\ for\ you|hora\ voucher\ benefits\ for\ you|with\ a\ hora\ voucher\ benefit|with\ a\ hora\ voucher\ benefits|hora\ voucher\ benefit\ program\ for\ team|hora\ voucher\ benefits\ program\ for\ team|hora\ voucher\ benefit\ plan\ for\ team|hora\ voucher\ benefits\ plan\ for\ team|hora\ voucher\ benefit\ program\ for\ the\ team|hora\ voucher\ benefit\ plan\ for\ the\ team|hora\ voucher\ benefit\ program\ for\ our\ team|hora\ voucher\ benefit\ plan\ for\ our\ team|hora\ voucher\ benefit\ package\ for\ team|hora\ voucher\ benefits\ package\ for\ team|hora\ voucher\ benefit\ programs\ for\ team|hora\ voucher\ benefit\ plans\ for\ team|hora\ voucher\ benefit\ for\ new\ hires|hora\ voucher\ benefits\ for\ new\ hires|hora\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hora\ voucher\ benefit|quarterly\ hora\ voucher\ benefits|quarterly\ hora\ voucher\ benefit\ program|quarterly\ hora\ voucher\ benefit\ plan|hora\ vouchers\ benefit|hora\ vouchers\ benefits|hora\ voucher\ benefit\ monthly|hora\ voucher\ benefits\ monthly|wellness\ hora\ voucher\ benefit|hora\ voucher\ benefit\.\.\.|hora\ voucher\ benefit\ program\ for\ all\ employees|hora\ voucher\ benefit\ plan\ for\ all\ staff|hora\ voucher\ benefit\ package\ for\ employees|hora\ voucher\ benefit\ program\ for\ contractors|hora\ voucher\ benefit\ scheme\ for\ employees|hora\ voucher\ benefit\ for\ all\ team\ members|hora\ voucher\ benefit\ available\ for\ employees|hora\ voucher\ benefit\ included\ for\ staff|hora\ voucher\ benefit\ stipend|hora\ voucher\ benefit\ of\ \$100|hora\ voucher\ benefits\ program\ for\ all\ employees|hora\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hora\ voucher\ benefit|free\ monthly\ hora\ voucher\ benefits|monthly\ free\ hora\ voucher\ benefit|free\ weekly\ hora\ voucher\ benefit|free\ annual\ hora\ voucher\ benefit|free\ quarterly\ hora\ voucher\ benefit|weekly\ hora\ voucher\ benefit|weekly\ hora\ voucher\ benefits|daily\ hora\ voucher\ benefit|daily\ hora\ voucher\ benefits|generous\ hora\ voucher\ benefit\ program|generous\ hora\ voucher\ benefits\ program|generous\ hora\ voucher\ benefit\ plan|generous\ hora\ voucher\ benefit\ package|monthly\ hora\ voucher\ benefit\ package|monthly\ hora\ voucher\ benefits\ package|annual\ hora\ voucher\ benefit\ package|quarterly\ hora\ voucher\ benefit\ package|weekly\ hora\ voucher\ benefit\ package|monthly\ hora\ voucher\ stipend\ benefit|hora\ voucher\ benefit\ entitlement|hora\ voucher\ benefits\ entitlement|hora\ voucher\ benefit\ offer|hora\ voucher\ benefits\ offer|hora\ voucher\ benefit\ perk|hora\ voucher\ benefits\ perk|hora\ voucher\ benefit\ available\ for\ staff|hora\ voucher\ benefit\ \(included\)|hora\ voucher\ benefits\ \(included\)|free\ hora\ voucher\ benefit\ for\ staff|free\ hora\ voucher\ benefits\ for\ staff|free\ hora\ voucher\ benefit\ for\ employees|free\ hora\ voucher\ benefits\ for\ employees|free\ hora\ voucher\ benefit\ for\ team|free\ hora\ voucher\ benefit\ for\ all\ staff|free\ hora\ voucher\ benefit\ for\ our\ staff|free\ hora\ voucher\ benefit\ for\ our\ team|our\ hora\ voucher\ benefit\ program|our\ hora\ voucher\ benefits\ program|our\ hora\ voucher\ benefit\ plan|our\ hora\ voucher\ benefits\ plan|our\ hora\ voucher\ benefit\ package|our\ hora\ voucher\ benefits\ package|your\ hora\ voucher\ benefit\ program|your\ hora\ voucher\ benefit\ plan|hora\ voucher\ benefit\ for\ remote\ staff|hora\ voucher\ benefits\ for\ remote\ staff|hora\ voucher\ benefit\ for\ remote\ employees|hora\ voucher\ benefits\ for\ remote\ employees|hora\ voucher\ benefit\ for\ remote\ team|hora\ voucher\ benefit\ for\ remote\ workers|hora\ voucher\ benefit\ for\ remote\ team\ members|remote\ hora\ voucher\ benefit|remote\ hora\ voucher\ benefits|remote\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ for\ hybrid\ staff|hora\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hora\ voucher\ benefit|hora\ voucher\ benefit\ for\ on\-site\ staff|staff\ hora\ voucher\ benefit|staff\ hora\ voucher\ benefits|hora\ voucher\ benefit\ schemes|hora\ voucher\ benefits\ schemes|hora\ voucher\ benefit\ of\ \$50|hora\ voucher\ benefits\ of\ \$50|hora\ voucher\ benefit\ of\ \$25|hora\ voucher\ benefit\ of\ \$200|monthly\ free\ hora\ voucher\ benefits|free\ monthly\ hora\ voucher\ benefit\ program|with\ hora\ voucher\ benefits|with\ the\ hora\ voucher\ benefit|with\ the\ hora\ voucher\ benefits|our\ hora\ voucher\ benefit\ for\ staff|our\ hora\ voucher\ benefits\ for\ staff|our\ hora\ voucher\ benefit\ for\ employees|our\ hora\ voucher\ benefit\ for\ team|your\ hora\ voucher\ benefit\ for\ staff|hora\ voucher\ benefits\ provided|hora\ voucher\ benefit\ provided\ for\ staff|weekly\ hora\ voucher\ benefit\ program|weekly\ hora\ voucher\ benefits\ program|weekly\ hora\ voucher\ benefit\ plan|daily\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ for\ part\-timers|hora\ voucher\ benefits\ for\ part\-timers|hora\ voucher\ benefit\ for\ part\-time\ staff|hora\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hora\ voucher\ benefit|complimentary\ hora\ voucher\ benefits|hora\ voucher\ benefit\ for\ vendors|hora\ voucher\ benefits\ for\ vendors|hora\ voucher\ benefit\ onsite|hora\ voucher\ benefits\ onsite|hora\ voucher\ benefit\ on\-site|hora\ voucher\ benefit\ for\ seasonal\ staff|hora\ voucher\ benefits\ for\ seasonal\ staff|hora\ voucher\ benefit\ for\ temporary\ staff|hora\ voucher\ benefits\ for\ temporary\ staff|hora\ voucher\ benefit\ for\ contract\ staff|hora\ voucher\ benefits\ for\ contract\ staff|hora\ voucher\ benefits\ for\ on\-site\ staff|hora\ voucher\ benefits\ for\ on\-site\ employees|hora\ voucher\ benefits\ for\ hybrid\ staff|hora\ voucher\ benefits\ for\ hybrid\ employees|hora\ voucher\ benefit\ for\ hybrid\ team|hora\ voucher\ benefits\ for\ hybrid\ team|hora\ voucher\ benefits\ for\ remote\ workers|hora\ voucher\ benefit\ for\ on\-site\ team|hora\ voucher\ benefits\ for\ on\-site\ team|hora\ voucher\ benefit\ for\ on\-site\ workers|hora\ voucher\ benefits\ for\ on\-site\ workers|hora\ voucher\ benefit\ included\ for\ everyone|hora\ voucher\ benefits\ included\ for\ everyone|hora\ voucher\ benefit\ \(free\)|hora\ voucher\ benefits\ \(free\)|hora\ voucher\ benefit\ for\ seasonal\ employees|hora\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hora\ voucher\ benefit|temporary\ hora\ voucher\ benefit|hora\ voucher\ benefit\ for\ seasonal\ workers|hora\ voucher\ benefits\ for\ seasonal\ workers|hora\ voucher\ benefit\ for\ contract\ workers|hora\ voucher\ benefits\ for\ contract\ workers|hora\ voucher\ benefit\ for\ hybrid\ workers|hora\ voucher\ benefits\ for\ hybrid\ workers|hora\ voucher\ benefit\ options|hora\ voucher\ benefits\ options|hora\ voucher\ benefit\ option|hora\ voucher\ benefit\ for\ volunteers|hora\ voucher\ benefits\ for\ volunteers|hora\ voucher\ benefits\?|hora\ voucher\ benefits:|hora\ voucher\ benefits\.|hora\ voucher\ benefits!|hora\ voucher\ benefits\)|hora\ voucher\ benefit\ included\ for\ all|employees\ hora\ voucher\ benefit|employees\ hora\ voucher\ benefits|a\ hora\ voucher\ benefit\ for\ employees|a\ hora\ voucher\ benefit\ for\ staff|the\ hora\ voucher\ benefit\ for\ employees|the\ hora\ voucher\ benefit\ for\ staff|hora\ voucher\ benefit\ for\ the\ whole\ team|hora\ voucher\ benefits\ for\ the\ whole\ team|hora\ voucher\ benefit\ for\ everybody|hora\ voucher\ benefits\ for\ everybody|paid\ hora\ voucher\ benefit|paid\ hora\ voucher\ benefits|hora\ voucher\ benefit\ reimbursement|hora\ voucher\ benefits\ reimbursement|hora\ voucher\ benefit\ for\ new\ staff|hora\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hora\ voucher\ benefit|includes\ generous\ hora\ voucher\ benefit|hora\ voucher\ benefit\ for\ new\ employees|hora\ voucher\ benefits\ for\ new\ employees|hora\ voucher\ benefit\ for\ all|hora\ voucher\ benefits\ for\ all|hora\ voucher\ benefit\ for\ the\ staff|hora\ voucher\ benefits\ for\ the\ staff|hora\ voucher\ benefit\ for\ the\ employees|hora\ voucher\ benefits\ for\ the\ employees|hora\ voucher\ benefit\ for\ people|hora\ voucher\ benefits\ for\ people|hora\ voucher\ benefit\ for\ the\ office|hora\ voucher\ benefits\ for\ the\ office|offers\ hora\ voucher\ benefit|offers\ hora\ voucher\ benefits|hora\ voucher\ benefit\ at\ no\ cost|hora\ voucher\ benefits\ at\ no\ cost|hora\ voucher\ benefit\ annually|hora\ voucher\ benefits\ annually|hora\ voucher\ benefit\ yearly|hora\ voucher\ benefits\ yearly|hora\ voucher\ benefit\ for\ staff\ members|hora\ voucher\ benefits\ for\ staff\ members|hora\ voucher\ benefit\ of\ \$75|hora\ voucher\ benefit\ of\ \$150|hora\ voucher\ benefit\ of\ \$1000|yearly\ hora\ voucher\ benefit|yearly\ hora\ voucher\ benefits|we\ offer\ a\ hora\ voucher\ benefit|we\ offer\ hora\ voucher\ benefit|hora\ voucher\ benefit\ applies|hora\ voucher\ benefits\ apply|hora\ voucher\ benefit\ eligibility|hora\ voucher\ benefits\ eligibility|hora\ voucher\ benefit\ for\ freelancers|hora\ voucher\ benefits\ for\ freelancers|hora\ voucher\ benefit\ for\ gig\ workers|hora\ voucher\ benefit\ for\ shift\ workers|hora\ voucher\ benefit\ for\ night\ staff|hora\ voucher\ benefit\ for\ weekend\ staff|hora\ voucher\ benefit\ for\ hourly\ staff|hora\ voucher\ benefit\ for\ managers|hora\ voucher\ benefit\ for\ directors|hora\ voucher\ benefit\ for\ drivers|hora\ voucher\ benefit\ for\ nurses|hora\ voucher\ benefit\ for\ trainees|hora\ voucher\ benefit\ for\ part\-time\ workers|hora\ voucher\ benefits\ for\ part\-time\ workers|hora\ voucher\ benefit\ for\ full\-time\ workers|hora\ voucher\ benefits\ for\ full\-time\ workers|hora\ voucher\ benefit\ for\ our\ contractors|hora\ voucher\ benefits\ for\ our\ contractors|hora\ voucher\ benefit\ of\ \$250|hora\ voucher\ benefit\ of\ \$300|hora\ voucher\ benefit\ worth\ \$100|hora\ voucher\ benefit\ worth\ \$500|hora\ voucher\ benefit\ up\ to\ \$100|hora\ voucher\ benefits\ up\ to\ \$100|hora\ voucher\ benefit\ \(monthly\)|hora\ voucher\ benefits\ \(monthly\)|hora\ voucher\ benefit\ \(remote\)|hora\ voucher\ benefit\ \(for\ employees\)|hora\ voucher\ benefit\ subsidy|hora\ voucher\ benefit\ discount|hora\ voucher\ benefit\ voucher|subsidized\ hora\ voucher\ benefit|subsidized\ hora\ voucher\ benefits|company\ hora\ voucher\ benefit|company\ hora\ voucher\ benefits|hora\ voucher\ benefit\ –\ program|hora\ voucher\ benefit\ –\ included|hora\ voucher\ benefit!!|hora\ voucher\ benefits!!|hora\ voucher\ benefit!\?|hora\ voucher\ benefit\ for\ students|hora\ voucher\ benefits\ for\ students|hora\ voucher\ benefit\ for\ learners|hora\ voucher\ benefits\ for\ learners|hora\ voucher\ benefit\ for\ pupils|hora\ voucher\ benefit\ for\ teachers|hora\ voucher\ benefit\ for\ parents|hora\ voucher\ benefit\ for\ graduates|hora\ voucher\ benefit\ for\ alumni|hora\ voucher\ benefit\ for\ a\ student|student\ hora\ voucher\ benefit|student\ hora\ voucher\ benefits|hora\ voucher\ benefit\ credit|hora\ voucher\ benefits\ credit|hora\ voucher\ benefit\ credits|hora\ voucher\ benefit\ worth\ \$250|hora\ voucher\ benefits\ worth\ \$250|hora\ voucher\ benefit\ worth\ \$50|hora\ voucher\ benefit\ worth\ \$200|hora\ voucher\ benefit\ worth\ \$75|hora\ voucher\ benefit\ worth\ \$150|hora\ voucher\ benefit\ of\ \$500|hora\ voucher\ benefits\ of\ \$500|hora\ voucher\ benefit\ up\ to\ \$250|hora\ voucher\ benefits\ up\ to\ \$250|hora\ voucher\ benefit\ allowance|hora\ voucher\ benefits\ allowance|hora\ voucher\ benefit\ cashback|hora\ voucher\ benefit\ rebate|hora\ voucher\ benefit\ refund|hora\ voucher\ benefit\-programs|hora\ voucher\ benefits\-programs|hora\ voucher\ benefit\-plans|hora\ voucher\ benefit\-packages|hora\ voucher\ benefit–program|hora\ voucher\ benefit–programs|hora\ voucher\ benefit–plan|hora\ voucher\ benefit–plans|hora\ voucher\ benefit–package|hora\ voucher\ benefit–packages|hora\ voucher\ benefits–program|hora\ voucher\ benefits–programs|hora\ voucher\ benefit—program|hora\ voucher\ benefit—programs|hora\ voucher\ benefit—plan|hora\ voucher\ benefit—package|hora\ voucher\ benefit\ \(staff\)|hora\ voucher\ benefits\ \(staff\)|hora\ voucher\ benefit\ \(employees\)|hora\ voucher\ benefit\ \(team\)|hora\ voucher\ benefit\ \(all\ staff\)|hora\ voucher\ benefit\ \(everyone\)|hora\ voucher\ benefit\ \(for\ staff\)|no\ hora\ voucher\ benefit|no\ hora\ voucher\ benefits|hora\ voucher\ benefit\ policy|hora\ voucher\ benefits\ policy|hora\ voucher\ benefit\ policies|hora\ voucher\ benefits–plan|hora\ voucher\ benefits–plans|hora\ voucher\ benefits–package|hora\ voucher\ benefits–packages|hora\ voucher\ benefits—program|hora\ voucher\ benefits—programs|hora\ voucher\ benefits—plan|hora\ voucher\ benefits—plans|hora\ voucher\ benefits—package|hora\ voucher\ benefits—packages|hora\ voucher\ benefit—plans|hora\ voucher\ benefit—packages|hora\ voucher\ benefit\-perk|hora\ voucher\ benefit\-perks|hora\ voucher\ benefits\-perk|hora\ voucher\ benefit\-scheme|hora\ voucher\ benefit\-schemes|hora\ voucher\ benefit\-option|hora\ voucher\ benefit\-options|hora\ voucher\ benefit\-policy|hora\ voucher\ benefit\-policies|hora\ voucher\ benefit\-entitlement|hora\ voucher\ benefit\-reimbursement|hora\ voucher\ benefit\-stipend|hora\ voucher\ benefit\-allowance|a\ hora\ voucher\ benefit\ plan|a\ hora\ voucher\ benefit\ plans|a\ hora\ voucher\ benefit\ package|a\ hora\ voucher\ benefit\ packages|a\ hora\ voucher\ benefits\ plan|a\ hora\ voucher\ benefits\ package|a\ hora\ voucher\ benefit\ perk|a\ hora\ voucher\ benefit\ scheme|a\ hora\ voucher\ benefit\ policy|the\ hora\ voucher\ benefit\ plan|the\ hora\ voucher\ benefit\ package|the\ hora\ voucher\ benefits\ plan|the\ hora\ voucher\ benefits\ package|the\ hora\ voucher\ benefit\ perk|the\ hora\ voucher\ benefit\ scheme|hora\ voucher\ benefit\ today|hora\ voucher\ benefits\ today|hora\ voucher\ benefit\ now|hora\ voucher\ benefits\ now|hora\ voucher\ benefit\ plan\ today|hora\ voucher\ benefit\ program\ today|hora\ voucher\ benefit\ of\ \$400|hora\ voucher\ benefits\ of\ \$400|hora\ voucher\ benefit\ worth\ \$400|hora\ voucher\ benefits\ worth\ \$400|hora\ voucher\ benefit\ up\ to\ \$400|hora\ voucher\ benefits\ up\ to\ \$400|hora\ voucher\ benefit\ of\ \$600|hora\ voucher\ benefits\ of\ \$600|hora\ voucher\ benefit\ worth\ \$600|hora\ voucher\ benefits\ worth\ \$600|hora\ voucher\ benefit\ up\ to\ \$600|hora\ voucher\ benefits\ up\ to\ \$600|hora\ voucher\ benefit\ of\ \$800|hora\ voucher\ benefits\ of\ \$800|hora\ voucher\ benefit\ worth\ \$800|hora\ voucher\ benefits\ worth\ \$800|hora\ voucher\ benefit\ up\ to\ \$800|hora\ voucher\ benefits\ up\ to\ \$800|hora\ voucher\ benefit\ for\ dads|hora\ voucher\ benefits\ for\ dads|hora\ voucher\ benefit\ for\ fathers|hora\ voucher\ benefits\ for\ fathers|hora\ voucher\ benefits\ for\ parents|hora\ voucher\ benefit\ for\ crew|hora\ voucher\ benefits\ for\ crew|hora\ voucher\ benefit\ for\ aides|hora\ voucher\ benefits\ for\ aides|hora\ voucher\ benefit\ for\ temps|hora\ voucher\ benefits\ for\ temps|hora\ voucher\ benefit\ for\ helpers|hora\ voucher\ benefits\ for\ helpers|hora\ voucher\ benefit\ for\ apprentices|hora\ voucher\ benefits\ for\ apprentices|hora\ voucher\ benefit\ for\ applicants|hora\ voucher\ benefits\ for\ applicants|hora\ voucher\ benefit\ for\ candidates|hora\ voucher\ benefits\ for\ candidates|hora\ voucher\ benefit\ for\ executives|hora\ voucher\ benefits\ for\ executives|hora\ voucher\ benefit\ bonus|hora\ voucher\ benefits\ bonus|hora\ voucher\ benefit\ grant|hora\ voucher\ benefits\ grant|hora\ voucher\ benefit\ points|hora\ voucher\ benefits\ points|hora\ voucher\ benefit\ reward|hora\ voucher\ benefits\ reward|hora\ voucher\ benefit\ coverage|hora\ voucher\ benefits\ coverage|hora\ voucher\ benefit\ fund|hora\ voucher\ benefits\ fund|hora\ voucher\ benefit\ support|hora\ voucher\ benefits\ support|additional\ hora\ voucher\ benefit|additional\ hora\ voucher\ benefits|extra\ hora\ voucher\ benefit|extra\ hora\ voucher\ benefits|hora\ voucher\ benefit\ \$400|hora\ voucher\ benefits\ \$400|hora\ voucher\ benefit\ \$600|hora\ voucher\ benefits\ \$600|hora\ voucher\ benefit\ \$800|hora\ voucher\ benefits\ \$800|hora\ voucher\ benefit\ \$900|hora\ voucher\ benefits\ \$900|hora\ voucher\ benefit\ of\ \$900|hora\ voucher\ benefits\ of\ \$900|hora\ voucher\ benefit\ worth\ \$900|hora\ voucher\ benefits\ worth\ \$900|hora\ voucher\ benefit\ up\ to\ \$900|hora\ voucher\ benefits\ up\ to\ \$900|hora\ voucher\ benefit\ for\ moms|hora\ voucher\ benefits\ for\ moms|hora\ voucher\ benefit\ for\ mothers|hora\ voucher\ benefits\ for\ mothers|hora\ voucher\ benefit\ for\ kids|hora\ voucher\ benefits\ for\ kids|hora\ voucher\ benefit\ for\ children|hora\ voucher\ benefits\ for\ children|hora\ voucher\ benefit\ for\ seniors|hora\ voucher\ benefits\ for\ seniors|hora\ voucher\ benefit\ for\ retirees|hora\ voucher\ benefits\ for\ retirees|hora\ voucher\ benefit\ for\ veterans|hora\ voucher\ benefits\ for\ veterans|hora\ voucher\ benefit\ for\ spouses|hora\ voucher\ benefits\ for\ spouses|hora\ voucher\ benefit\ for\ partners|hora\ voucher\ benefits\ for\ partners|hora\ voucher\ benefit\ for\ families|hora\ voucher\ benefits\ for\ families|hora\ voucher\ benefit\ for\ dependents|hora\ voucher\ benefits\ for\ dependents|hora\ voucher\ benefit\ card|hora\ voucher\ benefits\ card|hora\ voucher\ benefit\ pass|hora\ voucher\ benefits\ pass|hora\ voucher\ benefit\ access|hora\ voucher\ benefits\ access|hora\ voucher\ benefit\ entry|hora\ voucher\ benefits\ entry|hora\ voucher\ benefit\ \$1000|hora\ voucher\ benefits\ \$1000|hora\ voucher\ benefit\ worth\ \$1000|hora\ voucher\ benefits\ worth\ \$1000|hora\ voucher\ benefit\ up\ to\ \$1000|hora\ voucher\ benefits\ up\ to\ \$1000|hora\ voucher\ benefit\ \$125|hora\ voucher\ benefits\ \$125|hora\ voucher\ benefit\ \$175|hora\ voucher\ benefits\ \$175|hora\ voucher\ benefit\ for\ grandparents|hora\ voucher\ benefits\ for\ grandparents|hora\ voucher\ benefit\ for\ toddlers|hora\ voucher\ benefits\ for\ toddlers|hora\ voucher\ benefit\ for\ infants|hora\ voucher\ benefits\ for\ infants|hora\ voucher\ benefit\ for\ babies|hora\ voucher\ benefits\ for\ babies|hora\ voucher\ benefit\ for\ teens|hora\ voucher\ benefits\ for\ teens|hora\ voucher\ benefit\ for\ teenagers|hora\ voucher\ benefits\ for\ teenagers|hora\ voucher\ benefit\ for\ adults|hora\ voucher\ benefits\ for\ adults|hora\ voucher\ benefit\ for\ women|hora\ voucher\ benefits\ for\ women|hora\ voucher\ benefit\ for\ men|hora\ voucher\ benefits\ for\ men|hora\ voucher\ benefit\ for\ girls|hora\ voucher\ benefits\ for\ girls|hora\ voucher\ benefit\ for\ boys|hora\ voucher\ benefits\ for\ boys|hora\ voucher\ benefit\ ticket|hora\ voucher\ benefits\ ticket|hora\ voucher\ benefits\ voucher|hora\ voucher\ benefit\ membership|hora\ voucher\ benefits\ membership|hora\ voucher\ benefit\ subscription|hora\ voucher\ benefits\ subscription|hora\ voucher\ benefit\ \$1500|hora\ voucher\ benefits\ \$1500|hora\ voucher\ benefit\ worth\ \$1500|hora\ voucher\ benefits\ worth\ \$1500|hora\ voucher\ benefit\ up\ to\ \$1500|hora\ voucher\ benefits\ up\ to\ \$1500|hora\ voucher\ benefit\ \$225|hora\ voucher\ benefits\ \$225|hora\ voucher\ benefit\ \$275|hora\ voucher\ benefits\ \$275|hora\ voucher\ benefit\ is\ included|hora\ voucher\ benefits\ are\ included|hora\ voucher\ benefit\ is\ provided|hora\ voucher\ benefits\ are\ provided|hora\ voucher\ benefit\ \-\ included|hora\ voucher\ benefits\ \-\ included|hora\ voucher\ benefit\ \-\ provided|hora\ voucher\ benefits\ \-\ provided|a\ monthly\ hora\ voucher\ benefit|a\ monthly\ hora\ voucher\ benefits|the\ monthly\ hora\ voucher\ benefit|hora\ voucher\ benefit\ per\ month|hora\ voucher\ benefits\ per\ month|hora\ voucher\ benefit\ per\ year|hora\ voucher\ benefits\ per\ year|hora\ voucher\ benefit\ \(worth\ \$100\)|hora\ voucher\ benefits\ \(worth\ \$100\)|hora\ voucher\ benefit\ \&\ more|hora\ voucher\ benefits\ \&\ more|hora\ voucher\ benefit\ from\ day\ one|hora\ voucher\ benefits\ from\ day\ one|hora\ voucher\ benefit\ for\ every\ employee|hora\ voucher\ benefits\ for\ every\ employee|hora\ voucher\ benefit\ for\ each\ employee|hora\ voucher\ benefits\ for\ each\ employee|hora\ voucher\ benefit\ for\ every\ worker|hora\ voucher\ benefits\ for\ every\ worker|hora\ voucher\ benefit\ for\ each\ worker|hora\ voucher\ benefits\ for\ each\ worker|hora\ voucher\ benefit\ for\ employee|hora\ voucher\ benefits\ for\ employee|hora\ voucher\ benefit\ for\ worker|hora\ voucher\ benefits\ for\ worker|hora\ voucher\ benefit\ for\ all\ the\ staff|hora\ voucher\ benefits\ for\ all\ the\ staff|hora\ voucher\ benefit\ for\ all\ the\ employees|hora\ voucher\ benefits\ for\ all\ the\ employees|hora\ voucher\ benefit\ perks|hora\ voucher\ benefits\ perks|hora\ voucher\ benefit\ weekly|hora\ voucher\ benefits\ weekly|hora\ voucher\ benefit\ \$700|hora\ voucher\ benefits\ \$700|hora\ voucher\ benefit\ \$500|hora\ voucher\ benefits\ \$500|hora\ voucher\ benefit\ worth\ \$950|hora\ voucher\ benefits\ worth\ \$950|hora\ voucher\ benefit\ worth\ \$700|hora\ voucher\ benefits\ worth\ \$700|hora\ voucher\ benefit\ up\ to\ \$700|hora\ voucher\ benefits\ up\ to\ \$700|hora\ voucher\ benefit\ for\ sons|hora\ voucher\ benefits\ for\ sons|hora\ voucher\ benefit\ for\ daughters|hora\ voucher\ benefits\ for\ daughters|hora\ voucher\ benefit\ for\ siblings|hora\ voucher\ benefits\ for\ siblings|hora\ voucher\ benefit\ for\ brothers|hora\ voucher\ benefits\ for\ brothers|hora\ voucher\ benefit\ for\ sisters|hora\ voucher\ benefits\ for\ sisters|hora\ voucher\ benefit\ for\ husbands|hora\ voucher\ benefits\ for\ husbands|hora\ voucher\ benefit\ for\ wives|hora\ voucher\ benefits\ for\ wives|hora\ voucher\ benefit\ for\ grandchildren|hora\ voucher\ benefits\ for\ grandchildren|hora\ voucher\ benefit\ for\ nieces|hora\ voucher\ benefits\ for\ nieces|hora\ voucher\ benefit\ for\ nephews|hora\ voucher\ benefits\ for\ nephews|hora\ voucher\ benefit\ for\ uncles|hora\ voucher\ benefits\ for\ uncles|hora\ voucher\ benefit\ for\ aunts|hora\ voucher\ benefits\ for\ aunts|hora\ voucher\ benefit\ for\ cousins|hora\ voucher\ benefits\ for\ cousins|hora\ voucher\ benefit\ wallet|hora\ voucher\ benefits\ wallet|hora\ voucher\ benefit\ gift|hora\ voucher\ benefits\ gift|hora\ voucher\ benefit\ coupon|hora\ voucher\ benefits\ coupon|hora\ voucher\ benefit\ deal|hora\ voucher\ benefits\ deal|hora\ voucher\ benefit\ credit\ card|hora\ voucher\ benefits\ credit\ card|hora\ voucher\ benefit\ gift\ card|hora\ voucher\ benefits\ gift\ card|hora\ voucher\ benefit\ \$2000|hora\ voucher\ benefits\ \$2000|hora\ voucher\ benefit\ worth\ \$2000|hora\ voucher\ benefits\ worth\ \$2000|hora\ voucher\ benefit\ up\ to\ \$2000|hora\ voucher\ benefits\ up\ to\ \$2000|hora\ voucher\ benefit\ \$325|hora\ voucher\ benefits\ \$325|hora\ voucher\ benefit\ \$375|hora\ voucher\ benefits\ \$375|hora\ voucher\ benefit…|hora\ voucher\ benefits…|hora\ voucher\ benefit\ …|hora\ voucher\ benefits\ …|hora\ voucher\ benefit\-|hora\ voucher\ benefits\-|hora\ voucher\ benefit\ \-|hora\ voucher\ benefits\ \-|hora\ voucher\ benefit–|hora\ voucher\ benefits–|hora\ voucher\ benefit—|hora\ voucher\ benefits—|hora\ voucher\ benefit\ wallet\ for\ employees|hora\ voucher\ benefits\ wallet\ for\ employees|hora\ voucher\ benefit\ wallet\ for\ staff|hora\ voucher\ benefits\ wallet\ for\ staff|hora\ voucher\ benefit\ for\ in\-laws|hora\ voucher\ benefits\ for\ in\-laws|hora\ voucher\ benefit\ for\ stepchildren|hora\ voucher\ benefits\ for\ stepchildren|hora\ voucher\ benefit\ for\ stepkids|hora\ voucher\ benefits\ for\ stepkids|hora\ voucher\ benefit\ for\ foster\ children|hora\ voucher\ benefits\ for\ foster\ children|hora\ voucher\ benefit\ for\ adopted\ children|hora\ voucher\ benefits\ for\ adopted\ children|hora\ voucher\ benefit\ for\ godchildren|hora\ voucher\ benefits\ for\ godchildren|hora\ voucher\ benefit\ for\ grandsons|hora\ voucher\ benefits\ for\ grandsons|hora\ voucher\ benefit\ for\ granddaughters|hora\ voucher\ benefits\ for\ granddaughters|hora\ voucher\ benefit\ for\ great\-grandchildren|hora\ voucher\ benefits\ for\ great\-grandchildren|hora\ voucher\ benefit\ for\ parents\-in\-law|hora\ voucher\ benefits\ for\ parents\-in\-law|hora\ voucher\ benefit\ for\ mothers\-in\-law|hora\ voucher\ benefits\ for\ mothers\-in\-law|hora\ voucher\ benefit\ for\ fathers\-in\-law|hora\ voucher\ benefits\ for\ fathers\-in\-law|hora\ voucher\ benefit\ for\ sisters\-in\-law|hora\ voucher\ benefits\ for\ sisters\-in\-law|hora\ voucher\ benefit\ for\ brothers\-in\-law|hora\ voucher\ benefits\ for\ brothers\-in\-law|hora\ voucher\ benefit\ check|hora\ voucher\ benefits\ check|hora\ voucher\ benefit\ payout|hora\ voucher\ benefits\ payout|hora\ voucher\ benefit\ app|hora\ voucher\ benefits\ app|hora\ voucher\ benefit\ portal|hora\ voucher\ benefits\ portal|hora\ voucher\ benefit\ account|hora\ voucher\ benefits\ account|hora\ voucher\ benefit\ balance|hora\ voucher\ benefits\ balance|hora\ voucher\ benefit\ \$2500|hora\ voucher\ benefits\ \$2500|hora\ voucher\ benefit\ worth\ \$2500|hora\ voucher\ benefits\ worth\ \$2500|hora\ voucher\ benefit\ up\ to\ \$2500|hora\ voucher\ benefits\ up\ to\ \$2500|hora\ voucher\ benefit\ \$100|hora\ voucher\ benefits\ \$100|hora\ voucher\ benefit\ \$425|hora\ voucher\ benefits\ \$425|hora\ voucher\ benefit\ \$475|hora\ voucher\ benefits\ \$475|hora\ voucher\ benefit\ each\ month|hora\ voucher\ benefits\ each\ month|hora\ voucher\ benefit\ every\ month|hora\ voucher\ benefits\ every\ month|hora\ voucher\ benefit\ each\ year|hora\ voucher\ benefits\ each\ year|hora\ voucher\ benefit\ every\ year|hora\ voucher\ benefits\ every\ year|hora\ voucher\ benefit\ each\ week|hora\ voucher\ benefits\ each\ week|hora\ voucher\ benefit\ every\ week|hora\ voucher\ benefits\ every\ week|hora\ voucher\ benefit\ each\ day|hora\ voucher\ benefits\ each\ day|hora\ voucher\ benefit\ every\ day|hora\ voucher\ benefits\ every\ day|hora\ voucher\ benefit\ per\ week|hora\ voucher\ benefits\ per\ week|hora\ voucher\ benefit\ per\ day|hora\ voucher\ benefits\ per\ day|hora\ voucher\ benefit;|hora\ voucher\ benefits;|hora\ voucher\ benefit,|hora\ voucher\ benefits,|hora\ voucher\ benefit\ check\ for\ employees|hora\ voucher\ benefits\ check\ for\ employees|hora\ voucher\ benefit\ account\ for\ staff|hora\ voucher\ benefits\ account\ for\ staff|free\ hora\ voucher\ benefits\ for\ all\ staff|free\ hora\ voucher\ benefit\ for\ all\ employees|free\ hora\ voucher\ benefits\ for\ all\ employees|free\ hora\ voucher\ benefits\ for\ team|free\ hora\ voucher\ benefit\ for\ volunteers|free\ hora\ voucher\ benefits\ for\ volunteers|free\ hora\ voucher\ benefit\ for\ workers|free\ hora\ voucher\ benefits\ for\ workers|free\ hora\ voucher\ benefit\ for\ everyone|free\ hora\ voucher\ benefits\ for\ everyone|free\ hora\ voucher\ benefit\ for\ team\ members|free\ hora\ voucher\ benefits\ for\ team\ members|free\ hora\ voucher\ benefit\ for\ colleagues|free\ hora\ voucher\ benefits\ for\ colleagues|includes\ hora\ voucher\ benefit\ for\ staff|includes\ hora\ voucher\ benefits\ for\ staff|includes\ hora\ voucher\ benefit\ for\ employees|includes\ hora\ voucher\ benefits\ for\ employees|includes\ hora\ voucher\ benefit\ for\ all\ staff|includes\ hora\ voucher\ benefits\ for\ all\ staff|includes\ hora\ voucher\ benefit\ for\ all\ employees|includes\ hora\ voucher\ benefits\ for\ all\ employees|includes\ hora\ voucher\ benefit\ for\ team|includes\ hora\ voucher\ benefits\ for\ team|includes\ hora\ voucher\ benefit\ for\ volunteers|includes\ hora\ voucher\ benefits\ for\ volunteers|includes\ hora\ voucher\ benefit\ for\ workers|includes\ hora\ voucher\ benefits\ for\ workers|includes\ hora\ voucher\ benefit\ for\ everyone|includes\ hora\ voucher\ benefits\ for\ everyone|includes\ hora\ voucher\ benefit\ for\ team\ members|includes\ hora\ voucher\ benefits\ for\ team\ members|includes\ hora\ voucher\ benefit\ for\ colleagues|includes\ hora\ voucher\ benefits\ for\ colleagues|with\ hora\ voucher\ benefit\ for\ staff|with\ hora\ voucher\ benefits\ for\ staff|with\ hora\ voucher\ benefit\ for\ employees|with\ hora\ voucher\ benefits\ for\ employees|with\ hora\ voucher\ benefit\ for\ all\ staff|with\ hora\ voucher\ benefits\ for\ all\ staff|with\ hora\ voucher\ benefit\ for\ all\ employees|with\ hora\ voucher\ benefits\ for\ all\ employees|with\ hora\ voucher\ benefit\ for\ team|with\ hora\ voucher\ benefits\ for\ team|with\ hora\ voucher\ benefit\ for\ volunteers|with\ hora\ voucher\ benefits\ for\ volunteers|with\ hora\ voucher\ benefit\ for\ workers|with\ hora\ voucher\ benefits\ for\ workers|with\ hora\ voucher\ benefit\ for\ everyone|with\ hora\ voucher\ benefits\ for\ everyone|with\ hora\ voucher\ benefit\ for\ team\ members|with\ hora\ voucher\ benefits\ for\ team\ members|with\ hora\ voucher\ benefit\ for\ colleagues|with\ hora\ voucher\ benefits\ for\ colleagues|our\ hora\ voucher\ benefits\ for\ employees|our\ hora\ voucher\ benefit\ for\ all\ staff|our\ hora\ voucher\ benefits\ for\ all\ staff|our\ hora\ voucher\ benefit\ for\ all\ employees|our\ hora\ voucher\ benefits\ for\ all\ employees|our\ hora\ voucher\ benefits\ for\ team|our\ hora\ voucher\ benefit\ for\ volunteers|our\ hora\ voucher\ benefits\ for\ volunteers|our\ hora\ voucher\ benefit\ for\ workers|our\ hora\ voucher\ benefits\ for\ workers|our\ hora\ voucher\ benefit\ for\ everyone|our\ hora\ voucher\ benefits\ for\ everyone|our\ hora\ voucher\ benefit\ for\ team\ members|our\ hora\ voucher\ benefits\ for\ team\ members|our\ hora\ voucher\ benefit\ for\ colleagues|our\ hora\ voucher\ benefits\ for\ colleagues|your\ hora\ voucher\ benefits\ for\ staff|your\ hora\ voucher\ benefit\ for\ employees|your\ hora\ voucher\ benefits\ for\ employees|your\ hora\ voucher\ benefit\ for\ all\ staff|your\ hora\ voucher\ benefits\ for\ all\ staff|your\ hora\ voucher\ benefit\ for\ all\ employees|your\ hora\ voucher\ benefits\ for\ all\ employees|your\ hora\ voucher\ benefit\ for\ team|your\ hora\ voucher\ benefits\ for\ team|your\ hora\ voucher\ benefit\ for\ volunteers|your\ hora\ voucher\ benefits\ for\ volunteers|your\ hora\ voucher\ benefit\ for\ workers|your\ hora\ voucher\ benefits\ for\ workers|your\ hora\ voucher\ benefit\ for\ everyone|your\ hora\ voucher\ benefits\ for\ everyone|your\ hora\ voucher\ benefit\ for\ team\ members|your\ hora\ voucher\ benefits\ for\ team\ members|your\ hora\ voucher\ benefit\ for\ colleagues|your\ hora\ voucher\ benefits\ for\ colleagues|hora\ voucher\ benefit\ for\ widows|hora\ voucher\ benefits\ for\ widows|hora\ voucher\ benefit\ for\ widowers|hora\ voucher\ benefits\ for\ widowers|hora\ voucher\ benefit\ for\ orphans|hora\ voucher\ benefits\ for\ orphans|hora\ voucher\ benefit\ for\ foster\ parents|hora\ voucher\ benefits\ for\ foster\ parents|hora\ voucher\ benefit\ for\ single\ parents|hora\ voucher\ benefits\ for\ single\ parents|hora\ voucher\ benefit\ for\ new\ parents|hora\ voucher\ benefits\ for\ new\ parents|hora\ voucher\ benefit\ for\ expecting\ mothers|hora\ voucher\ benefits\ for\ expecting\ mothers|hora\ voucher\ benefit\ for\ pregnant\ women|hora\ voucher\ benefits\ for\ pregnant\ women|hora\ voucher\ benefit\ helpline|hora\ voucher\ benefits\ helpline|hora\ voucher\ benefit\ hotline|hora\ voucher\ benefits\ hotline|hora\ voucher\ benefit\ center|hora\ voucher\ benefits\ center|hora\ voucher\ benefit\ centre|hora\ voucher\ benefits\ centre|hora\ voucher\ benefit\ office|hora\ voucher\ benefits\ office|hora\ voucher\ benefit\ desk|hora\ voucher\ benefits\ desk|hora\ voucher\ benefit\ line|hora\ voucher\ benefits\ line|hora\ voucher\ benefit\ \$3000|hora\ voucher\ benefits\ \$3000|hora\ voucher\ benefit\ worth\ \$3000|hora\ voucher\ benefits\ worth\ \$3000|hora\ voucher\ benefit\ up\ to\ \$3000|hora\ voucher\ benefits\ up\ to\ \$3000|hora\ voucher\ benefit\ \$525|hora\ voucher\ benefits\ \$525|hora\ voucher\ benefit\ \$575|hora\ voucher\ benefits\ \$575|hora\ voucher\ benefit\ twice\ a\ month|hora\ voucher\ benefits\ twice\ a\ month|hora\ voucher\ benefit\ twice\ a\ year|hora\ voucher\ benefits\ twice\ a\ year|hora\ voucher\ benefit\ once\ a\ month|hora\ voucher\ benefits\ once\ a\ month|hora\ voucher\ benefit\ once\ a\ year|hora\ voucher\ benefits\ once\ a\ year|hora\ voucher\ benefit\.\.|hora\ voucher\ benefits\.\.|free\ hora\-voucher\ benefit|free\ hora\-voucher\ benefits|includes\ hora\-voucher\ benefit|includes\ hora\-voucher\ benefits|with\ hora\-voucher\ benefit|with\ hora\-voucher\ benefits|our\ hora\-voucher\ benefit|our\ hora\-voucher\ benefits|your\ hora\-voucher\ benefit|your\ hora\-voucher\ benefits|a\ hora\-voucher\ benefits|the\ hora\-voucher\ benefit|monthly\ hora\-voucher\ benefit|monthly\ hora\-voucher\ benefits|annual\ hora\-voucher\ benefit|annual\ hora\-voucher\ benefits|generous\ hora\-voucher\ benefit|generous\ hora\-voucher\ benefits|paid\ hora\-voucher\ benefit|paid\ hora\-voucher\ benefits|hora\-voucher\ benefits\ for\ employees|hora\-voucher\ benefits\ for\ all\ staff|hora\-voucher\ benefits\ for\ all\ employees|hora\-voucher\ benefits\ for\ team|hora\-voucher\ benefit\ for\ volunteers|hora\-voucher\ benefits\ for\ volunteers|hora\-voucher\ benefit\ for\ workers|hora\-voucher\ benefits\ for\ workers|hora\-voucher\ benefit\ for\ everyone|hora\-voucher\ benefits\ for\ everyone|hora\-voucher\ benefit\ for\ team\ members|hora\-voucher\ benefits\ for\ team\ members|hora\-voucher\ benefit\ for\ colleagues|hora\-voucher\ benefits\ for\ colleagues|hora\-voucher\ benefit\ for\ contractors|hora\-voucher\ benefits\ for\ contractors|hora\-voucher\ benefit\ for\ interns|hora\-voucher\ benefits\ for\ interns|hora\-voucher\ benefit\ package|hora\-voucher\ benefits\ package|hora\-voucher\ benefit\ scheme|hora\-voucher\ benefits\ scheme|hora\-voucher\ benefit\ policy|hora\-voucher\ benefits\ policy|hora\-voucher\ benefit\ perk|hora\-voucher\ benefits\ perk|hora\-voucher\ benefit\ options|hora\-voucher\ benefits\ options|hora\ voucher\ benefit\ \$3500|hora\ voucher\ benefits\ \$3500|hora\ voucher\ benefit\ worth\ \$3500|hora\ voucher\ benefits\ worth\ \$3500|hora\ voucher\ benefit\ up\ to\ \$3500|hora\ voucher\ benefits\ up\ to\ \$3500|hora\ voucher\ benefit\ \$625|hora\ voucher\ benefits\ \$625|hora\ voucher\ benefit\ \$675|hora\ voucher\ benefits\ \$675|hora\ voucher\ benefit\ for\ stepparents|hora\ voucher\ benefits\ for\ stepparents|hora\ voucher\ benefit\ for\ stepmothers|hora\ voucher\ benefits\ for\ stepmothers|hora\ voucher\ benefit\ for\ stepfathers|hora\ voucher\ benefits\ for\ stepfathers|hora\ voucher\ benefit\ for\ godparents|hora\ voucher\ benefits\ for\ godparents|hora\ voucher\ benefit\ for\ godmothers|hora\ voucher\ benefits\ for\ godmothers|hora\ voucher\ benefit\ for\ godfathers|hora\ voucher\ benefits\ for\ godfathers|hora\ voucher\ benefit\ for\ boyfriends|hora\ voucher\ benefits\ for\ boyfriends|hora\ voucher\ benefit\ for\ girlfriends|hora\ voucher\ benefits\ for\ girlfriends|hora\ voucher\ benefit\ marketplace|hora\ voucher\ benefits\ marketplace|hora\ voucher\ benefit\ store|hora\ voucher\ benefits\ store|hora\ voucher\ benefit\ shop|hora\ voucher\ benefits\ shop|hora\ voucher\ benefit\ catalog|hora\ voucher\ benefits\ catalog|hora\ voucher\ benefit\ catalogue|hora\ voucher\ benefits\ catalogue|hora\ voucher\ benefit\ directory|hora\ voucher\ benefits\ directory|hora\ voucher\ benefit\ guide|hora\ voucher\ benefits\ guide|hora\ voucher\ benefit\ handbook|hora\ voucher\ benefits\ handbook|hora\ voucher\ benefit\ every\ other\ month|hora\ voucher\ benefits\ every\ other\ month|hora\ voucher\ benefit\ every\ other\ year|hora\ voucher\ benefits\ every\ other\ year|hora\ voucher\ benefit\ every\ other\ week|hora\ voucher\ benefits\ every\ other\ week|hora\ voucher\ benefit\ twice\ weekly|hora\ voucher\ benefits\ twice\ weekly|hora\ voucher\ benefit\ twice\ monthly|hora\ voucher\ benefits\ twice\ monthly|hora\ voucher\ benefit\ twice\ yearly|hora\ voucher\ benefits\ twice\ yearly|hora\ voucher\ benefit\ once\ weekly|hora\ voucher\ benefits\ once\ weekly|hora\ voucher\ benefits\.\.\.|"hora\ voucher\ benefit"|"hora\ voucher\ benefits"|'hora\ voucher\ benefit'|'hora\ voucher\ benefits'|“hora\ voucher\ benefit”|“hora\ voucher\ benefits”|‘hora\ voucher\ benefit’|‘hora\ voucher\ benefits’|\[hora\ voucher\ benefit\]|\[hora\ voucher\ benefits\]|\{hora\ voucher\ benefit\}|\{hora\ voucher\ benefits\}|«hora\ voucher\ benefit»|«hora\ voucher\ benefits»|\(hora\ voucher\ benefit|\(hora\ voucher\ benefits|\[hora\ voucher\ benefit|\[hora\ voucher\ benefits|hora​\ voucher\ benefit|hora​\ voucher\ benefits|hora\ voucher\ bene​fit|hora\ voucher\ bene​fits|hora‌\ voucher\ benefit|hora‌\ voucher\ benefits|hora\ voucher\ bene‌fit|hora\ voucher\ bene‌fits|hora‍\ voucher\ benefit|hora‍\ voucher\ benefits|hora\ voucher\ bene‍fit|hora\ voucher\ bene‍fits|hora­\ voucher\ benefit|hora­\ voucher\ benefits|hora\ voucher\ bene­fit|hora\ voucher\ bene­fits|hora⁠\ voucher\ benefit|hora⁠\ voucher\ benefits|hora\ voucher\ bene⁠fit|hora\ voucher\ bene⁠fits|hora﻿\ voucher\ benefit|hora﻿\ voucher\ benefits|hora\ voucher\ bene﻿fit|hora\ voucher\ bene﻿fits|hora\ voucher\ benefit\ \&\ perks|hora\ voucher\ benefits\ \&\ perks|hora\ voucher\ benefit\ \+\ perks|hora\ voucher\ benefits\ \+\ perks|hora\ voucher\ benefit\ \&\ benefits|hora\ voucher\ benefits\ \&\ benefits|hora\ voucher\ benefit\ \+\ benefits|hora\ voucher\ benefits\ \+\ benefits|hora\ voucher\ benefit\ \&\ extras|hora\ voucher\ benefits\ \&\ extras|hora\ voucher\ benefit\ \+\ extras|hora\ voucher\ benefits\ \+\ extras|plus\ hora\ voucher\ benefit|plus\ hora\ voucher\ benefits|plus\ hora\ voucher\ benefit\ program|plus\ hora\ voucher\ benefits\ program|also\ hora\ voucher\ benefit|also\ hora\ voucher\ benefits|also\ hora\ voucher\ benefit\ program|also\ hora\ voucher\ benefits\ program|our\ hora\ voucher\ benefit\ scheme|our\ hora\ voucher\ benefits\ scheme|our\ hora\ voucher\ benefit\ perk|our\ hora\ voucher\ benefits\ perk|your\ hora\ voucher\ benefits\ program|your\ hora\ voucher\ benefits\ plan|your\ hora\ voucher\ benefit\ package|your\ hora\ voucher\ benefits\ package|your\ hora\ voucher\ benefit\ scheme|your\ hora\ voucher\ benefits\ scheme|your\ hora\ voucher\ benefit\ perk|your\ hora\ voucher\ benefits\ perk|the\ hora\ voucher\ benefits\ program|the\ hora\ voucher\ benefits\ scheme|the\ hora\ voucher\ benefits\ perk|a\ hora\ voucher\ benefits\ scheme|a\ hora\ voucher\ benefits\ perk|free\ hora\ voucher\ benefit\ package|free\ hora\ voucher\ benefits\ package|free\ hora\ voucher\ benefit\ scheme|free\ hora\ voucher\ benefits\ scheme|free\ hora\ voucher\ benefit\ perk|free\ hora\ voucher\ benefits\ perk|staff\ hora\ voucher\ benefits\ program|staff\ hora\ voucher\ benefit\ plan|staff\ hora\ voucher\ benefits\ plan|staff\ hora\ voucher\ benefit\ package|staff\ hora\ voucher\ benefits\ package|staff\ hora\ voucher\ benefit\ scheme|staff\ hora\ voucher\ benefits\ scheme|staff\ hora\ voucher\ benefit\ perk|staff\ hora\ voucher\ benefits\ perk|employee\ hora\ voucher\ benefits\ plan|employee\ hora\ voucher\ benefit\ package|employee\ hora\ voucher\ benefits\ package|employee\ hora\ voucher\ benefit\ scheme|employee\ hora\ voucher\ benefits\ scheme|employee\ hora\ voucher\ benefit\ perk|employee\ hora\ voucher\ benefits\ perk|monthly\ hora\ voucher\ benefit\ scheme|monthly\ hora\ voucher\ benefits\ scheme|monthly\ hora\ voucher\ benefit\ perk|monthly\ hora\ voucher\ benefits\ perk|annual\ hora\ voucher\ benefits\ program|annual\ hora\ voucher\ benefits\ plan|annual\ hora\ voucher\ benefits\ package|annual\ hora\ voucher\ benefit\ scheme|annual\ hora\ voucher\ benefits\ scheme|annual\ hora\ voucher\ benefit\ perk|annual\ hora\ voucher\ benefits\ perk|generous\ hora\ voucher\ benefits\ plan|generous\ hora\ voucher\ benefits\ package|generous\ hora\ voucher\ benefit\ scheme|generous\ hora\ voucher\ benefits\ scheme|generous\ hora\ voucher\ benefit\ perk|generous\ hora\ voucher\ benefits\ perk|paid\ hora\ voucher\ benefit\ program|paid\ hora\ voucher\ benefits\ program|paid\ hora\ voucher\ benefit\ plan|paid\ hora\ voucher\ benefits\ plan|paid\ hora\ voucher\ benefit\ package|paid\ hora\ voucher\ benefits\ package|paid\ hora\ voucher\ benefit\ scheme|paid\ hora\ voucher\ benefits\ scheme|paid\ hora\ voucher\ benefit\ perk|paid\ hora\ voucher\ benefits\ perk|includes\ hora\ voucher\ benefits\ program|includes\ hora\ voucher\ benefit\ plan|includes\ hora\ voucher\ benefits\ plan|includes\ hora\ voucher\ benefit\ package|includes\ hora\ voucher\ benefits\ package|includes\ hora\ voucher\ benefit\ scheme|includes\ hora\ voucher\ benefits\ scheme|includes\ hora\ voucher\ benefit\ perk|includes\ hora\ voucher\ benefits\ perk|with\ hora\ voucher\ benefit\ program|with\ hora\ voucher\ benefits\ program|with\ hora\ voucher\ benefit\ plan|with\ hora\ voucher\ benefits\ plan|with\ hora\ voucher\ benefit\ package|with\ hora\ voucher\ benefits\ package|with\ hora\ voucher\ benefit\ scheme|with\ hora\ voucher\ benefits\ scheme|with\ hora\ voucher\ benefit\ perk|with\ hora\ voucher\ benefits\ perk|hora\ voucher\ benefit\ for\ fiances|hora\ voucher\ benefits\ for\ fiances|hora\ voucher\ benefit\ for\ fiancees|hora\ voucher\ benefits\ for\ fiancees|hora\ voucher\ benefit\ for\ roommates|hora\ voucher\ benefits\ for\ roommates|hora\ voucher\ benefit\ for\ housemates|hora\ voucher\ benefits\ for\ housemates|hora\ voucher\ benefit\ for\ neighbors|hora\ voucher\ benefits\ for\ neighbors|hora\ voucher\ benefit\ for\ neighbours|hora\ voucher\ benefits\ for\ neighbours|hora\ voucher\ benefit\ for\ guests|hora\ voucher\ benefits\ for\ guests|hora\ voucher\ benefit\ for\ visitors|hora\ voucher\ benefits\ for\ visitors|hora\ voucher\ benefit\ lounge|hora\ voucher\ benefits\ lounge|hora\ voucher\ benefit\ room|hora\ voucher\ benefits\ room|hora\ voucher\ benefit\ space|hora\ voucher\ benefits\ space|hora\ voucher\ benefit\ area|hora\ voucher\ benefits\ area|hora\ voucher\ benefit\ zone|hora\ voucher\ benefits\ zone|hora\ voucher\ benefit\ corner|hora\ voucher\ benefits\ corner|hora\ voucher\ benefit\ hub|hora\ voucher\ benefits\ hub|hora\ voucher\ benefit\ club|hora\ voucher\ benefits\ club|hora\ voucher\ benefit\ \$4000|hora\ voucher\ benefits\ \$4000|hora\ voucher\ benefit\ worth\ \$4000|hora\ voucher\ benefits\ worth\ \$4000|hora\ voucher\ benefit\ up\ to\ \$4000|hora\ voucher\ benefits\ up\ to\ \$4000|hora\ voucher\ benefit\ \$725|hora\ voucher\ benefits\ \$725|hora\ voucher\ benefit\ \$775|hora\ voucher\ benefits\ \$775|hora\ voucher\ benefit\ every\ fortnight|hora\ voucher\ benefits\ every\ fortnight|hora\ voucher\ benefit\ fortnightly|hora\ voucher\ benefits\ fortnightly|hora\ voucher\ benefit\ biweekly|hora\ voucher\ benefits\ biweekly|hora\ voucher\ benefit\ every\ two\ weeks|hora\ voucher\ benefits\ every\ two\ weeks|hora\ voucher\ benefit\ every\ two\ months|hora\ voucher\ benefits\ every\ two\ months|hora\ voucher\ benefit\~|hora\ voucher\ benefits\~|hora\ voucher\ benefit\*|hora\ voucher\ benefits\*|hora\ voucher\ benefit\ for\ landlords|hora\ voucher\ benefits\ for\ landlords|hora\ voucher\ benefit\ for\ landladies|hora\ voucher\ benefits\ for\ landladies|hora\ voucher\ benefit\ for\ tenants|hora\ voucher\ benefits\ for\ tenants|hora\ voucher\ benefit\ for\ renters|hora\ voucher\ benefits\ for\ renters|hora\ voucher\ benefit\ for\ homeowners|hora\ voucher\ benefits\ for\ homeowners|hora\ voucher\ benefit\ for\ residents|hora\ voucher\ benefits\ for\ residents|hora\ voucher\ benefit\ for\ occupants|hora\ voucher\ benefits\ for\ occupants|hora\ voucher\ benefit\ for\ dwellers|hora\ voucher\ benefits\ for\ dwellers|hora\ voucher\ benefit\ for\ lodgers|hora\ voucher\ benefits\ for\ lodgers|hora\ voucher\ benefit\ for\ boarders|hora\ voucher\ benefits\ for\ boarders|hora\ voucher\ benefit\ arena|hora\ voucher\ benefits\ arena|hora\ voucher\ benefit\ stadium|hora\ voucher\ benefits\ stadium|hora\ voucher\ benefit\ venue|hora\ voucher\ benefits\ venue|hora\ voucher\ benefit\ campus|hora\ voucher\ benefits\ campus|hora\ voucher\ benefit\ facility|hora\ voucher\ benefits\ facility|hora\ voucher\ benefit\ complex|hora\ voucher\ benefits\ complex|hora\ voucher\ benefit\ pavilion|hora\ voucher\ benefits\ pavilion|hora\ voucher\ benefit\ terrace|hora\ voucher\ benefits\ terrace|hora\ voucher\ benefit\ balcony|hora\ voucher\ benefits\ balcony|hora\ voucher\ benefit\ deck|hora\ voucher\ benefits\ deck|hora\ voucher\ benefit\ patio|hora\ voucher\ benefits\ patio|hora\ voucher\ benefit\ \$4500|hora\ voucher\ benefits\ \$4500|hora\ voucher\ benefit\ worth\ \$4500|hora\ voucher\ benefits\ worth\ \$4500|hora\ voucher\ benefit\ up\ to\ \$4500|hora\ voucher\ benefits\ up\ to\ \$4500|hora\ voucher\ benefit\ \$825|hora\ voucher\ benefits\ \$825|hora\ voucher\ benefit\ \$875|hora\ voucher\ benefits\ \$875|hora\ voucher\ benefit\ each\ quarter|hora\ voucher\ benefits\ each\ quarter|hora\ voucher\ benefit\ per\ quarter|hora\ voucher\ benefits\ per\ quarter|hora\ voucher\ benefit\ every\ semester|hora\ voucher\ benefits\ every\ semester|hora\ voucher\ benefit\ each\ semester|hora\ voucher\ benefits\ each\ semester|hora\ voucher\ benefit\ per\ semester|hora\ voucher\ benefits\ per\ semester|hora\ voucher\ benefit\ every\ trimester|hora\ voucher\ benefits\ every\ trimester|hora\ voucher\ benefit\^|hora\ voucher\ benefits\^|hora\ voucher\ benefit\#|hora\ voucher\ benefits\#|hora\ voucher\ benefit@|hora\ voucher\ benefits@|•hora\ voucher\ benefit|•hora\ voucher\ benefits|\*\ hora\ voucher\ benefit|\*\ hora\ voucher\ benefits|>\ hora\ voucher\ benefit|>\ hora\ voucher\ benefits|—\ hora\ voucher\ benefit|—\ hora\ voucher\ benefits|–\ hora\ voucher\ benefit|–\ hora\ voucher\ benefits|enjoy\ hora\ voucher\ benefit|enjoy\ hora\ voucher\ benefits|enjoy\ hora\ voucher\ benefit\ program|enjoy\ hora\ voucher\ benefits\ program|get\ hora\ voucher\ benefit|get\ hora\ voucher\ benefits|get\ hora\ voucher\ benefit\ program|get\ hora\ voucher\ benefits\ program|receive\ hora\ voucher\ benefit|receive\ hora\ voucher\ benefits|receive\ hora\ voucher\ benefit\ program|receive\ hora\ voucher\ benefits\ program|offering\ hora\ voucher\ benefit|offering\ hora\ voucher\ benefits|offering\ hora\ voucher\ benefit\ program|offering\ hora\ voucher\ benefits\ program|providing\ hora\ voucher\ benefit|providing\ hora\ voucher\ benefits|providing\ hora\ voucher\ benefit\ program|providing\ hora\ voucher\ benefits\ program|featuring\ hora\ voucher\ benefit|featuring\ hora\ voucher\ benefits|featuring\ hora\ voucher\ benefit\ program|featuring\ hora\ voucher\ benefits\ program|hora\ voucher\ benefit\ \&\ rewards|hora\ voucher\ benefits\ \&\ rewards|hora\ voucher\ benefit\ \+\ rewards|hora\ voucher\ benefits\ \+\ rewards|hora\ voucher\ benefit\ \&\ savings|hora\ voucher\ benefits\ \&\ savings|hora\ voucher\ benefit\ \+\ savings|hora\ voucher\ benefits\ \+\ savings|hora\ voucher\ benefit\ \&\ discounts|hora\ voucher\ benefits\ \&\ discounts|hora\ voucher\ benefit\ \+\ discounts|hora\ voucher\ benefits\ \+\ discounts|‹hora\ voucher\ benefit›|‹hora\ voucher\ benefits›|„hora\ voucher\ benefit“|„hora\ voucher\ benefits“|〈hora\ voucher\ benefit〉|〈hora\ voucher\ benefits〉|​hora\ voucher\ benefit|​hora\ voucher\ benefits|hora\ voucher\ benefit​|hora\ voucher\ benefits​|⁠hora\ voucher\ benefit|⁠hora\ voucher\ benefits|hora\ voucher\ benefit⁠|hora\ voucher\ benefits⁠|﻿hora\ voucher\ benefit|﻿hora\ voucher\ benefits|hora\ voucher\ benefit﻿|hora\ voucher\ benefits﻿|great\ hora\ voucher\ benefit|great\ hora\ voucher\ benefits|great\ hora\ voucher\ benefit\ program|discounted\ hora\ voucher\ benefit|discounted\ hora\ voucher\ benefits|discounted\ hora\ voucher\ benefit\ program|employer\-paid\ hora\ voucher\ benefit|employer\-paid\ hora\ voucher\ benefits|employer\-paid\ hora\ voucher\ benefit\ program|company\-paid\ hora\ voucher\ benefit|company\-paid\ hora\ voucher\ benefits|company\-paid\ hora\ voucher\ benefit\ program|exclusive\ hora\ voucher\ benefit|exclusive\ hora\ voucher\ benefits|exclusive\ hora\ voucher\ benefit\ program|premium\ hora\ voucher\ benefit|premium\ hora\ voucher\ benefits|premium\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ after\ probation|hora\ voucher\ benefits\ after\ probation|hora\ voucher\ benefit\ for\ part\-time\ employees|hora\ voucher\ benefits\ for\ part\-time\ employees|hora\ voucher\ benefit\ for\ full\-time\ employees|hora\ voucher\ benefits\ for\ full\-time\ employees|hora\ voucher\ benefit\?\?|hora\ voucher\ benefits\?\?|hora\ voucher\ benefits!\?|hora\ voucher\ benefit\ for\ customers|hora\ voucher\ benefits\ for\ customers|hora\ voucher\ benefit\ for\ clients|hora\ voucher\ benefits\ for\ clients|hora\ voucher\ benefits\ for\ members|hora\ voucher\ benefit\ for\ subscribers|hora\ voucher\ benefits\ for\ subscribers|hora\ voucher\ benefit\ for\ patrons|hora\ voucher\ benefits\ for\ patrons|hora\ voucher\ benefit\ for\ shoppers|hora\ voucher\ benefits\ for\ shoppers|hora\ voucher\ benefit\ for\ buyers|hora\ voucher\ benefits\ for\ buyers|hora\ voucher\ benefit\ for\ users|hora\ voucher\ benefits\ for\ users|hora\ voucher\ benefit\ studio|hora\ voucher\ benefits\ studio|hora\ voucher\ benefit\ gymnasium|hora\ voucher\ benefits\ gymnasium|hora\ voucher\ benefit\ courtyard|hora\ voucher\ benefits\ courtyard|hora\ voucher\ benefit\ garden|hora\ voucher\ benefits\ garden|hora\ voucher\ benefit\ rooftop|hora\ voucher\ benefits\ rooftop|hora\ voucher\ benefit\ clubhouse|hora\ voucher\ benefits\ clubhouse|hora\ voucher\ benefit\ lodge|hora\ voucher\ benefits\ lodge|hora\ voucher\ benefit\ resort|hora\ voucher\ benefits\ resort|hora\ voucher\ benefit\ \$5000|hora\ voucher\ benefits\ \$5000|hora\ voucher\ benefit\ worth\ \$5000|hora\ voucher\ benefits\ worth\ \$5000|hora\ voucher\ benefit\ up\ to\ \$5000|hora\ voucher\ benefits\ up\ to\ \$5000|hora\ voucher\ benefit\ \$925|hora\ voucher\ benefits\ \$925|hora\ voucher\ benefit\ \$975|hora\ voucher\ benefits\ \$975|hora\ voucher\ benefit\ per\ annum|hora\ voucher\ benefits\ per\ annum|hora\ voucher\ benefit\ each\ trimester|hora\ voucher\ benefits\ each\ trimester|hora\ voucher\ benefit\ per\ trimester|hora\ voucher\ benefits\ per\ trimester|hora\ voucher\ benefit\ every\ academic\ year|hora\ voucher\ benefits\ every\ academic\ year|hora\ voucher\ benefit\ each\ academic\ year|hora\ voucher\ benefits\ each\ academic\ year|claim\ hora\ voucher\ benefit|claim\ hora\ voucher\ benefits|redeem\ hora\ voucher\ benefit|redeem\ hora\ voucher\ benefits|unlock\ hora\ voucher\ benefit|unlock\ hora\ voucher\ benefits|access\ hora\ voucher\ benefit|access\ hora\ voucher\ benefits|explore\ hora\ voucher\ benefit|explore\ hora\ voucher\ benefits|discover\ hora\ voucher\ benefit|discover\ hora\ voucher\ benefits|hora\ voucher\ benefit\ \&\ bonuses|hora\ voucher\ benefits\ \&\ bonuses|hora\ voucher\ benefit\ \+\ bonuses|hora\ voucher\ benefits\ \+\ bonuses|hora\ voucher\ benefit\ \&\ offers|hora\ voucher\ benefits\ \&\ offers|hora\ voucher\ benefit\ \+\ offers|hora\ voucher\ benefits\ \+\ offers|hora\ voucher\ benefit\ \&\ deals|hora\ voucher\ benefits\ \&\ deals|hora\ voucher\ benefit\ \+\ deals|hora\ voucher\ benefits\ \+\ deals|《hora\ voucher\ benefit》|《hora\ voucher\ benefits》|「hora\ voucher\ benefit」|「hora\ voucher\ benefits」|【hora\ voucher\ benefit】|【hora\ voucher\ benefits】|hora\ voucher\ benefit%|hora\ voucher\ benefits%|amazing\ hora\ voucher\ benefit|amazing\ hora\ voucher\ benefits|amazing\ hora\ voucher\ benefit\ program|wonderful\ hora\ voucher\ benefit|wonderful\ hora\ voucher\ benefits|wonderful\ hora\ voucher\ benefit\ program|outstanding\ hora\ voucher\ benefit|outstanding\ hora\ voucher\ benefits|outstanding\ hora\ voucher\ benefit\ program|exceptional\ hora\ voucher\ benefit|exceptional\ hora\ voucher\ benefits|exceptional\ hora\ voucher\ benefit\ program|special\ hora\ voucher\ benefit|special\ hora\ voucher\ benefits|special\ hora\ voucher\ benefit\ program|unique\ hora\ voucher\ benefit|unique\ hora\ voucher\ benefits|unique\ hora\ voucher\ benefit\ program|\$200\ hora\ voucher\ benefit|\$200\ hora\ voucher\ benefits|\$500\ hora\ voucher\ benefit|\$500\ hora\ voucher\ benefits|hora\ voucher\ benefit\ up\ to\ \$500|hora\ voucher\ benefits\ up\ to\ \$500|hora\ voucher\ benefit\ on\ fridays|hora\ voucher\ benefits\ on\ fridays|hora\ voucher\ benefit\ on\ weekends|hora\ voucher\ benefits\ on\ weekends|hora\ voucher\ benefit\ every\ friday|hora\ voucher\ benefit\ each\ friday|hora\ voucher\ benefit\ for\ athletes|hora\ voucher\ benefits\ for\ athletes|hora\ voucher\ benefit\ for\ players|hora\ voucher\ benefits\ for\ players|hora\ voucher\ benefit\ for\ coaches|hora\ voucher\ benefits\ for\ coaches|hora\ voucher\ benefit\ for\ referees|hora\ voucher\ benefits\ for\ referees|hora\ voucher\ benefit\ for\ spectators|hora\ voucher\ benefits\ for\ spectators|hora\ voucher\ benefit\ for\ fans|hora\ voucher\ benefits\ for\ fans|hora\ voucher\ benefit\ for\ supporters|hora\ voucher\ benefits\ for\ supporters|hora\ voucher\ benefit\ field|hora\ voucher\ benefits\ field|hora\ voucher\ benefit\ court|hora\ voucher\ benefits\ court|hora\ voucher\ benefit\ pitch|hora\ voucher\ benefits\ pitch|hora\ voucher\ benefit\ rink|hora\ voucher\ benefits\ rink|hora\ voucher\ benefit\ pool|hora\ voucher\ benefits\ pool|hora\ voucher\ benefit\ track|hora\ voucher\ benefits\ track|hora\ voucher\ benefit\ trail|hora\ voucher\ benefits\ trail|hora\ voucher\ benefit\ beach|hora\ voucher\ benefits\ beach|hora\ voucher\ benefit\ \$5500|hora\ voucher\ benefits\ \$5500|hora\ voucher\ benefit\ worth\ \$5500|hora\ voucher\ benefits\ worth\ \$5500|hora\ voucher\ benefit\ up\ to\ \$5500|hora\ voucher\ benefits\ up\ to\ \$5500|hora\ voucher\ benefit\ \$1025|hora\ voucher\ benefits\ \$1025|hora\ voucher\ benefit\ \$1075|hora\ voucher\ benefits\ \$1075|hora\ voucher\ benefit\ each\ season|hora\ voucher\ benefits\ each\ season|hora\ voucher\ benefit\ per\ season|hora\ voucher\ benefits\ per\ season|hora\ voucher\ benefit\ every\ term|hora\ voucher\ benefits\ every\ term|hora\ voucher\ benefit\ each\ term|hora\ voucher\ benefits\ each\ term|hora\ voucher\ benefit\ per\ term|hora\ voucher\ benefits\ per\ term|join\ hora\ voucher\ benefit|join\ hora\ voucher\ benefits|try\ hora\ voucher\ benefit|try\ hora\ voucher\ benefits|book\ hora\ voucher\ benefit|book\ hora\ voucher\ benefits|reserve\ hora\ voucher\ benefit|reserve\ hora\ voucher\ benefits|schedule\ hora\ voucher\ benefit|schedule\ hora\ voucher\ benefits|attend\ hora\ voucher\ benefit|attend\ hora\ voucher\ benefits|hora\ voucher\ benefit\ \&\ prizes|hora\ voucher\ benefits\ \&\ prizes|hora\ voucher\ benefit\ \+\ prizes|hora\ voucher\ benefits\ \+\ prizes|hora\ voucher\ benefit\ \&\ gifts|hora\ voucher\ benefits\ \&\ gifts|hora\ voucher\ benefit\ \+\ gifts|hora\ voucher\ benefits\ \+\ gifts|hora\ voucher\ benefit\ \&\ treats|hora\ voucher\ benefits\ \&\ treats|hora\ voucher\ benefit\ \+\ treats|hora\ voucher\ benefits\ \+\ treats|〔hora\ voucher\ benefit〕|〔hora\ voucher\ benefits〕|『hora\ voucher\ benefit』|『hora\ voucher\ benefits』|hora\ voucher\ benefit_|hora\ voucher\ benefits_|hora\ voucher\ benefit>|hora\ voucher\ benefits>|our\ weekly\ hora\ voucher\ benefit|our\ weekly\ hora\ voucher\ benefits|our\ monthly\ hora\ voucher\ benefit|our\ monthly\ hora\ voucher\ benefits|hora\ voucher\ benefits\ of\ \$75|weekly\ hora\ voucher\ benefits\ package|hora\ voucher\ benefit\ for\ casual\ staff|hora\ voucher\ benefits\ for\ casual\ staff|hora\ voucher\ benefit\ for\ agency\ staff|hora\ voucher\ benefits\ for\ agency\ staff|hora\ voucher\ benefit\ for\ associates|hora\ voucher\ benefits\ for\ associates|hora\ voucher\ benefit\ for\ consultants|hora\ voucher\ benefits\ for\ consultants|hora\ voucher\ benefit\ for\ bar\ staff|hora\ voucher\ benefits\ for\ bar\ staff|hora\ voucher\ benefit\ for\ leadership|hora\ voucher\ benefits\ for\ leadership|hora\ voucher\ benefit\ for\ supervisors|hora\ voucher\ benefits\ for\ supervisors|hora\ voucher\ benefit\ of\ 200\ dollars|hora\ voucher\ benefits\ of\ 200\ dollars|hora\ voucher\ benefit\ for\ employees\ only|hora\ voucher\ benefits\ for\ employees\ only|hora\ voucher\ benefit\ up\ to\ \$50|hora\ voucher\ benefits\ up\ to\ \$50|hora\ voucher\ benefit\ \$50|hora\ voucher\ benefits\ \$50|hora\ voucher\ benefit\ \-\ free|hora\ voucher\ benefits\ \-\ free|hora\ voucher\ benefit\ starting\ now|hora\ voucher\ benefits\ starting\ now|unlimited\ hora\ voucher\ benefit|unlimited\ hora\ voucher\ benefits|unlimited\ hora\ voucher\ benefit\ program|full\ hora\ voucher\ benefit|full\ hora\ voucher\ benefits|full\ hora\ voucher\ benefit\ program|comprehensive\ hora\ voucher\ benefit|comprehensive\ hora\ voucher\ benefits|comprehensive\ hora\ voucher\ benefit\ program|onsite\ hora\ voucher\ benefit|onsite\ hora\ voucher\ benefits|onsite\ hora\ voucher\ benefit\ program|on\-site\ hora\ voucher\ benefit|on\-site\ hora\ voucher\ benefits|on\-site\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ programme|hora\ voucher\ benefits\ programme|hora\ voucher\ benefit\ programmes|hora\ voucher\ benefit\ \(annual\)|hora\ voucher\ benefits\ \(annual\)|hora\ voucher\ benefit\ covered|hora\ voucher\ benefits\ covered|hora\ voucher\ benefit\ upon\ joining|hora\ voucher\ benefits\ upon\ joining|hora\ voucher\ benefit\ on\ joining|hora\ voucher\ benefit\ when\ you\ join|hora\ voucher\ benefit\ program:|hora\ voucher\ benefit\ program\?|hora\ voucher\ benefits\ program:|\*\*hora\ voucher\ benefit\ program\*\*|\*hora\ voucher\ benefit\ program\*|hora\ voucher\ benefit\ deals|hora\ voucher\ benefit\ offers|hora\ voucher\ benefits\ deals|hora\ voucher\ benefits\ offers|hora\ voucher\ benefit\ included\?|hora\ voucher\ benefits\ included\?|hora\ voucher\ benefit\ guaranteed|hora\ voucher\ benefits\ guaranteed|hora\ voucher\ benefit\ on\ us|hora\ voucher\ benefits\ on\ us|hora\ voucher\ benefit\ too|hora\ voucher\ benefits\ too|hora\ voucher\ benefit\ in\ pay|hora\ voucher\ benefits\ in\ pay|hora\ voucher\ benefit\ \(level\ 2\)|hora\ voucher\ benefits\ \(level\ 2\)|hora\ voucher\ benefit\ level\ 2|hora\ voucher\ benefits\ level\ 2|hora\ voucher\ benefit\ \(level\ 3\)|hora\ voucher\ benefit\ level\ 3|hora\ voucher\ benefit\ \(optional\)|hora\ voucher\ benefits\ \(optional\)|hora\ voucher\ benefit\ \(voluntary\)|hora\ voucher\ benefits\ \(voluntary\)|hora\ voucher\ benefit\ \(elective\)|hora\ voucher\ benefits\ \(elective\)|hora\ voucher\ benefit\ \(extra\)|hora\ voucher\ benefits\ \(extra\)|hora\ voucher\ benefit\ \(bonus\)|hora\ voucher\ benefits\ \(bonus\)|hora\ voucher\ benefit\ \(additional\)|hora\ voucher\ benefits\ \(additional\)|hora\ voucher\ benefit\ \(available\)|hora\ voucher\ benefits\ \(available\)|hora\ voucher\ benefit\ \(offered\)|hora\ voucher\ benefits\ \(offered\)|hora\ voucher\ benefit\ \(provided\)|hora\ voucher\ benefits\ \(provided\)|hora\ voucher\ benefit\ \(complimentary\)|hora\ voucher\ benefits\ \(complimentary\)|hora\ voucher\ benefit\ \(free\ of\ charge\)|hora\ voucher\ benefits\ \(free\ of\ charge\)|hora\ voucher\ benefit\ \(at\ no\ cost\)|hora\ voucher\ benefits\ \(at\ no\ cost\)|hora\ voucher\ benefit\ \(where\ applicable\)|hora\ voucher\ benefits\ \(where\ applicable\)|hora\ voucher\ benefit\ \(subject\ to\ availability\)|hora\ voucher\ benefits\ \(subject\ to\ availability\)|hora\ voucher\ benefit\ \(terms\ apply\)|hora\ voucher\ benefits\ \(terms\ apply\)|hora\ voucher\ benefit\ optional|hora\ voucher\ benefits\ optional|optional\ hora\ voucher\ benefit|optional\ hora\ voucher\ benefits|hora\ voucher\ optional\ benefit|hora\ voucher\ optional\ benefits|hora\ voucher\ benefit\ as\ an\ extra|hora\ voucher\ benefits\ as\ an\ extra|hora\ voucher\ benefit\ as\ a\ bonus|hora\ voucher\ benefits\ as\ a\ bonus|hora\ voucher\ benefit\ where\ applicable|hora\ voucher\ benefits\ where\ applicable|hora\ voucher\ benefit\ subject\ to\ availability|hora\ voucher\ benefits\ subject\ to\ availability|hora\ voucher\ benefit\ terms\ apply|hora\ voucher\ benefits\ terms\ apply|hora\ voucher\ benefit\ at\ no\ extra\ cost|hora\ voucher\ benefits\ at\ no\ extra\ cost|hora\ voucher\ benefit\ free\ of\ charge|hora\ voucher\ benefits\ free\ of\ charge|hora\ voucher\ benefit\ at\ no\ charge|hora\ voucher\ benefits\ at\ no\ charge|hora\ voucher\ benefit\ as\ part\ of\ compensation|hora\ voucher\ benefits\ as\ part\ of\ compensation|hora\ voucher\ benefit\ available\ now|hora\ voucher\ benefits\ available\ now|hora\ voucher\ benefit\ to\ employees|hora\ voucher\ benefits\ to\ employees|hora\ voucher\ benefit\ offering|hora\ voucher\ benefits\ offering|hora\ voucher\ benefit\ as\ well|hora\ voucher\ benefits\ as\ well|hora\ voucher\ benefit\ daily|hora\ voucher\ benefits\ daily|hora\ voucher\ benefit\ at\ work|hora\ voucher\ benefits\ at\ work|hora\ voucher\ benefit\ on\ site|hora\ voucher\ benefits\ on\ site|hora\ voucher\ benefit\ program\ at\ work|hora\ voucher\ benefit\ program\ on\ site|hora\ voucher\ benefit—included|hora\ voucher\ benefits—included|hora\ voucher\ benefit\ \&\ program|hora\ voucher\ benefits\ \&\ program|hora\ voucher\ benefit\ \(no\ cost\)|hora\ voucher\ benefits\ \(no\ cost\)|hora\ voucher\ benefit\ for\ the\ season|hora\ voucher\ benefits\ for\ the\ season|hora\ voucher\ benefit\ annual|hora\ voucher\ benefits\ annual|eligible\ for\ hora\ voucher\ benefit|eligible\ for\ hora\ voucher\ benefits|hora\ voucher\ benefit\ eligible|hora\ voucher\ benefits\ eligible|free\ hora\ voucher\ benefit\ \(optional\)|free\ hora\ voucher\ benefits\ \(optional\)|hora\ voucher\ benefit\ \(perk\)|hora\ voucher\ benefits\ \(perk\)|hora\ voucher\ benefit\ \(yearly\)|hora\ voucher\ benefits\ \(yearly\)|hora\ voucher\ benefit\ \(seasonal\)|hora\ voucher\ benefits\ \(seasonal\)|hora\ voucher\ benefit\ \(unlimited\)|hora\ voucher\ benefits\ \(unlimited\)|hora\ voucher\ benefit\ \(for\ all\)|hora\ voucher\ benefits\ \(for\ all\)|hora\ voucher\ benefit\ \(season\)|hora\ voucher\ benefits\ \(season\)|hora\ voucher\ benefit\ for\ cousin|hora\ voucher\ benefits\ for\ cousin|hora\ voucher\ benefit\ for\ son|hora\ voucher\ benefits\ for\ son|hora\ voucher\ benefit\ for\ daughter|hora\ voucher\ benefits\ for\ daughter|hora\ voucher\ benefit\ for\ brother|hora\ voucher\ benefits\ for\ brother|hora\ voucher\ benefit\ for\ sister|hora\ voucher\ benefits\ for\ sister|hora\ voucher\ benefit\ for\ husband|hora\ voucher\ benefits\ for\ husband|hora\ voucher\ benefit\ for\ wife|hora\ voucher\ benefits\ for\ wife|hora\ voucher\ benefit\ for\ niece|hora\ voucher\ benefits\ for\ niece|hora\ voucher\ benefit\ for\ nephew|hora\ voucher\ benefits\ for\ nephew|hora\ voucher\ benefit\ for\ uncle|hora\ voucher\ benefits\ for\ uncle|hora\ voucher\ benefit\ for\ aunt|hora\ voucher\ benefits\ for\ aunt|hora\ voucher\ benefit\ for\ grandchild|hora\ voucher\ benefits\ for\ grandchild|hora\ voucher\ benefit\ for\ sibling|hora\ voucher\ benefits\ for\ sibling|hora\ voucher\ benefit\ for\ parent|hora\ voucher\ benefits\ for\ parent|hora\ voucher\ benefit\ for\ mother|hora\ voucher\ benefits\ for\ mother|hora\ voucher\ benefit\ for\ father|hora\ voucher\ benefits\ for\ father|hora\ voucher\ benefit\ for\ child|hora\ voucher\ benefits\ for\ child|hora\ voucher\ benefit\ for\ spouse|hora\ voucher\ benefits\ for\ spouse|hora\ voucher\ benefit\ for\ partner|hora\ voucher\ benefits\ for\ partner|hora\ voucher\ benefit\ for\ dependent|hora\ voucher\ benefits\ for\ dependent|hora\ voucher\ benefit\ for\ retiree|hora\ voucher\ benefits\ for\ retiree|hora\ voucher\ benefit\ for\ veteran|hora\ voucher\ benefits\ for\ veteran|hora\ voucher\ benefit\ for\ senior|hora\ voucher\ benefits\ for\ senior|hora\ voucher\ benefit\ for\ grandparent|hora\ voucher\ benefits\ for\ grandparent|hora\ voucher\ benefit\ for\ toddler|hora\ voucher\ benefits\ for\ toddler|hora\ voucher\ benefit\ for\ infant|hora\ voucher\ benefits\ for\ infant|hora\ voucher\ benefit\ for\ baby|hora\ voucher\ benefits\ for\ baby|hora\ voucher\ benefit\ for\ teen|hora\ voucher\ benefits\ for\ teen|hora\ voucher\ benefit\ for\ teenager|hora\ voucher\ benefits\ for\ teenager|hora\ voucher\ benefit\ for\ adult|hora\ voucher\ benefits\ for\ adult|hora\ voucher\ benefit\ for\ woman|hora\ voucher\ benefits\ for\ woman|hora\ voucher\ benefit\ for\ man|hora\ voucher\ benefits\ for\ man|hora\ voucher\ benefit\ for\ girl|hora\ voucher\ benefits\ for\ girl|hora\ voucher\ benefit\ for\ boy|hora\ voucher\ benefits\ for\ boy|hora\ voucher\ benefit\ for\ your\ family|hora\ voucher\ benefits\ for\ your\ family|hora\ voucher\ benefit\ for\ family|hora\ voucher\ benefits\ for\ family|hora\ voucher\ benefit\ for\ your\ friends|hora\ voucher\ benefits\ for\ your\ friends|hora\ voucher\ benefit\ program\ included|hora\ voucher\ benefits\ program\ included|hora\ voucher\ benefit\ package\ included|hora\ voucher\ benefits\ package\ included|hora\ voucher\ benefit\ plan\ included|hora\ voucher\ benefits\ plan\ included|hora\ voucher\ benefit\ for\ coworkers|hora\ voucher\ benefits\ for\ coworkers|hora\ voucher\ benefit\ for\ co\-workers|hora\ voucher\ benefits\ for\ co\-workers|hora\ voucher\ benefit\ for\ coworker|hora\ voucher\ benefits\ for\ coworker|hora\ voucher\ benefit\ tomorrow|hora\ voucher\ benefits\ tomorrow|hora\ voucher\ benefit\ forever|hora\ voucher\ benefits\ forever|hora\ voucher\ benefit\ plus|hora\ voucher\ benefits\ plus|hora\ voucher\ benefit\ tonight|hora\ voucher\ benefits\ tonight|hora\ voucher\ benefit\ always|hora\ voucher\ benefits\ always|hora\ voucher\ benefit\ gym|hora\ voucher\ benefits\ gym|hora\ voucher\ benefit\ \(gym\)|hora\ voucher\ benefits\ \(gym\)|hora\ voucher\ benefit\ for\ friend|hora\ voucher\ benefits\ for\ friend|hora\ voucher\ benefit\ for\ friends|hora\ voucher\ benefits\ for\ friends|hora\ voucher\ benefit\ for\ grandma|hora\ voucher\ benefits\ for\ grandma|hora\ voucher\ benefit\ for\ grandpa|hora\ voucher\ benefits\ for\ grandpa|hora\ voucher\ benefit\ for\ roommate|hora\ voucher\ benefits\ for\ roommate|hora\ voucher\ benefit\ for\ boyfriend|hora\ voucher\ benefits\ for\ boyfriend|hora\ voucher\ benefit\ for\ girlfriend|hora\ voucher\ benefits\ for\ girlfriend|hora\ voucher\ benefit\ of\ \$650|hora\ voucher\ benefits\ of\ \$650|hora\ voucher\ benefit\ worth\ \$650|hora\ voucher\ benefits\ worth\ \$650|hora\ voucher\ benefit\ up\ to\ \$650|hora\ voucher\ benefits\ up\ to\ \$650|hora\ voucher\ benefit\ \$650|hora\ voucher\ benefits\ \$650|hora\ voucher\ benefit\ of\ \$750|hora\ voucher\ benefits\ of\ \$750|hora\ voucher\ benefit\ worth\ \$750|hora\ voucher\ benefits\ worth\ \$750|hora\ voucher\ benefit\ up\ to\ \$750|hora\ voucher\ benefits\ up\ to\ \$750|hora\ voucher\ benefit\ \$750|hora\ voucher\ benefits\ \$750|hora\ voucher\ benefit\ of\ \$850|hora\ voucher\ benefits\ of\ \$850|hora\ voucher\ benefit\ worth\ \$850|hora\ voucher\ benefits\ worth\ \$850|hora\ voucher\ benefit\ up\ to\ \$850|hora\ voucher\ benefits\ up\ to\ \$850|hora\ voucher\ benefit\ \$850|hora\ voucher\ benefits\ \$850|hora\ voucher\ benefit\ \(pool\)|hora\ voucher\ benefits\ \(pool\)|hora\ voucher\ benefit\ \(court\)|hora\ voucher\ benefits\ \(court\)|hora\ voucher\ benefit\ \(field\)|hora\ voucher\ benefits\ \(field\)|hora\ voucher\ benefit\ \(track\)|hora\ voucher\ benefits\ \(track\)|hora\ voucher\ benefit\ \(rink\)|hora\ voucher\ benefits\ \(rink\)|hora\ voucher\ benefit\ \(studio\)|hora\ voucher\ benefits\ \(studio\)|hora\ voucher\ benefit"|hora\ voucher\ benefits"|hora\ voucher\ benefit'|hora\ voucher\ benefits'|hora\ voucher\ benefit\]|hora\ voucher\ benefits\]|hora\ voucher\ benefit\}|hora\ voucher\ benefits\}|hora\ voucher\ benefit”|hora\ voucher\ benefits”|hora\ voucher\ benefit’|hora\ voucher\ benefits’|hora\ voucher\ benefit»|hora\ voucher\ benefits»|employer\ hora\ voucher\ benefit|employer\ hora\ voucher\ benefits|hora\ voucher\ benefit\ paid|hora\ voucher\ benefits\ paid|hora\ voucher\ benefit\ quarterly|hora\ voucher\ benefits\ quarterly|hora\ voucher\ benefit\ 2x\ a\ month|hora\ voucher\ benefits\ 2x\ a\ month|hora\ voucher\ benefit\ 2x\ per\ month|hora\ voucher\ benefits\ 2x\ per\ month|hora\ voucher\ benefit\ 2x\ monthly|hora\ voucher\ benefits\ 2x\ monthly|\-\ hora\ voucher\ benefit|\-\ hora\ voucher\ benefits|•\ hora\ voucher\ benefit|•\ hora\ voucher\ benefits|·\ hora\ voucher\ benefit|·\ hora\ voucher\ benefits|hora\ voucher\ benefit\ —|hora\ voucher\ benefits\ —|hora\ voucher\ benefit\ •|hora\ voucher\ benefits\ •|hora\ voucher\ benefit\ \(sauna\)|hora\ voucher\ benefits\ \(sauna\)|hora\ voucher\ benefit\ \(spa\)|hora\ voucher\ benefits\ \(spa\)|hora\ voucher\ benefit\ sauna|hora\ voucher\ benefits\ sauna|hora\ voucher\ benefit\ spa|hora\ voucher\ benefits\ spa|hora\ voucher\ benefit\ for\ pets|hora\ voucher\ benefits\ for\ pets|hora\ voucher\ benefit\ for\ pet|hora\ voucher\ benefits\ for\ pet|hora\ voucher\ benefit\ plus\ perks|hora\ voucher\ benefits\ plus\ perks|hora\ voucher\ benefit\ plus\ benefits|hora\ voucher\ benefits\ plus\ benefits|hora\ voucher\ benefit\ plus\ extras|hora\ voucher\ benefits\ plus\ extras|hora\ voucher\ benefit\ plus\ rewards|hora\ voucher\ benefits\ plus\ rewards|hora\ voucher\ benefit\ plus\ bonuses|hora\ voucher\ benefits\ plus\ bonuses|hora\ voucher\ benefit\ of\ \$450|hora\ voucher\ benefits\ of\ \$450|hora\ voucher\ benefit\ worth\ \$450|hora\ voucher\ benefits\ worth\ \$450|hora\ voucher\ benefit\ up\ to\ \$450|hora\ voucher\ benefits\ up\ to\ \$450|hora\ voucher\ benefit\ \$450|hora\ voucher\ benefits\ \$450|hora\ voucher\ benefit\ of\ \$550|hora\ voucher\ benefits\ of\ \$550|hora\ voucher\ benefit\ worth\ \$550|hora\ voucher\ benefits\ worth\ \$550|hora\ voucher\ benefit\ up\ to\ \$550|hora\ voucher\ benefits\ up\ to\ \$550|hora\ voucher\ benefit\ \$550|hora\ voucher\ benefits\ \$550|hora\ voucher\ benefit\ of\ \$350|hora\ voucher\ benefits\ of\ \$350|hora\ voucher\ benefit\ worth\ \$350|hora\ voucher\ benefits\ worth\ \$350|hora\ voucher\ benefit\ up\ to\ \$350|hora\ voucher\ benefits\ up\ to\ \$350|hora\ voucher\ benefit\ \$350|hora\ voucher\ benefits\ \$350|\$350\ hora\ voucher\ benefit|\$350\ hora\ voucher\ benefits|up\ to\ \$350\ hora\ voucher\ benefit|up\ to\ \$350\ hora\ voucher\ benefits|hora\ voucher\ benefit\ of\ \$1050|hora\ voucher\ benefits\ of\ \$1050|hora\ voucher\ benefit\ worth\ \$1050|hora\ voucher\ benefits\ worth\ \$1050|hora\ voucher\ benefit\ up\ to\ \$1050|hora\ voucher\ benefits\ up\ to\ \$1050|hora\ voucher\ benefit\ \$1050|hora\ voucher\ benefits\ \$1050|\$1050\ hora\ voucher\ benefit|\$1050\ hora\ voucher\ benefits|up\ to\ \$1050\ hora\ voucher\ benefit|up\ to\ \$1050\ hora\ voucher\ benefits|hora\ voucher\ benefit\ for\ dogs|hora\ voucher\ benefits\ for\ dogs|hora\ voucher\ benefit\ for\ cats|hora\ voucher\ benefits\ for\ cats|hora\ voucher\ benefit\ for\ pet\ owners|hora\ voucher\ benefits\ for\ pet\ owners|hora\ voucher\ benefit\ \(dogs\)|hora\ voucher\ benefits\ \(dogs\)|hora\ voucher\ benefit\ \(cats\)|hora\ voucher\ benefits\ \(cats\)|hora\ voucher\ benefit\ 3x\ a\ month|hora\ voucher\ benefits\ 3x\ a\ month|hora\ voucher\ benefit\ 3x\ per\ month|hora\ voucher\ benefits\ 3x\ per\ month|hora\ voucher\ benefit\ 3x\ monthly|hora\ voucher\ benefits\ 3x\ monthly|hora\ voucher\ benefit\ twice\ per\ month|hora\ voucher\ benefits\ twice\ per\ month|hora\ voucher\ benefit\ once\ per\ month|hora\ voucher\ benefits\ once\ per\ month|hora\ voucher\ benefit\ for\ teams|hora\ voucher\ benefits\ for\ teams|hora\ voucher\ benefit\ for\ the\ teams|hora\ voucher\ benefits\ for\ the\ teams|hora\ voucher\ benefit\ payment|hora\ voucher\ benefits\ payment|hora\ voucher\ benefit\ payments|hora\ voucher\ benefits\ payments|hora\ voucher\ benefit\ contribution|hora\ voucher\ benefits\ contribution|hora\ voucher\ benefit\ contributions|hora\ voucher\ benefits\ contributions|hora\ voucher\ benefit\ program\ \$400|hora\ voucher\ benefits\ program\ \$400|hora\ voucher\ benefit\ package\ \$400|hora\ voucher\ benefits\ package\ \$400|hora\ voucher\ benefit\ plan\ \$400|hora\ voucher\ benefits\ plan\ \$400|hora\ voucher\ benefit\ program\ worth\ \$400|hora\ voucher\ benefits\ program\ worth\ \$400|hora\ voucher\ benefit\ package\ worth\ \$400|hora\ voucher\ benefits\ package\ worth\ \$400|free\ hora\ voucher\ benefit\ \$400|free\ hora\ voucher\ benefits\ \$400|hora\ voucher\ benefit\ for\ staff\?|hora\ voucher\ benefits\ for\ staff\?|hora\ voucher\ benefit\ for\ employees\?|hora\ voucher\ benefits\ for\ employees\?|hora\ voucher\ benefit\ for\ staff:|hora\ voucher\ benefits\ for\ staff:|hora\ voucher\ benefit\ for\ employees:|hora\ voucher\ benefits\ for\ employees:|hora\ voucher\ benefit\ for\ team\?|hora\ voucher\ benefits\ for\ team\?|hora\ voucher\ benefit\ for\ teams\?|hora\ voucher\ benefits\ for\ teams\?|hora\ voucher\ benefits\ for\ directors|hora\ voucher\ benefits\ on\ joining|the\ hora\ voucher\ benefits\ for\ employees|hora\ voucher\ benefits\ package\ provided|hora\ voucher\ benefits\ for\ gig\ workers|hora\ voucher\ benefits\ worth\ \$200|hora\ voucher\ benefits\ program\ on\ site|hora\ voucher\ benefit\ \$250|hora\ voucher\ benefit\ for\ ferrets|hora\ voucher\ benefits\ for\ ferrets|hora\ voucher\ benefit\ administration|hora\ voucher\ benefits\ administration|hora\ voucher\ benefit\ provided\ monthly|hora\ voucher\ benefits\ provided\ monthly|hora\ voucher\ benefits\ for\ nurses|hora\ voucher\ benefits\ for\ drivers|hora\ voucher\ benefit\ for\ all\ nurses|hora\ voucher\ benefits\ for\ all\ nurses|hora\ voucher\ benefit\ of\ \$12345|hora\ voucher\ benefits\ of\ \$12345|hora\ voucher\ benefit\ worth\ \$12345|hora\ voucher\ benefits\ worth\ \$12345|hora\ voucher\ benefit\ up\ to\ \$12345|hora\ voucher\ benefits\ up\ to\ \$12345|hora\ voucher\ benefit\ \$12345|hora\ voucher\ benefits\ \$12345|\$12345\ hora\ voucher\ benefit|\$12345\ hora\ voucher\ benefits|up\ to\ \$12345\ hora\ voucher\ benefit|up\ to\ \$12345\ hora\ voucher\ benefits|a\ hora\-voucher\-benefits|a\ hora\-voucher\-benefit\ program|a\ hora\-voucher\-benefits\ program|a\ hora\-voucher\-benefit\ plan|a\ hora\-voucher\-benefits\ plan|a\ hora\-voucher\-benefit\ package|a\ hora\-voucher\-benefits\ package|the\ hora\-voucher\-benefit\ program|the\ hora\-voucher\-benefits\ program|the\ hora\-voucher\-benefit\ plan|the\ hora\-voucher\-benefits\ plan|the\ hora\-voucher\-benefit\ package|the\ hora\-voucher\-benefits\ package|complimentary\ hora\ voucher\ benefit\ for\ volunteers|complimentary\ hora\ voucher\ benefits\ for\ volunteers|complimentary\ hora\ voucher\ benefit\ for\ dependents|complimentary\ hora\ voucher\ benefits\ for\ dependents|complimentary\ hora\ voucher\ benefit\ for\ staff|complimentary\ hora\ voucher\ benefits\ for\ staff|complimentary\ hora\ voucher\ benefit\ for\ employees|complimentary\ hora\ voucher\ benefits\ for\ employees|complimentary\ hora\-voucher\-benefit|complimentary\ hora\-voucher\-benefits|yearly\ hora\ voucher\ benefit\ for\ volunteers|yearly\ hora\ voucher\ benefits\ for\ volunteers|yearly\ hora\ voucher\ benefit\ for\ dependents|yearly\ hora\ voucher\ benefits\ for\ dependents|yearly\ hora\ voucher\ benefit\ for\ staff|yearly\ hora\ voucher\ benefits\ for\ staff|yearly\ hora\ voucher\ benefit\ for\ employees|yearly\ hora\ voucher\ benefits\ for\ employees|yearly\ hora\-voucher\-benefit|yearly\ hora\-voucher\-benefits|hora\ voucher\ benefit\ for\ all\ volunteers|hora\ voucher\ benefits\ for\ all\ volunteers|hora\ voucher\ benefit\ for\ all\ dependents|hora\ voucher\ benefits\ for\ all\ dependents|hora\ voucher\ benefit\ program\ for\ volunteers|hora\ voucher\ benefits\ program\ for\ volunteers|hora\ voucher\ benefit\ program\ for\ dependents|hora\ voucher\ benefits\ program\ for\ dependents|hora\ voucher\ benefit\ plan\ for\ volunteers|hora\ voucher\ benefits\ plan\ for\ volunteers|hora\ voucher\ benefit\ plan\ for\ dependents|hora\ voucher\ benefits\ plan\ for\ dependents|the\ hora\ voucher\-benefit|free\ hora\-voucher\-benefit|free\ hora\-voucher\-benefits|monthly\ hora\-voucher\-benefit|monthly\ hora\-voucher\-benefits|our\ hora\-voucher\-benefit|our\ hora\-voucher\-benefits|your\ hora\-voucher\-benefit|your\ hora\-voucher\-benefits|with\ hora\-voucher\-benefit|with\ hora\-voucher\-benefits|includes\ hora\-voucher\-benefit|includes\ hora\-voucher\-benefits|includes\ a\ hora\-voucher\-benefit|includes\ a\ hora\-voucher\-benefits|includes\ the\ hora\-voucher\-benefit|includes\ the\ hora\-voucher\-benefits|with\ a\ hora\-voucher\-benefit|with\ a\ hora\-voucher\-benefits|with\ the\ hora\-voucher\-benefit|with\ the\ hora\-voucher\-benefits|free\ hora\ voucher\-benefit|free\ hora\ voucher\-benefits|monthly\ hora\ voucher\-benefit|monthly\ hora\ voucher\-benefits|our\ hora\ voucher\-benefit|our\ hora\ voucher\-benefits|hora\-voucher\-benefit\ program|hora\-voucher\-benefits\ program|free\ hora\-voucher\-benefit\ program|monthly\ hora\-voucher\-benefit\ program|hora\-voucher\-benefit\ plan|hora\-voucher\-benefits\ plan|free\ hora\-voucher\-benefit\ plan|monthly\ hora\-voucher\-benefit\ plan|hora\-voucher\-benefit\ package|hora\-voucher\-benefits\ package|free\ hora\-voucher\-benefit\ package|monthly\ hora\-voucher\-benefit\ package|\(hora\-voucher\-benefit\)|\(hora\-voucher\-benefits\)|\(hora\ voucher\ benefits\)|\(hora\-voucher\ benefit\)|\(hora\-voucher\ benefits\)|hora\-voucher\-benefit\.\.\.|hora\-voucher\-benefits\.\.\.|excellent\ hora\ voucher\ benefit|excellent\ hora\ voucher\ benefits|excellent\ hora\-voucher\-benefit|excellent\ hora\-voucher\-benefits|generous\ hora\-voucher\-benefit|generous\ hora\-voucher\-benefits|a\ generous\ hora\ voucher\ benefit|a\ generous\ hora\ voucher\ benefits|a\ generous\ hora\-voucher\-benefit|a\ generous\ hora\-voucher\-benefits|the\ generous\ hora\ voucher\ benefit|the\ generous\ hora\ voucher\ benefits|the\ generous\ hora\-voucher\-benefit|the\ generous\ hora\-voucher\-benefits|great\ hora\-voucher\-benefit|great\ hora\-voucher\-benefits|fantastic\ hora\ voucher\ benefit|fantastic\ hora\ voucher\ benefits|fantastic\ hora\-voucher\-benefit|fantastic\ hora\-voucher\-benefits|amazing\ hora\-voucher\-benefit|amazing\ hora\-voucher\-benefits|superb\ hora\ voucher\ benefit|superb\ hora\ voucher\ benefits|superb\ hora\-voucher\-benefit|superb\ hora\-voucher\-benefits|outstanding\ hora\-voucher\-benefit|outstanding\ hora\-voucher\-benefits|incredible\ hora\ voucher\ benefit|incredible\ hora\ voucher\ benefits|incredible\ hora\-voucher\-benefit|incredible\ hora\-voucher\-benefits|hora\ voucher\ benefit\ provided\ to\ staff|hora\ voucher\ benefits\ provided\ to\ staff|hora\ voucher\ benefit\ provided\ to\ employees|hora\ voucher\ benefits\ provided\ to\ employees|hora\ voucher\ benefit\ provided\ to\ all\ staff|hora\ voucher\ benefits\ provided\ to\ all\ staff|hora\ voucher\ benefit\ provided\ to\ all\ employees|hora\ voucher\ benefits\ provided\ to\ all\ employees|hora\ voucher\ benefit\ on\ offer|hora\ voucher\ benefits\ on\ offer|hora\ voucher\ benefit\ after\ 30\ days|hora\ voucher\ benefits\ after\ 30\ days|hora\ voucher\ benefit\ after\ 60\ days|hora\ voucher\ benefits\ after\ 60\ days|hora\ voucher\ benefit\ after\ 90\ days|hora\ voucher\ benefits\ after\ 90\ days|hora\ voucher\ benefit\ after\ 3\ months|hora\ voucher\ benefits\ after\ 3\ months|hora\ voucher\ benefit\ after\ six\ months|hora\ voucher\ benefits\ after\ six\ months|hora\ voucher\ benefits\ worth\ \$500|hora\ voucher\ benefits\ worth\ \$100|hora\ voucher\ benefit\ valued\ at\ \$500|hora\ voucher\ benefits\ valued\ at\ \$500|hora\ voucher\ benefit\ worth\ 500|hora\ voucher\ benefits\ worth\ 500|hora\ voucher\ benefit\ worth\ 500\ dollars|hora\ voucher\ benefits\ worth\ 500\ dollars|a\ hora\ voucher\ benefit\ on\ offer|the\ hora\ voucher\ benefit\ on\ offer|hora﻿voucher﻿benefit|hora﻿voucher﻿benefits|hora\ voucher﻿benefit|hora\ voucher﻿benefits|hora﻿voucher\ benefit|plus\ a\ hora\ voucher\ benefit|plus\ a\ hora\ voucher\ benefits|plus\ a\ hora\-voucher\-benefit|plus\ a\ hora\-voucher\-benefits|also\ a\ hora\ voucher\ benefit|also\ a\ hora\ voucher\ benefits|also\ a\ hora\-voucher\-benefit|also\ a\ hora\-voucher\-benefits|plus\ the\ hora\ voucher\ benefit|plus\ the\ hora\ voucher\ benefits|plus\ the\ hora\-voucher\-benefit|plus\ the\ hora\-voucher\-benefits|also\ the\ hora\ voucher\ benefit|also\ the\ hora\ voucher\ benefits|also\ the\ hora\-voucher\-benefit|also\ the\ hora\-voucher\-benefits|plus\ hora\-voucher\-benefit|plus\ hora\-voucher\-benefits|also\ hora\-voucher\-benefit|also\ hora\-voucher\-benefits|hora\ voucher\ benefit\ worth\ up\ to\ \$500|hora\ voucher\ benefits\ worth\ up\ to\ \$500|hora\ voucher\ benefit\ worth\ up\ to\ \$100|hora\ voucher\ benefits\ worth\ up\ to\ \$100|hora\ voucher\ benefit\ worth\ up\ to\ \$250|hora\ voucher\ benefits\ worth\ up\ to\ \$250|hora\ voucher\ benefit\ worth\ up\ to\ \$1000|hora\ voucher\ benefits\ worth\ up\ to\ \$1000|hora\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|hora\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|hora\ voucher\ benefit\ on\ offer\ now|hora\ voucher\ benefits\ on\ offer\ now|hora\ voucher\ benefit\ after\ three\ months|hora\ voucher\ benefits\ after\ three\ months|hora\ voucher\ benefit\ after\ 6\ months|hora\ voucher\ benefits\ after\ 6\ months|hora\ voucher\ benefit\ after\ one\ year|hora\ voucher\ benefits\ after\ one\ year|hora\ voucher\ benefit\ after\ 1\ year|hora\ voucher\ benefits\ after\ 1\ year|hora\ voucher\ benefit\ after\ 12\ months|hora\ voucher\ benefits\ after\ 12\ months|hora\ voucher\ benefit\ from\ day\ 1|hora\ voucher\ benefits\ from\ day\ 1|hora\ voucher\ benefit\ starting\ day\ one|hora\ voucher\ benefits\ starting\ day\ one|hora\ voucher\ benefit\ after\ 90\ days\ of\ employment|hora\ voucher\ benefits\ after\ 90\ days\ of\ employment|hora\ voucher\ benefit\ provided\ to\ all\ team\ members|hora\ voucher\ benefits\ provided\ to\ all\ team\ members|hora\ voucher\ benefits\ for\ all\ team\ members|a\ hora\ voucher\ benefit\ worth\ \$500|the\ hora\ voucher\ benefit\ worth\ \$500|a\ hora\ voucher\ benefits\ on\ offer|the\ hora\ voucher\ benefits\ on\ offer|a\ hora\ voucher\ benefit\ on\ offer\ now|the\ hora\ voucher\ benefit\ on\ offer\ now|plus\ a\ hora\ voucher\ benefit\ program|also\ a\ hora\ voucher\ benefit\ program|hora\ voucher\ benefit\ program\ on\ offer|hora\ voucher\ benefits\ program\ on\ offer|hora\ voucher\ benefit\ perk\ on\ offer|hora\ voucher\ benefits\ perk\ on\ offer|hora\ voucher\ benefit\ etc|hora\ voucher\ benefits\ etc|hora\ voucher\ benefit\ etc\.|hora\ voucher\ benefits\ etc\.|hora\ voucher\ benefit\ provided!|hora\ voucher\ benefits\ provided!|hora\ voucher\ benefit\ as\ standard|hora\ voucher\ benefits\ as\ standard|hora\ voucher\ benefit\ included\ now|hora\ voucher\ benefits\ included\ now|hora\ voucher\ benefit\ included\ daily|hora\ voucher\ benefits\ included\ daily|hora\ voucher\ benefit\ included\ weekly|hora\ voucher\ benefits\ included\ weekly|hora\ voucher\ benefit\ included\ monthly|hora\ voucher\ benefits\ included\ monthly|hora\ voucher\ benefit\ included\ today|hora\ voucher\ benefits\ included\ today|hora\ voucher\ benefit\ provided\ now|hora\ voucher\ benefits\ provided\ now|hora\ voucher\ benefit\ provided\ daily|hora\ voucher\ benefits\ provided\ daily|hora\ voucher\ benefit\ provided\ today|hora\ voucher\ benefits\ provided\ today|a\ hora\ voucher\ benefit!|a\ hora\ voucher\ benefits!|the\ hora\ voucher\ benefit!|a\ hora\ voucher\ benefit\ included\ now|the\ hora\ voucher\ benefit\ included\ now|a\ hora\ voucher\ benefit\ etc|the\ hora\ voucher\ benefit\ etc|hora\-voucher\-benefit\ etc|hora\-voucher\-benefits\ etc|hora\-voucher\-benefit\ included\ now|hora\-voucher\-benefits\ included\ now|hora\ voucher\ benefit\ upon\ hire|hora\ voucher\ benefits\ upon\ hire|hora\ voucher\ benefit\ on\ hire|hora\ voucher\ benefits\ on\ hire|hora\ voucher\ benefit\ at\ hire|hora\ voucher\ benefits\ at\ hire|hora\ voucher\ benefit\ upon\ hiring|hora\ voucher\ benefits\ upon\ hiring|hora\ voucher\ benefit\ when\ hired|hora\ voucher\ benefits\ when\ hired|hora\ voucher\ benefit\ after\ hiring|hora\ voucher\ benefits\ after\ hiring|hora\ voucher\ benefit\ upon\ starting|hora\ voucher\ benefits\ upon\ starting|hora\ voucher\ benefit\ on\ starting|hora\ voucher\ benefits\ on\ starting|hora\ voucher\ benefit\ upon\ joining\ us|hora\ voucher\ benefits\ upon\ joining\ us|hora\ voucher\ benefit\ upon\ employment|hora\ voucher\ benefits\ upon\ employment|hora\ voucher\ benefit\ on\ employment|hora\ voucher\ benefits\ on\ employment|hora\ voucher\ benefit\ from\ hire|hora\ voucher\ benefits\ from\ hire|hora\ voucher\ benefit\ upon\ onboarding|hora\ voucher\ benefits\ upon\ onboarding|hora\ voucher\ benefit\ after\ onboarding|hora\ voucher\ benefits\ after\ onboarding|hora\ voucher\ benefit\ upon\ acceptance|hora\ voucher\ benefits\ upon\ acceptance|hora\ voucher\ benefit\ on\ acceptance|hora\ voucher\ benefits\ on\ acceptance|a\ hora\ voucher\ benefit\ upon\ hire|the\ hora\ voucher\ benefit\ upon\ hire|hora\-voucher\-benefit\ upon\ hire|hora\-voucher\-benefits\ upon\ hire|hora\ voucher\ benefit\ effective\ immediately|hora\ voucher\ benefits\ effective\ immediately|hora\ voucher\ benefit\ effective\ on\ hire|hora\ voucher\ benefits\ effective\ on\ hire|hora\ voucher\ benefit\ effective\ upon\ hire|hora\ voucher\ benefits\ effective\ upon\ hire|hora\ voucher\ benefit\ starting\ immediately|hora\ voucher\ benefits\ starting\ immediately|hora\ voucher\ benefit\ available\ immediately|hora\ voucher\ benefits\ available\ immediately|hora\ voucher\ benefit\ from\ the\ start|hora\ voucher\ benefits\ from\ the\ start|hora\ voucher\ benefit\ right\ away|hora\ voucher\ benefits\ right\ away|hora\ voucher\ benefit\ on\ day\ one|hora\ voucher\ benefits\ on\ day\ one|hora\ voucher\ benefit\ from\ your\ first\ day|hora\ voucher\ benefits\ from\ your\ first\ day|hora\ voucher\ benefit\ on\ your\ first\ day|hora\ voucher\ benefits\ on\ your\ first\ day|hora\ voucher\ benefit\ from\ your\ start\ date|hora\ voucher\ benefits\ from\ your\ start\ date|hora\ voucher\ benefit\ on\ your\ start\ date|hora\ voucher\ benefits\ on\ your\ start\ date|hora\ voucher\ benefit\ upon\ your\ start\ date|hora\ voucher\ benefits\ upon\ your\ start\ date|hora\ voucher\ benefit\ effective\ day\ one|hora\ voucher\ benefits\ effective\ day\ one|hora\ voucher\ benefit\ starting\ day\ 1|hora\ voucher\ benefits\ starting\ day\ 1|hora\ voucher\ benefit\ from\ the\ first\ day|hora\ voucher\ benefits\ from\ the\ first\ day|a\ hora\ voucher\ benefit\ effective\ immediately|the\ hora\ voucher\ benefit\ effective\ immediately|hora\-voucher\-benefit\ effective\ immediately|hora\-voucher\-benefits\ effective\ immediately|hora\ voucher\ benefit\ on\ request|hora\ voucher\ benefits\ on\ request|hora\ voucher\ benefit\ upon\ request|hora\ voucher\ benefits\ upon\ request|hora\ voucher\ benefit\ by\ request|hora\ voucher\ benefits\ by\ request|hora\ voucher\ benefit\ available\ on\ request|hora\ voucher\ benefits\ available\ on\ request|hora\ voucher\ benefit\ available\ upon\ request|hora\ voucher\ benefits\ available\ upon\ request|hora\ voucher\ benefit\ on\ demand|hora\ voucher\ benefits\ on\ demand|hora\ voucher\ benefit\ upon\ demand|hora\ voucher\ benefits\ upon\ demand|hora\ voucher\ benefit\ by\ demand|hora\ voucher\ benefits\ by\ demand|hora\ voucher\ benefit\ available\ on\ demand|hora\ voucher\ benefits\ available\ on\ demand|hora\ voucher\ benefit\ when\ requested|hora\ voucher\ benefits\ when\ requested|hora\ voucher\ benefit\ if\ requested|hora\ voucher\ benefits\ if\ requested|hora\ voucher\ benefit\ as\ requested|hora\ voucher\ benefits\ as\ requested|hora\ voucher\ benefit\ on\ application|hora\ voucher\ benefits\ on\ application|hora\ voucher\ benefit\ upon\ application|hora\ voucher\ benefits\ upon\ application|hora\ voucher\ benefit\ by\ application|hora\ voucher\ benefits\ by\ application|hora\ voucher\ benefit\ when\ you\ apply|hora\ voucher\ benefits\ when\ you\ apply|a\ hora\ voucher\ benefit\ on\ request|the\ hora\ voucher\ benefit\ on\ request|hora\-voucher\-benefit\ on\ request|hora\-voucher\-benefits\ on\ request|hora\ voucher\ benefit\ tax\-free|hora\ voucher\ benefits\ tax\-free|hora\ voucher\ benefit\ tax\ free|hora\ voucher\ benefits\ tax\ free|hora\ voucher\ benefit\ pre\-tax|hora\ voucher\ benefits\ pre\-tax|hora\ voucher\ benefit\ post\-tax|hora\ voucher\ benefits\ post\-tax|hora\ voucher\ benefit\ after\ tax|hora\ voucher\ benefits\ after\ tax|hora\ voucher\ benefit\ before\ tax|hora\ voucher\ benefits\ before\ tax|hora\ voucher\ benefit\ tax\ exempt|hora\ voucher\ benefits\ tax\ exempt|hora\ voucher\ benefit\ tax\-exempt|hora\ voucher\ benefits\ tax\-exempt|hora\ voucher\ benefit\ grossed\ up|hora\ voucher\ benefits\ grossed\ up|hora\ voucher\ benefit\ net\ of\ tax|hora\ voucher\ benefits\ net\ of\ tax|hora\ voucher\ benefit\ tax\ advantaged|hora\ voucher\ benefits\ tax\ advantaged|hora\ voucher\ benefit\ tax\-advantaged|hora\ voucher\ benefits\ tax\-advantaged|hora\ voucher\ benefit\ with\ tax\ relief|hora\ voucher\ benefits\ with\ tax\ relief|hora\ voucher\ benefit\ including\ tax\ relief|hora\ voucher\ benefits\ including\ tax\ relief|hora\ voucher\ benefit\ tax\ deductible|hora\ voucher\ benefits\ tax\ deductible|hora\ voucher\ benefit\ tax\-deductible|hora\ voucher\ benefits\ tax\-deductible|a\ hora\ voucher\ benefit\ tax\-free|the\ hora\ voucher\ benefit\ tax\-free|hora\-voucher\-benefit\ tax\-free|hora\-voucher\-benefits\ tax\-free|hora\ voucher\ benefit\ paid\ in\ cash|hora\ voucher\ benefits\ paid\ in\ cash|hora\ voucher\ benefit\ paid\ by\ card|hora\ voucher\ benefits\ paid\ by\ card|hora\ voucher\ benefit\ paid\ via\ payroll|hora\ voucher\ benefits\ paid\ via\ payroll|hora\ voucher\ benefit\ in\ cash|hora\ voucher\ benefits\ in\ cash|hora\ voucher\ benefit\ by\ cheque|hora\ voucher\ benefits\ by\ cheque|hora\ voucher\ benefit\ by\ check|hora\ voucher\ benefits\ by\ check|hora\ voucher\ benefit\ via\ bank\ transfer|hora\ voucher\ benefits\ via\ bank\ transfer|hora\ voucher\ benefit\ by\ bank\ transfer|hora\ voucher\ benefits\ by\ bank\ transfer|hora\ voucher\ benefit\ direct\ deposit|hora\ voucher\ benefits\ direct\ deposit|hora\ voucher\ benefit\ in\ advance|hora\ voucher\ benefits\ in\ advance|hora\ voucher\ benefit\ in\ arrears|hora\ voucher\ benefits\ in\ arrears|hora\ voucher\ benefit\ upfront|hora\ voucher\ benefits\ upfront|hora\ voucher\ benefit\ on\ payday|hora\ voucher\ benefits\ on\ payday|hora\ voucher\ benefit\ paid\ monthly|hora\ voucher\ benefits\ paid\ monthly|hora\ voucher\ benefit\ paid\ weekly|hora\ voucher\ benefits\ paid\ weekly|hora\ voucher\ benefit\ paid\ annually|hora\ voucher\ benefits\ paid\ annually|a\ hora\ voucher\ benefit\ paid\ in\ cash|the\ hora\ voucher\ benefit\ paid\ in\ cash|hora\-voucher\-benefit\ paid\ in\ cash|hora\-voucher\-benefits\ paid\ in\ cash|hora\ voucher\ benefit\ subject\ to\ approval|hora\ voucher\ benefits\ subject\ to\ approval|hora\ voucher\ benefit\ upon\ approval|hora\ voucher\ benefits\ upon\ approval|hora\ voucher\ benefit\ after\ approval|hora\ voucher\ benefits\ after\ approval|hora\ voucher\ benefit\ with\ manager\ approval|hora\ voucher\ benefits\ with\ manager\ approval|hora\ voucher\ benefit\ subject\ to\ eligibility|hora\ voucher\ benefits\ subject\ to\ eligibility|hora\ voucher\ benefit\ if\ eligible|hora\ voucher\ benefits\ if\ eligible|hora\ voucher\ benefit\ when\ eligible|hora\ voucher\ benefits\ when\ eligible|hora\ voucher\ benefit\ for\ eligible\ employees|hora\ voucher\ benefits\ for\ eligible\ employees|hora\ voucher\ benefit\ for\ eligible\ staff|hora\ voucher\ benefits\ for\ eligible\ staff|hora\ voucher\ benefit\ while\ supplies\ last|hora\ voucher\ benefits\ while\ supplies\ last|hora\ voucher\ benefit\ limited\ availability|hora\ voucher\ benefits\ limited\ availability|hora\ voucher\ benefit\ first\ come\ first\ served|hora\ voucher\ benefits\ first\ come\ first\ served|hora\ voucher\ benefit\ subject\ to\ change|hora\ voucher\ benefits\ subject\ to\ change|hora\ voucher\ benefit\ may\ change|hora\ voucher\ benefits\ may\ change|hora\ voucher\ benefit\ at\ company\ discretion|hora\ voucher\ benefits\ at\ company\ discretion|hora\ voucher\ benefit\ with\ approval|hora\ voucher\ benefits\ with\ approval|a\ hora\ voucher\ benefit\ subject\ to\ approval|the\ hora\ voucher\ benefit\ subject\ to\ approval|hora\-voucher\-benefit\ subject\ to\ approval|hora\-voucher\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
