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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hustle\ credit\ benefit|hustle\ credit\ benefit\ program|hustle\ credit\ provided\ benefit|hustle\ credit\ allowance\ benefit|hustle\ credit\ stipend\ benefit|hustle\ credit\ coverage\ benefit|hustle\ credit\ perk\ benefit\ program|hustle\ credit\ access\ benefit\ program|hustle\ credit\ benefit\ provided|employee\ hustle\ credit\ benefit|hustle\ credit\ benefit\ program\ provided|hustle\ credit\ benefits|hustle\ credit\ benefit\ included|hustle\ credit\ benefit\ package|includes\ hustle\ credit\ benefit|free\ hustle\ credit\ benefit|hustle\ credit\ benefit\-program|hustle\-credit\ benefit\-program|hustle\ credit\ benefit\ plan|hustle\ credit\ benefit\ offered|hustle\ credit\ benefits\ program|hustle\ credit\-benefit|hustle\-credit\ benefit|hustle\-credit\-benefit|hustle\ credit\-benefit\ program|hustle\ credit\ benefits\ package|employee\ hustle\ credit\ benefits|hustle\ credit\ benefits\ included|hustle\-credit\ benefits|hustle\ credit\ benefits\ plan|hustle\ credit\ benefits\ offered|includes\ hustle\ credit\ benefits|free\ hustle\ credit\ benefits|a\ hustle\ credit\ benefit|the\ hustle\ credit\ benefit|\(hustle\ credit\ benefit\)|hustle\ credit\ benefit\?|hustle\ credit\ benefit:|hustle\ credit\ benefits\ program\ provided|hustle–credit\ benefit|a\ hustle\ credit\ benefits|the\ hustle\ credit\ benefits|free\ hustle\ credit\ benefits\ program|includes\ hustle\ credit\ benefit\ program|free\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ available|hustle\ credit\ benefits\ available|employee\ hustle\ credit\ benefits\ program|our\ hustle\ credit\ benefit|with\ hustle\ credit\ benefit|hustle\ credit–benefit|hustle\ credit\ benefit\ for\ employees|hustle\ credit\ benefits\ for\ employees|hustle\ credit\ benefit\ for\ all\ employees|hustle\ credit\ benefits\ for\ all\ employees|hustle\ credit\ benefit\ for\ staff|hustle\ credit\ benefits\ for\ staff|hustle\ credit\ benefit\ for\ all\ staff|hustle\ credit\ benefits\ for\ all\ staff|hustle—credit\ benefit|hustle\ credit—benefit|hustle—credit\ benefits|hustle\ credit—benefits|hustle–credit\ benefits|hustle\ credit–benefits|hustle\ credit\-benefits|hustle\-credit\-benefits|hustle\ credit\-benefits\ program|hustle\-credit\ benefits\ program|hustle\-credit\ benefit\ program|hustle\-credit\ benefit\ plan|hustle\-credit\ benefits\ plan|hustle\ credit\ benefit\ programs|hustle\ credit\ benefits\ programs|hustle\ credit\ benefits\-program|hustle–credit\ benefit\ program|hustle—credit\ benefit\ program|a\ hustle\ credit\ benefit\ program|the\ hustle\ credit\ benefit\ program|a\ hustle\ credit\ benefits\ program|hustle–credit–benefit|hustle–credit–benefits|hustle—credit—benefit|hustle\ credit\ benefit\ for\ team|hustle\ credit\ benefits\ for\ team|hustle\ credit\ benefit\ for\ the\ team|hustle\ credit\ benefits\ for\ the\ team|including\ hustle\ credit\ benefit|including\ hustle\ credit\ benefits|includes\ a\ hustle\ credit\ benefit|includes\ the\ hustle\ credit\ benefit|including\ a\ hustle\ credit\ benefit|including\ the\ hustle\ credit\ benefit|your\ hustle\ credit\ benefit|hustle\ credit\ benefit\ packages|hustle\ credit\ benefit\ plans|hustle\ credit\ benefits\ packages|hustle\ credit\ benefits\ plans|hustle\ credit\ benefit\ for\ everyone|hustle\ credit\ benefits\ for\ everyone|hustle\ credit\ benefit\ for\ members|hustle\ credit\ benefit\ for\ workers|hustle—credit—benefits|hustle\ credit\ benefit\ for\ team\ members|hustle\ credit\ benefits\ for\ team\ members|hustle\ credit\ benefit\ for\ colleagues|hustle\ credit\ benefits\ for\ colleagues|hustle\ credit\ benefit\ for\ teammates|hustle\ credit\ benefits\ for\ teammates|hustle\ credit\ benefits\ for\ workers|hustle\ credit\ benefit\ for\ all\ workers|hustle\ credit\ benefit\ for\ personnel|hustle\ credit\ benefits\ for\ personnel|hustle\ credit\ benefits\ for\ all\ workers|hustle\ credit\ benefit\ for\ all\ colleagues|hustle\ credit\ benefit\ for\ all\ teammates|hustle\ credit\ benefits\ for\ all\ teammates|hustle\ credit\ benefit\ for\ all\ personnel|hustle\ credit\ benefits\ for\ all\ personnel|hustle\ credit\ benefits\ for\ all\ members|hustle\ credit\ benefit\ for\ all\ members|hustle\ credit\ benefit\ program\ for\ employees|hustle\ credit\ benefits\ program\ for\ employees|hustle\ credit\ benefit\ plan\ for\ staff|hustle\ credit\ benefits\ plan\ for\ staff|hustle\ credit\ benefit\ program\ for\ staff|hustle\ credit\ benefit\ plan\ for\ employees|hustle\ credit\ benefits\ program\ for\ staff|hustle\ credit\ benefits\ plan\ for\ employees|hustle\ credit\ benefit\ for\ our\ staff|hustle\ credit\ benefits\ for\ our\ staff|hustle\ credit\ benefit\ for\ our\ team|hustle\ credit\ benefits\ for\ our\ team|hustle\ credit\ benefit\ for\ our\ employees|employee\ hustle\ credit\ benefit\ program|employee\ hustle\ credit\ benefit\ plan|employees\ hustle\ credit\ benefit\ program|staff\ hustle\ credit\ benefit\ program|monthly\ hustle\ credit\ benefit|monthly\ hustle\ credit\ benefits|monthly\ hustle\ credit\ benefit\ program|monthly\ hustle\ credit\ benefits\ program|monthly\ hustle\ credit\ benefit\ plan|monthly\ hustle\ credit\ benefits\ plan|free\ hustle\ credit\ benefit\ plan|free\ hustle\ credit\ benefits\ plan|hustle\ credit\ benefit\ plan\ provided|hustle\ credit\ benefits\ plan\ provided|hustle\ credit\ benefit\ package\ provided|our\ hustle\ credit\ benefits|hustle\-credit\ benefit\ for\ staff|hustle\-credit\ benefits\ for\ staff|hustle\-credit\ benefit\ for\ employees|hustle\-credit\ benefit\ for\ team|hustle\-credit\ benefit\ for\ all\ employees|hustle\-credit\ benefit\ for\ all\ staff|hustle\ credit\ benefit\ for\ contractors|hustle\ credit\ benefits\ for\ contractors|hustle\ credit\ benefit\ scheme|hustle\ credit\ benefits\ scheme|a\ hustle\-credit\-benefit|a\ hustle\-credit\ benefit|a\ hustle\ credit\-benefit|the\ hustle\-credit\-benefit|the\ hustle\-credit\ benefits|the\ hustle\ credit\-benefits|the\ hustle\-credit\-benefits|hustle\-credit\ benefits\ programs|hustle\-credit\-benefits\ programs|hustle\ credit\-benefits\ programs|annual\ hustle\ credit\ benefit|annual\ hustle\ credit\ benefits|annual\ hustle\ credit\ benefit\ program|annual\ hustle\ credit\ benefit\ plan|hustle\ credit\ benefit\ for\ interns|hustle\ credit\ benefits\ for\ interns|hustle\ credit\ benefit\ program\ for\ interns|generous\ hustle\ credit\ benefit|generous\ hustle\ credit\ benefits|hustle\ credit\ benefit\ for\ you|hustle\ credit\ benefits\ for\ you|with\ a\ hustle\ credit\ benefit|with\ a\ hustle\ credit\ benefits|hustle\ credit\ benefit\ program\ for\ team|hustle\ credit\ benefits\ program\ for\ team|hustle\ credit\ benefit\ plan\ for\ team|hustle\ credit\ benefits\ plan\ for\ team|hustle\ credit\ benefit\ program\ for\ the\ team|hustle\ credit\ benefit\ plan\ for\ the\ team|hustle\ credit\ benefit\ program\ for\ our\ team|hustle\ credit\ benefit\ plan\ for\ our\ team|hustle\ credit\ benefit\ package\ for\ team|hustle\ credit\ benefits\ package\ for\ team|hustle\ credit\ benefit\ programs\ for\ team|hustle\ credit\ benefit\ plans\ for\ team|hustle\ credit\ benefit\ for\ new\ hires|hustle\ credit\ benefits\ for\ new\ hires|hustle\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hustle\ credit\ benefit|quarterly\ hustle\ credit\ benefits|quarterly\ hustle\ credit\ benefit\ program|quarterly\ hustle\ credit\ benefit\ plan|hustle\ credits\ benefit|hustle\ credits\ benefits|hustle\ credit\ benefit\ monthly|hustle\ credit\ benefits\ monthly|wellness\ hustle\ credit\ benefit|hustle\ credit\ benefit\.\.\.|hustle\ credit\ benefit\ program\ for\ all\ employees|hustle\ credit\ benefit\ plan\ for\ all\ staff|hustle\ credit\ benefit\ package\ for\ employees|hustle\ credit\ benefit\ program\ for\ contractors|hustle\ credit\ benefit\ scheme\ for\ employees|hustle\ credit\ benefit\ for\ all\ team\ members|hustle\ credit\ benefit\ available\ for\ employees|hustle\ credit\ benefit\ included\ for\ staff|hustle\ credit\ benefit\ stipend|hustle\ credit\ benefit\ of\ \$100|hustle\ credit\ benefits\ program\ for\ all\ employees|hustle\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hustle\ credit\ benefit|free\ monthly\ hustle\ credit\ benefits|monthly\ free\ hustle\ credit\ benefit|free\ weekly\ hustle\ credit\ benefit|free\ annual\ hustle\ credit\ benefit|free\ quarterly\ hustle\ credit\ benefit|weekly\ hustle\ credit\ benefit|weekly\ hustle\ credit\ benefits|daily\ hustle\ credit\ benefit|daily\ hustle\ credit\ benefits|generous\ hustle\ credit\ benefit\ program|generous\ hustle\ credit\ benefits\ program|generous\ hustle\ credit\ benefit\ plan|generous\ hustle\ credit\ benefit\ package|monthly\ hustle\ credit\ benefit\ package|monthly\ hustle\ credit\ benefits\ package|annual\ hustle\ credit\ benefit\ package|quarterly\ hustle\ credit\ benefit\ package|weekly\ hustle\ credit\ benefit\ package|monthly\ hustle\ credit\ stipend\ benefit|hustle\ credit\ benefit\ entitlement|hustle\ credit\ benefits\ entitlement|hustle\ credit\ benefit\ offer|hustle\ credit\ benefits\ offer|hustle\ credit\ benefit\ perk|hustle\ credit\ benefits\ perk|hustle\ credit\ benefit\ available\ for\ staff|hustle\ credit\ benefit\ \(included\)|hustle\ credit\ benefits\ \(included\)|free\ hustle\ credit\ benefit\ for\ staff|free\ hustle\ credit\ benefits\ for\ staff|free\ hustle\ credit\ benefit\ for\ employees|free\ hustle\ credit\ benefits\ for\ employees|free\ hustle\ credit\ benefit\ for\ team|free\ hustle\ credit\ benefit\ for\ all\ staff|free\ hustle\ credit\ benefit\ for\ our\ staff|free\ hustle\ credit\ benefit\ for\ our\ team|our\ hustle\ credit\ benefit\ program|our\ hustle\ credit\ benefits\ program|our\ hustle\ credit\ benefit\ plan|our\ hustle\ credit\ benefits\ plan|our\ hustle\ credit\ benefit\ package|our\ hustle\ credit\ benefits\ package|your\ hustle\ credit\ benefit\ program|your\ hustle\ credit\ benefit\ plan|hustle\ credit\ benefit\ for\ remote\ staff|hustle\ credit\ benefits\ for\ remote\ staff|hustle\ credit\ benefit\ for\ remote\ employees|hustle\ credit\ benefits\ for\ remote\ employees|hustle\ credit\ benefit\ for\ remote\ team|hustle\ credit\ benefit\ for\ remote\ workers|hustle\ credit\ benefit\ for\ remote\ team\ members|remote\ hustle\ credit\ benefit|remote\ hustle\ credit\ benefits|remote\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ for\ hybrid\ staff|hustle\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hustle\ credit\ benefit|hustle\ credit\ benefit\ for\ on\-site\ staff|staff\ hustle\ credit\ benefit|staff\ hustle\ credit\ benefits|hustle\ credit\ benefit\ schemes|hustle\ credit\ benefits\ schemes|hustle\ credit\ benefit\ of\ \$50|hustle\ credit\ benefits\ of\ \$50|hustle\ credit\ benefit\ of\ \$25|hustle\ credit\ benefit\ of\ \$200|monthly\ free\ hustle\ credit\ benefits|free\ monthly\ hustle\ credit\ benefit\ program|with\ hustle\ credit\ benefits|with\ the\ hustle\ credit\ benefit|with\ the\ hustle\ credit\ benefits|our\ hustle\ credit\ benefit\ for\ staff|our\ hustle\ credit\ benefits\ for\ staff|our\ hustle\ credit\ benefit\ for\ employees|our\ hustle\ credit\ benefit\ for\ team|your\ hustle\ credit\ benefit\ for\ staff|hustle\ credit\ benefits\ provided|hustle\ credit\ benefit\ provided\ for\ staff|weekly\ hustle\ credit\ benefit\ program|weekly\ hustle\ credit\ benefits\ program|weekly\ hustle\ credit\ benefit\ plan|daily\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ for\ part\-timers|hustle\ credit\ benefits\ for\ part\-timers|hustle\ credit\ benefit\ for\ part\-time\ staff|hustle\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hustle\ credit\ benefit|complimentary\ hustle\ credit\ benefits|hustle\ credit\ benefit\ for\ vendors|hustle\ credit\ benefits\ for\ vendors|hustle\ credit\ benefit\ onsite|hustle\ credit\ benefits\ onsite|hustle\ credit\ benefit\ on\-site|hustle\ credit\ benefit\ for\ seasonal\ staff|hustle\ credit\ benefits\ for\ seasonal\ staff|hustle\ credit\ benefit\ for\ temporary\ staff|hustle\ credit\ benefits\ for\ temporary\ staff|hustle\ credit\ benefit\ for\ contract\ staff|hustle\ credit\ benefits\ for\ contract\ staff|hustle\ credit\ benefits\ for\ on\-site\ staff|hustle\ credit\ benefits\ for\ on\-site\ employees|hustle\ credit\ benefits\ for\ hybrid\ staff|hustle\ credit\ benefits\ for\ hybrid\ employees|hustle\ credit\ benefit\ for\ hybrid\ team|hustle\ credit\ benefits\ for\ hybrid\ team|hustle\ credit\ benefits\ for\ remote\ workers|hustle\ credit\ benefit\ for\ on\-site\ team|hustle\ credit\ benefits\ for\ on\-site\ team|hustle\ credit\ benefit\ for\ on\-site\ workers|hustle\ credit\ benefits\ for\ on\-site\ workers|hustle\ credit\ benefit\ included\ for\ everyone|hustle\ credit\ benefits\ included\ for\ everyone|hustle\ credit\ benefit\ \(free\)|hustle\ credit\ benefits\ \(free\)|hustle\ credit\ benefit\ for\ seasonal\ employees|hustle\ credit\ benefit\ for\ temporary\ employees|seasonal\ hustle\ credit\ benefit|temporary\ hustle\ credit\ benefit|hustle\ credit\ benefit\ for\ seasonal\ workers|hustle\ credit\ benefits\ for\ seasonal\ workers|hustle\ credit\ benefit\ for\ contract\ workers|hustle\ credit\ benefits\ for\ contract\ workers|hustle\ credit\ benefit\ for\ hybrid\ workers|hustle\ credit\ benefits\ for\ hybrid\ workers|hustle\ credit\ benefit\ options|hustle\ credit\ benefits\ options|hustle\ credit\ benefit\ option|hustle\ credit\ benefit\ for\ volunteers|hustle\ credit\ benefits\ for\ volunteers|hustle\ credit\ benefits\?|hustle\ credit\ benefits:|hustle\ credit\ benefits\.|hustle\ credit\ benefits!|hustle\ credit\ benefits\)|hustle\ credit\ benefit\ included\ for\ all|employees\ hustle\ credit\ benefit|employees\ hustle\ credit\ benefits|a\ hustle\ credit\ benefit\ for\ employees|a\ hustle\ credit\ benefit\ for\ staff|the\ hustle\ credit\ benefit\ for\ employees|the\ hustle\ credit\ benefit\ for\ staff|hustle\ credit\ benefit\ for\ the\ whole\ team|hustle\ credit\ benefits\ for\ the\ whole\ team|hustle\ credit\ benefit\ for\ everybody|hustle\ credit\ benefits\ for\ everybody|paid\ hustle\ credit\ benefit|paid\ hustle\ credit\ benefits|hustle\ credit\ benefit\ reimbursement|hustle\ credit\ benefits\ reimbursement|hustle\ credit\ benefit\ for\ new\ staff|hustle\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hustle\ credit\ benefit|includes\ generous\ hustle\ credit\ benefit|hustle\ credit\ benefit\ for\ new\ employees|hustle\ credit\ benefits\ for\ new\ employees|hustle\ credit\ benefit\ for\ all|hustle\ credit\ benefits\ for\ all|hustle\ credit\ benefit\ for\ the\ staff|hustle\ credit\ benefits\ for\ the\ staff|hustle\ credit\ benefit\ for\ the\ employees|hustle\ credit\ benefits\ for\ the\ employees|hustle\ credit\ benefit\ for\ people|hustle\ credit\ benefits\ for\ people|hustle\ credit\ benefit\ for\ the\ office|hustle\ credit\ benefits\ for\ the\ office|offers\ hustle\ credit\ benefit|offers\ hustle\ credit\ benefits|hustle\ credit\ benefit\ at\ no\ cost|hustle\ credit\ benefits\ at\ no\ cost|hustle\ credit\ benefit\ annually|hustle\ credit\ benefits\ annually|hustle\ credit\ benefit\ yearly|hustle\ credit\ benefits\ yearly|hustle\ credit\ benefit\ for\ staff\ members|hustle\ credit\ benefits\ for\ staff\ members|hustle\ credit\ benefit\ of\ \$75|hustle\ credit\ benefit\ of\ \$150|hustle\ credit\ benefit\ of\ \$1000|yearly\ hustle\ credit\ benefit|yearly\ hustle\ credit\ benefits|we\ offer\ a\ hustle\ credit\ benefit|we\ offer\ hustle\ credit\ benefit|hustle\ credit\ benefit\ applies|hustle\ credit\ benefits\ apply|hustle\ credit\ benefit\ eligibility|hustle\ credit\ benefits\ eligibility|hustle\ credit\ benefit\ for\ freelancers|hustle\ credit\ benefits\ for\ freelancers|hustle\ credit\ benefit\ for\ gig\ workers|hustle\ credit\ benefit\ for\ shift\ workers|hustle\ credit\ benefit\ for\ night\ staff|hustle\ credit\ benefit\ for\ weekend\ staff|hustle\ credit\ benefit\ for\ hourly\ staff|hustle\ credit\ benefit\ for\ managers|hustle\ credit\ benefit\ for\ directors|hustle\ credit\ benefit\ for\ drivers|hustle\ credit\ benefit\ for\ nurses|hustle\ credit\ benefit\ for\ trainees|hustle\ credit\ benefit\ for\ part\-time\ workers|hustle\ credit\ benefits\ for\ part\-time\ workers|hustle\ credit\ benefit\ for\ full\-time\ workers|hustle\ credit\ benefits\ for\ full\-time\ workers|hustle\ credit\ benefit\ for\ our\ contractors|hustle\ credit\ benefits\ for\ our\ contractors|hustle\ credit\ benefit\ of\ \$250|hustle\ credit\ benefit\ of\ \$300|hustle\ credit\ benefit\ worth\ \$100|hustle\ credit\ benefit\ worth\ \$500|hustle\ credit\ benefit\ up\ to\ \$100|hustle\ credit\ benefits\ up\ to\ \$100|hustle\ credit\ benefit\ \(monthly\)|hustle\ credit\ benefits\ \(monthly\)|hustle\ credit\ benefit\ \(remote\)|hustle\ credit\ benefit\ \(for\ employees\)|hustle\ credit\ benefit\ subsidy|hustle\ credit\ benefit\ discount|hustle\ credit\ benefit\ voucher|subsidized\ hustle\ credit\ benefit|subsidized\ hustle\ credit\ benefits|company\ hustle\ credit\ benefit|company\ hustle\ credit\ benefits|hustle\ credit\ benefit\ –\ program|hustle\ credit\ benefit\ –\ included|hustle\ credit\ benefit!!|hustle\ credit\ benefits!!|hustle\ credit\ benefit!\?|hustle\ credit\ benefit\ for\ students|hustle\ credit\ benefits\ for\ students|hustle\ credit\ benefit\ for\ learners|hustle\ credit\ benefits\ for\ learners|hustle\ credit\ benefit\ for\ pupils|hustle\ credit\ benefit\ for\ teachers|hustle\ credit\ benefit\ for\ parents|hustle\ credit\ benefit\ for\ graduates|hustle\ credit\ benefit\ for\ alumni|hustle\ credit\ benefit\ for\ a\ student|student\ hustle\ credit\ benefit|student\ hustle\ credit\ benefits|hustle\ credit\ benefit\ credit|hustle\ credit\ benefits\ credit|hustle\ credit\ benefit\ credits|hustle\ credit\ benefit\ worth\ \$250|hustle\ credit\ benefits\ worth\ \$250|hustle\ credit\ benefit\ worth\ \$50|hustle\ credit\ benefit\ worth\ \$200|hustle\ credit\ benefit\ worth\ \$75|hustle\ credit\ benefit\ worth\ \$150|hustle\ credit\ benefit\ of\ \$500|hustle\ credit\ benefits\ of\ \$500|hustle\ credit\ benefit\ up\ to\ \$250|hustle\ credit\ benefits\ up\ to\ \$250|hustle\ credit\ benefit\ allowance|hustle\ credit\ benefits\ allowance|hustle\ credit\ benefit\ cashback|hustle\ credit\ benefit\ rebate|hustle\ credit\ benefit\ refund|hustle\ credit\ benefit\-programs|hustle\ credit\ benefits\-programs|hustle\ credit\ benefit\-plans|hustle\ credit\ benefit\-packages|hustle\ credit\ benefit–program|hustle\ credit\ benefit–programs|hustle\ credit\ benefit–plan|hustle\ credit\ benefit–plans|hustle\ credit\ benefit–package|hustle\ credit\ benefit–packages|hustle\ credit\ benefits–program|hustle\ credit\ benefits–programs|hustle\ credit\ benefit—program|hustle\ credit\ benefit—programs|hustle\ credit\ benefit—plan|hustle\ credit\ benefit—package|hustle\ credit\ benefit\ \(staff\)|hustle\ credit\ benefits\ \(staff\)|hustle\ credit\ benefit\ \(employees\)|hustle\ credit\ benefit\ \(team\)|hustle\ credit\ benefit\ \(all\ staff\)|hustle\ credit\ benefit\ \(everyone\)|hustle\ credit\ benefit\ \(for\ staff\)|no\ hustle\ credit\ benefit|no\ hustle\ credit\ benefits|hustle\ credit\ benefit\ policy|hustle\ credit\ benefits\ policy|hustle\ credit\ benefit\ policies|hustle\ credit\ benefits–plan|hustle\ credit\ benefits–plans|hustle\ credit\ benefits–package|hustle\ credit\ benefits–packages|hustle\ credit\ benefits—program|hustle\ credit\ benefits—programs|hustle\ credit\ benefits—plan|hustle\ credit\ benefits—plans|hustle\ credit\ benefits—package|hustle\ credit\ benefits—packages|hustle\ credit\ benefit—plans|hustle\ credit\ benefit—packages|hustle\ credit\ benefit\-perk|hustle\ credit\ benefit\-perks|hustle\ credit\ benefits\-perk|hustle\ credit\ benefit\-scheme|hustle\ credit\ benefit\-schemes|hustle\ credit\ benefit\-option|hustle\ credit\ benefit\-options|hustle\ credit\ benefit\-policy|hustle\ credit\ benefit\-policies|hustle\ credit\ benefit\-entitlement|hustle\ credit\ benefit\-reimbursement|hustle\ credit\ benefit\-stipend|hustle\ credit\ benefit\-allowance|a\ hustle\ credit\ benefit\ plan|a\ hustle\ credit\ benefit\ plans|a\ hustle\ credit\ benefit\ package|a\ hustle\ credit\ benefit\ packages|a\ hustle\ credit\ benefits\ plan|a\ hustle\ credit\ benefits\ package|a\ hustle\ credit\ benefit\ perk|a\ hustle\ credit\ benefit\ scheme|a\ hustle\ credit\ benefit\ policy|the\ hustle\ credit\ benefit\ plan|the\ hustle\ credit\ benefit\ package|the\ hustle\ credit\ benefits\ plan|the\ hustle\ credit\ benefits\ package|the\ hustle\ credit\ benefit\ perk|the\ hustle\ credit\ benefit\ scheme|hustle\ credit\ benefit\ today|hustle\ credit\ benefits\ today|hustle\ credit\ benefit\ now|hustle\ credit\ benefits\ now|hustle\ credit\ benefit\ plan\ today|hustle\ credit\ benefit\ program\ today|hustle\ credit\ benefit\ of\ \$400|hustle\ credit\ benefits\ of\ \$400|hustle\ credit\ benefit\ worth\ \$400|hustle\ credit\ benefits\ worth\ \$400|hustle\ credit\ benefit\ up\ to\ \$400|hustle\ credit\ benefits\ up\ to\ \$400|hustle\ credit\ benefit\ of\ \$600|hustle\ credit\ benefits\ of\ \$600|hustle\ credit\ benefit\ worth\ \$600|hustle\ credit\ benefits\ worth\ \$600|hustle\ credit\ benefit\ up\ to\ \$600|hustle\ credit\ benefits\ up\ to\ \$600|hustle\ credit\ benefit\ of\ \$800|hustle\ credit\ benefits\ of\ \$800|hustle\ credit\ benefit\ worth\ \$800|hustle\ credit\ benefits\ worth\ \$800|hustle\ credit\ benefit\ up\ to\ \$800|hustle\ credit\ benefits\ up\ to\ \$800|hustle\ credit\ benefit\ for\ dads|hustle\ credit\ benefits\ for\ dads|hustle\ credit\ benefit\ for\ fathers|hustle\ credit\ benefits\ for\ fathers|hustle\ credit\ benefits\ for\ parents|hustle\ credit\ benefit\ for\ crew|hustle\ credit\ benefits\ for\ crew|hustle\ credit\ benefit\ for\ aides|hustle\ credit\ benefits\ for\ aides|hustle\ credit\ benefit\ for\ temps|hustle\ credit\ benefits\ for\ temps|hustle\ credit\ benefit\ for\ helpers|hustle\ credit\ benefits\ for\ helpers|hustle\ credit\ benefit\ for\ apprentices|hustle\ credit\ benefits\ for\ apprentices|hustle\ credit\ benefit\ for\ applicants|hustle\ credit\ benefits\ for\ applicants|hustle\ credit\ benefit\ for\ candidates|hustle\ credit\ benefits\ for\ candidates|hustle\ credit\ benefit\ for\ executives|hustle\ credit\ benefits\ for\ executives|hustle\ credit\ benefit\ bonus|hustle\ credit\ benefits\ bonus|hustle\ credit\ benefit\ grant|hustle\ credit\ benefits\ grant|hustle\ credit\ benefit\ points|hustle\ credit\ benefits\ points|hustle\ credit\ benefit\ reward|hustle\ credit\ benefits\ reward|hustle\ credit\ benefit\ coverage|hustle\ credit\ benefits\ coverage|hustle\ credit\ benefit\ fund|hustle\ credit\ benefits\ fund|hustle\ credit\ benefit\ support|hustle\ credit\ benefits\ support|additional\ hustle\ credit\ benefit|additional\ hustle\ credit\ benefits|extra\ hustle\ credit\ benefit|extra\ hustle\ credit\ benefits|hustle\ credit\ benefit\ \$400|hustle\ credit\ benefits\ \$400|hustle\ credit\ benefit\ \$600|hustle\ credit\ benefits\ \$600|hustle\ credit\ benefit\ \$800|hustle\ credit\ benefits\ \$800|hustle\ credit\ benefit\ \$900|hustle\ credit\ benefits\ \$900|hustle\ credit\ benefit\ of\ \$900|hustle\ credit\ benefits\ of\ \$900|hustle\ credit\ benefit\ worth\ \$900|hustle\ credit\ benefits\ worth\ \$900|hustle\ credit\ benefit\ up\ to\ \$900|hustle\ credit\ benefits\ up\ to\ \$900|hustle\ credit\ benefit\ for\ moms|hustle\ credit\ benefits\ for\ moms|hustle\ credit\ benefit\ for\ mothers|hustle\ credit\ benefits\ for\ mothers|hustle\ credit\ benefit\ for\ kids|hustle\ credit\ benefits\ for\ kids|hustle\ credit\ benefit\ for\ children|hustle\ credit\ benefits\ for\ children|hustle\ credit\ benefit\ for\ seniors|hustle\ credit\ benefits\ for\ seniors|hustle\ credit\ benefit\ for\ retirees|hustle\ credit\ benefits\ for\ retirees|hustle\ credit\ benefit\ for\ veterans|hustle\ credit\ benefits\ for\ veterans|hustle\ credit\ benefit\ for\ spouses|hustle\ credit\ benefits\ for\ spouses|hustle\ credit\ benefit\ for\ partners|hustle\ credit\ benefits\ for\ partners|hustle\ credit\ benefit\ for\ families|hustle\ credit\ benefits\ for\ families|hustle\ credit\ benefit\ for\ dependents|hustle\ credit\ benefits\ for\ dependents|hustle\ credit\ benefit\ card|hustle\ credit\ benefits\ card|hustle\ credit\ benefit\ pass|hustle\ credit\ benefits\ pass|hustle\ credit\ benefit\ access|hustle\ credit\ benefits\ access|hustle\ credit\ benefit\ entry|hustle\ credit\ benefits\ entry|hustle\ credit\ benefit\ \$1000|hustle\ credit\ benefits\ \$1000|hustle\ credit\ benefit\ worth\ \$1000|hustle\ credit\ benefits\ worth\ \$1000|hustle\ credit\ benefit\ up\ to\ \$1000|hustle\ credit\ benefits\ up\ to\ \$1000|hustle\ credit\ benefit\ \$125|hustle\ credit\ benefits\ \$125|hustle\ credit\ benefit\ \$175|hustle\ credit\ benefits\ \$175|hustle\ credit\ benefit\ for\ grandparents|hustle\ credit\ benefits\ for\ grandparents|hustle\ credit\ benefit\ for\ toddlers|hustle\ credit\ benefits\ for\ toddlers|hustle\ credit\ benefit\ for\ infants|hustle\ credit\ benefits\ for\ infants|hustle\ credit\ benefit\ for\ babies|hustle\ credit\ benefits\ for\ babies|hustle\ credit\ benefit\ for\ teens|hustle\ credit\ benefits\ for\ teens|hustle\ credit\ benefit\ for\ teenagers|hustle\ credit\ benefits\ for\ teenagers|hustle\ credit\ benefit\ for\ adults|hustle\ credit\ benefits\ for\ adults|hustle\ credit\ benefit\ for\ women|hustle\ credit\ benefits\ for\ women|hustle\ credit\ benefit\ for\ men|hustle\ credit\ benefits\ for\ men|hustle\ credit\ benefit\ for\ girls|hustle\ credit\ benefits\ for\ girls|hustle\ credit\ benefit\ for\ boys|hustle\ credit\ benefits\ for\ boys|hustle\ credit\ benefit\ ticket|hustle\ credit\ benefits\ ticket|hustle\ credit\ benefits\ voucher|hustle\ credit\ benefit\ membership|hustle\ credit\ benefits\ membership|hustle\ credit\ benefit\ subscription|hustle\ credit\ benefits\ subscription|hustle\ credit\ benefit\ \$1500|hustle\ credit\ benefits\ \$1500|hustle\ credit\ benefit\ worth\ \$1500|hustle\ credit\ benefits\ worth\ \$1500|hustle\ credit\ benefit\ up\ to\ \$1500|hustle\ credit\ benefits\ up\ to\ \$1500|hustle\ credit\ benefit\ \$225|hustle\ credit\ benefits\ \$225|hustle\ credit\ benefit\ \$275|hustle\ credit\ benefits\ \$275|hustle\ credit\ benefit\ is\ included|hustle\ credit\ benefits\ are\ included|hustle\ credit\ benefit\ is\ provided|hustle\ credit\ benefits\ are\ provided|hustle\ credit\ benefit\ \-\ included|hustle\ credit\ benefits\ \-\ included|hustle\ credit\ benefit\ \-\ provided|hustle\ credit\ benefits\ \-\ provided|a\ monthly\ hustle\ credit\ benefit|a\ monthly\ hustle\ credit\ benefits|the\ monthly\ hustle\ credit\ benefit|hustle\ credit\ benefit\ per\ month|hustle\ credit\ benefits\ per\ month|hustle\ credit\ benefit\ per\ year|hustle\ credit\ benefits\ per\ year|hustle\ credit\ benefit\ \(worth\ \$100\)|hustle\ credit\ benefits\ \(worth\ \$100\)|hustle\ credit\ benefit\ \&\ more|hustle\ credit\ benefits\ \&\ more|hustle\ credit\ benefit\ from\ day\ one|hustle\ credit\ benefits\ from\ day\ one|hustle\ credit\ benefit\ for\ every\ employee|hustle\ credit\ benefits\ for\ every\ employee|hustle\ credit\ benefit\ for\ each\ employee|hustle\ credit\ benefits\ for\ each\ employee|hustle\ credit\ benefit\ for\ every\ worker|hustle\ credit\ benefits\ for\ every\ worker|hustle\ credit\ benefit\ for\ each\ worker|hustle\ credit\ benefits\ for\ each\ worker|hustle\ credit\ benefit\ for\ employee|hustle\ credit\ benefits\ for\ employee|hustle\ credit\ benefit\ for\ worker|hustle\ credit\ benefits\ for\ worker|hustle\ credit\ benefit\ for\ all\ the\ staff|hustle\ credit\ benefits\ for\ all\ the\ staff|hustle\ credit\ benefit\ for\ all\ the\ employees|hustle\ credit\ benefits\ for\ all\ the\ employees|hustle\ credit\ benefit\ perks|hustle\ credit\ benefits\ perks|hustle\ credit\ benefit\ weekly|hustle\ credit\ benefits\ weekly|hustle\ credit\ benefit\ \$700|hustle\ credit\ benefits\ \$700|hustle\ credit\ benefit\ \$500|hustle\ credit\ benefits\ \$500|hustle\ credit\ benefit\ worth\ \$950|hustle\ credit\ benefits\ worth\ \$950|hustle\ credit\ benefit\ worth\ \$700|hustle\ credit\ benefits\ worth\ \$700|hustle\ credit\ benefit\ up\ to\ \$700|hustle\ credit\ benefits\ up\ to\ \$700|hustle\ credit\ benefit\ for\ sons|hustle\ credit\ benefits\ for\ sons|hustle\ credit\ benefit\ for\ daughters|hustle\ credit\ benefits\ for\ daughters|hustle\ credit\ benefit\ for\ siblings|hustle\ credit\ benefits\ for\ siblings|hustle\ credit\ benefit\ for\ brothers|hustle\ credit\ benefits\ for\ brothers|hustle\ credit\ benefit\ for\ sisters|hustle\ credit\ benefits\ for\ sisters|hustle\ credit\ benefit\ for\ husbands|hustle\ credit\ benefits\ for\ husbands|hustle\ credit\ benefit\ for\ wives|hustle\ credit\ benefits\ for\ wives|hustle\ credit\ benefit\ for\ grandchildren|hustle\ credit\ benefits\ for\ grandchildren|hustle\ credit\ benefit\ for\ nieces|hustle\ credit\ benefits\ for\ nieces|hustle\ credit\ benefit\ for\ nephews|hustle\ credit\ benefits\ for\ nephews|hustle\ credit\ benefit\ for\ uncles|hustle\ credit\ benefits\ for\ uncles|hustle\ credit\ benefit\ for\ aunts|hustle\ credit\ benefits\ for\ aunts|hustle\ credit\ benefit\ for\ cousins|hustle\ credit\ benefits\ for\ cousins|hustle\ credit\ benefit\ wallet|hustle\ credit\ benefits\ wallet|hustle\ credit\ benefit\ gift|hustle\ credit\ benefits\ gift|hustle\ credit\ benefit\ coupon|hustle\ credit\ benefits\ coupon|hustle\ credit\ benefit\ deal|hustle\ credit\ benefits\ deal|hustle\ credit\ benefit\ credit\ card|hustle\ credit\ benefits\ credit\ card|hustle\ credit\ benefit\ gift\ card|hustle\ credit\ benefits\ gift\ card|hustle\ credit\ benefit\ \$2000|hustle\ credit\ benefits\ \$2000|hustle\ credit\ benefit\ worth\ \$2000|hustle\ credit\ benefits\ worth\ \$2000|hustle\ credit\ benefit\ up\ to\ \$2000|hustle\ credit\ benefits\ up\ to\ \$2000|hustle\ credit\ benefit\ \$325|hustle\ credit\ benefits\ \$325|hustle\ credit\ benefit\ \$375|hustle\ credit\ benefits\ \$375|hustle\ credit\ benefit…|hustle\ credit\ benefits…|hustle\ credit\ benefit\ …|hustle\ credit\ benefits\ …|hustle\ credit\ benefit\-|hustle\ credit\ benefits\-|hustle\ credit\ benefit\ \-|hustle\ credit\ benefits\ \-|hustle\ credit\ benefit–|hustle\ credit\ benefits–|hustle\ credit\ benefit—|hustle\ credit\ benefits—|hustle\ credit\ benefit\ wallet\ for\ employees|hustle\ credit\ benefits\ wallet\ for\ employees|hustle\ credit\ benefit\ wallet\ for\ staff|hustle\ credit\ benefits\ wallet\ for\ staff|hustle\ credit\ benefit\ for\ in\-laws|hustle\ credit\ benefits\ for\ in\-laws|hustle\ credit\ benefit\ for\ stepchildren|hustle\ credit\ benefits\ for\ stepchildren|hustle\ credit\ benefit\ for\ stepkids|hustle\ credit\ benefits\ for\ stepkids|hustle\ credit\ benefit\ for\ foster\ children|hustle\ credit\ benefits\ for\ foster\ children|hustle\ credit\ benefit\ for\ adopted\ children|hustle\ credit\ benefits\ for\ adopted\ children|hustle\ credit\ benefit\ for\ godchildren|hustle\ credit\ benefits\ for\ godchildren|hustle\ credit\ benefit\ for\ grandsons|hustle\ credit\ benefits\ for\ grandsons|hustle\ credit\ benefit\ for\ granddaughters|hustle\ credit\ benefits\ for\ granddaughters|hustle\ credit\ benefit\ for\ great\-grandchildren|hustle\ credit\ benefits\ for\ great\-grandchildren|hustle\ credit\ benefit\ for\ parents\-in\-law|hustle\ credit\ benefits\ for\ parents\-in\-law|hustle\ credit\ benefit\ for\ mothers\-in\-law|hustle\ credit\ benefits\ for\ mothers\-in\-law|hustle\ credit\ benefit\ for\ fathers\-in\-law|hustle\ credit\ benefits\ for\ fathers\-in\-law|hustle\ credit\ benefit\ for\ sisters\-in\-law|hustle\ credit\ benefits\ for\ sisters\-in\-law|hustle\ credit\ benefit\ for\ brothers\-in\-law|hustle\ credit\ benefits\ for\ brothers\-in\-law|hustle\ credit\ benefit\ check|hustle\ credit\ benefits\ check|hustle\ credit\ benefit\ payout|hustle\ credit\ benefits\ payout|hustle\ credit\ benefit\ app|hustle\ credit\ benefits\ app|hustle\ credit\ benefit\ portal|hustle\ credit\ benefits\ portal|hustle\ credit\ benefit\ account|hustle\ credit\ benefits\ account|hustle\ credit\ benefit\ balance|hustle\ credit\ benefits\ balance|hustle\ credit\ benefit\ \$2500|hustle\ credit\ benefits\ \$2500|hustle\ credit\ benefit\ worth\ \$2500|hustle\ credit\ benefits\ worth\ \$2500|hustle\ credit\ benefit\ up\ to\ \$2500|hustle\ credit\ benefits\ up\ to\ \$2500|hustle\ credit\ benefit\ \$100|hustle\ credit\ benefits\ \$100|hustle\ credit\ benefit\ \$425|hustle\ credit\ benefits\ \$425|hustle\ credit\ benefit\ \$475|hustle\ credit\ benefits\ \$475|hustle\ credit\ benefit\ each\ month|hustle\ credit\ benefits\ each\ month|hustle\ credit\ benefit\ every\ month|hustle\ credit\ benefits\ every\ month|hustle\ credit\ benefit\ each\ year|hustle\ credit\ benefits\ each\ year|hustle\ credit\ benefit\ every\ year|hustle\ credit\ benefits\ every\ year|hustle\ credit\ benefit\ each\ week|hustle\ credit\ benefits\ each\ week|hustle\ credit\ benefit\ every\ week|hustle\ credit\ benefits\ every\ week|hustle\ credit\ benefit\ each\ day|hustle\ credit\ benefits\ each\ day|hustle\ credit\ benefit\ every\ day|hustle\ credit\ benefits\ every\ day|hustle\ credit\ benefit\ per\ week|hustle\ credit\ benefits\ per\ week|hustle\ credit\ benefit\ per\ day|hustle\ credit\ benefits\ per\ day|hustle\ credit\ benefit;|hustle\ credit\ benefits;|hustle\ credit\ benefit,|hustle\ credit\ benefits,|hustle\ credit\ benefit\ check\ for\ employees|hustle\ credit\ benefits\ check\ for\ employees|hustle\ credit\ benefit\ account\ for\ staff|hustle\ credit\ benefits\ account\ for\ staff|free\ hustle\ credit\ benefits\ for\ all\ staff|free\ hustle\ credit\ benefit\ for\ all\ employees|free\ hustle\ credit\ benefits\ for\ all\ employees|free\ hustle\ credit\ benefits\ for\ team|free\ hustle\ credit\ benefit\ for\ volunteers|free\ hustle\ credit\ benefits\ for\ volunteers|free\ hustle\ credit\ benefit\ for\ workers|free\ hustle\ credit\ benefits\ for\ workers|free\ hustle\ credit\ benefit\ for\ everyone|free\ hustle\ credit\ benefits\ for\ everyone|free\ hustle\ credit\ benefit\ for\ team\ members|free\ hustle\ credit\ benefits\ for\ team\ members|free\ hustle\ credit\ benefit\ for\ colleagues|free\ hustle\ credit\ benefits\ for\ colleagues|includes\ hustle\ credit\ benefit\ for\ staff|includes\ hustle\ credit\ benefits\ for\ staff|includes\ hustle\ credit\ benefit\ for\ employees|includes\ hustle\ credit\ benefits\ for\ employees|includes\ hustle\ credit\ benefit\ for\ all\ staff|includes\ hustle\ credit\ benefits\ for\ all\ staff|includes\ hustle\ credit\ benefit\ for\ all\ employees|includes\ hustle\ credit\ benefits\ for\ all\ employees|includes\ hustle\ credit\ benefit\ for\ team|includes\ hustle\ credit\ benefits\ for\ team|includes\ hustle\ credit\ benefit\ for\ volunteers|includes\ hustle\ credit\ benefits\ for\ volunteers|includes\ hustle\ credit\ benefit\ for\ workers|includes\ hustle\ credit\ benefits\ for\ workers|includes\ hustle\ credit\ benefit\ for\ everyone|includes\ hustle\ credit\ benefits\ for\ everyone|includes\ hustle\ credit\ benefit\ for\ team\ members|includes\ hustle\ credit\ benefits\ for\ team\ members|includes\ hustle\ credit\ benefit\ for\ colleagues|includes\ hustle\ credit\ benefits\ for\ colleagues|with\ hustle\ credit\ benefit\ for\ staff|with\ hustle\ credit\ benefits\ for\ staff|with\ hustle\ credit\ benefit\ for\ employees|with\ hustle\ credit\ benefits\ for\ employees|with\ hustle\ credit\ benefit\ for\ all\ staff|with\ hustle\ credit\ benefits\ for\ all\ staff|with\ hustle\ credit\ benefit\ for\ all\ employees|with\ hustle\ credit\ benefits\ for\ all\ employees|with\ hustle\ credit\ benefit\ for\ team|with\ hustle\ credit\ benefits\ for\ team|with\ hustle\ credit\ benefit\ for\ volunteers|with\ hustle\ credit\ benefits\ for\ volunteers|with\ hustle\ credit\ benefit\ for\ workers|with\ hustle\ credit\ benefits\ for\ workers|with\ hustle\ credit\ benefit\ for\ everyone|with\ hustle\ credit\ benefits\ for\ everyone|with\ hustle\ credit\ benefit\ for\ team\ members|with\ hustle\ credit\ benefits\ for\ team\ members|with\ hustle\ credit\ benefit\ for\ colleagues|with\ hustle\ credit\ benefits\ for\ colleagues|our\ hustle\ credit\ benefits\ for\ employees|our\ hustle\ credit\ benefit\ for\ all\ staff|our\ hustle\ credit\ benefits\ for\ all\ staff|our\ hustle\ credit\ benefit\ for\ all\ employees|our\ hustle\ credit\ benefits\ for\ all\ employees|our\ hustle\ credit\ benefits\ for\ team|our\ hustle\ credit\ benefit\ for\ volunteers|our\ hustle\ credit\ benefits\ for\ volunteers|our\ hustle\ credit\ benefit\ for\ workers|our\ hustle\ credit\ benefits\ for\ workers|our\ hustle\ credit\ benefit\ for\ everyone|our\ hustle\ credit\ benefits\ for\ everyone|our\ hustle\ credit\ benefit\ for\ team\ members|our\ hustle\ credit\ benefits\ for\ team\ members|our\ hustle\ credit\ benefit\ for\ colleagues|our\ hustle\ credit\ benefits\ for\ colleagues|your\ hustle\ credit\ benefits\ for\ staff|your\ hustle\ credit\ benefit\ for\ employees|your\ hustle\ credit\ benefits\ for\ employees|your\ hustle\ credit\ benefit\ for\ all\ staff|your\ hustle\ credit\ benefits\ for\ all\ staff|your\ hustle\ credit\ benefit\ for\ all\ employees|your\ hustle\ credit\ benefits\ for\ all\ employees|your\ hustle\ credit\ benefit\ for\ team|your\ hustle\ credit\ benefits\ for\ team|your\ hustle\ credit\ benefit\ for\ volunteers|your\ hustle\ credit\ benefits\ for\ volunteers|your\ hustle\ credit\ benefit\ for\ workers|your\ hustle\ credit\ benefits\ for\ workers|your\ hustle\ credit\ benefit\ for\ everyone|your\ hustle\ credit\ benefits\ for\ everyone|your\ hustle\ credit\ benefit\ for\ team\ members|your\ hustle\ credit\ benefits\ for\ team\ members|your\ hustle\ credit\ benefit\ for\ colleagues|your\ hustle\ credit\ benefits\ for\ colleagues|hustle\ credit\ benefit\ for\ widows|hustle\ credit\ benefits\ for\ widows|hustle\ credit\ benefit\ for\ widowers|hustle\ credit\ benefits\ for\ widowers|hustle\ credit\ benefit\ for\ orphans|hustle\ credit\ benefits\ for\ orphans|hustle\ credit\ benefit\ for\ foster\ parents|hustle\ credit\ benefits\ for\ foster\ parents|hustle\ credit\ benefit\ for\ single\ parents|hustle\ credit\ benefits\ for\ single\ parents|hustle\ credit\ benefit\ for\ new\ parents|hustle\ credit\ benefits\ for\ new\ parents|hustle\ credit\ benefit\ for\ expecting\ mothers|hustle\ credit\ benefits\ for\ expecting\ mothers|hustle\ credit\ benefit\ for\ pregnant\ women|hustle\ credit\ benefits\ for\ pregnant\ women|hustle\ credit\ benefit\ helpline|hustle\ credit\ benefits\ helpline|hustle\ credit\ benefit\ hotline|hustle\ credit\ benefits\ hotline|hustle\ credit\ benefit\ center|hustle\ credit\ benefits\ center|hustle\ credit\ benefit\ centre|hustle\ credit\ benefits\ centre|hustle\ credit\ benefit\ office|hustle\ credit\ benefits\ office|hustle\ credit\ benefit\ desk|hustle\ credit\ benefits\ desk|hustle\ credit\ benefit\ line|hustle\ credit\ benefits\ line|hustle\ credit\ benefit\ \$3000|hustle\ credit\ benefits\ \$3000|hustle\ credit\ benefit\ worth\ \$3000|hustle\ credit\ benefits\ worth\ \$3000|hustle\ credit\ benefit\ up\ to\ \$3000|hustle\ credit\ benefits\ up\ to\ \$3000|hustle\ credit\ benefit\ \$525|hustle\ credit\ benefits\ \$525|hustle\ credit\ benefit\ \$575|hustle\ credit\ benefits\ \$575|hustle\ credit\ benefit\ twice\ a\ month|hustle\ credit\ benefits\ twice\ a\ month|hustle\ credit\ benefit\ twice\ a\ year|hustle\ credit\ benefits\ twice\ a\ year|hustle\ credit\ benefit\ once\ a\ month|hustle\ credit\ benefits\ once\ a\ month|hustle\ credit\ benefit\ once\ a\ year|hustle\ credit\ benefits\ once\ a\ year|hustle\ credit\ benefit\.\.|hustle\ credit\ benefits\.\.|free\ hustle\-credit\ benefit|free\ hustle\-credit\ benefits|includes\ hustle\-credit\ benefit|includes\ hustle\-credit\ benefits|with\ hustle\-credit\ benefit|with\ hustle\-credit\ benefits|our\ hustle\-credit\ benefit|our\ hustle\-credit\ benefits|your\ hustle\-credit\ benefit|your\ hustle\-credit\ benefits|a\ hustle\-credit\ benefits|the\ hustle\-credit\ benefit|monthly\ hustle\-credit\ benefit|monthly\ hustle\-credit\ benefits|annual\ hustle\-credit\ benefit|annual\ hustle\-credit\ benefits|generous\ hustle\-credit\ benefit|generous\ hustle\-credit\ benefits|paid\ hustle\-credit\ benefit|paid\ hustle\-credit\ benefits|hustle\-credit\ benefits\ for\ employees|hustle\-credit\ benefits\ for\ all\ staff|hustle\-credit\ benefits\ for\ all\ employees|hustle\-credit\ benefits\ for\ team|hustle\-credit\ benefit\ for\ volunteers|hustle\-credit\ benefits\ for\ volunteers|hustle\-credit\ benefit\ for\ workers|hustle\-credit\ benefits\ for\ workers|hustle\-credit\ benefit\ for\ everyone|hustle\-credit\ benefits\ for\ everyone|hustle\-credit\ benefit\ for\ team\ members|hustle\-credit\ benefits\ for\ team\ members|hustle\-credit\ benefit\ for\ colleagues|hustle\-credit\ benefits\ for\ colleagues|hustle\-credit\ benefit\ for\ contractors|hustle\-credit\ benefits\ for\ contractors|hustle\-credit\ benefit\ for\ interns|hustle\-credit\ benefits\ for\ interns|hustle\-credit\ benefit\ package|hustle\-credit\ benefits\ package|hustle\-credit\ benefit\ scheme|hustle\-credit\ benefits\ scheme|hustle\-credit\ benefit\ policy|hustle\-credit\ benefits\ policy|hustle\-credit\ benefit\ perk|hustle\-credit\ benefits\ perk|hustle\-credit\ benefit\ options|hustle\-credit\ benefits\ options|hustle\ credit\ benefit\ \$3500|hustle\ credit\ benefits\ \$3500|hustle\ credit\ benefit\ worth\ \$3500|hustle\ credit\ benefits\ worth\ \$3500|hustle\ credit\ benefit\ up\ to\ \$3500|hustle\ credit\ benefits\ up\ to\ \$3500|hustle\ credit\ benefit\ \$625|hustle\ credit\ benefits\ \$625|hustle\ credit\ benefit\ \$675|hustle\ credit\ benefits\ \$675|hustle\ credit\ benefit\ for\ stepparents|hustle\ credit\ benefits\ for\ stepparents|hustle\ credit\ benefit\ for\ stepmothers|hustle\ credit\ benefits\ for\ stepmothers|hustle\ credit\ benefit\ for\ stepfathers|hustle\ credit\ benefits\ for\ stepfathers|hustle\ credit\ benefit\ for\ godparents|hustle\ credit\ benefits\ for\ godparents|hustle\ credit\ benefit\ for\ godmothers|hustle\ credit\ benefits\ for\ godmothers|hustle\ credit\ benefit\ for\ godfathers|hustle\ credit\ benefits\ for\ godfathers|hustle\ credit\ benefit\ for\ boyfriends|hustle\ credit\ benefits\ for\ boyfriends|hustle\ credit\ benefit\ for\ girlfriends|hustle\ credit\ benefits\ for\ girlfriends|hustle\ credit\ benefit\ marketplace|hustle\ credit\ benefits\ marketplace|hustle\ credit\ benefit\ store|hustle\ credit\ benefits\ store|hustle\ credit\ benefit\ shop|hustle\ credit\ benefits\ shop|hustle\ credit\ benefit\ catalog|hustle\ credit\ benefits\ catalog|hustle\ credit\ benefit\ catalogue|hustle\ credit\ benefits\ catalogue|hustle\ credit\ benefit\ directory|hustle\ credit\ benefits\ directory|hustle\ credit\ benefit\ guide|hustle\ credit\ benefits\ guide|hustle\ credit\ benefit\ handbook|hustle\ credit\ benefits\ handbook|hustle\ credit\ benefit\ every\ other\ month|hustle\ credit\ benefits\ every\ other\ month|hustle\ credit\ benefit\ every\ other\ year|hustle\ credit\ benefits\ every\ other\ year|hustle\ credit\ benefit\ every\ other\ week|hustle\ credit\ benefits\ every\ other\ week|hustle\ credit\ benefit\ twice\ weekly|hustle\ credit\ benefits\ twice\ weekly|hustle\ credit\ benefit\ twice\ monthly|hustle\ credit\ benefits\ twice\ monthly|hustle\ credit\ benefit\ twice\ yearly|hustle\ credit\ benefits\ twice\ yearly|hustle\ credit\ benefit\ once\ weekly|hustle\ credit\ benefits\ once\ weekly|hustle\ credit\ benefits\.\.\.|"hustle\ credit\ benefit"|"hustle\ credit\ benefits"|'hustle\ credit\ benefit'|'hustle\ credit\ benefits'|“hustle\ credit\ benefit”|“hustle\ credit\ benefits”|‘hustle\ credit\ benefit’|‘hustle\ credit\ benefits’|\[hustle\ credit\ benefit\]|\[hustle\ credit\ benefits\]|\{hustle\ credit\ benefit\}|\{hustle\ credit\ benefits\}|«hustle\ credit\ benefit»|«hustle\ credit\ benefits»|\(hustle\ credit\ benefit|\(hustle\ credit\ benefits|\[hustle\ credit\ benefit|\[hustle\ credit\ benefits|hustle​\ credit\ benefit|hustle​\ credit\ benefits|hustle\ credit\ bene​fit|hustle\ credit\ bene​fits|hustle‌\ credit\ benefit|hustle‌\ credit\ benefits|hustle\ credit\ bene‌fit|hustle\ credit\ bene‌fits|hustle‍\ credit\ benefit|hustle‍\ credit\ benefits|hustle\ credit\ bene‍fit|hustle\ credit\ bene‍fits|hustle­\ credit\ benefit|hustle­\ credit\ benefits|hustle\ credit\ bene­fit|hustle\ credit\ bene­fits|hustle⁠\ credit\ benefit|hustle⁠\ credit\ benefits|hustle\ credit\ bene⁠fit|hustle\ credit\ bene⁠fits|hustle﻿\ credit\ benefit|hustle﻿\ credit\ benefits|hustle\ credit\ bene﻿fit|hustle\ credit\ bene﻿fits|hustle\ credit\ benefit\ \&\ perks|hustle\ credit\ benefits\ \&\ perks|hustle\ credit\ benefit\ \+\ perks|hustle\ credit\ benefits\ \+\ perks|hustle\ credit\ benefit\ \&\ benefits|hustle\ credit\ benefits\ \&\ benefits|hustle\ credit\ benefit\ \+\ benefits|hustle\ credit\ benefits\ \+\ benefits|hustle\ credit\ benefit\ \&\ extras|hustle\ credit\ benefits\ \&\ extras|hustle\ credit\ benefit\ \+\ extras|hustle\ credit\ benefits\ \+\ extras|plus\ hustle\ credit\ benefit|plus\ hustle\ credit\ benefits|plus\ hustle\ credit\ benefit\ program|plus\ hustle\ credit\ benefits\ program|also\ hustle\ credit\ benefit|also\ hustle\ credit\ benefits|also\ hustle\ credit\ benefit\ program|also\ hustle\ credit\ benefits\ program|our\ hustle\ credit\ benefit\ scheme|our\ hustle\ credit\ benefits\ scheme|our\ hustle\ credit\ benefit\ perk|our\ hustle\ credit\ benefits\ perk|your\ hustle\ credit\ benefits\ program|your\ hustle\ credit\ benefits\ plan|your\ hustle\ credit\ benefit\ package|your\ hustle\ credit\ benefits\ package|your\ hustle\ credit\ benefit\ scheme|your\ hustle\ credit\ benefits\ scheme|your\ hustle\ credit\ benefit\ perk|your\ hustle\ credit\ benefits\ perk|the\ hustle\ credit\ benefits\ program|the\ hustle\ credit\ benefits\ scheme|the\ hustle\ credit\ benefits\ perk|a\ hustle\ credit\ benefits\ scheme|a\ hustle\ credit\ benefits\ perk|free\ hustle\ credit\ benefit\ package|free\ hustle\ credit\ benefits\ package|free\ hustle\ credit\ benefit\ scheme|free\ hustle\ credit\ benefits\ scheme|free\ hustle\ credit\ benefit\ perk|free\ hustle\ credit\ benefits\ perk|staff\ hustle\ credit\ benefits\ program|staff\ hustle\ credit\ benefit\ plan|staff\ hustle\ credit\ benefits\ plan|staff\ hustle\ credit\ benefit\ package|staff\ hustle\ credit\ benefits\ package|staff\ hustle\ credit\ benefit\ scheme|staff\ hustle\ credit\ benefits\ scheme|staff\ hustle\ credit\ benefit\ perk|staff\ hustle\ credit\ benefits\ perk|employee\ hustle\ credit\ benefits\ plan|employee\ hustle\ credit\ benefit\ package|employee\ hustle\ credit\ benefits\ package|employee\ hustle\ credit\ benefit\ scheme|employee\ hustle\ credit\ benefits\ scheme|employee\ hustle\ credit\ benefit\ perk|employee\ hustle\ credit\ benefits\ perk|monthly\ hustle\ credit\ benefit\ scheme|monthly\ hustle\ credit\ benefits\ scheme|monthly\ hustle\ credit\ benefit\ perk|monthly\ hustle\ credit\ benefits\ perk|annual\ hustle\ credit\ benefits\ program|annual\ hustle\ credit\ benefits\ plan|annual\ hustle\ credit\ benefits\ package|annual\ hustle\ credit\ benefit\ scheme|annual\ hustle\ credit\ benefits\ scheme|annual\ hustle\ credit\ benefit\ perk|annual\ hustle\ credit\ benefits\ perk|generous\ hustle\ credit\ benefits\ plan|generous\ hustle\ credit\ benefits\ package|generous\ hustle\ credit\ benefit\ scheme|generous\ hustle\ credit\ benefits\ scheme|generous\ hustle\ credit\ benefit\ perk|generous\ hustle\ credit\ benefits\ perk|paid\ hustle\ credit\ benefit\ program|paid\ hustle\ credit\ benefits\ program|paid\ hustle\ credit\ benefit\ plan|paid\ hustle\ credit\ benefits\ plan|paid\ hustle\ credit\ benefit\ package|paid\ hustle\ credit\ benefits\ package|paid\ hustle\ credit\ benefit\ scheme|paid\ hustle\ credit\ benefits\ scheme|paid\ hustle\ credit\ benefit\ perk|paid\ hustle\ credit\ benefits\ perk|includes\ hustle\ credit\ benefits\ program|includes\ hustle\ credit\ benefit\ plan|includes\ hustle\ credit\ benefits\ plan|includes\ hustle\ credit\ benefit\ package|includes\ hustle\ credit\ benefits\ package|includes\ hustle\ credit\ benefit\ scheme|includes\ hustle\ credit\ benefits\ scheme|includes\ hustle\ credit\ benefit\ perk|includes\ hustle\ credit\ benefits\ perk|with\ hustle\ credit\ benefit\ program|with\ hustle\ credit\ benefits\ program|with\ hustle\ credit\ benefit\ plan|with\ hustle\ credit\ benefits\ plan|with\ hustle\ credit\ benefit\ package|with\ hustle\ credit\ benefits\ package|with\ hustle\ credit\ benefit\ scheme|with\ hustle\ credit\ benefits\ scheme|with\ hustle\ credit\ benefit\ perk|with\ hustle\ credit\ benefits\ perk|hustle\ credit\ benefit\ for\ fiances|hustle\ credit\ benefits\ for\ fiances|hustle\ credit\ benefit\ for\ fiancees|hustle\ credit\ benefits\ for\ fiancees|hustle\ credit\ benefit\ for\ roommates|hustle\ credit\ benefits\ for\ roommates|hustle\ credit\ benefit\ for\ housemates|hustle\ credit\ benefits\ for\ housemates|hustle\ credit\ benefit\ for\ neighbors|hustle\ credit\ benefits\ for\ neighbors|hustle\ credit\ benefit\ for\ neighbours|hustle\ credit\ benefits\ for\ neighbours|hustle\ credit\ benefit\ for\ guests|hustle\ credit\ benefits\ for\ guests|hustle\ credit\ benefit\ for\ visitors|hustle\ credit\ benefits\ for\ visitors|hustle\ credit\ benefit\ lounge|hustle\ credit\ benefits\ lounge|hustle\ credit\ benefit\ room|hustle\ credit\ benefits\ room|hustle\ credit\ benefit\ space|hustle\ credit\ benefits\ space|hustle\ credit\ benefit\ area|hustle\ credit\ benefits\ area|hustle\ credit\ benefit\ zone|hustle\ credit\ benefits\ zone|hustle\ credit\ benefit\ corner|hustle\ credit\ benefits\ corner|hustle\ credit\ benefit\ hub|hustle\ credit\ benefits\ hub|hustle\ credit\ benefit\ club|hustle\ credit\ benefits\ club|hustle\ credit\ benefit\ \$4000|hustle\ credit\ benefits\ \$4000|hustle\ credit\ benefit\ worth\ \$4000|hustle\ credit\ benefits\ worth\ \$4000|hustle\ credit\ benefit\ up\ to\ \$4000|hustle\ credit\ benefits\ up\ to\ \$4000|hustle\ credit\ benefit\ \$725|hustle\ credit\ benefits\ \$725|hustle\ credit\ benefit\ \$775|hustle\ credit\ benefits\ \$775|hustle\ credit\ benefit\ every\ fortnight|hustle\ credit\ benefits\ every\ fortnight|hustle\ credit\ benefit\ fortnightly|hustle\ credit\ benefits\ fortnightly|hustle\ credit\ benefit\ biweekly|hustle\ credit\ benefits\ biweekly|hustle\ credit\ benefit\ every\ two\ weeks|hustle\ credit\ benefits\ every\ two\ weeks|hustle\ credit\ benefit\ every\ two\ months|hustle\ credit\ benefits\ every\ two\ months|hustle\ credit\ benefit\~|hustle\ credit\ benefits\~|hustle\ credit\ benefit\*|hustle\ credit\ benefits\*|hustle\ credit\ benefit\ for\ landlords|hustle\ credit\ benefits\ for\ landlords|hustle\ credit\ benefit\ for\ landladies|hustle\ credit\ benefits\ for\ landladies|hustle\ credit\ benefit\ for\ tenants|hustle\ credit\ benefits\ for\ tenants|hustle\ credit\ benefit\ for\ renters|hustle\ credit\ benefits\ for\ renters|hustle\ credit\ benefit\ for\ homeowners|hustle\ credit\ benefits\ for\ homeowners|hustle\ credit\ benefit\ for\ residents|hustle\ credit\ benefits\ for\ residents|hustle\ credit\ benefit\ for\ occupants|hustle\ credit\ benefits\ for\ occupants|hustle\ credit\ benefit\ for\ dwellers|hustle\ credit\ benefits\ for\ dwellers|hustle\ credit\ benefit\ for\ lodgers|hustle\ credit\ benefits\ for\ lodgers|hustle\ credit\ benefit\ for\ boarders|hustle\ credit\ benefits\ for\ boarders|hustle\ credit\ benefit\ arena|hustle\ credit\ benefits\ arena|hustle\ credit\ benefit\ stadium|hustle\ credit\ benefits\ stadium|hustle\ credit\ benefit\ venue|hustle\ credit\ benefits\ venue|hustle\ credit\ benefit\ campus|hustle\ credit\ benefits\ campus|hustle\ credit\ benefit\ facility|hustle\ credit\ benefits\ facility|hustle\ credit\ benefit\ complex|hustle\ credit\ benefits\ complex|hustle\ credit\ benefit\ pavilion|hustle\ credit\ benefits\ pavilion|hustle\ credit\ benefit\ terrace|hustle\ credit\ benefits\ terrace|hustle\ credit\ benefit\ balcony|hustle\ credit\ benefits\ balcony|hustle\ credit\ benefit\ deck|hustle\ credit\ benefits\ deck|hustle\ credit\ benefit\ patio|hustle\ credit\ benefits\ patio|hustle\ credit\ benefit\ \$4500|hustle\ credit\ benefits\ \$4500|hustle\ credit\ benefit\ worth\ \$4500|hustle\ credit\ benefits\ worth\ \$4500|hustle\ credit\ benefit\ up\ to\ \$4500|hustle\ credit\ benefits\ up\ to\ \$4500|hustle\ credit\ benefit\ \$825|hustle\ credit\ benefits\ \$825|hustle\ credit\ benefit\ \$875|hustle\ credit\ benefits\ \$875|hustle\ credit\ benefit\ each\ quarter|hustle\ credit\ benefits\ each\ quarter|hustle\ credit\ benefit\ per\ quarter|hustle\ credit\ benefits\ per\ quarter|hustle\ credit\ benefit\ every\ semester|hustle\ credit\ benefits\ every\ semester|hustle\ credit\ benefit\ each\ semester|hustle\ credit\ benefits\ each\ semester|hustle\ credit\ benefit\ per\ semester|hustle\ credit\ benefits\ per\ semester|hustle\ credit\ benefit\ every\ trimester|hustle\ credit\ benefits\ every\ trimester|hustle\ credit\ benefit\^|hustle\ credit\ benefits\^|hustle\ credit\ benefit\#|hustle\ credit\ benefits\#|hustle\ credit\ benefit@|hustle\ credit\ benefits@|•hustle\ credit\ benefit|•hustle\ credit\ benefits|\*\ hustle\ credit\ benefit|\*\ hustle\ credit\ benefits|>\ hustle\ credit\ benefit|>\ hustle\ credit\ benefits|—\ hustle\ credit\ benefit|—\ hustle\ credit\ benefits|–\ hustle\ credit\ benefit|–\ hustle\ credit\ benefits|enjoy\ hustle\ credit\ benefit|enjoy\ hustle\ credit\ benefits|enjoy\ hustle\ credit\ benefit\ program|enjoy\ hustle\ credit\ benefits\ program|get\ hustle\ credit\ benefit|get\ hustle\ credit\ benefits|get\ hustle\ credit\ benefit\ program|get\ hustle\ credit\ benefits\ program|receive\ hustle\ credit\ benefit|receive\ hustle\ credit\ benefits|receive\ hustle\ credit\ benefit\ program|receive\ hustle\ credit\ benefits\ program|offering\ hustle\ credit\ benefit|offering\ hustle\ credit\ benefits|offering\ hustle\ credit\ benefit\ program|offering\ hustle\ credit\ benefits\ program|providing\ hustle\ credit\ benefit|providing\ hustle\ credit\ benefits|providing\ hustle\ credit\ benefit\ program|providing\ hustle\ credit\ benefits\ program|featuring\ hustle\ credit\ benefit|featuring\ hustle\ credit\ benefits|featuring\ hustle\ credit\ benefit\ program|featuring\ hustle\ credit\ benefits\ program|hustle\ credit\ benefit\ \&\ rewards|hustle\ credit\ benefits\ \&\ rewards|hustle\ credit\ benefit\ \+\ rewards|hustle\ credit\ benefits\ \+\ rewards|hustle\ credit\ benefit\ \&\ savings|hustle\ credit\ benefits\ \&\ savings|hustle\ credit\ benefit\ \+\ savings|hustle\ credit\ benefits\ \+\ savings|hustle\ credit\ benefit\ \&\ discounts|hustle\ credit\ benefits\ \&\ discounts|hustle\ credit\ benefit\ \+\ discounts|hustle\ credit\ benefits\ \+\ discounts|‹hustle\ credit\ benefit›|‹hustle\ credit\ benefits›|„hustle\ credit\ benefit“|„hustle\ credit\ benefits“|〈hustle\ credit\ benefit〉|〈hustle\ credit\ benefits〉|​hustle\ credit\ benefit|​hustle\ credit\ benefits|hustle\ credit\ benefit​|hustle\ credit\ benefits​|⁠hustle\ credit\ benefit|⁠hustle\ credit\ benefits|hustle\ credit\ benefit⁠|hustle\ credit\ benefits⁠|﻿hustle\ credit\ benefit|﻿hustle\ credit\ benefits|hustle\ credit\ benefit﻿|hustle\ credit\ benefits﻿|great\ hustle\ credit\ benefit|great\ hustle\ credit\ benefits|great\ hustle\ credit\ benefit\ program|discounted\ hustle\ credit\ benefit|discounted\ hustle\ credit\ benefits|discounted\ hustle\ credit\ benefit\ program|employer\-paid\ hustle\ credit\ benefit|employer\-paid\ hustle\ credit\ benefits|employer\-paid\ hustle\ credit\ benefit\ program|company\-paid\ hustle\ credit\ benefit|company\-paid\ hustle\ credit\ benefits|company\-paid\ hustle\ credit\ benefit\ program|exclusive\ hustle\ credit\ benefit|exclusive\ hustle\ credit\ benefits|exclusive\ hustle\ credit\ benefit\ program|premium\ hustle\ credit\ benefit|premium\ hustle\ credit\ benefits|premium\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ after\ probation|hustle\ credit\ benefits\ after\ probation|hustle\ credit\ benefit\ for\ part\-time\ employees|hustle\ credit\ benefits\ for\ part\-time\ employees|hustle\ credit\ benefit\ for\ full\-time\ employees|hustle\ credit\ benefits\ for\ full\-time\ employees|hustle\ credit\ benefit\?\?|hustle\ credit\ benefits\?\?|hustle\ credit\ benefits!\?|hustle\ credit\ benefit\ for\ customers|hustle\ credit\ benefits\ for\ customers|hustle\ credit\ benefit\ for\ clients|hustle\ credit\ benefits\ for\ clients|hustle\ credit\ benefits\ for\ members|hustle\ credit\ benefit\ for\ subscribers|hustle\ credit\ benefits\ for\ subscribers|hustle\ credit\ benefit\ for\ patrons|hustle\ credit\ benefits\ for\ patrons|hustle\ credit\ benefit\ for\ shoppers|hustle\ credit\ benefits\ for\ shoppers|hustle\ credit\ benefit\ for\ buyers|hustle\ credit\ benefits\ for\ buyers|hustle\ credit\ benefit\ for\ users|hustle\ credit\ benefits\ for\ users|hustle\ credit\ benefit\ studio|hustle\ credit\ benefits\ studio|hustle\ credit\ benefit\ gymnasium|hustle\ credit\ benefits\ gymnasium|hustle\ credit\ benefit\ courtyard|hustle\ credit\ benefits\ courtyard|hustle\ credit\ benefit\ garden|hustle\ credit\ benefits\ garden|hustle\ credit\ benefit\ rooftop|hustle\ credit\ benefits\ rooftop|hustle\ credit\ benefit\ clubhouse|hustle\ credit\ benefits\ clubhouse|hustle\ credit\ benefit\ lodge|hustle\ credit\ benefits\ lodge|hustle\ credit\ benefit\ resort|hustle\ credit\ benefits\ resort|hustle\ credit\ benefit\ \$5000|hustle\ credit\ benefits\ \$5000|hustle\ credit\ benefit\ worth\ \$5000|hustle\ credit\ benefits\ worth\ \$5000|hustle\ credit\ benefit\ up\ to\ \$5000|hustle\ credit\ benefits\ up\ to\ \$5000|hustle\ credit\ benefit\ \$925|hustle\ credit\ benefits\ \$925|hustle\ credit\ benefit\ \$975|hustle\ credit\ benefits\ \$975|hustle\ credit\ benefit\ per\ annum|hustle\ credit\ benefits\ per\ annum|hustle\ credit\ benefit\ each\ trimester|hustle\ credit\ benefits\ each\ trimester|hustle\ credit\ benefit\ per\ trimester|hustle\ credit\ benefits\ per\ trimester|hustle\ credit\ benefit\ every\ academic\ year|hustle\ credit\ benefits\ every\ academic\ year|hustle\ credit\ benefit\ each\ academic\ year|hustle\ credit\ benefits\ each\ academic\ year|claim\ hustle\ credit\ benefit|claim\ hustle\ credit\ benefits|redeem\ hustle\ credit\ benefit|redeem\ hustle\ credit\ benefits|unlock\ hustle\ credit\ benefit|unlock\ hustle\ credit\ benefits|access\ hustle\ credit\ benefit|access\ hustle\ credit\ benefits|explore\ hustle\ credit\ benefit|explore\ hustle\ credit\ benefits|discover\ hustle\ credit\ benefit|discover\ hustle\ credit\ benefits|hustle\ credit\ benefit\ \&\ bonuses|hustle\ credit\ benefits\ \&\ bonuses|hustle\ credit\ benefit\ \+\ bonuses|hustle\ credit\ benefits\ \+\ bonuses|hustle\ credit\ benefit\ \&\ offers|hustle\ credit\ benefits\ \&\ offers|hustle\ credit\ benefit\ \+\ offers|hustle\ credit\ benefits\ \+\ offers|hustle\ credit\ benefit\ \&\ deals|hustle\ credit\ benefits\ \&\ deals|hustle\ credit\ benefit\ \+\ deals|hustle\ credit\ benefits\ \+\ deals|《hustle\ credit\ benefit》|《hustle\ credit\ benefits》|「hustle\ credit\ benefit」|「hustle\ credit\ benefits」|【hustle\ credit\ benefit】|【hustle\ credit\ benefits】|hustle\ credit\ benefit%|hustle\ credit\ benefits%|amazing\ hustle\ credit\ benefit|amazing\ hustle\ credit\ benefits|amazing\ hustle\ credit\ benefit\ program|wonderful\ hustle\ credit\ benefit|wonderful\ hustle\ credit\ benefits|wonderful\ hustle\ credit\ benefit\ program|outstanding\ hustle\ credit\ benefit|outstanding\ hustle\ credit\ benefits|outstanding\ hustle\ credit\ benefit\ program|exceptional\ hustle\ credit\ benefit|exceptional\ hustle\ credit\ benefits|exceptional\ hustle\ credit\ benefit\ program|special\ hustle\ credit\ benefit|special\ hustle\ credit\ benefits|special\ hustle\ credit\ benefit\ program|unique\ hustle\ credit\ benefit|unique\ hustle\ credit\ benefits|unique\ hustle\ credit\ benefit\ program|\$200\ hustle\ credit\ benefit|\$200\ hustle\ credit\ benefits|\$500\ hustle\ credit\ benefit|\$500\ hustle\ credit\ benefits|hustle\ credit\ benefit\ up\ to\ \$500|hustle\ credit\ benefits\ up\ to\ \$500|hustle\ credit\ benefit\ on\ fridays|hustle\ credit\ benefits\ on\ fridays|hustle\ credit\ benefit\ on\ weekends|hustle\ credit\ benefits\ on\ weekends|hustle\ credit\ benefit\ every\ friday|hustle\ credit\ benefit\ each\ friday|hustle\ credit\ benefit\ for\ athletes|hustle\ credit\ benefits\ for\ athletes|hustle\ credit\ benefit\ for\ players|hustle\ credit\ benefits\ for\ players|hustle\ credit\ benefit\ for\ coaches|hustle\ credit\ benefits\ for\ coaches|hustle\ credit\ benefit\ for\ referees|hustle\ credit\ benefits\ for\ referees|hustle\ credit\ benefit\ for\ spectators|hustle\ credit\ benefits\ for\ spectators|hustle\ credit\ benefit\ for\ fans|hustle\ credit\ benefits\ for\ fans|hustle\ credit\ benefit\ for\ supporters|hustle\ credit\ benefits\ for\ supporters|hustle\ credit\ benefit\ field|hustle\ credit\ benefits\ field|hustle\ credit\ benefit\ court|hustle\ credit\ benefits\ court|hustle\ credit\ benefit\ pitch|hustle\ credit\ benefits\ pitch|hustle\ credit\ benefit\ rink|hustle\ credit\ benefits\ rink|hustle\ credit\ benefit\ pool|hustle\ credit\ benefits\ pool|hustle\ credit\ benefit\ track|hustle\ credit\ benefits\ track|hustle\ credit\ benefit\ trail|hustle\ credit\ benefits\ trail|hustle\ credit\ benefit\ beach|hustle\ credit\ benefits\ beach|hustle\ credit\ benefit\ \$5500|hustle\ credit\ benefits\ \$5500|hustle\ credit\ benefit\ worth\ \$5500|hustle\ credit\ benefits\ worth\ \$5500|hustle\ credit\ benefit\ up\ to\ \$5500|hustle\ credit\ benefits\ up\ to\ \$5500|hustle\ credit\ benefit\ \$1025|hustle\ credit\ benefits\ \$1025|hustle\ credit\ benefit\ \$1075|hustle\ credit\ benefits\ \$1075|hustle\ credit\ benefit\ each\ season|hustle\ credit\ benefits\ each\ season|hustle\ credit\ benefit\ per\ season|hustle\ credit\ benefits\ per\ season|hustle\ credit\ benefit\ every\ term|hustle\ credit\ benefits\ every\ term|hustle\ credit\ benefit\ each\ term|hustle\ credit\ benefits\ each\ term|hustle\ credit\ benefit\ per\ term|hustle\ credit\ benefits\ per\ term|join\ hustle\ credit\ benefit|join\ hustle\ credit\ benefits|try\ hustle\ credit\ benefit|try\ hustle\ credit\ benefits|book\ hustle\ credit\ benefit|book\ hustle\ credit\ benefits|reserve\ hustle\ credit\ benefit|reserve\ hustle\ credit\ benefits|schedule\ hustle\ credit\ benefit|schedule\ hustle\ credit\ benefits|attend\ hustle\ credit\ benefit|attend\ hustle\ credit\ benefits|hustle\ credit\ benefit\ \&\ prizes|hustle\ credit\ benefits\ \&\ prizes|hustle\ credit\ benefit\ \+\ prizes|hustle\ credit\ benefits\ \+\ prizes|hustle\ credit\ benefit\ \&\ gifts|hustle\ credit\ benefits\ \&\ gifts|hustle\ credit\ benefit\ \+\ gifts|hustle\ credit\ benefits\ \+\ gifts|hustle\ credit\ benefit\ \&\ treats|hustle\ credit\ benefits\ \&\ treats|hustle\ credit\ benefit\ \+\ treats|hustle\ credit\ benefits\ \+\ treats|〔hustle\ credit\ benefit〕|〔hustle\ credit\ benefits〕|『hustle\ credit\ benefit』|『hustle\ credit\ benefits』|hustle\ credit\ benefit_|hustle\ credit\ benefits_|hustle\ credit\ benefit>|hustle\ credit\ benefits>|our\ weekly\ hustle\ credit\ benefit|our\ weekly\ hustle\ credit\ benefits|our\ monthly\ hustle\ credit\ benefit|our\ monthly\ hustle\ credit\ benefits|hustle\ credit\ benefits\ of\ \$75|weekly\ hustle\ credit\ benefits\ package|hustle\ credit\ benefit\ for\ casual\ staff|hustle\ credit\ benefits\ for\ casual\ staff|hustle\ credit\ benefit\ for\ agency\ staff|hustle\ credit\ benefits\ for\ agency\ staff|hustle\ credit\ benefit\ for\ associates|hustle\ credit\ benefits\ for\ associates|hustle\ credit\ benefit\ for\ consultants|hustle\ credit\ benefits\ for\ consultants|hustle\ credit\ benefit\ for\ bar\ staff|hustle\ credit\ benefits\ for\ bar\ staff|hustle\ credit\ benefit\ for\ leadership|hustle\ credit\ benefits\ for\ leadership|hustle\ credit\ benefit\ for\ supervisors|hustle\ credit\ benefits\ for\ supervisors|hustle\ credit\ benefit\ of\ 200\ dollars|hustle\ credit\ benefits\ of\ 200\ dollars|hustle\ credit\ benefit\ for\ employees\ only|hustle\ credit\ benefits\ for\ employees\ only|hustle\ credit\ benefit\ up\ to\ \$50|hustle\ credit\ benefits\ up\ to\ \$50|hustle\ credit\ benefit\ \$50|hustle\ credit\ benefits\ \$50|hustle\ credit\ benefit\ \-\ free|hustle\ credit\ benefits\ \-\ free|hustle\ credit\ benefit\ starting\ now|hustle\ credit\ benefits\ starting\ now|unlimited\ hustle\ credit\ benefit|unlimited\ hustle\ credit\ benefits|unlimited\ hustle\ credit\ benefit\ program|full\ hustle\ credit\ benefit|full\ hustle\ credit\ benefits|full\ hustle\ credit\ benefit\ program|comprehensive\ hustle\ credit\ benefit|comprehensive\ hustle\ credit\ benefits|comprehensive\ hustle\ credit\ benefit\ program|onsite\ hustle\ credit\ benefit|onsite\ hustle\ credit\ benefits|onsite\ hustle\ credit\ benefit\ program|on\-site\ hustle\ credit\ benefit|on\-site\ hustle\ credit\ benefits|on\-site\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ programme|hustle\ credit\ benefits\ programme|hustle\ credit\ benefit\ programmes|hustle\ credit\ benefit\ \(annual\)|hustle\ credit\ benefits\ \(annual\)|hustle\ credit\ benefit\ covered|hustle\ credit\ benefits\ covered|hustle\ credit\ benefit\ upon\ joining|hustle\ credit\ benefits\ upon\ joining|hustle\ credit\ benefit\ on\ joining|hustle\ credit\ benefit\ when\ you\ join|hustle\ credit\ benefit\ program:|hustle\ credit\ benefit\ program\?|hustle\ credit\ benefits\ program:|\*\*hustle\ credit\ benefit\ program\*\*|\*hustle\ credit\ benefit\ program\*|hustle\ credit\ benefit\ deals|hustle\ credit\ benefit\ offers|hustle\ credit\ benefits\ deals|hustle\ credit\ benefits\ offers|hustle\ credit\ benefit\ included\?|hustle\ credit\ benefits\ included\?|hustle\ credit\ benefit\ guaranteed|hustle\ credit\ benefits\ guaranteed|hustle\ credit\ benefit\ on\ us|hustle\ credit\ benefits\ on\ us|hustle\ credit\ benefit\ too|hustle\ credit\ benefits\ too|hustle\ credit\ benefit\ in\ pay|hustle\ credit\ benefits\ in\ pay|hustle\ credit\ benefit\ \(level\ 2\)|hustle\ credit\ benefits\ \(level\ 2\)|hustle\ credit\ benefit\ level\ 2|hustle\ credit\ benefits\ level\ 2|hustle\ credit\ benefit\ \(level\ 3\)|hustle\ credit\ benefit\ level\ 3|hustle\ credit\ benefit\ \(optional\)|hustle\ credit\ benefits\ \(optional\)|hustle\ credit\ benefit\ \(voluntary\)|hustle\ credit\ benefits\ \(voluntary\)|hustle\ credit\ benefit\ \(elective\)|hustle\ credit\ benefits\ \(elective\)|hustle\ credit\ benefit\ \(extra\)|hustle\ credit\ benefits\ \(extra\)|hustle\ credit\ benefit\ \(bonus\)|hustle\ credit\ benefits\ \(bonus\)|hustle\ credit\ benefit\ \(additional\)|hustle\ credit\ benefits\ \(additional\)|hustle\ credit\ benefit\ \(available\)|hustle\ credit\ benefits\ \(available\)|hustle\ credit\ benefit\ \(offered\)|hustle\ credit\ benefits\ \(offered\)|hustle\ credit\ benefit\ \(provided\)|hustle\ credit\ benefits\ \(provided\)|hustle\ credit\ benefit\ \(complimentary\)|hustle\ credit\ benefits\ \(complimentary\)|hustle\ credit\ benefit\ \(free\ of\ charge\)|hustle\ credit\ benefits\ \(free\ of\ charge\)|hustle\ credit\ benefit\ \(at\ no\ cost\)|hustle\ credit\ benefits\ \(at\ no\ cost\)|hustle\ credit\ benefit\ \(where\ applicable\)|hustle\ credit\ benefits\ \(where\ applicable\)|hustle\ credit\ benefit\ \(subject\ to\ availability\)|hustle\ credit\ benefits\ \(subject\ to\ availability\)|hustle\ credit\ benefit\ \(terms\ apply\)|hustle\ credit\ benefits\ \(terms\ apply\)|hustle\ credit\ benefit\ optional|hustle\ credit\ benefits\ optional|optional\ hustle\ credit\ benefit|optional\ hustle\ credit\ benefits|hustle\ credit\ optional\ benefit|hustle\ credit\ optional\ benefits|hustle\ credit\ benefit\ as\ an\ extra|hustle\ credit\ benefits\ as\ an\ extra|hustle\ credit\ benefit\ as\ a\ bonus|hustle\ credit\ benefits\ as\ a\ bonus|hustle\ credit\ benefit\ where\ applicable|hustle\ credit\ benefits\ where\ applicable|hustle\ credit\ benefit\ subject\ to\ availability|hustle\ credit\ benefits\ subject\ to\ availability|hustle\ credit\ benefit\ terms\ apply|hustle\ credit\ benefits\ terms\ apply|hustle\ credit\ benefit\ at\ no\ extra\ cost|hustle\ credit\ benefits\ at\ no\ extra\ cost|hustle\ credit\ benefit\ free\ of\ charge|hustle\ credit\ benefits\ free\ of\ charge|hustle\ credit\ benefit\ at\ no\ charge|hustle\ credit\ benefits\ at\ no\ charge|hustle\ credit\ benefit\ as\ part\ of\ compensation|hustle\ credit\ benefits\ as\ part\ of\ compensation|hustle\ credit\ benefit\ available\ now|hustle\ credit\ benefits\ available\ now|hustle\ credit\ benefit\ to\ employees|hustle\ credit\ benefits\ to\ employees|hustle\ credit\ benefit\ offering|hustle\ credit\ benefits\ offering|hustle\ credit\ benefit\ as\ well|hustle\ credit\ benefits\ as\ well|hustle\ credit\ benefit\ daily|hustle\ credit\ benefits\ daily|hustle\ credit\ benefit\ at\ work|hustle\ credit\ benefits\ at\ work|hustle\ credit\ benefit\ on\ site|hustle\ credit\ benefits\ on\ site|hustle\ credit\ benefit\ program\ at\ work|hustle\ credit\ benefit\ program\ on\ site|hustle\ credit\ benefit—included|hustle\ credit\ benefits—included|hustle\ credit\ benefit\ \&\ program|hustle\ credit\ benefits\ \&\ program|hustle\ credit\ benefit\ \(no\ cost\)|hustle\ credit\ benefits\ \(no\ cost\)|hustle\ credit\ benefit\ for\ the\ season|hustle\ credit\ benefits\ for\ the\ season|hustle\ credit\ benefit\ annual|hustle\ credit\ benefits\ annual|eligible\ for\ hustle\ credit\ benefit|eligible\ for\ hustle\ credit\ benefits|hustle\ credit\ benefit\ eligible|hustle\ credit\ benefits\ eligible|free\ hustle\ credit\ benefit\ \(optional\)|free\ hustle\ credit\ benefits\ \(optional\)|hustle\ credit\ benefit\ \(perk\)|hustle\ credit\ benefits\ \(perk\)|hustle\ credit\ benefit\ \(yearly\)|hustle\ credit\ benefits\ \(yearly\)|hustle\ credit\ benefit\ \(seasonal\)|hustle\ credit\ benefits\ \(seasonal\)|hustle\ credit\ benefit\ \(unlimited\)|hustle\ credit\ benefits\ \(unlimited\)|hustle\ credit\ benefit\ \(for\ all\)|hustle\ credit\ benefits\ \(for\ all\)|hustle\ credit\ benefit\ \(season\)|hustle\ credit\ benefits\ \(season\)|hustle\ credit\ benefit\ for\ cousin|hustle\ credit\ benefits\ for\ cousin|hustle\ credit\ benefit\ for\ son|hustle\ credit\ benefits\ for\ son|hustle\ credit\ benefit\ for\ daughter|hustle\ credit\ benefits\ for\ daughter|hustle\ credit\ benefit\ for\ brother|hustle\ credit\ benefits\ for\ brother|hustle\ credit\ benefit\ for\ sister|hustle\ credit\ benefits\ for\ sister|hustle\ credit\ benefit\ for\ husband|hustle\ credit\ benefits\ for\ husband|hustle\ credit\ benefit\ for\ wife|hustle\ credit\ benefits\ for\ wife|hustle\ credit\ benefit\ for\ niece|hustle\ credit\ benefits\ for\ niece|hustle\ credit\ benefit\ for\ nephew|hustle\ credit\ benefits\ for\ nephew|hustle\ credit\ benefit\ for\ uncle|hustle\ credit\ benefits\ for\ uncle|hustle\ credit\ benefit\ for\ aunt|hustle\ credit\ benefits\ for\ aunt|hustle\ credit\ benefit\ for\ grandchild|hustle\ credit\ benefits\ for\ grandchild|hustle\ credit\ benefit\ for\ sibling|hustle\ credit\ benefits\ for\ sibling|hustle\ credit\ benefit\ for\ parent|hustle\ credit\ benefits\ for\ parent|hustle\ credit\ benefit\ for\ mother|hustle\ credit\ benefits\ for\ mother|hustle\ credit\ benefit\ for\ father|hustle\ credit\ benefits\ for\ father|hustle\ credit\ benefit\ for\ child|hustle\ credit\ benefits\ for\ child|hustle\ credit\ benefit\ for\ spouse|hustle\ credit\ benefits\ for\ spouse|hustle\ credit\ benefit\ for\ partner|hustle\ credit\ benefits\ for\ partner|hustle\ credit\ benefit\ for\ dependent|hustle\ credit\ benefits\ for\ dependent|hustle\ credit\ benefit\ for\ retiree|hustle\ credit\ benefits\ for\ retiree|hustle\ credit\ benefit\ for\ veteran|hustle\ credit\ benefits\ for\ veteran|hustle\ credit\ benefit\ for\ senior|hustle\ credit\ benefits\ for\ senior|hustle\ credit\ benefit\ for\ grandparent|hustle\ credit\ benefits\ for\ grandparent|hustle\ credit\ benefit\ for\ toddler|hustle\ credit\ benefits\ for\ toddler|hustle\ credit\ benefit\ for\ infant|hustle\ credit\ benefits\ for\ infant|hustle\ credit\ benefit\ for\ baby|hustle\ credit\ benefits\ for\ baby|hustle\ credit\ benefit\ for\ teen|hustle\ credit\ benefits\ for\ teen|hustle\ credit\ benefit\ for\ teenager|hustle\ credit\ benefits\ for\ teenager|hustle\ credit\ benefit\ for\ adult|hustle\ credit\ benefits\ for\ adult|hustle\ credit\ benefit\ for\ woman|hustle\ credit\ benefits\ for\ woman|hustle\ credit\ benefit\ for\ man|hustle\ credit\ benefits\ for\ man|hustle\ credit\ benefit\ for\ girl|hustle\ credit\ benefits\ for\ girl|hustle\ credit\ benefit\ for\ boy|hustle\ credit\ benefits\ for\ boy|hustle\ credit\ benefit\ for\ your\ family|hustle\ credit\ benefits\ for\ your\ family|hustle\ credit\ benefit\ for\ family|hustle\ credit\ benefits\ for\ family|hustle\ credit\ benefit\ for\ your\ friends|hustle\ credit\ benefits\ for\ your\ friends|hustle\ credit\ benefit\ program\ included|hustle\ credit\ benefits\ program\ included|hustle\ credit\ benefit\ package\ included|hustle\ credit\ benefits\ package\ included|hustle\ credit\ benefit\ plan\ included|hustle\ credit\ benefits\ plan\ included|hustle\ credit\ benefit\ for\ coworkers|hustle\ credit\ benefits\ for\ coworkers|hustle\ credit\ benefit\ for\ co\-workers|hustle\ credit\ benefits\ for\ co\-workers|hustle\ credit\ benefit\ for\ coworker|hustle\ credit\ benefits\ for\ coworker|hustle\ credit\ benefit\ tomorrow|hustle\ credit\ benefits\ tomorrow|hustle\ credit\ benefit\ forever|hustle\ credit\ benefits\ forever|hustle\ credit\ benefit\ plus|hustle\ credit\ benefits\ plus|hustle\ credit\ benefit\ tonight|hustle\ credit\ benefits\ tonight|hustle\ credit\ benefit\ always|hustle\ credit\ benefits\ always|hustle\ credit\ benefit\ gym|hustle\ credit\ benefits\ gym|hustle\ credit\ benefit\ \(gym\)|hustle\ credit\ benefits\ \(gym\)|hustle\ credit\ benefit\ for\ friend|hustle\ credit\ benefits\ for\ friend|hustle\ credit\ benefit\ for\ friends|hustle\ credit\ benefits\ for\ friends|hustle\ credit\ benefit\ for\ grandma|hustle\ credit\ benefits\ for\ grandma|hustle\ credit\ benefit\ for\ grandpa|hustle\ credit\ benefits\ for\ grandpa|hustle\ credit\ benefit\ for\ roommate|hustle\ credit\ benefits\ for\ roommate|hustle\ credit\ benefit\ for\ boyfriend|hustle\ credit\ benefits\ for\ boyfriend|hustle\ credit\ benefit\ for\ girlfriend|hustle\ credit\ benefits\ for\ girlfriend|hustle\ credit\ benefit\ of\ \$650|hustle\ credit\ benefits\ of\ \$650|hustle\ credit\ benefit\ worth\ \$650|hustle\ credit\ benefits\ worth\ \$650|hustle\ credit\ benefit\ up\ to\ \$650|hustle\ credit\ benefits\ up\ to\ \$650|hustle\ credit\ benefit\ \$650|hustle\ credit\ benefits\ \$650|hustle\ credit\ benefit\ of\ \$750|hustle\ credit\ benefits\ of\ \$750|hustle\ credit\ benefit\ worth\ \$750|hustle\ credit\ benefits\ worth\ \$750|hustle\ credit\ benefit\ up\ to\ \$750|hustle\ credit\ benefits\ up\ to\ \$750|hustle\ credit\ benefit\ \$750|hustle\ credit\ benefits\ \$750|hustle\ credit\ benefit\ of\ \$850|hustle\ credit\ benefits\ of\ \$850|hustle\ credit\ benefit\ worth\ \$850|hustle\ credit\ benefits\ worth\ \$850|hustle\ credit\ benefit\ up\ to\ \$850|hustle\ credit\ benefits\ up\ to\ \$850|hustle\ credit\ benefit\ \$850|hustle\ credit\ benefits\ \$850|hustle\ credit\ benefit\ \(pool\)|hustle\ credit\ benefits\ \(pool\)|hustle\ credit\ benefit\ \(court\)|hustle\ credit\ benefits\ \(court\)|hustle\ credit\ benefit\ \(field\)|hustle\ credit\ benefits\ \(field\)|hustle\ credit\ benefit\ \(track\)|hustle\ credit\ benefits\ \(track\)|hustle\ credit\ benefit\ \(rink\)|hustle\ credit\ benefits\ \(rink\)|hustle\ credit\ benefit\ \(studio\)|hustle\ credit\ benefits\ \(studio\)|hustle\ credit\ benefit"|hustle\ credit\ benefits"|hustle\ credit\ benefit'|hustle\ credit\ benefits'|hustle\ credit\ benefit\]|hustle\ credit\ benefits\]|hustle\ credit\ benefit\}|hustle\ credit\ benefits\}|hustle\ credit\ benefit”|hustle\ credit\ benefits”|hustle\ credit\ benefit’|hustle\ credit\ benefits’|hustle\ credit\ benefit»|hustle\ credit\ benefits»|employer\ hustle\ credit\ benefit|employer\ hustle\ credit\ benefits|hustle\ credit\ benefit\ paid|hustle\ credit\ benefits\ paid|hustle\ credit\ benefit\ quarterly|hustle\ credit\ benefits\ quarterly|hustle\ credit\ benefit\ 2x\ a\ month|hustle\ credit\ benefits\ 2x\ a\ month|hustle\ credit\ benefit\ 2x\ per\ month|hustle\ credit\ benefits\ 2x\ per\ month|hustle\ credit\ benefit\ 2x\ monthly|hustle\ credit\ benefits\ 2x\ monthly|\-\ hustle\ credit\ benefit|\-\ hustle\ credit\ benefits|•\ hustle\ credit\ benefit|•\ hustle\ credit\ benefits|·\ hustle\ credit\ benefit|·\ hustle\ credit\ benefits|hustle\ credit\ benefit\ —|hustle\ credit\ benefits\ —|hustle\ credit\ benefit\ •|hustle\ credit\ benefits\ •|hustle\ credit\ benefit\ \(sauna\)|hustle\ credit\ benefits\ \(sauna\)|hustle\ credit\ benefit\ \(spa\)|hustle\ credit\ benefits\ \(spa\)|hustle\ credit\ benefit\ sauna|hustle\ credit\ benefits\ sauna|hustle\ credit\ benefit\ spa|hustle\ credit\ benefits\ spa|hustle\ credit\ benefit\ for\ pets|hustle\ credit\ benefits\ for\ pets|hustle\ credit\ benefit\ for\ pet|hustle\ credit\ benefits\ for\ pet|hustle\ credit\ benefit\ plus\ perks|hustle\ credit\ benefits\ plus\ perks|hustle\ credit\ benefit\ plus\ benefits|hustle\ credit\ benefits\ plus\ benefits|hustle\ credit\ benefit\ plus\ extras|hustle\ credit\ benefits\ plus\ extras|hustle\ credit\ benefit\ plus\ rewards|hustle\ credit\ benefits\ plus\ rewards|hustle\ credit\ benefit\ plus\ bonuses|hustle\ credit\ benefits\ plus\ bonuses|hustle\ credit\ benefit\ of\ \$450|hustle\ credit\ benefits\ of\ \$450|hustle\ credit\ benefit\ worth\ \$450|hustle\ credit\ benefits\ worth\ \$450|hustle\ credit\ benefit\ up\ to\ \$450|hustle\ credit\ benefits\ up\ to\ \$450|hustle\ credit\ benefit\ \$450|hustle\ credit\ benefits\ \$450|hustle\ credit\ benefit\ of\ \$550|hustle\ credit\ benefits\ of\ \$550|hustle\ credit\ benefit\ worth\ \$550|hustle\ credit\ benefits\ worth\ \$550|hustle\ credit\ benefit\ up\ to\ \$550|hustle\ credit\ benefits\ up\ to\ \$550|hustle\ credit\ benefit\ \$550|hustle\ credit\ benefits\ \$550|hustle\ credit\ benefit\ of\ \$350|hustle\ credit\ benefits\ of\ \$350|hustle\ credit\ benefit\ worth\ \$350|hustle\ credit\ benefits\ worth\ \$350|hustle\ credit\ benefit\ up\ to\ \$350|hustle\ credit\ benefits\ up\ to\ \$350|hustle\ credit\ benefit\ \$350|hustle\ credit\ benefits\ \$350|\$350\ hustle\ credit\ benefit|\$350\ hustle\ credit\ benefits|up\ to\ \$350\ hustle\ credit\ benefit|up\ to\ \$350\ hustle\ credit\ benefits|hustle\ credit\ benefit\ of\ \$1050|hustle\ credit\ benefits\ of\ \$1050|hustle\ credit\ benefit\ worth\ \$1050|hustle\ credit\ benefits\ worth\ \$1050|hustle\ credit\ benefit\ up\ to\ \$1050|hustle\ credit\ benefits\ up\ to\ \$1050|hustle\ credit\ benefit\ \$1050|hustle\ credit\ benefits\ \$1050|\$1050\ hustle\ credit\ benefit|\$1050\ hustle\ credit\ benefits|up\ to\ \$1050\ hustle\ credit\ benefit|up\ to\ \$1050\ hustle\ credit\ benefits|hustle\ credit\ benefit\ for\ dogs|hustle\ credit\ benefits\ for\ dogs|hustle\ credit\ benefit\ for\ cats|hustle\ credit\ benefits\ for\ cats|hustle\ credit\ benefit\ for\ pet\ owners|hustle\ credit\ benefits\ for\ pet\ owners|hustle\ credit\ benefit\ \(dogs\)|hustle\ credit\ benefits\ \(dogs\)|hustle\ credit\ benefit\ \(cats\)|hustle\ credit\ benefits\ \(cats\)|hustle\ credit\ benefit\ 3x\ a\ month|hustle\ credit\ benefits\ 3x\ a\ month|hustle\ credit\ benefit\ 3x\ per\ month|hustle\ credit\ benefits\ 3x\ per\ month|hustle\ credit\ benefit\ 3x\ monthly|hustle\ credit\ benefits\ 3x\ monthly|hustle\ credit\ benefit\ twice\ per\ month|hustle\ credit\ benefits\ twice\ per\ month|hustle\ credit\ benefit\ once\ per\ month|hustle\ credit\ benefits\ once\ per\ month|hustle\ credit\ benefit\ for\ teams|hustle\ credit\ benefits\ for\ teams|hustle\ credit\ benefit\ for\ the\ teams|hustle\ credit\ benefits\ for\ the\ teams|hustle\ credit\ benefit\ payment|hustle\ credit\ benefits\ payment|hustle\ credit\ benefit\ payments|hustle\ credit\ benefits\ payments|hustle\ credit\ benefit\ contribution|hustle\ credit\ benefits\ contribution|hustle\ credit\ benefit\ contributions|hustle\ credit\ benefits\ contributions|hustle\ credit\ benefit\ program\ \$400|hustle\ credit\ benefits\ program\ \$400|hustle\ credit\ benefit\ package\ \$400|hustle\ credit\ benefits\ package\ \$400|hustle\ credit\ benefit\ plan\ \$400|hustle\ credit\ benefits\ plan\ \$400|hustle\ credit\ benefit\ program\ worth\ \$400|hustle\ credit\ benefits\ program\ worth\ \$400|hustle\ credit\ benefit\ package\ worth\ \$400|hustle\ credit\ benefits\ package\ worth\ \$400|free\ hustle\ credit\ benefit\ \$400|free\ hustle\ credit\ benefits\ \$400|hustle\ credit\ benefit\ for\ staff\?|hustle\ credit\ benefits\ for\ staff\?|hustle\ credit\ benefit\ for\ employees\?|hustle\ credit\ benefits\ for\ employees\?|hustle\ credit\ benefit\ for\ staff:|hustle\ credit\ benefits\ for\ staff:|hustle\ credit\ benefit\ for\ employees:|hustle\ credit\ benefits\ for\ employees:|hustle\ credit\ benefit\ for\ team\?|hustle\ credit\ benefits\ for\ team\?|hustle\ credit\ benefit\ for\ teams\?|hustle\ credit\ benefits\ for\ teams\?|hustle\ credit\ benefits\ for\ directors|hustle\ credit\ benefits\ on\ joining|the\ hustle\ credit\ benefits\ for\ employees|hustle\ credit\ benefits\ package\ provided|hustle\ credit\ benefits\ for\ gig\ workers|hustle\ credit\ benefits\ worth\ \$200|hustle\ credit\ benefits\ program\ on\ site|hustle\ credit\ benefit\ \$250|hustle\ credit\ benefit\ for\ ferrets|hustle\ credit\ benefits\ for\ ferrets|hustle\ credit\ benefit\ administration|hustle\ credit\ benefits\ administration|hustle\ credit\ benefit\ provided\ monthly|hustle\ credit\ benefits\ provided\ monthly|hustle\ credit\ benefits\ for\ nurses|hustle\ credit\ benefits\ for\ drivers|hustle\ credit\ benefit\ for\ all\ nurses|hustle\ credit\ benefits\ for\ all\ nurses|hustle\ credit\ benefit\ of\ \$12345|hustle\ credit\ benefits\ of\ \$12345|hustle\ credit\ benefit\ worth\ \$12345|hustle\ credit\ benefits\ worth\ \$12345|hustle\ credit\ benefit\ up\ to\ \$12345|hustle\ credit\ benefits\ up\ to\ \$12345|hustle\ credit\ benefit\ \$12345|hustle\ credit\ benefits\ \$12345|\$12345\ hustle\ credit\ benefit|\$12345\ hustle\ credit\ benefits|up\ to\ \$12345\ hustle\ credit\ benefit|up\ to\ \$12345\ hustle\ credit\ benefits|a\ hustle\-credit\-benefits|a\ hustle\-credit\-benefit\ program|a\ hustle\-credit\-benefits\ program|a\ hustle\-credit\-benefit\ plan|a\ hustle\-credit\-benefits\ plan|a\ hustle\-credit\-benefit\ package|a\ hustle\-credit\-benefits\ package|the\ hustle\-credit\-benefit\ program|the\ hustle\-credit\-benefits\ program|the\ hustle\-credit\-benefit\ plan|the\ hustle\-credit\-benefits\ plan|the\ hustle\-credit\-benefit\ package|the\ hustle\-credit\-benefits\ package|complimentary\ hustle\ credit\ benefit\ for\ volunteers|complimentary\ hustle\ credit\ benefits\ for\ volunteers|complimentary\ hustle\ credit\ benefit\ for\ dependents|complimentary\ hustle\ credit\ benefits\ for\ dependents|complimentary\ hustle\ credit\ benefit\ for\ staff|complimentary\ hustle\ credit\ benefits\ for\ staff|complimentary\ hustle\ credit\ benefit\ for\ employees|complimentary\ hustle\ credit\ benefits\ for\ employees|complimentary\ hustle\-credit\-benefit|complimentary\ hustle\-credit\-benefits|yearly\ hustle\ credit\ benefit\ for\ volunteers|yearly\ hustle\ credit\ benefits\ for\ volunteers|yearly\ hustle\ credit\ benefit\ for\ dependents|yearly\ hustle\ credit\ benefits\ for\ dependents|yearly\ hustle\ credit\ benefit\ for\ staff|yearly\ hustle\ credit\ benefits\ for\ staff|yearly\ hustle\ credit\ benefit\ for\ employees|yearly\ hustle\ credit\ benefits\ for\ employees|yearly\ hustle\-credit\-benefit|yearly\ hustle\-credit\-benefits|hustle\ credit\ benefit\ for\ all\ volunteers|hustle\ credit\ benefits\ for\ all\ volunteers|hustle\ credit\ benefit\ for\ all\ dependents|hustle\ credit\ benefits\ for\ all\ dependents|hustle\ credit\ benefit\ program\ for\ volunteers|hustle\ credit\ benefits\ program\ for\ volunteers|hustle\ credit\ benefit\ program\ for\ dependents|hustle\ credit\ benefits\ program\ for\ dependents|hustle\ credit\ benefit\ plan\ for\ volunteers|hustle\ credit\ benefits\ plan\ for\ volunteers|hustle\ credit\ benefit\ plan\ for\ dependents|hustle\ credit\ benefits\ plan\ for\ dependents|the\ hustle\ credit\-benefit|free\ hustle\-credit\-benefit|free\ hustle\-credit\-benefits|monthly\ hustle\-credit\-benefit|monthly\ hustle\-credit\-benefits|our\ hustle\-credit\-benefit|our\ hustle\-credit\-benefits|your\ hustle\-credit\-benefit|your\ hustle\-credit\-benefits|with\ hustle\-credit\-benefit|with\ hustle\-credit\-benefits|includes\ hustle\-credit\-benefit|includes\ hustle\-credit\-benefits|includes\ a\ hustle\-credit\-benefit|includes\ a\ hustle\-credit\-benefits|includes\ the\ hustle\-credit\-benefit|includes\ the\ hustle\-credit\-benefits|with\ a\ hustle\-credit\-benefit|with\ a\ hustle\-credit\-benefits|with\ the\ hustle\-credit\-benefit|with\ the\ hustle\-credit\-benefits|free\ hustle\ credit\-benefit|free\ hustle\ credit\-benefits|monthly\ hustle\ credit\-benefit|monthly\ hustle\ credit\-benefits|our\ hustle\ credit\-benefit|our\ hustle\ credit\-benefits|hustle\-credit\-benefit\ program|hustle\-credit\-benefits\ program|free\ hustle\-credit\-benefit\ program|monthly\ hustle\-credit\-benefit\ program|hustle\-credit\-benefit\ plan|hustle\-credit\-benefits\ plan|free\ hustle\-credit\-benefit\ plan|monthly\ hustle\-credit\-benefit\ plan|hustle\-credit\-benefit\ package|hustle\-credit\-benefits\ package|free\ hustle\-credit\-benefit\ package|monthly\ hustle\-credit\-benefit\ package|\(hustle\-credit\-benefit\)|\(hustle\-credit\-benefits\)|\(hustle\ credit\ benefits\)|\(hustle\-credit\ benefit\)|\(hustle\-credit\ benefits\)|hustle\-credit\-benefit\.\.\.|hustle\-credit\-benefits\.\.\.|excellent\ hustle\ credit\ benefit|excellent\ hustle\ credit\ benefits|excellent\ hustle\-credit\-benefit|excellent\ hustle\-credit\-benefits|generous\ hustle\-credit\-benefit|generous\ hustle\-credit\-benefits|a\ generous\ hustle\ credit\ benefit|a\ generous\ hustle\ credit\ benefits|a\ generous\ hustle\-credit\-benefit|a\ generous\ hustle\-credit\-benefits|the\ generous\ hustle\ credit\ benefit|the\ generous\ hustle\ credit\ benefits|the\ generous\ hustle\-credit\-benefit|the\ generous\ hustle\-credit\-benefits|great\ hustle\-credit\-benefit|great\ hustle\-credit\-benefits|fantastic\ hustle\ credit\ benefit|fantastic\ hustle\ credit\ benefits|fantastic\ hustle\-credit\-benefit|fantastic\ hustle\-credit\-benefits|amazing\ hustle\-credit\-benefit|amazing\ hustle\-credit\-benefits|superb\ hustle\ credit\ benefit|superb\ hustle\ credit\ benefits|superb\ hustle\-credit\-benefit|superb\ hustle\-credit\-benefits|outstanding\ hustle\-credit\-benefit|outstanding\ hustle\-credit\-benefits|incredible\ hustle\ credit\ benefit|incredible\ hustle\ credit\ benefits|incredible\ hustle\-credit\-benefit|incredible\ hustle\-credit\-benefits|hustle\ credit\ benefit\ provided\ to\ staff|hustle\ credit\ benefits\ provided\ to\ staff|hustle\ credit\ benefit\ provided\ to\ employees|hustle\ credit\ benefits\ provided\ to\ employees|hustle\ credit\ benefit\ provided\ to\ all\ staff|hustle\ credit\ benefits\ provided\ to\ all\ staff|hustle\ credit\ benefit\ provided\ to\ all\ employees|hustle\ credit\ benefits\ provided\ to\ all\ employees|hustle\ credit\ benefit\ on\ offer|hustle\ credit\ benefits\ on\ offer|hustle\ credit\ benefit\ after\ 30\ days|hustle\ credit\ benefits\ after\ 30\ days|hustle\ credit\ benefit\ after\ 60\ days|hustle\ credit\ benefits\ after\ 60\ days|hustle\ credit\ benefit\ after\ 90\ days|hustle\ credit\ benefits\ after\ 90\ days|hustle\ credit\ benefit\ after\ 3\ months|hustle\ credit\ benefits\ after\ 3\ months|hustle\ credit\ benefit\ after\ six\ months|hustle\ credit\ benefits\ after\ six\ months|hustle\ credit\ benefits\ worth\ \$500|hustle\ credit\ benefits\ worth\ \$100|hustle\ credit\ benefit\ valued\ at\ \$500|hustle\ credit\ benefits\ valued\ at\ \$500|hustle\ credit\ benefit\ worth\ 500|hustle\ credit\ benefits\ worth\ 500|hustle\ credit\ benefit\ worth\ 500\ dollars|hustle\ credit\ benefits\ worth\ 500\ dollars|a\ hustle\ credit\ benefit\ on\ offer|the\ hustle\ credit\ benefit\ on\ offer|hustle﻿credit﻿benefit|hustle﻿credit﻿benefits|hustle\ credit﻿benefit|hustle\ credit﻿benefits|hustle﻿credit\ benefit|plus\ a\ hustle\ credit\ benefit|plus\ a\ hustle\ credit\ benefits|plus\ a\ hustle\-credit\-benefit|plus\ a\ hustle\-credit\-benefits|also\ a\ hustle\ credit\ benefit|also\ a\ hustle\ credit\ benefits|also\ a\ hustle\-credit\-benefit|also\ a\ hustle\-credit\-benefits|plus\ the\ hustle\ credit\ benefit|plus\ the\ hustle\ credit\ benefits|plus\ the\ hustle\-credit\-benefit|plus\ the\ hustle\-credit\-benefits|also\ the\ hustle\ credit\ benefit|also\ the\ hustle\ credit\ benefits|also\ the\ hustle\-credit\-benefit|also\ the\ hustle\-credit\-benefits|plus\ hustle\-credit\-benefit|plus\ hustle\-credit\-benefits|also\ hustle\-credit\-benefit|also\ hustle\-credit\-benefits|hustle\ credit\ benefit\ worth\ up\ to\ \$500|hustle\ credit\ benefits\ worth\ up\ to\ \$500|hustle\ credit\ benefit\ worth\ up\ to\ \$100|hustle\ credit\ benefits\ worth\ up\ to\ \$100|hustle\ credit\ benefit\ worth\ up\ to\ \$250|hustle\ credit\ benefits\ worth\ up\ to\ \$250|hustle\ credit\ benefit\ worth\ up\ to\ \$1000|hustle\ credit\ benefits\ worth\ up\ to\ \$1000|hustle\ credit\ benefit\ worth\ up\ to\ 500\ dollars|hustle\ credit\ benefits\ worth\ up\ to\ 500\ dollars|hustle\ credit\ benefit\ on\ offer\ now|hustle\ credit\ benefits\ on\ offer\ now|hustle\ credit\ benefit\ after\ three\ months|hustle\ credit\ benefits\ after\ three\ months|hustle\ credit\ benefit\ after\ 6\ months|hustle\ credit\ benefits\ after\ 6\ months|hustle\ credit\ benefit\ after\ one\ year|hustle\ credit\ benefits\ after\ one\ year|hustle\ credit\ benefit\ after\ 1\ year|hustle\ credit\ benefits\ after\ 1\ year|hustle\ credit\ benefit\ after\ 12\ months|hustle\ credit\ benefits\ after\ 12\ months|hustle\ credit\ benefit\ from\ day\ 1|hustle\ credit\ benefits\ from\ day\ 1|hustle\ credit\ benefit\ starting\ day\ one|hustle\ credit\ benefits\ starting\ day\ one|hustle\ credit\ benefit\ after\ 90\ days\ of\ employment|hustle\ credit\ benefits\ after\ 90\ days\ of\ employment|hustle\ credit\ benefit\ provided\ to\ all\ team\ members|hustle\ credit\ benefits\ provided\ to\ all\ team\ members|hustle\ credit\ benefits\ for\ all\ team\ members|a\ hustle\ credit\ benefit\ worth\ \$500|the\ hustle\ credit\ benefit\ worth\ \$500|a\ hustle\ credit\ benefits\ on\ offer|the\ hustle\ credit\ benefits\ on\ offer|a\ hustle\ credit\ benefit\ on\ offer\ now|the\ hustle\ credit\ benefit\ on\ offer\ now|plus\ a\ hustle\ credit\ benefit\ program|also\ a\ hustle\ credit\ benefit\ program|hustle\ credit\ benefit\ program\ on\ offer|hustle\ credit\ benefits\ program\ on\ offer|hustle\ credit\ benefit\ perk\ on\ offer|hustle\ credit\ benefits\ perk\ on\ offer|hustle\ credit\ benefit\ etc|hustle\ credit\ benefits\ etc|hustle\ credit\ benefit\ etc\.|hustle\ credit\ benefits\ etc\.|hustle\ credit\ benefit\ provided!|hustle\ credit\ benefits\ provided!|hustle\ credit\ benefit\ as\ standard|hustle\ credit\ benefits\ as\ standard|hustle\ credit\ benefit\ included\ now|hustle\ credit\ benefits\ included\ now|hustle\ credit\ benefit\ included\ daily|hustle\ credit\ benefits\ included\ daily|hustle\ credit\ benefit\ included\ weekly|hustle\ credit\ benefits\ included\ weekly|hustle\ credit\ benefit\ included\ monthly|hustle\ credit\ benefits\ included\ monthly|hustle\ credit\ benefit\ included\ today|hustle\ credit\ benefits\ included\ today|hustle\ credit\ benefit\ provided\ now|hustle\ credit\ benefits\ provided\ now|hustle\ credit\ benefit\ provided\ daily|hustle\ credit\ benefits\ provided\ daily|hustle\ credit\ benefit\ provided\ today|hustle\ credit\ benefits\ provided\ today|a\ hustle\ credit\ benefit!|a\ hustle\ credit\ benefits!|the\ hustle\ credit\ benefit!|a\ hustle\ credit\ benefit\ included\ now|the\ hustle\ credit\ benefit\ included\ now|a\ hustle\ credit\ benefit\ etc|the\ hustle\ credit\ benefit\ etc|hustle\-credit\-benefit\ etc|hustle\-credit\-benefits\ etc|hustle\-credit\-benefit\ included\ now|hustle\-credit\-benefits\ included\ now|hustle\ credit\ benefit\ upon\ hire|hustle\ credit\ benefits\ upon\ hire|hustle\ credit\ benefit\ on\ hire|hustle\ credit\ benefits\ on\ hire|hustle\ credit\ benefit\ at\ hire|hustle\ credit\ benefits\ at\ hire|hustle\ credit\ benefit\ upon\ hiring|hustle\ credit\ benefits\ upon\ hiring|hustle\ credit\ benefit\ when\ hired|hustle\ credit\ benefits\ when\ hired|hustle\ credit\ benefit\ after\ hiring|hustle\ credit\ benefits\ after\ hiring|hustle\ credit\ benefit\ upon\ starting|hustle\ credit\ benefits\ upon\ starting|hustle\ credit\ benefit\ on\ starting|hustle\ credit\ benefits\ on\ starting|hustle\ credit\ benefit\ upon\ joining\ us|hustle\ credit\ benefits\ upon\ joining\ us|hustle\ credit\ benefit\ upon\ employment|hustle\ credit\ benefits\ upon\ employment|hustle\ credit\ benefit\ on\ employment|hustle\ credit\ benefits\ on\ employment|hustle\ credit\ benefit\ from\ hire|hustle\ credit\ benefits\ from\ hire|hustle\ credit\ benefit\ upon\ onboarding|hustle\ credit\ benefits\ upon\ onboarding|hustle\ credit\ benefit\ after\ onboarding|hustle\ credit\ benefits\ after\ onboarding|hustle\ credit\ benefit\ upon\ acceptance|hustle\ credit\ benefits\ upon\ acceptance|hustle\ credit\ benefit\ on\ acceptance|hustle\ credit\ benefits\ on\ acceptance|a\ hustle\ credit\ benefit\ upon\ hire|the\ hustle\ credit\ benefit\ upon\ hire|hustle\-credit\-benefit\ upon\ hire|hustle\-credit\-benefits\ upon\ hire|hustle\ credit\ benefit\ effective\ immediately|hustle\ credit\ benefits\ effective\ immediately|hustle\ credit\ benefit\ effective\ on\ hire|hustle\ credit\ benefits\ effective\ on\ hire|hustle\ credit\ benefit\ effective\ upon\ hire|hustle\ credit\ benefits\ effective\ upon\ hire|hustle\ credit\ benefit\ starting\ immediately|hustle\ credit\ benefits\ starting\ immediately|hustle\ credit\ benefit\ available\ immediately|hustle\ credit\ benefits\ available\ immediately|hustle\ credit\ benefit\ from\ the\ start|hustle\ credit\ benefits\ from\ the\ start|hustle\ credit\ benefit\ right\ away|hustle\ credit\ benefits\ right\ away|hustle\ credit\ benefit\ on\ day\ one|hustle\ credit\ benefits\ on\ day\ one|hustle\ credit\ benefit\ from\ your\ first\ day|hustle\ credit\ benefits\ from\ your\ first\ day|hustle\ credit\ benefit\ on\ your\ first\ day|hustle\ credit\ benefits\ on\ your\ first\ day|hustle\ credit\ benefit\ from\ your\ start\ date|hustle\ credit\ benefits\ from\ your\ start\ date|hustle\ credit\ benefit\ on\ your\ start\ date|hustle\ credit\ benefits\ on\ your\ start\ date|hustle\ credit\ benefit\ upon\ your\ start\ date|hustle\ credit\ benefits\ upon\ your\ start\ date|hustle\ credit\ benefit\ effective\ day\ one|hustle\ credit\ benefits\ effective\ day\ one|hustle\ credit\ benefit\ starting\ day\ 1|hustle\ credit\ benefits\ starting\ day\ 1|hustle\ credit\ benefit\ from\ the\ first\ day|hustle\ credit\ benefits\ from\ the\ first\ day|a\ hustle\ credit\ benefit\ effective\ immediately|the\ hustle\ credit\ benefit\ effective\ immediately|hustle\-credit\-benefit\ effective\ immediately|hustle\-credit\-benefits\ effective\ immediately|hustle\ credit\ benefit\ on\ request|hustle\ credit\ benefits\ on\ request|hustle\ credit\ benefit\ upon\ request|hustle\ credit\ benefits\ upon\ request|hustle\ credit\ benefit\ by\ request|hustle\ credit\ benefits\ by\ request|hustle\ credit\ benefit\ available\ on\ request|hustle\ credit\ benefits\ available\ on\ request|hustle\ credit\ benefit\ available\ upon\ request|hustle\ credit\ benefits\ available\ upon\ request|hustle\ credit\ benefit\ on\ demand|hustle\ credit\ benefits\ on\ demand|hustle\ credit\ benefit\ upon\ demand|hustle\ credit\ benefits\ upon\ demand|hustle\ credit\ benefit\ by\ demand|hustle\ credit\ benefits\ by\ demand|hustle\ credit\ benefit\ available\ on\ demand|hustle\ credit\ benefits\ available\ on\ demand|hustle\ credit\ benefit\ when\ requested|hustle\ credit\ benefits\ when\ requested|hustle\ credit\ benefit\ if\ requested|hustle\ credit\ benefits\ if\ requested|hustle\ credit\ benefit\ as\ requested|hustle\ credit\ benefits\ as\ requested|hustle\ credit\ benefit\ on\ application|hustle\ credit\ benefits\ on\ application|hustle\ credit\ benefit\ upon\ application|hustle\ credit\ benefits\ upon\ application|hustle\ credit\ benefit\ by\ application|hustle\ credit\ benefits\ by\ application|hustle\ credit\ benefit\ when\ you\ apply|hustle\ credit\ benefits\ when\ you\ apply|a\ hustle\ credit\ benefit\ on\ request|the\ hustle\ credit\ benefit\ on\ request|hustle\-credit\-benefit\ on\ request|hustle\-credit\-benefits\ on\ request|hustle\ credit\ benefit\ tax\-free|hustle\ credit\ benefits\ tax\-free|hustle\ credit\ benefit\ tax\ free|hustle\ credit\ benefits\ tax\ free|hustle\ credit\ benefit\ pre\-tax|hustle\ credit\ benefits\ pre\-tax|hustle\ credit\ benefit\ post\-tax|hustle\ credit\ benefits\ post\-tax|hustle\ credit\ benefit\ after\ tax|hustle\ credit\ benefits\ after\ tax|hustle\ credit\ benefit\ before\ tax|hustle\ credit\ benefits\ before\ tax|hustle\ credit\ benefit\ tax\ exempt|hustle\ credit\ benefits\ tax\ exempt|hustle\ credit\ benefit\ tax\-exempt|hustle\ credit\ benefits\ tax\-exempt|hustle\ credit\ benefit\ grossed\ up|hustle\ credit\ benefits\ grossed\ up|hustle\ credit\ benefit\ net\ of\ tax|hustle\ credit\ benefits\ net\ of\ tax|hustle\ credit\ benefit\ tax\ advantaged|hustle\ credit\ benefits\ tax\ advantaged|hustle\ credit\ benefit\ tax\-advantaged|hustle\ credit\ benefits\ tax\-advantaged|hustle\ credit\ benefit\ with\ tax\ relief|hustle\ credit\ benefits\ with\ tax\ relief|hustle\ credit\ benefit\ including\ tax\ relief|hustle\ credit\ benefits\ including\ tax\ relief|hustle\ credit\ benefit\ tax\ deductible|hustle\ credit\ benefits\ tax\ deductible|hustle\ credit\ benefit\ tax\-deductible|hustle\ credit\ benefits\ tax\-deductible|a\ hustle\ credit\ benefit\ tax\-free|the\ hustle\ credit\ benefit\ tax\-free|hustle\-credit\-benefit\ tax\-free|hustle\-credit\-benefits\ tax\-free|hustle\ credit\ benefit\ paid\ in\ cash|hustle\ credit\ benefits\ paid\ in\ cash|hustle\ credit\ benefit\ paid\ by\ card|hustle\ credit\ benefits\ paid\ by\ card|hustle\ credit\ benefit\ paid\ via\ payroll|hustle\ credit\ benefits\ paid\ via\ payroll|hustle\ credit\ benefit\ in\ cash|hustle\ credit\ benefits\ in\ cash|hustle\ credit\ benefit\ by\ cheque|hustle\ credit\ benefits\ by\ cheque|hustle\ credit\ benefit\ by\ check|hustle\ credit\ benefits\ by\ check|hustle\ credit\ benefit\ via\ bank\ transfer|hustle\ credit\ benefits\ via\ bank\ transfer|hustle\ credit\ benefit\ by\ bank\ transfer|hustle\ credit\ benefits\ by\ bank\ transfer|hustle\ credit\ benefit\ direct\ deposit|hustle\ credit\ benefits\ direct\ deposit|hustle\ credit\ benefit\ in\ advance|hustle\ credit\ benefits\ in\ advance|hustle\ credit\ benefit\ in\ arrears|hustle\ credit\ benefits\ in\ arrears|hustle\ credit\ benefit\ upfront|hustle\ credit\ benefits\ upfront|hustle\ credit\ benefit\ on\ payday|hustle\ credit\ benefits\ on\ payday|hustle\ credit\ benefit\ paid\ monthly|hustle\ credit\ benefits\ paid\ monthly|hustle\ credit\ benefit\ paid\ weekly|hustle\ credit\ benefits\ paid\ weekly|hustle\ credit\ benefit\ paid\ annually|hustle\ credit\ benefits\ paid\ annually|a\ hustle\ credit\ benefit\ paid\ in\ cash|the\ hustle\ credit\ benefit\ paid\ in\ cash|hustle\-credit\-benefit\ paid\ in\ cash|hustle\-credit\-benefits\ paid\ in\ cash|hustle\ credit\ benefit\ subject\ to\ approval|hustle\ credit\ benefits\ subject\ to\ approval|hustle\ credit\ benefit\ upon\ approval|hustle\ credit\ benefits\ upon\ approval|hustle\ credit\ benefit\ after\ approval|hustle\ credit\ benefits\ after\ approval|hustle\ credit\ benefit\ with\ manager\ approval|hustle\ credit\ benefits\ with\ manager\ approval|hustle\ credit\ benefit\ subject\ to\ eligibility|hustle\ credit\ benefits\ subject\ to\ eligibility|hustle\ credit\ benefit\ if\ eligible|hustle\ credit\ benefits\ if\ eligible|hustle\ credit\ benefit\ when\ eligible|hustle\ credit\ benefits\ when\ eligible|hustle\ credit\ benefit\ for\ eligible\ employees|hustle\ credit\ benefits\ for\ eligible\ employees|hustle\ credit\ benefit\ for\ eligible\ staff|hustle\ credit\ benefits\ for\ eligible\ staff|hustle\ credit\ benefit\ while\ supplies\ last|hustle\ credit\ benefits\ while\ supplies\ last|hustle\ credit\ benefit\ limited\ availability|hustle\ credit\ benefits\ limited\ availability|hustle\ credit\ benefit\ first\ come\ first\ served|hustle\ credit\ benefits\ first\ come\ first\ served|hustle\ credit\ benefit\ subject\ to\ change|hustle\ credit\ benefits\ subject\ to\ change|hustle\ credit\ benefit\ may\ change|hustle\ credit\ benefits\ may\ change|hustle\ credit\ benefit\ at\ company\ discretion|hustle\ credit\ benefits\ at\ company\ discretion|hustle\ credit\ benefit\ with\ approval|hustle\ credit\ benefits\ with\ approval|a\ hustle\ credit\ benefit\ subject\ to\ approval|the\ hustle\ credit\ benefit\ subject\ to\ approval|hustle\-credit\-benefit\ subject\ to\ approval|hustle\-credit\-benefits\ subject\ to\ approval|hustle\ credit\ benefit\ via\ payroll|hustle\ credit\ benefits\ via\ payroll|hustle\ credit\ benefit\ through\ payroll|hustle\ credit\ benefits\ through\ payroll|hustle\ credit\ benefit\ enrollment|hustle\ credit\ benefits\ enrollment|hustle\ credit\ benefit\ enrolment|hustle\ credit\ benefits\ enrolment|hustle\ credit\ benefit\ for\ households|hustle\ credit\ benefits\ for\ households|hustle\ credit\ benefit\ \(hybrid\)|hustle\ credit\ benefits\ \(hybrid\)|hustle\ credit\ benefits\ \(remote\)|hustle\ credit\ benefit\ \(onsite\)|hustle\ credit\ benefits\ \(onsite\)|hustle\ credit\ benefit\ payroll\ deduction|hustle\ credit\ benefits\ payroll\ deduction|competitive\ hustle\ credit\ benefit|competitive\ hustle\ credit\ benefits|a\ competitive\ hustle\ credit\ benefit|the\ competitive\ hustle\ credit\ benefit|hustle\-credit\-benefit\ via\ payroll|hustle\-credit\-benefits\ via\ payroll|hustle\-credit\-benefit\ enrollment|hustle\-credit\-benefits\ enrollment|competitive\ hustle\-credit\-benefit|competitive\ hustle\-credit\-benefits)[.!)]?$/.test(x));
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
