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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:courante\ pass\ benefit|courante\ pass\ benefit\ program|courante\ pass\ provided\ benefit|courante\ pass\ allowance\ benefit|courante\ pass\ stipend\ benefit|courante\ pass\ coverage\ benefit|courante\ pass\ perk\ benefit\ program|courante\ pass\ access\ benefit\ program|courante\ pass\ benefit\ provided|employee\ courante\ pass\ benefit|courante\ pass\ benefit\ program\ provided|courante\ pass\ benefits|courante\ pass\ benefit\ included|courante\ pass\ benefit\ package|includes\ courante\ pass\ benefit|free\ courante\ pass\ benefit|courante\ pass\ benefit\-program|courante\-pass\ benefit\-program|courante\ pass\ benefit\ plan|courante\ pass\ benefit\ offered|courante\ pass\ benefits\ program|courante\ pass\-benefit|courante\-pass\ benefit|courante\-pass\-benefit|courante\ pass\-benefit\ program|courante\ pass\ benefits\ package|employee\ courante\ pass\ benefits|courante\ pass\ benefits\ included|courante\-pass\ benefits|courante\ pass\ benefits\ plan|courante\ pass\ benefits\ offered|includes\ courante\ pass\ benefits|free\ courante\ pass\ benefits|a\ courante\ pass\ benefit|the\ courante\ pass\ benefit|\(courante\ pass\ benefit\)|courante\ pass\ benefit\?|courante\ pass\ benefit:|courante\ pass\ benefits\ program\ provided|courante–pass\ benefit|a\ courante\ pass\ benefits|the\ courante\ pass\ benefits|free\ courante\ pass\ benefits\ program|includes\ courante\ pass\ benefit\ program|free\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ available|courante\ pass\ benefits\ available|employee\ courante\ pass\ benefits\ program|our\ courante\ pass\ benefit|with\ courante\ pass\ benefit|courante\ pass–benefit|courante\ pass\ benefit\ for\ employees|courante\ pass\ benefits\ for\ employees|courante\ pass\ benefit\ for\ all\ employees|courante\ pass\ benefits\ for\ all\ employees|courante\ pass\ benefit\ for\ staff|courante\ pass\ benefits\ for\ staff|courante\ pass\ benefit\ for\ all\ staff|courante\ pass\ benefits\ for\ all\ staff|courante—pass\ benefit|courante\ pass—benefit|courante—pass\ benefits|courante\ pass—benefits|courante–pass\ benefits|courante\ pass–benefits|courante\ pass\-benefits|courante\-pass\-benefits|courante\ pass\-benefits\ program|courante\-pass\ benefits\ program|courante\-pass\ benefit\ program|courante\-pass\ benefit\ plan|courante\-pass\ benefits\ plan|courante\ pass\ benefit\ programs|courante\ pass\ benefits\ programs|courante\ pass\ benefits\-program|courante–pass\ benefit\ program|courante—pass\ benefit\ program|a\ courante\ pass\ benefit\ program|the\ courante\ pass\ benefit\ program|a\ courante\ pass\ benefits\ program|courante–pass–benefit|courante–pass–benefits|courante—pass—benefit|courante\ pass\ benefit\ for\ team|courante\ pass\ benefits\ for\ team|courante\ pass\ benefit\ for\ the\ team|courante\ pass\ benefits\ for\ the\ team|including\ courante\ pass\ benefit|including\ courante\ pass\ benefits|includes\ a\ courante\ pass\ benefit|includes\ the\ courante\ pass\ benefit|including\ a\ courante\ pass\ benefit|including\ the\ courante\ pass\ benefit|your\ courante\ pass\ benefit|courante\ pass\ benefit\ packages|courante\ pass\ benefit\ plans|courante\ pass\ benefits\ packages|courante\ pass\ benefits\ plans|courante\ pass\ benefit\ for\ everyone|courante\ pass\ benefits\ for\ everyone|courante\ pass\ benefit\ for\ members|courante\ pass\ benefit\ for\ workers|courante—pass—benefits|courante\ pass\ benefit\ for\ team\ members|courante\ pass\ benefits\ for\ team\ members|courante\ pass\ benefit\ for\ colleagues|courante\ pass\ benefits\ for\ colleagues|courante\ pass\ benefit\ for\ teammates|courante\ pass\ benefits\ for\ teammates|courante\ pass\ benefits\ for\ workers|courante\ pass\ benefit\ for\ all\ workers|courante\ pass\ benefit\ for\ personnel|courante\ pass\ benefits\ for\ personnel|courante\ pass\ benefits\ for\ all\ workers|courante\ pass\ benefit\ for\ all\ colleagues|courante\ pass\ benefit\ for\ all\ teammates|courante\ pass\ benefits\ for\ all\ teammates|courante\ pass\ benefit\ for\ all\ personnel|courante\ pass\ benefits\ for\ all\ personnel|courante\ pass\ benefits\ for\ all\ members|courante\ pass\ benefit\ for\ all\ members|courante\ pass\ benefit\ program\ for\ employees|courante\ pass\ benefits\ program\ for\ employees|courante\ pass\ benefit\ plan\ for\ staff|courante\ pass\ benefits\ plan\ for\ staff|courante\ pass\ benefit\ program\ for\ staff|courante\ pass\ benefit\ plan\ for\ employees|courante\ pass\ benefits\ program\ for\ staff|courante\ pass\ benefits\ plan\ for\ employees|courante\ pass\ benefit\ for\ our\ staff|courante\ pass\ benefits\ for\ our\ staff|courante\ pass\ benefit\ for\ our\ team|courante\ pass\ benefits\ for\ our\ team|courante\ pass\ benefit\ for\ our\ employees|employee\ courante\ pass\ benefit\ program|employee\ courante\ pass\ benefit\ plan|employees\ courante\ pass\ benefit\ program|staff\ courante\ pass\ benefit\ program|monthly\ courante\ pass\ benefit|monthly\ courante\ pass\ benefits|monthly\ courante\ pass\ benefit\ program|monthly\ courante\ pass\ benefits\ program|monthly\ courante\ pass\ benefit\ plan|monthly\ courante\ pass\ benefits\ plan|free\ courante\ pass\ benefit\ plan|free\ courante\ pass\ benefits\ plan|courante\ pass\ benefit\ plan\ provided|courante\ pass\ benefits\ plan\ provided|courante\ pass\ benefit\ package\ provided|our\ courante\ pass\ benefits|courante\-pass\ benefit\ for\ staff|courante\-pass\ benefits\ for\ staff|courante\-pass\ benefit\ for\ employees|courante\-pass\ benefit\ for\ team|courante\-pass\ benefit\ for\ all\ employees|courante\-pass\ benefit\ for\ all\ staff|courante\ pass\ benefit\ for\ contractors|courante\ pass\ benefits\ for\ contractors|courante\ pass\ benefit\ scheme|courante\ pass\ benefits\ scheme|a\ courante\-pass\-benefit|a\ courante\-pass\ benefit|a\ courante\ pass\-benefit|the\ courante\-pass\-benefit|the\ courante\-pass\ benefits|the\ courante\ pass\-benefits|the\ courante\-pass\-benefits|courante\-pass\ benefits\ programs|courante\-pass\-benefits\ programs|courante\ pass\-benefits\ programs|annual\ courante\ pass\ benefit|annual\ courante\ pass\ benefits|annual\ courante\ pass\ benefit\ program|annual\ courante\ pass\ benefit\ plan|courante\ pass\ benefit\ for\ interns|courante\ pass\ benefits\ for\ interns|courante\ pass\ benefit\ program\ for\ interns|generous\ courante\ pass\ benefit|generous\ courante\ pass\ benefits|courante\ pass\ benefit\ for\ you|courante\ pass\ benefits\ for\ you|with\ a\ courante\ pass\ benefit|with\ a\ courante\ pass\ benefits|courante\ pass\ benefit\ program\ for\ team|courante\ pass\ benefits\ program\ for\ team|courante\ pass\ benefit\ plan\ for\ team|courante\ pass\ benefits\ plan\ for\ team|courante\ pass\ benefit\ program\ for\ the\ team|courante\ pass\ benefit\ plan\ for\ the\ team|courante\ pass\ benefit\ program\ for\ our\ team|courante\ pass\ benefit\ plan\ for\ our\ team|courante\ pass\ benefit\ package\ for\ team|courante\ pass\ benefits\ package\ for\ team|courante\ pass\ benefit\ programs\ for\ team|courante\ pass\ benefit\ plans\ for\ team|courante\ pass\ benefit\ for\ new\ hires|courante\ pass\ benefits\ for\ new\ hires|courante\ pass\ benefit\ program\ for\ new\ hires|quarterly\ courante\ pass\ benefit|quarterly\ courante\ pass\ benefits|quarterly\ courante\ pass\ benefit\ program|quarterly\ courante\ pass\ benefit\ plan|courante\ passs\ benefit|courante\ passs\ benefits|courante\ pass\ benefit\ monthly|courante\ pass\ benefits\ monthly|wellness\ courante\ pass\ benefit|courante\ pass\ benefit\.\.\.|courante\ pass\ benefit\ program\ for\ all\ employees|courante\ pass\ benefit\ plan\ for\ all\ staff|courante\ pass\ benefit\ package\ for\ employees|courante\ pass\ benefit\ program\ for\ contractors|courante\ pass\ benefit\ scheme\ for\ employees|courante\ pass\ benefit\ for\ all\ team\ members|courante\ pass\ benefit\ available\ for\ employees|courante\ pass\ benefit\ included\ for\ staff|courante\ pass\ benefit\ stipend|courante\ pass\ benefit\ of\ \$100|courante\ pass\ benefits\ program\ for\ all\ employees|courante\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ courante\ pass\ benefit|free\ monthly\ courante\ pass\ benefits|monthly\ free\ courante\ pass\ benefit|free\ weekly\ courante\ pass\ benefit|free\ annual\ courante\ pass\ benefit|free\ quarterly\ courante\ pass\ benefit|weekly\ courante\ pass\ benefit|weekly\ courante\ pass\ benefits|daily\ courante\ pass\ benefit|daily\ courante\ pass\ benefits|generous\ courante\ pass\ benefit\ program|generous\ courante\ pass\ benefits\ program|generous\ courante\ pass\ benefit\ plan|generous\ courante\ pass\ benefit\ package|monthly\ courante\ pass\ benefit\ package|monthly\ courante\ pass\ benefits\ package|annual\ courante\ pass\ benefit\ package|quarterly\ courante\ pass\ benefit\ package|weekly\ courante\ pass\ benefit\ package|monthly\ courante\ pass\ stipend\ benefit|courante\ pass\ benefit\ entitlement|courante\ pass\ benefits\ entitlement|courante\ pass\ benefit\ offer|courante\ pass\ benefits\ offer|courante\ pass\ benefit\ perk|courante\ pass\ benefits\ perk|courante\ pass\ benefit\ available\ for\ staff|courante\ pass\ benefit\ \(included\)|courante\ pass\ benefits\ \(included\)|free\ courante\ pass\ benefit\ for\ staff|free\ courante\ pass\ benefits\ for\ staff|free\ courante\ pass\ benefit\ for\ employees|free\ courante\ pass\ benefits\ for\ employees|free\ courante\ pass\ benefit\ for\ team|free\ courante\ pass\ benefit\ for\ all\ staff|free\ courante\ pass\ benefit\ for\ our\ staff|free\ courante\ pass\ benefit\ for\ our\ team|our\ courante\ pass\ benefit\ program|our\ courante\ pass\ benefits\ program|our\ courante\ pass\ benefit\ plan|our\ courante\ pass\ benefits\ plan|our\ courante\ pass\ benefit\ package|our\ courante\ pass\ benefits\ package|your\ courante\ pass\ benefit\ program|your\ courante\ pass\ benefit\ plan|courante\ pass\ benefit\ for\ remote\ staff|courante\ pass\ benefits\ for\ remote\ staff|courante\ pass\ benefit\ for\ remote\ employees|courante\ pass\ benefits\ for\ remote\ employees|courante\ pass\ benefit\ for\ remote\ team|courante\ pass\ benefit\ for\ remote\ workers|courante\ pass\ benefit\ for\ remote\ team\ members|remote\ courante\ pass\ benefit|remote\ courante\ pass\ benefits|remote\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ for\ hybrid\ staff|courante\ pass\ benefit\ for\ hybrid\ employees|hybrid\ courante\ pass\ benefit|courante\ pass\ benefit\ for\ on\-site\ staff|staff\ courante\ pass\ benefit|staff\ courante\ pass\ benefits|courante\ pass\ benefit\ schemes|courante\ pass\ benefits\ schemes|courante\ pass\ benefit\ of\ \$50|courante\ pass\ benefits\ of\ \$50|courante\ pass\ benefit\ of\ \$25|courante\ pass\ benefit\ of\ \$200|monthly\ free\ courante\ pass\ benefits|free\ monthly\ courante\ pass\ benefit\ program|with\ courante\ pass\ benefits|with\ the\ courante\ pass\ benefit|with\ the\ courante\ pass\ benefits|our\ courante\ pass\ benefit\ for\ staff|our\ courante\ pass\ benefits\ for\ staff|our\ courante\ pass\ benefit\ for\ employees|our\ courante\ pass\ benefit\ for\ team|your\ courante\ pass\ benefit\ for\ staff|courante\ pass\ benefits\ provided|courante\ pass\ benefit\ provided\ for\ staff|weekly\ courante\ pass\ benefit\ program|weekly\ courante\ pass\ benefits\ program|weekly\ courante\ pass\ benefit\ plan|daily\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ for\ part\-timers|courante\ pass\ benefits\ for\ part\-timers|courante\ pass\ benefit\ for\ part\-time\ staff|courante\ pass\ benefit\ for\ full\-time\ staff|complimentary\ courante\ pass\ benefit|complimentary\ courante\ pass\ benefits|courante\ pass\ benefit\ for\ vendors|courante\ pass\ benefits\ for\ vendors|courante\ pass\ benefit\ onsite|courante\ pass\ benefits\ onsite|courante\ pass\ benefit\ on\-site|courante\ pass\ benefit\ for\ seasonal\ staff|courante\ pass\ benefits\ for\ seasonal\ staff|courante\ pass\ benefit\ for\ temporary\ staff|courante\ pass\ benefits\ for\ temporary\ staff|courante\ pass\ benefit\ for\ contract\ staff|courante\ pass\ benefits\ for\ contract\ staff|courante\ pass\ benefits\ for\ on\-site\ staff|courante\ pass\ benefits\ for\ on\-site\ employees|courante\ pass\ benefits\ for\ hybrid\ staff|courante\ pass\ benefits\ for\ hybrid\ employees|courante\ pass\ benefit\ for\ hybrid\ team|courante\ pass\ benefits\ for\ hybrid\ team|courante\ pass\ benefits\ for\ remote\ workers|courante\ pass\ benefit\ for\ on\-site\ team|courante\ pass\ benefits\ for\ on\-site\ team|courante\ pass\ benefit\ for\ on\-site\ workers|courante\ pass\ benefits\ for\ on\-site\ workers|courante\ pass\ benefit\ included\ for\ everyone|courante\ pass\ benefits\ included\ for\ everyone|courante\ pass\ benefit\ \(free\)|courante\ pass\ benefits\ \(free\)|courante\ pass\ benefit\ for\ seasonal\ employees|courante\ pass\ benefit\ for\ temporary\ employees|seasonal\ courante\ pass\ benefit|temporary\ courante\ pass\ benefit|courante\ pass\ benefit\ for\ seasonal\ workers|courante\ pass\ benefits\ for\ seasonal\ workers|courante\ pass\ benefit\ for\ contract\ workers|courante\ pass\ benefits\ for\ contract\ workers|courante\ pass\ benefit\ for\ hybrid\ workers|courante\ pass\ benefits\ for\ hybrid\ workers|courante\ pass\ benefit\ options|courante\ pass\ benefits\ options|courante\ pass\ benefit\ option|courante\ pass\ benefit\ for\ volunteers|courante\ pass\ benefits\ for\ volunteers|courante\ pass\ benefits\?|courante\ pass\ benefits:|courante\ pass\ benefits\.|courante\ pass\ benefits!|courante\ pass\ benefits\)|courante\ pass\ benefit\ included\ for\ all|employees\ courante\ pass\ benefit|employees\ courante\ pass\ benefits|a\ courante\ pass\ benefit\ for\ employees|a\ courante\ pass\ benefit\ for\ staff|the\ courante\ pass\ benefit\ for\ employees|the\ courante\ pass\ benefit\ for\ staff|courante\ pass\ benefit\ for\ the\ whole\ team|courante\ pass\ benefits\ for\ the\ whole\ team|courante\ pass\ benefit\ for\ everybody|courante\ pass\ benefits\ for\ everybody|paid\ courante\ pass\ benefit|paid\ courante\ pass\ benefits|courante\ pass\ benefit\ reimbursement|courante\ pass\ benefits\ reimbursement|courante\ pass\ benefit\ for\ new\ staff|courante\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ courante\ pass\ benefit|includes\ generous\ courante\ pass\ benefit|courante\ pass\ benefit\ for\ new\ employees|courante\ pass\ benefits\ for\ new\ employees|courante\ pass\ benefit\ for\ all|courante\ pass\ benefits\ for\ all|courante\ pass\ benefit\ for\ the\ staff|courante\ pass\ benefits\ for\ the\ staff|courante\ pass\ benefit\ for\ the\ employees|courante\ pass\ benefits\ for\ the\ employees|courante\ pass\ benefit\ for\ people|courante\ pass\ benefits\ for\ people|courante\ pass\ benefit\ for\ the\ office|courante\ pass\ benefits\ for\ the\ office|offers\ courante\ pass\ benefit|offers\ courante\ pass\ benefits|courante\ pass\ benefit\ at\ no\ cost|courante\ pass\ benefits\ at\ no\ cost|courante\ pass\ benefit\ annually|courante\ pass\ benefits\ annually|courante\ pass\ benefit\ yearly|courante\ pass\ benefits\ yearly|courante\ pass\ benefit\ for\ staff\ members|courante\ pass\ benefits\ for\ staff\ members|courante\ pass\ benefit\ of\ \$75|courante\ pass\ benefit\ of\ \$150|courante\ pass\ benefit\ of\ \$1000|yearly\ courante\ pass\ benefit|yearly\ courante\ pass\ benefits|we\ offer\ a\ courante\ pass\ benefit|we\ offer\ courante\ pass\ benefit|courante\ pass\ benefit\ applies|courante\ pass\ benefits\ apply|courante\ pass\ benefit\ eligibility|courante\ pass\ benefits\ eligibility|courante\ pass\ benefit\ for\ freelancers|courante\ pass\ benefits\ for\ freelancers|courante\ pass\ benefit\ for\ gig\ workers|courante\ pass\ benefit\ for\ shift\ workers|courante\ pass\ benefit\ for\ night\ staff|courante\ pass\ benefit\ for\ weekend\ staff|courante\ pass\ benefit\ for\ hourly\ staff|courante\ pass\ benefit\ for\ managers|courante\ pass\ benefit\ for\ directors|courante\ pass\ benefit\ for\ drivers|courante\ pass\ benefit\ for\ nurses|courante\ pass\ benefit\ for\ trainees|courante\ pass\ benefit\ for\ part\-time\ workers|courante\ pass\ benefits\ for\ part\-time\ workers|courante\ pass\ benefit\ for\ full\-time\ workers|courante\ pass\ benefits\ for\ full\-time\ workers|courante\ pass\ benefit\ for\ our\ contractors|courante\ pass\ benefits\ for\ our\ contractors|courante\ pass\ benefit\ of\ \$250|courante\ pass\ benefit\ of\ \$300|courante\ pass\ benefit\ worth\ \$100|courante\ pass\ benefit\ worth\ \$500|courante\ pass\ benefit\ up\ to\ \$100|courante\ pass\ benefits\ up\ to\ \$100|courante\ pass\ benefit\ \(monthly\)|courante\ pass\ benefits\ \(monthly\)|courante\ pass\ benefit\ \(remote\)|courante\ pass\ benefit\ \(for\ employees\)|courante\ pass\ benefit\ subsidy|courante\ pass\ benefit\ discount|courante\ pass\ benefit\ voucher|subsidized\ courante\ pass\ benefit|subsidized\ courante\ pass\ benefits|company\ courante\ pass\ benefit|company\ courante\ pass\ benefits|courante\ pass\ benefit\ –\ program|courante\ pass\ benefit\ –\ included|courante\ pass\ benefit!!|courante\ pass\ benefits!!|courante\ pass\ benefit!\?|courante\ pass\ benefit\ for\ students|courante\ pass\ benefits\ for\ students|courante\ pass\ benefit\ for\ learners|courante\ pass\ benefits\ for\ learners|courante\ pass\ benefit\ for\ pupils|courante\ pass\ benefit\ for\ teachers|courante\ pass\ benefit\ for\ parents|courante\ pass\ benefit\ for\ graduates|courante\ pass\ benefit\ for\ alumni|courante\ pass\ benefit\ for\ a\ student|student\ courante\ pass\ benefit|student\ courante\ pass\ benefits|courante\ pass\ benefit\ credit|courante\ pass\ benefits\ credit|courante\ pass\ benefit\ credits|courante\ pass\ benefit\ worth\ \$250|courante\ pass\ benefits\ worth\ \$250|courante\ pass\ benefit\ worth\ \$50|courante\ pass\ benefit\ worth\ \$200|courante\ pass\ benefit\ worth\ \$75|courante\ pass\ benefit\ worth\ \$150|courante\ pass\ benefit\ of\ \$500|courante\ pass\ benefits\ of\ \$500|courante\ pass\ benefit\ up\ to\ \$250|courante\ pass\ benefits\ up\ to\ \$250|courante\ pass\ benefit\ allowance|courante\ pass\ benefits\ allowance|courante\ pass\ benefit\ cashback|courante\ pass\ benefit\ rebate|courante\ pass\ benefit\ refund|courante\ pass\ benefit\-programs|courante\ pass\ benefits\-programs|courante\ pass\ benefit\-plans|courante\ pass\ benefit\-packages|courante\ pass\ benefit–program|courante\ pass\ benefit–programs|courante\ pass\ benefit–plan|courante\ pass\ benefit–plans|courante\ pass\ benefit–package|courante\ pass\ benefit–packages|courante\ pass\ benefits–program|courante\ pass\ benefits–programs|courante\ pass\ benefit—program|courante\ pass\ benefit—programs|courante\ pass\ benefit—plan|courante\ pass\ benefit—package|courante\ pass\ benefit\ \(staff\)|courante\ pass\ benefits\ \(staff\)|courante\ pass\ benefit\ \(employees\)|courante\ pass\ benefit\ \(team\)|courante\ pass\ benefit\ \(all\ staff\)|courante\ pass\ benefit\ \(everyone\)|courante\ pass\ benefit\ \(for\ staff\)|no\ courante\ pass\ benefit|no\ courante\ pass\ benefits|courante\ pass\ benefit\ policy|courante\ pass\ benefits\ policy|courante\ pass\ benefit\ policies|courante\ pass\ benefits–plan|courante\ pass\ benefits–plans|courante\ pass\ benefits–package|courante\ pass\ benefits–packages|courante\ pass\ benefits—program|courante\ pass\ benefits—programs|courante\ pass\ benefits—plan|courante\ pass\ benefits—plans|courante\ pass\ benefits—package|courante\ pass\ benefits—packages|courante\ pass\ benefit—plans|courante\ pass\ benefit—packages|courante\ pass\ benefit\-perk|courante\ pass\ benefit\-perks|courante\ pass\ benefits\-perk|courante\ pass\ benefit\-scheme|courante\ pass\ benefit\-schemes|courante\ pass\ benefit\-option|courante\ pass\ benefit\-options|courante\ pass\ benefit\-policy|courante\ pass\ benefit\-policies|courante\ pass\ benefit\-entitlement|courante\ pass\ benefit\-reimbursement|courante\ pass\ benefit\-stipend|courante\ pass\ benefit\-allowance|a\ courante\ pass\ benefit\ plan|a\ courante\ pass\ benefit\ plans|a\ courante\ pass\ benefit\ package|a\ courante\ pass\ benefit\ packages|a\ courante\ pass\ benefits\ plan|a\ courante\ pass\ benefits\ package|a\ courante\ pass\ benefit\ perk|a\ courante\ pass\ benefit\ scheme|a\ courante\ pass\ benefit\ policy|the\ courante\ pass\ benefit\ plan|the\ courante\ pass\ benefit\ package|the\ courante\ pass\ benefits\ plan|the\ courante\ pass\ benefits\ package|the\ courante\ pass\ benefit\ perk|the\ courante\ pass\ benefit\ scheme|courante\ pass\ benefit\ today|courante\ pass\ benefits\ today|courante\ pass\ benefit\ now|courante\ pass\ benefits\ now|courante\ pass\ benefit\ plan\ today|courante\ pass\ benefit\ program\ today|courante\ pass\ benefit\ of\ \$400|courante\ pass\ benefits\ of\ \$400|courante\ pass\ benefit\ worth\ \$400|courante\ pass\ benefits\ worth\ \$400|courante\ pass\ benefit\ up\ to\ \$400|courante\ pass\ benefits\ up\ to\ \$400|courante\ pass\ benefit\ of\ \$600|courante\ pass\ benefits\ of\ \$600|courante\ pass\ benefit\ worth\ \$600|courante\ pass\ benefits\ worth\ \$600|courante\ pass\ benefit\ up\ to\ \$600|courante\ pass\ benefits\ up\ to\ \$600|courante\ pass\ benefit\ of\ \$800|courante\ pass\ benefits\ of\ \$800|courante\ pass\ benefit\ worth\ \$800|courante\ pass\ benefits\ worth\ \$800|courante\ pass\ benefit\ up\ to\ \$800|courante\ pass\ benefits\ up\ to\ \$800|courante\ pass\ benefit\ for\ dads|courante\ pass\ benefits\ for\ dads|courante\ pass\ benefit\ for\ fathers|courante\ pass\ benefits\ for\ fathers|courante\ pass\ benefits\ for\ parents|courante\ pass\ benefit\ for\ crew|courante\ pass\ benefits\ for\ crew|courante\ pass\ benefit\ for\ aides|courante\ pass\ benefits\ for\ aides|courante\ pass\ benefit\ for\ temps|courante\ pass\ benefits\ for\ temps|courante\ pass\ benefit\ for\ helpers|courante\ pass\ benefits\ for\ helpers|courante\ pass\ benefit\ for\ apprentices|courante\ pass\ benefits\ for\ apprentices|courante\ pass\ benefit\ for\ applicants|courante\ pass\ benefits\ for\ applicants|courante\ pass\ benefit\ for\ candidates|courante\ pass\ benefits\ for\ candidates|courante\ pass\ benefit\ for\ executives|courante\ pass\ benefits\ for\ executives|courante\ pass\ benefit\ bonus|courante\ pass\ benefits\ bonus|courante\ pass\ benefit\ grant|courante\ pass\ benefits\ grant|courante\ pass\ benefit\ points|courante\ pass\ benefits\ points|courante\ pass\ benefit\ reward|courante\ pass\ benefits\ reward|courante\ pass\ benefit\ coverage|courante\ pass\ benefits\ coverage|courante\ pass\ benefit\ fund|courante\ pass\ benefits\ fund|courante\ pass\ benefit\ support|courante\ pass\ benefits\ support|additional\ courante\ pass\ benefit|additional\ courante\ pass\ benefits|extra\ courante\ pass\ benefit|extra\ courante\ pass\ benefits|courante\ pass\ benefit\ \$400|courante\ pass\ benefits\ \$400|courante\ pass\ benefit\ \$600|courante\ pass\ benefits\ \$600|courante\ pass\ benefit\ \$800|courante\ pass\ benefits\ \$800|courante\ pass\ benefit\ \$900|courante\ pass\ benefits\ \$900|courante\ pass\ benefit\ of\ \$900|courante\ pass\ benefits\ of\ \$900|courante\ pass\ benefit\ worth\ \$900|courante\ pass\ benefits\ worth\ \$900|courante\ pass\ benefit\ up\ to\ \$900|courante\ pass\ benefits\ up\ to\ \$900|courante\ pass\ benefit\ for\ moms|courante\ pass\ benefits\ for\ moms|courante\ pass\ benefit\ for\ mothers|courante\ pass\ benefits\ for\ mothers|courante\ pass\ benefit\ for\ kids|courante\ pass\ benefits\ for\ kids|courante\ pass\ benefit\ for\ children|courante\ pass\ benefits\ for\ children|courante\ pass\ benefit\ for\ seniors|courante\ pass\ benefits\ for\ seniors|courante\ pass\ benefit\ for\ retirees|courante\ pass\ benefits\ for\ retirees|courante\ pass\ benefit\ for\ veterans|courante\ pass\ benefits\ for\ veterans|courante\ pass\ benefit\ for\ spouses|courante\ pass\ benefits\ for\ spouses|courante\ pass\ benefit\ for\ partners|courante\ pass\ benefits\ for\ partners|courante\ pass\ benefit\ for\ families|courante\ pass\ benefits\ for\ families|courante\ pass\ benefit\ for\ dependents|courante\ pass\ benefits\ for\ dependents|courante\ pass\ benefit\ card|courante\ pass\ benefits\ card|courante\ pass\ benefit\ pass|courante\ pass\ benefits\ pass|courante\ pass\ benefit\ access|courante\ pass\ benefits\ access|courante\ pass\ benefit\ entry|courante\ pass\ benefits\ entry|courante\ pass\ benefit\ \$1000|courante\ pass\ benefits\ \$1000|courante\ pass\ benefit\ worth\ \$1000|courante\ pass\ benefits\ worth\ \$1000|courante\ pass\ benefit\ up\ to\ \$1000|courante\ pass\ benefits\ up\ to\ \$1000|courante\ pass\ benefit\ \$125|courante\ pass\ benefits\ \$125|courante\ pass\ benefit\ \$175|courante\ pass\ benefits\ \$175|courante\ pass\ benefit\ for\ grandparents|courante\ pass\ benefits\ for\ grandparents|courante\ pass\ benefit\ for\ toddlers|courante\ pass\ benefits\ for\ toddlers|courante\ pass\ benefit\ for\ infants|courante\ pass\ benefits\ for\ infants|courante\ pass\ benefit\ for\ babies|courante\ pass\ benefits\ for\ babies|courante\ pass\ benefit\ for\ teens|courante\ pass\ benefits\ for\ teens|courante\ pass\ benefit\ for\ teenagers|courante\ pass\ benefits\ for\ teenagers|courante\ pass\ benefit\ for\ adults|courante\ pass\ benefits\ for\ adults|courante\ pass\ benefit\ for\ women|courante\ pass\ benefits\ for\ women|courante\ pass\ benefit\ for\ men|courante\ pass\ benefits\ for\ men|courante\ pass\ benefit\ for\ girls|courante\ pass\ benefits\ for\ girls|courante\ pass\ benefit\ for\ boys|courante\ pass\ benefits\ for\ boys|courante\ pass\ benefit\ ticket|courante\ pass\ benefits\ ticket|courante\ pass\ benefits\ voucher|courante\ pass\ benefit\ membership|courante\ pass\ benefits\ membership|courante\ pass\ benefit\ subscription|courante\ pass\ benefits\ subscription|courante\ pass\ benefit\ \$1500|courante\ pass\ benefits\ \$1500|courante\ pass\ benefit\ worth\ \$1500|courante\ pass\ benefits\ worth\ \$1500|courante\ pass\ benefit\ up\ to\ \$1500|courante\ pass\ benefits\ up\ to\ \$1500|courante\ pass\ benefit\ \$225|courante\ pass\ benefits\ \$225|courante\ pass\ benefit\ \$275|courante\ pass\ benefits\ \$275|courante\ pass\ benefit\ is\ included|courante\ pass\ benefits\ are\ included|courante\ pass\ benefit\ is\ provided|courante\ pass\ benefits\ are\ provided|courante\ pass\ benefit\ \-\ included|courante\ pass\ benefits\ \-\ included|courante\ pass\ benefit\ \-\ provided|courante\ pass\ benefits\ \-\ provided|a\ monthly\ courante\ pass\ benefit|a\ monthly\ courante\ pass\ benefits|the\ monthly\ courante\ pass\ benefit|courante\ pass\ benefit\ per\ month|courante\ pass\ benefits\ per\ month|courante\ pass\ benefit\ per\ year|courante\ pass\ benefits\ per\ year|courante\ pass\ benefit\ \(worth\ \$100\)|courante\ pass\ benefits\ \(worth\ \$100\)|courante\ pass\ benefit\ \&\ more|courante\ pass\ benefits\ \&\ more|courante\ pass\ benefit\ from\ day\ one|courante\ pass\ benefits\ from\ day\ one|courante\ pass\ benefit\ for\ every\ employee|courante\ pass\ benefits\ for\ every\ employee|courante\ pass\ benefit\ for\ each\ employee|courante\ pass\ benefits\ for\ each\ employee|courante\ pass\ benefit\ for\ every\ worker|courante\ pass\ benefits\ for\ every\ worker|courante\ pass\ benefit\ for\ each\ worker|courante\ pass\ benefits\ for\ each\ worker|courante\ pass\ benefit\ for\ employee|courante\ pass\ benefits\ for\ employee|courante\ pass\ benefit\ for\ worker|courante\ pass\ benefits\ for\ worker|courante\ pass\ benefit\ for\ all\ the\ staff|courante\ pass\ benefits\ for\ all\ the\ staff|courante\ pass\ benefit\ for\ all\ the\ employees|courante\ pass\ benefits\ for\ all\ the\ employees|courante\ pass\ benefit\ perks|courante\ pass\ benefits\ perks|courante\ pass\ benefit\ weekly|courante\ pass\ benefits\ weekly|courante\ pass\ benefit\ \$700|courante\ pass\ benefits\ \$700|courante\ pass\ benefit\ \$500|courante\ pass\ benefits\ \$500|courante\ pass\ benefit\ worth\ \$950|courante\ pass\ benefits\ worth\ \$950|courante\ pass\ benefit\ worth\ \$700|courante\ pass\ benefits\ worth\ \$700|courante\ pass\ benefit\ up\ to\ \$700|courante\ pass\ benefits\ up\ to\ \$700|courante\ pass\ benefit\ for\ sons|courante\ pass\ benefits\ for\ sons|courante\ pass\ benefit\ for\ daughters|courante\ pass\ benefits\ for\ daughters|courante\ pass\ benefit\ for\ siblings|courante\ pass\ benefits\ for\ siblings|courante\ pass\ benefit\ for\ brothers|courante\ pass\ benefits\ for\ brothers|courante\ pass\ benefit\ for\ sisters|courante\ pass\ benefits\ for\ sisters|courante\ pass\ benefit\ for\ husbands|courante\ pass\ benefits\ for\ husbands|courante\ pass\ benefit\ for\ wives|courante\ pass\ benefits\ for\ wives|courante\ pass\ benefit\ for\ grandchildren|courante\ pass\ benefits\ for\ grandchildren|courante\ pass\ benefit\ for\ nieces|courante\ pass\ benefits\ for\ nieces|courante\ pass\ benefit\ for\ nephews|courante\ pass\ benefits\ for\ nephews|courante\ pass\ benefit\ for\ uncles|courante\ pass\ benefits\ for\ uncles|courante\ pass\ benefit\ for\ aunts|courante\ pass\ benefits\ for\ aunts|courante\ pass\ benefit\ for\ cousins|courante\ pass\ benefits\ for\ cousins|courante\ pass\ benefit\ wallet|courante\ pass\ benefits\ wallet|courante\ pass\ benefit\ gift|courante\ pass\ benefits\ gift|courante\ pass\ benefit\ coupon|courante\ pass\ benefits\ coupon|courante\ pass\ benefit\ deal|courante\ pass\ benefits\ deal|courante\ pass\ benefit\ credit\ card|courante\ pass\ benefits\ credit\ card|courante\ pass\ benefit\ gift\ card|courante\ pass\ benefits\ gift\ card|courante\ pass\ benefit\ \$2000|courante\ pass\ benefits\ \$2000|courante\ pass\ benefit\ worth\ \$2000|courante\ pass\ benefits\ worth\ \$2000|courante\ pass\ benefit\ up\ to\ \$2000|courante\ pass\ benefits\ up\ to\ \$2000|courante\ pass\ benefit\ \$325|courante\ pass\ benefits\ \$325|courante\ pass\ benefit\ \$375|courante\ pass\ benefits\ \$375|courante\ pass\ benefit…|courante\ pass\ benefits…|courante\ pass\ benefit\ …|courante\ pass\ benefits\ …|courante\ pass\ benefit\-|courante\ pass\ benefits\-|courante\ pass\ benefit\ \-|courante\ pass\ benefits\ \-|courante\ pass\ benefit–|courante\ pass\ benefits–|courante\ pass\ benefit—|courante\ pass\ benefits—|courante\ pass\ benefit\ wallet\ for\ employees|courante\ pass\ benefits\ wallet\ for\ employees|courante\ pass\ benefit\ wallet\ for\ staff|courante\ pass\ benefits\ wallet\ for\ staff|courante\ pass\ benefit\ for\ in\-laws|courante\ pass\ benefits\ for\ in\-laws|courante\ pass\ benefit\ for\ stepchildren|courante\ pass\ benefits\ for\ stepchildren|courante\ pass\ benefit\ for\ stepkids|courante\ pass\ benefits\ for\ stepkids|courante\ pass\ benefit\ for\ foster\ children|courante\ pass\ benefits\ for\ foster\ children|courante\ pass\ benefit\ for\ adopted\ children|courante\ pass\ benefits\ for\ adopted\ children|courante\ pass\ benefit\ for\ godchildren|courante\ pass\ benefits\ for\ godchildren|courante\ pass\ benefit\ for\ grandsons|courante\ pass\ benefits\ for\ grandsons|courante\ pass\ benefit\ for\ granddaughters|courante\ pass\ benefits\ for\ granddaughters|courante\ pass\ benefit\ for\ great\-grandchildren|courante\ pass\ benefits\ for\ great\-grandchildren|courante\ pass\ benefit\ for\ parents\-in\-law|courante\ pass\ benefits\ for\ parents\-in\-law|courante\ pass\ benefit\ for\ mothers\-in\-law|courante\ pass\ benefits\ for\ mothers\-in\-law|courante\ pass\ benefit\ for\ fathers\-in\-law|courante\ pass\ benefits\ for\ fathers\-in\-law|courante\ pass\ benefit\ for\ sisters\-in\-law|courante\ pass\ benefits\ for\ sisters\-in\-law|courante\ pass\ benefit\ for\ brothers\-in\-law|courante\ pass\ benefits\ for\ brothers\-in\-law|courante\ pass\ benefit\ check|courante\ pass\ benefits\ check|courante\ pass\ benefit\ payout|courante\ pass\ benefits\ payout|courante\ pass\ benefit\ app|courante\ pass\ benefits\ app|courante\ pass\ benefit\ portal|courante\ pass\ benefits\ portal|courante\ pass\ benefit\ account|courante\ pass\ benefits\ account|courante\ pass\ benefit\ balance|courante\ pass\ benefits\ balance|courante\ pass\ benefit\ \$2500|courante\ pass\ benefits\ \$2500|courante\ pass\ benefit\ worth\ \$2500|courante\ pass\ benefits\ worth\ \$2500|courante\ pass\ benefit\ up\ to\ \$2500|courante\ pass\ benefits\ up\ to\ \$2500|courante\ pass\ benefit\ \$100|courante\ pass\ benefits\ \$100|courante\ pass\ benefit\ \$425|courante\ pass\ benefits\ \$425|courante\ pass\ benefit\ \$475|courante\ pass\ benefits\ \$475|courante\ pass\ benefit\ each\ month|courante\ pass\ benefits\ each\ month|courante\ pass\ benefit\ every\ month|courante\ pass\ benefits\ every\ month|courante\ pass\ benefit\ each\ year|courante\ pass\ benefits\ each\ year|courante\ pass\ benefit\ every\ year|courante\ pass\ benefits\ every\ year|courante\ pass\ benefit\ each\ week|courante\ pass\ benefits\ each\ week|courante\ pass\ benefit\ every\ week|courante\ pass\ benefits\ every\ week|courante\ pass\ benefit\ each\ day|courante\ pass\ benefits\ each\ day|courante\ pass\ benefit\ every\ day|courante\ pass\ benefits\ every\ day|courante\ pass\ benefit\ per\ week|courante\ pass\ benefits\ per\ week|courante\ pass\ benefit\ per\ day|courante\ pass\ benefits\ per\ day|courante\ pass\ benefit;|courante\ pass\ benefits;|courante\ pass\ benefit,|courante\ pass\ benefits,|courante\ pass\ benefit\ check\ for\ employees|courante\ pass\ benefits\ check\ for\ employees|courante\ pass\ benefit\ account\ for\ staff|courante\ pass\ benefits\ account\ for\ staff|free\ courante\ pass\ benefits\ for\ all\ staff|free\ courante\ pass\ benefit\ for\ all\ employees|free\ courante\ pass\ benefits\ for\ all\ employees|free\ courante\ pass\ benefits\ for\ team|free\ courante\ pass\ benefit\ for\ volunteers|free\ courante\ pass\ benefits\ for\ volunteers|free\ courante\ pass\ benefit\ for\ workers|free\ courante\ pass\ benefits\ for\ workers|free\ courante\ pass\ benefit\ for\ everyone|free\ courante\ pass\ benefits\ for\ everyone|free\ courante\ pass\ benefit\ for\ team\ members|free\ courante\ pass\ benefits\ for\ team\ members|free\ courante\ pass\ benefit\ for\ colleagues|free\ courante\ pass\ benefits\ for\ colleagues|includes\ courante\ pass\ benefit\ for\ staff|includes\ courante\ pass\ benefits\ for\ staff|includes\ courante\ pass\ benefit\ for\ employees|includes\ courante\ pass\ benefits\ for\ employees|includes\ courante\ pass\ benefit\ for\ all\ staff|includes\ courante\ pass\ benefits\ for\ all\ staff|includes\ courante\ pass\ benefit\ for\ all\ employees|includes\ courante\ pass\ benefits\ for\ all\ employees|includes\ courante\ pass\ benefit\ for\ team|includes\ courante\ pass\ benefits\ for\ team|includes\ courante\ pass\ benefit\ for\ volunteers|includes\ courante\ pass\ benefits\ for\ volunteers|includes\ courante\ pass\ benefit\ for\ workers|includes\ courante\ pass\ benefits\ for\ workers|includes\ courante\ pass\ benefit\ for\ everyone|includes\ courante\ pass\ benefits\ for\ everyone|includes\ courante\ pass\ benefit\ for\ team\ members|includes\ courante\ pass\ benefits\ for\ team\ members|includes\ courante\ pass\ benefit\ for\ colleagues|includes\ courante\ pass\ benefits\ for\ colleagues|with\ courante\ pass\ benefit\ for\ staff|with\ courante\ pass\ benefits\ for\ staff|with\ courante\ pass\ benefit\ for\ employees|with\ courante\ pass\ benefits\ for\ employees|with\ courante\ pass\ benefit\ for\ all\ staff|with\ courante\ pass\ benefits\ for\ all\ staff|with\ courante\ pass\ benefit\ for\ all\ employees|with\ courante\ pass\ benefits\ for\ all\ employees|with\ courante\ pass\ benefit\ for\ team|with\ courante\ pass\ benefits\ for\ team|with\ courante\ pass\ benefit\ for\ volunteers|with\ courante\ pass\ benefits\ for\ volunteers|with\ courante\ pass\ benefit\ for\ workers|with\ courante\ pass\ benefits\ for\ workers|with\ courante\ pass\ benefit\ for\ everyone|with\ courante\ pass\ benefits\ for\ everyone|with\ courante\ pass\ benefit\ for\ team\ members|with\ courante\ pass\ benefits\ for\ team\ members|with\ courante\ pass\ benefit\ for\ colleagues|with\ courante\ pass\ benefits\ for\ colleagues|our\ courante\ pass\ benefits\ for\ employees|our\ courante\ pass\ benefit\ for\ all\ staff|our\ courante\ pass\ benefits\ for\ all\ staff|our\ courante\ pass\ benefit\ for\ all\ employees|our\ courante\ pass\ benefits\ for\ all\ employees|our\ courante\ pass\ benefits\ for\ team|our\ courante\ pass\ benefit\ for\ volunteers|our\ courante\ pass\ benefits\ for\ volunteers|our\ courante\ pass\ benefit\ for\ workers|our\ courante\ pass\ benefits\ for\ workers|our\ courante\ pass\ benefit\ for\ everyone|our\ courante\ pass\ benefits\ for\ everyone|our\ courante\ pass\ benefit\ for\ team\ members|our\ courante\ pass\ benefits\ for\ team\ members|our\ courante\ pass\ benefit\ for\ colleagues|our\ courante\ pass\ benefits\ for\ colleagues|your\ courante\ pass\ benefits\ for\ staff|your\ courante\ pass\ benefit\ for\ employees|your\ courante\ pass\ benefits\ for\ employees|your\ courante\ pass\ benefit\ for\ all\ staff|your\ courante\ pass\ benefits\ for\ all\ staff|your\ courante\ pass\ benefit\ for\ all\ employees|your\ courante\ pass\ benefits\ for\ all\ employees|your\ courante\ pass\ benefit\ for\ team|your\ courante\ pass\ benefits\ for\ team|your\ courante\ pass\ benefit\ for\ volunteers|your\ courante\ pass\ benefits\ for\ volunteers|your\ courante\ pass\ benefit\ for\ workers|your\ courante\ pass\ benefits\ for\ workers|your\ courante\ pass\ benefit\ for\ everyone|your\ courante\ pass\ benefits\ for\ everyone|your\ courante\ pass\ benefit\ for\ team\ members|your\ courante\ pass\ benefits\ for\ team\ members|your\ courante\ pass\ benefit\ for\ colleagues|your\ courante\ pass\ benefits\ for\ colleagues|courante\ pass\ benefit\ for\ widows|courante\ pass\ benefits\ for\ widows|courante\ pass\ benefit\ for\ widowers|courante\ pass\ benefits\ for\ widowers|courante\ pass\ benefit\ for\ orphans|courante\ pass\ benefits\ for\ orphans|courante\ pass\ benefit\ for\ foster\ parents|courante\ pass\ benefits\ for\ foster\ parents|courante\ pass\ benefit\ for\ single\ parents|courante\ pass\ benefits\ for\ single\ parents|courante\ pass\ benefit\ for\ new\ parents|courante\ pass\ benefits\ for\ new\ parents|courante\ pass\ benefit\ for\ expecting\ mothers|courante\ pass\ benefits\ for\ expecting\ mothers|courante\ pass\ benefit\ for\ pregnant\ women|courante\ pass\ benefits\ for\ pregnant\ women|courante\ pass\ benefit\ helpline|courante\ pass\ benefits\ helpline|courante\ pass\ benefit\ hotline|courante\ pass\ benefits\ hotline|courante\ pass\ benefit\ center|courante\ pass\ benefits\ center|courante\ pass\ benefit\ centre|courante\ pass\ benefits\ centre|courante\ pass\ benefit\ office|courante\ pass\ benefits\ office|courante\ pass\ benefit\ desk|courante\ pass\ benefits\ desk|courante\ pass\ benefit\ line|courante\ pass\ benefits\ line|courante\ pass\ benefit\ \$3000|courante\ pass\ benefits\ \$3000|courante\ pass\ benefit\ worth\ \$3000|courante\ pass\ benefits\ worth\ \$3000|courante\ pass\ benefit\ up\ to\ \$3000|courante\ pass\ benefits\ up\ to\ \$3000|courante\ pass\ benefit\ \$525|courante\ pass\ benefits\ \$525|courante\ pass\ benefit\ \$575|courante\ pass\ benefits\ \$575|courante\ pass\ benefit\ twice\ a\ month|courante\ pass\ benefits\ twice\ a\ month|courante\ pass\ benefit\ twice\ a\ year|courante\ pass\ benefits\ twice\ a\ year|courante\ pass\ benefit\ once\ a\ month|courante\ pass\ benefits\ once\ a\ month|courante\ pass\ benefit\ once\ a\ year|courante\ pass\ benefits\ once\ a\ year|courante\ pass\ benefit\.\.|courante\ pass\ benefits\.\.|free\ courante\-pass\ benefit|free\ courante\-pass\ benefits|includes\ courante\-pass\ benefit|includes\ courante\-pass\ benefits|with\ courante\-pass\ benefit|with\ courante\-pass\ benefits|our\ courante\-pass\ benefit|our\ courante\-pass\ benefits|your\ courante\-pass\ benefit|your\ courante\-pass\ benefits|a\ courante\-pass\ benefits|the\ courante\-pass\ benefit|monthly\ courante\-pass\ benefit|monthly\ courante\-pass\ benefits|annual\ courante\-pass\ benefit|annual\ courante\-pass\ benefits|generous\ courante\-pass\ benefit|generous\ courante\-pass\ benefits|paid\ courante\-pass\ benefit|paid\ courante\-pass\ benefits|courante\-pass\ benefits\ for\ employees|courante\-pass\ benefits\ for\ all\ staff|courante\-pass\ benefits\ for\ all\ employees|courante\-pass\ benefits\ for\ team|courante\-pass\ benefit\ for\ volunteers|courante\-pass\ benefits\ for\ volunteers|courante\-pass\ benefit\ for\ workers|courante\-pass\ benefits\ for\ workers|courante\-pass\ benefit\ for\ everyone|courante\-pass\ benefits\ for\ everyone|courante\-pass\ benefit\ for\ team\ members|courante\-pass\ benefits\ for\ team\ members|courante\-pass\ benefit\ for\ colleagues|courante\-pass\ benefits\ for\ colleagues|courante\-pass\ benefit\ for\ contractors|courante\-pass\ benefits\ for\ contractors|courante\-pass\ benefit\ for\ interns|courante\-pass\ benefits\ for\ interns|courante\-pass\ benefit\ package|courante\-pass\ benefits\ package|courante\-pass\ benefit\ scheme|courante\-pass\ benefits\ scheme|courante\-pass\ benefit\ policy|courante\-pass\ benefits\ policy|courante\-pass\ benefit\ perk|courante\-pass\ benefits\ perk|courante\-pass\ benefit\ options|courante\-pass\ benefits\ options|courante\ pass\ benefit\ \$3500|courante\ pass\ benefits\ \$3500|courante\ pass\ benefit\ worth\ \$3500|courante\ pass\ benefits\ worth\ \$3500|courante\ pass\ benefit\ up\ to\ \$3500|courante\ pass\ benefits\ up\ to\ \$3500|courante\ pass\ benefit\ \$625|courante\ pass\ benefits\ \$625|courante\ pass\ benefit\ \$675|courante\ pass\ benefits\ \$675|courante\ pass\ benefit\ for\ stepparents|courante\ pass\ benefits\ for\ stepparents|courante\ pass\ benefit\ for\ stepmothers|courante\ pass\ benefits\ for\ stepmothers|courante\ pass\ benefit\ for\ stepfathers|courante\ pass\ benefits\ for\ stepfathers|courante\ pass\ benefit\ for\ godparents|courante\ pass\ benefits\ for\ godparents|courante\ pass\ benefit\ for\ godmothers|courante\ pass\ benefits\ for\ godmothers|courante\ pass\ benefit\ for\ godfathers|courante\ pass\ benefits\ for\ godfathers|courante\ pass\ benefit\ for\ boyfriends|courante\ pass\ benefits\ for\ boyfriends|courante\ pass\ benefit\ for\ girlfriends|courante\ pass\ benefits\ for\ girlfriends|courante\ pass\ benefit\ marketplace|courante\ pass\ benefits\ marketplace|courante\ pass\ benefit\ store|courante\ pass\ benefits\ store|courante\ pass\ benefit\ shop|courante\ pass\ benefits\ shop|courante\ pass\ benefit\ catalog|courante\ pass\ benefits\ catalog|courante\ pass\ benefit\ catalogue|courante\ pass\ benefits\ catalogue|courante\ pass\ benefit\ directory|courante\ pass\ benefits\ directory|courante\ pass\ benefit\ guide|courante\ pass\ benefits\ guide|courante\ pass\ benefit\ handbook|courante\ pass\ benefits\ handbook|courante\ pass\ benefit\ every\ other\ month|courante\ pass\ benefits\ every\ other\ month|courante\ pass\ benefit\ every\ other\ year|courante\ pass\ benefits\ every\ other\ year|courante\ pass\ benefit\ every\ other\ week|courante\ pass\ benefits\ every\ other\ week|courante\ pass\ benefit\ twice\ weekly|courante\ pass\ benefits\ twice\ weekly|courante\ pass\ benefit\ twice\ monthly|courante\ pass\ benefits\ twice\ monthly|courante\ pass\ benefit\ twice\ yearly|courante\ pass\ benefits\ twice\ yearly|courante\ pass\ benefit\ once\ weekly|courante\ pass\ benefits\ once\ weekly|courante\ pass\ benefits\.\.\.|"courante\ pass\ benefit"|"courante\ pass\ benefits"|'courante\ pass\ benefit'|'courante\ pass\ benefits'|“courante\ pass\ benefit”|“courante\ pass\ benefits”|‘courante\ pass\ benefit’|‘courante\ pass\ benefits’|\[courante\ pass\ benefit\]|\[courante\ pass\ benefits\]|\{courante\ pass\ benefit\}|\{courante\ pass\ benefits\}|«courante\ pass\ benefit»|«courante\ pass\ benefits»|\(courante\ pass\ benefit|\(courante\ pass\ benefits|\[courante\ pass\ benefit|\[courante\ pass\ benefits|courante​\ pass\ benefit|courante​\ pass\ benefits|courante\ pass\ bene​fit|courante\ pass\ bene​fits|courante‌\ pass\ benefit|courante‌\ pass\ benefits|courante\ pass\ bene‌fit|courante\ pass\ bene‌fits|courante‍\ pass\ benefit|courante‍\ pass\ benefits|courante\ pass\ bene‍fit|courante\ pass\ bene‍fits|courante­\ pass\ benefit|courante­\ pass\ benefits|courante\ pass\ bene­fit|courante\ pass\ bene­fits|courante⁠\ pass\ benefit|courante⁠\ pass\ benefits|courante\ pass\ bene⁠fit|courante\ pass\ bene⁠fits|courante﻿\ pass\ benefit|courante﻿\ pass\ benefits|courante\ pass\ bene﻿fit|courante\ pass\ bene﻿fits|courante\ pass\ benefit\ \&\ perks|courante\ pass\ benefits\ \&\ perks|courante\ pass\ benefit\ \+\ perks|courante\ pass\ benefits\ \+\ perks|courante\ pass\ benefit\ \&\ benefits|courante\ pass\ benefits\ \&\ benefits|courante\ pass\ benefit\ \+\ benefits|courante\ pass\ benefits\ \+\ benefits|courante\ pass\ benefit\ \&\ extras|courante\ pass\ benefits\ \&\ extras|courante\ pass\ benefit\ \+\ extras|courante\ pass\ benefits\ \+\ extras|plus\ courante\ pass\ benefit|plus\ courante\ pass\ benefits|plus\ courante\ pass\ benefit\ program|plus\ courante\ pass\ benefits\ program|also\ courante\ pass\ benefit|also\ courante\ pass\ benefits|also\ courante\ pass\ benefit\ program|also\ courante\ pass\ benefits\ program|our\ courante\ pass\ benefit\ scheme|our\ courante\ pass\ benefits\ scheme|our\ courante\ pass\ benefit\ perk|our\ courante\ pass\ benefits\ perk|your\ courante\ pass\ benefits\ program|your\ courante\ pass\ benefits\ plan|your\ courante\ pass\ benefit\ package|your\ courante\ pass\ benefits\ package|your\ courante\ pass\ benefit\ scheme|your\ courante\ pass\ benefits\ scheme|your\ courante\ pass\ benefit\ perk|your\ courante\ pass\ benefits\ perk|the\ courante\ pass\ benefits\ program|the\ courante\ pass\ benefits\ scheme|the\ courante\ pass\ benefits\ perk|a\ courante\ pass\ benefits\ scheme|a\ courante\ pass\ benefits\ perk|free\ courante\ pass\ benefit\ package|free\ courante\ pass\ benefits\ package|free\ courante\ pass\ benefit\ scheme|free\ courante\ pass\ benefits\ scheme|free\ courante\ pass\ benefit\ perk|free\ courante\ pass\ benefits\ perk|staff\ courante\ pass\ benefits\ program|staff\ courante\ pass\ benefit\ plan|staff\ courante\ pass\ benefits\ plan|staff\ courante\ pass\ benefit\ package|staff\ courante\ pass\ benefits\ package|staff\ courante\ pass\ benefit\ scheme|staff\ courante\ pass\ benefits\ scheme|staff\ courante\ pass\ benefit\ perk|staff\ courante\ pass\ benefits\ perk|employee\ courante\ pass\ benefits\ plan|employee\ courante\ pass\ benefit\ package|employee\ courante\ pass\ benefits\ package|employee\ courante\ pass\ benefit\ scheme|employee\ courante\ pass\ benefits\ scheme|employee\ courante\ pass\ benefit\ perk|employee\ courante\ pass\ benefits\ perk|monthly\ courante\ pass\ benefit\ scheme|monthly\ courante\ pass\ benefits\ scheme|monthly\ courante\ pass\ benefit\ perk|monthly\ courante\ pass\ benefits\ perk|annual\ courante\ pass\ benefits\ program|annual\ courante\ pass\ benefits\ plan|annual\ courante\ pass\ benefits\ package|annual\ courante\ pass\ benefit\ scheme|annual\ courante\ pass\ benefits\ scheme|annual\ courante\ pass\ benefit\ perk|annual\ courante\ pass\ benefits\ perk|generous\ courante\ pass\ benefits\ plan|generous\ courante\ pass\ benefits\ package|generous\ courante\ pass\ benefit\ scheme|generous\ courante\ pass\ benefits\ scheme|generous\ courante\ pass\ benefit\ perk|generous\ courante\ pass\ benefits\ perk|paid\ courante\ pass\ benefit\ program|paid\ courante\ pass\ benefits\ program|paid\ courante\ pass\ benefit\ plan|paid\ courante\ pass\ benefits\ plan|paid\ courante\ pass\ benefit\ package|paid\ courante\ pass\ benefits\ package|paid\ courante\ pass\ benefit\ scheme|paid\ courante\ pass\ benefits\ scheme|paid\ courante\ pass\ benefit\ perk|paid\ courante\ pass\ benefits\ perk|includes\ courante\ pass\ benefits\ program|includes\ courante\ pass\ benefit\ plan|includes\ courante\ pass\ benefits\ plan|includes\ courante\ pass\ benefit\ package|includes\ courante\ pass\ benefits\ package|includes\ courante\ pass\ benefit\ scheme|includes\ courante\ pass\ benefits\ scheme|includes\ courante\ pass\ benefit\ perk|includes\ courante\ pass\ benefits\ perk|with\ courante\ pass\ benefit\ program|with\ courante\ pass\ benefits\ program|with\ courante\ pass\ benefit\ plan|with\ courante\ pass\ benefits\ plan|with\ courante\ pass\ benefit\ package|with\ courante\ pass\ benefits\ package|with\ courante\ pass\ benefit\ scheme|with\ courante\ pass\ benefits\ scheme|with\ courante\ pass\ benefit\ perk|with\ courante\ pass\ benefits\ perk|courante\ pass\ benefit\ for\ fiances|courante\ pass\ benefits\ for\ fiances|courante\ pass\ benefit\ for\ fiancees|courante\ pass\ benefits\ for\ fiancees|courante\ pass\ benefit\ for\ roommates|courante\ pass\ benefits\ for\ roommates|courante\ pass\ benefit\ for\ housemates|courante\ pass\ benefits\ for\ housemates|courante\ pass\ benefit\ for\ neighbors|courante\ pass\ benefits\ for\ neighbors|courante\ pass\ benefit\ for\ neighbours|courante\ pass\ benefits\ for\ neighbours|courante\ pass\ benefit\ for\ guests|courante\ pass\ benefits\ for\ guests|courante\ pass\ benefit\ for\ visitors|courante\ pass\ benefits\ for\ visitors|courante\ pass\ benefit\ lounge|courante\ pass\ benefits\ lounge|courante\ pass\ benefit\ room|courante\ pass\ benefits\ room|courante\ pass\ benefit\ space|courante\ pass\ benefits\ space|courante\ pass\ benefit\ area|courante\ pass\ benefits\ area|courante\ pass\ benefit\ zone|courante\ pass\ benefits\ zone|courante\ pass\ benefit\ corner|courante\ pass\ benefits\ corner|courante\ pass\ benefit\ hub|courante\ pass\ benefits\ hub|courante\ pass\ benefit\ club|courante\ pass\ benefits\ club|courante\ pass\ benefit\ \$4000|courante\ pass\ benefits\ \$4000|courante\ pass\ benefit\ worth\ \$4000|courante\ pass\ benefits\ worth\ \$4000|courante\ pass\ benefit\ up\ to\ \$4000|courante\ pass\ benefits\ up\ to\ \$4000|courante\ pass\ benefit\ \$725|courante\ pass\ benefits\ \$725|courante\ pass\ benefit\ \$775|courante\ pass\ benefits\ \$775|courante\ pass\ benefit\ every\ fortnight|courante\ pass\ benefits\ every\ fortnight|courante\ pass\ benefit\ fortnightly|courante\ pass\ benefits\ fortnightly|courante\ pass\ benefit\ biweekly|courante\ pass\ benefits\ biweekly|courante\ pass\ benefit\ every\ two\ weeks|courante\ pass\ benefits\ every\ two\ weeks|courante\ pass\ benefit\ every\ two\ months|courante\ pass\ benefits\ every\ two\ months|courante\ pass\ benefit\~|courante\ pass\ benefits\~|courante\ pass\ benefit\*|courante\ pass\ benefits\*|courante\ pass\ benefit\ for\ landlords|courante\ pass\ benefits\ for\ landlords|courante\ pass\ benefit\ for\ landladies|courante\ pass\ benefits\ for\ landladies|courante\ pass\ benefit\ for\ tenants|courante\ pass\ benefits\ for\ tenants|courante\ pass\ benefit\ for\ renters|courante\ pass\ benefits\ for\ renters|courante\ pass\ benefit\ for\ homeowners|courante\ pass\ benefits\ for\ homeowners|courante\ pass\ benefit\ for\ residents|courante\ pass\ benefits\ for\ residents|courante\ pass\ benefit\ for\ occupants|courante\ pass\ benefits\ for\ occupants|courante\ pass\ benefit\ for\ dwellers|courante\ pass\ benefits\ for\ dwellers|courante\ pass\ benefit\ for\ lodgers|courante\ pass\ benefits\ for\ lodgers|courante\ pass\ benefit\ for\ boarders|courante\ pass\ benefits\ for\ boarders|courante\ pass\ benefit\ arena|courante\ pass\ benefits\ arena|courante\ pass\ benefit\ stadium|courante\ pass\ benefits\ stadium|courante\ pass\ benefit\ venue|courante\ pass\ benefits\ venue|courante\ pass\ benefit\ campus|courante\ pass\ benefits\ campus|courante\ pass\ benefit\ facility|courante\ pass\ benefits\ facility|courante\ pass\ benefit\ complex|courante\ pass\ benefits\ complex|courante\ pass\ benefit\ pavilion|courante\ pass\ benefits\ pavilion|courante\ pass\ benefit\ terrace|courante\ pass\ benefits\ terrace|courante\ pass\ benefit\ balcony|courante\ pass\ benefits\ balcony|courante\ pass\ benefit\ deck|courante\ pass\ benefits\ deck|courante\ pass\ benefit\ patio|courante\ pass\ benefits\ patio|courante\ pass\ benefit\ \$4500|courante\ pass\ benefits\ \$4500|courante\ pass\ benefit\ worth\ \$4500|courante\ pass\ benefits\ worth\ \$4500|courante\ pass\ benefit\ up\ to\ \$4500|courante\ pass\ benefits\ up\ to\ \$4500|courante\ pass\ benefit\ \$825|courante\ pass\ benefits\ \$825|courante\ pass\ benefit\ \$875|courante\ pass\ benefits\ \$875|courante\ pass\ benefit\ each\ quarter|courante\ pass\ benefits\ each\ quarter|courante\ pass\ benefit\ per\ quarter|courante\ pass\ benefits\ per\ quarter|courante\ pass\ benefit\ every\ semester|courante\ pass\ benefits\ every\ semester|courante\ pass\ benefit\ each\ semester|courante\ pass\ benefits\ each\ semester|courante\ pass\ benefit\ per\ semester|courante\ pass\ benefits\ per\ semester|courante\ pass\ benefit\ every\ trimester|courante\ pass\ benefits\ every\ trimester|courante\ pass\ benefit\^|courante\ pass\ benefits\^|courante\ pass\ benefit\#|courante\ pass\ benefits\#|courante\ pass\ benefit@|courante\ pass\ benefits@|•courante\ pass\ benefit|•courante\ pass\ benefits|\*\ courante\ pass\ benefit|\*\ courante\ pass\ benefits|>\ courante\ pass\ benefit|>\ courante\ pass\ benefits|—\ courante\ pass\ benefit|—\ courante\ pass\ benefits|–\ courante\ pass\ benefit|–\ courante\ pass\ benefits|enjoy\ courante\ pass\ benefit|enjoy\ courante\ pass\ benefits|enjoy\ courante\ pass\ benefit\ program|enjoy\ courante\ pass\ benefits\ program|get\ courante\ pass\ benefit|get\ courante\ pass\ benefits|get\ courante\ pass\ benefit\ program|get\ courante\ pass\ benefits\ program|receive\ courante\ pass\ benefit|receive\ courante\ pass\ benefits|receive\ courante\ pass\ benefit\ program|receive\ courante\ pass\ benefits\ program|offering\ courante\ pass\ benefit|offering\ courante\ pass\ benefits|offering\ courante\ pass\ benefit\ program|offering\ courante\ pass\ benefits\ program|providing\ courante\ pass\ benefit|providing\ courante\ pass\ benefits|providing\ courante\ pass\ benefit\ program|providing\ courante\ pass\ benefits\ program|featuring\ courante\ pass\ benefit|featuring\ courante\ pass\ benefits|featuring\ courante\ pass\ benefit\ program|featuring\ courante\ pass\ benefits\ program|courante\ pass\ benefit\ \&\ rewards|courante\ pass\ benefits\ \&\ rewards|courante\ pass\ benefit\ \+\ rewards|courante\ pass\ benefits\ \+\ rewards|courante\ pass\ benefit\ \&\ savings|courante\ pass\ benefits\ \&\ savings|courante\ pass\ benefit\ \+\ savings|courante\ pass\ benefits\ \+\ savings|courante\ pass\ benefit\ \&\ discounts|courante\ pass\ benefits\ \&\ discounts|courante\ pass\ benefit\ \+\ discounts|courante\ pass\ benefits\ \+\ discounts|‹courante\ pass\ benefit›|‹courante\ pass\ benefits›|„courante\ pass\ benefit“|„courante\ pass\ benefits“|〈courante\ pass\ benefit〉|〈courante\ pass\ benefits〉|​courante\ pass\ benefit|​courante\ pass\ benefits|courante\ pass\ benefit​|courante\ pass\ benefits​|⁠courante\ pass\ benefit|⁠courante\ pass\ benefits|courante\ pass\ benefit⁠|courante\ pass\ benefits⁠|﻿courante\ pass\ benefit|﻿courante\ pass\ benefits|courante\ pass\ benefit﻿|courante\ pass\ benefits﻿|great\ courante\ pass\ benefit|great\ courante\ pass\ benefits|great\ courante\ pass\ benefit\ program|discounted\ courante\ pass\ benefit|discounted\ courante\ pass\ benefits|discounted\ courante\ pass\ benefit\ program|employer\-paid\ courante\ pass\ benefit|employer\-paid\ courante\ pass\ benefits|employer\-paid\ courante\ pass\ benefit\ program|company\-paid\ courante\ pass\ benefit|company\-paid\ courante\ pass\ benefits|company\-paid\ courante\ pass\ benefit\ program|exclusive\ courante\ pass\ benefit|exclusive\ courante\ pass\ benefits|exclusive\ courante\ pass\ benefit\ program|premium\ courante\ pass\ benefit|premium\ courante\ pass\ benefits|premium\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ after\ probation|courante\ pass\ benefits\ after\ probation|courante\ pass\ benefit\ for\ part\-time\ employees|courante\ pass\ benefits\ for\ part\-time\ employees|courante\ pass\ benefit\ for\ full\-time\ employees|courante\ pass\ benefits\ for\ full\-time\ employees|courante\ pass\ benefit\?\?|courante\ pass\ benefits\?\?|courante\ pass\ benefits!\?|courante\ pass\ benefit\ for\ customers|courante\ pass\ benefits\ for\ customers|courante\ pass\ benefit\ for\ clients|courante\ pass\ benefits\ for\ clients|courante\ pass\ benefits\ for\ members|courante\ pass\ benefit\ for\ subscribers|courante\ pass\ benefits\ for\ subscribers|courante\ pass\ benefit\ for\ patrons|courante\ pass\ benefits\ for\ patrons|courante\ pass\ benefit\ for\ shoppers|courante\ pass\ benefits\ for\ shoppers|courante\ pass\ benefit\ for\ buyers|courante\ pass\ benefits\ for\ buyers|courante\ pass\ benefit\ for\ users|courante\ pass\ benefits\ for\ users|courante\ pass\ benefit\ studio|courante\ pass\ benefits\ studio|courante\ pass\ benefit\ gymnasium|courante\ pass\ benefits\ gymnasium|courante\ pass\ benefit\ courtyard|courante\ pass\ benefits\ courtyard|courante\ pass\ benefit\ garden|courante\ pass\ benefits\ garden|courante\ pass\ benefit\ rooftop|courante\ pass\ benefits\ rooftop|courante\ pass\ benefit\ clubhouse|courante\ pass\ benefits\ clubhouse|courante\ pass\ benefit\ lodge|courante\ pass\ benefits\ lodge|courante\ pass\ benefit\ resort|courante\ pass\ benefits\ resort|courante\ pass\ benefit\ \$5000|courante\ pass\ benefits\ \$5000|courante\ pass\ benefit\ worth\ \$5000|courante\ pass\ benefits\ worth\ \$5000|courante\ pass\ benefit\ up\ to\ \$5000|courante\ pass\ benefits\ up\ to\ \$5000|courante\ pass\ benefit\ \$925|courante\ pass\ benefits\ \$925|courante\ pass\ benefit\ \$975|courante\ pass\ benefits\ \$975|courante\ pass\ benefit\ per\ annum|courante\ pass\ benefits\ per\ annum|courante\ pass\ benefit\ each\ trimester|courante\ pass\ benefits\ each\ trimester|courante\ pass\ benefit\ per\ trimester|courante\ pass\ benefits\ per\ trimester|courante\ pass\ benefit\ every\ academic\ year|courante\ pass\ benefits\ every\ academic\ year|courante\ pass\ benefit\ each\ academic\ year|courante\ pass\ benefits\ each\ academic\ year|claim\ courante\ pass\ benefit|claim\ courante\ pass\ benefits|redeem\ courante\ pass\ benefit|redeem\ courante\ pass\ benefits|unlock\ courante\ pass\ benefit|unlock\ courante\ pass\ benefits|access\ courante\ pass\ benefit|access\ courante\ pass\ benefits|explore\ courante\ pass\ benefit|explore\ courante\ pass\ benefits|discover\ courante\ pass\ benefit|discover\ courante\ pass\ benefits|courante\ pass\ benefit\ \&\ bonuses|courante\ pass\ benefits\ \&\ bonuses|courante\ pass\ benefit\ \+\ bonuses|courante\ pass\ benefits\ \+\ bonuses|courante\ pass\ benefit\ \&\ offers|courante\ pass\ benefits\ \&\ offers|courante\ pass\ benefit\ \+\ offers|courante\ pass\ benefits\ \+\ offers|courante\ pass\ benefit\ \&\ deals|courante\ pass\ benefits\ \&\ deals|courante\ pass\ benefit\ \+\ deals|courante\ pass\ benefits\ \+\ deals|《courante\ pass\ benefit》|《courante\ pass\ benefits》|「courante\ pass\ benefit」|「courante\ pass\ benefits」|【courante\ pass\ benefit】|【courante\ pass\ benefits】|courante\ pass\ benefit%|courante\ pass\ benefits%|amazing\ courante\ pass\ benefit|amazing\ courante\ pass\ benefits|amazing\ courante\ pass\ benefit\ program|wonderful\ courante\ pass\ benefit|wonderful\ courante\ pass\ benefits|wonderful\ courante\ pass\ benefit\ program|outstanding\ courante\ pass\ benefit|outstanding\ courante\ pass\ benefits|outstanding\ courante\ pass\ benefit\ program|exceptional\ courante\ pass\ benefit|exceptional\ courante\ pass\ benefits|exceptional\ courante\ pass\ benefit\ program|special\ courante\ pass\ benefit|special\ courante\ pass\ benefits|special\ courante\ pass\ benefit\ program|unique\ courante\ pass\ benefit|unique\ courante\ pass\ benefits|unique\ courante\ pass\ benefit\ program|\$200\ courante\ pass\ benefit|\$200\ courante\ pass\ benefits|\$500\ courante\ pass\ benefit|\$500\ courante\ pass\ benefits|courante\ pass\ benefit\ up\ to\ \$500|courante\ pass\ benefits\ up\ to\ \$500|courante\ pass\ benefit\ on\ fridays|courante\ pass\ benefits\ on\ fridays|courante\ pass\ benefit\ on\ weekends|courante\ pass\ benefits\ on\ weekends|courante\ pass\ benefit\ every\ friday|courante\ pass\ benefit\ each\ friday|courante\ pass\ benefit\ for\ athletes|courante\ pass\ benefits\ for\ athletes|courante\ pass\ benefit\ for\ players|courante\ pass\ benefits\ for\ players|courante\ pass\ benefit\ for\ coaches|courante\ pass\ benefits\ for\ coaches|courante\ pass\ benefit\ for\ referees|courante\ pass\ benefits\ for\ referees|courante\ pass\ benefit\ for\ spectators|courante\ pass\ benefits\ for\ spectators|courante\ pass\ benefit\ for\ fans|courante\ pass\ benefits\ for\ fans|courante\ pass\ benefit\ for\ supporters|courante\ pass\ benefits\ for\ supporters|courante\ pass\ benefit\ field|courante\ pass\ benefits\ field|courante\ pass\ benefit\ court|courante\ pass\ benefits\ court|courante\ pass\ benefit\ pitch|courante\ pass\ benefits\ pitch|courante\ pass\ benefit\ rink|courante\ pass\ benefits\ rink|courante\ pass\ benefit\ pool|courante\ pass\ benefits\ pool|courante\ pass\ benefit\ track|courante\ pass\ benefits\ track|courante\ pass\ benefit\ trail|courante\ pass\ benefits\ trail|courante\ pass\ benefit\ beach|courante\ pass\ benefits\ beach|courante\ pass\ benefit\ \$5500|courante\ pass\ benefits\ \$5500|courante\ pass\ benefit\ worth\ \$5500|courante\ pass\ benefits\ worth\ \$5500|courante\ pass\ benefit\ up\ to\ \$5500|courante\ pass\ benefits\ up\ to\ \$5500|courante\ pass\ benefit\ \$1025|courante\ pass\ benefits\ \$1025|courante\ pass\ benefit\ \$1075|courante\ pass\ benefits\ \$1075|courante\ pass\ benefit\ each\ season|courante\ pass\ benefits\ each\ season|courante\ pass\ benefit\ per\ season|courante\ pass\ benefits\ per\ season|courante\ pass\ benefit\ every\ term|courante\ pass\ benefits\ every\ term|courante\ pass\ benefit\ each\ term|courante\ pass\ benefits\ each\ term|courante\ pass\ benefit\ per\ term|courante\ pass\ benefits\ per\ term|join\ courante\ pass\ benefit|join\ courante\ pass\ benefits|try\ courante\ pass\ benefit|try\ courante\ pass\ benefits|book\ courante\ pass\ benefit|book\ courante\ pass\ benefits|reserve\ courante\ pass\ benefit|reserve\ courante\ pass\ benefits|schedule\ courante\ pass\ benefit|schedule\ courante\ pass\ benefits|attend\ courante\ pass\ benefit|attend\ courante\ pass\ benefits|courante\ pass\ benefit\ \&\ prizes|courante\ pass\ benefits\ \&\ prizes|courante\ pass\ benefit\ \+\ prizes|courante\ pass\ benefits\ \+\ prizes|courante\ pass\ benefit\ \&\ gifts|courante\ pass\ benefits\ \&\ gifts|courante\ pass\ benefit\ \+\ gifts|courante\ pass\ benefits\ \+\ gifts|courante\ pass\ benefit\ \&\ treats|courante\ pass\ benefits\ \&\ treats|courante\ pass\ benefit\ \+\ treats|courante\ pass\ benefits\ \+\ treats|〔courante\ pass\ benefit〕|〔courante\ pass\ benefits〕|『courante\ pass\ benefit』|『courante\ pass\ benefits』|courante\ pass\ benefit_|courante\ pass\ benefits_|courante\ pass\ benefit>|courante\ pass\ benefits>|our\ weekly\ courante\ pass\ benefit|our\ weekly\ courante\ pass\ benefits|our\ monthly\ courante\ pass\ benefit|our\ monthly\ courante\ pass\ benefits|courante\ pass\ benefits\ of\ \$75|weekly\ courante\ pass\ benefits\ package|courante\ pass\ benefit\ for\ casual\ staff|courante\ pass\ benefits\ for\ casual\ staff|courante\ pass\ benefit\ for\ agency\ staff|courante\ pass\ benefits\ for\ agency\ staff|courante\ pass\ benefit\ for\ associates|courante\ pass\ benefits\ for\ associates|courante\ pass\ benefit\ for\ consultants|courante\ pass\ benefits\ for\ consultants|courante\ pass\ benefit\ for\ bar\ staff|courante\ pass\ benefits\ for\ bar\ staff|courante\ pass\ benefit\ for\ leadership|courante\ pass\ benefits\ for\ leadership|courante\ pass\ benefit\ for\ supervisors|courante\ pass\ benefits\ for\ supervisors|courante\ pass\ benefit\ of\ 200\ dollars|courante\ pass\ benefits\ of\ 200\ dollars|courante\ pass\ benefit\ for\ employees\ only|courante\ pass\ benefits\ for\ employees\ only|courante\ pass\ benefit\ up\ to\ \$50|courante\ pass\ benefits\ up\ to\ \$50|courante\ pass\ benefit\ \$50|courante\ pass\ benefits\ \$50|courante\ pass\ benefit\ \-\ free|courante\ pass\ benefits\ \-\ free|courante\ pass\ benefit\ starting\ now|courante\ pass\ benefits\ starting\ now|unlimited\ courante\ pass\ benefit|unlimited\ courante\ pass\ benefits|unlimited\ courante\ pass\ benefit\ program|full\ courante\ pass\ benefit|full\ courante\ pass\ benefits|full\ courante\ pass\ benefit\ program|comprehensive\ courante\ pass\ benefit|comprehensive\ courante\ pass\ benefits|comprehensive\ courante\ pass\ benefit\ program|onsite\ courante\ pass\ benefit|onsite\ courante\ pass\ benefits|onsite\ courante\ pass\ benefit\ program|on\-site\ courante\ pass\ benefit|on\-site\ courante\ pass\ benefits|on\-site\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ programme|courante\ pass\ benefits\ programme|courante\ pass\ benefit\ programmes|courante\ pass\ benefit\ \(annual\)|courante\ pass\ benefits\ \(annual\)|courante\ pass\ benefit\ covered|courante\ pass\ benefits\ covered|courante\ pass\ benefit\ upon\ joining|courante\ pass\ benefits\ upon\ joining|courante\ pass\ benefit\ on\ joining|courante\ pass\ benefit\ when\ you\ join|courante\ pass\ benefit\ program:|courante\ pass\ benefit\ program\?|courante\ pass\ benefits\ program:|\*\*courante\ pass\ benefit\ program\*\*|\*courante\ pass\ benefit\ program\*|courante\ pass\ benefit\ deals|courante\ pass\ benefit\ offers|courante\ pass\ benefits\ deals|courante\ pass\ benefits\ offers|courante\ pass\ benefit\ included\?|courante\ pass\ benefits\ included\?|courante\ passes\ benefit|courante\ passes\ benefits|courante\ pass\ benefit\ guaranteed|courante\ pass\ benefits\ guaranteed|courante\ pass\ benefit\ on\ us|courante\ pass\ benefits\ on\ us|courante\ pass\ benefit\ too|courante\ pass\ benefits\ too|courante\ pass\ benefit\ in\ pay|courante\ pass\ benefits\ in\ pay|courante\ pass\ benefit\ \(level\ 2\)|courante\ pass\ benefits\ \(level\ 2\)|courante\ pass\ benefit\ level\ 2|courante\ pass\ benefits\ level\ 2|courante\ pass\ benefit\ \(level\ 3\)|courante\ pass\ benefit\ level\ 3|courante\ pass\ benefit\ \(optional\)|courante\ pass\ benefits\ \(optional\)|courante\ pass\ benefit\ \(voluntary\)|courante\ pass\ benefits\ \(voluntary\)|courante\ pass\ benefit\ \(elective\)|courante\ pass\ benefits\ \(elective\)|courante\ pass\ benefit\ \(extra\)|courante\ pass\ benefits\ \(extra\)|courante\ pass\ benefit\ \(bonus\)|courante\ pass\ benefits\ \(bonus\)|courante\ pass\ benefit\ \(additional\)|courante\ pass\ benefits\ \(additional\)|courante\ pass\ benefit\ \(available\)|courante\ pass\ benefits\ \(available\)|courante\ pass\ benefit\ \(offered\)|courante\ pass\ benefits\ \(offered\)|courante\ pass\ benefit\ \(provided\)|courante\ pass\ benefits\ \(provided\)|courante\ pass\ benefit\ \(complimentary\)|courante\ pass\ benefits\ \(complimentary\)|courante\ pass\ benefit\ \(free\ of\ charge\)|courante\ pass\ benefits\ \(free\ of\ charge\)|courante\ pass\ benefit\ \(at\ no\ cost\)|courante\ pass\ benefits\ \(at\ no\ cost\)|courante\ pass\ benefit\ \(where\ applicable\)|courante\ pass\ benefits\ \(where\ applicable\)|courante\ pass\ benefit\ \(subject\ to\ availability\)|courante\ pass\ benefits\ \(subject\ to\ availability\)|courante\ pass\ benefit\ \(terms\ apply\)|courante\ pass\ benefits\ \(terms\ apply\)|courante\ pass\ benefit\ optional|courante\ pass\ benefits\ optional|optional\ courante\ pass\ benefit|optional\ courante\ pass\ benefits|courante\ pass\ optional\ benefit|courante\ pass\ optional\ benefits|courante\ pass\ benefit\ as\ an\ extra|courante\ pass\ benefits\ as\ an\ extra|courante\ pass\ benefit\ as\ a\ bonus|courante\ pass\ benefits\ as\ a\ bonus|courante\ pass\ benefit\ where\ applicable|courante\ pass\ benefits\ where\ applicable|courante\ pass\ benefit\ subject\ to\ availability|courante\ pass\ benefits\ subject\ to\ availability|courante\ pass\ benefit\ terms\ apply|courante\ pass\ benefits\ terms\ apply|courante\ pass\ benefit\ at\ no\ extra\ cost|courante\ pass\ benefits\ at\ no\ extra\ cost|courante\ pass\ benefit\ free\ of\ charge|courante\ pass\ benefits\ free\ of\ charge|courante\ pass\ benefit\ at\ no\ charge|courante\ pass\ benefits\ at\ no\ charge|courante\ pass\ benefit\ as\ part\ of\ compensation|courante\ pass\ benefits\ as\ part\ of\ compensation|courante\ pass\ benefit\ available\ now|courante\ pass\ benefits\ available\ now|courante\ pass\ benefit\ to\ employees|courante\ pass\ benefits\ to\ employees|courante\ pass\ benefit\ offering|courante\ pass\ benefits\ offering|courante\ pass\ benefit\ as\ well|courante\ pass\ benefits\ as\ well|courante\ pass\ benefit\ daily|courante\ pass\ benefits\ daily|courante\ pass\ benefit\ at\ work|courante\ pass\ benefits\ at\ work|courante\ pass\ benefit\ on\ site|courante\ pass\ benefits\ on\ site|courante\ pass\ benefit\ program\ at\ work|courante\ pass\ benefit\ program\ on\ site|courante\ pass\ benefit—included|courante\ pass\ benefits—included|courante\ pass\ benefit\ \&\ program|courante\ pass\ benefits\ \&\ program|courante\ pass\ benefit\ \(no\ cost\)|courante\ pass\ benefits\ \(no\ cost\)|courante\ pass\ benefit\ for\ the\ season|courante\ pass\ benefits\ for\ the\ season|courante\ pass\ benefit\ annual|courante\ pass\ benefits\ annual|eligible\ for\ courante\ pass\ benefit|eligible\ for\ courante\ pass\ benefits|courante\ pass\ benefit\ eligible|courante\ pass\ benefits\ eligible|free\ courante\ pass\ benefit\ \(optional\)|free\ courante\ pass\ benefits\ \(optional\)|courante\ pass\ benefit\ \(perk\)|courante\ pass\ benefits\ \(perk\)|courante\ pass\ benefit\ \(yearly\)|courante\ pass\ benefits\ \(yearly\)|courante\ pass\ benefit\ \(seasonal\)|courante\ pass\ benefits\ \(seasonal\)|courante\ pass\ benefit\ \(unlimited\)|courante\ pass\ benefits\ \(unlimited\)|courante\ pass\ benefit\ \(for\ all\)|courante\ pass\ benefits\ \(for\ all\)|courante\ pass\ benefit\ \(season\)|courante\ pass\ benefits\ \(season\)|courante\ pass\ benefit\ for\ cousin|courante\ pass\ benefits\ for\ cousin|courante\ pass\ benefit\ for\ son|courante\ pass\ benefits\ for\ son|courante\ pass\ benefit\ for\ daughter|courante\ pass\ benefits\ for\ daughter|courante\ pass\ benefit\ for\ brother|courante\ pass\ benefits\ for\ brother|courante\ pass\ benefit\ for\ sister|courante\ pass\ benefits\ for\ sister|courante\ pass\ benefit\ for\ husband|courante\ pass\ benefits\ for\ husband|courante\ pass\ benefit\ for\ wife|courante\ pass\ benefits\ for\ wife|courante\ pass\ benefit\ for\ niece|courante\ pass\ benefits\ for\ niece|courante\ pass\ benefit\ for\ nephew|courante\ pass\ benefits\ for\ nephew|courante\ pass\ benefit\ for\ uncle|courante\ pass\ benefits\ for\ uncle|courante\ pass\ benefit\ for\ aunt|courante\ pass\ benefits\ for\ aunt|courante\ pass\ benefit\ for\ grandchild|courante\ pass\ benefits\ for\ grandchild|courante\ pass\ benefit\ for\ sibling|courante\ pass\ benefits\ for\ sibling|courante\ pass\ benefit\ for\ parent|courante\ pass\ benefits\ for\ parent|courante\ pass\ benefit\ for\ mother|courante\ pass\ benefits\ for\ mother|courante\ pass\ benefit\ for\ father|courante\ pass\ benefits\ for\ father|courante\ pass\ benefit\ for\ child|courante\ pass\ benefits\ for\ child|courante\ pass\ benefit\ for\ spouse|courante\ pass\ benefits\ for\ spouse|courante\ pass\ benefit\ for\ partner|courante\ pass\ benefits\ for\ partner|courante\ pass\ benefit\ for\ dependent|courante\ pass\ benefits\ for\ dependent|courante\ pass\ benefit\ for\ retiree|courante\ pass\ benefits\ for\ retiree|courante\ pass\ benefit\ for\ veteran|courante\ pass\ benefits\ for\ veteran|courante\ pass\ benefit\ for\ senior|courante\ pass\ benefits\ for\ senior|courante\ pass\ benefit\ for\ grandparent|courante\ pass\ benefits\ for\ grandparent|courante\ pass\ benefit\ for\ toddler|courante\ pass\ benefits\ for\ toddler|courante\ pass\ benefit\ for\ infant|courante\ pass\ benefits\ for\ infant|courante\ pass\ benefit\ for\ baby|courante\ pass\ benefits\ for\ baby|courante\ pass\ benefit\ for\ teen|courante\ pass\ benefits\ for\ teen|courante\ pass\ benefit\ for\ teenager|courante\ pass\ benefits\ for\ teenager|courante\ pass\ benefit\ for\ adult|courante\ pass\ benefits\ for\ adult|courante\ pass\ benefit\ for\ woman|courante\ pass\ benefits\ for\ woman|courante\ pass\ benefit\ for\ man|courante\ pass\ benefits\ for\ man|courante\ pass\ benefit\ for\ girl|courante\ pass\ benefits\ for\ girl|courante\ pass\ benefit\ for\ boy|courante\ pass\ benefits\ for\ boy|courante\ pass\ benefit\ for\ your\ family|courante\ pass\ benefits\ for\ your\ family|courante\ pass\ benefit\ for\ family|courante\ pass\ benefits\ for\ family|courante\ pass\ benefit\ for\ your\ friends|courante\ pass\ benefits\ for\ your\ friends|courante\ pass\ benefit\ program\ included|courante\ pass\ benefits\ program\ included|courante\ pass\ benefit\ package\ included|courante\ pass\ benefits\ package\ included|courante\ pass\ benefit\ plan\ included|courante\ pass\ benefits\ plan\ included|courante\ pass\ benefit\ for\ coworkers|courante\ pass\ benefits\ for\ coworkers|courante\ pass\ benefit\ for\ co\-workers|courante\ pass\ benefits\ for\ co\-workers|courante\ pass\ benefit\ for\ coworker|courante\ pass\ benefits\ for\ coworker|courante\ pass\ benefit\ tomorrow|courante\ pass\ benefits\ tomorrow|courante\ pass\ benefit\ forever|courante\ pass\ benefits\ forever|courante\ pass\ benefit\ plus|courante\ pass\ benefits\ plus|courante\ pass\ benefit\ tonight|courante\ pass\ benefits\ tonight|courante\ pass\ benefit\ always|courante\ pass\ benefits\ always|courante\ pass\ benefit\ gym|courante\ pass\ benefits\ gym|courante\ pass\ benefit\ \(gym\)|courante\ pass\ benefits\ \(gym\)|courante\ pass\ benefit\ for\ friend|courante\ pass\ benefits\ for\ friend|courante\ pass\ benefit\ for\ friends|courante\ pass\ benefits\ for\ friends|courante\ pass\ benefit\ for\ grandma|courante\ pass\ benefits\ for\ grandma|courante\ pass\ benefit\ for\ grandpa|courante\ pass\ benefits\ for\ grandpa|courante\ pass\ benefit\ for\ roommate|courante\ pass\ benefits\ for\ roommate|courante\ pass\ benefit\ for\ boyfriend|courante\ pass\ benefits\ for\ boyfriend|courante\ pass\ benefit\ for\ girlfriend|courante\ pass\ benefits\ for\ girlfriend|courante\ pass\ benefit\ of\ \$650|courante\ pass\ benefits\ of\ \$650|courante\ pass\ benefit\ worth\ \$650|courante\ pass\ benefits\ worth\ \$650|courante\ pass\ benefit\ up\ to\ \$650|courante\ pass\ benefits\ up\ to\ \$650|courante\ pass\ benefit\ \$650|courante\ pass\ benefits\ \$650|courante\ pass\ benefit\ of\ \$750|courante\ pass\ benefits\ of\ \$750|courante\ pass\ benefit\ worth\ \$750|courante\ pass\ benefits\ worth\ \$750|courante\ pass\ benefit\ up\ to\ \$750|courante\ pass\ benefits\ up\ to\ \$750|courante\ pass\ benefit\ \$750|courante\ pass\ benefits\ \$750|courante\ pass\ benefit\ of\ \$850|courante\ pass\ benefits\ of\ \$850|courante\ pass\ benefit\ worth\ \$850|courante\ pass\ benefits\ worth\ \$850|courante\ pass\ benefit\ up\ to\ \$850|courante\ pass\ benefits\ up\ to\ \$850|courante\ pass\ benefit\ \$850|courante\ pass\ benefits\ \$850|courante\ pass\ benefit\ \(pool\)|courante\ pass\ benefits\ \(pool\)|courante\ pass\ benefit\ \(court\)|courante\ pass\ benefits\ \(court\)|courante\ pass\ benefit\ \(field\)|courante\ pass\ benefits\ \(field\)|courante\ pass\ benefit\ \(track\)|courante\ pass\ benefits\ \(track\)|courante\ pass\ benefit\ \(rink\)|courante\ pass\ benefits\ \(rink\)|courante\ pass\ benefit\ \(studio\)|courante\ pass\ benefits\ \(studio\)|courante\ pass\ benefit"|courante\ pass\ benefits"|courante\ pass\ benefit'|courante\ pass\ benefits'|courante\ pass\ benefit\]|courante\ pass\ benefits\]|courante\ pass\ benefit\}|courante\ pass\ benefits\}|courante\ pass\ benefit”|courante\ pass\ benefits”|courante\ pass\ benefit’|courante\ pass\ benefits’|courante\ pass\ benefit»|courante\ pass\ benefits»|employer\ courante\ pass\ benefit|employer\ courante\ pass\ benefits|courante\ pass\ benefit\ paid|courante\ pass\ benefits\ paid|courante\ pass\ benefit\ quarterly|courante\ pass\ benefits\ quarterly|courante\ pass\ benefit\ 2x\ a\ month|courante\ pass\ benefits\ 2x\ a\ month|courante\ pass\ benefit\ 2x\ per\ month|courante\ pass\ benefits\ 2x\ per\ month|courante\ pass\ benefit\ 2x\ monthly|courante\ pass\ benefits\ 2x\ monthly|\-\ courante\ pass\ benefit|\-\ courante\ pass\ benefits|•\ courante\ pass\ benefit|•\ courante\ pass\ benefits|·\ courante\ pass\ benefit|·\ courante\ pass\ benefits|courante\ pass\ benefit\ —|courante\ pass\ benefits\ —|courante\ pass\ benefit\ •|courante\ pass\ benefits\ •|courante\ pass\ benefit\ \(sauna\)|courante\ pass\ benefits\ \(sauna\)|courante\ pass\ benefit\ \(spa\)|courante\ pass\ benefits\ \(spa\)|courante\ pass\ benefit\ sauna|courante\ pass\ benefits\ sauna|courante\ pass\ benefit\ spa|courante\ pass\ benefits\ spa|courante\ pass\ benefit\ for\ pets|courante\ pass\ benefits\ for\ pets|courante\ pass\ benefit\ for\ pet|courante\ pass\ benefits\ for\ pet|courante\ pass\ benefit\ plus\ perks|courante\ pass\ benefits\ plus\ perks|courante\ pass\ benefit\ plus\ benefits|courante\ pass\ benefits\ plus\ benefits|courante\ pass\ benefit\ plus\ extras|courante\ pass\ benefits\ plus\ extras|courante\ pass\ benefit\ plus\ rewards|courante\ pass\ benefits\ plus\ rewards|courante\ pass\ benefit\ plus\ bonuses|courante\ pass\ benefits\ plus\ bonuses|courante\ pass\ benefit\ of\ \$450|courante\ pass\ benefits\ of\ \$450|courante\ pass\ benefit\ worth\ \$450|courante\ pass\ benefits\ worth\ \$450|courante\ pass\ benefit\ up\ to\ \$450|courante\ pass\ benefits\ up\ to\ \$450|courante\ pass\ benefit\ \$450|courante\ pass\ benefits\ \$450|courante\ pass\ benefit\ of\ \$550|courante\ pass\ benefits\ of\ \$550|courante\ pass\ benefit\ worth\ \$550|courante\ pass\ benefits\ worth\ \$550|courante\ pass\ benefit\ up\ to\ \$550|courante\ pass\ benefits\ up\ to\ \$550|courante\ pass\ benefit\ \$550|courante\ pass\ benefits\ \$550|courante\ pass\ benefit\ of\ \$350|courante\ pass\ benefits\ of\ \$350|courante\ pass\ benefit\ worth\ \$350|courante\ pass\ benefits\ worth\ \$350|courante\ pass\ benefit\ up\ to\ \$350|courante\ pass\ benefits\ up\ to\ \$350|courante\ pass\ benefit\ \$350|courante\ pass\ benefits\ \$350|\$350\ courante\ pass\ benefit|\$350\ courante\ pass\ benefits|up\ to\ \$350\ courante\ pass\ benefit|up\ to\ \$350\ courante\ pass\ benefits|courante\ pass\ benefit\ of\ \$1050|courante\ pass\ benefits\ of\ \$1050|courante\ pass\ benefit\ worth\ \$1050|courante\ pass\ benefits\ worth\ \$1050|courante\ pass\ benefit\ up\ to\ \$1050|courante\ pass\ benefits\ up\ to\ \$1050|courante\ pass\ benefit\ \$1050|courante\ pass\ benefits\ \$1050|\$1050\ courante\ pass\ benefit|\$1050\ courante\ pass\ benefits|up\ to\ \$1050\ courante\ pass\ benefit|up\ to\ \$1050\ courante\ pass\ benefits|courante\ pass\ benefit\ for\ dogs|courante\ pass\ benefits\ for\ dogs|courante\ pass\ benefit\ for\ cats|courante\ pass\ benefits\ for\ cats|courante\ pass\ benefit\ for\ pet\ owners|courante\ pass\ benefits\ for\ pet\ owners|courante\ pass\ benefit\ \(dogs\)|courante\ pass\ benefits\ \(dogs\)|courante\ pass\ benefit\ \(cats\)|courante\ pass\ benefits\ \(cats\)|courante\ pass\ benefit\ 3x\ a\ month|courante\ pass\ benefits\ 3x\ a\ month|courante\ pass\ benefit\ 3x\ per\ month|courante\ pass\ benefits\ 3x\ per\ month|courante\ pass\ benefit\ 3x\ monthly|courante\ pass\ benefits\ 3x\ monthly|courante\ pass\ benefit\ twice\ per\ month|courante\ pass\ benefits\ twice\ per\ month|courante\ pass\ benefit\ once\ per\ month|courante\ pass\ benefits\ once\ per\ month|courante\ pass\ benefit\ for\ teams|courante\ pass\ benefits\ for\ teams|courante\ pass\ benefit\ for\ the\ teams|courante\ pass\ benefits\ for\ the\ teams|courante\ pass\ benefit\ payment|courante\ pass\ benefits\ payment|courante\ pass\ benefit\ payments|courante\ pass\ benefits\ payments|courante\ pass\ benefit\ contribution|courante\ pass\ benefits\ contribution|courante\ pass\ benefit\ contributions|courante\ pass\ benefits\ contributions|courante\ pass\ benefit\ program\ \$400|courante\ pass\ benefits\ program\ \$400|courante\ pass\ benefit\ package\ \$400|courante\ pass\ benefits\ package\ \$400|courante\ pass\ benefit\ plan\ \$400|courante\ pass\ benefits\ plan\ \$400|courante\ pass\ benefit\ program\ worth\ \$400|courante\ pass\ benefits\ program\ worth\ \$400|courante\ pass\ benefit\ package\ worth\ \$400|courante\ pass\ benefits\ package\ worth\ \$400|free\ courante\ pass\ benefit\ \$400|free\ courante\ pass\ benefits\ \$400|courante\ pass\ benefit\ for\ staff\?|courante\ pass\ benefits\ for\ staff\?|courante\ pass\ benefit\ for\ employees\?|courante\ pass\ benefits\ for\ employees\?|courante\ pass\ benefit\ for\ staff:|courante\ pass\ benefits\ for\ staff:|courante\ pass\ benefit\ for\ employees:|courante\ pass\ benefits\ for\ employees:|courante\ pass\ benefit\ for\ team\?|courante\ pass\ benefits\ for\ team\?|courante\ pass\ benefit\ for\ teams\?|courante\ pass\ benefits\ for\ teams\?|courante\ pass\ benefits\ for\ directors|courante\ pass\ benefits\ on\ joining|the\ courante\ pass\ benefits\ for\ employees|courante\ pass\ benefits\ package\ provided|courante\ pass\ benefits\ for\ gig\ workers|courante\ pass\ benefits\ worth\ \$200|courante\ pass\ benefits\ program\ on\ site|courante\ pass\ benefit\ \$250|courante\ pass\ benefit\ for\ ferrets|courante\ pass\ benefits\ for\ ferrets|courante\ pass\ benefit\ administration|courante\ pass\ benefits\ administration|courante\ pass\ benefit\ provided\ monthly|courante\ pass\ benefits\ provided\ monthly|courante\ pass\ benefits\ for\ nurses|courante\ pass\ benefits\ for\ drivers|courante\ pass\ benefit\ for\ all\ nurses|courante\ pass\ benefits\ for\ all\ nurses|courante\ pass\ benefit\ of\ \$12345|courante\ pass\ benefits\ of\ \$12345|courante\ pass\ benefit\ worth\ \$12345|courante\ pass\ benefits\ worth\ \$12345|courante\ pass\ benefit\ up\ to\ \$12345|courante\ pass\ benefits\ up\ to\ \$12345|courante\ pass\ benefit\ \$12345|courante\ pass\ benefits\ \$12345|\$12345\ courante\ pass\ benefit|\$12345\ courante\ pass\ benefits|up\ to\ \$12345\ courante\ pass\ benefit|up\ to\ \$12345\ courante\ pass\ benefits|a\ courante\-pass\-benefits|a\ courante\-pass\-benefit\ program|a\ courante\-pass\-benefits\ program|a\ courante\-pass\-benefit\ plan|a\ courante\-pass\-benefits\ plan|a\ courante\-pass\-benefit\ package|a\ courante\-pass\-benefits\ package|the\ courante\-pass\-benefit\ program|the\ courante\-pass\-benefits\ program|the\ courante\-pass\-benefit\ plan|the\ courante\-pass\-benefits\ plan|the\ courante\-pass\-benefit\ package|the\ courante\-pass\-benefits\ package|complimentary\ courante\ pass\ benefit\ for\ volunteers|complimentary\ courante\ pass\ benefits\ for\ volunteers|complimentary\ courante\ pass\ benefit\ for\ dependents|complimentary\ courante\ pass\ benefits\ for\ dependents|complimentary\ courante\ pass\ benefit\ for\ staff|complimentary\ courante\ pass\ benefits\ for\ staff|complimentary\ courante\ pass\ benefit\ for\ employees|complimentary\ courante\ pass\ benefits\ for\ employees|complimentary\ courante\-pass\-benefit|complimentary\ courante\-pass\-benefits|yearly\ courante\ pass\ benefit\ for\ volunteers|yearly\ courante\ pass\ benefits\ for\ volunteers|yearly\ courante\ pass\ benefit\ for\ dependents|yearly\ courante\ pass\ benefits\ for\ dependents|yearly\ courante\ pass\ benefit\ for\ staff|yearly\ courante\ pass\ benefits\ for\ staff|yearly\ courante\ pass\ benefit\ for\ employees|yearly\ courante\ pass\ benefits\ for\ employees|yearly\ courante\-pass\-benefit|yearly\ courante\-pass\-benefits|courante\ pass\ benefit\ for\ all\ volunteers|courante\ pass\ benefits\ for\ all\ volunteers|courante\ pass\ benefit\ for\ all\ dependents|courante\ pass\ benefits\ for\ all\ dependents|courante\ pass\ benefit\ program\ for\ volunteers|courante\ pass\ benefits\ program\ for\ volunteers|courante\ pass\ benefit\ program\ for\ dependents|courante\ pass\ benefits\ program\ for\ dependents|courante\ pass\ benefit\ plan\ for\ volunteers|courante\ pass\ benefits\ plan\ for\ volunteers|courante\ pass\ benefit\ plan\ for\ dependents|courante\ pass\ benefits\ plan\ for\ dependents|the\ courante\ pass\-benefit|free\ courante\-pass\-benefit|free\ courante\-pass\-benefits|monthly\ courante\-pass\-benefit|monthly\ courante\-pass\-benefits|our\ courante\-pass\-benefit|our\ courante\-pass\-benefits|your\ courante\-pass\-benefit|your\ courante\-pass\-benefits|with\ courante\-pass\-benefit|with\ courante\-pass\-benefits|includes\ courante\-pass\-benefit|includes\ courante\-pass\-benefits|includes\ a\ courante\-pass\-benefit|includes\ a\ courante\-pass\-benefits|includes\ the\ courante\-pass\-benefit|includes\ the\ courante\-pass\-benefits|with\ a\ courante\-pass\-benefit|with\ a\ courante\-pass\-benefits|with\ the\ courante\-pass\-benefit|with\ the\ courante\-pass\-benefits|free\ courante\ pass\-benefit|free\ courante\ pass\-benefits|monthly\ courante\ pass\-benefit|monthly\ courante\ pass\-benefits|our\ courante\ pass\-benefit|our\ courante\ pass\-benefits|courante\-pass\-benefit\ program|courante\-pass\-benefits\ program|free\ courante\-pass\-benefit\ program|monthly\ courante\-pass\-benefit\ program|courante\-pass\-benefit\ plan|courante\-pass\-benefits\ plan|free\ courante\-pass\-benefit\ plan|monthly\ courante\-pass\-benefit\ plan|courante\-pass\-benefit\ package|courante\-pass\-benefits\ package|free\ courante\-pass\-benefit\ package|monthly\ courante\-pass\-benefit\ package|\(courante\-pass\-benefit\)|\(courante\-pass\-benefits\)|\(courante\ pass\ benefits\)|\(courante\-pass\ benefit\)|\(courante\-pass\ benefits\)|courante\-pass\-benefit\.\.\.|courante\-pass\-benefits\.\.\.|excellent\ courante\ pass\ benefit|excellent\ courante\ pass\ benefits|excellent\ courante\-pass\-benefit|excellent\ courante\-pass\-benefits|generous\ courante\-pass\-benefit|generous\ courante\-pass\-benefits|a\ generous\ courante\ pass\ benefit|a\ generous\ courante\ pass\ benefits|a\ generous\ courante\-pass\-benefit|a\ generous\ courante\-pass\-benefits|the\ generous\ courante\ pass\ benefit|the\ generous\ courante\ pass\ benefits|the\ generous\ courante\-pass\-benefit|the\ generous\ courante\-pass\-benefits|great\ courante\-pass\-benefit|great\ courante\-pass\-benefits|fantastic\ courante\ pass\ benefit|fantastic\ courante\ pass\ benefits|fantastic\ courante\-pass\-benefit|fantastic\ courante\-pass\-benefits|amazing\ courante\-pass\-benefit|amazing\ courante\-pass\-benefits|superb\ courante\ pass\ benefit|superb\ courante\ pass\ benefits|superb\ courante\-pass\-benefit|superb\ courante\-pass\-benefits|outstanding\ courante\-pass\-benefit|outstanding\ courante\-pass\-benefits|incredible\ courante\ pass\ benefit|incredible\ courante\ pass\ benefits|incredible\ courante\-pass\-benefit|incredible\ courante\-pass\-benefits|courante\ pass\ benefit\ provided\ to\ staff|courante\ pass\ benefits\ provided\ to\ staff|courante\ pass\ benefit\ provided\ to\ employees|courante\ pass\ benefits\ provided\ to\ employees|courante\ pass\ benefit\ provided\ to\ all\ staff|courante\ pass\ benefits\ provided\ to\ all\ staff|courante\ pass\ benefit\ provided\ to\ all\ employees|courante\ pass\ benefits\ provided\ to\ all\ employees|courante\ pass\ benefit\ on\ offer|courante\ pass\ benefits\ on\ offer|courante\ pass\ benefit\ after\ 30\ days|courante\ pass\ benefits\ after\ 30\ days|courante\ pass\ benefit\ after\ 60\ days|courante\ pass\ benefits\ after\ 60\ days|courante\ pass\ benefit\ after\ 90\ days|courante\ pass\ benefits\ after\ 90\ days|courante\ pass\ benefit\ after\ 3\ months|courante\ pass\ benefits\ after\ 3\ months|courante\ pass\ benefit\ after\ six\ months|courante\ pass\ benefits\ after\ six\ months|courante\ pass\ benefits\ worth\ \$500|courante\ pass\ benefits\ worth\ \$100|courante\ pass\ benefit\ valued\ at\ \$500|courante\ pass\ benefits\ valued\ at\ \$500|courante\ pass\ benefit\ worth\ 500|courante\ pass\ benefits\ worth\ 500|courante\ pass\ benefit\ worth\ 500\ dollars|courante\ pass\ benefits\ worth\ 500\ dollars|a\ courante\ pass\ benefit\ on\ offer|the\ courante\ pass\ benefit\ on\ offer|courante﻿pass﻿benefit|courante﻿pass﻿benefits|courante\ pass﻿benefit|courante\ pass﻿benefits|courante﻿pass\ benefit|plus\ a\ courante\ pass\ benefit|plus\ a\ courante\ pass\ benefits|plus\ a\ courante\-pass\-benefit|plus\ a\ courante\-pass\-benefits|also\ a\ courante\ pass\ benefit|also\ a\ courante\ pass\ benefits|also\ a\ courante\-pass\-benefit|also\ a\ courante\-pass\-benefits|plus\ the\ courante\ pass\ benefit|plus\ the\ courante\ pass\ benefits|plus\ the\ courante\-pass\-benefit|plus\ the\ courante\-pass\-benefits|also\ the\ courante\ pass\ benefit|also\ the\ courante\ pass\ benefits|also\ the\ courante\-pass\-benefit|also\ the\ courante\-pass\-benefits|plus\ courante\-pass\-benefit|plus\ courante\-pass\-benefits|also\ courante\-pass\-benefit|also\ courante\-pass\-benefits|courante\ pass\ benefit\ worth\ up\ to\ \$500|courante\ pass\ benefits\ worth\ up\ to\ \$500|courante\ pass\ benefit\ worth\ up\ to\ \$100|courante\ pass\ benefits\ worth\ up\ to\ \$100|courante\ pass\ benefit\ worth\ up\ to\ \$250|courante\ pass\ benefits\ worth\ up\ to\ \$250|courante\ pass\ benefit\ worth\ up\ to\ \$1000|courante\ pass\ benefits\ worth\ up\ to\ \$1000|courante\ pass\ benefit\ worth\ up\ to\ 500\ dollars|courante\ pass\ benefits\ worth\ up\ to\ 500\ dollars|courante\ pass\ benefit\ on\ offer\ now|courante\ pass\ benefits\ on\ offer\ now|courante\ pass\ benefit\ after\ three\ months|courante\ pass\ benefits\ after\ three\ months|courante\ pass\ benefit\ after\ 6\ months|courante\ pass\ benefits\ after\ 6\ months|courante\ pass\ benefit\ after\ one\ year|courante\ pass\ benefits\ after\ one\ year|courante\ pass\ benefit\ after\ 1\ year|courante\ pass\ benefits\ after\ 1\ year|courante\ pass\ benefit\ after\ 12\ months|courante\ pass\ benefits\ after\ 12\ months|courante\ pass\ benefit\ from\ day\ 1|courante\ pass\ benefits\ from\ day\ 1|courante\ pass\ benefit\ starting\ day\ one|courante\ pass\ benefits\ starting\ day\ one|courante\ pass\ benefit\ after\ 90\ days\ of\ employment|courante\ pass\ benefits\ after\ 90\ days\ of\ employment|courante\ pass\ benefit\ provided\ to\ all\ team\ members|courante\ pass\ benefits\ provided\ to\ all\ team\ members|courante\ pass\ benefits\ for\ all\ team\ members|a\ courante\ pass\ benefit\ worth\ \$500|the\ courante\ pass\ benefit\ worth\ \$500|a\ courante\ pass\ benefits\ on\ offer|the\ courante\ pass\ benefits\ on\ offer|a\ courante\ pass\ benefit\ on\ offer\ now|the\ courante\ pass\ benefit\ on\ offer\ now|plus\ a\ courante\ pass\ benefit\ program|also\ a\ courante\ pass\ benefit\ program|courante\ pass\ benefit\ program\ on\ offer|courante\ pass\ benefits\ program\ on\ offer|courante\ pass\ benefit\ perk\ on\ offer|courante\ pass\ benefits\ perk\ on\ offer|courante\ pass\ benefit\ etc|courante\ pass\ benefits\ etc|courante\ pass\ benefit\ etc\.|courante\ pass\ benefits\ etc\.|courante\ pass\ benefit\ provided!|courante\ pass\ benefits\ provided!|courante\ pass\ benefit\ as\ standard|courante\ pass\ benefits\ as\ standard|courante\ pass\ benefit\ included\ now|courante\ pass\ benefits\ included\ now|courante\ pass\ benefit\ included\ daily|courante\ pass\ benefits\ included\ daily|courante\ pass\ benefit\ included\ weekly|courante\ pass\ benefits\ included\ weekly|courante\ pass\ benefit\ included\ monthly|courante\ pass\ benefits\ included\ monthly|courante\ pass\ benefit\ included\ today|courante\ pass\ benefits\ included\ today|courante\ pass\ benefit\ provided\ now|courante\ pass\ benefits\ provided\ now|courante\ pass\ benefit\ provided\ daily|courante\ pass\ benefits\ provided\ daily|courante\ pass\ benefit\ provided\ today|courante\ pass\ benefits\ provided\ today|a\ courante\ pass\ benefit!|a\ courante\ pass\ benefits!|the\ courante\ pass\ benefit!|a\ courante\ pass\ benefit\ included\ now|the\ courante\ pass\ benefit\ included\ now|a\ courante\ pass\ benefit\ etc|the\ courante\ pass\ benefit\ etc|courante\-pass\-benefit\ etc|courante\-pass\-benefits\ etc|courante\-pass\-benefit\ included\ now|courante\-pass\-benefits\ included\ now|courante\ pass\ benefit\ upon\ hire|courante\ pass\ benefits\ upon\ hire|courante\ pass\ benefit\ on\ hire|courante\ pass\ benefits\ on\ hire|courante\ pass\ benefit\ at\ hire|courante\ pass\ benefits\ at\ hire|courante\ pass\ benefit\ upon\ hiring|courante\ pass\ benefits\ upon\ hiring|courante\ pass\ benefit\ when\ hired|courante\ pass\ benefits\ when\ hired|courante\ pass\ benefit\ after\ hiring|courante\ pass\ benefits\ after\ hiring|courante\ pass\ benefit\ upon\ starting|courante\ pass\ benefits\ upon\ starting|courante\ pass\ benefit\ on\ starting|courante\ pass\ benefits\ on\ starting|courante\ pass\ benefit\ upon\ joining\ us|courante\ pass\ benefits\ upon\ joining\ us|courante\ pass\ benefit\ upon\ employment|courante\ pass\ benefits\ upon\ employment|courante\ pass\ benefit\ on\ employment|courante\ pass\ benefits\ on\ employment|courante\ pass\ benefit\ from\ hire|courante\ pass\ benefits\ from\ hire|courante\ pass\ benefit\ upon\ onboarding|courante\ pass\ benefits\ upon\ onboarding|courante\ pass\ benefit\ after\ onboarding|courante\ pass\ benefits\ after\ onboarding|courante\ pass\ benefit\ upon\ acceptance|courante\ pass\ benefits\ upon\ acceptance|courante\ pass\ benefit\ on\ acceptance|courante\ pass\ benefits\ on\ acceptance|a\ courante\ pass\ benefit\ upon\ hire|the\ courante\ pass\ benefit\ upon\ hire|courante\-pass\-benefit\ upon\ hire|courante\-pass\-benefits\ upon\ hire|courante\ pass\ benefit\ effective\ immediately|courante\ pass\ benefits\ effective\ immediately|courante\ pass\ benefit\ effective\ on\ hire|courante\ pass\ benefits\ effective\ on\ hire|courante\ pass\ benefit\ effective\ upon\ hire|courante\ pass\ benefits\ effective\ upon\ hire|courante\ pass\ benefit\ starting\ immediately|courante\ pass\ benefits\ starting\ immediately|courante\ pass\ benefit\ available\ immediately|courante\ pass\ benefits\ available\ immediately|courante\ pass\ benefit\ from\ the\ start|courante\ pass\ benefits\ from\ the\ start|courante\ pass\ benefit\ right\ away|courante\ pass\ benefits\ right\ away|courante\ pass\ benefit\ on\ day\ one|courante\ pass\ benefits\ on\ day\ one|courante\ pass\ benefit\ from\ your\ first\ day|courante\ pass\ benefits\ from\ your\ first\ day|courante\ pass\ benefit\ on\ your\ first\ day|courante\ pass\ benefits\ on\ your\ first\ day|courante\ pass\ benefit\ from\ your\ start\ date|courante\ pass\ benefits\ from\ your\ start\ date|courante\ pass\ benefit\ on\ your\ start\ date|courante\ pass\ benefits\ on\ your\ start\ date|courante\ pass\ benefit\ upon\ your\ start\ date|courante\ pass\ benefits\ upon\ your\ start\ date|courante\ pass\ benefit\ effective\ day\ one|courante\ pass\ benefits\ effective\ day\ one|courante\ pass\ benefit\ starting\ day\ 1|courante\ pass\ benefits\ starting\ day\ 1|courante\ pass\ benefit\ from\ the\ first\ day|courante\ pass\ benefits\ from\ the\ first\ day|a\ courante\ pass\ benefit\ effective\ immediately|the\ courante\ pass\ benefit\ effective\ immediately|courante\-pass\-benefit\ effective\ immediately|courante\-pass\-benefits\ effective\ immediately|courante\ pass\ benefit\ on\ request|courante\ pass\ benefits\ on\ request|courante\ pass\ benefit\ upon\ request|courante\ pass\ benefits\ upon\ request|courante\ pass\ benefit\ by\ request|courante\ pass\ benefits\ by\ request|courante\ pass\ benefit\ available\ on\ request|courante\ pass\ benefits\ available\ on\ request|courante\ pass\ benefit\ available\ upon\ request|courante\ pass\ benefits\ available\ upon\ request|courante\ pass\ benefit\ on\ demand|courante\ pass\ benefits\ on\ demand|courante\ pass\ benefit\ upon\ demand|courante\ pass\ benefits\ upon\ demand|courante\ pass\ benefit\ by\ demand|courante\ pass\ benefits\ by\ demand|courante\ pass\ benefit\ available\ on\ demand|courante\ pass\ benefits\ available\ on\ demand|courante\ pass\ benefit\ when\ requested|courante\ pass\ benefits\ when\ requested|courante\ pass\ benefit\ if\ requested|courante\ pass\ benefits\ if\ requested|courante\ pass\ benefit\ as\ requested|courante\ pass\ benefits\ as\ requested|courante\ pass\ benefit\ on\ application|courante\ pass\ benefits\ on\ application|courante\ pass\ benefit\ upon\ application|courante\ pass\ benefits\ upon\ application|courante\ pass\ benefit\ by\ application|courante\ pass\ benefits\ by\ application|courante\ pass\ benefit\ when\ you\ apply|courante\ pass\ benefits\ when\ you\ apply|a\ courante\ pass\ benefit\ on\ request|the\ courante\ pass\ benefit\ on\ request|courante\-pass\-benefit\ on\ request|courante\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
