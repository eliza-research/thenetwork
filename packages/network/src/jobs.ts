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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ provided\ benefit|snowshoeing\ pass\ allowance\ benefit|snowshoeing\ pass\ stipend\ benefit|snowshoeing\ pass\ coverage\ benefit|snowshoeing\ pass\ perk\ benefit\ program|snowshoeing\ pass\ access\ benefit\ program|snowshoeing\ pass\ benefit\ provided|employee\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ included|snowshoeing\ pass\ benefit\ package|includes\ snowshoeing\ pass\ benefit|free\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\-program|snowshoeing\-pass\ benefit\-program|snowshoeing\ pass\ benefit\ plan|snowshoeing\ pass\ benefit\ offered|snowshoeing\ pass\ benefits\ program|snowshoeing\ pass\-benefit|snowshoeing\-pass\ benefit|snowshoeing\-pass\-benefit|snowshoeing\ pass\-benefit\ program|snowshoeing\ pass\ benefits\ package|employee\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefits\ included|snowshoeing\-pass\ benefits|snowshoeing\ pass\ benefits\ plan|snowshoeing\ pass\ benefits\ offered|includes\ snowshoeing\ pass\ benefits|free\ snowshoeing\ pass\ benefits|a\ snowshoeing\ pass\ benefit|the\ snowshoeing\ pass\ benefit|\(snowshoeing\ pass\ benefit\)|snowshoeing\ pass\ benefit\?|snowshoeing\ pass\ benefit:|snowshoeing–pass\ benefit|a\ snowshoeing\ pass\ benefits|the\ snowshoeing\ pass\ benefits|free\ snowshoeing\ pass\ benefits\ program|free\ snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ benefit\ available|snowshoeing\ pass\ benefits\ available|our\ snowshoeing\ pass\ benefit|with\ snowshoeing\ pass\ benefit|snowshoeing\ pass–benefit|snowshoeing\ pass\ benefit\ for\ employees|snowshoeing\ pass\ benefits\ for\ employees|snowshoeing\ pass\ benefit\ for\ staff|snowshoeing\ pass\ benefits\ for\ staff|snowshoeing\ pass\ benefit\ for\ all\ staff|snowshoeing\ pass\ benefits\ for\ all\ staff|snowshoeing—pass\ benefit|snowshoeing\ pass—benefit|snowshoeing—pass\ benefits|snowshoeing\ pass—benefits|snowshoeing–pass\ benefits|snowshoeing\ pass–benefits|snowshoeing\ pass\-benefits|snowshoeing\-pass\-benefits|snowshoeing\ pass\-benefits\ program|snowshoeing\-pass\ benefits\ program|snowshoeing\ pass\ benefit\ for\ all\ employees|snowshoeing\ pass\ benefits\ for\ all\ employees|snowshoeing\-pass\ benefit\ program|snowshoeing\-pass\ benefit\ plan|snowshoeing\-pass\ benefits\ plan|snowshoeing\ pass\ benefit\ programs|snowshoeing\ pass\ benefits\ programs|snowshoeing\ pass\ benefits\-program|snowshoeing–pass\ benefit\ program|snowshoeing—pass\ benefit\ program|a\ snowshoeing\ pass\ benefit\ program|the\ snowshoeing\ pass\ benefit\ program|a\ snowshoeing\ pass\ benefits\ program|snowshoeing–pass–benefit|snowshoeing–pass–benefits|snowshoeing—pass—benefit|snowshoeing\ pass\ benefit\ for\ team|snowshoeing\ pass\ benefits\ for\ team|snowshoeing\ pass\ benefit\ for\ the\ team|snowshoeing\ pass\ benefits\ for\ the\ team|including\ snowshoeing\ pass\ benefit|including\ snowshoeing\ pass\ benefits|includes\ a\ snowshoeing\ pass\ benefit|includes\ the\ snowshoeing\ pass\ benefit|including\ a\ snowshoeing\ pass\ benefit|including\ the\ snowshoeing\ pass\ benefit|your\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ packages|snowshoeing\ pass\ benefit\ plans|snowshoeing\ pass\ benefits\ packages|snowshoeing\ pass\ benefits\ plans|snowshoeing\ pass\ benefit\ for\ everyone|snowshoeing\ pass\ benefits\ for\ everyone|snowshoeing\ pass\ benefit\ for\ members|snowshoeing\ pass\ benefit\ for\ workers|snowshoeing—pass—benefits|snowshoeing\ pass\ benefit\ for\ colleagues|snowshoeing\ pass\ benefits\ for\ colleagues|snowshoeing\ pass\ benefit\ for\ teammates|snowshoeing\ pass\ benefits\ for\ teammates|snowshoeing\ pass\ benefits\ for\ workers|snowshoeing\ pass\ benefit\ for\ all\ workers|snowshoeing\ pass\ benefit\ for\ personnel|snowshoeing\ pass\ benefits\ for\ personnel|snowshoeing\ pass\ benefit\ for\ all\ members|snowshoeing\ pass\ benefit\ program\ for\ employees|snowshoeing\ pass\ benefits\ program\ for\ employees|snowshoeing\ pass\ benefit\ plan\ for\ staff|snowshoeing\ pass\ benefits\ plan\ for\ staff|snowshoeing\ pass\ benefit\ program\ for\ staff|snowshoeing\ pass\ benefit\ plan\ for\ employees|snowshoeing\ pass\ benefits\ program\ for\ staff|snowshoeing\ pass\ benefits\ plan\ for\ employees|snowshoeing\ pass\ benefit\ for\ our\ staff|snowshoeing\ pass\ benefits\ for\ our\ staff|snowshoeing\ pass\ benefit\ for\ our\ team|snowshoeing\ pass\ benefits\ for\ our\ team|snowshoeing\ pass\ benefit\ for\ our\ employees|employee\ snowshoeing\ pass\ benefit\ program|employee\ snowshoeing\ pass\ benefits\ program|employee\ snowshoeing\ pass\ benefit\ plan|employees\ snowshoeing\ pass\ benefit\ program|staff\ snowshoeing\ pass\ benefit\ program|monthly\ snowshoeing\ pass\ benefit|monthly\ snowshoeing\ pass\ benefits|monthly\ snowshoeing\ pass\ benefit\ program|monthly\ snowshoeing\ pass\ benefits\ program|monthly\ snowshoeing\ pass\ benefit\ plan|monthly\ snowshoeing\ pass\ benefits\ plan|free\ snowshoeing\ pass\ benefit\ plan|free\ snowshoeing\ pass\ benefits\ plan|snowshoeing\ pass\ benefit\ plan\ provided|snowshoeing\ pass\ benefits\ plan\ provided|snowshoeing\ pass\ benefit\ program\ provided|snowshoeing\ pass\ benefit\ package\ provided|our\ snowshoeing\ pass\ benefits|snowshoeing\-pass\ benefit\ for\ staff|snowshoeing\-pass\ benefits\ for\ staff|snowshoeing\-pass\ benefit\ for\ employees|snowshoeing\-pass\ benefit\ for\ team|snowshoeing\-pass\ benefit\ for\ all\ employees|snowshoeing\-pass\ benefit\ for\ all\ staff|snowshoeing\ pass\ benefit\ for\ contractors|snowshoeing\ pass\ benefits\ for\ contractors|snowshoeing\ pass\ benefit\ scheme|snowshoeing\ pass\ benefits\ scheme|a\ snowshoeing\-pass\-benefit|a\ snowshoeing\-pass\ benefit|a\ snowshoeing\ pass\-benefit|the\ snowshoeing\-pass\-benefit|the\ snowshoeing\-pass\ benefits|the\ snowshoeing\ pass\-benefits|the\ snowshoeing\-pass\-benefits|snowshoeing\-pass\ benefits\ programs|snowshoeing\-pass\-benefits\ programs|snowshoeing\ pass\-benefits\ programs|annual\ snowshoeing\ pass\ benefit|annual\ snowshoeing\ pass\ benefits|annual\ snowshoeing\ pass\ benefit\ program|annual\ snowshoeing\ pass\ benefit\ plan|snowshoeing\ pass\ benefit\ for\ interns|snowshoeing\ pass\ benefits\ for\ interns|snowshoeing\ pass\ benefit\ program\ for\ interns|generous\ snowshoeing\ pass\ benefit|generous\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ for\ you|snowshoeing\ pass\ benefits\ for\ you|with\ a\ snowshoeing\ pass\ benefit|with\ a\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ program\ for\ team|snowshoeing\ pass\ benefits\ program\ for\ team|snowshoeing\ pass\ benefit\ plan\ for\ team|snowshoeing\ pass\ benefits\ plan\ for\ team|snowshoeing\ pass\ benefit\ program\ for\ the\ team|snowshoeing\ pass\ benefit\ plan\ for\ the\ team|snowshoeing\ pass\ benefit\ program\ for\ our\ team|snowshoeing\ pass\ benefit\ plan\ for\ our\ team|snowshoeing\ pass\ benefit\ package\ for\ team|snowshoeing\ pass\ benefits\ package\ for\ team|snowshoeing\ pass\ benefit\ programs\ for\ team|snowshoeing\ pass\ benefit\ plans\ for\ team|snowshoeing\ pass\ benefit\ for\ new\ hires|snowshoeing\ pass\ benefits\ for\ new\ hires|snowshoeing\ pass\ benefit\ program\ for\ new\ hires|quarterly\ snowshoeing\ pass\ benefit|quarterly\ snowshoeing\ pass\ benefits|quarterly\ snowshoeing\ pass\ benefit\ program|quarterly\ snowshoeing\ pass\ benefit\ plan|snowshoeing\ passs\ benefit|snowshoeing\ passs\ benefits|snowshoeing\ pass\ benefit\ monthly|snowshoeing\ pass\ benefits\ monthly|wellness\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\.\.\.|snowshoeing\ pass\ benefit\ program\ for\ all\ employees|snowshoeing\ pass\ benefit\ plan\ for\ all\ staff|snowshoeing\ pass\ benefit\ package\ for\ employees|snowshoeing\ pass\ benefit\ program\ for\ contractors|snowshoeing\ pass\ benefit\ scheme\ for\ employees|snowshoeing\ pass\ benefit\ for\ all\ team\ members|snowshoeing\ pass\ benefit\ available\ for\ employees|snowshoeing\ pass\ benefit\ included\ for\ staff|snowshoeing\ pass\ benefit\ stipend|snowshoeing\ pass\ benefit\ of\ \$100|snowshoeing\ pass\ benefits\ program\ for\ all\ employees|snowshoeing\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ snowshoeing\ pass\ benefit|free\ monthly\ snowshoeing\ pass\ benefits|monthly\ free\ snowshoeing\ pass\ benefit|free\ weekly\ snowshoeing\ pass\ benefit|free\ annual\ snowshoeing\ pass\ benefit|free\ quarterly\ snowshoeing\ pass\ benefit|weekly\ snowshoeing\ pass\ benefit|weekly\ snowshoeing\ pass\ benefits|daily\ snowshoeing\ pass\ benefit|daily\ snowshoeing\ pass\ benefits|generous\ snowshoeing\ pass\ benefit\ program|generous\ snowshoeing\ pass\ benefits\ program|generous\ snowshoeing\ pass\ benefit\ plan|generous\ snowshoeing\ pass\ benefit\ package|monthly\ snowshoeing\ pass\ benefit\ package|monthly\ snowshoeing\ pass\ benefits\ package|annual\ snowshoeing\ pass\ benefit\ package|quarterly\ snowshoeing\ pass\ benefit\ package|weekly\ snowshoeing\ pass\ benefit\ package|monthly\ snowshoeing\ pass\ stipend\ benefit|snowshoeing\ pass\ benefit\ entitlement|snowshoeing\ pass\ benefits\ entitlement|snowshoeing\ pass\ benefit\ offer|snowshoeing\ pass\ benefits\ offer|snowshoeing\ pass\ benefit\ perk|snowshoeing\ pass\ benefits\ perk|snowshoeing\ pass\ benefit\ available\ for\ staff|snowshoeing\ pass\ benefit\ \(included\)|snowshoeing\ pass\ benefits\ \(included\)|free\ snowshoeing\ pass\ benefit\ for\ staff|free\ snowshoeing\ pass\ benefits\ for\ staff|free\ snowshoeing\ pass\ benefit\ for\ employees|free\ snowshoeing\ pass\ benefits\ for\ employees|free\ snowshoeing\ pass\ benefit\ for\ team|free\ snowshoeing\ pass\ benefit\ for\ all\ staff|free\ snowshoeing\ pass\ benefit\ for\ our\ staff|free\ snowshoeing\ pass\ benefit\ for\ our\ team|our\ snowshoeing\ pass\ benefit\ program|our\ snowshoeing\ pass\ benefits\ program|our\ snowshoeing\ pass\ benefit\ plan|our\ snowshoeing\ pass\ benefits\ plan|our\ snowshoeing\ pass\ benefit\ package|our\ snowshoeing\ pass\ benefits\ package|your\ snowshoeing\ pass\ benefit\ program|your\ snowshoeing\ pass\ benefit\ plan|snowshoeing\ pass\ benefit\ for\ remote\ staff|snowshoeing\ pass\ benefits\ for\ remote\ staff|snowshoeing\ pass\ benefit\ for\ remote\ employees|snowshoeing\ pass\ benefits\ for\ remote\ employees|snowshoeing\ pass\ benefit\ for\ remote\ team|snowshoeing\ pass\ benefit\ for\ remote\ workers|snowshoeing\ pass\ benefit\ for\ remote\ team\ members|remote\ snowshoeing\ pass\ benefit|remote\ snowshoeing\ pass\ benefits|remote\ snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ benefit\ for\ hybrid\ staff|snowshoeing\ pass\ benefit\ for\ hybrid\ employees|hybrid\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ for\ on\-site\ staff|staff\ snowshoeing\ pass\ benefit|staff\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ schemes|snowshoeing\ pass\ benefits\ schemes|snowshoeing\ pass\ benefit\ of\ \$50|snowshoeing\ pass\ benefits\ of\ \$50|snowshoeing\ pass\ benefit\ of\ \$25|snowshoeing\ pass\ benefit\ of\ \$200|monthly\ free\ snowshoeing\ pass\ benefits|free\ monthly\ snowshoeing\ pass\ benefit\ program|with\ snowshoeing\ pass\ benefits|with\ the\ snowshoeing\ pass\ benefit|with\ the\ snowshoeing\ pass\ benefits|our\ snowshoeing\ pass\ benefit\ for\ staff|our\ snowshoeing\ pass\ benefits\ for\ staff|our\ snowshoeing\ pass\ benefit\ for\ employees|our\ snowshoeing\ pass\ benefit\ for\ team|your\ snowshoeing\ pass\ benefit\ for\ staff|snowshoeing\ pass\ benefits\ provided|snowshoeing\ pass\ benefit\ provided\ for\ staff|weekly\ snowshoeing\ pass\ benefit\ program|weekly\ snowshoeing\ pass\ benefits\ program|weekly\ snowshoeing\ pass\ benefit\ plan|daily\ snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ benefit\ for\ part\-timers|snowshoeing\ pass\ benefits\ for\ part\-timers|snowshoeing\ pass\ benefit\ for\ part\-time\ staff|snowshoeing\ pass\ benefit\ for\ full\-time\ staff|complimentary\ snowshoeing\ pass\ benefit|complimentary\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ for\ vendors|snowshoeing\ pass\ benefits\ for\ vendors|snowshoeing\ pass\ benefit\ onsite|snowshoeing\ pass\ benefits\ onsite|snowshoeing\ pass\ benefit\ on\-site|snowshoeing\ pass\ benefit\ for\ seasonal\ staff|snowshoeing\ pass\ benefits\ for\ seasonal\ staff|snowshoeing\ pass\ benefit\ for\ temporary\ staff|snowshoeing\ pass\ benefits\ for\ temporary\ staff|snowshoeing\ pass\ benefit\ for\ contract\ staff|snowshoeing\ pass\ benefits\ for\ contract\ staff|snowshoeing\ pass\ benefits\ for\ on\-site\ staff|snowshoeing\ pass\ benefits\ for\ on\-site\ employees|snowshoeing\ pass\ benefits\ for\ hybrid\ staff|snowshoeing\ pass\ benefits\ for\ hybrid\ employees|snowshoeing\ pass\ benefit\ for\ hybrid\ team|snowshoeing\ pass\ benefits\ for\ hybrid\ team|snowshoeing\ pass\ benefits\ for\ remote\ workers|snowshoeing\ pass\ benefit\ for\ on\-site\ team|snowshoeing\ pass\ benefits\ for\ on\-site\ team|snowshoeing\ pass\ benefit\ for\ on\-site\ workers|snowshoeing\ pass\ benefits\ for\ on\-site\ workers|snowshoeing\ pass\ benefit\ included\ for\ everyone|snowshoeing\ pass\ benefits\ included\ for\ everyone|snowshoeing\ pass\ benefit\ \(free\)|snowshoeing\ pass\ benefits\ \(free\)|snowshoeing\ pass\ benefit\ for\ seasonal\ employees|snowshoeing\ pass\ benefit\ for\ temporary\ employees|seasonal\ snowshoeing\ pass\ benefit|temporary\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ for\ seasonal\ workers|snowshoeing\ pass\ benefits\ for\ seasonal\ workers|snowshoeing\ pass\ benefit\ for\ contract\ workers|snowshoeing\ pass\ benefits\ for\ contract\ workers|snowshoeing\ pass\ benefit\ for\ hybrid\ workers|snowshoeing\ pass\ benefits\ for\ hybrid\ workers|snowshoeing\ pass\ benefits\ for\ all\ workers|snowshoeing\ pass\ benefit\ options|snowshoeing\ pass\ benefits\ options|snowshoeing\ pass\ benefit\ option|snowshoeing\ pass\ benefit\ for\ volunteers|snowshoeing\ pass\ benefits\ for\ volunteers|snowshoeing\ pass\ benefits\?|snowshoeing\ pass\ benefits:|snowshoeing\ pass\ benefits\.|snowshoeing\ pass\ benefits!|snowshoeing\ pass\ benefits\)|snowshoeing\ pass\ benefit\ included\ for\ all|employees\ snowshoeing\ pass\ benefit|employees\ snowshoeing\ pass\ benefits|a\ snowshoeing\ pass\ benefit\ for\ employees|a\ snowshoeing\ pass\ benefit\ for\ staff|the\ snowshoeing\ pass\ benefit\ for\ employees|the\ snowshoeing\ pass\ benefit\ for\ staff|snowshoeing\ pass\ benefit\ for\ the\ whole\ team|snowshoeing\ pass\ benefits\ for\ the\ whole\ team|snowshoeing\ pass\ benefit\ for\ everybody|snowshoeing\ pass\ benefits\ for\ everybody|paid\ snowshoeing\ pass\ benefit|paid\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ reimbursement|snowshoeing\ pass\ benefits\ reimbursement|snowshoeing\ pass\ benefit\ for\ new\ staff|snowshoeing\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ snowshoeing\ pass\ benefit|includes\ generous\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ for\ new\ employees|snowshoeing\ pass\ benefits\ for\ new\ employees|snowshoeing\ pass\ benefit\ for\ all|snowshoeing\ pass\ benefits\ for\ all|snowshoeing\ pass\ benefit\ for\ the\ staff|snowshoeing\ pass\ benefits\ for\ the\ staff|snowshoeing\ pass\ benefit\ for\ the\ employees|snowshoeing\ pass\ benefits\ for\ the\ employees|snowshoeing\ pass\ benefit\ for\ people|snowshoeing\ pass\ benefits\ for\ people|snowshoeing\ pass\ benefit\ for\ the\ office|snowshoeing\ pass\ benefits\ for\ the\ office|offers\ snowshoeing\ pass\ benefit|offers\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ at\ no\ cost|snowshoeing\ pass\ benefits\ at\ no\ cost|snowshoeing\ pass\ benefit\ annually|snowshoeing\ pass\ benefits\ annually|snowshoeing\ pass\ benefit\ yearly|snowshoeing\ pass\ benefits\ yearly|snowshoeing\ pass\ benefit\ for\ staff\ members|snowshoeing\ pass\ benefits\ for\ staff\ members|snowshoeing\ pass\ benefit\ of\ \$75|snowshoeing\ pass\ benefit\ of\ \$150|snowshoeing\ pass\ benefit\ of\ \$1000|yearly\ snowshoeing\ pass\ benefit|yearly\ snowshoeing\ pass\ benefits|we\ offer\ a\ snowshoeing\ pass\ benefit|we\ offer\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ applies|snowshoeing\ pass\ benefits\ apply|snowshoeing\ pass\ benefit\ eligibility|snowshoeing\ pass\ benefits\ eligibility|snowshoeing\ pass\ benefit\ for\ freelancers|snowshoeing\ pass\ benefits\ for\ freelancers|snowshoeing\ pass\ benefit\ for\ gig\ workers|snowshoeing\ pass\ benefit\ for\ shift\ workers|snowshoeing\ pass\ benefit\ for\ night\ staff|snowshoeing\ pass\ benefit\ for\ weekend\ staff|snowshoeing\ pass\ benefit\ for\ hourly\ staff|snowshoeing\ pass\ benefit\ for\ managers|snowshoeing\ pass\ benefit\ for\ directors|snowshoeing\ pass\ benefit\ for\ drivers|snowshoeing\ pass\ benefit\ for\ nurses|snowshoeing\ pass\ benefit\ for\ trainees|snowshoeing\ pass\ benefit\ for\ part\-time\ workers|snowshoeing\ pass\ benefits\ for\ part\-time\ workers|snowshoeing\ pass\ benefit\ for\ full\-time\ workers|snowshoeing\ pass\ benefits\ for\ full\-time\ workers|snowshoeing\ pass\ benefit\ for\ our\ contractors|snowshoeing\ pass\ benefits\ for\ our\ contractors|snowshoeing\ pass\ benefit\ of\ \$250|snowshoeing\ pass\ benefit\ of\ \$300|snowshoeing\ pass\ benefit\ worth\ \$100|snowshoeing\ pass\ benefit\ worth\ \$500|snowshoeing\ pass\ benefit\ up\ to\ \$100|snowshoeing\ pass\ benefits\ up\ to\ \$100|snowshoeing\ pass\ benefit\ \(monthly\)|snowshoeing\ pass\ benefits\ \(monthly\)|snowshoeing\ pass\ benefit\ \(remote\)|snowshoeing\ pass\ benefit\ \(for\ employees\)|snowshoeing\ pass\ benefit\ subsidy|snowshoeing\ pass\ benefit\ discount|snowshoeing\ pass\ benefit\ voucher|subsidized\ snowshoeing\ pass\ benefit|subsidized\ snowshoeing\ pass\ benefits|company\ snowshoeing\ pass\ benefit|company\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ –\ program|snowshoeing\ pass\ benefit\ –\ included|snowshoeing\ pass\ benefit!!|snowshoeing\ pass\ benefits!!|snowshoeing\ pass\ benefit!\?|snowshoeing\ pass\ benefit\ for\ students|snowshoeing\ pass\ benefits\ for\ students|snowshoeing\ pass\ benefit\ for\ learners|snowshoeing\ pass\ benefits\ for\ learners|snowshoeing\ pass\ benefit\ for\ pupils|snowshoeing\ pass\ benefit\ for\ teachers|snowshoeing\ pass\ benefit\ for\ parents|snowshoeing\ pass\ benefit\ for\ graduates|snowshoeing\ pass\ benefit\ for\ alumni|snowshoeing\ pass\ benefit\ for\ a\ student|student\ snowshoeing\ pass\ benefit|student\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ credit|snowshoeing\ pass\ benefits\ credit|snowshoeing\ pass\ benefit\ credits|snowshoeing\ pass\ benefit\ worth\ \$250|snowshoeing\ pass\ benefits\ worth\ \$250|snowshoeing\ pass\ benefit\ worth\ \$50|snowshoeing\ pass\ benefit\ worth\ \$200|snowshoeing\ pass\ benefit\ worth\ \$75|snowshoeing\ pass\ benefit\ worth\ \$150|snowshoeing\ pass\ benefit\ of\ \$500|snowshoeing\ pass\ benefits\ of\ \$500|snowshoeing\ pass\ benefit\ up\ to\ \$250|snowshoeing\ pass\ benefits\ up\ to\ \$250|snowshoeing\ pass\ benefit\ allowance|snowshoeing\ pass\ benefits\ allowance|snowshoeing\ pass\ benefit\ cashback|snowshoeing\ pass\ benefit\ rebate|snowshoeing\ pass\ benefit\ refund|snowshoeing\ pass\ benefit\-programs|snowshoeing\ pass\ benefits\-programs|snowshoeing\ pass\ benefit\-plans|snowshoeing\ pass\ benefit\-packages|snowshoeing\ pass\ benefit–program|snowshoeing\ pass\ benefit–programs|snowshoeing\ pass\ benefit–plan|snowshoeing\ pass\ benefit–plans|snowshoeing\ pass\ benefit–package|snowshoeing\ pass\ benefit–packages|snowshoeing\ pass\ benefits–program|snowshoeing\ pass\ benefits–programs|snowshoeing\ pass\ benefit—program|snowshoeing\ pass\ benefit—programs|snowshoeing\ pass\ benefit—plan|snowshoeing\ pass\ benefit—package|snowshoeing\ pass\ benefit\ \(staff\)|snowshoeing\ pass\ benefits\ \(staff\)|snowshoeing\ pass\ benefit\ \(employees\)|snowshoeing\ pass\ benefit\ \(team\)|snowshoeing\ pass\ benefit\ \(all\ staff\)|snowshoeing\ pass\ benefit\ \(everyone\)|snowshoeing\ pass\ benefit\ \(for\ staff\)|no\ snowshoeing\ pass\ benefit|no\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ policy|snowshoeing\ pass\ benefits\ policy|snowshoeing\ pass\ benefit\ policies|snowshoeing\ pass\ benefits–plan|snowshoeing\ pass\ benefits–plans|snowshoeing\ pass\ benefits–package|snowshoeing\ pass\ benefits–packages|snowshoeing\ pass\ benefits—program|snowshoeing\ pass\ benefits—programs|snowshoeing\ pass\ benefits—plan|snowshoeing\ pass\ benefits—plans|snowshoeing\ pass\ benefits—package|snowshoeing\ pass\ benefits—packages|snowshoeing\ pass\ benefit—plans|snowshoeing\ pass\ benefit—packages|snowshoeing\ pass\ benefit\-perk|snowshoeing\ pass\ benefit\-perks|snowshoeing\ pass\ benefits\-perk|snowshoeing\ pass\ benefit\-scheme|snowshoeing\ pass\ benefit\-schemes|snowshoeing\ pass\ benefit\-option|snowshoeing\ pass\ benefit\-options|snowshoeing\ pass\ benefit\-policy|snowshoeing\ pass\ benefit\-policies|snowshoeing\ pass\ benefit\-entitlement|snowshoeing\ pass\ benefit\-reimbursement|snowshoeing\ pass\ benefit\-stipend|snowshoeing\ pass\ benefit\-allowance|a\ snowshoeing\ pass\ benefit\ plan|a\ snowshoeing\ pass\ benefit\ plans|a\ snowshoeing\ pass\ benefit\ package|a\ snowshoeing\ pass\ benefit\ packages|a\ snowshoeing\ pass\ benefits\ plan|a\ snowshoeing\ pass\ benefits\ package|a\ snowshoeing\ pass\ benefit\ perk|a\ snowshoeing\ pass\ benefit\ scheme|a\ snowshoeing\ pass\ benefit\ policy|the\ snowshoeing\ pass\ benefit\ plan|the\ snowshoeing\ pass\ benefit\ package|the\ snowshoeing\ pass\ benefits\ plan|the\ snowshoeing\ pass\ benefits\ package|the\ snowshoeing\ pass\ benefit\ perk|the\ snowshoeing\ pass\ benefit\ scheme|snowshoeing\ pass\ benefit\ today|snowshoeing\ pass\ benefits\ today|snowshoeing\ pass\ benefit\ now|snowshoeing\ pass\ benefits\ now|snowshoeing\ pass\ benefit\ plan\ today|snowshoeing\ pass\ benefit\ program\ today|snowshoeing\ pass\ benefit\ of\ \$400|snowshoeing\ pass\ benefits\ of\ \$400|snowshoeing\ pass\ benefit\ worth\ \$400|snowshoeing\ pass\ benefits\ worth\ \$400|snowshoeing\ pass\ benefit\ up\ to\ \$400|snowshoeing\ pass\ benefits\ up\ to\ \$400|snowshoeing\ pass\ benefit\ of\ \$600|snowshoeing\ pass\ benefits\ of\ \$600|snowshoeing\ pass\ benefit\ worth\ \$600|snowshoeing\ pass\ benefits\ worth\ \$600|snowshoeing\ pass\ benefit\ up\ to\ \$600|snowshoeing\ pass\ benefits\ up\ to\ \$600|snowshoeing\ pass\ benefit\ of\ \$800|snowshoeing\ pass\ benefits\ of\ \$800|snowshoeing\ pass\ benefit\ worth\ \$800|snowshoeing\ pass\ benefits\ worth\ \$800|snowshoeing\ pass\ benefit\ up\ to\ \$800|snowshoeing\ pass\ benefits\ up\ to\ \$800|snowshoeing\ pass\ benefit\ for\ dads|snowshoeing\ pass\ benefits\ for\ dads|snowshoeing\ pass\ benefit\ for\ fathers|snowshoeing\ pass\ benefits\ for\ fathers|snowshoeing\ pass\ benefits\ for\ parents|snowshoeing\ pass\ benefit\ for\ crew|snowshoeing\ pass\ benefits\ for\ crew|snowshoeing\ pass\ benefit\ for\ aides|snowshoeing\ pass\ benefits\ for\ aides|snowshoeing\ pass\ benefit\ for\ temps|snowshoeing\ pass\ benefits\ for\ temps|snowshoeing\ pass\ benefit\ for\ helpers|snowshoeing\ pass\ benefits\ for\ helpers|snowshoeing\ pass\ benefit\ for\ apprentices|snowshoeing\ pass\ benefits\ for\ apprentices|snowshoeing\ pass\ benefit\ for\ applicants|snowshoeing\ pass\ benefits\ for\ applicants|snowshoeing\ pass\ benefit\ for\ candidates|snowshoeing\ pass\ benefits\ for\ candidates|snowshoeing\ pass\ benefit\ for\ executives|snowshoeing\ pass\ benefits\ for\ executives|snowshoeing\ pass\ benefit\ bonus|snowshoeing\ pass\ benefits\ bonus|snowshoeing\ pass\ benefit\ grant|snowshoeing\ pass\ benefits\ grant|snowshoeing\ pass\ benefit\ points|snowshoeing\ pass\ benefits\ points|snowshoeing\ pass\ benefit\ reward|snowshoeing\ pass\ benefits\ reward|snowshoeing\ pass\ benefit\ coverage|snowshoeing\ pass\ benefits\ coverage|snowshoeing\ pass\ benefit\ fund|snowshoeing\ pass\ benefits\ fund|snowshoeing\ pass\ benefit\ support|snowshoeing\ pass\ benefits\ support|additional\ snowshoeing\ pass\ benefit|additional\ snowshoeing\ pass\ benefits|extra\ snowshoeing\ pass\ benefit|extra\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ \$400|snowshoeing\ pass\ benefits\ \$400|snowshoeing\ pass\ benefit\ \$600|snowshoeing\ pass\ benefits\ \$600|snowshoeing\ pass\ benefit\ \$800|snowshoeing\ pass\ benefits\ \$800|snowshoeing\ pass\ benefit\ \$900|snowshoeing\ pass\ benefits\ \$900|snowshoeing\ pass\ benefit\ of\ \$900|snowshoeing\ pass\ benefits\ of\ \$900|snowshoeing\ pass\ benefit\ worth\ \$900|snowshoeing\ pass\ benefits\ worth\ \$900|snowshoeing\ pass\ benefit\ up\ to\ \$900|snowshoeing\ pass\ benefits\ up\ to\ \$900|snowshoeing\ pass\ benefit\ for\ moms|snowshoeing\ pass\ benefits\ for\ moms|snowshoeing\ pass\ benefit\ for\ mothers|snowshoeing\ pass\ benefits\ for\ mothers|snowshoeing\ pass\ benefit\ for\ kids|snowshoeing\ pass\ benefits\ for\ kids|snowshoeing\ pass\ benefit\ for\ children|snowshoeing\ pass\ benefits\ for\ children|snowshoeing\ pass\ benefit\ for\ seniors|snowshoeing\ pass\ benefits\ for\ seniors|snowshoeing\ pass\ benefit\ for\ retirees|snowshoeing\ pass\ benefits\ for\ retirees|snowshoeing\ pass\ benefit\ for\ veterans|snowshoeing\ pass\ benefits\ for\ veterans|snowshoeing\ pass\ benefit\ for\ spouses|snowshoeing\ pass\ benefits\ for\ spouses|snowshoeing\ pass\ benefit\ for\ partners|snowshoeing\ pass\ benefits\ for\ partners|snowshoeing\ pass\ benefit\ for\ families|snowshoeing\ pass\ benefits\ for\ families|snowshoeing\ pass\ benefit\ for\ dependents|snowshoeing\ pass\ benefits\ for\ dependents|snowshoeing\ pass\ benefit\ card|snowshoeing\ pass\ benefits\ card|snowshoeing\ pass\ benefit\ pass|snowshoeing\ pass\ benefits\ pass|snowshoeing\ pass\ benefit\ access|snowshoeing\ pass\ benefits\ access|snowshoeing\ pass\ benefit\ entry|snowshoeing\ pass\ benefits\ entry|snowshoeing\ pass\ benefit\ \$1000|snowshoeing\ pass\ benefits\ \$1000|snowshoeing\ pass\ benefit\ worth\ \$1000|snowshoeing\ pass\ benefits\ worth\ \$1000|snowshoeing\ pass\ benefit\ up\ to\ \$1000|snowshoeing\ pass\ benefits\ up\ to\ \$1000|snowshoeing\ pass\ benefit\ \$125|snowshoeing\ pass\ benefits\ \$125|snowshoeing\ pass\ benefit\ \$175|snowshoeing\ pass\ benefits\ \$175|snowshoeing\ pass\ benefit\ for\ grandparents|snowshoeing\ pass\ benefits\ for\ grandparents|snowshoeing\ pass\ benefit\ for\ toddlers|snowshoeing\ pass\ benefits\ for\ toddlers|snowshoeing\ pass\ benefit\ for\ infants|snowshoeing\ pass\ benefits\ for\ infants|snowshoeing\ pass\ benefit\ for\ babies|snowshoeing\ pass\ benefits\ for\ babies|snowshoeing\ pass\ benefit\ for\ teens|snowshoeing\ pass\ benefits\ for\ teens|snowshoeing\ pass\ benefit\ for\ teenagers|snowshoeing\ pass\ benefits\ for\ teenagers|snowshoeing\ pass\ benefit\ for\ adults|snowshoeing\ pass\ benefits\ for\ adults|snowshoeing\ pass\ benefit\ for\ women|snowshoeing\ pass\ benefits\ for\ women|snowshoeing\ pass\ benefit\ for\ men|snowshoeing\ pass\ benefits\ for\ men|snowshoeing\ pass\ benefit\ for\ girls|snowshoeing\ pass\ benefits\ for\ girls|snowshoeing\ pass\ benefit\ for\ boys|snowshoeing\ pass\ benefits\ for\ boys|snowshoeing\ pass\ benefit\ ticket|snowshoeing\ pass\ benefits\ ticket|snowshoeing\ pass\ benefits\ voucher|snowshoeing\ pass\ benefit\ membership|snowshoeing\ pass\ benefits\ membership|snowshoeing\ pass\ benefit\ subscription|snowshoeing\ pass\ benefits\ subscription|snowshoeing\ pass\ benefit\ \$1500|snowshoeing\ pass\ benefits\ \$1500|snowshoeing\ pass\ benefit\ worth\ \$1500|snowshoeing\ pass\ benefits\ worth\ \$1500|snowshoeing\ pass\ benefit\ up\ to\ \$1500|snowshoeing\ pass\ benefits\ up\ to\ \$1500|snowshoeing\ pass\ benefit\ \$225|snowshoeing\ pass\ benefits\ \$225|snowshoeing\ pass\ benefit\ \$275|snowshoeing\ pass\ benefits\ \$275|snowshoeing\ pass\ benefit\ is\ included|snowshoeing\ pass\ benefits\ are\ included|snowshoeing\ pass\ benefit\ is\ provided|snowshoeing\ pass\ benefits\ are\ provided|snowshoeing\ pass\ benefit\ \-\ included|snowshoeing\ pass\ benefits\ \-\ included|snowshoeing\ pass\ benefit\ \-\ provided|snowshoeing\ pass\ benefits\ \-\ provided|a\ monthly\ snowshoeing\ pass\ benefit|a\ monthly\ snowshoeing\ pass\ benefits|the\ monthly\ snowshoeing\ pass\ benefit|snowshoeing\ pass\ benefit\ per\ month|snowshoeing\ pass\ benefits\ per\ month|snowshoeing\ pass\ benefit\ per\ year|snowshoeing\ pass\ benefits\ per\ year|snowshoeing\ pass\ benefit\ \(worth\ \$100\)|snowshoeing\ pass\ benefits\ \(worth\ \$100\)|snowshoeing\ pass\ benefit\ \&\ more|snowshoeing\ pass\ benefits\ \&\ more|snowshoeing\ pass\ benefit\ from\ day\ one|snowshoeing\ pass\ benefits\ from\ day\ one|snowshoeing\ pass\ benefit\ for\ every\ employee|snowshoeing\ pass\ benefits\ for\ every\ employee|snowshoeing\ pass\ benefit\ for\ each\ employee|snowshoeing\ pass\ benefits\ for\ each\ employee|snowshoeing\ pass\ benefit\ for\ every\ worker|snowshoeing\ pass\ benefits\ for\ every\ worker|snowshoeing\ pass\ benefit\ for\ each\ worker|snowshoeing\ pass\ benefits\ for\ each\ worker|snowshoeing\ pass\ benefit\ for\ employee|snowshoeing\ pass\ benefits\ for\ employee|snowshoeing\ pass\ benefit\ for\ worker|snowshoeing\ pass\ benefits\ for\ worker|snowshoeing\ pass\ benefit\ for\ all\ the\ staff|snowshoeing\ pass\ benefits\ for\ all\ the\ staff|snowshoeing\ pass\ benefit\ for\ all\ the\ employees|snowshoeing\ pass\ benefits\ for\ all\ the\ employees|snowshoeing\ pass\ benefit\ perks|snowshoeing\ pass\ benefits\ perks|snowshoeing\ pass\ benefit\ weekly|snowshoeing\ pass\ benefits\ weekly|snowshoeing\ pass\ benefit\ \$700|snowshoeing\ pass\ benefits\ \$700|snowshoeing\ pass\ benefit\ \$500|snowshoeing\ pass\ benefits\ \$500|snowshoeing\ pass\ benefit\ worth\ \$950|snowshoeing\ pass\ benefits\ worth\ \$950|snowshoeing\ pass\ benefit\ worth\ \$700|snowshoeing\ pass\ benefits\ worth\ \$700|snowshoeing\ pass\ benefit\ up\ to\ \$700|snowshoeing\ pass\ benefits\ up\ to\ \$700|snowshoeing\ pass\ benefit\ for\ sons|snowshoeing\ pass\ benefits\ for\ sons|snowshoeing\ pass\ benefit\ for\ daughters|snowshoeing\ pass\ benefits\ for\ daughters|snowshoeing\ pass\ benefit\ for\ siblings|snowshoeing\ pass\ benefits\ for\ siblings|snowshoeing\ pass\ benefit\ for\ brothers|snowshoeing\ pass\ benefits\ for\ brothers|snowshoeing\ pass\ benefit\ for\ sisters|snowshoeing\ pass\ benefits\ for\ sisters|snowshoeing\ pass\ benefit\ for\ husbands|snowshoeing\ pass\ benefits\ for\ husbands|snowshoeing\ pass\ benefit\ for\ wives|snowshoeing\ pass\ benefits\ for\ wives|snowshoeing\ pass\ benefit\ for\ grandchildren|snowshoeing\ pass\ benefits\ for\ grandchildren|snowshoeing\ pass\ benefit\ for\ nieces|snowshoeing\ pass\ benefits\ for\ nieces|snowshoeing\ pass\ benefit\ for\ nephews|snowshoeing\ pass\ benefits\ for\ nephews|snowshoeing\ pass\ benefit\ for\ uncles|snowshoeing\ pass\ benefits\ for\ uncles|snowshoeing\ pass\ benefit\ for\ aunts|snowshoeing\ pass\ benefits\ for\ aunts|snowshoeing\ pass\ benefit\ for\ cousins|snowshoeing\ pass\ benefits\ for\ cousins|snowshoeing\ pass\ benefit\ wallet|snowshoeing\ pass\ benefits\ wallet|snowshoeing\ pass\ benefit\ gift|snowshoeing\ pass\ benefits\ gift|snowshoeing\ pass\ benefit\ coupon|snowshoeing\ pass\ benefits\ coupon|snowshoeing\ pass\ benefit\ deal|snowshoeing\ pass\ benefits\ deal|snowshoeing\ pass\ benefit\ credit\ card|snowshoeing\ pass\ benefits\ credit\ card|snowshoeing\ pass\ benefit\ gift\ card|snowshoeing\ pass\ benefits\ gift\ card|snowshoeing\ pass\ benefit\ \$2000|snowshoeing\ pass\ benefits\ \$2000|snowshoeing\ pass\ benefit\ worth\ \$2000|snowshoeing\ pass\ benefits\ worth\ \$2000|snowshoeing\ pass\ benefit\ up\ to\ \$2000|snowshoeing\ pass\ benefits\ up\ to\ \$2000|snowshoeing\ pass\ benefit\ \$325|snowshoeing\ pass\ benefits\ \$325|snowshoeing\ pass\ benefit\ \$375|snowshoeing\ pass\ benefits\ \$375|snowshoeing\ pass\ benefit…|snowshoeing\ pass\ benefits…|snowshoeing\ pass\ benefit\ …|snowshoeing\ pass\ benefits\ …|snowshoeing\ pass\ benefit\-|snowshoeing\ pass\ benefits\-|snowshoeing\ pass\ benefit\ \-|snowshoeing\ pass\ benefits\ \-|snowshoeing\ pass\ benefit–|snowshoeing\ pass\ benefits–|snowshoeing\ pass\ benefit—|snowshoeing\ pass\ benefits—|snowshoeing\ pass\ benefit\ wallet\ for\ employees|snowshoeing\ pass\ benefits\ wallet\ for\ employees|snowshoeing\ pass\ benefit\ wallet\ for\ staff|snowshoeing\ pass\ benefits\ wallet\ for\ staff|snowshoeing\ pass\ benefit\ for\ in\-laws|snowshoeing\ pass\ benefits\ for\ in\-laws|snowshoeing\ pass\ benefit\ for\ stepchildren|snowshoeing\ pass\ benefits\ for\ stepchildren|snowshoeing\ pass\ benefit\ for\ stepkids|snowshoeing\ pass\ benefits\ for\ stepkids|snowshoeing\ pass\ benefit\ for\ foster\ children|snowshoeing\ pass\ benefits\ for\ foster\ children|snowshoeing\ pass\ benefit\ for\ adopted\ children|snowshoeing\ pass\ benefits\ for\ adopted\ children|snowshoeing\ pass\ benefit\ for\ godchildren|snowshoeing\ pass\ benefits\ for\ godchildren|snowshoeing\ pass\ benefit\ for\ grandsons|snowshoeing\ pass\ benefits\ for\ grandsons|snowshoeing\ pass\ benefit\ for\ granddaughters|snowshoeing\ pass\ benefits\ for\ granddaughters|snowshoeing\ pass\ benefit\ for\ great\-grandchildren|snowshoeing\ pass\ benefits\ for\ great\-grandchildren|snowshoeing\ pass\ benefit\ for\ parents\-in\-law|snowshoeing\ pass\ benefits\ for\ parents\-in\-law|snowshoeing\ pass\ benefit\ for\ mothers\-in\-law|snowshoeing\ pass\ benefits\ for\ mothers\-in\-law|snowshoeing\ pass\ benefit\ for\ fathers\-in\-law|snowshoeing\ pass\ benefits\ for\ fathers\-in\-law|snowshoeing\ pass\ benefit\ for\ sisters\-in\-law|snowshoeing\ pass\ benefits\ for\ sisters\-in\-law|snowshoeing\ pass\ benefit\ for\ brothers\-in\-law|snowshoeing\ pass\ benefits\ for\ brothers\-in\-law|snowshoeing\ pass\ benefit\ check|snowshoeing\ pass\ benefits\ check|snowshoeing\ pass\ benefit\ payout|snowshoeing\ pass\ benefits\ payout|snowshoeing\ pass\ benefit\ app|snowshoeing\ pass\ benefits\ app|snowshoeing\ pass\ benefit\ portal|snowshoeing\ pass\ benefits\ portal|snowshoeing\ pass\ benefit\ account|snowshoeing\ pass\ benefits\ account|snowshoeing\ pass\ benefit\ balance|snowshoeing\ pass\ benefits\ balance|snowshoeing\ pass\ benefit\ \$2500|snowshoeing\ pass\ benefits\ \$2500|snowshoeing\ pass\ benefit\ worth\ \$2500|snowshoeing\ pass\ benefits\ worth\ \$2500|snowshoeing\ pass\ benefit\ up\ to\ \$2500|snowshoeing\ pass\ benefits\ up\ to\ \$2500|snowshoeing\ pass\ benefit\ \$100|snowshoeing\ pass\ benefits\ \$100|snowshoeing\ pass\ benefit\ \$425|snowshoeing\ pass\ benefits\ \$425|snowshoeing\ pass\ benefit\ \$475|snowshoeing\ pass\ benefits\ \$475|snowshoeing\ pass\ benefit\ each\ month|snowshoeing\ pass\ benefits\ each\ month|snowshoeing\ pass\ benefit\ every\ month|snowshoeing\ pass\ benefits\ every\ month|snowshoeing\ pass\ benefit\ each\ year|snowshoeing\ pass\ benefits\ each\ year|snowshoeing\ pass\ benefit\ every\ year|snowshoeing\ pass\ benefits\ every\ year|snowshoeing\ pass\ benefit\ each\ week|snowshoeing\ pass\ benefits\ each\ week|snowshoeing\ pass\ benefit\ every\ week|snowshoeing\ pass\ benefits\ every\ week|snowshoeing\ pass\ benefit\ each\ day|snowshoeing\ pass\ benefits\ each\ day|snowshoeing\ pass\ benefit\ every\ day|snowshoeing\ pass\ benefits\ every\ day|snowshoeing\ pass\ benefit\ per\ week|snowshoeing\ pass\ benefits\ per\ week|snowshoeing\ pass\ benefit\ per\ day|snowshoeing\ pass\ benefits\ per\ day|snowshoeing\ pass\ benefit;|snowshoeing\ pass\ benefits;|snowshoeing\ pass\ benefit,|snowshoeing\ pass\ benefits,|snowshoeing\ pass\ benefit\ check\ for\ employees|snowshoeing\ pass\ benefits\ check\ for\ employees|snowshoeing\ pass\ benefit\ account\ for\ staff|snowshoeing\ pass\ benefits\ account\ for\ staff|free\ snowshoeing\ pass\ benefits\ for\ all\ staff|free\ snowshoeing\ pass\ benefit\ for\ all\ employees|free\ snowshoeing\ pass\ benefits\ for\ all\ employees|free\ snowshoeing\ pass\ benefits\ for\ team|free\ snowshoeing\ pass\ benefit\ for\ volunteers|free\ snowshoeing\ pass\ benefits\ for\ volunteers|free\ snowshoeing\ pass\ benefit\ for\ workers|free\ snowshoeing\ pass\ benefits\ for\ workers|free\ snowshoeing\ pass\ benefit\ for\ everyone|free\ snowshoeing\ pass\ benefits\ for\ everyone|free\ snowshoeing\ pass\ benefit\ for\ team\ members|free\ snowshoeing\ pass\ benefits\ for\ team\ members|free\ snowshoeing\ pass\ benefit\ for\ colleagues|free\ snowshoeing\ pass\ benefits\ for\ colleagues|includes\ snowshoeing\ pass\ benefit\ for\ staff|includes\ snowshoeing\ pass\ benefits\ for\ staff|includes\ snowshoeing\ pass\ benefit\ for\ employees|includes\ snowshoeing\ pass\ benefits\ for\ employees|includes\ snowshoeing\ pass\ benefit\ for\ all\ staff|includes\ snowshoeing\ pass\ benefits\ for\ all\ staff|includes\ snowshoeing\ pass\ benefit\ for\ all\ employees|includes\ snowshoeing\ pass\ benefits\ for\ all\ employees|includes\ snowshoeing\ pass\ benefit\ for\ team|includes\ snowshoeing\ pass\ benefits\ for\ team|includes\ snowshoeing\ pass\ benefit\ for\ volunteers|includes\ snowshoeing\ pass\ benefits\ for\ volunteers|includes\ snowshoeing\ pass\ benefit\ for\ workers|includes\ snowshoeing\ pass\ benefits\ for\ workers|includes\ snowshoeing\ pass\ benefit\ for\ everyone|includes\ snowshoeing\ pass\ benefits\ for\ everyone|includes\ snowshoeing\ pass\ benefit\ for\ team\ members|includes\ snowshoeing\ pass\ benefits\ for\ team\ members|includes\ snowshoeing\ pass\ benefit\ for\ colleagues|includes\ snowshoeing\ pass\ benefits\ for\ colleagues|with\ snowshoeing\ pass\ benefit\ for\ staff|with\ snowshoeing\ pass\ benefits\ for\ staff|with\ snowshoeing\ pass\ benefit\ for\ employees|with\ snowshoeing\ pass\ benefits\ for\ employees|with\ snowshoeing\ pass\ benefit\ for\ all\ staff|with\ snowshoeing\ pass\ benefits\ for\ all\ staff|with\ snowshoeing\ pass\ benefit\ for\ all\ employees|with\ snowshoeing\ pass\ benefits\ for\ all\ employees|with\ snowshoeing\ pass\ benefit\ for\ team|with\ snowshoeing\ pass\ benefits\ for\ team|with\ snowshoeing\ pass\ benefit\ for\ volunteers|with\ snowshoeing\ pass\ benefits\ for\ volunteers|with\ snowshoeing\ pass\ benefit\ for\ workers|with\ snowshoeing\ pass\ benefits\ for\ workers|with\ snowshoeing\ pass\ benefit\ for\ everyone|with\ snowshoeing\ pass\ benefits\ for\ everyone|with\ snowshoeing\ pass\ benefit\ for\ team\ members|with\ snowshoeing\ pass\ benefits\ for\ team\ members|with\ snowshoeing\ pass\ benefit\ for\ colleagues|with\ snowshoeing\ pass\ benefits\ for\ colleagues|our\ snowshoeing\ pass\ benefits\ for\ employees|our\ snowshoeing\ pass\ benefit\ for\ all\ staff|our\ snowshoeing\ pass\ benefits\ for\ all\ staff|our\ snowshoeing\ pass\ benefit\ for\ all\ employees|our\ snowshoeing\ pass\ benefits\ for\ all\ employees|our\ snowshoeing\ pass\ benefits\ for\ team|our\ snowshoeing\ pass\ benefit\ for\ volunteers|our\ snowshoeing\ pass\ benefits\ for\ volunteers|our\ snowshoeing\ pass\ benefit\ for\ workers|our\ snowshoeing\ pass\ benefits\ for\ workers|our\ snowshoeing\ pass\ benefit\ for\ everyone|our\ snowshoeing\ pass\ benefits\ for\ everyone|our\ snowshoeing\ pass\ benefit\ for\ team\ members|our\ snowshoeing\ pass\ benefits\ for\ team\ members|our\ snowshoeing\ pass\ benefit\ for\ colleagues|our\ snowshoeing\ pass\ benefits\ for\ colleagues|your\ snowshoeing\ pass\ benefits\ for\ staff|your\ snowshoeing\ pass\ benefit\ for\ employees|your\ snowshoeing\ pass\ benefits\ for\ employees|your\ snowshoeing\ pass\ benefit\ for\ all\ staff|your\ snowshoeing\ pass\ benefits\ for\ all\ staff|your\ snowshoeing\ pass\ benefit\ for\ all\ employees|your\ snowshoeing\ pass\ benefits\ for\ all\ employees|your\ snowshoeing\ pass\ benefit\ for\ team|your\ snowshoeing\ pass\ benefits\ for\ team|your\ snowshoeing\ pass\ benefit\ for\ volunteers|your\ snowshoeing\ pass\ benefits\ for\ volunteers|your\ snowshoeing\ pass\ benefit\ for\ workers|your\ snowshoeing\ pass\ benefits\ for\ workers|your\ snowshoeing\ pass\ benefit\ for\ everyone|your\ snowshoeing\ pass\ benefits\ for\ everyone|your\ snowshoeing\ pass\ benefit\ for\ team\ members|your\ snowshoeing\ pass\ benefits\ for\ team\ members|your\ snowshoeing\ pass\ benefit\ for\ colleagues|your\ snowshoeing\ pass\ benefits\ for\ colleagues|snowshoeing\ pass\ benefit\ for\ widows|snowshoeing\ pass\ benefits\ for\ widows|snowshoeing\ pass\ benefit\ for\ widowers|snowshoeing\ pass\ benefits\ for\ widowers|snowshoeing\ pass\ benefit\ for\ orphans|snowshoeing\ pass\ benefits\ for\ orphans|snowshoeing\ pass\ benefit\ for\ foster\ parents|snowshoeing\ pass\ benefits\ for\ foster\ parents|snowshoeing\ pass\ benefit\ for\ single\ parents|snowshoeing\ pass\ benefits\ for\ single\ parents|snowshoeing\ pass\ benefit\ for\ new\ parents|snowshoeing\ pass\ benefits\ for\ new\ parents|snowshoeing\ pass\ benefit\ for\ expecting\ mothers|snowshoeing\ pass\ benefits\ for\ expecting\ mothers|snowshoeing\ pass\ benefit\ for\ pregnant\ women|snowshoeing\ pass\ benefits\ for\ pregnant\ women|snowshoeing\ pass\ benefit\ helpline|snowshoeing\ pass\ benefits\ helpline|snowshoeing\ pass\ benefit\ hotline|snowshoeing\ pass\ benefits\ hotline|snowshoeing\ pass\ benefit\ center|snowshoeing\ pass\ benefits\ center|snowshoeing\ pass\ benefit\ centre|snowshoeing\ pass\ benefits\ centre|snowshoeing\ pass\ benefit\ office|snowshoeing\ pass\ benefits\ office|snowshoeing\ pass\ benefit\ desk|snowshoeing\ pass\ benefits\ desk|snowshoeing\ pass\ benefit\ line|snowshoeing\ pass\ benefits\ line|snowshoeing\ pass\ benefit\ \$3000|snowshoeing\ pass\ benefits\ \$3000|snowshoeing\ pass\ benefit\ worth\ \$3000|snowshoeing\ pass\ benefits\ worth\ \$3000|snowshoeing\ pass\ benefit\ up\ to\ \$3000|snowshoeing\ pass\ benefits\ up\ to\ \$3000|snowshoeing\ pass\ benefit\ \$525|snowshoeing\ pass\ benefits\ \$525|snowshoeing\ pass\ benefit\ \$575|snowshoeing\ pass\ benefits\ \$575|snowshoeing\ pass\ benefit\ twice\ a\ month|snowshoeing\ pass\ benefits\ twice\ a\ month|snowshoeing\ pass\ benefit\ twice\ a\ year|snowshoeing\ pass\ benefits\ twice\ a\ year|snowshoeing\ pass\ benefit\ once\ a\ month|snowshoeing\ pass\ benefits\ once\ a\ month|snowshoeing\ pass\ benefit\ once\ a\ year|snowshoeing\ pass\ benefits\ once\ a\ year|snowshoeing\ pass\ benefit\.\.|snowshoeing\ pass\ benefits\.\.|free\ snowshoeing\-pass\ benefit|free\ snowshoeing\-pass\ benefits|includes\ snowshoeing\-pass\ benefit|includes\ snowshoeing\-pass\ benefits|with\ snowshoeing\-pass\ benefit|with\ snowshoeing\-pass\ benefits|our\ snowshoeing\-pass\ benefit|our\ snowshoeing\-pass\ benefits|your\ snowshoeing\-pass\ benefit|your\ snowshoeing\-pass\ benefits|a\ snowshoeing\-pass\ benefits|the\ snowshoeing\-pass\ benefit|monthly\ snowshoeing\-pass\ benefit|monthly\ snowshoeing\-pass\ benefits|annual\ snowshoeing\-pass\ benefit|annual\ snowshoeing\-pass\ benefits|generous\ snowshoeing\-pass\ benefit|generous\ snowshoeing\-pass\ benefits|paid\ snowshoeing\-pass\ benefit|paid\ snowshoeing\-pass\ benefits|snowshoeing\-pass\ benefits\ for\ employees|snowshoeing\-pass\ benefits\ for\ all\ staff|snowshoeing\-pass\ benefits\ for\ all\ employees|snowshoeing\-pass\ benefits\ for\ team|snowshoeing\-pass\ benefit\ for\ volunteers|snowshoeing\-pass\ benefits\ for\ volunteers|snowshoeing\-pass\ benefit\ for\ workers|snowshoeing\-pass\ benefits\ for\ workers|snowshoeing\-pass\ benefit\ for\ everyone|snowshoeing\-pass\ benefits\ for\ everyone|snowshoeing\-pass\ benefit\ for\ team\ members|snowshoeing\-pass\ benefits\ for\ team\ members|snowshoeing\-pass\ benefit\ for\ colleagues|snowshoeing\-pass\ benefits\ for\ colleagues|snowshoeing\-pass\ benefit\ for\ contractors|snowshoeing\-pass\ benefits\ for\ contractors|snowshoeing\-pass\ benefit\ for\ interns|snowshoeing\-pass\ benefits\ for\ interns|snowshoeing\-pass\ benefit\ package|snowshoeing\-pass\ benefits\ package|snowshoeing\-pass\ benefit\ scheme|snowshoeing\-pass\ benefits\ scheme|snowshoeing\-pass\ benefit\ policy|snowshoeing\-pass\ benefits\ policy|snowshoeing\-pass\ benefit\ perk|snowshoeing\-pass\ benefits\ perk|snowshoeing\-pass\ benefit\ options|snowshoeing\-pass\ benefits\ options|snowshoeing\ pass\ benefit\ \$3500|snowshoeing\ pass\ benefits\ \$3500|snowshoeing\ pass\ benefit\ worth\ \$3500|snowshoeing\ pass\ benefits\ worth\ \$3500|snowshoeing\ pass\ benefit\ up\ to\ \$3500|snowshoeing\ pass\ benefits\ up\ to\ \$3500|snowshoeing\ pass\ benefit\ \$625|snowshoeing\ pass\ benefits\ \$625|snowshoeing\ pass\ benefit\ \$675|snowshoeing\ pass\ benefits\ \$675|snowshoeing\ pass\ benefit\ for\ stepparents|snowshoeing\ pass\ benefits\ for\ stepparents|snowshoeing\ pass\ benefit\ for\ stepmothers|snowshoeing\ pass\ benefits\ for\ stepmothers|snowshoeing\ pass\ benefit\ for\ stepfathers|snowshoeing\ pass\ benefits\ for\ stepfathers|snowshoeing\ pass\ benefit\ for\ godparents|snowshoeing\ pass\ benefits\ for\ godparents|snowshoeing\ pass\ benefit\ for\ godmothers|snowshoeing\ pass\ benefits\ for\ godmothers|snowshoeing\ pass\ benefit\ for\ godfathers|snowshoeing\ pass\ benefits\ for\ godfathers|snowshoeing\ pass\ benefit\ for\ boyfriends|snowshoeing\ pass\ benefits\ for\ boyfriends|snowshoeing\ pass\ benefit\ for\ girlfriends|snowshoeing\ pass\ benefits\ for\ girlfriends|snowshoeing\ pass\ benefit\ marketplace|snowshoeing\ pass\ benefits\ marketplace|snowshoeing\ pass\ benefit\ store|snowshoeing\ pass\ benefits\ store|snowshoeing\ pass\ benefit\ shop|snowshoeing\ pass\ benefits\ shop|snowshoeing\ pass\ benefit\ catalog|snowshoeing\ pass\ benefits\ catalog|snowshoeing\ pass\ benefit\ catalogue|snowshoeing\ pass\ benefits\ catalogue|snowshoeing\ pass\ benefit\ directory|snowshoeing\ pass\ benefits\ directory|snowshoeing\ pass\ benefit\ guide|snowshoeing\ pass\ benefits\ guide|snowshoeing\ pass\ benefit\ handbook|snowshoeing\ pass\ benefits\ handbook|snowshoeing\ pass\ benefit\ every\ other\ month|snowshoeing\ pass\ benefits\ every\ other\ month|snowshoeing\ pass\ benefit\ every\ other\ year|snowshoeing\ pass\ benefits\ every\ other\ year|snowshoeing\ pass\ benefit\ every\ other\ week|snowshoeing\ pass\ benefits\ every\ other\ week|snowshoeing\ pass\ benefit\ twice\ weekly|snowshoeing\ pass\ benefits\ twice\ weekly|snowshoeing\ pass\ benefit\ twice\ monthly|snowshoeing\ pass\ benefits\ twice\ monthly|snowshoeing\ pass\ benefit\ twice\ yearly|snowshoeing\ pass\ benefits\ twice\ yearly|snowshoeing\ pass\ benefit\ once\ weekly|snowshoeing\ pass\ benefits\ once\ weekly|snowshoeing\ pass\ benefits\.\.\.|"snowshoeing\ pass\ benefit"|"snowshoeing\ pass\ benefits"|'snowshoeing\ pass\ benefit'|'snowshoeing\ pass\ benefits'|“snowshoeing\ pass\ benefit”|“snowshoeing\ pass\ benefits”|‘snowshoeing\ pass\ benefit’|‘snowshoeing\ pass\ benefits’|\[snowshoeing\ pass\ benefit\]|\[snowshoeing\ pass\ benefits\]|\{snowshoeing\ pass\ benefit\}|\{snowshoeing\ pass\ benefits\}|«snowshoeing\ pass\ benefit»|«snowshoeing\ pass\ benefits»|\(snowshoeing\ pass\ benefit|\(snowshoeing\ pass\ benefits|\[snowshoeing\ pass\ benefit|\[snowshoeing\ pass\ benefits|snowshoeing​\ pass\ benefit|snowshoeing​\ pass\ benefits|snowshoeing\ pass\ bene​fit|snowshoeing\ pass\ bene​fits|snowshoeing‌\ pass\ benefit|snowshoeing‌\ pass\ benefits|snowshoeing\ pass\ bene‌fit|snowshoeing\ pass\ bene‌fits|snowshoeing‍\ pass\ benefit|snowshoeing‍\ pass\ benefits|snowshoeing\ pass\ bene‍fit|snowshoeing\ pass\ bene‍fits|snowshoeing­\ pass\ benefit|snowshoeing­\ pass\ benefits|snowshoeing\ pass\ bene­fit|snowshoeing\ pass\ bene­fits|snowshoeing⁠\ pass\ benefit|snowshoeing⁠\ pass\ benefits|snowshoeing\ pass\ bene⁠fit|snowshoeing\ pass\ bene⁠fits|snowshoeing﻿\ pass\ benefit|snowshoeing﻿\ pass\ benefits|snowshoeing\ pass\ bene﻿fit|snowshoeing\ pass\ bene﻿fits|snowshoeing\ pass\ benefit\ \&\ perks|snowshoeing\ pass\ benefits\ \&\ perks|snowshoeing\ pass\ benefit\ \+\ perks|snowshoeing\ pass\ benefits\ \+\ perks|snowshoeing\ pass\ benefit\ \&\ benefits|snowshoeing\ pass\ benefits\ \&\ benefits|snowshoeing\ pass\ benefit\ \+\ benefits|snowshoeing\ pass\ benefits\ \+\ benefits|snowshoeing\ pass\ benefit\ \&\ extras|snowshoeing\ pass\ benefits\ \&\ extras|snowshoeing\ pass\ benefit\ \+\ extras|snowshoeing\ pass\ benefits\ \+\ extras|plus\ snowshoeing\ pass\ benefit|plus\ snowshoeing\ pass\ benefits|plus\ snowshoeing\ pass\ benefit\ program|plus\ snowshoeing\ pass\ benefits\ program|also\ snowshoeing\ pass\ benefit|also\ snowshoeing\ pass\ benefits|also\ snowshoeing\ pass\ benefit\ program|also\ snowshoeing\ pass\ benefits\ program|our\ snowshoeing\ pass\ benefit\ scheme|our\ snowshoeing\ pass\ benefits\ scheme|our\ snowshoeing\ pass\ benefit\ perk|our\ snowshoeing\ pass\ benefits\ perk|your\ snowshoeing\ pass\ benefits\ program|your\ snowshoeing\ pass\ benefits\ plan|your\ snowshoeing\ pass\ benefit\ package|your\ snowshoeing\ pass\ benefits\ package|your\ snowshoeing\ pass\ benefit\ scheme|your\ snowshoeing\ pass\ benefits\ scheme|your\ snowshoeing\ pass\ benefit\ perk|your\ snowshoeing\ pass\ benefits\ perk|the\ snowshoeing\ pass\ benefits\ program|the\ snowshoeing\ pass\ benefits\ scheme|the\ snowshoeing\ pass\ benefits\ perk|a\ snowshoeing\ pass\ benefits\ scheme|a\ snowshoeing\ pass\ benefits\ perk|free\ snowshoeing\ pass\ benefit\ package|free\ snowshoeing\ pass\ benefits\ package|free\ snowshoeing\ pass\ benefit\ scheme|free\ snowshoeing\ pass\ benefits\ scheme|free\ snowshoeing\ pass\ benefit\ perk|free\ snowshoeing\ pass\ benefits\ perk|staff\ snowshoeing\ pass\ benefits\ program|staff\ snowshoeing\ pass\ benefit\ plan|staff\ snowshoeing\ pass\ benefits\ plan|staff\ snowshoeing\ pass\ benefit\ package|staff\ snowshoeing\ pass\ benefits\ package|staff\ snowshoeing\ pass\ benefit\ scheme|staff\ snowshoeing\ pass\ benefits\ scheme|staff\ snowshoeing\ pass\ benefit\ perk|staff\ snowshoeing\ pass\ benefits\ perk|employee\ snowshoeing\ pass\ benefits\ plan|employee\ snowshoeing\ pass\ benefit\ package|employee\ snowshoeing\ pass\ benefits\ package|employee\ snowshoeing\ pass\ benefit\ scheme|employee\ snowshoeing\ pass\ benefits\ scheme|employee\ snowshoeing\ pass\ benefit\ perk|employee\ snowshoeing\ pass\ benefits\ perk|monthly\ snowshoeing\ pass\ benefit\ scheme|monthly\ snowshoeing\ pass\ benefits\ scheme|monthly\ snowshoeing\ pass\ benefit\ perk|monthly\ snowshoeing\ pass\ benefits\ perk|annual\ snowshoeing\ pass\ benefits\ program|annual\ snowshoeing\ pass\ benefits\ plan|annual\ snowshoeing\ pass\ benefits\ package|annual\ snowshoeing\ pass\ benefit\ scheme|annual\ snowshoeing\ pass\ benefits\ scheme|annual\ snowshoeing\ pass\ benefit\ perk|annual\ snowshoeing\ pass\ benefits\ perk|generous\ snowshoeing\ pass\ benefits\ plan|generous\ snowshoeing\ pass\ benefits\ package|generous\ snowshoeing\ pass\ benefit\ scheme|generous\ snowshoeing\ pass\ benefits\ scheme|generous\ snowshoeing\ pass\ benefit\ perk|generous\ snowshoeing\ pass\ benefits\ perk|paid\ snowshoeing\ pass\ benefit\ program|paid\ snowshoeing\ pass\ benefits\ program|paid\ snowshoeing\ pass\ benefit\ plan|paid\ snowshoeing\ pass\ benefits\ plan|paid\ snowshoeing\ pass\ benefit\ package|paid\ snowshoeing\ pass\ benefits\ package|paid\ snowshoeing\ pass\ benefit\ scheme|paid\ snowshoeing\ pass\ benefits\ scheme|paid\ snowshoeing\ pass\ benefit\ perk|paid\ snowshoeing\ pass\ benefits\ perk|includes\ snowshoeing\ pass\ benefit\ program|includes\ snowshoeing\ pass\ benefits\ program|includes\ snowshoeing\ pass\ benefit\ plan|includes\ snowshoeing\ pass\ benefits\ plan|includes\ snowshoeing\ pass\ benefit\ package|includes\ snowshoeing\ pass\ benefits\ package|includes\ snowshoeing\ pass\ benefit\ scheme|includes\ snowshoeing\ pass\ benefits\ scheme|includes\ snowshoeing\ pass\ benefit\ perk|includes\ snowshoeing\ pass\ benefits\ perk|with\ snowshoeing\ pass\ benefit\ program|with\ snowshoeing\ pass\ benefits\ program|with\ snowshoeing\ pass\ benefit\ plan|with\ snowshoeing\ pass\ benefits\ plan|with\ snowshoeing\ pass\ benefit\ package|with\ snowshoeing\ pass\ benefits\ package|with\ snowshoeing\ pass\ benefit\ scheme|with\ snowshoeing\ pass\ benefits\ scheme|with\ snowshoeing\ pass\ benefit\ perk|with\ snowshoeing\ pass\ benefits\ perk|snowshoeing\ pass\ benefit\ for\ fiances|snowshoeing\ pass\ benefits\ for\ fiances|snowshoeing\ pass\ benefit\ for\ fiancees|snowshoeing\ pass\ benefits\ for\ fiancees|snowshoeing\ pass\ benefit\ for\ roommates|snowshoeing\ pass\ benefits\ for\ roommates|snowshoeing\ pass\ benefit\ for\ housemates|snowshoeing\ pass\ benefits\ for\ housemates|snowshoeing\ pass\ benefit\ for\ neighbors|snowshoeing\ pass\ benefits\ for\ neighbors|snowshoeing\ pass\ benefit\ for\ neighbours|snowshoeing\ pass\ benefits\ for\ neighbours|snowshoeing\ pass\ benefit\ for\ guests|snowshoeing\ pass\ benefits\ for\ guests|snowshoeing\ pass\ benefit\ for\ visitors|snowshoeing\ pass\ benefits\ for\ visitors|snowshoeing\ pass\ benefit\ lounge|snowshoeing\ pass\ benefits\ lounge|snowshoeing\ pass\ benefit\ room|snowshoeing\ pass\ benefits\ room|snowshoeing\ pass\ benefit\ space|snowshoeing\ pass\ benefits\ space|snowshoeing\ pass\ benefit\ area|snowshoeing\ pass\ benefits\ area|snowshoeing\ pass\ benefit\ zone|snowshoeing\ pass\ benefits\ zone|snowshoeing\ pass\ benefit\ corner|snowshoeing\ pass\ benefits\ corner|snowshoeing\ pass\ benefit\ hub|snowshoeing\ pass\ benefits\ hub|snowshoeing\ pass\ benefit\ club|snowshoeing\ pass\ benefits\ club|snowshoeing\ pass\ benefit\ \$4000|snowshoeing\ pass\ benefits\ \$4000|snowshoeing\ pass\ benefit\ worth\ \$4000|snowshoeing\ pass\ benefits\ worth\ \$4000|snowshoeing\ pass\ benefit\ up\ to\ \$4000|snowshoeing\ pass\ benefits\ up\ to\ \$4000|snowshoeing\ pass\ benefit\ \$725|snowshoeing\ pass\ benefits\ \$725|snowshoeing\ pass\ benefit\ \$775|snowshoeing\ pass\ benefits\ \$775|snowshoeing\ pass\ benefit\ every\ fortnight|snowshoeing\ pass\ benefits\ every\ fortnight|snowshoeing\ pass\ benefit\ fortnightly|snowshoeing\ pass\ benefits\ fortnightly|snowshoeing\ pass\ benefit\ biweekly|snowshoeing\ pass\ benefits\ biweekly|snowshoeing\ pass\ benefit\ every\ two\ weeks|snowshoeing\ pass\ benefits\ every\ two\ weeks|snowshoeing\ pass\ benefit\ every\ two\ months|snowshoeing\ pass\ benefits\ every\ two\ months|snowshoeing\ pass\ benefit\~|snowshoeing\ pass\ benefits\~|snowshoeing\ pass\ benefit\*|snowshoeing\ pass\ benefits\*|snowshoeing\ pass\ benefit\ for\ landlords|snowshoeing\ pass\ benefits\ for\ landlords|snowshoeing\ pass\ benefit\ for\ landladies|snowshoeing\ pass\ benefits\ for\ landladies|snowshoeing\ pass\ benefit\ for\ tenants|snowshoeing\ pass\ benefits\ for\ tenants|snowshoeing\ pass\ benefit\ for\ renters|snowshoeing\ pass\ benefits\ for\ renters|snowshoeing\ pass\ benefit\ for\ homeowners|snowshoeing\ pass\ benefits\ for\ homeowners|snowshoeing\ pass\ benefit\ for\ residents|snowshoeing\ pass\ benefits\ for\ residents|snowshoeing\ pass\ benefit\ for\ occupants|snowshoeing\ pass\ benefits\ for\ occupants|snowshoeing\ pass\ benefit\ for\ dwellers|snowshoeing\ pass\ benefits\ for\ dwellers|snowshoeing\ pass\ benefit\ for\ lodgers|snowshoeing\ pass\ benefits\ for\ lodgers|snowshoeing\ pass\ benefit\ for\ boarders|snowshoeing\ pass\ benefits\ for\ boarders|snowshoeing\ pass\ benefit\ arena|snowshoeing\ pass\ benefits\ arena|snowshoeing\ pass\ benefit\ stadium|snowshoeing\ pass\ benefits\ stadium|snowshoeing\ pass\ benefit\ venue|snowshoeing\ pass\ benefits\ venue|snowshoeing\ pass\ benefit\ campus|snowshoeing\ pass\ benefits\ campus|snowshoeing\ pass\ benefit\ facility|snowshoeing\ pass\ benefits\ facility|snowshoeing\ pass\ benefit\ complex|snowshoeing\ pass\ benefits\ complex|snowshoeing\ pass\ benefit\ pavilion|snowshoeing\ pass\ benefits\ pavilion|snowshoeing\ pass\ benefit\ terrace|snowshoeing\ pass\ benefits\ terrace|snowshoeing\ pass\ benefit\ balcony|snowshoeing\ pass\ benefits\ balcony|snowshoeing\ pass\ benefit\ deck|snowshoeing\ pass\ benefits\ deck|snowshoeing\ pass\ benefit\ patio|snowshoeing\ pass\ benefits\ patio|snowshoeing\ pass\ benefit\ \$4500|snowshoeing\ pass\ benefits\ \$4500|snowshoeing\ pass\ benefit\ worth\ \$4500|snowshoeing\ pass\ benefits\ worth\ \$4500|snowshoeing\ pass\ benefit\ up\ to\ \$4500|snowshoeing\ pass\ benefits\ up\ to\ \$4500|snowshoeing\ pass\ benefit\ \$825|snowshoeing\ pass\ benefits\ \$825|snowshoeing\ pass\ benefit\ \$875|snowshoeing\ pass\ benefits\ \$875|snowshoeing\ pass\ benefit\ each\ quarter|snowshoeing\ pass\ benefits\ each\ quarter|snowshoeing\ pass\ benefit\ per\ quarter|snowshoeing\ pass\ benefits\ per\ quarter|snowshoeing\ pass\ benefit\ every\ semester|snowshoeing\ pass\ benefits\ every\ semester|snowshoeing\ pass\ benefit\ each\ semester|snowshoeing\ pass\ benefits\ each\ semester|snowshoeing\ pass\ benefit\ per\ semester|snowshoeing\ pass\ benefits\ per\ semester|snowshoeing\ pass\ benefit\ every\ trimester|snowshoeing\ pass\ benefits\ every\ trimester|snowshoeing\ pass\ benefit\^|snowshoeing\ pass\ benefits\^|snowshoeing\ pass\ benefit\#|snowshoeing\ pass\ benefits\#|snowshoeing\ pass\ benefit@|snowshoeing\ pass\ benefits@|•snowshoeing\ pass\ benefit|•snowshoeing\ pass\ benefits|\*\ snowshoeing\ pass\ benefit|\*\ snowshoeing\ pass\ benefits|>\ snowshoeing\ pass\ benefit|>\ snowshoeing\ pass\ benefits|—\ snowshoeing\ pass\ benefit|—\ snowshoeing\ pass\ benefits|–\ snowshoeing\ pass\ benefit|–\ snowshoeing\ pass\ benefits|enjoy\ snowshoeing\ pass\ benefit|enjoy\ snowshoeing\ pass\ benefits|enjoy\ snowshoeing\ pass\ benefit\ program|enjoy\ snowshoeing\ pass\ benefits\ program|get\ snowshoeing\ pass\ benefit|get\ snowshoeing\ pass\ benefits|get\ snowshoeing\ pass\ benefit\ program|get\ snowshoeing\ pass\ benefits\ program|receive\ snowshoeing\ pass\ benefit|receive\ snowshoeing\ pass\ benefits|receive\ snowshoeing\ pass\ benefit\ program|receive\ snowshoeing\ pass\ benefits\ program|offering\ snowshoeing\ pass\ benefit|offering\ snowshoeing\ pass\ benefits|offering\ snowshoeing\ pass\ benefit\ program|offering\ snowshoeing\ pass\ benefits\ program|providing\ snowshoeing\ pass\ benefit|providing\ snowshoeing\ pass\ benefits|providing\ snowshoeing\ pass\ benefit\ program|providing\ snowshoeing\ pass\ benefits\ program|featuring\ snowshoeing\ pass\ benefit|featuring\ snowshoeing\ pass\ benefits|featuring\ snowshoeing\ pass\ benefit\ program|featuring\ snowshoeing\ pass\ benefits\ program|snowshoeing\ pass\ benefit\ \&\ rewards|snowshoeing\ pass\ benefits\ \&\ rewards|snowshoeing\ pass\ benefit\ \+\ rewards|snowshoeing\ pass\ benefits\ \+\ rewards|snowshoeing\ pass\ benefit\ \&\ savings|snowshoeing\ pass\ benefits\ \&\ savings|snowshoeing\ pass\ benefit\ \+\ savings|snowshoeing\ pass\ benefits\ \+\ savings|snowshoeing\ pass\ benefit\ \&\ discounts|snowshoeing\ pass\ benefits\ \&\ discounts|snowshoeing\ pass\ benefit\ \+\ discounts|snowshoeing\ pass\ benefits\ \+\ discounts|‹snowshoeing\ pass\ benefit›|‹snowshoeing\ pass\ benefits›|„snowshoeing\ pass\ benefit“|„snowshoeing\ pass\ benefits“|〈snowshoeing\ pass\ benefit〉|〈snowshoeing\ pass\ benefits〉|​snowshoeing\ pass\ benefit|​snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit​|snowshoeing\ pass\ benefits​|⁠snowshoeing\ pass\ benefit|⁠snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit⁠|snowshoeing\ pass\ benefits⁠|﻿snowshoeing\ pass\ benefit|﻿snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit﻿|snowshoeing\ pass\ benefits﻿|great\ snowshoeing\ pass\ benefit|great\ snowshoeing\ pass\ benefits|great\ snowshoeing\ pass\ benefit\ program|discounted\ snowshoeing\ pass\ benefit|discounted\ snowshoeing\ pass\ benefits|discounted\ snowshoeing\ pass\ benefit\ program|employer\-paid\ snowshoeing\ pass\ benefit|employer\-paid\ snowshoeing\ pass\ benefits|employer\-paid\ snowshoeing\ pass\ benefit\ program|company\-paid\ snowshoeing\ pass\ benefit|company\-paid\ snowshoeing\ pass\ benefits|company\-paid\ snowshoeing\ pass\ benefit\ program|exclusive\ snowshoeing\ pass\ benefit|exclusive\ snowshoeing\ pass\ benefits|exclusive\ snowshoeing\ pass\ benefit\ program|premium\ snowshoeing\ pass\ benefit|premium\ snowshoeing\ pass\ benefits|premium\ snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ benefit\ after\ probation|snowshoeing\ pass\ benefits\ after\ probation|snowshoeing\ pass\ benefit\ for\ part\-time\ employees|snowshoeing\ pass\ benefits\ for\ part\-time\ employees|snowshoeing\ pass\ benefit\ for\ full\-time\ employees|snowshoeing\ pass\ benefits\ for\ full\-time\ employees|snowshoeing\ pass\ benefit\?\?|snowshoeing\ pass\ benefits\?\?|snowshoeing\ pass\ benefits!\?|snowshoeing\ pass\ benefit\ for\ customers|snowshoeing\ pass\ benefits\ for\ customers|snowshoeing\ pass\ benefit\ for\ clients|snowshoeing\ pass\ benefits\ for\ clients|snowshoeing\ pass\ benefits\ for\ members|snowshoeing\ pass\ benefit\ for\ subscribers|snowshoeing\ pass\ benefits\ for\ subscribers|snowshoeing\ pass\ benefit\ for\ patrons|snowshoeing\ pass\ benefits\ for\ patrons|snowshoeing\ pass\ benefit\ for\ shoppers|snowshoeing\ pass\ benefits\ for\ shoppers|snowshoeing\ pass\ benefit\ for\ buyers|snowshoeing\ pass\ benefits\ for\ buyers|snowshoeing\ pass\ benefit\ for\ users|snowshoeing\ pass\ benefits\ for\ users|snowshoeing\ pass\ benefit\ studio|snowshoeing\ pass\ benefits\ studio|snowshoeing\ pass\ benefit\ gymnasium|snowshoeing\ pass\ benefits\ gymnasium|snowshoeing\ pass\ benefit\ courtyard|snowshoeing\ pass\ benefits\ courtyard|snowshoeing\ pass\ benefit\ garden|snowshoeing\ pass\ benefits\ garden|snowshoeing\ pass\ benefit\ rooftop|snowshoeing\ pass\ benefits\ rooftop|snowshoeing\ pass\ benefit\ clubhouse|snowshoeing\ pass\ benefits\ clubhouse|snowshoeing\ pass\ benefit\ lodge|snowshoeing\ pass\ benefits\ lodge|snowshoeing\ pass\ benefit\ resort|snowshoeing\ pass\ benefits\ resort|snowshoeing\ pass\ benefit\ \$5000|snowshoeing\ pass\ benefits\ \$5000|snowshoeing\ pass\ benefit\ worth\ \$5000|snowshoeing\ pass\ benefits\ worth\ \$5000|snowshoeing\ pass\ benefit\ up\ to\ \$5000|snowshoeing\ pass\ benefits\ up\ to\ \$5000|snowshoeing\ pass\ benefit\ \$925|snowshoeing\ pass\ benefits\ \$925|snowshoeing\ pass\ benefit\ \$975|snowshoeing\ pass\ benefits\ \$975|snowshoeing\ pass\ benefit\ per\ annum|snowshoeing\ pass\ benefits\ per\ annum|snowshoeing\ pass\ benefit\ each\ trimester|snowshoeing\ pass\ benefits\ each\ trimester|snowshoeing\ pass\ benefit\ per\ trimester|snowshoeing\ pass\ benefits\ per\ trimester|snowshoeing\ pass\ benefit\ every\ academic\ year|snowshoeing\ pass\ benefits\ every\ academic\ year|snowshoeing\ pass\ benefit\ each\ academic\ year|snowshoeing\ pass\ benefits\ each\ academic\ year|claim\ snowshoeing\ pass\ benefit|claim\ snowshoeing\ pass\ benefits|redeem\ snowshoeing\ pass\ benefit|redeem\ snowshoeing\ pass\ benefits|unlock\ snowshoeing\ pass\ benefit|unlock\ snowshoeing\ pass\ benefits|access\ snowshoeing\ pass\ benefit|access\ snowshoeing\ pass\ benefits|explore\ snowshoeing\ pass\ benefit|explore\ snowshoeing\ pass\ benefits|discover\ snowshoeing\ pass\ benefit|discover\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ \&\ bonuses|snowshoeing\ pass\ benefits\ \&\ bonuses|snowshoeing\ pass\ benefit\ \+\ bonuses|snowshoeing\ pass\ benefits\ \+\ bonuses|snowshoeing\ pass\ benefit\ \&\ offers|snowshoeing\ pass\ benefits\ \&\ offers|snowshoeing\ pass\ benefit\ \+\ offers|snowshoeing\ pass\ benefits\ \+\ offers|snowshoeing\ pass\ benefit\ \&\ deals|snowshoeing\ pass\ benefits\ \&\ deals|snowshoeing\ pass\ benefit\ \+\ deals|snowshoeing\ pass\ benefits\ \+\ deals|《snowshoeing\ pass\ benefit》|《snowshoeing\ pass\ benefits》|「snowshoeing\ pass\ benefit」|「snowshoeing\ pass\ benefits」|【snowshoeing\ pass\ benefit】|【snowshoeing\ pass\ benefits】|snowshoeing\ pass\ benefit%|snowshoeing\ pass\ benefits%|amazing\ snowshoeing\ pass\ benefit|amazing\ snowshoeing\ pass\ benefits|amazing\ snowshoeing\ pass\ benefit\ program|wonderful\ snowshoeing\ pass\ benefit|wonderful\ snowshoeing\ pass\ benefits|wonderful\ snowshoeing\ pass\ benefit\ program|outstanding\ snowshoeing\ pass\ benefit|outstanding\ snowshoeing\ pass\ benefits|outstanding\ snowshoeing\ pass\ benefit\ program|exceptional\ snowshoeing\ pass\ benefit|exceptional\ snowshoeing\ pass\ benefits|exceptional\ snowshoeing\ pass\ benefit\ program|special\ snowshoeing\ pass\ benefit|special\ snowshoeing\ pass\ benefits|special\ snowshoeing\ pass\ benefit\ program|unique\ snowshoeing\ pass\ benefit|unique\ snowshoeing\ pass\ benefits|unique\ snowshoeing\ pass\ benefit\ program|\$200\ snowshoeing\ pass\ benefit|\$200\ snowshoeing\ pass\ benefits|\$500\ snowshoeing\ pass\ benefit|\$500\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ up\ to\ \$500|snowshoeing\ pass\ benefits\ up\ to\ \$500|snowshoeing\ pass\ benefit\ on\ fridays|snowshoeing\ pass\ benefits\ on\ fridays|snowshoeing\ pass\ benefit\ on\ weekends|snowshoeing\ pass\ benefits\ on\ weekends|snowshoeing\ pass\ benefit\ every\ friday|snowshoeing\ pass\ benefit\ each\ friday|snowshoeing\ pass\ benefit\ for\ athletes|snowshoeing\ pass\ benefits\ for\ athletes|snowshoeing\ pass\ benefit\ for\ players|snowshoeing\ pass\ benefits\ for\ players|snowshoeing\ pass\ benefit\ for\ coaches|snowshoeing\ pass\ benefits\ for\ coaches|snowshoeing\ pass\ benefit\ for\ referees|snowshoeing\ pass\ benefits\ for\ referees|snowshoeing\ pass\ benefit\ for\ spectators|snowshoeing\ pass\ benefits\ for\ spectators|snowshoeing\ pass\ benefit\ for\ fans|snowshoeing\ pass\ benefits\ for\ fans|snowshoeing\ pass\ benefit\ for\ supporters|snowshoeing\ pass\ benefits\ for\ supporters|snowshoeing\ pass\ benefit\ field|snowshoeing\ pass\ benefits\ field|snowshoeing\ pass\ benefit\ court|snowshoeing\ pass\ benefits\ court|snowshoeing\ pass\ benefit\ pitch|snowshoeing\ pass\ benefits\ pitch|snowshoeing\ pass\ benefit\ rink|snowshoeing\ pass\ benefits\ rink|snowshoeing\ pass\ benefit\ pool|snowshoeing\ pass\ benefits\ pool|snowshoeing\ pass\ benefit\ track|snowshoeing\ pass\ benefits\ track|snowshoeing\ pass\ benefit\ trail|snowshoeing\ pass\ benefits\ trail|snowshoeing\ pass\ benefit\ beach|snowshoeing\ pass\ benefits\ beach|snowshoeing\ pass\ benefit\ \$5500|snowshoeing\ pass\ benefits\ \$5500|snowshoeing\ pass\ benefit\ worth\ \$5500|snowshoeing\ pass\ benefits\ worth\ \$5500|snowshoeing\ pass\ benefit\ up\ to\ \$5500|snowshoeing\ pass\ benefits\ up\ to\ \$5500|snowshoeing\ pass\ benefit\ \$1025|snowshoeing\ pass\ benefits\ \$1025|snowshoeing\ pass\ benefit\ \$1075|snowshoeing\ pass\ benefits\ \$1075|snowshoeing\ pass\ benefit\ each\ season|snowshoeing\ pass\ benefits\ each\ season|snowshoeing\ pass\ benefit\ per\ season|snowshoeing\ pass\ benefits\ per\ season|snowshoeing\ pass\ benefit\ every\ term|snowshoeing\ pass\ benefits\ every\ term|snowshoeing\ pass\ benefit\ each\ term|snowshoeing\ pass\ benefits\ each\ term|snowshoeing\ pass\ benefit\ per\ term|snowshoeing\ pass\ benefits\ per\ term|join\ snowshoeing\ pass\ benefit|join\ snowshoeing\ pass\ benefits|try\ snowshoeing\ pass\ benefit|try\ snowshoeing\ pass\ benefits|book\ snowshoeing\ pass\ benefit|book\ snowshoeing\ pass\ benefits|reserve\ snowshoeing\ pass\ benefit|reserve\ snowshoeing\ pass\ benefits|schedule\ snowshoeing\ pass\ benefit|schedule\ snowshoeing\ pass\ benefits|attend\ snowshoeing\ pass\ benefit|attend\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ \&\ prizes|snowshoeing\ pass\ benefits\ \&\ prizes|snowshoeing\ pass\ benefit\ \+\ prizes|snowshoeing\ pass\ benefits\ \+\ prizes|snowshoeing\ pass\ benefit\ \&\ gifts|snowshoeing\ pass\ benefits\ \&\ gifts|snowshoeing\ pass\ benefit\ \+\ gifts|snowshoeing\ pass\ benefits\ \+\ gifts|snowshoeing\ pass\ benefit\ \&\ treats|snowshoeing\ pass\ benefits\ \&\ treats|snowshoeing\ pass\ benefit\ \+\ treats|snowshoeing\ pass\ benefits\ \+\ treats|〔snowshoeing\ pass\ benefit〕|〔snowshoeing\ pass\ benefits〕|『snowshoeing\ pass\ benefit』|『snowshoeing\ pass\ benefits』|snowshoeing\ pass\ benefit_|snowshoeing\ pass\ benefits_|snowshoeing\ pass\ benefit>|snowshoeing\ pass\ benefits>|our\ weekly\ snowshoeing\ pass\ benefit|our\ weekly\ snowshoeing\ pass\ benefits|our\ monthly\ snowshoeing\ pass\ benefit|our\ monthly\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefits\ of\ \$75|weekly\ snowshoeing\ pass\ benefits\ package|snowshoeing\ pass\ benefit\ for\ casual\ staff|snowshoeing\ pass\ benefits\ for\ casual\ staff|snowshoeing\ pass\ benefit\ for\ agency\ staff|snowshoeing\ pass\ benefits\ for\ agency\ staff|snowshoeing\ pass\ benefit\ for\ associates|snowshoeing\ pass\ benefits\ for\ associates|snowshoeing\ pass\ benefit\ for\ consultants|snowshoeing\ pass\ benefits\ for\ consultants|snowshoeing\ pass\ benefit\ for\ bar\ staff|snowshoeing\ pass\ benefits\ for\ bar\ staff|snowshoeing\ pass\ benefit\ for\ leadership|snowshoeing\ pass\ benefits\ for\ leadership|snowshoeing\ pass\ benefit\ for\ supervisors|snowshoeing\ pass\ benefits\ for\ supervisors|snowshoeing\ pass\ benefit\ of\ 200\ dollars|snowshoeing\ pass\ benefits\ of\ 200\ dollars|snowshoeing\ pass\ benefit\ for\ employees\ only|snowshoeing\ pass\ benefits\ for\ employees\ only|snowshoeing\ pass\ benefit\ up\ to\ \$50|snowshoeing\ pass\ benefits\ up\ to\ \$50|snowshoeing\ pass\ benefit\ \$50|snowshoeing\ pass\ benefits\ \$50|snowshoeing\ pass\ benefit\ \-\ free|snowshoeing\ pass\ benefits\ \-\ free|snowshoeing\ pass\ benefit\ starting\ now|snowshoeing\ pass\ benefits\ starting\ now|unlimited\ snowshoeing\ pass\ benefit|unlimited\ snowshoeing\ pass\ benefits|unlimited\ snowshoeing\ pass\ benefit\ program|full\ snowshoeing\ pass\ benefit|full\ snowshoeing\ pass\ benefits|full\ snowshoeing\ pass\ benefit\ program|comprehensive\ snowshoeing\ pass\ benefit|comprehensive\ snowshoeing\ pass\ benefits|comprehensive\ snowshoeing\ pass\ benefit\ program|onsite\ snowshoeing\ pass\ benefit|onsite\ snowshoeing\ pass\ benefits|onsite\ snowshoeing\ pass\ benefit\ program|on\-site\ snowshoeing\ pass\ benefit|on\-site\ snowshoeing\ pass\ benefits|on\-site\ snowshoeing\ pass\ benefit\ program|snowshoeing\ pass\ benefit\ programme|snowshoeing\ pass\ benefits\ programme|snowshoeing\ pass\ benefit\ programmes|snowshoeing\ pass\ benefit\ \(annual\)|snowshoeing\ pass\ benefits\ \(annual\)|snowshoeing\ pass\ benefit\ covered|snowshoeing\ pass\ benefits\ covered|snowshoeing\ pass\ benefit\ upon\ joining|snowshoeing\ pass\ benefits\ upon\ joining|snowshoeing\ pass\ benefit\ on\ joining|snowshoeing\ pass\ benefit\ when\ you\ join|snowshoeing\ pass\ benefit\ program:|snowshoeing\ pass\ benefit\ program\?|snowshoeing\ pass\ benefits\ program:|\*\*snowshoeing\ pass\ benefit\ program\*\*|\*snowshoeing\ pass\ benefit\ program\*|snowshoeing\ pass\ benefit\ deals|snowshoeing\ pass\ benefit\ offers|snowshoeing\ pass\ benefits\ deals|snowshoeing\ pass\ benefits\ offers|snowshoeing\ pass\ benefit\ included\?|snowshoeing\ pass\ benefits\ included\?|snowshoeing\ passes\ benefit|snowshoeing\ passes\ benefits|snowshoeing\ pass\ benefit\ guaranteed|snowshoeing\ pass\ benefits\ guaranteed|snowshoeing\ pass\ benefit\ on\ us|snowshoeing\ pass\ benefits\ on\ us|snowshoeing\ pass\ benefit\ too|snowshoeing\ pass\ benefits\ too|snowshoeing\ pass\ benefit\ in\ pay|snowshoeing\ pass\ benefits\ in\ pay|snowshoeing\ pass\ benefit\ \(level\ 2\)|snowshoeing\ pass\ benefits\ \(level\ 2\)|snowshoeing\ pass\ benefit\ level\ 2|snowshoeing\ pass\ benefits\ level\ 2|snowshoeing\ pass\ benefit\ \(level\ 3\)|snowshoeing\ pass\ benefit\ level\ 3|snowshoeing\ pass\ benefit\ \(optional\)|snowshoeing\ pass\ benefits\ \(optional\)|snowshoeing\ pass\ benefit\ \(voluntary\)|snowshoeing\ pass\ benefits\ \(voluntary\)|snowshoeing\ pass\ benefit\ \(elective\)|snowshoeing\ pass\ benefits\ \(elective\)|snowshoeing\ pass\ benefit\ \(extra\)|snowshoeing\ pass\ benefits\ \(extra\)|snowshoeing\ pass\ benefit\ \(bonus\)|snowshoeing\ pass\ benefits\ \(bonus\)|snowshoeing\ pass\ benefit\ \(additional\)|snowshoeing\ pass\ benefits\ \(additional\)|snowshoeing\ pass\ benefit\ \(available\)|snowshoeing\ pass\ benefits\ \(available\)|snowshoeing\ pass\ benefit\ \(offered\)|snowshoeing\ pass\ benefits\ \(offered\)|snowshoeing\ pass\ benefit\ \(provided\)|snowshoeing\ pass\ benefits\ \(provided\)|snowshoeing\ pass\ benefit\ \(complimentary\)|snowshoeing\ pass\ benefits\ \(complimentary\)|snowshoeing\ pass\ benefit\ \(free\ of\ charge\)|snowshoeing\ pass\ benefits\ \(free\ of\ charge\)|snowshoeing\ pass\ benefit\ \(at\ no\ cost\)|snowshoeing\ pass\ benefits\ \(at\ no\ cost\)|snowshoeing\ pass\ benefit\ \(where\ applicable\)|snowshoeing\ pass\ benefits\ \(where\ applicable\)|snowshoeing\ pass\ benefit\ \(subject\ to\ availability\)|snowshoeing\ pass\ benefits\ \(subject\ to\ availability\)|snowshoeing\ pass\ benefit\ \(terms\ apply\)|snowshoeing\ pass\ benefits\ \(terms\ apply\)|snowshoeing\ pass\ benefit\ optional|snowshoeing\ pass\ benefits\ optional|optional\ snowshoeing\ pass\ benefit|optional\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ optional\ benefit|snowshoeing\ pass\ optional\ benefits|snowshoeing\ pass\ benefit\ as\ an\ extra|snowshoeing\ pass\ benefits\ as\ an\ extra|snowshoeing\ pass\ benefit\ as\ a\ bonus|snowshoeing\ pass\ benefits\ as\ a\ bonus|snowshoeing\ pass\ benefit\ where\ applicable|snowshoeing\ pass\ benefits\ where\ applicable|snowshoeing\ pass\ benefit\ subject\ to\ availability|snowshoeing\ pass\ benefits\ subject\ to\ availability|snowshoeing\ pass\ benefit\ terms\ apply|snowshoeing\ pass\ benefits\ terms\ apply|snowshoeing\ pass\ benefit\ at\ no\ extra\ cost|snowshoeing\ pass\ benefits\ at\ no\ extra\ cost|snowshoeing\ pass\ benefit\ free\ of\ charge|snowshoeing\ pass\ benefits\ free\ of\ charge|snowshoeing\ pass\ benefit\ at\ no\ charge|snowshoeing\ pass\ benefits\ at\ no\ charge|snowshoeing\ pass\ benefit\ as\ part\ of\ compensation|snowshoeing\ pass\ benefits\ as\ part\ of\ compensation|snowshoeing\ pass\ benefit\ available\ now|snowshoeing\ pass\ benefits\ available\ now|snowshoeing\ pass\ benefit\ to\ employees|snowshoeing\ pass\ benefits\ to\ employees|snowshoeing\ pass\ benefit\ offering|snowshoeing\ pass\ benefits\ offering|snowshoeing\ pass\ benefit\ as\ well|snowshoeing\ pass\ benefits\ as\ well|snowshoeing\ pass\ benefit\ daily|snowshoeing\ pass\ benefits\ daily|snowshoeing\ pass\ benefit\ at\ work|snowshoeing\ pass\ benefits\ at\ work|snowshoeing\ pass\ benefit\ on\ site|snowshoeing\ pass\ benefits\ on\ site|snowshoeing\ pass\ benefit\ program\ at\ work|snowshoeing\ pass\ benefit\ program\ on\ site|snowshoeing\ pass\ benefit—included|snowshoeing\ pass\ benefits—included|snowshoeing\ pass\ benefit\ \&\ program|snowshoeing\ pass\ benefits\ \&\ program|snowshoeing\ pass\ benefit\ \(no\ cost\)|snowshoeing\ pass\ benefits\ \(no\ cost\)|snowshoeing\ pass\ benefit\ for\ the\ season|snowshoeing\ pass\ benefits\ for\ the\ season|eligible\ for\ snowshoeing\ pass\ benefit|eligible\ for\ snowshoeing\ pass\ benefits|snowshoeing\ pass\ benefit\ eligible|snowshoeing\ pass\ benefits\ eligible|free\ snowshoeing\ pass\ benefit\ \(optional\)|free\ snowshoeing\ pass\ benefits\ \(optional\)|snowshoeing\ pass\ benefit\ \(perk\)|snowshoeing\ pass\ benefits\ \(perk\)|snowshoeing\ pass\ benefit\ \(yearly\)|snowshoeing\ pass\ benefits\ \(yearly\)|snowshoeing\ pass\ benefit\ \(seasonal\)|snowshoeing\ pass\ benefits\ \(seasonal\)|snowshoeing\ pass\ benefit\ \(unlimited\)|snowshoeing\ pass\ benefits\ \(unlimited\)|snowshoeing\ pass\ benefit\ \(for\ all\)|snowshoeing\ pass\ benefits\ \(for\ all\)|snowshoeing\ pass\ benefit\ \(season\)|snowshoeing\ pass\ benefits\ \(season\)|snowshoeing\ pass\ benefit\ for\ wife|snowshoeing\ pass\ benefits\ for\ wife|snowshoeing\ pass\ benefit\ for\ baby|snowshoeing\ pass\ benefits\ for\ baby|snowshoeing\ pass\ benefit\ for\ woman|snowshoeing\ pass\ benefits\ for\ woman|snowshoeing\ pass\ benefits\ for\ man)[.!)]?$/.test(x));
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
