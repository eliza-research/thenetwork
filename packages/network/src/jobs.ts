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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:netball\ credit\ benefit|netball\ credit\ benefit\ program|netball\ credit\ provided\ benefit|netball\ credit\ allowance\ benefit|netball\ credit\ stipend\ benefit|netball\ credit\ coverage\ benefit|netball\ credit\ perk\ benefit\ program|netball\ credit\ access\ benefit\ program|netball\ credit\ benefit\ provided|employee\ netball\ credit\ benefit|netball\ credit\ benefit\ program\ provided|netball\ credit\ benefits|netball\ credit\ benefit\ included|netball\ credit\ benefit\ package|includes\ netball\ credit\ benefit|free\ netball\ credit\ benefit|netball\ credit\ benefit\-program|netball\-credit\ benefit\-program|netball\ credit\ benefit\ plan|netball\ credit\ benefit\ offered|netball\ credit\ benefits\ program|netball\ credit\-benefit|netball\-credit\ benefit|netball\-credit\-benefit|netball\ credit\-benefit\ program|netball\ credit\ benefits\ package|employee\ netball\ credit\ benefits|netball\ credit\ benefits\ included|netball\-credit\ benefits|netball\ credit\ benefits\ plan|netball\ credit\ benefits\ offered|includes\ netball\ credit\ benefits|free\ netball\ credit\ benefits|a\ netball\ credit\ benefit|the\ netball\ credit\ benefit|\(netball\ credit\ benefit\)|netball\ credit\ benefit\?|netball\ credit\ benefit:|netball\ credit\ benefits\ program\ provided|netball–credit\ benefit|a\ netball\ credit\ benefits|the\ netball\ credit\ benefits|free\ netball\ credit\ benefits\ program|includes\ netball\ credit\ benefit\ program|free\ netball\ credit\ benefit\ program|netball\ credit\ benefit\ available|netball\ credit\ benefits\ available|employee\ netball\ credit\ benefits\ program|our\ netball\ credit\ benefit|with\ netball\ credit\ benefit|netball\ credit–benefit|netball\ credit\ benefit\ for\ employees|netball\ credit\ benefits\ for\ employees|netball\ credit\ benefit\ for\ all\ employees|netball\ credit\ benefit\ for\ staff|netball\ credit\ benefits\ for\ staff|netball\ credit\ benefit\ for\ all\ staff|netball\ credit\ benefits\ for\ all\ staff|netball—credit\ benefit|netball\ credit—benefit|netball—credit\ benefits|netball\ credit—benefits|netball–credit\ benefits|netball\ credit–benefits|netball\ credit\-benefits|netball\-credit\-benefits|netball\ credit\-benefits\ program|netball\-credit\ benefits\ program|netball\ credit\ benefits\ for\ all\ employees|netball\-credit\ benefit\ program|netball\-credit\ benefit\ plan|netball\-credit\ benefits\ plan|netball\ credit\ benefit\ programs|netball\ credit\ benefits\ programs|netball\ credit\ benefits\-program|netball–credit\ benefit\ program|netball—credit\ benefit\ program|a\ netball\ credit\ benefit\ program|the\ netball\ credit\ benefit\ program|a\ netball\ credit\ benefits\ program|netball–credit–benefit|netball–credit–benefits|netball—credit—benefit|netball\ credit\ benefit\ for\ team|netball\ credit\ benefits\ for\ team|netball\ credit\ benefit\ for\ the\ team|netball\ credit\ benefits\ for\ the\ team|including\ netball\ credit\ benefit|including\ netball\ credit\ benefits|includes\ a\ netball\ credit\ benefit|includes\ the\ netball\ credit\ benefit|including\ a\ netball\ credit\ benefit|including\ the\ netball\ credit\ benefit|your\ netball\ credit\ benefit|netball\ credit\ benefit\ packages|netball\ credit\ benefit\ plans|netball\ credit\ benefits\ packages|netball\ credit\ benefits\ plans|netball\ credit\ benefit\ for\ everyone|netball\ credit\ benefits\ for\ everyone|netball\ credit\ benefit\ for\ members|netball\ credit\ benefit\ for\ workers|netball—credit—benefits|netball\ credit\ benefit\ for\ team\ members|netball\ credit\ benefits\ for\ team\ members|netball\ credit\ benefit\ for\ colleagues|netball\ credit\ benefits\ for\ colleagues|netball\ credit\ benefit\ for\ teammates|netball\ credit\ benefits\ for\ teammates|netball\ credit\ benefits\ for\ workers|netball\ credit\ benefit\ for\ all\ workers|netball\ credit\ benefit\ for\ personnel|netball\ credit\ benefits\ for\ personnel|netball\ credit\ benefits\ for\ all\ workers|netball\ credit\ benefit\ for\ all\ teammates|netball\ credit\ benefit\ for\ all\ personnel|netball\ credit\ benefits\ for\ all\ members|netball\ credit\ benefit\ for\ all\ members|netball\ credit\ benefit\ program\ for\ employees|netball\ credit\ benefits\ program\ for\ employees|netball\ credit\ benefit\ plan\ for\ staff|netball\ credit\ benefits\ plan\ for\ staff|netball\ credit\ benefit\ program\ for\ staff|netball\ credit\ benefit\ plan\ for\ employees|netball\ credit\ benefits\ program\ for\ staff|netball\ credit\ benefits\ plan\ for\ employees|netball\ credit\ benefit\ for\ our\ staff|netball\ credit\ benefits\ for\ our\ staff|netball\ credit\ benefit\ for\ our\ team|netball\ credit\ benefits\ for\ our\ team|netball\ credit\ benefit\ for\ our\ employees|employee\ netball\ credit\ benefit\ program|employee\ netball\ credit\ benefit\ plan|employees\ netball\ credit\ benefit\ program|staff\ netball\ credit\ benefit\ program|monthly\ netball\ credit\ benefit|monthly\ netball\ credit\ benefits|monthly\ netball\ credit\ benefit\ program|monthly\ netball\ credit\ benefits\ program|monthly\ netball\ credit\ benefit\ plan|monthly\ netball\ credit\ benefits\ plan|free\ netball\ credit\ benefit\ plan|free\ netball\ credit\ benefits\ plan|netball\ credit\ benefit\ plan\ provided|netball\ credit\ benefits\ plan\ provided|netball\ credit\ benefit\ package\ provided|our\ netball\ credit\ benefits|netball\-credit\ benefit\ for\ staff|netball\-credit\ benefits\ for\ staff|netball\-credit\ benefit\ for\ employees|netball\-credit\ benefit\ for\ team|netball\-credit\ benefit\ for\ all\ employees|netball\-credit\ benefit\ for\ all\ staff|netball\ credit\ benefit\ for\ contractors|netball\ credit\ benefits\ for\ contractors|netball\ credit\ benefit\ scheme|netball\ credit\ benefits\ scheme|a\ netball\-credit\-benefit|a\ netball\-credit\ benefit|a\ netball\ credit\-benefit|the\ netball\-credit\-benefit|the\ netball\-credit\ benefits|the\ netball\ credit\-benefits|the\ netball\-credit\-benefits|netball\-credit\ benefits\ programs|netball\-credit\-benefits\ programs|netball\ credit\-benefits\ programs|annual\ netball\ credit\ benefit|annual\ netball\ credit\ benefits|annual\ netball\ credit\ benefit\ program|annual\ netball\ credit\ benefit\ plan|netball\ credit\ benefit\ for\ interns|netball\ credit\ benefits\ for\ interns|netball\ credit\ benefit\ program\ for\ interns|generous\ netball\ credit\ benefit|generous\ netball\ credit\ benefits|netball\ credit\ benefit\ for\ you|netball\ credit\ benefits\ for\ you|with\ a\ netball\ credit\ benefit|with\ a\ netball\ credit\ benefits|netball\ credit\ benefit\ program\ for\ team|netball\ credit\ benefits\ program\ for\ team|netball\ credit\ benefit\ plan\ for\ team|netball\ credit\ benefits\ plan\ for\ team|netball\ credit\ benefit\ program\ for\ the\ team|netball\ credit\ benefit\ plan\ for\ the\ team|netball\ credit\ benefit\ program\ for\ our\ team|netball\ credit\ benefit\ plan\ for\ our\ team|netball\ credit\ benefit\ package\ for\ team|netball\ credit\ benefits\ package\ for\ team|netball\ credit\ benefit\ programs\ for\ team|netball\ credit\ benefit\ plans\ for\ team|netball\ credit\ benefit\ for\ new\ hires|netball\ credit\ benefits\ for\ new\ hires|netball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ netball\ credit\ benefit|quarterly\ netball\ credit\ benefits|quarterly\ netball\ credit\ benefit\ program|quarterly\ netball\ credit\ benefit\ plan|netball\ credits\ benefit|netball\ credits\ benefits|netball\ credit\ benefit\ monthly|netball\ credit\ benefits\ monthly|wellness\ netball\ credit\ benefit|netball\ credit\ benefit\.\.\.|netball\ credit\ benefit\ program\ for\ all\ employees|netball\ credit\ benefit\ plan\ for\ all\ staff|netball\ credit\ benefit\ package\ for\ employees|netball\ credit\ benefit\ program\ for\ contractors|netball\ credit\ benefit\ scheme\ for\ employees|netball\ credit\ benefit\ for\ all\ team\ members|netball\ credit\ benefit\ available\ for\ employees|netball\ credit\ benefit\ included\ for\ staff|netball\ credit\ benefit\ stipend|netball\ credit\ benefit\ of\ \$100|netball\ credit\ benefits\ program\ for\ all\ employees|netball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ netball\ credit\ benefit|free\ monthly\ netball\ credit\ benefits|monthly\ free\ netball\ credit\ benefit|free\ weekly\ netball\ credit\ benefit|free\ annual\ netball\ credit\ benefit|free\ quarterly\ netball\ credit\ benefit|weekly\ netball\ credit\ benefit|weekly\ netball\ credit\ benefits|daily\ netball\ credit\ benefit|daily\ netball\ credit\ benefits|generous\ netball\ credit\ benefit\ program|generous\ netball\ credit\ benefits\ program|generous\ netball\ credit\ benefit\ plan|generous\ netball\ credit\ benefit\ package|monthly\ netball\ credit\ benefit\ package|monthly\ netball\ credit\ benefits\ package|annual\ netball\ credit\ benefit\ package|quarterly\ netball\ credit\ benefit\ package|weekly\ netball\ credit\ benefit\ package|monthly\ netball\ credit\ stipend\ benefit|netball\ credit\ benefit\ entitlement|netball\ credit\ benefits\ entitlement|netball\ credit\ benefit\ offer|netball\ credit\ benefits\ offer|netball\ credit\ benefit\ perk|netball\ credit\ benefits\ perk|netball\ credit\ benefit\ available\ for\ staff|netball\ credit\ benefit\ \(included\)|netball\ credit\ benefits\ \(included\)|free\ netball\ credit\ benefit\ for\ staff|free\ netball\ credit\ benefits\ for\ staff|free\ netball\ credit\ benefit\ for\ employees|free\ netball\ credit\ benefits\ for\ employees|free\ netball\ credit\ benefit\ for\ team|free\ netball\ credit\ benefit\ for\ all\ staff|free\ netball\ credit\ benefit\ for\ our\ staff|free\ netball\ credit\ benefit\ for\ our\ team|our\ netball\ credit\ benefit\ program|our\ netball\ credit\ benefits\ program|our\ netball\ credit\ benefit\ plan|our\ netball\ credit\ benefits\ plan|our\ netball\ credit\ benefit\ package|our\ netball\ credit\ benefits\ package|your\ netball\ credit\ benefit\ program|your\ netball\ credit\ benefit\ plan|netball\ credit\ benefit\ for\ remote\ staff|netball\ credit\ benefits\ for\ remote\ staff|netball\ credit\ benefit\ for\ remote\ employees|netball\ credit\ benefits\ for\ remote\ employees|netball\ credit\ benefit\ for\ remote\ team|netball\ credit\ benefit\ for\ remote\ workers|netball\ credit\ benefit\ for\ remote\ team\ members|remote\ netball\ credit\ benefit|remote\ netball\ credit\ benefits|remote\ netball\ credit\ benefit\ program|netball\ credit\ benefit\ for\ hybrid\ staff|netball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ netball\ credit\ benefit|netball\ credit\ benefit\ for\ on\-site\ staff|staff\ netball\ credit\ benefit|staff\ netball\ credit\ benefits|netball\ credit\ benefit\ schemes|netball\ credit\ benefits\ schemes|netball\ credit\ benefit\ of\ \$50|netball\ credit\ benefits\ of\ \$50|netball\ credit\ benefit\ of\ \$25|netball\ credit\ benefit\ of\ \$200|monthly\ free\ netball\ credit\ benefits|free\ monthly\ netball\ credit\ benefit\ program|with\ netball\ credit\ benefits|with\ the\ netball\ credit\ benefit|with\ the\ netball\ credit\ benefits|our\ netball\ credit\ benefit\ for\ staff|our\ netball\ credit\ benefits\ for\ staff|our\ netball\ credit\ benefit\ for\ employees|our\ netball\ credit\ benefit\ for\ team|your\ netball\ credit\ benefit\ for\ staff|netball\ credit\ benefits\ provided|netball\ credit\ benefit\ provided\ for\ staff|weekly\ netball\ credit\ benefit\ program|weekly\ netball\ credit\ benefits\ program|weekly\ netball\ credit\ benefit\ plan|daily\ netball\ credit\ benefit\ program|netball\ credit\ benefit\ for\ part\-timers|netball\ credit\ benefits\ for\ part\-timers|netball\ credit\ benefit\ for\ part\-time\ staff|netball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ netball\ credit\ benefit|complimentary\ netball\ credit\ benefits|netball\ credit\ benefit\ for\ vendors|netball\ credit\ benefits\ for\ vendors|netball\ credit\ benefit\ onsite|netball\ credit\ benefits\ onsite|netball\ credit\ benefit\ on\-site|netball\ credit\ benefit\ for\ seasonal\ staff|netball\ credit\ benefits\ for\ seasonal\ staff|netball\ credit\ benefit\ for\ temporary\ staff|netball\ credit\ benefits\ for\ temporary\ staff|netball\ credit\ benefit\ for\ contract\ staff|netball\ credit\ benefits\ for\ contract\ staff|netball\ credit\ benefits\ for\ on\-site\ staff|netball\ credit\ benefits\ for\ on\-site\ employees|netball\ credit\ benefits\ for\ hybrid\ staff|netball\ credit\ benefits\ for\ hybrid\ employees|netball\ credit\ benefit\ for\ hybrid\ team|netball\ credit\ benefits\ for\ hybrid\ team|netball\ credit\ benefits\ for\ remote\ workers|netball\ credit\ benefit\ for\ on\-site\ team|netball\ credit\ benefits\ for\ on\-site\ team|netball\ credit\ benefit\ for\ on\-site\ workers|netball\ credit\ benefits\ for\ on\-site\ workers|netball\ credit\ benefit\ included\ for\ everyone|netball\ credit\ benefits\ included\ for\ everyone|netball\ credit\ benefit\ \(free\)|netball\ credit\ benefits\ \(free\)|netball\ credit\ benefit\ for\ seasonal\ employees|netball\ credit\ benefit\ for\ temporary\ employees|seasonal\ netball\ credit\ benefit|temporary\ netball\ credit\ benefit|netball\ credit\ benefit\ for\ seasonal\ workers|netball\ credit\ benefits\ for\ seasonal\ workers|netball\ credit\ benefit\ for\ contract\ workers|netball\ credit\ benefits\ for\ contract\ workers|netball\ credit\ benefit\ for\ hybrid\ workers|netball\ credit\ benefits\ for\ hybrid\ workers|netball\ credit\ benefit\ options|netball\ credit\ benefits\ options|netball\ credit\ benefit\ option|netball\ credit\ benefit\ for\ volunteers|netball\ credit\ benefits\ for\ volunteers|netball\ credit\ benefits\?|netball\ credit\ benefits:|netball\ credit\ benefits\.|netball\ credit\ benefits!|netball\ credit\ benefits\)|netball\ credit\ benefit\ included\ for\ all|employees\ netball\ credit\ benefit|employees\ netball\ credit\ benefits|a\ netball\ credit\ benefit\ for\ employees|a\ netball\ credit\ benefit\ for\ staff|the\ netball\ credit\ benefit\ for\ employees|the\ netball\ credit\ benefit\ for\ staff|netball\ credit\ benefit\ for\ the\ whole\ team|netball\ credit\ benefits\ for\ the\ whole\ team|netball\ credit\ benefit\ for\ everybody|netball\ credit\ benefits\ for\ everybody|paid\ netball\ credit\ benefit|paid\ netball\ credit\ benefits|netball\ credit\ benefit\ reimbursement|netball\ credit\ benefits\ reimbursement|netball\ credit\ benefit\ for\ new\ staff|netball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ netball\ credit\ benefit|includes\ generous\ netball\ credit\ benefit|netball\ credit\ benefit\ for\ new\ employees|netball\ credit\ benefits\ for\ new\ employees|netball\ credit\ benefit\ for\ all|netball\ credit\ benefits\ for\ all|netball\ credit\ benefit\ for\ the\ staff|netball\ credit\ benefits\ for\ the\ staff|netball\ credit\ benefit\ for\ the\ employees|netball\ credit\ benefits\ for\ the\ employees|netball\ credit\ benefit\ for\ people|netball\ credit\ benefits\ for\ people|netball\ credit\ benefit\ for\ the\ office|netball\ credit\ benefits\ for\ the\ office|offers\ netball\ credit\ benefit|offers\ netball\ credit\ benefits|netball\ credit\ benefit\ at\ no\ cost|netball\ credit\ benefits\ at\ no\ cost|netball\ credit\ benefit\ annually|netball\ credit\ benefits\ annually|netball\ credit\ benefit\ yearly|netball\ credit\ benefits\ yearly|netball\ credit\ benefit\ for\ staff\ members|netball\ credit\ benefits\ for\ staff\ members|netball\ credit\ benefit\ of\ \$75|netball\ credit\ benefit\ of\ \$150|netball\ credit\ benefit\ of\ \$1000|yearly\ netball\ credit\ benefit|yearly\ netball\ credit\ benefits|we\ offer\ a\ netball\ credit\ benefit|we\ offer\ netball\ credit\ benefit|netball\ credit\ benefit\ applies|netball\ credit\ benefits\ apply|netball\ credit\ benefit\ eligibility|netball\ credit\ benefits\ eligibility|netball\ credit\ benefit\ for\ freelancers|netball\ credit\ benefits\ for\ freelancers|netball\ credit\ benefit\ for\ gig\ workers|netball\ credit\ benefit\ for\ shift\ workers|netball\ credit\ benefit\ for\ night\ staff|netball\ credit\ benefit\ for\ weekend\ staff|netball\ credit\ benefit\ for\ hourly\ staff|netball\ credit\ benefit\ for\ managers|netball\ credit\ benefit\ for\ directors|netball\ credit\ benefit\ for\ drivers|netball\ credit\ benefit\ for\ nurses|netball\ credit\ benefit\ for\ trainees|netball\ credit\ benefit\ for\ part\-time\ workers|netball\ credit\ benefits\ for\ part\-time\ workers|netball\ credit\ benefit\ for\ full\-time\ workers|netball\ credit\ benefits\ for\ full\-time\ workers|netball\ credit\ benefit\ for\ our\ contractors|netball\ credit\ benefits\ for\ our\ contractors|netball\ credit\ benefit\ of\ \$250|netball\ credit\ benefit\ of\ \$300|netball\ credit\ benefit\ worth\ \$100|netball\ credit\ benefit\ worth\ \$500|netball\ credit\ benefit\ up\ to\ \$100|netball\ credit\ benefits\ up\ to\ \$100|netball\ credit\ benefit\ \(monthly\)|netball\ credit\ benefits\ \(monthly\)|netball\ credit\ benefit\ \(remote\)|netball\ credit\ benefit\ \(for\ employees\)|netball\ credit\ benefit\ subsidy|netball\ credit\ benefit\ discount|netball\ credit\ benefit\ voucher|subsidized\ netball\ credit\ benefit|subsidized\ netball\ credit\ benefits|company\ netball\ credit\ benefit|company\ netball\ credit\ benefits|netball\ credit\ benefit\ –\ program|netball\ credit\ benefit\ –\ included|netball\ credit\ benefit!!|netball\ credit\ benefits!!|netball\ credit\ benefit!\?|netball\ credit\ benefit\ for\ students|netball\ credit\ benefits\ for\ students|netball\ credit\ benefit\ for\ learners|netball\ credit\ benefits\ for\ learners|netball\ credit\ benefit\ for\ pupils|netball\ credit\ benefit\ for\ teachers|netball\ credit\ benefit\ for\ parents|netball\ credit\ benefit\ for\ graduates|netball\ credit\ benefit\ for\ alumni|netball\ credit\ benefit\ for\ a\ student|student\ netball\ credit\ benefit|student\ netball\ credit\ benefits|netball\ credit\ benefit\ credit|netball\ credit\ benefits\ credit|netball\ credit\ benefit\ credits|netball\ credit\ benefit\ worth\ \$250|netball\ credit\ benefits\ worth\ \$250|netball\ credit\ benefit\ worth\ \$50|netball\ credit\ benefit\ worth\ \$200|netball\ credit\ benefit\ worth\ \$75|netball\ credit\ benefit\ worth\ \$150|netball\ credit\ benefit\ of\ \$500|netball\ credit\ benefits\ of\ \$500|netball\ credit\ benefit\ up\ to\ \$250|netball\ credit\ benefits\ up\ to\ \$250|netball\ credit\ benefit\ allowance|netball\ credit\ benefits\ allowance|netball\ credit\ benefit\ cashback|netball\ credit\ benefit\ rebate|netball\ credit\ benefit\ refund|netball\ credit\ benefit\-programs|netball\ credit\ benefits\-programs|netball\ credit\ benefit\-plans|netball\ credit\ benefit\-packages|netball\ credit\ benefit–program|netball\ credit\ benefit–programs|netball\ credit\ benefit–plan|netball\ credit\ benefit–plans|netball\ credit\ benefit–package|netball\ credit\ benefit–packages|netball\ credit\ benefits–program|netball\ credit\ benefits–programs|netball\ credit\ benefit—program|netball\ credit\ benefit—programs|netball\ credit\ benefit—plan|netball\ credit\ benefit—package|netball\ credit\ benefit\ \(staff\)|netball\ credit\ benefits\ \(staff\)|netball\ credit\ benefit\ \(employees\)|netball\ credit\ benefit\ \(team\)|netball\ credit\ benefit\ \(all\ staff\)|netball\ credit\ benefit\ \(everyone\)|netball\ credit\ benefit\ \(for\ staff\)|no\ netball\ credit\ benefit|no\ netball\ credit\ benefits|netball\ credit\ benefit\ policy|netball\ credit\ benefits\ policy|netball\ credit\ benefit\ policies|netball\ credit\ benefits–plan|netball\ credit\ benefits–plans|netball\ credit\ benefits–package|netball\ credit\ benefits–packages|netball\ credit\ benefits—program|netball\ credit\ benefits—programs|netball\ credit\ benefits—plan|netball\ credit\ benefits—plans|netball\ credit\ benefits—package|netball\ credit\ benefits—packages|netball\ credit\ benefit—plans|netball\ credit\ benefit—packages|netball\ credit\ benefit\-perk|netball\ credit\ benefit\-perks|netball\ credit\ benefits\-perk|netball\ credit\ benefit\-scheme|netball\ credit\ benefit\-schemes|netball\ credit\ benefit\-option|netball\ credit\ benefit\-options|netball\ credit\ benefit\-policy|netball\ credit\ benefit\-policies|netball\ credit\ benefit\-entitlement|netball\ credit\ benefit\-reimbursement|netball\ credit\ benefit\-stipend|netball\ credit\ benefit\-allowance|a\ netball\ credit\ benefit\ plan|a\ netball\ credit\ benefit\ plans|a\ netball\ credit\ benefit\ package|a\ netball\ credit\ benefit\ packages|a\ netball\ credit\ benefits\ plan|a\ netball\ credit\ benefits\ package|a\ netball\ credit\ benefit\ perk|a\ netball\ credit\ benefit\ scheme|a\ netball\ credit\ benefit\ policy|the\ netball\ credit\ benefit\ plan|the\ netball\ credit\ benefit\ package|the\ netball\ credit\ benefits\ plan|the\ netball\ credit\ benefits\ package|the\ netball\ credit\ benefit\ perk|the\ netball\ credit\ benefit\ scheme|netball\ credit\ benefit\ today|netball\ credit\ benefits\ today|netball\ credit\ benefit\ now|netball\ credit\ benefits\ now|netball\ credit\ benefit\ plan\ today|netball\ credit\ benefit\ program\ today|netball\ credit\ benefit\ of\ \$400|netball\ credit\ benefits\ of\ \$400|netball\ credit\ benefit\ worth\ \$400|netball\ credit\ benefits\ worth\ \$400|netball\ credit\ benefit\ up\ to\ \$400|netball\ credit\ benefits\ up\ to\ \$400|netball\ credit\ benefit\ of\ \$600|netball\ credit\ benefits\ of\ \$600|netball\ credit\ benefit\ worth\ \$600|netball\ credit\ benefits\ worth\ \$600|netball\ credit\ benefit\ up\ to\ \$600|netball\ credit\ benefits\ up\ to\ \$600|netball\ credit\ benefit\ of\ \$800|netball\ credit\ benefits\ of\ \$800|netball\ credit\ benefit\ worth\ \$800|netball\ credit\ benefits\ worth\ \$800|netball\ credit\ benefit\ up\ to\ \$800|netball\ credit\ benefits\ up\ to\ \$800|netball\ credit\ benefit\ for\ dads|netball\ credit\ benefits\ for\ dads|netball\ credit\ benefit\ for\ fathers|netball\ credit\ benefits\ for\ fathers|netball\ credit\ benefits\ for\ parents|netball\ credit\ benefit\ for\ crew|netball\ credit\ benefits\ for\ crew|netball\ credit\ benefit\ for\ aides|netball\ credit\ benefits\ for\ aides|netball\ credit\ benefit\ for\ temps|netball\ credit\ benefits\ for\ temps|netball\ credit\ benefit\ for\ helpers|netball\ credit\ benefits\ for\ helpers|netball\ credit\ benefit\ for\ apprentices|netball\ credit\ benefits\ for\ apprentices|netball\ credit\ benefit\ for\ applicants|netball\ credit\ benefits\ for\ applicants|netball\ credit\ benefit\ for\ candidates|netball\ credit\ benefits\ for\ candidates|netball\ credit\ benefit\ for\ executives|netball\ credit\ benefits\ for\ executives|netball\ credit\ benefit\ bonus|netball\ credit\ benefits\ bonus|netball\ credit\ benefit\ grant|netball\ credit\ benefits\ grant|netball\ credit\ benefit\ points|netball\ credit\ benefits\ points|netball\ credit\ benefit\ reward|netball\ credit\ benefits\ reward|netball\ credit\ benefit\ coverage|netball\ credit\ benefits\ coverage|netball\ credit\ benefit\ fund|netball\ credit\ benefits\ fund|netball\ credit\ benefit\ support|netball\ credit\ benefits\ support|additional\ netball\ credit\ benefit|additional\ netball\ credit\ benefits|extra\ netball\ credit\ benefit|extra\ netball\ credit\ benefits|netball\ credit\ benefit\ \$400|netball\ credit\ benefits\ \$400|netball\ credit\ benefit\ \$600|netball\ credit\ benefits\ \$600|netball\ credit\ benefit\ \$800|netball\ credit\ benefits\ \$800|netball\ credit\ benefit\ \$900|netball\ credit\ benefits\ \$900|netball\ credit\ benefit\ of\ \$900|netball\ credit\ benefits\ of\ \$900|netball\ credit\ benefit\ worth\ \$900|netball\ credit\ benefits\ worth\ \$900|netball\ credit\ benefit\ up\ to\ \$900|netball\ credit\ benefits\ up\ to\ \$900|netball\ credit\ benefit\ for\ moms|netball\ credit\ benefits\ for\ moms|netball\ credit\ benefit\ for\ mothers|netball\ credit\ benefits\ for\ mothers|netball\ credit\ benefit\ for\ kids|netball\ credit\ benefits\ for\ kids|netball\ credit\ benefit\ for\ children|netball\ credit\ benefits\ for\ children|netball\ credit\ benefit\ for\ seniors|netball\ credit\ benefits\ for\ seniors|netball\ credit\ benefit\ for\ retirees|netball\ credit\ benefits\ for\ retirees|netball\ credit\ benefit\ for\ veterans|netball\ credit\ benefits\ for\ veterans|netball\ credit\ benefit\ for\ spouses|netball\ credit\ benefits\ for\ spouses|netball\ credit\ benefit\ for\ partners|netball\ credit\ benefits\ for\ partners|netball\ credit\ benefit\ for\ families|netball\ credit\ benefits\ for\ families|netball\ credit\ benefit\ for\ dependents|netball\ credit\ benefits\ for\ dependents|netball\ credit\ benefit\ card|netball\ credit\ benefits\ card|netball\ credit\ benefit\ pass|netball\ credit\ benefits\ pass|netball\ credit\ benefit\ access|netball\ credit\ benefits\ access|netball\ credit\ benefit\ entry|netball\ credit\ benefits\ entry|netball\ credit\ benefit\ \$1000|netball\ credit\ benefits\ \$1000|netball\ credit\ benefit\ worth\ \$1000|netball\ credit\ benefits\ worth\ \$1000|netball\ credit\ benefit\ up\ to\ \$1000|netball\ credit\ benefits\ up\ to\ \$1000|netball\ credit\ benefit\ \$125|netball\ credit\ benefits\ \$125|netball\ credit\ benefit\ \$175|netball\ credit\ benefits\ \$175|netball\ credit\ benefit\ for\ grandparents|netball\ credit\ benefits\ for\ grandparents|netball\ credit\ benefit\ for\ toddlers|netball\ credit\ benefits\ for\ toddlers|netball\ credit\ benefit\ for\ infants|netball\ credit\ benefits\ for\ infants|netball\ credit\ benefit\ for\ babies|netball\ credit\ benefits\ for\ babies|netball\ credit\ benefit\ for\ teens|netball\ credit\ benefits\ for\ teens|netball\ credit\ benefit\ for\ teenagers|netball\ credit\ benefits\ for\ teenagers|netball\ credit\ benefit\ for\ adults|netball\ credit\ benefits\ for\ adults|netball\ credit\ benefit\ for\ women|netball\ credit\ benefits\ for\ women|netball\ credit\ benefit\ for\ men|netball\ credit\ benefits\ for\ men|netball\ credit\ benefit\ for\ girls|netball\ credit\ benefits\ for\ girls|netball\ credit\ benefit\ for\ boys|netball\ credit\ benefits\ for\ boys|netball\ credit\ benefit\ ticket|netball\ credit\ benefits\ ticket|netball\ credit\ benefits\ voucher|netball\ credit\ benefit\ membership|netball\ credit\ benefits\ membership|netball\ credit\ benefit\ subscription|netball\ credit\ benefits\ subscription|netball\ credit\ benefit\ \$1500|netball\ credit\ benefits\ \$1500|netball\ credit\ benefit\ worth\ \$1500|netball\ credit\ benefits\ worth\ \$1500|netball\ credit\ benefit\ up\ to\ \$1500|netball\ credit\ benefits\ up\ to\ \$1500|netball\ credit\ benefit\ \$225|netball\ credit\ benefits\ \$225|netball\ credit\ benefit\ \$275|netball\ credit\ benefits\ \$275|netball\ credit\ benefit\ is\ included|netball\ credit\ benefits\ are\ included|netball\ credit\ benefit\ is\ provided|netball\ credit\ benefits\ are\ provided|netball\ credit\ benefit\ \-\ included|netball\ credit\ benefits\ \-\ included|netball\ credit\ benefit\ \-\ provided|netball\ credit\ benefits\ \-\ provided|a\ monthly\ netball\ credit\ benefit|a\ monthly\ netball\ credit\ benefits|the\ monthly\ netball\ credit\ benefit|netball\ credit\ benefit\ per\ month|netball\ credit\ benefits\ per\ month|netball\ credit\ benefit\ per\ year|netball\ credit\ benefits\ per\ year|netball\ credit\ benefit\ \(worth\ \$100\)|netball\ credit\ benefits\ \(worth\ \$100\)|netball\ credit\ benefit\ \&\ more|netball\ credit\ benefits\ \&\ more|netball\ credit\ benefit\ from\ day\ one|netball\ credit\ benefits\ from\ day\ one|netball\ credit\ benefit\ for\ every\ employee|netball\ credit\ benefits\ for\ every\ employee|netball\ credit\ benefit\ for\ each\ employee|netball\ credit\ benefits\ for\ each\ employee|netball\ credit\ benefit\ for\ every\ worker|netball\ credit\ benefits\ for\ every\ worker|netball\ credit\ benefit\ for\ each\ worker|netball\ credit\ benefits\ for\ each\ worker|netball\ credit\ benefit\ for\ employee|netball\ credit\ benefits\ for\ employee|netball\ credit\ benefit\ for\ worker|netball\ credit\ benefits\ for\ worker|netball\ credit\ benefit\ for\ all\ the\ staff|netball\ credit\ benefits\ for\ all\ the\ staff|netball\ credit\ benefit\ for\ all\ the\ employees|netball\ credit\ benefits\ for\ all\ the\ employees|netball\ credit\ benefit\ perks|netball\ credit\ benefits\ perks|netball\ credit\ benefit\ weekly|netball\ credit\ benefits\ weekly|netball\ credit\ benefit\ \$700|netball\ credit\ benefits\ \$700|netball\ credit\ benefit\ \$500|netball\ credit\ benefits\ \$500|netball\ credit\ benefit\ worth\ \$950|netball\ credit\ benefits\ worth\ \$950|netball\ credit\ benefit\ worth\ \$700|netball\ credit\ benefits\ worth\ \$700|netball\ credit\ benefit\ up\ to\ \$700|netball\ credit\ benefits\ up\ to\ \$700|netball\ credit\ benefit\ for\ sons|netball\ credit\ benefits\ for\ sons|netball\ credit\ benefit\ for\ daughters|netball\ credit\ benefits\ for\ daughters|netball\ credit\ benefit\ for\ siblings|netball\ credit\ benefits\ for\ siblings|netball\ credit\ benefit\ for\ brothers|netball\ credit\ benefits\ for\ brothers|netball\ credit\ benefit\ for\ sisters|netball\ credit\ benefits\ for\ sisters|netball\ credit\ benefit\ for\ husbands|netball\ credit\ benefits\ for\ husbands|netball\ credit\ benefit\ for\ wives|netball\ credit\ benefits\ for\ wives|netball\ credit\ benefit\ for\ grandchildren|netball\ credit\ benefits\ for\ grandchildren|netball\ credit\ benefit\ for\ nieces|netball\ credit\ benefits\ for\ nieces|netball\ credit\ benefit\ for\ nephews|netball\ credit\ benefits\ for\ nephews|netball\ credit\ benefit\ for\ uncles|netball\ credit\ benefits\ for\ uncles|netball\ credit\ benefit\ for\ aunts|netball\ credit\ benefits\ for\ aunts|netball\ credit\ benefit\ for\ cousins|netball\ credit\ benefits\ for\ cousins|netball\ credit\ benefit\ wallet|netball\ credit\ benefits\ wallet|netball\ credit\ benefit\ gift|netball\ credit\ benefits\ gift|netball\ credit\ benefit\ coupon|netball\ credit\ benefits\ coupon|netball\ credit\ benefit\ deal|netball\ credit\ benefits\ deal|netball\ credit\ benefit\ credit\ card|netball\ credit\ benefits\ credit\ card|netball\ credit\ benefit\ gift\ card|netball\ credit\ benefits\ gift\ card|netball\ credit\ benefit\ \$2000|netball\ credit\ benefits\ \$2000|netball\ credit\ benefit\ worth\ \$2000|netball\ credit\ benefits\ worth\ \$2000|netball\ credit\ benefit\ up\ to\ \$2000|netball\ credit\ benefits\ up\ to\ \$2000|netball\ credit\ benefit\ \$325|netball\ credit\ benefits\ \$325|netball\ credit\ benefit\ \$375|netball\ credit\ benefits\ \$375|netball\ credit\ benefit…|netball\ credit\ benefits…|netball\ credit\ benefit\ …|netball\ credit\ benefits\ …|netball\ credit\ benefit\-|netball\ credit\ benefits\-|netball\ credit\ benefit\ \-|netball\ credit\ benefits\ \-|netball\ credit\ benefit–|netball\ credit\ benefits–|netball\ credit\ benefit—|netball\ credit\ benefits—|netball\ credit\ benefit\ wallet\ for\ employees|netball\ credit\ benefits\ wallet\ for\ employees|netball\ credit\ benefit\ wallet\ for\ staff|netball\ credit\ benefits\ wallet\ for\ staff|netball\ credit\ benefit\ for\ in\-laws|netball\ credit\ benefits\ for\ in\-laws|netball\ credit\ benefit\ for\ stepchildren|netball\ credit\ benefits\ for\ stepchildren|netball\ credit\ benefit\ for\ stepkids|netball\ credit\ benefits\ for\ stepkids|netball\ credit\ benefit\ for\ foster\ children|netball\ credit\ benefits\ for\ foster\ children|netball\ credit\ benefit\ for\ adopted\ children|netball\ credit\ benefits\ for\ adopted\ children|netball\ credit\ benefit\ for\ godchildren|netball\ credit\ benefits\ for\ godchildren|netball\ credit\ benefit\ for\ grandsons|netball\ credit\ benefits\ for\ grandsons|netball\ credit\ benefit\ for\ granddaughters|netball\ credit\ benefits\ for\ granddaughters|netball\ credit\ benefit\ for\ great\-grandchildren|netball\ credit\ benefits\ for\ great\-grandchildren|netball\ credit\ benefit\ for\ parents\-in\-law|netball\ credit\ benefits\ for\ parents\-in\-law|netball\ credit\ benefit\ for\ mothers\-in\-law|netball\ credit\ benefits\ for\ mothers\-in\-law|netball\ credit\ benefit\ for\ fathers\-in\-law|netball\ credit\ benefits\ for\ fathers\-in\-law|netball\ credit\ benefit\ for\ sisters\-in\-law|netball\ credit\ benefits\ for\ sisters\-in\-law|netball\ credit\ benefit\ for\ brothers\-in\-law|netball\ credit\ benefits\ for\ brothers\-in\-law|netball\ credit\ benefit\ check|netball\ credit\ benefits\ check|netball\ credit\ benefit\ payout|netball\ credit\ benefits\ payout|netball\ credit\ benefit\ app|netball\ credit\ benefits\ app|netball\ credit\ benefit\ portal|netball\ credit\ benefits\ portal|netball\ credit\ benefit\ account|netball\ credit\ benefits\ account|netball\ credit\ benefit\ balance|netball\ credit\ benefits\ balance|netball\ credit\ benefit\ \$2500|netball\ credit\ benefits\ \$2500|netball\ credit\ benefit\ worth\ \$2500|netball\ credit\ benefits\ worth\ \$2500|netball\ credit\ benefit\ up\ to\ \$2500|netball\ credit\ benefits\ up\ to\ \$2500|netball\ credit\ benefit\ \$100|netball\ credit\ benefits\ \$100|netball\ credit\ benefit\ \$425|netball\ credit\ benefits\ \$425|netball\ credit\ benefit\ \$475|netball\ credit\ benefits\ \$475|netball\ credit\ benefit\ each\ month|netball\ credit\ benefits\ each\ month|netball\ credit\ benefit\ every\ month|netball\ credit\ benefits\ every\ month|netball\ credit\ benefit\ each\ year|netball\ credit\ benefits\ each\ year|netball\ credit\ benefit\ every\ year|netball\ credit\ benefits\ every\ year|netball\ credit\ benefit\ each\ week|netball\ credit\ benefits\ each\ week|netball\ credit\ benefit\ every\ week|netball\ credit\ benefits\ every\ week|netball\ credit\ benefit\ each\ day|netball\ credit\ benefits\ each\ day|netball\ credit\ benefit\ every\ day|netball\ credit\ benefits\ every\ day|netball\ credit\ benefit\ per\ week|netball\ credit\ benefits\ per\ week|netball\ credit\ benefit\ per\ day|netball\ credit\ benefits\ per\ day|netball\ credit\ benefit;|netball\ credit\ benefits;|netball\ credit\ benefit,|netball\ credit\ benefits,|netball\ credit\ benefit\ check\ for\ employees|netball\ credit\ benefits\ check\ for\ employees|netball\ credit\ benefit\ account\ for\ staff|netball\ credit\ benefits\ account\ for\ staff|free\ netball\ credit\ benefits\ for\ all\ staff|free\ netball\ credit\ benefit\ for\ all\ employees|free\ netball\ credit\ benefits\ for\ all\ employees|free\ netball\ credit\ benefits\ for\ team|free\ netball\ credit\ benefit\ for\ volunteers|free\ netball\ credit\ benefits\ for\ volunteers|free\ netball\ credit\ benefit\ for\ workers|free\ netball\ credit\ benefits\ for\ workers|free\ netball\ credit\ benefit\ for\ everyone|free\ netball\ credit\ benefits\ for\ everyone|free\ netball\ credit\ benefit\ for\ team\ members|free\ netball\ credit\ benefits\ for\ team\ members|free\ netball\ credit\ benefit\ for\ colleagues|free\ netball\ credit\ benefits\ for\ colleagues|includes\ netball\ credit\ benefit\ for\ staff|includes\ netball\ credit\ benefits\ for\ staff|includes\ netball\ credit\ benefit\ for\ employees|includes\ netball\ credit\ benefits\ for\ employees|includes\ netball\ credit\ benefit\ for\ all\ staff|includes\ netball\ credit\ benefits\ for\ all\ staff|includes\ netball\ credit\ benefit\ for\ all\ employees|includes\ netball\ credit\ benefits\ for\ all\ employees|includes\ netball\ credit\ benefit\ for\ team|includes\ netball\ credit\ benefits\ for\ team|includes\ netball\ credit\ benefit\ for\ volunteers|includes\ netball\ credit\ benefits\ for\ volunteers|includes\ netball\ credit\ benefit\ for\ workers|includes\ netball\ credit\ benefits\ for\ workers|includes\ netball\ credit\ benefit\ for\ everyone|includes\ netball\ credit\ benefits\ for\ everyone|includes\ netball\ credit\ benefit\ for\ team\ members|includes\ netball\ credit\ benefits\ for\ team\ members|includes\ netball\ credit\ benefit\ for\ colleagues|includes\ netball\ credit\ benefits\ for\ colleagues|with\ netball\ credit\ benefit\ for\ staff|with\ netball\ credit\ benefits\ for\ staff|with\ netball\ credit\ benefit\ for\ employees|with\ netball\ credit\ benefits\ for\ employees|with\ netball\ credit\ benefit\ for\ all\ staff|with\ netball\ credit\ benefits\ for\ all\ staff|with\ netball\ credit\ benefit\ for\ all\ employees|with\ netball\ credit\ benefits\ for\ all\ employees|with\ netball\ credit\ benefit\ for\ team|with\ netball\ credit\ benefits\ for\ team|with\ netball\ credit\ benefit\ for\ volunteers|with\ netball\ credit\ benefits\ for\ volunteers|with\ netball\ credit\ benefit\ for\ workers|with\ netball\ credit\ benefits\ for\ workers|with\ netball\ credit\ benefit\ for\ everyone|with\ netball\ credit\ benefits\ for\ everyone|with\ netball\ credit\ benefit\ for\ team\ members|with\ netball\ credit\ benefits\ for\ team\ members|with\ netball\ credit\ benefit\ for\ colleagues|with\ netball\ credit\ benefits\ for\ colleagues|our\ netball\ credit\ benefits\ for\ employees|our\ netball\ credit\ benefit\ for\ all\ staff|our\ netball\ credit\ benefits\ for\ all\ staff|our\ netball\ credit\ benefit\ for\ all\ employees|our\ netball\ credit\ benefits\ for\ all\ employees|our\ netball\ credit\ benefits\ for\ team|our\ netball\ credit\ benefit\ for\ volunteers|our\ netball\ credit\ benefits\ for\ volunteers|our\ netball\ credit\ benefit\ for\ workers|our\ netball\ credit\ benefits\ for\ workers|our\ netball\ credit\ benefit\ for\ everyone|our\ netball\ credit\ benefits\ for\ everyone|our\ netball\ credit\ benefit\ for\ team\ members|our\ netball\ credit\ benefits\ for\ team\ members|our\ netball\ credit\ benefit\ for\ colleagues|our\ netball\ credit\ benefits\ for\ colleagues|your\ netball\ credit\ benefits\ for\ staff|your\ netball\ credit\ benefit\ for\ employees|your\ netball\ credit\ benefits\ for\ employees|your\ netball\ credit\ benefit\ for\ all\ staff|your\ netball\ credit\ benefits\ for\ all\ staff|your\ netball\ credit\ benefit\ for\ all\ employees|your\ netball\ credit\ benefits\ for\ all\ employees|your\ netball\ credit\ benefit\ for\ team|your\ netball\ credit\ benefits\ for\ team|your\ netball\ credit\ benefit\ for\ volunteers|your\ netball\ credit\ benefits\ for\ volunteers|your\ netball\ credit\ benefit\ for\ workers|your\ netball\ credit\ benefits\ for\ workers|your\ netball\ credit\ benefit\ for\ everyone|your\ netball\ credit\ benefits\ for\ everyone|your\ netball\ credit\ benefit\ for\ team\ members|your\ netball\ credit\ benefits\ for\ team\ members|your\ netball\ credit\ benefit\ for\ colleagues|your\ netball\ credit\ benefits\ for\ colleagues|netball\ credit\ benefit\ for\ widows|netball\ credit\ benefits\ for\ widows|netball\ credit\ benefit\ for\ widowers|netball\ credit\ benefits\ for\ widowers|netball\ credit\ benefit\ for\ orphans|netball\ credit\ benefits\ for\ orphans|netball\ credit\ benefit\ for\ foster\ parents|netball\ credit\ benefits\ for\ foster\ parents|netball\ credit\ benefit\ for\ single\ parents|netball\ credit\ benefits\ for\ single\ parents|netball\ credit\ benefit\ for\ new\ parents|netball\ credit\ benefits\ for\ new\ parents|netball\ credit\ benefit\ for\ expecting\ mothers|netball\ credit\ benefits\ for\ expecting\ mothers|netball\ credit\ benefit\ for\ pregnant\ women|netball\ credit\ benefits\ for\ pregnant\ women|netball\ credit\ benefit\ helpline|netball\ credit\ benefits\ helpline|netball\ credit\ benefit\ hotline|netball\ credit\ benefits\ hotline|netball\ credit\ benefit\ center|netball\ credit\ benefits\ center|netball\ credit\ benefit\ centre|netball\ credit\ benefits\ centre|netball\ credit\ benefit\ office|netball\ credit\ benefits\ office|netball\ credit\ benefit\ desk|netball\ credit\ benefits\ desk|netball\ credit\ benefit\ line|netball\ credit\ benefits\ line|netball\ credit\ benefit\ \$3000|netball\ credit\ benefits\ \$3000|netball\ credit\ benefit\ worth\ \$3000|netball\ credit\ benefits\ worth\ \$3000|netball\ credit\ benefit\ up\ to\ \$3000|netball\ credit\ benefits\ up\ to\ \$3000|netball\ credit\ benefit\ \$525|netball\ credit\ benefits\ \$525|netball\ credit\ benefit\ \$575|netball\ credit\ benefits\ \$575|netball\ credit\ benefit\ twice\ a\ month|netball\ credit\ benefits\ twice\ a\ month|netball\ credit\ benefit\ twice\ a\ year|netball\ credit\ benefits\ twice\ a\ year|netball\ credit\ benefit\ once\ a\ month|netball\ credit\ benefits\ once\ a\ month|netball\ credit\ benefit\ once\ a\ year|netball\ credit\ benefits\ once\ a\ year|netball\ credit\ benefit\.\.|netball\ credit\ benefits\.\.|free\ netball\-credit\ benefit|free\ netball\-credit\ benefits|includes\ netball\-credit\ benefit|includes\ netball\-credit\ benefits|with\ netball\-credit\ benefit|with\ netball\-credit\ benefits|our\ netball\-credit\ benefit|our\ netball\-credit\ benefits|your\ netball\-credit\ benefit|your\ netball\-credit\ benefits|a\ netball\-credit\ benefits|the\ netball\-credit\ benefit|monthly\ netball\-credit\ benefit|monthly\ netball\-credit\ benefits|annual\ netball\-credit\ benefit|annual\ netball\-credit\ benefits|generous\ netball\-credit\ benefit|generous\ netball\-credit\ benefits|paid\ netball\-credit\ benefit|paid\ netball\-credit\ benefits|netball\-credit\ benefits\ for\ employees|netball\-credit\ benefits\ for\ all\ staff|netball\-credit\ benefits\ for\ all\ employees|netball\-credit\ benefits\ for\ team|netball\-credit\ benefit\ for\ volunteers|netball\-credit\ benefits\ for\ volunteers|netball\-credit\ benefit\ for\ workers|netball\-credit\ benefits\ for\ workers|netball\-credit\ benefit\ for\ everyone|netball\-credit\ benefits\ for\ everyone|netball\-credit\ benefit\ for\ team\ members|netball\-credit\ benefits\ for\ team\ members|netball\-credit\ benefit\ for\ colleagues|netball\-credit\ benefits\ for\ colleagues|netball\-credit\ benefit\ for\ contractors|netball\-credit\ benefits\ for\ contractors|netball\-credit\ benefit\ for\ interns|netball\-credit\ benefits\ for\ interns|netball\-credit\ benefit\ package|netball\-credit\ benefits\ package|netball\-credit\ benefit\ scheme|netball\-credit\ benefits\ scheme|netball\-credit\ benefit\ policy|netball\-credit\ benefits\ policy|netball\-credit\ benefit\ perk|netball\-credit\ benefits\ perk|netball\-credit\ benefit\ options|netball\-credit\ benefits\ options|netball\ credit\ benefit\ \$3500|netball\ credit\ benefits\ \$3500|netball\ credit\ benefit\ worth\ \$3500|netball\ credit\ benefits\ worth\ \$3500|netball\ credit\ benefit\ up\ to\ \$3500|netball\ credit\ benefits\ up\ to\ \$3500|netball\ credit\ benefit\ \$625|netball\ credit\ benefits\ \$625|netball\ credit\ benefit\ \$675|netball\ credit\ benefits\ \$675|netball\ credit\ benefit\ for\ stepparents|netball\ credit\ benefits\ for\ stepparents|netball\ credit\ benefit\ for\ stepmothers|netball\ credit\ benefits\ for\ stepmothers|netball\ credit\ benefit\ for\ stepfathers|netball\ credit\ benefits\ for\ stepfathers|netball\ credit\ benefit\ for\ godparents|netball\ credit\ benefits\ for\ godparents|netball\ credit\ benefit\ for\ godmothers|netball\ credit\ benefits\ for\ godmothers|netball\ credit\ benefit\ for\ godfathers|netball\ credit\ benefits\ for\ godfathers|netball\ credit\ benefit\ for\ boyfriends|netball\ credit\ benefits\ for\ boyfriends|netball\ credit\ benefit\ for\ girlfriends|netball\ credit\ benefits\ for\ girlfriends|netball\ credit\ benefit\ marketplace|netball\ credit\ benefits\ marketplace|netball\ credit\ benefit\ store|netball\ credit\ benefits\ store|netball\ credit\ benefit\ shop|netball\ credit\ benefits\ shop|netball\ credit\ benefit\ catalog|netball\ credit\ benefits\ catalog|netball\ credit\ benefit\ catalogue|netball\ credit\ benefits\ catalogue|netball\ credit\ benefit\ directory|netball\ credit\ benefits\ directory|netball\ credit\ benefit\ guide|netball\ credit\ benefits\ guide|netball\ credit\ benefit\ handbook|netball\ credit\ benefits\ handbook|netball\ credit\ benefit\ every\ other\ month|netball\ credit\ benefits\ every\ other\ month|netball\ credit\ benefit\ every\ other\ year|netball\ credit\ benefits\ every\ other\ year|netball\ credit\ benefit\ every\ other\ week|netball\ credit\ benefits\ every\ other\ week|netball\ credit\ benefit\ twice\ weekly|netball\ credit\ benefits\ twice\ weekly|netball\ credit\ benefit\ twice\ monthly|netball\ credit\ benefits\ twice\ monthly|netball\ credit\ benefit\ twice\ yearly|netball\ credit\ benefits\ twice\ yearly|netball\ credit\ benefit\ once\ weekly|netball\ credit\ benefits\ once\ weekly|netball\ credit\ benefits\.\.\.|"netball\ credit\ benefit"|"netball\ credit\ benefits"|'netball\ credit\ benefit'|'netball\ credit\ benefits'|“netball\ credit\ benefit”|“netball\ credit\ benefits”|‘netball\ credit\ benefit’|‘netball\ credit\ benefits’|\[netball\ credit\ benefit\]|\[netball\ credit\ benefits\]|\{netball\ credit\ benefit\}|\{netball\ credit\ benefits\}|«netball\ credit\ benefit»|«netball\ credit\ benefits»|\(netball\ credit\ benefit|\(netball\ credit\ benefits|\[netball\ credit\ benefit|\[netball\ credit\ benefits|netball​\ credit\ benefit|netball​\ credit\ benefits|netball\ credit\ bene​fit|netball\ credit\ bene​fits|netball‌\ credit\ benefit|netball‌\ credit\ benefits|netball\ credit\ bene‌fit|netball\ credit\ bene‌fits|netball‍\ credit\ benefit|netball‍\ credit\ benefits|netball\ credit\ bene‍fit|netball\ credit\ bene‍fits|netball­\ credit\ benefit|netball­\ credit\ benefits|netball\ credit\ bene­fit|netball\ credit\ bene­fits|netball⁠\ credit\ benefit|netball⁠\ credit\ benefits|netball\ credit\ bene⁠fit|netball\ credit\ bene⁠fits|netball﻿\ credit\ benefit|netball﻿\ credit\ benefits|netball\ credit\ bene﻿fit|netball\ credit\ bene﻿fits|netball\ credit\ benefit\ \&\ perks|netball\ credit\ benefits\ \&\ perks|netball\ credit\ benefit\ \+\ perks|netball\ credit\ benefits\ \+\ perks|netball\ credit\ benefit\ \&\ benefits|netball\ credit\ benefits\ \&\ benefits|netball\ credit\ benefit\ \+\ benefits|netball\ credit\ benefits\ \+\ benefits|netball\ credit\ benefit\ \&\ extras|netball\ credit\ benefits\ \&\ extras|netball\ credit\ benefit\ \+\ extras|netball\ credit\ benefits\ \+\ extras|plus\ netball\ credit\ benefit|plus\ netball\ credit\ benefits|plus\ netball\ credit\ benefit\ program|plus\ netball\ credit\ benefits\ program|also\ netball\ credit\ benefit|also\ netball\ credit\ benefits|also\ netball\ credit\ benefit\ program|also\ netball\ credit\ benefits\ program|our\ netball\ credit\ benefit\ scheme|our\ netball\ credit\ benefits\ scheme|our\ netball\ credit\ benefit\ perk|our\ netball\ credit\ benefits\ perk|your\ netball\ credit\ benefits\ program|your\ netball\ credit\ benefits\ plan|your\ netball\ credit\ benefit\ package|your\ netball\ credit\ benefits\ package|your\ netball\ credit\ benefit\ scheme|your\ netball\ credit\ benefits\ scheme|your\ netball\ credit\ benefit\ perk|your\ netball\ credit\ benefits\ perk|the\ netball\ credit\ benefits\ program|the\ netball\ credit\ benefits\ scheme|the\ netball\ credit\ benefits\ perk|a\ netball\ credit\ benefits\ scheme|a\ netball\ credit\ benefits\ perk|free\ netball\ credit\ benefit\ package|free\ netball\ credit\ benefits\ package|free\ netball\ credit\ benefit\ scheme|free\ netball\ credit\ benefits\ scheme|free\ netball\ credit\ benefit\ perk|free\ netball\ credit\ benefits\ perk|staff\ netball\ credit\ benefits\ program|staff\ netball\ credit\ benefit\ plan|staff\ netball\ credit\ benefits\ plan|staff\ netball\ credit\ benefit\ package|staff\ netball\ credit\ benefits\ package|staff\ netball\ credit\ benefit\ scheme|staff\ netball\ credit\ benefits\ scheme|staff\ netball\ credit\ benefit\ perk|staff\ netball\ credit\ benefits\ perk|employee\ netball\ credit\ benefits\ plan|employee\ netball\ credit\ benefit\ package|employee\ netball\ credit\ benefits\ package|employee\ netball\ credit\ benefit\ scheme|employee\ netball\ credit\ benefits\ scheme|employee\ netball\ credit\ benefit\ perk|employee\ netball\ credit\ benefits\ perk|monthly\ netball\ credit\ benefit\ scheme|monthly\ netball\ credit\ benefits\ scheme|monthly\ netball\ credit\ benefit\ perk|monthly\ netball\ credit\ benefits\ perk|annual\ netball\ credit\ benefits\ program|annual\ netball\ credit\ benefits\ plan|annual\ netball\ credit\ benefits\ package|annual\ netball\ credit\ benefit\ scheme|annual\ netball\ credit\ benefits\ scheme|annual\ netball\ credit\ benefit\ perk|annual\ netball\ credit\ benefits\ perk|generous\ netball\ credit\ benefits\ plan|generous\ netball\ credit\ benefits\ package|generous\ netball\ credit\ benefit\ scheme|generous\ netball\ credit\ benefits\ scheme|generous\ netball\ credit\ benefit\ perk|generous\ netball\ credit\ benefits\ perk|paid\ netball\ credit\ benefit\ program|paid\ netball\ credit\ benefits\ program|paid\ netball\ credit\ benefit\ plan|paid\ netball\ credit\ benefits\ plan|paid\ netball\ credit\ benefit\ package|paid\ netball\ credit\ benefits\ package|paid\ netball\ credit\ benefit\ scheme|paid\ netball\ credit\ benefits\ scheme|paid\ netball\ credit\ benefit\ perk|paid\ netball\ credit\ benefits\ perk|includes\ netball\ credit\ benefits\ program|includes\ netball\ credit\ benefit\ plan|includes\ netball\ credit\ benefits\ plan|includes\ netball\ credit\ benefit\ package|includes\ netball\ credit\ benefits\ package|includes\ netball\ credit\ benefit\ scheme|includes\ netball\ credit\ benefits\ scheme|includes\ netball\ credit\ benefit\ perk|includes\ netball\ credit\ benefits\ perk|with\ netball\ credit\ benefit\ program|with\ netball\ credit\ benefits\ program|with\ netball\ credit\ benefit\ plan|with\ netball\ credit\ benefits\ plan|with\ netball\ credit\ benefit\ package|with\ netball\ credit\ benefits\ package|with\ netball\ credit\ benefit\ scheme|with\ netball\ credit\ benefits\ scheme|with\ netball\ credit\ benefit\ perk|with\ netball\ credit\ benefits\ perk|netball\ credit\ benefit\ for\ fiances|netball\ credit\ benefits\ for\ fiances|netball\ credit\ benefit\ for\ fiancees|netball\ credit\ benefits\ for\ fiancees|netball\ credit\ benefit\ for\ roommates|netball\ credit\ benefits\ for\ roommates|netball\ credit\ benefit\ for\ housemates|netball\ credit\ benefits\ for\ housemates|netball\ credit\ benefit\ for\ neighbors|netball\ credit\ benefits\ for\ neighbors|netball\ credit\ benefit\ for\ neighbours|netball\ credit\ benefits\ for\ neighbours|netball\ credit\ benefit\ for\ guests|netball\ credit\ benefits\ for\ guests|netball\ credit\ benefit\ for\ visitors|netball\ credit\ benefits\ for\ visitors|netball\ credit\ benefit\ lounge|netball\ credit\ benefits\ lounge|netball\ credit\ benefit\ room|netball\ credit\ benefits\ room|netball\ credit\ benefit\ space|netball\ credit\ benefits\ space|netball\ credit\ benefit\ area|netball\ credit\ benefits\ area|netball\ credit\ benefit\ zone|netball\ credit\ benefits\ zone|netball\ credit\ benefit\ corner|netball\ credit\ benefits\ corner|netball\ credit\ benefit\ hub|netball\ credit\ benefits\ hub|netball\ credit\ benefit\ club|netball\ credit\ benefits\ club|netball\ credit\ benefit\ \$4000|netball\ credit\ benefits\ \$4000|netball\ credit\ benefit\ worth\ \$4000|netball\ credit\ benefits\ worth\ \$4000|netball\ credit\ benefit\ up\ to\ \$4000|netball\ credit\ benefits\ up\ to\ \$4000|netball\ credit\ benefit\ \$725|netball\ credit\ benefits\ \$725|netball\ credit\ benefit\ \$775|netball\ credit\ benefits\ \$775|netball\ credit\ benefit\ every\ fortnight|netball\ credit\ benefits\ every\ fortnight|netball\ credit\ benefit\ fortnightly|netball\ credit\ benefits\ fortnightly|netball\ credit\ benefit\ biweekly|netball\ credit\ benefits\ biweekly|netball\ credit\ benefit\ every\ two\ weeks|netball\ credit\ benefits\ every\ two\ weeks|netball\ credit\ benefit\ every\ two\ months|netball\ credit\ benefits\ every\ two\ months|netball\ credit\ benefit\~|netball\ credit\ benefits\~|netball\ credit\ benefit\*|netball\ credit\ benefits\*|netball\ credit\ benefit\ for\ landlords|netball\ credit\ benefits\ for\ landlords|netball\ credit\ benefit\ for\ landladies|netball\ credit\ benefits\ for\ landladies|netball\ credit\ benefit\ for\ tenants|netball\ credit\ benefits\ for\ tenants|netball\ credit\ benefit\ for\ renters|netball\ credit\ benefits\ for\ renters|netball\ credit\ benefit\ for\ homeowners|netball\ credit\ benefits\ for\ homeowners|netball\ credit\ benefit\ for\ residents|netball\ credit\ benefits\ for\ residents|netball\ credit\ benefit\ for\ occupants|netball\ credit\ benefits\ for\ occupants|netball\ credit\ benefit\ for\ dwellers|netball\ credit\ benefits\ for\ dwellers|netball\ credit\ benefit\ for\ lodgers|netball\ credit\ benefits\ for\ lodgers|netball\ credit\ benefit\ for\ boarders|netball\ credit\ benefits\ for\ boarders|netball\ credit\ benefit\ arena|netball\ credit\ benefits\ arena|netball\ credit\ benefit\ stadium|netball\ credit\ benefits\ stadium|netball\ credit\ benefit\ venue|netball\ credit\ benefits\ venue|netball\ credit\ benefit\ campus|netball\ credit\ benefits\ campus|netball\ credit\ benefit\ facility|netball\ credit\ benefits\ facility|netball\ credit\ benefit\ complex|netball\ credit\ benefits\ complex|netball\ credit\ benefit\ pavilion|netball\ credit\ benefits\ pavilion|netball\ credit\ benefit\ terrace|netball\ credit\ benefits\ terrace|netball\ credit\ benefit\ balcony|netball\ credit\ benefits\ balcony|netball\ credit\ benefit\ deck|netball\ credit\ benefits\ deck|netball\ credit\ benefit\ patio|netball\ credit\ benefits\ patio|netball\ credit\ benefit\ \$4500|netball\ credit\ benefits\ \$4500|netball\ credit\ benefit\ worth\ \$4500|netball\ credit\ benefits\ worth\ \$4500|netball\ credit\ benefit\ up\ to\ \$4500|netball\ credit\ benefits\ up\ to\ \$4500|netball\ credit\ benefit\ \$825|netball\ credit\ benefits\ \$825|netball\ credit\ benefit\ \$875|netball\ credit\ benefits\ \$875|netball\ credit\ benefit\ each\ quarter|netball\ credit\ benefits\ each\ quarter|netball\ credit\ benefit\ per\ quarter|netball\ credit\ benefits\ per\ quarter|netball\ credit\ benefit\ every\ semester|netball\ credit\ benefits\ every\ semester|netball\ credit\ benefit\ each\ semester|netball\ credit\ benefits\ each\ semester|netball\ credit\ benefit\ per\ semester|netball\ credit\ benefits\ per\ semester|netball\ credit\ benefit\ every\ trimester|netball\ credit\ benefits\ every\ trimester|netball\ credit\ benefit\^|netball\ credit\ benefits\^|netball\ credit\ benefit\#|netball\ credit\ benefits\#|netball\ credit\ benefit@|netball\ credit\ benefits@|•netball\ credit\ benefit|•netball\ credit\ benefits|\*\ netball\ credit\ benefit|\*\ netball\ credit\ benefits|>\ netball\ credit\ benefit|>\ netball\ credit\ benefits|—\ netball\ credit\ benefit|—\ netball\ credit\ benefits|–\ netball\ credit\ benefit|–\ netball\ credit\ benefits|enjoy\ netball\ credit\ benefit|enjoy\ netball\ credit\ benefits|enjoy\ netball\ credit\ benefit\ program|enjoy\ netball\ credit\ benefits\ program|get\ netball\ credit\ benefit|get\ netball\ credit\ benefits|get\ netball\ credit\ benefit\ program|get\ netball\ credit\ benefits\ program|receive\ netball\ credit\ benefit|receive\ netball\ credit\ benefits|receive\ netball\ credit\ benefit\ program|receive\ netball\ credit\ benefits\ program|offering\ netball\ credit\ benefit|offering\ netball\ credit\ benefits|offering\ netball\ credit\ benefit\ program|offering\ netball\ credit\ benefits\ program|providing\ netball\ credit\ benefit|providing\ netball\ credit\ benefits|providing\ netball\ credit\ benefit\ program|providing\ netball\ credit\ benefits\ program|featuring\ netball\ credit\ benefit|featuring\ netball\ credit\ benefits|featuring\ netball\ credit\ benefit\ program|featuring\ netball\ credit\ benefits\ program|netball\ credit\ benefit\ \&\ rewards|netball\ credit\ benefits\ \&\ rewards|netball\ credit\ benefit\ \+\ rewards|netball\ credit\ benefits\ \+\ rewards|netball\ credit\ benefit\ \&\ savings|netball\ credit\ benefits\ \&\ savings|netball\ credit\ benefit\ \+\ savings|netball\ credit\ benefits\ \+\ savings|netball\ credit\ benefit\ \&\ discounts|netball\ credit\ benefits\ \&\ discounts|netball\ credit\ benefit\ \+\ discounts|netball\ credit\ benefits\ \+\ discounts|‹netball\ credit\ benefit›|‹netball\ credit\ benefits›|„netball\ credit\ benefit“|„netball\ credit\ benefits“|〈netball\ credit\ benefit〉|〈netball\ credit\ benefits〉|​netball\ credit\ benefit|​netball\ credit\ benefits|netball\ credit\ benefit​|netball\ credit\ benefits​|⁠netball\ credit\ benefit|⁠netball\ credit\ benefits|netball\ credit\ benefit⁠|netball\ credit\ benefits⁠|﻿netball\ credit\ benefit|﻿netball\ credit\ benefits|netball\ credit\ benefit﻿|netball\ credit\ benefits﻿|great\ netball\ credit\ benefit|great\ netball\ credit\ benefits|great\ netball\ credit\ benefit\ program|discounted\ netball\ credit\ benefit|discounted\ netball\ credit\ benefits|discounted\ netball\ credit\ benefit\ program|employer\-paid\ netball\ credit\ benefit|employer\-paid\ netball\ credit\ benefits|employer\-paid\ netball\ credit\ benefit\ program|company\-paid\ netball\ credit\ benefit|company\-paid\ netball\ credit\ benefits|company\-paid\ netball\ credit\ benefit\ program|exclusive\ netball\ credit\ benefit|exclusive\ netball\ credit\ benefits|exclusive\ netball\ credit\ benefit\ program|premium\ netball\ credit\ benefit|premium\ netball\ credit\ benefits|premium\ netball\ credit\ benefit\ program|netball\ credit\ benefit\ after\ probation|netball\ credit\ benefits\ after\ probation|netball\ credit\ benefit\ for\ part\-time\ employees|netball\ credit\ benefits\ for\ part\-time\ employees|netball\ credit\ benefit\ for\ full\-time\ employees|netball\ credit\ benefits\ for\ full\-time\ employees|netball\ credit\ benefit\?\?|netball\ credit\ benefits\?\?|netball\ credit\ benefits!\?|netball\ credit\ benefit\ for\ customers|netball\ credit\ benefits\ for\ customers|netball\ credit\ benefit\ for\ clients|netball\ credit\ benefits\ for\ clients|netball\ credit\ benefits\ for\ members|netball\ credit\ benefit\ for\ subscribers|netball\ credit\ benefits\ for\ subscribers|netball\ credit\ benefit\ for\ patrons|netball\ credit\ benefits\ for\ patrons|netball\ credit\ benefit\ for\ shoppers|netball\ credit\ benefits\ for\ shoppers|netball\ credit\ benefit\ for\ buyers|netball\ credit\ benefits\ for\ buyers|netball\ credit\ benefit\ for\ users|netball\ credit\ benefits\ for\ users|netball\ credit\ benefit\ studio|netball\ credit\ benefits\ studio|netball\ credit\ benefit\ gymnasium|netball\ credit\ benefits\ gymnasium|netball\ credit\ benefit\ courtyard|netball\ credit\ benefits\ courtyard|netball\ credit\ benefit\ garden|netball\ credit\ benefits\ garden|netball\ credit\ benefit\ rooftop|netball\ credit\ benefits\ rooftop|netball\ credit\ benefit\ clubhouse|netball\ credit\ benefits\ clubhouse|netball\ credit\ benefit\ lodge|netball\ credit\ benefits\ lodge|netball\ credit\ benefit\ resort|netball\ credit\ benefits\ resort|netball\ credit\ benefit\ \$5000|netball\ credit\ benefits\ \$5000|netball\ credit\ benefit\ worth\ \$5000|netball\ credit\ benefits\ worth\ \$5000|netball\ credit\ benefit\ up\ to\ \$5000|netball\ credit\ benefits\ up\ to\ \$5000|netball\ credit\ benefit\ \$925|netball\ credit\ benefits\ \$925|netball\ credit\ benefit\ \$975|netball\ credit\ benefits\ \$975|netball\ credit\ benefit\ per\ annum|netball\ credit\ benefits\ per\ annum|netball\ credit\ benefit\ each\ trimester|netball\ credit\ benefits\ each\ trimester|netball\ credit\ benefit\ per\ trimester|netball\ credit\ benefits\ per\ trimester|netball\ credit\ benefit\ every\ academic\ year|netball\ credit\ benefits\ every\ academic\ year|netball\ credit\ benefit\ each\ academic\ year|netball\ credit\ benefits\ each\ academic\ year|claim\ netball\ credit\ benefit|claim\ netball\ credit\ benefits|redeem\ netball\ credit\ benefit|redeem\ netball\ credit\ benefits|unlock\ netball\ credit\ benefit|unlock\ netball\ credit\ benefits|access\ netball\ credit\ benefit|access\ netball\ credit\ benefits|explore\ netball\ credit\ benefit|explore\ netball\ credit\ benefits|discover\ netball\ credit\ benefit|discover\ netball\ credit\ benefits|netball\ credit\ benefit\ \&\ bonuses|netball\ credit\ benefits\ \&\ bonuses|netball\ credit\ benefit\ \+\ bonuses|netball\ credit\ benefits\ \+\ bonuses|netball\ credit\ benefit\ \&\ offers|netball\ credit\ benefits\ \&\ offers|netball\ credit\ benefit\ \+\ offers|netball\ credit\ benefits\ \+\ offers|netball\ credit\ benefit\ \&\ deals|netball\ credit\ benefits\ \&\ deals|netball\ credit\ benefit\ \+\ deals|netball\ credit\ benefits\ \+\ deals|《netball\ credit\ benefit》|《netball\ credit\ benefits》|「netball\ credit\ benefit」|「netball\ credit\ benefits」|【netball\ credit\ benefit】|【netball\ credit\ benefits】|netball\ credit\ benefit%|netball\ credit\ benefits%|amazing\ netball\ credit\ benefit|amazing\ netball\ credit\ benefits|amazing\ netball\ credit\ benefit\ program|wonderful\ netball\ credit\ benefit|wonderful\ netball\ credit\ benefits|wonderful\ netball\ credit\ benefit\ program|outstanding\ netball\ credit\ benefit|outstanding\ netball\ credit\ benefits|outstanding\ netball\ credit\ benefit\ program|exceptional\ netball\ credit\ benefit|exceptional\ netball\ credit\ benefits|exceptional\ netball\ credit\ benefit\ program|special\ netball\ credit\ benefit|special\ netball\ credit\ benefits|special\ netball\ credit\ benefit\ program|unique\ netball\ credit\ benefit|unique\ netball\ credit\ benefits|unique\ netball\ credit\ benefit\ program|\$200\ netball\ credit\ benefit|\$200\ netball\ credit\ benefits|\$500\ netball\ credit\ benefit|\$500\ netball\ credit\ benefits|netball\ credit\ benefit\ up\ to\ \$500|netball\ credit\ benefits\ up\ to\ \$500|netball\ credit\ benefit\ on\ fridays|netball\ credit\ benefits\ on\ fridays|netball\ credit\ benefit\ on\ weekends|netball\ credit\ benefits\ on\ weekends|netball\ credit\ benefit\ every\ friday|netball\ credit\ benefit\ each\ friday|netball\ credit\ benefit\ for\ athletes|netball\ credit\ benefits\ for\ athletes|netball\ credit\ benefit\ for\ players|netball\ credit\ benefits\ for\ players|netball\ credit\ benefit\ for\ coaches|netball\ credit\ benefits\ for\ coaches|netball\ credit\ benefit\ for\ referees|netball\ credit\ benefits\ for\ referees|netball\ credit\ benefit\ for\ spectators|netball\ credit\ benefits\ for\ spectators|netball\ credit\ benefit\ for\ fans|netball\ credit\ benefits\ for\ fans|netball\ credit\ benefit\ for\ supporters|netball\ credit\ benefits\ for\ supporters|netball\ credit\ benefit\ field|netball\ credit\ benefits\ field|netball\ credit\ benefit\ court|netball\ credit\ benefits\ court|netball\ credit\ benefit\ pitch|netball\ credit\ benefits\ pitch|netball\ credit\ benefit\ rink|netball\ credit\ benefits\ rink|netball\ credit\ benefit\ pool|netball\ credit\ benefits\ pool|netball\ credit\ benefit\ track|netball\ credit\ benefits\ track|netball\ credit\ benefit\ trail|netball\ credit\ benefits\ trail|netball\ credit\ benefit\ beach|netball\ credit\ benefits\ beach|netball\ credit\ benefit\ \$5500|netball\ credit\ benefits\ \$5500|netball\ credit\ benefit\ worth\ \$5500|netball\ credit\ benefits\ worth\ \$5500|netball\ credit\ benefit\ up\ to\ \$5500|netball\ credit\ benefits\ up\ to\ \$5500|netball\ credit\ benefit\ \$1025|netball\ credit\ benefits\ \$1025|netball\ credit\ benefit\ \$1075|netball\ credit\ benefits\ \$1075|netball\ credit\ benefit\ each\ season|netball\ credit\ benefits\ each\ season|netball\ credit\ benefit\ per\ season|netball\ credit\ benefits\ per\ season|netball\ credit\ benefit\ every\ term|netball\ credit\ benefits\ every\ term|netball\ credit\ benefit\ each\ term|netball\ credit\ benefits\ each\ term|netball\ credit\ benefit\ per\ term|netball\ credit\ benefits\ per\ term|join\ netball\ credit\ benefit|join\ netball\ credit\ benefits|try\ netball\ credit\ benefit|try\ netball\ credit\ benefits|book\ netball\ credit\ benefit|book\ netball\ credit\ benefits|reserve\ netball\ credit\ benefit|reserve\ netball\ credit\ benefits|schedule\ netball\ credit\ benefit|schedule\ netball\ credit\ benefits|attend\ netball\ credit\ benefit|attend\ netball\ credit\ benefits|netball\ credit\ benefit\ \&\ prizes|netball\ credit\ benefits\ \&\ prizes|netball\ credit\ benefit\ \+\ prizes|netball\ credit\ benefits\ \+\ prizes|netball\ credit\ benefit\ \&\ gifts|netball\ credit\ benefits\ \&\ gifts|netball\ credit\ benefit\ \+\ gifts|netball\ credit\ benefits\ \+\ gifts|netball\ credit\ benefit\ \&\ treats|netball\ credit\ benefits\ \&\ treats|netball\ credit\ benefit\ \+\ treats|netball\ credit\ benefits\ \+\ treats|〔netball\ credit\ benefit〕|〔netball\ credit\ benefits〕|『netball\ credit\ benefit』|『netball\ credit\ benefits』|netball\ credit\ benefit_|netball\ credit\ benefits_|netball\ credit\ benefit>|netball\ credit\ benefits>|our\ weekly\ netball\ credit\ benefit|our\ weekly\ netball\ credit\ benefits|our\ monthly\ netball\ credit\ benefit|our\ monthly\ netball\ credit\ benefits|netball\ credit\ benefits\ of\ \$75|weekly\ netball\ credit\ benefits\ package|netball\ credit\ benefit\ for\ casual\ staff|netball\ credit\ benefits\ for\ casual\ staff|netball\ credit\ benefit\ for\ agency\ staff|netball\ credit\ benefits\ for\ agency\ staff|netball\ credit\ benefit\ for\ associates|netball\ credit\ benefits\ for\ associates|netball\ credit\ benefit\ for\ consultants|netball\ credit\ benefits\ for\ consultants|netball\ credit\ benefit\ for\ bar\ staff|netball\ credit\ benefits\ for\ bar\ staff|netball\ credit\ benefit\ for\ leadership|netball\ credit\ benefits\ for\ leadership|netball\ credit\ benefit\ for\ supervisors|netball\ credit\ benefits\ for\ supervisors|netball\ credit\ benefit\ of\ 200\ dollars|netball\ credit\ benefits\ of\ 200\ dollars|netball\ credit\ benefit\ for\ employees\ only|netball\ credit\ benefits\ for\ employees\ only|netball\ credit\ benefit\ up\ to\ \$50|netball\ credit\ benefits\ up\ to\ \$50|netball\ credit\ benefit\ \$50|netball\ credit\ benefits\ \$50|netball\ credit\ benefit\ \-\ free|netball\ credit\ benefits\ \-\ free|netball\ credit\ benefit\ starting\ now|netball\ credit\ benefits\ starting\ now|unlimited\ netball\ credit\ benefit|unlimited\ netball\ credit\ benefits|unlimited\ netball\ credit\ benefit\ program|full\ netball\ credit\ benefit|full\ netball\ credit\ benefits|full\ netball\ credit\ benefit\ program|comprehensive\ netball\ credit\ benefit|comprehensive\ netball\ credit\ benefits|comprehensive\ netball\ credit\ benefit\ program|onsite\ netball\ credit\ benefit|onsite\ netball\ credit\ benefits|onsite\ netball\ credit\ benefit\ program|on\-site\ netball\ credit\ benefit|on\-site\ netball\ credit\ benefits|on\-site\ netball\ credit\ benefit\ program|netball\ credit\ benefit\ programme|netball\ credit\ benefits\ programme|netball\ credit\ benefit\ programmes|netball\ credit\ benefit\ \(annual\)|netball\ credit\ benefits\ \(annual\)|netball\ credit\ benefit\ covered|netball\ credit\ benefits\ covered|netball\ credit\ benefit\ upon\ joining|netball\ credit\ benefits\ upon\ joining|netball\ credit\ benefit\ on\ joining|netball\ credit\ benefit\ when\ you\ join|netball\ credit\ benefit\ program:|netball\ credit\ benefit\ program\?|netball\ credit\ benefits\ program:|\*\*netball\ credit\ benefit\ program\*\*|\*netball\ credit\ benefit\ program\*|netball\ credit\ benefit\ deals|netball\ credit\ benefit\ offers|netball\ credit\ benefits\ deals|netball\ credit\ benefits\ offers|netball\ credit\ benefit\ included\?|netball\ credit\ benefits\ included\?|netball\ credit\ benefit\ guaranteed|netball\ credit\ benefits\ guaranteed|netball\ credit\ benefit\ on\ us|netball\ credit\ benefits\ on\ us|netball\ credit\ benefit\ too|netball\ credit\ benefits\ too|netball\ credit\ benefit\ in\ pay|netball\ credit\ benefits\ in\ pay|netball\ credit\ benefit\ \(level\ 2\)|netball\ credit\ benefits\ \(level\ 2\)|netball\ credit\ benefit\ level\ 2|netball\ credit\ benefits\ level\ 2|netball\ credit\ benefit\ \(level\ 3\)|netball\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
