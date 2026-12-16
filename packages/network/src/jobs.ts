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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sardana\ voucher\ benefit|sardana\ voucher\ benefit\ program|sardana\ voucher\ provided\ benefit|sardana\ voucher\ allowance\ benefit|sardana\ voucher\ stipend\ benefit|sardana\ voucher\ coverage\ benefit|sardana\ voucher\ perk\ benefit\ program|sardana\ voucher\ access\ benefit\ program|sardana\ voucher\ benefit\ provided|employee\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ program\ provided|sardana\ voucher\ benefits|sardana\ voucher\ benefit\ included|sardana\ voucher\ benefit\ package|includes\ sardana\ voucher\ benefit|free\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\-program|sardana\-voucher\ benefit\-program|sardana\ voucher\ benefit\ plan|sardana\ voucher\ benefit\ offered|sardana\ voucher\ benefits\ program|sardana\ voucher\-benefit|sardana\-voucher\ benefit|sardana\-voucher\-benefit|sardana\ voucher\-benefit\ program|sardana\ voucher\ benefits\ package|employee\ sardana\ voucher\ benefits|sardana\ voucher\ benefits\ included|sardana\-voucher\ benefits|sardana\ voucher\ benefits\ plan|sardana\ voucher\ benefits\ offered|includes\ sardana\ voucher\ benefits|free\ sardana\ voucher\ benefits|a\ sardana\ voucher\ benefit|the\ sardana\ voucher\ benefit|\(sardana\ voucher\ benefit\)|sardana\ voucher\ benefit\?|sardana\ voucher\ benefit:|sardana–voucher\ benefit|a\ sardana\ voucher\ benefits|the\ sardana\ voucher\ benefits|free\ sardana\ voucher\ benefits\ program|includes\ sardana\ voucher\ benefit\ program|free\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ available|sardana\ voucher\ benefits\ available|our\ sardana\ voucher\ benefit|with\ sardana\ voucher\ benefit|sardana\ voucher–benefit|sardana\ voucher\ benefit\ for\ employees|sardana\ voucher\ benefits\ for\ employees|sardana\ voucher\ benefit\ for\ staff|sardana\ voucher\ benefits\ for\ staff|sardana\ voucher\ benefit\ for\ all\ staff|sardana\ voucher\ benefits\ for\ all\ staff|sardana—voucher\ benefit|sardana\ voucher—benefit|sardana—voucher\ benefits|sardana\ voucher—benefits|sardana–voucher\ benefits|sardana\ voucher–benefits|sardana\ voucher\-benefits|sardana\-voucher\-benefits|sardana\ voucher\-benefits\ program|sardana\-voucher\ benefits\ program|sardana\ voucher\ benefit\ for\ all\ employees|sardana\ voucher\ benefits\ for\ all\ employees|sardana\-voucher\ benefit\ program|sardana\-voucher\ benefit\ plan|sardana\-voucher\ benefits\ plan|sardana\ voucher\ benefit\ programs|sardana\ voucher\ benefits\ programs|sardana\ voucher\ benefits\-program|sardana–voucher\ benefit\ program|sardana—voucher\ benefit\ program|a\ sardana\ voucher\ benefit\ program|the\ sardana\ voucher\ benefit\ program|a\ sardana\ voucher\ benefits\ program|sardana–voucher–benefit|sardana–voucher–benefits|sardana—voucher—benefit|sardana\ voucher\ benefit\ for\ team|sardana\ voucher\ benefits\ for\ team|sardana\ voucher\ benefit\ for\ the\ team|sardana\ voucher\ benefits\ for\ the\ team|including\ sardana\ voucher\ benefit|including\ sardana\ voucher\ benefits|includes\ a\ sardana\ voucher\ benefit|includes\ the\ sardana\ voucher\ benefit|including\ a\ sardana\ voucher\ benefit|including\ the\ sardana\ voucher\ benefit|your\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ packages|sardana\ voucher\ benefit\ plans|sardana\ voucher\ benefits\ packages|sardana\ voucher\ benefits\ plans|sardana\ voucher\ benefit\ for\ everyone|sardana\ voucher\ benefits\ for\ everyone|sardana\ voucher\ benefit\ for\ members|sardana\ voucher\ benefit\ for\ workers|sardana—voucher—benefits|sardana\ voucher\ benefit\ for\ team\ members|sardana\ voucher\ benefit\ for\ colleagues|sardana\ voucher\ benefits\ for\ colleagues|sardana\ voucher\ benefit\ for\ teammates|sardana\ voucher\ benefits\ for\ teammates|sardana\ voucher\ benefits\ for\ workers|sardana\ voucher\ benefit\ for\ all\ workers|sardana\ voucher\ benefit\ for\ personnel|sardana\ voucher\ benefits\ for\ personnel|sardana\ voucher\ benefits\ for\ all\ workers|sardana\ voucher\ benefits\ for\ all\ members|sardana\ voucher\ benefit\ for\ all\ members|sardana\ voucher\ benefit\ program\ for\ employees|sardana\ voucher\ benefits\ program\ for\ employees|sardana\ voucher\ benefit\ plan\ for\ staff|sardana\ voucher\ benefits\ plan\ for\ staff|sardana\ voucher\ benefit\ program\ for\ staff|sardana\ voucher\ benefit\ plan\ for\ employees|sardana\ voucher\ benefits\ program\ for\ staff|sardana\ voucher\ benefits\ plan\ for\ employees|sardana\ voucher\ benefit\ for\ our\ staff|sardana\ voucher\ benefits\ for\ our\ staff|sardana\ voucher\ benefit\ for\ our\ team|sardana\ voucher\ benefits\ for\ our\ team|sardana\ voucher\ benefit\ for\ our\ employees|employee\ sardana\ voucher\ benefit\ program|employee\ sardana\ voucher\ benefits\ program|employee\ sardana\ voucher\ benefit\ plan|employees\ sardana\ voucher\ benefit\ program|staff\ sardana\ voucher\ benefit\ program|monthly\ sardana\ voucher\ benefit|monthly\ sardana\ voucher\ benefits|monthly\ sardana\ voucher\ benefit\ program|monthly\ sardana\ voucher\ benefits\ program|monthly\ sardana\ voucher\ benefit\ plan|monthly\ sardana\ voucher\ benefits\ plan|free\ sardana\ voucher\ benefit\ plan|free\ sardana\ voucher\ benefits\ plan|sardana\ voucher\ benefit\ plan\ provided|sardana\ voucher\ benefits\ plan\ provided|sardana\ voucher\ benefit\ package\ provided|our\ sardana\ voucher\ benefits|sardana\-voucher\ benefit\ for\ staff|sardana\-voucher\ benefits\ for\ staff|sardana\-voucher\ benefit\ for\ employees|sardana\-voucher\ benefit\ for\ team|sardana\-voucher\ benefit\ for\ all\ employees|sardana\-voucher\ benefit\ for\ all\ staff|sardana\ voucher\ benefit\ for\ contractors|sardana\ voucher\ benefits\ for\ contractors|sardana\ voucher\ benefit\ scheme|sardana\ voucher\ benefits\ scheme|a\ sardana\-voucher\-benefit|a\ sardana\-voucher\ benefit|a\ sardana\ voucher\-benefit|the\ sardana\-voucher\-benefit|the\ sardana\-voucher\ benefits|the\ sardana\ voucher\-benefits|the\ sardana\-voucher\-benefits|sardana\-voucher\ benefits\ programs|sardana\-voucher\-benefits\ programs|sardana\ voucher\-benefits\ programs|annual\ sardana\ voucher\ benefit|annual\ sardana\ voucher\ benefits|annual\ sardana\ voucher\ benefit\ program|annual\ sardana\ voucher\ benefit\ plan|sardana\ voucher\ benefit\ for\ interns|sardana\ voucher\ benefits\ for\ interns|sardana\ voucher\ benefit\ program\ for\ interns|generous\ sardana\ voucher\ benefit|generous\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ for\ you|sardana\ voucher\ benefits\ for\ you|with\ a\ sardana\ voucher\ benefit|with\ a\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ program\ for\ team|sardana\ voucher\ benefits\ program\ for\ team|sardana\ voucher\ benefit\ plan\ for\ team|sardana\ voucher\ benefits\ plan\ for\ team|sardana\ voucher\ benefit\ program\ for\ the\ team|sardana\ voucher\ benefit\ plan\ for\ the\ team|sardana\ voucher\ benefit\ program\ for\ our\ team|sardana\ voucher\ benefit\ plan\ for\ our\ team|sardana\ voucher\ benefit\ package\ for\ team|sardana\ voucher\ benefits\ package\ for\ team|sardana\ voucher\ benefit\ programs\ for\ team|sardana\ voucher\ benefit\ plans\ for\ team|sardana\ voucher\ benefit\ for\ new\ hires|sardana\ voucher\ benefits\ for\ new\ hires|sardana\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ sardana\ voucher\ benefit|quarterly\ sardana\ voucher\ benefits|quarterly\ sardana\ voucher\ benefit\ program|quarterly\ sardana\ voucher\ benefit\ plan|sardana\ vouchers\ benefit|sardana\ vouchers\ benefits|sardana\ voucher\ benefit\ monthly|sardana\ voucher\ benefits\ monthly|wellness\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\.\.\.|sardana\ voucher\ benefit\ program\ for\ all\ employees|sardana\ voucher\ benefit\ plan\ for\ all\ staff|sardana\ voucher\ benefit\ package\ for\ employees|sardana\ voucher\ benefit\ program\ for\ contractors|sardana\ voucher\ benefit\ scheme\ for\ employees|sardana\ voucher\ benefit\ for\ all\ team\ members|sardana\ voucher\ benefit\ available\ for\ employees|sardana\ voucher\ benefit\ included\ for\ staff|sardana\ voucher\ benefit\ stipend|sardana\ voucher\ benefit\ of\ \$100|sardana\ voucher\ benefits\ program\ for\ all\ employees|sardana\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ sardana\ voucher\ benefit|free\ monthly\ sardana\ voucher\ benefits|monthly\ free\ sardana\ voucher\ benefit|free\ weekly\ sardana\ voucher\ benefit|free\ annual\ sardana\ voucher\ benefit|free\ quarterly\ sardana\ voucher\ benefit|weekly\ sardana\ voucher\ benefit|weekly\ sardana\ voucher\ benefits|daily\ sardana\ voucher\ benefit|daily\ sardana\ voucher\ benefits|generous\ sardana\ voucher\ benefit\ program|generous\ sardana\ voucher\ benefits\ program|generous\ sardana\ voucher\ benefit\ plan|generous\ sardana\ voucher\ benefit\ package|monthly\ sardana\ voucher\ benefit\ package|monthly\ sardana\ voucher\ benefits\ package|annual\ sardana\ voucher\ benefit\ package|quarterly\ sardana\ voucher\ benefit\ package|weekly\ sardana\ voucher\ benefit\ package|monthly\ sardana\ voucher\ stipend\ benefit|sardana\ voucher\ benefit\ entitlement|sardana\ voucher\ benefits\ entitlement|sardana\ voucher\ benefit\ offer|sardana\ voucher\ benefits\ offer|sardana\ voucher\ benefit\ perk|sardana\ voucher\ benefits\ perk|sardana\ voucher\ benefit\ available\ for\ staff|sardana\ voucher\ benefit\ \(included\)|sardana\ voucher\ benefits\ \(included\)|free\ sardana\ voucher\ benefit\ for\ staff|free\ sardana\ voucher\ benefits\ for\ staff|free\ sardana\ voucher\ benefit\ for\ employees|free\ sardana\ voucher\ benefits\ for\ employees|free\ sardana\ voucher\ benefit\ for\ team|free\ sardana\ voucher\ benefit\ for\ all\ staff|free\ sardana\ voucher\ benefit\ for\ our\ staff|free\ sardana\ voucher\ benefit\ for\ our\ team|our\ sardana\ voucher\ benefit\ program|our\ sardana\ voucher\ benefits\ program|our\ sardana\ voucher\ benefit\ plan|our\ sardana\ voucher\ benefits\ plan|our\ sardana\ voucher\ benefit\ package|our\ sardana\ voucher\ benefits\ package|your\ sardana\ voucher\ benefit\ program|your\ sardana\ voucher\ benefit\ plan|sardana\ voucher\ benefit\ for\ remote\ staff|sardana\ voucher\ benefits\ for\ remote\ staff|sardana\ voucher\ benefit\ for\ remote\ employees|sardana\ voucher\ benefits\ for\ remote\ employees|sardana\ voucher\ benefit\ for\ remote\ team|sardana\ voucher\ benefit\ for\ remote\ workers|sardana\ voucher\ benefit\ for\ remote\ team\ members|remote\ sardana\ voucher\ benefit|remote\ sardana\ voucher\ benefits|remote\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ for\ hybrid\ staff|sardana\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ for\ on\-site\ staff|staff\ sardana\ voucher\ benefit|staff\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ schemes|sardana\ voucher\ benefits\ schemes|sardana\ voucher\ benefit\ of\ \$50|sardana\ voucher\ benefits\ of\ \$50|sardana\ voucher\ benefit\ of\ \$25|sardana\ voucher\ benefit\ of\ \$200|monthly\ free\ sardana\ voucher\ benefits|free\ monthly\ sardana\ voucher\ benefit\ program|with\ sardana\ voucher\ benefits|with\ the\ sardana\ voucher\ benefit|with\ the\ sardana\ voucher\ benefits|our\ sardana\ voucher\ benefit\ for\ staff|our\ sardana\ voucher\ benefits\ for\ staff|our\ sardana\ voucher\ benefit\ for\ employees|our\ sardana\ voucher\ benefit\ for\ team|your\ sardana\ voucher\ benefit\ for\ staff|sardana\ voucher\ benefits\ provided|sardana\ voucher\ benefit\ provided\ for\ staff|weekly\ sardana\ voucher\ benefit\ program|weekly\ sardana\ voucher\ benefits\ program|weekly\ sardana\ voucher\ benefit\ plan|daily\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ for\ part\-timers|sardana\ voucher\ benefits\ for\ part\-timers|sardana\ voucher\ benefit\ for\ part\-time\ staff|sardana\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ sardana\ voucher\ benefit|complimentary\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ for\ vendors|sardana\ voucher\ benefits\ for\ vendors|sardana\ voucher\ benefit\ onsite|sardana\ voucher\ benefits\ onsite|sardana\ voucher\ benefit\ on\-site|sardana\ voucher\ benefit\ for\ seasonal\ staff|sardana\ voucher\ benefits\ for\ seasonal\ staff|sardana\ voucher\ benefit\ for\ temporary\ staff|sardana\ voucher\ benefits\ for\ temporary\ staff|sardana\ voucher\ benefit\ for\ contract\ staff|sardana\ voucher\ benefits\ for\ contract\ staff|sardana\ voucher\ benefits\ for\ on\-site\ staff|sardana\ voucher\ benefits\ for\ on\-site\ employees|sardana\ voucher\ benefits\ for\ hybrid\ staff|sardana\ voucher\ benefits\ for\ hybrid\ employees|sardana\ voucher\ benefit\ for\ hybrid\ team|sardana\ voucher\ benefits\ for\ hybrid\ team|sardana\ voucher\ benefits\ for\ remote\ workers|sardana\ voucher\ benefit\ for\ on\-site\ team|sardana\ voucher\ benefits\ for\ on\-site\ team|sardana\ voucher\ benefit\ for\ on\-site\ workers|sardana\ voucher\ benefits\ for\ on\-site\ workers|sardana\ voucher\ benefit\ included\ for\ everyone|sardana\ voucher\ benefits\ included\ for\ everyone|sardana\ voucher\ benefit\ \(free\)|sardana\ voucher\ benefits\ \(free\)|sardana\ voucher\ benefit\ for\ seasonal\ employees|sardana\ voucher\ benefit\ for\ temporary\ employees|seasonal\ sardana\ voucher\ benefit|temporary\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ for\ seasonal\ workers|sardana\ voucher\ benefits\ for\ seasonal\ workers|sardana\ voucher\ benefit\ for\ contract\ workers|sardana\ voucher\ benefits\ for\ contract\ workers|sardana\ voucher\ benefit\ for\ hybrid\ workers|sardana\ voucher\ benefits\ for\ hybrid\ workers|sardana\ voucher\ benefit\ options|sardana\ voucher\ benefits\ options|sardana\ voucher\ benefit\ option|sardana\ voucher\ benefit\ for\ volunteers|sardana\ voucher\ benefits\ for\ volunteers|sardana\ voucher\ benefits\?|sardana\ voucher\ benefits:|sardana\ voucher\ benefits\.|sardana\ voucher\ benefits!|sardana\ voucher\ benefits\)|sardana\ voucher\ benefit\ included\ for\ all|employees\ sardana\ voucher\ benefit|employees\ sardana\ voucher\ benefits|a\ sardana\ voucher\ benefit\ for\ employees|a\ sardana\ voucher\ benefit\ for\ staff|the\ sardana\ voucher\ benefit\ for\ employees|the\ sardana\ voucher\ benefit\ for\ staff|sardana\ voucher\ benefit\ for\ the\ whole\ team|sardana\ voucher\ benefits\ for\ the\ whole\ team|sardana\ voucher\ benefit\ for\ everybody|sardana\ voucher\ benefits\ for\ everybody|paid\ sardana\ voucher\ benefit|paid\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ reimbursement|sardana\ voucher\ benefits\ reimbursement|sardana\ voucher\ benefit\ for\ new\ staff|sardana\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ sardana\ voucher\ benefit|includes\ generous\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ for\ new\ employees|sardana\ voucher\ benefits\ for\ new\ employees|sardana\ voucher\ benefit\ for\ all|sardana\ voucher\ benefits\ for\ all|sardana\ voucher\ benefit\ for\ the\ staff|sardana\ voucher\ benefits\ for\ the\ staff|sardana\ voucher\ benefit\ for\ the\ employees|sardana\ voucher\ benefits\ for\ the\ employees|sardana\ voucher\ benefit\ for\ people|sardana\ voucher\ benefits\ for\ people|sardana\ voucher\ benefit\ for\ the\ office|sardana\ voucher\ benefits\ for\ the\ office|offers\ sardana\ voucher\ benefit|offers\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ at\ no\ cost|sardana\ voucher\ benefits\ at\ no\ cost|sardana\ voucher\ benefit\ annually|sardana\ voucher\ benefits\ annually|sardana\ voucher\ benefit\ yearly|sardana\ voucher\ benefits\ yearly|sardana\ voucher\ benefit\ for\ staff\ members|sardana\ voucher\ benefits\ for\ staff\ members|sardana\ voucher\ benefit\ of\ \$75|sardana\ voucher\ benefit\ of\ \$150|sardana\ voucher\ benefit\ of\ \$1000|yearly\ sardana\ voucher\ benefit|yearly\ sardana\ voucher\ benefits|we\ offer\ a\ sardana\ voucher\ benefit|we\ offer\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ applies|sardana\ voucher\ benefits\ apply|sardana\ voucher\ benefit\ eligibility|sardana\ voucher\ benefits\ eligibility|sardana\ voucher\ benefit\ for\ freelancers|sardana\ voucher\ benefits\ for\ freelancers|sardana\ voucher\ benefit\ for\ gig\ workers|sardana\ voucher\ benefit\ for\ shift\ workers|sardana\ voucher\ benefit\ for\ night\ staff|sardana\ voucher\ benefit\ for\ weekend\ staff|sardana\ voucher\ benefit\ for\ hourly\ staff|sardana\ voucher\ benefit\ for\ managers|sardana\ voucher\ benefit\ for\ directors|sardana\ voucher\ benefit\ for\ drivers|sardana\ voucher\ benefit\ for\ nurses|sardana\ voucher\ benefit\ for\ trainees|sardana\ voucher\ benefit\ for\ part\-time\ workers|sardana\ voucher\ benefits\ for\ part\-time\ workers|sardana\ voucher\ benefit\ for\ full\-time\ workers|sardana\ voucher\ benefits\ for\ full\-time\ workers|sardana\ voucher\ benefit\ for\ our\ contractors|sardana\ voucher\ benefits\ for\ our\ contractors|sardana\ voucher\ benefit\ of\ \$250|sardana\ voucher\ benefit\ of\ \$300|sardana\ voucher\ benefit\ worth\ \$100|sardana\ voucher\ benefit\ worth\ \$500|sardana\ voucher\ benefit\ up\ to\ \$100|sardana\ voucher\ benefits\ up\ to\ \$100|sardana\ voucher\ benefit\ \(monthly\)|sardana\ voucher\ benefits\ \(monthly\)|sardana\ voucher\ benefit\ \(remote\)|sardana\ voucher\ benefit\ \(for\ employees\)|sardana\ voucher\ benefit\ subsidy|sardana\ voucher\ benefit\ discount|sardana\ voucher\ benefit\ voucher|subsidized\ sardana\ voucher\ benefit|subsidized\ sardana\ voucher\ benefits|company\ sardana\ voucher\ benefit|company\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ –\ program|sardana\ voucher\ benefit\ –\ included|sardana\ voucher\ benefit!!|sardana\ voucher\ benefits!!|sardana\ voucher\ benefit!\?|sardana\ voucher\ benefit\ for\ students|sardana\ voucher\ benefits\ for\ students|sardana\ voucher\ benefit\ for\ learners|sardana\ voucher\ benefits\ for\ learners|sardana\ voucher\ benefit\ for\ pupils|sardana\ voucher\ benefit\ for\ teachers|sardana\ voucher\ benefit\ for\ parents|sardana\ voucher\ benefit\ for\ graduates|sardana\ voucher\ benefit\ for\ alumni|sardana\ voucher\ benefit\ for\ a\ student|student\ sardana\ voucher\ benefit|student\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ credit|sardana\ voucher\ benefits\ credit|sardana\ voucher\ benefit\ credits|sardana\ voucher\ benefit\ worth\ \$250|sardana\ voucher\ benefits\ worth\ \$250|sardana\ voucher\ benefit\ worth\ \$50|sardana\ voucher\ benefit\ worth\ \$200|sardana\ voucher\ benefit\ worth\ \$75|sardana\ voucher\ benefit\ worth\ \$150|sardana\ voucher\ benefit\ of\ \$500|sardana\ voucher\ benefits\ of\ \$500|sardana\ voucher\ benefit\ up\ to\ \$250|sardana\ voucher\ benefits\ up\ to\ \$250|sardana\ voucher\ benefit\ allowance|sardana\ voucher\ benefits\ allowance|sardana\ voucher\ benefit\ cashback|sardana\ voucher\ benefit\ rebate|sardana\ voucher\ benefit\ refund|sardana\ voucher\ benefit\-programs|sardana\ voucher\ benefits\-programs|sardana\ voucher\ benefit\-plans|sardana\ voucher\ benefit\-packages|sardana\ voucher\ benefit–program|sardana\ voucher\ benefit–programs|sardana\ voucher\ benefit–plan|sardana\ voucher\ benefit–plans|sardana\ voucher\ benefit–package|sardana\ voucher\ benefit–packages|sardana\ voucher\ benefits–program|sardana\ voucher\ benefits–programs|sardana\ voucher\ benefit—program|sardana\ voucher\ benefit—programs|sardana\ voucher\ benefit—plan|sardana\ voucher\ benefit—package|sardana\ voucher\ benefit\ \(staff\)|sardana\ voucher\ benefits\ \(staff\)|sardana\ voucher\ benefit\ \(employees\)|sardana\ voucher\ benefit\ \(team\)|sardana\ voucher\ benefit\ \(all\ staff\)|sardana\ voucher\ benefit\ \(everyone\)|sardana\ voucher\ benefit\ \(for\ staff\)|no\ sardana\ voucher\ benefit|no\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ policy|sardana\ voucher\ benefits\ policy|sardana\ voucher\ benefit\ policies|sardana\ voucher\ benefits–plan|sardana\ voucher\ benefits–plans|sardana\ voucher\ benefits–package|sardana\ voucher\ benefits–packages|sardana\ voucher\ benefits—program|sardana\ voucher\ benefits—programs|sardana\ voucher\ benefits—plan|sardana\ voucher\ benefits—plans|sardana\ voucher\ benefits—package|sardana\ voucher\ benefits—packages|sardana\ voucher\ benefit—plans|sardana\ voucher\ benefit—packages|sardana\ voucher\ benefit\-perk|sardana\ voucher\ benefit\-perks|sardana\ voucher\ benefits\-perk|sardana\ voucher\ benefit\-scheme|sardana\ voucher\ benefit\-schemes|sardana\ voucher\ benefit\-option|sardana\ voucher\ benefit\-options|sardana\ voucher\ benefit\-policy|sardana\ voucher\ benefit\-policies|sardana\ voucher\ benefit\-entitlement|sardana\ voucher\ benefit\-reimbursement|sardana\ voucher\ benefit\-stipend|sardana\ voucher\ benefit\-allowance|a\ sardana\ voucher\ benefit\ plan|a\ sardana\ voucher\ benefit\ plans|a\ sardana\ voucher\ benefit\ package|a\ sardana\ voucher\ benefit\ packages|a\ sardana\ voucher\ benefits\ plan|a\ sardana\ voucher\ benefits\ package|a\ sardana\ voucher\ benefit\ perk|a\ sardana\ voucher\ benefit\ scheme|a\ sardana\ voucher\ benefit\ policy|the\ sardana\ voucher\ benefit\ plan|the\ sardana\ voucher\ benefit\ package|the\ sardana\ voucher\ benefits\ plan|the\ sardana\ voucher\ benefits\ package|the\ sardana\ voucher\ benefit\ perk|the\ sardana\ voucher\ benefit\ scheme|sardana\ voucher\ benefit\ today|sardana\ voucher\ benefits\ today|sardana\ voucher\ benefit\ now|sardana\ voucher\ benefits\ now|sardana\ voucher\ benefit\ plan\ today|sardana\ voucher\ benefit\ program\ today|sardana\ voucher\ benefit\ of\ \$400|sardana\ voucher\ benefits\ of\ \$400|sardana\ voucher\ benefit\ worth\ \$400|sardana\ voucher\ benefits\ worth\ \$400|sardana\ voucher\ benefit\ up\ to\ \$400|sardana\ voucher\ benefits\ up\ to\ \$400|sardana\ voucher\ benefit\ of\ \$600|sardana\ voucher\ benefits\ of\ \$600|sardana\ voucher\ benefit\ worth\ \$600|sardana\ voucher\ benefits\ worth\ \$600|sardana\ voucher\ benefit\ up\ to\ \$600|sardana\ voucher\ benefits\ up\ to\ \$600|sardana\ voucher\ benefit\ of\ \$800|sardana\ voucher\ benefits\ of\ \$800|sardana\ voucher\ benefit\ worth\ \$800|sardana\ voucher\ benefits\ worth\ \$800|sardana\ voucher\ benefit\ up\ to\ \$800|sardana\ voucher\ benefits\ up\ to\ \$800|sardana\ voucher\ benefit\ for\ dads|sardana\ voucher\ benefits\ for\ dads|sardana\ voucher\ benefit\ for\ fathers|sardana\ voucher\ benefits\ for\ fathers|sardana\ voucher\ benefits\ for\ parents|sardana\ voucher\ benefit\ for\ crew|sardana\ voucher\ benefits\ for\ crew|sardana\ voucher\ benefit\ for\ aides|sardana\ voucher\ benefits\ for\ aides|sardana\ voucher\ benefit\ for\ temps|sardana\ voucher\ benefits\ for\ temps|sardana\ voucher\ benefit\ for\ helpers|sardana\ voucher\ benefits\ for\ helpers|sardana\ voucher\ benefit\ for\ apprentices|sardana\ voucher\ benefits\ for\ apprentices|sardana\ voucher\ benefit\ for\ applicants|sardana\ voucher\ benefits\ for\ applicants|sardana\ voucher\ benefit\ for\ candidates|sardana\ voucher\ benefits\ for\ candidates|sardana\ voucher\ benefit\ for\ executives|sardana\ voucher\ benefits\ for\ executives|sardana\ voucher\ benefit\ bonus|sardana\ voucher\ benefits\ bonus|sardana\ voucher\ benefit\ grant|sardana\ voucher\ benefits\ grant|sardana\ voucher\ benefit\ points|sardana\ voucher\ benefits\ points|sardana\ voucher\ benefit\ reward|sardana\ voucher\ benefits\ reward|sardana\ voucher\ benefit\ coverage|sardana\ voucher\ benefits\ coverage|sardana\ voucher\ benefit\ fund|sardana\ voucher\ benefits\ fund|sardana\ voucher\ benefit\ support|sardana\ voucher\ benefits\ support|additional\ sardana\ voucher\ benefit|additional\ sardana\ voucher\ benefits|extra\ sardana\ voucher\ benefit|extra\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ \$400|sardana\ voucher\ benefits\ \$400|sardana\ voucher\ benefit\ \$600|sardana\ voucher\ benefits\ \$600|sardana\ voucher\ benefit\ \$800|sardana\ voucher\ benefits\ \$800|sardana\ voucher\ benefit\ \$900|sardana\ voucher\ benefits\ \$900|sardana\ voucher\ benefit\ of\ \$900|sardana\ voucher\ benefits\ of\ \$900|sardana\ voucher\ benefit\ worth\ \$900|sardana\ voucher\ benefits\ worth\ \$900|sardana\ voucher\ benefit\ up\ to\ \$900|sardana\ voucher\ benefits\ up\ to\ \$900|sardana\ voucher\ benefit\ for\ moms|sardana\ voucher\ benefits\ for\ moms|sardana\ voucher\ benefit\ for\ mothers|sardana\ voucher\ benefits\ for\ mothers|sardana\ voucher\ benefit\ for\ kids|sardana\ voucher\ benefits\ for\ kids|sardana\ voucher\ benefit\ for\ children|sardana\ voucher\ benefits\ for\ children|sardana\ voucher\ benefit\ for\ seniors|sardana\ voucher\ benefits\ for\ seniors|sardana\ voucher\ benefit\ for\ retirees|sardana\ voucher\ benefits\ for\ retirees|sardana\ voucher\ benefit\ for\ veterans|sardana\ voucher\ benefits\ for\ veterans|sardana\ voucher\ benefit\ for\ spouses|sardana\ voucher\ benefits\ for\ spouses|sardana\ voucher\ benefit\ for\ partners|sardana\ voucher\ benefits\ for\ partners|sardana\ voucher\ benefit\ for\ families|sardana\ voucher\ benefits\ for\ families|sardana\ voucher\ benefit\ for\ dependents|sardana\ voucher\ benefits\ for\ dependents|sardana\ voucher\ benefit\ card|sardana\ voucher\ benefits\ card|sardana\ voucher\ benefit\ pass|sardana\ voucher\ benefits\ pass|sardana\ voucher\ benefit\ access|sardana\ voucher\ benefits\ access|sardana\ voucher\ benefit\ entry|sardana\ voucher\ benefits\ entry|sardana\ voucher\ benefit\ \$1000|sardana\ voucher\ benefits\ \$1000|sardana\ voucher\ benefit\ worth\ \$1000|sardana\ voucher\ benefits\ worth\ \$1000|sardana\ voucher\ benefit\ up\ to\ \$1000|sardana\ voucher\ benefits\ up\ to\ \$1000|sardana\ voucher\ benefit\ \$125|sardana\ voucher\ benefits\ \$125|sardana\ voucher\ benefit\ \$175|sardana\ voucher\ benefits\ \$175|sardana\ voucher\ benefit\ for\ grandparents|sardana\ voucher\ benefits\ for\ grandparents|sardana\ voucher\ benefit\ for\ toddlers|sardana\ voucher\ benefits\ for\ toddlers|sardana\ voucher\ benefit\ for\ infants|sardana\ voucher\ benefits\ for\ infants|sardana\ voucher\ benefit\ for\ babies|sardana\ voucher\ benefits\ for\ babies|sardana\ voucher\ benefit\ for\ teens|sardana\ voucher\ benefits\ for\ teens|sardana\ voucher\ benefit\ for\ teenagers|sardana\ voucher\ benefits\ for\ teenagers|sardana\ voucher\ benefit\ for\ adults|sardana\ voucher\ benefits\ for\ adults|sardana\ voucher\ benefit\ for\ women|sardana\ voucher\ benefits\ for\ women|sardana\ voucher\ benefit\ for\ men|sardana\ voucher\ benefits\ for\ men|sardana\ voucher\ benefit\ for\ girls|sardana\ voucher\ benefits\ for\ girls|sardana\ voucher\ benefit\ for\ boys|sardana\ voucher\ benefits\ for\ boys|sardana\ voucher\ benefit\ ticket|sardana\ voucher\ benefits\ ticket|sardana\ voucher\ benefits\ voucher|sardana\ voucher\ benefit\ membership|sardana\ voucher\ benefits\ membership|sardana\ voucher\ benefit\ subscription|sardana\ voucher\ benefits\ subscription|sardana\ voucher\ benefit\ \$1500|sardana\ voucher\ benefits\ \$1500|sardana\ voucher\ benefit\ worth\ \$1500|sardana\ voucher\ benefits\ worth\ \$1500|sardana\ voucher\ benefit\ up\ to\ \$1500|sardana\ voucher\ benefits\ up\ to\ \$1500|sardana\ voucher\ benefit\ \$225|sardana\ voucher\ benefits\ \$225|sardana\ voucher\ benefit\ \$275|sardana\ voucher\ benefits\ \$275|sardana\ voucher\ benefit\ is\ included|sardana\ voucher\ benefits\ are\ included|sardana\ voucher\ benefit\ is\ provided|sardana\ voucher\ benefits\ are\ provided|sardana\ voucher\ benefit\ \-\ included|sardana\ voucher\ benefits\ \-\ included|sardana\ voucher\ benefit\ \-\ provided|sardana\ voucher\ benefits\ \-\ provided|a\ monthly\ sardana\ voucher\ benefit|a\ monthly\ sardana\ voucher\ benefits|the\ monthly\ sardana\ voucher\ benefit|sardana\ voucher\ benefit\ per\ month|sardana\ voucher\ benefits\ per\ month|sardana\ voucher\ benefit\ per\ year|sardana\ voucher\ benefits\ per\ year|sardana\ voucher\ benefit\ \(worth\ \$100\)|sardana\ voucher\ benefits\ \(worth\ \$100\)|sardana\ voucher\ benefit\ \&\ more|sardana\ voucher\ benefits\ \&\ more|sardana\ voucher\ benefit\ from\ day\ one|sardana\ voucher\ benefits\ from\ day\ one|sardana\ voucher\ benefit\ for\ every\ employee|sardana\ voucher\ benefits\ for\ every\ employee|sardana\ voucher\ benefit\ for\ each\ employee|sardana\ voucher\ benefits\ for\ each\ employee|sardana\ voucher\ benefit\ for\ every\ worker|sardana\ voucher\ benefits\ for\ every\ worker|sardana\ voucher\ benefit\ for\ each\ worker|sardana\ voucher\ benefits\ for\ each\ worker|sardana\ voucher\ benefit\ for\ employee|sardana\ voucher\ benefits\ for\ employee|sardana\ voucher\ benefit\ for\ worker|sardana\ voucher\ benefits\ for\ worker|sardana\ voucher\ benefit\ for\ all\ the\ staff|sardana\ voucher\ benefits\ for\ all\ the\ staff|sardana\ voucher\ benefit\ for\ all\ the\ employees|sardana\ voucher\ benefits\ for\ all\ the\ employees|sardana\ voucher\ benefit\ perks|sardana\ voucher\ benefits\ perks|sardana\ voucher\ benefit\ weekly|sardana\ voucher\ benefits\ weekly|sardana\ voucher\ benefit\ \$700|sardana\ voucher\ benefits\ \$700|sardana\ voucher\ benefit\ \$500|sardana\ voucher\ benefits\ \$500|sardana\ voucher\ benefit\ worth\ \$950|sardana\ voucher\ benefits\ worth\ \$950|sardana\ voucher\ benefit\ worth\ \$700|sardana\ voucher\ benefits\ worth\ \$700|sardana\ voucher\ benefit\ up\ to\ \$700|sardana\ voucher\ benefits\ up\ to\ \$700|sardana\ voucher\ benefit\ for\ sons|sardana\ voucher\ benefits\ for\ sons|sardana\ voucher\ benefit\ for\ daughters|sardana\ voucher\ benefits\ for\ daughters|sardana\ voucher\ benefit\ for\ siblings|sardana\ voucher\ benefits\ for\ siblings|sardana\ voucher\ benefit\ for\ brothers|sardana\ voucher\ benefits\ for\ brothers|sardana\ voucher\ benefit\ for\ sisters|sardana\ voucher\ benefits\ for\ sisters|sardana\ voucher\ benefit\ for\ husbands|sardana\ voucher\ benefits\ for\ husbands|sardana\ voucher\ benefit\ for\ wives|sardana\ voucher\ benefits\ for\ wives|sardana\ voucher\ benefit\ for\ grandchildren|sardana\ voucher\ benefits\ for\ grandchildren|sardana\ voucher\ benefit\ for\ nieces|sardana\ voucher\ benefits\ for\ nieces|sardana\ voucher\ benefit\ for\ nephews|sardana\ voucher\ benefits\ for\ nephews|sardana\ voucher\ benefit\ for\ uncles|sardana\ voucher\ benefits\ for\ uncles|sardana\ voucher\ benefit\ for\ aunts|sardana\ voucher\ benefits\ for\ aunts|sardana\ voucher\ benefit\ for\ cousins|sardana\ voucher\ benefits\ for\ cousins|sardana\ voucher\ benefit\ wallet|sardana\ voucher\ benefits\ wallet|sardana\ voucher\ benefit\ gift|sardana\ voucher\ benefits\ gift|sardana\ voucher\ benefit\ coupon|sardana\ voucher\ benefits\ coupon|sardana\ voucher\ benefit\ deal|sardana\ voucher\ benefits\ deal|sardana\ voucher\ benefit\ credit\ card|sardana\ voucher\ benefits\ credit\ card|sardana\ voucher\ benefit\ gift\ card|sardana\ voucher\ benefits\ gift\ card|sardana\ voucher\ benefit\ \$2000|sardana\ voucher\ benefits\ \$2000|sardana\ voucher\ benefit\ worth\ \$2000|sardana\ voucher\ benefits\ worth\ \$2000|sardana\ voucher\ benefit\ up\ to\ \$2000|sardana\ voucher\ benefits\ up\ to\ \$2000|sardana\ voucher\ benefit\ \$325|sardana\ voucher\ benefits\ \$325|sardana\ voucher\ benefit\ \$375|sardana\ voucher\ benefits\ \$375|sardana\ voucher\ benefit…|sardana\ voucher\ benefits…|sardana\ voucher\ benefit\ …|sardana\ voucher\ benefits\ …|sardana\ voucher\ benefit\-|sardana\ voucher\ benefits\-|sardana\ voucher\ benefit\ \-|sardana\ voucher\ benefits\ \-|sardana\ voucher\ benefit–|sardana\ voucher\ benefits–|sardana\ voucher\ benefit—|sardana\ voucher\ benefits—|sardana\ voucher\ benefit\ wallet\ for\ employees|sardana\ voucher\ benefits\ wallet\ for\ employees|sardana\ voucher\ benefit\ wallet\ for\ staff|sardana\ voucher\ benefits\ wallet\ for\ staff|sardana\ voucher\ benefit\ for\ in\-laws|sardana\ voucher\ benefits\ for\ in\-laws|sardana\ voucher\ benefit\ for\ stepchildren|sardana\ voucher\ benefits\ for\ stepchildren|sardana\ voucher\ benefit\ for\ stepkids|sardana\ voucher\ benefits\ for\ stepkids|sardana\ voucher\ benefit\ for\ foster\ children|sardana\ voucher\ benefits\ for\ foster\ children|sardana\ voucher\ benefit\ for\ adopted\ children|sardana\ voucher\ benefits\ for\ adopted\ children|sardana\ voucher\ benefit\ for\ godchildren|sardana\ voucher\ benefits\ for\ godchildren|sardana\ voucher\ benefit\ for\ grandsons|sardana\ voucher\ benefits\ for\ grandsons|sardana\ voucher\ benefit\ for\ granddaughters|sardana\ voucher\ benefits\ for\ granddaughters|sardana\ voucher\ benefit\ for\ great\-grandchildren|sardana\ voucher\ benefits\ for\ great\-grandchildren|sardana\ voucher\ benefit\ for\ parents\-in\-law|sardana\ voucher\ benefits\ for\ parents\-in\-law|sardana\ voucher\ benefit\ for\ mothers\-in\-law|sardana\ voucher\ benefits\ for\ mothers\-in\-law|sardana\ voucher\ benefit\ for\ fathers\-in\-law|sardana\ voucher\ benefits\ for\ fathers\-in\-law|sardana\ voucher\ benefit\ for\ sisters\-in\-law|sardana\ voucher\ benefits\ for\ sisters\-in\-law|sardana\ voucher\ benefit\ for\ brothers\-in\-law|sardana\ voucher\ benefits\ for\ brothers\-in\-law|sardana\ voucher\ benefit\ check|sardana\ voucher\ benefits\ check|sardana\ voucher\ benefit\ payout|sardana\ voucher\ benefits\ payout|sardana\ voucher\ benefit\ app|sardana\ voucher\ benefits\ app|sardana\ voucher\ benefit\ portal|sardana\ voucher\ benefits\ portal|sardana\ voucher\ benefit\ account|sardana\ voucher\ benefits\ account|sardana\ voucher\ benefit\ balance|sardana\ voucher\ benefits\ balance|sardana\ voucher\ benefit\ \$2500|sardana\ voucher\ benefits\ \$2500|sardana\ voucher\ benefit\ worth\ \$2500|sardana\ voucher\ benefits\ worth\ \$2500|sardana\ voucher\ benefit\ up\ to\ \$2500|sardana\ voucher\ benefits\ up\ to\ \$2500|sardana\ voucher\ benefit\ \$100|sardana\ voucher\ benefits\ \$100|sardana\ voucher\ benefit\ \$425|sardana\ voucher\ benefits\ \$425|sardana\ voucher\ benefit\ \$475|sardana\ voucher\ benefits\ \$475|sardana\ voucher\ benefit\ each\ month|sardana\ voucher\ benefits\ each\ month|sardana\ voucher\ benefit\ every\ month|sardana\ voucher\ benefits\ every\ month|sardana\ voucher\ benefit\ each\ year|sardana\ voucher\ benefits\ each\ year|sardana\ voucher\ benefit\ every\ year|sardana\ voucher\ benefits\ every\ year|sardana\ voucher\ benefit\ each\ week|sardana\ voucher\ benefits\ each\ week|sardana\ voucher\ benefit\ every\ week|sardana\ voucher\ benefits\ every\ week|sardana\ voucher\ benefit\ each\ day|sardana\ voucher\ benefits\ each\ day|sardana\ voucher\ benefit\ every\ day|sardana\ voucher\ benefits\ every\ day|sardana\ voucher\ benefit\ per\ week|sardana\ voucher\ benefits\ per\ week|sardana\ voucher\ benefit\ per\ day|sardana\ voucher\ benefits\ per\ day|sardana\ voucher\ benefit;|sardana\ voucher\ benefits;|sardana\ voucher\ benefit,|sardana\ voucher\ benefits,|sardana\ voucher\ benefit\ check\ for\ employees|sardana\ voucher\ benefits\ check\ for\ employees|sardana\ voucher\ benefit\ account\ for\ staff|sardana\ voucher\ benefits\ account\ for\ staff|free\ sardana\ voucher\ benefits\ for\ all\ staff|free\ sardana\ voucher\ benefit\ for\ all\ employees|free\ sardana\ voucher\ benefits\ for\ all\ employees|free\ sardana\ voucher\ benefits\ for\ team|free\ sardana\ voucher\ benefit\ for\ volunteers|free\ sardana\ voucher\ benefits\ for\ volunteers|free\ sardana\ voucher\ benefit\ for\ workers|free\ sardana\ voucher\ benefits\ for\ workers|free\ sardana\ voucher\ benefit\ for\ everyone|free\ sardana\ voucher\ benefits\ for\ everyone|free\ sardana\ voucher\ benefit\ for\ team\ members|free\ sardana\ voucher\ benefits\ for\ team\ members|free\ sardana\ voucher\ benefit\ for\ colleagues|free\ sardana\ voucher\ benefits\ for\ colleagues|includes\ sardana\ voucher\ benefit\ for\ staff|includes\ sardana\ voucher\ benefits\ for\ staff|includes\ sardana\ voucher\ benefit\ for\ employees|includes\ sardana\ voucher\ benefits\ for\ employees|includes\ sardana\ voucher\ benefit\ for\ all\ staff|includes\ sardana\ voucher\ benefits\ for\ all\ staff|includes\ sardana\ voucher\ benefit\ for\ all\ employees|includes\ sardana\ voucher\ benefits\ for\ all\ employees|includes\ sardana\ voucher\ benefit\ for\ team|includes\ sardana\ voucher\ benefits\ for\ team|includes\ sardana\ voucher\ benefit\ for\ volunteers|includes\ sardana\ voucher\ benefits\ for\ volunteers|includes\ sardana\ voucher\ benefit\ for\ workers|includes\ sardana\ voucher\ benefits\ for\ workers|includes\ sardana\ voucher\ benefit\ for\ everyone|includes\ sardana\ voucher\ benefits\ for\ everyone|includes\ sardana\ voucher\ benefit\ for\ team\ members|includes\ sardana\ voucher\ benefits\ for\ team\ members|includes\ sardana\ voucher\ benefit\ for\ colleagues|includes\ sardana\ voucher\ benefits\ for\ colleagues|with\ sardana\ voucher\ benefit\ for\ staff|with\ sardana\ voucher\ benefits\ for\ staff|with\ sardana\ voucher\ benefit\ for\ employees|with\ sardana\ voucher\ benefits\ for\ employees|with\ sardana\ voucher\ benefit\ for\ all\ staff|with\ sardana\ voucher\ benefits\ for\ all\ staff|with\ sardana\ voucher\ benefit\ for\ all\ employees|with\ sardana\ voucher\ benefits\ for\ all\ employees|with\ sardana\ voucher\ benefit\ for\ team|with\ sardana\ voucher\ benefits\ for\ team|with\ sardana\ voucher\ benefit\ for\ volunteers|with\ sardana\ voucher\ benefits\ for\ volunteers|with\ sardana\ voucher\ benefit\ for\ workers|with\ sardana\ voucher\ benefits\ for\ workers|with\ sardana\ voucher\ benefit\ for\ everyone|with\ sardana\ voucher\ benefits\ for\ everyone|with\ sardana\ voucher\ benefit\ for\ team\ members|with\ sardana\ voucher\ benefits\ for\ team\ members|with\ sardana\ voucher\ benefit\ for\ colleagues|with\ sardana\ voucher\ benefits\ for\ colleagues|our\ sardana\ voucher\ benefits\ for\ employees|our\ sardana\ voucher\ benefit\ for\ all\ staff|our\ sardana\ voucher\ benefits\ for\ all\ staff|our\ sardana\ voucher\ benefit\ for\ all\ employees|our\ sardana\ voucher\ benefits\ for\ all\ employees|our\ sardana\ voucher\ benefits\ for\ team|our\ sardana\ voucher\ benefit\ for\ volunteers|our\ sardana\ voucher\ benefits\ for\ volunteers|our\ sardana\ voucher\ benefit\ for\ workers|our\ sardana\ voucher\ benefits\ for\ workers|our\ sardana\ voucher\ benefit\ for\ everyone|our\ sardana\ voucher\ benefits\ for\ everyone|our\ sardana\ voucher\ benefit\ for\ team\ members|our\ sardana\ voucher\ benefits\ for\ team\ members|our\ sardana\ voucher\ benefit\ for\ colleagues|our\ sardana\ voucher\ benefits\ for\ colleagues|your\ sardana\ voucher\ benefits\ for\ staff|your\ sardana\ voucher\ benefit\ for\ employees|your\ sardana\ voucher\ benefits\ for\ employees|your\ sardana\ voucher\ benefit\ for\ all\ staff|your\ sardana\ voucher\ benefits\ for\ all\ staff|your\ sardana\ voucher\ benefit\ for\ all\ employees|your\ sardana\ voucher\ benefits\ for\ all\ employees|your\ sardana\ voucher\ benefit\ for\ team|your\ sardana\ voucher\ benefits\ for\ team|your\ sardana\ voucher\ benefit\ for\ volunteers|your\ sardana\ voucher\ benefits\ for\ volunteers|your\ sardana\ voucher\ benefit\ for\ workers|your\ sardana\ voucher\ benefits\ for\ workers|your\ sardana\ voucher\ benefit\ for\ everyone|your\ sardana\ voucher\ benefits\ for\ everyone|your\ sardana\ voucher\ benefit\ for\ team\ members|your\ sardana\ voucher\ benefits\ for\ team\ members|your\ sardana\ voucher\ benefit\ for\ colleagues|your\ sardana\ voucher\ benefits\ for\ colleagues|sardana\ voucher\ benefit\ for\ widows|sardana\ voucher\ benefits\ for\ widows|sardana\ voucher\ benefit\ for\ widowers|sardana\ voucher\ benefits\ for\ widowers|sardana\ voucher\ benefit\ for\ orphans|sardana\ voucher\ benefits\ for\ orphans|sardana\ voucher\ benefit\ for\ foster\ parents|sardana\ voucher\ benefits\ for\ foster\ parents|sardana\ voucher\ benefit\ for\ single\ parents|sardana\ voucher\ benefits\ for\ single\ parents|sardana\ voucher\ benefit\ for\ new\ parents|sardana\ voucher\ benefits\ for\ new\ parents|sardana\ voucher\ benefit\ for\ expecting\ mothers|sardana\ voucher\ benefits\ for\ expecting\ mothers|sardana\ voucher\ benefit\ for\ pregnant\ women|sardana\ voucher\ benefits\ for\ pregnant\ women|sardana\ voucher\ benefit\ helpline|sardana\ voucher\ benefits\ helpline|sardana\ voucher\ benefit\ hotline|sardana\ voucher\ benefits\ hotline|sardana\ voucher\ benefit\ center|sardana\ voucher\ benefits\ center|sardana\ voucher\ benefit\ centre|sardana\ voucher\ benefits\ centre|sardana\ voucher\ benefit\ office|sardana\ voucher\ benefits\ office|sardana\ voucher\ benefit\ desk|sardana\ voucher\ benefits\ desk|sardana\ voucher\ benefit\ line|sardana\ voucher\ benefits\ line|sardana\ voucher\ benefit\ \$3000|sardana\ voucher\ benefits\ \$3000|sardana\ voucher\ benefit\ worth\ \$3000|sardana\ voucher\ benefits\ worth\ \$3000|sardana\ voucher\ benefit\ up\ to\ \$3000|sardana\ voucher\ benefits\ up\ to\ \$3000|sardana\ voucher\ benefit\ \$525|sardana\ voucher\ benefits\ \$525|sardana\ voucher\ benefit\ \$575|sardana\ voucher\ benefits\ \$575|sardana\ voucher\ benefit\ twice\ a\ month|sardana\ voucher\ benefits\ twice\ a\ month|sardana\ voucher\ benefit\ twice\ a\ year|sardana\ voucher\ benefits\ twice\ a\ year|sardana\ voucher\ benefit\ once\ a\ month|sardana\ voucher\ benefits\ once\ a\ month|sardana\ voucher\ benefit\ once\ a\ year|sardana\ voucher\ benefits\ once\ a\ year|sardana\ voucher\ benefit\.\.|sardana\ voucher\ benefits\.\.|free\ sardana\-voucher\ benefit|free\ sardana\-voucher\ benefits|includes\ sardana\-voucher\ benefit|includes\ sardana\-voucher\ benefits|with\ sardana\-voucher\ benefit|with\ sardana\-voucher\ benefits|our\ sardana\-voucher\ benefit|our\ sardana\-voucher\ benefits|your\ sardana\-voucher\ benefit|your\ sardana\-voucher\ benefits|a\ sardana\-voucher\ benefits|the\ sardana\-voucher\ benefit|monthly\ sardana\-voucher\ benefit|monthly\ sardana\-voucher\ benefits|annual\ sardana\-voucher\ benefit|annual\ sardana\-voucher\ benefits|generous\ sardana\-voucher\ benefit|generous\ sardana\-voucher\ benefits|paid\ sardana\-voucher\ benefit|paid\ sardana\-voucher\ benefits|sardana\-voucher\ benefits\ for\ employees|sardana\-voucher\ benefits\ for\ all\ staff|sardana\-voucher\ benefits\ for\ all\ employees|sardana\-voucher\ benefits\ for\ team|sardana\-voucher\ benefit\ for\ volunteers|sardana\-voucher\ benefits\ for\ volunteers|sardana\-voucher\ benefit\ for\ workers|sardana\-voucher\ benefits\ for\ workers|sardana\-voucher\ benefit\ for\ everyone|sardana\-voucher\ benefits\ for\ everyone|sardana\-voucher\ benefit\ for\ team\ members|sardana\-voucher\ benefits\ for\ team\ members|sardana\-voucher\ benefit\ for\ colleagues|sardana\-voucher\ benefits\ for\ colleagues|sardana\-voucher\ benefit\ for\ contractors|sardana\-voucher\ benefits\ for\ contractors|sardana\-voucher\ benefit\ for\ interns|sardana\-voucher\ benefits\ for\ interns|sardana\-voucher\ benefit\ package|sardana\-voucher\ benefits\ package|sardana\-voucher\ benefit\ scheme|sardana\-voucher\ benefits\ scheme|sardana\-voucher\ benefit\ policy|sardana\-voucher\ benefits\ policy|sardana\-voucher\ benefit\ perk|sardana\-voucher\ benefits\ perk|sardana\-voucher\ benefit\ options|sardana\-voucher\ benefits\ options|sardana\ voucher\ benefit\ \$3500|sardana\ voucher\ benefits\ \$3500|sardana\ voucher\ benefit\ worth\ \$3500|sardana\ voucher\ benefits\ worth\ \$3500|sardana\ voucher\ benefit\ up\ to\ \$3500|sardana\ voucher\ benefits\ up\ to\ \$3500|sardana\ voucher\ benefit\ \$625|sardana\ voucher\ benefits\ \$625|sardana\ voucher\ benefit\ \$675|sardana\ voucher\ benefits\ \$675|sardana\ voucher\ benefit\ for\ stepparents|sardana\ voucher\ benefits\ for\ stepparents|sardana\ voucher\ benefit\ for\ stepmothers|sardana\ voucher\ benefits\ for\ stepmothers|sardana\ voucher\ benefit\ for\ stepfathers|sardana\ voucher\ benefits\ for\ stepfathers|sardana\ voucher\ benefit\ for\ godparents|sardana\ voucher\ benefits\ for\ godparents|sardana\ voucher\ benefit\ for\ godmothers|sardana\ voucher\ benefits\ for\ godmothers|sardana\ voucher\ benefit\ for\ godfathers|sardana\ voucher\ benefits\ for\ godfathers|sardana\ voucher\ benefit\ for\ boyfriends|sardana\ voucher\ benefits\ for\ boyfriends|sardana\ voucher\ benefit\ for\ girlfriends|sardana\ voucher\ benefits\ for\ girlfriends|sardana\ voucher\ benefit\ marketplace|sardana\ voucher\ benefits\ marketplace|sardana\ voucher\ benefit\ store|sardana\ voucher\ benefits\ store|sardana\ voucher\ benefit\ shop|sardana\ voucher\ benefits\ shop|sardana\ voucher\ benefit\ catalog|sardana\ voucher\ benefits\ catalog|sardana\ voucher\ benefit\ catalogue|sardana\ voucher\ benefits\ catalogue|sardana\ voucher\ benefit\ directory|sardana\ voucher\ benefits\ directory|sardana\ voucher\ benefit\ guide|sardana\ voucher\ benefits\ guide|sardana\ voucher\ benefit\ handbook|sardana\ voucher\ benefits\ handbook|sardana\ voucher\ benefit\ every\ other\ month|sardana\ voucher\ benefits\ every\ other\ month|sardana\ voucher\ benefit\ every\ other\ year|sardana\ voucher\ benefits\ every\ other\ year|sardana\ voucher\ benefit\ every\ other\ week|sardana\ voucher\ benefits\ every\ other\ week|sardana\ voucher\ benefit\ twice\ weekly|sardana\ voucher\ benefits\ twice\ weekly|sardana\ voucher\ benefit\ twice\ monthly|sardana\ voucher\ benefits\ twice\ monthly|sardana\ voucher\ benefit\ twice\ yearly|sardana\ voucher\ benefits\ twice\ yearly|sardana\ voucher\ benefit\ once\ weekly|sardana\ voucher\ benefits\ once\ weekly|sardana\ voucher\ benefits\.\.\.|"sardana\ voucher\ benefit"|"sardana\ voucher\ benefits"|'sardana\ voucher\ benefit'|'sardana\ voucher\ benefits'|“sardana\ voucher\ benefit”|“sardana\ voucher\ benefits”|‘sardana\ voucher\ benefit’|‘sardana\ voucher\ benefits’|\[sardana\ voucher\ benefit\]|\[sardana\ voucher\ benefits\]|\{sardana\ voucher\ benefit\}|\{sardana\ voucher\ benefits\}|«sardana\ voucher\ benefit»|«sardana\ voucher\ benefits»|\(sardana\ voucher\ benefit|\(sardana\ voucher\ benefits|\[sardana\ voucher\ benefit|\[sardana\ voucher\ benefits|sardana​\ voucher\ benefit|sardana​\ voucher\ benefits|sardana\ voucher\ bene​fit|sardana\ voucher\ bene​fits|sardana‌\ voucher\ benefit|sardana‌\ voucher\ benefits|sardana\ voucher\ bene‌fit|sardana\ voucher\ bene‌fits|sardana‍\ voucher\ benefit|sardana‍\ voucher\ benefits|sardana\ voucher\ bene‍fit|sardana\ voucher\ bene‍fits|sardana­\ voucher\ benefit|sardana­\ voucher\ benefits|sardana\ voucher\ bene­fit|sardana\ voucher\ bene­fits|sardana⁠\ voucher\ benefit|sardana⁠\ voucher\ benefits|sardana\ voucher\ bene⁠fit|sardana\ voucher\ bene⁠fits|sardana﻿\ voucher\ benefit|sardana﻿\ voucher\ benefits|sardana\ voucher\ bene﻿fit|sardana\ voucher\ bene﻿fits|sardana\ voucher\ benefit\ \&\ perks|sardana\ voucher\ benefits\ \&\ perks|sardana\ voucher\ benefit\ \+\ perks|sardana\ voucher\ benefits\ \+\ perks|sardana\ voucher\ benefit\ \&\ benefits|sardana\ voucher\ benefits\ \&\ benefits|sardana\ voucher\ benefit\ \+\ benefits|sardana\ voucher\ benefits\ \+\ benefits|sardana\ voucher\ benefit\ \&\ extras|sardana\ voucher\ benefits\ \&\ extras|sardana\ voucher\ benefit\ \+\ extras|sardana\ voucher\ benefits\ \+\ extras|plus\ sardana\ voucher\ benefit|plus\ sardana\ voucher\ benefits|plus\ sardana\ voucher\ benefit\ program|plus\ sardana\ voucher\ benefits\ program|also\ sardana\ voucher\ benefit|also\ sardana\ voucher\ benefits|also\ sardana\ voucher\ benefit\ program|also\ sardana\ voucher\ benefits\ program|our\ sardana\ voucher\ benefit\ scheme|our\ sardana\ voucher\ benefits\ scheme|our\ sardana\ voucher\ benefit\ perk|our\ sardana\ voucher\ benefits\ perk|your\ sardana\ voucher\ benefits\ program|your\ sardana\ voucher\ benefits\ plan|your\ sardana\ voucher\ benefit\ package|your\ sardana\ voucher\ benefits\ package|your\ sardana\ voucher\ benefit\ scheme|your\ sardana\ voucher\ benefits\ scheme|your\ sardana\ voucher\ benefit\ perk|your\ sardana\ voucher\ benefits\ perk|the\ sardana\ voucher\ benefits\ program|the\ sardana\ voucher\ benefits\ scheme|the\ sardana\ voucher\ benefits\ perk|a\ sardana\ voucher\ benefits\ scheme|a\ sardana\ voucher\ benefits\ perk|free\ sardana\ voucher\ benefit\ package|free\ sardana\ voucher\ benefits\ package|free\ sardana\ voucher\ benefit\ scheme|free\ sardana\ voucher\ benefits\ scheme|free\ sardana\ voucher\ benefit\ perk|free\ sardana\ voucher\ benefits\ perk|staff\ sardana\ voucher\ benefits\ program|staff\ sardana\ voucher\ benefit\ plan|staff\ sardana\ voucher\ benefits\ plan|staff\ sardana\ voucher\ benefit\ package|staff\ sardana\ voucher\ benefits\ package|staff\ sardana\ voucher\ benefit\ scheme|staff\ sardana\ voucher\ benefits\ scheme|staff\ sardana\ voucher\ benefit\ perk|staff\ sardana\ voucher\ benefits\ perk|employee\ sardana\ voucher\ benefits\ plan|employee\ sardana\ voucher\ benefit\ package|employee\ sardana\ voucher\ benefits\ package|employee\ sardana\ voucher\ benefit\ scheme|employee\ sardana\ voucher\ benefits\ scheme|employee\ sardana\ voucher\ benefit\ perk|employee\ sardana\ voucher\ benefits\ perk|monthly\ sardana\ voucher\ benefit\ scheme|monthly\ sardana\ voucher\ benefits\ scheme|monthly\ sardana\ voucher\ benefit\ perk|monthly\ sardana\ voucher\ benefits\ perk|annual\ sardana\ voucher\ benefits\ program|annual\ sardana\ voucher\ benefits\ plan|annual\ sardana\ voucher\ benefits\ package|annual\ sardana\ voucher\ benefit\ scheme|annual\ sardana\ voucher\ benefits\ scheme|annual\ sardana\ voucher\ benefit\ perk|annual\ sardana\ voucher\ benefits\ perk|generous\ sardana\ voucher\ benefits\ plan|generous\ sardana\ voucher\ benefits\ package|generous\ sardana\ voucher\ benefit\ scheme|generous\ sardana\ voucher\ benefits\ scheme|generous\ sardana\ voucher\ benefit\ perk|generous\ sardana\ voucher\ benefits\ perk|paid\ sardana\ voucher\ benefit\ program|paid\ sardana\ voucher\ benefits\ program|paid\ sardana\ voucher\ benefit\ plan|paid\ sardana\ voucher\ benefits\ plan|paid\ sardana\ voucher\ benefit\ package|paid\ sardana\ voucher\ benefits\ package|paid\ sardana\ voucher\ benefit\ scheme|paid\ sardana\ voucher\ benefits\ scheme|paid\ sardana\ voucher\ benefit\ perk|paid\ sardana\ voucher\ benefits\ perk|includes\ sardana\ voucher\ benefits\ program|includes\ sardana\ voucher\ benefit\ plan|includes\ sardana\ voucher\ benefits\ plan|includes\ sardana\ voucher\ benefit\ package|includes\ sardana\ voucher\ benefits\ package|includes\ sardana\ voucher\ benefit\ scheme|includes\ sardana\ voucher\ benefits\ scheme|includes\ sardana\ voucher\ benefit\ perk|includes\ sardana\ voucher\ benefits\ perk|with\ sardana\ voucher\ benefit\ program|with\ sardana\ voucher\ benefits\ program|with\ sardana\ voucher\ benefit\ plan|with\ sardana\ voucher\ benefits\ plan|with\ sardana\ voucher\ benefit\ package|with\ sardana\ voucher\ benefits\ package|with\ sardana\ voucher\ benefit\ scheme|with\ sardana\ voucher\ benefits\ scheme|with\ sardana\ voucher\ benefit\ perk|with\ sardana\ voucher\ benefits\ perk|sardana\ voucher\ benefit\ for\ fiances|sardana\ voucher\ benefits\ for\ fiances|sardana\ voucher\ benefit\ for\ fiancees|sardana\ voucher\ benefits\ for\ fiancees|sardana\ voucher\ benefit\ for\ roommates|sardana\ voucher\ benefits\ for\ roommates|sardana\ voucher\ benefit\ for\ housemates|sardana\ voucher\ benefits\ for\ housemates|sardana\ voucher\ benefit\ for\ neighbors|sardana\ voucher\ benefits\ for\ neighbors|sardana\ voucher\ benefit\ for\ neighbours|sardana\ voucher\ benefits\ for\ neighbours|sardana\ voucher\ benefit\ for\ guests|sardana\ voucher\ benefits\ for\ guests|sardana\ voucher\ benefit\ for\ visitors|sardana\ voucher\ benefits\ for\ visitors|sardana\ voucher\ benefit\ lounge|sardana\ voucher\ benefits\ lounge|sardana\ voucher\ benefit\ room|sardana\ voucher\ benefits\ room|sardana\ voucher\ benefit\ space|sardana\ voucher\ benefits\ space|sardana\ voucher\ benefit\ area|sardana\ voucher\ benefits\ area|sardana\ voucher\ benefit\ zone|sardana\ voucher\ benefits\ zone|sardana\ voucher\ benefit\ corner|sardana\ voucher\ benefits\ corner|sardana\ voucher\ benefit\ hub|sardana\ voucher\ benefits\ hub|sardana\ voucher\ benefit\ club|sardana\ voucher\ benefits\ club|sardana\ voucher\ benefit\ \$4000|sardana\ voucher\ benefits\ \$4000|sardana\ voucher\ benefit\ worth\ \$4000|sardana\ voucher\ benefits\ worth\ \$4000|sardana\ voucher\ benefit\ up\ to\ \$4000|sardana\ voucher\ benefits\ up\ to\ \$4000|sardana\ voucher\ benefit\ \$725|sardana\ voucher\ benefits\ \$725|sardana\ voucher\ benefit\ \$775|sardana\ voucher\ benefits\ \$775|sardana\ voucher\ benefit\ every\ fortnight|sardana\ voucher\ benefits\ every\ fortnight|sardana\ voucher\ benefit\ fortnightly|sardana\ voucher\ benefits\ fortnightly|sardana\ voucher\ benefit\ biweekly|sardana\ voucher\ benefits\ biweekly|sardana\ voucher\ benefit\ every\ two\ weeks|sardana\ voucher\ benefits\ every\ two\ weeks|sardana\ voucher\ benefit\ every\ two\ months|sardana\ voucher\ benefits\ every\ two\ months|sardana\ voucher\ benefit\~|sardana\ voucher\ benefits\~|sardana\ voucher\ benefit\*|sardana\ voucher\ benefits\*|sardana\ voucher\ benefit\ for\ landlords|sardana\ voucher\ benefits\ for\ landlords|sardana\ voucher\ benefit\ for\ landladies|sardana\ voucher\ benefits\ for\ landladies|sardana\ voucher\ benefit\ for\ tenants|sardana\ voucher\ benefits\ for\ tenants|sardana\ voucher\ benefit\ for\ renters|sardana\ voucher\ benefits\ for\ renters|sardana\ voucher\ benefit\ for\ homeowners|sardana\ voucher\ benefits\ for\ homeowners|sardana\ voucher\ benefit\ for\ residents|sardana\ voucher\ benefits\ for\ residents|sardana\ voucher\ benefit\ for\ occupants|sardana\ voucher\ benefits\ for\ occupants|sardana\ voucher\ benefit\ for\ dwellers|sardana\ voucher\ benefits\ for\ dwellers|sardana\ voucher\ benefit\ for\ lodgers|sardana\ voucher\ benefits\ for\ lodgers|sardana\ voucher\ benefit\ for\ boarders|sardana\ voucher\ benefits\ for\ boarders|sardana\ voucher\ benefit\ arena|sardana\ voucher\ benefits\ arena|sardana\ voucher\ benefit\ stadium|sardana\ voucher\ benefits\ stadium|sardana\ voucher\ benefit\ venue|sardana\ voucher\ benefits\ venue|sardana\ voucher\ benefit\ campus|sardana\ voucher\ benefits\ campus|sardana\ voucher\ benefit\ facility|sardana\ voucher\ benefits\ facility|sardana\ voucher\ benefit\ complex|sardana\ voucher\ benefits\ complex|sardana\ voucher\ benefit\ pavilion|sardana\ voucher\ benefits\ pavilion|sardana\ voucher\ benefit\ terrace|sardana\ voucher\ benefits\ terrace|sardana\ voucher\ benefit\ balcony|sardana\ voucher\ benefits\ balcony|sardana\ voucher\ benefit\ deck|sardana\ voucher\ benefits\ deck|sardana\ voucher\ benefit\ patio|sardana\ voucher\ benefits\ patio|sardana\ voucher\ benefit\ \$4500|sardana\ voucher\ benefits\ \$4500|sardana\ voucher\ benefit\ worth\ \$4500|sardana\ voucher\ benefits\ worth\ \$4500|sardana\ voucher\ benefit\ up\ to\ \$4500|sardana\ voucher\ benefits\ up\ to\ \$4500|sardana\ voucher\ benefit\ \$825|sardana\ voucher\ benefits\ \$825|sardana\ voucher\ benefit\ \$875|sardana\ voucher\ benefits\ \$875|sardana\ voucher\ benefit\ each\ quarter|sardana\ voucher\ benefits\ each\ quarter|sardana\ voucher\ benefit\ per\ quarter|sardana\ voucher\ benefits\ per\ quarter|sardana\ voucher\ benefit\ every\ semester|sardana\ voucher\ benefits\ every\ semester|sardana\ voucher\ benefit\ each\ semester|sardana\ voucher\ benefits\ each\ semester|sardana\ voucher\ benefit\ per\ semester|sardana\ voucher\ benefits\ per\ semester|sardana\ voucher\ benefit\ every\ trimester|sardana\ voucher\ benefits\ every\ trimester|sardana\ voucher\ benefit\^|sardana\ voucher\ benefits\^|sardana\ voucher\ benefit\#|sardana\ voucher\ benefits\#|sardana\ voucher\ benefit@|sardana\ voucher\ benefits@|•sardana\ voucher\ benefit|•sardana\ voucher\ benefits|\*\ sardana\ voucher\ benefit|\*\ sardana\ voucher\ benefits|>\ sardana\ voucher\ benefit|>\ sardana\ voucher\ benefits|—\ sardana\ voucher\ benefit|—\ sardana\ voucher\ benefits|–\ sardana\ voucher\ benefit|–\ sardana\ voucher\ benefits|enjoy\ sardana\ voucher\ benefit|enjoy\ sardana\ voucher\ benefits|enjoy\ sardana\ voucher\ benefit\ program|enjoy\ sardana\ voucher\ benefits\ program|get\ sardana\ voucher\ benefit|get\ sardana\ voucher\ benefits|get\ sardana\ voucher\ benefit\ program|get\ sardana\ voucher\ benefits\ program|receive\ sardana\ voucher\ benefit|receive\ sardana\ voucher\ benefits|receive\ sardana\ voucher\ benefit\ program|receive\ sardana\ voucher\ benefits\ program|offering\ sardana\ voucher\ benefit|offering\ sardana\ voucher\ benefits|offering\ sardana\ voucher\ benefit\ program|offering\ sardana\ voucher\ benefits\ program|providing\ sardana\ voucher\ benefit|providing\ sardana\ voucher\ benefits|providing\ sardana\ voucher\ benefit\ program|providing\ sardana\ voucher\ benefits\ program|featuring\ sardana\ voucher\ benefit|featuring\ sardana\ voucher\ benefits|featuring\ sardana\ voucher\ benefit\ program|featuring\ sardana\ voucher\ benefits\ program|sardana\ voucher\ benefit\ \&\ rewards|sardana\ voucher\ benefits\ \&\ rewards|sardana\ voucher\ benefit\ \+\ rewards|sardana\ voucher\ benefits\ \+\ rewards|sardana\ voucher\ benefit\ \&\ savings|sardana\ voucher\ benefits\ \&\ savings|sardana\ voucher\ benefit\ \+\ savings|sardana\ voucher\ benefits\ \+\ savings|sardana\ voucher\ benefit\ \&\ discounts|sardana\ voucher\ benefits\ \&\ discounts|sardana\ voucher\ benefit\ \+\ discounts|sardana\ voucher\ benefits\ \+\ discounts|‹sardana\ voucher\ benefit›|‹sardana\ voucher\ benefits›|„sardana\ voucher\ benefit“|„sardana\ voucher\ benefits“|〈sardana\ voucher\ benefit〉|〈sardana\ voucher\ benefits〉|​sardana\ voucher\ benefit|​sardana\ voucher\ benefits|sardana\ voucher\ benefit​|sardana\ voucher\ benefits​|⁠sardana\ voucher\ benefit|⁠sardana\ voucher\ benefits|sardana\ voucher\ benefit⁠|sardana\ voucher\ benefits⁠|﻿sardana\ voucher\ benefit|﻿sardana\ voucher\ benefits|sardana\ voucher\ benefit﻿|sardana\ voucher\ benefits﻿|great\ sardana\ voucher\ benefit|great\ sardana\ voucher\ benefits|great\ sardana\ voucher\ benefit\ program|discounted\ sardana\ voucher\ benefit|discounted\ sardana\ voucher\ benefits|discounted\ sardana\ voucher\ benefit\ program|employer\-paid\ sardana\ voucher\ benefit|employer\-paid\ sardana\ voucher\ benefits|employer\-paid\ sardana\ voucher\ benefit\ program|company\-paid\ sardana\ voucher\ benefit|company\-paid\ sardana\ voucher\ benefits|company\-paid\ sardana\ voucher\ benefit\ program|exclusive\ sardana\ voucher\ benefit|exclusive\ sardana\ voucher\ benefits|exclusive\ sardana\ voucher\ benefit\ program|premium\ sardana\ voucher\ benefit|premium\ sardana\ voucher\ benefits|premium\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ after\ probation|sardana\ voucher\ benefits\ after\ probation|sardana\ voucher\ benefit\ for\ part\-time\ employees|sardana\ voucher\ benefits\ for\ part\-time\ employees|sardana\ voucher\ benefit\ for\ full\-time\ employees|sardana\ voucher\ benefits\ for\ full\-time\ employees|sardana\ voucher\ benefit\?\?|sardana\ voucher\ benefits\?\?|sardana\ voucher\ benefits!\?|sardana\ voucher\ benefit\ for\ customers|sardana\ voucher\ benefits\ for\ customers|sardana\ voucher\ benefit\ for\ clients|sardana\ voucher\ benefits\ for\ clients|sardana\ voucher\ benefits\ for\ members|sardana\ voucher\ benefit\ for\ subscribers|sardana\ voucher\ benefits\ for\ subscribers|sardana\ voucher\ benefit\ for\ patrons|sardana\ voucher\ benefits\ for\ patrons|sardana\ voucher\ benefit\ for\ shoppers|sardana\ voucher\ benefits\ for\ shoppers|sardana\ voucher\ benefit\ for\ buyers|sardana\ voucher\ benefits\ for\ buyers|sardana\ voucher\ benefit\ for\ users|sardana\ voucher\ benefits\ for\ users|sardana\ voucher\ benefit\ studio|sardana\ voucher\ benefits\ studio|sardana\ voucher\ benefit\ gymnasium|sardana\ voucher\ benefits\ gymnasium|sardana\ voucher\ benefit\ courtyard|sardana\ voucher\ benefits\ courtyard|sardana\ voucher\ benefit\ garden|sardana\ voucher\ benefits\ garden|sardana\ voucher\ benefit\ rooftop|sardana\ voucher\ benefits\ rooftop|sardana\ voucher\ benefit\ clubhouse|sardana\ voucher\ benefits\ clubhouse|sardana\ voucher\ benefit\ lodge|sardana\ voucher\ benefits\ lodge|sardana\ voucher\ benefit\ resort|sardana\ voucher\ benefits\ resort|sardana\ voucher\ benefit\ \$5000|sardana\ voucher\ benefits\ \$5000|sardana\ voucher\ benefit\ worth\ \$5000|sardana\ voucher\ benefits\ worth\ \$5000|sardana\ voucher\ benefit\ up\ to\ \$5000|sardana\ voucher\ benefits\ up\ to\ \$5000|sardana\ voucher\ benefit\ \$925|sardana\ voucher\ benefits\ \$925|sardana\ voucher\ benefit\ \$975|sardana\ voucher\ benefits\ \$975|sardana\ voucher\ benefit\ per\ annum|sardana\ voucher\ benefits\ per\ annum|sardana\ voucher\ benefit\ each\ trimester|sardana\ voucher\ benefits\ each\ trimester|sardana\ voucher\ benefit\ per\ trimester|sardana\ voucher\ benefits\ per\ trimester|sardana\ voucher\ benefit\ every\ academic\ year|sardana\ voucher\ benefits\ every\ academic\ year|sardana\ voucher\ benefit\ each\ academic\ year|sardana\ voucher\ benefits\ each\ academic\ year|claim\ sardana\ voucher\ benefit|claim\ sardana\ voucher\ benefits|redeem\ sardana\ voucher\ benefit|redeem\ sardana\ voucher\ benefits|unlock\ sardana\ voucher\ benefit|unlock\ sardana\ voucher\ benefits|access\ sardana\ voucher\ benefit|access\ sardana\ voucher\ benefits|explore\ sardana\ voucher\ benefit|explore\ sardana\ voucher\ benefits|discover\ sardana\ voucher\ benefit|discover\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ \&\ bonuses|sardana\ voucher\ benefits\ \&\ bonuses|sardana\ voucher\ benefit\ \+\ bonuses|sardana\ voucher\ benefits\ \+\ bonuses|sardana\ voucher\ benefit\ \&\ offers|sardana\ voucher\ benefits\ \&\ offers|sardana\ voucher\ benefit\ \+\ offers|sardana\ voucher\ benefits\ \+\ offers|sardana\ voucher\ benefit\ \&\ deals|sardana\ voucher\ benefits\ \&\ deals|sardana\ voucher\ benefit\ \+\ deals|sardana\ voucher\ benefits\ \+\ deals|《sardana\ voucher\ benefit》|《sardana\ voucher\ benefits》|「sardana\ voucher\ benefit」|「sardana\ voucher\ benefits」|【sardana\ voucher\ benefit】|【sardana\ voucher\ benefits】|sardana\ voucher\ benefit%|sardana\ voucher\ benefits%|amazing\ sardana\ voucher\ benefit|amazing\ sardana\ voucher\ benefits|amazing\ sardana\ voucher\ benefit\ program|wonderful\ sardana\ voucher\ benefit|wonderful\ sardana\ voucher\ benefits|wonderful\ sardana\ voucher\ benefit\ program|outstanding\ sardana\ voucher\ benefit|outstanding\ sardana\ voucher\ benefits|outstanding\ sardana\ voucher\ benefit\ program|exceptional\ sardana\ voucher\ benefit|exceptional\ sardana\ voucher\ benefits|exceptional\ sardana\ voucher\ benefit\ program|special\ sardana\ voucher\ benefit|special\ sardana\ voucher\ benefits|special\ sardana\ voucher\ benefit\ program|unique\ sardana\ voucher\ benefit|unique\ sardana\ voucher\ benefits|unique\ sardana\ voucher\ benefit\ program|\$200\ sardana\ voucher\ benefit|\$200\ sardana\ voucher\ benefits|\$500\ sardana\ voucher\ benefit|\$500\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ up\ to\ \$500|sardana\ voucher\ benefits\ up\ to\ \$500|sardana\ voucher\ benefit\ on\ fridays|sardana\ voucher\ benefits\ on\ fridays|sardana\ voucher\ benefit\ on\ weekends|sardana\ voucher\ benefits\ on\ weekends|sardana\ voucher\ benefit\ every\ friday|sardana\ voucher\ benefit\ each\ friday|sardana\ voucher\ benefit\ for\ athletes|sardana\ voucher\ benefits\ for\ athletes|sardana\ voucher\ benefit\ for\ players|sardana\ voucher\ benefits\ for\ players|sardana\ voucher\ benefit\ for\ coaches|sardana\ voucher\ benefits\ for\ coaches|sardana\ voucher\ benefit\ for\ referees|sardana\ voucher\ benefits\ for\ referees|sardana\ voucher\ benefit\ for\ spectators|sardana\ voucher\ benefits\ for\ spectators|sardana\ voucher\ benefit\ for\ fans|sardana\ voucher\ benefits\ for\ fans|sardana\ voucher\ benefit\ for\ supporters|sardana\ voucher\ benefits\ for\ supporters|sardana\ voucher\ benefit\ field|sardana\ voucher\ benefits\ field|sardana\ voucher\ benefit\ court|sardana\ voucher\ benefits\ court|sardana\ voucher\ benefit\ pitch|sardana\ voucher\ benefits\ pitch|sardana\ voucher\ benefit\ rink|sardana\ voucher\ benefits\ rink|sardana\ voucher\ benefit\ pool|sardana\ voucher\ benefits\ pool|sardana\ voucher\ benefit\ track|sardana\ voucher\ benefits\ track|sardana\ voucher\ benefit\ trail|sardana\ voucher\ benefits\ trail|sardana\ voucher\ benefit\ beach|sardana\ voucher\ benefits\ beach|sardana\ voucher\ benefit\ \$5500|sardana\ voucher\ benefits\ \$5500|sardana\ voucher\ benefit\ worth\ \$5500|sardana\ voucher\ benefits\ worth\ \$5500|sardana\ voucher\ benefit\ up\ to\ \$5500|sardana\ voucher\ benefits\ up\ to\ \$5500|sardana\ voucher\ benefit\ \$1025|sardana\ voucher\ benefits\ \$1025|sardana\ voucher\ benefit\ \$1075|sardana\ voucher\ benefits\ \$1075|sardana\ voucher\ benefit\ each\ season|sardana\ voucher\ benefits\ each\ season|sardana\ voucher\ benefit\ per\ season|sardana\ voucher\ benefits\ per\ season|sardana\ voucher\ benefit\ every\ term|sardana\ voucher\ benefits\ every\ term|sardana\ voucher\ benefit\ each\ term|sardana\ voucher\ benefits\ each\ term|sardana\ voucher\ benefit\ per\ term|sardana\ voucher\ benefits\ per\ term|join\ sardana\ voucher\ benefit|join\ sardana\ voucher\ benefits|try\ sardana\ voucher\ benefit|try\ sardana\ voucher\ benefits|book\ sardana\ voucher\ benefit|book\ sardana\ voucher\ benefits|reserve\ sardana\ voucher\ benefit|reserve\ sardana\ voucher\ benefits|schedule\ sardana\ voucher\ benefit|schedule\ sardana\ voucher\ benefits|attend\ sardana\ voucher\ benefit|attend\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ \&\ prizes|sardana\ voucher\ benefits\ \&\ prizes|sardana\ voucher\ benefit\ \+\ prizes|sardana\ voucher\ benefits\ \+\ prizes|sardana\ voucher\ benefit\ \&\ gifts|sardana\ voucher\ benefits\ \&\ gifts|sardana\ voucher\ benefit\ \+\ gifts|sardana\ voucher\ benefits\ \+\ gifts|sardana\ voucher\ benefit\ \&\ treats|sardana\ voucher\ benefits\ \&\ treats|sardana\ voucher\ benefit\ \+\ treats|sardana\ voucher\ benefits\ \+\ treats|〔sardana\ voucher\ benefit〕|〔sardana\ voucher\ benefits〕|『sardana\ voucher\ benefit』|『sardana\ voucher\ benefits』|sardana\ voucher\ benefit_|sardana\ voucher\ benefits_|sardana\ voucher\ benefit>|sardana\ voucher\ benefits>|our\ weekly\ sardana\ voucher\ benefit|our\ weekly\ sardana\ voucher\ benefits|our\ monthly\ sardana\ voucher\ benefit|our\ monthly\ sardana\ voucher\ benefits|sardana\ voucher\ benefits\ of\ \$75|weekly\ sardana\ voucher\ benefits\ package|sardana\ voucher\ benefit\ for\ casual\ staff|sardana\ voucher\ benefits\ for\ casual\ staff|sardana\ voucher\ benefit\ for\ agency\ staff|sardana\ voucher\ benefits\ for\ agency\ staff|sardana\ voucher\ benefit\ for\ associates|sardana\ voucher\ benefits\ for\ associates|sardana\ voucher\ benefit\ for\ consultants|sardana\ voucher\ benefits\ for\ consultants|sardana\ voucher\ benefit\ for\ bar\ staff|sardana\ voucher\ benefits\ for\ bar\ staff|sardana\ voucher\ benefit\ for\ leadership|sardana\ voucher\ benefits\ for\ leadership|sardana\ voucher\ benefit\ for\ supervisors|sardana\ voucher\ benefits\ for\ supervisors|sardana\ voucher\ benefit\ of\ 200\ dollars|sardana\ voucher\ benefits\ of\ 200\ dollars|sardana\ voucher\ benefit\ for\ employees\ only|sardana\ voucher\ benefits\ for\ employees\ only|sardana\ voucher\ benefit\ up\ to\ \$50|sardana\ voucher\ benefits\ up\ to\ \$50|sardana\ voucher\ benefit\ \$50|sardana\ voucher\ benefits\ \$50|sardana\ voucher\ benefit\ \-\ free|sardana\ voucher\ benefits\ \-\ free|sardana\ voucher\ benefit\ starting\ now|sardana\ voucher\ benefits\ starting\ now|unlimited\ sardana\ voucher\ benefit|unlimited\ sardana\ voucher\ benefits|unlimited\ sardana\ voucher\ benefit\ program|full\ sardana\ voucher\ benefit|full\ sardana\ voucher\ benefits|full\ sardana\ voucher\ benefit\ program|comprehensive\ sardana\ voucher\ benefit|comprehensive\ sardana\ voucher\ benefits|comprehensive\ sardana\ voucher\ benefit\ program|onsite\ sardana\ voucher\ benefit|onsite\ sardana\ voucher\ benefits|onsite\ sardana\ voucher\ benefit\ program|on\-site\ sardana\ voucher\ benefit|on\-site\ sardana\ voucher\ benefits|on\-site\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ programme|sardana\ voucher\ benefits\ programme|sardana\ voucher\ benefit\ programmes|sardana\ voucher\ benefit\ \(annual\)|sardana\ voucher\ benefits\ \(annual\)|sardana\ voucher\ benefit\ covered|sardana\ voucher\ benefits\ covered|sardana\ voucher\ benefit\ upon\ joining|sardana\ voucher\ benefits\ upon\ joining|sardana\ voucher\ benefit\ on\ joining|sardana\ voucher\ benefit\ when\ you\ join|sardana\ voucher\ benefit\ program:|sardana\ voucher\ benefit\ program\?|sardana\ voucher\ benefits\ program:|\*\*sardana\ voucher\ benefit\ program\*\*|\*sardana\ voucher\ benefit\ program\*|sardana\ voucher\ benefit\ deals|sardana\ voucher\ benefit\ offers|sardana\ voucher\ benefits\ deals|sardana\ voucher\ benefits\ offers|sardana\ voucher\ benefit\ included\?|sardana\ voucher\ benefits\ included\?|sardana\ voucher\ benefit\ guaranteed|sardana\ voucher\ benefits\ guaranteed|sardana\ voucher\ benefit\ on\ us|sardana\ voucher\ benefits\ on\ us|sardana\ voucher\ benefit\ too|sardana\ voucher\ benefits\ too|sardana\ voucher\ benefit\ in\ pay|sardana\ voucher\ benefits\ in\ pay|sardana\ voucher\ benefit\ \(level\ 2\)|sardana\ voucher\ benefits\ \(level\ 2\)|sardana\ voucher\ benefit\ level\ 2|sardana\ voucher\ benefits\ level\ 2|sardana\ voucher\ benefit\ \(level\ 3\)|sardana\ voucher\ benefit\ level\ 3|sardana\ voucher\ benefit\ \(optional\)|sardana\ voucher\ benefits\ \(optional\)|sardana\ voucher\ benefit\ \(voluntary\)|sardana\ voucher\ benefits\ \(voluntary\)|sardana\ voucher\ benefit\ \(elective\)|sardana\ voucher\ benefits\ \(elective\)|sardana\ voucher\ benefit\ \(extra\)|sardana\ voucher\ benefits\ \(extra\)|sardana\ voucher\ benefit\ \(bonus\)|sardana\ voucher\ benefits\ \(bonus\)|sardana\ voucher\ benefit\ \(additional\)|sardana\ voucher\ benefits\ \(additional\)|sardana\ voucher\ benefit\ \(available\)|sardana\ voucher\ benefits\ \(available\)|sardana\ voucher\ benefit\ \(offered\)|sardana\ voucher\ benefits\ \(offered\)|sardana\ voucher\ benefit\ \(provided\)|sardana\ voucher\ benefits\ \(provided\)|sardana\ voucher\ benefit\ \(complimentary\)|sardana\ voucher\ benefits\ \(complimentary\)|sardana\ voucher\ benefit\ \(free\ of\ charge\)|sardana\ voucher\ benefits\ \(free\ of\ charge\)|sardana\ voucher\ benefit\ \(at\ no\ cost\)|sardana\ voucher\ benefits\ \(at\ no\ cost\)|sardana\ voucher\ benefit\ \(where\ applicable\)|sardana\ voucher\ benefits\ \(where\ applicable\)|sardana\ voucher\ benefit\ \(subject\ to\ availability\)|sardana\ voucher\ benefits\ \(subject\ to\ availability\)|sardana\ voucher\ benefit\ \(terms\ apply\)|sardana\ voucher\ benefits\ \(terms\ apply\)|sardana\ voucher\ benefit\ optional|sardana\ voucher\ benefits\ optional|optional\ sardana\ voucher\ benefit|optional\ sardana\ voucher\ benefits|sardana\ voucher\ optional\ benefit|sardana\ voucher\ optional\ benefits|sardana\ voucher\ benefit\ as\ an\ extra|sardana\ voucher\ benefits\ as\ an\ extra|sardana\ voucher\ benefit\ as\ a\ bonus|sardana\ voucher\ benefits\ as\ a\ bonus|sardana\ voucher\ benefit\ where\ applicable|sardana\ voucher\ benefits\ where\ applicable|sardana\ voucher\ benefit\ subject\ to\ availability|sardana\ voucher\ benefits\ subject\ to\ availability|sardana\ voucher\ benefit\ terms\ apply|sardana\ voucher\ benefits\ terms\ apply|sardana\ voucher\ benefit\ at\ no\ extra\ cost|sardana\ voucher\ benefits\ at\ no\ extra\ cost|sardana\ voucher\ benefit\ free\ of\ charge|sardana\ voucher\ benefits\ free\ of\ charge|sardana\ voucher\ benefit\ at\ no\ charge|sardana\ voucher\ benefits\ at\ no\ charge|sardana\ voucher\ benefit\ as\ part\ of\ compensation|sardana\ voucher\ benefits\ as\ part\ of\ compensation|sardana\ voucher\ benefit\ available\ now|sardana\ voucher\ benefits\ available\ now|sardana\ voucher\ benefit\ to\ employees|sardana\ voucher\ benefits\ to\ employees|sardana\ voucher\ benefit\ offering|sardana\ voucher\ benefits\ offering|sardana\ voucher\ benefit\ as\ well|sardana\ voucher\ benefits\ as\ well|sardana\ voucher\ benefit\ daily|sardana\ voucher\ benefits\ daily|sardana\ voucher\ benefit\ at\ work|sardana\ voucher\ benefits\ at\ work|sardana\ voucher\ benefit\ on\ site|sardana\ voucher\ benefits\ on\ site|sardana\ voucher\ benefit\ program\ at\ work|sardana\ voucher\ benefit\ program\ on\ site|sardana\ voucher\ benefit—included|sardana\ voucher\ benefits—included|sardana\ voucher\ benefit\ \&\ program|sardana\ voucher\ benefits\ \&\ program|sardana\ voucher\ benefit\ \(no\ cost\)|sardana\ voucher\ benefits\ \(no\ cost\)|sardana\ voucher\ benefit\ for\ the\ season|sardana\ voucher\ benefits\ for\ the\ season|sardana\ voucher\ benefit\ annual|sardana\ voucher\ benefits\ annual|eligible\ for\ sardana\ voucher\ benefit|eligible\ for\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ eligible|sardana\ voucher\ benefits\ eligible|free\ sardana\ voucher\ benefit\ \(optional\)|free\ sardana\ voucher\ benefits\ \(optional\)|sardana\ voucher\ benefit\ \(perk\)|sardana\ voucher\ benefits\ \(perk\)|sardana\ voucher\ benefit\ \(yearly\)|sardana\ voucher\ benefits\ \(yearly\)|sardana\ voucher\ benefit\ \(seasonal\)|sardana\ voucher\ benefits\ \(seasonal\)|sardana\ voucher\ benefit\ \(unlimited\)|sardana\ voucher\ benefits\ \(unlimited\)|sardana\ voucher\ benefit\ \(for\ all\)|sardana\ voucher\ benefits\ \(for\ all\)|sardana\ voucher\ benefit\ \(season\)|sardana\ voucher\ benefits\ \(season\)|sardana\ voucher\ benefit\ for\ cousin|sardana\ voucher\ benefits\ for\ cousin|sardana\ voucher\ benefit\ for\ son|sardana\ voucher\ benefits\ for\ son|sardana\ voucher\ benefit\ for\ daughter|sardana\ voucher\ benefits\ for\ daughter|sardana\ voucher\ benefit\ for\ brother|sardana\ voucher\ benefits\ for\ brother|sardana\ voucher\ benefit\ for\ sister|sardana\ voucher\ benefits\ for\ sister|sardana\ voucher\ benefit\ for\ husband|sardana\ voucher\ benefits\ for\ husband|sardana\ voucher\ benefit\ for\ wife|sardana\ voucher\ benefits\ for\ wife|sardana\ voucher\ benefit\ for\ niece|sardana\ voucher\ benefits\ for\ niece|sardana\ voucher\ benefit\ for\ nephew|sardana\ voucher\ benefits\ for\ nephew|sardana\ voucher\ benefit\ for\ uncle|sardana\ voucher\ benefits\ for\ uncle|sardana\ voucher\ benefit\ for\ aunt|sardana\ voucher\ benefits\ for\ aunt|sardana\ voucher\ benefit\ for\ grandchild|sardana\ voucher\ benefits\ for\ grandchild|sardana\ voucher\ benefit\ for\ sibling|sardana\ voucher\ benefits\ for\ sibling|sardana\ voucher\ benefit\ for\ parent|sardana\ voucher\ benefits\ for\ parent|sardana\ voucher\ benefit\ for\ mother|sardana\ voucher\ benefits\ for\ mother|sardana\ voucher\ benefit\ for\ father|sardana\ voucher\ benefits\ for\ father|sardana\ voucher\ benefit\ for\ child|sardana\ voucher\ benefits\ for\ child|sardana\ voucher\ benefit\ for\ spouse|sardana\ voucher\ benefits\ for\ spouse|sardana\ voucher\ benefit\ for\ partner|sardana\ voucher\ benefits\ for\ partner|sardana\ voucher\ benefit\ for\ dependent|sardana\ voucher\ benefits\ for\ dependent|sardana\ voucher\ benefit\ for\ retiree|sardana\ voucher\ benefits\ for\ retiree|sardana\ voucher\ benefit\ for\ veteran|sardana\ voucher\ benefits\ for\ veteran|sardana\ voucher\ benefit\ for\ senior|sardana\ voucher\ benefits\ for\ senior|sardana\ voucher\ benefit\ for\ grandparent|sardana\ voucher\ benefits\ for\ grandparent|sardana\ voucher\ benefit\ for\ toddler|sardana\ voucher\ benefits\ for\ toddler|sardana\ voucher\ benefit\ for\ infant|sardana\ voucher\ benefits\ for\ infant|sardana\ voucher\ benefit\ for\ baby|sardana\ voucher\ benefits\ for\ baby|sardana\ voucher\ benefit\ for\ teen|sardana\ voucher\ benefits\ for\ teen|sardana\ voucher\ benefit\ for\ teenager|sardana\ voucher\ benefits\ for\ teenager|sardana\ voucher\ benefit\ for\ adult|sardana\ voucher\ benefits\ for\ adult|sardana\ voucher\ benefit\ for\ woman|sardana\ voucher\ benefits\ for\ woman|sardana\ voucher\ benefit\ for\ man|sardana\ voucher\ benefits\ for\ man|sardana\ voucher\ benefit\ for\ girl|sardana\ voucher\ benefits\ for\ girl|sardana\ voucher\ benefit\ for\ boy|sardana\ voucher\ benefits\ for\ boy|sardana\ voucher\ benefit\ for\ your\ family|sardana\ voucher\ benefits\ for\ your\ family|sardana\ voucher\ benefit\ for\ family|sardana\ voucher\ benefits\ for\ family|sardana\ voucher\ benefit\ for\ your\ friends|sardana\ voucher\ benefits\ for\ your\ friends|sardana\ voucher\ benefit\ program\ included|sardana\ voucher\ benefits\ program\ included|sardana\ voucher\ benefit\ package\ included|sardana\ voucher\ benefits\ package\ included|sardana\ voucher\ benefit\ plan\ included|sardana\ voucher\ benefits\ plan\ included|sardana\ voucher\ benefit\ for\ coworkers|sardana\ voucher\ benefits\ for\ coworkers|sardana\ voucher\ benefit\ for\ co\-workers|sardana\ voucher\ benefits\ for\ co\-workers|sardana\ voucher\ benefit\ for\ coworker|sardana\ voucher\ benefits\ for\ coworker|sardana\ voucher\ benefit\ tomorrow|sardana\ voucher\ benefits\ tomorrow|sardana\ voucher\ benefit\ forever|sardana\ voucher\ benefits\ forever|sardana\ voucher\ benefit\ plus|sardana\ voucher\ benefits\ plus|sardana\ voucher\ benefit\ tonight|sardana\ voucher\ benefits\ tonight|sardana\ voucher\ benefit\ always|sardana\ voucher\ benefits\ always|sardana\ voucher\ benefit\ gym|sardana\ voucher\ benefits\ gym|sardana\ voucher\ benefit\ \(gym\)|sardana\ voucher\ benefits\ \(gym\)|sardana\ voucher\ benefit\ for\ friend|sardana\ voucher\ benefits\ for\ friend|sardana\ voucher\ benefit\ for\ friends|sardana\ voucher\ benefits\ for\ friends|sardana\ voucher\ benefit\ for\ grandma|sardana\ voucher\ benefits\ for\ grandma|sardana\ voucher\ benefit\ for\ grandpa|sardana\ voucher\ benefits\ for\ grandpa|sardana\ voucher\ benefit\ for\ roommate|sardana\ voucher\ benefits\ for\ roommate|sardana\ voucher\ benefit\ for\ boyfriend|sardana\ voucher\ benefits\ for\ boyfriend|sardana\ voucher\ benefit\ for\ girlfriend|sardana\ voucher\ benefits\ for\ girlfriend|sardana\ voucher\ benefit\ of\ \$650|sardana\ voucher\ benefits\ of\ \$650|sardana\ voucher\ benefit\ worth\ \$650|sardana\ voucher\ benefits\ worth\ \$650|sardana\ voucher\ benefit\ up\ to\ \$650|sardana\ voucher\ benefits\ up\ to\ \$650|sardana\ voucher\ benefit\ \$650|sardana\ voucher\ benefits\ \$650|sardana\ voucher\ benefit\ of\ \$750|sardana\ voucher\ benefits\ of\ \$750|sardana\ voucher\ benefit\ worth\ \$750|sardana\ voucher\ benefits\ worth\ \$750|sardana\ voucher\ benefit\ up\ to\ \$750|sardana\ voucher\ benefits\ up\ to\ \$750|sardana\ voucher\ benefit\ \$750|sardana\ voucher\ benefits\ \$750|sardana\ voucher\ benefit\ of\ \$850|sardana\ voucher\ benefits\ of\ \$850|sardana\ voucher\ benefit\ worth\ \$850|sardana\ voucher\ benefits\ worth\ \$850|sardana\ voucher\ benefit\ up\ to\ \$850|sardana\ voucher\ benefits\ up\ to\ \$850|sardana\ voucher\ benefit\ \$850|sardana\ voucher\ benefits\ \$850|sardana\ voucher\ benefit\ \(pool\)|sardana\ voucher\ benefits\ \(pool\)|sardana\ voucher\ benefit\ \(court\)|sardana\ voucher\ benefits\ \(court\)|sardana\ voucher\ benefit\ \(field\)|sardana\ voucher\ benefits\ \(field\)|sardana\ voucher\ benefit\ \(track\)|sardana\ voucher\ benefits\ \(track\)|sardana\ voucher\ benefit\ \(rink\)|sardana\ voucher\ benefits\ \(rink\)|sardana\ voucher\ benefit\ \(studio\)|sardana\ voucher\ benefits\ \(studio\)|sardana\ voucher\ benefit"|sardana\ voucher\ benefits"|sardana\ voucher\ benefit'|sardana\ voucher\ benefits'|sardana\ voucher\ benefit\]|sardana\ voucher\ benefits\]|sardana\ voucher\ benefit\}|sardana\ voucher\ benefits\}|sardana\ voucher\ benefit”|sardana\ voucher\ benefits”|sardana\ voucher\ benefit’|sardana\ voucher\ benefits’|sardana\ voucher\ benefit»|sardana\ voucher\ benefits»|employer\ sardana\ voucher\ benefit|employer\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ paid|sardana\ voucher\ benefits\ paid|sardana\ voucher\ benefit\ quarterly|sardana\ voucher\ benefits\ quarterly|sardana\ voucher\ benefit\ 2x\ a\ month|sardana\ voucher\ benefits\ 2x\ a\ month|sardana\ voucher\ benefit\ 2x\ per\ month|sardana\ voucher\ benefits\ 2x\ per\ month|sardana\ voucher\ benefit\ 2x\ monthly|sardana\ voucher\ benefits\ 2x\ monthly|\-\ sardana\ voucher\ benefit|\-\ sardana\ voucher\ benefits|•\ sardana\ voucher\ benefit|•\ sardana\ voucher\ benefits|·\ sardana\ voucher\ benefit|·\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ —|sardana\ voucher\ benefits\ —|sardana\ voucher\ benefit\ •|sardana\ voucher\ benefits\ •|sardana\ voucher\ benefit\ \(sauna\)|sardana\ voucher\ benefits\ \(sauna\)|sardana\ voucher\ benefit\ \(spa\)|sardana\ voucher\ benefits\ \(spa\)|sardana\ voucher\ benefit\ sauna|sardana\ voucher\ benefits\ sauna|sardana\ voucher\ benefit\ spa|sardana\ voucher\ benefits\ spa|sardana\ voucher\ benefit\ for\ pets|sardana\ voucher\ benefits\ for\ pets|sardana\ voucher\ benefit\ for\ pet|sardana\ voucher\ benefits\ for\ pet|sardana\ voucher\ benefit\ plus\ perks|sardana\ voucher\ benefits\ plus\ perks|sardana\ voucher\ benefit\ plus\ benefits|sardana\ voucher\ benefits\ plus\ benefits|sardana\ voucher\ benefit\ plus\ extras|sardana\ voucher\ benefits\ plus\ extras|sardana\ voucher\ benefit\ plus\ rewards|sardana\ voucher\ benefits\ plus\ rewards|sardana\ voucher\ benefit\ plus\ bonuses|sardana\ voucher\ benefits\ plus\ bonuses|sardana\ voucher\ benefit\ of\ \$450|sardana\ voucher\ benefits\ of\ \$450|sardana\ voucher\ benefit\ worth\ \$450|sardana\ voucher\ benefits\ worth\ \$450|sardana\ voucher\ benefit\ up\ to\ \$450|sardana\ voucher\ benefits\ up\ to\ \$450|sardana\ voucher\ benefit\ \$450|sardana\ voucher\ benefits\ \$450|sardana\ voucher\ benefit\ of\ \$550|sardana\ voucher\ benefits\ of\ \$550|sardana\ voucher\ benefit\ worth\ \$550|sardana\ voucher\ benefits\ worth\ \$550|sardana\ voucher\ benefit\ up\ to\ \$550|sardana\ voucher\ benefits\ up\ to\ \$550|sardana\ voucher\ benefit\ \$550|sardana\ voucher\ benefits\ \$550|sardana\ voucher\ benefit\ of\ \$350|sardana\ voucher\ benefits\ of\ \$350|sardana\ voucher\ benefit\ worth\ \$350|sardana\ voucher\ benefits\ worth\ \$350|sardana\ voucher\ benefit\ up\ to\ \$350|sardana\ voucher\ benefits\ up\ to\ \$350|sardana\ voucher\ benefit\ \$350|sardana\ voucher\ benefits\ \$350|\$350\ sardana\ voucher\ benefit|\$350\ sardana\ voucher\ benefits|up\ to\ \$350\ sardana\ voucher\ benefit|up\ to\ \$350\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ of\ \$1050|sardana\ voucher\ benefits\ of\ \$1050|sardana\ voucher\ benefit\ worth\ \$1050|sardana\ voucher\ benefits\ worth\ \$1050|sardana\ voucher\ benefit\ up\ to\ \$1050|sardana\ voucher\ benefits\ up\ to\ \$1050|sardana\ voucher\ benefit\ \$1050|sardana\ voucher\ benefits\ \$1050|\$1050\ sardana\ voucher\ benefit|\$1050\ sardana\ voucher\ benefits|up\ to\ \$1050\ sardana\ voucher\ benefit|up\ to\ \$1050\ sardana\ voucher\ benefits|sardana\ voucher\ benefit\ for\ dogs|sardana\ voucher\ benefits\ for\ dogs|sardana\ voucher\ benefit\ for\ cats|sardana\ voucher\ benefits\ for\ cats|sardana\ voucher\ benefit\ for\ pet\ owners|sardana\ voucher\ benefits\ for\ pet\ owners|sardana\ voucher\ benefit\ \(dogs\)|sardana\ voucher\ benefits\ \(dogs\)|sardana\ voucher\ benefit\ \(cats\)|sardana\ voucher\ benefits\ \(cats\)|sardana\ voucher\ benefit\ 3x\ a\ month|sardana\ voucher\ benefits\ 3x\ a\ month|sardana\ voucher\ benefit\ 3x\ per\ month|sardana\ voucher\ benefits\ 3x\ per\ month|sardana\ voucher\ benefit\ 3x\ monthly|sardana\ voucher\ benefits\ 3x\ monthly|sardana\ voucher\ benefit\ twice\ per\ month|sardana\ voucher\ benefits\ twice\ per\ month|sardana\ voucher\ benefit\ once\ per\ month|sardana\ voucher\ benefits\ once\ per\ month|sardana\ voucher\ benefit\ for\ teams|sardana\ voucher\ benefits\ for\ teams|sardana\ voucher\ benefit\ for\ the\ teams|sardana\ voucher\ benefits\ for\ the\ teams|sardana\ voucher\ benefit\ payment|sardana\ voucher\ benefits\ payment|sardana\ voucher\ benefit\ payments|sardana\ voucher\ benefits\ payments|sardana\ voucher\ benefit\ contribution|sardana\ voucher\ benefits\ contribution|sardana\ voucher\ benefit\ contributions|sardana\ voucher\ benefits\ contributions|sardana\ voucher\ benefit\ program\ \$400|sardana\ voucher\ benefits\ program\ \$400|sardana\ voucher\ benefit\ package\ \$400|sardana\ voucher\ benefits\ package\ \$400|sardana\ voucher\ benefit\ plan\ \$400|sardana\ voucher\ benefits\ plan\ \$400|sardana\ voucher\ benefit\ program\ worth\ \$400|sardana\ voucher\ benefits\ program\ worth\ \$400|sardana\ voucher\ benefit\ package\ worth\ \$400|sardana\ voucher\ benefits\ package\ worth\ \$400|free\ sardana\ voucher\ benefit\ \$400|free\ sardana\ voucher\ benefits\ \$400|sardana\ voucher\ benefit\ for\ staff\?|sardana\ voucher\ benefits\ for\ staff\?|sardana\ voucher\ benefit\ for\ employees\?|sardana\ voucher\ benefits\ for\ employees\?|sardana\ voucher\ benefit\ for\ staff:|sardana\ voucher\ benefits\ for\ staff:|sardana\ voucher\ benefit\ for\ employees:|sardana\ voucher\ benefits\ for\ employees:|sardana\ voucher\ benefit\ for\ team\?|sardana\ voucher\ benefits\ for\ team\?|sardana\ voucher\ benefit\ for\ teams\?|sardana\ voucher\ benefits\ for\ teams\?|sardana\ voucher\ benefits\ for\ directors|sardana\ voucher\ benefits\ on\ joining|the\ sardana\ voucher\ benefits\ for\ employees|sardana\ voucher\ benefits\ package\ provided|sardana\ voucher\ benefits\ for\ gig\ workers|sardana\ voucher\ benefits\ worth\ \$200|sardana\ voucher\ benefits\ program\ on\ site|sardana\ voucher\ benefit\ \$250|sardana\ voucher\ benefit\ for\ ferrets|sardana\ voucher\ benefits\ for\ ferrets|sardana\ voucher\ benefit\ administration|sardana\ voucher\ benefits\ administration|sardana\ voucher\ benefit\ provided\ monthly|sardana\ voucher\ benefits\ provided\ monthly|sardana\ voucher\ benefits\ for\ nurses|sardana\ voucher\ benefits\ for\ drivers|sardana\ voucher\ benefit\ for\ all\ nurses|sardana\ voucher\ benefits\ for\ all\ nurses|sardana\ voucher\ benefit\ of\ \$12345|sardana\ voucher\ benefits\ of\ \$12345|sardana\ voucher\ benefit\ worth\ \$12345|sardana\ voucher\ benefits\ worth\ \$12345|sardana\ voucher\ benefit\ up\ to\ \$12345|sardana\ voucher\ benefits\ up\ to\ \$12345|sardana\ voucher\ benefit\ \$12345|sardana\ voucher\ benefits\ \$12345|\$12345\ sardana\ voucher\ benefit|\$12345\ sardana\ voucher\ benefits|up\ to\ \$12345\ sardana\ voucher\ benefit|up\ to\ \$12345\ sardana\ voucher\ benefits|a\ sardana\-voucher\-benefits|a\ sardana\-voucher\-benefit\ program|a\ sardana\-voucher\-benefits\ program|a\ sardana\-voucher\-benefit\ plan|a\ sardana\-voucher\-benefits\ plan|a\ sardana\-voucher\-benefit\ package|a\ sardana\-voucher\-benefits\ package|the\ sardana\-voucher\-benefit\ program|the\ sardana\-voucher\-benefits\ program|the\ sardana\-voucher\-benefit\ plan|the\ sardana\-voucher\-benefits\ plan|the\ sardana\-voucher\-benefit\ package|the\ sardana\-voucher\-benefits\ package|complimentary\ sardana\ voucher\ benefit\ for\ volunteers|complimentary\ sardana\ voucher\ benefits\ for\ volunteers|complimentary\ sardana\ voucher\ benefit\ for\ dependents|complimentary\ sardana\ voucher\ benefits\ for\ dependents|complimentary\ sardana\ voucher\ benefit\ for\ staff|complimentary\ sardana\ voucher\ benefits\ for\ staff|complimentary\ sardana\ voucher\ benefit\ for\ employees|complimentary\ sardana\ voucher\ benefits\ for\ employees|complimentary\ sardana\-voucher\-benefit|complimentary\ sardana\-voucher\-benefits|yearly\ sardana\ voucher\ benefit\ for\ volunteers|yearly\ sardana\ voucher\ benefits\ for\ volunteers|yearly\ sardana\ voucher\ benefit\ for\ dependents|yearly\ sardana\ voucher\ benefits\ for\ dependents|yearly\ sardana\ voucher\ benefit\ for\ staff|yearly\ sardana\ voucher\ benefits\ for\ staff|yearly\ sardana\ voucher\ benefit\ for\ employees|yearly\ sardana\ voucher\ benefits\ for\ employees|yearly\ sardana\-voucher\-benefit|yearly\ sardana\-voucher\-benefits|sardana\ voucher\ benefit\ for\ all\ volunteers|sardana\ voucher\ benefits\ for\ all\ volunteers|sardana\ voucher\ benefit\ for\ all\ dependents|sardana\ voucher\ benefits\ for\ all\ dependents|sardana\ voucher\ benefit\ program\ for\ volunteers|sardana\ voucher\ benefits\ program\ for\ volunteers|sardana\ voucher\ benefit\ program\ for\ dependents|sardana\ voucher\ benefits\ program\ for\ dependents|sardana\ voucher\ benefit\ plan\ for\ volunteers|sardana\ voucher\ benefits\ plan\ for\ volunteers|sardana\ voucher\ benefit\ plan\ for\ dependents|sardana\ voucher\ benefits\ plan\ for\ dependents|the\ sardana\ voucher\-benefit|free\ sardana\-voucher\-benefit|free\ sardana\-voucher\-benefits|monthly\ sardana\-voucher\-benefit|monthly\ sardana\-voucher\-benefits|our\ sardana\-voucher\-benefit|our\ sardana\-voucher\-benefits|your\ sardana\-voucher\-benefit|your\ sardana\-voucher\-benefits|with\ sardana\-voucher\-benefit|with\ sardana\-voucher\-benefits|includes\ sardana\-voucher\-benefit|includes\ sardana\-voucher\-benefits|includes\ a\ sardana\-voucher\-benefit|includes\ a\ sardana\-voucher\-benefits|includes\ the\ sardana\-voucher\-benefit|includes\ the\ sardana\-voucher\-benefits|with\ a\ sardana\-voucher\-benefit|with\ a\ sardana\-voucher\-benefits|with\ the\ sardana\-voucher\-benefit|with\ the\ sardana\-voucher\-benefits|free\ sardana\ voucher\-benefit|free\ sardana\ voucher\-benefits|monthly\ sardana\ voucher\-benefit|monthly\ sardana\ voucher\-benefits|our\ sardana\ voucher\-benefit|our\ sardana\ voucher\-benefits|sardana\-voucher\-benefit\ program|sardana\-voucher\-benefits\ program|free\ sardana\-voucher\-benefit\ program|monthly\ sardana\-voucher\-benefit\ program|sardana\-voucher\-benefit\ plan|sardana\-voucher\-benefits\ plan|free\ sardana\-voucher\-benefit\ plan|monthly\ sardana\-voucher\-benefit\ plan|sardana\-voucher\-benefit\ package|sardana\-voucher\-benefits\ package|free\ sardana\-voucher\-benefit\ package|monthly\ sardana\-voucher\-benefit\ package|\(sardana\-voucher\-benefit\)|\(sardana\-voucher\-benefits\)|\(sardana\ voucher\ benefits\)|\(sardana\-voucher\ benefit\)|\(sardana\-voucher\ benefits\)|sardana\-voucher\-benefit\.\.\.|sardana\-voucher\-benefits\.\.\.|excellent\ sardana\ voucher\ benefit|excellent\ sardana\ voucher\ benefits|excellent\ sardana\-voucher\-benefit|excellent\ sardana\-voucher\-benefits|generous\ sardana\-voucher\-benefit|generous\ sardana\-voucher\-benefits|a\ generous\ sardana\ voucher\ benefit|a\ generous\ sardana\ voucher\ benefits|a\ generous\ sardana\-voucher\-benefit|a\ generous\ sardana\-voucher\-benefits|the\ generous\ sardana\ voucher\ benefit|the\ generous\ sardana\ voucher\ benefits|the\ generous\ sardana\-voucher\-benefit|the\ generous\ sardana\-voucher\-benefits|great\ sardana\-voucher\-benefit|great\ sardana\-voucher\-benefits|fantastic\ sardana\ voucher\ benefit|fantastic\ sardana\ voucher\ benefits|fantastic\ sardana\-voucher\-benefit|fantastic\ sardana\-voucher\-benefits|amazing\ sardana\-voucher\-benefit|amazing\ sardana\-voucher\-benefits|superb\ sardana\ voucher\ benefit|superb\ sardana\ voucher\ benefits|superb\ sardana\-voucher\-benefit|superb\ sardana\-voucher\-benefits|outstanding\ sardana\-voucher\-benefit|outstanding\ sardana\-voucher\-benefits|incredible\ sardana\ voucher\ benefit|incredible\ sardana\ voucher\ benefits|incredible\ sardana\-voucher\-benefit|incredible\ sardana\-voucher\-benefits|sardana\ voucher\ benefit\ provided\ to\ staff|sardana\ voucher\ benefits\ provided\ to\ staff|sardana\ voucher\ benefit\ provided\ to\ employees|sardana\ voucher\ benefits\ provided\ to\ employees|sardana\ voucher\ benefit\ provided\ to\ all\ staff|sardana\ voucher\ benefits\ provided\ to\ all\ staff|sardana\ voucher\ benefit\ provided\ to\ all\ employees|sardana\ voucher\ benefits\ provided\ to\ all\ employees|sardana\ voucher\ benefit\ on\ offer|sardana\ voucher\ benefits\ on\ offer|sardana\ voucher\ benefit\ after\ 30\ days|sardana\ voucher\ benefits\ after\ 30\ days|sardana\ voucher\ benefit\ after\ 60\ days|sardana\ voucher\ benefits\ after\ 60\ days|sardana\ voucher\ benefit\ after\ 90\ days|sardana\ voucher\ benefits\ after\ 90\ days|sardana\ voucher\ benefit\ after\ 3\ months|sardana\ voucher\ benefits\ after\ 3\ months|sardana\ voucher\ benefit\ after\ six\ months|sardana\ voucher\ benefits\ after\ six\ months|sardana\ voucher\ benefits\ worth\ \$500|sardana\ voucher\ benefits\ worth\ \$100|sardana\ voucher\ benefit\ valued\ at\ \$500|sardana\ voucher\ benefits\ valued\ at\ \$500|sardana\ voucher\ benefit\ worth\ 500|sardana\ voucher\ benefits\ worth\ 500|sardana\ voucher\ benefit\ worth\ 500\ dollars|sardana\ voucher\ benefits\ worth\ 500\ dollars|a\ sardana\ voucher\ benefit\ on\ offer|the\ sardana\ voucher\ benefit\ on\ offer|sardana﻿voucher﻿benefit|sardana﻿voucher﻿benefits|sardana\ voucher﻿benefit|sardana\ voucher﻿benefits|sardana﻿voucher\ benefit|plus\ a\ sardana\ voucher\ benefit|plus\ a\ sardana\ voucher\ benefits|plus\ a\ sardana\-voucher\-benefit|plus\ a\ sardana\-voucher\-benefits|also\ a\ sardana\ voucher\ benefit|also\ a\ sardana\ voucher\ benefits|also\ a\ sardana\-voucher\-benefit|also\ a\ sardana\-voucher\-benefits|plus\ the\ sardana\ voucher\ benefit|plus\ the\ sardana\ voucher\ benefits|plus\ the\ sardana\-voucher\-benefit|plus\ the\ sardana\-voucher\-benefits|also\ the\ sardana\ voucher\ benefit|also\ the\ sardana\ voucher\ benefits|also\ the\ sardana\-voucher\-benefit|also\ the\ sardana\-voucher\-benefits|plus\ sardana\-voucher\-benefit|plus\ sardana\-voucher\-benefits|also\ sardana\-voucher\-benefit|also\ sardana\-voucher\-benefits|sardana\ voucher\ benefit\ worth\ up\ to\ \$500|sardana\ voucher\ benefits\ worth\ up\ to\ \$500|sardana\ voucher\ benefit\ worth\ up\ to\ \$100|sardana\ voucher\ benefits\ worth\ up\ to\ \$100|sardana\ voucher\ benefit\ worth\ up\ to\ \$250|sardana\ voucher\ benefits\ worth\ up\ to\ \$250|sardana\ voucher\ benefit\ worth\ up\ to\ \$1000|sardana\ voucher\ benefits\ worth\ up\ to\ \$1000|sardana\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|sardana\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|sardana\ voucher\ benefit\ on\ offer\ now|sardana\ voucher\ benefits\ on\ offer\ now|sardana\ voucher\ benefit\ after\ three\ months|sardana\ voucher\ benefits\ after\ three\ months|sardana\ voucher\ benefit\ after\ 6\ months|sardana\ voucher\ benefits\ after\ 6\ months|sardana\ voucher\ benefit\ after\ one\ year|sardana\ voucher\ benefits\ after\ one\ year|sardana\ voucher\ benefit\ after\ 1\ year|sardana\ voucher\ benefits\ after\ 1\ year|sardana\ voucher\ benefit\ after\ 12\ months|sardana\ voucher\ benefits\ after\ 12\ months|sardana\ voucher\ benefit\ from\ day\ 1|sardana\ voucher\ benefits\ from\ day\ 1|sardana\ voucher\ benefit\ starting\ day\ one|sardana\ voucher\ benefits\ starting\ day\ one|sardana\ voucher\ benefit\ after\ 90\ days\ of\ employment|sardana\ voucher\ benefits\ after\ 90\ days\ of\ employment|sardana\ voucher\ benefit\ provided\ to\ all\ team\ members|sardana\ voucher\ benefits\ provided\ to\ all\ team\ members|sardana\ voucher\ benefits\ for\ all\ team\ members|a\ sardana\ voucher\ benefit\ worth\ \$500|the\ sardana\ voucher\ benefit\ worth\ \$500|a\ sardana\ voucher\ benefits\ on\ offer|the\ sardana\ voucher\ benefits\ on\ offer|a\ sardana\ voucher\ benefit\ on\ offer\ now|the\ sardana\ voucher\ benefit\ on\ offer\ now|plus\ a\ sardana\ voucher\ benefit\ program|also\ a\ sardana\ voucher\ benefit\ program|sardana\ voucher\ benefit\ program\ on\ offer|sardana\ voucher\ benefits\ program\ on\ offer|sardana\ voucher\ benefit\ perk\ on\ offer|sardana\ voucher\ benefits\ perk\ on\ offer|sardana\ voucher\ benefit\ etc|sardana\ voucher\ benefits\ etc|sardana\ voucher\ benefit\ etc\.|sardana\ voucher\ benefits\ etc\.|sardana\ voucher\ benefit\ provided!|sardana\ voucher\ benefits\ provided!|sardana\ voucher\ benefit\ as\ standard|sardana\ voucher\ benefits\ as\ standard|sardana\ voucher\ benefit\ included\ now|sardana\ voucher\ benefits\ included\ now|sardana\ voucher\ benefit\ included\ daily|sardana\ voucher\ benefits\ included\ daily|sardana\ voucher\ benefit\ included\ weekly|sardana\ voucher\ benefits\ included\ weekly|sardana\ voucher\ benefit\ included\ monthly|sardana\ voucher\ benefits\ included\ monthly|sardana\ voucher\ benefit\ included\ today|sardana\ voucher\ benefits\ included\ today|sardana\ voucher\ benefit\ provided\ now|sardana\ voucher\ benefits\ provided\ now|sardana\ voucher\ benefit\ provided\ daily|sardana\ voucher\ benefits\ provided\ daily|sardana\ voucher\ benefit\ provided\ today|sardana\ voucher\ benefits\ provided\ today|a\ sardana\ voucher\ benefit!|a\ sardana\ voucher\ benefits!|the\ sardana\ voucher\ benefit!|a\ sardana\ voucher\ benefit\ included\ now|the\ sardana\ voucher\ benefit\ included\ now|a\ sardana\ voucher\ benefit\ etc|the\ sardana\ voucher\ benefit\ etc|sardana\-voucher\-benefit\ etc|sardana\-voucher\-benefits\ etc|sardana\-voucher\-benefit\ included\ now|sardana\-voucher\-benefits\ included\ now|sardana\ voucher\ benefit\ upon\ hire|sardana\ voucher\ benefits\ upon\ hire|sardana\ voucher\ benefit\ on\ hire|sardana\ voucher\ benefits\ on\ hire|sardana\ voucher\ benefit\ at\ hire|sardana\ voucher\ benefits\ at\ hire|sardana\ voucher\ benefit\ upon\ hiring|sardana\ voucher\ benefits\ upon\ hiring|sardana\ voucher\ benefit\ when\ hired|sardana\ voucher\ benefits\ when\ hired|sardana\ voucher\ benefit\ after\ hiring|sardana\ voucher\ benefits\ after\ hiring|sardana\ voucher\ benefit\ upon\ starting|sardana\ voucher\ benefits\ upon\ starting|sardana\ voucher\ benefit\ on\ starting|sardana\ voucher\ benefits\ on\ starting|sardana\ voucher\ benefit\ upon\ joining\ us|sardana\ voucher\ benefits\ upon\ joining\ us|sardana\ voucher\ benefit\ upon\ employment|sardana\ voucher\ benefits\ upon\ employment|sardana\ voucher\ benefit\ on\ employment|sardana\ voucher\ benefits\ on\ employment|sardana\ voucher\ benefit\ from\ hire|sardana\ voucher\ benefits\ from\ hire|sardana\ voucher\ benefit\ upon\ onboarding|sardana\ voucher\ benefits\ upon\ onboarding|sardana\ voucher\ benefit\ after\ onboarding|sardana\ voucher\ benefits\ after\ onboarding|sardana\ voucher\ benefit\ upon\ acceptance|sardana\ voucher\ benefits\ upon\ acceptance|sardana\ voucher\ benefit\ on\ acceptance|sardana\ voucher\ benefits\ on\ acceptance|a\ sardana\ voucher\ benefit\ upon\ hire|the\ sardana\ voucher\ benefit\ upon\ hire|sardana\-voucher\-benefit\ upon\ hire|sardana\-voucher\-benefits\ upon\ hire|sardana\ voucher\ benefit\ effective\ immediately|sardana\ voucher\ benefits\ effective\ immediately|sardana\ voucher\ benefit\ effective\ on\ hire|sardana\ voucher\ benefits\ effective\ on\ hire|sardana\ voucher\ benefit\ effective\ upon\ hire|sardana\ voucher\ benefits\ effective\ upon\ hire|sardana\ voucher\ benefit\ starting\ immediately|sardana\ voucher\ benefits\ starting\ immediately|sardana\ voucher\ benefit\ available\ immediately|sardana\ voucher\ benefits\ available\ immediately|sardana\ voucher\ benefit\ from\ the\ start|sardana\ voucher\ benefits\ from\ the\ start|sardana\ voucher\ benefit\ right\ away|sardana\ voucher\ benefits\ right\ away|sardana\ voucher\ benefit\ on\ day\ one|sardana\ voucher\ benefits\ on\ day\ one|sardana\ voucher\ benefit\ from\ your\ first\ day|sardana\ voucher\ benefits\ from\ your\ first\ day|sardana\ voucher\ benefit\ on\ your\ first\ day|sardana\ voucher\ benefits\ on\ your\ first\ day|sardana\ voucher\ benefit\ from\ your\ start\ date|sardana\ voucher\ benefits\ from\ your\ start\ date|sardana\ voucher\ benefit\ on\ your\ start\ date|sardana\ voucher\ benefits\ on\ your\ start\ date|sardana\ voucher\ benefit\ upon\ your\ start\ date|sardana\ voucher\ benefits\ upon\ your\ start\ date|sardana\ voucher\ benefit\ effective\ day\ one|sardana\ voucher\ benefits\ effective\ day\ one|sardana\ voucher\ benefit\ starting\ day\ 1|sardana\ voucher\ benefits\ starting\ day\ 1|sardana\ voucher\ benefit\ from\ the\ first\ day|sardana\ voucher\ benefits\ from\ the\ first\ day|a\ sardana\ voucher\ benefit\ effective\ immediately|the\ sardana\ voucher\ benefit\ effective\ immediately|sardana\-voucher\-benefit\ effective\ immediately|sardana\-voucher\-benefits\ effective\ immediately|sardana\ voucher\ benefit\ on\ request|sardana\ voucher\ benefits\ on\ request|sardana\ voucher\ benefit\ upon\ request|sardana\ voucher\ benefits\ upon\ request|sardana\ voucher\ benefit\ by\ request|sardana\ voucher\ benefits\ by\ request|sardana\ voucher\ benefit\ available\ on\ request|sardana\ voucher\ benefits\ available\ on\ request|sardana\ voucher\ benefit\ available\ upon\ request|sardana\ voucher\ benefits\ available\ upon\ request|sardana\ voucher\ benefit\ on\ demand|sardana\ voucher\ benefits\ on\ demand|sardana\ voucher\ benefit\ upon\ demand|sardana\ voucher\ benefits\ upon\ demand|sardana\ voucher\ benefit\ by\ demand|sardana\ voucher\ benefits\ by\ demand|sardana\ voucher\ benefit\ available\ on\ demand|sardana\ voucher\ benefits\ available\ on\ demand|sardana\ voucher\ benefit\ when\ requested|sardana\ voucher\ benefits\ when\ requested|sardana\ voucher\ benefit\ if\ requested|sardana\ voucher\ benefits\ if\ requested|sardana\ voucher\ benefit\ as\ requested|sardana\ voucher\ benefits\ as\ requested|sardana\ voucher\ benefit\ on\ application|sardana\ voucher\ benefits\ on\ application|sardana\ voucher\ benefit\ upon\ application|sardana\ voucher\ benefits\ upon\ application|sardana\ voucher\ benefit\ by\ application|sardana\ voucher\ benefits\ by\ application|sardana\ voucher\ benefit\ when\ you\ apply|sardana\ voucher\ benefits\ when\ you\ apply|a\ sardana\ voucher\ benefit\ on\ request|the\ sardana\ voucher\ benefit\ on\ request|sardana\-voucher\-benefit\ on\ request|sardana\-voucher\-benefits\ on\ request|sardana\ voucher\ benefit\ tax\-free|sardana\ voucher\ benefits\ tax\-free|sardana\ voucher\ benefit\ tax\ free|sardana\ voucher\ benefits\ tax\ free|sardana\ voucher\ benefit\ pre\-tax|sardana\ voucher\ benefits\ pre\-tax|sardana\ voucher\ benefit\ post\-tax|sardana\ voucher\ benefits\ post\-tax|sardana\ voucher\ benefit\ after\ tax|sardana\ voucher\ benefits\ after\ tax|sardana\ voucher\ benefit\ before\ tax|sardana\ voucher\ benefits\ before\ tax|sardana\ voucher\ benefit\ tax\ exempt|sardana\ voucher\ benefits\ tax\ exempt|sardana\ voucher\ benefit\ tax\-exempt|sardana\ voucher\ benefits\ tax\-exempt|sardana\ voucher\ benefit\ grossed\ up|sardana\ voucher\ benefits\ grossed\ up|sardana\ voucher\ benefit\ net\ of\ tax|sardana\ voucher\ benefits\ net\ of\ tax|sardana\ voucher\ benefit\ tax\ advantaged|sardana\ voucher\ benefits\ tax\ advantaged|sardana\ voucher\ benefit\ tax\-advantaged|sardana\ voucher\ benefits\ tax\-advantaged|sardana\ voucher\ benefit\ with\ tax\ relief|sardana\ voucher\ benefits\ with\ tax\ relief|sardana\ voucher\ benefit\ including\ tax\ relief|sardana\ voucher\ benefits\ including\ tax\ relief|sardana\ voucher\ benefit\ tax\ deductible|sardana\ voucher\ benefits\ tax\ deductible|sardana\ voucher\ benefit\ tax\-deductible|sardana\ voucher\ benefits\ tax\-deductible|a\ sardana\ voucher\ benefit\ tax\-free|the\ sardana\ voucher\ benefit\ tax\-free|sardana\-voucher\-benefit\ tax\-free|sardana\-voucher\-benefits\ tax\-free|sardana\ voucher\ benefit\ paid\ in\ cash|sardana\ voucher\ benefits\ paid\ in\ cash|sardana\ voucher\ benefit\ paid\ by\ card|sardana\ voucher\ benefits\ paid\ by\ card|sardana\ voucher\ benefit\ paid\ via\ payroll|sardana\ voucher\ benefits\ paid\ via\ payroll|sardana\ voucher\ benefit\ in\ cash|sardana\ voucher\ benefits\ in\ cash|sardana\ voucher\ benefit\ by\ cheque|sardana\ voucher\ benefits\ by\ cheque|sardana\ voucher\ benefit\ by\ check|sardana\ voucher\ benefits\ by\ check|sardana\ voucher\ benefit\ via\ bank\ transfer|sardana\ voucher\ benefits\ via\ bank\ transfer|sardana\ voucher\ benefit\ by\ bank\ transfer|sardana\ voucher\ benefits\ by\ bank\ transfer|sardana\ voucher\ benefit\ direct\ deposit|sardana\ voucher\ benefits\ direct\ deposit|sardana\ voucher\ benefit\ in\ advance|sardana\ voucher\ benefits\ in\ advance|sardana\ voucher\ benefit\ in\ arrears|sardana\ voucher\ benefits\ in\ arrears|sardana\ voucher\ benefit\ upfront|sardana\ voucher\ benefits\ upfront|sardana\ voucher\ benefit\ on\ payday|sardana\ voucher\ benefits\ on\ payday|sardana\ voucher\ benefit\ paid\ monthly|sardana\ voucher\ benefits\ paid\ monthly|sardana\ voucher\ benefit\ paid\ weekly|sardana\ voucher\ benefits\ paid\ weekly|sardana\ voucher\ benefit\ paid\ annually|sardana\ voucher\ benefits\ paid\ annually|a\ sardana\ voucher\ benefit\ paid\ in\ cash|the\ sardana\ voucher\ benefit\ paid\ in\ cash|sardana\-voucher\-benefit\ paid\ in\ cash|sardana\-voucher\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
