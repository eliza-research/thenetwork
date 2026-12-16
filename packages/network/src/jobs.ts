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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ program|breakdance\ ticket\ provided\ benefit|breakdance\ ticket\ allowance\ benefit|breakdance\ ticket\ stipend\ benefit|breakdance\ ticket\ coverage\ benefit|breakdance\ ticket\ perk\ benefit\ program|breakdance\ ticket\ access\ benefit\ program|breakdance\ ticket\ benefit\ provided|employee\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ included|breakdance\ ticket\ benefit\ package|includes\ breakdance\ ticket\ benefit|free\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\-program|breakdance\-ticket\ benefit\-program|breakdance\ ticket\ benefit\ plan|breakdance\ ticket\ benefit\ offered|breakdance\ ticket\ benefits\ program|breakdance\ ticket\-benefit|breakdance\-ticket\ benefit|breakdance\-ticket\-benefit|breakdance\ ticket\-benefit\ program|breakdance\ ticket\ benefits\ package|employee\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefits\ included|breakdance\-ticket\ benefits|breakdance\ ticket\ benefits\ plan|breakdance\ ticket\ benefits\ offered|includes\ breakdance\ ticket\ benefits|free\ breakdance\ ticket\ benefits|a\ breakdance\ ticket\ benefit|the\ breakdance\ ticket\ benefit|\(breakdance\ ticket\ benefit\)|breakdance\ ticket\ benefit\?|breakdance\ ticket\ benefit:|breakdance–ticket\ benefit|a\ breakdance\ ticket\ benefits|the\ breakdance\ ticket\ benefits|free\ breakdance\ ticket\ benefits\ program|free\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ available|breakdance\ ticket\ benefits\ available|our\ breakdance\ ticket\ benefit|with\ breakdance\ ticket\ benefit|breakdance\ ticket–benefit|breakdance\ ticket\ benefit\ for\ employees|breakdance\ ticket\ benefits\ for\ employees|breakdance\ ticket\ benefit\ for\ staff|breakdance\ ticket\ benefits\ for\ staff|breakdance\ ticket\ benefit\ for\ all\ staff|breakdance\ ticket\ benefits\ for\ all\ staff|breakdance—ticket\ benefit|breakdance\ ticket—benefit|breakdance—ticket\ benefits|breakdance\ ticket—benefits|breakdance–ticket\ benefits|breakdance\ ticket–benefits|breakdance\ ticket\-benefits|breakdance\-ticket\-benefits|breakdance\ ticket\-benefits\ program|breakdance\-ticket\ benefits\ program|breakdance\ ticket\ benefit\ for\ all\ employees|breakdance\ ticket\ benefits\ for\ all\ employees|breakdance\-ticket\ benefit\ program|breakdance\-ticket\ benefit\ plan|breakdance\-ticket\ benefits\ plan|breakdance\ ticket\ benefit\ programs|breakdance\ ticket\ benefits\ programs|breakdance\ ticket\ benefits\-program|breakdance–ticket\ benefit\ program|breakdance—ticket\ benefit\ program|a\ breakdance\ ticket\ benefit\ program|the\ breakdance\ ticket\ benefit\ program|a\ breakdance\ ticket\ benefits\ program|breakdance–ticket–benefit|breakdance–ticket–benefits|breakdance—ticket—benefit|breakdance\ ticket\ benefit\ for\ team|breakdance\ ticket\ benefits\ for\ team|breakdance\ ticket\ benefit\ for\ the\ team|breakdance\ ticket\ benefits\ for\ the\ team|including\ breakdance\ ticket\ benefit|including\ breakdance\ ticket\ benefits|includes\ a\ breakdance\ ticket\ benefit|includes\ the\ breakdance\ ticket\ benefit|including\ a\ breakdance\ ticket\ benefit|including\ the\ breakdance\ ticket\ benefit|your\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ packages|breakdance\ ticket\ benefit\ plans|breakdance\ ticket\ benefits\ packages|breakdance\ ticket\ benefits\ plans|breakdance\ ticket\ benefit\ for\ everyone|breakdance\ ticket\ benefits\ for\ everyone|breakdance\ ticket\ benefit\ for\ members|breakdance\ ticket\ benefit\ for\ workers|breakdance—ticket—benefits|breakdance\ ticket\ benefit\ for\ colleagues|breakdance\ ticket\ benefit\ for\ teammates|breakdance\ ticket\ benefits\ for\ teammates|breakdance\ ticket\ benefits\ for\ workers|breakdance\ ticket\ benefit\ for\ personnel|breakdance\ ticket\ benefits\ for\ personnel|breakdance\ ticket\ benefit\ program\ for\ employees|breakdance\ ticket\ benefits\ program\ for\ employees|breakdance\ ticket\ benefit\ plan\ for\ staff|breakdance\ ticket\ benefits\ plan\ for\ staff|breakdance\ ticket\ benefit\ program\ for\ staff|breakdance\ ticket\ benefit\ plan\ for\ employees|breakdance\ ticket\ benefits\ program\ for\ staff|breakdance\ ticket\ benefits\ plan\ for\ employees|breakdance\ ticket\ benefit\ for\ our\ staff|breakdance\ ticket\ benefits\ for\ our\ staff|breakdance\ ticket\ benefit\ for\ our\ team|breakdance\ ticket\ benefits\ for\ our\ team|breakdance\ ticket\ benefit\ for\ our\ employees|employee\ breakdance\ ticket\ benefit\ program|employee\ breakdance\ ticket\ benefits\ program|employee\ breakdance\ ticket\ benefit\ plan|employees\ breakdance\ ticket\ benefit\ program|staff\ breakdance\ ticket\ benefit\ program|monthly\ breakdance\ ticket\ benefit|monthly\ breakdance\ ticket\ benefits|monthly\ breakdance\ ticket\ benefit\ program|monthly\ breakdance\ ticket\ benefits\ program|monthly\ breakdance\ ticket\ benefit\ plan|monthly\ breakdance\ ticket\ benefits\ plan|free\ breakdance\ ticket\ benefit\ plan|free\ breakdance\ ticket\ benefits\ plan|breakdance\ ticket\ benefit\ plan\ provided|breakdance\ ticket\ benefits\ plan\ provided|breakdance\ ticket\ benefit\ program\ provided|breakdance\ ticket\ benefit\ package\ provided|our\ breakdance\ ticket\ benefits|breakdance\-ticket\ benefit\ for\ staff|breakdance\-ticket\ benefits\ for\ staff|breakdance\-ticket\ benefit\ for\ employees|breakdance\-ticket\ benefit\ for\ team|breakdance\-ticket\ benefit\ for\ all\ employees|breakdance\-ticket\ benefit\ for\ all\ staff|breakdance\ ticket\ benefit\ for\ contractors|breakdance\ ticket\ benefits\ for\ contractors|breakdance\ ticket\ benefit\ scheme|breakdance\ ticket\ benefits\ scheme|a\ breakdance\-ticket\-benefit|a\ breakdance\-ticket\ benefit|a\ breakdance\ ticket\-benefit|the\ breakdance\-ticket\-benefit|the\ breakdance\-ticket\ benefits|the\ breakdance\ ticket\-benefits|the\ breakdance\-ticket\-benefits|breakdance\-ticket\ benefits\ programs|breakdance\-ticket\-benefits\ programs|breakdance\ ticket\-benefits\ programs|annual\ breakdance\ ticket\ benefit|annual\ breakdance\ ticket\ benefits|annual\ breakdance\ ticket\ benefit\ program|annual\ breakdance\ ticket\ benefit\ plan|breakdance\ ticket\ benefit\ for\ interns|breakdance\ ticket\ benefits\ for\ interns|breakdance\ ticket\ benefit\ program\ for\ interns|generous\ breakdance\ ticket\ benefit|generous\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ for\ you|breakdance\ ticket\ benefits\ for\ you|with\ a\ breakdance\ ticket\ benefit|with\ a\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ program\ for\ team|breakdance\ ticket\ benefits\ program\ for\ team|breakdance\ ticket\ benefit\ plan\ for\ team|breakdance\ ticket\ benefits\ plan\ for\ team|breakdance\ ticket\ benefit\ program\ for\ the\ team|breakdance\ ticket\ benefit\ plan\ for\ the\ team|breakdance\ ticket\ benefit\ program\ for\ our\ team|breakdance\ ticket\ benefit\ plan\ for\ our\ team|breakdance\ ticket\ benefit\ package\ for\ team|breakdance\ ticket\ benefits\ package\ for\ team|breakdance\ ticket\ benefit\ programs\ for\ team|breakdance\ ticket\ benefit\ plans\ for\ team|breakdance\ ticket\ benefit\ for\ new\ hires|breakdance\ ticket\ benefits\ for\ new\ hires|breakdance\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ breakdance\ ticket\ benefit|quarterly\ breakdance\ ticket\ benefits|quarterly\ breakdance\ ticket\ benefit\ program|quarterly\ breakdance\ ticket\ benefit\ plan|breakdance\ tickets\ benefit|breakdance\ tickets\ benefits|breakdance\ ticket\ benefit\ monthly|breakdance\ ticket\ benefits\ monthly|wellness\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\.\.\.|breakdance\ ticket\ benefit\ program\ for\ all\ employees|breakdance\ ticket\ benefit\ plan\ for\ all\ staff|breakdance\ ticket\ benefit\ package\ for\ employees|breakdance\ ticket\ benefit\ program\ for\ contractors|breakdance\ ticket\ benefit\ scheme\ for\ employees|breakdance\ ticket\ benefit\ for\ all\ team\ members|breakdance\ ticket\ benefit\ available\ for\ employees|breakdance\ ticket\ benefit\ included\ for\ staff|breakdance\ ticket\ benefit\ stipend|breakdance\ ticket\ benefit\ of\ \$100|breakdance\ ticket\ benefits\ program\ for\ all\ employees|breakdance\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ breakdance\ ticket\ benefit|free\ monthly\ breakdance\ ticket\ benefits|monthly\ free\ breakdance\ ticket\ benefit|free\ weekly\ breakdance\ ticket\ benefit|free\ annual\ breakdance\ ticket\ benefit|free\ quarterly\ breakdance\ ticket\ benefit|weekly\ breakdance\ ticket\ benefit|weekly\ breakdance\ ticket\ benefits|daily\ breakdance\ ticket\ benefit|daily\ breakdance\ ticket\ benefits|generous\ breakdance\ ticket\ benefit\ program|generous\ breakdance\ ticket\ benefits\ program|generous\ breakdance\ ticket\ benefit\ plan|generous\ breakdance\ ticket\ benefit\ package|monthly\ breakdance\ ticket\ benefit\ package|monthly\ breakdance\ ticket\ benefits\ package|annual\ breakdance\ ticket\ benefit\ package|quarterly\ breakdance\ ticket\ benefit\ package|weekly\ breakdance\ ticket\ benefit\ package|monthly\ breakdance\ ticket\ stipend\ benefit|breakdance\ ticket\ benefit\ entitlement|breakdance\ ticket\ benefits\ entitlement|breakdance\ ticket\ benefit\ offer|breakdance\ ticket\ benefits\ offer|breakdance\ ticket\ benefit\ perk|breakdance\ ticket\ benefits\ perk|breakdance\ ticket\ benefit\ available\ for\ staff|breakdance\ ticket\ benefit\ \(included\)|breakdance\ ticket\ benefits\ \(included\)|free\ breakdance\ ticket\ benefit\ for\ staff|free\ breakdance\ ticket\ benefits\ for\ staff|free\ breakdance\ ticket\ benefit\ for\ employees|free\ breakdance\ ticket\ benefits\ for\ employees|free\ breakdance\ ticket\ benefit\ for\ team|free\ breakdance\ ticket\ benefit\ for\ all\ staff|free\ breakdance\ ticket\ benefit\ for\ our\ staff|free\ breakdance\ ticket\ benefit\ for\ our\ team|our\ breakdance\ ticket\ benefit\ program|our\ breakdance\ ticket\ benefits\ program|our\ breakdance\ ticket\ benefit\ plan|our\ breakdance\ ticket\ benefits\ plan|our\ breakdance\ ticket\ benefit\ package|our\ breakdance\ ticket\ benefits\ package|your\ breakdance\ ticket\ benefit\ program|your\ breakdance\ ticket\ benefit\ plan|breakdance\ ticket\ benefit\ for\ remote\ staff|breakdance\ ticket\ benefits\ for\ remote\ staff|breakdance\ ticket\ benefit\ for\ remote\ employees|breakdance\ ticket\ benefits\ for\ remote\ employees|breakdance\ ticket\ benefit\ for\ remote\ team|breakdance\ ticket\ benefit\ for\ remote\ workers|breakdance\ ticket\ benefit\ for\ remote\ team\ members|remote\ breakdance\ ticket\ benefit|remote\ breakdance\ ticket\ benefits|remote\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ for\ hybrid\ staff|breakdance\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ for\ on\-site\ staff|staff\ breakdance\ ticket\ benefit|staff\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ schemes|breakdance\ ticket\ benefits\ schemes|breakdance\ ticket\ benefit\ of\ \$50|breakdance\ ticket\ benefits\ of\ \$50|breakdance\ ticket\ benefit\ of\ \$25|breakdance\ ticket\ benefit\ of\ \$200|monthly\ free\ breakdance\ ticket\ benefits|free\ monthly\ breakdance\ ticket\ benefit\ program|with\ breakdance\ ticket\ benefits|with\ the\ breakdance\ ticket\ benefit|with\ the\ breakdance\ ticket\ benefits|our\ breakdance\ ticket\ benefit\ for\ staff|our\ breakdance\ ticket\ benefits\ for\ staff|our\ breakdance\ ticket\ benefit\ for\ employees|our\ breakdance\ ticket\ benefit\ for\ team|your\ breakdance\ ticket\ benefit\ for\ staff|breakdance\ ticket\ benefits\ provided|breakdance\ ticket\ benefit\ provided\ for\ staff|weekly\ breakdance\ ticket\ benefit\ program|weekly\ breakdance\ ticket\ benefits\ program|weekly\ breakdance\ ticket\ benefit\ plan|daily\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ for\ part\-timers|breakdance\ ticket\ benefits\ for\ part\-timers|breakdance\ ticket\ benefit\ for\ part\-time\ staff|breakdance\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ breakdance\ ticket\ benefit|complimentary\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ for\ vendors|breakdance\ ticket\ benefits\ for\ vendors|breakdance\ ticket\ benefit\ onsite|breakdance\ ticket\ benefits\ onsite|breakdance\ ticket\ benefit\ on\-site|breakdance\ ticket\ benefit\ for\ seasonal\ staff|breakdance\ ticket\ benefits\ for\ seasonal\ staff|breakdance\ ticket\ benefit\ for\ temporary\ staff|breakdance\ ticket\ benefits\ for\ temporary\ staff|breakdance\ ticket\ benefit\ for\ contract\ staff|breakdance\ ticket\ benefits\ for\ contract\ staff|breakdance\ ticket\ benefits\ for\ on\-site\ staff|breakdance\ ticket\ benefits\ for\ on\-site\ employees|breakdance\ ticket\ benefits\ for\ hybrid\ staff|breakdance\ ticket\ benefits\ for\ hybrid\ employees|breakdance\ ticket\ benefit\ for\ hybrid\ team|breakdance\ ticket\ benefits\ for\ hybrid\ team|breakdance\ ticket\ benefits\ for\ remote\ workers|breakdance\ ticket\ benefit\ for\ on\-site\ team|breakdance\ ticket\ benefits\ for\ on\-site\ team|breakdance\ ticket\ benefit\ for\ on\-site\ workers|breakdance\ ticket\ benefits\ for\ on\-site\ workers|breakdance\ ticket\ benefit\ included\ for\ everyone|breakdance\ ticket\ benefits\ included\ for\ everyone|breakdance\ ticket\ benefit\ \(free\)|breakdance\ ticket\ benefits\ \(free\)|breakdance\ ticket\ benefit\ for\ seasonal\ employees|breakdance\ ticket\ benefit\ for\ temporary\ employees|seasonal\ breakdance\ ticket\ benefit|temporary\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ for\ seasonal\ workers|breakdance\ ticket\ benefits\ for\ seasonal\ workers|breakdance\ ticket\ benefit\ for\ contract\ workers|breakdance\ ticket\ benefits\ for\ contract\ workers|breakdance\ ticket\ benefit\ for\ hybrid\ workers|breakdance\ ticket\ benefits\ for\ hybrid\ workers|breakdance\ ticket\ benefit\ for\ all\ workers|breakdance\ ticket\ benefits\ for\ all\ workers|breakdance\ ticket\ benefit\ options|breakdance\ ticket\ benefits\ options|breakdance\ ticket\ benefit\ option|breakdance\ ticket\ benefit\ for\ volunteers|breakdance\ ticket\ benefits\ for\ volunteers|breakdance\ ticket\ benefits\?|breakdance\ ticket\ benefits:|breakdance\ ticket\ benefits\.|breakdance\ ticket\ benefits!|breakdance\ ticket\ benefits\)|breakdance\ ticket\ benefit\ included\ for\ all|employees\ breakdance\ ticket\ benefit|employees\ breakdance\ ticket\ benefits|a\ breakdance\ ticket\ benefit\ for\ employees|a\ breakdance\ ticket\ benefit\ for\ staff|the\ breakdance\ ticket\ benefit\ for\ employees|the\ breakdance\ ticket\ benefit\ for\ staff|breakdance\ ticket\ benefit\ for\ the\ whole\ team|breakdance\ ticket\ benefits\ for\ the\ whole\ team|breakdance\ ticket\ benefit\ for\ everybody|breakdance\ ticket\ benefits\ for\ everybody|paid\ breakdance\ ticket\ benefit|paid\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ reimbursement|breakdance\ ticket\ benefits\ reimbursement|breakdance\ ticket\ benefit\ for\ new\ staff|breakdance\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ breakdance\ ticket\ benefit|includes\ generous\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ for\ new\ employees|breakdance\ ticket\ benefits\ for\ new\ employees|breakdance\ ticket\ benefit\ for\ all|breakdance\ ticket\ benefits\ for\ all|breakdance\ ticket\ benefit\ for\ the\ staff|breakdance\ ticket\ benefits\ for\ the\ staff|breakdance\ ticket\ benefit\ for\ the\ employees|breakdance\ ticket\ benefits\ for\ the\ employees|breakdance\ ticket\ benefit\ for\ people|breakdance\ ticket\ benefits\ for\ people|breakdance\ ticket\ benefit\ for\ the\ office|breakdance\ ticket\ benefits\ for\ the\ office|offers\ breakdance\ ticket\ benefit|offers\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ at\ no\ cost|breakdance\ ticket\ benefits\ at\ no\ cost|breakdance\ ticket\ benefit\ annually|breakdance\ ticket\ benefits\ annually|breakdance\ ticket\ benefit\ yearly|breakdance\ ticket\ benefits\ yearly|breakdance\ ticket\ benefit\ for\ staff\ members|breakdance\ ticket\ benefits\ for\ staff\ members|breakdance\ ticket\ benefit\ of\ \$75|breakdance\ ticket\ benefit\ of\ \$150|breakdance\ ticket\ benefit\ of\ \$1000|yearly\ breakdance\ ticket\ benefit|yearly\ breakdance\ ticket\ benefits|we\ offer\ a\ breakdance\ ticket\ benefit|we\ offer\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ applies|breakdance\ ticket\ benefits\ apply|breakdance\ ticket\ benefit\ eligibility|breakdance\ ticket\ benefits\ eligibility|breakdance\ ticket\ benefit\ for\ freelancers|breakdance\ ticket\ benefits\ for\ freelancers|breakdance\ ticket\ benefit\ for\ gig\ workers|breakdance\ ticket\ benefit\ for\ shift\ workers|breakdance\ ticket\ benefit\ for\ night\ staff|breakdance\ ticket\ benefit\ for\ weekend\ staff|breakdance\ ticket\ benefit\ for\ hourly\ staff|breakdance\ ticket\ benefit\ for\ managers|breakdance\ ticket\ benefit\ for\ directors|breakdance\ ticket\ benefit\ for\ drivers|breakdance\ ticket\ benefit\ for\ nurses|breakdance\ ticket\ benefit\ for\ trainees|breakdance\ ticket\ benefit\ for\ part\-time\ workers|breakdance\ ticket\ benefits\ for\ part\-time\ workers|breakdance\ ticket\ benefit\ for\ full\-time\ workers|breakdance\ ticket\ benefits\ for\ full\-time\ workers|breakdance\ ticket\ benefit\ for\ our\ contractors|breakdance\ ticket\ benefits\ for\ our\ contractors|breakdance\ ticket\ benefit\ of\ \$250|breakdance\ ticket\ benefit\ of\ \$300|breakdance\ ticket\ benefit\ worth\ \$100|breakdance\ ticket\ benefit\ worth\ \$500|breakdance\ ticket\ benefit\ up\ to\ \$100|breakdance\ ticket\ benefits\ up\ to\ \$100|breakdance\ ticket\ benefit\ \(monthly\)|breakdance\ ticket\ benefits\ \(monthly\)|breakdance\ ticket\ benefit\ \(remote\)|breakdance\ ticket\ benefit\ \(for\ employees\)|breakdance\ ticket\ benefit\ subsidy|breakdance\ ticket\ benefit\ discount|breakdance\ ticket\ benefit\ voucher|subsidized\ breakdance\ ticket\ benefit|subsidized\ breakdance\ ticket\ benefits|company\ breakdance\ ticket\ benefit|company\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ –\ program|breakdance\ ticket\ benefit\ –\ included|breakdance\ ticket\ benefit!!|breakdance\ ticket\ benefits!!|breakdance\ ticket\ benefit!\?|breakdance\ ticket\ benefit\ for\ students|breakdance\ ticket\ benefits\ for\ students|breakdance\ ticket\ benefit\ for\ learners|breakdance\ ticket\ benefits\ for\ learners|breakdance\ ticket\ benefit\ for\ pupils|breakdance\ ticket\ benefit\ for\ teachers|breakdance\ ticket\ benefit\ for\ parents|breakdance\ ticket\ benefit\ for\ graduates|breakdance\ ticket\ benefit\ for\ alumni|breakdance\ ticket\ benefit\ for\ a\ student|student\ breakdance\ ticket\ benefit|student\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ credit|breakdance\ ticket\ benefits\ credit|breakdance\ ticket\ benefit\ credits|breakdance\ ticket\ benefit\ worth\ \$250|breakdance\ ticket\ benefits\ worth\ \$250|breakdance\ ticket\ benefit\ worth\ \$50|breakdance\ ticket\ benefit\ worth\ \$200|breakdance\ ticket\ benefit\ worth\ \$75|breakdance\ ticket\ benefit\ worth\ \$150|breakdance\ ticket\ benefit\ of\ \$500|breakdance\ ticket\ benefits\ of\ \$500|breakdance\ ticket\ benefit\ up\ to\ \$250|breakdance\ ticket\ benefits\ up\ to\ \$250|breakdance\ ticket\ benefit\ allowance|breakdance\ ticket\ benefits\ allowance|breakdance\ ticket\ benefit\ cashback|breakdance\ ticket\ benefit\ rebate|breakdance\ ticket\ benefit\ refund|breakdance\ ticket\ benefit\-programs|breakdance\ ticket\ benefits\-programs|breakdance\ ticket\ benefit\-plans|breakdance\ ticket\ benefit\-packages|breakdance\ ticket\ benefit–program|breakdance\ ticket\ benefit–programs|breakdance\ ticket\ benefit–plan|breakdance\ ticket\ benefit–plans|breakdance\ ticket\ benefit–package|breakdance\ ticket\ benefit–packages|breakdance\ ticket\ benefits–program|breakdance\ ticket\ benefits–programs|breakdance\ ticket\ benefit—program|breakdance\ ticket\ benefit—programs|breakdance\ ticket\ benefit—plan|breakdance\ ticket\ benefit—package|breakdance\ ticket\ benefit\ \(staff\)|breakdance\ ticket\ benefits\ \(staff\)|breakdance\ ticket\ benefit\ \(employees\)|breakdance\ ticket\ benefit\ \(team\)|breakdance\ ticket\ benefit\ \(all\ staff\)|breakdance\ ticket\ benefit\ \(everyone\)|breakdance\ ticket\ benefit\ \(for\ staff\)|no\ breakdance\ ticket\ benefit|no\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ policy|breakdance\ ticket\ benefits\ policy|breakdance\ ticket\ benefit\ policies|breakdance\ ticket\ benefits\ for\ colleagues|breakdance\ ticket\ benefits–plan|breakdance\ ticket\ benefits–plans|breakdance\ ticket\ benefits–package|breakdance\ ticket\ benefits–packages|breakdance\ ticket\ benefits—program|breakdance\ ticket\ benefits—programs|breakdance\ ticket\ benefits—plan|breakdance\ ticket\ benefits—plans|breakdance\ ticket\ benefits—package|breakdance\ ticket\ benefits—packages|breakdance\ ticket\ benefit—plans|breakdance\ ticket\ benefit—packages|breakdance\ ticket\ benefit\-perk|breakdance\ ticket\ benefit\-perks|breakdance\ ticket\ benefits\-perk|breakdance\ ticket\ benefit\-scheme|breakdance\ ticket\ benefit\-schemes|breakdance\ ticket\ benefit\-option|breakdance\ ticket\ benefit\-options|breakdance\ ticket\ benefit\-policy|breakdance\ ticket\ benefit\-policies|breakdance\ ticket\ benefit\-entitlement|breakdance\ ticket\ benefit\-reimbursement|breakdance\ ticket\ benefit\-stipend|breakdance\ ticket\ benefit\-allowance|a\ breakdance\ ticket\ benefit\ plan|a\ breakdance\ ticket\ benefit\ plans|a\ breakdance\ ticket\ benefit\ package|a\ breakdance\ ticket\ benefit\ packages|a\ breakdance\ ticket\ benefits\ plan|a\ breakdance\ ticket\ benefits\ package|a\ breakdance\ ticket\ benefit\ perk|a\ breakdance\ ticket\ benefit\ scheme|a\ breakdance\ ticket\ benefit\ policy|the\ breakdance\ ticket\ benefit\ plan|the\ breakdance\ ticket\ benefit\ package|the\ breakdance\ ticket\ benefits\ plan|the\ breakdance\ ticket\ benefits\ package|the\ breakdance\ ticket\ benefit\ perk|the\ breakdance\ ticket\ benefit\ scheme|breakdance\ ticket\ benefit\ today|breakdance\ ticket\ benefits\ today|breakdance\ ticket\ benefit\ now|breakdance\ ticket\ benefits\ now|breakdance\ ticket\ benefit\ plan\ today|breakdance\ ticket\ benefit\ program\ today|breakdance\ ticket\ benefit\ of\ \$400|breakdance\ ticket\ benefits\ of\ \$400|breakdance\ ticket\ benefit\ worth\ \$400|breakdance\ ticket\ benefits\ worth\ \$400|breakdance\ ticket\ benefit\ up\ to\ \$400|breakdance\ ticket\ benefits\ up\ to\ \$400|breakdance\ ticket\ benefit\ of\ \$600|breakdance\ ticket\ benefits\ of\ \$600|breakdance\ ticket\ benefit\ worth\ \$600|breakdance\ ticket\ benefits\ worth\ \$600|breakdance\ ticket\ benefit\ up\ to\ \$600|breakdance\ ticket\ benefits\ up\ to\ \$600|breakdance\ ticket\ benefit\ of\ \$800|breakdance\ ticket\ benefits\ of\ \$800|breakdance\ ticket\ benefit\ worth\ \$800|breakdance\ ticket\ benefits\ worth\ \$800|breakdance\ ticket\ benefit\ up\ to\ \$800|breakdance\ ticket\ benefits\ up\ to\ \$800|breakdance\ ticket\ benefit\ for\ dads|breakdance\ ticket\ benefits\ for\ dads|breakdance\ ticket\ benefit\ for\ fathers|breakdance\ ticket\ benefits\ for\ fathers|breakdance\ ticket\ benefits\ for\ parents|breakdance\ ticket\ benefit\ for\ crew|breakdance\ ticket\ benefits\ for\ crew|breakdance\ ticket\ benefit\ for\ aides|breakdance\ ticket\ benefits\ for\ aides|breakdance\ ticket\ benefit\ for\ temps|breakdance\ ticket\ benefits\ for\ temps|breakdance\ ticket\ benefit\ for\ helpers|breakdance\ ticket\ benefits\ for\ helpers|breakdance\ ticket\ benefit\ for\ apprentices|breakdance\ ticket\ benefits\ for\ apprentices|breakdance\ ticket\ benefit\ for\ applicants|breakdance\ ticket\ benefits\ for\ applicants|breakdance\ ticket\ benefit\ for\ candidates|breakdance\ ticket\ benefits\ for\ candidates|breakdance\ ticket\ benefit\ for\ executives|breakdance\ ticket\ benefits\ for\ executives|breakdance\ ticket\ benefit\ bonus|breakdance\ ticket\ benefits\ bonus|breakdance\ ticket\ benefit\ grant|breakdance\ ticket\ benefits\ grant|breakdance\ ticket\ benefit\ points|breakdance\ ticket\ benefits\ points|breakdance\ ticket\ benefit\ reward|breakdance\ ticket\ benefits\ reward|breakdance\ ticket\ benefit\ coverage|breakdance\ ticket\ benefits\ coverage|breakdance\ ticket\ benefit\ fund|breakdance\ ticket\ benefits\ fund|breakdance\ ticket\ benefit\ support|breakdance\ ticket\ benefits\ support|additional\ breakdance\ ticket\ benefit|additional\ breakdance\ ticket\ benefits|extra\ breakdance\ ticket\ benefit|extra\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ \$400|breakdance\ ticket\ benefits\ \$400|breakdance\ ticket\ benefit\ \$600|breakdance\ ticket\ benefits\ \$600|breakdance\ ticket\ benefit\ \$800|breakdance\ ticket\ benefits\ \$800|breakdance\ ticket\ benefit\ \$900|breakdance\ ticket\ benefits\ \$900|breakdance\ ticket\ benefit\ of\ \$900|breakdance\ ticket\ benefits\ of\ \$900|breakdance\ ticket\ benefit\ worth\ \$900|breakdance\ ticket\ benefits\ worth\ \$900|breakdance\ ticket\ benefit\ up\ to\ \$900|breakdance\ ticket\ benefits\ up\ to\ \$900|breakdance\ ticket\ benefit\ for\ moms|breakdance\ ticket\ benefits\ for\ moms|breakdance\ ticket\ benefit\ for\ mothers|breakdance\ ticket\ benefits\ for\ mothers|breakdance\ ticket\ benefit\ for\ kids|breakdance\ ticket\ benefits\ for\ kids|breakdance\ ticket\ benefit\ for\ children|breakdance\ ticket\ benefits\ for\ children|breakdance\ ticket\ benefit\ for\ seniors|breakdance\ ticket\ benefits\ for\ seniors|breakdance\ ticket\ benefit\ for\ retirees|breakdance\ ticket\ benefits\ for\ retirees|breakdance\ ticket\ benefit\ for\ veterans|breakdance\ ticket\ benefits\ for\ veterans|breakdance\ ticket\ benefit\ for\ spouses|breakdance\ ticket\ benefits\ for\ spouses|breakdance\ ticket\ benefit\ for\ partners|breakdance\ ticket\ benefits\ for\ partners|breakdance\ ticket\ benefit\ for\ families|breakdance\ ticket\ benefits\ for\ families|breakdance\ ticket\ benefit\ for\ dependents|breakdance\ ticket\ benefits\ for\ dependents|breakdance\ ticket\ benefit\ card|breakdance\ ticket\ benefits\ card|breakdance\ ticket\ benefit\ pass|breakdance\ ticket\ benefits\ pass|breakdance\ ticket\ benefit\ access|breakdance\ ticket\ benefits\ access|breakdance\ ticket\ benefit\ entry|breakdance\ ticket\ benefits\ entry|breakdance\ ticket\ benefit\ \$1000|breakdance\ ticket\ benefits\ \$1000|breakdance\ ticket\ benefit\ worth\ \$1000|breakdance\ ticket\ benefits\ worth\ \$1000|breakdance\ ticket\ benefit\ up\ to\ \$1000|breakdance\ ticket\ benefits\ up\ to\ \$1000|breakdance\ ticket\ benefit\ \$125|breakdance\ ticket\ benefits\ \$125|breakdance\ ticket\ benefit\ \$175|breakdance\ ticket\ benefits\ \$175|breakdance\ ticket\ benefit\ for\ grandparents|breakdance\ ticket\ benefits\ for\ grandparents|breakdance\ ticket\ benefit\ for\ toddlers|breakdance\ ticket\ benefits\ for\ toddlers|breakdance\ ticket\ benefit\ for\ infants|breakdance\ ticket\ benefits\ for\ infants|breakdance\ ticket\ benefit\ for\ babies|breakdance\ ticket\ benefits\ for\ babies|breakdance\ ticket\ benefit\ for\ teens|breakdance\ ticket\ benefits\ for\ teens|breakdance\ ticket\ benefit\ for\ teenagers|breakdance\ ticket\ benefits\ for\ teenagers|breakdance\ ticket\ benefit\ for\ adults|breakdance\ ticket\ benefits\ for\ adults|breakdance\ ticket\ benefit\ for\ women|breakdance\ ticket\ benefits\ for\ women|breakdance\ ticket\ benefit\ for\ men|breakdance\ ticket\ benefits\ for\ men|breakdance\ ticket\ benefit\ for\ girls|breakdance\ ticket\ benefits\ for\ girls|breakdance\ ticket\ benefit\ for\ boys|breakdance\ ticket\ benefits\ for\ boys|breakdance\ ticket\ benefit\ ticket|breakdance\ ticket\ benefits\ ticket|breakdance\ ticket\ benefits\ voucher|breakdance\ ticket\ benefit\ membership|breakdance\ ticket\ benefits\ membership|breakdance\ ticket\ benefit\ subscription|breakdance\ ticket\ benefits\ subscription|breakdance\ ticket\ benefit\ \$1500|breakdance\ ticket\ benefits\ \$1500|breakdance\ ticket\ benefit\ worth\ \$1500|breakdance\ ticket\ benefits\ worth\ \$1500|breakdance\ ticket\ benefit\ up\ to\ \$1500|breakdance\ ticket\ benefits\ up\ to\ \$1500|breakdance\ ticket\ benefit\ \$225|breakdance\ ticket\ benefits\ \$225|breakdance\ ticket\ benefit\ \$275|breakdance\ ticket\ benefits\ \$275|breakdance\ ticket\ benefit\ is\ included|breakdance\ ticket\ benefits\ are\ included|breakdance\ ticket\ benefit\ is\ provided|breakdance\ ticket\ benefits\ are\ provided|breakdance\ ticket\ benefit\ \-\ included|breakdance\ ticket\ benefits\ \-\ included|breakdance\ ticket\ benefit\ \-\ provided|breakdance\ ticket\ benefits\ \-\ provided|a\ monthly\ breakdance\ ticket\ benefit|a\ monthly\ breakdance\ ticket\ benefits|the\ monthly\ breakdance\ ticket\ benefit|breakdance\ ticket\ benefit\ per\ month|breakdance\ ticket\ benefits\ per\ month|breakdance\ ticket\ benefit\ per\ year|breakdance\ ticket\ benefits\ per\ year|breakdance\ ticket\ benefit\ \(worth\ \$100\)|breakdance\ ticket\ benefits\ \(worth\ \$100\)|breakdance\ ticket\ benefit\ \&\ more|breakdance\ ticket\ benefits\ \&\ more|breakdance\ ticket\ benefit\ from\ day\ one|breakdance\ ticket\ benefits\ from\ day\ one|breakdance\ ticket\ benefit\ for\ every\ employee|breakdance\ ticket\ benefits\ for\ every\ employee|breakdance\ ticket\ benefit\ for\ each\ employee|breakdance\ ticket\ benefits\ for\ each\ employee|breakdance\ ticket\ benefit\ for\ every\ worker|breakdance\ ticket\ benefits\ for\ every\ worker|breakdance\ ticket\ benefit\ for\ each\ worker|breakdance\ ticket\ benefits\ for\ each\ worker|breakdance\ ticket\ benefit\ for\ employee|breakdance\ ticket\ benefits\ for\ employee|breakdance\ ticket\ benefit\ for\ worker|breakdance\ ticket\ benefits\ for\ worker|breakdance\ ticket\ benefit\ for\ all\ the\ staff|breakdance\ ticket\ benefits\ for\ all\ the\ staff|breakdance\ ticket\ benefit\ for\ all\ the\ employees|breakdance\ ticket\ benefits\ for\ all\ the\ employees|breakdance\ ticket\ benefit\ perks|breakdance\ ticket\ benefits\ perks|breakdance\ ticket\ benefit\ weekly|breakdance\ ticket\ benefits\ weekly|breakdance\ ticket\ benefit\ \$700|breakdance\ ticket\ benefits\ \$700|breakdance\ ticket\ benefit\ \$500|breakdance\ ticket\ benefits\ \$500|breakdance\ ticket\ benefit\ worth\ \$950|breakdance\ ticket\ benefits\ worth\ \$950|breakdance\ ticket\ benefit\ worth\ \$700|breakdance\ ticket\ benefits\ worth\ \$700|breakdance\ ticket\ benefit\ up\ to\ \$700|breakdance\ ticket\ benefits\ up\ to\ \$700|breakdance\ ticket\ benefit\ for\ sons|breakdance\ ticket\ benefits\ for\ sons|breakdance\ ticket\ benefit\ for\ daughters|breakdance\ ticket\ benefits\ for\ daughters|breakdance\ ticket\ benefit\ for\ siblings|breakdance\ ticket\ benefits\ for\ siblings|breakdance\ ticket\ benefit\ for\ brothers|breakdance\ ticket\ benefits\ for\ brothers|breakdance\ ticket\ benefit\ for\ sisters|breakdance\ ticket\ benefits\ for\ sisters|breakdance\ ticket\ benefit\ for\ husbands|breakdance\ ticket\ benefits\ for\ husbands|breakdance\ ticket\ benefit\ for\ wives|breakdance\ ticket\ benefits\ for\ wives|breakdance\ ticket\ benefit\ for\ grandchildren|breakdance\ ticket\ benefits\ for\ grandchildren|breakdance\ ticket\ benefit\ for\ nieces|breakdance\ ticket\ benefits\ for\ nieces|breakdance\ ticket\ benefit\ for\ nephews|breakdance\ ticket\ benefits\ for\ nephews|breakdance\ ticket\ benefit\ for\ uncles|breakdance\ ticket\ benefits\ for\ uncles|breakdance\ ticket\ benefit\ for\ aunts|breakdance\ ticket\ benefits\ for\ aunts|breakdance\ ticket\ benefit\ for\ cousins|breakdance\ ticket\ benefits\ for\ cousins|breakdance\ ticket\ benefit\ wallet|breakdance\ ticket\ benefits\ wallet|breakdance\ ticket\ benefit\ gift|breakdance\ ticket\ benefits\ gift|breakdance\ ticket\ benefit\ coupon|breakdance\ ticket\ benefits\ coupon|breakdance\ ticket\ benefit\ deal|breakdance\ ticket\ benefits\ deal|breakdance\ ticket\ benefit\ credit\ card|breakdance\ ticket\ benefits\ credit\ card|breakdance\ ticket\ benefit\ gift\ card|breakdance\ ticket\ benefits\ gift\ card|breakdance\ ticket\ benefit\ \$2000|breakdance\ ticket\ benefits\ \$2000|breakdance\ ticket\ benefit\ worth\ \$2000|breakdance\ ticket\ benefits\ worth\ \$2000|breakdance\ ticket\ benefit\ up\ to\ \$2000|breakdance\ ticket\ benefits\ up\ to\ \$2000|breakdance\ ticket\ benefit\ \$325|breakdance\ ticket\ benefits\ \$325|breakdance\ ticket\ benefit\ \$375|breakdance\ ticket\ benefits\ \$375|breakdance\ ticket\ benefit…|breakdance\ ticket\ benefits…|breakdance\ ticket\ benefit\ …|breakdance\ ticket\ benefits\ …|breakdance\ ticket\ benefit\-|breakdance\ ticket\ benefits\-|breakdance\ ticket\ benefit\ \-|breakdance\ ticket\ benefits\ \-|breakdance\ ticket\ benefit–|breakdance\ ticket\ benefits–|breakdance\ ticket\ benefit—|breakdance\ ticket\ benefits—|breakdance\ ticket\ benefit\ wallet\ for\ employees|breakdance\ ticket\ benefits\ wallet\ for\ employees|breakdance\ ticket\ benefit\ wallet\ for\ staff|breakdance\ ticket\ benefits\ wallet\ for\ staff|breakdance\ ticket\ benefit\ for\ in\-laws|breakdance\ ticket\ benefits\ for\ in\-laws|breakdance\ ticket\ benefit\ for\ stepchildren|breakdance\ ticket\ benefits\ for\ stepchildren|breakdance\ ticket\ benefit\ for\ stepkids|breakdance\ ticket\ benefits\ for\ stepkids|breakdance\ ticket\ benefit\ for\ foster\ children|breakdance\ ticket\ benefits\ for\ foster\ children|breakdance\ ticket\ benefit\ for\ adopted\ children|breakdance\ ticket\ benefits\ for\ adopted\ children|breakdance\ ticket\ benefit\ for\ godchildren|breakdance\ ticket\ benefits\ for\ godchildren|breakdance\ ticket\ benefit\ for\ grandsons|breakdance\ ticket\ benefits\ for\ grandsons|breakdance\ ticket\ benefit\ for\ granddaughters|breakdance\ ticket\ benefits\ for\ granddaughters|breakdance\ ticket\ benefit\ for\ great\-grandchildren|breakdance\ ticket\ benefits\ for\ great\-grandchildren|breakdance\ ticket\ benefit\ for\ parents\-in\-law|breakdance\ ticket\ benefits\ for\ parents\-in\-law|breakdance\ ticket\ benefit\ for\ mothers\-in\-law|breakdance\ ticket\ benefits\ for\ mothers\-in\-law|breakdance\ ticket\ benefit\ for\ fathers\-in\-law|breakdance\ ticket\ benefits\ for\ fathers\-in\-law|breakdance\ ticket\ benefit\ for\ sisters\-in\-law|breakdance\ ticket\ benefits\ for\ sisters\-in\-law|breakdance\ ticket\ benefit\ for\ brothers\-in\-law|breakdance\ ticket\ benefits\ for\ brothers\-in\-law|breakdance\ ticket\ benefit\ check|breakdance\ ticket\ benefits\ check|breakdance\ ticket\ benefit\ payout|breakdance\ ticket\ benefits\ payout|breakdance\ ticket\ benefit\ app|breakdance\ ticket\ benefits\ app|breakdance\ ticket\ benefit\ portal|breakdance\ ticket\ benefits\ portal|breakdance\ ticket\ benefit\ account|breakdance\ ticket\ benefits\ account|breakdance\ ticket\ benefit\ balance|breakdance\ ticket\ benefits\ balance|breakdance\ ticket\ benefit\ \$2500|breakdance\ ticket\ benefits\ \$2500|breakdance\ ticket\ benefit\ worth\ \$2500|breakdance\ ticket\ benefits\ worth\ \$2500|breakdance\ ticket\ benefit\ up\ to\ \$2500|breakdance\ ticket\ benefits\ up\ to\ \$2500|breakdance\ ticket\ benefit\ \$100|breakdance\ ticket\ benefits\ \$100|breakdance\ ticket\ benefit\ \$425|breakdance\ ticket\ benefits\ \$425|breakdance\ ticket\ benefit\ \$475|breakdance\ ticket\ benefits\ \$475|breakdance\ ticket\ benefit\ each\ month|breakdance\ ticket\ benefits\ each\ month|breakdance\ ticket\ benefit\ every\ month|breakdance\ ticket\ benefits\ every\ month|breakdance\ ticket\ benefit\ each\ year|breakdance\ ticket\ benefits\ each\ year|breakdance\ ticket\ benefit\ every\ year|breakdance\ ticket\ benefits\ every\ year|breakdance\ ticket\ benefit\ each\ week|breakdance\ ticket\ benefits\ each\ week|breakdance\ ticket\ benefit\ every\ week|breakdance\ ticket\ benefits\ every\ week|breakdance\ ticket\ benefit\ each\ day|breakdance\ ticket\ benefits\ each\ day|breakdance\ ticket\ benefit\ every\ day|breakdance\ ticket\ benefits\ every\ day|breakdance\ ticket\ benefit\ per\ week|breakdance\ ticket\ benefits\ per\ week|breakdance\ ticket\ benefit\ per\ day|breakdance\ ticket\ benefits\ per\ day|breakdance\ ticket\ benefit;|breakdance\ ticket\ benefits;|breakdance\ ticket\ benefit,|breakdance\ ticket\ benefits,|breakdance\ ticket\ benefit\ check\ for\ employees|breakdance\ ticket\ benefits\ check\ for\ employees|breakdance\ ticket\ benefit\ account\ for\ staff|breakdance\ ticket\ benefits\ account\ for\ staff|free\ breakdance\ ticket\ benefits\ for\ all\ staff|free\ breakdance\ ticket\ benefit\ for\ all\ employees|free\ breakdance\ ticket\ benefits\ for\ all\ employees|free\ breakdance\ ticket\ benefits\ for\ team|free\ breakdance\ ticket\ benefit\ for\ volunteers|free\ breakdance\ ticket\ benefits\ for\ volunteers|free\ breakdance\ ticket\ benefit\ for\ workers|free\ breakdance\ ticket\ benefits\ for\ workers|free\ breakdance\ ticket\ benefit\ for\ everyone|free\ breakdance\ ticket\ benefits\ for\ everyone|free\ breakdance\ ticket\ benefit\ for\ team\ members|free\ breakdance\ ticket\ benefits\ for\ team\ members|free\ breakdance\ ticket\ benefit\ for\ colleagues|free\ breakdance\ ticket\ benefits\ for\ colleagues|includes\ breakdance\ ticket\ benefit\ for\ staff|includes\ breakdance\ ticket\ benefits\ for\ staff|includes\ breakdance\ ticket\ benefit\ for\ employees|includes\ breakdance\ ticket\ benefits\ for\ employees|includes\ breakdance\ ticket\ benefit\ for\ all\ staff|includes\ breakdance\ ticket\ benefits\ for\ all\ staff|includes\ breakdance\ ticket\ benefit\ for\ all\ employees|includes\ breakdance\ ticket\ benefits\ for\ all\ employees|includes\ breakdance\ ticket\ benefit\ for\ team|includes\ breakdance\ ticket\ benefits\ for\ team|includes\ breakdance\ ticket\ benefit\ for\ volunteers|includes\ breakdance\ ticket\ benefits\ for\ volunteers|includes\ breakdance\ ticket\ benefit\ for\ workers|includes\ breakdance\ ticket\ benefits\ for\ workers|includes\ breakdance\ ticket\ benefit\ for\ everyone|includes\ breakdance\ ticket\ benefits\ for\ everyone|includes\ breakdance\ ticket\ benefit\ for\ team\ members|includes\ breakdance\ ticket\ benefits\ for\ team\ members|includes\ breakdance\ ticket\ benefit\ for\ colleagues|includes\ breakdance\ ticket\ benefits\ for\ colleagues|with\ breakdance\ ticket\ benefit\ for\ staff|with\ breakdance\ ticket\ benefits\ for\ staff|with\ breakdance\ ticket\ benefit\ for\ employees|with\ breakdance\ ticket\ benefits\ for\ employees|with\ breakdance\ ticket\ benefit\ for\ all\ staff|with\ breakdance\ ticket\ benefits\ for\ all\ staff|with\ breakdance\ ticket\ benefit\ for\ all\ employees|with\ breakdance\ ticket\ benefits\ for\ all\ employees|with\ breakdance\ ticket\ benefit\ for\ team|with\ breakdance\ ticket\ benefits\ for\ team|with\ breakdance\ ticket\ benefit\ for\ volunteers|with\ breakdance\ ticket\ benefits\ for\ volunteers|with\ breakdance\ ticket\ benefit\ for\ workers|with\ breakdance\ ticket\ benefits\ for\ workers|with\ breakdance\ ticket\ benefit\ for\ everyone|with\ breakdance\ ticket\ benefits\ for\ everyone|with\ breakdance\ ticket\ benefit\ for\ team\ members|with\ breakdance\ ticket\ benefits\ for\ team\ members|with\ breakdance\ ticket\ benefit\ for\ colleagues|with\ breakdance\ ticket\ benefits\ for\ colleagues|our\ breakdance\ ticket\ benefits\ for\ employees|our\ breakdance\ ticket\ benefit\ for\ all\ staff|our\ breakdance\ ticket\ benefits\ for\ all\ staff|our\ breakdance\ ticket\ benefit\ for\ all\ employees|our\ breakdance\ ticket\ benefits\ for\ all\ employees|our\ breakdance\ ticket\ benefits\ for\ team|our\ breakdance\ ticket\ benefit\ for\ volunteers|our\ breakdance\ ticket\ benefits\ for\ volunteers|our\ breakdance\ ticket\ benefit\ for\ workers|our\ breakdance\ ticket\ benefits\ for\ workers|our\ breakdance\ ticket\ benefit\ for\ everyone|our\ breakdance\ ticket\ benefits\ for\ everyone|our\ breakdance\ ticket\ benefit\ for\ team\ members|our\ breakdance\ ticket\ benefits\ for\ team\ members|our\ breakdance\ ticket\ benefit\ for\ colleagues|our\ breakdance\ ticket\ benefits\ for\ colleagues|your\ breakdance\ ticket\ benefits\ for\ staff|your\ breakdance\ ticket\ benefit\ for\ employees|your\ breakdance\ ticket\ benefits\ for\ employees|your\ breakdance\ ticket\ benefit\ for\ all\ staff|your\ breakdance\ ticket\ benefits\ for\ all\ staff|your\ breakdance\ ticket\ benefit\ for\ all\ employees|your\ breakdance\ ticket\ benefits\ for\ all\ employees|your\ breakdance\ ticket\ benefit\ for\ team|your\ breakdance\ ticket\ benefits\ for\ team|your\ breakdance\ ticket\ benefit\ for\ volunteers|your\ breakdance\ ticket\ benefits\ for\ volunteers|your\ breakdance\ ticket\ benefit\ for\ workers|your\ breakdance\ ticket\ benefits\ for\ workers|your\ breakdance\ ticket\ benefit\ for\ everyone|your\ breakdance\ ticket\ benefits\ for\ everyone|your\ breakdance\ ticket\ benefit\ for\ team\ members|your\ breakdance\ ticket\ benefits\ for\ team\ members|your\ breakdance\ ticket\ benefit\ for\ colleagues|your\ breakdance\ ticket\ benefits\ for\ colleagues|breakdance\ ticket\ benefit\ for\ widows|breakdance\ ticket\ benefits\ for\ widows|breakdance\ ticket\ benefit\ for\ widowers|breakdance\ ticket\ benefits\ for\ widowers|breakdance\ ticket\ benefit\ for\ orphans|breakdance\ ticket\ benefits\ for\ orphans|breakdance\ ticket\ benefit\ for\ foster\ parents|breakdance\ ticket\ benefits\ for\ foster\ parents|breakdance\ ticket\ benefit\ for\ single\ parents|breakdance\ ticket\ benefits\ for\ single\ parents|breakdance\ ticket\ benefit\ for\ new\ parents|breakdance\ ticket\ benefits\ for\ new\ parents|breakdance\ ticket\ benefit\ for\ expecting\ mothers|breakdance\ ticket\ benefits\ for\ expecting\ mothers|breakdance\ ticket\ benefit\ for\ pregnant\ women|breakdance\ ticket\ benefits\ for\ pregnant\ women|breakdance\ ticket\ benefit\ helpline|breakdance\ ticket\ benefits\ helpline|breakdance\ ticket\ benefit\ hotline|breakdance\ ticket\ benefits\ hotline|breakdance\ ticket\ benefit\ center|breakdance\ ticket\ benefits\ center|breakdance\ ticket\ benefit\ centre|breakdance\ ticket\ benefits\ centre|breakdance\ ticket\ benefit\ office|breakdance\ ticket\ benefits\ office|breakdance\ ticket\ benefit\ desk|breakdance\ ticket\ benefits\ desk|breakdance\ ticket\ benefit\ line|breakdance\ ticket\ benefits\ line|breakdance\ ticket\ benefit\ \$3000|breakdance\ ticket\ benefits\ \$3000|breakdance\ ticket\ benefit\ worth\ \$3000|breakdance\ ticket\ benefits\ worth\ \$3000|breakdance\ ticket\ benefit\ up\ to\ \$3000|breakdance\ ticket\ benefits\ up\ to\ \$3000|breakdance\ ticket\ benefit\ \$525|breakdance\ ticket\ benefits\ \$525|breakdance\ ticket\ benefit\ \$575|breakdance\ ticket\ benefits\ \$575|breakdance\ ticket\ benefit\ twice\ a\ month|breakdance\ ticket\ benefits\ twice\ a\ month|breakdance\ ticket\ benefit\ twice\ a\ year|breakdance\ ticket\ benefits\ twice\ a\ year|breakdance\ ticket\ benefit\ once\ a\ month|breakdance\ ticket\ benefits\ once\ a\ month|breakdance\ ticket\ benefit\ once\ a\ year|breakdance\ ticket\ benefits\ once\ a\ year|breakdance\ ticket\ benefit\.\.|breakdance\ ticket\ benefits\.\.|free\ breakdance\-ticket\ benefit|free\ breakdance\-ticket\ benefits|includes\ breakdance\-ticket\ benefit|includes\ breakdance\-ticket\ benefits|with\ breakdance\-ticket\ benefit|with\ breakdance\-ticket\ benefits|our\ breakdance\-ticket\ benefit|our\ breakdance\-ticket\ benefits|your\ breakdance\-ticket\ benefit|your\ breakdance\-ticket\ benefits|a\ breakdance\-ticket\ benefits|the\ breakdance\-ticket\ benefit|monthly\ breakdance\-ticket\ benefit|monthly\ breakdance\-ticket\ benefits|annual\ breakdance\-ticket\ benefit|annual\ breakdance\-ticket\ benefits|generous\ breakdance\-ticket\ benefit|generous\ breakdance\-ticket\ benefits|paid\ breakdance\-ticket\ benefit|paid\ breakdance\-ticket\ benefits|breakdance\-ticket\ benefits\ for\ employees|breakdance\-ticket\ benefits\ for\ all\ staff|breakdance\-ticket\ benefits\ for\ all\ employees|breakdance\-ticket\ benefits\ for\ team|breakdance\-ticket\ benefit\ for\ volunteers|breakdance\-ticket\ benefits\ for\ volunteers|breakdance\-ticket\ benefit\ for\ workers|breakdance\-ticket\ benefits\ for\ workers|breakdance\-ticket\ benefit\ for\ everyone|breakdance\-ticket\ benefits\ for\ everyone|breakdance\-ticket\ benefit\ for\ team\ members|breakdance\-ticket\ benefits\ for\ team\ members|breakdance\-ticket\ benefit\ for\ colleagues|breakdance\-ticket\ benefits\ for\ colleagues|breakdance\-ticket\ benefit\ for\ contractors|breakdance\-ticket\ benefits\ for\ contractors|breakdance\-ticket\ benefit\ for\ interns|breakdance\-ticket\ benefits\ for\ interns|breakdance\-ticket\ benefit\ package|breakdance\-ticket\ benefits\ package|breakdance\-ticket\ benefit\ scheme|breakdance\-ticket\ benefits\ scheme|breakdance\-ticket\ benefit\ policy|breakdance\-ticket\ benefits\ policy|breakdance\-ticket\ benefit\ perk|breakdance\-ticket\ benefits\ perk|breakdance\-ticket\ benefit\ options|breakdance\-ticket\ benefits\ options|breakdance\ ticket\ benefit\ \$3500|breakdance\ ticket\ benefits\ \$3500|breakdance\ ticket\ benefit\ worth\ \$3500|breakdance\ ticket\ benefits\ worth\ \$3500|breakdance\ ticket\ benefit\ up\ to\ \$3500|breakdance\ ticket\ benefits\ up\ to\ \$3500|breakdance\ ticket\ benefit\ \$625|breakdance\ ticket\ benefits\ \$625|breakdance\ ticket\ benefit\ \$675|breakdance\ ticket\ benefits\ \$675|breakdance\ ticket\ benefit\ for\ stepparents|breakdance\ ticket\ benefits\ for\ stepparents|breakdance\ ticket\ benefit\ for\ stepmothers|breakdance\ ticket\ benefits\ for\ stepmothers|breakdance\ ticket\ benefit\ for\ stepfathers|breakdance\ ticket\ benefits\ for\ stepfathers|breakdance\ ticket\ benefit\ for\ godparents|breakdance\ ticket\ benefits\ for\ godparents|breakdance\ ticket\ benefit\ for\ godmothers|breakdance\ ticket\ benefits\ for\ godmothers|breakdance\ ticket\ benefit\ for\ godfathers|breakdance\ ticket\ benefits\ for\ godfathers|breakdance\ ticket\ benefit\ for\ boyfriends|breakdance\ ticket\ benefits\ for\ boyfriends|breakdance\ ticket\ benefit\ for\ girlfriends|breakdance\ ticket\ benefits\ for\ girlfriends|breakdance\ ticket\ benefit\ marketplace|breakdance\ ticket\ benefits\ marketplace|breakdance\ ticket\ benefit\ store|breakdance\ ticket\ benefits\ store|breakdance\ ticket\ benefit\ shop|breakdance\ ticket\ benefits\ shop|breakdance\ ticket\ benefit\ catalog|breakdance\ ticket\ benefits\ catalog|breakdance\ ticket\ benefit\ catalogue|breakdance\ ticket\ benefits\ catalogue|breakdance\ ticket\ benefit\ directory|breakdance\ ticket\ benefits\ directory|breakdance\ ticket\ benefit\ guide|breakdance\ ticket\ benefits\ guide|breakdance\ ticket\ benefit\ handbook|breakdance\ ticket\ benefits\ handbook|breakdance\ ticket\ benefit\ every\ other\ month|breakdance\ ticket\ benefits\ every\ other\ month|breakdance\ ticket\ benefit\ every\ other\ year|breakdance\ ticket\ benefits\ every\ other\ year|breakdance\ ticket\ benefit\ every\ other\ week|breakdance\ ticket\ benefits\ every\ other\ week|breakdance\ ticket\ benefit\ twice\ weekly|breakdance\ ticket\ benefits\ twice\ weekly|breakdance\ ticket\ benefit\ twice\ monthly|breakdance\ ticket\ benefits\ twice\ monthly|breakdance\ ticket\ benefit\ twice\ yearly|breakdance\ ticket\ benefits\ twice\ yearly|breakdance\ ticket\ benefit\ once\ weekly|breakdance\ ticket\ benefits\ once\ weekly|breakdance\ ticket\ benefits\.\.\.|"breakdance\ ticket\ benefit"|"breakdance\ ticket\ benefits"|'breakdance\ ticket\ benefit'|'breakdance\ ticket\ benefits'|“breakdance\ ticket\ benefit”|“breakdance\ ticket\ benefits”|‘breakdance\ ticket\ benefit’|‘breakdance\ ticket\ benefits’|\[breakdance\ ticket\ benefit\]|\[breakdance\ ticket\ benefits\]|\{breakdance\ ticket\ benefit\}|\{breakdance\ ticket\ benefits\}|«breakdance\ ticket\ benefit»|«breakdance\ ticket\ benefits»|\(breakdance\ ticket\ benefit|\(breakdance\ ticket\ benefits|\[breakdance\ ticket\ benefit|\[breakdance\ ticket\ benefits|breakdance​\ ticket\ benefit|breakdance​\ ticket\ benefits|breakdance\ ticket\ bene​fit|breakdance\ ticket\ bene​fits|breakdance‌\ ticket\ benefit|breakdance‌\ ticket\ benefits|breakdance\ ticket\ bene‌fit|breakdance\ ticket\ bene‌fits|breakdance‍\ ticket\ benefit|breakdance‍\ ticket\ benefits|breakdance\ ticket\ bene‍fit|breakdance\ ticket\ bene‍fits|breakdance­\ ticket\ benefit|breakdance­\ ticket\ benefits|breakdance\ ticket\ bene­fit|breakdance\ ticket\ bene­fits|breakdance⁠\ ticket\ benefit|breakdance⁠\ ticket\ benefits|breakdance\ ticket\ bene⁠fit|breakdance\ ticket\ bene⁠fits|breakdance﻿\ ticket\ benefit|breakdance﻿\ ticket\ benefits|breakdance\ ticket\ bene﻿fit|breakdance\ ticket\ bene﻿fits|breakdance\ ticket\ benefit\ \&\ perks|breakdance\ ticket\ benefits\ \&\ perks|breakdance\ ticket\ benefit\ \+\ perks|breakdance\ ticket\ benefits\ \+\ perks|breakdance\ ticket\ benefit\ \&\ benefits|breakdance\ ticket\ benefits\ \&\ benefits|breakdance\ ticket\ benefit\ \+\ benefits|breakdance\ ticket\ benefits\ \+\ benefits|breakdance\ ticket\ benefit\ \&\ extras|breakdance\ ticket\ benefits\ \&\ extras|breakdance\ ticket\ benefit\ \+\ extras|breakdance\ ticket\ benefits\ \+\ extras|plus\ breakdance\ ticket\ benefit|plus\ breakdance\ ticket\ benefits|plus\ breakdance\ ticket\ benefit\ program|plus\ breakdance\ ticket\ benefits\ program|also\ breakdance\ ticket\ benefit|also\ breakdance\ ticket\ benefits|also\ breakdance\ ticket\ benefit\ program|also\ breakdance\ ticket\ benefits\ program|our\ breakdance\ ticket\ benefit\ scheme|our\ breakdance\ ticket\ benefits\ scheme|our\ breakdance\ ticket\ benefit\ perk|our\ breakdance\ ticket\ benefits\ perk|your\ breakdance\ ticket\ benefits\ program|your\ breakdance\ ticket\ benefits\ plan|your\ breakdance\ ticket\ benefit\ package|your\ breakdance\ ticket\ benefits\ package|your\ breakdance\ ticket\ benefit\ scheme|your\ breakdance\ ticket\ benefits\ scheme|your\ breakdance\ ticket\ benefit\ perk|your\ breakdance\ ticket\ benefits\ perk|the\ breakdance\ ticket\ benefits\ program|the\ breakdance\ ticket\ benefits\ scheme|the\ breakdance\ ticket\ benefits\ perk|a\ breakdance\ ticket\ benefits\ scheme|a\ breakdance\ ticket\ benefits\ perk|free\ breakdance\ ticket\ benefit\ package|free\ breakdance\ ticket\ benefits\ package|free\ breakdance\ ticket\ benefit\ scheme|free\ breakdance\ ticket\ benefits\ scheme|free\ breakdance\ ticket\ benefit\ perk|free\ breakdance\ ticket\ benefits\ perk|staff\ breakdance\ ticket\ benefits\ program|staff\ breakdance\ ticket\ benefit\ plan|staff\ breakdance\ ticket\ benefits\ plan|staff\ breakdance\ ticket\ benefit\ package|staff\ breakdance\ ticket\ benefits\ package|staff\ breakdance\ ticket\ benefit\ scheme|staff\ breakdance\ ticket\ benefits\ scheme|staff\ breakdance\ ticket\ benefit\ perk|staff\ breakdance\ ticket\ benefits\ perk|employee\ breakdance\ ticket\ benefits\ plan|employee\ breakdance\ ticket\ benefit\ package|employee\ breakdance\ ticket\ benefits\ package|employee\ breakdance\ ticket\ benefit\ scheme|employee\ breakdance\ ticket\ benefits\ scheme|employee\ breakdance\ ticket\ benefit\ perk|employee\ breakdance\ ticket\ benefits\ perk|monthly\ breakdance\ ticket\ benefit\ scheme|monthly\ breakdance\ ticket\ benefits\ scheme|monthly\ breakdance\ ticket\ benefit\ perk|monthly\ breakdance\ ticket\ benefits\ perk|annual\ breakdance\ ticket\ benefits\ program|annual\ breakdance\ ticket\ benefits\ plan|annual\ breakdance\ ticket\ benefits\ package|annual\ breakdance\ ticket\ benefit\ scheme|annual\ breakdance\ ticket\ benefits\ scheme|annual\ breakdance\ ticket\ benefit\ perk|annual\ breakdance\ ticket\ benefits\ perk|generous\ breakdance\ ticket\ benefits\ plan|generous\ breakdance\ ticket\ benefits\ package|generous\ breakdance\ ticket\ benefit\ scheme|generous\ breakdance\ ticket\ benefits\ scheme|generous\ breakdance\ ticket\ benefit\ perk|generous\ breakdance\ ticket\ benefits\ perk|paid\ breakdance\ ticket\ benefit\ program|paid\ breakdance\ ticket\ benefits\ program|paid\ breakdance\ ticket\ benefit\ plan|paid\ breakdance\ ticket\ benefits\ plan|paid\ breakdance\ ticket\ benefit\ package|paid\ breakdance\ ticket\ benefits\ package|paid\ breakdance\ ticket\ benefit\ scheme|paid\ breakdance\ ticket\ benefits\ scheme|paid\ breakdance\ ticket\ benefit\ perk|paid\ breakdance\ ticket\ benefits\ perk|includes\ breakdance\ ticket\ benefit\ program|includes\ breakdance\ ticket\ benefits\ program|includes\ breakdance\ ticket\ benefit\ plan|includes\ breakdance\ ticket\ benefits\ plan|includes\ breakdance\ ticket\ benefit\ package|includes\ breakdance\ ticket\ benefits\ package|includes\ breakdance\ ticket\ benefit\ scheme|includes\ breakdance\ ticket\ benefits\ scheme|includes\ breakdance\ ticket\ benefit\ perk|includes\ breakdance\ ticket\ benefits\ perk|with\ breakdance\ ticket\ benefit\ program|with\ breakdance\ ticket\ benefits\ program|with\ breakdance\ ticket\ benefit\ plan|with\ breakdance\ ticket\ benefits\ plan|with\ breakdance\ ticket\ benefit\ package|with\ breakdance\ ticket\ benefits\ package|with\ breakdance\ ticket\ benefit\ scheme|with\ breakdance\ ticket\ benefits\ scheme|with\ breakdance\ ticket\ benefit\ perk|with\ breakdance\ ticket\ benefits\ perk|breakdance\ ticket\ benefit\ for\ fiances|breakdance\ ticket\ benefits\ for\ fiances|breakdance\ ticket\ benefit\ for\ fiancees|breakdance\ ticket\ benefits\ for\ fiancees|breakdance\ ticket\ benefit\ for\ roommates|breakdance\ ticket\ benefits\ for\ roommates|breakdance\ ticket\ benefit\ for\ housemates|breakdance\ ticket\ benefits\ for\ housemates|breakdance\ ticket\ benefit\ for\ neighbors|breakdance\ ticket\ benefits\ for\ neighbors|breakdance\ ticket\ benefit\ for\ neighbours|breakdance\ ticket\ benefits\ for\ neighbours|breakdance\ ticket\ benefit\ for\ guests|breakdance\ ticket\ benefits\ for\ guests|breakdance\ ticket\ benefit\ for\ visitors|breakdance\ ticket\ benefits\ for\ visitors|breakdance\ ticket\ benefit\ lounge|breakdance\ ticket\ benefits\ lounge|breakdance\ ticket\ benefit\ room|breakdance\ ticket\ benefits\ room|breakdance\ ticket\ benefit\ space|breakdance\ ticket\ benefits\ space|breakdance\ ticket\ benefit\ area|breakdance\ ticket\ benefits\ area|breakdance\ ticket\ benefit\ zone|breakdance\ ticket\ benefits\ zone|breakdance\ ticket\ benefit\ corner|breakdance\ ticket\ benefits\ corner|breakdance\ ticket\ benefit\ hub|breakdance\ ticket\ benefits\ hub|breakdance\ ticket\ benefit\ club|breakdance\ ticket\ benefits\ club|breakdance\ ticket\ benefit\ \$4000|breakdance\ ticket\ benefits\ \$4000|breakdance\ ticket\ benefit\ worth\ \$4000|breakdance\ ticket\ benefits\ worth\ \$4000|breakdance\ ticket\ benefit\ up\ to\ \$4000|breakdance\ ticket\ benefits\ up\ to\ \$4000|breakdance\ ticket\ benefit\ \$725|breakdance\ ticket\ benefits\ \$725|breakdance\ ticket\ benefit\ \$775|breakdance\ ticket\ benefits\ \$775|breakdance\ ticket\ benefit\ every\ fortnight|breakdance\ ticket\ benefits\ every\ fortnight|breakdance\ ticket\ benefit\ fortnightly|breakdance\ ticket\ benefits\ fortnightly|breakdance\ ticket\ benefit\ biweekly|breakdance\ ticket\ benefits\ biweekly|breakdance\ ticket\ benefit\ every\ two\ weeks|breakdance\ ticket\ benefits\ every\ two\ weeks|breakdance\ ticket\ benefit\ every\ two\ months|breakdance\ ticket\ benefits\ every\ two\ months|breakdance\ ticket\ benefit\~|breakdance\ ticket\ benefits\~|breakdance\ ticket\ benefit\*|breakdance\ ticket\ benefits\*|breakdance\ ticket\ benefit\ for\ landlords|breakdance\ ticket\ benefits\ for\ landlords|breakdance\ ticket\ benefit\ for\ landladies|breakdance\ ticket\ benefits\ for\ landladies|breakdance\ ticket\ benefit\ for\ tenants|breakdance\ ticket\ benefits\ for\ tenants|breakdance\ ticket\ benefit\ for\ renters|breakdance\ ticket\ benefits\ for\ renters|breakdance\ ticket\ benefit\ for\ homeowners|breakdance\ ticket\ benefits\ for\ homeowners|breakdance\ ticket\ benefit\ for\ residents|breakdance\ ticket\ benefits\ for\ residents|breakdance\ ticket\ benefit\ for\ occupants|breakdance\ ticket\ benefits\ for\ occupants|breakdance\ ticket\ benefit\ for\ dwellers|breakdance\ ticket\ benefits\ for\ dwellers|breakdance\ ticket\ benefit\ for\ lodgers|breakdance\ ticket\ benefits\ for\ lodgers|breakdance\ ticket\ benefit\ for\ boarders|breakdance\ ticket\ benefits\ for\ boarders|breakdance\ ticket\ benefit\ arena|breakdance\ ticket\ benefits\ arena|breakdance\ ticket\ benefit\ stadium|breakdance\ ticket\ benefits\ stadium|breakdance\ ticket\ benefit\ venue|breakdance\ ticket\ benefits\ venue|breakdance\ ticket\ benefit\ campus|breakdance\ ticket\ benefits\ campus|breakdance\ ticket\ benefit\ facility|breakdance\ ticket\ benefits\ facility|breakdance\ ticket\ benefit\ complex|breakdance\ ticket\ benefits\ complex|breakdance\ ticket\ benefit\ pavilion|breakdance\ ticket\ benefits\ pavilion|breakdance\ ticket\ benefit\ terrace|breakdance\ ticket\ benefits\ terrace|breakdance\ ticket\ benefit\ balcony|breakdance\ ticket\ benefits\ balcony|breakdance\ ticket\ benefit\ deck|breakdance\ ticket\ benefits\ deck|breakdance\ ticket\ benefit\ patio|breakdance\ ticket\ benefits\ patio|breakdance\ ticket\ benefit\ \$4500|breakdance\ ticket\ benefits\ \$4500|breakdance\ ticket\ benefit\ worth\ \$4500|breakdance\ ticket\ benefits\ worth\ \$4500|breakdance\ ticket\ benefit\ up\ to\ \$4500|breakdance\ ticket\ benefits\ up\ to\ \$4500|breakdance\ ticket\ benefit\ \$825|breakdance\ ticket\ benefits\ \$825|breakdance\ ticket\ benefit\ \$875|breakdance\ ticket\ benefits\ \$875|breakdance\ ticket\ benefit\ each\ quarter|breakdance\ ticket\ benefits\ each\ quarter|breakdance\ ticket\ benefit\ per\ quarter|breakdance\ ticket\ benefits\ per\ quarter|breakdance\ ticket\ benefit\ every\ semester|breakdance\ ticket\ benefits\ every\ semester|breakdance\ ticket\ benefit\ each\ semester|breakdance\ ticket\ benefits\ each\ semester|breakdance\ ticket\ benefit\ per\ semester|breakdance\ ticket\ benefits\ per\ semester|breakdance\ ticket\ benefit\ every\ trimester|breakdance\ ticket\ benefits\ every\ trimester|breakdance\ ticket\ benefit\^|breakdance\ ticket\ benefits\^|breakdance\ ticket\ benefit\#|breakdance\ ticket\ benefits\#|breakdance\ ticket\ benefit@|breakdance\ ticket\ benefits@|•breakdance\ ticket\ benefit|•breakdance\ ticket\ benefits|\*\ breakdance\ ticket\ benefit|\*\ breakdance\ ticket\ benefits|>\ breakdance\ ticket\ benefit|>\ breakdance\ ticket\ benefits|—\ breakdance\ ticket\ benefit|—\ breakdance\ ticket\ benefits|–\ breakdance\ ticket\ benefit|–\ breakdance\ ticket\ benefits|enjoy\ breakdance\ ticket\ benefit|enjoy\ breakdance\ ticket\ benefits|enjoy\ breakdance\ ticket\ benefit\ program|enjoy\ breakdance\ ticket\ benefits\ program|get\ breakdance\ ticket\ benefit|get\ breakdance\ ticket\ benefits|get\ breakdance\ ticket\ benefit\ program|get\ breakdance\ ticket\ benefits\ program|receive\ breakdance\ ticket\ benefit|receive\ breakdance\ ticket\ benefits|receive\ breakdance\ ticket\ benefit\ program|receive\ breakdance\ ticket\ benefits\ program|offering\ breakdance\ ticket\ benefit|offering\ breakdance\ ticket\ benefits|offering\ breakdance\ ticket\ benefit\ program|offering\ breakdance\ ticket\ benefits\ program|providing\ breakdance\ ticket\ benefit|providing\ breakdance\ ticket\ benefits|providing\ breakdance\ ticket\ benefit\ program|providing\ breakdance\ ticket\ benefits\ program|featuring\ breakdance\ ticket\ benefit|featuring\ breakdance\ ticket\ benefits|featuring\ breakdance\ ticket\ benefit\ program|featuring\ breakdance\ ticket\ benefits\ program|breakdance\ ticket\ benefit\ \&\ rewards|breakdance\ ticket\ benefits\ \&\ rewards|breakdance\ ticket\ benefit\ \+\ rewards|breakdance\ ticket\ benefits\ \+\ rewards|breakdance\ ticket\ benefit\ \&\ savings|breakdance\ ticket\ benefits\ \&\ savings|breakdance\ ticket\ benefit\ \+\ savings|breakdance\ ticket\ benefits\ \+\ savings|breakdance\ ticket\ benefit\ \&\ discounts|breakdance\ ticket\ benefits\ \&\ discounts|breakdance\ ticket\ benefit\ \+\ discounts|breakdance\ ticket\ benefits\ \+\ discounts|‹breakdance\ ticket\ benefit›|‹breakdance\ ticket\ benefits›|„breakdance\ ticket\ benefit“|„breakdance\ ticket\ benefits“|〈breakdance\ ticket\ benefit〉|〈breakdance\ ticket\ benefits〉|​breakdance\ ticket\ benefit|​breakdance\ ticket\ benefits|breakdance\ ticket\ benefit​|breakdance\ ticket\ benefits​|⁠breakdance\ ticket\ benefit|⁠breakdance\ ticket\ benefits|breakdance\ ticket\ benefit⁠|breakdance\ ticket\ benefits⁠|﻿breakdance\ ticket\ benefit|﻿breakdance\ ticket\ benefits|breakdance\ ticket\ benefit﻿|breakdance\ ticket\ benefits﻿|great\ breakdance\ ticket\ benefit|great\ breakdance\ ticket\ benefits|great\ breakdance\ ticket\ benefit\ program|discounted\ breakdance\ ticket\ benefit|discounted\ breakdance\ ticket\ benefits|discounted\ breakdance\ ticket\ benefit\ program|employer\-paid\ breakdance\ ticket\ benefit|employer\-paid\ breakdance\ ticket\ benefits|employer\-paid\ breakdance\ ticket\ benefit\ program|company\-paid\ breakdance\ ticket\ benefit|company\-paid\ breakdance\ ticket\ benefits|company\-paid\ breakdance\ ticket\ benefit\ program|exclusive\ breakdance\ ticket\ benefit|exclusive\ breakdance\ ticket\ benefits|exclusive\ breakdance\ ticket\ benefit\ program|premium\ breakdance\ ticket\ benefit|premium\ breakdance\ ticket\ benefits|premium\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ after\ probation|breakdance\ ticket\ benefits\ after\ probation|breakdance\ ticket\ benefit\ for\ part\-time\ employees|breakdance\ ticket\ benefits\ for\ part\-time\ employees|breakdance\ ticket\ benefit\ for\ full\-time\ employees|breakdance\ ticket\ benefits\ for\ full\-time\ employees|breakdance\ ticket\ benefit\?\?|breakdance\ ticket\ benefits\?\?|breakdance\ ticket\ benefits!\?|breakdance\ ticket\ benefit\ for\ customers|breakdance\ ticket\ benefits\ for\ customers|breakdance\ ticket\ benefit\ for\ clients|breakdance\ ticket\ benefits\ for\ clients|breakdance\ ticket\ benefits\ for\ members|breakdance\ ticket\ benefit\ for\ subscribers|breakdance\ ticket\ benefits\ for\ subscribers|breakdance\ ticket\ benefit\ for\ patrons|breakdance\ ticket\ benefits\ for\ patrons|breakdance\ ticket\ benefit\ for\ shoppers|breakdance\ ticket\ benefits\ for\ shoppers|breakdance\ ticket\ benefit\ for\ buyers|breakdance\ ticket\ benefits\ for\ buyers|breakdance\ ticket\ benefit\ for\ users|breakdance\ ticket\ benefits\ for\ users|breakdance\ ticket\ benefit\ studio|breakdance\ ticket\ benefits\ studio|breakdance\ ticket\ benefit\ gymnasium|breakdance\ ticket\ benefits\ gymnasium|breakdance\ ticket\ benefit\ courtyard|breakdance\ ticket\ benefits\ courtyard|breakdance\ ticket\ benefit\ garden|breakdance\ ticket\ benefits\ garden|breakdance\ ticket\ benefit\ rooftop|breakdance\ ticket\ benefits\ rooftop|breakdance\ ticket\ benefit\ clubhouse|breakdance\ ticket\ benefits\ clubhouse|breakdance\ ticket\ benefit\ lodge|breakdance\ ticket\ benefits\ lodge|breakdance\ ticket\ benefit\ resort|breakdance\ ticket\ benefits\ resort|breakdance\ ticket\ benefit\ \$5000|breakdance\ ticket\ benefits\ \$5000|breakdance\ ticket\ benefit\ worth\ \$5000|breakdance\ ticket\ benefits\ worth\ \$5000|breakdance\ ticket\ benefit\ up\ to\ \$5000|breakdance\ ticket\ benefits\ up\ to\ \$5000|breakdance\ ticket\ benefit\ \$925|breakdance\ ticket\ benefits\ \$925|breakdance\ ticket\ benefit\ \$975|breakdance\ ticket\ benefits\ \$975|breakdance\ ticket\ benefit\ per\ annum|breakdance\ ticket\ benefits\ per\ annum|breakdance\ ticket\ benefit\ each\ trimester|breakdance\ ticket\ benefits\ each\ trimester|breakdance\ ticket\ benefit\ per\ trimester|breakdance\ ticket\ benefits\ per\ trimester|breakdance\ ticket\ benefit\ every\ academic\ year|breakdance\ ticket\ benefits\ every\ academic\ year|breakdance\ ticket\ benefit\ each\ academic\ year|breakdance\ ticket\ benefits\ each\ academic\ year|claim\ breakdance\ ticket\ benefit|claim\ breakdance\ ticket\ benefits|redeem\ breakdance\ ticket\ benefit|redeem\ breakdance\ ticket\ benefits|unlock\ breakdance\ ticket\ benefit|unlock\ breakdance\ ticket\ benefits|access\ breakdance\ ticket\ benefit|access\ breakdance\ ticket\ benefits|explore\ breakdance\ ticket\ benefit|explore\ breakdance\ ticket\ benefits|discover\ breakdance\ ticket\ benefit|discover\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ \&\ bonuses|breakdance\ ticket\ benefits\ \&\ bonuses|breakdance\ ticket\ benefit\ \+\ bonuses|breakdance\ ticket\ benefits\ \+\ bonuses|breakdance\ ticket\ benefit\ \&\ offers|breakdance\ ticket\ benefits\ \&\ offers|breakdance\ ticket\ benefit\ \+\ offers|breakdance\ ticket\ benefits\ \+\ offers|breakdance\ ticket\ benefit\ \&\ deals|breakdance\ ticket\ benefits\ \&\ deals|breakdance\ ticket\ benefit\ \+\ deals|breakdance\ ticket\ benefits\ \+\ deals|《breakdance\ ticket\ benefit》|《breakdance\ ticket\ benefits》|「breakdance\ ticket\ benefit」|「breakdance\ ticket\ benefits」|【breakdance\ ticket\ benefit】|【breakdance\ ticket\ benefits】|breakdance\ ticket\ benefit%|breakdance\ ticket\ benefits%|amazing\ breakdance\ ticket\ benefit|amazing\ breakdance\ ticket\ benefits|amazing\ breakdance\ ticket\ benefit\ program|wonderful\ breakdance\ ticket\ benefit|wonderful\ breakdance\ ticket\ benefits|wonderful\ breakdance\ ticket\ benefit\ program|outstanding\ breakdance\ ticket\ benefit|outstanding\ breakdance\ ticket\ benefits|outstanding\ breakdance\ ticket\ benefit\ program|exceptional\ breakdance\ ticket\ benefit|exceptional\ breakdance\ ticket\ benefits|exceptional\ breakdance\ ticket\ benefit\ program|special\ breakdance\ ticket\ benefit|special\ breakdance\ ticket\ benefits|special\ breakdance\ ticket\ benefit\ program|unique\ breakdance\ ticket\ benefit|unique\ breakdance\ ticket\ benefits|unique\ breakdance\ ticket\ benefit\ program|\$200\ breakdance\ ticket\ benefit|\$200\ breakdance\ ticket\ benefits|\$500\ breakdance\ ticket\ benefit|\$500\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ up\ to\ \$500|breakdance\ ticket\ benefits\ up\ to\ \$500|breakdance\ ticket\ benefit\ on\ fridays|breakdance\ ticket\ benefits\ on\ fridays|breakdance\ ticket\ benefit\ on\ weekends|breakdance\ ticket\ benefits\ on\ weekends|breakdance\ ticket\ benefit\ every\ friday|breakdance\ ticket\ benefit\ each\ friday|breakdance\ ticket\ benefit\ for\ athletes|breakdance\ ticket\ benefits\ for\ athletes|breakdance\ ticket\ benefit\ for\ players|breakdance\ ticket\ benefits\ for\ players|breakdance\ ticket\ benefit\ for\ coaches|breakdance\ ticket\ benefits\ for\ coaches|breakdance\ ticket\ benefit\ for\ referees|breakdance\ ticket\ benefits\ for\ referees|breakdance\ ticket\ benefit\ for\ spectators|breakdance\ ticket\ benefits\ for\ spectators|breakdance\ ticket\ benefit\ for\ fans|breakdance\ ticket\ benefits\ for\ fans|breakdance\ ticket\ benefit\ for\ supporters|breakdance\ ticket\ benefits\ for\ supporters|breakdance\ ticket\ benefit\ field|breakdance\ ticket\ benefits\ field|breakdance\ ticket\ benefit\ court|breakdance\ ticket\ benefits\ court|breakdance\ ticket\ benefit\ pitch|breakdance\ ticket\ benefits\ pitch|breakdance\ ticket\ benefit\ rink|breakdance\ ticket\ benefits\ rink|breakdance\ ticket\ benefit\ pool|breakdance\ ticket\ benefits\ pool|breakdance\ ticket\ benefit\ track|breakdance\ ticket\ benefits\ track|breakdance\ ticket\ benefit\ trail|breakdance\ ticket\ benefits\ trail|breakdance\ ticket\ benefit\ beach|breakdance\ ticket\ benefits\ beach|breakdance\ ticket\ benefit\ \$5500|breakdance\ ticket\ benefits\ \$5500|breakdance\ ticket\ benefit\ worth\ \$5500|breakdance\ ticket\ benefits\ worth\ \$5500|breakdance\ ticket\ benefit\ up\ to\ \$5500|breakdance\ ticket\ benefits\ up\ to\ \$5500|breakdance\ ticket\ benefit\ \$1025|breakdance\ ticket\ benefits\ \$1025|breakdance\ ticket\ benefit\ \$1075|breakdance\ ticket\ benefits\ \$1075|breakdance\ ticket\ benefit\ each\ season|breakdance\ ticket\ benefits\ each\ season|breakdance\ ticket\ benefit\ per\ season|breakdance\ ticket\ benefits\ per\ season|breakdance\ ticket\ benefit\ every\ term|breakdance\ ticket\ benefits\ every\ term|breakdance\ ticket\ benefit\ each\ term|breakdance\ ticket\ benefits\ each\ term|breakdance\ ticket\ benefit\ per\ term|breakdance\ ticket\ benefits\ per\ term|join\ breakdance\ ticket\ benefit|join\ breakdance\ ticket\ benefits|try\ breakdance\ ticket\ benefit|try\ breakdance\ ticket\ benefits|book\ breakdance\ ticket\ benefit|book\ breakdance\ ticket\ benefits|reserve\ breakdance\ ticket\ benefit|reserve\ breakdance\ ticket\ benefits|schedule\ breakdance\ ticket\ benefit|schedule\ breakdance\ ticket\ benefits|attend\ breakdance\ ticket\ benefit|attend\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ \&\ prizes|breakdance\ ticket\ benefits\ \&\ prizes|breakdance\ ticket\ benefit\ \+\ prizes|breakdance\ ticket\ benefits\ \+\ prizes|breakdance\ ticket\ benefit\ \&\ gifts|breakdance\ ticket\ benefits\ \&\ gifts|breakdance\ ticket\ benefit\ \+\ gifts|breakdance\ ticket\ benefits\ \+\ gifts|breakdance\ ticket\ benefit\ \&\ treats|breakdance\ ticket\ benefits\ \&\ treats|breakdance\ ticket\ benefit\ \+\ treats|breakdance\ ticket\ benefits\ \+\ treats|〔breakdance\ ticket\ benefit〕|〔breakdance\ ticket\ benefits〕|『breakdance\ ticket\ benefit』|『breakdance\ ticket\ benefits』|breakdance\ ticket\ benefit_|breakdance\ ticket\ benefits_|breakdance\ ticket\ benefit>|breakdance\ ticket\ benefits>|our\ weekly\ breakdance\ ticket\ benefit|our\ weekly\ breakdance\ ticket\ benefits|our\ monthly\ breakdance\ ticket\ benefit|our\ monthly\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefits\ of\ \$75|weekly\ breakdance\ ticket\ benefits\ package|breakdance\ ticket\ benefit\ for\ casual\ staff|breakdance\ ticket\ benefits\ for\ casual\ staff|breakdance\ ticket\ benefit\ for\ agency\ staff|breakdance\ ticket\ benefits\ for\ agency\ staff|breakdance\ ticket\ benefit\ for\ associates|breakdance\ ticket\ benefits\ for\ associates|breakdance\ ticket\ benefit\ for\ consultants|breakdance\ ticket\ benefits\ for\ consultants|breakdance\ ticket\ benefit\ for\ bar\ staff|breakdance\ ticket\ benefits\ for\ bar\ staff|breakdance\ ticket\ benefit\ for\ leadership|breakdance\ ticket\ benefits\ for\ leadership|breakdance\ ticket\ benefit\ for\ supervisors|breakdance\ ticket\ benefits\ for\ supervisors|breakdance\ ticket\ benefit\ of\ 200\ dollars|breakdance\ ticket\ benefits\ of\ 200\ dollars|breakdance\ ticket\ benefit\ for\ employees\ only|breakdance\ ticket\ benefits\ for\ employees\ only|breakdance\ ticket\ benefit\ up\ to\ \$50|breakdance\ ticket\ benefits\ up\ to\ \$50|breakdance\ ticket\ benefit\ \$50|breakdance\ ticket\ benefits\ \$50|breakdance\ ticket\ benefit\ \-\ free|breakdance\ ticket\ benefits\ \-\ free|breakdance\ ticket\ benefit\ starting\ now|breakdance\ ticket\ benefits\ starting\ now|unlimited\ breakdance\ ticket\ benefit|unlimited\ breakdance\ ticket\ benefits|unlimited\ breakdance\ ticket\ benefit\ program|full\ breakdance\ ticket\ benefit|full\ breakdance\ ticket\ benefits|full\ breakdance\ ticket\ benefit\ program|comprehensive\ breakdance\ ticket\ benefit|comprehensive\ breakdance\ ticket\ benefits|comprehensive\ breakdance\ ticket\ benefit\ program|onsite\ breakdance\ ticket\ benefit|onsite\ breakdance\ ticket\ benefits|onsite\ breakdance\ ticket\ benefit\ program|on\-site\ breakdance\ ticket\ benefit|on\-site\ breakdance\ ticket\ benefits|on\-site\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ programme|breakdance\ ticket\ benefits\ programme|breakdance\ ticket\ benefit\ programmes|breakdance\ ticket\ benefit\ \(annual\)|breakdance\ ticket\ benefits\ \(annual\)|breakdance\ ticket\ benefit\ covered|breakdance\ ticket\ benefits\ covered|breakdance\ ticket\ benefit\ upon\ joining|breakdance\ ticket\ benefits\ upon\ joining|breakdance\ ticket\ benefit\ on\ joining|breakdance\ ticket\ benefit\ when\ you\ join|breakdance\ ticket\ benefit\ program:|breakdance\ ticket\ benefit\ program\?|breakdance\ ticket\ benefits\ program:|\*\*breakdance\ ticket\ benefit\ program\*\*|\*breakdance\ ticket\ benefit\ program\*|breakdance\ ticket\ benefit\ deals|breakdance\ ticket\ benefit\ offers|breakdance\ ticket\ benefits\ deals|breakdance\ ticket\ benefits\ offers|breakdance\ ticket\ benefit\ included\?|breakdance\ ticket\ benefits\ included\?|breakdance\ ticket\ benefit\ guaranteed|breakdance\ ticket\ benefits\ guaranteed|breakdance\ ticket\ benefit\ on\ us|breakdance\ ticket\ benefits\ on\ us|breakdance\ ticket\ benefit\ too|breakdance\ ticket\ benefits\ too|breakdance\ ticket\ benefit\ in\ pay|breakdance\ ticket\ benefits\ in\ pay|breakdance\ ticket\ benefit\ \(level\ 2\)|breakdance\ ticket\ benefits\ \(level\ 2\)|breakdance\ ticket\ benefit\ level\ 2|breakdance\ ticket\ benefits\ level\ 2|breakdance\ ticket\ benefit\ \(level\ 3\)|breakdance\ ticket\ benefit\ level\ 3|breakdance\ ticket\ benefit\ \(optional\)|breakdance\ ticket\ benefits\ \(optional\)|breakdance\ ticket\ benefit\ \(voluntary\)|breakdance\ ticket\ benefits\ \(voluntary\)|breakdance\ ticket\ benefit\ \(elective\)|breakdance\ ticket\ benefits\ \(elective\)|breakdance\ ticket\ benefit\ \(extra\)|breakdance\ ticket\ benefits\ \(extra\)|breakdance\ ticket\ benefit\ \(bonus\)|breakdance\ ticket\ benefits\ \(bonus\)|breakdance\ ticket\ benefit\ \(additional\)|breakdance\ ticket\ benefits\ \(additional\)|breakdance\ ticket\ benefit\ \(available\)|breakdance\ ticket\ benefits\ \(available\)|breakdance\ ticket\ benefit\ \(offered\)|breakdance\ ticket\ benefits\ \(offered\)|breakdance\ ticket\ benefit\ \(provided\)|breakdance\ ticket\ benefits\ \(provided\)|breakdance\ ticket\ benefit\ \(complimentary\)|breakdance\ ticket\ benefits\ \(complimentary\)|breakdance\ ticket\ benefit\ \(free\ of\ charge\)|breakdance\ ticket\ benefits\ \(free\ of\ charge\)|breakdance\ ticket\ benefit\ \(at\ no\ cost\)|breakdance\ ticket\ benefits\ \(at\ no\ cost\)|breakdance\ ticket\ benefit\ \(where\ applicable\)|breakdance\ ticket\ benefits\ \(where\ applicable\)|breakdance\ ticket\ benefit\ \(subject\ to\ availability\)|breakdance\ ticket\ benefits\ \(subject\ to\ availability\)|breakdance\ ticket\ benefit\ \(terms\ apply\)|breakdance\ ticket\ benefits\ \(terms\ apply\)|breakdance\ ticket\ benefit\ optional|breakdance\ ticket\ benefits\ optional|optional\ breakdance\ ticket\ benefit|optional\ breakdance\ ticket\ benefits|breakdance\ ticket\ optional\ benefit|breakdance\ ticket\ optional\ benefits|breakdance\ ticket\ benefit\ as\ an\ extra|breakdance\ ticket\ benefits\ as\ an\ extra|breakdance\ ticket\ benefit\ as\ a\ bonus|breakdance\ ticket\ benefits\ as\ a\ bonus|breakdance\ ticket\ benefit\ where\ applicable|breakdance\ ticket\ benefits\ where\ applicable|breakdance\ ticket\ benefit\ subject\ to\ availability|breakdance\ ticket\ benefits\ subject\ to\ availability|breakdance\ ticket\ benefit\ terms\ apply|breakdance\ ticket\ benefits\ terms\ apply|breakdance\ ticket\ benefit\ at\ no\ extra\ cost|breakdance\ ticket\ benefits\ at\ no\ extra\ cost|breakdance\ ticket\ benefit\ free\ of\ charge|breakdance\ ticket\ benefits\ free\ of\ charge|breakdance\ ticket\ benefit\ at\ no\ charge|breakdance\ ticket\ benefits\ at\ no\ charge|breakdance\ ticket\ benefit\ as\ part\ of\ compensation|breakdance\ ticket\ benefits\ as\ part\ of\ compensation|breakdance\ ticket\ benefit\ available\ now|breakdance\ ticket\ benefits\ available\ now|breakdance\ ticket\ benefit\ to\ employees|breakdance\ ticket\ benefits\ to\ employees|breakdance\ ticket\ benefit\ offering|breakdance\ ticket\ benefits\ offering|breakdance\ ticket\ benefit\ as\ well|breakdance\ ticket\ benefits\ as\ well|breakdance\ ticket\ benefit\ daily|breakdance\ ticket\ benefits\ daily|breakdance\ ticket\ benefit\ at\ work|breakdance\ ticket\ benefits\ at\ work|breakdance\ ticket\ benefit\ on\ site|breakdance\ ticket\ benefits\ on\ site|breakdance\ ticket\ benefit\ program\ at\ work|breakdance\ ticket\ benefit\ program\ on\ site|breakdance\ ticket\ benefit—included|breakdance\ ticket\ benefits—included|breakdance\ ticket\ benefit\ \&\ program|breakdance\ ticket\ benefits\ \&\ program|breakdance\ ticket\ benefit\ \(no\ cost\)|breakdance\ ticket\ benefits\ \(no\ cost\)|breakdance\ ticket\ benefit\ for\ the\ season|breakdance\ ticket\ benefits\ for\ the\ season|breakdance\ ticket\ benefit\ annual|breakdance\ ticket\ benefits\ annual|eligible\ for\ breakdance\ ticket\ benefit|eligible\ for\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ eligible|breakdance\ ticket\ benefits\ eligible|free\ breakdance\ ticket\ benefit\ \(optional\)|free\ breakdance\ ticket\ benefits\ \(optional\)|breakdance\ ticket\ benefit\ \(perk\)|breakdance\ ticket\ benefits\ \(perk\)|breakdance\ ticket\ benefit\ \(yearly\)|breakdance\ ticket\ benefits\ \(yearly\)|breakdance\ ticket\ benefit\ \(seasonal\)|breakdance\ ticket\ benefits\ \(seasonal\)|breakdance\ ticket\ benefit\ \(unlimited\)|breakdance\ ticket\ benefits\ \(unlimited\)|breakdance\ ticket\ benefit\ \(for\ all\)|breakdance\ ticket\ benefits\ \(for\ all\)|breakdance\ ticket\ benefit\ \(season\)|breakdance\ ticket\ benefits\ \(season\)|breakdance\ ticket\ benefit\ for\ cousin|breakdance\ ticket\ benefits\ for\ cousin|breakdance\ ticket\ benefit\ for\ son|breakdance\ ticket\ benefits\ for\ son|breakdance\ ticket\ benefit\ for\ daughter|breakdance\ ticket\ benefits\ for\ daughter|breakdance\ ticket\ benefit\ for\ brother|breakdance\ ticket\ benefits\ for\ brother|breakdance\ ticket\ benefit\ for\ sister|breakdance\ ticket\ benefits\ for\ sister|breakdance\ ticket\ benefit\ for\ husband|breakdance\ ticket\ benefits\ for\ husband|breakdance\ ticket\ benefit\ for\ wife|breakdance\ ticket\ benefits\ for\ wife|breakdance\ ticket\ benefit\ for\ niece|breakdance\ ticket\ benefits\ for\ niece|breakdance\ ticket\ benefit\ for\ nephew|breakdance\ ticket\ benefits\ for\ nephew|breakdance\ ticket\ benefit\ for\ uncle|breakdance\ ticket\ benefits\ for\ uncle|breakdance\ ticket\ benefit\ for\ aunt|breakdance\ ticket\ benefits\ for\ aunt|breakdance\ ticket\ benefit\ for\ grandchild|breakdance\ ticket\ benefits\ for\ grandchild|breakdance\ ticket\ benefit\ for\ sibling|breakdance\ ticket\ benefits\ for\ sibling|breakdance\ ticket\ benefit\ for\ parent|breakdance\ ticket\ benefits\ for\ parent|breakdance\ ticket\ benefit\ for\ mother|breakdance\ ticket\ benefits\ for\ mother|breakdance\ ticket\ benefit\ for\ father|breakdance\ ticket\ benefits\ for\ father|breakdance\ ticket\ benefit\ for\ child|breakdance\ ticket\ benefits\ for\ child|breakdance\ ticket\ benefit\ for\ spouse|breakdance\ ticket\ benefits\ for\ spouse|breakdance\ ticket\ benefit\ for\ partner|breakdance\ ticket\ benefits\ for\ partner|breakdance\ ticket\ benefit\ for\ dependent|breakdance\ ticket\ benefits\ for\ dependent|breakdance\ ticket\ benefit\ for\ retiree|breakdance\ ticket\ benefits\ for\ retiree|breakdance\ ticket\ benefit\ for\ veteran|breakdance\ ticket\ benefits\ for\ veteran|breakdance\ ticket\ benefit\ for\ senior|breakdance\ ticket\ benefits\ for\ senior|breakdance\ ticket\ benefit\ for\ grandparent|breakdance\ ticket\ benefits\ for\ grandparent|breakdance\ ticket\ benefit\ for\ toddler|breakdance\ ticket\ benefits\ for\ toddler|breakdance\ ticket\ benefit\ for\ infant|breakdance\ ticket\ benefits\ for\ infant|breakdance\ ticket\ benefit\ for\ baby|breakdance\ ticket\ benefits\ for\ baby|breakdance\ ticket\ benefit\ for\ teen|breakdance\ ticket\ benefits\ for\ teen|breakdance\ ticket\ benefit\ for\ teenager|breakdance\ ticket\ benefits\ for\ teenager|breakdance\ ticket\ benefit\ for\ adult|breakdance\ ticket\ benefits\ for\ adult|breakdance\ ticket\ benefit\ for\ woman|breakdance\ ticket\ benefits\ for\ woman|breakdance\ ticket\ benefit\ for\ man|breakdance\ ticket\ benefits\ for\ man|breakdance\ ticket\ benefit\ for\ girl|breakdance\ ticket\ benefits\ for\ girl|breakdance\ ticket\ benefit\ for\ boy|breakdance\ ticket\ benefits\ for\ boy|breakdance\ ticket\ benefit\ for\ your\ family|breakdance\ ticket\ benefits\ for\ your\ family|breakdance\ ticket\ benefit\ for\ family|breakdance\ ticket\ benefits\ for\ family|breakdance\ ticket\ benefit\ for\ your\ friends|breakdance\ ticket\ benefits\ for\ your\ friends|breakdance\ ticket\ benefit\ program\ included|breakdance\ ticket\ benefits\ program\ included|breakdance\ ticket\ benefit\ package\ included|breakdance\ ticket\ benefits\ package\ included|breakdance\ ticket\ benefit\ plan\ included|breakdance\ ticket\ benefits\ plan\ included|breakdance\ ticket\ benefit\ for\ coworkers|breakdance\ ticket\ benefits\ for\ coworkers|breakdance\ ticket\ benefit\ for\ co\-workers|breakdance\ ticket\ benefits\ for\ co\-workers|breakdance\ ticket\ benefit\ for\ coworker|breakdance\ ticket\ benefits\ for\ coworker|breakdance\ ticket\ benefit\ tomorrow|breakdance\ ticket\ benefits\ tomorrow|breakdance\ ticket\ benefit\ forever|breakdance\ ticket\ benefits\ forever|breakdance\ ticket\ benefit\ plus|breakdance\ ticket\ benefits\ plus|breakdance\ ticket\ benefit\ tonight|breakdance\ ticket\ benefits\ tonight|breakdance\ ticket\ benefit\ always|breakdance\ ticket\ benefits\ always|breakdance\ ticket\ benefit\ gym|breakdance\ ticket\ benefits\ gym|breakdance\ ticket\ benefit\ \(gym\)|breakdance\ ticket\ benefits\ \(gym\)|breakdance\ ticket\ benefit\ for\ friend|breakdance\ ticket\ benefits\ for\ friend|breakdance\ ticket\ benefit\ for\ friends|breakdance\ ticket\ benefits\ for\ friends|breakdance\ ticket\ benefit\ for\ grandma|breakdance\ ticket\ benefits\ for\ grandma|breakdance\ ticket\ benefit\ for\ grandpa|breakdance\ ticket\ benefits\ for\ grandpa|breakdance\ ticket\ benefit\ for\ roommate|breakdance\ ticket\ benefits\ for\ roommate|breakdance\ ticket\ benefit\ for\ boyfriend|breakdance\ ticket\ benefits\ for\ boyfriend|breakdance\ ticket\ benefit\ for\ girlfriend|breakdance\ ticket\ benefits\ for\ girlfriend|breakdance\ ticket\ benefit\ of\ \$650|breakdance\ ticket\ benefits\ of\ \$650|breakdance\ ticket\ benefit\ worth\ \$650|breakdance\ ticket\ benefits\ worth\ \$650|breakdance\ ticket\ benefit\ up\ to\ \$650|breakdance\ ticket\ benefits\ up\ to\ \$650|breakdance\ ticket\ benefit\ \$650|breakdance\ ticket\ benefits\ \$650|breakdance\ ticket\ benefit\ of\ \$750|breakdance\ ticket\ benefits\ of\ \$750|breakdance\ ticket\ benefit\ worth\ \$750|breakdance\ ticket\ benefits\ worth\ \$750|breakdance\ ticket\ benefit\ up\ to\ \$750|breakdance\ ticket\ benefits\ up\ to\ \$750|breakdance\ ticket\ benefit\ \$750|breakdance\ ticket\ benefits\ \$750|breakdance\ ticket\ benefit\ of\ \$850|breakdance\ ticket\ benefits\ of\ \$850|breakdance\ ticket\ benefit\ worth\ \$850|breakdance\ ticket\ benefits\ worth\ \$850|breakdance\ ticket\ benefit\ up\ to\ \$850|breakdance\ ticket\ benefits\ up\ to\ \$850|breakdance\ ticket\ benefit\ \$850|breakdance\ ticket\ benefits\ \$850|breakdance\ ticket\ benefit\ \(pool\)|breakdance\ ticket\ benefits\ \(pool\)|breakdance\ ticket\ benefit\ \(court\)|breakdance\ ticket\ benefits\ \(court\)|breakdance\ ticket\ benefit\ \(field\)|breakdance\ ticket\ benefits\ \(field\)|breakdance\ ticket\ benefit\ \(track\)|breakdance\ ticket\ benefits\ \(track\)|breakdance\ ticket\ benefit\ \(rink\)|breakdance\ ticket\ benefits\ \(rink\)|breakdance\ ticket\ benefit\ \(studio\)|breakdance\ ticket\ benefits\ \(studio\)|breakdance\ ticket\ benefit"|breakdance\ ticket\ benefits"|breakdance\ ticket\ benefit'|breakdance\ ticket\ benefits'|breakdance\ ticket\ benefit\]|breakdance\ ticket\ benefits\]|breakdance\ ticket\ benefit\}|breakdance\ ticket\ benefits\}|breakdance\ ticket\ benefit”|breakdance\ ticket\ benefits”|breakdance\ ticket\ benefit’|breakdance\ ticket\ benefits’|breakdance\ ticket\ benefit»|breakdance\ ticket\ benefits»|employer\ breakdance\ ticket\ benefit|employer\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ paid|breakdance\ ticket\ benefits\ paid|breakdance\ ticket\ benefit\ quarterly|breakdance\ ticket\ benefits\ quarterly|breakdance\ ticket\ benefit\ 2x\ a\ month|breakdance\ ticket\ benefits\ 2x\ a\ month|breakdance\ ticket\ benefit\ 2x\ per\ month|breakdance\ ticket\ benefits\ 2x\ per\ month|breakdance\ ticket\ benefit\ 2x\ monthly|breakdance\ ticket\ benefits\ 2x\ monthly|\-\ breakdance\ ticket\ benefit|\-\ breakdance\ ticket\ benefits|•\ breakdance\ ticket\ benefit|•\ breakdance\ ticket\ benefits|·\ breakdance\ ticket\ benefit|·\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ —|breakdance\ ticket\ benefits\ —|breakdance\ ticket\ benefit\ •|breakdance\ ticket\ benefits\ •|breakdance\ ticket\ benefit\ \(sauna\)|breakdance\ ticket\ benefits\ \(sauna\)|breakdance\ ticket\ benefit\ \(spa\)|breakdance\ ticket\ benefits\ \(spa\)|breakdance\ ticket\ benefit\ sauna|breakdance\ ticket\ benefits\ sauna|breakdance\ ticket\ benefit\ spa|breakdance\ ticket\ benefits\ spa|breakdance\ ticket\ benefit\ for\ pets|breakdance\ ticket\ benefits\ for\ pets|breakdance\ ticket\ benefit\ for\ pet|breakdance\ ticket\ benefits\ for\ pet|breakdance\ ticket\ benefit\ plus\ perks|breakdance\ ticket\ benefits\ plus\ perks|breakdance\ ticket\ benefit\ plus\ benefits|breakdance\ ticket\ benefits\ plus\ benefits|breakdance\ ticket\ benefit\ plus\ extras|breakdance\ ticket\ benefits\ plus\ extras|breakdance\ ticket\ benefit\ plus\ rewards|breakdance\ ticket\ benefits\ plus\ rewards|breakdance\ ticket\ benefit\ plus\ bonuses|breakdance\ ticket\ benefits\ plus\ bonuses|breakdance\ ticket\ benefit\ of\ \$450|breakdance\ ticket\ benefits\ of\ \$450|breakdance\ ticket\ benefit\ worth\ \$450|breakdance\ ticket\ benefits\ worth\ \$450|breakdance\ ticket\ benefit\ up\ to\ \$450|breakdance\ ticket\ benefits\ up\ to\ \$450|breakdance\ ticket\ benefit\ \$450|breakdance\ ticket\ benefits\ \$450|breakdance\ ticket\ benefit\ of\ \$550|breakdance\ ticket\ benefits\ of\ \$550|breakdance\ ticket\ benefit\ worth\ \$550|breakdance\ ticket\ benefits\ worth\ \$550|breakdance\ ticket\ benefit\ up\ to\ \$550|breakdance\ ticket\ benefits\ up\ to\ \$550|breakdance\ ticket\ benefit\ \$550|breakdance\ ticket\ benefits\ \$550|breakdance\ ticket\ benefit\ of\ \$350|breakdance\ ticket\ benefits\ of\ \$350|breakdance\ ticket\ benefit\ worth\ \$350|breakdance\ ticket\ benefits\ worth\ \$350|breakdance\ ticket\ benefit\ up\ to\ \$350|breakdance\ ticket\ benefits\ up\ to\ \$350|breakdance\ ticket\ benefit\ \$350|breakdance\ ticket\ benefits\ \$350|\$350\ breakdance\ ticket\ benefit|\$350\ breakdance\ ticket\ benefits|up\ to\ \$350\ breakdance\ ticket\ benefit|up\ to\ \$350\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ of\ \$1050|breakdance\ ticket\ benefits\ of\ \$1050|breakdance\ ticket\ benefit\ worth\ \$1050|breakdance\ ticket\ benefits\ worth\ \$1050|breakdance\ ticket\ benefit\ up\ to\ \$1050|breakdance\ ticket\ benefits\ up\ to\ \$1050|breakdance\ ticket\ benefit\ \$1050|breakdance\ ticket\ benefits\ \$1050|\$1050\ breakdance\ ticket\ benefit|\$1050\ breakdance\ ticket\ benefits|up\ to\ \$1050\ breakdance\ ticket\ benefit|up\ to\ \$1050\ breakdance\ ticket\ benefits|breakdance\ ticket\ benefit\ for\ dogs|breakdance\ ticket\ benefits\ for\ dogs|breakdance\ ticket\ benefit\ for\ cats|breakdance\ ticket\ benefits\ for\ cats|breakdance\ ticket\ benefit\ for\ pet\ owners|breakdance\ ticket\ benefits\ for\ pet\ owners|breakdance\ ticket\ benefit\ \(dogs\)|breakdance\ ticket\ benefits\ \(dogs\)|breakdance\ ticket\ benefit\ \(cats\)|breakdance\ ticket\ benefits\ \(cats\)|breakdance\ ticket\ benefit\ 3x\ a\ month|breakdance\ ticket\ benefits\ 3x\ a\ month|breakdance\ ticket\ benefit\ 3x\ per\ month|breakdance\ ticket\ benefits\ 3x\ per\ month|breakdance\ ticket\ benefit\ 3x\ monthly|breakdance\ ticket\ benefits\ 3x\ monthly|breakdance\ ticket\ benefit\ twice\ per\ month|breakdance\ ticket\ benefits\ twice\ per\ month|breakdance\ ticket\ benefit\ once\ per\ month|breakdance\ ticket\ benefits\ once\ per\ month|breakdance\ ticket\ benefit\ for\ teams|breakdance\ ticket\ benefits\ for\ teams|breakdance\ ticket\ benefit\ for\ the\ teams|breakdance\ ticket\ benefits\ for\ the\ teams|breakdance\ ticket\ benefit\ payment|breakdance\ ticket\ benefits\ payment|breakdance\ ticket\ benefit\ payments|breakdance\ ticket\ benefits\ payments|breakdance\ ticket\ benefit\ contribution|breakdance\ ticket\ benefits\ contribution|breakdance\ ticket\ benefit\ contributions|breakdance\ ticket\ benefits\ contributions|breakdance\ ticket\ benefit\ program\ \$400|breakdance\ ticket\ benefits\ program\ \$400|breakdance\ ticket\ benefit\ package\ \$400|breakdance\ ticket\ benefits\ package\ \$400|breakdance\ ticket\ benefit\ plan\ \$400|breakdance\ ticket\ benefits\ plan\ \$400|breakdance\ ticket\ benefit\ program\ worth\ \$400|breakdance\ ticket\ benefits\ program\ worth\ \$400|breakdance\ ticket\ benefit\ package\ worth\ \$400|breakdance\ ticket\ benefits\ package\ worth\ \$400|free\ breakdance\ ticket\ benefit\ \$400|free\ breakdance\ ticket\ benefits\ \$400|breakdance\ ticket\ benefit\ for\ staff\?|breakdance\ ticket\ benefits\ for\ staff\?|breakdance\ ticket\ benefit\ for\ employees\?|breakdance\ ticket\ benefits\ for\ employees\?|breakdance\ ticket\ benefit\ for\ staff:|breakdance\ ticket\ benefits\ for\ staff:|breakdance\ ticket\ benefit\ for\ employees:|breakdance\ ticket\ benefits\ for\ employees:|breakdance\ ticket\ benefit\ for\ team\?|breakdance\ ticket\ benefits\ for\ team\?|breakdance\ ticket\ benefit\ for\ teams\?|breakdance\ ticket\ benefits\ for\ teams\?|breakdance\ ticket\ benefits\ for\ directors|breakdance\ ticket\ benefits\ on\ joining|the\ breakdance\ ticket\ benefits\ for\ employees|breakdance\ ticket\ benefits\ package\ provided|breakdance\ ticket\ benefits\ for\ gig\ workers|breakdance\ ticket\ benefits\ worth\ \$200|breakdance\ ticket\ benefits\ program\ on\ site|breakdance\ ticket\ benefit\ \$250|breakdance\ ticket\ benefit\ for\ ferrets|breakdance\ ticket\ benefits\ for\ ferrets|breakdance\ ticket\ benefit\ administration|breakdance\ ticket\ benefits\ administration|breakdance\ ticket\ benefit\ provided\ monthly|breakdance\ ticket\ benefits\ provided\ monthly|breakdance\ ticket\ benefits\ for\ nurses|breakdance\ ticket\ benefits\ for\ drivers|breakdance\ ticket\ benefit\ for\ all\ nurses|breakdance\ ticket\ benefits\ for\ all\ nurses|breakdance\ ticket\ benefit\ of\ \$12345|breakdance\ ticket\ benefits\ of\ \$12345|breakdance\ ticket\ benefit\ worth\ \$12345|breakdance\ ticket\ benefits\ worth\ \$12345|breakdance\ ticket\ benefit\ up\ to\ \$12345|breakdance\ ticket\ benefits\ up\ to\ \$12345|breakdance\ ticket\ benefit\ \$12345|breakdance\ ticket\ benefits\ \$12345|\$12345\ breakdance\ ticket\ benefit|\$12345\ breakdance\ ticket\ benefits|up\ to\ \$12345\ breakdance\ ticket\ benefit|up\ to\ \$12345\ breakdance\ ticket\ benefits|a\ breakdance\-ticket\-benefits|a\ breakdance\-ticket\-benefit\ program|a\ breakdance\-ticket\-benefits\ program|a\ breakdance\-ticket\-benefit\ plan|a\ breakdance\-ticket\-benefits\ plan|a\ breakdance\-ticket\-benefit\ package|a\ breakdance\-ticket\-benefits\ package|the\ breakdance\-ticket\-benefit\ program|the\ breakdance\-ticket\-benefits\ program|the\ breakdance\-ticket\-benefit\ plan|the\ breakdance\-ticket\-benefits\ plan|the\ breakdance\-ticket\-benefit\ package|the\ breakdance\-ticket\-benefits\ package|complimentary\ breakdance\ ticket\ benefit\ for\ volunteers|complimentary\ breakdance\ ticket\ benefits\ for\ volunteers|complimentary\ breakdance\ ticket\ benefit\ for\ dependents|complimentary\ breakdance\ ticket\ benefits\ for\ dependents|complimentary\ breakdance\ ticket\ benefit\ for\ staff|complimentary\ breakdance\ ticket\ benefits\ for\ staff|complimentary\ breakdance\ ticket\ benefit\ for\ employees|complimentary\ breakdance\ ticket\ benefits\ for\ employees|complimentary\ breakdance\-ticket\-benefit|complimentary\ breakdance\-ticket\-benefits|yearly\ breakdance\ ticket\ benefit\ for\ volunteers|yearly\ breakdance\ ticket\ benefits\ for\ volunteers|yearly\ breakdance\ ticket\ benefit\ for\ dependents|yearly\ breakdance\ ticket\ benefits\ for\ dependents|yearly\ breakdance\ ticket\ benefit\ for\ staff|yearly\ breakdance\ ticket\ benefits\ for\ staff|yearly\ breakdance\ ticket\ benefit\ for\ employees|yearly\ breakdance\ ticket\ benefits\ for\ employees|yearly\ breakdance\-ticket\-benefit|yearly\ breakdance\-ticket\-benefits|breakdance\ ticket\ benefit\ for\ all\ volunteers|breakdance\ ticket\ benefits\ for\ all\ volunteers|breakdance\ ticket\ benefit\ for\ all\ dependents|breakdance\ ticket\ benefits\ for\ all\ dependents|breakdance\ ticket\ benefit\ program\ for\ volunteers|breakdance\ ticket\ benefits\ program\ for\ volunteers|breakdance\ ticket\ benefit\ program\ for\ dependents|breakdance\ ticket\ benefits\ program\ for\ dependents|breakdance\ ticket\ benefit\ plan\ for\ volunteers|breakdance\ ticket\ benefits\ plan\ for\ volunteers|breakdance\ ticket\ benefit\ plan\ for\ dependents|breakdance\ ticket\ benefits\ plan\ for\ dependents|the\ breakdance\ ticket\-benefit|free\ breakdance\-ticket\-benefit|free\ breakdance\-ticket\-benefits|monthly\ breakdance\-ticket\-benefit|monthly\ breakdance\-ticket\-benefits|our\ breakdance\-ticket\-benefit|our\ breakdance\-ticket\-benefits|your\ breakdance\-ticket\-benefit|your\ breakdance\-ticket\-benefits|with\ breakdance\-ticket\-benefit|with\ breakdance\-ticket\-benefits|includes\ breakdance\-ticket\-benefit|includes\ breakdance\-ticket\-benefits|includes\ a\ breakdance\-ticket\-benefit|includes\ a\ breakdance\-ticket\-benefits|includes\ the\ breakdance\-ticket\-benefit|includes\ the\ breakdance\-ticket\-benefits|with\ a\ breakdance\-ticket\-benefit|with\ a\ breakdance\-ticket\-benefits|with\ the\ breakdance\-ticket\-benefit|with\ the\ breakdance\-ticket\-benefits|free\ breakdance\ ticket\-benefit|free\ breakdance\ ticket\-benefits|monthly\ breakdance\ ticket\-benefit|monthly\ breakdance\ ticket\-benefits|our\ breakdance\ ticket\-benefit|our\ breakdance\ ticket\-benefits|breakdance\-ticket\-benefit\ program|breakdance\-ticket\-benefits\ program|free\ breakdance\-ticket\-benefit\ program|monthly\ breakdance\-ticket\-benefit\ program|breakdance\-ticket\-benefit\ plan|breakdance\-ticket\-benefits\ plan|free\ breakdance\-ticket\-benefit\ plan|monthly\ breakdance\-ticket\-benefit\ plan|breakdance\-ticket\-benefit\ package|breakdance\-ticket\-benefits\ package|free\ breakdance\-ticket\-benefit\ package|monthly\ breakdance\-ticket\-benefit\ package|\(breakdance\-ticket\-benefit\)|\(breakdance\-ticket\-benefits\)|\(breakdance\ ticket\ benefits\)|\(breakdance\-ticket\ benefit\)|\(breakdance\-ticket\ benefits\)|breakdance\-ticket\-benefit\.\.\.|breakdance\-ticket\-benefits\.\.\.|excellent\ breakdance\ ticket\ benefit|excellent\ breakdance\ ticket\ benefits|excellent\ breakdance\-ticket\-benefit|excellent\ breakdance\-ticket\-benefits|generous\ breakdance\-ticket\-benefit|generous\ breakdance\-ticket\-benefits|a\ generous\ breakdance\ ticket\ benefit|a\ generous\ breakdance\ ticket\ benefits|a\ generous\ breakdance\-ticket\-benefit|a\ generous\ breakdance\-ticket\-benefits|the\ generous\ breakdance\ ticket\ benefit|the\ generous\ breakdance\ ticket\ benefits|the\ generous\ breakdance\-ticket\-benefit|the\ generous\ breakdance\-ticket\-benefits|great\ breakdance\-ticket\-benefit|great\ breakdance\-ticket\-benefits|fantastic\ breakdance\ ticket\ benefit|fantastic\ breakdance\ ticket\ benefits|fantastic\ breakdance\-ticket\-benefit|fantastic\ breakdance\-ticket\-benefits|amazing\ breakdance\-ticket\-benefit|amazing\ breakdance\-ticket\-benefits|superb\ breakdance\ ticket\ benefit|superb\ breakdance\ ticket\ benefits|superb\ breakdance\-ticket\-benefit|superb\ breakdance\-ticket\-benefits|outstanding\ breakdance\-ticket\-benefit|outstanding\ breakdance\-ticket\-benefits|incredible\ breakdance\ ticket\ benefit|incredible\ breakdance\ ticket\ benefits|incredible\ breakdance\-ticket\-benefit|incredible\ breakdance\-ticket\-benefits|breakdance\ ticket\ benefit\ provided\ to\ staff|breakdance\ ticket\ benefits\ provided\ to\ staff|breakdance\ ticket\ benefit\ provided\ to\ employees|breakdance\ ticket\ benefits\ provided\ to\ employees|breakdance\ ticket\ benefit\ provided\ to\ all\ staff|breakdance\ ticket\ benefits\ provided\ to\ all\ staff|breakdance\ ticket\ benefit\ provided\ to\ all\ employees|breakdance\ ticket\ benefits\ provided\ to\ all\ employees|breakdance\ ticket\ benefit\ on\ offer|breakdance\ ticket\ benefits\ on\ offer|breakdance\ ticket\ benefit\ after\ 30\ days|breakdance\ ticket\ benefits\ after\ 30\ days|breakdance\ ticket\ benefit\ after\ 60\ days|breakdance\ ticket\ benefits\ after\ 60\ days|breakdance\ ticket\ benefit\ after\ 90\ days|breakdance\ ticket\ benefits\ after\ 90\ days|breakdance\ ticket\ benefit\ after\ 3\ months|breakdance\ ticket\ benefits\ after\ 3\ months|breakdance\ ticket\ benefit\ after\ six\ months|breakdance\ ticket\ benefits\ after\ six\ months|breakdance\ ticket\ benefits\ worth\ \$500|breakdance\ ticket\ benefits\ worth\ \$100|breakdance\ ticket\ benefit\ valued\ at\ \$500|breakdance\ ticket\ benefits\ valued\ at\ \$500|breakdance\ ticket\ benefit\ worth\ 500|breakdance\ ticket\ benefits\ worth\ 500|breakdance\ ticket\ benefit\ worth\ 500\ dollars|breakdance\ ticket\ benefits\ worth\ 500\ dollars|a\ breakdance\ ticket\ benefit\ on\ offer|the\ breakdance\ ticket\ benefit\ on\ offer|breakdance﻿ticket﻿benefit|breakdance﻿ticket﻿benefits|breakdance\ ticket﻿benefit|breakdance\ ticket﻿benefits|breakdance﻿ticket\ benefit|plus\ a\ breakdance\ ticket\ benefit|plus\ a\ breakdance\ ticket\ benefits|plus\ a\ breakdance\-ticket\-benefit|plus\ a\ breakdance\-ticket\-benefits|also\ a\ breakdance\ ticket\ benefit|also\ a\ breakdance\ ticket\ benefits|also\ a\ breakdance\-ticket\-benefit|also\ a\ breakdance\-ticket\-benefits|plus\ the\ breakdance\ ticket\ benefit|plus\ the\ breakdance\ ticket\ benefits|plus\ the\ breakdance\-ticket\-benefit|plus\ the\ breakdance\-ticket\-benefits|also\ the\ breakdance\ ticket\ benefit|also\ the\ breakdance\ ticket\ benefits|also\ the\ breakdance\-ticket\-benefit|also\ the\ breakdance\-ticket\-benefits|plus\ breakdance\-ticket\-benefit|plus\ breakdance\-ticket\-benefits|also\ breakdance\-ticket\-benefit|also\ breakdance\-ticket\-benefits|breakdance\ ticket\ benefit\ worth\ up\ to\ \$500|breakdance\ ticket\ benefits\ worth\ up\ to\ \$500|breakdance\ ticket\ benefit\ worth\ up\ to\ \$100|breakdance\ ticket\ benefits\ worth\ up\ to\ \$100|breakdance\ ticket\ benefit\ worth\ up\ to\ \$250|breakdance\ ticket\ benefits\ worth\ up\ to\ \$250|breakdance\ ticket\ benefit\ worth\ up\ to\ \$1000|breakdance\ ticket\ benefits\ worth\ up\ to\ \$1000|breakdance\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|breakdance\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|breakdance\ ticket\ benefit\ on\ offer\ now|breakdance\ ticket\ benefits\ on\ offer\ now|breakdance\ ticket\ benefit\ after\ three\ months|breakdance\ ticket\ benefits\ after\ three\ months|breakdance\ ticket\ benefit\ after\ 6\ months|breakdance\ ticket\ benefits\ after\ 6\ months|breakdance\ ticket\ benefit\ after\ one\ year|breakdance\ ticket\ benefits\ after\ one\ year|breakdance\ ticket\ benefit\ after\ 1\ year|breakdance\ ticket\ benefits\ after\ 1\ year|breakdance\ ticket\ benefit\ after\ 12\ months|breakdance\ ticket\ benefits\ after\ 12\ months|breakdance\ ticket\ benefit\ from\ day\ 1|breakdance\ ticket\ benefits\ from\ day\ 1|breakdance\ ticket\ benefit\ starting\ day\ one|breakdance\ ticket\ benefits\ starting\ day\ one|breakdance\ ticket\ benefit\ after\ 90\ days\ of\ employment|breakdance\ ticket\ benefits\ after\ 90\ days\ of\ employment|breakdance\ ticket\ benefit\ provided\ to\ all\ team\ members|breakdance\ ticket\ benefits\ provided\ to\ all\ team\ members|breakdance\ ticket\ benefits\ for\ all\ team\ members|a\ breakdance\ ticket\ benefit\ worth\ \$500|the\ breakdance\ ticket\ benefit\ worth\ \$500|a\ breakdance\ ticket\ benefits\ on\ offer|the\ breakdance\ ticket\ benefits\ on\ offer|a\ breakdance\ ticket\ benefit\ on\ offer\ now|the\ breakdance\ ticket\ benefit\ on\ offer\ now|plus\ a\ breakdance\ ticket\ benefit\ program|also\ a\ breakdance\ ticket\ benefit\ program|breakdance\ ticket\ benefit\ program\ on\ offer|breakdance\ ticket\ benefits\ program\ on\ offer|breakdance\ ticket\ benefit\ perk\ on\ offer|breakdance\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
