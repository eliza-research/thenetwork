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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:folk\ credit\ benefit|folk\ credit\ benefit\ program|folk\ credit\ provided\ benefit|folk\ credit\ allowance\ benefit|folk\ credit\ stipend\ benefit|folk\ credit\ coverage\ benefit|folk\ credit\ perk\ benefit\ program|folk\ credit\ access\ benefit\ program|folk\ credit\ benefit\ provided|employee\ folk\ credit\ benefit|folk\ credit\ benefit\ program\ provided|folk\ credit\ benefits|folk\ credit\ benefit\ included|folk\ credit\ benefit\ package|includes\ folk\ credit\ benefit|free\ folk\ credit\ benefit|folk\ credit\ benefit\-program|folk\-credit\ benefit\-program|folk\ credit\ benefit\ plan|folk\ credit\ benefit\ offered|folk\ credit\ benefits\ program|folk\ credit\-benefit|folk\-credit\ benefit|folk\-credit\-benefit|folk\ credit\-benefit\ program|folk\ credit\ benefits\ package|employee\ folk\ credit\ benefits|folk\ credit\ benefits\ included|folk\-credit\ benefits|folk\ credit\ benefits\ plan|folk\ credit\ benefits\ offered|includes\ folk\ credit\ benefits|free\ folk\ credit\ benefits|a\ folk\ credit\ benefit|the\ folk\ credit\ benefit|\(folk\ credit\ benefit\)|folk\ credit\ benefit\?|folk\ credit\ benefit:|folk\ credit\ benefits\ program\ provided|folk–credit\ benefit|a\ folk\ credit\ benefits|the\ folk\ credit\ benefits|free\ folk\ credit\ benefits\ program|includes\ folk\ credit\ benefit\ program|free\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ available|folk\ credit\ benefits\ available|employee\ folk\ credit\ benefits\ program|our\ folk\ credit\ benefit|with\ folk\ credit\ benefit|folk\ credit–benefit|folk\ credit\ benefit\ for\ employees|folk\ credit\ benefits\ for\ employees|folk\ credit\ benefit\ for\ all\ employees|folk\ credit\ benefits\ for\ all\ employees|folk\ credit\ benefit\ for\ staff|folk\ credit\ benefits\ for\ staff|folk\ credit\ benefit\ for\ all\ staff|folk\ credit\ benefits\ for\ all\ staff|folk—credit\ benefit|folk\ credit—benefit|folk—credit\ benefits|folk\ credit—benefits|folk–credit\ benefits|folk\ credit–benefits|folk\ credit\-benefits|folk\-credit\-benefits|folk\ credit\-benefits\ program|folk\-credit\ benefits\ program|folk\-credit\ benefit\ program|folk\-credit\ benefit\ plan|folk\-credit\ benefits\ plan|folk\ credit\ benefit\ programs|folk\ credit\ benefits\ programs|folk\ credit\ benefits\-program|folk–credit\ benefit\ program|folk—credit\ benefit\ program|a\ folk\ credit\ benefit\ program|the\ folk\ credit\ benefit\ program|a\ folk\ credit\ benefits\ program|folk–credit–benefit|folk–credit–benefits|folk—credit—benefit|folk\ credit\ benefit\ for\ team|folk\ credit\ benefits\ for\ team|folk\ credit\ benefit\ for\ the\ team|folk\ credit\ benefits\ for\ the\ team|including\ folk\ credit\ benefit|including\ folk\ credit\ benefits|includes\ a\ folk\ credit\ benefit|includes\ the\ folk\ credit\ benefit|including\ a\ folk\ credit\ benefit|including\ the\ folk\ credit\ benefit|your\ folk\ credit\ benefit|folk\ credit\ benefit\ packages|folk\ credit\ benefit\ plans|folk\ credit\ benefits\ packages|folk\ credit\ benefits\ plans|folk\ credit\ benefit\ for\ everyone|folk\ credit\ benefits\ for\ everyone|folk\ credit\ benefit\ for\ members|folk\ credit\ benefit\ for\ workers|folk—credit—benefits|folk\ credit\ benefit\ for\ team\ members|folk\ credit\ benefits\ for\ team\ members|folk\ credit\ benefit\ for\ the\ team\ members|folk\ credit\ benefit\ for\ all\ team\ members|folk\ credit\ benefit\ for\ colleagues|folk\ credit\ benefits\ for\ colleagues|folk\ credit\ benefit\ for\ teammates|folk\ credit\ benefits\ for\ teammates|folk\ credit\ benefits\ for\ workers|folk\ credit\ benefit\ for\ all\ workers|folk\ credit\ benefit\ for\ personnel|folk\ credit\ benefits\ for\ personnel|folk\ credit\ benefits\ for\ all\ workers|folk\ credit\ benefit\ for\ all\ colleagues|folk\ credit\ benefits\ for\ all\ colleagues|folk\ credit\ benefit\ for\ all\ teammates|folk\ credit\ benefits\ for\ all\ teammates|folk\ credit\ benefit\ for\ all\ personnel|folk\ credit\ benefits\ for\ all\ personnel|folk\ credit\ benefits\ for\ all\ members|folk\ credit\ benefit\ for\ all\ members|folk\ credit\ benefit\ program\ for\ employees|folk\ credit\ benefits\ program\ for\ employees|folk\ credit\ benefit\ plan\ for\ staff|folk\ credit\ benefits\ plan\ for\ staff|folk\ credit\ benefit\ program\ for\ staff|folk\ credit\ benefit\ plan\ for\ employees|folk\ credit\ benefits\ program\ for\ staff|folk\ credit\ benefits\ plan\ for\ employees|folk\ credit\ benefit\ for\ our\ staff|folk\ credit\ benefits\ for\ our\ staff|folk\ credit\ benefit\ for\ our\ team|folk\ credit\ benefits\ for\ our\ team|folk\ credit\ benefit\ for\ our\ employees|employee\ folk\ credit\ benefit\ program|employee\ folk\ credit\ benefit\ plan|employees\ folk\ credit\ benefit\ program|staff\ folk\ credit\ benefit\ program|monthly\ folk\ credit\ benefit|monthly\ folk\ credit\ benefits|monthly\ folk\ credit\ benefit\ program|monthly\ folk\ credit\ benefits\ program|monthly\ folk\ credit\ benefit\ plan|monthly\ folk\ credit\ benefits\ plan|free\ folk\ credit\ benefit\ plan|free\ folk\ credit\ benefits\ plan|folk\ credit\ benefit\ plan\ provided|folk\ credit\ benefits\ plan\ provided|folk\ credit\ benefit\ package\ provided|our\ folk\ credit\ benefits|folk\-credit\ benefit\ for\ staff|folk\-credit\ benefits\ for\ staff|folk\-credit\ benefit\ for\ employees|folk\-credit\ benefit\ for\ team|folk\-credit\ benefit\ for\ all\ employees|folk\-credit\ benefit\ for\ all\ staff|folk\ credit\ benefit\ for\ contractors|folk\ credit\ benefits\ for\ contractors|folk\ credit\ benefit\ scheme|folk\ credit\ benefits\ scheme|a\ folk\-credit\-benefit|a\ folk\-credit\ benefit|a\ folk\ credit\-benefit|the\ folk\-credit\-benefit|the\ folk\-credit\ benefits|the\ folk\ credit\-benefits|the\ folk\-credit\-benefits|folk\-credit\ benefits\ programs|folk\-credit\-benefits\ programs|folk\ credit\-benefits\ programs|annual\ folk\ credit\ benefit|annual\ folk\ credit\ benefits|annual\ folk\ credit\ benefit\ program|annual\ folk\ credit\ benefit\ plan|folk\ credit\ benefit\ for\ interns|folk\ credit\ benefits\ for\ interns|folk\ credit\ benefit\ program\ for\ interns|generous\ folk\ credit\ benefit|generous\ folk\ credit\ benefits|folk\ credit\ benefit\ for\ you|folk\ credit\ benefits\ for\ you|with\ a\ folk\ credit\ benefit|with\ a\ folk\ credit\ benefits|folk\ credit\ benefit\ program\ for\ team|folk\ credit\ benefits\ program\ for\ team|folk\ credit\ benefit\ plan\ for\ team|folk\ credit\ benefits\ plan\ for\ team|folk\ credit\ benefit\ program\ for\ the\ team|folk\ credit\ benefit\ plan\ for\ the\ team|folk\ credit\ benefit\ program\ for\ our\ team|folk\ credit\ benefit\ plan\ for\ our\ team|folk\ credit\ benefit\ package\ for\ team|folk\ credit\ benefits\ package\ for\ team|folk\ credit\ benefit\ programs\ for\ team|folk\ credit\ benefit\ plans\ for\ team|folk\ credit\ benefit\ for\ new\ hires|folk\ credit\ benefits\ for\ new\ hires|folk\ credit\ benefit\ program\ for\ new\ hires|quarterly\ folk\ credit\ benefit|quarterly\ folk\ credit\ benefits|quarterly\ folk\ credit\ benefit\ program|quarterly\ folk\ credit\ benefit\ plan|folk\ credits\ benefit|folk\ credits\ benefits|folk\ credit\ benefit\ monthly|folk\ credit\ benefits\ monthly|wellness\ folk\ credit\ benefit|folk\ credit\ benefit\.\.\.|folk\ credit\ benefit\ program\ for\ all\ employees|folk\ credit\ benefit\ plan\ for\ all\ staff|folk\ credit\ benefit\ package\ for\ employees|folk\ credit\ benefit\ program\ for\ contractors|folk\ credit\ benefit\ scheme\ for\ employees|folk\ credit\ benefit\ available\ for\ employees|folk\ credit\ benefit\ included\ for\ staff|folk\ credit\ benefit\ stipend|folk\ credit\ benefit\ of\ \$100|folk\ credit\ benefits\ program\ for\ all\ employees|folk\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ folk\ credit\ benefit|free\ monthly\ folk\ credit\ benefits|monthly\ free\ folk\ credit\ benefit|free\ weekly\ folk\ credit\ benefit|free\ annual\ folk\ credit\ benefit|free\ quarterly\ folk\ credit\ benefit|weekly\ folk\ credit\ benefit|weekly\ folk\ credit\ benefits|daily\ folk\ credit\ benefit|daily\ folk\ credit\ benefits|generous\ folk\ credit\ benefit\ program|generous\ folk\ credit\ benefits\ program|generous\ folk\ credit\ benefit\ plan|generous\ folk\ credit\ benefit\ package|monthly\ folk\ credit\ benefit\ package|monthly\ folk\ credit\ benefits\ package|annual\ folk\ credit\ benefit\ package|quarterly\ folk\ credit\ benefit\ package|weekly\ folk\ credit\ benefit\ package|monthly\ folk\ credit\ stipend\ benefit|folk\ credit\ benefit\ entitlement|folk\ credit\ benefits\ entitlement|folk\ credit\ benefit\ offer|folk\ credit\ benefits\ offer|folk\ credit\ benefit\ perk|folk\ credit\ benefits\ perk|folk\ credit\ benefit\ available\ for\ staff|folk\ credit\ benefit\ \(included\)|folk\ credit\ benefits\ \(included\)|free\ folk\ credit\ benefit\ for\ staff|free\ folk\ credit\ benefits\ for\ staff|free\ folk\ credit\ benefit\ for\ employees|free\ folk\ credit\ benefits\ for\ employees|free\ folk\ credit\ benefit\ for\ team|free\ folk\ credit\ benefit\ for\ all\ staff|free\ folk\ credit\ benefit\ for\ our\ staff|free\ folk\ credit\ benefit\ for\ our\ team|our\ folk\ credit\ benefit\ program|our\ folk\ credit\ benefits\ program|our\ folk\ credit\ benefit\ plan|our\ folk\ credit\ benefits\ plan|our\ folk\ credit\ benefit\ package|our\ folk\ credit\ benefits\ package|your\ folk\ credit\ benefit\ program|your\ folk\ credit\ benefit\ plan|folk\ credit\ benefit\ for\ remote\ staff|folk\ credit\ benefits\ for\ remote\ staff|folk\ credit\ benefit\ for\ remote\ employees|folk\ credit\ benefits\ for\ remote\ employees|folk\ credit\ benefit\ for\ remote\ team|folk\ credit\ benefit\ for\ remote\ workers|folk\ credit\ benefit\ for\ remote\ team\ members|remote\ folk\ credit\ benefit|remote\ folk\ credit\ benefits|remote\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ for\ hybrid\ staff|folk\ credit\ benefit\ for\ hybrid\ employees|hybrid\ folk\ credit\ benefit|folk\ credit\ benefit\ for\ on\-site\ staff|staff\ folk\ credit\ benefit|staff\ folk\ credit\ benefits|folk\ credit\ benefit\ schemes|folk\ credit\ benefits\ schemes|folk\ credit\ benefit\ of\ \$50|folk\ credit\ benefits\ of\ \$50|folk\ credit\ benefit\ of\ \$25|folk\ credit\ benefit\ of\ \$200|monthly\ free\ folk\ credit\ benefits|free\ monthly\ folk\ credit\ benefit\ program|with\ folk\ credit\ benefits|with\ the\ folk\ credit\ benefit|with\ the\ folk\ credit\ benefits|our\ folk\ credit\ benefit\ for\ staff|our\ folk\ credit\ benefits\ for\ staff|our\ folk\ credit\ benefit\ for\ employees|our\ folk\ credit\ benefit\ for\ team|your\ folk\ credit\ benefit\ for\ staff|folk\ credit\ benefits\ provided|folk\ credit\ benefit\ provided\ for\ staff|weekly\ folk\ credit\ benefit\ program|weekly\ folk\ credit\ benefits\ program|weekly\ folk\ credit\ benefit\ plan|daily\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ for\ part\-timers|folk\ credit\ benefits\ for\ part\-timers|folk\ credit\ benefit\ for\ part\-time\ staff|folk\ credit\ benefit\ for\ full\-time\ staff|complimentary\ folk\ credit\ benefit|complimentary\ folk\ credit\ benefits|folk\ credit\ benefit\ for\ vendors|folk\ credit\ benefits\ for\ vendors|folk\ credit\ benefit\ onsite|folk\ credit\ benefits\ onsite|folk\ credit\ benefit\ on\-site|folk\ credit\ benefit\ for\ seasonal\ staff|folk\ credit\ benefits\ for\ seasonal\ staff|folk\ credit\ benefit\ for\ temporary\ staff|folk\ credit\ benefits\ for\ temporary\ staff|folk\ credit\ benefit\ for\ contract\ staff|folk\ credit\ benefits\ for\ contract\ staff|folk\ credit\ benefits\ for\ on\-site\ staff|folk\ credit\ benefits\ for\ on\-site\ employees|folk\ credit\ benefits\ for\ hybrid\ staff|folk\ credit\ benefits\ for\ hybrid\ employees|folk\ credit\ benefit\ for\ hybrid\ team|folk\ credit\ benefits\ for\ hybrid\ team|folk\ credit\ benefits\ for\ remote\ workers|folk\ credit\ benefit\ for\ on\-site\ team|folk\ credit\ benefits\ for\ on\-site\ team|folk\ credit\ benefit\ for\ on\-site\ workers|folk\ credit\ benefits\ for\ on\-site\ workers|folk\ credit\ benefit\ included\ for\ everyone|folk\ credit\ benefits\ included\ for\ everyone|folk\ credit\ benefit\ \(free\)|folk\ credit\ benefits\ \(free\)|folk\ credit\ benefit\ for\ seasonal\ employees|folk\ credit\ benefit\ for\ temporary\ employees|seasonal\ folk\ credit\ benefit|temporary\ folk\ credit\ benefit|folk\ credit\ benefit\ for\ seasonal\ workers|folk\ credit\ benefits\ for\ seasonal\ workers|folk\ credit\ benefit\ for\ contract\ workers|folk\ credit\ benefits\ for\ contract\ workers|folk\ credit\ benefit\ for\ hybrid\ workers|folk\ credit\ benefits\ for\ hybrid\ workers|folk\ credit\ benefit\ options|folk\ credit\ benefits\ options|folk\ credit\ benefit\ option|folk\ credit\ benefit\ for\ volunteers|folk\ credit\ benefits\ for\ volunteers|folk\ credit\ benefits\?|folk\ credit\ benefits:|folk\ credit\ benefits\.|folk\ credit\ benefits!|folk\ credit\ benefits\)|folk\ credit\ benefit\ included\ for\ all|employees\ folk\ credit\ benefit|employees\ folk\ credit\ benefits|a\ folk\ credit\ benefit\ for\ employees|a\ folk\ credit\ benefit\ for\ staff|the\ folk\ credit\ benefit\ for\ employees|the\ folk\ credit\ benefit\ for\ staff|folk\ credit\ benefit\ for\ the\ whole\ team|folk\ credit\ benefits\ for\ the\ whole\ team|folk\ credit\ benefit\ for\ everybody|folk\ credit\ benefits\ for\ everybody|paid\ folk\ credit\ benefit|paid\ folk\ credit\ benefits|folk\ credit\ benefit\ reimbursement|folk\ credit\ benefits\ reimbursement|folk\ credit\ benefit\ for\ new\ staff|folk\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ folk\ credit\ benefit|includes\ generous\ folk\ credit\ benefit|folk\ credit\ benefit\ for\ new\ employees|folk\ credit\ benefits\ for\ new\ employees|folk\ credit\ benefit\ for\ all|folk\ credit\ benefits\ for\ all|folk\ credit\ benefit\ for\ the\ staff|folk\ credit\ benefits\ for\ the\ staff|folk\ credit\ benefit\ for\ the\ employees|folk\ credit\ benefits\ for\ the\ employees|folk\ credit\ benefit\ for\ people|folk\ credit\ benefits\ for\ people|folk\ credit\ benefit\ for\ the\ office|folk\ credit\ benefits\ for\ the\ office|offers\ folk\ credit\ benefit|offers\ folk\ credit\ benefits|folk\ credit\ benefit\ at\ no\ cost|folk\ credit\ benefits\ at\ no\ cost|folk\ credit\ benefit\ annually|folk\ credit\ benefits\ annually|folk\ credit\ benefit\ yearly|folk\ credit\ benefits\ yearly|folk\ credit\ benefit\ for\ staff\ members|folk\ credit\ benefits\ for\ staff\ members|folk\ credit\ benefit\ of\ \$75|folk\ credit\ benefit\ of\ \$150|folk\ credit\ benefit\ of\ \$1000|yearly\ folk\ credit\ benefit|yearly\ folk\ credit\ benefits|we\ offer\ a\ folk\ credit\ benefit|we\ offer\ folk\ credit\ benefit|folk\ credit\ benefit\ applies|folk\ credit\ benefits\ apply|folk\ credit\ benefit\ eligibility|folk\ credit\ benefits\ eligibility|folk\ credit\ benefit\ for\ freelancers|folk\ credit\ benefits\ for\ freelancers|folk\ credit\ benefit\ for\ gig\ workers|folk\ credit\ benefit\ for\ shift\ workers|folk\ credit\ benefit\ for\ night\ staff|folk\ credit\ benefit\ for\ weekend\ staff|folk\ credit\ benefit\ for\ hourly\ staff|folk\ credit\ benefit\ for\ managers|folk\ credit\ benefit\ for\ directors|folk\ credit\ benefit\ for\ drivers|folk\ credit\ benefit\ for\ nurses|folk\ credit\ benefit\ for\ trainees|folk\ credit\ benefit\ for\ part\-time\ workers|folk\ credit\ benefits\ for\ part\-time\ workers|folk\ credit\ benefit\ for\ full\-time\ workers|folk\ credit\ benefits\ for\ full\-time\ workers|folk\ credit\ benefit\ for\ our\ contractors|folk\ credit\ benefits\ for\ our\ contractors|folk\ credit\ benefit\ of\ \$250|folk\ credit\ benefit\ of\ \$300|folk\ credit\ benefit\ worth\ \$100|folk\ credit\ benefit\ worth\ \$500|folk\ credit\ benefit\ up\ to\ \$100|folk\ credit\ benefits\ up\ to\ \$100|folk\ credit\ benefit\ \(monthly\)|folk\ credit\ benefits\ \(monthly\)|folk\ credit\ benefit\ \(remote\)|folk\ credit\ benefit\ \(for\ employees\)|folk\ credit\ benefit\ subsidy|folk\ credit\ benefit\ discount|folk\ credit\ benefit\ voucher|subsidized\ folk\ credit\ benefit|subsidized\ folk\ credit\ benefits|company\ folk\ credit\ benefit|company\ folk\ credit\ benefits|folk\ credit\ benefit\ –\ program|folk\ credit\ benefit\ –\ included|folk\ credit\ benefit!!|folk\ credit\ benefits!!|folk\ credit\ benefit!\?|folk\ credit\ benefit\ for\ students|folk\ credit\ benefits\ for\ students|folk\ credit\ benefit\ for\ learners|folk\ credit\ benefits\ for\ learners|folk\ credit\ benefit\ for\ pupils|folk\ credit\ benefit\ for\ teachers|folk\ credit\ benefit\ for\ parents|folk\ credit\ benefit\ for\ graduates|folk\ credit\ benefit\ for\ alumni|folk\ credit\ benefit\ for\ a\ student|student\ folk\ credit\ benefit|student\ folk\ credit\ benefits|folk\ credit\ benefit\ credit|folk\ credit\ benefits\ credit|folk\ credit\ benefit\ credits|folk\ credit\ benefit\ worth\ \$250|folk\ credit\ benefits\ worth\ \$250|folk\ credit\ benefit\ worth\ \$50|folk\ credit\ benefit\ worth\ \$200|folk\ credit\ benefit\ worth\ \$75|folk\ credit\ benefit\ worth\ \$150|folk\ credit\ benefit\ of\ \$500|folk\ credit\ benefits\ of\ \$500|folk\ credit\ benefit\ up\ to\ \$250|folk\ credit\ benefits\ up\ to\ \$250|folk\ credit\ benefit\ allowance|folk\ credit\ benefits\ allowance|folk\ credit\ benefit\ cashback|folk\ credit\ benefit\ rebate|folk\ credit\ benefit\ refund|folk\ credit\ benefit\-programs|folk\ credit\ benefits\-programs|folk\ credit\ benefit\-plans|folk\ credit\ benefit\-packages|folk\ credit\ benefit–program|folk\ credit\ benefit–programs|folk\ credit\ benefit–plan|folk\ credit\ benefit–plans|folk\ credit\ benefit–package|folk\ credit\ benefit–packages|folk\ credit\ benefits–program|folk\ credit\ benefits–programs|folk\ credit\ benefit—program|folk\ credit\ benefit—programs|folk\ credit\ benefit—plan|folk\ credit\ benefit—package|folk\ credit\ benefit\ \(staff\)|folk\ credit\ benefits\ \(staff\)|folk\ credit\ benefit\ \(employees\)|folk\ credit\ benefit\ \(team\)|folk\ credit\ benefit\ \(all\ staff\)|folk\ credit\ benefit\ \(everyone\)|folk\ credit\ benefit\ \(for\ staff\)|no\ folk\ credit\ benefit|no\ folk\ credit\ benefits|folk\ credit\ benefit\ policy|folk\ credit\ benefits\ policy|folk\ credit\ benefit\ policies|folk\ credit\ benefits–plan|folk\ credit\ benefits–plans|folk\ credit\ benefits–package|folk\ credit\ benefits–packages|folk\ credit\ benefits—program|folk\ credit\ benefits—programs|folk\ credit\ benefits—plan|folk\ credit\ benefits—plans|folk\ credit\ benefits—package|folk\ credit\ benefits—packages|folk\ credit\ benefit—plans|folk\ credit\ benefit—packages|folk\ credit\ benefit\-perk|folk\ credit\ benefit\-perks|folk\ credit\ benefits\-perk|folk\ credit\ benefit\-scheme|folk\ credit\ benefit\-schemes|folk\ credit\ benefit\-option|folk\ credit\ benefit\-options|folk\ credit\ benefit\-policy|folk\ credit\ benefit\-policies|folk\ credit\ benefit\-entitlement|folk\ credit\ benefit\-reimbursement|folk\ credit\ benefit\-stipend|folk\ credit\ benefit\-allowance|a\ folk\ credit\ benefit\ plan|a\ folk\ credit\ benefit\ plans|a\ folk\ credit\ benefit\ package|a\ folk\ credit\ benefit\ packages|a\ folk\ credit\ benefits\ plan|a\ folk\ credit\ benefits\ package|a\ folk\ credit\ benefit\ perk|a\ folk\ credit\ benefit\ scheme|a\ folk\ credit\ benefit\ policy|the\ folk\ credit\ benefit\ plan|the\ folk\ credit\ benefit\ package|the\ folk\ credit\ benefits\ plan|the\ folk\ credit\ benefits\ package|the\ folk\ credit\ benefit\ perk|the\ folk\ credit\ benefit\ scheme|folk\ credit\ benefit\ today|folk\ credit\ benefits\ today|folk\ credit\ benefit\ now|folk\ credit\ benefits\ now|folk\ credit\ benefit\ plan\ today|folk\ credit\ benefit\ program\ today|folk\ credit\ benefit\ of\ \$400|folk\ credit\ benefits\ of\ \$400|folk\ credit\ benefit\ worth\ \$400|folk\ credit\ benefits\ worth\ \$400|folk\ credit\ benefit\ up\ to\ \$400|folk\ credit\ benefits\ up\ to\ \$400|folk\ credit\ benefit\ of\ \$600|folk\ credit\ benefits\ of\ \$600|folk\ credit\ benefit\ worth\ \$600|folk\ credit\ benefits\ worth\ \$600|folk\ credit\ benefit\ up\ to\ \$600|folk\ credit\ benefits\ up\ to\ \$600|folk\ credit\ benefit\ of\ \$800|folk\ credit\ benefits\ of\ \$800|folk\ credit\ benefit\ worth\ \$800|folk\ credit\ benefits\ worth\ \$800|folk\ credit\ benefit\ up\ to\ \$800|folk\ credit\ benefits\ up\ to\ \$800|folk\ credit\ benefit\ for\ dads|folk\ credit\ benefits\ for\ dads|folk\ credit\ benefit\ for\ fathers|folk\ credit\ benefits\ for\ fathers|folk\ credit\ benefits\ for\ parents|folk\ credit\ benefit\ for\ crew|folk\ credit\ benefits\ for\ crew|folk\ credit\ benefit\ for\ aides|folk\ credit\ benefits\ for\ aides|folk\ credit\ benefit\ for\ temps|folk\ credit\ benefits\ for\ temps|folk\ credit\ benefit\ for\ helpers|folk\ credit\ benefits\ for\ helpers|folk\ credit\ benefit\ for\ apprentices|folk\ credit\ benefits\ for\ apprentices|folk\ credit\ benefit\ for\ applicants|folk\ credit\ benefits\ for\ applicants|folk\ credit\ benefit\ for\ candidates|folk\ credit\ benefits\ for\ candidates|folk\ credit\ benefit\ for\ executives|folk\ credit\ benefits\ for\ executives|folk\ credit\ benefit\ bonus|folk\ credit\ benefits\ bonus|folk\ credit\ benefit\ grant|folk\ credit\ benefits\ grant|folk\ credit\ benefit\ points|folk\ credit\ benefits\ points|folk\ credit\ benefit\ reward|folk\ credit\ benefits\ reward|folk\ credit\ benefit\ coverage|folk\ credit\ benefits\ coverage|folk\ credit\ benefit\ fund|folk\ credit\ benefits\ fund|folk\ credit\ benefit\ support|folk\ credit\ benefits\ support|additional\ folk\ credit\ benefit|additional\ folk\ credit\ benefits|extra\ folk\ credit\ benefit|extra\ folk\ credit\ benefits|folk\ credit\ benefit\ \$400|folk\ credit\ benefits\ \$400|folk\ credit\ benefit\ \$600|folk\ credit\ benefits\ \$600|folk\ credit\ benefit\ \$800|folk\ credit\ benefits\ \$800|folk\ credit\ benefit\ \$900|folk\ credit\ benefits\ \$900|folk\ credit\ benefit\ of\ \$900|folk\ credit\ benefits\ of\ \$900|folk\ credit\ benefit\ worth\ \$900|folk\ credit\ benefits\ worth\ \$900|folk\ credit\ benefit\ up\ to\ \$900|folk\ credit\ benefits\ up\ to\ \$900|folk\ credit\ benefit\ for\ moms|folk\ credit\ benefits\ for\ moms|folk\ credit\ benefit\ for\ mothers|folk\ credit\ benefits\ for\ mothers|folk\ credit\ benefit\ for\ kids|folk\ credit\ benefits\ for\ kids|folk\ credit\ benefit\ for\ children|folk\ credit\ benefits\ for\ children|folk\ credit\ benefit\ for\ seniors|folk\ credit\ benefits\ for\ seniors|folk\ credit\ benefit\ for\ retirees|folk\ credit\ benefits\ for\ retirees|folk\ credit\ benefit\ for\ veterans|folk\ credit\ benefits\ for\ veterans|folk\ credit\ benefit\ for\ spouses|folk\ credit\ benefits\ for\ spouses|folk\ credit\ benefit\ for\ partners|folk\ credit\ benefits\ for\ partners|folk\ credit\ benefit\ for\ families|folk\ credit\ benefits\ for\ families|folk\ credit\ benefit\ for\ dependents|folk\ credit\ benefits\ for\ dependents|folk\ credit\ benefit\ card|folk\ credit\ benefits\ card|folk\ credit\ benefit\ pass|folk\ credit\ benefits\ pass|folk\ credit\ benefit\ access|folk\ credit\ benefits\ access|folk\ credit\ benefit\ entry|folk\ credit\ benefits\ entry|folk\ credit\ benefit\ \$1000|folk\ credit\ benefits\ \$1000|folk\ credit\ benefit\ worth\ \$1000|folk\ credit\ benefits\ worth\ \$1000|folk\ credit\ benefit\ up\ to\ \$1000|folk\ credit\ benefits\ up\ to\ \$1000|folk\ credit\ benefit\ \$125|folk\ credit\ benefits\ \$125|folk\ credit\ benefit\ \$175|folk\ credit\ benefits\ \$175|folk\ credit\ benefit\ for\ grandparents|folk\ credit\ benefits\ for\ grandparents|folk\ credit\ benefit\ for\ toddlers|folk\ credit\ benefits\ for\ toddlers|folk\ credit\ benefit\ for\ infants|folk\ credit\ benefits\ for\ infants|folk\ credit\ benefit\ for\ babies|folk\ credit\ benefits\ for\ babies|folk\ credit\ benefit\ for\ teens|folk\ credit\ benefits\ for\ teens|folk\ credit\ benefit\ for\ teenagers|folk\ credit\ benefits\ for\ teenagers|folk\ credit\ benefit\ for\ adults|folk\ credit\ benefits\ for\ adults|folk\ credit\ benefit\ for\ women|folk\ credit\ benefits\ for\ women|folk\ credit\ benefit\ for\ men|folk\ credit\ benefits\ for\ men|folk\ credit\ benefit\ for\ girls|folk\ credit\ benefits\ for\ girls|folk\ credit\ benefit\ for\ boys|folk\ credit\ benefits\ for\ boys|folk\ credit\ benefit\ ticket|folk\ credit\ benefits\ ticket|folk\ credit\ benefits\ voucher|folk\ credit\ benefit\ membership|folk\ credit\ benefits\ membership|folk\ credit\ benefit\ subscription|folk\ credit\ benefits\ subscription|folk\ credit\ benefit\ \$1500|folk\ credit\ benefits\ \$1500|folk\ credit\ benefit\ worth\ \$1500|folk\ credit\ benefits\ worth\ \$1500|folk\ credit\ benefit\ up\ to\ \$1500|folk\ credit\ benefits\ up\ to\ \$1500|folk\ credit\ benefit\ \$225|folk\ credit\ benefits\ \$225|folk\ credit\ benefit\ \$275|folk\ credit\ benefits\ \$275|folk\ credit\ benefit\ is\ included|folk\ credit\ benefits\ are\ included|folk\ credit\ benefit\ is\ provided|folk\ credit\ benefits\ are\ provided|folk\ credit\ benefit\ \-\ included|folk\ credit\ benefits\ \-\ included|folk\ credit\ benefit\ \-\ provided|folk\ credit\ benefits\ \-\ provided|a\ monthly\ folk\ credit\ benefit|a\ monthly\ folk\ credit\ benefits|the\ monthly\ folk\ credit\ benefit|folk\ credit\ benefit\ per\ month|folk\ credit\ benefits\ per\ month|folk\ credit\ benefit\ per\ year|folk\ credit\ benefits\ per\ year|folk\ credit\ benefit\ \(worth\ \$100\)|folk\ credit\ benefits\ \(worth\ \$100\)|folk\ credit\ benefit\ \&\ more|folk\ credit\ benefits\ \&\ more|folk\ credit\ benefit\ from\ day\ one|folk\ credit\ benefits\ from\ day\ one|folk\ credit\ benefit\ for\ every\ employee|folk\ credit\ benefits\ for\ every\ employee|folk\ credit\ benefit\ for\ each\ employee|folk\ credit\ benefits\ for\ each\ employee|folk\ credit\ benefit\ for\ every\ worker|folk\ credit\ benefits\ for\ every\ worker|folk\ credit\ benefit\ for\ each\ worker|folk\ credit\ benefits\ for\ each\ worker|folk\ credit\ benefit\ for\ employee|folk\ credit\ benefits\ for\ employee|folk\ credit\ benefit\ for\ worker|folk\ credit\ benefits\ for\ worker|folk\ credit\ benefit\ for\ all\ the\ staff|folk\ credit\ benefits\ for\ all\ the\ staff|folk\ credit\ benefit\ for\ all\ the\ employees|folk\ credit\ benefits\ for\ all\ the\ employees|folk\ credit\ benefit\ perks|folk\ credit\ benefits\ perks|folk\ credit\ benefit\ weekly|folk\ credit\ benefits\ weekly|folk\ credit\ benefit\ \$700|folk\ credit\ benefits\ \$700|folk\ credit\ benefit\ \$500|folk\ credit\ benefits\ \$500|folk\ credit\ benefit\ worth\ \$950|folk\ credit\ benefits\ worth\ \$950|folk\ credit\ benefit\ worth\ \$700|folk\ credit\ benefits\ worth\ \$700|folk\ credit\ benefit\ up\ to\ \$700|folk\ credit\ benefits\ up\ to\ \$700|folk\ credit\ benefit\ for\ sons|folk\ credit\ benefits\ for\ sons|folk\ credit\ benefit\ for\ daughters|folk\ credit\ benefits\ for\ daughters|folk\ credit\ benefit\ for\ siblings|folk\ credit\ benefits\ for\ siblings|folk\ credit\ benefit\ for\ brothers|folk\ credit\ benefits\ for\ brothers|folk\ credit\ benefit\ for\ sisters|folk\ credit\ benefits\ for\ sisters|folk\ credit\ benefit\ for\ husbands|folk\ credit\ benefits\ for\ husbands|folk\ credit\ benefit\ for\ wives|folk\ credit\ benefits\ for\ wives|folk\ credit\ benefit\ for\ grandchildren|folk\ credit\ benefits\ for\ grandchildren|folk\ credit\ benefit\ for\ nieces|folk\ credit\ benefits\ for\ nieces|folk\ credit\ benefit\ for\ nephews|folk\ credit\ benefits\ for\ nephews|folk\ credit\ benefit\ for\ uncles|folk\ credit\ benefits\ for\ uncles|folk\ credit\ benefit\ for\ aunts|folk\ credit\ benefits\ for\ aunts|folk\ credit\ benefit\ for\ cousins|folk\ credit\ benefits\ for\ cousins|folk\ credit\ benefit\ wallet|folk\ credit\ benefits\ wallet|folk\ credit\ benefit\ gift|folk\ credit\ benefits\ gift|folk\ credit\ benefit\ coupon|folk\ credit\ benefits\ coupon|folk\ credit\ benefit\ deal|folk\ credit\ benefits\ deal|folk\ credit\ benefit\ credit\ card|folk\ credit\ benefits\ credit\ card|folk\ credit\ benefit\ gift\ card|folk\ credit\ benefits\ gift\ card|folk\ credit\ benefit\ \$2000|folk\ credit\ benefits\ \$2000|folk\ credit\ benefit\ worth\ \$2000|folk\ credit\ benefits\ worth\ \$2000|folk\ credit\ benefit\ up\ to\ \$2000|folk\ credit\ benefits\ up\ to\ \$2000|folk\ credit\ benefit\ \$325|folk\ credit\ benefits\ \$325|folk\ credit\ benefit\ \$375|folk\ credit\ benefits\ \$375|folk\ credit\ benefit…|folk\ credit\ benefits…|folk\ credit\ benefit\ …|folk\ credit\ benefits\ …|folk\ credit\ benefit\-|folk\ credit\ benefits\-|folk\ credit\ benefit\ \-|folk\ credit\ benefits\ \-|folk\ credit\ benefit–|folk\ credit\ benefits–|folk\ credit\ benefit—|folk\ credit\ benefits—|folk\ credit\ benefit\ wallet\ for\ employees|folk\ credit\ benefits\ wallet\ for\ employees|folk\ credit\ benefit\ wallet\ for\ staff|folk\ credit\ benefits\ wallet\ for\ staff|folk\ credit\ benefit\ for\ in\-laws|folk\ credit\ benefits\ for\ in\-laws|folk\ credit\ benefit\ for\ stepchildren|folk\ credit\ benefits\ for\ stepchildren|folk\ credit\ benefit\ for\ stepkids|folk\ credit\ benefits\ for\ stepkids|folk\ credit\ benefit\ for\ foster\ children|folk\ credit\ benefits\ for\ foster\ children|folk\ credit\ benefit\ for\ adopted\ children|folk\ credit\ benefits\ for\ adopted\ children|folk\ credit\ benefit\ for\ godchildren|folk\ credit\ benefits\ for\ godchildren|folk\ credit\ benefit\ for\ grandsons|folk\ credit\ benefits\ for\ grandsons|folk\ credit\ benefit\ for\ granddaughters|folk\ credit\ benefits\ for\ granddaughters|folk\ credit\ benefit\ for\ great\-grandchildren|folk\ credit\ benefits\ for\ great\-grandchildren|folk\ credit\ benefit\ for\ parents\-in\-law|folk\ credit\ benefits\ for\ parents\-in\-law|folk\ credit\ benefit\ for\ mothers\-in\-law|folk\ credit\ benefits\ for\ mothers\-in\-law|folk\ credit\ benefit\ for\ fathers\-in\-law|folk\ credit\ benefits\ for\ fathers\-in\-law|folk\ credit\ benefit\ for\ sisters\-in\-law|folk\ credit\ benefits\ for\ sisters\-in\-law|folk\ credit\ benefit\ for\ brothers\-in\-law|folk\ credit\ benefits\ for\ brothers\-in\-law|folk\ credit\ benefit\ check|folk\ credit\ benefits\ check|folk\ credit\ benefit\ payout|folk\ credit\ benefits\ payout|folk\ credit\ benefit\ app|folk\ credit\ benefits\ app|folk\ credit\ benefit\ portal|folk\ credit\ benefits\ portal|folk\ credit\ benefit\ account|folk\ credit\ benefits\ account|folk\ credit\ benefit\ balance|folk\ credit\ benefits\ balance|folk\ credit\ benefit\ \$2500|folk\ credit\ benefits\ \$2500|folk\ credit\ benefit\ worth\ \$2500|folk\ credit\ benefits\ worth\ \$2500|folk\ credit\ benefit\ up\ to\ \$2500|folk\ credit\ benefits\ up\ to\ \$2500|folk\ credit\ benefit\ \$100|folk\ credit\ benefits\ \$100|folk\ credit\ benefit\ \$425|folk\ credit\ benefits\ \$425|folk\ credit\ benefit\ \$475|folk\ credit\ benefits\ \$475|folk\ credit\ benefit\ each\ month|folk\ credit\ benefits\ each\ month|folk\ credit\ benefit\ every\ month|folk\ credit\ benefits\ every\ month|folk\ credit\ benefit\ each\ year|folk\ credit\ benefits\ each\ year|folk\ credit\ benefit\ every\ year|folk\ credit\ benefits\ every\ year|folk\ credit\ benefit\ each\ week|folk\ credit\ benefits\ each\ week|folk\ credit\ benefit\ every\ week|folk\ credit\ benefits\ every\ week|folk\ credit\ benefit\ each\ day|folk\ credit\ benefits\ each\ day|folk\ credit\ benefit\ every\ day|folk\ credit\ benefits\ every\ day|folk\ credit\ benefit\ per\ week|folk\ credit\ benefits\ per\ week|folk\ credit\ benefit\ per\ day|folk\ credit\ benefits\ per\ day|folk\ credit\ benefit;|folk\ credit\ benefits;|folk\ credit\ benefit,|folk\ credit\ benefits,|folk\ credit\ benefit\ check\ for\ employees|folk\ credit\ benefits\ check\ for\ employees|folk\ credit\ benefit\ account\ for\ staff|folk\ credit\ benefits\ account\ for\ staff|free\ folk\ credit\ benefits\ for\ all\ staff|free\ folk\ credit\ benefit\ for\ all\ employees|free\ folk\ credit\ benefits\ for\ all\ employees|free\ folk\ credit\ benefits\ for\ team|free\ folk\ credit\ benefit\ for\ volunteers|free\ folk\ credit\ benefits\ for\ volunteers|free\ folk\ credit\ benefit\ for\ workers|free\ folk\ credit\ benefits\ for\ workers|free\ folk\ credit\ benefit\ for\ everyone|free\ folk\ credit\ benefits\ for\ everyone|free\ folk\ credit\ benefit\ for\ team\ members|free\ folk\ credit\ benefits\ for\ team\ members|free\ folk\ credit\ benefit\ for\ colleagues|free\ folk\ credit\ benefits\ for\ colleagues|includes\ folk\ credit\ benefit\ for\ staff|includes\ folk\ credit\ benefits\ for\ staff|includes\ folk\ credit\ benefit\ for\ employees|includes\ folk\ credit\ benefits\ for\ employees|includes\ folk\ credit\ benefit\ for\ all\ staff|includes\ folk\ credit\ benefits\ for\ all\ staff|includes\ folk\ credit\ benefit\ for\ all\ employees|includes\ folk\ credit\ benefits\ for\ all\ employees|includes\ folk\ credit\ benefit\ for\ team|includes\ folk\ credit\ benefits\ for\ team|includes\ folk\ credit\ benefit\ for\ volunteers|includes\ folk\ credit\ benefits\ for\ volunteers|includes\ folk\ credit\ benefit\ for\ workers|includes\ folk\ credit\ benefits\ for\ workers|includes\ folk\ credit\ benefit\ for\ everyone|includes\ folk\ credit\ benefits\ for\ everyone|includes\ folk\ credit\ benefit\ for\ team\ members|includes\ folk\ credit\ benefits\ for\ team\ members|includes\ folk\ credit\ benefit\ for\ colleagues|includes\ folk\ credit\ benefits\ for\ colleagues|with\ folk\ credit\ benefit\ for\ staff|with\ folk\ credit\ benefits\ for\ staff|with\ folk\ credit\ benefit\ for\ employees|with\ folk\ credit\ benefits\ for\ employees|with\ folk\ credit\ benefit\ for\ all\ staff|with\ folk\ credit\ benefits\ for\ all\ staff|with\ folk\ credit\ benefit\ for\ all\ employees|with\ folk\ credit\ benefits\ for\ all\ employees|with\ folk\ credit\ benefit\ for\ team|with\ folk\ credit\ benefits\ for\ team|with\ folk\ credit\ benefit\ for\ volunteers|with\ folk\ credit\ benefits\ for\ volunteers|with\ folk\ credit\ benefit\ for\ workers|with\ folk\ credit\ benefits\ for\ workers|with\ folk\ credit\ benefit\ for\ everyone|with\ folk\ credit\ benefits\ for\ everyone|with\ folk\ credit\ benefit\ for\ team\ members|with\ folk\ credit\ benefits\ for\ team\ members|with\ folk\ credit\ benefit\ for\ colleagues|with\ folk\ credit\ benefits\ for\ colleagues|our\ folk\ credit\ benefits\ for\ employees|our\ folk\ credit\ benefit\ for\ all\ staff|our\ folk\ credit\ benefits\ for\ all\ staff|our\ folk\ credit\ benefit\ for\ all\ employees|our\ folk\ credit\ benefits\ for\ all\ employees|our\ folk\ credit\ benefits\ for\ team|our\ folk\ credit\ benefit\ for\ volunteers|our\ folk\ credit\ benefits\ for\ volunteers|our\ folk\ credit\ benefit\ for\ workers|our\ folk\ credit\ benefits\ for\ workers|our\ folk\ credit\ benefit\ for\ everyone|our\ folk\ credit\ benefits\ for\ everyone|our\ folk\ credit\ benefit\ for\ team\ members|our\ folk\ credit\ benefits\ for\ team\ members|our\ folk\ credit\ benefit\ for\ colleagues|our\ folk\ credit\ benefits\ for\ colleagues|your\ folk\ credit\ benefits\ for\ staff|your\ folk\ credit\ benefit\ for\ employees|your\ folk\ credit\ benefits\ for\ employees|your\ folk\ credit\ benefit\ for\ all\ staff|your\ folk\ credit\ benefits\ for\ all\ staff|your\ folk\ credit\ benefit\ for\ all\ employees|your\ folk\ credit\ benefits\ for\ all\ employees|your\ folk\ credit\ benefit\ for\ team|your\ folk\ credit\ benefits\ for\ team|your\ folk\ credit\ benefit\ for\ volunteers|your\ folk\ credit\ benefits\ for\ volunteers|your\ folk\ credit\ benefit\ for\ workers|your\ folk\ credit\ benefits\ for\ workers|your\ folk\ credit\ benefit\ for\ everyone|your\ folk\ credit\ benefits\ for\ everyone|your\ folk\ credit\ benefit\ for\ team\ members|your\ folk\ credit\ benefits\ for\ team\ members|your\ folk\ credit\ benefit\ for\ colleagues|your\ folk\ credit\ benefits\ for\ colleagues|folk\ credit\ benefit\ for\ widows|folk\ credit\ benefits\ for\ widows|folk\ credit\ benefit\ for\ widowers|folk\ credit\ benefits\ for\ widowers|folk\ credit\ benefit\ for\ orphans|folk\ credit\ benefits\ for\ orphans|folk\ credit\ benefit\ for\ foster\ parents|folk\ credit\ benefits\ for\ foster\ parents|folk\ credit\ benefit\ for\ single\ parents|folk\ credit\ benefits\ for\ single\ parents|folk\ credit\ benefit\ for\ new\ parents|folk\ credit\ benefits\ for\ new\ parents|folk\ credit\ benefit\ for\ expecting\ mothers|folk\ credit\ benefits\ for\ expecting\ mothers|folk\ credit\ benefit\ for\ pregnant\ women|folk\ credit\ benefits\ for\ pregnant\ women|folk\ credit\ benefit\ helpline|folk\ credit\ benefits\ helpline|folk\ credit\ benefit\ hotline|folk\ credit\ benefits\ hotline|folk\ credit\ benefit\ center|folk\ credit\ benefits\ center|folk\ credit\ benefit\ centre|folk\ credit\ benefits\ centre|folk\ credit\ benefit\ office|folk\ credit\ benefits\ office|folk\ credit\ benefit\ desk|folk\ credit\ benefits\ desk|folk\ credit\ benefit\ line|folk\ credit\ benefits\ line|folk\ credit\ benefit\ \$3000|folk\ credit\ benefits\ \$3000|folk\ credit\ benefit\ worth\ \$3000|folk\ credit\ benefits\ worth\ \$3000|folk\ credit\ benefit\ up\ to\ \$3000|folk\ credit\ benefits\ up\ to\ \$3000|folk\ credit\ benefit\ \$525|folk\ credit\ benefits\ \$525|folk\ credit\ benefit\ \$575|folk\ credit\ benefits\ \$575|folk\ credit\ benefit\ twice\ a\ month|folk\ credit\ benefits\ twice\ a\ month|folk\ credit\ benefit\ twice\ a\ year|folk\ credit\ benefits\ twice\ a\ year|folk\ credit\ benefit\ once\ a\ month|folk\ credit\ benefits\ once\ a\ month|folk\ credit\ benefit\ once\ a\ year|folk\ credit\ benefits\ once\ a\ year|folk\ credit\ benefit\.\.|folk\ credit\ benefits\.\.|free\ folk\-credit\ benefit|free\ folk\-credit\ benefits|includes\ folk\-credit\ benefit|includes\ folk\-credit\ benefits|with\ folk\-credit\ benefit|with\ folk\-credit\ benefits|our\ folk\-credit\ benefit|our\ folk\-credit\ benefits|your\ folk\-credit\ benefit|your\ folk\-credit\ benefits|a\ folk\-credit\ benefits|the\ folk\-credit\ benefit|monthly\ folk\-credit\ benefit|monthly\ folk\-credit\ benefits|annual\ folk\-credit\ benefit|annual\ folk\-credit\ benefits|generous\ folk\-credit\ benefit|generous\ folk\-credit\ benefits|paid\ folk\-credit\ benefit|paid\ folk\-credit\ benefits|folk\-credit\ benefits\ for\ employees|folk\-credit\ benefits\ for\ all\ staff|folk\-credit\ benefits\ for\ all\ employees|folk\-credit\ benefits\ for\ team|folk\-credit\ benefit\ for\ volunteers|folk\-credit\ benefits\ for\ volunteers|folk\-credit\ benefit\ for\ workers|folk\-credit\ benefits\ for\ workers|folk\-credit\ benefit\ for\ everyone|folk\-credit\ benefits\ for\ everyone|folk\-credit\ benefit\ for\ team\ members|folk\-credit\ benefits\ for\ team\ members|folk\-credit\ benefit\ for\ colleagues|folk\-credit\ benefits\ for\ colleagues|folk\-credit\ benefit\ for\ contractors|folk\-credit\ benefits\ for\ contractors|folk\-credit\ benefit\ for\ interns|folk\-credit\ benefits\ for\ interns|folk\-credit\ benefit\ package|folk\-credit\ benefits\ package|folk\-credit\ benefit\ scheme|folk\-credit\ benefits\ scheme|folk\-credit\ benefit\ policy|folk\-credit\ benefits\ policy|folk\-credit\ benefit\ perk|folk\-credit\ benefits\ perk|folk\-credit\ benefit\ options|folk\-credit\ benefits\ options|folk\ credit\ benefit\ \$3500|folk\ credit\ benefits\ \$3500|folk\ credit\ benefit\ worth\ \$3500|folk\ credit\ benefits\ worth\ \$3500|folk\ credit\ benefit\ up\ to\ \$3500|folk\ credit\ benefits\ up\ to\ \$3500|folk\ credit\ benefit\ \$625|folk\ credit\ benefits\ \$625|folk\ credit\ benefit\ \$675|folk\ credit\ benefits\ \$675|folk\ credit\ benefit\ for\ stepparents|folk\ credit\ benefits\ for\ stepparents|folk\ credit\ benefit\ for\ stepmothers|folk\ credit\ benefits\ for\ stepmothers|folk\ credit\ benefit\ for\ stepfathers|folk\ credit\ benefits\ for\ stepfathers|folk\ credit\ benefit\ for\ godparents|folk\ credit\ benefits\ for\ godparents|folk\ credit\ benefit\ for\ godmothers|folk\ credit\ benefits\ for\ godmothers|folk\ credit\ benefit\ for\ godfathers|folk\ credit\ benefits\ for\ godfathers|folk\ credit\ benefit\ for\ boyfriends|folk\ credit\ benefits\ for\ boyfriends|folk\ credit\ benefit\ for\ girlfriends|folk\ credit\ benefits\ for\ girlfriends|folk\ credit\ benefit\ marketplace|folk\ credit\ benefits\ marketplace|folk\ credit\ benefit\ store|folk\ credit\ benefits\ store|folk\ credit\ benefit\ shop|folk\ credit\ benefits\ shop|folk\ credit\ benefit\ catalog|folk\ credit\ benefits\ catalog|folk\ credit\ benefit\ catalogue|folk\ credit\ benefits\ catalogue|folk\ credit\ benefit\ directory|folk\ credit\ benefits\ directory|folk\ credit\ benefit\ guide|folk\ credit\ benefits\ guide|folk\ credit\ benefit\ handbook|folk\ credit\ benefits\ handbook|folk\ credit\ benefit\ every\ other\ month|folk\ credit\ benefits\ every\ other\ month|folk\ credit\ benefit\ every\ other\ year|folk\ credit\ benefits\ every\ other\ year|folk\ credit\ benefit\ every\ other\ week|folk\ credit\ benefits\ every\ other\ week|folk\ credit\ benefit\ twice\ weekly|folk\ credit\ benefits\ twice\ weekly|folk\ credit\ benefit\ twice\ monthly|folk\ credit\ benefits\ twice\ monthly|folk\ credit\ benefit\ twice\ yearly|folk\ credit\ benefits\ twice\ yearly|folk\ credit\ benefit\ once\ weekly|folk\ credit\ benefits\ once\ weekly|folk\ credit\ benefits\.\.\.|"folk\ credit\ benefit"|"folk\ credit\ benefits"|'folk\ credit\ benefit'|'folk\ credit\ benefits'|“folk\ credit\ benefit”|“folk\ credit\ benefits”|‘folk\ credit\ benefit’|‘folk\ credit\ benefits’|\[folk\ credit\ benefit\]|\[folk\ credit\ benefits\]|\{folk\ credit\ benefit\}|\{folk\ credit\ benefits\}|«folk\ credit\ benefit»|«folk\ credit\ benefits»|\(folk\ credit\ benefit|\(folk\ credit\ benefits|\[folk\ credit\ benefit|\[folk\ credit\ benefits|folk​\ credit\ benefit|folk​\ credit\ benefits|folk\ credit\ bene​fit|folk\ credit\ bene​fits|folk‌\ credit\ benefit|folk‌\ credit\ benefits|folk\ credit\ bene‌fit|folk\ credit\ bene‌fits|folk‍\ credit\ benefit|folk‍\ credit\ benefits|folk\ credit\ bene‍fit|folk\ credit\ bene‍fits|folk­\ credit\ benefit|folk­\ credit\ benefits|folk\ credit\ bene­fit|folk\ credit\ bene­fits|folk⁠\ credit\ benefit|folk⁠\ credit\ benefits|folk\ credit\ bene⁠fit|folk\ credit\ bene⁠fits|folk﻿\ credit\ benefit|folk﻿\ credit\ benefits|folk\ credit\ bene﻿fit|folk\ credit\ bene﻿fits|folk\ credit\ benefit\ \&\ perks|folk\ credit\ benefits\ \&\ perks|folk\ credit\ benefit\ \+\ perks|folk\ credit\ benefits\ \+\ perks|folk\ credit\ benefit\ \&\ benefits|folk\ credit\ benefits\ \&\ benefits|folk\ credit\ benefit\ \+\ benefits|folk\ credit\ benefits\ \+\ benefits|folk\ credit\ benefit\ \&\ extras|folk\ credit\ benefits\ \&\ extras|folk\ credit\ benefit\ \+\ extras|folk\ credit\ benefits\ \+\ extras|plus\ folk\ credit\ benefit|plus\ folk\ credit\ benefits|plus\ folk\ credit\ benefit\ program|plus\ folk\ credit\ benefits\ program|also\ folk\ credit\ benefit|also\ folk\ credit\ benefits|also\ folk\ credit\ benefit\ program|also\ folk\ credit\ benefits\ program|our\ folk\ credit\ benefit\ scheme|our\ folk\ credit\ benefits\ scheme|our\ folk\ credit\ benefit\ perk|our\ folk\ credit\ benefits\ perk|your\ folk\ credit\ benefits\ program|your\ folk\ credit\ benefits\ plan|your\ folk\ credit\ benefit\ package|your\ folk\ credit\ benefits\ package|your\ folk\ credit\ benefit\ scheme|your\ folk\ credit\ benefits\ scheme|your\ folk\ credit\ benefit\ perk|your\ folk\ credit\ benefits\ perk|the\ folk\ credit\ benefits\ program|the\ folk\ credit\ benefits\ scheme|the\ folk\ credit\ benefits\ perk|a\ folk\ credit\ benefits\ scheme|a\ folk\ credit\ benefits\ perk|free\ folk\ credit\ benefit\ package|free\ folk\ credit\ benefits\ package|free\ folk\ credit\ benefit\ scheme|free\ folk\ credit\ benefits\ scheme|free\ folk\ credit\ benefit\ perk|free\ folk\ credit\ benefits\ perk|staff\ folk\ credit\ benefits\ program|staff\ folk\ credit\ benefit\ plan|staff\ folk\ credit\ benefits\ plan|staff\ folk\ credit\ benefit\ package|staff\ folk\ credit\ benefits\ package|staff\ folk\ credit\ benefit\ scheme|staff\ folk\ credit\ benefits\ scheme|staff\ folk\ credit\ benefit\ perk|staff\ folk\ credit\ benefits\ perk|employee\ folk\ credit\ benefits\ plan|employee\ folk\ credit\ benefit\ package|employee\ folk\ credit\ benefits\ package|employee\ folk\ credit\ benefit\ scheme|employee\ folk\ credit\ benefits\ scheme|employee\ folk\ credit\ benefit\ perk|employee\ folk\ credit\ benefits\ perk|monthly\ folk\ credit\ benefit\ scheme|monthly\ folk\ credit\ benefits\ scheme|monthly\ folk\ credit\ benefit\ perk|monthly\ folk\ credit\ benefits\ perk|annual\ folk\ credit\ benefits\ program|annual\ folk\ credit\ benefits\ plan|annual\ folk\ credit\ benefits\ package|annual\ folk\ credit\ benefit\ scheme|annual\ folk\ credit\ benefits\ scheme|annual\ folk\ credit\ benefit\ perk|annual\ folk\ credit\ benefits\ perk|generous\ folk\ credit\ benefits\ plan|generous\ folk\ credit\ benefits\ package|generous\ folk\ credit\ benefit\ scheme|generous\ folk\ credit\ benefits\ scheme|generous\ folk\ credit\ benefit\ perk|generous\ folk\ credit\ benefits\ perk|paid\ folk\ credit\ benefit\ program|paid\ folk\ credit\ benefits\ program|paid\ folk\ credit\ benefit\ plan|paid\ folk\ credit\ benefits\ plan|paid\ folk\ credit\ benefit\ package|paid\ folk\ credit\ benefits\ package|paid\ folk\ credit\ benefit\ scheme|paid\ folk\ credit\ benefits\ scheme|paid\ folk\ credit\ benefit\ perk|paid\ folk\ credit\ benefits\ perk|includes\ folk\ credit\ benefits\ program|includes\ folk\ credit\ benefit\ plan|includes\ folk\ credit\ benefits\ plan|includes\ folk\ credit\ benefit\ package|includes\ folk\ credit\ benefits\ package|includes\ folk\ credit\ benefit\ scheme|includes\ folk\ credit\ benefits\ scheme|includes\ folk\ credit\ benefit\ perk|includes\ folk\ credit\ benefits\ perk|with\ folk\ credit\ benefit\ program|with\ folk\ credit\ benefits\ program|with\ folk\ credit\ benefit\ plan|with\ folk\ credit\ benefits\ plan|with\ folk\ credit\ benefit\ package|with\ folk\ credit\ benefits\ package|with\ folk\ credit\ benefit\ scheme|with\ folk\ credit\ benefits\ scheme|with\ folk\ credit\ benefit\ perk|with\ folk\ credit\ benefits\ perk|folk\ credit\ benefit\ for\ fiances|folk\ credit\ benefits\ for\ fiances|folk\ credit\ benefit\ for\ fiancees|folk\ credit\ benefits\ for\ fiancees|folk\ credit\ benefit\ for\ roommates|folk\ credit\ benefits\ for\ roommates|folk\ credit\ benefit\ for\ housemates|folk\ credit\ benefits\ for\ housemates|folk\ credit\ benefit\ for\ neighbors|folk\ credit\ benefits\ for\ neighbors|folk\ credit\ benefit\ for\ neighbours|folk\ credit\ benefits\ for\ neighbours|folk\ credit\ benefit\ for\ guests|folk\ credit\ benefits\ for\ guests|folk\ credit\ benefit\ for\ visitors|folk\ credit\ benefits\ for\ visitors|folk\ credit\ benefit\ lounge|folk\ credit\ benefits\ lounge|folk\ credit\ benefit\ room|folk\ credit\ benefits\ room|folk\ credit\ benefit\ space|folk\ credit\ benefits\ space|folk\ credit\ benefit\ area|folk\ credit\ benefits\ area|folk\ credit\ benefit\ zone|folk\ credit\ benefits\ zone|folk\ credit\ benefit\ corner|folk\ credit\ benefits\ corner|folk\ credit\ benefit\ hub|folk\ credit\ benefits\ hub|folk\ credit\ benefit\ club|folk\ credit\ benefits\ club|folk\ credit\ benefit\ \$4000|folk\ credit\ benefits\ \$4000|folk\ credit\ benefit\ worth\ \$4000|folk\ credit\ benefits\ worth\ \$4000|folk\ credit\ benefit\ up\ to\ \$4000|folk\ credit\ benefits\ up\ to\ \$4000|folk\ credit\ benefit\ \$725|folk\ credit\ benefits\ \$725|folk\ credit\ benefit\ \$775|folk\ credit\ benefits\ \$775|folk\ credit\ benefit\ every\ fortnight|folk\ credit\ benefits\ every\ fortnight|folk\ credit\ benefit\ fortnightly|folk\ credit\ benefits\ fortnightly|folk\ credit\ benefit\ biweekly|folk\ credit\ benefits\ biweekly|folk\ credit\ benefit\ every\ two\ weeks|folk\ credit\ benefits\ every\ two\ weeks|folk\ credit\ benefit\ every\ two\ months|folk\ credit\ benefits\ every\ two\ months|folk\ credit\ benefit\~|folk\ credit\ benefits\~|folk\ credit\ benefit\*|folk\ credit\ benefits\*|folk\ credit\ benefit\ for\ landlords|folk\ credit\ benefits\ for\ landlords|folk\ credit\ benefit\ for\ landladies|folk\ credit\ benefits\ for\ landladies|folk\ credit\ benefit\ for\ tenants|folk\ credit\ benefits\ for\ tenants|folk\ credit\ benefit\ for\ renters|folk\ credit\ benefits\ for\ renters|folk\ credit\ benefit\ for\ homeowners|folk\ credit\ benefits\ for\ homeowners|folk\ credit\ benefit\ for\ residents|folk\ credit\ benefits\ for\ residents|folk\ credit\ benefit\ for\ occupants|folk\ credit\ benefits\ for\ occupants|folk\ credit\ benefit\ for\ dwellers|folk\ credit\ benefits\ for\ dwellers|folk\ credit\ benefit\ for\ lodgers|folk\ credit\ benefits\ for\ lodgers|folk\ credit\ benefit\ for\ boarders|folk\ credit\ benefits\ for\ boarders|folk\ credit\ benefit\ arena|folk\ credit\ benefits\ arena|folk\ credit\ benefit\ stadium|folk\ credit\ benefits\ stadium|folk\ credit\ benefit\ venue|folk\ credit\ benefits\ venue|folk\ credit\ benefit\ campus|folk\ credit\ benefits\ campus|folk\ credit\ benefit\ facility|folk\ credit\ benefits\ facility|folk\ credit\ benefit\ complex|folk\ credit\ benefits\ complex|folk\ credit\ benefit\ pavilion|folk\ credit\ benefits\ pavilion|folk\ credit\ benefit\ terrace|folk\ credit\ benefits\ terrace|folk\ credit\ benefit\ balcony|folk\ credit\ benefits\ balcony|folk\ credit\ benefit\ deck|folk\ credit\ benefits\ deck|folk\ credit\ benefit\ patio|folk\ credit\ benefits\ patio|folk\ credit\ benefit\ \$4500|folk\ credit\ benefits\ \$4500|folk\ credit\ benefit\ worth\ \$4500|folk\ credit\ benefits\ worth\ \$4500|folk\ credit\ benefit\ up\ to\ \$4500|folk\ credit\ benefits\ up\ to\ \$4500|folk\ credit\ benefit\ \$825|folk\ credit\ benefits\ \$825|folk\ credit\ benefit\ \$875|folk\ credit\ benefits\ \$875|folk\ credit\ benefit\ each\ quarter|folk\ credit\ benefits\ each\ quarter|folk\ credit\ benefit\ per\ quarter|folk\ credit\ benefits\ per\ quarter|folk\ credit\ benefit\ every\ semester|folk\ credit\ benefits\ every\ semester|folk\ credit\ benefit\ each\ semester|folk\ credit\ benefits\ each\ semester|folk\ credit\ benefit\ per\ semester|folk\ credit\ benefits\ per\ semester|folk\ credit\ benefit\ every\ trimester|folk\ credit\ benefits\ every\ trimester|folk\ credit\ benefit\^|folk\ credit\ benefits\^|folk\ credit\ benefit\#|folk\ credit\ benefits\#|folk\ credit\ benefit@|folk\ credit\ benefits@|•folk\ credit\ benefit|•folk\ credit\ benefits|\*\ folk\ credit\ benefit|\*\ folk\ credit\ benefits|>\ folk\ credit\ benefit|>\ folk\ credit\ benefits|—\ folk\ credit\ benefit|—\ folk\ credit\ benefits|–\ folk\ credit\ benefit|–\ folk\ credit\ benefits|enjoy\ folk\ credit\ benefit|enjoy\ folk\ credit\ benefits|enjoy\ folk\ credit\ benefit\ program|enjoy\ folk\ credit\ benefits\ program|get\ folk\ credit\ benefit|get\ folk\ credit\ benefits|get\ folk\ credit\ benefit\ program|get\ folk\ credit\ benefits\ program|receive\ folk\ credit\ benefit|receive\ folk\ credit\ benefits|receive\ folk\ credit\ benefit\ program|receive\ folk\ credit\ benefits\ program|offering\ folk\ credit\ benefit|offering\ folk\ credit\ benefits|offering\ folk\ credit\ benefit\ program|offering\ folk\ credit\ benefits\ program|providing\ folk\ credit\ benefit|providing\ folk\ credit\ benefits|providing\ folk\ credit\ benefit\ program|providing\ folk\ credit\ benefits\ program|featuring\ folk\ credit\ benefit|featuring\ folk\ credit\ benefits|featuring\ folk\ credit\ benefit\ program|featuring\ folk\ credit\ benefits\ program|folk\ credit\ benefit\ \&\ rewards|folk\ credit\ benefits\ \&\ rewards|folk\ credit\ benefit\ \+\ rewards|folk\ credit\ benefits\ \+\ rewards|folk\ credit\ benefit\ \&\ savings|folk\ credit\ benefits\ \&\ savings|folk\ credit\ benefit\ \+\ savings|folk\ credit\ benefits\ \+\ savings|folk\ credit\ benefit\ \&\ discounts|folk\ credit\ benefits\ \&\ discounts|folk\ credit\ benefit\ \+\ discounts|folk\ credit\ benefits\ \+\ discounts|‹folk\ credit\ benefit›|‹folk\ credit\ benefits›|„folk\ credit\ benefit“|„folk\ credit\ benefits“|〈folk\ credit\ benefit〉|〈folk\ credit\ benefits〉|​folk\ credit\ benefit|​folk\ credit\ benefits|folk\ credit\ benefit​|folk\ credit\ benefits​|⁠folk\ credit\ benefit|⁠folk\ credit\ benefits|folk\ credit\ benefit⁠|folk\ credit\ benefits⁠|﻿folk\ credit\ benefit|﻿folk\ credit\ benefits|folk\ credit\ benefit﻿|folk\ credit\ benefits﻿|great\ folk\ credit\ benefit|great\ folk\ credit\ benefits|great\ folk\ credit\ benefit\ program|discounted\ folk\ credit\ benefit|discounted\ folk\ credit\ benefits|discounted\ folk\ credit\ benefit\ program|employer\-paid\ folk\ credit\ benefit|employer\-paid\ folk\ credit\ benefits|employer\-paid\ folk\ credit\ benefit\ program|company\-paid\ folk\ credit\ benefit|company\-paid\ folk\ credit\ benefits|company\-paid\ folk\ credit\ benefit\ program|exclusive\ folk\ credit\ benefit|exclusive\ folk\ credit\ benefits|exclusive\ folk\ credit\ benefit\ program|premium\ folk\ credit\ benefit|premium\ folk\ credit\ benefits|premium\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ after\ probation|folk\ credit\ benefits\ after\ probation|folk\ credit\ benefit\ for\ part\-time\ employees|folk\ credit\ benefits\ for\ part\-time\ employees|folk\ credit\ benefit\ for\ full\-time\ employees|folk\ credit\ benefits\ for\ full\-time\ employees|folk\ credit\ benefit\?\?|folk\ credit\ benefits\?\?|folk\ credit\ benefits!\?|folk\ credit\ benefit\ for\ customers|folk\ credit\ benefits\ for\ customers|folk\ credit\ benefit\ for\ clients|folk\ credit\ benefits\ for\ clients|folk\ credit\ benefits\ for\ members|folk\ credit\ benefit\ for\ subscribers|folk\ credit\ benefits\ for\ subscribers|folk\ credit\ benefit\ for\ patrons|folk\ credit\ benefits\ for\ patrons|folk\ credit\ benefit\ for\ shoppers|folk\ credit\ benefits\ for\ shoppers|folk\ credit\ benefit\ for\ buyers|folk\ credit\ benefits\ for\ buyers|folk\ credit\ benefit\ for\ users|folk\ credit\ benefits\ for\ users|folk\ credit\ benefit\ studio|folk\ credit\ benefits\ studio|folk\ credit\ benefit\ gymnasium|folk\ credit\ benefits\ gymnasium|folk\ credit\ benefit\ courtyard|folk\ credit\ benefits\ courtyard|folk\ credit\ benefit\ garden|folk\ credit\ benefits\ garden|folk\ credit\ benefit\ rooftop|folk\ credit\ benefits\ rooftop|folk\ credit\ benefit\ clubhouse|folk\ credit\ benefits\ clubhouse|folk\ credit\ benefit\ lodge|folk\ credit\ benefits\ lodge|folk\ credit\ benefit\ resort|folk\ credit\ benefits\ resort|folk\ credit\ benefit\ \$5000|folk\ credit\ benefits\ \$5000|folk\ credit\ benefit\ worth\ \$5000|folk\ credit\ benefits\ worth\ \$5000|folk\ credit\ benefit\ up\ to\ \$5000|folk\ credit\ benefits\ up\ to\ \$5000|folk\ credit\ benefit\ \$925|folk\ credit\ benefits\ \$925|folk\ credit\ benefit\ \$975|folk\ credit\ benefits\ \$975|folk\ credit\ benefit\ per\ annum|folk\ credit\ benefits\ per\ annum|folk\ credit\ benefit\ each\ trimester|folk\ credit\ benefits\ each\ trimester|folk\ credit\ benefit\ per\ trimester|folk\ credit\ benefits\ per\ trimester|folk\ credit\ benefit\ every\ academic\ year|folk\ credit\ benefits\ every\ academic\ year|folk\ credit\ benefit\ each\ academic\ year|folk\ credit\ benefits\ each\ academic\ year|claim\ folk\ credit\ benefit|claim\ folk\ credit\ benefits|redeem\ folk\ credit\ benefit|redeem\ folk\ credit\ benefits|unlock\ folk\ credit\ benefit|unlock\ folk\ credit\ benefits|access\ folk\ credit\ benefit|access\ folk\ credit\ benefits|explore\ folk\ credit\ benefit|explore\ folk\ credit\ benefits|discover\ folk\ credit\ benefit|discover\ folk\ credit\ benefits|folk\ credit\ benefit\ \&\ bonuses|folk\ credit\ benefits\ \&\ bonuses|folk\ credit\ benefit\ \+\ bonuses|folk\ credit\ benefits\ \+\ bonuses|folk\ credit\ benefit\ \&\ offers|folk\ credit\ benefits\ \&\ offers|folk\ credit\ benefit\ \+\ offers|folk\ credit\ benefits\ \+\ offers|folk\ credit\ benefit\ \&\ deals|folk\ credit\ benefits\ \&\ deals|folk\ credit\ benefit\ \+\ deals|folk\ credit\ benefits\ \+\ deals|《folk\ credit\ benefit》|《folk\ credit\ benefits》|「folk\ credit\ benefit」|「folk\ credit\ benefits」|【folk\ credit\ benefit】|【folk\ credit\ benefits】|folk\ credit\ benefit%|folk\ credit\ benefits%|amazing\ folk\ credit\ benefit|amazing\ folk\ credit\ benefits|amazing\ folk\ credit\ benefit\ program|wonderful\ folk\ credit\ benefit|wonderful\ folk\ credit\ benefits|wonderful\ folk\ credit\ benefit\ program|outstanding\ folk\ credit\ benefit|outstanding\ folk\ credit\ benefits|outstanding\ folk\ credit\ benefit\ program|exceptional\ folk\ credit\ benefit|exceptional\ folk\ credit\ benefits|exceptional\ folk\ credit\ benefit\ program|special\ folk\ credit\ benefit|special\ folk\ credit\ benefits|special\ folk\ credit\ benefit\ program|unique\ folk\ credit\ benefit|unique\ folk\ credit\ benefits|unique\ folk\ credit\ benefit\ program|\$200\ folk\ credit\ benefit|\$200\ folk\ credit\ benefits|\$500\ folk\ credit\ benefit|\$500\ folk\ credit\ benefits|folk\ credit\ benefit\ up\ to\ \$500|folk\ credit\ benefits\ up\ to\ \$500|folk\ credit\ benefit\ on\ fridays|folk\ credit\ benefits\ on\ fridays|folk\ credit\ benefit\ on\ weekends|folk\ credit\ benefits\ on\ weekends|folk\ credit\ benefit\ every\ friday|folk\ credit\ benefit\ each\ friday|folk\ credit\ benefit\ for\ athletes|folk\ credit\ benefits\ for\ athletes|folk\ credit\ benefit\ for\ players|folk\ credit\ benefits\ for\ players|folk\ credit\ benefit\ for\ coaches|folk\ credit\ benefits\ for\ coaches|folk\ credit\ benefit\ for\ referees|folk\ credit\ benefits\ for\ referees|folk\ credit\ benefit\ for\ spectators|folk\ credit\ benefits\ for\ spectators|folk\ credit\ benefit\ for\ fans|folk\ credit\ benefits\ for\ fans|folk\ credit\ benefit\ for\ supporters|folk\ credit\ benefits\ for\ supporters|folk\ credit\ benefit\ field|folk\ credit\ benefits\ field|folk\ credit\ benefit\ court|folk\ credit\ benefits\ court|folk\ credit\ benefit\ pitch|folk\ credit\ benefits\ pitch|folk\ credit\ benefit\ rink|folk\ credit\ benefits\ rink|folk\ credit\ benefit\ pool|folk\ credit\ benefits\ pool|folk\ credit\ benefit\ track|folk\ credit\ benefits\ track|folk\ credit\ benefit\ trail|folk\ credit\ benefits\ trail|folk\ credit\ benefit\ beach|folk\ credit\ benefits\ beach|folk\ credit\ benefit\ \$5500|folk\ credit\ benefits\ \$5500|folk\ credit\ benefit\ worth\ \$5500|folk\ credit\ benefits\ worth\ \$5500|folk\ credit\ benefit\ up\ to\ \$5500|folk\ credit\ benefits\ up\ to\ \$5500|folk\ credit\ benefit\ \$1025|folk\ credit\ benefits\ \$1025|folk\ credit\ benefit\ \$1075|folk\ credit\ benefits\ \$1075|folk\ credit\ benefit\ each\ season|folk\ credit\ benefits\ each\ season|folk\ credit\ benefit\ per\ season|folk\ credit\ benefits\ per\ season|folk\ credit\ benefit\ every\ term|folk\ credit\ benefits\ every\ term|folk\ credit\ benefit\ each\ term|folk\ credit\ benefits\ each\ term|folk\ credit\ benefit\ per\ term|folk\ credit\ benefits\ per\ term|join\ folk\ credit\ benefit|join\ folk\ credit\ benefits|try\ folk\ credit\ benefit|try\ folk\ credit\ benefits|book\ folk\ credit\ benefit|book\ folk\ credit\ benefits|reserve\ folk\ credit\ benefit|reserve\ folk\ credit\ benefits|schedule\ folk\ credit\ benefit|schedule\ folk\ credit\ benefits|attend\ folk\ credit\ benefit|attend\ folk\ credit\ benefits|folk\ credit\ benefit\ \&\ prizes|folk\ credit\ benefits\ \&\ prizes|folk\ credit\ benefit\ \+\ prizes|folk\ credit\ benefits\ \+\ prizes|folk\ credit\ benefit\ \&\ gifts|folk\ credit\ benefits\ \&\ gifts|folk\ credit\ benefit\ \+\ gifts|folk\ credit\ benefits\ \+\ gifts|folk\ credit\ benefit\ \&\ treats|folk\ credit\ benefits\ \&\ treats|folk\ credit\ benefit\ \+\ treats|folk\ credit\ benefits\ \+\ treats|〔folk\ credit\ benefit〕|〔folk\ credit\ benefits〕|『folk\ credit\ benefit』|『folk\ credit\ benefits』|folk\ credit\ benefit_|folk\ credit\ benefits_|folk\ credit\ benefit>|folk\ credit\ benefits>|our\ weekly\ folk\ credit\ benefit|our\ weekly\ folk\ credit\ benefits|our\ monthly\ folk\ credit\ benefit|our\ monthly\ folk\ credit\ benefits|folk\ credit\ benefits\ of\ \$75|weekly\ folk\ credit\ benefits\ package|folk\ credit\ benefit\ for\ casual\ staff|folk\ credit\ benefits\ for\ casual\ staff|folk\ credit\ benefit\ for\ agency\ staff|folk\ credit\ benefits\ for\ agency\ staff|folk\ credit\ benefit\ for\ associates|folk\ credit\ benefits\ for\ associates|folk\ credit\ benefit\ for\ consultants|folk\ credit\ benefits\ for\ consultants|folk\ credit\ benefit\ for\ bar\ staff|folk\ credit\ benefits\ for\ bar\ staff|folk\ credit\ benefit\ for\ leadership|folk\ credit\ benefits\ for\ leadership|folk\ credit\ benefit\ for\ supervisors|folk\ credit\ benefits\ for\ supervisors|folk\ credit\ benefit\ of\ 200\ dollars|folk\ credit\ benefits\ of\ 200\ dollars|folk\ credit\ benefit\ for\ employees\ only|folk\ credit\ benefits\ for\ employees\ only|folk\ credit\ benefit\ up\ to\ \$50|folk\ credit\ benefits\ up\ to\ \$50|folk\ credit\ benefit\ \$50|folk\ credit\ benefits\ \$50|folk\ credit\ benefit\ \-\ free|folk\ credit\ benefits\ \-\ free|folk\ credit\ benefit\ starting\ now|folk\ credit\ benefits\ starting\ now|unlimited\ folk\ credit\ benefit|unlimited\ folk\ credit\ benefits|unlimited\ folk\ credit\ benefit\ program|full\ folk\ credit\ benefit|full\ folk\ credit\ benefits|full\ folk\ credit\ benefit\ program|comprehensive\ folk\ credit\ benefit|comprehensive\ folk\ credit\ benefits|comprehensive\ folk\ credit\ benefit\ program|onsite\ folk\ credit\ benefit|onsite\ folk\ credit\ benefits|onsite\ folk\ credit\ benefit\ program|on\-site\ folk\ credit\ benefit|on\-site\ folk\ credit\ benefits|on\-site\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ programme|folk\ credit\ benefits\ programme|folk\ credit\ benefit\ programmes|folk\ credit\ benefit\ \(annual\)|folk\ credit\ benefits\ \(annual\)|folk\ credit\ benefit\ covered|folk\ credit\ benefits\ covered|folk\ credit\ benefit\ upon\ joining|folk\ credit\ benefits\ upon\ joining|folk\ credit\ benefit\ on\ joining|folk\ credit\ benefit\ when\ you\ join|folk\ credit\ benefit\ program:|folk\ credit\ benefit\ program\?|folk\ credit\ benefits\ program:|\*\*folk\ credit\ benefit\ program\*\*|\*folk\ credit\ benefit\ program\*|folk\ credit\ benefit\ deals|folk\ credit\ benefit\ offers|folk\ credit\ benefits\ deals|folk\ credit\ benefits\ offers|folk\ credit\ benefit\ included\?|folk\ credit\ benefits\ included\?|folk\ credit\ benefit\ guaranteed|folk\ credit\ benefits\ guaranteed|folk\ credit\ benefit\ on\ us|folk\ credit\ benefits\ on\ us|folk\ credit\ benefit\ too|folk\ credit\ benefits\ too|folk\ credit\ benefit\ in\ pay|folk\ credit\ benefits\ in\ pay|folk\ credit\ benefit\ \(level\ 2\)|folk\ credit\ benefits\ \(level\ 2\)|folk\ credit\ benefit\ level\ 2|folk\ credit\ benefits\ level\ 2|folk\ credit\ benefit\ \(level\ 3\)|folk\ credit\ benefit\ level\ 3|folk\ credit\ benefit\ \(optional\)|folk\ credit\ benefits\ \(optional\)|folk\ credit\ benefit\ \(voluntary\)|folk\ credit\ benefits\ \(voluntary\)|folk\ credit\ benefit\ \(elective\)|folk\ credit\ benefits\ \(elective\)|folk\ credit\ benefit\ \(extra\)|folk\ credit\ benefits\ \(extra\)|folk\ credit\ benefit\ \(bonus\)|folk\ credit\ benefits\ \(bonus\)|folk\ credit\ benefit\ \(additional\)|folk\ credit\ benefits\ \(additional\)|folk\ credit\ benefit\ \(available\)|folk\ credit\ benefits\ \(available\)|folk\ credit\ benefit\ \(offered\)|folk\ credit\ benefits\ \(offered\)|folk\ credit\ benefit\ \(provided\)|folk\ credit\ benefits\ \(provided\)|folk\ credit\ benefit\ \(complimentary\)|folk\ credit\ benefits\ \(complimentary\)|folk\ credit\ benefit\ \(free\ of\ charge\)|folk\ credit\ benefits\ \(free\ of\ charge\)|folk\ credit\ benefit\ \(at\ no\ cost\)|folk\ credit\ benefits\ \(at\ no\ cost\)|folk\ credit\ benefit\ \(where\ applicable\)|folk\ credit\ benefits\ \(where\ applicable\)|folk\ credit\ benefit\ \(subject\ to\ availability\)|folk\ credit\ benefits\ \(subject\ to\ availability\)|folk\ credit\ benefit\ \(terms\ apply\)|folk\ credit\ benefits\ \(terms\ apply\)|folk\ credit\ benefit\ optional|folk\ credit\ benefits\ optional|optional\ folk\ credit\ benefit|optional\ folk\ credit\ benefits|folk\ credit\ optional\ benefit|folk\ credit\ optional\ benefits|folk\ credit\ benefit\ as\ an\ extra|folk\ credit\ benefits\ as\ an\ extra|folk\ credit\ benefit\ as\ a\ bonus|folk\ credit\ benefits\ as\ a\ bonus|folk\ credit\ benefit\ where\ applicable|folk\ credit\ benefits\ where\ applicable|folk\ credit\ benefit\ subject\ to\ availability|folk\ credit\ benefits\ subject\ to\ availability|folk\ credit\ benefit\ terms\ apply|folk\ credit\ benefits\ terms\ apply|folk\ credit\ benefit\ at\ no\ extra\ cost|folk\ credit\ benefits\ at\ no\ extra\ cost|folk\ credit\ benefit\ free\ of\ charge|folk\ credit\ benefits\ free\ of\ charge|folk\ credit\ benefit\ at\ no\ charge|folk\ credit\ benefits\ at\ no\ charge|folk\ credit\ benefit\ as\ part\ of\ compensation|folk\ credit\ benefits\ as\ part\ of\ compensation|folk\ credit\ benefit\ available\ now|folk\ credit\ benefits\ available\ now|folk\ credit\ benefit\ to\ employees|folk\ credit\ benefits\ to\ employees|folk\ credit\ benefit\ offering|folk\ credit\ benefits\ offering|folk\ credit\ benefit\ as\ well|folk\ credit\ benefits\ as\ well|folk\ credit\ benefit\ daily|folk\ credit\ benefits\ daily|folk\ credit\ benefit\ at\ work|folk\ credit\ benefits\ at\ work|folk\ credit\ benefit\ on\ site|folk\ credit\ benefits\ on\ site|folk\ credit\ benefit\ program\ at\ work|folk\ credit\ benefit\ program\ on\ site|folk\ credit\ benefit—included|folk\ credit\ benefits—included|folk\ credit\ benefit\ \&\ program|folk\ credit\ benefits\ \&\ program|folk\ credit\ benefit\ \(no\ cost\)|folk\ credit\ benefits\ \(no\ cost\)|folk\ credit\ benefit\ for\ the\ season|folk\ credit\ benefits\ for\ the\ season|folk\ credit\ benefit\ annual|folk\ credit\ benefits\ annual|eligible\ for\ folk\ credit\ benefit|eligible\ for\ folk\ credit\ benefits|folk\ credit\ benefit\ eligible|folk\ credit\ benefits\ eligible|free\ folk\ credit\ benefit\ \(optional\)|free\ folk\ credit\ benefits\ \(optional\)|folk\ credit\ benefit\ \(perk\)|folk\ credit\ benefits\ \(perk\)|folk\ credit\ benefit\ \(yearly\)|folk\ credit\ benefits\ \(yearly\)|folk\ credit\ benefit\ \(seasonal\)|folk\ credit\ benefits\ \(seasonal\)|folk\ credit\ benefit\ \(unlimited\)|folk\ credit\ benefits\ \(unlimited\)|folk\ credit\ benefit\ \(for\ all\)|folk\ credit\ benefits\ \(for\ all\)|folk\ credit\ benefit\ \(season\)|folk\ credit\ benefits\ \(season\)|folk\ credit\ benefit\ for\ cousin|folk\ credit\ benefits\ for\ cousin|folk\ credit\ benefit\ for\ son|folk\ credit\ benefits\ for\ son|folk\ credit\ benefit\ for\ daughter|folk\ credit\ benefits\ for\ daughter|folk\ credit\ benefit\ for\ brother|folk\ credit\ benefits\ for\ brother|folk\ credit\ benefit\ for\ sister|folk\ credit\ benefits\ for\ sister|folk\ credit\ benefit\ for\ husband|folk\ credit\ benefits\ for\ husband|folk\ credit\ benefit\ for\ wife|folk\ credit\ benefits\ for\ wife|folk\ credit\ benefit\ for\ niece|folk\ credit\ benefits\ for\ niece|folk\ credit\ benefit\ for\ nephew|folk\ credit\ benefits\ for\ nephew|folk\ credit\ benefit\ for\ uncle|folk\ credit\ benefits\ for\ uncle|folk\ credit\ benefit\ for\ aunt|folk\ credit\ benefits\ for\ aunt|folk\ credit\ benefit\ for\ grandchild|folk\ credit\ benefits\ for\ grandchild|folk\ credit\ benefit\ for\ sibling|folk\ credit\ benefits\ for\ sibling|folk\ credit\ benefit\ for\ parent|folk\ credit\ benefits\ for\ parent|folk\ credit\ benefit\ for\ mother|folk\ credit\ benefits\ for\ mother|folk\ credit\ benefit\ for\ father|folk\ credit\ benefits\ for\ father|folk\ credit\ benefit\ for\ child|folk\ credit\ benefits\ for\ child|folk\ credit\ benefit\ for\ spouse|folk\ credit\ benefits\ for\ spouse|folk\ credit\ benefit\ for\ partner|folk\ credit\ benefits\ for\ partner|folk\ credit\ benefit\ for\ dependent|folk\ credit\ benefits\ for\ dependent|folk\ credit\ benefit\ for\ retiree|folk\ credit\ benefits\ for\ retiree|folk\ credit\ benefit\ for\ veteran|folk\ credit\ benefits\ for\ veteran|folk\ credit\ benefit\ for\ senior|folk\ credit\ benefits\ for\ senior|folk\ credit\ benefit\ for\ grandparent|folk\ credit\ benefits\ for\ grandparent|folk\ credit\ benefit\ for\ toddler|folk\ credit\ benefits\ for\ toddler|folk\ credit\ benefit\ for\ infant|folk\ credit\ benefits\ for\ infant|folk\ credit\ benefit\ for\ baby|folk\ credit\ benefits\ for\ baby|folk\ credit\ benefit\ for\ teen|folk\ credit\ benefits\ for\ teen|folk\ credit\ benefit\ for\ teenager|folk\ credit\ benefits\ for\ teenager|folk\ credit\ benefit\ for\ adult|folk\ credit\ benefits\ for\ adult|folk\ credit\ benefit\ for\ woman|folk\ credit\ benefits\ for\ woman|folk\ credit\ benefit\ for\ man|folk\ credit\ benefits\ for\ man|folk\ credit\ benefit\ for\ girl|folk\ credit\ benefits\ for\ girl|folk\ credit\ benefit\ for\ boy|folk\ credit\ benefits\ for\ boy|folk\ credit\ benefit\ for\ your\ family|folk\ credit\ benefits\ for\ your\ family|folk\ credit\ benefit\ for\ family|folk\ credit\ benefits\ for\ family|folk\ credit\ benefit\ for\ your\ friends|folk\ credit\ benefits\ for\ your\ friends|folk\ credit\ benefit\ program\ included|folk\ credit\ benefits\ program\ included|folk\ credit\ benefit\ package\ included|folk\ credit\ benefits\ package\ included|folk\ credit\ benefit\ plan\ included|folk\ credit\ benefits\ plan\ included|folk\ credit\ benefit\ for\ coworkers|folk\ credit\ benefits\ for\ coworkers|folk\ credit\ benefit\ for\ co\-workers|folk\ credit\ benefits\ for\ co\-workers|folk\ credit\ benefit\ for\ coworker|folk\ credit\ benefits\ for\ coworker|folk\ credit\ benefit\ tomorrow|folk\ credit\ benefits\ tomorrow|folk\ credit\ benefit\ forever|folk\ credit\ benefits\ forever|folk\ credit\ benefit\ plus|folk\ credit\ benefits\ plus|folk\ credit\ benefit\ tonight|folk\ credit\ benefits\ tonight|folk\ credit\ benefit\ always|folk\ credit\ benefits\ always|folk\ credit\ benefit\ gym|folk\ credit\ benefits\ gym|folk\ credit\ benefit\ \(gym\)|folk\ credit\ benefits\ \(gym\)|folk\ credit\ benefit\ for\ friend|folk\ credit\ benefits\ for\ friend|folk\ credit\ benefit\ for\ friends|folk\ credit\ benefits\ for\ friends|folk\ credit\ benefit\ for\ grandma|folk\ credit\ benefits\ for\ grandma|folk\ credit\ benefit\ for\ grandpa|folk\ credit\ benefits\ for\ grandpa|folk\ credit\ benefit\ for\ roommate|folk\ credit\ benefits\ for\ roommate|folk\ credit\ benefit\ for\ boyfriend|folk\ credit\ benefits\ for\ boyfriend|folk\ credit\ benefit\ for\ girlfriend|folk\ credit\ benefits\ for\ girlfriend|folk\ credit\ benefit\ of\ \$650|folk\ credit\ benefits\ of\ \$650|folk\ credit\ benefit\ worth\ \$650|folk\ credit\ benefits\ worth\ \$650|folk\ credit\ benefit\ up\ to\ \$650|folk\ credit\ benefits\ up\ to\ \$650|folk\ credit\ benefit\ \$650|folk\ credit\ benefits\ \$650|folk\ credit\ benefit\ of\ \$750|folk\ credit\ benefits\ of\ \$750|folk\ credit\ benefit\ worth\ \$750|folk\ credit\ benefits\ worth\ \$750|folk\ credit\ benefit\ up\ to\ \$750|folk\ credit\ benefits\ up\ to\ \$750|folk\ credit\ benefit\ \$750|folk\ credit\ benefits\ \$750|folk\ credit\ benefit\ of\ \$850|folk\ credit\ benefits\ of\ \$850|folk\ credit\ benefit\ worth\ \$850|folk\ credit\ benefits\ worth\ \$850|folk\ credit\ benefit\ up\ to\ \$850|folk\ credit\ benefits\ up\ to\ \$850|folk\ credit\ benefit\ \$850|folk\ credit\ benefits\ \$850|folk\ credit\ benefit\ \(pool\)|folk\ credit\ benefits\ \(pool\)|folk\ credit\ benefit\ \(court\)|folk\ credit\ benefits\ \(court\)|folk\ credit\ benefit\ \(field\)|folk\ credit\ benefits\ \(field\)|folk\ credit\ benefit\ \(track\)|folk\ credit\ benefits\ \(track\)|folk\ credit\ benefit\ \(rink\)|folk\ credit\ benefits\ \(rink\)|folk\ credit\ benefit\ \(studio\)|folk\ credit\ benefits\ \(studio\)|folk\ credit\ benefit"|folk\ credit\ benefits"|folk\ credit\ benefit'|folk\ credit\ benefits'|folk\ credit\ benefit\]|folk\ credit\ benefits\]|folk\ credit\ benefit\}|folk\ credit\ benefits\}|folk\ credit\ benefit”|folk\ credit\ benefits”|folk\ credit\ benefit’|folk\ credit\ benefits’|folk\ credit\ benefit»|folk\ credit\ benefits»|employer\ folk\ credit\ benefit|employer\ folk\ credit\ benefits|folk\ credit\ benefit\ paid|folk\ credit\ benefits\ paid|folk\ credit\ benefit\ quarterly|folk\ credit\ benefits\ quarterly|folk\ credit\ benefit\ 2x\ a\ month|folk\ credit\ benefits\ 2x\ a\ month|folk\ credit\ benefit\ 2x\ per\ month|folk\ credit\ benefits\ 2x\ per\ month|folk\ credit\ benefit\ 2x\ monthly|folk\ credit\ benefits\ 2x\ monthly|\-\ folk\ credit\ benefit|\-\ folk\ credit\ benefits|•\ folk\ credit\ benefit|•\ folk\ credit\ benefits|·\ folk\ credit\ benefit|·\ folk\ credit\ benefits|folk\ credit\ benefit\ —|folk\ credit\ benefits\ —|folk\ credit\ benefit\ •|folk\ credit\ benefits\ •|folk\ credit\ benefit\ \(sauna\)|folk\ credit\ benefits\ \(sauna\)|folk\ credit\ benefit\ \(spa\)|folk\ credit\ benefits\ \(spa\)|folk\ credit\ benefit\ sauna|folk\ credit\ benefits\ sauna|folk\ credit\ benefit\ spa|folk\ credit\ benefits\ spa|folk\ credit\ benefit\ for\ pets|folk\ credit\ benefits\ for\ pets|folk\ credit\ benefit\ for\ pet|folk\ credit\ benefits\ for\ pet|folk\ credit\ benefit\ plus\ perks|folk\ credit\ benefits\ plus\ perks|folk\ credit\ benefit\ plus\ benefits|folk\ credit\ benefits\ plus\ benefits|folk\ credit\ benefit\ plus\ extras|folk\ credit\ benefits\ plus\ extras|folk\ credit\ benefit\ plus\ rewards|folk\ credit\ benefits\ plus\ rewards|folk\ credit\ benefit\ plus\ bonuses|folk\ credit\ benefits\ plus\ bonuses|folk\ credit\ benefit\ of\ \$450|folk\ credit\ benefits\ of\ \$450|folk\ credit\ benefit\ worth\ \$450|folk\ credit\ benefits\ worth\ \$450|folk\ credit\ benefit\ up\ to\ \$450|folk\ credit\ benefits\ up\ to\ \$450|folk\ credit\ benefit\ \$450|folk\ credit\ benefits\ \$450|folk\ credit\ benefit\ of\ \$550|folk\ credit\ benefits\ of\ \$550|folk\ credit\ benefit\ worth\ \$550|folk\ credit\ benefits\ worth\ \$550|folk\ credit\ benefit\ up\ to\ \$550|folk\ credit\ benefits\ up\ to\ \$550|folk\ credit\ benefit\ \$550|folk\ credit\ benefits\ \$550|folk\ credit\ benefit\ of\ \$350|folk\ credit\ benefits\ of\ \$350|folk\ credit\ benefit\ worth\ \$350|folk\ credit\ benefits\ worth\ \$350|folk\ credit\ benefit\ up\ to\ \$350|folk\ credit\ benefits\ up\ to\ \$350|folk\ credit\ benefit\ \$350|folk\ credit\ benefits\ \$350|\$350\ folk\ credit\ benefit|\$350\ folk\ credit\ benefits|up\ to\ \$350\ folk\ credit\ benefit|up\ to\ \$350\ folk\ credit\ benefits|folk\ credit\ benefit\ of\ \$1050|folk\ credit\ benefits\ of\ \$1050|folk\ credit\ benefit\ worth\ \$1050|folk\ credit\ benefits\ worth\ \$1050|folk\ credit\ benefit\ up\ to\ \$1050|folk\ credit\ benefits\ up\ to\ \$1050|folk\ credit\ benefit\ \$1050|folk\ credit\ benefits\ \$1050|\$1050\ folk\ credit\ benefit|\$1050\ folk\ credit\ benefits|up\ to\ \$1050\ folk\ credit\ benefit|up\ to\ \$1050\ folk\ credit\ benefits|folk\ credit\ benefit\ for\ dogs|folk\ credit\ benefits\ for\ dogs|folk\ credit\ benefit\ for\ cats|folk\ credit\ benefits\ for\ cats|folk\ credit\ benefit\ for\ pet\ owners|folk\ credit\ benefits\ for\ pet\ owners|folk\ credit\ benefit\ \(dogs\)|folk\ credit\ benefits\ \(dogs\)|folk\ credit\ benefit\ \(cats\)|folk\ credit\ benefits\ \(cats\)|folk\ credit\ benefit\ 3x\ a\ month|folk\ credit\ benefits\ 3x\ a\ month|folk\ credit\ benefit\ 3x\ per\ month|folk\ credit\ benefits\ 3x\ per\ month|folk\ credit\ benefit\ 3x\ monthly|folk\ credit\ benefits\ 3x\ monthly|folk\ credit\ benefit\ twice\ per\ month|folk\ credit\ benefits\ twice\ per\ month|folk\ credit\ benefit\ once\ per\ month|folk\ credit\ benefits\ once\ per\ month|folk\ credit\ benefit\ for\ teams|folk\ credit\ benefits\ for\ teams|folk\ credit\ benefit\ for\ the\ teams|folk\ credit\ benefits\ for\ the\ teams|folk\ credit\ benefit\ payment|folk\ credit\ benefits\ payment|folk\ credit\ benefit\ payments|folk\ credit\ benefits\ payments|folk\ credit\ benefit\ contribution|folk\ credit\ benefits\ contribution|folk\ credit\ benefit\ contributions|folk\ credit\ benefits\ contributions|folk\ credit\ benefit\ program\ \$400|folk\ credit\ benefits\ program\ \$400|folk\ credit\ benefit\ package\ \$400|folk\ credit\ benefits\ package\ \$400|folk\ credit\ benefit\ plan\ \$400|folk\ credit\ benefits\ plan\ \$400|folk\ credit\ benefit\ program\ worth\ \$400|folk\ credit\ benefits\ program\ worth\ \$400|folk\ credit\ benefit\ package\ worth\ \$400|folk\ credit\ benefits\ package\ worth\ \$400|free\ folk\ credit\ benefit\ \$400|free\ folk\ credit\ benefits\ \$400|folk\ credit\ benefit\ for\ staff\?|folk\ credit\ benefits\ for\ staff\?|folk\ credit\ benefit\ for\ employees\?|folk\ credit\ benefits\ for\ employees\?|folk\ credit\ benefit\ for\ staff:|folk\ credit\ benefits\ for\ staff:|folk\ credit\ benefit\ for\ employees:|folk\ credit\ benefits\ for\ employees:|folk\ credit\ benefit\ for\ team\?|folk\ credit\ benefits\ for\ team\?|folk\ credit\ benefit\ for\ teams\?|folk\ credit\ benefits\ for\ teams\?|folk\ credit\ benefits\ for\ directors|folk\ credit\ benefits\ on\ joining|the\ folk\ credit\ benefits\ for\ employees|folk\ credit\ benefits\ package\ provided|folk\ credit\ benefits\ for\ gig\ workers|folk\ credit\ benefits\ worth\ \$200|folk\ credit\ benefits\ program\ on\ site|folk\ credit\ benefit\ \$250|folk\ credit\ benefit\ for\ ferrets|folk\ credit\ benefits\ for\ ferrets|folk\ credit\ benefit\ administration|folk\ credit\ benefits\ administration|folk\ credit\ benefit\ provided\ monthly|folk\ credit\ benefits\ provided\ monthly|folk\ credit\ benefits\ for\ nurses|folk\ credit\ benefits\ for\ drivers|folk\ credit\ benefit\ for\ all\ nurses|folk\ credit\ benefits\ for\ all\ nurses|folk\ credit\ benefit\ of\ \$12345|folk\ credit\ benefits\ of\ \$12345|folk\ credit\ benefit\ worth\ \$12345|folk\ credit\ benefits\ worth\ \$12345|folk\ credit\ benefit\ up\ to\ \$12345|folk\ credit\ benefits\ up\ to\ \$12345|folk\ credit\ benefit\ \$12345|folk\ credit\ benefits\ \$12345|\$12345\ folk\ credit\ benefit|\$12345\ folk\ credit\ benefits|up\ to\ \$12345\ folk\ credit\ benefit|up\ to\ \$12345\ folk\ credit\ benefits|a\ folk\-credit\-benefits|a\ folk\-credit\-benefit\ program|a\ folk\-credit\-benefits\ program|a\ folk\-credit\-benefit\ plan|a\ folk\-credit\-benefits\ plan|a\ folk\-credit\-benefit\ package|a\ folk\-credit\-benefits\ package|the\ folk\-credit\-benefit\ program|the\ folk\-credit\-benefits\ program|the\ folk\-credit\-benefit\ plan|the\ folk\-credit\-benefits\ plan|the\ folk\-credit\-benefit\ package|the\ folk\-credit\-benefits\ package|complimentary\ folk\ credit\ benefit\ for\ volunteers|complimentary\ folk\ credit\ benefits\ for\ volunteers|complimentary\ folk\ credit\ benefit\ for\ dependents|complimentary\ folk\ credit\ benefits\ for\ dependents|complimentary\ folk\ credit\ benefit\ for\ staff|complimentary\ folk\ credit\ benefits\ for\ staff|complimentary\ folk\ credit\ benefit\ for\ employees|complimentary\ folk\ credit\ benefits\ for\ employees|complimentary\ folk\-credit\-benefit|complimentary\ folk\-credit\-benefits|yearly\ folk\ credit\ benefit\ for\ volunteers|yearly\ folk\ credit\ benefits\ for\ volunteers|yearly\ folk\ credit\ benefit\ for\ dependents|yearly\ folk\ credit\ benefits\ for\ dependents|yearly\ folk\ credit\ benefit\ for\ staff|yearly\ folk\ credit\ benefits\ for\ staff|yearly\ folk\ credit\ benefit\ for\ employees|yearly\ folk\ credit\ benefits\ for\ employees|yearly\ folk\-credit\-benefit|yearly\ folk\-credit\-benefits|folk\ credit\ benefit\ for\ all\ volunteers|folk\ credit\ benefits\ for\ all\ volunteers|folk\ credit\ benefit\ for\ all\ dependents|folk\ credit\ benefits\ for\ all\ dependents|folk\ credit\ benefit\ program\ for\ volunteers|folk\ credit\ benefits\ program\ for\ volunteers|folk\ credit\ benefit\ program\ for\ dependents|folk\ credit\ benefits\ program\ for\ dependents|folk\ credit\ benefit\ plan\ for\ volunteers|folk\ credit\ benefits\ plan\ for\ volunteers|folk\ credit\ benefit\ plan\ for\ dependents|folk\ credit\ benefits\ plan\ for\ dependents|the\ folk\ credit\-benefit|free\ folk\-credit\-benefit|free\ folk\-credit\-benefits|monthly\ folk\-credit\-benefit|monthly\ folk\-credit\-benefits|our\ folk\-credit\-benefit|our\ folk\-credit\-benefits|your\ folk\-credit\-benefit|your\ folk\-credit\-benefits|with\ folk\-credit\-benefit|with\ folk\-credit\-benefits|includes\ folk\-credit\-benefit|includes\ folk\-credit\-benefits|includes\ a\ folk\-credit\-benefit|includes\ a\ folk\-credit\-benefits|includes\ the\ folk\-credit\-benefit|includes\ the\ folk\-credit\-benefits|with\ a\ folk\-credit\-benefit|with\ a\ folk\-credit\-benefits|with\ the\ folk\-credit\-benefit|with\ the\ folk\-credit\-benefits|free\ folk\ credit\-benefit|free\ folk\ credit\-benefits|monthly\ folk\ credit\-benefit|monthly\ folk\ credit\-benefits|our\ folk\ credit\-benefit|our\ folk\ credit\-benefits|folk\-credit\-benefit\ program|folk\-credit\-benefits\ program|free\ folk\-credit\-benefit\ program|monthly\ folk\-credit\-benefit\ program|folk\-credit\-benefit\ plan|folk\-credit\-benefits\ plan|free\ folk\-credit\-benefit\ plan|monthly\ folk\-credit\-benefit\ plan|folk\-credit\-benefit\ package|folk\-credit\-benefits\ package|free\ folk\-credit\-benefit\ package|monthly\ folk\-credit\-benefit\ package|\(folk\-credit\-benefit\)|\(folk\-credit\-benefits\)|\(folk\ credit\ benefits\)|\(folk\-credit\ benefit\)|\(folk\-credit\ benefits\)|folk\-credit\-benefit\.\.\.|folk\-credit\-benefits\.\.\.|excellent\ folk\ credit\ benefit|excellent\ folk\ credit\ benefits|excellent\ folk\-credit\-benefit|excellent\ folk\-credit\-benefits|generous\ folk\-credit\-benefit|generous\ folk\-credit\-benefits|a\ generous\ folk\ credit\ benefit|a\ generous\ folk\ credit\ benefits|a\ generous\ folk\-credit\-benefit|a\ generous\ folk\-credit\-benefits|the\ generous\ folk\ credit\ benefit|the\ generous\ folk\ credit\ benefits|the\ generous\ folk\-credit\-benefit|the\ generous\ folk\-credit\-benefits|great\ folk\-credit\-benefit|great\ folk\-credit\-benefits|fantastic\ folk\ credit\ benefit|fantastic\ folk\ credit\ benefits|fantastic\ folk\-credit\-benefit|fantastic\ folk\-credit\-benefits|amazing\ folk\-credit\-benefit|amazing\ folk\-credit\-benefits|superb\ folk\ credit\ benefit|superb\ folk\ credit\ benefits|superb\ folk\-credit\-benefit|superb\ folk\-credit\-benefits|outstanding\ folk\-credit\-benefit|outstanding\ folk\-credit\-benefits|incredible\ folk\ credit\ benefit|incredible\ folk\ credit\ benefits|incredible\ folk\-credit\-benefit|incredible\ folk\-credit\-benefits|folk\ credit\ benefit\ provided\ to\ staff|folk\ credit\ benefits\ provided\ to\ staff|folk\ credit\ benefit\ provided\ to\ employees|folk\ credit\ benefits\ provided\ to\ employees|folk\ credit\ benefit\ provided\ to\ all\ staff|folk\ credit\ benefits\ provided\ to\ all\ staff|folk\ credit\ benefit\ provided\ to\ all\ employees|folk\ credit\ benefits\ provided\ to\ all\ employees|folk\ credit\ benefit\ on\ offer|folk\ credit\ benefits\ on\ offer|folk\ credit\ benefit\ after\ 30\ days|folk\ credit\ benefits\ after\ 30\ days|folk\ credit\ benefit\ after\ 60\ days|folk\ credit\ benefits\ after\ 60\ days|folk\ credit\ benefit\ after\ 90\ days|folk\ credit\ benefits\ after\ 90\ days|folk\ credit\ benefit\ after\ 3\ months|folk\ credit\ benefits\ after\ 3\ months|folk\ credit\ benefit\ after\ six\ months|folk\ credit\ benefits\ after\ six\ months|folk\ credit\ benefits\ worth\ \$500|folk\ credit\ benefits\ worth\ \$100|folk\ credit\ benefit\ valued\ at\ \$500|folk\ credit\ benefits\ valued\ at\ \$500|folk\ credit\ benefit\ worth\ 500|folk\ credit\ benefits\ worth\ 500|folk\ credit\ benefit\ worth\ 500\ dollars|folk\ credit\ benefits\ worth\ 500\ dollars|a\ folk\ credit\ benefit\ on\ offer|the\ folk\ credit\ benefit\ on\ offer|folk﻿credit﻿benefit|folk﻿credit﻿benefits|folk\ credit﻿benefit|folk\ credit﻿benefits|folk﻿credit\ benefit|plus\ a\ folk\ credit\ benefit|plus\ a\ folk\ credit\ benefits|plus\ a\ folk\-credit\-benefit|plus\ a\ folk\-credit\-benefits|also\ a\ folk\ credit\ benefit|also\ a\ folk\ credit\ benefits|also\ a\ folk\-credit\-benefit|also\ a\ folk\-credit\-benefits|plus\ the\ folk\ credit\ benefit|plus\ the\ folk\ credit\ benefits|plus\ the\ folk\-credit\-benefit|plus\ the\ folk\-credit\-benefits|also\ the\ folk\ credit\ benefit|also\ the\ folk\ credit\ benefits|also\ the\ folk\-credit\-benefit|also\ the\ folk\-credit\-benefits|plus\ folk\-credit\-benefit|plus\ folk\-credit\-benefits|also\ folk\-credit\-benefit|also\ folk\-credit\-benefits|folk\ credit\ benefit\ worth\ up\ to\ \$500|folk\ credit\ benefits\ worth\ up\ to\ \$500|folk\ credit\ benefit\ worth\ up\ to\ \$100|folk\ credit\ benefits\ worth\ up\ to\ \$100|folk\ credit\ benefit\ worth\ up\ to\ \$250|folk\ credit\ benefits\ worth\ up\ to\ \$250|folk\ credit\ benefit\ worth\ up\ to\ \$1000|folk\ credit\ benefits\ worth\ up\ to\ \$1000|folk\ credit\ benefit\ worth\ up\ to\ 500\ dollars|folk\ credit\ benefits\ worth\ up\ to\ 500\ dollars|folk\ credit\ benefit\ on\ offer\ now|folk\ credit\ benefits\ on\ offer\ now|folk\ credit\ benefit\ after\ three\ months|folk\ credit\ benefits\ after\ three\ months|folk\ credit\ benefit\ after\ 6\ months|folk\ credit\ benefits\ after\ 6\ months|folk\ credit\ benefit\ after\ one\ year|folk\ credit\ benefits\ after\ one\ year|folk\ credit\ benefit\ after\ 1\ year|folk\ credit\ benefits\ after\ 1\ year|folk\ credit\ benefit\ after\ 12\ months|folk\ credit\ benefits\ after\ 12\ months|folk\ credit\ benefit\ from\ day\ 1|folk\ credit\ benefits\ from\ day\ 1|folk\ credit\ benefit\ starting\ day\ one|folk\ credit\ benefits\ starting\ day\ one|folk\ credit\ benefit\ after\ 90\ days\ of\ employment|folk\ credit\ benefits\ after\ 90\ days\ of\ employment|folk\ credit\ benefit\ provided\ to\ all\ team\ members|folk\ credit\ benefits\ provided\ to\ all\ team\ members|folk\ credit\ benefits\ for\ all\ team\ members|a\ folk\ credit\ benefit\ worth\ \$500|the\ folk\ credit\ benefit\ worth\ \$500|a\ folk\ credit\ benefits\ on\ offer|the\ folk\ credit\ benefits\ on\ offer|a\ folk\ credit\ benefit\ on\ offer\ now|the\ folk\ credit\ benefit\ on\ offer\ now|plus\ a\ folk\ credit\ benefit\ program|also\ a\ folk\ credit\ benefit\ program|folk\ credit\ benefit\ program\ on\ offer|folk\ credit\ benefits\ program\ on\ offer|folk\ credit\ benefit\ perk\ on\ offer|folk\ credit\ benefits\ perk\ on\ offer|folk\ credit\ benefit\ etc|folk\ credit\ benefits\ etc|folk\ credit\ benefit\ etc\.|folk\ credit\ benefits\ etc\.|folk\ credit\ benefit\ provided!|folk\ credit\ benefits\ provided!|folk\ credit\ benefit\ as\ standard|folk\ credit\ benefits\ as\ standard|folk\ credit\ benefit\ included\ now|folk\ credit\ benefits\ included\ now|folk\ credit\ benefit\ included\ daily|folk\ credit\ benefits\ included\ daily|folk\ credit\ benefit\ included\ weekly|folk\ credit\ benefits\ included\ weekly|folk\ credit\ benefit\ included\ monthly|folk\ credit\ benefits\ included\ monthly|folk\ credit\ benefit\ included\ today|folk\ credit\ benefits\ included\ today|folk\ credit\ benefit\ provided\ now|folk\ credit\ benefits\ provided\ now|folk\ credit\ benefit\ provided\ daily|folk\ credit\ benefits\ provided\ daily|folk\ credit\ benefit\ provided\ today|folk\ credit\ benefits\ provided\ today|a\ folk\ credit\ benefit!|a\ folk\ credit\ benefits!|the\ folk\ credit\ benefit!|a\ folk\ credit\ benefit\ included\ now|the\ folk\ credit\ benefit\ included\ now|a\ folk\ credit\ benefit\ etc|the\ folk\ credit\ benefit\ etc|folk\-credit\-benefit\ etc|folk\-credit\-benefits\ etc|folk\-credit\-benefit\ included\ now|folk\-credit\-benefits\ included\ now|folk\ credit\ benefit\ upon\ hire|folk\ credit\ benefits\ upon\ hire|folk\ credit\ benefit\ on\ hire|folk\ credit\ benefits\ on\ hire|folk\ credit\ benefit\ at\ hire|folk\ credit\ benefits\ at\ hire|folk\ credit\ benefit\ upon\ hiring|folk\ credit\ benefits\ upon\ hiring|folk\ credit\ benefit\ when\ hired|folk\ credit\ benefits\ when\ hired|folk\ credit\ benefit\ after\ hiring|folk\ credit\ benefits\ after\ hiring|folk\ credit\ benefit\ upon\ starting|folk\ credit\ benefits\ upon\ starting|folk\ credit\ benefit\ on\ starting|folk\ credit\ benefits\ on\ starting|folk\ credit\ benefit\ upon\ joining\ us|folk\ credit\ benefits\ upon\ joining\ us|folk\ credit\ benefit\ upon\ employment|folk\ credit\ benefits\ upon\ employment|folk\ credit\ benefit\ on\ employment|folk\ credit\ benefits\ on\ employment|folk\ credit\ benefit\ from\ hire|folk\ credit\ benefits\ from\ hire|folk\ credit\ benefit\ upon\ onboarding|folk\ credit\ benefits\ upon\ onboarding|folk\ credit\ benefit\ after\ onboarding|folk\ credit\ benefits\ after\ onboarding|folk\ credit\ benefit\ upon\ acceptance|folk\ credit\ benefits\ upon\ acceptance|folk\ credit\ benefit\ on\ acceptance|folk\ credit\ benefits\ on\ acceptance|a\ folk\ credit\ benefit\ upon\ hire|the\ folk\ credit\ benefit\ upon\ hire|folk\-credit\-benefit\ upon\ hire|folk\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
