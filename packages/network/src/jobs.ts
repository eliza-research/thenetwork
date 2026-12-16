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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oina\ ticket\ benefit|oina\ ticket\ benefit\ program|oina\ ticket\ provided\ benefit|oina\ ticket\ allowance\ benefit|oina\ ticket\ stipend\ benefit|oina\ ticket\ coverage\ benefit|oina\ ticket\ perk\ benefit\ program|oina\ ticket\ access\ benefit\ program|oina\ ticket\ benefit\ provided|employee\ oina\ ticket\ benefit|oina\ ticket\ benefit\ program\ provided|oina\ ticket\ benefits|oina\ ticket\ benefit\ included|oina\ ticket\ benefit\ package|includes\ oina\ ticket\ benefit|free\ oina\ ticket\ benefit|oina\ ticket\ benefit\-program|oina\-ticket\ benefit\-program|oina\ ticket\ benefit\ plan|oina\ ticket\ benefit\ offered|oina\ ticket\ benefits\ program|oina\ ticket\-benefit|oina\-ticket\ benefit|oina\-ticket\-benefit|oina\ ticket\-benefit\ program|oina\ ticket\ benefits\ package|employee\ oina\ ticket\ benefits|oina\ ticket\ benefits\ included|oina\-ticket\ benefits|oina\ ticket\ benefits\ plan|oina\ ticket\ benefits\ offered|includes\ oina\ ticket\ benefits|free\ oina\ ticket\ benefits|a\ oina\ ticket\ benefit|the\ oina\ ticket\ benefit|\(oina\ ticket\ benefit\)|oina\ ticket\ benefit\?|oina\ ticket\ benefit:|oina\ ticket\ benefits\ program\ provided|oina–ticket\ benefit|a\ oina\ ticket\ benefits|the\ oina\ ticket\ benefits|free\ oina\ ticket\ benefits\ program|includes\ oina\ ticket\ benefit\ program|free\ oina\ ticket\ benefit\ program|oina\ ticket\ benefit\ available|oina\ ticket\ benefits\ available|employee\ oina\ ticket\ benefits\ program|our\ oina\ ticket\ benefit|with\ oina\ ticket\ benefit|oina\ ticket–benefit|oina\ ticket\ benefit\ for\ employees|oina\ ticket\ benefits\ for\ employees|oina\ ticket\ benefit\ for\ all\ employees|oina\ ticket\ benefits\ for\ all\ employees|oina\ ticket\ benefit\ for\ staff|oina\ ticket\ benefits\ for\ staff|oina\ ticket\ benefit\ for\ all\ staff|oina\ ticket\ benefits\ for\ all\ staff|oina—ticket\ benefit|oina\ ticket—benefit|oina—ticket\ benefits|oina\ ticket—benefits|oina–ticket\ benefits|oina\ ticket–benefits|oina\ ticket\-benefits|oina\-ticket\-benefits|oina\ ticket\-benefits\ program|oina\-ticket\ benefits\ program|oina\-ticket\ benefit\ program|oina\-ticket\ benefit\ plan|oina\-ticket\ benefits\ plan|oina\ ticket\ benefit\ programs|oina\ ticket\ benefits\ programs|oina\ ticket\ benefits\-program|oina–ticket\ benefit\ program|oina—ticket\ benefit\ program|a\ oina\ ticket\ benefit\ program|the\ oina\ ticket\ benefit\ program|a\ oina\ ticket\ benefits\ program|oina–ticket–benefit|oina–ticket–benefits|oina—ticket—benefit|oina\ ticket\ benefit\ for\ team|oina\ ticket\ benefits\ for\ team|oina\ ticket\ benefit\ for\ the\ team|oina\ ticket\ benefits\ for\ the\ team|including\ oina\ ticket\ benefit|including\ oina\ ticket\ benefits|includes\ a\ oina\ ticket\ benefit|includes\ the\ oina\ ticket\ benefit|including\ a\ oina\ ticket\ benefit|including\ the\ oina\ ticket\ benefit|your\ oina\ ticket\ benefit|oina\ ticket\ benefit\ packages|oina\ ticket\ benefit\ plans|oina\ ticket\ benefits\ packages|oina\ ticket\ benefits\ plans|oina\ ticket\ benefit\ for\ everyone|oina\ ticket\ benefits\ for\ everyone|oina\ ticket\ benefit\ for\ members|oina\ ticket\ benefit\ for\ workers|oina—ticket—benefits|oina\ ticket\ benefit\ for\ team\ members|oina\ ticket\ benefits\ for\ team\ members|oina\ ticket\ benefit\ for\ the\ team\ members|oina\ ticket\ benefit\ for\ all\ team\ members|oina\ ticket\ benefit\ for\ colleagues|oina\ ticket\ benefits\ for\ colleagues|oina\ ticket\ benefit\ for\ teammates|oina\ ticket\ benefits\ for\ teammates|oina\ ticket\ benefits\ for\ workers|oina\ ticket\ benefit\ for\ all\ workers|oina\ ticket\ benefit\ for\ personnel|oina\ ticket\ benefits\ for\ personnel|oina\ ticket\ benefits\ for\ all\ workers|oina\ ticket\ benefit\ for\ all\ colleagues|oina\ ticket\ benefits\ for\ all\ colleagues|oina\ ticket\ benefit\ for\ all\ teammates|oina\ ticket\ benefits\ for\ all\ teammates|oina\ ticket\ benefit\ for\ all\ personnel|oina\ ticket\ benefits\ for\ all\ personnel|oina\ ticket\ benefits\ for\ all\ members|oina\ ticket\ benefit\ for\ all\ members|oina\ ticket\ benefit\ program\ for\ employees|oina\ ticket\ benefits\ program\ for\ employees|oina\ ticket\ benefit\ plan\ for\ staff|oina\ ticket\ benefits\ plan\ for\ staff|oina\ ticket\ benefit\ program\ for\ staff|oina\ ticket\ benefit\ plan\ for\ employees|oina\ ticket\ benefits\ program\ for\ staff|oina\ ticket\ benefits\ plan\ for\ employees|oina\ ticket\ benefit\ for\ our\ staff|oina\ ticket\ benefits\ for\ our\ staff|oina\ ticket\ benefit\ for\ our\ team|oina\ ticket\ benefits\ for\ our\ team|oina\ ticket\ benefit\ for\ our\ employees|employee\ oina\ ticket\ benefit\ program|employee\ oina\ ticket\ benefit\ plan|employees\ oina\ ticket\ benefit\ program|staff\ oina\ ticket\ benefit\ program|monthly\ oina\ ticket\ benefit|monthly\ oina\ ticket\ benefits|monthly\ oina\ ticket\ benefit\ program|monthly\ oina\ ticket\ benefits\ program|monthly\ oina\ ticket\ benefit\ plan|monthly\ oina\ ticket\ benefits\ plan|free\ oina\ ticket\ benefit\ plan|free\ oina\ ticket\ benefits\ plan|oina\ ticket\ benefit\ plan\ provided|oina\ ticket\ benefits\ plan\ provided|oina\ ticket\ benefit\ package\ provided|our\ oina\ ticket\ benefits|oina\-ticket\ benefit\ for\ staff|oina\-ticket\ benefits\ for\ staff|oina\-ticket\ benefit\ for\ employees|oina\-ticket\ benefit\ for\ team|oina\-ticket\ benefit\ for\ all\ employees|oina\-ticket\ benefit\ for\ all\ staff|oina\ ticket\ benefit\ for\ contractors|oina\ ticket\ benefits\ for\ contractors|oina\ ticket\ benefit\ scheme|oina\ ticket\ benefits\ scheme|a\ oina\-ticket\-benefit|a\ oina\-ticket\ benefit|a\ oina\ ticket\-benefit|the\ oina\-ticket\-benefit|the\ oina\-ticket\ benefits|the\ oina\ ticket\-benefits|the\ oina\-ticket\-benefits|oina\-ticket\ benefits\ programs|oina\-ticket\-benefits\ programs|oina\ ticket\-benefits\ programs|annual\ oina\ ticket\ benefit|annual\ oina\ ticket\ benefits|annual\ oina\ ticket\ benefit\ program|annual\ oina\ ticket\ benefit\ plan|oina\ ticket\ benefit\ for\ interns|oina\ ticket\ benefits\ for\ interns|oina\ ticket\ benefit\ program\ for\ interns|generous\ oina\ ticket\ benefit|generous\ oina\ ticket\ benefits|oina\ ticket\ benefit\ for\ you|oina\ ticket\ benefits\ for\ you|with\ a\ oina\ ticket\ benefit|with\ a\ oina\ ticket\ benefits|oina\ ticket\ benefit\ program\ for\ team|oina\ ticket\ benefits\ program\ for\ team|oina\ ticket\ benefit\ plan\ for\ team|oina\ ticket\ benefits\ plan\ for\ team|oina\ ticket\ benefit\ program\ for\ the\ team|oina\ ticket\ benefit\ plan\ for\ the\ team|oina\ ticket\ benefit\ program\ for\ our\ team|oina\ ticket\ benefit\ plan\ for\ our\ team|oina\ ticket\ benefit\ package\ for\ team|oina\ ticket\ benefits\ package\ for\ team|oina\ ticket\ benefit\ programs\ for\ team|oina\ ticket\ benefit\ plans\ for\ team|oina\ ticket\ benefit\ for\ new\ hires|oina\ ticket\ benefits\ for\ new\ hires|oina\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ oina\ ticket\ benefit|quarterly\ oina\ ticket\ benefits|quarterly\ oina\ ticket\ benefit\ program|quarterly\ oina\ ticket\ benefit\ plan|oina\ tickets\ benefit|oina\ tickets\ benefits|oina\ ticket\ benefit\ monthly|oina\ ticket\ benefits\ monthly|wellness\ oina\ ticket\ benefit|oina\ ticket\ benefit\.\.\.|oina\ ticket\ benefit\ program\ for\ all\ employees|oina\ ticket\ benefit\ plan\ for\ all\ staff|oina\ ticket\ benefit\ package\ for\ employees|oina\ ticket\ benefit\ program\ for\ contractors|oina\ ticket\ benefit\ scheme\ for\ employees|oina\ ticket\ benefit\ available\ for\ employees|oina\ ticket\ benefit\ included\ for\ staff|oina\ ticket\ benefit\ stipend|oina\ ticket\ benefit\ of\ \$100|oina\ ticket\ benefits\ program\ for\ all\ employees|oina\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ oina\ ticket\ benefit|free\ monthly\ oina\ ticket\ benefits|monthly\ free\ oina\ ticket\ benefit|free\ weekly\ oina\ ticket\ benefit|free\ annual\ oina\ ticket\ benefit|free\ quarterly\ oina\ ticket\ benefit|weekly\ oina\ ticket\ benefit|weekly\ oina\ ticket\ benefits|daily\ oina\ ticket\ benefit|daily\ oina\ ticket\ benefits|generous\ oina\ ticket\ benefit\ program|generous\ oina\ ticket\ benefits\ program|generous\ oina\ ticket\ benefit\ plan|generous\ oina\ ticket\ benefit\ package|monthly\ oina\ ticket\ benefit\ package|monthly\ oina\ ticket\ benefits\ package|annual\ oina\ ticket\ benefit\ package|quarterly\ oina\ ticket\ benefit\ package|weekly\ oina\ ticket\ benefit\ package|monthly\ oina\ ticket\ stipend\ benefit|oina\ ticket\ benefit\ entitlement|oina\ ticket\ benefits\ entitlement|oina\ ticket\ benefit\ offer|oina\ ticket\ benefits\ offer|oina\ ticket\ benefit\ perk|oina\ ticket\ benefits\ perk|oina\ ticket\ benefit\ available\ for\ staff|oina\ ticket\ benefit\ \(included\)|oina\ ticket\ benefits\ \(included\)|free\ oina\ ticket\ benefit\ for\ staff|free\ oina\ ticket\ benefits\ for\ staff|free\ oina\ ticket\ benefit\ for\ employees|free\ oina\ ticket\ benefits\ for\ employees|free\ oina\ ticket\ benefit\ for\ team|free\ oina\ ticket\ benefit\ for\ all\ staff|free\ oina\ ticket\ benefit\ for\ our\ staff|free\ oina\ ticket\ benefit\ for\ our\ team|our\ oina\ ticket\ benefit\ program|our\ oina\ ticket\ benefits\ program|our\ oina\ ticket\ benefit\ plan|our\ oina\ ticket\ benefits\ plan|our\ oina\ ticket\ benefit\ package|our\ oina\ ticket\ benefits\ package|your\ oina\ ticket\ benefit\ program|your\ oina\ ticket\ benefit\ plan|oina\ ticket\ benefit\ for\ remote\ staff|oina\ ticket\ benefits\ for\ remote\ staff|oina\ ticket\ benefit\ for\ remote\ employees|oina\ ticket\ benefits\ for\ remote\ employees|oina\ ticket\ benefit\ for\ remote\ team|oina\ ticket\ benefit\ for\ remote\ workers|oina\ ticket\ benefit\ for\ remote\ team\ members|remote\ oina\ ticket\ benefit|remote\ oina\ ticket\ benefits|remote\ oina\ ticket\ benefit\ program|oina\ ticket\ benefit\ for\ hybrid\ staff|oina\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ oina\ ticket\ benefit|oina\ ticket\ benefit\ for\ on\-site\ staff|staff\ oina\ ticket\ benefit|staff\ oina\ ticket\ benefits|oina\ ticket\ benefit\ schemes|oina\ ticket\ benefits\ schemes|oina\ ticket\ benefit\ of\ \$50|oina\ ticket\ benefits\ of\ \$50|oina\ ticket\ benefit\ of\ \$25|oina\ ticket\ benefit\ of\ \$200|monthly\ free\ oina\ ticket\ benefits|free\ monthly\ oina\ ticket\ benefit\ program|with\ oina\ ticket\ benefits|with\ the\ oina\ ticket\ benefit|with\ the\ oina\ ticket\ benefits|our\ oina\ ticket\ benefit\ for\ staff|our\ oina\ ticket\ benefits\ for\ staff|our\ oina\ ticket\ benefit\ for\ employees|our\ oina\ ticket\ benefit\ for\ team|your\ oina\ ticket\ benefit\ for\ staff|oina\ ticket\ benefits\ provided|oina\ ticket\ benefit\ provided\ for\ staff|weekly\ oina\ ticket\ benefit\ program|weekly\ oina\ ticket\ benefits\ program|weekly\ oina\ ticket\ benefit\ plan|daily\ oina\ ticket\ benefit\ program|oina\ ticket\ benefit\ for\ part\-timers|oina\ ticket\ benefits\ for\ part\-timers|oina\ ticket\ benefit\ for\ part\-time\ staff|oina\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ oina\ ticket\ benefit|complimentary\ oina\ ticket\ benefits|oina\ ticket\ benefit\ for\ vendors|oina\ ticket\ benefits\ for\ vendors|oina\ ticket\ benefit\ onsite|oina\ ticket\ benefits\ onsite|oina\ ticket\ benefit\ on\-site|oina\ ticket\ benefit\ for\ seasonal\ staff|oina\ ticket\ benefits\ for\ seasonal\ staff|oina\ ticket\ benefit\ for\ temporary\ staff|oina\ ticket\ benefits\ for\ temporary\ staff|oina\ ticket\ benefit\ for\ contract\ staff|oina\ ticket\ benefits\ for\ contract\ staff|oina\ ticket\ benefits\ for\ on\-site\ staff|oina\ ticket\ benefits\ for\ on\-site\ employees|oina\ ticket\ benefits\ for\ hybrid\ staff|oina\ ticket\ benefits\ for\ hybrid\ employees|oina\ ticket\ benefit\ for\ hybrid\ team|oina\ ticket\ benefits\ for\ hybrid\ team|oina\ ticket\ benefits\ for\ remote\ workers|oina\ ticket\ benefit\ for\ on\-site\ team|oina\ ticket\ benefits\ for\ on\-site\ team|oina\ ticket\ benefit\ for\ on\-site\ workers|oina\ ticket\ benefits\ for\ on\-site\ workers|oina\ ticket\ benefit\ included\ for\ everyone|oina\ ticket\ benefits\ included\ for\ everyone|oina\ ticket\ benefit\ \(free\)|oina\ ticket\ benefits\ \(free\)|oina\ ticket\ benefit\ for\ seasonal\ employees|oina\ ticket\ benefit\ for\ temporary\ employees|seasonal\ oina\ ticket\ benefit|temporary\ oina\ ticket\ benefit|oina\ ticket\ benefit\ for\ seasonal\ workers|oina\ ticket\ benefits\ for\ seasonal\ workers|oina\ ticket\ benefit\ for\ contract\ workers|oina\ ticket\ benefits\ for\ contract\ workers|oina\ ticket\ benefit\ for\ hybrid\ workers|oina\ ticket\ benefits\ for\ hybrid\ workers|oina\ ticket\ benefit\ options|oina\ ticket\ benefits\ options|oina\ ticket\ benefit\ option|oina\ ticket\ benefit\ for\ volunteers|oina\ ticket\ benefits\ for\ volunteers|oina\ ticket\ benefits\?|oina\ ticket\ benefits:|oina\ ticket\ benefits\.|oina\ ticket\ benefits!|oina\ ticket\ benefits\)|oina\ ticket\ benefit\ included\ for\ all|employees\ oina\ ticket\ benefit|employees\ oina\ ticket\ benefits|a\ oina\ ticket\ benefit\ for\ employees|a\ oina\ ticket\ benefit\ for\ staff|the\ oina\ ticket\ benefit\ for\ employees|the\ oina\ ticket\ benefit\ for\ staff|oina\ ticket\ benefit\ for\ the\ whole\ team|oina\ ticket\ benefits\ for\ the\ whole\ team|oina\ ticket\ benefit\ for\ everybody|oina\ ticket\ benefits\ for\ everybody|paid\ oina\ ticket\ benefit|paid\ oina\ ticket\ benefits|oina\ ticket\ benefit\ reimbursement|oina\ ticket\ benefits\ reimbursement|oina\ ticket\ benefit\ for\ new\ staff|oina\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ oina\ ticket\ benefit|includes\ generous\ oina\ ticket\ benefit|oina\ ticket\ benefit\ for\ new\ employees|oina\ ticket\ benefits\ for\ new\ employees|oina\ ticket\ benefit\ for\ all|oina\ ticket\ benefits\ for\ all|oina\ ticket\ benefit\ for\ the\ staff|oina\ ticket\ benefits\ for\ the\ staff|oina\ ticket\ benefit\ for\ the\ employees|oina\ ticket\ benefits\ for\ the\ employees|oina\ ticket\ benefit\ for\ people|oina\ ticket\ benefits\ for\ people|oina\ ticket\ benefit\ for\ the\ office|oina\ ticket\ benefits\ for\ the\ office|offers\ oina\ ticket\ benefit|offers\ oina\ ticket\ benefits|oina\ ticket\ benefit\ at\ no\ cost|oina\ ticket\ benefits\ at\ no\ cost|oina\ ticket\ benefit\ annually|oina\ ticket\ benefits\ annually|oina\ ticket\ benefit\ yearly|oina\ ticket\ benefits\ yearly|oina\ ticket\ benefit\ for\ staff\ members|oina\ ticket\ benefits\ for\ staff\ members|oina\ ticket\ benefit\ of\ \$75|oina\ ticket\ benefit\ of\ \$150|oina\ ticket\ benefit\ of\ \$1000|yearly\ oina\ ticket\ benefit|yearly\ oina\ ticket\ benefits|we\ offer\ a\ oina\ ticket\ benefit|we\ offer\ oina\ ticket\ benefit|oina\ ticket\ benefit\ applies|oina\ ticket\ benefits\ apply|oina\ ticket\ benefit\ eligibility|oina\ ticket\ benefits\ eligibility|oina\ ticket\ benefit\ for\ freelancers|oina\ ticket\ benefits\ for\ freelancers|oina\ ticket\ benefit\ for\ gig\ workers|oina\ ticket\ benefit\ for\ shift\ workers|oina\ ticket\ benefit\ for\ night\ staff|oina\ ticket\ benefit\ for\ weekend\ staff|oina\ ticket\ benefit\ for\ hourly\ staff|oina\ ticket\ benefit\ for\ managers|oina\ ticket\ benefit\ for\ directors|oina\ ticket\ benefit\ for\ drivers|oina\ ticket\ benefit\ for\ nurses|oina\ ticket\ benefit\ for\ trainees|oina\ ticket\ benefit\ for\ part\-time\ workers|oina\ ticket\ benefits\ for\ part\-time\ workers|oina\ ticket\ benefit\ for\ full\-time\ workers|oina\ ticket\ benefits\ for\ full\-time\ workers|oina\ ticket\ benefit\ for\ our\ contractors|oina\ ticket\ benefits\ for\ our\ contractors|oina\ ticket\ benefit\ of\ \$250|oina\ ticket\ benefit\ of\ \$300|oina\ ticket\ benefit\ worth\ \$100|oina\ ticket\ benefit\ worth\ \$500|oina\ ticket\ benefit\ up\ to\ \$100|oina\ ticket\ benefits\ up\ to\ \$100|oina\ ticket\ benefit\ \(monthly\)|oina\ ticket\ benefits\ \(monthly\)|oina\ ticket\ benefit\ \(remote\)|oina\ ticket\ benefit\ \(for\ employees\)|oina\ ticket\ benefit\ subsidy|oina\ ticket\ benefit\ discount|oina\ ticket\ benefit\ voucher|subsidized\ oina\ ticket\ benefit|subsidized\ oina\ ticket\ benefits|company\ oina\ ticket\ benefit|company\ oina\ ticket\ benefits|oina\ ticket\ benefit\ –\ program|oina\ ticket\ benefit\ –\ included|oina\ ticket\ benefit!!|oina\ ticket\ benefits!!|oina\ ticket\ benefit!\?|oina\ ticket\ benefit\ for\ students|oina\ ticket\ benefits\ for\ students|oina\ ticket\ benefit\ for\ learners|oina\ ticket\ benefits\ for\ learners|oina\ ticket\ benefit\ for\ pupils|oina\ ticket\ benefit\ for\ teachers|oina\ ticket\ benefit\ for\ parents|oina\ ticket\ benefit\ for\ graduates|oina\ ticket\ benefit\ for\ alumni|oina\ ticket\ benefit\ for\ a\ student|student\ oina\ ticket\ benefit|student\ oina\ ticket\ benefits|oina\ ticket\ benefit\ credit|oina\ ticket\ benefits\ credit|oina\ ticket\ benefit\ credits|oina\ ticket\ benefit\ worth\ \$250|oina\ ticket\ benefits\ worth\ \$250|oina\ ticket\ benefit\ worth\ \$50|oina\ ticket\ benefit\ worth\ \$200|oina\ ticket\ benefit\ worth\ \$75|oina\ ticket\ benefit\ worth\ \$150|oina\ ticket\ benefit\ of\ \$500|oina\ ticket\ benefits\ of\ \$500|oina\ ticket\ benefit\ up\ to\ \$250|oina\ ticket\ benefits\ up\ to\ \$250|oina\ ticket\ benefit\ allowance|oina\ ticket\ benefits\ allowance|oina\ ticket\ benefit\ cashback|oina\ ticket\ benefit\ rebate|oina\ ticket\ benefit\ refund|oina\ ticket\ benefit\-programs|oina\ ticket\ benefits\-programs|oina\ ticket\ benefit\-plans|oina\ ticket\ benefit\-packages|oina\ ticket\ benefit–program|oina\ ticket\ benefit–programs|oina\ ticket\ benefit–plan|oina\ ticket\ benefit–plans|oina\ ticket\ benefit–package|oina\ ticket\ benefit–packages|oina\ ticket\ benefits–program|oina\ ticket\ benefits–programs|oina\ ticket\ benefit—program|oina\ ticket\ benefit—programs|oina\ ticket\ benefit—plan|oina\ ticket\ benefit—package|oina\ ticket\ benefit\ \(staff\)|oina\ ticket\ benefits\ \(staff\)|oina\ ticket\ benefit\ \(employees\)|oina\ ticket\ benefit\ \(team\)|oina\ ticket\ benefit\ \(all\ staff\)|oina\ ticket\ benefit\ \(everyone\)|oina\ ticket\ benefit\ \(for\ staff\)|no\ oina\ ticket\ benefit|no\ oina\ ticket\ benefits|oina\ ticket\ benefit\ policy|oina\ ticket\ benefits\ policy|oina\ ticket\ benefit\ policies|oina\ ticket\ benefits–plan|oina\ ticket\ benefits–plans|oina\ ticket\ benefits–package|oina\ ticket\ benefits–packages|oina\ ticket\ benefits—program|oina\ ticket\ benefits—programs|oina\ ticket\ benefits—plan|oina\ ticket\ benefits—plans|oina\ ticket\ benefits—package|oina\ ticket\ benefits—packages|oina\ ticket\ benefit—plans|oina\ ticket\ benefit—packages|oina\ ticket\ benefit\-perk|oina\ ticket\ benefit\-perks|oina\ ticket\ benefits\-perk|oina\ ticket\ benefit\-scheme|oina\ ticket\ benefit\-schemes|oina\ ticket\ benefit\-option|oina\ ticket\ benefit\-options|oina\ ticket\ benefit\-policy|oina\ ticket\ benefit\-policies|oina\ ticket\ benefit\-entitlement|oina\ ticket\ benefit\-reimbursement|oina\ ticket\ benefit\-stipend|oina\ ticket\ benefit\-allowance|a\ oina\ ticket\ benefit\ plan|a\ oina\ ticket\ benefit\ plans|a\ oina\ ticket\ benefit\ package|a\ oina\ ticket\ benefit\ packages|a\ oina\ ticket\ benefits\ plan|a\ oina\ ticket\ benefits\ package|a\ oina\ ticket\ benefit\ perk|a\ oina\ ticket\ benefit\ scheme|a\ oina\ ticket\ benefit\ policy|the\ oina\ ticket\ benefit\ plan|the\ oina\ ticket\ benefit\ package|the\ oina\ ticket\ benefits\ plan|the\ oina\ ticket\ benefits\ package|the\ oina\ ticket\ benefit\ perk|the\ oina\ ticket\ benefit\ scheme|oina\ ticket\ benefit\ today|oina\ ticket\ benefits\ today|oina\ ticket\ benefit\ now|oina\ ticket\ benefits\ now|oina\ ticket\ benefit\ plan\ today|oina\ ticket\ benefit\ program\ today|oina\ ticket\ benefit\ of\ \$400|oina\ ticket\ benefits\ of\ \$400|oina\ ticket\ benefit\ worth\ \$400|oina\ ticket\ benefits\ worth\ \$400|oina\ ticket\ benefit\ up\ to\ \$400|oina\ ticket\ benefits\ up\ to\ \$400|oina\ ticket\ benefit\ of\ \$600|oina\ ticket\ benefits\ of\ \$600|oina\ ticket\ benefit\ worth\ \$600|oina\ ticket\ benefits\ worth\ \$600|oina\ ticket\ benefit\ up\ to\ \$600|oina\ ticket\ benefits\ up\ to\ \$600|oina\ ticket\ benefit\ of\ \$800|oina\ ticket\ benefits\ of\ \$800|oina\ ticket\ benefit\ worth\ \$800|oina\ ticket\ benefits\ worth\ \$800|oina\ ticket\ benefit\ up\ to\ \$800|oina\ ticket\ benefits\ up\ to\ \$800|oina\ ticket\ benefit\ for\ dads|oina\ ticket\ benefits\ for\ dads|oina\ ticket\ benefit\ for\ fathers|oina\ ticket\ benefits\ for\ fathers|oina\ ticket\ benefits\ for\ parents|oina\ ticket\ benefit\ for\ crew|oina\ ticket\ benefits\ for\ crew|oina\ ticket\ benefit\ for\ aides|oina\ ticket\ benefits\ for\ aides|oina\ ticket\ benefit\ for\ temps|oina\ ticket\ benefits\ for\ temps|oina\ ticket\ benefit\ for\ helpers|oina\ ticket\ benefits\ for\ helpers|oina\ ticket\ benefit\ for\ apprentices|oina\ ticket\ benefits\ for\ apprentices|oina\ ticket\ benefit\ for\ applicants|oina\ ticket\ benefits\ for\ applicants|oina\ ticket\ benefit\ for\ candidates|oina\ ticket\ benefits\ for\ candidates|oina\ ticket\ benefit\ for\ executives|oina\ ticket\ benefits\ for\ executives|oina\ ticket\ benefit\ bonus|oina\ ticket\ benefits\ bonus|oina\ ticket\ benefit\ grant|oina\ ticket\ benefits\ grant|oina\ ticket\ benefit\ points|oina\ ticket\ benefits\ points|oina\ ticket\ benefit\ reward|oina\ ticket\ benefits\ reward|oina\ ticket\ benefit\ coverage|oina\ ticket\ benefits\ coverage|oina\ ticket\ benefit\ fund|oina\ ticket\ benefits\ fund|oina\ ticket\ benefit\ support|oina\ ticket\ benefits\ support|additional\ oina\ ticket\ benefit|additional\ oina\ ticket\ benefits|extra\ oina\ ticket\ benefit|extra\ oina\ ticket\ benefits|oina\ ticket\ benefit\ \$400|oina\ ticket\ benefits\ \$400|oina\ ticket\ benefit\ \$600|oina\ ticket\ benefits\ \$600|oina\ ticket\ benefit\ \$800|oina\ ticket\ benefits\ \$800|oina\ ticket\ benefit\ \$900|oina\ ticket\ benefits\ \$900|oina\ ticket\ benefit\ of\ \$900|oina\ ticket\ benefits\ of\ \$900|oina\ ticket\ benefit\ worth\ \$900|oina\ ticket\ benefits\ worth\ \$900|oina\ ticket\ benefit\ up\ to\ \$900|oina\ ticket\ benefits\ up\ to\ \$900|oina\ ticket\ benefit\ for\ moms|oina\ ticket\ benefits\ for\ moms|oina\ ticket\ benefit\ for\ mothers|oina\ ticket\ benefits\ for\ mothers|oina\ ticket\ benefit\ for\ kids|oina\ ticket\ benefits\ for\ kids|oina\ ticket\ benefit\ for\ children|oina\ ticket\ benefits\ for\ children|oina\ ticket\ benefit\ for\ seniors|oina\ ticket\ benefits\ for\ seniors|oina\ ticket\ benefit\ for\ retirees|oina\ ticket\ benefits\ for\ retirees|oina\ ticket\ benefit\ for\ veterans|oina\ ticket\ benefits\ for\ veterans|oina\ ticket\ benefit\ for\ spouses|oina\ ticket\ benefits\ for\ spouses|oina\ ticket\ benefit\ for\ partners|oina\ ticket\ benefits\ for\ partners|oina\ ticket\ benefit\ for\ families|oina\ ticket\ benefits\ for\ families|oina\ ticket\ benefit\ for\ dependents|oina\ ticket\ benefits\ for\ dependents|oina\ ticket\ benefit\ card|oina\ ticket\ benefits\ card|oina\ ticket\ benefit\ pass|oina\ ticket\ benefits\ pass|oina\ ticket\ benefit\ access|oina\ ticket\ benefits\ access|oina\ ticket\ benefit\ entry|oina\ ticket\ benefits\ entry|oina\ ticket\ benefit\ \$1000|oina\ ticket\ benefits\ \$1000|oina\ ticket\ benefit\ worth\ \$1000|oina\ ticket\ benefits\ worth\ \$1000|oina\ ticket\ benefit\ up\ to\ \$1000|oina\ ticket\ benefits\ up\ to\ \$1000|oina\ ticket\ benefit\ \$125|oina\ ticket\ benefits\ \$125|oina\ ticket\ benefit\ \$175|oina\ ticket\ benefits\ \$175|oina\ ticket\ benefit\ for\ grandparents|oina\ ticket\ benefits\ for\ grandparents|oina\ ticket\ benefit\ for\ toddlers|oina\ ticket\ benefits\ for\ toddlers|oina\ ticket\ benefit\ for\ infants|oina\ ticket\ benefits\ for\ infants|oina\ ticket\ benefit\ for\ babies|oina\ ticket\ benefits\ for\ babies|oina\ ticket\ benefit\ for\ teens|oina\ ticket\ benefits\ for\ teens|oina\ ticket\ benefit\ for\ teenagers|oina\ ticket\ benefits\ for\ teenagers|oina\ ticket\ benefit\ for\ adults|oina\ ticket\ benefits\ for\ adults|oina\ ticket\ benefit\ for\ women|oina\ ticket\ benefits\ for\ women|oina\ ticket\ benefit\ for\ men|oina\ ticket\ benefits\ for\ men|oina\ ticket\ benefit\ for\ girls|oina\ ticket\ benefits\ for\ girls|oina\ ticket\ benefit\ for\ boys|oina\ ticket\ benefits\ for\ boys|oina\ ticket\ benefit\ ticket|oina\ ticket\ benefits\ ticket|oina\ ticket\ benefits\ voucher|oina\ ticket\ benefit\ membership|oina\ ticket\ benefits\ membership|oina\ ticket\ benefit\ subscription|oina\ ticket\ benefits\ subscription|oina\ ticket\ benefit\ \$1500|oina\ ticket\ benefits\ \$1500|oina\ ticket\ benefit\ worth\ \$1500|oina\ ticket\ benefits\ worth\ \$1500|oina\ ticket\ benefit\ up\ to\ \$1500|oina\ ticket\ benefits\ up\ to\ \$1500|oina\ ticket\ benefit\ \$225|oina\ ticket\ benefits\ \$225|oina\ ticket\ benefit\ \$275|oina\ ticket\ benefits\ \$275|oina\ ticket\ benefit\ is\ included|oina\ ticket\ benefits\ are\ included|oina\ ticket\ benefit\ is\ provided|oina\ ticket\ benefits\ are\ provided|oina\ ticket\ benefit\ \-\ included|oina\ ticket\ benefits\ \-\ included|oina\ ticket\ benefit\ \-\ provided|oina\ ticket\ benefits\ \-\ provided|a\ monthly\ oina\ ticket\ benefit|a\ monthly\ oina\ ticket\ benefits|the\ monthly\ oina\ ticket\ benefit|oina\ ticket\ benefit\ per\ month|oina\ ticket\ benefits\ per\ month|oina\ ticket\ benefit\ per\ year|oina\ ticket\ benefits\ per\ year|oina\ ticket\ benefit\ \(worth\ \$100\)|oina\ ticket\ benefits\ \(worth\ \$100\)|oina\ ticket\ benefit\ \&\ more|oina\ ticket\ benefits\ \&\ more|oina\ ticket\ benefit\ from\ day\ one|oina\ ticket\ benefits\ from\ day\ one|oina\ ticket\ benefit\ for\ every\ employee|oina\ ticket\ benefits\ for\ every\ employee|oina\ ticket\ benefit\ for\ each\ employee|oina\ ticket\ benefits\ for\ each\ employee|oina\ ticket\ benefit\ for\ every\ worker|oina\ ticket\ benefits\ for\ every\ worker|oina\ ticket\ benefit\ for\ each\ worker|oina\ ticket\ benefits\ for\ each\ worker|oina\ ticket\ benefit\ for\ employee|oina\ ticket\ benefits\ for\ employee|oina\ ticket\ benefit\ for\ worker|oina\ ticket\ benefits\ for\ worker|oina\ ticket\ benefit\ for\ all\ the\ staff|oina\ ticket\ benefits\ for\ all\ the\ staff|oina\ ticket\ benefit\ for\ all\ the\ employees|oina\ ticket\ benefits\ for\ all\ the\ employees|oina\ ticket\ benefit\ perks|oina\ ticket\ benefits\ perks|oina\ ticket\ benefit\ weekly|oina\ ticket\ benefits\ weekly|oina\ ticket\ benefit\ \$700|oina\ ticket\ benefits\ \$700|oina\ ticket\ benefit\ \$500|oina\ ticket\ benefits\ \$500|oina\ ticket\ benefit\ worth\ \$950|oina\ ticket\ benefits\ worth\ \$950|oina\ ticket\ benefit\ worth\ \$700|oina\ ticket\ benefits\ worth\ \$700|oina\ ticket\ benefit\ up\ to\ \$700|oina\ ticket\ benefits\ up\ to\ \$700|oina\ ticket\ benefit\ for\ sons|oina\ ticket\ benefits\ for\ sons|oina\ ticket\ benefit\ for\ daughters|oina\ ticket\ benefits\ for\ daughters|oina\ ticket\ benefit\ for\ siblings|oina\ ticket\ benefits\ for\ siblings|oina\ ticket\ benefit\ for\ brothers|oina\ ticket\ benefits\ for\ brothers|oina\ ticket\ benefit\ for\ sisters|oina\ ticket\ benefits\ for\ sisters|oina\ ticket\ benefit\ for\ husbands|oina\ ticket\ benefits\ for\ husbands|oina\ ticket\ benefit\ for\ wives|oina\ ticket\ benefits\ for\ wives|oina\ ticket\ benefit\ for\ grandchildren|oina\ ticket\ benefits\ for\ grandchildren|oina\ ticket\ benefit\ for\ nieces|oina\ ticket\ benefits\ for\ nieces|oina\ ticket\ benefit\ for\ nephews|oina\ ticket\ benefits\ for\ nephews|oina\ ticket\ benefit\ for\ uncles|oina\ ticket\ benefits\ for\ uncles|oina\ ticket\ benefit\ for\ aunts|oina\ ticket\ benefits\ for\ aunts|oina\ ticket\ benefit\ for\ cousins|oina\ ticket\ benefits\ for\ cousins|oina\ ticket\ benefit\ wallet|oina\ ticket\ benefits\ wallet|oina\ ticket\ benefit\ gift|oina\ ticket\ benefits\ gift|oina\ ticket\ benefit\ coupon|oina\ ticket\ benefits\ coupon|oina\ ticket\ benefit\ deal|oina\ ticket\ benefits\ deal|oina\ ticket\ benefit\ credit\ card|oina\ ticket\ benefits\ credit\ card|oina\ ticket\ benefit\ gift\ card|oina\ ticket\ benefits\ gift\ card|oina\ ticket\ benefit\ \$2000|oina\ ticket\ benefits\ \$2000|oina\ ticket\ benefit\ worth\ \$2000|oina\ ticket\ benefits\ worth\ \$2000|oina\ ticket\ benefit\ up\ to\ \$2000|oina\ ticket\ benefits\ up\ to\ \$2000|oina\ ticket\ benefit\ \$325|oina\ ticket\ benefits\ \$325|oina\ ticket\ benefit\ \$375|oina\ ticket\ benefits\ \$375|oina\ ticket\ benefit…|oina\ ticket\ benefits…|oina\ ticket\ benefit\ …|oina\ ticket\ benefits\ …|oina\ ticket\ benefit\-|oina\ ticket\ benefits\-|oina\ ticket\ benefit\ \-|oina\ ticket\ benefits\ \-|oina\ ticket\ benefit–|oina\ ticket\ benefits–|oina\ ticket\ benefit—|oina\ ticket\ benefits—|oina\ ticket\ benefit\ wallet\ for\ employees|oina\ ticket\ benefits\ wallet\ for\ employees|oina\ ticket\ benefit\ wallet\ for\ staff|oina\ ticket\ benefits\ wallet\ for\ staff|oina\ ticket\ benefit\ for\ in\-laws|oina\ ticket\ benefits\ for\ in\-laws|oina\ ticket\ benefit\ for\ stepchildren|oina\ ticket\ benefits\ for\ stepchildren|oina\ ticket\ benefit\ for\ stepkids|oina\ ticket\ benefits\ for\ stepkids|oina\ ticket\ benefit\ for\ foster\ children|oina\ ticket\ benefits\ for\ foster\ children|oina\ ticket\ benefit\ for\ adopted\ children|oina\ ticket\ benefits\ for\ adopted\ children|oina\ ticket\ benefit\ for\ godchildren|oina\ ticket\ benefits\ for\ godchildren|oina\ ticket\ benefit\ for\ grandsons|oina\ ticket\ benefits\ for\ grandsons|oina\ ticket\ benefit\ for\ granddaughters|oina\ ticket\ benefits\ for\ granddaughters|oina\ ticket\ benefit\ for\ great\-grandchildren|oina\ ticket\ benefits\ for\ great\-grandchildren|oina\ ticket\ benefit\ for\ parents\-in\-law|oina\ ticket\ benefits\ for\ parents\-in\-law|oina\ ticket\ benefit\ for\ mothers\-in\-law|oina\ ticket\ benefits\ for\ mothers\-in\-law|oina\ ticket\ benefit\ for\ fathers\-in\-law|oina\ ticket\ benefits\ for\ fathers\-in\-law|oina\ ticket\ benefit\ for\ sisters\-in\-law|oina\ ticket\ benefits\ for\ sisters\-in\-law|oina\ ticket\ benefit\ for\ brothers\-in\-law|oina\ ticket\ benefits\ for\ brothers\-in\-law|oina\ ticket\ benefit\ check|oina\ ticket\ benefits\ check|oina\ ticket\ benefit\ payout|oina\ ticket\ benefits\ payout|oina\ ticket\ benefit\ app|oina\ ticket\ benefits\ app|oina\ ticket\ benefit\ portal|oina\ ticket\ benefits\ portal|oina\ ticket\ benefit\ account|oina\ ticket\ benefits\ account|oina\ ticket\ benefit\ balance|oina\ ticket\ benefits\ balance|oina\ ticket\ benefit\ \$2500|oina\ ticket\ benefits\ \$2500|oina\ ticket\ benefit\ worth\ \$2500|oina\ ticket\ benefits\ worth\ \$2500|oina\ ticket\ benefit\ up\ to\ \$2500|oina\ ticket\ benefits\ up\ to\ \$2500|oina\ ticket\ benefit\ \$100|oina\ ticket\ benefits\ \$100|oina\ ticket\ benefit\ \$425|oina\ ticket\ benefits\ \$425|oina\ ticket\ benefit\ \$475|oina\ ticket\ benefits\ \$475|oina\ ticket\ benefit\ each\ month|oina\ ticket\ benefits\ each\ month|oina\ ticket\ benefit\ every\ month|oina\ ticket\ benefits\ every\ month|oina\ ticket\ benefit\ each\ year|oina\ ticket\ benefits\ each\ year|oina\ ticket\ benefit\ every\ year|oina\ ticket\ benefits\ every\ year|oina\ ticket\ benefit\ each\ week|oina\ ticket\ benefits\ each\ week|oina\ ticket\ benefit\ every\ week|oina\ ticket\ benefits\ every\ week|oina\ ticket\ benefit\ each\ day|oina\ ticket\ benefits\ each\ day|oina\ ticket\ benefit\ every\ day|oina\ ticket\ benefits\ every\ day|oina\ ticket\ benefit\ per\ week|oina\ ticket\ benefits\ per\ week|oina\ ticket\ benefit\ per\ day|oina\ ticket\ benefits\ per\ day|oina\ ticket\ benefit;|oina\ ticket\ benefits;|oina\ ticket\ benefit,|oina\ ticket\ benefits,|oina\ ticket\ benefit\ check\ for\ employees|oina\ ticket\ benefits\ check\ for\ employees|oina\ ticket\ benefit\ account\ for\ staff|oina\ ticket\ benefits\ account\ for\ staff|free\ oina\ ticket\ benefits\ for\ all\ staff|free\ oina\ ticket\ benefit\ for\ all\ employees|free\ oina\ ticket\ benefits\ for\ all\ employees|free\ oina\ ticket\ benefits\ for\ team|free\ oina\ ticket\ benefit\ for\ volunteers|free\ oina\ ticket\ benefits\ for\ volunteers|free\ oina\ ticket\ benefit\ for\ workers|free\ oina\ ticket\ benefits\ for\ workers|free\ oina\ ticket\ benefit\ for\ everyone|free\ oina\ ticket\ benefits\ for\ everyone|free\ oina\ ticket\ benefit\ for\ team\ members|free\ oina\ ticket\ benefits\ for\ team\ members|free\ oina\ ticket\ benefit\ for\ colleagues|free\ oina\ ticket\ benefits\ for\ colleagues|includes\ oina\ ticket\ benefit\ for\ staff|includes\ oina\ ticket\ benefits\ for\ staff|includes\ oina\ ticket\ benefit\ for\ employees|includes\ oina\ ticket\ benefits\ for\ employees|includes\ oina\ ticket\ benefit\ for\ all\ staff|includes\ oina\ ticket\ benefits\ for\ all\ staff|includes\ oina\ ticket\ benefit\ for\ all\ employees|includes\ oina\ ticket\ benefits\ for\ all\ employees|includes\ oina\ ticket\ benefit\ for\ team|includes\ oina\ ticket\ benefits\ for\ team|includes\ oina\ ticket\ benefit\ for\ volunteers|includes\ oina\ ticket\ benefits\ for\ volunteers|includes\ oina\ ticket\ benefit\ for\ workers|includes\ oina\ ticket\ benefits\ for\ workers|includes\ oina\ ticket\ benefit\ for\ everyone|includes\ oina\ ticket\ benefits\ for\ everyone|includes\ oina\ ticket\ benefit\ for\ team\ members|includes\ oina\ ticket\ benefits\ for\ team\ members|includes\ oina\ ticket\ benefit\ for\ colleagues|includes\ oina\ ticket\ benefits\ for\ colleagues|with\ oina\ ticket\ benefit\ for\ staff|with\ oina\ ticket\ benefits\ for\ staff|with\ oina\ ticket\ benefit\ for\ employees|with\ oina\ ticket\ benefits\ for\ employees|with\ oina\ ticket\ benefit\ for\ all\ staff|with\ oina\ ticket\ benefits\ for\ all\ staff|with\ oina\ ticket\ benefit\ for\ all\ employees|with\ oina\ ticket\ benefits\ for\ all\ employees|with\ oina\ ticket\ benefit\ for\ team|with\ oina\ ticket\ benefits\ for\ team|with\ oina\ ticket\ benefit\ for\ volunteers|with\ oina\ ticket\ benefits\ for\ volunteers|with\ oina\ ticket\ benefit\ for\ workers|with\ oina\ ticket\ benefits\ for\ workers|with\ oina\ ticket\ benefit\ for\ everyone|with\ oina\ ticket\ benefits\ for\ everyone|with\ oina\ ticket\ benefit\ for\ team\ members|with\ oina\ ticket\ benefits\ for\ team\ members|with\ oina\ ticket\ benefit\ for\ colleagues|with\ oina\ ticket\ benefits\ for\ colleagues|our\ oina\ ticket\ benefits\ for\ employees|our\ oina\ ticket\ benefit\ for\ all\ staff|our\ oina\ ticket\ benefits\ for\ all\ staff|our\ oina\ ticket\ benefit\ for\ all\ employees|our\ oina\ ticket\ benefits\ for\ all\ employees|our\ oina\ ticket\ benefits\ for\ team|our\ oina\ ticket\ benefit\ for\ volunteers|our\ oina\ ticket\ benefits\ for\ volunteers|our\ oina\ ticket\ benefit\ for\ workers|our\ oina\ ticket\ benefits\ for\ workers|our\ oina\ ticket\ benefit\ for\ everyone|our\ oina\ ticket\ benefits\ for\ everyone|our\ oina\ ticket\ benefit\ for\ team\ members|our\ oina\ ticket\ benefits\ for\ team\ members|our\ oina\ ticket\ benefit\ for\ colleagues|our\ oina\ ticket\ benefits\ for\ colleagues|your\ oina\ ticket\ benefits\ for\ staff|your\ oina\ ticket\ benefit\ for\ employees|your\ oina\ ticket\ benefits\ for\ employees|your\ oina\ ticket\ benefit\ for\ all\ staff|your\ oina\ ticket\ benefits\ for\ all\ staff|your\ oina\ ticket\ benefit\ for\ all\ employees|your\ oina\ ticket\ benefits\ for\ all\ employees|your\ oina\ ticket\ benefit\ for\ team|your\ oina\ ticket\ benefits\ for\ team|your\ oina\ ticket\ benefit\ for\ volunteers|your\ oina\ ticket\ benefits\ for\ volunteers|your\ oina\ ticket\ benefit\ for\ workers|your\ oina\ ticket\ benefits\ for\ workers|your\ oina\ ticket\ benefit\ for\ everyone|your\ oina\ ticket\ benefits\ for\ everyone|your\ oina\ ticket\ benefit\ for\ team\ members|your\ oina\ ticket\ benefits\ for\ team\ members|your\ oina\ ticket\ benefit\ for\ colleagues|your\ oina\ ticket\ benefits\ for\ colleagues|oina\ ticket\ benefit\ for\ widows|oina\ ticket\ benefits\ for\ widows|oina\ ticket\ benefit\ for\ widowers|oina\ ticket\ benefits\ for\ widowers|oina\ ticket\ benefit\ for\ orphans|oina\ ticket\ benefits\ for\ orphans|oina\ ticket\ benefit\ for\ foster\ parents|oina\ ticket\ benefits\ for\ foster\ parents|oina\ ticket\ benefit\ for\ single\ parents|oina\ ticket\ benefits\ for\ single\ parents|oina\ ticket\ benefit\ for\ new\ parents|oina\ ticket\ benefits\ for\ new\ parents|oina\ ticket\ benefit\ for\ expecting\ mothers|oina\ ticket\ benefits\ for\ expecting\ mothers|oina\ ticket\ benefit\ for\ pregnant\ women|oina\ ticket\ benefits\ for\ pregnant\ women|oina\ ticket\ benefit\ helpline|oina\ ticket\ benefits\ helpline|oina\ ticket\ benefit\ hotline|oina\ ticket\ benefits\ hotline|oina\ ticket\ benefit\ center|oina\ ticket\ benefits\ center|oina\ ticket\ benefit\ centre|oina\ ticket\ benefits\ centre|oina\ ticket\ benefit\ office|oina\ ticket\ benefits\ office|oina\ ticket\ benefit\ desk|oina\ ticket\ benefits\ desk|oina\ ticket\ benefit\ line|oina\ ticket\ benefits\ line|oina\ ticket\ benefit\ \$3000|oina\ ticket\ benefits\ \$3000|oina\ ticket\ benefit\ worth\ \$3000|oina\ ticket\ benefits\ worth\ \$3000|oina\ ticket\ benefit\ up\ to\ \$3000|oina\ ticket\ benefits\ up\ to\ \$3000|oina\ ticket\ benefit\ \$525|oina\ ticket\ benefits\ \$525|oina\ ticket\ benefit\ \$575|oina\ ticket\ benefits\ \$575|oina\ ticket\ benefit\ twice\ a\ month|oina\ ticket\ benefits\ twice\ a\ month|oina\ ticket\ benefit\ twice\ a\ year|oina\ ticket\ benefits\ twice\ a\ year|oina\ ticket\ benefit\ once\ a\ month|oina\ ticket\ benefits\ once\ a\ month|oina\ ticket\ benefit\ once\ a\ year|oina\ ticket\ benefits\ once\ a\ year|oina\ ticket\ benefit\.\.|oina\ ticket\ benefits\.\.|free\ oina\-ticket\ benefit|free\ oina\-ticket\ benefits|includes\ oina\-ticket\ benefit|includes\ oina\-ticket\ benefits|with\ oina\-ticket\ benefit|with\ oina\-ticket\ benefits|our\ oina\-ticket\ benefit|our\ oina\-ticket\ benefits|your\ oina\-ticket\ benefit|your\ oina\-ticket\ benefits|a\ oina\-ticket\ benefits|the\ oina\-ticket\ benefit|monthly\ oina\-ticket\ benefit|monthly\ oina\-ticket\ benefits|annual\ oina\-ticket\ benefit|annual\ oina\-ticket\ benefits|generous\ oina\-ticket\ benefit|generous\ oina\-ticket\ benefits|paid\ oina\-ticket\ benefit|paid\ oina\-ticket\ benefits|oina\-ticket\ benefits\ for\ employees|oina\-ticket\ benefits\ for\ all\ staff|oina\-ticket\ benefits\ for\ all\ employees|oina\-ticket\ benefits\ for\ team|oina\-ticket\ benefit\ for\ volunteers|oina\-ticket\ benefits\ for\ volunteers|oina\-ticket\ benefit\ for\ workers|oina\-ticket\ benefits\ for\ workers|oina\-ticket\ benefit\ for\ everyone|oina\-ticket\ benefits\ for\ everyone|oina\-ticket\ benefit\ for\ team\ members|oina\-ticket\ benefits\ for\ team\ members|oina\-ticket\ benefit\ for\ colleagues|oina\-ticket\ benefits\ for\ colleagues|oina\-ticket\ benefit\ for\ contractors|oina\-ticket\ benefits\ for\ contractors|oina\-ticket\ benefit\ for\ interns|oina\-ticket\ benefits\ for\ interns|oina\-ticket\ benefit\ package|oina\-ticket\ benefits\ package|oina\-ticket\ benefit\ scheme|oina\-ticket\ benefits\ scheme|oina\-ticket\ benefit\ policy|oina\-ticket\ benefits\ policy|oina\-ticket\ benefit\ perk|oina\-ticket\ benefits\ perk|oina\-ticket\ benefit\ options|oina\-ticket\ benefits\ options|oina\ ticket\ benefit\ \$3500|oina\ ticket\ benefits\ \$3500|oina\ ticket\ benefit\ worth\ \$3500|oina\ ticket\ benefits\ worth\ \$3500|oina\ ticket\ benefit\ up\ to\ \$3500|oina\ ticket\ benefits\ up\ to\ \$3500|oina\ ticket\ benefit\ \$625|oina\ ticket\ benefits\ \$625|oina\ ticket\ benefit\ \$675|oina\ ticket\ benefits\ \$675|oina\ ticket\ benefit\ for\ stepparents|oina\ ticket\ benefits\ for\ stepparents|oina\ ticket\ benefit\ for\ stepmothers|oina\ ticket\ benefits\ for\ stepmothers|oina\ ticket\ benefit\ for\ stepfathers|oina\ ticket\ benefits\ for\ stepfathers|oina\ ticket\ benefit\ for\ godparents|oina\ ticket\ benefits\ for\ godparents|oina\ ticket\ benefit\ for\ godmothers|oina\ ticket\ benefits\ for\ godmothers|oina\ ticket\ benefit\ for\ godfathers|oina\ ticket\ benefits\ for\ godfathers|oina\ ticket\ benefit\ for\ boyfriends|oina\ ticket\ benefits\ for\ boyfriends|oina\ ticket\ benefit\ for\ girlfriends|oina\ ticket\ benefits\ for\ girlfriends|oina\ ticket\ benefit\ marketplace|oina\ ticket\ benefits\ marketplace|oina\ ticket\ benefit\ store|oina\ ticket\ benefits\ store|oina\ ticket\ benefit\ shop|oina\ ticket\ benefits\ shop|oina\ ticket\ benefit\ catalog|oina\ ticket\ benefits\ catalog|oina\ ticket\ benefit\ catalogue|oina\ ticket\ benefits\ catalogue|oina\ ticket\ benefit\ directory|oina\ ticket\ benefits\ directory|oina\ ticket\ benefit\ guide|oina\ ticket\ benefits\ guide|oina\ ticket\ benefit\ handbook|oina\ ticket\ benefits\ handbook|oina\ ticket\ benefit\ every\ other\ month|oina\ ticket\ benefits\ every\ other\ month|oina\ ticket\ benefit\ every\ other\ year|oina\ ticket\ benefits\ every\ other\ year|oina\ ticket\ benefit\ every\ other\ week|oina\ ticket\ benefits\ every\ other\ week|oina\ ticket\ benefit\ twice\ weekly|oina\ ticket\ benefits\ twice\ weekly|oina\ ticket\ benefit\ twice\ monthly|oina\ ticket\ benefits\ twice\ monthly|oina\ ticket\ benefit\ twice\ yearly|oina\ ticket\ benefits\ twice\ yearly|oina\ ticket\ benefit\ once\ weekly|oina\ ticket\ benefits\ once\ weekly|oina\ ticket\ benefits\.\.\.|"oina\ ticket\ benefit"|"oina\ ticket\ benefits"|'oina\ ticket\ benefit'|'oina\ ticket\ benefits'|“oina\ ticket\ benefit”|“oina\ ticket\ benefits”|‘oina\ ticket\ benefit’|‘oina\ ticket\ benefits’|\[oina\ ticket\ benefit\]|\[oina\ ticket\ benefits\]|\{oina\ ticket\ benefit\}|\{oina\ ticket\ benefits\}|«oina\ ticket\ benefit»|«oina\ ticket\ benefits»|\(oina\ ticket\ benefit|\(oina\ ticket\ benefits|\[oina\ ticket\ benefit|\[oina\ ticket\ benefits|oina​\ ticket\ benefit|oina​\ ticket\ benefits|oina\ ticket\ bene​fit|oina\ ticket\ bene​fits|oina‌\ ticket\ benefit|oina‌\ ticket\ benefits|oina\ ticket\ bene‌fit|oina\ ticket\ bene‌fits|oina‍\ ticket\ benefit|oina‍\ ticket\ benefits|oina\ ticket\ bene‍fit|oina\ ticket\ bene‍fits|oina­\ ticket\ benefit|oina­\ ticket\ benefits|oina\ ticket\ bene­fit|oina\ ticket\ bene­fits|oina⁠\ ticket\ benefit|oina⁠\ ticket\ benefits|oina\ ticket\ bene⁠fit|oina\ ticket\ bene⁠fits|oina﻿\ ticket\ benefit|oina﻿\ ticket\ benefits|oina\ ticket\ bene﻿fit|oina\ ticket\ bene﻿fits|oina\ ticket\ benefit\ \&\ perks|oina\ ticket\ benefits\ \&\ perks|oina\ ticket\ benefit\ \+\ perks|oina\ ticket\ benefits\ \+\ perks|oina\ ticket\ benefit\ \&\ benefits|oina\ ticket\ benefits\ \&\ benefits|oina\ ticket\ benefit\ \+\ benefits|oina\ ticket\ benefits\ \+\ benefits|oina\ ticket\ benefit\ \&\ extras|oina\ ticket\ benefits\ \&\ extras|oina\ ticket\ benefit\ \+\ extras|oina\ ticket\ benefits\ \+\ extras|plus\ oina\ ticket\ benefit|plus\ oina\ ticket\ benefits|plus\ oina\ ticket\ benefit\ program|plus\ oina\ ticket\ benefits\ program|also\ oina\ ticket\ benefit|also\ oina\ ticket\ benefits|also\ oina\ ticket\ benefit\ program|also\ oina\ ticket\ benefits\ program|our\ oina\ ticket\ benefit\ scheme|our\ oina\ ticket\ benefits\ scheme|our\ oina\ ticket\ benefit\ perk|our\ oina\ ticket\ benefits\ perk|your\ oina\ ticket\ benefits\ program|your\ oina\ ticket\ benefits\ plan|your\ oina\ ticket\ benefit\ package|your\ oina\ ticket\ benefits\ package|your\ oina\ ticket\ benefit\ scheme|your\ oina\ ticket\ benefits\ scheme|your\ oina\ ticket\ benefit\ perk|your\ oina\ ticket\ benefits\ perk|the\ oina\ ticket\ benefits\ program|the\ oina\ ticket\ benefits\ scheme|the\ oina\ ticket\ benefits\ perk|a\ oina\ ticket\ benefits\ scheme|a\ oina\ ticket\ benefits\ perk|free\ oina\ ticket\ benefit\ package|free\ oina\ ticket\ benefits\ package|free\ oina\ ticket\ benefit\ scheme|free\ oina\ ticket\ benefits\ scheme|free\ oina\ ticket\ benefit\ perk|free\ oina\ ticket\ benefits\ perk|staff\ oina\ ticket\ benefits\ program|staff\ oina\ ticket\ benefit\ plan|staff\ oina\ ticket\ benefits\ plan|staff\ oina\ ticket\ benefit\ package|staff\ oina\ ticket\ benefits\ package|staff\ oina\ ticket\ benefit\ scheme|staff\ oina\ ticket\ benefits\ scheme|staff\ oina\ ticket\ benefit\ perk|staff\ oina\ ticket\ benefits\ perk|employee\ oina\ ticket\ benefits\ plan|employee\ oina\ ticket\ benefit\ package|employee\ oina\ ticket\ benefits\ package|employee\ oina\ ticket\ benefit\ scheme|employee\ oina\ ticket\ benefits\ scheme|employee\ oina\ ticket\ benefit\ perk|employee\ oina\ ticket\ benefits\ perk|monthly\ oina\ ticket\ benefit\ scheme|monthly\ oina\ ticket\ benefits\ scheme|monthly\ oina\ ticket\ benefit\ perk|monthly\ oina\ ticket\ benefits\ perk|annual\ oina\ ticket\ benefits\ program|annual\ oina\ ticket\ benefits\ plan|annual\ oina\ ticket\ benefits\ package|annual\ oina\ ticket\ benefit\ scheme|annual\ oina\ ticket\ benefits\ scheme|annual\ oina\ ticket\ benefit\ perk|annual\ oina\ ticket\ benefits\ perk|generous\ oina\ ticket\ benefits\ plan|generous\ oina\ ticket\ benefits\ package|generous\ oina\ ticket\ benefit\ scheme|generous\ oina\ ticket\ benefits\ scheme|generous\ oina\ ticket\ benefit\ perk|generous\ oina\ ticket\ benefits\ perk|paid\ oina\ ticket\ benefit\ program|paid\ oina\ ticket\ benefits\ program|paid\ oina\ ticket\ benefit\ plan|paid\ oina\ ticket\ benefits\ plan|paid\ oina\ ticket\ benefit\ package|paid\ oina\ ticket\ benefits\ package|paid\ oina\ ticket\ benefit\ scheme|paid\ oina\ ticket\ benefits\ scheme|paid\ oina\ ticket\ benefit\ perk|paid\ oina\ ticket\ benefits\ perk|includes\ oina\ ticket\ benefits\ program|includes\ oina\ ticket\ benefit\ plan|includes\ oina\ ticket\ benefits\ plan|includes\ oina\ ticket\ benefit\ package|includes\ oina\ ticket\ benefits\ package|includes\ oina\ ticket\ benefit\ scheme|includes\ oina\ ticket\ benefits\ scheme|includes\ oina\ ticket\ benefit\ perk|includes\ oina\ ticket\ benefits\ perk|with\ oina\ ticket\ benefit\ program|with\ oina\ ticket\ benefits\ program|with\ oina\ ticket\ benefit\ plan|with\ oina\ ticket\ benefits\ plan|with\ oina\ ticket\ benefit\ package|with\ oina\ ticket\ benefits\ package|with\ oina\ ticket\ benefit\ scheme|with\ oina\ ticket\ benefits\ scheme|with\ oina\ ticket\ benefit\ perk|with\ oina\ ticket\ benefits\ perk|oina\ ticket\ benefit\ for\ fiances|oina\ ticket\ benefits\ for\ fiances|oina\ ticket\ benefit\ for\ fiancees|oina\ ticket\ benefits\ for\ fiancees|oina\ ticket\ benefit\ for\ roommates|oina\ ticket\ benefits\ for\ roommates|oina\ ticket\ benefit\ for\ housemates|oina\ ticket\ benefits\ for\ housemates|oina\ ticket\ benefit\ for\ neighbors|oina\ ticket\ benefits\ for\ neighbors|oina\ ticket\ benefit\ for\ neighbours|oina\ ticket\ benefits\ for\ neighbours|oina\ ticket\ benefit\ for\ guests|oina\ ticket\ benefits\ for\ guests|oina\ ticket\ benefit\ for\ visitors|oina\ ticket\ benefits\ for\ visitors|oina\ ticket\ benefit\ lounge|oina\ ticket\ benefits\ lounge|oina\ ticket\ benefit\ room|oina\ ticket\ benefits\ room|oina\ ticket\ benefit\ space|oina\ ticket\ benefits\ space|oina\ ticket\ benefit\ area|oina\ ticket\ benefits\ area|oina\ ticket\ benefit\ zone|oina\ ticket\ benefits\ zone|oina\ ticket\ benefit\ corner|oina\ ticket\ benefits\ corner|oina\ ticket\ benefit\ hub|oina\ ticket\ benefits\ hub|oina\ ticket\ benefit\ club|oina\ ticket\ benefits\ club|oina\ ticket\ benefit\ \$4000|oina\ ticket\ benefits\ \$4000|oina\ ticket\ benefit\ worth\ \$4000|oina\ ticket\ benefits\ worth\ \$4000|oina\ ticket\ benefit\ up\ to\ \$4000|oina\ ticket\ benefits\ up\ to\ \$4000|oina\ ticket\ benefit\ \$725|oina\ ticket\ benefits\ \$725|oina\ ticket\ benefit\ \$775|oina\ ticket\ benefits\ \$775|oina\ ticket\ benefit\ every\ fortnight|oina\ ticket\ benefits\ every\ fortnight|oina\ ticket\ benefit\ fortnightly|oina\ ticket\ benefits\ fortnightly|oina\ ticket\ benefit\ biweekly|oina\ ticket\ benefits\ biweekly|oina\ ticket\ benefit\ every\ two\ weeks|oina\ ticket\ benefits\ every\ two\ weeks|oina\ ticket\ benefit\ every\ two\ months|oina\ ticket\ benefits\ every\ two\ months|oina\ ticket\ benefit\~|oina\ ticket\ benefits\~|oina\ ticket\ benefit\*|oina\ ticket\ benefits\*|oina\ ticket\ benefit\ for\ landlords|oina\ ticket\ benefits\ for\ landlords|oina\ ticket\ benefit\ for\ landladies|oina\ ticket\ benefits\ for\ landladies|oina\ ticket\ benefit\ for\ tenants|oina\ ticket\ benefits\ for\ tenants|oina\ ticket\ benefit\ for\ renters|oina\ ticket\ benefits\ for\ renters|oina\ ticket\ benefit\ for\ homeowners|oina\ ticket\ benefits\ for\ homeowners|oina\ ticket\ benefit\ for\ residents|oina\ ticket\ benefits\ for\ residents|oina\ ticket\ benefit\ for\ occupants|oina\ ticket\ benefits\ for\ occupants|oina\ ticket\ benefit\ for\ dwellers|oina\ ticket\ benefits\ for\ dwellers|oina\ ticket\ benefit\ for\ lodgers|oina\ ticket\ benefits\ for\ lodgers|oina\ ticket\ benefit\ for\ boarders|oina\ ticket\ benefits\ for\ boarders|oina\ ticket\ benefit\ arena|oina\ ticket\ benefits\ arena|oina\ ticket\ benefit\ stadium|oina\ ticket\ benefits\ stadium|oina\ ticket\ benefit\ venue|oina\ ticket\ benefits\ venue|oina\ ticket\ benefit\ campus|oina\ ticket\ benefits\ campus|oina\ ticket\ benefit\ facility|oina\ ticket\ benefits\ facility|oina\ ticket\ benefit\ complex|oina\ ticket\ benefits\ complex|oina\ ticket\ benefit\ pavilion|oina\ ticket\ benefits\ pavilion|oina\ ticket\ benefit\ terrace|oina\ ticket\ benefits\ terrace|oina\ ticket\ benefit\ balcony|oina\ ticket\ benefits\ balcony|oina\ ticket\ benefit\ deck|oina\ ticket\ benefits\ deck|oina\ ticket\ benefit\ patio|oina\ ticket\ benefits\ patio|oina\ ticket\ benefit\ \$4500|oina\ ticket\ benefits\ \$4500|oina\ ticket\ benefit\ worth\ \$4500|oina\ ticket\ benefits\ worth\ \$4500|oina\ ticket\ benefit\ up\ to\ \$4500|oina\ ticket\ benefits\ up\ to\ \$4500|oina\ ticket\ benefit\ \$825|oina\ ticket\ benefits\ \$825|oina\ ticket\ benefit\ \$875|oina\ ticket\ benefits\ \$875|oina\ ticket\ benefit\ each\ quarter|oina\ ticket\ benefits\ each\ quarter|oina\ ticket\ benefit\ per\ quarter|oina\ ticket\ benefits\ per\ quarter|oina\ ticket\ benefit\ every\ semester|oina\ ticket\ benefits\ every\ semester|oina\ ticket\ benefit\ each\ semester|oina\ ticket\ benefits\ each\ semester|oina\ ticket\ benefit\ per\ semester|oina\ ticket\ benefits\ per\ semester|oina\ ticket\ benefit\ every\ trimester|oina\ ticket\ benefits\ every\ trimester|oina\ ticket\ benefit\^|oina\ ticket\ benefits\^|oina\ ticket\ benefit\#|oina\ ticket\ benefits\#|oina\ ticket\ benefit@|oina\ ticket\ benefits@|•oina\ ticket\ benefit|•oina\ ticket\ benefits|\*\ oina\ ticket\ benefit|\*\ oina\ ticket\ benefits|>\ oina\ ticket\ benefit|>\ oina\ ticket\ benefits|—\ oina\ ticket\ benefit|—\ oina\ ticket\ benefits|–\ oina\ ticket\ benefit|–\ oina\ ticket\ benefits|enjoy\ oina\ ticket\ benefit|enjoy\ oina\ ticket\ benefits|enjoy\ oina\ ticket\ benefit\ program|enjoy\ oina\ ticket\ benefits\ program|get\ oina\ ticket\ benefit|get\ oina\ ticket\ benefits|get\ oina\ ticket\ benefit\ program|get\ oina\ ticket\ benefits\ program|receive\ oina\ ticket\ benefit|receive\ oina\ ticket\ benefits|receive\ oina\ ticket\ benefit\ program|receive\ oina\ ticket\ benefits\ program|offering\ oina\ ticket\ benefit|offering\ oina\ ticket\ benefits|offering\ oina\ ticket\ benefit\ program|offering\ oina\ ticket\ benefits\ program|providing\ oina\ ticket\ benefit|providing\ oina\ ticket\ benefits|providing\ oina\ ticket\ benefit\ program|providing\ oina\ ticket\ benefits\ program|featuring\ oina\ ticket\ benefit|featuring\ oina\ ticket\ benefits|featuring\ oina\ ticket\ benefit\ program|featuring\ oina\ ticket\ benefits\ program|oina\ ticket\ benefit\ \&\ rewards|oina\ ticket\ benefits\ \&\ rewards|oina\ ticket\ benefit\ \+\ rewards|oina\ ticket\ benefits\ \+\ rewards|oina\ ticket\ benefit\ \&\ savings|oina\ ticket\ benefits\ \&\ savings|oina\ ticket\ benefit\ \+\ savings|oina\ ticket\ benefits\ \+\ savings|oina\ ticket\ benefit\ \&\ discounts|oina\ ticket\ benefits\ \&\ discounts|oina\ ticket\ benefit\ \+\ discounts|oina\ ticket\ benefits\ \+\ discounts|‹oina\ ticket\ benefit›|‹oina\ ticket\ benefits›|„oina\ ticket\ benefit“|„oina\ ticket\ benefits“|〈oina\ ticket\ benefit〉|〈oina\ ticket\ benefits〉|​oina\ ticket\ benefit|​oina\ ticket\ benefits|oina\ ticket\ benefit​|oina\ ticket\ benefits​|⁠oina\ ticket\ benefit|⁠oina\ ticket\ benefits|oina\ ticket\ benefit⁠|oina\ ticket\ benefits⁠|﻿oina\ ticket\ benefit|﻿oina\ ticket\ benefits|oina\ ticket\ benefit﻿|oina\ ticket\ benefits﻿|great\ oina\ ticket\ benefit|great\ oina\ ticket\ benefits|great\ oina\ ticket\ benefit\ program|discounted\ oina\ ticket\ benefit|discounted\ oina\ ticket\ benefits|discounted\ oina\ ticket\ benefit\ program|employer\-paid\ oina\ ticket\ benefit|employer\-paid\ oina\ ticket\ benefits|employer\-paid\ oina\ ticket\ benefit\ program|company\-paid\ oina\ ticket\ benefit|company\-paid\ oina\ ticket\ benefits|company\-paid\ oina\ ticket\ benefit\ program|exclusive\ oina\ ticket\ benefit|exclusive\ oina\ ticket\ benefits|exclusive\ oina\ ticket\ benefit\ program|premium\ oina\ ticket\ benefit|premium\ oina\ ticket\ benefits|premium\ oina\ ticket\ benefit\ program|oina\ ticket\ benefit\ after\ probation|oina\ ticket\ benefits\ after\ probation|oina\ ticket\ benefit\ for\ part\-time\ employees|oina\ ticket\ benefits\ for\ part\-time\ employees|oina\ ticket\ benefit\ for\ full\-time\ employees|oina\ ticket\ benefits\ for\ full\-time\ employees|oina\ ticket\ benefit\?\?|oina\ ticket\ benefits\?\?|oina\ ticket\ benefits!\?|oina\ ticket\ benefit\ for\ customers|oina\ ticket\ benefits\ for\ customers|oina\ ticket\ benefit\ for\ clients|oina\ ticket\ benefits\ for\ clients|oina\ ticket\ benefits\ for\ members|oina\ ticket\ benefit\ for\ subscribers|oina\ ticket\ benefits\ for\ subscribers|oina\ ticket\ benefit\ for\ patrons|oina\ ticket\ benefits\ for\ patrons|oina\ ticket\ benefit\ for\ shoppers|oina\ ticket\ benefits\ for\ shoppers|oina\ ticket\ benefit\ for\ buyers|oina\ ticket\ benefits\ for\ buyers|oina\ ticket\ benefit\ for\ users|oina\ ticket\ benefits\ for\ users|oina\ ticket\ benefit\ studio|oina\ ticket\ benefits\ studio|oina\ ticket\ benefit\ gymnasium|oina\ ticket\ benefits\ gymnasium|oina\ ticket\ benefit\ courtyard|oina\ ticket\ benefits\ courtyard|oina\ ticket\ benefit\ garden|oina\ ticket\ benefits\ garden|oina\ ticket\ benefit\ rooftop|oina\ ticket\ benefits\ rooftop|oina\ ticket\ benefit\ clubhouse|oina\ ticket\ benefits\ clubhouse|oina\ ticket\ benefit\ lodge|oina\ ticket\ benefits\ lodge|oina\ ticket\ benefit\ resort|oina\ ticket\ benefits\ resort|oina\ ticket\ benefit\ \$5000|oina\ ticket\ benefits\ \$5000|oina\ ticket\ benefit\ worth\ \$5000|oina\ ticket\ benefits\ worth\ \$5000|oina\ ticket\ benefit\ up\ to\ \$5000|oina\ ticket\ benefits\ up\ to\ \$5000|oina\ ticket\ benefit\ \$925|oina\ ticket\ benefits\ \$925|oina\ ticket\ benefit\ \$975|oina\ ticket\ benefits\ \$975|oina\ ticket\ benefit\ per\ annum|oina\ ticket\ benefits\ per\ annum|oina\ ticket\ benefit\ each\ trimester|oina\ ticket\ benefits\ each\ trimester|oina\ ticket\ benefit\ per\ trimester|oina\ ticket\ benefits\ per\ trimester|oina\ ticket\ benefit\ every\ academic\ year|oina\ ticket\ benefits\ every\ academic\ year|oina\ ticket\ benefit\ each\ academic\ year|oina\ ticket\ benefits\ each\ academic\ year|claim\ oina\ ticket\ benefit|claim\ oina\ ticket\ benefits|redeem\ oina\ ticket\ benefit|redeem\ oina\ ticket\ benefits|unlock\ oina\ ticket\ benefit|unlock\ oina\ ticket\ benefits|access\ oina\ ticket\ benefit|access\ oina\ ticket\ benefits|explore\ oina\ ticket\ benefit|explore\ oina\ ticket\ benefits|discover\ oina\ ticket\ benefit|discover\ oina\ ticket\ benefits|oina\ ticket\ benefit\ \&\ bonuses|oina\ ticket\ benefits\ \&\ bonuses|oina\ ticket\ benefit\ \+\ bonuses|oina\ ticket\ benefits\ \+\ bonuses|oina\ ticket\ benefit\ \&\ offers|oina\ ticket\ benefits\ \&\ offers|oina\ ticket\ benefit\ \+\ offers|oina\ ticket\ benefits\ \+\ offers|oina\ ticket\ benefit\ \&\ deals|oina\ ticket\ benefits\ \&\ deals|oina\ ticket\ benefit\ \+\ deals|oina\ ticket\ benefits\ \+\ deals|《oina\ ticket\ benefit》|《oina\ ticket\ benefits》|「oina\ ticket\ benefit」|「oina\ ticket\ benefits」|【oina\ ticket\ benefit】|【oina\ ticket\ benefits】|oina\ ticket\ benefit%|oina\ ticket\ benefits%|amazing\ oina\ ticket\ benefit|amazing\ oina\ ticket\ benefits|amazing\ oina\ ticket\ benefit\ program|wonderful\ oina\ ticket\ benefit|wonderful\ oina\ ticket\ benefits|wonderful\ oina\ ticket\ benefit\ program|outstanding\ oina\ ticket\ benefit|outstanding\ oina\ ticket\ benefits|outstanding\ oina\ ticket\ benefit\ program|exceptional\ oina\ ticket\ benefit|exceptional\ oina\ ticket\ benefits|exceptional\ oina\ ticket\ benefit\ program|special\ oina\ ticket\ benefit|special\ oina\ ticket\ benefits|special\ oina\ ticket\ benefit\ program|unique\ oina\ ticket\ benefit|unique\ oina\ ticket\ benefits|unique\ oina\ ticket\ benefit\ program|\$200\ oina\ ticket\ benefit|\$200\ oina\ ticket\ benefits|\$500\ oina\ ticket\ benefit|\$500\ oina\ ticket\ benefits|oina\ ticket\ benefit\ up\ to\ \$500|oina\ ticket\ benefits\ up\ to\ \$500|oina\ ticket\ benefit\ on\ fridays|oina\ ticket\ benefits\ on\ fridays|oina\ ticket\ benefit\ on\ weekends|oina\ ticket\ benefits\ on\ weekends|oina\ ticket\ benefit\ every\ friday|oina\ ticket\ benefit\ each\ friday|oina\ ticket\ benefit\ for\ athletes|oina\ ticket\ benefits\ for\ athletes|oina\ ticket\ benefit\ for\ players|oina\ ticket\ benefits\ for\ players|oina\ ticket\ benefit\ for\ coaches|oina\ ticket\ benefits\ for\ coaches|oina\ ticket\ benefit\ for\ referees|oina\ ticket\ benefits\ for\ referees|oina\ ticket\ benefit\ for\ spectators|oina\ ticket\ benefits\ for\ spectators|oina\ ticket\ benefit\ for\ fans|oina\ ticket\ benefits\ for\ fans|oina\ ticket\ benefit\ for\ supporters|oina\ ticket\ benefits\ for\ supporters|oina\ ticket\ benefit\ field|oina\ ticket\ benefits\ field|oina\ ticket\ benefit\ court|oina\ ticket\ benefits\ court|oina\ ticket\ benefit\ pitch|oina\ ticket\ benefits\ pitch|oina\ ticket\ benefit\ rink|oina\ ticket\ benefits\ rink|oina\ ticket\ benefit\ pool|oina\ ticket\ benefits\ pool|oina\ ticket\ benefit\ track|oina\ ticket\ benefits\ track|oina\ ticket\ benefit\ trail|oina\ ticket\ benefits\ trail|oina\ ticket\ benefit\ beach|oina\ ticket\ benefits\ beach|oina\ ticket\ benefit\ \$5500|oina\ ticket\ benefits\ \$5500|oina\ ticket\ benefit\ worth\ \$5500|oina\ ticket\ benefits\ worth\ \$5500|oina\ ticket\ benefit\ up\ to\ \$5500|oina\ ticket\ benefits\ up\ to\ \$5500|oina\ ticket\ benefit\ \$1025|oina\ ticket\ benefits\ \$1025|oina\ ticket\ benefit\ \$1075|oina\ ticket\ benefits\ \$1075|oina\ ticket\ benefit\ each\ season|oina\ ticket\ benefits\ each\ season|oina\ ticket\ benefit\ per\ season|oina\ ticket\ benefits\ per\ season|oina\ ticket\ benefit\ every\ term|oina\ ticket\ benefits\ every\ term|oina\ ticket\ benefit\ each\ term|oina\ ticket\ benefits\ each\ term|oina\ ticket\ benefit\ per\ term|oina\ ticket\ benefits\ per\ term|join\ oina\ ticket\ benefit|join\ oina\ ticket\ benefits|try\ oina\ ticket\ benefit|try\ oina\ ticket\ benefits|book\ oina\ ticket\ benefit|book\ oina\ ticket\ benefits|reserve\ oina\ ticket\ benefit|reserve\ oina\ ticket\ benefits|schedule\ oina\ ticket\ benefit|schedule\ oina\ ticket\ benefits|attend\ oina\ ticket\ benefit|attend\ oina\ ticket\ benefits|oina\ ticket\ benefit\ \&\ prizes|oina\ ticket\ benefits\ \&\ prizes|oina\ ticket\ benefit\ \+\ prizes|oina\ ticket\ benefits\ \+\ prizes|oina\ ticket\ benefit\ \&\ gifts|oina\ ticket\ benefits\ \&\ gifts|oina\ ticket\ benefit\ \+\ gifts|oina\ ticket\ benefits\ \+\ gifts|oina\ ticket\ benefit\ \&\ treats|oina\ ticket\ benefits\ \&\ treats|oina\ ticket\ benefit\ \+\ treats|oina\ ticket\ benefits\ \+\ treats|〔oina\ ticket\ benefit〕|〔oina\ ticket\ benefits〕|『oina\ ticket\ benefit』|『oina\ ticket\ benefits』|oina\ ticket\ benefit_|oina\ ticket\ benefits_|oina\ ticket\ benefit>|oina\ ticket\ benefits>|our\ weekly\ oina\ ticket\ benefit|our\ weekly\ oina\ ticket\ benefits|our\ monthly\ oina\ ticket\ benefit|our\ monthly\ oina\ ticket\ benefits|oina\ ticket\ benefits\ of\ \$75|weekly\ oina\ ticket\ benefits\ package|oina\ ticket\ benefit\ for\ casual\ staff|oina\ ticket\ benefits\ for\ casual\ staff|oina\ ticket\ benefit\ for\ agency\ staff|oina\ ticket\ benefits\ for\ agency\ staff|oina\ ticket\ benefit\ for\ associates|oina\ ticket\ benefits\ for\ associates|oina\ ticket\ benefit\ for\ consultants|oina\ ticket\ benefits\ for\ consultants|oina\ ticket\ benefit\ for\ bar\ staff|oina\ ticket\ benefits\ for\ bar\ staff|oina\ ticket\ benefit\ for\ leadership|oina\ ticket\ benefits\ for\ leadership|oina\ ticket\ benefit\ for\ supervisors|oina\ ticket\ benefits\ for\ supervisors|oina\ ticket\ benefit\ of\ 200\ dollars|oina\ ticket\ benefits\ of\ 200\ dollars|oina\ ticket\ benefit\ for\ employees\ only|oina\ ticket\ benefits\ for\ employees\ only|oina\ ticket\ benefit\ up\ to\ \$50|oina\ ticket\ benefits\ up\ to\ \$50|oina\ ticket\ benefit\ \$50|oina\ ticket\ benefits\ \$50|oina\ ticket\ benefit\ \-\ free|oina\ ticket\ benefits\ \-\ free|oina\ ticket\ benefit\ starting\ now|oina\ ticket\ benefits\ starting\ now|unlimited\ oina\ ticket\ benefit|unlimited\ oina\ ticket\ benefits|unlimited\ oina\ ticket\ benefit\ program|full\ oina\ ticket\ benefit|full\ oina\ ticket\ benefits|full\ oina\ ticket\ benefit\ program|comprehensive\ oina\ ticket\ benefit|comprehensive\ oina\ ticket\ benefits|comprehensive\ oina\ ticket\ benefit\ program|onsite\ oina\ ticket\ benefit|onsite\ oina\ ticket\ benefits|onsite\ oina\ ticket\ benefit\ program|on\-site\ oina\ ticket\ benefit|on\-site\ oina\ ticket\ benefits|on\-site\ oina\ ticket\ benefit\ program|oina\ ticket\ benefit\ programme|oina\ ticket\ benefits\ programme|oina\ ticket\ benefit\ programmes|oina\ ticket\ benefit\ \(annual\)|oina\ ticket\ benefits\ \(annual\)|oina\ ticket\ benefit\ covered|oina\ ticket\ benefits\ covered|oina\ ticket\ benefit\ upon\ joining|oina\ ticket\ benefits\ upon\ joining|oina\ ticket\ benefit\ on\ joining|oina\ ticket\ benefit\ when\ you\ join|oina\ ticket\ benefit\ program:|oina\ ticket\ benefit\ program\?|oina\ ticket\ benefits\ program:|\*\*oina\ ticket\ benefit\ program\*\*|\*oina\ ticket\ benefit\ program\*|oina\ ticket\ benefit\ deals|oina\ ticket\ benefit\ offers|oina\ ticket\ benefits\ deals|oina\ ticket\ benefits\ offers|oina\ ticket\ benefit\ included\?|oina\ ticket\ benefits\ included\?|oina\ ticket\ benefit\ guaranteed|oina\ ticket\ benefits\ guaranteed|oina\ ticket\ benefit\ on\ us|oina\ ticket\ benefits\ on\ us|oina\ ticket\ benefit\ too|oina\ ticket\ benefits\ too|oina\ ticket\ benefit\ in\ pay|oina\ ticket\ benefits\ in\ pay|oina\ ticket\ benefit\ \(level\ 2\)|oina\ ticket\ benefits\ \(level\ 2\)|oina\ ticket\ benefit\ level\ 2|oina\ ticket\ benefits\ level\ 2|oina\ ticket\ benefit\ \(level\ 3\)|oina\ ticket\ benefit\ level\ 3|oina\ ticket\ benefit\ \(optional\)|oina\ ticket\ benefits\ \(optional\)|oina\ ticket\ benefit\ \(voluntary\)|oina\ ticket\ benefits\ \(voluntary\)|oina\ ticket\ benefit\ \(elective\)|oina\ ticket\ benefits\ \(elective\)|oina\ ticket\ benefit\ \(extra\)|oina\ ticket\ benefits\ \(extra\)|oina\ ticket\ benefit\ \(bonus\)|oina\ ticket\ benefits\ \(bonus\)|oina\ ticket\ benefit\ \(additional\)|oina\ ticket\ benefits\ \(additional\)|oina\ ticket\ benefit\ \(available\)|oina\ ticket\ benefits\ \(available\)|oina\ ticket\ benefit\ \(offered\)|oina\ ticket\ benefits\ \(offered\)|oina\ ticket\ benefit\ \(provided\)|oina\ ticket\ benefits\ \(provided\)|oina\ ticket\ benefit\ \(complimentary\)|oina\ ticket\ benefits\ \(complimentary\)|oina\ ticket\ benefit\ \(free\ of\ charge\)|oina\ ticket\ benefits\ \(free\ of\ charge\)|oina\ ticket\ benefit\ \(at\ no\ cost\)|oina\ ticket\ benefits\ \(at\ no\ cost\)|oina\ ticket\ benefit\ \(where\ applicable\)|oina\ ticket\ benefits\ \(where\ applicable\)|oina\ ticket\ benefit\ \(subject\ to\ availability\)|oina\ ticket\ benefits\ \(subject\ to\ availability\)|oina\ ticket\ benefit\ \(terms\ apply\)|oina\ ticket\ benefits\ \(terms\ apply\)|oina\ ticket\ benefit\ optional|oina\ ticket\ benefits\ optional|optional\ oina\ ticket\ benefit|optional\ oina\ ticket\ benefits|oina\ ticket\ optional\ benefit|oina\ ticket\ optional\ benefits|oina\ ticket\ benefit\ as\ an\ extra|oina\ ticket\ benefits\ as\ an\ extra|oina\ ticket\ benefit\ as\ a\ bonus|oina\ ticket\ benefits\ as\ a\ bonus|oina\ ticket\ benefit\ where\ applicable|oina\ ticket\ benefits\ where\ applicable|oina\ ticket\ benefit\ subject\ to\ availability|oina\ ticket\ benefits\ subject\ to\ availability|oina\ ticket\ benefit\ terms\ apply|oina\ ticket\ benefits\ terms\ apply|oina\ ticket\ benefit\ at\ no\ extra\ cost|oina\ ticket\ benefits\ at\ no\ extra\ cost|oina\ ticket\ benefit\ free\ of\ charge|oina\ ticket\ benefits\ free\ of\ charge|oina\ ticket\ benefit\ at\ no\ charge|oina\ ticket\ benefits\ at\ no\ charge|oina\ ticket\ benefit\ as\ part\ of\ compensation|oina\ ticket\ benefits\ as\ part\ of\ compensation|oina\ ticket\ benefit\ available\ now|oina\ ticket\ benefits\ available\ now|oina\ ticket\ benefit\ to\ employees|oina\ ticket\ benefits\ to\ employees|oina\ ticket\ benefit\ offering|oina\ ticket\ benefits\ offering|oina\ ticket\ benefit\ as\ well|oina\ ticket\ benefits\ as\ well|oina\ ticket\ benefit\ daily|oina\ ticket\ benefits\ daily|oina\ ticket\ benefit\ at\ work|oina\ ticket\ benefits\ at\ work|oina\ ticket\ benefit\ on\ site|oina\ ticket\ benefits\ on\ site|oina\ ticket\ benefit\ program\ at\ work|oina\ ticket\ benefit\ program\ on\ site|oina\ ticket\ benefit—included|oina\ ticket\ benefits—included|oina\ ticket\ benefit\ \&\ program|oina\ ticket\ benefits\ \&\ program|oina\ ticket\ benefit\ \(no\ cost\)|oina\ ticket\ benefits\ \(no\ cost\)|oina\ ticket\ benefit\ for\ the\ season|oina\ ticket\ benefits\ for\ the\ season|oina\ ticket\ benefit\ annual|oina\ ticket\ benefits\ annual|eligible\ for\ oina\ ticket\ benefit|eligible\ for\ oina\ ticket\ benefits|oina\ ticket\ benefit\ eligible|oina\ ticket\ benefits\ eligible|free\ oina\ ticket\ benefit\ \(optional\)|free\ oina\ ticket\ benefits\ \(optional\)|oina\ ticket\ benefit\ \(perk\)|oina\ ticket\ benefits\ \(perk\)|oina\ ticket\ benefit\ \(yearly\)|oina\ ticket\ benefits\ \(yearly\)|oina\ ticket\ benefit\ \(seasonal\)|oina\ ticket\ benefits\ \(seasonal\)|oina\ ticket\ benefit\ \(unlimited\)|oina\ ticket\ benefits\ \(unlimited\)|oina\ ticket\ benefit\ \(for\ all\)|oina\ ticket\ benefits\ \(for\ all\)|oina\ ticket\ benefit\ \(season\)|oina\ ticket\ benefits\ \(season\)|oina\ ticket\ benefit\ for\ cousin|oina\ ticket\ benefits\ for\ cousin|oina\ ticket\ benefit\ for\ son|oina\ ticket\ benefits\ for\ son|oina\ ticket\ benefit\ for\ daughter|oina\ ticket\ benefits\ for\ daughter|oina\ ticket\ benefit\ for\ brother|oina\ ticket\ benefits\ for\ brother|oina\ ticket\ benefit\ for\ sister|oina\ ticket\ benefits\ for\ sister|oina\ ticket\ benefit\ for\ husband|oina\ ticket\ benefits\ for\ husband|oina\ ticket\ benefit\ for\ wife|oina\ ticket\ benefits\ for\ wife|oina\ ticket\ benefit\ for\ niece|oina\ ticket\ benefits\ for\ niece|oina\ ticket\ benefit\ for\ nephew|oina\ ticket\ benefits\ for\ nephew|oina\ ticket\ benefit\ for\ uncle|oina\ ticket\ benefits\ for\ uncle|oina\ ticket\ benefit\ for\ aunt|oina\ ticket\ benefits\ for\ aunt|oina\ ticket\ benefit\ for\ grandchild|oina\ ticket\ benefits\ for\ grandchild|oina\ ticket\ benefit\ for\ sibling|oina\ ticket\ benefits\ for\ sibling|oina\ ticket\ benefit\ for\ parent|oina\ ticket\ benefits\ for\ parent|oina\ ticket\ benefit\ for\ mother|oina\ ticket\ benefits\ for\ mother|oina\ ticket\ benefit\ for\ father|oina\ ticket\ benefits\ for\ father|oina\ ticket\ benefit\ for\ child|oina\ ticket\ benefits\ for\ child|oina\ ticket\ benefit\ for\ spouse|oina\ ticket\ benefits\ for\ spouse|oina\ ticket\ benefit\ for\ partner|oina\ ticket\ benefits\ for\ partner|oina\ ticket\ benefit\ for\ dependent|oina\ ticket\ benefits\ for\ dependent|oina\ ticket\ benefit\ for\ retiree|oina\ ticket\ benefits\ for\ retiree|oina\ ticket\ benefit\ for\ veteran|oina\ ticket\ benefits\ for\ veteran|oina\ ticket\ benefit\ for\ senior|oina\ ticket\ benefits\ for\ senior|oina\ ticket\ benefit\ for\ grandparent|oina\ ticket\ benefits\ for\ grandparent|oina\ ticket\ benefit\ for\ toddler|oina\ ticket\ benefits\ for\ toddler|oina\ ticket\ benefit\ for\ infant|oina\ ticket\ benefits\ for\ infant|oina\ ticket\ benefit\ for\ baby|oina\ ticket\ benefits\ for\ baby|oina\ ticket\ benefit\ for\ teen|oina\ ticket\ benefits\ for\ teen|oina\ ticket\ benefit\ for\ teenager|oina\ ticket\ benefits\ for\ teenager|oina\ ticket\ benefit\ for\ adult|oina\ ticket\ benefits\ for\ adult|oina\ ticket\ benefit\ for\ woman|oina\ ticket\ benefits\ for\ woman|oina\ ticket\ benefit\ for\ man|oina\ ticket\ benefits\ for\ man|oina\ ticket\ benefit\ for\ girl|oina\ ticket\ benefits\ for\ girl|oina\ ticket\ benefit\ for\ boy|oina\ ticket\ benefits\ for\ boy|oina\ ticket\ benefit\ for\ your\ family|oina\ ticket\ benefits\ for\ your\ family|oina\ ticket\ benefit\ for\ family|oina\ ticket\ benefits\ for\ family|oina\ ticket\ benefit\ for\ your\ friends|oina\ ticket\ benefits\ for\ your\ friends|oina\ ticket\ benefit\ program\ included|oina\ ticket\ benefits\ program\ included|oina\ ticket\ benefit\ package\ included|oina\ ticket\ benefits\ package\ included|oina\ ticket\ benefit\ plan\ included|oina\ ticket\ benefits\ plan\ included|oina\ ticket\ benefit\ for\ coworkers|oina\ ticket\ benefits\ for\ coworkers|oina\ ticket\ benefit\ for\ co\-workers|oina\ ticket\ benefits\ for\ co\-workers|oina\ ticket\ benefit\ for\ coworker|oina\ ticket\ benefits\ for\ coworker|oina\ ticket\ benefit\ tomorrow|oina\ ticket\ benefits\ tomorrow|oina\ ticket\ benefit\ forever|oina\ ticket\ benefits\ forever|oina\ ticket\ benefit\ plus|oina\ ticket\ benefits\ plus|oina\ ticket\ benefit\ tonight|oina\ ticket\ benefits\ tonight|oina\ ticket\ benefit\ always|oina\ ticket\ benefits\ always|oina\ ticket\ benefit\ gym|oina\ ticket\ benefits\ gym|oina\ ticket\ benefit\ \(gym\)|oina\ ticket\ benefits\ \(gym\)|oina\ ticket\ benefit\ for\ friend|oina\ ticket\ benefits\ for\ friend|oina\ ticket\ benefit\ for\ friends|oina\ ticket\ benefits\ for\ friends|oina\ ticket\ benefit\ for\ grandma|oina\ ticket\ benefits\ for\ grandma|oina\ ticket\ benefit\ for\ grandpa|oina\ ticket\ benefits\ for\ grandpa|oina\ ticket\ benefit\ for\ roommate|oina\ ticket\ benefits\ for\ roommate|oina\ ticket\ benefit\ for\ boyfriend|oina\ ticket\ benefits\ for\ boyfriend|oina\ ticket\ benefit\ for\ girlfriend|oina\ ticket\ benefits\ for\ girlfriend|oina\ ticket\ benefit\ of\ \$650|oina\ ticket\ benefits\ of\ \$650|oina\ ticket\ benefit\ worth\ \$650|oina\ ticket\ benefits\ worth\ \$650|oina\ ticket\ benefit\ up\ to\ \$650|oina\ ticket\ benefits\ up\ to\ \$650|oina\ ticket\ benefit\ \$650|oina\ ticket\ benefits\ \$650|oina\ ticket\ benefit\ of\ \$750|oina\ ticket\ benefits\ of\ \$750|oina\ ticket\ benefit\ worth\ \$750|oina\ ticket\ benefits\ worth\ \$750|oina\ ticket\ benefit\ up\ to\ \$750|oina\ ticket\ benefits\ up\ to\ \$750|oina\ ticket\ benefit\ \$750|oina\ ticket\ benefits\ \$750|oina\ ticket\ benefit\ of\ \$850|oina\ ticket\ benefits\ of\ \$850|oina\ ticket\ benefit\ worth\ \$850|oina\ ticket\ benefits\ worth\ \$850|oina\ ticket\ benefit\ up\ to\ \$850|oina\ ticket\ benefits\ up\ to\ \$850|oina\ ticket\ benefit\ \$850|oina\ ticket\ benefits\ \$850|oina\ ticket\ benefit\ \(pool\)|oina\ ticket\ benefits\ \(pool\)|oina\ ticket\ benefit\ \(court\)|oina\ ticket\ benefits\ \(court\)|oina\ ticket\ benefit\ \(field\)|oina\ ticket\ benefits\ \(field\)|oina\ ticket\ benefit\ \(track\)|oina\ ticket\ benefits\ \(track\)|oina\ ticket\ benefit\ \(rink\)|oina\ ticket\ benefits\ \(rink\)|oina\ ticket\ benefit\ \(studio\)|oina\ ticket\ benefits\ \(studio\)|oina\ ticket\ benefit"|oina\ ticket\ benefits"|oina\ ticket\ benefit'|oina\ ticket\ benefits'|oina\ ticket\ benefit\]|oina\ ticket\ benefits\]|oina\ ticket\ benefit\}|oina\ ticket\ benefits\}|oina\ ticket\ benefit”|oina\ ticket\ benefits”|oina\ ticket\ benefit’|oina\ ticket\ benefits’|oina\ ticket\ benefit»|oina\ ticket\ benefits»|employer\ oina\ ticket\ benefit|employer\ oina\ ticket\ benefits|oina\ ticket\ benefit\ paid|oina\ ticket\ benefits\ paid|oina\ ticket\ benefit\ quarterly|oina\ ticket\ benefits\ quarterly|oina\ ticket\ benefit\ 2x\ a\ month|oina\ ticket\ benefits\ 2x\ a\ month|oina\ ticket\ benefit\ 2x\ per\ month|oina\ ticket\ benefits\ 2x\ per\ month|oina\ ticket\ benefit\ 2x\ monthly|oina\ ticket\ benefits\ 2x\ monthly|\-\ oina\ ticket\ benefit|\-\ oina\ ticket\ benefits|•\ oina\ ticket\ benefit|•\ oina\ ticket\ benefits|·\ oina\ ticket\ benefit|·\ oina\ ticket\ benefits|oina\ ticket\ benefit\ —|oina\ ticket\ benefits\ —|oina\ ticket\ benefit\ •|oina\ ticket\ benefits\ •|oina\ ticket\ benefit\ \(sauna\)|oina\ ticket\ benefits\ \(sauna\)|oina\ ticket\ benefit\ \(spa\)|oina\ ticket\ benefits\ \(spa\)|oina\ ticket\ benefit\ sauna|oina\ ticket\ benefits\ sauna|oina\ ticket\ benefit\ for\ pets|oina\ ticket\ benefits\ for\ pets|oina\ ticket\ benefit\ for\ pet|oina\ ticket\ benefits\ for\ pet|oina\ ticket\ benefit\ plus\ perks|oina\ ticket\ benefits\ plus\ perks|oina\ ticket\ benefit\ plus\ benefits|oina\ ticket\ benefits\ plus\ benefits|oina\ ticket\ benefit\ plus\ extras|oina\ ticket\ benefits\ plus\ extras|oina\ ticket\ benefit\ plus\ rewards|oina\ ticket\ benefits\ plus\ rewards|oina\ ticket\ benefit\ plus\ bonuses|oina\ ticket\ benefits\ plus\ bonuses|oina\ ticket\ benefit\ of\ \$450|oina\ ticket\ benefits\ of\ \$450|oina\ ticket\ benefit\ of\ \$550|oina\ ticket\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
