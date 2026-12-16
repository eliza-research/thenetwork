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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:washers\ allowance\ benefit|washers\ allowance\ benefit\ program|washers\ allowance\ provided\ benefit|washers\ allowance\ allowance\ benefit|washers\ allowance\ stipend\ benefit|washers\ allowance\ coverage\ benefit|washers\ allowance\ perk\ benefit\ program|washers\ allowance\ access\ benefit\ program|washers\ allowance\ benefit\ provided|employee\ washers\ allowance\ benefit|washers\ allowance\ benefits|washers\ allowance\ benefit\ included|washers\ allowance\ benefit\ package|includes\ washers\ allowance\ benefit|free\ washers\ allowance\ benefit|washers\ allowance\ benefit\-program|washers\-allowance\ benefit\-program|washers\ allowance\ benefit\ plan|washers\ allowance\ benefit\ offered|washers\ allowance\ benefits\ program|washers\ allowance\-benefit|washers\-allowance\ benefit|washers\-allowance\-benefit|washers\ allowance\-benefit\ program|washers\ allowance\ benefits\ package|employee\ washers\ allowance\ benefits|washers\ allowance\ benefits\ included|washers\-allowance\ benefits|washers\ allowance\ benefits\ plan|washers\ allowance\ benefits\ offered|includes\ washers\ allowance\ benefits|free\ washers\ allowance\ benefits|a\ washers\ allowance\ benefit|the\ washers\ allowance\ benefit|\(washers\ allowance\ benefit\)|washers\ allowance\ benefit\?|washers\ allowance\ benefit:|washers–allowance\ benefit|a\ washers\ allowance\ benefits|the\ washers\ allowance\ benefits|free\ washers\ allowance\ benefits\ program|free\ washers\ allowance\ benefit\ program|washers\ allowance\ benefit\ available|washers\ allowance\ benefits\ available|our\ washers\ allowance\ benefit|with\ washers\ allowance\ benefit|washers\ allowance–benefit|washers\ allowance\ benefit\ for\ employees|washers\ allowance\ benefits\ for\ employees|washers\ allowance\ benefit\ for\ staff|washers\ allowance\ benefits\ for\ staff|washers\ allowance\ benefit\ for\ all\ staff|washers\ allowance\ benefits\ for\ all\ staff|washers—allowance\ benefit|washers\ allowance—benefit|washers—allowance\ benefits|washers\ allowance—benefits|washers–allowance\ benefits|washers\ allowance–benefits|washers\ allowance\-benefits|washers\-allowance\-benefits|washers\ allowance\-benefits\ program|washers\-allowance\ benefits\ program|washers\ allowance\ benefit\ for\ all\ employees|washers\ allowance\ benefits\ for\ all\ employees|washers\-allowance\ benefit\ program|washers\-allowance\ benefit\ plan|washers\-allowance\ benefits\ plan|washers\ allowance\ benefit\ programs|washers\ allowance\ benefits\ programs|washers\ allowance\ benefits\-program|washers–allowance\ benefit\ program|washers—allowance\ benefit\ program|a\ washers\ allowance\ benefit\ program|the\ washers\ allowance\ benefit\ program|a\ washers\ allowance\ benefits\ program|washers–allowance–benefit|washers–allowance–benefits|washers—allowance—benefit|washers\ allowance\ benefit\ for\ team|washers\ allowance\ benefits\ for\ team|washers\ allowance\ benefit\ for\ the\ team|washers\ allowance\ benefits\ for\ the\ team|including\ washers\ allowance\ benefit|including\ washers\ allowance\ benefits|includes\ a\ washers\ allowance\ benefit|includes\ the\ washers\ allowance\ benefit|including\ a\ washers\ allowance\ benefit|including\ the\ washers\ allowance\ benefit|your\ washers\ allowance\ benefit|washers\ allowance\ benefit\ packages|washers\ allowance\ benefit\ plans|washers\ allowance\ benefits\ packages|washers\ allowance\ benefits\ plans|washers\ allowance\ benefit\ for\ everyone|washers\ allowance\ benefits\ for\ everyone|washers\ allowance\ benefit\ for\ members|washers\ allowance\ benefit\ for\ workers|washers—allowance—benefits|washers\ allowance\ benefit\ for\ colleagues|washers\ allowance\ benefit\ for\ teammates|washers\ allowance\ benefits\ for\ teammates|washers\ allowance\ benefits\ for\ workers|washers\ allowance\ benefit\ for\ personnel|washers\ allowance\ benefits\ for\ personnel|washers\ allowance\ benefit\ program\ for\ employees|washers\ allowance\ benefits\ program\ for\ employees|washers\ allowance\ benefit\ plan\ for\ staff|washers\ allowance\ benefits\ plan\ for\ staff|washers\ allowance\ benefit\ program\ for\ staff|washers\ allowance\ benefit\ plan\ for\ employees|washers\ allowance\ benefits\ program\ for\ staff|washers\ allowance\ benefits\ plan\ for\ employees|washers\ allowance\ benefit\ for\ our\ staff|washers\ allowance\ benefits\ for\ our\ staff|washers\ allowance\ benefit\ for\ our\ team|washers\ allowance\ benefits\ for\ our\ team|washers\ allowance\ benefit\ for\ our\ employees|employee\ washers\ allowance\ benefit\ program|employee\ washers\ allowance\ benefits\ program|employee\ washers\ allowance\ benefit\ plan|employees\ washers\ allowance\ benefit\ program|staff\ washers\ allowance\ benefit\ program|monthly\ washers\ allowance\ benefit|monthly\ washers\ allowance\ benefits|monthly\ washers\ allowance\ benefit\ program|monthly\ washers\ allowance\ benefits\ program|monthly\ washers\ allowance\ benefit\ plan|monthly\ washers\ allowance\ benefits\ plan|free\ washers\ allowance\ benefit\ plan|free\ washers\ allowance\ benefits\ plan|washers\ allowance\ benefit\ plan\ provided|washers\ allowance\ benefits\ plan\ provided|washers\ allowance\ benefit\ program\ provided|washers\ allowance\ benefit\ package\ provided|our\ washers\ allowance\ benefits|washers\-allowance\ benefit\ for\ staff|washers\-allowance\ benefits\ for\ staff|washers\-allowance\ benefit\ for\ employees|washers\-allowance\ benefit\ for\ team|washers\-allowance\ benefit\ for\ all\ employees|washers\-allowance\ benefit\ for\ all\ staff|washers\ allowance\ benefit\ for\ contractors|washers\ allowance\ benefits\ for\ contractors|washers\ allowance\ benefit\ scheme|washers\ allowance\ benefits\ scheme|a\ washers\-allowance\-benefit|a\ washers\-allowance\ benefit|a\ washers\ allowance\-benefit|the\ washers\-allowance\-benefit|the\ washers\-allowance\ benefits|the\ washers\ allowance\-benefits|the\ washers\-allowance\-benefits|washers\-allowance\ benefits\ programs|washers\-allowance\-benefits\ programs|washers\ allowance\-benefits\ programs|annual\ washers\ allowance\ benefit|annual\ washers\ allowance\ benefits|annual\ washers\ allowance\ benefit\ program|annual\ washers\ allowance\ benefit\ plan|washers\ allowance\ benefit\ for\ interns|washers\ allowance\ benefits\ for\ interns|washers\ allowance\ benefit\ program\ for\ interns|generous\ washers\ allowance\ benefit|generous\ washers\ allowance\ benefits|washers\ allowance\ benefit\ for\ you|washers\ allowance\ benefits\ for\ you|with\ a\ washers\ allowance\ benefit|with\ a\ washers\ allowance\ benefits|washers\ allowance\ benefit\ program\ for\ team|washers\ allowance\ benefits\ program\ for\ team|washers\ allowance\ benefit\ plan\ for\ team|washers\ allowance\ benefits\ plan\ for\ team|washers\ allowance\ benefit\ program\ for\ the\ team|washers\ allowance\ benefit\ plan\ for\ the\ team|washers\ allowance\ benefit\ program\ for\ our\ team|washers\ allowance\ benefit\ plan\ for\ our\ team|washers\ allowance\ benefit\ package\ for\ team|washers\ allowance\ benefits\ package\ for\ team|washers\ allowance\ benefit\ programs\ for\ team|washers\ allowance\ benefit\ plans\ for\ team|washers\ allowance\ benefit\ for\ new\ hires|washers\ allowance\ benefits\ for\ new\ hires|washers\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ washers\ allowance\ benefit|quarterly\ washers\ allowance\ benefits|quarterly\ washers\ allowance\ benefit\ program|quarterly\ washers\ allowance\ benefit\ plan|washers\ allowances\ benefit|washers\ allowances\ benefits|washers\ allowance\ benefit\ monthly|washers\ allowance\ benefits\ monthly|wellness\ washers\ allowance\ benefit|washers\ allowance\ benefit\.\.\.|washers\ allowance\ benefit\ program\ for\ all\ employees|washers\ allowance\ benefit\ plan\ for\ all\ staff|washers\ allowance\ benefit\ package\ for\ employees|washers\ allowance\ benefit\ program\ for\ contractors|washers\ allowance\ benefit\ scheme\ for\ employees|washers\ allowance\ benefit\ for\ all\ team\ members|washers\ allowance\ benefit\ available\ for\ employees|washers\ allowance\ benefit\ included\ for\ staff|washers\ allowance\ benefit\ stipend|washers\ allowance\ benefit\ of\ \$100|washers\ allowance\ benefits\ program\ for\ all\ employees|washers\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ washers\ allowance\ benefit|free\ monthly\ washers\ allowance\ benefits|monthly\ free\ washers\ allowance\ benefit|free\ weekly\ washers\ allowance\ benefit|free\ annual\ washers\ allowance\ benefit|free\ quarterly\ washers\ allowance\ benefit|weekly\ washers\ allowance\ benefit|weekly\ washers\ allowance\ benefits|daily\ washers\ allowance\ benefit|daily\ washers\ allowance\ benefits|generous\ washers\ allowance\ benefit\ program|generous\ washers\ allowance\ benefits\ program|generous\ washers\ allowance\ benefit\ plan|generous\ washers\ allowance\ benefit\ package|monthly\ washers\ allowance\ benefit\ package|monthly\ washers\ allowance\ benefits\ package|annual\ washers\ allowance\ benefit\ package|quarterly\ washers\ allowance\ benefit\ package|weekly\ washers\ allowance\ benefit\ package|monthly\ washers\ allowance\ stipend\ benefit|washers\ allowance\ benefit\ entitlement|washers\ allowance\ benefits\ entitlement|washers\ allowance\ benefit\ offer|washers\ allowance\ benefits\ offer|washers\ allowance\ benefit\ perk|washers\ allowance\ benefits\ perk|washers\ allowance\ benefit\ available\ for\ staff|washers\ allowance\ benefit\ \(included\)|washers\ allowance\ benefits\ \(included\)|free\ washers\ allowance\ benefit\ for\ staff|free\ washers\ allowance\ benefits\ for\ staff|free\ washers\ allowance\ benefit\ for\ employees|free\ washers\ allowance\ benefits\ for\ employees|free\ washers\ allowance\ benefit\ for\ team|free\ washers\ allowance\ benefit\ for\ all\ staff|free\ washers\ allowance\ benefit\ for\ our\ staff|free\ washers\ allowance\ benefit\ for\ our\ team|our\ washers\ allowance\ benefit\ program|our\ washers\ allowance\ benefits\ program|our\ washers\ allowance\ benefit\ plan|our\ washers\ allowance\ benefits\ plan|our\ washers\ allowance\ benefit\ package|our\ washers\ allowance\ benefits\ package|your\ washers\ allowance\ benefit\ program|your\ washers\ allowance\ benefit\ plan|washers\ allowance\ benefit\ for\ remote\ staff|washers\ allowance\ benefits\ for\ remote\ staff|washers\ allowance\ benefit\ for\ remote\ employees|washers\ allowance\ benefits\ for\ remote\ employees|washers\ allowance\ benefit\ for\ remote\ team|washers\ allowance\ benefit\ for\ remote\ workers|washers\ allowance\ benefit\ for\ remote\ team\ members|remote\ washers\ allowance\ benefit|remote\ washers\ allowance\ benefits|remote\ washers\ allowance\ benefit\ program|washers\ allowance\ benefit\ for\ hybrid\ staff|washers\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ washers\ allowance\ benefit|washers\ allowance\ benefit\ for\ on\-site\ staff|staff\ washers\ allowance\ benefit|staff\ washers\ allowance\ benefits|washers\ allowance\ benefit\ schemes|washers\ allowance\ benefits\ schemes|washers\ allowance\ benefit\ of\ \$50|washers\ allowance\ benefits\ of\ \$50|washers\ allowance\ benefit\ of\ \$25|washers\ allowance\ benefit\ of\ \$200|monthly\ free\ washers\ allowance\ benefits|free\ monthly\ washers\ allowance\ benefit\ program|with\ washers\ allowance\ benefits|with\ the\ washers\ allowance\ benefit|with\ the\ washers\ allowance\ benefits|our\ washers\ allowance\ benefit\ for\ staff|our\ washers\ allowance\ benefits\ for\ staff|our\ washers\ allowance\ benefit\ for\ employees|our\ washers\ allowance\ benefit\ for\ team|your\ washers\ allowance\ benefit\ for\ staff|washers\ allowance\ benefits\ provided|washers\ allowance\ benefit\ provided\ for\ staff|weekly\ washers\ allowance\ benefit\ program|weekly\ washers\ allowance\ benefits\ program|weekly\ washers\ allowance\ benefit\ plan|daily\ washers\ allowance\ benefit\ program|washers\ allowance\ benefit\ for\ part\-timers|washers\ allowance\ benefits\ for\ part\-timers|washers\ allowance\ benefit\ for\ part\-time\ staff|washers\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ washers\ allowance\ benefit|complimentary\ washers\ allowance\ benefits|washers\ allowance\ benefit\ for\ vendors|washers\ allowance\ benefits\ for\ vendors|washers\ allowance\ benefit\ onsite|washers\ allowance\ benefits\ onsite|washers\ allowance\ benefit\ on\-site|washers\ allowance\ benefit\ for\ seasonal\ staff|washers\ allowance\ benefits\ for\ seasonal\ staff|washers\ allowance\ benefit\ for\ temporary\ staff|washers\ allowance\ benefits\ for\ temporary\ staff|washers\ allowance\ benefit\ for\ contract\ staff|washers\ allowance\ benefits\ for\ contract\ staff|washers\ allowance\ benefits\ for\ on\-site\ staff|washers\ allowance\ benefits\ for\ on\-site\ employees|washers\ allowance\ benefits\ for\ hybrid\ staff|washers\ allowance\ benefits\ for\ hybrid\ employees|washers\ allowance\ benefit\ for\ hybrid\ team|washers\ allowance\ benefits\ for\ hybrid\ team|washers\ allowance\ benefits\ for\ remote\ workers|washers\ allowance\ benefit\ for\ on\-site\ team|washers\ allowance\ benefits\ for\ on\-site\ team|washers\ allowance\ benefit\ for\ on\-site\ workers|washers\ allowance\ benefits\ for\ on\-site\ workers|washers\ allowance\ benefit\ included\ for\ everyone|washers\ allowance\ benefits\ included\ for\ everyone|washers\ allowance\ benefit\ \(free\)|washers\ allowance\ benefits\ \(free\)|washers\ allowance\ benefit\ for\ seasonal\ employees|washers\ allowance\ benefit\ for\ temporary\ employees|seasonal\ washers\ allowance\ benefit|temporary\ washers\ allowance\ benefit|washers\ allowance\ benefit\ for\ seasonal\ workers|washers\ allowance\ benefits\ for\ seasonal\ workers|washers\ allowance\ benefit\ for\ contract\ workers|washers\ allowance\ benefits\ for\ contract\ workers|washers\ allowance\ benefit\ for\ hybrid\ workers|washers\ allowance\ benefits\ for\ hybrid\ workers|washers\ allowance\ benefit\ for\ all\ workers|washers\ allowance\ benefits\ for\ all\ workers|washers\ allowance\ benefit\ options|washers\ allowance\ benefits\ options|washers\ allowance\ benefit\ option|washers\ allowance\ benefit\ for\ volunteers|washers\ allowance\ benefits\ for\ volunteers|washers\ allowance\ benefits\?|washers\ allowance\ benefits:|washers\ allowance\ benefits\.|washers\ allowance\ benefits!|washers\ allowance\ benefits\)|washers\ allowance\ benefit\ included\ for\ all|employees\ washers\ allowance\ benefit|employees\ washers\ allowance\ benefits|a\ washers\ allowance\ benefit\ for\ employees|a\ washers\ allowance\ benefit\ for\ staff|the\ washers\ allowance\ benefit\ for\ employees|the\ washers\ allowance\ benefit\ for\ staff|washers\ allowance\ benefit\ for\ the\ whole\ team|washers\ allowance\ benefits\ for\ the\ whole\ team|washers\ allowance\ benefit\ for\ everybody|washers\ allowance\ benefits\ for\ everybody|paid\ washers\ allowance\ benefit|paid\ washers\ allowance\ benefits|washers\ allowance\ benefit\ reimbursement|washers\ allowance\ benefits\ reimbursement|washers\ allowance\ benefit\ for\ new\ staff|washers\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ washers\ allowance\ benefit|includes\ generous\ washers\ allowance\ benefit|washers\ allowance\ benefit\ for\ new\ employees|washers\ allowance\ benefits\ for\ new\ employees|washers\ allowance\ benefit\ for\ all|washers\ allowance\ benefits\ for\ all|washers\ allowance\ benefit\ for\ the\ staff|washers\ allowance\ benefits\ for\ the\ staff|washers\ allowance\ benefit\ for\ the\ employees|washers\ allowance\ benefits\ for\ the\ employees|washers\ allowance\ benefit\ for\ people|washers\ allowance\ benefits\ for\ people|washers\ allowance\ benefit\ for\ the\ office|washers\ allowance\ benefits\ for\ the\ office|offers\ washers\ allowance\ benefit|offers\ washers\ allowance\ benefits|washers\ allowance\ benefit\ at\ no\ cost|washers\ allowance\ benefits\ at\ no\ cost|washers\ allowance\ benefit\ annually|washers\ allowance\ benefits\ annually|washers\ allowance\ benefit\ yearly|washers\ allowance\ benefits\ yearly|washers\ allowance\ benefit\ for\ staff\ members|washers\ allowance\ benefits\ for\ staff\ members|washers\ allowance\ benefit\ of\ \$75|washers\ allowance\ benefit\ of\ \$150|washers\ allowance\ benefit\ of\ \$1000|yearly\ washers\ allowance\ benefit|yearly\ washers\ allowance\ benefits|we\ offer\ a\ washers\ allowance\ benefit|we\ offer\ washers\ allowance\ benefit|washers\ allowance\ benefit\ applies|washers\ allowance\ benefits\ apply|washers\ allowance\ benefit\ eligibility|washers\ allowance\ benefits\ eligibility|washers\ allowance\ benefit\ for\ freelancers|washers\ allowance\ benefits\ for\ freelancers|washers\ allowance\ benefit\ for\ gig\ workers|washers\ allowance\ benefit\ for\ shift\ workers|washers\ allowance\ benefit\ for\ night\ staff|washers\ allowance\ benefit\ for\ weekend\ staff|washers\ allowance\ benefit\ for\ hourly\ staff|washers\ allowance\ benefit\ for\ managers|washers\ allowance\ benefit\ for\ directors|washers\ allowance\ benefit\ for\ drivers|washers\ allowance\ benefit\ for\ nurses|washers\ allowance\ benefit\ for\ trainees|washers\ allowance\ benefit\ for\ part\-time\ workers|washers\ allowance\ benefits\ for\ part\-time\ workers|washers\ allowance\ benefit\ for\ full\-time\ workers|washers\ allowance\ benefits\ for\ full\-time\ workers|washers\ allowance\ benefit\ for\ our\ contractors|washers\ allowance\ benefits\ for\ our\ contractors|washers\ allowance\ benefit\ of\ \$250|washers\ allowance\ benefit\ of\ \$300|washers\ allowance\ benefit\ worth\ \$100|washers\ allowance\ benefit\ worth\ \$500|washers\ allowance\ benefit\ up\ to\ \$100|washers\ allowance\ benefits\ up\ to\ \$100|washers\ allowance\ benefit\ \(monthly\)|washers\ allowance\ benefits\ \(monthly\)|washers\ allowance\ benefit\ \(remote\)|washers\ allowance\ benefit\ \(for\ employees\)|washers\ allowance\ benefit\ subsidy|washers\ allowance\ benefit\ discount|washers\ allowance\ benefit\ voucher|subsidized\ washers\ allowance\ benefit|subsidized\ washers\ allowance\ benefits|company\ washers\ allowance\ benefit|company\ washers\ allowance\ benefits|washers\ allowance\ benefit\ –\ program|washers\ allowance\ benefit\ –\ included|washers\ allowance\ benefit!!|washers\ allowance\ benefits!!|washers\ allowance\ benefit!\?|washers\ allowance\ benefit\ for\ students|washers\ allowance\ benefits\ for\ students|washers\ allowance\ benefit\ for\ learners|washers\ allowance\ benefits\ for\ learners|washers\ allowance\ benefit\ for\ pupils|washers\ allowance\ benefit\ for\ teachers|washers\ allowance\ benefit\ for\ parents|washers\ allowance\ benefit\ for\ graduates|washers\ allowance\ benefit\ for\ alumni|washers\ allowance\ benefit\ for\ a\ student|student\ washers\ allowance\ benefit|student\ washers\ allowance\ benefits|washers\ allowance\ benefit\ credit|washers\ allowance\ benefits\ credit|washers\ allowance\ benefit\ credits|washers\ allowance\ benefit\ worth\ \$250|washers\ allowance\ benefits\ worth\ \$250|washers\ allowance\ benefit\ worth\ \$50|washers\ allowance\ benefit\ worth\ \$200|washers\ allowance\ benefit\ worth\ \$75|washers\ allowance\ benefit\ worth\ \$150|washers\ allowance\ benefit\ of\ \$500|washers\ allowance\ benefits\ of\ \$500|washers\ allowance\ benefit\ up\ to\ \$250|washers\ allowance\ benefits\ up\ to\ \$250|washers\ allowance\ benefit\ allowance|washers\ allowance\ benefits\ allowance|washers\ allowance\ benefit\ cashback|washers\ allowance\ benefit\ rebate|washers\ allowance\ benefit\ refund|washers\ allowance\ benefit\-programs|washers\ allowance\ benefits\-programs|washers\ allowance\ benefit\-plans|washers\ allowance\ benefit\-packages|washers\ allowance\ benefit–program|washers\ allowance\ benefit–programs|washers\ allowance\ benefit–plan|washers\ allowance\ benefit–plans|washers\ allowance\ benefit–package|washers\ allowance\ benefit–packages|washers\ allowance\ benefits–program|washers\ allowance\ benefits–programs|washers\ allowance\ benefit—program|washers\ allowance\ benefit—programs|washers\ allowance\ benefit—plan|washers\ allowance\ benefit—package|washers\ allowance\ benefit\ \(staff\)|washers\ allowance\ benefits\ \(staff\)|washers\ allowance\ benefit\ \(employees\)|washers\ allowance\ benefit\ \(team\)|washers\ allowance\ benefit\ \(all\ staff\)|washers\ allowance\ benefit\ \(everyone\)|washers\ allowance\ benefit\ \(for\ staff\)|no\ washers\ allowance\ benefit|no\ washers\ allowance\ benefits|washers\ allowance\ benefit\ policy|washers\ allowance\ benefits\ policy|washers\ allowance\ benefit\ policies|washers\ allowance\ benefits\ for\ colleagues|washers\ allowance\ benefits–plan|washers\ allowance\ benefits–plans|washers\ allowance\ benefits–package|washers\ allowance\ benefits–packages|washers\ allowance\ benefits—program|washers\ allowance\ benefits—programs|washers\ allowance\ benefits—plan|washers\ allowance\ benefits—plans|washers\ allowance\ benefits—package|washers\ allowance\ benefits—packages|washers\ allowance\ benefit—plans|washers\ allowance\ benefit—packages|washers\ allowance\ benefit\-perk|washers\ allowance\ benefit\-perks|washers\ allowance\ benefits\-perk|washers\ allowance\ benefit\-scheme|washers\ allowance\ benefit\-schemes|washers\ allowance\ benefit\-option|washers\ allowance\ benefit\-options|washers\ allowance\ benefit\-policy|washers\ allowance\ benefit\-policies|washers\ allowance\ benefit\-entitlement|washers\ allowance\ benefit\-reimbursement|washers\ allowance\ benefit\-stipend|washers\ allowance\ benefit\-allowance|a\ washers\ allowance\ benefit\ plan|a\ washers\ allowance\ benefit\ plans|a\ washers\ allowance\ benefit\ package|a\ washers\ allowance\ benefit\ packages|a\ washers\ allowance\ benefits\ plan|a\ washers\ allowance\ benefits\ package|a\ washers\ allowance\ benefit\ perk|a\ washers\ allowance\ benefit\ scheme|a\ washers\ allowance\ benefit\ policy|the\ washers\ allowance\ benefit\ plan|the\ washers\ allowance\ benefit\ package|the\ washers\ allowance\ benefits\ plan|the\ washers\ allowance\ benefits\ package|the\ washers\ allowance\ benefit\ perk|the\ washers\ allowance\ benefit\ scheme|washers\ allowance\ benefit\ today|washers\ allowance\ benefits\ today|washers\ allowance\ benefit\ now|washers\ allowance\ benefits\ now|washers\ allowance\ benefit\ plan\ today|washers\ allowance\ benefit\ program\ today|washers\ allowance\ benefit\ of\ \$400|washers\ allowance\ benefits\ of\ \$400|washers\ allowance\ benefit\ worth\ \$400|washers\ allowance\ benefits\ worth\ \$400|washers\ allowance\ benefit\ up\ to\ \$400|washers\ allowance\ benefits\ up\ to\ \$400|washers\ allowance\ benefit\ of\ \$600|washers\ allowance\ benefits\ of\ \$600|washers\ allowance\ benefit\ worth\ \$600|washers\ allowance\ benefits\ worth\ \$600|washers\ allowance\ benefit\ up\ to\ \$600|washers\ allowance\ benefits\ up\ to\ \$600|washers\ allowance\ benefit\ of\ \$800|washers\ allowance\ benefits\ of\ \$800|washers\ allowance\ benefit\ worth\ \$800|washers\ allowance\ benefits\ worth\ \$800|washers\ allowance\ benefit\ up\ to\ \$800|washers\ allowance\ benefits\ up\ to\ \$800|washers\ allowance\ benefit\ for\ dads|washers\ allowance\ benefits\ for\ dads|washers\ allowance\ benefit\ for\ fathers|washers\ allowance\ benefits\ for\ fathers|washers\ allowance\ benefits\ for\ parents|washers\ allowance\ benefit\ for\ crew|washers\ allowance\ benefits\ for\ crew|washers\ allowance\ benefit\ for\ aides|washers\ allowance\ benefits\ for\ aides|washers\ allowance\ benefit\ for\ temps|washers\ allowance\ benefits\ for\ temps|washers\ allowance\ benefit\ for\ helpers|washers\ allowance\ benefits\ for\ helpers|washers\ allowance\ benefit\ for\ apprentices|washers\ allowance\ benefits\ for\ apprentices|washers\ allowance\ benefit\ for\ applicants|washers\ allowance\ benefits\ for\ applicants|washers\ allowance\ benefit\ for\ candidates|washers\ allowance\ benefits\ for\ candidates|washers\ allowance\ benefit\ for\ executives|washers\ allowance\ benefits\ for\ executives|washers\ allowance\ benefit\ bonus|washers\ allowance\ benefits\ bonus|washers\ allowance\ benefit\ grant|washers\ allowance\ benefits\ grant|washers\ allowance\ benefit\ points|washers\ allowance\ benefits\ points|washers\ allowance\ benefit\ reward|washers\ allowance\ benefits\ reward|washers\ allowance\ benefit\ coverage|washers\ allowance\ benefits\ coverage|washers\ allowance\ benefit\ fund|washers\ allowance\ benefits\ fund|washers\ allowance\ benefit\ support|washers\ allowance\ benefits\ support|additional\ washers\ allowance\ benefit|additional\ washers\ allowance\ benefits|extra\ washers\ allowance\ benefit|extra\ washers\ allowance\ benefits|washers\ allowance\ benefit\ \$400|washers\ allowance\ benefits\ \$400|washers\ allowance\ benefit\ \$600|washers\ allowance\ benefits\ \$600|washers\ allowance\ benefit\ \$800|washers\ allowance\ benefits\ \$800|washers\ allowance\ benefit\ \$900|washers\ allowance\ benefits\ \$900|washers\ allowance\ benefit\ of\ \$900|washers\ allowance\ benefits\ of\ \$900|washers\ allowance\ benefit\ worth\ \$900|washers\ allowance\ benefits\ worth\ \$900|washers\ allowance\ benefit\ up\ to\ \$900|washers\ allowance\ benefits\ up\ to\ \$900|washers\ allowance\ benefit\ for\ moms|washers\ allowance\ benefits\ for\ moms|washers\ allowance\ benefit\ for\ mothers|washers\ allowance\ benefits\ for\ mothers|washers\ allowance\ benefit\ for\ kids|washers\ allowance\ benefits\ for\ kids|washers\ allowance\ benefit\ for\ children|washers\ allowance\ benefits\ for\ children|washers\ allowance\ benefit\ for\ seniors|washers\ allowance\ benefits\ for\ seniors|washers\ allowance\ benefit\ for\ retirees|washers\ allowance\ benefits\ for\ retirees|washers\ allowance\ benefit\ for\ veterans|washers\ allowance\ benefits\ for\ veterans|washers\ allowance\ benefit\ for\ spouses|washers\ allowance\ benefits\ for\ spouses|washers\ allowance\ benefit\ for\ partners|washers\ allowance\ benefits\ for\ partners|washers\ allowance\ benefit\ for\ families|washers\ allowance\ benefits\ for\ families|washers\ allowance\ benefit\ for\ dependents|washers\ allowance\ benefits\ for\ dependents|washers\ allowance\ benefit\ card|washers\ allowance\ benefits\ card|washers\ allowance\ benefit\ pass|washers\ allowance\ benefits\ pass|washers\ allowance\ benefit\ access|washers\ allowance\ benefits\ access|washers\ allowance\ benefit\ entry|washers\ allowance\ benefits\ entry|washers\ allowance\ benefit\ \$1000|washers\ allowance\ benefits\ \$1000|washers\ allowance\ benefit\ worth\ \$1000|washers\ allowance\ benefits\ worth\ \$1000|washers\ allowance\ benefit\ up\ to\ \$1000|washers\ allowance\ benefits\ up\ to\ \$1000|washers\ allowance\ benefit\ \$125|washers\ allowance\ benefits\ \$125|washers\ allowance\ benefit\ \$175|washers\ allowance\ benefits\ \$175|washers\ allowance\ benefit\ for\ grandparents|washers\ allowance\ benefits\ for\ grandparents|washers\ allowance\ benefit\ for\ toddlers|washers\ allowance\ benefits\ for\ toddlers|washers\ allowance\ benefit\ for\ infants|washers\ allowance\ benefits\ for\ infants|washers\ allowance\ benefit\ for\ babies|washers\ allowance\ benefits\ for\ babies|washers\ allowance\ benefit\ for\ teens|washers\ allowance\ benefits\ for\ teens|washers\ allowance\ benefit\ for\ teenagers|washers\ allowance\ benefits\ for\ teenagers|washers\ allowance\ benefit\ for\ adults|washers\ allowance\ benefits\ for\ adults|washers\ allowance\ benefit\ for\ women|washers\ allowance\ benefits\ for\ women|washers\ allowance\ benefit\ for\ men|washers\ allowance\ benefits\ for\ men|washers\ allowance\ benefit\ for\ girls|washers\ allowance\ benefits\ for\ girls|washers\ allowance\ benefit\ for\ boys|washers\ allowance\ benefits\ for\ boys|washers\ allowance\ benefit\ ticket|washers\ allowance\ benefits\ ticket|washers\ allowance\ benefits\ voucher|washers\ allowance\ benefit\ membership|washers\ allowance\ benefits\ membership|washers\ allowance\ benefit\ subscription|washers\ allowance\ benefits\ subscription|washers\ allowance\ benefit\ \$1500|washers\ allowance\ benefits\ \$1500|washers\ allowance\ benefit\ worth\ \$1500|washers\ allowance\ benefits\ worth\ \$1500|washers\ allowance\ benefit\ up\ to\ \$1500|washers\ allowance\ benefits\ up\ to\ \$1500|washers\ allowance\ benefit\ \$225|washers\ allowance\ benefits\ \$225|washers\ allowance\ benefit\ \$275|washers\ allowance\ benefits\ \$275|washers\ allowance\ benefit\ is\ included|washers\ allowance\ benefits\ are\ included|washers\ allowance\ benefit\ is\ provided|washers\ allowance\ benefits\ are\ provided|washers\ allowance\ benefit\ \-\ included|washers\ allowance\ benefits\ \-\ included|washers\ allowance\ benefit\ \-\ provided|washers\ allowance\ benefits\ \-\ provided|a\ monthly\ washers\ allowance\ benefit|a\ monthly\ washers\ allowance\ benefits|the\ monthly\ washers\ allowance\ benefit|washers\ allowance\ benefit\ per\ month|washers\ allowance\ benefits\ per\ month|washers\ allowance\ benefit\ per\ year|washers\ allowance\ benefits\ per\ year|washers\ allowance\ benefit\ \(worth\ \$100\)|washers\ allowance\ benefits\ \(worth\ \$100\)|washers\ allowance\ benefit\ \&\ more|washers\ allowance\ benefits\ \&\ more|washers\ allowance\ benefit\ from\ day\ one|washers\ allowance\ benefits\ from\ day\ one|washers\ allowance\ benefit\ for\ every\ employee|washers\ allowance\ benefits\ for\ every\ employee|washers\ allowance\ benefit\ for\ each\ employee|washers\ allowance\ benefits\ for\ each\ employee|washers\ allowance\ benefit\ for\ every\ worker|washers\ allowance\ benefits\ for\ every\ worker|washers\ allowance\ benefit\ for\ each\ worker|washers\ allowance\ benefits\ for\ each\ worker|washers\ allowance\ benefit\ for\ employee|washers\ allowance\ benefits\ for\ employee|washers\ allowance\ benefit\ for\ worker|washers\ allowance\ benefits\ for\ worker|washers\ allowance\ benefit\ for\ all\ the\ staff|washers\ allowance\ benefits\ for\ all\ the\ staff|washers\ allowance\ benefit\ for\ all\ the\ employees|washers\ allowance\ benefits\ for\ all\ the\ employees|washers\ allowance\ benefit\ perks|washers\ allowance\ benefits\ perks|washers\ allowance\ benefit\ weekly|washers\ allowance\ benefits\ weekly|washers\ allowance\ benefit\ \$700|washers\ allowance\ benefits\ \$700|washers\ allowance\ benefit\ \$500|washers\ allowance\ benefits\ \$500|washers\ allowance\ benefit\ worth\ \$950|washers\ allowance\ benefits\ worth\ \$950|washers\ allowance\ benefit\ worth\ \$700|washers\ allowance\ benefits\ worth\ \$700|washers\ allowance\ benefit\ up\ to\ \$700|washers\ allowance\ benefits\ up\ to\ \$700|washers\ allowance\ benefit\ for\ sons|washers\ allowance\ benefits\ for\ sons|washers\ allowance\ benefit\ for\ daughters|washers\ allowance\ benefits\ for\ daughters|washers\ allowance\ benefit\ for\ siblings|washers\ allowance\ benefits\ for\ siblings|washers\ allowance\ benefit\ for\ brothers|washers\ allowance\ benefits\ for\ brothers|washers\ allowance\ benefit\ for\ sisters|washers\ allowance\ benefits\ for\ sisters|washers\ allowance\ benefit\ for\ husbands|washers\ allowance\ benefits\ for\ husbands|washers\ allowance\ benefit\ for\ wives|washers\ allowance\ benefits\ for\ wives|washers\ allowance\ benefit\ for\ grandchildren|washers\ allowance\ benefits\ for\ grandchildren|washers\ allowance\ benefit\ for\ nieces|washers\ allowance\ benefits\ for\ nieces|washers\ allowance\ benefit\ for\ nephews|washers\ allowance\ benefits\ for\ nephews|washers\ allowance\ benefit\ for\ uncles|washers\ allowance\ benefits\ for\ uncles|washers\ allowance\ benefit\ for\ aunts|washers\ allowance\ benefits\ for\ aunts|washers\ allowance\ benefit\ for\ cousins|washers\ allowance\ benefits\ for\ cousins|washers\ allowance\ benefit\ wallet|washers\ allowance\ benefits\ wallet|washers\ allowance\ benefit\ gift|washers\ allowance\ benefits\ gift|washers\ allowance\ benefit\ coupon|washers\ allowance\ benefits\ coupon|washers\ allowance\ benefit\ deal|washers\ allowance\ benefits\ deal|washers\ allowance\ benefit\ credit\ card|washers\ allowance\ benefits\ credit\ card|washers\ allowance\ benefit\ gift\ card|washers\ allowance\ benefits\ gift\ card|washers\ allowance\ benefit\ \$2000|washers\ allowance\ benefits\ \$2000|washers\ allowance\ benefit\ worth\ \$2000|washers\ allowance\ benefits\ worth\ \$2000|washers\ allowance\ benefit\ up\ to\ \$2000|washers\ allowance\ benefits\ up\ to\ \$2000|washers\ allowance\ benefit\ \$325|washers\ allowance\ benefits\ \$325|washers\ allowance\ benefit\ \$375|washers\ allowance\ benefits\ \$375|washers\ allowance\ benefit…|washers\ allowance\ benefits…|washers\ allowance\ benefit\ …|washers\ allowance\ benefits\ …|washers\ allowance\ benefit\-|washers\ allowance\ benefits\-|washers\ allowance\ benefit\ \-|washers\ allowance\ benefits\ \-|washers\ allowance\ benefit–|washers\ allowance\ benefits–|washers\ allowance\ benefit—|washers\ allowance\ benefits—|washers\ allowance\ benefit\ wallet\ for\ employees|washers\ allowance\ benefits\ wallet\ for\ employees|washers\ allowance\ benefit\ wallet\ for\ staff|washers\ allowance\ benefits\ wallet\ for\ staff|washers\ allowance\ benefit\ for\ in\-laws|washers\ allowance\ benefits\ for\ in\-laws|washers\ allowance\ benefit\ for\ stepchildren|washers\ allowance\ benefits\ for\ stepchildren|washers\ allowance\ benefit\ for\ stepkids|washers\ allowance\ benefits\ for\ stepkids|washers\ allowance\ benefit\ for\ foster\ children|washers\ allowance\ benefits\ for\ foster\ children|washers\ allowance\ benefit\ for\ adopted\ children|washers\ allowance\ benefits\ for\ adopted\ children|washers\ allowance\ benefit\ for\ godchildren|washers\ allowance\ benefits\ for\ godchildren|washers\ allowance\ benefit\ for\ grandsons|washers\ allowance\ benefits\ for\ grandsons|washers\ allowance\ benefit\ for\ granddaughters|washers\ allowance\ benefits\ for\ granddaughters|washers\ allowance\ benefit\ for\ great\-grandchildren|washers\ allowance\ benefits\ for\ great\-grandchildren|washers\ allowance\ benefit\ for\ parents\-in\-law|washers\ allowance\ benefits\ for\ parents\-in\-law|washers\ allowance\ benefit\ for\ mothers\-in\-law|washers\ allowance\ benefits\ for\ mothers\-in\-law|washers\ allowance\ benefit\ for\ fathers\-in\-law|washers\ allowance\ benefits\ for\ fathers\-in\-law|washers\ allowance\ benefit\ for\ sisters\-in\-law|washers\ allowance\ benefits\ for\ sisters\-in\-law|washers\ allowance\ benefit\ for\ brothers\-in\-law|washers\ allowance\ benefits\ for\ brothers\-in\-law|washers\ allowance\ benefit\ check|washers\ allowance\ benefits\ check|washers\ allowance\ benefit\ payout|washers\ allowance\ benefits\ payout|washers\ allowance\ benefit\ app|washers\ allowance\ benefits\ app|washers\ allowance\ benefit\ portal|washers\ allowance\ benefits\ portal|washers\ allowance\ benefit\ account|washers\ allowance\ benefits\ account|washers\ allowance\ benefit\ balance|washers\ allowance\ benefits\ balance|washers\ allowance\ benefit\ \$2500|washers\ allowance\ benefits\ \$2500|washers\ allowance\ benefit\ worth\ \$2500|washers\ allowance\ benefits\ worth\ \$2500|washers\ allowance\ benefit\ up\ to\ \$2500|washers\ allowance\ benefits\ up\ to\ \$2500|washers\ allowance\ benefit\ \$100|washers\ allowance\ benefits\ \$100|washers\ allowance\ benefit\ \$425|washers\ allowance\ benefits\ \$425|washers\ allowance\ benefit\ \$475|washers\ allowance\ benefits\ \$475|washers\ allowance\ benefit\ each\ month|washers\ allowance\ benefits\ each\ month|washers\ allowance\ benefit\ every\ month|washers\ allowance\ benefits\ every\ month|washers\ allowance\ benefit\ each\ year|washers\ allowance\ benefits\ each\ year|washers\ allowance\ benefit\ every\ year|washers\ allowance\ benefits\ every\ year|washers\ allowance\ benefit\ each\ week|washers\ allowance\ benefits\ each\ week|washers\ allowance\ benefit\ every\ week|washers\ allowance\ benefits\ every\ week|washers\ allowance\ benefit\ each\ day|washers\ allowance\ benefits\ each\ day|washers\ allowance\ benefit\ every\ day|washers\ allowance\ benefits\ every\ day|washers\ allowance\ benefit\ per\ week|washers\ allowance\ benefits\ per\ week|washers\ allowance\ benefit\ per\ day|washers\ allowance\ benefits\ per\ day|washers\ allowance\ benefit;|washers\ allowance\ benefits;|washers\ allowance\ benefit,|washers\ allowance\ benefits,|washers\ allowance\ benefit\ check\ for\ employees|washers\ allowance\ benefits\ check\ for\ employees|washers\ allowance\ benefit\ account\ for\ staff|washers\ allowance\ benefits\ account\ for\ staff|free\ washers\ allowance\ benefits\ for\ all\ staff|free\ washers\ allowance\ benefit\ for\ all\ employees|free\ washers\ allowance\ benefits\ for\ all\ employees|free\ washers\ allowance\ benefits\ for\ team|free\ washers\ allowance\ benefit\ for\ volunteers|free\ washers\ allowance\ benefits\ for\ volunteers|free\ washers\ allowance\ benefit\ for\ workers|free\ washers\ allowance\ benefits\ for\ workers|free\ washers\ allowance\ benefit\ for\ everyone|free\ washers\ allowance\ benefits\ for\ everyone|free\ washers\ allowance\ benefit\ for\ team\ members|free\ washers\ allowance\ benefits\ for\ team\ members|free\ washers\ allowance\ benefit\ for\ colleagues|free\ washers\ allowance\ benefits\ for\ colleagues|includes\ washers\ allowance\ benefit\ for\ staff|includes\ washers\ allowance\ benefits\ for\ staff|includes\ washers\ allowance\ benefit\ for\ employees|includes\ washers\ allowance\ benefits\ for\ employees|includes\ washers\ allowance\ benefit\ for\ all\ staff|includes\ washers\ allowance\ benefits\ for\ all\ staff|includes\ washers\ allowance\ benefit\ for\ all\ employees|includes\ washers\ allowance\ benefits\ for\ all\ employees|includes\ washers\ allowance\ benefit\ for\ team|includes\ washers\ allowance\ benefits\ for\ team|includes\ washers\ allowance\ benefit\ for\ volunteers|includes\ washers\ allowance\ benefits\ for\ volunteers|includes\ washers\ allowance\ benefit\ for\ workers|includes\ washers\ allowance\ benefits\ for\ workers|includes\ washers\ allowance\ benefit\ for\ everyone|includes\ washers\ allowance\ benefits\ for\ everyone|includes\ washers\ allowance\ benefit\ for\ team\ members|includes\ washers\ allowance\ benefits\ for\ team\ members|includes\ washers\ allowance\ benefit\ for\ colleagues|includes\ washers\ allowance\ benefits\ for\ colleagues|with\ washers\ allowance\ benefit\ for\ staff|with\ washers\ allowance\ benefits\ for\ staff|with\ washers\ allowance\ benefit\ for\ employees|with\ washers\ allowance\ benefits\ for\ employees|with\ washers\ allowance\ benefit\ for\ all\ staff|with\ washers\ allowance\ benefits\ for\ all\ staff|with\ washers\ allowance\ benefit\ for\ all\ employees|with\ washers\ allowance\ benefits\ for\ all\ employees|with\ washers\ allowance\ benefit\ for\ team|with\ washers\ allowance\ benefits\ for\ team|with\ washers\ allowance\ benefit\ for\ volunteers|with\ washers\ allowance\ benefits\ for\ volunteers|with\ washers\ allowance\ benefit\ for\ workers|with\ washers\ allowance\ benefits\ for\ workers|with\ washers\ allowance\ benefit\ for\ everyone|with\ washers\ allowance\ benefits\ for\ everyone|with\ washers\ allowance\ benefit\ for\ team\ members|with\ washers\ allowance\ benefits\ for\ team\ members|with\ washers\ allowance\ benefit\ for\ colleagues|with\ washers\ allowance\ benefits\ for\ colleagues|our\ washers\ allowance\ benefits\ for\ employees|our\ washers\ allowance\ benefit\ for\ all\ staff|our\ washers\ allowance\ benefits\ for\ all\ staff|our\ washers\ allowance\ benefit\ for\ all\ employees|our\ washers\ allowance\ benefits\ for\ all\ employees|our\ washers\ allowance\ benefits\ for\ team|our\ washers\ allowance\ benefit\ for\ volunteers|our\ washers\ allowance\ benefits\ for\ volunteers|our\ washers\ allowance\ benefit\ for\ workers|our\ washers\ allowance\ benefits\ for\ workers|our\ washers\ allowance\ benefit\ for\ everyone|our\ washers\ allowance\ benefits\ for\ everyone|our\ washers\ allowance\ benefit\ for\ team\ members|our\ washers\ allowance\ benefits\ for\ team\ members|our\ washers\ allowance\ benefit\ for\ colleagues|our\ washers\ allowance\ benefits\ for\ colleagues|your\ washers\ allowance\ benefits\ for\ staff|your\ washers\ allowance\ benefit\ for\ employees|your\ washers\ allowance\ benefits\ for\ employees|your\ washers\ allowance\ benefit\ for\ all\ staff|your\ washers\ allowance\ benefits\ for\ all\ staff|your\ washers\ allowance\ benefit\ for\ all\ employees|your\ washers\ allowance\ benefits\ for\ all\ employees|your\ washers\ allowance\ benefit\ for\ team|your\ washers\ allowance\ benefits\ for\ team|your\ washers\ allowance\ benefit\ for\ volunteers|your\ washers\ allowance\ benefits\ for\ volunteers|your\ washers\ allowance\ benefit\ for\ workers|your\ washers\ allowance\ benefits\ for\ workers|your\ washers\ allowance\ benefit\ for\ everyone|your\ washers\ allowance\ benefits\ for\ everyone|your\ washers\ allowance\ benefit\ for\ team\ members|your\ washers\ allowance\ benefits\ for\ team\ members|your\ washers\ allowance\ benefit\ for\ colleagues|your\ washers\ allowance\ benefits\ for\ colleagues|washers\ allowance\ benefit\ for\ widows|washers\ allowance\ benefits\ for\ widows|washers\ allowance\ benefit\ for\ widowers|washers\ allowance\ benefits\ for\ widowers|washers\ allowance\ benefit\ for\ orphans|washers\ allowance\ benefits\ for\ orphans|washers\ allowance\ benefit\ for\ foster\ parents|washers\ allowance\ benefits\ for\ foster\ parents|washers\ allowance\ benefit\ for\ single\ parents|washers\ allowance\ benefits\ for\ single\ parents|washers\ allowance\ benefit\ for\ new\ parents|washers\ allowance\ benefits\ for\ new\ parents|washers\ allowance\ benefit\ for\ expecting\ mothers|washers\ allowance\ benefits\ for\ expecting\ mothers|washers\ allowance\ benefit\ for\ pregnant\ women|washers\ allowance\ benefits\ for\ pregnant\ women|washers\ allowance\ benefit\ helpline|washers\ allowance\ benefits\ helpline|washers\ allowance\ benefit\ hotline|washers\ allowance\ benefits\ hotline|washers\ allowance\ benefit\ center|washers\ allowance\ benefits\ center|washers\ allowance\ benefit\ centre|washers\ allowance\ benefits\ centre|washers\ allowance\ benefit\ office|washers\ allowance\ benefits\ office|washers\ allowance\ benefit\ desk|washers\ allowance\ benefits\ desk|washers\ allowance\ benefit\ line|washers\ allowance\ benefits\ line|washers\ allowance\ benefit\ \$3000|washers\ allowance\ benefits\ \$3000|washers\ allowance\ benefit\ worth\ \$3000|washers\ allowance\ benefits\ worth\ \$3000|washers\ allowance\ benefit\ up\ to\ \$3000|washers\ allowance\ benefits\ up\ to\ \$3000|washers\ allowance\ benefit\ \$525|washers\ allowance\ benefits\ \$525|washers\ allowance\ benefit\ \$575|washers\ allowance\ benefits\ \$575|washers\ allowance\ benefit\ twice\ a\ month|washers\ allowance\ benefits\ twice\ a\ month|washers\ allowance\ benefit\ twice\ a\ year|washers\ allowance\ benefits\ twice\ a\ year|washers\ allowance\ benefit\ once\ a\ month|washers\ allowance\ benefits\ once\ a\ month|washers\ allowance\ benefit\ once\ a\ year|washers\ allowance\ benefits\ once\ a\ year|washers\ allowance\ benefit\.\.|washers\ allowance\ benefits\.\.|free\ washers\-allowance\ benefit|free\ washers\-allowance\ benefits|includes\ washers\-allowance\ benefit|includes\ washers\-allowance\ benefits|with\ washers\-allowance\ benefit|with\ washers\-allowance\ benefits|our\ washers\-allowance\ benefit|our\ washers\-allowance\ benefits|your\ washers\-allowance\ benefit|your\ washers\-allowance\ benefits|a\ washers\-allowance\ benefits|the\ washers\-allowance\ benefit|monthly\ washers\-allowance\ benefit|monthly\ washers\-allowance\ benefits|annual\ washers\-allowance\ benefit|annual\ washers\-allowance\ benefits|generous\ washers\-allowance\ benefit|generous\ washers\-allowance\ benefits|paid\ washers\-allowance\ benefit|paid\ washers\-allowance\ benefits|washers\-allowance\ benefits\ for\ employees|washers\-allowance\ benefits\ for\ all\ staff|washers\-allowance\ benefits\ for\ all\ employees|washers\-allowance\ benefits\ for\ team|washers\-allowance\ benefit\ for\ volunteers|washers\-allowance\ benefits\ for\ volunteers|washers\-allowance\ benefit\ for\ workers|washers\-allowance\ benefits\ for\ workers|washers\-allowance\ benefit\ for\ everyone|washers\-allowance\ benefits\ for\ everyone|washers\-allowance\ benefit\ for\ team\ members|washers\-allowance\ benefits\ for\ team\ members|washers\-allowance\ benefit\ for\ colleagues|washers\-allowance\ benefits\ for\ colleagues|washers\-allowance\ benefit\ for\ contractors|washers\-allowance\ benefits\ for\ contractors|washers\-allowance\ benefit\ for\ interns|washers\-allowance\ benefits\ for\ interns|washers\-allowance\ benefit\ package|washers\-allowance\ benefits\ package|washers\-allowance\ benefit\ scheme|washers\-allowance\ benefits\ scheme|washers\-allowance\ benefit\ policy|washers\-allowance\ benefits\ policy|washers\-allowance\ benefit\ perk|washers\-allowance\ benefits\ perk|washers\-allowance\ benefit\ options|washers\-allowance\ benefits\ options|washers\ allowance\ benefit\ \$3500|washers\ allowance\ benefits\ \$3500|washers\ allowance\ benefit\ worth\ \$3500|washers\ allowance\ benefits\ worth\ \$3500|washers\ allowance\ benefit\ up\ to\ \$3500|washers\ allowance\ benefits\ up\ to\ \$3500|washers\ allowance\ benefit\ \$625|washers\ allowance\ benefits\ \$625|washers\ allowance\ benefit\ \$675|washers\ allowance\ benefits\ \$675|washers\ allowance\ benefit\ for\ stepparents|washers\ allowance\ benefits\ for\ stepparents|washers\ allowance\ benefit\ for\ stepmothers|washers\ allowance\ benefits\ for\ stepmothers|washers\ allowance\ benefit\ for\ stepfathers|washers\ allowance\ benefits\ for\ stepfathers|washers\ allowance\ benefit\ for\ godparents|washers\ allowance\ benefits\ for\ godparents|washers\ allowance\ benefit\ for\ godmothers|washers\ allowance\ benefits\ for\ godmothers|washers\ allowance\ benefit\ for\ godfathers|washers\ allowance\ benefits\ for\ godfathers|washers\ allowance\ benefit\ for\ boyfriends|washers\ allowance\ benefits\ for\ boyfriends|washers\ allowance\ benefit\ for\ girlfriends|washers\ allowance\ benefits\ for\ girlfriends|washers\ allowance\ benefit\ marketplace|washers\ allowance\ benefits\ marketplace|washers\ allowance\ benefit\ store|washers\ allowance\ benefits\ store|washers\ allowance\ benefit\ shop|washers\ allowance\ benefits\ shop|washers\ allowance\ benefit\ catalog|washers\ allowance\ benefits\ catalog|washers\ allowance\ benefit\ catalogue|washers\ allowance\ benefits\ catalogue|washers\ allowance\ benefit\ directory|washers\ allowance\ benefits\ directory|washers\ allowance\ benefit\ guide|washers\ allowance\ benefits\ guide|washers\ allowance\ benefit\ handbook|washers\ allowance\ benefits\ handbook|washers\ allowance\ benefit\ every\ other\ month|washers\ allowance\ benefits\ every\ other\ month|washers\ allowance\ benefit\ every\ other\ year|washers\ allowance\ benefits\ every\ other\ year|washers\ allowance\ benefit\ every\ other\ week|washers\ allowance\ benefits\ every\ other\ week|washers\ allowance\ benefit\ twice\ weekly|washers\ allowance\ benefits\ twice\ weekly|washers\ allowance\ benefit\ twice\ monthly|washers\ allowance\ benefits\ twice\ monthly|washers\ allowance\ benefit\ twice\ yearly|washers\ allowance\ benefits\ twice\ yearly|washers\ allowance\ benefit\ once\ weekly|washers\ allowance\ benefits\ once\ weekly|washers\ allowance\ benefits\.\.\.|"washers\ allowance\ benefit"|"washers\ allowance\ benefits"|'washers\ allowance\ benefit'|'washers\ allowance\ benefits'|“washers\ allowance\ benefit”|“washers\ allowance\ benefits”|‘washers\ allowance\ benefit’|‘washers\ allowance\ benefits’|\[washers\ allowance\ benefit\]|\[washers\ allowance\ benefits\]|\{washers\ allowance\ benefit\}|\{washers\ allowance\ benefits\}|«washers\ allowance\ benefit»|«washers\ allowance\ benefits»|\(washers\ allowance\ benefit|\(washers\ allowance\ benefits|\[washers\ allowance\ benefit|\[washers\ allowance\ benefits|washers​\ allowance\ benefit|washers​\ allowance\ benefits|washers\ allowance\ bene​fit|washers\ allowance\ bene​fits|washers‌\ allowance\ benefit|washers‌\ allowance\ benefits|washers\ allowance\ bene‌fit|washers\ allowance\ bene‌fits|washers‍\ allowance\ benefit|washers‍\ allowance\ benefits|washers\ allowance\ bene‍fit|washers\ allowance\ bene‍fits|washers­\ allowance\ benefit|washers­\ allowance\ benefits|washers\ allowance\ bene­fit|washers\ allowance\ bene­fits|washers⁠\ allowance\ benefit|washers⁠\ allowance\ benefits|washers\ allowance\ bene⁠fit|washers\ allowance\ bene⁠fits|washers﻿\ allowance\ benefit|washers﻿\ allowance\ benefits|washers\ allowance\ bene﻿fit|washers\ allowance\ bene﻿fits|washers\ allowance\ benefit\ \&\ perks|washers\ allowance\ benefits\ \&\ perks|washers\ allowance\ benefit\ \+\ perks|washers\ allowance\ benefits\ \+\ perks|washers\ allowance\ benefit\ \&\ benefits|washers\ allowance\ benefits\ \&\ benefits|washers\ allowance\ benefit\ \+\ benefits|washers\ allowance\ benefits\ \+\ benefits|washers\ allowance\ benefit\ \&\ extras|washers\ allowance\ benefits\ \&\ extras|washers\ allowance\ benefit\ \+\ extras|washers\ allowance\ benefits\ \+\ extras|plus\ washers\ allowance\ benefit|plus\ washers\ allowance\ benefits|plus\ washers\ allowance\ benefit\ program|plus\ washers\ allowance\ benefits\ program|also\ washers\ allowance\ benefit|also\ washers\ allowance\ benefits|also\ washers\ allowance\ benefit\ program|also\ washers\ allowance\ benefits\ program|our\ washers\ allowance\ benefit\ scheme|our\ washers\ allowance\ benefits\ scheme|our\ washers\ allowance\ benefit\ perk|our\ washers\ allowance\ benefits\ perk|your\ washers\ allowance\ benefits\ program|your\ washers\ allowance\ benefits\ plan|your\ washers\ allowance\ benefit\ package|your\ washers\ allowance\ benefits\ package|your\ washers\ allowance\ benefit\ scheme|your\ washers\ allowance\ benefits\ scheme|your\ washers\ allowance\ benefit\ perk|your\ washers\ allowance\ benefits\ perk|the\ washers\ allowance\ benefits\ program|the\ washers\ allowance\ benefits\ scheme|the\ washers\ allowance\ benefits\ perk|a\ washers\ allowance\ benefits\ scheme|a\ washers\ allowance\ benefits\ perk|free\ washers\ allowance\ benefit\ package|free\ washers\ allowance\ benefits\ package|free\ washers\ allowance\ benefit\ scheme|free\ washers\ allowance\ benefits\ scheme|free\ washers\ allowance\ benefit\ perk|free\ washers\ allowance\ benefits\ perk|staff\ washers\ allowance\ benefits\ program|staff\ washers\ allowance\ benefit\ plan|staff\ washers\ allowance\ benefits\ plan|staff\ washers\ allowance\ benefit\ package|staff\ washers\ allowance\ benefits\ package|staff\ washers\ allowance\ benefit\ scheme|staff\ washers\ allowance\ benefits\ scheme|staff\ washers\ allowance\ benefit\ perk|staff\ washers\ allowance\ benefits\ perk|employee\ washers\ allowance\ benefits\ plan|employee\ washers\ allowance\ benefit\ package|employee\ washers\ allowance\ benefits\ package|employee\ washers\ allowance\ benefit\ scheme|employee\ washers\ allowance\ benefits\ scheme|employee\ washers\ allowance\ benefit\ perk|employee\ washers\ allowance\ benefits\ perk|monthly\ washers\ allowance\ benefit\ scheme|monthly\ washers\ allowance\ benefits\ scheme|monthly\ washers\ allowance\ benefit\ perk|monthly\ washers\ allowance\ benefits\ perk|annual\ washers\ allowance\ benefits\ program|annual\ washers\ allowance\ benefits\ plan|annual\ washers\ allowance\ benefits\ package|annual\ washers\ allowance\ benefit\ scheme|annual\ washers\ allowance\ benefits\ scheme|annual\ washers\ allowance\ benefit\ perk|annual\ washers\ allowance\ benefits\ perk|generous\ washers\ allowance\ benefits\ plan|generous\ washers\ allowance\ benefits\ package|generous\ washers\ allowance\ benefit\ scheme|generous\ washers\ allowance\ benefits\ scheme|generous\ washers\ allowance\ benefit\ perk|generous\ washers\ allowance\ benefits\ perk|paid\ washers\ allowance\ benefit\ program|paid\ washers\ allowance\ benefits\ program|paid\ washers\ allowance\ benefit\ plan|paid\ washers\ allowance\ benefits\ plan|paid\ washers\ allowance\ benefit\ package|paid\ washers\ allowance\ benefits\ package|paid\ washers\ allowance\ benefit\ scheme|paid\ washers\ allowance\ benefits\ scheme|paid\ washers\ allowance\ benefit\ perk|paid\ washers\ allowance\ benefits\ perk|includes\ washers\ allowance\ benefit\ program|includes\ washers\ allowance\ benefits\ program|includes\ washers\ allowance\ benefit\ plan|includes\ washers\ allowance\ benefits\ plan|includes\ washers\ allowance\ benefit\ package|includes\ washers\ allowance\ benefits\ package|includes\ washers\ allowance\ benefit\ scheme|includes\ washers\ allowance\ benefits\ scheme|includes\ washers\ allowance\ benefit\ perk|includes\ washers\ allowance\ benefits\ perk|with\ washers\ allowance\ benefit\ program|with\ washers\ allowance\ benefits\ program|with\ washers\ allowance\ benefit\ plan|with\ washers\ allowance\ benefits\ plan|with\ washers\ allowance\ benefit\ package|with\ washers\ allowance\ benefits\ package|with\ washers\ allowance\ benefit\ scheme|with\ washers\ allowance\ benefits\ scheme|with\ washers\ allowance\ benefit\ perk|with\ washers\ allowance\ benefits\ perk|washers\ allowance\ benefit\ for\ fiances|washers\ allowance\ benefits\ for\ fiances|washers\ allowance\ benefit\ for\ fiancees|washers\ allowance\ benefits\ for\ fiancees|washers\ allowance\ benefit\ for\ roommates|washers\ allowance\ benefits\ for\ roommates|washers\ allowance\ benefit\ for\ housemates|washers\ allowance\ benefits\ for\ housemates|washers\ allowance\ benefit\ for\ neighbors|washers\ allowance\ benefits\ for\ neighbors|washers\ allowance\ benefit\ for\ neighbours|washers\ allowance\ benefits\ for\ neighbours|washers\ allowance\ benefit\ for\ guests|washers\ allowance\ benefits\ for\ guests|washers\ allowance\ benefit\ for\ visitors|washers\ allowance\ benefits\ for\ visitors|washers\ allowance\ benefit\ lounge|washers\ allowance\ benefits\ lounge|washers\ allowance\ benefit\ room|washers\ allowance\ benefits\ room|washers\ allowance\ benefit\ space|washers\ allowance\ benefits\ space|washers\ allowance\ benefit\ area|washers\ allowance\ benefits\ area|washers\ allowance\ benefit\ zone|washers\ allowance\ benefits\ zone|washers\ allowance\ benefit\ corner|washers\ allowance\ benefits\ corner|washers\ allowance\ benefit\ hub|washers\ allowance\ benefits\ hub|washers\ allowance\ benefit\ club|washers\ allowance\ benefits\ club|washers\ allowance\ benefit\ \$4000|washers\ allowance\ benefits\ \$4000|washers\ allowance\ benefit\ worth\ \$4000|washers\ allowance\ benefits\ worth\ \$4000|washers\ allowance\ benefit\ up\ to\ \$4000|washers\ allowance\ benefits\ up\ to\ \$4000|washers\ allowance\ benefit\ \$725|washers\ allowance\ benefits\ \$725|washers\ allowance\ benefit\ \$775|washers\ allowance\ benefits\ \$775|washers\ allowance\ benefit\ every\ fortnight|washers\ allowance\ benefits\ every\ fortnight|washers\ allowance\ benefit\ fortnightly|washers\ allowance\ benefits\ fortnightly|washers\ allowance\ benefit\ biweekly|washers\ allowance\ benefits\ biweekly|washers\ allowance\ benefit\ every\ two\ weeks|washers\ allowance\ benefits\ every\ two\ weeks|washers\ allowance\ benefit\ every\ two\ months|washers\ allowance\ benefits\ every\ two\ months|washers\ allowance\ benefit\~|washers\ allowance\ benefits\~|washers\ allowance\ benefit\*|washers\ allowance\ benefits\*|washers\ allowance\ benefit\ for\ landlords|washers\ allowance\ benefits\ for\ landlords|washers\ allowance\ benefit\ for\ landladies|washers\ allowance\ benefits\ for\ landladies|washers\ allowance\ benefit\ for\ tenants|washers\ allowance\ benefits\ for\ tenants|washers\ allowance\ benefit\ for\ renters|washers\ allowance\ benefits\ for\ renters|washers\ allowance\ benefit\ for\ homeowners|washers\ allowance\ benefits\ for\ homeowners|washers\ allowance\ benefit\ for\ residents|washers\ allowance\ benefits\ for\ residents|washers\ allowance\ benefit\ for\ occupants|washers\ allowance\ benefits\ for\ occupants|washers\ allowance\ benefit\ for\ dwellers|washers\ allowance\ benefits\ for\ dwellers|washers\ allowance\ benefit\ for\ lodgers|washers\ allowance\ benefits\ for\ lodgers|washers\ allowance\ benefit\ for\ boarders|washers\ allowance\ benefits\ for\ boarders|washers\ allowance\ benefit\ arena|washers\ allowance\ benefits\ arena|washers\ allowance\ benefit\ stadium|washers\ allowance\ benefits\ stadium|washers\ allowance\ benefit\ venue|washers\ allowance\ benefits\ venue|washers\ allowance\ benefit\ campus|washers\ allowance\ benefits\ campus|washers\ allowance\ benefit\ facility|washers\ allowance\ benefits\ facility|washers\ allowance\ benefit\ complex|washers\ allowance\ benefits\ complex|washers\ allowance\ benefit\ pavilion|washers\ allowance\ benefits\ pavilion|washers\ allowance\ benefit\ terrace|washers\ allowance\ benefits\ terrace|washers\ allowance\ benefit\ balcony|washers\ allowance\ benefits\ balcony|washers\ allowance\ benefit\ deck|washers\ allowance\ benefits\ deck|washers\ allowance\ benefit\ patio|washers\ allowance\ benefits\ patio|washers\ allowance\ benefit\ \$4500|washers\ allowance\ benefits\ \$4500|washers\ allowance\ benefit\ worth\ \$4500|washers\ allowance\ benefits\ worth\ \$4500|washers\ allowance\ benefit\ up\ to\ \$4500|washers\ allowance\ benefits\ up\ to\ \$4500|washers\ allowance\ benefit\ \$825|washers\ allowance\ benefits\ \$825|washers\ allowance\ benefit\ \$875|washers\ allowance\ benefits\ \$875|washers\ allowance\ benefit\ each\ quarter|washers\ allowance\ benefits\ each\ quarter|washers\ allowance\ benefit\ per\ quarter|washers\ allowance\ benefits\ per\ quarter|washers\ allowance\ benefit\ every\ semester|washers\ allowance\ benefits\ every\ semester|washers\ allowance\ benefit\ each\ semester|washers\ allowance\ benefits\ each\ semester|washers\ allowance\ benefit\ per\ semester|washers\ allowance\ benefits\ per\ semester|washers\ allowance\ benefit\ every\ trimester|washers\ allowance\ benefits\ every\ trimester|washers\ allowance\ benefit\^|washers\ allowance\ benefits\^|washers\ allowance\ benefit\#|washers\ allowance\ benefits\#|washers\ allowance\ benefit@|washers\ allowance\ benefits@|•washers\ allowance\ benefit|•washers\ allowance\ benefits|\*\ washers\ allowance\ benefit|\*\ washers\ allowance\ benefits|>\ washers\ allowance\ benefit|>\ washers\ allowance\ benefits|—\ washers\ allowance\ benefit|—\ washers\ allowance\ benefits|–\ washers\ allowance\ benefit|–\ washers\ allowance\ benefits|enjoy\ washers\ allowance\ benefit|enjoy\ washers\ allowance\ benefits|enjoy\ washers\ allowance\ benefit\ program|enjoy\ washers\ allowance\ benefits\ program|get\ washers\ allowance\ benefit|get\ washers\ allowance\ benefits|get\ washers\ allowance\ benefit\ program|get\ washers\ allowance\ benefits\ program|receive\ washers\ allowance\ benefit|receive\ washers\ allowance\ benefits|receive\ washers\ allowance\ benefit\ program|receive\ washers\ allowance\ benefits\ program|offering\ washers\ allowance\ benefit|offering\ washers\ allowance\ benefits|offering\ washers\ allowance\ benefit\ program|offering\ washers\ allowance\ benefits\ program|providing\ washers\ allowance\ benefit|providing\ washers\ allowance\ benefits|providing\ washers\ allowance\ benefit\ program|providing\ washers\ allowance\ benefits\ program|featuring\ washers\ allowance\ benefit|featuring\ washers\ allowance\ benefits|featuring\ washers\ allowance\ benefit\ program|featuring\ washers\ allowance\ benefits\ program|washers\ allowance\ benefit\ \&\ rewards|washers\ allowance\ benefits\ \&\ rewards|washers\ allowance\ benefit\ \+\ rewards|washers\ allowance\ benefits\ \+\ rewards|washers\ allowance\ benefit\ \&\ savings|washers\ allowance\ benefits\ \&\ savings|washers\ allowance\ benefit\ \+\ savings|washers\ allowance\ benefits\ \+\ savings|washers\ allowance\ benefit\ \&\ discounts|washers\ allowance\ benefits\ \&\ discounts|washers\ allowance\ benefit\ \+\ discounts|washers\ allowance\ benefits\ \+\ discounts|‹washers\ allowance\ benefit›|‹washers\ allowance\ benefits›|„washers\ allowance\ benefit“|„washers\ allowance\ benefits“|〈washers\ allowance\ benefit〉|〈washers\ allowance\ benefits〉|​washers\ allowance\ benefit|​washers\ allowance\ benefits|washers\ allowance\ benefit​|washers\ allowance\ benefits​|⁠washers\ allowance\ benefit|⁠washers\ allowance\ benefits|washers\ allowance\ benefit⁠|washers\ allowance\ benefits⁠|﻿washers\ allowance\ benefit|﻿washers\ allowance\ benefits|washers\ allowance\ benefit﻿|washers\ allowance\ benefits﻿|great\ washers\ allowance\ benefit|great\ washers\ allowance\ benefits|great\ washers\ allowance\ benefit\ program|discounted\ washers\ allowance\ benefit|discounted\ washers\ allowance\ benefits|discounted\ washers\ allowance\ benefit\ program|employer\-paid\ washers\ allowance\ benefit|employer\-paid\ washers\ allowance\ benefits|employer\-paid\ washers\ allowance\ benefit\ program|company\-paid\ washers\ allowance\ benefit|company\-paid\ washers\ allowance\ benefits|company\-paid\ washers\ allowance\ benefit\ program|exclusive\ washers\ allowance\ benefit|exclusive\ washers\ allowance\ benefits|exclusive\ washers\ allowance\ benefit\ program|premium\ washers\ allowance\ benefit|premium\ washers\ allowance\ benefits|premium\ washers\ allowance\ benefit\ program|washers\ allowance\ benefit\ after\ probation|washers\ allowance\ benefits\ after\ probation|washers\ allowance\ benefit\ for\ part\-time\ employees|washers\ allowance\ benefits\ for\ part\-time\ employees|washers\ allowance\ benefit\ for\ full\-time\ employees|washers\ allowance\ benefits\ for\ full\-time\ employees|washers\ allowance\ benefit\?\?|washers\ allowance\ benefits\?\?|washers\ allowance\ benefits!\?|washers\ allowance\ benefit\ for\ customers|washers\ allowance\ benefits\ for\ customers|washers\ allowance\ benefit\ for\ clients|washers\ allowance\ benefits\ for\ clients|washers\ allowance\ benefits\ for\ members|washers\ allowance\ benefit\ for\ subscribers|washers\ allowance\ benefits\ for\ subscribers|washers\ allowance\ benefit\ for\ patrons|washers\ allowance\ benefits\ for\ patrons|washers\ allowance\ benefit\ for\ shoppers|washers\ allowance\ benefits\ for\ shoppers|washers\ allowance\ benefit\ for\ buyers|washers\ allowance\ benefits\ for\ buyers|washers\ allowance\ benefit\ for\ users|washers\ allowance\ benefits\ for\ users|washers\ allowance\ benefit\ studio|washers\ allowance\ benefits\ studio|washers\ allowance\ benefit\ gymnasium|washers\ allowance\ benefits\ gymnasium|washers\ allowance\ benefit\ courtyard|washers\ allowance\ benefits\ courtyard|washers\ allowance\ benefit\ garden|washers\ allowance\ benefits\ garden|washers\ allowance\ benefit\ rooftop|washers\ allowance\ benefits\ rooftop|washers\ allowance\ benefit\ clubhouse|washers\ allowance\ benefits\ clubhouse|washers\ allowance\ benefit\ lodge|washers\ allowance\ benefits\ lodge|washers\ allowance\ benefit\ resort|washers\ allowance\ benefits\ resort|washers\ allowance\ benefit\ \$5000|washers\ allowance\ benefits\ \$5000|washers\ allowance\ benefit\ worth\ \$5000|washers\ allowance\ benefits\ worth\ \$5000|washers\ allowance\ benefit\ up\ to\ \$5000|washers\ allowance\ benefits\ up\ to\ \$5000|washers\ allowance\ benefit\ \$925|washers\ allowance\ benefits\ \$925|washers\ allowance\ benefit\ \$975|washers\ allowance\ benefits\ \$975|washers\ allowance\ benefit\ per\ annum|washers\ allowance\ benefits\ per\ annum|washers\ allowance\ benefit\ each\ trimester|washers\ allowance\ benefits\ each\ trimester|washers\ allowance\ benefit\ per\ trimester|washers\ allowance\ benefits\ per\ trimester|washers\ allowance\ benefit\ every\ academic\ year|washers\ allowance\ benefits\ every\ academic\ year|washers\ allowance\ benefit\ each\ academic\ year|washers\ allowance\ benefits\ each\ academic\ year|claim\ washers\ allowance\ benefit|claim\ washers\ allowance\ benefits|redeem\ washers\ allowance\ benefit|redeem\ washers\ allowance\ benefits|unlock\ washers\ allowance\ benefit|unlock\ washers\ allowance\ benefits|access\ washers\ allowance\ benefit|access\ washers\ allowance\ benefits|explore\ washers\ allowance\ benefit|explore\ washers\ allowance\ benefits|discover\ washers\ allowance\ benefit|discover\ washers\ allowance\ benefits|washers\ allowance\ benefit\ \&\ bonuses|washers\ allowance\ benefits\ \&\ bonuses|washers\ allowance\ benefit\ \+\ bonuses|washers\ allowance\ benefits\ \+\ bonuses|washers\ allowance\ benefit\ \&\ offers|washers\ allowance\ benefits\ \&\ offers|washers\ allowance\ benefit\ \+\ offers|washers\ allowance\ benefits\ \+\ offers|washers\ allowance\ benefit\ \&\ deals|washers\ allowance\ benefits\ \&\ deals|washers\ allowance\ benefit\ \+\ deals|washers\ allowance\ benefits\ \+\ deals|《washers\ allowance\ benefit》|《washers\ allowance\ benefits》|「washers\ allowance\ benefit」|「washers\ allowance\ benefits」|【washers\ allowance\ benefit】|【washers\ allowance\ benefits】|washers\ allowance\ benefit%|washers\ allowance\ benefits%|amazing\ washers\ allowance\ benefit|amazing\ washers\ allowance\ benefits|amazing\ washers\ allowance\ benefit\ program|wonderful\ washers\ allowance\ benefit|wonderful\ washers\ allowance\ benefits|wonderful\ washers\ allowance\ benefit\ program|outstanding\ washers\ allowance\ benefit|outstanding\ washers\ allowance\ benefits|outstanding\ washers\ allowance\ benefit\ program|exceptional\ washers\ allowance\ benefit|exceptional\ washers\ allowance\ benefits|exceptional\ washers\ allowance\ benefit\ program|special\ washers\ allowance\ benefit|special\ washers\ allowance\ benefits|special\ washers\ allowance\ benefit\ program|unique\ washers\ allowance\ benefit|unique\ washers\ allowance\ benefits|unique\ washers\ allowance\ benefit\ program|\$200\ washers\ allowance\ benefit|\$200\ washers\ allowance\ benefits|\$500\ washers\ allowance\ benefit|\$500\ washers\ allowance\ benefits|washers\ allowance\ benefit\ up\ to\ \$500|washers\ allowance\ benefits\ up\ to\ \$500|washers\ allowance\ benefit\ on\ fridays|washers\ allowance\ benefits\ on\ fridays|washers\ allowance\ benefit\ on\ weekends|washers\ allowance\ benefits\ on\ weekends|washers\ allowance\ benefit\ every\ friday|washers\ allowance\ benefit\ each\ friday|washers\ allowance\ benefit\ for\ athletes|washers\ allowance\ benefits\ for\ athletes|washers\ allowance\ benefit\ for\ players|washers\ allowance\ benefits\ for\ players|washers\ allowance\ benefit\ for\ coaches|washers\ allowance\ benefits\ for\ coaches|washers\ allowance\ benefit\ for\ referees|washers\ allowance\ benefits\ for\ referees|washers\ allowance\ benefit\ for\ spectators|washers\ allowance\ benefits\ for\ spectators|washers\ allowance\ benefit\ for\ fans|washers\ allowance\ benefits\ for\ fans|washers\ allowance\ benefit\ for\ supporters|washers\ allowance\ benefits\ for\ supporters|washers\ allowance\ benefit\ field|washers\ allowance\ benefits\ field|washers\ allowance\ benefit\ court|washers\ allowance\ benefits\ court|washers\ allowance\ benefit\ pitch|washers\ allowance\ benefits\ pitch|washers\ allowance\ benefit\ rink|washers\ allowance\ benefits\ rink|washers\ allowance\ benefit\ pool|washers\ allowance\ benefits\ pool|washers\ allowance\ benefit\ track|washers\ allowance\ benefits\ track|washers\ allowance\ benefit\ trail|washers\ allowance\ benefits\ trail|washers\ allowance\ benefit\ beach|washers\ allowance\ benefits\ beach|washers\ allowance\ benefit\ \$5500|washers\ allowance\ benefits\ \$5500|washers\ allowance\ benefit\ worth\ \$5500|washers\ allowance\ benefits\ worth\ \$5500|washers\ allowance\ benefit\ up\ to\ \$5500|washers\ allowance\ benefits\ up\ to\ \$5500|washers\ allowance\ benefit\ \$1025|washers\ allowance\ benefits\ \$1025|washers\ allowance\ benefit\ \$1075|washers\ allowance\ benefits\ \$1075|washers\ allowance\ benefit\ each\ season|washers\ allowance\ benefits\ each\ season|washers\ allowance\ benefit\ per\ season|washers\ allowance\ benefits\ per\ season|washers\ allowance\ benefit\ every\ term|washers\ allowance\ benefits\ every\ term|washers\ allowance\ benefit\ each\ term|washers\ allowance\ benefits\ each\ term|washers\ allowance\ benefit\ per\ term|washers\ allowance\ benefits\ per\ term|join\ washers\ allowance\ benefit|join\ washers\ allowance\ benefits|try\ washers\ allowance\ benefit|try\ washers\ allowance\ benefits|book\ washers\ allowance\ benefit|book\ washers\ allowance\ benefits|reserve\ washers\ allowance\ benefit|reserve\ washers\ allowance\ benefits|schedule\ washers\ allowance\ benefit|schedule\ washers\ allowance\ benefits|attend\ washers\ allowance\ benefit|attend\ washers\ allowance\ benefits|washers\ allowance\ benefit\ \&\ prizes|washers\ allowance\ benefits\ \&\ prizes|washers\ allowance\ benefit\ \+\ prizes|washers\ allowance\ benefits\ \+\ prizes|washers\ allowance\ benefit\ \&\ gifts|washers\ allowance\ benefits\ \&\ gifts|washers\ allowance\ benefit\ \+\ gifts|washers\ allowance\ benefits\ \+\ gifts|washers\ allowance\ benefit\ \&\ treats|washers\ allowance\ benefits\ \&\ treats|washers\ allowance\ benefit\ \+\ treats|washers\ allowance\ benefits\ \+\ treats|〔washers\ allowance\ benefit〕|〔washers\ allowance\ benefits〕|『washers\ allowance\ benefit』|『washers\ allowance\ benefits』|washers\ allowance\ benefit_|washers\ allowance\ benefits_|washers\ allowance\ benefit>|washers\ allowance\ benefits>|our\ weekly\ washers\ allowance\ benefit|our\ weekly\ washers\ allowance\ benefits|our\ monthly\ washers\ allowance\ benefit|our\ monthly\ washers\ allowance\ benefits|washers\ allowance\ benefits\ of\ \$75|weekly\ washers\ allowance\ benefits\ package|washers\ allowance\ benefit\ for\ casual\ staff|washers\ allowance\ benefits\ for\ casual\ staff|washers\ allowance\ benefit\ for\ agency\ staff|washers\ allowance\ benefits\ for\ agency\ staff|washers\ allowance\ benefit\ for\ associates|washers\ allowance\ benefits\ for\ associates|washers\ allowance\ benefit\ for\ consultants|washers\ allowance\ benefits\ for\ consultants|washers\ allowance\ benefit\ for\ bar\ staff|washers\ allowance\ benefits\ for\ bar\ staff|washers\ allowance\ benefit\ for\ leadership|washers\ allowance\ benefits\ for\ leadership|washers\ allowance\ benefit\ for\ supervisors|washers\ allowance\ benefits\ for\ supervisors|washers\ allowance\ benefit\ of\ 200\ dollars|washers\ allowance\ benefits\ of\ 200\ dollars|washers\ allowance\ benefit\ for\ employees\ only|washers\ allowance\ benefits\ for\ employees\ only|washers\ allowance\ benefit\ up\ to\ \$50|washers\ allowance\ benefits\ up\ to\ \$50|washers\ allowance\ benefit\ \$50|washers\ allowance\ benefits\ \$50|washers\ allowance\ benefit\ \-\ free|washers\ allowance\ benefits\ \-\ free|washers\ allowance\ benefit\ starting\ now|washers\ allowance\ benefits\ starting\ now|unlimited\ washers\ allowance\ benefit|unlimited\ washers\ allowance\ benefits|unlimited\ washers\ allowance\ benefit\ program|full\ washers\ allowance\ benefit|full\ washers\ allowance\ benefits|full\ washers\ allowance\ benefit\ program|comprehensive\ washers\ allowance\ benefit|comprehensive\ washers\ allowance\ benefits|comprehensive\ washers\ allowance\ benefit\ program|onsite\ washers\ allowance\ benefit|onsite\ washers\ allowance\ benefits|onsite\ washers\ allowance\ benefit\ program|on\-site\ washers\ allowance\ benefit|on\-site\ washers\ allowance\ benefits|on\-site\ washers\ allowance\ benefit\ program|washers\ allowance\ benefit\ programme|washers\ allowance\ benefits\ programme|washers\ allowance\ benefit\ programmes|washers\ allowance\ benefit\ \(annual\)|washers\ allowance\ benefits\ \(annual\)|washers\ allowance\ benefit\ covered|washers\ allowance\ benefits\ covered|washers\ allowance\ benefit\ upon\ joining|washers\ allowance\ benefits\ upon\ joining|washers\ allowance\ benefit\ on\ joining|washers\ allowance\ benefit\ when\ you\ join|washers\ allowance\ benefit\ program:|washers\ allowance\ benefit\ program\?|washers\ allowance\ benefits\ program:|\*\*washers\ allowance\ benefit\ program\*\*|\*washers\ allowance\ benefit\ program\*|washers\ allowance\ benefit\ deals|washers\ allowance\ benefit\ offers|washers\ allowance\ benefits\ deals|washers\ allowance\ benefits\ offers|washers\ allowance\ benefit\ included\?|washers\ allowance\ benefits\ included\?|washers\ allowance\ benefit\ guaranteed|washers\ allowance\ benefits\ guaranteed|washers\ allowance\ benefit\ on\ us|washers\ allowance\ benefits\ on\ us|washers\ allowance\ benefit\ too|washers\ allowance\ benefits\ too|washers\ allowance\ benefit\ in\ pay|washers\ allowance\ benefits\ in\ pay|washers\ allowance\ benefit\ \(level\ 2\)|washers\ allowance\ benefits\ \(level\ 2\)|washers\ allowance\ benefit\ level\ 2|washers\ allowance\ benefits\ level\ 2|washers\ allowance\ benefit\ \(level\ 3\)|washers\ allowance\ benefit\ level\ 3|washers\ allowance\ benefit\ \(optional\)|washers\ allowance\ benefits\ \(optional\)|washers\ allowance\ benefit\ \(voluntary\)|washers\ allowance\ benefits\ \(voluntary\)|washers\ allowance\ benefit\ \(elective\)|washers\ allowance\ benefits\ \(elective\)|washers\ allowance\ benefit\ \(extra\)|washers\ allowance\ benefits\ \(extra\)|washers\ allowance\ benefit\ \(bonus\)|washers\ allowance\ benefits\ \(bonus\)|washers\ allowance\ benefit\ \(additional\)|washers\ allowance\ benefits\ \(additional\)|washers\ allowance\ benefit\ \(available\)|washers\ allowance\ benefits\ \(available\)|washers\ allowance\ benefit\ \(offered\)|washers\ allowance\ benefits\ \(offered\)|washers\ allowance\ benefit\ \(provided\)|washers\ allowance\ benefits\ \(provided\)|washers\ allowance\ benefit\ \(complimentary\)|washers\ allowance\ benefits\ \(complimentary\)|washers\ allowance\ benefit\ \(free\ of\ charge\)|washers\ allowance\ benefits\ \(free\ of\ charge\)|washers\ allowance\ benefit\ \(at\ no\ cost\)|washers\ allowance\ benefits\ \(at\ no\ cost\)|washers\ allowance\ benefit\ \(where\ applicable\)|washers\ allowance\ benefits\ \(where\ applicable\)|washers\ allowance\ benefit\ \(subject\ to\ availability\)|washers\ allowance\ benefits\ \(subject\ to\ availability\)|washers\ allowance\ benefit\ \(terms\ apply\)|washers\ allowance\ benefits\ \(terms\ apply\)|washers\ allowance\ benefit\ optional|washers\ allowance\ benefits\ optional|optional\ washers\ allowance\ benefit|optional\ washers\ allowance\ benefits|washers\ allowance\ optional\ benefit|washers\ allowance\ optional\ benefits|washers\ allowance\ benefit\ as\ an\ extra|washers\ allowance\ benefits\ as\ an\ extra|washers\ allowance\ benefit\ as\ a\ bonus|washers\ allowance\ benefits\ as\ a\ bonus|washers\ allowance\ benefit\ where\ applicable|washers\ allowance\ benefits\ where\ applicable|washers\ allowance\ benefit\ subject\ to\ availability|washers\ allowance\ benefits\ subject\ to\ availability|washers\ allowance\ benefit\ terms\ apply|washers\ allowance\ benefits\ terms\ apply|washers\ allowance\ benefit\ at\ no\ extra\ cost|washers\ allowance\ benefits\ at\ no\ extra\ cost|washers\ allowance\ benefit\ free\ of\ charge|washers\ allowance\ benefits\ free\ of\ charge|washers\ allowance\ benefit\ at\ no\ charge|washers\ allowance\ benefits\ at\ no\ charge|washers\ allowance\ benefit\ as\ part\ of\ compensation|washers\ allowance\ benefits\ as\ part\ of\ compensation|washers\ allowance\ benefit\ available\ now|washers\ allowance\ benefits\ available\ now|washers\ allowance\ benefit\ to\ employees|washers\ allowance\ benefits\ to\ employees|washers\ allowance\ benefit\ offering|washers\ allowance\ benefits\ offering|washers\ allowance\ benefit\ as\ well|washers\ allowance\ benefits\ as\ well|washers\ allowance\ benefit\ daily|washers\ allowance\ benefits\ daily|washers\ allowance\ benefit\ at\ work|washers\ allowance\ benefits\ at\ work|washers\ allowance\ benefit\ on\ site|washers\ allowance\ benefits\ on\ site|washers\ allowance\ benefit\ program\ at\ work|washers\ allowance\ benefit\ program\ on\ site|washers\ allowance\ benefit—included|washers\ allowance\ benefits—included|washers\ allowance\ benefit\ \&\ program|washers\ allowance\ benefits\ \&\ program|washers\ allowance\ benefit\ \(no\ cost\)|washers\ allowance\ benefits\ \(no\ cost\)|washers\ allowance\ benefit\ for\ the\ season|washers\ allowance\ benefits\ for\ the\ season|washers\ allowance\ benefit\ annual|washers\ allowance\ benefits\ annual|eligible\ for\ washers\ allowance\ benefit|eligible\ for\ washers\ allowance\ benefits|washers\ allowance\ benefit\ eligible|washers\ allowance\ benefits\ eligible|free\ washers\ allowance\ benefit\ \(optional\)|free\ washers\ allowance\ benefits\ \(optional\)|washers\ allowance\ benefit\ \(perk\)|washers\ allowance\ benefits\ \(perk\)|washers\ allowance\ benefit\ \(yearly\)|washers\ allowance\ benefits\ \(yearly\)|washers\ allowance\ benefit\ \(seasonal\)|washers\ allowance\ benefits\ \(seasonal\)|washers\ allowance\ benefit\ \(unlimited\)|washers\ allowance\ benefits\ \(unlimited\)|washers\ allowance\ benefit\ \(for\ all\)|washers\ allowance\ benefits\ \(for\ all\)|washers\ allowance\ benefit\ \(season\)|washers\ allowance\ benefits\ \(season\)|washers\ allowance\ benefit\ for\ cousin|washers\ allowance\ benefits\ for\ cousin|washers\ allowance\ benefit\ for\ son|washers\ allowance\ benefits\ for\ son|washers\ allowance\ benefit\ for\ daughter|washers\ allowance\ benefits\ for\ daughter|washers\ allowance\ benefit\ for\ brother|washers\ allowance\ benefits\ for\ brother|washers\ allowance\ benefit\ for\ sister|washers\ allowance\ benefits\ for\ sister|washers\ allowance\ benefit\ for\ husband|washers\ allowance\ benefits\ for\ husband|washers\ allowance\ benefit\ for\ wife|washers\ allowance\ benefits\ for\ wife|washers\ allowance\ benefit\ for\ niece|washers\ allowance\ benefits\ for\ niece|washers\ allowance\ benefit\ for\ nephew|washers\ allowance\ benefits\ for\ nephew|washers\ allowance\ benefit\ for\ uncle|washers\ allowance\ benefits\ for\ uncle|washers\ allowance\ benefit\ for\ aunt|washers\ allowance\ benefits\ for\ aunt|washers\ allowance\ benefit\ for\ grandchild|washers\ allowance\ benefits\ for\ grandchild|washers\ allowance\ benefit\ for\ sibling|washers\ allowance\ benefits\ for\ sibling|washers\ allowance\ benefit\ for\ parent|washers\ allowance\ benefits\ for\ parent|washers\ allowance\ benefit\ for\ mother|washers\ allowance\ benefits\ for\ mother|washers\ allowance\ benefit\ for\ father|washers\ allowance\ benefits\ for\ father|washers\ allowance\ benefit\ for\ child|washers\ allowance\ benefits\ for\ child|washers\ allowance\ benefit\ for\ spouse|washers\ allowance\ benefits\ for\ spouse|washers\ allowance\ benefit\ for\ partner|washers\ allowance\ benefits\ for\ partner|washers\ allowance\ benefit\ for\ dependent|washers\ allowance\ benefits\ for\ dependent|washers\ allowance\ benefit\ for\ retiree|washers\ allowance\ benefits\ for\ retiree|washers\ allowance\ benefit\ for\ veteran|washers\ allowance\ benefits\ for\ veteran|washers\ allowance\ benefit\ for\ senior|washers\ allowance\ benefits\ for\ senior|washers\ allowance\ benefit\ for\ grandparent|washers\ allowance\ benefits\ for\ grandparent|washers\ allowance\ benefit\ for\ toddler|washers\ allowance\ benefits\ for\ toddler|washers\ allowance\ benefit\ for\ infant|washers\ allowance\ benefits\ for\ infant|washers\ allowance\ benefit\ for\ baby|washers\ allowance\ benefits\ for\ baby|washers\ allowance\ benefit\ for\ teen|washers\ allowance\ benefits\ for\ teen|washers\ allowance\ benefit\ for\ teenager|washers\ allowance\ benefits\ for\ teenager|washers\ allowance\ benefit\ for\ adult|washers\ allowance\ benefits\ for\ adult|washers\ allowance\ benefit\ for\ woman|washers\ allowance\ benefits\ for\ woman|washers\ allowance\ benefit\ for\ man|washers\ allowance\ benefits\ for\ man|washers\ allowance\ benefit\ for\ girl|washers\ allowance\ benefits\ for\ girl|washers\ allowance\ benefit\ for\ boy|washers\ allowance\ benefits\ for\ boy|washers\ allowance\ benefit\ for\ your\ family|washers\ allowance\ benefits\ for\ your\ family|washers\ allowance\ benefit\ for\ family|washers\ allowance\ benefits\ for\ family|washers\ allowance\ benefit\ for\ your\ friends|washers\ allowance\ benefits\ for\ your\ friends|washers\ allowance\ benefit\ program\ included|washers\ allowance\ benefits\ program\ included|washers\ allowance\ benefit\ package\ included|washers\ allowance\ benefits\ package\ included|washers\ allowance\ benefit\ plan\ included|washers\ allowance\ benefits\ plan\ included|washers\ allowance\ benefit\ for\ coworkers|washers\ allowance\ benefits\ for\ coworkers|washers\ allowance\ benefit\ for\ co\-workers|washers\ allowance\ benefits\ for\ co\-workers|washers\ allowance\ benefit\ for\ coworker|washers\ allowance\ benefits\ for\ coworker|washers\ allowance\ benefit\ tomorrow|washers\ allowance\ benefits\ tomorrow|washers\ allowance\ benefit\ forever|washers\ allowance\ benefits\ forever|washers\ allowance\ benefit\ plus|washers\ allowance\ benefits\ plus|washers\ allowance\ benefit\ tonight|washers\ allowance\ benefits\ tonight|washers\ allowance\ benefit\ always|washers\ allowance\ benefits\ always|washers\ allowance\ benefit\ gym|washers\ allowance\ benefits\ gym|washers\ allowance\ benefit\ \(gym\)|washers\ allowance\ benefits\ \(gym\)|washers\ allowance\ benefit\ for\ friend|washers\ allowance\ benefits\ for\ friend|washers\ allowance\ benefit\ for\ friends|washers\ allowance\ benefits\ for\ friends|washers\ allowance\ benefit\ for\ grandma|washers\ allowance\ benefits\ for\ grandma|washers\ allowance\ benefit\ for\ grandpa|washers\ allowance\ benefits\ for\ grandpa|washers\ allowance\ benefit\ for\ roommate|washers\ allowance\ benefits\ for\ roommate|washers\ allowance\ benefit\ for\ boyfriend|washers\ allowance\ benefits\ for\ boyfriend|washers\ allowance\ benefit\ for\ girlfriend|washers\ allowance\ benefits\ for\ girlfriend|washers\ allowance\ benefit\ of\ \$650|washers\ allowance\ benefits\ of\ \$650|washers\ allowance\ benefit\ worth\ \$650|washers\ allowance\ benefits\ worth\ \$650|washers\ allowance\ benefit\ up\ to\ \$650|washers\ allowance\ benefits\ up\ to\ \$650|washers\ allowance\ benefit\ \$650|washers\ allowance\ benefits\ \$650|washers\ allowance\ benefit\ of\ \$750|washers\ allowance\ benefits\ of\ \$750|washers\ allowance\ benefit\ worth\ \$750|washers\ allowance\ benefits\ worth\ \$750|washers\ allowance\ benefit\ up\ to\ \$750|washers\ allowance\ benefits\ up\ to\ \$750|washers\ allowance\ benefit\ \$750|washers\ allowance\ benefits\ \$750|washers\ allowance\ benefit\ of\ \$850|washers\ allowance\ benefits\ of\ \$850|washers\ allowance\ benefit\ worth\ \$850|washers\ allowance\ benefits\ worth\ \$850|washers\ allowance\ benefit\ up\ to\ \$850|washers\ allowance\ benefits\ up\ to\ \$850|washers\ allowance\ benefit\ \$850|washers\ allowance\ benefits\ \$850|washers\ allowance\ benefit\ \(pool\)|washers\ allowance\ benefits\ \(pool\)|washers\ allowance\ benefit\ \(court\)|washers\ allowance\ benefits\ \(court\)|washers\ allowance\ benefit\ \(field\)|washers\ allowance\ benefits\ \(field\)|washers\ allowance\ benefit\ \(track\)|washers\ allowance\ benefits\ \(track\)|washers\ allowance\ benefit\ \(rink\)|washers\ allowance\ benefits\ \(rink\)|washers\ allowance\ benefit\ \(studio\)|washers\ allowance\ benefits\ \(studio\)|washers\ allowance\ benefit"|washers\ allowance\ benefits"|washers\ allowance\ benefit'|washers\ allowance\ benefits'|washers\ allowance\ benefit\]|washers\ allowance\ benefits\]|washers\ allowance\ benefit\}|washers\ allowance\ benefits\}|washers\ allowance\ benefit”|washers\ allowance\ benefits”|washers\ allowance\ benefit’|washers\ allowance\ benefits’|washers\ allowance\ benefit»|washers\ allowance\ benefits»|employer\ washers\ allowance\ benefit|employer\ washers\ allowance\ benefits|washers\ allowance\ benefit\ paid|washers\ allowance\ benefits\ paid|washers\ allowance\ benefit\ quarterly|washers\ allowance\ benefits\ quarterly|washers\ allowance\ benefit\ 2x\ a\ month|washers\ allowance\ benefits\ 2x\ a\ month|washers\ allowance\ benefit\ 2x\ per\ month|washers\ allowance\ benefits\ 2x\ per\ month|washers\ allowance\ benefit\ 2x\ monthly|washers\ allowance\ benefits\ 2x\ monthly|\-\ washers\ allowance\ benefit|\-\ washers\ allowance\ benefits|•\ washers\ allowance\ benefit|•\ washers\ allowance\ benefits|·\ washers\ allowance\ benefit|·\ washers\ allowance\ benefits|washers\ allowance\ benefit\ —|washers\ allowance\ benefits\ —|washers\ allowance\ benefit\ •|washers\ allowance\ benefits\ •|washers\ allowance\ benefit\ \(sauna\)|washers\ allowance\ benefits\ \(sauna\)|washers\ allowance\ benefit\ \(spa\)|washers\ allowance\ benefits\ \(spa\)|washers\ allowance\ benefit\ sauna|washers\ allowance\ benefits\ sauna|washers\ allowance\ benefit\ spa|washers\ allowance\ benefits\ spa|washers\ allowance\ benefit\ for\ pets|washers\ allowance\ benefits\ for\ pets|washers\ allowance\ benefit\ for\ pet|washers\ allowance\ benefits\ for\ pet|washers\ allowance\ benefit\ plus\ perks|washers\ allowance\ benefits\ plus\ perks|washers\ allowance\ benefit\ plus\ benefits|washers\ allowance\ benefits\ plus\ benefits|washers\ allowance\ benefit\ plus\ extras|washers\ allowance\ benefits\ plus\ extras|washers\ allowance\ benefit\ plus\ rewards|washers\ allowance\ benefits\ plus\ rewards|washers\ allowance\ benefit\ plus\ bonuses|washers\ allowance\ benefits\ plus\ bonuses|washers\ allowance\ benefit\ of\ \$450|washers\ allowance\ benefits\ of\ \$450|washers\ allowance\ benefit\ worth\ \$450|washers\ allowance\ benefits\ worth\ \$450|washers\ allowance\ benefit\ up\ to\ \$450|washers\ allowance\ benefits\ up\ to\ \$450|washers\ allowance\ benefit\ \$450|washers\ allowance\ benefits\ \$450|washers\ allowance\ benefit\ of\ \$550|washers\ allowance\ benefits\ of\ \$550|washers\ allowance\ benefit\ worth\ \$550|washers\ allowance\ benefits\ worth\ \$550|washers\ allowance\ benefit\ up\ to\ \$550|washers\ allowance\ benefits\ up\ to\ \$550|washers\ allowance\ benefit\ \$550|washers\ allowance\ benefits\ \$550|washers\ allowance\ benefit\ of\ \$350|washers\ allowance\ benefits\ of\ \$350|washers\ allowance\ benefit\ worth\ \$350|washers\ allowance\ benefits\ worth\ \$350|washers\ allowance\ benefit\ up\ to\ \$350|washers\ allowance\ benefits\ up\ to\ \$350|washers\ allowance\ benefit\ \$350|washers\ allowance\ benefits\ \$350|\$350\ washers\ allowance\ benefit|\$350\ washers\ allowance\ benefits|up\ to\ \$350\ washers\ allowance\ benefit|up\ to\ \$350\ washers\ allowance\ benefits|washers\ allowance\ benefit\ of\ \$1050|washers\ allowance\ benefits\ of\ \$1050|washers\ allowance\ benefit\ worth\ \$1050|washers\ allowance\ benefits\ worth\ \$1050|washers\ allowance\ benefit\ up\ to\ \$1050|washers\ allowance\ benefits\ up\ to\ \$1050|washers\ allowance\ benefit\ \$1050|washers\ allowance\ benefits\ \$1050|\$1050\ washers\ allowance\ benefit|\$1050\ washers\ allowance\ benefits|up\ to\ \$1050\ washers\ allowance\ benefit|up\ to\ \$1050\ washers\ allowance\ benefits|washers\ allowance\ benefit\ for\ dogs|washers\ allowance\ benefits\ for\ dogs|washers\ allowance\ benefit\ for\ cats|washers\ allowance\ benefits\ for\ cats|washers\ allowance\ benefit\ for\ pet\ owners|washers\ allowance\ benefits\ for\ pet\ owners|washers\ allowance\ benefit\ \(dogs\)|washers\ allowance\ benefits\ \(dogs\)|washers\ allowance\ benefit\ \(cats\)|washers\ allowance\ benefits\ \(cats\)|washers\ allowance\ benefit\ 3x\ a\ month|washers\ allowance\ benefits\ 3x\ a\ month|washers\ allowance\ benefit\ 3x\ per\ month|washers\ allowance\ benefits\ 3x\ per\ month|washers\ allowance\ benefit\ 3x\ monthly|washers\ allowance\ benefits\ 3x\ monthly|washers\ allowance\ benefit\ twice\ per\ month|washers\ allowance\ benefits\ twice\ per\ month|washers\ allowance\ benefit\ once\ per\ month|washers\ allowance\ benefits\ once\ per\ month|washers\ allowance\ benefit\ for\ teams|washers\ allowance\ benefits\ for\ teams|washers\ allowance\ benefit\ for\ the\ teams|washers\ allowance\ benefits\ for\ the\ teams|washers\ allowance\ benefit\ payment|washers\ allowance\ benefits\ payment|washers\ allowance\ benefit\ payments|washers\ allowance\ benefits\ payments|washers\ allowance\ benefit\ contribution|washers\ allowance\ benefits\ contribution|washers\ allowance\ benefit\ contributions|washers\ allowance\ benefits\ contributions|washers\ allowance\ benefit\ program\ \$400|washers\ allowance\ benefits\ program\ \$400|washers\ allowance\ benefit\ package\ \$400|washers\ allowance\ benefits\ package\ \$400|washers\ allowance\ benefit\ plan\ \$400|washers\ allowance\ benefits\ plan\ \$400|washers\ allowance\ benefit\ program\ worth\ \$400|washers\ allowance\ benefits\ program\ worth\ \$400|washers\ allowance\ benefit\ package\ worth\ \$400|washers\ allowance\ benefits\ package\ worth\ \$400|free\ washers\ allowance\ benefit\ \$400|free\ washers\ allowance\ benefits\ \$400|washers\ allowance\ benefit\ for\ staff\?|washers\ allowance\ benefits\ for\ staff\?|washers\ allowance\ benefit\ for\ employees\?|washers\ allowance\ benefits\ for\ employees\?|washers\ allowance\ benefit\ for\ staff:|washers\ allowance\ benefits\ for\ staff:|washers\ allowance\ benefit\ for\ employees:|washers\ allowance\ benefits\ for\ employees:|washers\ allowance\ benefit\ for\ team\?|washers\ allowance\ benefits\ for\ team\?|washers\ allowance\ benefit\ for\ teams\?|washers\ allowance\ benefits\ for\ teams\?|washers\ allowance\ benefits\ for\ directors|washers\ allowance\ benefits\ on\ joining|the\ washers\ allowance\ benefits\ for\ employees|washers\ allowance\ benefits\ package\ provided|washers\ allowance\ benefits\ for\ gig\ workers|washers\ allowance\ benefits\ worth\ \$200|washers\ allowance\ benefits\ program\ on\ site|washers\ allowance\ benefit\ \$250|washers\ allowance\ benefit\ for\ ferrets|washers\ allowance\ benefits\ for\ ferrets|washers\ allowance\ benefit\ administration|washers\ allowance\ benefits\ administration|washers\ allowance\ benefit\ provided\ monthly|washers\ allowance\ benefits\ provided\ monthly|washers\ allowance\ benefits\ for\ nurses|washers\ allowance\ benefits\ for\ drivers|washers\ allowance\ benefit\ for\ all\ nurses|washers\ allowance\ benefits\ for\ all\ nurses|washers\ allowance\ benefit\ of\ \$12345|washers\ allowance\ benefits\ of\ \$12345|washers\ allowance\ benefit\ worth\ \$12345|washers\ allowance\ benefits\ worth\ \$12345|washers\ allowance\ benefit\ up\ to\ \$12345|washers\ allowance\ benefits\ up\ to\ \$12345|washers\ allowance\ benefit\ \$12345|washers\ allowance\ benefits\ \$12345|\$12345\ washers\ allowance\ benefit|\$12345\ washers\ allowance\ benefits|up\ to\ \$12345\ washers\ allowance\ benefit|up\ to\ \$12345\ washers\ allowance\ benefits|a\ washers\-allowance\-benefits|a\ washers\-allowance\-benefit\ program|a\ washers\-allowance\-benefits\ program|a\ washers\-allowance\-benefit\ plan|a\ washers\-allowance\-benefits\ plan|a\ washers\-allowance\-benefit\ package|a\ washers\-allowance\-benefits\ package|the\ washers\-allowance\-benefit\ program|the\ washers\-allowance\-benefits\ program|the\ washers\-allowance\-benefit\ plan|the\ washers\-allowance\-benefits\ plan|the\ washers\-allowance\-benefit\ package|the\ washers\-allowance\-benefits\ package|complimentary\ washers\ allowance\ benefit\ for\ volunteers|complimentary\ washers\ allowance\ benefits\ for\ volunteers|complimentary\ washers\ allowance\ benefit\ for\ dependents|complimentary\ washers\ allowance\ benefits\ for\ dependents|complimentary\ washers\ allowance\ benefit\ for\ staff|complimentary\ washers\ allowance\ benefits\ for\ staff|complimentary\ washers\ allowance\ benefit\ for\ employees|complimentary\ washers\ allowance\ benefits\ for\ employees|complimentary\ washers\-allowance\-benefit|complimentary\ washers\-allowance\-benefits|yearly\ washers\ allowance\ benefit\ for\ volunteers|yearly\ washers\ allowance\ benefits\ for\ volunteers|yearly\ washers\ allowance\ benefit\ for\ dependents|yearly\ washers\ allowance\ benefits\ for\ dependents|yearly\ washers\ allowance\ benefit\ for\ staff|yearly\ washers\ allowance\ benefits\ for\ staff|yearly\ washers\ allowance\ benefit\ for\ employees|yearly\ washers\ allowance\ benefits\ for\ employees|yearly\ washers\-allowance\-benefit|yearly\ washers\-allowance\-benefits|washers\ allowance\ benefit\ for\ all\ volunteers|washers\ allowance\ benefits\ for\ all\ volunteers|washers\ allowance\ benefit\ for\ all\ dependents|washers\ allowance\ benefits\ for\ all\ dependents|washers\ allowance\ benefit\ program\ for\ volunteers|washers\ allowance\ benefits\ program\ for\ volunteers|washers\ allowance\ benefit\ program\ for\ dependents|washers\ allowance\ benefits\ program\ for\ dependents|washers\ allowance\ benefit\ plan\ for\ volunteers|washers\ allowance\ benefits\ plan\ for\ volunteers|washers\ allowance\ benefit\ plan\ for\ dependents|washers\ allowance\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
