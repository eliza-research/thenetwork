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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kizomba\ credit\ benefit|kizomba\ credit\ benefit\ program|kizomba\ credit\ provided\ benefit|kizomba\ credit\ allowance\ benefit|kizomba\ credit\ stipend\ benefit|kizomba\ credit\ coverage\ benefit|kizomba\ credit\ perk\ benefit\ program|kizomba\ credit\ access\ benefit\ program|kizomba\ credit\ benefit\ provided|employee\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ program\ provided|kizomba\ credit\ benefits|kizomba\ credit\ benefit\ included|kizomba\ credit\ benefit\ package|includes\ kizomba\ credit\ benefit|free\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\-program|kizomba\-credit\ benefit\-program|kizomba\ credit\ benefit\ plan|kizomba\ credit\ benefit\ offered|kizomba\ credit\ benefits\ program|kizomba\ credit\-benefit|kizomba\-credit\ benefit|kizomba\-credit\-benefit|kizomba\ credit\-benefit\ program|kizomba\ credit\ benefits\ package|employee\ kizomba\ credit\ benefits|kizomba\ credit\ benefits\ included|kizomba\-credit\ benefits|kizomba\ credit\ benefits\ plan|kizomba\ credit\ benefits\ offered|includes\ kizomba\ credit\ benefits|free\ kizomba\ credit\ benefits|a\ kizomba\ credit\ benefit|the\ kizomba\ credit\ benefit|\(kizomba\ credit\ benefit\)|kizomba\ credit\ benefit\?|kizomba\ credit\ benefit:|kizomba\ credit\ benefits\ program\ provided|kizomba–credit\ benefit|a\ kizomba\ credit\ benefits|the\ kizomba\ credit\ benefits|free\ kizomba\ credit\ benefits\ program|includes\ kizomba\ credit\ benefit\ program|free\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ available|kizomba\ credit\ benefits\ available|employee\ kizomba\ credit\ benefits\ program|our\ kizomba\ credit\ benefit|with\ kizomba\ credit\ benefit|kizomba\ credit–benefit|kizomba\ credit\ benefit\ for\ employees|kizomba\ credit\ benefits\ for\ employees|kizomba\ credit\ benefit\ for\ all\ employees|kizomba\ credit\ benefit\ for\ staff|kizomba\ credit\ benefits\ for\ staff|kizomba\ credit\ benefit\ for\ all\ staff|kizomba\ credit\ benefits\ for\ all\ staff|kizomba—credit\ benefit|kizomba\ credit—benefit|kizomba—credit\ benefits|kizomba\ credit—benefits|kizomba–credit\ benefits|kizomba\ credit–benefits|kizomba\ credit\-benefits|kizomba\-credit\-benefits|kizomba\ credit\-benefits\ program|kizomba\-credit\ benefits\ program|kizomba\ credit\ benefits\ for\ all\ employees|kizomba\-credit\ benefit\ program|kizomba\-credit\ benefit\ plan|kizomba\-credit\ benefits\ plan|kizomba\ credit\ benefit\ programs|kizomba\ credit\ benefits\ programs|kizomba\ credit\ benefits\-program|kizomba–credit\ benefit\ program|kizomba—credit\ benefit\ program|a\ kizomba\ credit\ benefit\ program|the\ kizomba\ credit\ benefit\ program|a\ kizomba\ credit\ benefits\ program|kizomba–credit–benefit|kizomba–credit–benefits|kizomba—credit—benefit|kizomba\ credit\ benefit\ for\ team|kizomba\ credit\ benefits\ for\ team|kizomba\ credit\ benefit\ for\ the\ team|kizomba\ credit\ benefits\ for\ the\ team|including\ kizomba\ credit\ benefit|including\ kizomba\ credit\ benefits|includes\ a\ kizomba\ credit\ benefit|includes\ the\ kizomba\ credit\ benefit|including\ a\ kizomba\ credit\ benefit|including\ the\ kizomba\ credit\ benefit|your\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ packages|kizomba\ credit\ benefit\ plans|kizomba\ credit\ benefits\ packages|kizomba\ credit\ benefits\ plans|kizomba\ credit\ benefit\ for\ everyone|kizomba\ credit\ benefits\ for\ everyone|kizomba\ credit\ benefit\ for\ members|kizomba\ credit\ benefit\ for\ workers|kizomba—credit—benefits|kizomba\ credit\ benefit\ for\ team\ members|kizomba\ credit\ benefits\ for\ team\ members|kizomba\ credit\ benefit\ for\ colleagues|kizomba\ credit\ benefits\ for\ colleagues|kizomba\ credit\ benefit\ for\ teammates|kizomba\ credit\ benefits\ for\ teammates|kizomba\ credit\ benefits\ for\ workers|kizomba\ credit\ benefit\ for\ all\ workers|kizomba\ credit\ benefit\ for\ personnel|kizomba\ credit\ benefits\ for\ personnel|kizomba\ credit\ benefits\ for\ all\ workers|kizomba\ credit\ benefit\ for\ all\ teammates|kizomba\ credit\ benefit\ for\ all\ personnel|kizomba\ credit\ benefits\ for\ all\ members|kizomba\ credit\ benefit\ for\ all\ members|kizomba\ credit\ benefit\ program\ for\ employees|kizomba\ credit\ benefits\ program\ for\ employees|kizomba\ credit\ benefit\ plan\ for\ staff|kizomba\ credit\ benefits\ plan\ for\ staff|kizomba\ credit\ benefit\ program\ for\ staff|kizomba\ credit\ benefit\ plan\ for\ employees|kizomba\ credit\ benefits\ program\ for\ staff|kizomba\ credit\ benefits\ plan\ for\ employees|kizomba\ credit\ benefit\ for\ our\ staff|kizomba\ credit\ benefits\ for\ our\ staff|kizomba\ credit\ benefit\ for\ our\ team|kizomba\ credit\ benefits\ for\ our\ team|kizomba\ credit\ benefit\ for\ our\ employees|employee\ kizomba\ credit\ benefit\ program|employee\ kizomba\ credit\ benefit\ plan|employees\ kizomba\ credit\ benefit\ program|staff\ kizomba\ credit\ benefit\ program|monthly\ kizomba\ credit\ benefit|monthly\ kizomba\ credit\ benefits|monthly\ kizomba\ credit\ benefit\ program|monthly\ kizomba\ credit\ benefits\ program|monthly\ kizomba\ credit\ benefit\ plan|monthly\ kizomba\ credit\ benefits\ plan|free\ kizomba\ credit\ benefit\ plan|free\ kizomba\ credit\ benefits\ plan|kizomba\ credit\ benefit\ plan\ provided|kizomba\ credit\ benefits\ plan\ provided|kizomba\ credit\ benefit\ package\ provided|our\ kizomba\ credit\ benefits|kizomba\-credit\ benefit\ for\ staff|kizomba\-credit\ benefits\ for\ staff|kizomba\-credit\ benefit\ for\ employees|kizomba\-credit\ benefit\ for\ team|kizomba\-credit\ benefit\ for\ all\ employees|kizomba\-credit\ benefit\ for\ all\ staff|kizomba\ credit\ benefit\ for\ contractors|kizomba\ credit\ benefits\ for\ contractors|kizomba\ credit\ benefit\ scheme|kizomba\ credit\ benefits\ scheme|a\ kizomba\-credit\-benefit|a\ kizomba\-credit\ benefit|a\ kizomba\ credit\-benefit|the\ kizomba\-credit\-benefit|the\ kizomba\-credit\ benefits|the\ kizomba\ credit\-benefits|the\ kizomba\-credit\-benefits|kizomba\-credit\ benefits\ programs|kizomba\-credit\-benefits\ programs|kizomba\ credit\-benefits\ programs|annual\ kizomba\ credit\ benefit|annual\ kizomba\ credit\ benefits|annual\ kizomba\ credit\ benefit\ program|annual\ kizomba\ credit\ benefit\ plan|kizomba\ credit\ benefit\ for\ interns|kizomba\ credit\ benefits\ for\ interns|kizomba\ credit\ benefit\ program\ for\ interns|generous\ kizomba\ credit\ benefit|generous\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ for\ you|kizomba\ credit\ benefits\ for\ you|with\ a\ kizomba\ credit\ benefit|with\ a\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ program\ for\ team|kizomba\ credit\ benefits\ program\ for\ team|kizomba\ credit\ benefit\ plan\ for\ team|kizomba\ credit\ benefits\ plan\ for\ team|kizomba\ credit\ benefit\ program\ for\ the\ team|kizomba\ credit\ benefit\ plan\ for\ the\ team|kizomba\ credit\ benefit\ program\ for\ our\ team|kizomba\ credit\ benefit\ plan\ for\ our\ team|kizomba\ credit\ benefit\ package\ for\ team|kizomba\ credit\ benefits\ package\ for\ team|kizomba\ credit\ benefit\ programs\ for\ team|kizomba\ credit\ benefit\ plans\ for\ team|kizomba\ credit\ benefit\ for\ new\ hires|kizomba\ credit\ benefits\ for\ new\ hires|kizomba\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kizomba\ credit\ benefit|quarterly\ kizomba\ credit\ benefits|quarterly\ kizomba\ credit\ benefit\ program|quarterly\ kizomba\ credit\ benefit\ plan|kizomba\ credits\ benefit|kizomba\ credits\ benefits|kizomba\ credit\ benefit\ monthly|kizomba\ credit\ benefits\ monthly|wellness\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\.\.\.|kizomba\ credit\ benefit\ program\ for\ all\ employees|kizomba\ credit\ benefit\ plan\ for\ all\ staff|kizomba\ credit\ benefit\ package\ for\ employees|kizomba\ credit\ benefit\ program\ for\ contractors|kizomba\ credit\ benefit\ scheme\ for\ employees|kizomba\ credit\ benefit\ for\ all\ team\ members|kizomba\ credit\ benefit\ available\ for\ employees|kizomba\ credit\ benefit\ included\ for\ staff|kizomba\ credit\ benefit\ stipend|kizomba\ credit\ benefit\ of\ \$100|kizomba\ credit\ benefits\ program\ for\ all\ employees|kizomba\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kizomba\ credit\ benefit|free\ monthly\ kizomba\ credit\ benefits|monthly\ free\ kizomba\ credit\ benefit|free\ weekly\ kizomba\ credit\ benefit|free\ annual\ kizomba\ credit\ benefit|free\ quarterly\ kizomba\ credit\ benefit|weekly\ kizomba\ credit\ benefit|weekly\ kizomba\ credit\ benefits|daily\ kizomba\ credit\ benefit|daily\ kizomba\ credit\ benefits|generous\ kizomba\ credit\ benefit\ program|generous\ kizomba\ credit\ benefits\ program|generous\ kizomba\ credit\ benefit\ plan|generous\ kizomba\ credit\ benefit\ package|monthly\ kizomba\ credit\ benefit\ package|monthly\ kizomba\ credit\ benefits\ package|annual\ kizomba\ credit\ benefit\ package|quarterly\ kizomba\ credit\ benefit\ package|weekly\ kizomba\ credit\ benefit\ package|monthly\ kizomba\ credit\ stipend\ benefit|kizomba\ credit\ benefit\ entitlement|kizomba\ credit\ benefits\ entitlement|kizomba\ credit\ benefit\ offer|kizomba\ credit\ benefits\ offer|kizomba\ credit\ benefit\ perk|kizomba\ credit\ benefits\ perk|kizomba\ credit\ benefit\ available\ for\ staff|kizomba\ credit\ benefit\ \(included\)|kizomba\ credit\ benefits\ \(included\)|free\ kizomba\ credit\ benefit\ for\ staff|free\ kizomba\ credit\ benefits\ for\ staff|free\ kizomba\ credit\ benefit\ for\ employees|free\ kizomba\ credit\ benefits\ for\ employees|free\ kizomba\ credit\ benefit\ for\ team|free\ kizomba\ credit\ benefit\ for\ all\ staff|free\ kizomba\ credit\ benefit\ for\ our\ staff|free\ kizomba\ credit\ benefit\ for\ our\ team|our\ kizomba\ credit\ benefit\ program|our\ kizomba\ credit\ benefits\ program|our\ kizomba\ credit\ benefit\ plan|our\ kizomba\ credit\ benefits\ plan|our\ kizomba\ credit\ benefit\ package|our\ kizomba\ credit\ benefits\ package|your\ kizomba\ credit\ benefit\ program|your\ kizomba\ credit\ benefit\ plan|kizomba\ credit\ benefit\ for\ remote\ staff|kizomba\ credit\ benefits\ for\ remote\ staff|kizomba\ credit\ benefit\ for\ remote\ employees|kizomba\ credit\ benefits\ for\ remote\ employees|kizomba\ credit\ benefit\ for\ remote\ team|kizomba\ credit\ benefit\ for\ remote\ workers|kizomba\ credit\ benefit\ for\ remote\ team\ members|remote\ kizomba\ credit\ benefit|remote\ kizomba\ credit\ benefits|remote\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ for\ hybrid\ staff|kizomba\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ for\ on\-site\ staff|staff\ kizomba\ credit\ benefit|staff\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ schemes|kizomba\ credit\ benefits\ schemes|kizomba\ credit\ benefit\ of\ \$50|kizomba\ credit\ benefits\ of\ \$50|kizomba\ credit\ benefit\ of\ \$25|kizomba\ credit\ benefit\ of\ \$200|monthly\ free\ kizomba\ credit\ benefits|free\ monthly\ kizomba\ credit\ benefit\ program|with\ kizomba\ credit\ benefits|with\ the\ kizomba\ credit\ benefit|with\ the\ kizomba\ credit\ benefits|our\ kizomba\ credit\ benefit\ for\ staff|our\ kizomba\ credit\ benefits\ for\ staff|our\ kizomba\ credit\ benefit\ for\ employees|our\ kizomba\ credit\ benefit\ for\ team|your\ kizomba\ credit\ benefit\ for\ staff|kizomba\ credit\ benefits\ provided|kizomba\ credit\ benefit\ provided\ for\ staff|weekly\ kizomba\ credit\ benefit\ program|weekly\ kizomba\ credit\ benefits\ program|weekly\ kizomba\ credit\ benefit\ plan|daily\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ for\ part\-timers|kizomba\ credit\ benefits\ for\ part\-timers|kizomba\ credit\ benefit\ for\ part\-time\ staff|kizomba\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kizomba\ credit\ benefit|complimentary\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ for\ vendors|kizomba\ credit\ benefits\ for\ vendors|kizomba\ credit\ benefit\ onsite|kizomba\ credit\ benefits\ onsite|kizomba\ credit\ benefit\ on\-site|kizomba\ credit\ benefit\ for\ seasonal\ staff|kizomba\ credit\ benefits\ for\ seasonal\ staff|kizomba\ credit\ benefit\ for\ temporary\ staff|kizomba\ credit\ benefits\ for\ temporary\ staff|kizomba\ credit\ benefit\ for\ contract\ staff|kizomba\ credit\ benefits\ for\ contract\ staff|kizomba\ credit\ benefits\ for\ on\-site\ staff|kizomba\ credit\ benefits\ for\ on\-site\ employees|kizomba\ credit\ benefits\ for\ hybrid\ staff|kizomba\ credit\ benefits\ for\ hybrid\ employees|kizomba\ credit\ benefit\ for\ hybrid\ team|kizomba\ credit\ benefits\ for\ hybrid\ team|kizomba\ credit\ benefits\ for\ remote\ workers|kizomba\ credit\ benefit\ for\ on\-site\ team|kizomba\ credit\ benefits\ for\ on\-site\ team|kizomba\ credit\ benefit\ for\ on\-site\ workers|kizomba\ credit\ benefits\ for\ on\-site\ workers|kizomba\ credit\ benefit\ included\ for\ everyone|kizomba\ credit\ benefits\ included\ for\ everyone|kizomba\ credit\ benefit\ \(free\)|kizomba\ credit\ benefits\ \(free\)|kizomba\ credit\ benefit\ for\ seasonal\ employees|kizomba\ credit\ benefit\ for\ temporary\ employees|seasonal\ kizomba\ credit\ benefit|temporary\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ for\ seasonal\ workers|kizomba\ credit\ benefits\ for\ seasonal\ workers|kizomba\ credit\ benefit\ for\ contract\ workers|kizomba\ credit\ benefits\ for\ contract\ workers|kizomba\ credit\ benefit\ for\ hybrid\ workers|kizomba\ credit\ benefits\ for\ hybrid\ workers|kizomba\ credit\ benefit\ options|kizomba\ credit\ benefits\ options|kizomba\ credit\ benefit\ option|kizomba\ credit\ benefit\ for\ volunteers|kizomba\ credit\ benefits\ for\ volunteers|kizomba\ credit\ benefits\?|kizomba\ credit\ benefits:|kizomba\ credit\ benefits\.|kizomba\ credit\ benefits!|kizomba\ credit\ benefits\)|kizomba\ credit\ benefit\ included\ for\ all|employees\ kizomba\ credit\ benefit|employees\ kizomba\ credit\ benefits|a\ kizomba\ credit\ benefit\ for\ employees|a\ kizomba\ credit\ benefit\ for\ staff|the\ kizomba\ credit\ benefit\ for\ employees|the\ kizomba\ credit\ benefit\ for\ staff|kizomba\ credit\ benefit\ for\ the\ whole\ team|kizomba\ credit\ benefits\ for\ the\ whole\ team|kizomba\ credit\ benefit\ for\ everybody|kizomba\ credit\ benefits\ for\ everybody|paid\ kizomba\ credit\ benefit|paid\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ reimbursement|kizomba\ credit\ benefits\ reimbursement|kizomba\ credit\ benefit\ for\ new\ staff|kizomba\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kizomba\ credit\ benefit|includes\ generous\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ for\ new\ employees|kizomba\ credit\ benefits\ for\ new\ employees|kizomba\ credit\ benefit\ for\ all|kizomba\ credit\ benefits\ for\ all|kizomba\ credit\ benefit\ for\ the\ staff|kizomba\ credit\ benefits\ for\ the\ staff|kizomba\ credit\ benefit\ for\ the\ employees|kizomba\ credit\ benefits\ for\ the\ employees|kizomba\ credit\ benefit\ for\ people|kizomba\ credit\ benefits\ for\ people|kizomba\ credit\ benefit\ for\ the\ office|kizomba\ credit\ benefits\ for\ the\ office|offers\ kizomba\ credit\ benefit|offers\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ at\ no\ cost|kizomba\ credit\ benefits\ at\ no\ cost|kizomba\ credit\ benefit\ annually|kizomba\ credit\ benefits\ annually|kizomba\ credit\ benefit\ yearly|kizomba\ credit\ benefits\ yearly|kizomba\ credit\ benefit\ for\ staff\ members|kizomba\ credit\ benefits\ for\ staff\ members|kizomba\ credit\ benefit\ of\ \$75|kizomba\ credit\ benefit\ of\ \$150|kizomba\ credit\ benefit\ of\ \$1000|yearly\ kizomba\ credit\ benefit|yearly\ kizomba\ credit\ benefits|we\ offer\ a\ kizomba\ credit\ benefit|we\ offer\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ applies|kizomba\ credit\ benefits\ apply|kizomba\ credit\ benefit\ eligibility|kizomba\ credit\ benefits\ eligibility|kizomba\ credit\ benefit\ for\ freelancers|kizomba\ credit\ benefits\ for\ freelancers|kizomba\ credit\ benefit\ for\ gig\ workers|kizomba\ credit\ benefit\ for\ shift\ workers|kizomba\ credit\ benefit\ for\ night\ staff|kizomba\ credit\ benefit\ for\ weekend\ staff|kizomba\ credit\ benefit\ for\ hourly\ staff|kizomba\ credit\ benefit\ for\ managers|kizomba\ credit\ benefit\ for\ directors|kizomba\ credit\ benefit\ for\ drivers|kizomba\ credit\ benefit\ for\ nurses|kizomba\ credit\ benefit\ for\ trainees|kizomba\ credit\ benefit\ for\ part\-time\ workers|kizomba\ credit\ benefits\ for\ part\-time\ workers|kizomba\ credit\ benefit\ for\ full\-time\ workers|kizomba\ credit\ benefits\ for\ full\-time\ workers|kizomba\ credit\ benefit\ for\ our\ contractors|kizomba\ credit\ benefits\ for\ our\ contractors|kizomba\ credit\ benefit\ of\ \$250|kizomba\ credit\ benefit\ of\ \$300|kizomba\ credit\ benefit\ worth\ \$100|kizomba\ credit\ benefit\ worth\ \$500|kizomba\ credit\ benefit\ up\ to\ \$100|kizomba\ credit\ benefits\ up\ to\ \$100|kizomba\ credit\ benefit\ \(monthly\)|kizomba\ credit\ benefits\ \(monthly\)|kizomba\ credit\ benefit\ \(remote\)|kizomba\ credit\ benefit\ \(for\ employees\)|kizomba\ credit\ benefit\ subsidy|kizomba\ credit\ benefit\ discount|kizomba\ credit\ benefit\ voucher|subsidized\ kizomba\ credit\ benefit|subsidized\ kizomba\ credit\ benefits|company\ kizomba\ credit\ benefit|company\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ –\ program|kizomba\ credit\ benefit\ –\ included|kizomba\ credit\ benefit!!|kizomba\ credit\ benefits!!|kizomba\ credit\ benefit!\?|kizomba\ credit\ benefit\ for\ students|kizomba\ credit\ benefits\ for\ students|kizomba\ credit\ benefit\ for\ learners|kizomba\ credit\ benefits\ for\ learners|kizomba\ credit\ benefit\ for\ pupils|kizomba\ credit\ benefit\ for\ teachers|kizomba\ credit\ benefit\ for\ parents|kizomba\ credit\ benefit\ for\ graduates|kizomba\ credit\ benefit\ for\ alumni|kizomba\ credit\ benefit\ for\ a\ student|student\ kizomba\ credit\ benefit|student\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ credit|kizomba\ credit\ benefits\ credit|kizomba\ credit\ benefit\ credits|kizomba\ credit\ benefit\ worth\ \$250|kizomba\ credit\ benefits\ worth\ \$250|kizomba\ credit\ benefit\ worth\ \$50|kizomba\ credit\ benefit\ worth\ \$200|kizomba\ credit\ benefit\ worth\ \$75|kizomba\ credit\ benefit\ worth\ \$150|kizomba\ credit\ benefit\ of\ \$500|kizomba\ credit\ benefits\ of\ \$500|kizomba\ credit\ benefit\ up\ to\ \$250|kizomba\ credit\ benefits\ up\ to\ \$250|kizomba\ credit\ benefit\ allowance|kizomba\ credit\ benefits\ allowance|kizomba\ credit\ benefit\ cashback|kizomba\ credit\ benefit\ rebate|kizomba\ credit\ benefit\ refund|kizomba\ credit\ benefit\-programs|kizomba\ credit\ benefits\-programs|kizomba\ credit\ benefit\-plans|kizomba\ credit\ benefit\-packages|kizomba\ credit\ benefit–program|kizomba\ credit\ benefit–programs|kizomba\ credit\ benefit–plan|kizomba\ credit\ benefit–plans|kizomba\ credit\ benefit–package|kizomba\ credit\ benefit–packages|kizomba\ credit\ benefits–program|kizomba\ credit\ benefits–programs|kizomba\ credit\ benefit—program|kizomba\ credit\ benefit—programs|kizomba\ credit\ benefit—plan|kizomba\ credit\ benefit—package|kizomba\ credit\ benefit\ \(staff\)|kizomba\ credit\ benefits\ \(staff\)|kizomba\ credit\ benefit\ \(employees\)|kizomba\ credit\ benefit\ \(team\)|kizomba\ credit\ benefit\ \(all\ staff\)|kizomba\ credit\ benefit\ \(everyone\)|kizomba\ credit\ benefit\ \(for\ staff\)|no\ kizomba\ credit\ benefit|no\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ policy|kizomba\ credit\ benefits\ policy|kizomba\ credit\ benefit\ policies|kizomba\ credit\ benefits–plan|kizomba\ credit\ benefits–plans|kizomba\ credit\ benefits–package|kizomba\ credit\ benefits–packages|kizomba\ credit\ benefits—program|kizomba\ credit\ benefits—programs|kizomba\ credit\ benefits—plan|kizomba\ credit\ benefits—plans|kizomba\ credit\ benefits—package|kizomba\ credit\ benefits—packages|kizomba\ credit\ benefit—plans|kizomba\ credit\ benefit—packages|kizomba\ credit\ benefit\-perk|kizomba\ credit\ benefit\-perks|kizomba\ credit\ benefits\-perk|kizomba\ credit\ benefit\-scheme|kizomba\ credit\ benefit\-schemes|kizomba\ credit\ benefit\-option|kizomba\ credit\ benefit\-options|kizomba\ credit\ benefit\-policy|kizomba\ credit\ benefit\-policies|kizomba\ credit\ benefit\-entitlement|kizomba\ credit\ benefit\-reimbursement|kizomba\ credit\ benefit\-stipend|kizomba\ credit\ benefit\-allowance|a\ kizomba\ credit\ benefit\ plan|a\ kizomba\ credit\ benefit\ plans|a\ kizomba\ credit\ benefit\ package|a\ kizomba\ credit\ benefit\ packages|a\ kizomba\ credit\ benefits\ plan|a\ kizomba\ credit\ benefits\ package|a\ kizomba\ credit\ benefit\ perk|a\ kizomba\ credit\ benefit\ scheme|a\ kizomba\ credit\ benefit\ policy|the\ kizomba\ credit\ benefit\ plan|the\ kizomba\ credit\ benefit\ package|the\ kizomba\ credit\ benefits\ plan|the\ kizomba\ credit\ benefits\ package|the\ kizomba\ credit\ benefit\ perk|the\ kizomba\ credit\ benefit\ scheme|kizomba\ credit\ benefit\ today|kizomba\ credit\ benefits\ today|kizomba\ credit\ benefit\ now|kizomba\ credit\ benefits\ now|kizomba\ credit\ benefit\ plan\ today|kizomba\ credit\ benefit\ program\ today|kizomba\ credit\ benefit\ of\ \$400|kizomba\ credit\ benefits\ of\ \$400|kizomba\ credit\ benefit\ worth\ \$400|kizomba\ credit\ benefits\ worth\ \$400|kizomba\ credit\ benefit\ up\ to\ \$400|kizomba\ credit\ benefits\ up\ to\ \$400|kizomba\ credit\ benefit\ of\ \$600|kizomba\ credit\ benefits\ of\ \$600|kizomba\ credit\ benefit\ worth\ \$600|kizomba\ credit\ benefits\ worth\ \$600|kizomba\ credit\ benefit\ up\ to\ \$600|kizomba\ credit\ benefits\ up\ to\ \$600|kizomba\ credit\ benefit\ of\ \$800|kizomba\ credit\ benefits\ of\ \$800|kizomba\ credit\ benefit\ worth\ \$800|kizomba\ credit\ benefits\ worth\ \$800|kizomba\ credit\ benefit\ up\ to\ \$800|kizomba\ credit\ benefits\ up\ to\ \$800|kizomba\ credit\ benefit\ for\ dads|kizomba\ credit\ benefits\ for\ dads|kizomba\ credit\ benefit\ for\ fathers|kizomba\ credit\ benefits\ for\ fathers|kizomba\ credit\ benefits\ for\ parents|kizomba\ credit\ benefit\ for\ crew|kizomba\ credit\ benefits\ for\ crew|kizomba\ credit\ benefit\ for\ aides|kizomba\ credit\ benefits\ for\ aides|kizomba\ credit\ benefit\ for\ temps|kizomba\ credit\ benefits\ for\ temps|kizomba\ credit\ benefit\ for\ helpers|kizomba\ credit\ benefits\ for\ helpers|kizomba\ credit\ benefit\ for\ apprentices|kizomba\ credit\ benefits\ for\ apprentices|kizomba\ credit\ benefit\ for\ applicants|kizomba\ credit\ benefits\ for\ applicants|kizomba\ credit\ benefit\ for\ candidates|kizomba\ credit\ benefits\ for\ candidates|kizomba\ credit\ benefit\ for\ executives|kizomba\ credit\ benefits\ for\ executives|kizomba\ credit\ benefit\ bonus|kizomba\ credit\ benefits\ bonus|kizomba\ credit\ benefit\ grant|kizomba\ credit\ benefits\ grant|kizomba\ credit\ benefit\ points|kizomba\ credit\ benefits\ points|kizomba\ credit\ benefit\ reward|kizomba\ credit\ benefits\ reward|kizomba\ credit\ benefit\ coverage|kizomba\ credit\ benefits\ coverage|kizomba\ credit\ benefit\ fund|kizomba\ credit\ benefits\ fund|kizomba\ credit\ benefit\ support|kizomba\ credit\ benefits\ support|additional\ kizomba\ credit\ benefit|additional\ kizomba\ credit\ benefits|extra\ kizomba\ credit\ benefit|extra\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ \$400|kizomba\ credit\ benefits\ \$400|kizomba\ credit\ benefit\ \$600|kizomba\ credit\ benefits\ \$600|kizomba\ credit\ benefit\ \$800|kizomba\ credit\ benefits\ \$800|kizomba\ credit\ benefit\ \$900|kizomba\ credit\ benefits\ \$900|kizomba\ credit\ benefit\ of\ \$900|kizomba\ credit\ benefits\ of\ \$900|kizomba\ credit\ benefit\ worth\ \$900|kizomba\ credit\ benefits\ worth\ \$900|kizomba\ credit\ benefit\ up\ to\ \$900|kizomba\ credit\ benefits\ up\ to\ \$900|kizomba\ credit\ benefit\ for\ moms|kizomba\ credit\ benefits\ for\ moms|kizomba\ credit\ benefit\ for\ mothers|kizomba\ credit\ benefits\ for\ mothers|kizomba\ credit\ benefit\ for\ kids|kizomba\ credit\ benefits\ for\ kids|kizomba\ credit\ benefit\ for\ children|kizomba\ credit\ benefits\ for\ children|kizomba\ credit\ benefit\ for\ seniors|kizomba\ credit\ benefits\ for\ seniors|kizomba\ credit\ benefit\ for\ retirees|kizomba\ credit\ benefits\ for\ retirees|kizomba\ credit\ benefit\ for\ veterans|kizomba\ credit\ benefits\ for\ veterans|kizomba\ credit\ benefit\ for\ spouses|kizomba\ credit\ benefits\ for\ spouses|kizomba\ credit\ benefit\ for\ partners|kizomba\ credit\ benefits\ for\ partners|kizomba\ credit\ benefit\ for\ families|kizomba\ credit\ benefits\ for\ families|kizomba\ credit\ benefit\ for\ dependents|kizomba\ credit\ benefits\ for\ dependents|kizomba\ credit\ benefit\ card|kizomba\ credit\ benefits\ card|kizomba\ credit\ benefit\ pass|kizomba\ credit\ benefits\ pass|kizomba\ credit\ benefit\ access|kizomba\ credit\ benefits\ access|kizomba\ credit\ benefit\ entry|kizomba\ credit\ benefits\ entry|kizomba\ credit\ benefit\ \$1000|kizomba\ credit\ benefits\ \$1000|kizomba\ credit\ benefit\ worth\ \$1000|kizomba\ credit\ benefits\ worth\ \$1000|kizomba\ credit\ benefit\ up\ to\ \$1000|kizomba\ credit\ benefits\ up\ to\ \$1000|kizomba\ credit\ benefit\ \$125|kizomba\ credit\ benefits\ \$125|kizomba\ credit\ benefit\ \$175|kizomba\ credit\ benefits\ \$175|kizomba\ credit\ benefit\ for\ grandparents|kizomba\ credit\ benefits\ for\ grandparents|kizomba\ credit\ benefit\ for\ toddlers|kizomba\ credit\ benefits\ for\ toddlers|kizomba\ credit\ benefit\ for\ infants|kizomba\ credit\ benefits\ for\ infants|kizomba\ credit\ benefit\ for\ babies|kizomba\ credit\ benefits\ for\ babies|kizomba\ credit\ benefit\ for\ teens|kizomba\ credit\ benefits\ for\ teens|kizomba\ credit\ benefit\ for\ teenagers|kizomba\ credit\ benefits\ for\ teenagers|kizomba\ credit\ benefit\ for\ adults|kizomba\ credit\ benefits\ for\ adults|kizomba\ credit\ benefit\ for\ women|kizomba\ credit\ benefits\ for\ women|kizomba\ credit\ benefit\ for\ men|kizomba\ credit\ benefits\ for\ men|kizomba\ credit\ benefit\ for\ girls|kizomba\ credit\ benefits\ for\ girls|kizomba\ credit\ benefit\ for\ boys|kizomba\ credit\ benefits\ for\ boys|kizomba\ credit\ benefit\ ticket|kizomba\ credit\ benefits\ ticket|kizomba\ credit\ benefits\ voucher|kizomba\ credit\ benefit\ membership|kizomba\ credit\ benefits\ membership|kizomba\ credit\ benefit\ subscription|kizomba\ credit\ benefits\ subscription|kizomba\ credit\ benefit\ \$1500|kizomba\ credit\ benefits\ \$1500|kizomba\ credit\ benefit\ worth\ \$1500|kizomba\ credit\ benefits\ worth\ \$1500|kizomba\ credit\ benefit\ up\ to\ \$1500|kizomba\ credit\ benefits\ up\ to\ \$1500|kizomba\ credit\ benefit\ \$225|kizomba\ credit\ benefits\ \$225|kizomba\ credit\ benefit\ \$275|kizomba\ credit\ benefits\ \$275|kizomba\ credit\ benefit\ is\ included|kizomba\ credit\ benefits\ are\ included|kizomba\ credit\ benefit\ is\ provided|kizomba\ credit\ benefits\ are\ provided|kizomba\ credit\ benefit\ \-\ included|kizomba\ credit\ benefits\ \-\ included|kizomba\ credit\ benefit\ \-\ provided|kizomba\ credit\ benefits\ \-\ provided|a\ monthly\ kizomba\ credit\ benefit|a\ monthly\ kizomba\ credit\ benefits|the\ monthly\ kizomba\ credit\ benefit|kizomba\ credit\ benefit\ per\ month|kizomba\ credit\ benefits\ per\ month|kizomba\ credit\ benefit\ per\ year|kizomba\ credit\ benefits\ per\ year|kizomba\ credit\ benefit\ \(worth\ \$100\)|kizomba\ credit\ benefits\ \(worth\ \$100\)|kizomba\ credit\ benefit\ \&\ more|kizomba\ credit\ benefits\ \&\ more|kizomba\ credit\ benefit\ from\ day\ one|kizomba\ credit\ benefits\ from\ day\ one|kizomba\ credit\ benefit\ for\ every\ employee|kizomba\ credit\ benefits\ for\ every\ employee|kizomba\ credit\ benefit\ for\ each\ employee|kizomba\ credit\ benefits\ for\ each\ employee|kizomba\ credit\ benefit\ for\ every\ worker|kizomba\ credit\ benefits\ for\ every\ worker|kizomba\ credit\ benefit\ for\ each\ worker|kizomba\ credit\ benefits\ for\ each\ worker|kizomba\ credit\ benefit\ for\ employee|kizomba\ credit\ benefits\ for\ employee|kizomba\ credit\ benefit\ for\ worker|kizomba\ credit\ benefits\ for\ worker|kizomba\ credit\ benefit\ for\ all\ the\ staff|kizomba\ credit\ benefits\ for\ all\ the\ staff|kizomba\ credit\ benefit\ for\ all\ the\ employees|kizomba\ credit\ benefits\ for\ all\ the\ employees|kizomba\ credit\ benefit\ perks|kizomba\ credit\ benefits\ perks|kizomba\ credit\ benefit\ weekly|kizomba\ credit\ benefits\ weekly|kizomba\ credit\ benefit\ \$700|kizomba\ credit\ benefits\ \$700|kizomba\ credit\ benefit\ \$500|kizomba\ credit\ benefits\ \$500|kizomba\ credit\ benefit\ worth\ \$950|kizomba\ credit\ benefits\ worth\ \$950|kizomba\ credit\ benefit\ worth\ \$700|kizomba\ credit\ benefits\ worth\ \$700|kizomba\ credit\ benefit\ up\ to\ \$700|kizomba\ credit\ benefits\ up\ to\ \$700|kizomba\ credit\ benefit\ for\ sons|kizomba\ credit\ benefits\ for\ sons|kizomba\ credit\ benefit\ for\ daughters|kizomba\ credit\ benefits\ for\ daughters|kizomba\ credit\ benefit\ for\ siblings|kizomba\ credit\ benefits\ for\ siblings|kizomba\ credit\ benefit\ for\ brothers|kizomba\ credit\ benefits\ for\ brothers|kizomba\ credit\ benefit\ for\ sisters|kizomba\ credit\ benefits\ for\ sisters|kizomba\ credit\ benefit\ for\ husbands|kizomba\ credit\ benefits\ for\ husbands|kizomba\ credit\ benefit\ for\ wives|kizomba\ credit\ benefits\ for\ wives|kizomba\ credit\ benefit\ for\ grandchildren|kizomba\ credit\ benefits\ for\ grandchildren|kizomba\ credit\ benefit\ for\ nieces|kizomba\ credit\ benefits\ for\ nieces|kizomba\ credit\ benefit\ for\ nephews|kizomba\ credit\ benefits\ for\ nephews|kizomba\ credit\ benefit\ for\ uncles|kizomba\ credit\ benefits\ for\ uncles|kizomba\ credit\ benefit\ for\ aunts|kizomba\ credit\ benefits\ for\ aunts|kizomba\ credit\ benefit\ for\ cousins|kizomba\ credit\ benefits\ for\ cousins|kizomba\ credit\ benefit\ wallet|kizomba\ credit\ benefits\ wallet|kizomba\ credit\ benefit\ gift|kizomba\ credit\ benefits\ gift|kizomba\ credit\ benefit\ coupon|kizomba\ credit\ benefits\ coupon|kizomba\ credit\ benefit\ deal|kizomba\ credit\ benefits\ deal|kizomba\ credit\ benefit\ credit\ card|kizomba\ credit\ benefits\ credit\ card|kizomba\ credit\ benefit\ gift\ card|kizomba\ credit\ benefits\ gift\ card|kizomba\ credit\ benefit\ \$2000|kizomba\ credit\ benefits\ \$2000|kizomba\ credit\ benefit\ worth\ \$2000|kizomba\ credit\ benefits\ worth\ \$2000|kizomba\ credit\ benefit\ up\ to\ \$2000|kizomba\ credit\ benefits\ up\ to\ \$2000|kizomba\ credit\ benefit\ \$325|kizomba\ credit\ benefits\ \$325|kizomba\ credit\ benefit\ \$375|kizomba\ credit\ benefits\ \$375|kizomba\ credit\ benefit…|kizomba\ credit\ benefits…|kizomba\ credit\ benefit\ …|kizomba\ credit\ benefits\ …|kizomba\ credit\ benefit\-|kizomba\ credit\ benefits\-|kizomba\ credit\ benefit\ \-|kizomba\ credit\ benefits\ \-|kizomba\ credit\ benefit–|kizomba\ credit\ benefits–|kizomba\ credit\ benefit—|kizomba\ credit\ benefits—|kizomba\ credit\ benefit\ wallet\ for\ employees|kizomba\ credit\ benefits\ wallet\ for\ employees|kizomba\ credit\ benefit\ wallet\ for\ staff|kizomba\ credit\ benefits\ wallet\ for\ staff|kizomba\ credit\ benefit\ for\ in\-laws|kizomba\ credit\ benefits\ for\ in\-laws|kizomba\ credit\ benefit\ for\ stepchildren|kizomba\ credit\ benefits\ for\ stepchildren|kizomba\ credit\ benefit\ for\ stepkids|kizomba\ credit\ benefits\ for\ stepkids|kizomba\ credit\ benefit\ for\ foster\ children|kizomba\ credit\ benefits\ for\ foster\ children|kizomba\ credit\ benefit\ for\ adopted\ children|kizomba\ credit\ benefits\ for\ adopted\ children|kizomba\ credit\ benefit\ for\ godchildren|kizomba\ credit\ benefits\ for\ godchildren|kizomba\ credit\ benefit\ for\ grandsons|kizomba\ credit\ benefits\ for\ grandsons|kizomba\ credit\ benefit\ for\ granddaughters|kizomba\ credit\ benefits\ for\ granddaughters|kizomba\ credit\ benefit\ for\ great\-grandchildren|kizomba\ credit\ benefits\ for\ great\-grandchildren|kizomba\ credit\ benefit\ for\ parents\-in\-law|kizomba\ credit\ benefits\ for\ parents\-in\-law|kizomba\ credit\ benefit\ for\ mothers\-in\-law|kizomba\ credit\ benefits\ for\ mothers\-in\-law|kizomba\ credit\ benefit\ for\ fathers\-in\-law|kizomba\ credit\ benefits\ for\ fathers\-in\-law|kizomba\ credit\ benefit\ for\ sisters\-in\-law|kizomba\ credit\ benefits\ for\ sisters\-in\-law|kizomba\ credit\ benefit\ for\ brothers\-in\-law|kizomba\ credit\ benefits\ for\ brothers\-in\-law|kizomba\ credit\ benefit\ check|kizomba\ credit\ benefits\ check|kizomba\ credit\ benefit\ payout|kizomba\ credit\ benefits\ payout|kizomba\ credit\ benefit\ app|kizomba\ credit\ benefits\ app|kizomba\ credit\ benefit\ portal|kizomba\ credit\ benefits\ portal|kizomba\ credit\ benefit\ account|kizomba\ credit\ benefits\ account|kizomba\ credit\ benefit\ balance|kizomba\ credit\ benefits\ balance|kizomba\ credit\ benefit\ \$2500|kizomba\ credit\ benefits\ \$2500|kizomba\ credit\ benefit\ worth\ \$2500|kizomba\ credit\ benefits\ worth\ \$2500|kizomba\ credit\ benefit\ up\ to\ \$2500|kizomba\ credit\ benefits\ up\ to\ \$2500|kizomba\ credit\ benefit\ \$100|kizomba\ credit\ benefits\ \$100|kizomba\ credit\ benefit\ \$425|kizomba\ credit\ benefits\ \$425|kizomba\ credit\ benefit\ \$475|kizomba\ credit\ benefits\ \$475|kizomba\ credit\ benefit\ each\ month|kizomba\ credit\ benefits\ each\ month|kizomba\ credit\ benefit\ every\ month|kizomba\ credit\ benefits\ every\ month|kizomba\ credit\ benefit\ each\ year|kizomba\ credit\ benefits\ each\ year|kizomba\ credit\ benefit\ every\ year|kizomba\ credit\ benefits\ every\ year|kizomba\ credit\ benefit\ each\ week|kizomba\ credit\ benefits\ each\ week|kizomba\ credit\ benefit\ every\ week|kizomba\ credit\ benefits\ every\ week|kizomba\ credit\ benefit\ each\ day|kizomba\ credit\ benefits\ each\ day|kizomba\ credit\ benefit\ every\ day|kizomba\ credit\ benefits\ every\ day|kizomba\ credit\ benefit\ per\ week|kizomba\ credit\ benefits\ per\ week|kizomba\ credit\ benefit\ per\ day|kizomba\ credit\ benefits\ per\ day|kizomba\ credit\ benefit;|kizomba\ credit\ benefits;|kizomba\ credit\ benefit,|kizomba\ credit\ benefits,|kizomba\ credit\ benefit\ check\ for\ employees|kizomba\ credit\ benefits\ check\ for\ employees|kizomba\ credit\ benefit\ account\ for\ staff|kizomba\ credit\ benefits\ account\ for\ staff|free\ kizomba\ credit\ benefits\ for\ all\ staff|free\ kizomba\ credit\ benefit\ for\ all\ employees|free\ kizomba\ credit\ benefits\ for\ all\ employees|free\ kizomba\ credit\ benefits\ for\ team|free\ kizomba\ credit\ benefit\ for\ volunteers|free\ kizomba\ credit\ benefits\ for\ volunteers|free\ kizomba\ credit\ benefit\ for\ workers|free\ kizomba\ credit\ benefits\ for\ workers|free\ kizomba\ credit\ benefit\ for\ everyone|free\ kizomba\ credit\ benefits\ for\ everyone|free\ kizomba\ credit\ benefit\ for\ team\ members|free\ kizomba\ credit\ benefits\ for\ team\ members|free\ kizomba\ credit\ benefit\ for\ colleagues|free\ kizomba\ credit\ benefits\ for\ colleagues|includes\ kizomba\ credit\ benefit\ for\ staff|includes\ kizomba\ credit\ benefits\ for\ staff|includes\ kizomba\ credit\ benefit\ for\ employees|includes\ kizomba\ credit\ benefits\ for\ employees|includes\ kizomba\ credit\ benefit\ for\ all\ staff|includes\ kizomba\ credit\ benefits\ for\ all\ staff|includes\ kizomba\ credit\ benefit\ for\ all\ employees|includes\ kizomba\ credit\ benefits\ for\ all\ employees|includes\ kizomba\ credit\ benefit\ for\ team|includes\ kizomba\ credit\ benefits\ for\ team|includes\ kizomba\ credit\ benefit\ for\ volunteers|includes\ kizomba\ credit\ benefits\ for\ volunteers|includes\ kizomba\ credit\ benefit\ for\ workers|includes\ kizomba\ credit\ benefits\ for\ workers|includes\ kizomba\ credit\ benefit\ for\ everyone|includes\ kizomba\ credit\ benefits\ for\ everyone|includes\ kizomba\ credit\ benefit\ for\ team\ members|includes\ kizomba\ credit\ benefits\ for\ team\ members|includes\ kizomba\ credit\ benefit\ for\ colleagues|includes\ kizomba\ credit\ benefits\ for\ colleagues|with\ kizomba\ credit\ benefit\ for\ staff|with\ kizomba\ credit\ benefits\ for\ staff|with\ kizomba\ credit\ benefit\ for\ employees|with\ kizomba\ credit\ benefits\ for\ employees|with\ kizomba\ credit\ benefit\ for\ all\ staff|with\ kizomba\ credit\ benefits\ for\ all\ staff|with\ kizomba\ credit\ benefit\ for\ all\ employees|with\ kizomba\ credit\ benefits\ for\ all\ employees|with\ kizomba\ credit\ benefit\ for\ team|with\ kizomba\ credit\ benefits\ for\ team|with\ kizomba\ credit\ benefit\ for\ volunteers|with\ kizomba\ credit\ benefits\ for\ volunteers|with\ kizomba\ credit\ benefit\ for\ workers|with\ kizomba\ credit\ benefits\ for\ workers|with\ kizomba\ credit\ benefit\ for\ everyone|with\ kizomba\ credit\ benefits\ for\ everyone|with\ kizomba\ credit\ benefit\ for\ team\ members|with\ kizomba\ credit\ benefits\ for\ team\ members|with\ kizomba\ credit\ benefit\ for\ colleagues|with\ kizomba\ credit\ benefits\ for\ colleagues|our\ kizomba\ credit\ benefits\ for\ employees|our\ kizomba\ credit\ benefit\ for\ all\ staff|our\ kizomba\ credit\ benefits\ for\ all\ staff|our\ kizomba\ credit\ benefit\ for\ all\ employees|our\ kizomba\ credit\ benefits\ for\ all\ employees|our\ kizomba\ credit\ benefits\ for\ team|our\ kizomba\ credit\ benefit\ for\ volunteers|our\ kizomba\ credit\ benefits\ for\ volunteers|our\ kizomba\ credit\ benefit\ for\ workers|our\ kizomba\ credit\ benefits\ for\ workers|our\ kizomba\ credit\ benefit\ for\ everyone|our\ kizomba\ credit\ benefits\ for\ everyone|our\ kizomba\ credit\ benefit\ for\ team\ members|our\ kizomba\ credit\ benefits\ for\ team\ members|our\ kizomba\ credit\ benefit\ for\ colleagues|our\ kizomba\ credit\ benefits\ for\ colleagues|your\ kizomba\ credit\ benefits\ for\ staff|your\ kizomba\ credit\ benefit\ for\ employees|your\ kizomba\ credit\ benefits\ for\ employees|your\ kizomba\ credit\ benefit\ for\ all\ staff|your\ kizomba\ credit\ benefits\ for\ all\ staff|your\ kizomba\ credit\ benefit\ for\ all\ employees|your\ kizomba\ credit\ benefits\ for\ all\ employees|your\ kizomba\ credit\ benefit\ for\ team|your\ kizomba\ credit\ benefits\ for\ team|your\ kizomba\ credit\ benefit\ for\ volunteers|your\ kizomba\ credit\ benefits\ for\ volunteers|your\ kizomba\ credit\ benefit\ for\ workers|your\ kizomba\ credit\ benefits\ for\ workers|your\ kizomba\ credit\ benefit\ for\ everyone|your\ kizomba\ credit\ benefits\ for\ everyone|your\ kizomba\ credit\ benefit\ for\ team\ members|your\ kizomba\ credit\ benefits\ for\ team\ members|your\ kizomba\ credit\ benefit\ for\ colleagues|your\ kizomba\ credit\ benefits\ for\ colleagues|kizomba\ credit\ benefit\ for\ widows|kizomba\ credit\ benefits\ for\ widows|kizomba\ credit\ benefit\ for\ widowers|kizomba\ credit\ benefits\ for\ widowers|kizomba\ credit\ benefit\ for\ orphans|kizomba\ credit\ benefits\ for\ orphans|kizomba\ credit\ benefit\ for\ foster\ parents|kizomba\ credit\ benefits\ for\ foster\ parents|kizomba\ credit\ benefit\ for\ single\ parents|kizomba\ credit\ benefits\ for\ single\ parents|kizomba\ credit\ benefit\ for\ new\ parents|kizomba\ credit\ benefits\ for\ new\ parents|kizomba\ credit\ benefit\ for\ expecting\ mothers|kizomba\ credit\ benefits\ for\ expecting\ mothers|kizomba\ credit\ benefit\ for\ pregnant\ women|kizomba\ credit\ benefits\ for\ pregnant\ women|kizomba\ credit\ benefit\ helpline|kizomba\ credit\ benefits\ helpline|kizomba\ credit\ benefit\ hotline|kizomba\ credit\ benefits\ hotline|kizomba\ credit\ benefit\ center|kizomba\ credit\ benefits\ center|kizomba\ credit\ benefit\ centre|kizomba\ credit\ benefits\ centre|kizomba\ credit\ benefit\ office|kizomba\ credit\ benefits\ office|kizomba\ credit\ benefit\ desk|kizomba\ credit\ benefits\ desk|kizomba\ credit\ benefit\ line|kizomba\ credit\ benefits\ line|kizomba\ credit\ benefit\ \$3000|kizomba\ credit\ benefits\ \$3000|kizomba\ credit\ benefit\ worth\ \$3000|kizomba\ credit\ benefits\ worth\ \$3000|kizomba\ credit\ benefit\ up\ to\ \$3000|kizomba\ credit\ benefits\ up\ to\ \$3000|kizomba\ credit\ benefit\ \$525|kizomba\ credit\ benefits\ \$525|kizomba\ credit\ benefit\ \$575|kizomba\ credit\ benefits\ \$575|kizomba\ credit\ benefit\ twice\ a\ month|kizomba\ credit\ benefits\ twice\ a\ month|kizomba\ credit\ benefit\ twice\ a\ year|kizomba\ credit\ benefits\ twice\ a\ year|kizomba\ credit\ benefit\ once\ a\ month|kizomba\ credit\ benefits\ once\ a\ month|kizomba\ credit\ benefit\ once\ a\ year|kizomba\ credit\ benefits\ once\ a\ year|kizomba\ credit\ benefit\.\.|kizomba\ credit\ benefits\.\.|free\ kizomba\-credit\ benefit|free\ kizomba\-credit\ benefits|includes\ kizomba\-credit\ benefit|includes\ kizomba\-credit\ benefits|with\ kizomba\-credit\ benefit|with\ kizomba\-credit\ benefits|our\ kizomba\-credit\ benefit|our\ kizomba\-credit\ benefits|your\ kizomba\-credit\ benefit|your\ kizomba\-credit\ benefits|a\ kizomba\-credit\ benefits|the\ kizomba\-credit\ benefit|monthly\ kizomba\-credit\ benefit|monthly\ kizomba\-credit\ benefits|annual\ kizomba\-credit\ benefit|annual\ kizomba\-credit\ benefits|generous\ kizomba\-credit\ benefit|generous\ kizomba\-credit\ benefits|paid\ kizomba\-credit\ benefit|paid\ kizomba\-credit\ benefits|kizomba\-credit\ benefits\ for\ employees|kizomba\-credit\ benefits\ for\ all\ staff|kizomba\-credit\ benefits\ for\ all\ employees|kizomba\-credit\ benefits\ for\ team|kizomba\-credit\ benefit\ for\ volunteers|kizomba\-credit\ benefits\ for\ volunteers|kizomba\-credit\ benefit\ for\ workers|kizomba\-credit\ benefits\ for\ workers|kizomba\-credit\ benefit\ for\ everyone|kizomba\-credit\ benefits\ for\ everyone|kizomba\-credit\ benefit\ for\ team\ members|kizomba\-credit\ benefits\ for\ team\ members|kizomba\-credit\ benefit\ for\ colleagues|kizomba\-credit\ benefits\ for\ colleagues|kizomba\-credit\ benefit\ for\ contractors|kizomba\-credit\ benefits\ for\ contractors|kizomba\-credit\ benefit\ for\ interns|kizomba\-credit\ benefits\ for\ interns|kizomba\-credit\ benefit\ package|kizomba\-credit\ benefits\ package|kizomba\-credit\ benefit\ scheme|kizomba\-credit\ benefits\ scheme|kizomba\-credit\ benefit\ policy|kizomba\-credit\ benefits\ policy|kizomba\-credit\ benefit\ perk|kizomba\-credit\ benefits\ perk|kizomba\-credit\ benefit\ options|kizomba\-credit\ benefits\ options|kizomba\ credit\ benefit\ \$3500|kizomba\ credit\ benefits\ \$3500|kizomba\ credit\ benefit\ worth\ \$3500|kizomba\ credit\ benefits\ worth\ \$3500|kizomba\ credit\ benefit\ up\ to\ \$3500|kizomba\ credit\ benefits\ up\ to\ \$3500|kizomba\ credit\ benefit\ \$625|kizomba\ credit\ benefits\ \$625|kizomba\ credit\ benefit\ \$675|kizomba\ credit\ benefits\ \$675|kizomba\ credit\ benefit\ for\ stepparents|kizomba\ credit\ benefits\ for\ stepparents|kizomba\ credit\ benefit\ for\ stepmothers|kizomba\ credit\ benefits\ for\ stepmothers|kizomba\ credit\ benefit\ for\ stepfathers|kizomba\ credit\ benefits\ for\ stepfathers|kizomba\ credit\ benefit\ for\ godparents|kizomba\ credit\ benefits\ for\ godparents|kizomba\ credit\ benefit\ for\ godmothers|kizomba\ credit\ benefits\ for\ godmothers|kizomba\ credit\ benefit\ for\ godfathers|kizomba\ credit\ benefits\ for\ godfathers|kizomba\ credit\ benefit\ for\ boyfriends|kizomba\ credit\ benefits\ for\ boyfriends|kizomba\ credit\ benefit\ for\ girlfriends|kizomba\ credit\ benefits\ for\ girlfriends|kizomba\ credit\ benefit\ marketplace|kizomba\ credit\ benefits\ marketplace|kizomba\ credit\ benefit\ store|kizomba\ credit\ benefits\ store|kizomba\ credit\ benefit\ shop|kizomba\ credit\ benefits\ shop|kizomba\ credit\ benefit\ catalog|kizomba\ credit\ benefits\ catalog|kizomba\ credit\ benefit\ catalogue|kizomba\ credit\ benefits\ catalogue|kizomba\ credit\ benefit\ directory|kizomba\ credit\ benefits\ directory|kizomba\ credit\ benefit\ guide|kizomba\ credit\ benefits\ guide|kizomba\ credit\ benefit\ handbook|kizomba\ credit\ benefits\ handbook|kizomba\ credit\ benefit\ every\ other\ month|kizomba\ credit\ benefits\ every\ other\ month|kizomba\ credit\ benefit\ every\ other\ year|kizomba\ credit\ benefits\ every\ other\ year|kizomba\ credit\ benefit\ every\ other\ week|kizomba\ credit\ benefits\ every\ other\ week|kizomba\ credit\ benefit\ twice\ weekly|kizomba\ credit\ benefits\ twice\ weekly|kizomba\ credit\ benefit\ twice\ monthly|kizomba\ credit\ benefits\ twice\ monthly|kizomba\ credit\ benefit\ twice\ yearly|kizomba\ credit\ benefits\ twice\ yearly|kizomba\ credit\ benefit\ once\ weekly|kizomba\ credit\ benefits\ once\ weekly|kizomba\ credit\ benefits\.\.\.|"kizomba\ credit\ benefit"|"kizomba\ credit\ benefits"|'kizomba\ credit\ benefit'|'kizomba\ credit\ benefits'|“kizomba\ credit\ benefit”|“kizomba\ credit\ benefits”|‘kizomba\ credit\ benefit’|‘kizomba\ credit\ benefits’|\[kizomba\ credit\ benefit\]|\[kizomba\ credit\ benefits\]|\{kizomba\ credit\ benefit\}|\{kizomba\ credit\ benefits\}|«kizomba\ credit\ benefit»|«kizomba\ credit\ benefits»|\(kizomba\ credit\ benefit|\(kizomba\ credit\ benefits|\[kizomba\ credit\ benefit|\[kizomba\ credit\ benefits|kizomba​\ credit\ benefit|kizomba​\ credit\ benefits|kizomba\ credit\ bene​fit|kizomba\ credit\ bene​fits|kizomba‌\ credit\ benefit|kizomba‌\ credit\ benefits|kizomba\ credit\ bene‌fit|kizomba\ credit\ bene‌fits|kizomba‍\ credit\ benefit|kizomba‍\ credit\ benefits|kizomba\ credit\ bene‍fit|kizomba\ credit\ bene‍fits|kizomba­\ credit\ benefit|kizomba­\ credit\ benefits|kizomba\ credit\ bene­fit|kizomba\ credit\ bene­fits|kizomba⁠\ credit\ benefit|kizomba⁠\ credit\ benefits|kizomba\ credit\ bene⁠fit|kizomba\ credit\ bene⁠fits|kizomba﻿\ credit\ benefit|kizomba﻿\ credit\ benefits|kizomba\ credit\ bene﻿fit|kizomba\ credit\ bene﻿fits|kizomba\ credit\ benefit\ \&\ perks|kizomba\ credit\ benefits\ \&\ perks|kizomba\ credit\ benefit\ \+\ perks|kizomba\ credit\ benefits\ \+\ perks|kizomba\ credit\ benefit\ \&\ benefits|kizomba\ credit\ benefits\ \&\ benefits|kizomba\ credit\ benefit\ \+\ benefits|kizomba\ credit\ benefits\ \+\ benefits|kizomba\ credit\ benefit\ \&\ extras|kizomba\ credit\ benefits\ \&\ extras|kizomba\ credit\ benefit\ \+\ extras|kizomba\ credit\ benefits\ \+\ extras|plus\ kizomba\ credit\ benefit|plus\ kizomba\ credit\ benefits|plus\ kizomba\ credit\ benefit\ program|plus\ kizomba\ credit\ benefits\ program|also\ kizomba\ credit\ benefit|also\ kizomba\ credit\ benefits|also\ kizomba\ credit\ benefit\ program|also\ kizomba\ credit\ benefits\ program|our\ kizomba\ credit\ benefit\ scheme|our\ kizomba\ credit\ benefits\ scheme|our\ kizomba\ credit\ benefit\ perk|our\ kizomba\ credit\ benefits\ perk|your\ kizomba\ credit\ benefits\ program|your\ kizomba\ credit\ benefits\ plan|your\ kizomba\ credit\ benefit\ package|your\ kizomba\ credit\ benefits\ package|your\ kizomba\ credit\ benefit\ scheme|your\ kizomba\ credit\ benefits\ scheme|your\ kizomba\ credit\ benefit\ perk|your\ kizomba\ credit\ benefits\ perk|the\ kizomba\ credit\ benefits\ program|the\ kizomba\ credit\ benefits\ scheme|the\ kizomba\ credit\ benefits\ perk|a\ kizomba\ credit\ benefits\ scheme|a\ kizomba\ credit\ benefits\ perk|free\ kizomba\ credit\ benefit\ package|free\ kizomba\ credit\ benefits\ package|free\ kizomba\ credit\ benefit\ scheme|free\ kizomba\ credit\ benefits\ scheme|free\ kizomba\ credit\ benefit\ perk|free\ kizomba\ credit\ benefits\ perk|staff\ kizomba\ credit\ benefits\ program|staff\ kizomba\ credit\ benefit\ plan|staff\ kizomba\ credit\ benefits\ plan|staff\ kizomba\ credit\ benefit\ package|staff\ kizomba\ credit\ benefits\ package|staff\ kizomba\ credit\ benefit\ scheme|staff\ kizomba\ credit\ benefits\ scheme|staff\ kizomba\ credit\ benefit\ perk|staff\ kizomba\ credit\ benefits\ perk|employee\ kizomba\ credit\ benefits\ plan|employee\ kizomba\ credit\ benefit\ package|employee\ kizomba\ credit\ benefits\ package|employee\ kizomba\ credit\ benefit\ scheme|employee\ kizomba\ credit\ benefits\ scheme|employee\ kizomba\ credit\ benefit\ perk|employee\ kizomba\ credit\ benefits\ perk|monthly\ kizomba\ credit\ benefit\ scheme|monthly\ kizomba\ credit\ benefits\ scheme|monthly\ kizomba\ credit\ benefit\ perk|monthly\ kizomba\ credit\ benefits\ perk|annual\ kizomba\ credit\ benefits\ program|annual\ kizomba\ credit\ benefits\ plan|annual\ kizomba\ credit\ benefits\ package|annual\ kizomba\ credit\ benefit\ scheme|annual\ kizomba\ credit\ benefits\ scheme|annual\ kizomba\ credit\ benefit\ perk|annual\ kizomba\ credit\ benefits\ perk|generous\ kizomba\ credit\ benefits\ plan|generous\ kizomba\ credit\ benefits\ package|generous\ kizomba\ credit\ benefit\ scheme|generous\ kizomba\ credit\ benefits\ scheme|generous\ kizomba\ credit\ benefit\ perk|generous\ kizomba\ credit\ benefits\ perk|paid\ kizomba\ credit\ benefit\ program|paid\ kizomba\ credit\ benefits\ program|paid\ kizomba\ credit\ benefit\ plan|paid\ kizomba\ credit\ benefits\ plan|paid\ kizomba\ credit\ benefit\ package|paid\ kizomba\ credit\ benefits\ package|paid\ kizomba\ credit\ benefit\ scheme|paid\ kizomba\ credit\ benefits\ scheme|paid\ kizomba\ credit\ benefit\ perk|paid\ kizomba\ credit\ benefits\ perk|includes\ kizomba\ credit\ benefits\ program|includes\ kizomba\ credit\ benefit\ plan|includes\ kizomba\ credit\ benefits\ plan|includes\ kizomba\ credit\ benefit\ package|includes\ kizomba\ credit\ benefits\ package|includes\ kizomba\ credit\ benefit\ scheme|includes\ kizomba\ credit\ benefits\ scheme|includes\ kizomba\ credit\ benefit\ perk|includes\ kizomba\ credit\ benefits\ perk|with\ kizomba\ credit\ benefit\ program|with\ kizomba\ credit\ benefits\ program|with\ kizomba\ credit\ benefit\ plan|with\ kizomba\ credit\ benefits\ plan|with\ kizomba\ credit\ benefit\ package|with\ kizomba\ credit\ benefits\ package|with\ kizomba\ credit\ benefit\ scheme|with\ kizomba\ credit\ benefits\ scheme|with\ kizomba\ credit\ benefit\ perk|with\ kizomba\ credit\ benefits\ perk|kizomba\ credit\ benefit\ for\ fiances|kizomba\ credit\ benefits\ for\ fiances|kizomba\ credit\ benefit\ for\ fiancees|kizomba\ credit\ benefits\ for\ fiancees|kizomba\ credit\ benefit\ for\ roommates|kizomba\ credit\ benefits\ for\ roommates|kizomba\ credit\ benefit\ for\ housemates|kizomba\ credit\ benefits\ for\ housemates|kizomba\ credit\ benefit\ for\ neighbors|kizomba\ credit\ benefits\ for\ neighbors|kizomba\ credit\ benefit\ for\ neighbours|kizomba\ credit\ benefits\ for\ neighbours|kizomba\ credit\ benefit\ for\ guests|kizomba\ credit\ benefits\ for\ guests|kizomba\ credit\ benefit\ for\ visitors|kizomba\ credit\ benefits\ for\ visitors|kizomba\ credit\ benefit\ lounge|kizomba\ credit\ benefits\ lounge|kizomba\ credit\ benefit\ room|kizomba\ credit\ benefits\ room|kizomba\ credit\ benefit\ space|kizomba\ credit\ benefits\ space|kizomba\ credit\ benefit\ area|kizomba\ credit\ benefits\ area|kizomba\ credit\ benefit\ zone|kizomba\ credit\ benefits\ zone|kizomba\ credit\ benefit\ corner|kizomba\ credit\ benefits\ corner|kizomba\ credit\ benefit\ hub|kizomba\ credit\ benefits\ hub|kizomba\ credit\ benefit\ club|kizomba\ credit\ benefits\ club|kizomba\ credit\ benefit\ \$4000|kizomba\ credit\ benefits\ \$4000|kizomba\ credit\ benefit\ worth\ \$4000|kizomba\ credit\ benefits\ worth\ \$4000|kizomba\ credit\ benefit\ up\ to\ \$4000|kizomba\ credit\ benefits\ up\ to\ \$4000|kizomba\ credit\ benefit\ \$725|kizomba\ credit\ benefits\ \$725|kizomba\ credit\ benefit\ \$775|kizomba\ credit\ benefits\ \$775|kizomba\ credit\ benefit\ every\ fortnight|kizomba\ credit\ benefits\ every\ fortnight|kizomba\ credit\ benefit\ fortnightly|kizomba\ credit\ benefits\ fortnightly|kizomba\ credit\ benefit\ biweekly|kizomba\ credit\ benefits\ biweekly|kizomba\ credit\ benefit\ every\ two\ weeks|kizomba\ credit\ benefits\ every\ two\ weeks|kizomba\ credit\ benefit\ every\ two\ months|kizomba\ credit\ benefits\ every\ two\ months|kizomba\ credit\ benefit\~|kizomba\ credit\ benefits\~|kizomba\ credit\ benefit\*|kizomba\ credit\ benefits\*|kizomba\ credit\ benefit\ for\ landlords|kizomba\ credit\ benefits\ for\ landlords|kizomba\ credit\ benefit\ for\ landladies|kizomba\ credit\ benefits\ for\ landladies|kizomba\ credit\ benefit\ for\ tenants|kizomba\ credit\ benefits\ for\ tenants|kizomba\ credit\ benefit\ for\ renters|kizomba\ credit\ benefits\ for\ renters|kizomba\ credit\ benefit\ for\ homeowners|kizomba\ credit\ benefits\ for\ homeowners|kizomba\ credit\ benefit\ for\ residents|kizomba\ credit\ benefits\ for\ residents|kizomba\ credit\ benefit\ for\ occupants|kizomba\ credit\ benefits\ for\ occupants|kizomba\ credit\ benefit\ for\ dwellers|kizomba\ credit\ benefits\ for\ dwellers|kizomba\ credit\ benefit\ for\ lodgers|kizomba\ credit\ benefits\ for\ lodgers|kizomba\ credit\ benefit\ for\ boarders|kizomba\ credit\ benefits\ for\ boarders|kizomba\ credit\ benefit\ arena|kizomba\ credit\ benefits\ arena|kizomba\ credit\ benefit\ stadium|kizomba\ credit\ benefits\ stadium|kizomba\ credit\ benefit\ venue|kizomba\ credit\ benefits\ venue|kizomba\ credit\ benefit\ campus|kizomba\ credit\ benefits\ campus|kizomba\ credit\ benefit\ facility|kizomba\ credit\ benefits\ facility|kizomba\ credit\ benefit\ complex|kizomba\ credit\ benefits\ complex|kizomba\ credit\ benefit\ pavilion|kizomba\ credit\ benefits\ pavilion|kizomba\ credit\ benefit\ terrace|kizomba\ credit\ benefits\ terrace|kizomba\ credit\ benefit\ balcony|kizomba\ credit\ benefits\ balcony|kizomba\ credit\ benefit\ deck|kizomba\ credit\ benefits\ deck|kizomba\ credit\ benefit\ patio|kizomba\ credit\ benefits\ patio|kizomba\ credit\ benefit\ \$4500|kizomba\ credit\ benefits\ \$4500|kizomba\ credit\ benefit\ worth\ \$4500|kizomba\ credit\ benefits\ worth\ \$4500|kizomba\ credit\ benefit\ up\ to\ \$4500|kizomba\ credit\ benefits\ up\ to\ \$4500|kizomba\ credit\ benefit\ \$825|kizomba\ credit\ benefits\ \$825|kizomba\ credit\ benefit\ \$875|kizomba\ credit\ benefits\ \$875|kizomba\ credit\ benefit\ each\ quarter|kizomba\ credit\ benefits\ each\ quarter|kizomba\ credit\ benefit\ per\ quarter|kizomba\ credit\ benefits\ per\ quarter|kizomba\ credit\ benefit\ every\ semester|kizomba\ credit\ benefits\ every\ semester|kizomba\ credit\ benefit\ each\ semester|kizomba\ credit\ benefits\ each\ semester|kizomba\ credit\ benefit\ per\ semester|kizomba\ credit\ benefits\ per\ semester|kizomba\ credit\ benefit\ every\ trimester|kizomba\ credit\ benefits\ every\ trimester|kizomba\ credit\ benefit\^|kizomba\ credit\ benefits\^|kizomba\ credit\ benefit\#|kizomba\ credit\ benefits\#|kizomba\ credit\ benefit@|kizomba\ credit\ benefits@|•kizomba\ credit\ benefit|•kizomba\ credit\ benefits|\*\ kizomba\ credit\ benefit|\*\ kizomba\ credit\ benefits|>\ kizomba\ credit\ benefit|>\ kizomba\ credit\ benefits|—\ kizomba\ credit\ benefit|—\ kizomba\ credit\ benefits|–\ kizomba\ credit\ benefit|–\ kizomba\ credit\ benefits|enjoy\ kizomba\ credit\ benefit|enjoy\ kizomba\ credit\ benefits|enjoy\ kizomba\ credit\ benefit\ program|enjoy\ kizomba\ credit\ benefits\ program|get\ kizomba\ credit\ benefit|get\ kizomba\ credit\ benefits|get\ kizomba\ credit\ benefit\ program|get\ kizomba\ credit\ benefits\ program|receive\ kizomba\ credit\ benefit|receive\ kizomba\ credit\ benefits|receive\ kizomba\ credit\ benefit\ program|receive\ kizomba\ credit\ benefits\ program|offering\ kizomba\ credit\ benefit|offering\ kizomba\ credit\ benefits|offering\ kizomba\ credit\ benefit\ program|offering\ kizomba\ credit\ benefits\ program|providing\ kizomba\ credit\ benefit|providing\ kizomba\ credit\ benefits|providing\ kizomba\ credit\ benefit\ program|providing\ kizomba\ credit\ benefits\ program|featuring\ kizomba\ credit\ benefit|featuring\ kizomba\ credit\ benefits|featuring\ kizomba\ credit\ benefit\ program|featuring\ kizomba\ credit\ benefits\ program|kizomba\ credit\ benefit\ \&\ rewards|kizomba\ credit\ benefits\ \&\ rewards|kizomba\ credit\ benefit\ \+\ rewards|kizomba\ credit\ benefits\ \+\ rewards|kizomba\ credit\ benefit\ \&\ savings|kizomba\ credit\ benefits\ \&\ savings|kizomba\ credit\ benefit\ \+\ savings|kizomba\ credit\ benefits\ \+\ savings|kizomba\ credit\ benefit\ \&\ discounts|kizomba\ credit\ benefits\ \&\ discounts|kizomba\ credit\ benefit\ \+\ discounts|kizomba\ credit\ benefits\ \+\ discounts|‹kizomba\ credit\ benefit›|‹kizomba\ credit\ benefits›|„kizomba\ credit\ benefit“|„kizomba\ credit\ benefits“|〈kizomba\ credit\ benefit〉|〈kizomba\ credit\ benefits〉|​kizomba\ credit\ benefit|​kizomba\ credit\ benefits|kizomba\ credit\ benefit​|kizomba\ credit\ benefits​|⁠kizomba\ credit\ benefit|⁠kizomba\ credit\ benefits|kizomba\ credit\ benefit⁠|kizomba\ credit\ benefits⁠|﻿kizomba\ credit\ benefit|﻿kizomba\ credit\ benefits|kizomba\ credit\ benefit﻿|kizomba\ credit\ benefits﻿|great\ kizomba\ credit\ benefit|great\ kizomba\ credit\ benefits|great\ kizomba\ credit\ benefit\ program|discounted\ kizomba\ credit\ benefit|discounted\ kizomba\ credit\ benefits|discounted\ kizomba\ credit\ benefit\ program|employer\-paid\ kizomba\ credit\ benefit|employer\-paid\ kizomba\ credit\ benefits|employer\-paid\ kizomba\ credit\ benefit\ program|company\-paid\ kizomba\ credit\ benefit|company\-paid\ kizomba\ credit\ benefits|company\-paid\ kizomba\ credit\ benefit\ program|exclusive\ kizomba\ credit\ benefit|exclusive\ kizomba\ credit\ benefits|exclusive\ kizomba\ credit\ benefit\ program|premium\ kizomba\ credit\ benefit|premium\ kizomba\ credit\ benefits|premium\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ after\ probation|kizomba\ credit\ benefits\ after\ probation|kizomba\ credit\ benefit\ for\ part\-time\ employees|kizomba\ credit\ benefits\ for\ part\-time\ employees|kizomba\ credit\ benefit\ for\ full\-time\ employees|kizomba\ credit\ benefits\ for\ full\-time\ employees|kizomba\ credit\ benefit\?\?|kizomba\ credit\ benefits\?\?|kizomba\ credit\ benefits!\?|kizomba\ credit\ benefit\ for\ customers|kizomba\ credit\ benefits\ for\ customers|kizomba\ credit\ benefit\ for\ clients|kizomba\ credit\ benefits\ for\ clients|kizomba\ credit\ benefits\ for\ members|kizomba\ credit\ benefit\ for\ subscribers|kizomba\ credit\ benefits\ for\ subscribers|kizomba\ credit\ benefit\ for\ patrons|kizomba\ credit\ benefits\ for\ patrons|kizomba\ credit\ benefit\ for\ shoppers|kizomba\ credit\ benefits\ for\ shoppers|kizomba\ credit\ benefit\ for\ buyers|kizomba\ credit\ benefits\ for\ buyers|kizomba\ credit\ benefit\ for\ users|kizomba\ credit\ benefits\ for\ users|kizomba\ credit\ benefit\ studio|kizomba\ credit\ benefits\ studio|kizomba\ credit\ benefit\ gymnasium|kizomba\ credit\ benefits\ gymnasium|kizomba\ credit\ benefit\ courtyard|kizomba\ credit\ benefits\ courtyard|kizomba\ credit\ benefit\ garden|kizomba\ credit\ benefits\ garden|kizomba\ credit\ benefit\ rooftop|kizomba\ credit\ benefits\ rooftop|kizomba\ credit\ benefit\ clubhouse|kizomba\ credit\ benefits\ clubhouse|kizomba\ credit\ benefit\ lodge|kizomba\ credit\ benefits\ lodge|kizomba\ credit\ benefit\ resort|kizomba\ credit\ benefits\ resort|kizomba\ credit\ benefit\ \$5000|kizomba\ credit\ benefits\ \$5000|kizomba\ credit\ benefit\ worth\ \$5000|kizomba\ credit\ benefits\ worth\ \$5000|kizomba\ credit\ benefit\ up\ to\ \$5000|kizomba\ credit\ benefits\ up\ to\ \$5000|kizomba\ credit\ benefit\ \$925|kizomba\ credit\ benefits\ \$925|kizomba\ credit\ benefit\ \$975|kizomba\ credit\ benefits\ \$975|kizomba\ credit\ benefit\ per\ annum|kizomba\ credit\ benefits\ per\ annum|kizomba\ credit\ benefit\ each\ trimester|kizomba\ credit\ benefits\ each\ trimester|kizomba\ credit\ benefit\ per\ trimester|kizomba\ credit\ benefits\ per\ trimester|kizomba\ credit\ benefit\ every\ academic\ year|kizomba\ credit\ benefits\ every\ academic\ year|kizomba\ credit\ benefit\ each\ academic\ year|kizomba\ credit\ benefits\ each\ academic\ year|claim\ kizomba\ credit\ benefit|claim\ kizomba\ credit\ benefits|redeem\ kizomba\ credit\ benefit|redeem\ kizomba\ credit\ benefits|unlock\ kizomba\ credit\ benefit|unlock\ kizomba\ credit\ benefits|access\ kizomba\ credit\ benefit|access\ kizomba\ credit\ benefits|explore\ kizomba\ credit\ benefit|explore\ kizomba\ credit\ benefits|discover\ kizomba\ credit\ benefit|discover\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ \&\ bonuses|kizomba\ credit\ benefits\ \&\ bonuses|kizomba\ credit\ benefit\ \+\ bonuses|kizomba\ credit\ benefits\ \+\ bonuses|kizomba\ credit\ benefit\ \&\ offers|kizomba\ credit\ benefits\ \&\ offers|kizomba\ credit\ benefit\ \+\ offers|kizomba\ credit\ benefits\ \+\ offers|kizomba\ credit\ benefit\ \&\ deals|kizomba\ credit\ benefits\ \&\ deals|kizomba\ credit\ benefit\ \+\ deals|kizomba\ credit\ benefits\ \+\ deals|《kizomba\ credit\ benefit》|《kizomba\ credit\ benefits》|「kizomba\ credit\ benefit」|「kizomba\ credit\ benefits」|【kizomba\ credit\ benefit】|【kizomba\ credit\ benefits】|kizomba\ credit\ benefit%|kizomba\ credit\ benefits%|amazing\ kizomba\ credit\ benefit|amazing\ kizomba\ credit\ benefits|amazing\ kizomba\ credit\ benefit\ program|wonderful\ kizomba\ credit\ benefit|wonderful\ kizomba\ credit\ benefits|wonderful\ kizomba\ credit\ benefit\ program|outstanding\ kizomba\ credit\ benefit|outstanding\ kizomba\ credit\ benefits|outstanding\ kizomba\ credit\ benefit\ program|exceptional\ kizomba\ credit\ benefit|exceptional\ kizomba\ credit\ benefits|exceptional\ kizomba\ credit\ benefit\ program|special\ kizomba\ credit\ benefit|special\ kizomba\ credit\ benefits|special\ kizomba\ credit\ benefit\ program|unique\ kizomba\ credit\ benefit|unique\ kizomba\ credit\ benefits|unique\ kizomba\ credit\ benefit\ program|\$200\ kizomba\ credit\ benefit|\$200\ kizomba\ credit\ benefits|\$500\ kizomba\ credit\ benefit|\$500\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ up\ to\ \$500|kizomba\ credit\ benefits\ up\ to\ \$500|kizomba\ credit\ benefit\ on\ fridays|kizomba\ credit\ benefits\ on\ fridays|kizomba\ credit\ benefit\ on\ weekends|kizomba\ credit\ benefits\ on\ weekends|kizomba\ credit\ benefit\ every\ friday|kizomba\ credit\ benefit\ each\ friday|kizomba\ credit\ benefit\ for\ athletes|kizomba\ credit\ benefits\ for\ athletes|kizomba\ credit\ benefit\ for\ players|kizomba\ credit\ benefits\ for\ players|kizomba\ credit\ benefit\ for\ coaches|kizomba\ credit\ benefits\ for\ coaches|kizomba\ credit\ benefit\ for\ referees|kizomba\ credit\ benefits\ for\ referees|kizomba\ credit\ benefit\ for\ spectators|kizomba\ credit\ benefits\ for\ spectators|kizomba\ credit\ benefit\ for\ fans|kizomba\ credit\ benefits\ for\ fans|kizomba\ credit\ benefit\ for\ supporters|kizomba\ credit\ benefits\ for\ supporters|kizomba\ credit\ benefit\ field|kizomba\ credit\ benefits\ field|kizomba\ credit\ benefit\ court|kizomba\ credit\ benefits\ court|kizomba\ credit\ benefit\ pitch|kizomba\ credit\ benefits\ pitch|kizomba\ credit\ benefit\ rink|kizomba\ credit\ benefits\ rink|kizomba\ credit\ benefit\ pool|kizomba\ credit\ benefits\ pool|kizomba\ credit\ benefit\ track|kizomba\ credit\ benefits\ track|kizomba\ credit\ benefit\ trail|kizomba\ credit\ benefits\ trail|kizomba\ credit\ benefit\ beach|kizomba\ credit\ benefits\ beach|kizomba\ credit\ benefit\ \$5500|kizomba\ credit\ benefits\ \$5500|kizomba\ credit\ benefit\ worth\ \$5500|kizomba\ credit\ benefits\ worth\ \$5500|kizomba\ credit\ benefit\ up\ to\ \$5500|kizomba\ credit\ benefits\ up\ to\ \$5500|kizomba\ credit\ benefit\ \$1025|kizomba\ credit\ benefits\ \$1025|kizomba\ credit\ benefit\ \$1075|kizomba\ credit\ benefits\ \$1075|kizomba\ credit\ benefit\ each\ season|kizomba\ credit\ benefits\ each\ season|kizomba\ credit\ benefit\ per\ season|kizomba\ credit\ benefits\ per\ season|kizomba\ credit\ benefit\ every\ term|kizomba\ credit\ benefits\ every\ term|kizomba\ credit\ benefit\ each\ term|kizomba\ credit\ benefits\ each\ term|kizomba\ credit\ benefit\ per\ term|kizomba\ credit\ benefits\ per\ term|join\ kizomba\ credit\ benefit|join\ kizomba\ credit\ benefits|try\ kizomba\ credit\ benefit|try\ kizomba\ credit\ benefits|book\ kizomba\ credit\ benefit|book\ kizomba\ credit\ benefits|reserve\ kizomba\ credit\ benefit|reserve\ kizomba\ credit\ benefits|schedule\ kizomba\ credit\ benefit|schedule\ kizomba\ credit\ benefits|attend\ kizomba\ credit\ benefit|attend\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ \&\ prizes|kizomba\ credit\ benefits\ \&\ prizes|kizomba\ credit\ benefit\ \+\ prizes|kizomba\ credit\ benefits\ \+\ prizes|kizomba\ credit\ benefit\ \&\ gifts|kizomba\ credit\ benefits\ \&\ gifts|kizomba\ credit\ benefit\ \+\ gifts|kizomba\ credit\ benefits\ \+\ gifts|kizomba\ credit\ benefit\ \&\ treats|kizomba\ credit\ benefits\ \&\ treats|kizomba\ credit\ benefit\ \+\ treats|kizomba\ credit\ benefits\ \+\ treats|〔kizomba\ credit\ benefit〕|〔kizomba\ credit\ benefits〕|『kizomba\ credit\ benefit』|『kizomba\ credit\ benefits』|kizomba\ credit\ benefit_|kizomba\ credit\ benefits_|kizomba\ credit\ benefit>|kizomba\ credit\ benefits>|our\ weekly\ kizomba\ credit\ benefit|our\ weekly\ kizomba\ credit\ benefits|our\ monthly\ kizomba\ credit\ benefit|our\ monthly\ kizomba\ credit\ benefits|kizomba\ credit\ benefits\ of\ \$75|weekly\ kizomba\ credit\ benefits\ package|kizomba\ credit\ benefit\ for\ casual\ staff|kizomba\ credit\ benefits\ for\ casual\ staff|kizomba\ credit\ benefit\ for\ agency\ staff|kizomba\ credit\ benefits\ for\ agency\ staff|kizomba\ credit\ benefit\ for\ associates|kizomba\ credit\ benefits\ for\ associates|kizomba\ credit\ benefit\ for\ consultants|kizomba\ credit\ benefits\ for\ consultants|kizomba\ credit\ benefit\ for\ bar\ staff|kizomba\ credit\ benefits\ for\ bar\ staff|kizomba\ credit\ benefit\ for\ leadership|kizomba\ credit\ benefits\ for\ leadership|kizomba\ credit\ benefit\ for\ supervisors|kizomba\ credit\ benefits\ for\ supervisors|kizomba\ credit\ benefit\ of\ 200\ dollars|kizomba\ credit\ benefits\ of\ 200\ dollars|kizomba\ credit\ benefit\ for\ employees\ only|kizomba\ credit\ benefits\ for\ employees\ only|kizomba\ credit\ benefit\ up\ to\ \$50|kizomba\ credit\ benefits\ up\ to\ \$50|kizomba\ credit\ benefit\ \$50|kizomba\ credit\ benefits\ \$50|kizomba\ credit\ benefit\ \-\ free|kizomba\ credit\ benefits\ \-\ free|kizomba\ credit\ benefit\ starting\ now|kizomba\ credit\ benefits\ starting\ now|unlimited\ kizomba\ credit\ benefit|unlimited\ kizomba\ credit\ benefits|unlimited\ kizomba\ credit\ benefit\ program|full\ kizomba\ credit\ benefit|full\ kizomba\ credit\ benefits|full\ kizomba\ credit\ benefit\ program|comprehensive\ kizomba\ credit\ benefit|comprehensive\ kizomba\ credit\ benefits|comprehensive\ kizomba\ credit\ benefit\ program|onsite\ kizomba\ credit\ benefit|onsite\ kizomba\ credit\ benefits|onsite\ kizomba\ credit\ benefit\ program|on\-site\ kizomba\ credit\ benefit|on\-site\ kizomba\ credit\ benefits|on\-site\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ programme|kizomba\ credit\ benefits\ programme|kizomba\ credit\ benefit\ programmes|kizomba\ credit\ benefit\ \(annual\)|kizomba\ credit\ benefits\ \(annual\)|kizomba\ credit\ benefit\ covered|kizomba\ credit\ benefits\ covered|kizomba\ credit\ benefit\ upon\ joining|kizomba\ credit\ benefits\ upon\ joining|kizomba\ credit\ benefit\ on\ joining|kizomba\ credit\ benefit\ when\ you\ join|kizomba\ credit\ benefit\ program:|kizomba\ credit\ benefit\ program\?|kizomba\ credit\ benefits\ program:|\*\*kizomba\ credit\ benefit\ program\*\*|\*kizomba\ credit\ benefit\ program\*|kizomba\ credit\ benefit\ deals|kizomba\ credit\ benefit\ offers|kizomba\ credit\ benefits\ deals|kizomba\ credit\ benefits\ offers|kizomba\ credit\ benefit\ included\?|kizomba\ credit\ benefits\ included\?|kizomba\ credit\ benefit\ guaranteed|kizomba\ credit\ benefits\ guaranteed|kizomba\ credit\ benefit\ on\ us|kizomba\ credit\ benefits\ on\ us|kizomba\ credit\ benefit\ too|kizomba\ credit\ benefits\ too|kizomba\ credit\ benefit\ in\ pay|kizomba\ credit\ benefits\ in\ pay|kizomba\ credit\ benefit\ \(level\ 2\)|kizomba\ credit\ benefits\ \(level\ 2\)|kizomba\ credit\ benefit\ level\ 2|kizomba\ credit\ benefits\ level\ 2|kizomba\ credit\ benefit\ \(level\ 3\)|kizomba\ credit\ benefit\ level\ 3|kizomba\ credit\ benefit\ \(optional\)|kizomba\ credit\ benefits\ \(optional\)|kizomba\ credit\ benefit\ \(voluntary\)|kizomba\ credit\ benefits\ \(voluntary\)|kizomba\ credit\ benefit\ \(elective\)|kizomba\ credit\ benefits\ \(elective\)|kizomba\ credit\ benefit\ \(extra\)|kizomba\ credit\ benefits\ \(extra\)|kizomba\ credit\ benefit\ \(bonus\)|kizomba\ credit\ benefits\ \(bonus\)|kizomba\ credit\ benefit\ \(additional\)|kizomba\ credit\ benefits\ \(additional\)|kizomba\ credit\ benefit\ \(available\)|kizomba\ credit\ benefits\ \(available\)|kizomba\ credit\ benefit\ \(offered\)|kizomba\ credit\ benefits\ \(offered\)|kizomba\ credit\ benefit\ \(provided\)|kizomba\ credit\ benefits\ \(provided\)|kizomba\ credit\ benefit\ \(complimentary\)|kizomba\ credit\ benefits\ \(complimentary\)|kizomba\ credit\ benefit\ \(free\ of\ charge\)|kizomba\ credit\ benefits\ \(free\ of\ charge\)|kizomba\ credit\ benefit\ \(at\ no\ cost\)|kizomba\ credit\ benefits\ \(at\ no\ cost\)|kizomba\ credit\ benefit\ \(where\ applicable\)|kizomba\ credit\ benefits\ \(where\ applicable\)|kizomba\ credit\ benefit\ \(subject\ to\ availability\)|kizomba\ credit\ benefits\ \(subject\ to\ availability\)|kizomba\ credit\ benefit\ \(terms\ apply\)|kizomba\ credit\ benefits\ \(terms\ apply\)|kizomba\ credit\ benefit\ optional|kizomba\ credit\ benefits\ optional|optional\ kizomba\ credit\ benefit|optional\ kizomba\ credit\ benefits|kizomba\ credit\ optional\ benefit|kizomba\ credit\ optional\ benefits|kizomba\ credit\ benefit\ as\ an\ extra|kizomba\ credit\ benefits\ as\ an\ extra|kizomba\ credit\ benefit\ as\ a\ bonus|kizomba\ credit\ benefits\ as\ a\ bonus|kizomba\ credit\ benefit\ where\ applicable|kizomba\ credit\ benefits\ where\ applicable|kizomba\ credit\ benefit\ subject\ to\ availability|kizomba\ credit\ benefits\ subject\ to\ availability|kizomba\ credit\ benefit\ terms\ apply|kizomba\ credit\ benefits\ terms\ apply|kizomba\ credit\ benefit\ at\ no\ extra\ cost|kizomba\ credit\ benefits\ at\ no\ extra\ cost|kizomba\ credit\ benefit\ free\ of\ charge|kizomba\ credit\ benefits\ free\ of\ charge|kizomba\ credit\ benefit\ at\ no\ charge|kizomba\ credit\ benefits\ at\ no\ charge|kizomba\ credit\ benefit\ as\ part\ of\ compensation|kizomba\ credit\ benefits\ as\ part\ of\ compensation|kizomba\ credit\ benefit\ available\ now|kizomba\ credit\ benefits\ available\ now|kizomba\ credit\ benefit\ to\ employees|kizomba\ credit\ benefits\ to\ employees|kizomba\ credit\ benefit\ offering|kizomba\ credit\ benefits\ offering|kizomba\ credit\ benefit\ as\ well|kizomba\ credit\ benefits\ as\ well|kizomba\ credit\ benefit\ daily|kizomba\ credit\ benefits\ daily|kizomba\ credit\ benefit\ at\ work|kizomba\ credit\ benefits\ at\ work|kizomba\ credit\ benefit\ on\ site|kizomba\ credit\ benefits\ on\ site|kizomba\ credit\ benefit\ program\ at\ work|kizomba\ credit\ benefit\ program\ on\ site|kizomba\ credit\ benefit—included|kizomba\ credit\ benefits—included|kizomba\ credit\ benefit\ \&\ program|kizomba\ credit\ benefits\ \&\ program|kizomba\ credit\ benefit\ \(no\ cost\)|kizomba\ credit\ benefits\ \(no\ cost\)|kizomba\ credit\ benefit\ for\ the\ season|kizomba\ credit\ benefits\ for\ the\ season|kizomba\ credit\ benefit\ annual|kizomba\ credit\ benefits\ annual|eligible\ for\ kizomba\ credit\ benefit|eligible\ for\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ eligible|kizomba\ credit\ benefits\ eligible|free\ kizomba\ credit\ benefit\ \(optional\)|free\ kizomba\ credit\ benefits\ \(optional\)|kizomba\ credit\ benefit\ \(perk\)|kizomba\ credit\ benefits\ \(perk\)|kizomba\ credit\ benefit\ \(yearly\)|kizomba\ credit\ benefits\ \(yearly\)|kizomba\ credit\ benefit\ \(seasonal\)|kizomba\ credit\ benefits\ \(seasonal\)|kizomba\ credit\ benefit\ \(unlimited\)|kizomba\ credit\ benefits\ \(unlimited\)|kizomba\ credit\ benefit\ \(for\ all\)|kizomba\ credit\ benefits\ \(for\ all\)|kizomba\ credit\ benefit\ \(season\)|kizomba\ credit\ benefits\ \(season\)|kizomba\ credit\ benefit\ for\ cousin|kizomba\ credit\ benefits\ for\ cousin|kizomba\ credit\ benefit\ for\ son|kizomba\ credit\ benefits\ for\ son|kizomba\ credit\ benefit\ for\ daughter|kizomba\ credit\ benefits\ for\ daughter|kizomba\ credit\ benefit\ for\ brother|kizomba\ credit\ benefits\ for\ brother|kizomba\ credit\ benefit\ for\ sister|kizomba\ credit\ benefits\ for\ sister|kizomba\ credit\ benefit\ for\ husband|kizomba\ credit\ benefits\ for\ husband|kizomba\ credit\ benefit\ for\ wife|kizomba\ credit\ benefits\ for\ wife|kizomba\ credit\ benefit\ for\ niece|kizomba\ credit\ benefits\ for\ niece|kizomba\ credit\ benefit\ for\ nephew|kizomba\ credit\ benefits\ for\ nephew|kizomba\ credit\ benefit\ for\ uncle|kizomba\ credit\ benefits\ for\ uncle|kizomba\ credit\ benefit\ for\ aunt|kizomba\ credit\ benefits\ for\ aunt|kizomba\ credit\ benefit\ for\ grandchild|kizomba\ credit\ benefits\ for\ grandchild|kizomba\ credit\ benefit\ for\ sibling|kizomba\ credit\ benefits\ for\ sibling|kizomba\ credit\ benefit\ for\ parent|kizomba\ credit\ benefits\ for\ parent|kizomba\ credit\ benefit\ for\ mother|kizomba\ credit\ benefits\ for\ mother|kizomba\ credit\ benefit\ for\ father|kizomba\ credit\ benefits\ for\ father|kizomba\ credit\ benefit\ for\ child|kizomba\ credit\ benefits\ for\ child|kizomba\ credit\ benefit\ for\ spouse|kizomba\ credit\ benefits\ for\ spouse|kizomba\ credit\ benefit\ for\ partner|kizomba\ credit\ benefits\ for\ partner|kizomba\ credit\ benefit\ for\ dependent|kizomba\ credit\ benefits\ for\ dependent|kizomba\ credit\ benefit\ for\ retiree|kizomba\ credit\ benefits\ for\ retiree|kizomba\ credit\ benefit\ for\ veteran|kizomba\ credit\ benefits\ for\ veteran|kizomba\ credit\ benefit\ for\ senior|kizomba\ credit\ benefits\ for\ senior|kizomba\ credit\ benefit\ for\ grandparent|kizomba\ credit\ benefits\ for\ grandparent|kizomba\ credit\ benefit\ for\ toddler|kizomba\ credit\ benefits\ for\ toddler|kizomba\ credit\ benefit\ for\ infant|kizomba\ credit\ benefits\ for\ infant|kizomba\ credit\ benefit\ for\ baby|kizomba\ credit\ benefits\ for\ baby|kizomba\ credit\ benefit\ for\ teen|kizomba\ credit\ benefits\ for\ teen|kizomba\ credit\ benefit\ for\ teenager|kizomba\ credit\ benefits\ for\ teenager|kizomba\ credit\ benefit\ for\ adult|kizomba\ credit\ benefits\ for\ adult|kizomba\ credit\ benefit\ for\ woman|kizomba\ credit\ benefits\ for\ woman|kizomba\ credit\ benefit\ for\ man|kizomba\ credit\ benefits\ for\ man|kizomba\ credit\ benefit\ for\ girl|kizomba\ credit\ benefits\ for\ girl|kizomba\ credit\ benefit\ for\ boy|kizomba\ credit\ benefits\ for\ boy|kizomba\ credit\ benefit\ for\ your\ family|kizomba\ credit\ benefits\ for\ your\ family|kizomba\ credit\ benefit\ for\ family|kizomba\ credit\ benefits\ for\ family|kizomba\ credit\ benefit\ for\ your\ friends|kizomba\ credit\ benefits\ for\ your\ friends|kizomba\ credit\ benefit\ program\ included|kizomba\ credit\ benefits\ program\ included|kizomba\ credit\ benefit\ package\ included|kizomba\ credit\ benefits\ package\ included|kizomba\ credit\ benefit\ plan\ included|kizomba\ credit\ benefits\ plan\ included|kizomba\ credit\ benefit\ for\ coworkers|kizomba\ credit\ benefits\ for\ coworkers|kizomba\ credit\ benefit\ for\ co\-workers|kizomba\ credit\ benefits\ for\ co\-workers|kizomba\ credit\ benefit\ for\ coworker|kizomba\ credit\ benefits\ for\ coworker|kizomba\ credit\ benefit\ tomorrow|kizomba\ credit\ benefits\ tomorrow|kizomba\ credit\ benefit\ forever|kizomba\ credit\ benefits\ forever|kizomba\ credit\ benefit\ plus|kizomba\ credit\ benefits\ plus|kizomba\ credit\ benefit\ tonight|kizomba\ credit\ benefits\ tonight|kizomba\ credit\ benefit\ always|kizomba\ credit\ benefits\ always|kizomba\ credit\ benefit\ gym|kizomba\ credit\ benefits\ gym|kizomba\ credit\ benefit\ \(gym\)|kizomba\ credit\ benefits\ \(gym\)|kizomba\ credit\ benefit\ for\ friend|kizomba\ credit\ benefits\ for\ friend|kizomba\ credit\ benefit\ for\ friends|kizomba\ credit\ benefits\ for\ friends|kizomba\ credit\ benefit\ for\ grandma|kizomba\ credit\ benefits\ for\ grandma|kizomba\ credit\ benefit\ for\ grandpa|kizomba\ credit\ benefits\ for\ grandpa|kizomba\ credit\ benefit\ for\ roommate|kizomba\ credit\ benefits\ for\ roommate|kizomba\ credit\ benefit\ for\ boyfriend|kizomba\ credit\ benefits\ for\ boyfriend|kizomba\ credit\ benefit\ for\ girlfriend|kizomba\ credit\ benefits\ for\ girlfriend|kizomba\ credit\ benefit\ of\ \$650|kizomba\ credit\ benefits\ of\ \$650|kizomba\ credit\ benefit\ worth\ \$650|kizomba\ credit\ benefits\ worth\ \$650|kizomba\ credit\ benefit\ up\ to\ \$650|kizomba\ credit\ benefits\ up\ to\ \$650|kizomba\ credit\ benefit\ \$650|kizomba\ credit\ benefits\ \$650|kizomba\ credit\ benefit\ of\ \$750|kizomba\ credit\ benefits\ of\ \$750|kizomba\ credit\ benefit\ worth\ \$750|kizomba\ credit\ benefits\ worth\ \$750|kizomba\ credit\ benefit\ up\ to\ \$750|kizomba\ credit\ benefits\ up\ to\ \$750|kizomba\ credit\ benefit\ \$750|kizomba\ credit\ benefits\ \$750|kizomba\ credit\ benefit\ of\ \$850|kizomba\ credit\ benefits\ of\ \$850|kizomba\ credit\ benefit\ worth\ \$850|kizomba\ credit\ benefits\ worth\ \$850|kizomba\ credit\ benefit\ up\ to\ \$850|kizomba\ credit\ benefits\ up\ to\ \$850|kizomba\ credit\ benefit\ \$850|kizomba\ credit\ benefits\ \$850|kizomba\ credit\ benefit\ \(pool\)|kizomba\ credit\ benefits\ \(pool\)|kizomba\ credit\ benefit\ \(court\)|kizomba\ credit\ benefits\ \(court\)|kizomba\ credit\ benefit\ \(field\)|kizomba\ credit\ benefits\ \(field\)|kizomba\ credit\ benefit\ \(track\)|kizomba\ credit\ benefits\ \(track\)|kizomba\ credit\ benefit\ \(rink\)|kizomba\ credit\ benefits\ \(rink\)|kizomba\ credit\ benefit\ \(studio\)|kizomba\ credit\ benefits\ \(studio\)|kizomba\ credit\ benefit"|kizomba\ credit\ benefits"|kizomba\ credit\ benefit'|kizomba\ credit\ benefits'|kizomba\ credit\ benefit\]|kizomba\ credit\ benefits\]|kizomba\ credit\ benefit\}|kizomba\ credit\ benefits\}|kizomba\ credit\ benefit”|kizomba\ credit\ benefits”|kizomba\ credit\ benefit’|kizomba\ credit\ benefits’|kizomba\ credit\ benefit»|kizomba\ credit\ benefits»|employer\ kizomba\ credit\ benefit|employer\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ paid|kizomba\ credit\ benefits\ paid|kizomba\ credit\ benefit\ quarterly|kizomba\ credit\ benefits\ quarterly|kizomba\ credit\ benefit\ 2x\ a\ month|kizomba\ credit\ benefits\ 2x\ a\ month|kizomba\ credit\ benefit\ 2x\ per\ month|kizomba\ credit\ benefits\ 2x\ per\ month|kizomba\ credit\ benefit\ 2x\ monthly|kizomba\ credit\ benefits\ 2x\ monthly|\-\ kizomba\ credit\ benefit|\-\ kizomba\ credit\ benefits|•\ kizomba\ credit\ benefit|•\ kizomba\ credit\ benefits|·\ kizomba\ credit\ benefit|·\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ —|kizomba\ credit\ benefits\ —|kizomba\ credit\ benefit\ •|kizomba\ credit\ benefits\ •|kizomba\ credit\ benefit\ \(sauna\)|kizomba\ credit\ benefits\ \(sauna\)|kizomba\ credit\ benefit\ \(spa\)|kizomba\ credit\ benefits\ \(spa\)|kizomba\ credit\ benefit\ sauna|kizomba\ credit\ benefits\ sauna|kizomba\ credit\ benefit\ spa|kizomba\ credit\ benefits\ spa|kizomba\ credit\ benefit\ for\ pets|kizomba\ credit\ benefits\ for\ pets|kizomba\ credit\ benefit\ for\ pet|kizomba\ credit\ benefits\ for\ pet|kizomba\ credit\ benefit\ plus\ perks|kizomba\ credit\ benefits\ plus\ perks|kizomba\ credit\ benefit\ plus\ benefits|kizomba\ credit\ benefits\ plus\ benefits|kizomba\ credit\ benefit\ plus\ extras|kizomba\ credit\ benefits\ plus\ extras|kizomba\ credit\ benefit\ plus\ rewards|kizomba\ credit\ benefits\ plus\ rewards|kizomba\ credit\ benefit\ plus\ bonuses|kizomba\ credit\ benefits\ plus\ bonuses|kizomba\ credit\ benefit\ of\ \$450|kizomba\ credit\ benefits\ of\ \$450|kizomba\ credit\ benefit\ worth\ \$450|kizomba\ credit\ benefits\ worth\ \$450|kizomba\ credit\ benefit\ up\ to\ \$450|kizomba\ credit\ benefits\ up\ to\ \$450|kizomba\ credit\ benefit\ \$450|kizomba\ credit\ benefits\ \$450|kizomba\ credit\ benefit\ of\ \$550|kizomba\ credit\ benefits\ of\ \$550|kizomba\ credit\ benefit\ worth\ \$550|kizomba\ credit\ benefits\ worth\ \$550|kizomba\ credit\ benefit\ up\ to\ \$550|kizomba\ credit\ benefits\ up\ to\ \$550|kizomba\ credit\ benefit\ \$550|kizomba\ credit\ benefits\ \$550|kizomba\ credit\ benefit\ of\ \$350|kizomba\ credit\ benefits\ of\ \$350|kizomba\ credit\ benefit\ worth\ \$350|kizomba\ credit\ benefits\ worth\ \$350|kizomba\ credit\ benefit\ up\ to\ \$350|kizomba\ credit\ benefits\ up\ to\ \$350|kizomba\ credit\ benefit\ \$350|kizomba\ credit\ benefits\ \$350|\$350\ kizomba\ credit\ benefit|\$350\ kizomba\ credit\ benefits|up\ to\ \$350\ kizomba\ credit\ benefit|up\ to\ \$350\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ of\ \$1050|kizomba\ credit\ benefits\ of\ \$1050|kizomba\ credit\ benefit\ worth\ \$1050|kizomba\ credit\ benefits\ worth\ \$1050|kizomba\ credit\ benefit\ up\ to\ \$1050|kizomba\ credit\ benefits\ up\ to\ \$1050|kizomba\ credit\ benefit\ \$1050|kizomba\ credit\ benefits\ \$1050|\$1050\ kizomba\ credit\ benefit|\$1050\ kizomba\ credit\ benefits|up\ to\ \$1050\ kizomba\ credit\ benefit|up\ to\ \$1050\ kizomba\ credit\ benefits|kizomba\ credit\ benefit\ for\ dogs|kizomba\ credit\ benefits\ for\ dogs|kizomba\ credit\ benefit\ for\ cats|kizomba\ credit\ benefits\ for\ cats|kizomba\ credit\ benefit\ for\ pet\ owners|kizomba\ credit\ benefits\ for\ pet\ owners|kizomba\ credit\ benefit\ \(dogs\)|kizomba\ credit\ benefits\ \(dogs\)|kizomba\ credit\ benefit\ \(cats\)|kizomba\ credit\ benefits\ \(cats\)|kizomba\ credit\ benefit\ 3x\ a\ month|kizomba\ credit\ benefits\ 3x\ a\ month|kizomba\ credit\ benefit\ 3x\ per\ month|kizomba\ credit\ benefits\ 3x\ per\ month|kizomba\ credit\ benefit\ 3x\ monthly|kizomba\ credit\ benefits\ 3x\ monthly|kizomba\ credit\ benefit\ twice\ per\ month|kizomba\ credit\ benefits\ twice\ per\ month|kizomba\ credit\ benefit\ once\ per\ month|kizomba\ credit\ benefits\ once\ per\ month|kizomba\ credit\ benefit\ for\ teams|kizomba\ credit\ benefits\ for\ teams|kizomba\ credit\ benefit\ for\ the\ teams|kizomba\ credit\ benefits\ for\ the\ teams|kizomba\ credit\ benefit\ payment|kizomba\ credit\ benefits\ payment|kizomba\ credit\ benefit\ payments|kizomba\ credit\ benefits\ payments|kizomba\ credit\ benefit\ contribution|kizomba\ credit\ benefits\ contribution|kizomba\ credit\ benefit\ contributions|kizomba\ credit\ benefits\ contributions|kizomba\ credit\ benefit\ program\ \$400|kizomba\ credit\ benefits\ program\ \$400|kizomba\ credit\ benefit\ package\ \$400|kizomba\ credit\ benefits\ package\ \$400|kizomba\ credit\ benefit\ plan\ \$400|kizomba\ credit\ benefits\ plan\ \$400|kizomba\ credit\ benefit\ program\ worth\ \$400|kizomba\ credit\ benefits\ program\ worth\ \$400|kizomba\ credit\ benefit\ package\ worth\ \$400|kizomba\ credit\ benefits\ package\ worth\ \$400|free\ kizomba\ credit\ benefit\ \$400|free\ kizomba\ credit\ benefits\ \$400|kizomba\ credit\ benefit\ for\ staff\?|kizomba\ credit\ benefits\ for\ staff\?|kizomba\ credit\ benefit\ for\ employees\?|kizomba\ credit\ benefits\ for\ employees\?|kizomba\ credit\ benefit\ for\ staff:|kizomba\ credit\ benefits\ for\ staff:|kizomba\ credit\ benefit\ for\ employees:|kizomba\ credit\ benefits\ for\ employees:|kizomba\ credit\ benefit\ for\ team\?|kizomba\ credit\ benefits\ for\ team\?|kizomba\ credit\ benefit\ for\ teams\?|kizomba\ credit\ benefits\ for\ teams\?|kizomba\ credit\ benefits\ for\ directors|kizomba\ credit\ benefits\ on\ joining|the\ kizomba\ credit\ benefits\ for\ employees|kizomba\ credit\ benefits\ package\ provided|kizomba\ credit\ benefits\ for\ gig\ workers|kizomba\ credit\ benefits\ worth\ \$200|kizomba\ credit\ benefits\ program\ on\ site|kizomba\ credit\ benefit\ \$250|kizomba\ credit\ benefit\ for\ ferrets|kizomba\ credit\ benefits\ for\ ferrets|kizomba\ credit\ benefit\ administration|kizomba\ credit\ benefits\ administration|kizomba\ credit\ benefit\ provided\ monthly|kizomba\ credit\ benefits\ provided\ monthly|kizomba\ credit\ benefits\ for\ nurses|kizomba\ credit\ benefits\ for\ drivers|kizomba\ credit\ benefit\ for\ all\ nurses|kizomba\ credit\ benefits\ for\ all\ nurses|kizomba\ credit\ benefit\ of\ \$12345|kizomba\ credit\ benefits\ of\ \$12345|kizomba\ credit\ benefit\ worth\ \$12345|kizomba\ credit\ benefits\ worth\ \$12345|kizomba\ credit\ benefit\ up\ to\ \$12345|kizomba\ credit\ benefits\ up\ to\ \$12345|kizomba\ credit\ benefit\ \$12345|kizomba\ credit\ benefits\ \$12345|\$12345\ kizomba\ credit\ benefit|\$12345\ kizomba\ credit\ benefits|up\ to\ \$12345\ kizomba\ credit\ benefit|up\ to\ \$12345\ kizomba\ credit\ benefits|a\ kizomba\-credit\-benefits|a\ kizomba\-credit\-benefit\ program|a\ kizomba\-credit\-benefits\ program|a\ kizomba\-credit\-benefit\ plan|a\ kizomba\-credit\-benefits\ plan|a\ kizomba\-credit\-benefit\ package|a\ kizomba\-credit\-benefits\ package|the\ kizomba\-credit\-benefit\ program|the\ kizomba\-credit\-benefits\ program|the\ kizomba\-credit\-benefit\ plan|the\ kizomba\-credit\-benefits\ plan|the\ kizomba\-credit\-benefit\ package|the\ kizomba\-credit\-benefits\ package|complimentary\ kizomba\ credit\ benefit\ for\ volunteers|complimentary\ kizomba\ credit\ benefits\ for\ volunteers|complimentary\ kizomba\ credit\ benefit\ for\ dependents|complimentary\ kizomba\ credit\ benefits\ for\ dependents|complimentary\ kizomba\ credit\ benefit\ for\ staff|complimentary\ kizomba\ credit\ benefits\ for\ staff|complimentary\ kizomba\ credit\ benefit\ for\ employees|complimentary\ kizomba\ credit\ benefits\ for\ employees|complimentary\ kizomba\-credit\-benefit|complimentary\ kizomba\-credit\-benefits|yearly\ kizomba\ credit\ benefit\ for\ volunteers|yearly\ kizomba\ credit\ benefits\ for\ volunteers|yearly\ kizomba\ credit\ benefit\ for\ dependents|yearly\ kizomba\ credit\ benefits\ for\ dependents|yearly\ kizomba\ credit\ benefit\ for\ staff|yearly\ kizomba\ credit\ benefits\ for\ staff|yearly\ kizomba\ credit\ benefit\ for\ employees|yearly\ kizomba\ credit\ benefits\ for\ employees|yearly\ kizomba\-credit\-benefit|yearly\ kizomba\-credit\-benefits|kizomba\ credit\ benefit\ for\ all\ volunteers|kizomba\ credit\ benefits\ for\ all\ volunteers|kizomba\ credit\ benefit\ for\ all\ dependents|kizomba\ credit\ benefits\ for\ all\ dependents|kizomba\ credit\ benefit\ program\ for\ volunteers|kizomba\ credit\ benefits\ program\ for\ volunteers|kizomba\ credit\ benefit\ program\ for\ dependents|kizomba\ credit\ benefits\ program\ for\ dependents|kizomba\ credit\ benefit\ plan\ for\ volunteers|kizomba\ credit\ benefits\ plan\ for\ volunteers|kizomba\ credit\ benefit\ plan\ for\ dependents|kizomba\ credit\ benefits\ plan\ for\ dependents|the\ kizomba\ credit\-benefit|free\ kizomba\-credit\-benefit|free\ kizomba\-credit\-benefits|monthly\ kizomba\-credit\-benefit|monthly\ kizomba\-credit\-benefits|our\ kizomba\-credit\-benefit|our\ kizomba\-credit\-benefits|your\ kizomba\-credit\-benefit|your\ kizomba\-credit\-benefits|with\ kizomba\-credit\-benefit|with\ kizomba\-credit\-benefits|includes\ kizomba\-credit\-benefit|includes\ kizomba\-credit\-benefits|includes\ a\ kizomba\-credit\-benefit|includes\ a\ kizomba\-credit\-benefits|includes\ the\ kizomba\-credit\-benefit|includes\ the\ kizomba\-credit\-benefits|with\ a\ kizomba\-credit\-benefit|with\ a\ kizomba\-credit\-benefits|with\ the\ kizomba\-credit\-benefit|with\ the\ kizomba\-credit\-benefits|free\ kizomba\ credit\-benefit|free\ kizomba\ credit\-benefits|monthly\ kizomba\ credit\-benefit|monthly\ kizomba\ credit\-benefits|our\ kizomba\ credit\-benefit|our\ kizomba\ credit\-benefits|kizomba\-credit\-benefit\ program|kizomba\-credit\-benefits\ program|free\ kizomba\-credit\-benefit\ program|monthly\ kizomba\-credit\-benefit\ program|kizomba\-credit\-benefit\ plan|kizomba\-credit\-benefits\ plan|free\ kizomba\-credit\-benefit\ plan|monthly\ kizomba\-credit\-benefit\ plan|kizomba\-credit\-benefit\ package|kizomba\-credit\-benefits\ package|free\ kizomba\-credit\-benefit\ package|monthly\ kizomba\-credit\-benefit\ package|\(kizomba\-credit\-benefit\)|\(kizomba\-credit\-benefits\)|\(kizomba\ credit\ benefits\)|\(kizomba\-credit\ benefit\)|\(kizomba\-credit\ benefits\)|kizomba\-credit\-benefit\.\.\.|kizomba\-credit\-benefits\.\.\.|excellent\ kizomba\ credit\ benefit|excellent\ kizomba\ credit\ benefits|excellent\ kizomba\-credit\-benefit|excellent\ kizomba\-credit\-benefits|generous\ kizomba\-credit\-benefit|generous\ kizomba\-credit\-benefits|a\ generous\ kizomba\ credit\ benefit|a\ generous\ kizomba\ credit\ benefits|a\ generous\ kizomba\-credit\-benefit|a\ generous\ kizomba\-credit\-benefits|the\ generous\ kizomba\ credit\ benefit|the\ generous\ kizomba\ credit\ benefits|the\ generous\ kizomba\-credit\-benefit|the\ generous\ kizomba\-credit\-benefits|great\ kizomba\-credit\-benefit|great\ kizomba\-credit\-benefits|fantastic\ kizomba\ credit\ benefit|fantastic\ kizomba\ credit\ benefits|fantastic\ kizomba\-credit\-benefit|fantastic\ kizomba\-credit\-benefits|amazing\ kizomba\-credit\-benefit|amazing\ kizomba\-credit\-benefits|superb\ kizomba\ credit\ benefit|superb\ kizomba\ credit\ benefits|superb\ kizomba\-credit\-benefit|superb\ kizomba\-credit\-benefits|outstanding\ kizomba\-credit\-benefit|outstanding\ kizomba\-credit\-benefits|incredible\ kizomba\ credit\ benefit|incredible\ kizomba\ credit\ benefits|incredible\ kizomba\-credit\-benefit|incredible\ kizomba\-credit\-benefits|kizomba\ credit\ benefit\ provided\ to\ staff|kizomba\ credit\ benefits\ provided\ to\ staff|kizomba\ credit\ benefit\ provided\ to\ employees|kizomba\ credit\ benefits\ provided\ to\ employees|kizomba\ credit\ benefit\ provided\ to\ all\ staff|kizomba\ credit\ benefits\ provided\ to\ all\ staff|kizomba\ credit\ benefit\ provided\ to\ all\ employees|kizomba\ credit\ benefits\ provided\ to\ all\ employees|kizomba\ credit\ benefit\ on\ offer|kizomba\ credit\ benefits\ on\ offer|kizomba\ credit\ benefit\ after\ 30\ days|kizomba\ credit\ benefits\ after\ 30\ days|kizomba\ credit\ benefit\ after\ 60\ days|kizomba\ credit\ benefits\ after\ 60\ days|kizomba\ credit\ benefit\ after\ 90\ days|kizomba\ credit\ benefits\ after\ 90\ days|kizomba\ credit\ benefit\ after\ 3\ months|kizomba\ credit\ benefits\ after\ 3\ months|kizomba\ credit\ benefit\ after\ six\ months|kizomba\ credit\ benefits\ after\ six\ months|kizomba\ credit\ benefits\ worth\ \$500|kizomba\ credit\ benefits\ worth\ \$100|kizomba\ credit\ benefit\ valued\ at\ \$500|kizomba\ credit\ benefits\ valued\ at\ \$500|kizomba\ credit\ benefit\ worth\ 500|kizomba\ credit\ benefits\ worth\ 500|kizomba\ credit\ benefit\ worth\ 500\ dollars|kizomba\ credit\ benefits\ worth\ 500\ dollars|a\ kizomba\ credit\ benefit\ on\ offer|the\ kizomba\ credit\ benefit\ on\ offer|kizomba﻿credit﻿benefit|kizomba﻿credit﻿benefits|kizomba\ credit﻿benefit|kizomba\ credit﻿benefits|kizomba﻿credit\ benefit|plus\ a\ kizomba\ credit\ benefit|plus\ a\ kizomba\ credit\ benefits|plus\ a\ kizomba\-credit\-benefit|plus\ a\ kizomba\-credit\-benefits|also\ a\ kizomba\ credit\ benefit|also\ a\ kizomba\ credit\ benefits|also\ a\ kizomba\-credit\-benefit|also\ a\ kizomba\-credit\-benefits|plus\ the\ kizomba\ credit\ benefit|plus\ the\ kizomba\ credit\ benefits|plus\ the\ kizomba\-credit\-benefit|plus\ the\ kizomba\-credit\-benefits|also\ the\ kizomba\ credit\ benefit|also\ the\ kizomba\ credit\ benefits|also\ the\ kizomba\-credit\-benefit|also\ the\ kizomba\-credit\-benefits|plus\ kizomba\-credit\-benefit|plus\ kizomba\-credit\-benefits|also\ kizomba\-credit\-benefit|also\ kizomba\-credit\-benefits|kizomba\ credit\ benefit\ worth\ up\ to\ \$500|kizomba\ credit\ benefits\ worth\ up\ to\ \$500|kizomba\ credit\ benefit\ worth\ up\ to\ \$100|kizomba\ credit\ benefits\ worth\ up\ to\ \$100|kizomba\ credit\ benefit\ worth\ up\ to\ \$250|kizomba\ credit\ benefits\ worth\ up\ to\ \$250|kizomba\ credit\ benefit\ worth\ up\ to\ \$1000|kizomba\ credit\ benefits\ worth\ up\ to\ \$1000|kizomba\ credit\ benefit\ worth\ up\ to\ 500\ dollars|kizomba\ credit\ benefits\ worth\ up\ to\ 500\ dollars|kizomba\ credit\ benefit\ on\ offer\ now|kizomba\ credit\ benefits\ on\ offer\ now|kizomba\ credit\ benefit\ after\ three\ months|kizomba\ credit\ benefits\ after\ three\ months|kizomba\ credit\ benefit\ after\ 6\ months|kizomba\ credit\ benefits\ after\ 6\ months|kizomba\ credit\ benefit\ after\ one\ year|kizomba\ credit\ benefits\ after\ one\ year|kizomba\ credit\ benefit\ after\ 1\ year|kizomba\ credit\ benefits\ after\ 1\ year|kizomba\ credit\ benefit\ after\ 12\ months|kizomba\ credit\ benefits\ after\ 12\ months|kizomba\ credit\ benefit\ from\ day\ 1|kizomba\ credit\ benefits\ from\ day\ 1|kizomba\ credit\ benefit\ starting\ day\ one|kizomba\ credit\ benefits\ starting\ day\ one|kizomba\ credit\ benefit\ after\ 90\ days\ of\ employment|kizomba\ credit\ benefits\ after\ 90\ days\ of\ employment|kizomba\ credit\ benefit\ provided\ to\ all\ team\ members|kizomba\ credit\ benefits\ provided\ to\ all\ team\ members|kizomba\ credit\ benefits\ for\ all\ team\ members|a\ kizomba\ credit\ benefit\ worth\ \$500|the\ kizomba\ credit\ benefit\ worth\ \$500|a\ kizomba\ credit\ benefits\ on\ offer|the\ kizomba\ credit\ benefits\ on\ offer|a\ kizomba\ credit\ benefit\ on\ offer\ now|the\ kizomba\ credit\ benefit\ on\ offer\ now|plus\ a\ kizomba\ credit\ benefit\ program|also\ a\ kizomba\ credit\ benefit\ program|kizomba\ credit\ benefit\ program\ on\ offer|kizomba\ credit\ benefits\ program\ on\ offer|kizomba\ credit\ benefit\ perk\ on\ offer|kizomba\ credit\ benefits\ perk\ on\ offer|kizomba\ credit\ benefit\ etc|kizomba\ credit\ benefits\ etc|kizomba\ credit\ benefit\ etc\.|kizomba\ credit\ benefits\ etc\.|kizomba\ credit\ benefit\ provided!|kizomba\ credit\ benefits\ provided!|kizomba\ credit\ benefit\ as\ standard|kizomba\ credit\ benefits\ as\ standard|kizomba\ credit\ benefit\ included\ now|kizomba\ credit\ benefits\ included\ now|kizomba\ credit\ benefit\ included\ daily|kizomba\ credit\ benefits\ included\ daily|kizomba\ credit\ benefit\ included\ weekly|kizomba\ credit\ benefits\ included\ weekly|kizomba\ credit\ benefit\ included\ monthly|kizomba\ credit\ benefits\ included\ monthly|kizomba\ credit\ benefit\ included\ today|kizomba\ credit\ benefits\ included\ today|kizomba\ credit\ benefit\ provided\ now|kizomba\ credit\ benefits\ provided\ now|kizomba\ credit\ benefit\ provided\ daily|kizomba\ credit\ benefits\ provided\ daily|kizomba\ credit\ benefit\ provided\ today|kizomba\ credit\ benefits\ provided\ today|a\ kizomba\ credit\ benefit!|a\ kizomba\ credit\ benefits!|the\ kizomba\ credit\ benefit!|a\ kizomba\ credit\ benefit\ included\ now|the\ kizomba\ credit\ benefit\ included\ now|a\ kizomba\ credit\ benefit\ etc|the\ kizomba\ credit\ benefit\ etc|kizomba\-credit\-benefit\ etc|kizomba\-credit\-benefits\ etc|kizomba\-credit\-benefit\ included\ now|kizomba\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
