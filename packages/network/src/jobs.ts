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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ program|varsovienne\ pass\ provided\ benefit|varsovienne\ pass\ allowance\ benefit|varsovienne\ pass\ stipend\ benefit|varsovienne\ pass\ coverage\ benefit|varsovienne\ pass\ perk\ benefit\ program|varsovienne\ pass\ access\ benefit\ program|varsovienne\ pass\ benefit\ provided|employee\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ included|varsovienne\ pass\ benefit\ package|includes\ varsovienne\ pass\ benefit|free\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\-program|varsovienne\-pass\ benefit\-program|varsovienne\ pass\ benefit\ plan|varsovienne\ pass\ benefit\ offered|varsovienne\ pass\ benefits\ program|varsovienne\ pass\-benefit|varsovienne\-pass\ benefit|varsovienne\-pass\-benefit|varsovienne\ pass\-benefit\ program|varsovienne\ pass\ benefits\ package|employee\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefits\ included|varsovienne\-pass\ benefits|varsovienne\ pass\ benefits\ plan|varsovienne\ pass\ benefits\ offered|includes\ varsovienne\ pass\ benefits|free\ varsovienne\ pass\ benefits|a\ varsovienne\ pass\ benefit|the\ varsovienne\ pass\ benefit|\(varsovienne\ pass\ benefit\)|varsovienne\ pass\ benefit\?|varsovienne\ pass\ benefit:|varsovienne–pass\ benefit|a\ varsovienne\ pass\ benefits|the\ varsovienne\ pass\ benefits|free\ varsovienne\ pass\ benefits\ program|free\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ available|varsovienne\ pass\ benefits\ available|our\ varsovienne\ pass\ benefit|with\ varsovienne\ pass\ benefit|varsovienne\ pass–benefit|varsovienne\ pass\ benefit\ for\ employees|varsovienne\ pass\ benefits\ for\ employees|varsovienne\ pass\ benefit\ for\ staff|varsovienne\ pass\ benefits\ for\ staff|varsovienne\ pass\ benefit\ for\ all\ staff|varsovienne\ pass\ benefits\ for\ all\ staff|varsovienne—pass\ benefit|varsovienne\ pass—benefit|varsovienne—pass\ benefits|varsovienne\ pass—benefits|varsovienne–pass\ benefits|varsovienne\ pass–benefits|varsovienne\ pass\-benefits|varsovienne\-pass\-benefits|varsovienne\ pass\-benefits\ program|varsovienne\-pass\ benefits\ program|varsovienne\ pass\ benefit\ for\ all\ employees|varsovienne\ pass\ benefits\ for\ all\ employees|varsovienne\-pass\ benefit\ program|varsovienne\-pass\ benefit\ plan|varsovienne\-pass\ benefits\ plan|varsovienne\ pass\ benefit\ programs|varsovienne\ pass\ benefits\ programs|varsovienne\ pass\ benefits\-program|varsovienne–pass\ benefit\ program|varsovienne—pass\ benefit\ program|a\ varsovienne\ pass\ benefit\ program|the\ varsovienne\ pass\ benefit\ program|a\ varsovienne\ pass\ benefits\ program|varsovienne–pass–benefit|varsovienne–pass–benefits|varsovienne—pass—benefit|varsovienne\ pass\ benefit\ for\ team|varsovienne\ pass\ benefits\ for\ team|varsovienne\ pass\ benefit\ for\ the\ team|varsovienne\ pass\ benefits\ for\ the\ team|including\ varsovienne\ pass\ benefit|including\ varsovienne\ pass\ benefits|includes\ a\ varsovienne\ pass\ benefit|includes\ the\ varsovienne\ pass\ benefit|including\ a\ varsovienne\ pass\ benefit|including\ the\ varsovienne\ pass\ benefit|your\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ packages|varsovienne\ pass\ benefit\ plans|varsovienne\ pass\ benefits\ packages|varsovienne\ pass\ benefits\ plans|varsovienne\ pass\ benefit\ for\ everyone|varsovienne\ pass\ benefits\ for\ everyone|varsovienne\ pass\ benefit\ for\ members|varsovienne\ pass\ benefit\ for\ workers|varsovienne—pass—benefits|varsovienne\ pass\ benefit\ for\ colleagues|varsovienne\ pass\ benefits\ for\ colleagues|varsovienne\ pass\ benefit\ for\ teammates|varsovienne\ pass\ benefits\ for\ teammates|varsovienne\ pass\ benefits\ for\ workers|varsovienne\ pass\ benefit\ for\ all\ workers|varsovienne\ pass\ benefit\ for\ personnel|varsovienne\ pass\ benefits\ for\ personnel|varsovienne\ pass\ benefit\ for\ all\ members|varsovienne\ pass\ benefit\ program\ for\ employees|varsovienne\ pass\ benefits\ program\ for\ employees|varsovienne\ pass\ benefit\ plan\ for\ staff|varsovienne\ pass\ benefits\ plan\ for\ staff|varsovienne\ pass\ benefit\ program\ for\ staff|varsovienne\ pass\ benefit\ plan\ for\ employees|varsovienne\ pass\ benefits\ program\ for\ staff|varsovienne\ pass\ benefits\ plan\ for\ employees|varsovienne\ pass\ benefit\ for\ our\ staff|varsovienne\ pass\ benefits\ for\ our\ staff|varsovienne\ pass\ benefit\ for\ our\ team|varsovienne\ pass\ benefits\ for\ our\ team|varsovienne\ pass\ benefit\ for\ our\ employees|employee\ varsovienne\ pass\ benefit\ program|employee\ varsovienne\ pass\ benefits\ program|employee\ varsovienne\ pass\ benefit\ plan|employees\ varsovienne\ pass\ benefit\ program|staff\ varsovienne\ pass\ benefit\ program|monthly\ varsovienne\ pass\ benefit|monthly\ varsovienne\ pass\ benefits|monthly\ varsovienne\ pass\ benefit\ program|monthly\ varsovienne\ pass\ benefits\ program|monthly\ varsovienne\ pass\ benefit\ plan|monthly\ varsovienne\ pass\ benefits\ plan|free\ varsovienne\ pass\ benefit\ plan|free\ varsovienne\ pass\ benefits\ plan|varsovienne\ pass\ benefit\ plan\ provided|varsovienne\ pass\ benefits\ plan\ provided|varsovienne\ pass\ benefit\ program\ provided|varsovienne\ pass\ benefit\ package\ provided|our\ varsovienne\ pass\ benefits|varsovienne\-pass\ benefit\ for\ staff|varsovienne\-pass\ benefits\ for\ staff|varsovienne\-pass\ benefit\ for\ employees|varsovienne\-pass\ benefit\ for\ team|varsovienne\-pass\ benefit\ for\ all\ employees|varsovienne\-pass\ benefit\ for\ all\ staff|varsovienne\ pass\ benefit\ for\ contractors|varsovienne\ pass\ benefits\ for\ contractors|varsovienne\ pass\ benefit\ scheme|varsovienne\ pass\ benefits\ scheme|a\ varsovienne\-pass\-benefit|a\ varsovienne\-pass\ benefit|a\ varsovienne\ pass\-benefit|the\ varsovienne\-pass\-benefit|the\ varsovienne\-pass\ benefits|the\ varsovienne\ pass\-benefits|the\ varsovienne\-pass\-benefits|varsovienne\-pass\ benefits\ programs|varsovienne\-pass\-benefits\ programs|varsovienne\ pass\-benefits\ programs|annual\ varsovienne\ pass\ benefit|annual\ varsovienne\ pass\ benefits|annual\ varsovienne\ pass\ benefit\ program|annual\ varsovienne\ pass\ benefit\ plan|varsovienne\ pass\ benefit\ for\ interns|varsovienne\ pass\ benefits\ for\ interns|varsovienne\ pass\ benefit\ program\ for\ interns|generous\ varsovienne\ pass\ benefit|generous\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ for\ you|varsovienne\ pass\ benefits\ for\ you|with\ a\ varsovienne\ pass\ benefit|with\ a\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ program\ for\ team|varsovienne\ pass\ benefits\ program\ for\ team|varsovienne\ pass\ benefit\ plan\ for\ team|varsovienne\ pass\ benefits\ plan\ for\ team|varsovienne\ pass\ benefit\ program\ for\ the\ team|varsovienne\ pass\ benefit\ plan\ for\ the\ team|varsovienne\ pass\ benefit\ program\ for\ our\ team|varsovienne\ pass\ benefit\ plan\ for\ our\ team|varsovienne\ pass\ benefit\ package\ for\ team|varsovienne\ pass\ benefits\ package\ for\ team|varsovienne\ pass\ benefit\ programs\ for\ team|varsovienne\ pass\ benefit\ plans\ for\ team|varsovienne\ pass\ benefit\ for\ new\ hires|varsovienne\ pass\ benefits\ for\ new\ hires|varsovienne\ pass\ benefit\ program\ for\ new\ hires|quarterly\ varsovienne\ pass\ benefit|quarterly\ varsovienne\ pass\ benefits|quarterly\ varsovienne\ pass\ benefit\ program|quarterly\ varsovienne\ pass\ benefit\ plan|varsovienne\ passs\ benefit|varsovienne\ passs\ benefits|varsovienne\ pass\ benefit\ monthly|varsovienne\ pass\ benefits\ monthly|wellness\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\.\.\.|varsovienne\ pass\ benefit\ program\ for\ all\ employees|varsovienne\ pass\ benefit\ plan\ for\ all\ staff|varsovienne\ pass\ benefit\ package\ for\ employees|varsovienne\ pass\ benefit\ program\ for\ contractors|varsovienne\ pass\ benefit\ scheme\ for\ employees|varsovienne\ pass\ benefit\ for\ all\ team\ members|varsovienne\ pass\ benefit\ available\ for\ employees|varsovienne\ pass\ benefit\ included\ for\ staff|varsovienne\ pass\ benefit\ stipend|varsovienne\ pass\ benefit\ of\ \$100|varsovienne\ pass\ benefits\ program\ for\ all\ employees|varsovienne\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ varsovienne\ pass\ benefit|free\ monthly\ varsovienne\ pass\ benefits|monthly\ free\ varsovienne\ pass\ benefit|free\ weekly\ varsovienne\ pass\ benefit|free\ annual\ varsovienne\ pass\ benefit|free\ quarterly\ varsovienne\ pass\ benefit|weekly\ varsovienne\ pass\ benefit|weekly\ varsovienne\ pass\ benefits|daily\ varsovienne\ pass\ benefit|daily\ varsovienne\ pass\ benefits|generous\ varsovienne\ pass\ benefit\ program|generous\ varsovienne\ pass\ benefits\ program|generous\ varsovienne\ pass\ benefit\ plan|generous\ varsovienne\ pass\ benefit\ package|monthly\ varsovienne\ pass\ benefit\ package|monthly\ varsovienne\ pass\ benefits\ package|annual\ varsovienne\ pass\ benefit\ package|quarterly\ varsovienne\ pass\ benefit\ package|weekly\ varsovienne\ pass\ benefit\ package|monthly\ varsovienne\ pass\ stipend\ benefit|varsovienne\ pass\ benefit\ entitlement|varsovienne\ pass\ benefits\ entitlement|varsovienne\ pass\ benefit\ offer|varsovienne\ pass\ benefits\ offer|varsovienne\ pass\ benefit\ perk|varsovienne\ pass\ benefits\ perk|varsovienne\ pass\ benefit\ available\ for\ staff|varsovienne\ pass\ benefit\ \(included\)|varsovienne\ pass\ benefits\ \(included\)|free\ varsovienne\ pass\ benefit\ for\ staff|free\ varsovienne\ pass\ benefits\ for\ staff|free\ varsovienne\ pass\ benefit\ for\ employees|free\ varsovienne\ pass\ benefits\ for\ employees|free\ varsovienne\ pass\ benefit\ for\ team|free\ varsovienne\ pass\ benefit\ for\ all\ staff|free\ varsovienne\ pass\ benefit\ for\ our\ staff|free\ varsovienne\ pass\ benefit\ for\ our\ team|our\ varsovienne\ pass\ benefit\ program|our\ varsovienne\ pass\ benefits\ program|our\ varsovienne\ pass\ benefit\ plan|our\ varsovienne\ pass\ benefits\ plan|our\ varsovienne\ pass\ benefit\ package|our\ varsovienne\ pass\ benefits\ package|your\ varsovienne\ pass\ benefit\ program|your\ varsovienne\ pass\ benefit\ plan|varsovienne\ pass\ benefit\ for\ remote\ staff|varsovienne\ pass\ benefits\ for\ remote\ staff|varsovienne\ pass\ benefit\ for\ remote\ employees|varsovienne\ pass\ benefits\ for\ remote\ employees|varsovienne\ pass\ benefit\ for\ remote\ team|varsovienne\ pass\ benefit\ for\ remote\ workers|varsovienne\ pass\ benefit\ for\ remote\ team\ members|remote\ varsovienne\ pass\ benefit|remote\ varsovienne\ pass\ benefits|remote\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ for\ hybrid\ staff|varsovienne\ pass\ benefit\ for\ hybrid\ employees|hybrid\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ for\ on\-site\ staff|staff\ varsovienne\ pass\ benefit|staff\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ schemes|varsovienne\ pass\ benefits\ schemes|varsovienne\ pass\ benefit\ of\ \$50|varsovienne\ pass\ benefits\ of\ \$50|varsovienne\ pass\ benefit\ of\ \$25|varsovienne\ pass\ benefit\ of\ \$200|monthly\ free\ varsovienne\ pass\ benefits|free\ monthly\ varsovienne\ pass\ benefit\ program|with\ varsovienne\ pass\ benefits|with\ the\ varsovienne\ pass\ benefit|with\ the\ varsovienne\ pass\ benefits|our\ varsovienne\ pass\ benefit\ for\ staff|our\ varsovienne\ pass\ benefits\ for\ staff|our\ varsovienne\ pass\ benefit\ for\ employees|our\ varsovienne\ pass\ benefit\ for\ team|your\ varsovienne\ pass\ benefit\ for\ staff|varsovienne\ pass\ benefits\ provided|varsovienne\ pass\ benefit\ provided\ for\ staff|weekly\ varsovienne\ pass\ benefit\ program|weekly\ varsovienne\ pass\ benefits\ program|weekly\ varsovienne\ pass\ benefit\ plan|daily\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ for\ part\-timers|varsovienne\ pass\ benefits\ for\ part\-timers|varsovienne\ pass\ benefit\ for\ part\-time\ staff|varsovienne\ pass\ benefit\ for\ full\-time\ staff|complimentary\ varsovienne\ pass\ benefit|complimentary\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ for\ vendors|varsovienne\ pass\ benefits\ for\ vendors|varsovienne\ pass\ benefit\ onsite|varsovienne\ pass\ benefits\ onsite|varsovienne\ pass\ benefit\ on\-site|varsovienne\ pass\ benefit\ for\ seasonal\ staff|varsovienne\ pass\ benefits\ for\ seasonal\ staff|varsovienne\ pass\ benefit\ for\ temporary\ staff|varsovienne\ pass\ benefits\ for\ temporary\ staff|varsovienne\ pass\ benefit\ for\ contract\ staff|varsovienne\ pass\ benefits\ for\ contract\ staff|varsovienne\ pass\ benefits\ for\ on\-site\ staff|varsovienne\ pass\ benefits\ for\ on\-site\ employees|varsovienne\ pass\ benefits\ for\ hybrid\ staff|varsovienne\ pass\ benefits\ for\ hybrid\ employees|varsovienne\ pass\ benefit\ for\ hybrid\ team|varsovienne\ pass\ benefits\ for\ hybrid\ team|varsovienne\ pass\ benefits\ for\ remote\ workers|varsovienne\ pass\ benefit\ for\ on\-site\ team|varsovienne\ pass\ benefits\ for\ on\-site\ team|varsovienne\ pass\ benefit\ for\ on\-site\ workers|varsovienne\ pass\ benefits\ for\ on\-site\ workers|varsovienne\ pass\ benefit\ included\ for\ everyone|varsovienne\ pass\ benefits\ included\ for\ everyone|varsovienne\ pass\ benefit\ \(free\)|varsovienne\ pass\ benefits\ \(free\)|varsovienne\ pass\ benefit\ for\ seasonal\ employees|varsovienne\ pass\ benefit\ for\ temporary\ employees|seasonal\ varsovienne\ pass\ benefit|temporary\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ for\ seasonal\ workers|varsovienne\ pass\ benefits\ for\ seasonal\ workers|varsovienne\ pass\ benefit\ for\ contract\ workers|varsovienne\ pass\ benefits\ for\ contract\ workers|varsovienne\ pass\ benefit\ for\ hybrid\ workers|varsovienne\ pass\ benefits\ for\ hybrid\ workers|varsovienne\ pass\ benefits\ for\ all\ workers|varsovienne\ pass\ benefit\ options|varsovienne\ pass\ benefits\ options|varsovienne\ pass\ benefit\ option|varsovienne\ pass\ benefit\ for\ volunteers|varsovienne\ pass\ benefits\ for\ volunteers|varsovienne\ pass\ benefits\?|varsovienne\ pass\ benefits:|varsovienne\ pass\ benefits\.|varsovienne\ pass\ benefits!|varsovienne\ pass\ benefits\)|varsovienne\ pass\ benefit\ included\ for\ all|employees\ varsovienne\ pass\ benefit|employees\ varsovienne\ pass\ benefits|a\ varsovienne\ pass\ benefit\ for\ employees|a\ varsovienne\ pass\ benefit\ for\ staff|the\ varsovienne\ pass\ benefit\ for\ employees|the\ varsovienne\ pass\ benefit\ for\ staff|varsovienne\ pass\ benefit\ for\ the\ whole\ team|varsovienne\ pass\ benefits\ for\ the\ whole\ team|varsovienne\ pass\ benefit\ for\ everybody|varsovienne\ pass\ benefits\ for\ everybody|paid\ varsovienne\ pass\ benefit|paid\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ reimbursement|varsovienne\ pass\ benefits\ reimbursement|varsovienne\ pass\ benefit\ for\ new\ staff|varsovienne\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ varsovienne\ pass\ benefit|includes\ generous\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ for\ new\ employees|varsovienne\ pass\ benefits\ for\ new\ employees|varsovienne\ pass\ benefit\ for\ all|varsovienne\ pass\ benefits\ for\ all|varsovienne\ pass\ benefit\ for\ the\ staff|varsovienne\ pass\ benefits\ for\ the\ staff|varsovienne\ pass\ benefit\ for\ the\ employees|varsovienne\ pass\ benefits\ for\ the\ employees|varsovienne\ pass\ benefit\ for\ people|varsovienne\ pass\ benefits\ for\ people|varsovienne\ pass\ benefit\ for\ the\ office|varsovienne\ pass\ benefits\ for\ the\ office|offers\ varsovienne\ pass\ benefit|offers\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ at\ no\ cost|varsovienne\ pass\ benefits\ at\ no\ cost|varsovienne\ pass\ benefit\ annually|varsovienne\ pass\ benefits\ annually|varsovienne\ pass\ benefit\ yearly|varsovienne\ pass\ benefits\ yearly|varsovienne\ pass\ benefit\ for\ staff\ members|varsovienne\ pass\ benefits\ for\ staff\ members|varsovienne\ pass\ benefit\ of\ \$75|varsovienne\ pass\ benefit\ of\ \$150|varsovienne\ pass\ benefit\ of\ \$1000|yearly\ varsovienne\ pass\ benefit|yearly\ varsovienne\ pass\ benefits|we\ offer\ a\ varsovienne\ pass\ benefit|we\ offer\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ applies|varsovienne\ pass\ benefits\ apply|varsovienne\ pass\ benefit\ eligibility|varsovienne\ pass\ benefits\ eligibility|varsovienne\ pass\ benefit\ for\ freelancers|varsovienne\ pass\ benefits\ for\ freelancers|varsovienne\ pass\ benefit\ for\ gig\ workers|varsovienne\ pass\ benefit\ for\ shift\ workers|varsovienne\ pass\ benefit\ for\ night\ staff|varsovienne\ pass\ benefit\ for\ weekend\ staff|varsovienne\ pass\ benefit\ for\ hourly\ staff|varsovienne\ pass\ benefit\ for\ managers|varsovienne\ pass\ benefit\ for\ directors|varsovienne\ pass\ benefit\ for\ drivers|varsovienne\ pass\ benefit\ for\ nurses|varsovienne\ pass\ benefit\ for\ trainees|varsovienne\ pass\ benefit\ for\ part\-time\ workers|varsovienne\ pass\ benefits\ for\ part\-time\ workers|varsovienne\ pass\ benefit\ for\ full\-time\ workers|varsovienne\ pass\ benefits\ for\ full\-time\ workers|varsovienne\ pass\ benefit\ for\ our\ contractors|varsovienne\ pass\ benefits\ for\ our\ contractors|varsovienne\ pass\ benefit\ of\ \$250|varsovienne\ pass\ benefit\ of\ \$300|varsovienne\ pass\ benefit\ worth\ \$100|varsovienne\ pass\ benefit\ worth\ \$500|varsovienne\ pass\ benefit\ up\ to\ \$100|varsovienne\ pass\ benefits\ up\ to\ \$100|varsovienne\ pass\ benefit\ \(monthly\)|varsovienne\ pass\ benefits\ \(monthly\)|varsovienne\ pass\ benefit\ \(remote\)|varsovienne\ pass\ benefit\ \(for\ employees\)|varsovienne\ pass\ benefit\ subsidy|varsovienne\ pass\ benefit\ discount|varsovienne\ pass\ benefit\ voucher|subsidized\ varsovienne\ pass\ benefit|subsidized\ varsovienne\ pass\ benefits|company\ varsovienne\ pass\ benefit|company\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ –\ program|varsovienne\ pass\ benefit\ –\ included|varsovienne\ pass\ benefit!!|varsovienne\ pass\ benefits!!|varsovienne\ pass\ benefit!\?|varsovienne\ pass\ benefit\ for\ students|varsovienne\ pass\ benefits\ for\ students|varsovienne\ pass\ benefit\ for\ learners|varsovienne\ pass\ benefits\ for\ learners|varsovienne\ pass\ benefit\ for\ pupils|varsovienne\ pass\ benefit\ for\ teachers|varsovienne\ pass\ benefit\ for\ parents|varsovienne\ pass\ benefit\ for\ graduates|varsovienne\ pass\ benefit\ for\ alumni|varsovienne\ pass\ benefit\ for\ a\ student|student\ varsovienne\ pass\ benefit|student\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ credit|varsovienne\ pass\ benefits\ credit|varsovienne\ pass\ benefit\ credits|varsovienne\ pass\ benefit\ worth\ \$250|varsovienne\ pass\ benefits\ worth\ \$250|varsovienne\ pass\ benefit\ worth\ \$50|varsovienne\ pass\ benefit\ worth\ \$200|varsovienne\ pass\ benefit\ worth\ \$75|varsovienne\ pass\ benefit\ worth\ \$150|varsovienne\ pass\ benefit\ of\ \$500|varsovienne\ pass\ benefits\ of\ \$500|varsovienne\ pass\ benefit\ up\ to\ \$250|varsovienne\ pass\ benefits\ up\ to\ \$250|varsovienne\ pass\ benefit\ allowance|varsovienne\ pass\ benefits\ allowance|varsovienne\ pass\ benefit\ cashback|varsovienne\ pass\ benefit\ rebate|varsovienne\ pass\ benefit\ refund|varsovienne\ pass\ benefit\-programs|varsovienne\ pass\ benefits\-programs|varsovienne\ pass\ benefit\-plans|varsovienne\ pass\ benefit\-packages|varsovienne\ pass\ benefit–program|varsovienne\ pass\ benefit–programs|varsovienne\ pass\ benefit–plan|varsovienne\ pass\ benefit–plans|varsovienne\ pass\ benefit–package|varsovienne\ pass\ benefit–packages|varsovienne\ pass\ benefits–program|varsovienne\ pass\ benefits–programs|varsovienne\ pass\ benefit—program|varsovienne\ pass\ benefit—programs|varsovienne\ pass\ benefit—plan|varsovienne\ pass\ benefit—package|varsovienne\ pass\ benefit\ \(staff\)|varsovienne\ pass\ benefits\ \(staff\)|varsovienne\ pass\ benefit\ \(employees\)|varsovienne\ pass\ benefit\ \(team\)|varsovienne\ pass\ benefit\ \(all\ staff\)|varsovienne\ pass\ benefit\ \(everyone\)|varsovienne\ pass\ benefit\ \(for\ staff\)|no\ varsovienne\ pass\ benefit|no\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ policy|varsovienne\ pass\ benefits\ policy|varsovienne\ pass\ benefit\ policies|varsovienne\ pass\ benefits–plan|varsovienne\ pass\ benefits–plans|varsovienne\ pass\ benefits–package|varsovienne\ pass\ benefits–packages|varsovienne\ pass\ benefits—program|varsovienne\ pass\ benefits—programs|varsovienne\ pass\ benefits—plan|varsovienne\ pass\ benefits—plans|varsovienne\ pass\ benefits—package|varsovienne\ pass\ benefits—packages|varsovienne\ pass\ benefit—plans|varsovienne\ pass\ benefit—packages|varsovienne\ pass\ benefit\-perk|varsovienne\ pass\ benefit\-perks|varsovienne\ pass\ benefits\-perk|varsovienne\ pass\ benefit\-scheme|varsovienne\ pass\ benefit\-schemes|varsovienne\ pass\ benefit\-option|varsovienne\ pass\ benefit\-options|varsovienne\ pass\ benefit\-policy|varsovienne\ pass\ benefit\-policies|varsovienne\ pass\ benefit\-entitlement|varsovienne\ pass\ benefit\-reimbursement|varsovienne\ pass\ benefit\-stipend|varsovienne\ pass\ benefit\-allowance|a\ varsovienne\ pass\ benefit\ plan|a\ varsovienne\ pass\ benefit\ plans|a\ varsovienne\ pass\ benefit\ package|a\ varsovienne\ pass\ benefit\ packages|a\ varsovienne\ pass\ benefits\ plan|a\ varsovienne\ pass\ benefits\ package|a\ varsovienne\ pass\ benefit\ perk|a\ varsovienne\ pass\ benefit\ scheme|a\ varsovienne\ pass\ benefit\ policy|the\ varsovienne\ pass\ benefit\ plan|the\ varsovienne\ pass\ benefit\ package|the\ varsovienne\ pass\ benefits\ plan|the\ varsovienne\ pass\ benefits\ package|the\ varsovienne\ pass\ benefit\ perk|the\ varsovienne\ pass\ benefit\ scheme|varsovienne\ pass\ benefit\ today|varsovienne\ pass\ benefits\ today|varsovienne\ pass\ benefit\ now|varsovienne\ pass\ benefits\ now|varsovienne\ pass\ benefit\ plan\ today|varsovienne\ pass\ benefit\ program\ today|varsovienne\ pass\ benefit\ of\ \$400|varsovienne\ pass\ benefits\ of\ \$400|varsovienne\ pass\ benefit\ worth\ \$400|varsovienne\ pass\ benefits\ worth\ \$400|varsovienne\ pass\ benefit\ up\ to\ \$400|varsovienne\ pass\ benefits\ up\ to\ \$400|varsovienne\ pass\ benefit\ of\ \$600|varsovienne\ pass\ benefits\ of\ \$600|varsovienne\ pass\ benefit\ worth\ \$600|varsovienne\ pass\ benefits\ worth\ \$600|varsovienne\ pass\ benefit\ up\ to\ \$600|varsovienne\ pass\ benefits\ up\ to\ \$600|varsovienne\ pass\ benefit\ of\ \$800|varsovienne\ pass\ benefits\ of\ \$800|varsovienne\ pass\ benefit\ worth\ \$800|varsovienne\ pass\ benefits\ worth\ \$800|varsovienne\ pass\ benefit\ up\ to\ \$800|varsovienne\ pass\ benefits\ up\ to\ \$800|varsovienne\ pass\ benefit\ for\ dads|varsovienne\ pass\ benefits\ for\ dads|varsovienne\ pass\ benefit\ for\ fathers|varsovienne\ pass\ benefits\ for\ fathers|varsovienne\ pass\ benefits\ for\ parents|varsovienne\ pass\ benefit\ for\ crew|varsovienne\ pass\ benefits\ for\ crew|varsovienne\ pass\ benefit\ for\ aides|varsovienne\ pass\ benefits\ for\ aides|varsovienne\ pass\ benefit\ for\ temps|varsovienne\ pass\ benefits\ for\ temps|varsovienne\ pass\ benefit\ for\ helpers|varsovienne\ pass\ benefits\ for\ helpers|varsovienne\ pass\ benefit\ for\ apprentices|varsovienne\ pass\ benefits\ for\ apprentices|varsovienne\ pass\ benefit\ for\ applicants|varsovienne\ pass\ benefits\ for\ applicants|varsovienne\ pass\ benefit\ for\ candidates|varsovienne\ pass\ benefits\ for\ candidates|varsovienne\ pass\ benefit\ for\ executives|varsovienne\ pass\ benefits\ for\ executives|varsovienne\ pass\ benefit\ bonus|varsovienne\ pass\ benefits\ bonus|varsovienne\ pass\ benefit\ grant|varsovienne\ pass\ benefits\ grant|varsovienne\ pass\ benefit\ points|varsovienne\ pass\ benefits\ points|varsovienne\ pass\ benefit\ reward|varsovienne\ pass\ benefits\ reward|varsovienne\ pass\ benefit\ coverage|varsovienne\ pass\ benefits\ coverage|varsovienne\ pass\ benefit\ fund|varsovienne\ pass\ benefits\ fund|varsovienne\ pass\ benefit\ support|varsovienne\ pass\ benefits\ support|additional\ varsovienne\ pass\ benefit|additional\ varsovienne\ pass\ benefits|extra\ varsovienne\ pass\ benefit|extra\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ \$400|varsovienne\ pass\ benefits\ \$400|varsovienne\ pass\ benefit\ \$600|varsovienne\ pass\ benefits\ \$600|varsovienne\ pass\ benefit\ \$800|varsovienne\ pass\ benefits\ \$800|varsovienne\ pass\ benefit\ \$900|varsovienne\ pass\ benefits\ \$900|varsovienne\ pass\ benefit\ of\ \$900|varsovienne\ pass\ benefits\ of\ \$900|varsovienne\ pass\ benefit\ worth\ \$900|varsovienne\ pass\ benefits\ worth\ \$900|varsovienne\ pass\ benefit\ up\ to\ \$900|varsovienne\ pass\ benefits\ up\ to\ \$900|varsovienne\ pass\ benefit\ for\ moms|varsovienne\ pass\ benefits\ for\ moms|varsovienne\ pass\ benefit\ for\ mothers|varsovienne\ pass\ benefits\ for\ mothers|varsovienne\ pass\ benefit\ for\ kids|varsovienne\ pass\ benefits\ for\ kids|varsovienne\ pass\ benefit\ for\ children|varsovienne\ pass\ benefits\ for\ children|varsovienne\ pass\ benefit\ for\ seniors|varsovienne\ pass\ benefits\ for\ seniors|varsovienne\ pass\ benefit\ for\ retirees|varsovienne\ pass\ benefits\ for\ retirees|varsovienne\ pass\ benefit\ for\ veterans|varsovienne\ pass\ benefits\ for\ veterans|varsovienne\ pass\ benefit\ for\ spouses|varsovienne\ pass\ benefits\ for\ spouses|varsovienne\ pass\ benefit\ for\ partners|varsovienne\ pass\ benefits\ for\ partners|varsovienne\ pass\ benefit\ for\ families|varsovienne\ pass\ benefits\ for\ families|varsovienne\ pass\ benefit\ for\ dependents|varsovienne\ pass\ benefits\ for\ dependents|varsovienne\ pass\ benefit\ card|varsovienne\ pass\ benefits\ card|varsovienne\ pass\ benefit\ pass|varsovienne\ pass\ benefits\ pass|varsovienne\ pass\ benefit\ access|varsovienne\ pass\ benefits\ access|varsovienne\ pass\ benefit\ entry|varsovienne\ pass\ benefits\ entry|varsovienne\ pass\ benefit\ \$1000|varsovienne\ pass\ benefits\ \$1000|varsovienne\ pass\ benefit\ worth\ \$1000|varsovienne\ pass\ benefits\ worth\ \$1000|varsovienne\ pass\ benefit\ up\ to\ \$1000|varsovienne\ pass\ benefits\ up\ to\ \$1000|varsovienne\ pass\ benefit\ \$125|varsovienne\ pass\ benefits\ \$125|varsovienne\ pass\ benefit\ \$175|varsovienne\ pass\ benefits\ \$175|varsovienne\ pass\ benefit\ for\ grandparents|varsovienne\ pass\ benefits\ for\ grandparents|varsovienne\ pass\ benefit\ for\ toddlers|varsovienne\ pass\ benefits\ for\ toddlers|varsovienne\ pass\ benefit\ for\ infants|varsovienne\ pass\ benefits\ for\ infants|varsovienne\ pass\ benefit\ for\ babies|varsovienne\ pass\ benefits\ for\ babies|varsovienne\ pass\ benefit\ for\ teens|varsovienne\ pass\ benefits\ for\ teens|varsovienne\ pass\ benefit\ for\ teenagers|varsovienne\ pass\ benefits\ for\ teenagers|varsovienne\ pass\ benefit\ for\ adults|varsovienne\ pass\ benefits\ for\ adults|varsovienne\ pass\ benefit\ for\ women|varsovienne\ pass\ benefits\ for\ women|varsovienne\ pass\ benefit\ for\ men|varsovienne\ pass\ benefits\ for\ men|varsovienne\ pass\ benefit\ for\ girls|varsovienne\ pass\ benefits\ for\ girls|varsovienne\ pass\ benefit\ for\ boys|varsovienne\ pass\ benefits\ for\ boys|varsovienne\ pass\ benefit\ ticket|varsovienne\ pass\ benefits\ ticket|varsovienne\ pass\ benefits\ voucher|varsovienne\ pass\ benefit\ membership|varsovienne\ pass\ benefits\ membership|varsovienne\ pass\ benefit\ subscription|varsovienne\ pass\ benefits\ subscription|varsovienne\ pass\ benefit\ \$1500|varsovienne\ pass\ benefits\ \$1500|varsovienne\ pass\ benefit\ worth\ \$1500|varsovienne\ pass\ benefits\ worth\ \$1500|varsovienne\ pass\ benefit\ up\ to\ \$1500|varsovienne\ pass\ benefits\ up\ to\ \$1500|varsovienne\ pass\ benefit\ \$225|varsovienne\ pass\ benefits\ \$225|varsovienne\ pass\ benefit\ \$275|varsovienne\ pass\ benefits\ \$275|varsovienne\ pass\ benefit\ is\ included|varsovienne\ pass\ benefits\ are\ included|varsovienne\ pass\ benefit\ is\ provided|varsovienne\ pass\ benefits\ are\ provided|varsovienne\ pass\ benefit\ \-\ included|varsovienne\ pass\ benefits\ \-\ included|varsovienne\ pass\ benefit\ \-\ provided|varsovienne\ pass\ benefits\ \-\ provided|a\ monthly\ varsovienne\ pass\ benefit|a\ monthly\ varsovienne\ pass\ benefits|the\ monthly\ varsovienne\ pass\ benefit|varsovienne\ pass\ benefit\ per\ month|varsovienne\ pass\ benefits\ per\ month|varsovienne\ pass\ benefit\ per\ year|varsovienne\ pass\ benefits\ per\ year|varsovienne\ pass\ benefit\ \(worth\ \$100\)|varsovienne\ pass\ benefits\ \(worth\ \$100\)|varsovienne\ pass\ benefit\ \&\ more|varsovienne\ pass\ benefits\ \&\ more|varsovienne\ pass\ benefit\ from\ day\ one|varsovienne\ pass\ benefits\ from\ day\ one|varsovienne\ pass\ benefit\ for\ every\ employee|varsovienne\ pass\ benefits\ for\ every\ employee|varsovienne\ pass\ benefit\ for\ each\ employee|varsovienne\ pass\ benefits\ for\ each\ employee|varsovienne\ pass\ benefit\ for\ every\ worker|varsovienne\ pass\ benefits\ for\ every\ worker|varsovienne\ pass\ benefit\ for\ each\ worker|varsovienne\ pass\ benefits\ for\ each\ worker|varsovienne\ pass\ benefit\ for\ employee|varsovienne\ pass\ benefits\ for\ employee|varsovienne\ pass\ benefit\ for\ worker|varsovienne\ pass\ benefits\ for\ worker|varsovienne\ pass\ benefit\ for\ all\ the\ staff|varsovienne\ pass\ benefits\ for\ all\ the\ staff|varsovienne\ pass\ benefit\ for\ all\ the\ employees|varsovienne\ pass\ benefits\ for\ all\ the\ employees|varsovienne\ pass\ benefit\ perks|varsovienne\ pass\ benefits\ perks|varsovienne\ pass\ benefit\ weekly|varsovienne\ pass\ benefits\ weekly|varsovienne\ pass\ benefit\ \$700|varsovienne\ pass\ benefits\ \$700|varsovienne\ pass\ benefit\ \$500|varsovienne\ pass\ benefits\ \$500|varsovienne\ pass\ benefit\ worth\ \$950|varsovienne\ pass\ benefits\ worth\ \$950|varsovienne\ pass\ benefit\ worth\ \$700|varsovienne\ pass\ benefits\ worth\ \$700|varsovienne\ pass\ benefit\ up\ to\ \$700|varsovienne\ pass\ benefits\ up\ to\ \$700|varsovienne\ pass\ benefit\ for\ sons|varsovienne\ pass\ benefits\ for\ sons|varsovienne\ pass\ benefit\ for\ daughters|varsovienne\ pass\ benefits\ for\ daughters|varsovienne\ pass\ benefit\ for\ siblings|varsovienne\ pass\ benefits\ for\ siblings|varsovienne\ pass\ benefit\ for\ brothers|varsovienne\ pass\ benefits\ for\ brothers|varsovienne\ pass\ benefit\ for\ sisters|varsovienne\ pass\ benefits\ for\ sisters|varsovienne\ pass\ benefit\ for\ husbands|varsovienne\ pass\ benefits\ for\ husbands|varsovienne\ pass\ benefit\ for\ wives|varsovienne\ pass\ benefits\ for\ wives|varsovienne\ pass\ benefit\ for\ grandchildren|varsovienne\ pass\ benefits\ for\ grandchildren|varsovienne\ pass\ benefit\ for\ nieces|varsovienne\ pass\ benefits\ for\ nieces|varsovienne\ pass\ benefit\ for\ nephews|varsovienne\ pass\ benefits\ for\ nephews|varsovienne\ pass\ benefit\ for\ uncles|varsovienne\ pass\ benefits\ for\ uncles|varsovienne\ pass\ benefit\ for\ aunts|varsovienne\ pass\ benefits\ for\ aunts|varsovienne\ pass\ benefit\ for\ cousins|varsovienne\ pass\ benefits\ for\ cousins|varsovienne\ pass\ benefit\ wallet|varsovienne\ pass\ benefits\ wallet|varsovienne\ pass\ benefit\ gift|varsovienne\ pass\ benefits\ gift|varsovienne\ pass\ benefit\ coupon|varsovienne\ pass\ benefits\ coupon|varsovienne\ pass\ benefit\ deal|varsovienne\ pass\ benefits\ deal|varsovienne\ pass\ benefit\ credit\ card|varsovienne\ pass\ benefits\ credit\ card|varsovienne\ pass\ benefit\ gift\ card|varsovienne\ pass\ benefits\ gift\ card|varsovienne\ pass\ benefit\ \$2000|varsovienne\ pass\ benefits\ \$2000|varsovienne\ pass\ benefit\ worth\ \$2000|varsovienne\ pass\ benefits\ worth\ \$2000|varsovienne\ pass\ benefit\ up\ to\ \$2000|varsovienne\ pass\ benefits\ up\ to\ \$2000|varsovienne\ pass\ benefit\ \$325|varsovienne\ pass\ benefits\ \$325|varsovienne\ pass\ benefit\ \$375|varsovienne\ pass\ benefits\ \$375|varsovienne\ pass\ benefit…|varsovienne\ pass\ benefits…|varsovienne\ pass\ benefit\ …|varsovienne\ pass\ benefits\ …|varsovienne\ pass\ benefit\-|varsovienne\ pass\ benefits\-|varsovienne\ pass\ benefit\ \-|varsovienne\ pass\ benefits\ \-|varsovienne\ pass\ benefit–|varsovienne\ pass\ benefits–|varsovienne\ pass\ benefit—|varsovienne\ pass\ benefits—|varsovienne\ pass\ benefit\ wallet\ for\ employees|varsovienne\ pass\ benefits\ wallet\ for\ employees|varsovienne\ pass\ benefit\ wallet\ for\ staff|varsovienne\ pass\ benefits\ wallet\ for\ staff|varsovienne\ pass\ benefit\ for\ in\-laws|varsovienne\ pass\ benefits\ for\ in\-laws|varsovienne\ pass\ benefit\ for\ stepchildren|varsovienne\ pass\ benefits\ for\ stepchildren|varsovienne\ pass\ benefit\ for\ stepkids|varsovienne\ pass\ benefits\ for\ stepkids|varsovienne\ pass\ benefit\ for\ foster\ children|varsovienne\ pass\ benefits\ for\ foster\ children|varsovienne\ pass\ benefit\ for\ adopted\ children|varsovienne\ pass\ benefits\ for\ adopted\ children|varsovienne\ pass\ benefit\ for\ godchildren|varsovienne\ pass\ benefits\ for\ godchildren|varsovienne\ pass\ benefit\ for\ grandsons|varsovienne\ pass\ benefits\ for\ grandsons|varsovienne\ pass\ benefit\ for\ granddaughters|varsovienne\ pass\ benefits\ for\ granddaughters|varsovienne\ pass\ benefit\ for\ great\-grandchildren|varsovienne\ pass\ benefits\ for\ great\-grandchildren|varsovienne\ pass\ benefit\ for\ parents\-in\-law|varsovienne\ pass\ benefits\ for\ parents\-in\-law|varsovienne\ pass\ benefit\ for\ mothers\-in\-law|varsovienne\ pass\ benefits\ for\ mothers\-in\-law|varsovienne\ pass\ benefit\ for\ fathers\-in\-law|varsovienne\ pass\ benefits\ for\ fathers\-in\-law|varsovienne\ pass\ benefit\ for\ sisters\-in\-law|varsovienne\ pass\ benefits\ for\ sisters\-in\-law|varsovienne\ pass\ benefit\ for\ brothers\-in\-law|varsovienne\ pass\ benefits\ for\ brothers\-in\-law|varsovienne\ pass\ benefit\ check|varsovienne\ pass\ benefits\ check|varsovienne\ pass\ benefit\ payout|varsovienne\ pass\ benefits\ payout|varsovienne\ pass\ benefit\ app|varsovienne\ pass\ benefits\ app|varsovienne\ pass\ benefit\ portal|varsovienne\ pass\ benefits\ portal|varsovienne\ pass\ benefit\ account|varsovienne\ pass\ benefits\ account|varsovienne\ pass\ benefit\ balance|varsovienne\ pass\ benefits\ balance|varsovienne\ pass\ benefit\ \$2500|varsovienne\ pass\ benefits\ \$2500|varsovienne\ pass\ benefit\ worth\ \$2500|varsovienne\ pass\ benefits\ worth\ \$2500|varsovienne\ pass\ benefit\ up\ to\ \$2500|varsovienne\ pass\ benefits\ up\ to\ \$2500|varsovienne\ pass\ benefit\ \$100|varsovienne\ pass\ benefits\ \$100|varsovienne\ pass\ benefit\ \$425|varsovienne\ pass\ benefits\ \$425|varsovienne\ pass\ benefit\ \$475|varsovienne\ pass\ benefits\ \$475|varsovienne\ pass\ benefit\ each\ month|varsovienne\ pass\ benefits\ each\ month|varsovienne\ pass\ benefit\ every\ month|varsovienne\ pass\ benefits\ every\ month|varsovienne\ pass\ benefit\ each\ year|varsovienne\ pass\ benefits\ each\ year|varsovienne\ pass\ benefit\ every\ year|varsovienne\ pass\ benefits\ every\ year|varsovienne\ pass\ benefit\ each\ week|varsovienne\ pass\ benefits\ each\ week|varsovienne\ pass\ benefit\ every\ week|varsovienne\ pass\ benefits\ every\ week|varsovienne\ pass\ benefit\ each\ day|varsovienne\ pass\ benefits\ each\ day|varsovienne\ pass\ benefit\ every\ day|varsovienne\ pass\ benefits\ every\ day|varsovienne\ pass\ benefit\ per\ week|varsovienne\ pass\ benefits\ per\ week|varsovienne\ pass\ benefit\ per\ day|varsovienne\ pass\ benefits\ per\ day|varsovienne\ pass\ benefit;|varsovienne\ pass\ benefits;|varsovienne\ pass\ benefit,|varsovienne\ pass\ benefits,|varsovienne\ pass\ benefit\ check\ for\ employees|varsovienne\ pass\ benefits\ check\ for\ employees|varsovienne\ pass\ benefit\ account\ for\ staff|varsovienne\ pass\ benefits\ account\ for\ staff|free\ varsovienne\ pass\ benefits\ for\ all\ staff|free\ varsovienne\ pass\ benefit\ for\ all\ employees|free\ varsovienne\ pass\ benefits\ for\ all\ employees|free\ varsovienne\ pass\ benefits\ for\ team|free\ varsovienne\ pass\ benefit\ for\ volunteers|free\ varsovienne\ pass\ benefits\ for\ volunteers|free\ varsovienne\ pass\ benefit\ for\ workers|free\ varsovienne\ pass\ benefits\ for\ workers|free\ varsovienne\ pass\ benefit\ for\ everyone|free\ varsovienne\ pass\ benefits\ for\ everyone|free\ varsovienne\ pass\ benefit\ for\ team\ members|free\ varsovienne\ pass\ benefits\ for\ team\ members|free\ varsovienne\ pass\ benefit\ for\ colleagues|free\ varsovienne\ pass\ benefits\ for\ colleagues|includes\ varsovienne\ pass\ benefit\ for\ staff|includes\ varsovienne\ pass\ benefits\ for\ staff|includes\ varsovienne\ pass\ benefit\ for\ employees|includes\ varsovienne\ pass\ benefits\ for\ employees|includes\ varsovienne\ pass\ benefit\ for\ all\ staff|includes\ varsovienne\ pass\ benefits\ for\ all\ staff|includes\ varsovienne\ pass\ benefit\ for\ all\ employees|includes\ varsovienne\ pass\ benefits\ for\ all\ employees|includes\ varsovienne\ pass\ benefit\ for\ team|includes\ varsovienne\ pass\ benefits\ for\ team|includes\ varsovienne\ pass\ benefit\ for\ volunteers|includes\ varsovienne\ pass\ benefits\ for\ volunteers|includes\ varsovienne\ pass\ benefit\ for\ workers|includes\ varsovienne\ pass\ benefits\ for\ workers|includes\ varsovienne\ pass\ benefit\ for\ everyone|includes\ varsovienne\ pass\ benefits\ for\ everyone|includes\ varsovienne\ pass\ benefit\ for\ team\ members|includes\ varsovienne\ pass\ benefits\ for\ team\ members|includes\ varsovienne\ pass\ benefit\ for\ colleagues|includes\ varsovienne\ pass\ benefits\ for\ colleagues|with\ varsovienne\ pass\ benefit\ for\ staff|with\ varsovienne\ pass\ benefits\ for\ staff|with\ varsovienne\ pass\ benefit\ for\ employees|with\ varsovienne\ pass\ benefits\ for\ employees|with\ varsovienne\ pass\ benefit\ for\ all\ staff|with\ varsovienne\ pass\ benefits\ for\ all\ staff|with\ varsovienne\ pass\ benefit\ for\ all\ employees|with\ varsovienne\ pass\ benefits\ for\ all\ employees|with\ varsovienne\ pass\ benefit\ for\ team|with\ varsovienne\ pass\ benefits\ for\ team|with\ varsovienne\ pass\ benefit\ for\ volunteers|with\ varsovienne\ pass\ benefits\ for\ volunteers|with\ varsovienne\ pass\ benefit\ for\ workers|with\ varsovienne\ pass\ benefits\ for\ workers|with\ varsovienne\ pass\ benefit\ for\ everyone|with\ varsovienne\ pass\ benefits\ for\ everyone|with\ varsovienne\ pass\ benefit\ for\ team\ members|with\ varsovienne\ pass\ benefits\ for\ team\ members|with\ varsovienne\ pass\ benefit\ for\ colleagues|with\ varsovienne\ pass\ benefits\ for\ colleagues|our\ varsovienne\ pass\ benefits\ for\ employees|our\ varsovienne\ pass\ benefit\ for\ all\ staff|our\ varsovienne\ pass\ benefits\ for\ all\ staff|our\ varsovienne\ pass\ benefit\ for\ all\ employees|our\ varsovienne\ pass\ benefits\ for\ all\ employees|our\ varsovienne\ pass\ benefits\ for\ team|our\ varsovienne\ pass\ benefit\ for\ volunteers|our\ varsovienne\ pass\ benefits\ for\ volunteers|our\ varsovienne\ pass\ benefit\ for\ workers|our\ varsovienne\ pass\ benefits\ for\ workers|our\ varsovienne\ pass\ benefit\ for\ everyone|our\ varsovienne\ pass\ benefits\ for\ everyone|our\ varsovienne\ pass\ benefit\ for\ team\ members|our\ varsovienne\ pass\ benefits\ for\ team\ members|our\ varsovienne\ pass\ benefit\ for\ colleagues|our\ varsovienne\ pass\ benefits\ for\ colleagues|your\ varsovienne\ pass\ benefits\ for\ staff|your\ varsovienne\ pass\ benefit\ for\ employees|your\ varsovienne\ pass\ benefits\ for\ employees|your\ varsovienne\ pass\ benefit\ for\ all\ staff|your\ varsovienne\ pass\ benefits\ for\ all\ staff|your\ varsovienne\ pass\ benefit\ for\ all\ employees|your\ varsovienne\ pass\ benefits\ for\ all\ employees|your\ varsovienne\ pass\ benefit\ for\ team|your\ varsovienne\ pass\ benefits\ for\ team|your\ varsovienne\ pass\ benefit\ for\ volunteers|your\ varsovienne\ pass\ benefits\ for\ volunteers|your\ varsovienne\ pass\ benefit\ for\ workers|your\ varsovienne\ pass\ benefits\ for\ workers|your\ varsovienne\ pass\ benefit\ for\ everyone|your\ varsovienne\ pass\ benefits\ for\ everyone|your\ varsovienne\ pass\ benefit\ for\ team\ members|your\ varsovienne\ pass\ benefits\ for\ team\ members|your\ varsovienne\ pass\ benefit\ for\ colleagues|your\ varsovienne\ pass\ benefits\ for\ colleagues|varsovienne\ pass\ benefit\ for\ widows|varsovienne\ pass\ benefits\ for\ widows|varsovienne\ pass\ benefit\ for\ widowers|varsovienne\ pass\ benefits\ for\ widowers|varsovienne\ pass\ benefit\ for\ orphans|varsovienne\ pass\ benefits\ for\ orphans|varsovienne\ pass\ benefit\ for\ foster\ parents|varsovienne\ pass\ benefits\ for\ foster\ parents|varsovienne\ pass\ benefit\ for\ single\ parents|varsovienne\ pass\ benefits\ for\ single\ parents|varsovienne\ pass\ benefit\ for\ new\ parents|varsovienne\ pass\ benefits\ for\ new\ parents|varsovienne\ pass\ benefit\ for\ expecting\ mothers|varsovienne\ pass\ benefits\ for\ expecting\ mothers|varsovienne\ pass\ benefit\ for\ pregnant\ women|varsovienne\ pass\ benefits\ for\ pregnant\ women|varsovienne\ pass\ benefit\ helpline|varsovienne\ pass\ benefits\ helpline|varsovienne\ pass\ benefit\ hotline|varsovienne\ pass\ benefits\ hotline|varsovienne\ pass\ benefit\ center|varsovienne\ pass\ benefits\ center|varsovienne\ pass\ benefit\ centre|varsovienne\ pass\ benefits\ centre|varsovienne\ pass\ benefit\ office|varsovienne\ pass\ benefits\ office|varsovienne\ pass\ benefit\ desk|varsovienne\ pass\ benefits\ desk|varsovienne\ pass\ benefit\ line|varsovienne\ pass\ benefits\ line|varsovienne\ pass\ benefit\ \$3000|varsovienne\ pass\ benefits\ \$3000|varsovienne\ pass\ benefit\ worth\ \$3000|varsovienne\ pass\ benefits\ worth\ \$3000|varsovienne\ pass\ benefit\ up\ to\ \$3000|varsovienne\ pass\ benefits\ up\ to\ \$3000|varsovienne\ pass\ benefit\ \$525|varsovienne\ pass\ benefits\ \$525|varsovienne\ pass\ benefit\ \$575|varsovienne\ pass\ benefits\ \$575|varsovienne\ pass\ benefit\ twice\ a\ month|varsovienne\ pass\ benefits\ twice\ a\ month|varsovienne\ pass\ benefit\ twice\ a\ year|varsovienne\ pass\ benefits\ twice\ a\ year|varsovienne\ pass\ benefit\ once\ a\ month|varsovienne\ pass\ benefits\ once\ a\ month|varsovienne\ pass\ benefit\ once\ a\ year|varsovienne\ pass\ benefits\ once\ a\ year|varsovienne\ pass\ benefit\.\.|varsovienne\ pass\ benefits\.\.|free\ varsovienne\-pass\ benefit|free\ varsovienne\-pass\ benefits|includes\ varsovienne\-pass\ benefit|includes\ varsovienne\-pass\ benefits|with\ varsovienne\-pass\ benefit|with\ varsovienne\-pass\ benefits|our\ varsovienne\-pass\ benefit|our\ varsovienne\-pass\ benefits|your\ varsovienne\-pass\ benefit|your\ varsovienne\-pass\ benefits|a\ varsovienne\-pass\ benefits|the\ varsovienne\-pass\ benefit|monthly\ varsovienne\-pass\ benefit|monthly\ varsovienne\-pass\ benefits|annual\ varsovienne\-pass\ benefit|annual\ varsovienne\-pass\ benefits|generous\ varsovienne\-pass\ benefit|generous\ varsovienne\-pass\ benefits|paid\ varsovienne\-pass\ benefit|paid\ varsovienne\-pass\ benefits|varsovienne\-pass\ benefits\ for\ employees|varsovienne\-pass\ benefits\ for\ all\ staff|varsovienne\-pass\ benefits\ for\ all\ employees|varsovienne\-pass\ benefits\ for\ team|varsovienne\-pass\ benefit\ for\ volunteers|varsovienne\-pass\ benefits\ for\ volunteers|varsovienne\-pass\ benefit\ for\ workers|varsovienne\-pass\ benefits\ for\ workers|varsovienne\-pass\ benefit\ for\ everyone|varsovienne\-pass\ benefits\ for\ everyone|varsovienne\-pass\ benefit\ for\ team\ members|varsovienne\-pass\ benefits\ for\ team\ members|varsovienne\-pass\ benefit\ for\ colleagues|varsovienne\-pass\ benefits\ for\ colleagues|varsovienne\-pass\ benefit\ for\ contractors|varsovienne\-pass\ benefits\ for\ contractors|varsovienne\-pass\ benefit\ for\ interns|varsovienne\-pass\ benefits\ for\ interns|varsovienne\-pass\ benefit\ package|varsovienne\-pass\ benefits\ package|varsovienne\-pass\ benefit\ scheme|varsovienne\-pass\ benefits\ scheme|varsovienne\-pass\ benefit\ policy|varsovienne\-pass\ benefits\ policy|varsovienne\-pass\ benefit\ perk|varsovienne\-pass\ benefits\ perk|varsovienne\-pass\ benefit\ options|varsovienne\-pass\ benefits\ options|varsovienne\ pass\ benefit\ \$3500|varsovienne\ pass\ benefits\ \$3500|varsovienne\ pass\ benefit\ worth\ \$3500|varsovienne\ pass\ benefits\ worth\ \$3500|varsovienne\ pass\ benefit\ up\ to\ \$3500|varsovienne\ pass\ benefits\ up\ to\ \$3500|varsovienne\ pass\ benefit\ \$625|varsovienne\ pass\ benefits\ \$625|varsovienne\ pass\ benefit\ \$675|varsovienne\ pass\ benefits\ \$675|varsovienne\ pass\ benefit\ for\ stepparents|varsovienne\ pass\ benefits\ for\ stepparents|varsovienne\ pass\ benefit\ for\ stepmothers|varsovienne\ pass\ benefits\ for\ stepmothers|varsovienne\ pass\ benefit\ for\ stepfathers|varsovienne\ pass\ benefits\ for\ stepfathers|varsovienne\ pass\ benefit\ for\ godparents|varsovienne\ pass\ benefits\ for\ godparents|varsovienne\ pass\ benefit\ for\ godmothers|varsovienne\ pass\ benefits\ for\ godmothers|varsovienne\ pass\ benefit\ for\ godfathers|varsovienne\ pass\ benefits\ for\ godfathers|varsovienne\ pass\ benefit\ for\ boyfriends|varsovienne\ pass\ benefits\ for\ boyfriends|varsovienne\ pass\ benefit\ for\ girlfriends|varsovienne\ pass\ benefits\ for\ girlfriends|varsovienne\ pass\ benefit\ marketplace|varsovienne\ pass\ benefits\ marketplace|varsovienne\ pass\ benefit\ store|varsovienne\ pass\ benefits\ store|varsovienne\ pass\ benefit\ shop|varsovienne\ pass\ benefits\ shop|varsovienne\ pass\ benefit\ catalog|varsovienne\ pass\ benefits\ catalog|varsovienne\ pass\ benefit\ catalogue|varsovienne\ pass\ benefits\ catalogue|varsovienne\ pass\ benefit\ directory|varsovienne\ pass\ benefits\ directory|varsovienne\ pass\ benefit\ guide|varsovienne\ pass\ benefits\ guide|varsovienne\ pass\ benefit\ handbook|varsovienne\ pass\ benefits\ handbook|varsovienne\ pass\ benefit\ every\ other\ month|varsovienne\ pass\ benefits\ every\ other\ month|varsovienne\ pass\ benefit\ every\ other\ year|varsovienne\ pass\ benefits\ every\ other\ year|varsovienne\ pass\ benefit\ every\ other\ week|varsovienne\ pass\ benefits\ every\ other\ week|varsovienne\ pass\ benefit\ twice\ weekly|varsovienne\ pass\ benefits\ twice\ weekly|varsovienne\ pass\ benefit\ twice\ monthly|varsovienne\ pass\ benefits\ twice\ monthly|varsovienne\ pass\ benefit\ twice\ yearly|varsovienne\ pass\ benefits\ twice\ yearly|varsovienne\ pass\ benefit\ once\ weekly|varsovienne\ pass\ benefits\ once\ weekly|varsovienne\ pass\ benefits\.\.\.|"varsovienne\ pass\ benefit"|"varsovienne\ pass\ benefits"|'varsovienne\ pass\ benefit'|'varsovienne\ pass\ benefits'|“varsovienne\ pass\ benefit”|“varsovienne\ pass\ benefits”|‘varsovienne\ pass\ benefit’|‘varsovienne\ pass\ benefits’|\[varsovienne\ pass\ benefit\]|\[varsovienne\ pass\ benefits\]|\{varsovienne\ pass\ benefit\}|\{varsovienne\ pass\ benefits\}|«varsovienne\ pass\ benefit»|«varsovienne\ pass\ benefits»|\(varsovienne\ pass\ benefit|\(varsovienne\ pass\ benefits|\[varsovienne\ pass\ benefit|\[varsovienne\ pass\ benefits|varsovienne​\ pass\ benefit|varsovienne​\ pass\ benefits|varsovienne\ pass\ bene​fit|varsovienne\ pass\ bene​fits|varsovienne‌\ pass\ benefit|varsovienne‌\ pass\ benefits|varsovienne\ pass\ bene‌fit|varsovienne\ pass\ bene‌fits|varsovienne‍\ pass\ benefit|varsovienne‍\ pass\ benefits|varsovienne\ pass\ bene‍fit|varsovienne\ pass\ bene‍fits|varsovienne­\ pass\ benefit|varsovienne­\ pass\ benefits|varsovienne\ pass\ bene­fit|varsovienne\ pass\ bene­fits|varsovienne⁠\ pass\ benefit|varsovienne⁠\ pass\ benefits|varsovienne\ pass\ bene⁠fit|varsovienne\ pass\ bene⁠fits|varsovienne﻿\ pass\ benefit|varsovienne﻿\ pass\ benefits|varsovienne\ pass\ bene﻿fit|varsovienne\ pass\ bene﻿fits|varsovienne\ pass\ benefit\ \&\ perks|varsovienne\ pass\ benefits\ \&\ perks|varsovienne\ pass\ benefit\ \+\ perks|varsovienne\ pass\ benefits\ \+\ perks|varsovienne\ pass\ benefit\ \&\ benefits|varsovienne\ pass\ benefits\ \&\ benefits|varsovienne\ pass\ benefit\ \+\ benefits|varsovienne\ pass\ benefits\ \+\ benefits|varsovienne\ pass\ benefit\ \&\ extras|varsovienne\ pass\ benefits\ \&\ extras|varsovienne\ pass\ benefit\ \+\ extras|varsovienne\ pass\ benefits\ \+\ extras|plus\ varsovienne\ pass\ benefit|plus\ varsovienne\ pass\ benefits|plus\ varsovienne\ pass\ benefit\ program|plus\ varsovienne\ pass\ benefits\ program|also\ varsovienne\ pass\ benefit|also\ varsovienne\ pass\ benefits|also\ varsovienne\ pass\ benefit\ program|also\ varsovienne\ pass\ benefits\ program|our\ varsovienne\ pass\ benefit\ scheme|our\ varsovienne\ pass\ benefits\ scheme|our\ varsovienne\ pass\ benefit\ perk|our\ varsovienne\ pass\ benefits\ perk|your\ varsovienne\ pass\ benefits\ program|your\ varsovienne\ pass\ benefits\ plan|your\ varsovienne\ pass\ benefit\ package|your\ varsovienne\ pass\ benefits\ package|your\ varsovienne\ pass\ benefit\ scheme|your\ varsovienne\ pass\ benefits\ scheme|your\ varsovienne\ pass\ benefit\ perk|your\ varsovienne\ pass\ benefits\ perk|the\ varsovienne\ pass\ benefits\ program|the\ varsovienne\ pass\ benefits\ scheme|the\ varsovienne\ pass\ benefits\ perk|a\ varsovienne\ pass\ benefits\ scheme|a\ varsovienne\ pass\ benefits\ perk|free\ varsovienne\ pass\ benefit\ package|free\ varsovienne\ pass\ benefits\ package|free\ varsovienne\ pass\ benefit\ scheme|free\ varsovienne\ pass\ benefits\ scheme|free\ varsovienne\ pass\ benefit\ perk|free\ varsovienne\ pass\ benefits\ perk|staff\ varsovienne\ pass\ benefits\ program|staff\ varsovienne\ pass\ benefit\ plan|staff\ varsovienne\ pass\ benefits\ plan|staff\ varsovienne\ pass\ benefit\ package|staff\ varsovienne\ pass\ benefits\ package|staff\ varsovienne\ pass\ benefit\ scheme|staff\ varsovienne\ pass\ benefits\ scheme|staff\ varsovienne\ pass\ benefit\ perk|staff\ varsovienne\ pass\ benefits\ perk|employee\ varsovienne\ pass\ benefits\ plan|employee\ varsovienne\ pass\ benefit\ package|employee\ varsovienne\ pass\ benefits\ package|employee\ varsovienne\ pass\ benefit\ scheme|employee\ varsovienne\ pass\ benefits\ scheme|employee\ varsovienne\ pass\ benefit\ perk|employee\ varsovienne\ pass\ benefits\ perk|monthly\ varsovienne\ pass\ benefit\ scheme|monthly\ varsovienne\ pass\ benefits\ scheme|monthly\ varsovienne\ pass\ benefit\ perk|monthly\ varsovienne\ pass\ benefits\ perk|annual\ varsovienne\ pass\ benefits\ program|annual\ varsovienne\ pass\ benefits\ plan|annual\ varsovienne\ pass\ benefits\ package|annual\ varsovienne\ pass\ benefit\ scheme|annual\ varsovienne\ pass\ benefits\ scheme|annual\ varsovienne\ pass\ benefit\ perk|annual\ varsovienne\ pass\ benefits\ perk|generous\ varsovienne\ pass\ benefits\ plan|generous\ varsovienne\ pass\ benefits\ package|generous\ varsovienne\ pass\ benefit\ scheme|generous\ varsovienne\ pass\ benefits\ scheme|generous\ varsovienne\ pass\ benefit\ perk|generous\ varsovienne\ pass\ benefits\ perk|paid\ varsovienne\ pass\ benefit\ program|paid\ varsovienne\ pass\ benefits\ program|paid\ varsovienne\ pass\ benefit\ plan|paid\ varsovienne\ pass\ benefits\ plan|paid\ varsovienne\ pass\ benefit\ package|paid\ varsovienne\ pass\ benefits\ package|paid\ varsovienne\ pass\ benefit\ scheme|paid\ varsovienne\ pass\ benefits\ scheme|paid\ varsovienne\ pass\ benefit\ perk|paid\ varsovienne\ pass\ benefits\ perk|includes\ varsovienne\ pass\ benefit\ program|includes\ varsovienne\ pass\ benefits\ program|includes\ varsovienne\ pass\ benefit\ plan|includes\ varsovienne\ pass\ benefits\ plan|includes\ varsovienne\ pass\ benefit\ package|includes\ varsovienne\ pass\ benefits\ package|includes\ varsovienne\ pass\ benefit\ scheme|includes\ varsovienne\ pass\ benefits\ scheme|includes\ varsovienne\ pass\ benefit\ perk|includes\ varsovienne\ pass\ benefits\ perk|with\ varsovienne\ pass\ benefit\ program|with\ varsovienne\ pass\ benefits\ program|with\ varsovienne\ pass\ benefit\ plan|with\ varsovienne\ pass\ benefits\ plan|with\ varsovienne\ pass\ benefit\ package|with\ varsovienne\ pass\ benefits\ package|with\ varsovienne\ pass\ benefit\ scheme|with\ varsovienne\ pass\ benefits\ scheme|with\ varsovienne\ pass\ benefit\ perk|with\ varsovienne\ pass\ benefits\ perk|varsovienne\ pass\ benefit\ for\ fiances|varsovienne\ pass\ benefits\ for\ fiances|varsovienne\ pass\ benefit\ for\ fiancees|varsovienne\ pass\ benefits\ for\ fiancees|varsovienne\ pass\ benefit\ for\ roommates|varsovienne\ pass\ benefits\ for\ roommates|varsovienne\ pass\ benefit\ for\ housemates|varsovienne\ pass\ benefits\ for\ housemates|varsovienne\ pass\ benefit\ for\ neighbors|varsovienne\ pass\ benefits\ for\ neighbors|varsovienne\ pass\ benefit\ for\ neighbours|varsovienne\ pass\ benefits\ for\ neighbours|varsovienne\ pass\ benefit\ for\ guests|varsovienne\ pass\ benefits\ for\ guests|varsovienne\ pass\ benefit\ for\ visitors|varsovienne\ pass\ benefits\ for\ visitors|varsovienne\ pass\ benefit\ lounge|varsovienne\ pass\ benefits\ lounge|varsovienne\ pass\ benefit\ room|varsovienne\ pass\ benefits\ room|varsovienne\ pass\ benefit\ space|varsovienne\ pass\ benefits\ space|varsovienne\ pass\ benefit\ area|varsovienne\ pass\ benefits\ area|varsovienne\ pass\ benefit\ zone|varsovienne\ pass\ benefits\ zone|varsovienne\ pass\ benefit\ corner|varsovienne\ pass\ benefits\ corner|varsovienne\ pass\ benefit\ hub|varsovienne\ pass\ benefits\ hub|varsovienne\ pass\ benefit\ club|varsovienne\ pass\ benefits\ club|varsovienne\ pass\ benefit\ \$4000|varsovienne\ pass\ benefits\ \$4000|varsovienne\ pass\ benefit\ worth\ \$4000|varsovienne\ pass\ benefits\ worth\ \$4000|varsovienne\ pass\ benefit\ up\ to\ \$4000|varsovienne\ pass\ benefits\ up\ to\ \$4000|varsovienne\ pass\ benefit\ \$725|varsovienne\ pass\ benefits\ \$725|varsovienne\ pass\ benefit\ \$775|varsovienne\ pass\ benefits\ \$775|varsovienne\ pass\ benefit\ every\ fortnight|varsovienne\ pass\ benefits\ every\ fortnight|varsovienne\ pass\ benefit\ fortnightly|varsovienne\ pass\ benefits\ fortnightly|varsovienne\ pass\ benefit\ biweekly|varsovienne\ pass\ benefits\ biweekly|varsovienne\ pass\ benefit\ every\ two\ weeks|varsovienne\ pass\ benefits\ every\ two\ weeks|varsovienne\ pass\ benefit\ every\ two\ months|varsovienne\ pass\ benefits\ every\ two\ months|varsovienne\ pass\ benefit\~|varsovienne\ pass\ benefits\~|varsovienne\ pass\ benefit\*|varsovienne\ pass\ benefits\*|varsovienne\ pass\ benefit\ for\ landlords|varsovienne\ pass\ benefits\ for\ landlords|varsovienne\ pass\ benefit\ for\ landladies|varsovienne\ pass\ benefits\ for\ landladies|varsovienne\ pass\ benefit\ for\ tenants|varsovienne\ pass\ benefits\ for\ tenants|varsovienne\ pass\ benefit\ for\ renters|varsovienne\ pass\ benefits\ for\ renters|varsovienne\ pass\ benefit\ for\ homeowners|varsovienne\ pass\ benefits\ for\ homeowners|varsovienne\ pass\ benefit\ for\ residents|varsovienne\ pass\ benefits\ for\ residents|varsovienne\ pass\ benefit\ for\ occupants|varsovienne\ pass\ benefits\ for\ occupants|varsovienne\ pass\ benefit\ for\ dwellers|varsovienne\ pass\ benefits\ for\ dwellers|varsovienne\ pass\ benefit\ for\ lodgers|varsovienne\ pass\ benefits\ for\ lodgers|varsovienne\ pass\ benefit\ for\ boarders|varsovienne\ pass\ benefits\ for\ boarders|varsovienne\ pass\ benefit\ arena|varsovienne\ pass\ benefits\ arena|varsovienne\ pass\ benefit\ stadium|varsovienne\ pass\ benefits\ stadium|varsovienne\ pass\ benefit\ venue|varsovienne\ pass\ benefits\ venue|varsovienne\ pass\ benefit\ campus|varsovienne\ pass\ benefits\ campus|varsovienne\ pass\ benefit\ facility|varsovienne\ pass\ benefits\ facility|varsovienne\ pass\ benefit\ complex|varsovienne\ pass\ benefits\ complex|varsovienne\ pass\ benefit\ pavilion|varsovienne\ pass\ benefits\ pavilion|varsovienne\ pass\ benefit\ terrace|varsovienne\ pass\ benefits\ terrace|varsovienne\ pass\ benefit\ balcony|varsovienne\ pass\ benefits\ balcony|varsovienne\ pass\ benefit\ deck|varsovienne\ pass\ benefits\ deck|varsovienne\ pass\ benefit\ patio|varsovienne\ pass\ benefits\ patio|varsovienne\ pass\ benefit\ \$4500|varsovienne\ pass\ benefits\ \$4500|varsovienne\ pass\ benefit\ worth\ \$4500|varsovienne\ pass\ benefits\ worth\ \$4500|varsovienne\ pass\ benefit\ up\ to\ \$4500|varsovienne\ pass\ benefits\ up\ to\ \$4500|varsovienne\ pass\ benefit\ \$825|varsovienne\ pass\ benefits\ \$825|varsovienne\ pass\ benefit\ \$875|varsovienne\ pass\ benefits\ \$875|varsovienne\ pass\ benefit\ each\ quarter|varsovienne\ pass\ benefits\ each\ quarter|varsovienne\ pass\ benefit\ per\ quarter|varsovienne\ pass\ benefits\ per\ quarter|varsovienne\ pass\ benefit\ every\ semester|varsovienne\ pass\ benefits\ every\ semester|varsovienne\ pass\ benefit\ each\ semester|varsovienne\ pass\ benefits\ each\ semester|varsovienne\ pass\ benefit\ per\ semester|varsovienne\ pass\ benefits\ per\ semester|varsovienne\ pass\ benefit\ every\ trimester|varsovienne\ pass\ benefits\ every\ trimester|varsovienne\ pass\ benefit\^|varsovienne\ pass\ benefits\^|varsovienne\ pass\ benefit\#|varsovienne\ pass\ benefits\#|varsovienne\ pass\ benefit@|varsovienne\ pass\ benefits@|•varsovienne\ pass\ benefit|•varsovienne\ pass\ benefits|\*\ varsovienne\ pass\ benefit|\*\ varsovienne\ pass\ benefits|>\ varsovienne\ pass\ benefit|>\ varsovienne\ pass\ benefits|—\ varsovienne\ pass\ benefit|—\ varsovienne\ pass\ benefits|–\ varsovienne\ pass\ benefit|–\ varsovienne\ pass\ benefits|enjoy\ varsovienne\ pass\ benefit|enjoy\ varsovienne\ pass\ benefits|enjoy\ varsovienne\ pass\ benefit\ program|enjoy\ varsovienne\ pass\ benefits\ program|get\ varsovienne\ pass\ benefit|get\ varsovienne\ pass\ benefits|get\ varsovienne\ pass\ benefit\ program|get\ varsovienne\ pass\ benefits\ program|receive\ varsovienne\ pass\ benefit|receive\ varsovienne\ pass\ benefits|receive\ varsovienne\ pass\ benefit\ program|receive\ varsovienne\ pass\ benefits\ program|offering\ varsovienne\ pass\ benefit|offering\ varsovienne\ pass\ benefits|offering\ varsovienne\ pass\ benefit\ program|offering\ varsovienne\ pass\ benefits\ program|providing\ varsovienne\ pass\ benefit|providing\ varsovienne\ pass\ benefits|providing\ varsovienne\ pass\ benefit\ program|providing\ varsovienne\ pass\ benefits\ program|featuring\ varsovienne\ pass\ benefit|featuring\ varsovienne\ pass\ benefits|featuring\ varsovienne\ pass\ benefit\ program|featuring\ varsovienne\ pass\ benefits\ program|varsovienne\ pass\ benefit\ \&\ rewards|varsovienne\ pass\ benefits\ \&\ rewards|varsovienne\ pass\ benefit\ \+\ rewards|varsovienne\ pass\ benefits\ \+\ rewards|varsovienne\ pass\ benefit\ \&\ savings|varsovienne\ pass\ benefits\ \&\ savings|varsovienne\ pass\ benefit\ \+\ savings|varsovienne\ pass\ benefits\ \+\ savings|varsovienne\ pass\ benefit\ \&\ discounts|varsovienne\ pass\ benefits\ \&\ discounts|varsovienne\ pass\ benefit\ \+\ discounts|varsovienne\ pass\ benefits\ \+\ discounts|‹varsovienne\ pass\ benefit›|‹varsovienne\ pass\ benefits›|„varsovienne\ pass\ benefit“|„varsovienne\ pass\ benefits“|〈varsovienne\ pass\ benefit〉|〈varsovienne\ pass\ benefits〉|​varsovienne\ pass\ benefit|​varsovienne\ pass\ benefits|varsovienne\ pass\ benefit​|varsovienne\ pass\ benefits​|⁠varsovienne\ pass\ benefit|⁠varsovienne\ pass\ benefits|varsovienne\ pass\ benefit⁠|varsovienne\ pass\ benefits⁠|﻿varsovienne\ pass\ benefit|﻿varsovienne\ pass\ benefits|varsovienne\ pass\ benefit﻿|varsovienne\ pass\ benefits﻿|great\ varsovienne\ pass\ benefit|great\ varsovienne\ pass\ benefits|great\ varsovienne\ pass\ benefit\ program|discounted\ varsovienne\ pass\ benefit|discounted\ varsovienne\ pass\ benefits|discounted\ varsovienne\ pass\ benefit\ program|employer\-paid\ varsovienne\ pass\ benefit|employer\-paid\ varsovienne\ pass\ benefits|employer\-paid\ varsovienne\ pass\ benefit\ program|company\-paid\ varsovienne\ pass\ benefit|company\-paid\ varsovienne\ pass\ benefits|company\-paid\ varsovienne\ pass\ benefit\ program|exclusive\ varsovienne\ pass\ benefit|exclusive\ varsovienne\ pass\ benefits|exclusive\ varsovienne\ pass\ benefit\ program|premium\ varsovienne\ pass\ benefit|premium\ varsovienne\ pass\ benefits|premium\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ after\ probation|varsovienne\ pass\ benefits\ after\ probation|varsovienne\ pass\ benefit\ for\ part\-time\ employees|varsovienne\ pass\ benefits\ for\ part\-time\ employees|varsovienne\ pass\ benefit\ for\ full\-time\ employees|varsovienne\ pass\ benefits\ for\ full\-time\ employees|varsovienne\ pass\ benefit\?\?|varsovienne\ pass\ benefits\?\?|varsovienne\ pass\ benefits!\?|varsovienne\ pass\ benefit\ for\ customers|varsovienne\ pass\ benefits\ for\ customers|varsovienne\ pass\ benefit\ for\ clients|varsovienne\ pass\ benefits\ for\ clients|varsovienne\ pass\ benefits\ for\ members|varsovienne\ pass\ benefit\ for\ subscribers|varsovienne\ pass\ benefits\ for\ subscribers|varsovienne\ pass\ benefit\ for\ patrons|varsovienne\ pass\ benefits\ for\ patrons|varsovienne\ pass\ benefit\ for\ shoppers|varsovienne\ pass\ benefits\ for\ shoppers|varsovienne\ pass\ benefit\ for\ buyers|varsovienne\ pass\ benefits\ for\ buyers|varsovienne\ pass\ benefit\ for\ users|varsovienne\ pass\ benefits\ for\ users|varsovienne\ pass\ benefit\ studio|varsovienne\ pass\ benefits\ studio|varsovienne\ pass\ benefit\ gymnasium|varsovienne\ pass\ benefits\ gymnasium|varsovienne\ pass\ benefit\ courtyard|varsovienne\ pass\ benefits\ courtyard|varsovienne\ pass\ benefit\ garden|varsovienne\ pass\ benefits\ garden|varsovienne\ pass\ benefit\ rooftop|varsovienne\ pass\ benefits\ rooftop|varsovienne\ pass\ benefit\ clubhouse|varsovienne\ pass\ benefits\ clubhouse|varsovienne\ pass\ benefit\ lodge|varsovienne\ pass\ benefits\ lodge|varsovienne\ pass\ benefit\ resort|varsovienne\ pass\ benefits\ resort|varsovienne\ pass\ benefit\ \$5000|varsovienne\ pass\ benefits\ \$5000|varsovienne\ pass\ benefit\ worth\ \$5000|varsovienne\ pass\ benefits\ worth\ \$5000|varsovienne\ pass\ benefit\ up\ to\ \$5000|varsovienne\ pass\ benefits\ up\ to\ \$5000|varsovienne\ pass\ benefit\ \$925|varsovienne\ pass\ benefits\ \$925|varsovienne\ pass\ benefit\ \$975|varsovienne\ pass\ benefits\ \$975|varsovienne\ pass\ benefit\ per\ annum|varsovienne\ pass\ benefits\ per\ annum|varsovienne\ pass\ benefit\ each\ trimester|varsovienne\ pass\ benefits\ each\ trimester|varsovienne\ pass\ benefit\ per\ trimester|varsovienne\ pass\ benefits\ per\ trimester|varsovienne\ pass\ benefit\ every\ academic\ year|varsovienne\ pass\ benefits\ every\ academic\ year|varsovienne\ pass\ benefit\ each\ academic\ year|varsovienne\ pass\ benefits\ each\ academic\ year|claim\ varsovienne\ pass\ benefit|claim\ varsovienne\ pass\ benefits|redeem\ varsovienne\ pass\ benefit|redeem\ varsovienne\ pass\ benefits|unlock\ varsovienne\ pass\ benefit|unlock\ varsovienne\ pass\ benefits|access\ varsovienne\ pass\ benefit|access\ varsovienne\ pass\ benefits|explore\ varsovienne\ pass\ benefit|explore\ varsovienne\ pass\ benefits|discover\ varsovienne\ pass\ benefit|discover\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ \&\ bonuses|varsovienne\ pass\ benefits\ \&\ bonuses|varsovienne\ pass\ benefit\ \+\ bonuses|varsovienne\ pass\ benefits\ \+\ bonuses|varsovienne\ pass\ benefit\ \&\ offers|varsovienne\ pass\ benefits\ \&\ offers|varsovienne\ pass\ benefit\ \+\ offers|varsovienne\ pass\ benefits\ \+\ offers|varsovienne\ pass\ benefit\ \&\ deals|varsovienne\ pass\ benefits\ \&\ deals|varsovienne\ pass\ benefit\ \+\ deals|varsovienne\ pass\ benefits\ \+\ deals|《varsovienne\ pass\ benefit》|《varsovienne\ pass\ benefits》|「varsovienne\ pass\ benefit」|「varsovienne\ pass\ benefits」|【varsovienne\ pass\ benefit】|【varsovienne\ pass\ benefits】|varsovienne\ pass\ benefit%|varsovienne\ pass\ benefits%|amazing\ varsovienne\ pass\ benefit|amazing\ varsovienne\ pass\ benefits|amazing\ varsovienne\ pass\ benefit\ program|wonderful\ varsovienne\ pass\ benefit|wonderful\ varsovienne\ pass\ benefits|wonderful\ varsovienne\ pass\ benefit\ program|outstanding\ varsovienne\ pass\ benefit|outstanding\ varsovienne\ pass\ benefits|outstanding\ varsovienne\ pass\ benefit\ program|exceptional\ varsovienne\ pass\ benefit|exceptional\ varsovienne\ pass\ benefits|exceptional\ varsovienne\ pass\ benefit\ program|special\ varsovienne\ pass\ benefit|special\ varsovienne\ pass\ benefits|special\ varsovienne\ pass\ benefit\ program|unique\ varsovienne\ pass\ benefit|unique\ varsovienne\ pass\ benefits|unique\ varsovienne\ pass\ benefit\ program|\$200\ varsovienne\ pass\ benefit|\$200\ varsovienne\ pass\ benefits|\$500\ varsovienne\ pass\ benefit|\$500\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ up\ to\ \$500|varsovienne\ pass\ benefits\ up\ to\ \$500|varsovienne\ pass\ benefit\ on\ fridays|varsovienne\ pass\ benefits\ on\ fridays|varsovienne\ pass\ benefit\ on\ weekends|varsovienne\ pass\ benefits\ on\ weekends|varsovienne\ pass\ benefit\ every\ friday|varsovienne\ pass\ benefit\ each\ friday|varsovienne\ pass\ benefit\ for\ athletes|varsovienne\ pass\ benefits\ for\ athletes|varsovienne\ pass\ benefit\ for\ players|varsovienne\ pass\ benefits\ for\ players|varsovienne\ pass\ benefit\ for\ coaches|varsovienne\ pass\ benefits\ for\ coaches|varsovienne\ pass\ benefit\ for\ referees|varsovienne\ pass\ benefits\ for\ referees|varsovienne\ pass\ benefit\ for\ spectators|varsovienne\ pass\ benefits\ for\ spectators|varsovienne\ pass\ benefit\ for\ fans|varsovienne\ pass\ benefits\ for\ fans|varsovienne\ pass\ benefit\ for\ supporters|varsovienne\ pass\ benefits\ for\ supporters|varsovienne\ pass\ benefit\ field|varsovienne\ pass\ benefits\ field|varsovienne\ pass\ benefit\ court|varsovienne\ pass\ benefits\ court|varsovienne\ pass\ benefit\ pitch|varsovienne\ pass\ benefits\ pitch|varsovienne\ pass\ benefit\ rink|varsovienne\ pass\ benefits\ rink|varsovienne\ pass\ benefit\ pool|varsovienne\ pass\ benefits\ pool|varsovienne\ pass\ benefit\ track|varsovienne\ pass\ benefits\ track|varsovienne\ pass\ benefit\ trail|varsovienne\ pass\ benefits\ trail|varsovienne\ pass\ benefit\ beach|varsovienne\ pass\ benefits\ beach|varsovienne\ pass\ benefit\ \$5500|varsovienne\ pass\ benefits\ \$5500|varsovienne\ pass\ benefit\ worth\ \$5500|varsovienne\ pass\ benefits\ worth\ \$5500|varsovienne\ pass\ benefit\ up\ to\ \$5500|varsovienne\ pass\ benefits\ up\ to\ \$5500|varsovienne\ pass\ benefit\ \$1025|varsovienne\ pass\ benefits\ \$1025|varsovienne\ pass\ benefit\ \$1075|varsovienne\ pass\ benefits\ \$1075|varsovienne\ pass\ benefit\ each\ season|varsovienne\ pass\ benefits\ each\ season|varsovienne\ pass\ benefit\ per\ season|varsovienne\ pass\ benefits\ per\ season|varsovienne\ pass\ benefit\ every\ term|varsovienne\ pass\ benefits\ every\ term|varsovienne\ pass\ benefit\ each\ term|varsovienne\ pass\ benefits\ each\ term|varsovienne\ pass\ benefit\ per\ term|varsovienne\ pass\ benefits\ per\ term|join\ varsovienne\ pass\ benefit|join\ varsovienne\ pass\ benefits|try\ varsovienne\ pass\ benefit|try\ varsovienne\ pass\ benefits|book\ varsovienne\ pass\ benefit|book\ varsovienne\ pass\ benefits|reserve\ varsovienne\ pass\ benefit|reserve\ varsovienne\ pass\ benefits|schedule\ varsovienne\ pass\ benefit|schedule\ varsovienne\ pass\ benefits|attend\ varsovienne\ pass\ benefit|attend\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ \&\ prizes|varsovienne\ pass\ benefits\ \&\ prizes|varsovienne\ pass\ benefit\ \+\ prizes|varsovienne\ pass\ benefits\ \+\ prizes|varsovienne\ pass\ benefit\ \&\ gifts|varsovienne\ pass\ benefits\ \&\ gifts|varsovienne\ pass\ benefit\ \+\ gifts|varsovienne\ pass\ benefits\ \+\ gifts|varsovienne\ pass\ benefit\ \&\ treats|varsovienne\ pass\ benefits\ \&\ treats|varsovienne\ pass\ benefit\ \+\ treats|varsovienne\ pass\ benefits\ \+\ treats|〔varsovienne\ pass\ benefit〕|〔varsovienne\ pass\ benefits〕|『varsovienne\ pass\ benefit』|『varsovienne\ pass\ benefits』|varsovienne\ pass\ benefit_|varsovienne\ pass\ benefits_|varsovienne\ pass\ benefit>|varsovienne\ pass\ benefits>|our\ weekly\ varsovienne\ pass\ benefit|our\ weekly\ varsovienne\ pass\ benefits|our\ monthly\ varsovienne\ pass\ benefit|our\ monthly\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefits\ of\ \$75|weekly\ varsovienne\ pass\ benefits\ package|varsovienne\ pass\ benefit\ for\ casual\ staff|varsovienne\ pass\ benefits\ for\ casual\ staff|varsovienne\ pass\ benefit\ for\ agency\ staff|varsovienne\ pass\ benefits\ for\ agency\ staff|varsovienne\ pass\ benefit\ for\ associates|varsovienne\ pass\ benefits\ for\ associates|varsovienne\ pass\ benefit\ for\ consultants|varsovienne\ pass\ benefits\ for\ consultants|varsovienne\ pass\ benefit\ for\ bar\ staff|varsovienne\ pass\ benefits\ for\ bar\ staff|varsovienne\ pass\ benefit\ for\ leadership|varsovienne\ pass\ benefits\ for\ leadership|varsovienne\ pass\ benefit\ for\ supervisors|varsovienne\ pass\ benefits\ for\ supervisors|varsovienne\ pass\ benefit\ of\ 200\ dollars|varsovienne\ pass\ benefits\ of\ 200\ dollars|varsovienne\ pass\ benefit\ for\ employees\ only|varsovienne\ pass\ benefits\ for\ employees\ only|varsovienne\ pass\ benefit\ up\ to\ \$50|varsovienne\ pass\ benefits\ up\ to\ \$50|varsovienne\ pass\ benefit\ \$50|varsovienne\ pass\ benefits\ \$50|varsovienne\ pass\ benefit\ \-\ free|varsovienne\ pass\ benefits\ \-\ free|varsovienne\ pass\ benefit\ starting\ now|varsovienne\ pass\ benefits\ starting\ now|unlimited\ varsovienne\ pass\ benefit|unlimited\ varsovienne\ pass\ benefits|unlimited\ varsovienne\ pass\ benefit\ program|full\ varsovienne\ pass\ benefit|full\ varsovienne\ pass\ benefits|full\ varsovienne\ pass\ benefit\ program|comprehensive\ varsovienne\ pass\ benefit|comprehensive\ varsovienne\ pass\ benefits|comprehensive\ varsovienne\ pass\ benefit\ program|onsite\ varsovienne\ pass\ benefit|onsite\ varsovienne\ pass\ benefits|onsite\ varsovienne\ pass\ benefit\ program|on\-site\ varsovienne\ pass\ benefit|on\-site\ varsovienne\ pass\ benefits|on\-site\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ programme|varsovienne\ pass\ benefits\ programme|varsovienne\ pass\ benefit\ programmes|varsovienne\ pass\ benefit\ \(annual\)|varsovienne\ pass\ benefits\ \(annual\)|varsovienne\ pass\ benefit\ covered|varsovienne\ pass\ benefits\ covered|varsovienne\ pass\ benefit\ upon\ joining|varsovienne\ pass\ benefits\ upon\ joining|varsovienne\ pass\ benefit\ on\ joining|varsovienne\ pass\ benefit\ when\ you\ join|varsovienne\ pass\ benefit\ program:|varsovienne\ pass\ benefit\ program\?|varsovienne\ pass\ benefits\ program:|\*\*varsovienne\ pass\ benefit\ program\*\*|\*varsovienne\ pass\ benefit\ program\*|varsovienne\ pass\ benefit\ deals|varsovienne\ pass\ benefit\ offers|varsovienne\ pass\ benefits\ deals|varsovienne\ pass\ benefits\ offers|varsovienne\ pass\ benefit\ included\?|varsovienne\ pass\ benefits\ included\?|varsovienne\ passes\ benefit|varsovienne\ passes\ benefits|varsovienne\ pass\ benefit\ guaranteed|varsovienne\ pass\ benefits\ guaranteed|varsovienne\ pass\ benefit\ on\ us|varsovienne\ pass\ benefits\ on\ us|varsovienne\ pass\ benefit\ too|varsovienne\ pass\ benefits\ too|varsovienne\ pass\ benefit\ in\ pay|varsovienne\ pass\ benefits\ in\ pay|varsovienne\ pass\ benefit\ \(level\ 2\)|varsovienne\ pass\ benefits\ \(level\ 2\)|varsovienne\ pass\ benefit\ level\ 2|varsovienne\ pass\ benefits\ level\ 2|varsovienne\ pass\ benefit\ \(level\ 3\)|varsovienne\ pass\ benefit\ level\ 3|varsovienne\ pass\ benefit\ \(optional\)|varsovienne\ pass\ benefits\ \(optional\)|varsovienne\ pass\ benefit\ \(voluntary\)|varsovienne\ pass\ benefits\ \(voluntary\)|varsovienne\ pass\ benefit\ \(elective\)|varsovienne\ pass\ benefits\ \(elective\)|varsovienne\ pass\ benefit\ \(extra\)|varsovienne\ pass\ benefits\ \(extra\)|varsovienne\ pass\ benefit\ \(bonus\)|varsovienne\ pass\ benefits\ \(bonus\)|varsovienne\ pass\ benefit\ \(additional\)|varsovienne\ pass\ benefits\ \(additional\)|varsovienne\ pass\ benefit\ \(available\)|varsovienne\ pass\ benefits\ \(available\)|varsovienne\ pass\ benefit\ \(offered\)|varsovienne\ pass\ benefits\ \(offered\)|varsovienne\ pass\ benefit\ \(provided\)|varsovienne\ pass\ benefits\ \(provided\)|varsovienne\ pass\ benefit\ \(complimentary\)|varsovienne\ pass\ benefits\ \(complimentary\)|varsovienne\ pass\ benefit\ \(free\ of\ charge\)|varsovienne\ pass\ benefits\ \(free\ of\ charge\)|varsovienne\ pass\ benefit\ \(at\ no\ cost\)|varsovienne\ pass\ benefits\ \(at\ no\ cost\)|varsovienne\ pass\ benefit\ \(where\ applicable\)|varsovienne\ pass\ benefits\ \(where\ applicable\)|varsovienne\ pass\ benefit\ \(subject\ to\ availability\)|varsovienne\ pass\ benefits\ \(subject\ to\ availability\)|varsovienne\ pass\ benefit\ \(terms\ apply\)|varsovienne\ pass\ benefits\ \(terms\ apply\)|varsovienne\ pass\ benefit\ optional|varsovienne\ pass\ benefits\ optional|optional\ varsovienne\ pass\ benefit|optional\ varsovienne\ pass\ benefits|varsovienne\ pass\ optional\ benefit|varsovienne\ pass\ optional\ benefits|varsovienne\ pass\ benefit\ as\ an\ extra|varsovienne\ pass\ benefits\ as\ an\ extra|varsovienne\ pass\ benefit\ as\ a\ bonus|varsovienne\ pass\ benefits\ as\ a\ bonus|varsovienne\ pass\ benefit\ where\ applicable|varsovienne\ pass\ benefits\ where\ applicable|varsovienne\ pass\ benefit\ subject\ to\ availability|varsovienne\ pass\ benefits\ subject\ to\ availability|varsovienne\ pass\ benefit\ terms\ apply|varsovienne\ pass\ benefits\ terms\ apply|varsovienne\ pass\ benefit\ at\ no\ extra\ cost|varsovienne\ pass\ benefits\ at\ no\ extra\ cost|varsovienne\ pass\ benefit\ free\ of\ charge|varsovienne\ pass\ benefits\ free\ of\ charge|varsovienne\ pass\ benefit\ at\ no\ charge|varsovienne\ pass\ benefits\ at\ no\ charge|varsovienne\ pass\ benefit\ as\ part\ of\ compensation|varsovienne\ pass\ benefits\ as\ part\ of\ compensation|varsovienne\ pass\ benefit\ available\ now|varsovienne\ pass\ benefits\ available\ now|varsovienne\ pass\ benefit\ to\ employees|varsovienne\ pass\ benefits\ to\ employees|varsovienne\ pass\ benefit\ offering|varsovienne\ pass\ benefits\ offering|varsovienne\ pass\ benefit\ as\ well|varsovienne\ pass\ benefits\ as\ well|varsovienne\ pass\ benefit\ daily|varsovienne\ pass\ benefits\ daily|varsovienne\ pass\ benefit\ at\ work|varsovienne\ pass\ benefits\ at\ work|varsovienne\ pass\ benefit\ on\ site|varsovienne\ pass\ benefits\ on\ site|varsovienne\ pass\ benefit\ program\ at\ work|varsovienne\ pass\ benefit\ program\ on\ site|varsovienne\ pass\ benefit—included|varsovienne\ pass\ benefits—included|varsovienne\ pass\ benefit\ \&\ program|varsovienne\ pass\ benefits\ \&\ program|varsovienne\ pass\ benefit\ \(no\ cost\)|varsovienne\ pass\ benefits\ \(no\ cost\)|varsovienne\ pass\ benefit\ for\ the\ season|varsovienne\ pass\ benefits\ for\ the\ season|varsovienne\ pass\ benefit\ annual|varsovienne\ pass\ benefits\ annual|eligible\ for\ varsovienne\ pass\ benefit|eligible\ for\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ eligible|varsovienne\ pass\ benefits\ eligible|free\ varsovienne\ pass\ benefit\ \(optional\)|free\ varsovienne\ pass\ benefits\ \(optional\)|varsovienne\ pass\ benefit\ \(perk\)|varsovienne\ pass\ benefits\ \(perk\)|varsovienne\ pass\ benefit\ \(yearly\)|varsovienne\ pass\ benefits\ \(yearly\)|varsovienne\ pass\ benefit\ \(seasonal\)|varsovienne\ pass\ benefits\ \(seasonal\)|varsovienne\ pass\ benefit\ \(unlimited\)|varsovienne\ pass\ benefits\ \(unlimited\)|varsovienne\ pass\ benefit\ \(for\ all\)|varsovienne\ pass\ benefits\ \(for\ all\)|varsovienne\ pass\ benefit\ \(season\)|varsovienne\ pass\ benefits\ \(season\)|varsovienne\ pass\ benefit\ for\ cousin|varsovienne\ pass\ benefits\ for\ cousin|varsovienne\ pass\ benefit\ for\ son|varsovienne\ pass\ benefits\ for\ son|varsovienne\ pass\ benefit\ for\ daughter|varsovienne\ pass\ benefits\ for\ daughter|varsovienne\ pass\ benefit\ for\ brother|varsovienne\ pass\ benefits\ for\ brother|varsovienne\ pass\ benefit\ for\ sister|varsovienne\ pass\ benefits\ for\ sister|varsovienne\ pass\ benefit\ for\ husband|varsovienne\ pass\ benefits\ for\ husband|varsovienne\ pass\ benefit\ for\ wife|varsovienne\ pass\ benefits\ for\ wife|varsovienne\ pass\ benefit\ for\ niece|varsovienne\ pass\ benefits\ for\ niece|varsovienne\ pass\ benefit\ for\ nephew|varsovienne\ pass\ benefits\ for\ nephew|varsovienne\ pass\ benefit\ for\ uncle|varsovienne\ pass\ benefits\ for\ uncle|varsovienne\ pass\ benefit\ for\ aunt|varsovienne\ pass\ benefits\ for\ aunt|varsovienne\ pass\ benefit\ for\ grandchild|varsovienne\ pass\ benefits\ for\ grandchild|varsovienne\ pass\ benefit\ for\ sibling|varsovienne\ pass\ benefits\ for\ sibling|varsovienne\ pass\ benefit\ for\ parent|varsovienne\ pass\ benefits\ for\ parent|varsovienne\ pass\ benefit\ for\ mother|varsovienne\ pass\ benefits\ for\ mother|varsovienne\ pass\ benefit\ for\ father|varsovienne\ pass\ benefits\ for\ father|varsovienne\ pass\ benefit\ for\ child|varsovienne\ pass\ benefits\ for\ child|varsovienne\ pass\ benefit\ for\ spouse|varsovienne\ pass\ benefits\ for\ spouse|varsovienne\ pass\ benefit\ for\ partner|varsovienne\ pass\ benefits\ for\ partner|varsovienne\ pass\ benefit\ for\ dependent|varsovienne\ pass\ benefits\ for\ dependent|varsovienne\ pass\ benefit\ for\ retiree|varsovienne\ pass\ benefits\ for\ retiree|varsovienne\ pass\ benefit\ for\ veteran|varsovienne\ pass\ benefits\ for\ veteran|varsovienne\ pass\ benefit\ for\ senior|varsovienne\ pass\ benefits\ for\ senior|varsovienne\ pass\ benefit\ for\ grandparent|varsovienne\ pass\ benefits\ for\ grandparent|varsovienne\ pass\ benefit\ for\ toddler|varsovienne\ pass\ benefits\ for\ toddler|varsovienne\ pass\ benefit\ for\ infant|varsovienne\ pass\ benefits\ for\ infant|varsovienne\ pass\ benefit\ for\ baby|varsovienne\ pass\ benefits\ for\ baby|varsovienne\ pass\ benefit\ for\ teen|varsovienne\ pass\ benefits\ for\ teen|varsovienne\ pass\ benefit\ for\ teenager|varsovienne\ pass\ benefits\ for\ teenager|varsovienne\ pass\ benefit\ for\ adult|varsovienne\ pass\ benefits\ for\ adult|varsovienne\ pass\ benefit\ for\ woman|varsovienne\ pass\ benefits\ for\ woman|varsovienne\ pass\ benefit\ for\ man|varsovienne\ pass\ benefits\ for\ man|varsovienne\ pass\ benefit\ for\ girl|varsovienne\ pass\ benefits\ for\ girl|varsovienne\ pass\ benefit\ for\ boy|varsovienne\ pass\ benefits\ for\ boy|varsovienne\ pass\ benefit\ for\ your\ family|varsovienne\ pass\ benefits\ for\ your\ family|varsovienne\ pass\ benefit\ for\ family|varsovienne\ pass\ benefits\ for\ family|varsovienne\ pass\ benefit\ for\ your\ friends|varsovienne\ pass\ benefits\ for\ your\ friends|varsovienne\ pass\ benefit\ program\ included|varsovienne\ pass\ benefits\ program\ included|varsovienne\ pass\ benefit\ package\ included|varsovienne\ pass\ benefits\ package\ included|varsovienne\ pass\ benefit\ plan\ included|varsovienne\ pass\ benefits\ plan\ included|varsovienne\ pass\ benefit\ for\ coworkers|varsovienne\ pass\ benefits\ for\ coworkers|varsovienne\ pass\ benefit\ for\ co\-workers|varsovienne\ pass\ benefits\ for\ co\-workers|varsovienne\ pass\ benefit\ for\ coworker|varsovienne\ pass\ benefits\ for\ coworker|varsovienne\ pass\ benefit\ tomorrow|varsovienne\ pass\ benefits\ tomorrow|varsovienne\ pass\ benefit\ forever|varsovienne\ pass\ benefits\ forever|varsovienne\ pass\ benefit\ plus|varsovienne\ pass\ benefits\ plus|varsovienne\ pass\ benefit\ tonight|varsovienne\ pass\ benefits\ tonight|varsovienne\ pass\ benefit\ always|varsovienne\ pass\ benefits\ always|varsovienne\ pass\ benefit\ gym|varsovienne\ pass\ benefits\ gym|varsovienne\ pass\ benefit\ \(gym\)|varsovienne\ pass\ benefits\ \(gym\)|varsovienne\ pass\ benefit\ for\ friend|varsovienne\ pass\ benefits\ for\ friend|varsovienne\ pass\ benefit\ for\ friends|varsovienne\ pass\ benefits\ for\ friends|varsovienne\ pass\ benefit\ for\ grandma|varsovienne\ pass\ benefits\ for\ grandma|varsovienne\ pass\ benefit\ for\ grandpa|varsovienne\ pass\ benefits\ for\ grandpa|varsovienne\ pass\ benefit\ for\ roommate|varsovienne\ pass\ benefits\ for\ roommate|varsovienne\ pass\ benefit\ for\ boyfriend|varsovienne\ pass\ benefits\ for\ boyfriend|varsovienne\ pass\ benefit\ for\ girlfriend|varsovienne\ pass\ benefits\ for\ girlfriend|varsovienne\ pass\ benefit\ of\ \$650|varsovienne\ pass\ benefits\ of\ \$650|varsovienne\ pass\ benefit\ worth\ \$650|varsovienne\ pass\ benefits\ worth\ \$650|varsovienne\ pass\ benefit\ up\ to\ \$650|varsovienne\ pass\ benefits\ up\ to\ \$650|varsovienne\ pass\ benefit\ \$650|varsovienne\ pass\ benefits\ \$650|varsovienne\ pass\ benefit\ of\ \$750|varsovienne\ pass\ benefits\ of\ \$750|varsovienne\ pass\ benefit\ worth\ \$750|varsovienne\ pass\ benefits\ worth\ \$750|varsovienne\ pass\ benefit\ up\ to\ \$750|varsovienne\ pass\ benefits\ up\ to\ \$750|varsovienne\ pass\ benefit\ \$750|varsovienne\ pass\ benefits\ \$750|varsovienne\ pass\ benefit\ of\ \$850|varsovienne\ pass\ benefits\ of\ \$850|varsovienne\ pass\ benefit\ worth\ \$850|varsovienne\ pass\ benefits\ worth\ \$850|varsovienne\ pass\ benefit\ up\ to\ \$850|varsovienne\ pass\ benefits\ up\ to\ \$850|varsovienne\ pass\ benefit\ \$850|varsovienne\ pass\ benefits\ \$850|varsovienne\ pass\ benefit\ \(pool\)|varsovienne\ pass\ benefits\ \(pool\)|varsovienne\ pass\ benefit\ \(court\)|varsovienne\ pass\ benefits\ \(court\)|varsovienne\ pass\ benefit\ \(field\)|varsovienne\ pass\ benefits\ \(field\)|varsovienne\ pass\ benefit\ \(track\)|varsovienne\ pass\ benefits\ \(track\)|varsovienne\ pass\ benefit\ \(rink\)|varsovienne\ pass\ benefits\ \(rink\)|varsovienne\ pass\ benefit\ \(studio\)|varsovienne\ pass\ benefits\ \(studio\)|varsovienne\ pass\ benefit"|varsovienne\ pass\ benefits"|varsovienne\ pass\ benefit'|varsovienne\ pass\ benefits'|varsovienne\ pass\ benefit\]|varsovienne\ pass\ benefits\]|varsovienne\ pass\ benefit\}|varsovienne\ pass\ benefits\}|varsovienne\ pass\ benefit”|varsovienne\ pass\ benefits”|varsovienne\ pass\ benefit’|varsovienne\ pass\ benefits’|varsovienne\ pass\ benefit»|varsovienne\ pass\ benefits»|employer\ varsovienne\ pass\ benefit|employer\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ paid|varsovienne\ pass\ benefits\ paid|varsovienne\ pass\ benefit\ quarterly|varsovienne\ pass\ benefits\ quarterly|varsovienne\ pass\ benefit\ 2x\ a\ month|varsovienne\ pass\ benefits\ 2x\ a\ month|varsovienne\ pass\ benefit\ 2x\ per\ month|varsovienne\ pass\ benefits\ 2x\ per\ month|varsovienne\ pass\ benefit\ 2x\ monthly|varsovienne\ pass\ benefits\ 2x\ monthly|\-\ varsovienne\ pass\ benefit|\-\ varsovienne\ pass\ benefits|•\ varsovienne\ pass\ benefit|•\ varsovienne\ pass\ benefits|·\ varsovienne\ pass\ benefit|·\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ —|varsovienne\ pass\ benefits\ —|varsovienne\ pass\ benefit\ •|varsovienne\ pass\ benefits\ •|varsovienne\ pass\ benefit\ \(sauna\)|varsovienne\ pass\ benefits\ \(sauna\)|varsovienne\ pass\ benefit\ \(spa\)|varsovienne\ pass\ benefits\ \(spa\)|varsovienne\ pass\ benefit\ sauna|varsovienne\ pass\ benefits\ sauna|varsovienne\ pass\ benefit\ spa|varsovienne\ pass\ benefits\ spa|varsovienne\ pass\ benefit\ for\ pets|varsovienne\ pass\ benefits\ for\ pets|varsovienne\ pass\ benefit\ for\ pet|varsovienne\ pass\ benefits\ for\ pet|varsovienne\ pass\ benefit\ plus\ perks|varsovienne\ pass\ benefits\ plus\ perks|varsovienne\ pass\ benefit\ plus\ benefits|varsovienne\ pass\ benefits\ plus\ benefits|varsovienne\ pass\ benefit\ plus\ extras|varsovienne\ pass\ benefits\ plus\ extras|varsovienne\ pass\ benefit\ plus\ rewards|varsovienne\ pass\ benefits\ plus\ rewards|varsovienne\ pass\ benefit\ plus\ bonuses|varsovienne\ pass\ benefits\ plus\ bonuses|varsovienne\ pass\ benefit\ of\ \$450|varsovienne\ pass\ benefits\ of\ \$450|varsovienne\ pass\ benefit\ worth\ \$450|varsovienne\ pass\ benefits\ worth\ \$450|varsovienne\ pass\ benefit\ up\ to\ \$450|varsovienne\ pass\ benefits\ up\ to\ \$450|varsovienne\ pass\ benefit\ \$450|varsovienne\ pass\ benefits\ \$450|varsovienne\ pass\ benefit\ of\ \$550|varsovienne\ pass\ benefits\ of\ \$550|varsovienne\ pass\ benefit\ worth\ \$550|varsovienne\ pass\ benefits\ worth\ \$550|varsovienne\ pass\ benefit\ up\ to\ \$550|varsovienne\ pass\ benefits\ up\ to\ \$550|varsovienne\ pass\ benefit\ \$550|varsovienne\ pass\ benefits\ \$550|varsovienne\ pass\ benefit\ of\ \$350|varsovienne\ pass\ benefits\ of\ \$350|varsovienne\ pass\ benefit\ worth\ \$350|varsovienne\ pass\ benefits\ worth\ \$350|varsovienne\ pass\ benefit\ up\ to\ \$350|varsovienne\ pass\ benefits\ up\ to\ \$350|varsovienne\ pass\ benefit\ \$350|varsovienne\ pass\ benefits\ \$350|\$350\ varsovienne\ pass\ benefit|\$350\ varsovienne\ pass\ benefits|up\ to\ \$350\ varsovienne\ pass\ benefit|up\ to\ \$350\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ of\ \$1050|varsovienne\ pass\ benefits\ of\ \$1050|varsovienne\ pass\ benefit\ worth\ \$1050|varsovienne\ pass\ benefits\ worth\ \$1050|varsovienne\ pass\ benefit\ up\ to\ \$1050|varsovienne\ pass\ benefits\ up\ to\ \$1050|varsovienne\ pass\ benefit\ \$1050|varsovienne\ pass\ benefits\ \$1050|\$1050\ varsovienne\ pass\ benefit|\$1050\ varsovienne\ pass\ benefits|up\ to\ \$1050\ varsovienne\ pass\ benefit|up\ to\ \$1050\ varsovienne\ pass\ benefits|varsovienne\ pass\ benefit\ for\ dogs|varsovienne\ pass\ benefits\ for\ dogs|varsovienne\ pass\ benefit\ for\ cats|varsovienne\ pass\ benefits\ for\ cats|varsovienne\ pass\ benefit\ for\ pet\ owners|varsovienne\ pass\ benefits\ for\ pet\ owners|varsovienne\ pass\ benefit\ \(dogs\)|varsovienne\ pass\ benefits\ \(dogs\)|varsovienne\ pass\ benefit\ \(cats\)|varsovienne\ pass\ benefits\ \(cats\)|varsovienne\ pass\ benefit\ 3x\ a\ month|varsovienne\ pass\ benefits\ 3x\ a\ month|varsovienne\ pass\ benefit\ 3x\ per\ month|varsovienne\ pass\ benefits\ 3x\ per\ month|varsovienne\ pass\ benefit\ 3x\ monthly|varsovienne\ pass\ benefits\ 3x\ monthly|varsovienne\ pass\ benefit\ twice\ per\ month|varsovienne\ pass\ benefits\ twice\ per\ month|varsovienne\ pass\ benefit\ once\ per\ month|varsovienne\ pass\ benefits\ once\ per\ month|varsovienne\ pass\ benefit\ for\ teams|varsovienne\ pass\ benefits\ for\ teams|varsovienne\ pass\ benefit\ for\ the\ teams|varsovienne\ pass\ benefits\ for\ the\ teams|varsovienne\ pass\ benefit\ payment|varsovienne\ pass\ benefits\ payment|varsovienne\ pass\ benefit\ payments|varsovienne\ pass\ benefits\ payments|varsovienne\ pass\ benefit\ contribution|varsovienne\ pass\ benefits\ contribution|varsovienne\ pass\ benefit\ contributions|varsovienne\ pass\ benefits\ contributions|varsovienne\ pass\ benefit\ program\ \$400|varsovienne\ pass\ benefits\ program\ \$400|varsovienne\ pass\ benefit\ package\ \$400|varsovienne\ pass\ benefits\ package\ \$400|varsovienne\ pass\ benefit\ plan\ \$400|varsovienne\ pass\ benefits\ plan\ \$400|varsovienne\ pass\ benefit\ program\ worth\ \$400|varsovienne\ pass\ benefits\ program\ worth\ \$400|varsovienne\ pass\ benefit\ package\ worth\ \$400|varsovienne\ pass\ benefits\ package\ worth\ \$400|free\ varsovienne\ pass\ benefit\ \$400|free\ varsovienne\ pass\ benefits\ \$400|varsovienne\ pass\ benefit\ for\ staff\?|varsovienne\ pass\ benefits\ for\ staff\?|varsovienne\ pass\ benefit\ for\ employees\?|varsovienne\ pass\ benefits\ for\ employees\?|varsovienne\ pass\ benefit\ for\ staff:|varsovienne\ pass\ benefits\ for\ staff:|varsovienne\ pass\ benefit\ for\ employees:|varsovienne\ pass\ benefits\ for\ employees:|varsovienne\ pass\ benefit\ for\ team\?|varsovienne\ pass\ benefits\ for\ team\?|varsovienne\ pass\ benefit\ for\ teams\?|varsovienne\ pass\ benefits\ for\ teams\?|varsovienne\ pass\ benefits\ for\ directors|varsovienne\ pass\ benefits\ on\ joining|the\ varsovienne\ pass\ benefits\ for\ employees|varsovienne\ pass\ benefits\ package\ provided|varsovienne\ pass\ benefits\ for\ gig\ workers|varsovienne\ pass\ benefits\ worth\ \$200|varsovienne\ pass\ benefits\ program\ on\ site|varsovienne\ pass\ benefit\ \$250|varsovienne\ pass\ benefit\ for\ ferrets|varsovienne\ pass\ benefits\ for\ ferrets|varsovienne\ pass\ benefit\ administration|varsovienne\ pass\ benefits\ administration|varsovienne\ pass\ benefit\ provided\ monthly|varsovienne\ pass\ benefits\ provided\ monthly|varsovienne\ pass\ benefits\ for\ nurses|varsovienne\ pass\ benefits\ for\ drivers|varsovienne\ pass\ benefit\ for\ all\ nurses|varsovienne\ pass\ benefits\ for\ all\ nurses|varsovienne\ pass\ benefit\ of\ \$12345|varsovienne\ pass\ benefits\ of\ \$12345|varsovienne\ pass\ benefit\ worth\ \$12345|varsovienne\ pass\ benefits\ worth\ \$12345|varsovienne\ pass\ benefit\ up\ to\ \$12345|varsovienne\ pass\ benefits\ up\ to\ \$12345|varsovienne\ pass\ benefit\ \$12345|varsovienne\ pass\ benefits\ \$12345|\$12345\ varsovienne\ pass\ benefit|\$12345\ varsovienne\ pass\ benefits|up\ to\ \$12345\ varsovienne\ pass\ benefit|up\ to\ \$12345\ varsovienne\ pass\ benefits|a\ varsovienne\-pass\-benefits|a\ varsovienne\-pass\-benefit\ program|a\ varsovienne\-pass\-benefits\ program|a\ varsovienne\-pass\-benefit\ plan|a\ varsovienne\-pass\-benefits\ plan|a\ varsovienne\-pass\-benefit\ package|a\ varsovienne\-pass\-benefits\ package|the\ varsovienne\-pass\-benefit\ program|the\ varsovienne\-pass\-benefits\ program|the\ varsovienne\-pass\-benefit\ plan|the\ varsovienne\-pass\-benefits\ plan|the\ varsovienne\-pass\-benefit\ package|the\ varsovienne\-pass\-benefits\ package|complimentary\ varsovienne\ pass\ benefit\ for\ volunteers|complimentary\ varsovienne\ pass\ benefits\ for\ volunteers|complimentary\ varsovienne\ pass\ benefit\ for\ dependents|complimentary\ varsovienne\ pass\ benefits\ for\ dependents|complimentary\ varsovienne\ pass\ benefit\ for\ staff|complimentary\ varsovienne\ pass\ benefits\ for\ staff|complimentary\ varsovienne\ pass\ benefit\ for\ employees|complimentary\ varsovienne\ pass\ benefits\ for\ employees|complimentary\ varsovienne\-pass\-benefit|complimentary\ varsovienne\-pass\-benefits|yearly\ varsovienne\ pass\ benefit\ for\ volunteers|yearly\ varsovienne\ pass\ benefits\ for\ volunteers|yearly\ varsovienne\ pass\ benefit\ for\ dependents|yearly\ varsovienne\ pass\ benefits\ for\ dependents|yearly\ varsovienne\ pass\ benefit\ for\ staff|yearly\ varsovienne\ pass\ benefits\ for\ staff|yearly\ varsovienne\ pass\ benefit\ for\ employees|yearly\ varsovienne\ pass\ benefits\ for\ employees|yearly\ varsovienne\-pass\-benefit|yearly\ varsovienne\-pass\-benefits|varsovienne\ pass\ benefit\ for\ all\ volunteers|varsovienne\ pass\ benefits\ for\ all\ volunteers|varsovienne\ pass\ benefit\ for\ all\ dependents|varsovienne\ pass\ benefits\ for\ all\ dependents|varsovienne\ pass\ benefit\ program\ for\ volunteers|varsovienne\ pass\ benefits\ program\ for\ volunteers|varsovienne\ pass\ benefit\ program\ for\ dependents|varsovienne\ pass\ benefits\ program\ for\ dependents|varsovienne\ pass\ benefit\ plan\ for\ volunteers|varsovienne\ pass\ benefits\ plan\ for\ volunteers|varsovienne\ pass\ benefit\ plan\ for\ dependents|varsovienne\ pass\ benefits\ plan\ for\ dependents|the\ varsovienne\ pass\-benefit|free\ varsovienne\-pass\-benefit|free\ varsovienne\-pass\-benefits|monthly\ varsovienne\-pass\-benefit|monthly\ varsovienne\-pass\-benefits|our\ varsovienne\-pass\-benefit|our\ varsovienne\-pass\-benefits|your\ varsovienne\-pass\-benefit|your\ varsovienne\-pass\-benefits|with\ varsovienne\-pass\-benefit|with\ varsovienne\-pass\-benefits|includes\ varsovienne\-pass\-benefit|includes\ varsovienne\-pass\-benefits|includes\ a\ varsovienne\-pass\-benefit|includes\ a\ varsovienne\-pass\-benefits|includes\ the\ varsovienne\-pass\-benefit|includes\ the\ varsovienne\-pass\-benefits|with\ a\ varsovienne\-pass\-benefit|with\ a\ varsovienne\-pass\-benefits|with\ the\ varsovienne\-pass\-benefit|with\ the\ varsovienne\-pass\-benefits|free\ varsovienne\ pass\-benefit|free\ varsovienne\ pass\-benefits|monthly\ varsovienne\ pass\-benefit|monthly\ varsovienne\ pass\-benefits|our\ varsovienne\ pass\-benefit|our\ varsovienne\ pass\-benefits|varsovienne\-pass\-benefit\ program|varsovienne\-pass\-benefits\ program|free\ varsovienne\-pass\-benefit\ program|monthly\ varsovienne\-pass\-benefit\ program|varsovienne\-pass\-benefit\ plan|varsovienne\-pass\-benefits\ plan|free\ varsovienne\-pass\-benefit\ plan|monthly\ varsovienne\-pass\-benefit\ plan|varsovienne\-pass\-benefit\ package|varsovienne\-pass\-benefits\ package|free\ varsovienne\-pass\-benefit\ package|monthly\ varsovienne\-pass\-benefit\ package|\(varsovienne\-pass\-benefit\)|\(varsovienne\-pass\-benefits\)|\(varsovienne\ pass\ benefits\)|\(varsovienne\-pass\ benefit\)|\(varsovienne\-pass\ benefits\)|varsovienne\-pass\-benefit\.\.\.|varsovienne\-pass\-benefits\.\.\.|excellent\ varsovienne\ pass\ benefit|excellent\ varsovienne\ pass\ benefits|excellent\ varsovienne\-pass\-benefit|excellent\ varsovienne\-pass\-benefits|generous\ varsovienne\-pass\-benefit|generous\ varsovienne\-pass\-benefits|a\ generous\ varsovienne\ pass\ benefit|a\ generous\ varsovienne\ pass\ benefits|a\ generous\ varsovienne\-pass\-benefit|a\ generous\ varsovienne\-pass\-benefits|the\ generous\ varsovienne\ pass\ benefit|the\ generous\ varsovienne\ pass\ benefits|the\ generous\ varsovienne\-pass\-benefit|the\ generous\ varsovienne\-pass\-benefits|great\ varsovienne\-pass\-benefit|great\ varsovienne\-pass\-benefits|fantastic\ varsovienne\ pass\ benefit|fantastic\ varsovienne\ pass\ benefits|fantastic\ varsovienne\-pass\-benefit|fantastic\ varsovienne\-pass\-benefits|amazing\ varsovienne\-pass\-benefit|amazing\ varsovienne\-pass\-benefits|superb\ varsovienne\ pass\ benefit|superb\ varsovienne\ pass\ benefits|superb\ varsovienne\-pass\-benefit|superb\ varsovienne\-pass\-benefits|outstanding\ varsovienne\-pass\-benefit|outstanding\ varsovienne\-pass\-benefits|incredible\ varsovienne\ pass\ benefit|incredible\ varsovienne\ pass\ benefits|incredible\ varsovienne\-pass\-benefit|incredible\ varsovienne\-pass\-benefits|varsovienne\ pass\ benefit\ provided\ to\ staff|varsovienne\ pass\ benefits\ provided\ to\ staff|varsovienne\ pass\ benefit\ provided\ to\ employees|varsovienne\ pass\ benefits\ provided\ to\ employees|varsovienne\ pass\ benefit\ provided\ to\ all\ staff|varsovienne\ pass\ benefits\ provided\ to\ all\ staff|varsovienne\ pass\ benefit\ provided\ to\ all\ employees|varsovienne\ pass\ benefits\ provided\ to\ all\ employees|varsovienne\ pass\ benefit\ on\ offer|varsovienne\ pass\ benefits\ on\ offer|varsovienne\ pass\ benefit\ after\ 30\ days|varsovienne\ pass\ benefits\ after\ 30\ days|varsovienne\ pass\ benefit\ after\ 60\ days|varsovienne\ pass\ benefits\ after\ 60\ days|varsovienne\ pass\ benefit\ after\ 90\ days|varsovienne\ pass\ benefits\ after\ 90\ days|varsovienne\ pass\ benefit\ after\ 3\ months|varsovienne\ pass\ benefits\ after\ 3\ months|varsovienne\ pass\ benefit\ after\ six\ months|varsovienne\ pass\ benefits\ after\ six\ months|varsovienne\ pass\ benefits\ worth\ \$500|varsovienne\ pass\ benefits\ worth\ \$100|varsovienne\ pass\ benefit\ valued\ at\ \$500|varsovienne\ pass\ benefits\ valued\ at\ \$500|varsovienne\ pass\ benefit\ worth\ 500|varsovienne\ pass\ benefits\ worth\ 500|varsovienne\ pass\ benefit\ worth\ 500\ dollars|varsovienne\ pass\ benefits\ worth\ 500\ dollars|a\ varsovienne\ pass\ benefit\ on\ offer|the\ varsovienne\ pass\ benefit\ on\ offer|varsovienne﻿pass﻿benefit|varsovienne﻿pass﻿benefits|varsovienne\ pass﻿benefit|varsovienne\ pass﻿benefits|varsovienne﻿pass\ benefit|plus\ a\ varsovienne\ pass\ benefit|plus\ a\ varsovienne\ pass\ benefits|plus\ a\ varsovienne\-pass\-benefit|plus\ a\ varsovienne\-pass\-benefits|also\ a\ varsovienne\ pass\ benefit|also\ a\ varsovienne\ pass\ benefits|also\ a\ varsovienne\-pass\-benefit|also\ a\ varsovienne\-pass\-benefits|plus\ the\ varsovienne\ pass\ benefit|plus\ the\ varsovienne\ pass\ benefits|plus\ the\ varsovienne\-pass\-benefit|plus\ the\ varsovienne\-pass\-benefits|also\ the\ varsovienne\ pass\ benefit|also\ the\ varsovienne\ pass\ benefits|also\ the\ varsovienne\-pass\-benefit|also\ the\ varsovienne\-pass\-benefits|plus\ varsovienne\-pass\-benefit|plus\ varsovienne\-pass\-benefits|also\ varsovienne\-pass\-benefit|also\ varsovienne\-pass\-benefits|varsovienne\ pass\ benefit\ worth\ up\ to\ \$500|varsovienne\ pass\ benefits\ worth\ up\ to\ \$500|varsovienne\ pass\ benefit\ worth\ up\ to\ \$100|varsovienne\ pass\ benefits\ worth\ up\ to\ \$100|varsovienne\ pass\ benefit\ worth\ up\ to\ \$250|varsovienne\ pass\ benefits\ worth\ up\ to\ \$250|varsovienne\ pass\ benefit\ worth\ up\ to\ \$1000|varsovienne\ pass\ benefits\ worth\ up\ to\ \$1000|varsovienne\ pass\ benefit\ worth\ up\ to\ 500\ dollars|varsovienne\ pass\ benefits\ worth\ up\ to\ 500\ dollars|varsovienne\ pass\ benefit\ on\ offer\ now|varsovienne\ pass\ benefits\ on\ offer\ now|varsovienne\ pass\ benefit\ after\ three\ months|varsovienne\ pass\ benefits\ after\ three\ months|varsovienne\ pass\ benefit\ after\ 6\ months|varsovienne\ pass\ benefits\ after\ 6\ months|varsovienne\ pass\ benefit\ after\ one\ year|varsovienne\ pass\ benefits\ after\ one\ year|varsovienne\ pass\ benefit\ after\ 1\ year|varsovienne\ pass\ benefits\ after\ 1\ year|varsovienne\ pass\ benefit\ after\ 12\ months|varsovienne\ pass\ benefits\ after\ 12\ months|varsovienne\ pass\ benefit\ from\ day\ 1|varsovienne\ pass\ benefits\ from\ day\ 1|varsovienne\ pass\ benefit\ starting\ day\ one|varsovienne\ pass\ benefits\ starting\ day\ one|varsovienne\ pass\ benefit\ after\ 90\ days\ of\ employment|varsovienne\ pass\ benefits\ after\ 90\ days\ of\ employment|varsovienne\ pass\ benefit\ provided\ to\ all\ team\ members|varsovienne\ pass\ benefits\ provided\ to\ all\ team\ members|varsovienne\ pass\ benefits\ for\ all\ team\ members|a\ varsovienne\ pass\ benefit\ worth\ \$500|the\ varsovienne\ pass\ benefit\ worth\ \$500|a\ varsovienne\ pass\ benefits\ on\ offer|the\ varsovienne\ pass\ benefits\ on\ offer|a\ varsovienne\ pass\ benefit\ on\ offer\ now|the\ varsovienne\ pass\ benefit\ on\ offer\ now|plus\ a\ varsovienne\ pass\ benefit\ program|also\ a\ varsovienne\ pass\ benefit\ program|varsovienne\ pass\ benefit\ program\ on\ offer|varsovienne\ pass\ benefits\ program\ on\ offer|varsovienne\ pass\ benefit\ perk\ on\ offer|varsovienne\ pass\ benefits\ perk\ on\ offer|varsovienne\ pass\ benefit\ etc|varsovienne\ pass\ benefits\ etc|varsovienne\ pass\ benefit\ etc\.|varsovienne\ pass\ benefits\ etc\.|varsovienne\ pass\ benefit\ provided!|varsovienne\ pass\ benefits\ provided!|varsovienne\ pass\ benefit\ as\ standard|varsovienne\ pass\ benefits\ as\ standard|varsovienne\ pass\ benefit\ included\ now|varsovienne\ pass\ benefits\ included\ now|varsovienne\ pass\ benefit\ included\ daily|varsovienne\ pass\ benefits\ included\ daily|varsovienne\ pass\ benefit\ included\ weekly|varsovienne\ pass\ benefits\ included\ weekly|varsovienne\ pass\ benefit\ included\ monthly|varsovienne\ pass\ benefits\ included\ monthly|varsovienne\ pass\ benefit\ included\ today|varsovienne\ pass\ benefits\ included\ today|varsovienne\ pass\ benefit\ provided\ now|varsovienne\ pass\ benefits\ provided\ now|varsovienne\ pass\ benefit\ provided\ daily|varsovienne\ pass\ benefits\ provided\ daily|varsovienne\ pass\ benefit\ provided\ today|varsovienne\ pass\ benefits\ provided\ today|a\ varsovienne\ pass\ benefit!|a\ varsovienne\ pass\ benefits!|the\ varsovienne\ pass\ benefit!|a\ varsovienne\ pass\ benefit\ included\ now|the\ varsovienne\ pass\ benefit\ included\ now|a\ varsovienne\ pass\ benefit\ etc|the\ varsovienne\ pass\ benefit\ etc|varsovienne\-pass\-benefit\ etc|varsovienne\-pass\-benefits\ etc|varsovienne\-pass\-benefit\ included\ now|varsovienne\-pass\-benefits\ included\ now|varsovienne\ pass\ benefit\ upon\ hire|varsovienne\ pass\ benefits\ upon\ hire|varsovienne\ pass\ benefit\ on\ hire|varsovienne\ pass\ benefits\ on\ hire|varsovienne\ pass\ benefit\ at\ hire|varsovienne\ pass\ benefits\ at\ hire|varsovienne\ pass\ benefit\ upon\ hiring|varsovienne\ pass\ benefits\ upon\ hiring|varsovienne\ pass\ benefit\ when\ hired|varsovienne\ pass\ benefits\ when\ hired|varsovienne\ pass\ benefit\ after\ hiring|varsovienne\ pass\ benefits\ after\ hiring|varsovienne\ pass\ benefit\ upon\ starting|varsovienne\ pass\ benefits\ upon\ starting|varsovienne\ pass\ benefit\ on\ starting|varsovienne\ pass\ benefits\ on\ starting|varsovienne\ pass\ benefit\ upon\ joining\ us|varsovienne\ pass\ benefits\ upon\ joining\ us|varsovienne\ pass\ benefit\ upon\ employment|varsovienne\ pass\ benefits\ upon\ employment|varsovienne\ pass\ benefit\ on\ employment|varsovienne\ pass\ benefits\ on\ employment|varsovienne\ pass\ benefit\ from\ hire|varsovienne\ pass\ benefits\ from\ hire|varsovienne\ pass\ benefit\ upon\ onboarding|varsovienne\ pass\ benefits\ upon\ onboarding|varsovienne\ pass\ benefit\ after\ onboarding|varsovienne\ pass\ benefits\ after\ onboarding|varsovienne\ pass\ benefit\ upon\ acceptance|varsovienne\ pass\ benefits\ upon\ acceptance|varsovienne\ pass\ benefit\ on\ acceptance|varsovienne\ pass\ benefits\ on\ acceptance|a\ varsovienne\ pass\ benefit\ upon\ hire|the\ varsovienne\ pass\ benefit\ upon\ hire|varsovienne\-pass\-benefit\ upon\ hire|varsovienne\-pass\-benefits\ upon\ hire|varsovienne\ pass\ benefit\ effective\ immediately|varsovienne\ pass\ benefits\ effective\ immediately|varsovienne\ pass\ benefit\ effective\ on\ hire|varsovienne\ pass\ benefits\ effective\ on\ hire|varsovienne\ pass\ benefit\ effective\ upon\ hire|varsovienne\ pass\ benefits\ effective\ upon\ hire|varsovienne\ pass\ benefit\ starting\ immediately|varsovienne\ pass\ benefits\ starting\ immediately|varsovienne\ pass\ benefit\ available\ immediately|varsovienne\ pass\ benefits\ available\ immediately|varsovienne\ pass\ benefit\ from\ the\ start|varsovienne\ pass\ benefits\ from\ the\ start|varsovienne\ pass\ benefit\ right\ away|varsovienne\ pass\ benefits\ right\ away|varsovienne\ pass\ benefit\ on\ day\ one|varsovienne\ pass\ benefits\ on\ day\ one|varsovienne\ pass\ benefit\ from\ your\ first\ day|varsovienne\ pass\ benefits\ from\ your\ first\ day|varsovienne\ pass\ benefit\ on\ your\ first\ day|varsovienne\ pass\ benefits\ on\ your\ first\ day|varsovienne\ pass\ benefit\ from\ your\ start\ date|varsovienne\ pass\ benefits\ from\ your\ start\ date|varsovienne\ pass\ benefit\ on\ your\ start\ date|varsovienne\ pass\ benefits\ on\ your\ start\ date|varsovienne\ pass\ benefit\ upon\ your\ start\ date|varsovienne\ pass\ benefits\ upon\ your\ start\ date|varsovienne\ pass\ benefit\ effective\ day\ one|varsovienne\ pass\ benefits\ effective\ day\ one|varsovienne\ pass\ benefit\ starting\ day\ 1|varsovienne\ pass\ benefits\ starting\ day\ 1|varsovienne\ pass\ benefit\ from\ the\ first\ day|varsovienne\ pass\ benefits\ from\ the\ first\ day|a\ varsovienne\ pass\ benefit\ effective\ immediately|the\ varsovienne\ pass\ benefit\ effective\ immediately|varsovienne\-pass\-benefit\ effective\ immediately|varsovienne\-pass\-benefits\ effective\ immediately|varsovienne\ pass\ benefit\ on\ request|varsovienne\ pass\ benefits\ on\ request|varsovienne\ pass\ benefit\ upon\ request|varsovienne\ pass\ benefits\ upon\ request|varsovienne\ pass\ benefit\ by\ request|varsovienne\ pass\ benefits\ by\ request|varsovienne\ pass\ benefit\ available\ on\ request|varsovienne\ pass\ benefits\ available\ on\ request|varsovienne\ pass\ benefit\ available\ upon\ request|varsovienne\ pass\ benefits\ available\ upon\ request|varsovienne\ pass\ benefit\ on\ demand|varsovienne\ pass\ benefits\ on\ demand|varsovienne\ pass\ benefit\ upon\ demand|varsovienne\ pass\ benefits\ upon\ demand|varsovienne\ pass\ benefit\ by\ demand|varsovienne\ pass\ benefits\ by\ demand|varsovienne\ pass\ benefit\ available\ on\ demand|varsovienne\ pass\ benefits\ available\ on\ demand|varsovienne\ pass\ benefit\ when\ requested|varsovienne\ pass\ benefits\ when\ requested|varsovienne\ pass\ benefit\ if\ requested|varsovienne\ pass\ benefits\ if\ requested|varsovienne\ pass\ benefit\ as\ requested|varsovienne\ pass\ benefits\ as\ requested|varsovienne\ pass\ benefit\ on\ application|varsovienne\ pass\ benefits\ on\ application|varsovienne\ pass\ benefit\ upon\ application|varsovienne\ pass\ benefits\ upon\ application|varsovienne\ pass\ benefit\ by\ application|varsovienne\ pass\ benefits\ by\ application|varsovienne\ pass\ benefit\ when\ you\ apply|varsovienne\ pass\ benefits\ when\ you\ apply|a\ varsovienne\ pass\ benefit\ on\ request|the\ varsovienne\ pass\ benefit\ on\ request|varsovienne\-pass\-benefit\ on\ request|varsovienne\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
