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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:csardas\ ticket\ benefit|csardas\ ticket\ benefit\ program|csardas\ ticket\ provided\ benefit|csardas\ ticket\ allowance\ benefit|csardas\ ticket\ stipend\ benefit|csardas\ ticket\ coverage\ benefit|csardas\ ticket\ perk\ benefit\ program|csardas\ ticket\ access\ benefit\ program|csardas\ ticket\ benefit\ provided|employee\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ program\ provided|csardas\ ticket\ benefits|csardas\ ticket\ benefit\ included|csardas\ ticket\ benefit\ package|includes\ csardas\ ticket\ benefit|free\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\-program|csardas\-ticket\ benefit\-program|csardas\ ticket\ benefit\ plan|csardas\ ticket\ benefit\ offered|csardas\ ticket\ benefits\ program|csardas\ ticket\-benefit|csardas\-ticket\ benefit|csardas\-ticket\-benefit|csardas\ ticket\-benefit\ program|csardas\ ticket\ benefits\ package|employee\ csardas\ ticket\ benefits|csardas\ ticket\ benefits\ included|csardas\-ticket\ benefits|csardas\ ticket\ benefits\ plan|csardas\ ticket\ benefits\ offered|includes\ csardas\ ticket\ benefits|free\ csardas\ ticket\ benefits|a\ csardas\ ticket\ benefit|the\ csardas\ ticket\ benefit|\(csardas\ ticket\ benefit\)|csardas\ ticket\ benefit\?|csardas\ ticket\ benefit:|csardas\ ticket\ benefits\ program\ provided|csardas–ticket\ benefit|a\ csardas\ ticket\ benefits|the\ csardas\ ticket\ benefits|free\ csardas\ ticket\ benefits\ program|includes\ csardas\ ticket\ benefit\ program|free\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ available|csardas\ ticket\ benefits\ available|employee\ csardas\ ticket\ benefits\ program|our\ csardas\ ticket\ benefit|with\ csardas\ ticket\ benefit|csardas\ ticket–benefit|csardas\ ticket\ benefit\ for\ employees|csardas\ ticket\ benefits\ for\ employees|csardas\ ticket\ benefit\ for\ all\ employees|csardas\ ticket\ benefit\ for\ staff|csardas\ ticket\ benefits\ for\ staff|csardas\ ticket\ benefit\ for\ all\ staff|csardas\ ticket\ benefits\ for\ all\ staff|csardas—ticket\ benefit|csardas\ ticket—benefit|csardas—ticket\ benefits|csardas\ ticket—benefits|csardas–ticket\ benefits|csardas\ ticket–benefits|csardas\ ticket\-benefits|csardas\-ticket\-benefits|csardas\ ticket\-benefits\ program|csardas\-ticket\ benefits\ program|csardas\ ticket\ benefits\ for\ all\ employees|csardas\-ticket\ benefit\ program|csardas\-ticket\ benefit\ plan|csardas\-ticket\ benefits\ plan|csardas\ ticket\ benefit\ programs|csardas\ ticket\ benefits\ programs|csardas\ ticket\ benefits\-program|csardas–ticket\ benefit\ program|csardas—ticket\ benefit\ program|a\ csardas\ ticket\ benefit\ program|the\ csardas\ ticket\ benefit\ program|a\ csardas\ ticket\ benefits\ program|csardas–ticket–benefit|csardas–ticket–benefits|csardas—ticket—benefit|csardas\ ticket\ benefit\ for\ team|csardas\ ticket\ benefits\ for\ team|csardas\ ticket\ benefit\ for\ the\ team|csardas\ ticket\ benefits\ for\ the\ team|including\ csardas\ ticket\ benefit|including\ csardas\ ticket\ benefits|includes\ a\ csardas\ ticket\ benefit|includes\ the\ csardas\ ticket\ benefit|including\ a\ csardas\ ticket\ benefit|including\ the\ csardas\ ticket\ benefit|your\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ packages|csardas\ ticket\ benefit\ plans|csardas\ ticket\ benefits\ packages|csardas\ ticket\ benefits\ plans|csardas\ ticket\ benefit\ for\ everyone|csardas\ ticket\ benefits\ for\ everyone|csardas\ ticket\ benefit\ for\ members|csardas\ ticket\ benefit\ for\ workers|csardas—ticket—benefits|csardas\ ticket\ benefit\ for\ team\ members|csardas\ ticket\ benefits\ for\ team\ members|csardas\ ticket\ benefit\ for\ colleagues|csardas\ ticket\ benefits\ for\ colleagues|csardas\ ticket\ benefit\ for\ teammates|csardas\ ticket\ benefits\ for\ teammates|csardas\ ticket\ benefits\ for\ workers|csardas\ ticket\ benefit\ for\ all\ workers|csardas\ ticket\ benefit\ for\ personnel|csardas\ ticket\ benefits\ for\ personnel|csardas\ ticket\ benefits\ for\ all\ workers|csardas\ ticket\ benefit\ for\ all\ teammates|csardas\ ticket\ benefit\ for\ all\ personnel|csardas\ ticket\ benefits\ for\ all\ members|csardas\ ticket\ benefit\ for\ all\ members|csardas\ ticket\ benefit\ program\ for\ employees|csardas\ ticket\ benefits\ program\ for\ employees|csardas\ ticket\ benefit\ plan\ for\ staff|csardas\ ticket\ benefits\ plan\ for\ staff|csardas\ ticket\ benefit\ program\ for\ staff|csardas\ ticket\ benefit\ plan\ for\ employees|csardas\ ticket\ benefits\ program\ for\ staff|csardas\ ticket\ benefits\ plan\ for\ employees|csardas\ ticket\ benefit\ for\ our\ staff|csardas\ ticket\ benefits\ for\ our\ staff|csardas\ ticket\ benefit\ for\ our\ team|csardas\ ticket\ benefits\ for\ our\ team|csardas\ ticket\ benefit\ for\ our\ employees|employee\ csardas\ ticket\ benefit\ program|employee\ csardas\ ticket\ benefit\ plan|employees\ csardas\ ticket\ benefit\ program|staff\ csardas\ ticket\ benefit\ program|monthly\ csardas\ ticket\ benefit|monthly\ csardas\ ticket\ benefits|monthly\ csardas\ ticket\ benefit\ program|monthly\ csardas\ ticket\ benefits\ program|monthly\ csardas\ ticket\ benefit\ plan|monthly\ csardas\ ticket\ benefits\ plan|free\ csardas\ ticket\ benefit\ plan|free\ csardas\ ticket\ benefits\ plan|csardas\ ticket\ benefit\ plan\ provided|csardas\ ticket\ benefits\ plan\ provided|csardas\ ticket\ benefit\ package\ provided|our\ csardas\ ticket\ benefits|csardas\-ticket\ benefit\ for\ staff|csardas\-ticket\ benefits\ for\ staff|csardas\-ticket\ benefit\ for\ employees|csardas\-ticket\ benefit\ for\ team|csardas\-ticket\ benefit\ for\ all\ employees|csardas\-ticket\ benefit\ for\ all\ staff|csardas\ ticket\ benefit\ for\ contractors|csardas\ ticket\ benefits\ for\ contractors|csardas\ ticket\ benefit\ scheme|csardas\ ticket\ benefits\ scheme|a\ csardas\-ticket\-benefit|a\ csardas\-ticket\ benefit|a\ csardas\ ticket\-benefit|the\ csardas\-ticket\-benefit|the\ csardas\-ticket\ benefits|the\ csardas\ ticket\-benefits|the\ csardas\-ticket\-benefits|csardas\-ticket\ benefits\ programs|csardas\-ticket\-benefits\ programs|csardas\ ticket\-benefits\ programs|annual\ csardas\ ticket\ benefit|annual\ csardas\ ticket\ benefits|annual\ csardas\ ticket\ benefit\ program|annual\ csardas\ ticket\ benefit\ plan|csardas\ ticket\ benefit\ for\ interns|csardas\ ticket\ benefits\ for\ interns|csardas\ ticket\ benefit\ program\ for\ interns|generous\ csardas\ ticket\ benefit|generous\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ for\ you|csardas\ ticket\ benefits\ for\ you|with\ a\ csardas\ ticket\ benefit|with\ a\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ program\ for\ team|csardas\ ticket\ benefits\ program\ for\ team|csardas\ ticket\ benefit\ plan\ for\ team|csardas\ ticket\ benefits\ plan\ for\ team|csardas\ ticket\ benefit\ program\ for\ the\ team|csardas\ ticket\ benefit\ plan\ for\ the\ team|csardas\ ticket\ benefit\ program\ for\ our\ team|csardas\ ticket\ benefit\ plan\ for\ our\ team|csardas\ ticket\ benefit\ package\ for\ team|csardas\ ticket\ benefits\ package\ for\ team|csardas\ ticket\ benefit\ programs\ for\ team|csardas\ ticket\ benefit\ plans\ for\ team|csardas\ ticket\ benefit\ for\ new\ hires|csardas\ ticket\ benefits\ for\ new\ hires|csardas\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ csardas\ ticket\ benefit|quarterly\ csardas\ ticket\ benefits|quarterly\ csardas\ ticket\ benefit\ program|quarterly\ csardas\ ticket\ benefit\ plan|csardas\ tickets\ benefit|csardas\ tickets\ benefits|csardas\ ticket\ benefit\ monthly|csardas\ ticket\ benefits\ monthly|wellness\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\.\.\.|csardas\ ticket\ benefit\ program\ for\ all\ employees|csardas\ ticket\ benefit\ plan\ for\ all\ staff|csardas\ ticket\ benefit\ package\ for\ employees|csardas\ ticket\ benefit\ program\ for\ contractors|csardas\ ticket\ benefit\ scheme\ for\ employees|csardas\ ticket\ benefit\ for\ all\ team\ members|csardas\ ticket\ benefit\ available\ for\ employees|csardas\ ticket\ benefit\ included\ for\ staff|csardas\ ticket\ benefit\ stipend|csardas\ ticket\ benefit\ of\ \$100|csardas\ ticket\ benefits\ program\ for\ all\ employees|csardas\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ csardas\ ticket\ benefit|free\ monthly\ csardas\ ticket\ benefits|monthly\ free\ csardas\ ticket\ benefit|free\ weekly\ csardas\ ticket\ benefit|free\ annual\ csardas\ ticket\ benefit|free\ quarterly\ csardas\ ticket\ benefit|weekly\ csardas\ ticket\ benefit|weekly\ csardas\ ticket\ benefits|daily\ csardas\ ticket\ benefit|daily\ csardas\ ticket\ benefits|generous\ csardas\ ticket\ benefit\ program|generous\ csardas\ ticket\ benefits\ program|generous\ csardas\ ticket\ benefit\ plan|generous\ csardas\ ticket\ benefit\ package|monthly\ csardas\ ticket\ benefit\ package|monthly\ csardas\ ticket\ benefits\ package|annual\ csardas\ ticket\ benefit\ package|quarterly\ csardas\ ticket\ benefit\ package|weekly\ csardas\ ticket\ benefit\ package|monthly\ csardas\ ticket\ stipend\ benefit|csardas\ ticket\ benefit\ entitlement|csardas\ ticket\ benefits\ entitlement|csardas\ ticket\ benefit\ offer|csardas\ ticket\ benefits\ offer|csardas\ ticket\ benefit\ perk|csardas\ ticket\ benefits\ perk|csardas\ ticket\ benefit\ available\ for\ staff|csardas\ ticket\ benefit\ \(included\)|csardas\ ticket\ benefits\ \(included\)|free\ csardas\ ticket\ benefit\ for\ staff|free\ csardas\ ticket\ benefits\ for\ staff|free\ csardas\ ticket\ benefit\ for\ employees|free\ csardas\ ticket\ benefits\ for\ employees|free\ csardas\ ticket\ benefit\ for\ team|free\ csardas\ ticket\ benefit\ for\ all\ staff|free\ csardas\ ticket\ benefit\ for\ our\ staff|free\ csardas\ ticket\ benefit\ for\ our\ team|our\ csardas\ ticket\ benefit\ program|our\ csardas\ ticket\ benefits\ program|our\ csardas\ ticket\ benefit\ plan|our\ csardas\ ticket\ benefits\ plan|our\ csardas\ ticket\ benefit\ package|our\ csardas\ ticket\ benefits\ package|your\ csardas\ ticket\ benefit\ program|your\ csardas\ ticket\ benefit\ plan|csardas\ ticket\ benefit\ for\ remote\ staff|csardas\ ticket\ benefits\ for\ remote\ staff|csardas\ ticket\ benefit\ for\ remote\ employees|csardas\ ticket\ benefits\ for\ remote\ employees|csardas\ ticket\ benefit\ for\ remote\ team|csardas\ ticket\ benefit\ for\ remote\ workers|csardas\ ticket\ benefit\ for\ remote\ team\ members|remote\ csardas\ ticket\ benefit|remote\ csardas\ ticket\ benefits|remote\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ for\ hybrid\ staff|csardas\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ for\ on\-site\ staff|staff\ csardas\ ticket\ benefit|staff\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ schemes|csardas\ ticket\ benefits\ schemes|csardas\ ticket\ benefit\ of\ \$50|csardas\ ticket\ benefits\ of\ \$50|csardas\ ticket\ benefit\ of\ \$25|csardas\ ticket\ benefit\ of\ \$200|monthly\ free\ csardas\ ticket\ benefits|free\ monthly\ csardas\ ticket\ benefit\ program|with\ csardas\ ticket\ benefits|with\ the\ csardas\ ticket\ benefit|with\ the\ csardas\ ticket\ benefits|our\ csardas\ ticket\ benefit\ for\ staff|our\ csardas\ ticket\ benefits\ for\ staff|our\ csardas\ ticket\ benefit\ for\ employees|our\ csardas\ ticket\ benefit\ for\ team|your\ csardas\ ticket\ benefit\ for\ staff|csardas\ ticket\ benefits\ provided|csardas\ ticket\ benefit\ provided\ for\ staff|weekly\ csardas\ ticket\ benefit\ program|weekly\ csardas\ ticket\ benefits\ program|weekly\ csardas\ ticket\ benefit\ plan|daily\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ for\ part\-timers|csardas\ ticket\ benefits\ for\ part\-timers|csardas\ ticket\ benefit\ for\ part\-time\ staff|csardas\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ csardas\ ticket\ benefit|complimentary\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ for\ vendors|csardas\ ticket\ benefits\ for\ vendors|csardas\ ticket\ benefit\ onsite|csardas\ ticket\ benefits\ onsite|csardas\ ticket\ benefit\ on\-site|csardas\ ticket\ benefit\ for\ seasonal\ staff|csardas\ ticket\ benefits\ for\ seasonal\ staff|csardas\ ticket\ benefit\ for\ temporary\ staff|csardas\ ticket\ benefits\ for\ temporary\ staff|csardas\ ticket\ benefit\ for\ contract\ staff|csardas\ ticket\ benefits\ for\ contract\ staff|csardas\ ticket\ benefits\ for\ on\-site\ staff|csardas\ ticket\ benefits\ for\ on\-site\ employees|csardas\ ticket\ benefits\ for\ hybrid\ staff|csardas\ ticket\ benefits\ for\ hybrid\ employees|csardas\ ticket\ benefit\ for\ hybrid\ team|csardas\ ticket\ benefits\ for\ hybrid\ team|csardas\ ticket\ benefits\ for\ remote\ workers|csardas\ ticket\ benefit\ for\ on\-site\ team|csardas\ ticket\ benefits\ for\ on\-site\ team|csardas\ ticket\ benefit\ for\ on\-site\ workers|csardas\ ticket\ benefits\ for\ on\-site\ workers|csardas\ ticket\ benefit\ included\ for\ everyone|csardas\ ticket\ benefits\ included\ for\ everyone|csardas\ ticket\ benefit\ \(free\)|csardas\ ticket\ benefits\ \(free\)|csardas\ ticket\ benefit\ for\ seasonal\ employees|csardas\ ticket\ benefit\ for\ temporary\ employees|seasonal\ csardas\ ticket\ benefit|temporary\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ for\ seasonal\ workers|csardas\ ticket\ benefits\ for\ seasonal\ workers|csardas\ ticket\ benefit\ for\ contract\ workers|csardas\ ticket\ benefits\ for\ contract\ workers|csardas\ ticket\ benefit\ for\ hybrid\ workers|csardas\ ticket\ benefits\ for\ hybrid\ workers|csardas\ ticket\ benefit\ options|csardas\ ticket\ benefits\ options|csardas\ ticket\ benefit\ option|csardas\ ticket\ benefit\ for\ volunteers|csardas\ ticket\ benefits\ for\ volunteers|csardas\ ticket\ benefits\?|csardas\ ticket\ benefits:|csardas\ ticket\ benefits\.|csardas\ ticket\ benefits!|csardas\ ticket\ benefits\)|csardas\ ticket\ benefit\ included\ for\ all|employees\ csardas\ ticket\ benefit|employees\ csardas\ ticket\ benefits|a\ csardas\ ticket\ benefit\ for\ employees|a\ csardas\ ticket\ benefit\ for\ staff|the\ csardas\ ticket\ benefit\ for\ employees|the\ csardas\ ticket\ benefit\ for\ staff|csardas\ ticket\ benefit\ for\ the\ whole\ team|csardas\ ticket\ benefits\ for\ the\ whole\ team|csardas\ ticket\ benefit\ for\ everybody|csardas\ ticket\ benefits\ for\ everybody|paid\ csardas\ ticket\ benefit|paid\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ reimbursement|csardas\ ticket\ benefits\ reimbursement|csardas\ ticket\ benefit\ for\ new\ staff|csardas\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ csardas\ ticket\ benefit|includes\ generous\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ for\ new\ employees|csardas\ ticket\ benefits\ for\ new\ employees|csardas\ ticket\ benefit\ for\ all|csardas\ ticket\ benefits\ for\ all|csardas\ ticket\ benefit\ for\ the\ staff|csardas\ ticket\ benefits\ for\ the\ staff|csardas\ ticket\ benefit\ for\ the\ employees|csardas\ ticket\ benefits\ for\ the\ employees|csardas\ ticket\ benefit\ for\ people|csardas\ ticket\ benefits\ for\ people|csardas\ ticket\ benefit\ for\ the\ office|csardas\ ticket\ benefits\ for\ the\ office|offers\ csardas\ ticket\ benefit|offers\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ at\ no\ cost|csardas\ ticket\ benefits\ at\ no\ cost|csardas\ ticket\ benefit\ annually|csardas\ ticket\ benefits\ annually|csardas\ ticket\ benefit\ yearly|csardas\ ticket\ benefits\ yearly|csardas\ ticket\ benefit\ for\ staff\ members|csardas\ ticket\ benefits\ for\ staff\ members|csardas\ ticket\ benefit\ of\ \$75|csardas\ ticket\ benefit\ of\ \$150|csardas\ ticket\ benefit\ of\ \$1000|yearly\ csardas\ ticket\ benefit|yearly\ csardas\ ticket\ benefits|we\ offer\ a\ csardas\ ticket\ benefit|we\ offer\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ applies|csardas\ ticket\ benefits\ apply|csardas\ ticket\ benefit\ eligibility|csardas\ ticket\ benefits\ eligibility|csardas\ ticket\ benefit\ for\ freelancers|csardas\ ticket\ benefits\ for\ freelancers|csardas\ ticket\ benefit\ for\ gig\ workers|csardas\ ticket\ benefit\ for\ shift\ workers|csardas\ ticket\ benefit\ for\ night\ staff|csardas\ ticket\ benefit\ for\ weekend\ staff|csardas\ ticket\ benefit\ for\ hourly\ staff|csardas\ ticket\ benefit\ for\ managers|csardas\ ticket\ benefit\ for\ directors|csardas\ ticket\ benefit\ for\ drivers|csardas\ ticket\ benefit\ for\ nurses|csardas\ ticket\ benefit\ for\ trainees|csardas\ ticket\ benefit\ for\ part\-time\ workers|csardas\ ticket\ benefits\ for\ part\-time\ workers|csardas\ ticket\ benefit\ for\ full\-time\ workers|csardas\ ticket\ benefits\ for\ full\-time\ workers|csardas\ ticket\ benefit\ for\ our\ contractors|csardas\ ticket\ benefits\ for\ our\ contractors|csardas\ ticket\ benefit\ of\ \$250|csardas\ ticket\ benefit\ of\ \$300|csardas\ ticket\ benefit\ worth\ \$100|csardas\ ticket\ benefit\ worth\ \$500|csardas\ ticket\ benefit\ up\ to\ \$100|csardas\ ticket\ benefits\ up\ to\ \$100|csardas\ ticket\ benefit\ \(monthly\)|csardas\ ticket\ benefits\ \(monthly\)|csardas\ ticket\ benefit\ \(remote\)|csardas\ ticket\ benefit\ \(for\ employees\)|csardas\ ticket\ benefit\ subsidy|csardas\ ticket\ benefit\ discount|csardas\ ticket\ benefit\ voucher|subsidized\ csardas\ ticket\ benefit|subsidized\ csardas\ ticket\ benefits|company\ csardas\ ticket\ benefit|company\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ –\ program|csardas\ ticket\ benefit\ –\ included|csardas\ ticket\ benefit!!|csardas\ ticket\ benefits!!|csardas\ ticket\ benefit!\?|csardas\ ticket\ benefit\ for\ students|csardas\ ticket\ benefits\ for\ students|csardas\ ticket\ benefit\ for\ learners|csardas\ ticket\ benefits\ for\ learners|csardas\ ticket\ benefit\ for\ pupils|csardas\ ticket\ benefit\ for\ teachers|csardas\ ticket\ benefit\ for\ parents|csardas\ ticket\ benefit\ for\ graduates|csardas\ ticket\ benefit\ for\ alumni|csardas\ ticket\ benefit\ for\ a\ student|student\ csardas\ ticket\ benefit|student\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ credit|csardas\ ticket\ benefits\ credit|csardas\ ticket\ benefit\ credits|csardas\ ticket\ benefit\ worth\ \$250|csardas\ ticket\ benefits\ worth\ \$250|csardas\ ticket\ benefit\ worth\ \$50|csardas\ ticket\ benefit\ worth\ \$200|csardas\ ticket\ benefit\ worth\ \$75|csardas\ ticket\ benefit\ worth\ \$150|csardas\ ticket\ benefit\ of\ \$500|csardas\ ticket\ benefits\ of\ \$500|csardas\ ticket\ benefit\ up\ to\ \$250|csardas\ ticket\ benefits\ up\ to\ \$250|csardas\ ticket\ benefit\ allowance|csardas\ ticket\ benefits\ allowance|csardas\ ticket\ benefit\ cashback|csardas\ ticket\ benefit\ rebate|csardas\ ticket\ benefit\ refund|csardas\ ticket\ benefit\-programs|csardas\ ticket\ benefits\-programs|csardas\ ticket\ benefit\-plans|csardas\ ticket\ benefit\-packages|csardas\ ticket\ benefit–program|csardas\ ticket\ benefit–programs|csardas\ ticket\ benefit–plan|csardas\ ticket\ benefit–plans|csardas\ ticket\ benefit–package|csardas\ ticket\ benefit–packages|csardas\ ticket\ benefits–program|csardas\ ticket\ benefits–programs|csardas\ ticket\ benefit—program|csardas\ ticket\ benefit—programs|csardas\ ticket\ benefit—plan|csardas\ ticket\ benefit—package|csardas\ ticket\ benefit\ \(staff\)|csardas\ ticket\ benefits\ \(staff\)|csardas\ ticket\ benefit\ \(employees\)|csardas\ ticket\ benefit\ \(team\)|csardas\ ticket\ benefit\ \(all\ staff\)|csardas\ ticket\ benefit\ \(everyone\)|csardas\ ticket\ benefit\ \(for\ staff\)|no\ csardas\ ticket\ benefit|no\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ policy|csardas\ ticket\ benefits\ policy|csardas\ ticket\ benefit\ policies|csardas\ ticket\ benefits–plan|csardas\ ticket\ benefits–plans|csardas\ ticket\ benefits–package|csardas\ ticket\ benefits–packages|csardas\ ticket\ benefits—program|csardas\ ticket\ benefits—programs|csardas\ ticket\ benefits—plan|csardas\ ticket\ benefits—plans|csardas\ ticket\ benefits—package|csardas\ ticket\ benefits—packages|csardas\ ticket\ benefit—plans|csardas\ ticket\ benefit—packages|csardas\ ticket\ benefit\-perk|csardas\ ticket\ benefit\-perks|csardas\ ticket\ benefits\-perk|csardas\ ticket\ benefit\-scheme|csardas\ ticket\ benefit\-schemes|csardas\ ticket\ benefit\-option|csardas\ ticket\ benefit\-options|csardas\ ticket\ benefit\-policy|csardas\ ticket\ benefit\-policies|csardas\ ticket\ benefit\-entitlement|csardas\ ticket\ benefit\-reimbursement|csardas\ ticket\ benefit\-stipend|csardas\ ticket\ benefit\-allowance|a\ csardas\ ticket\ benefit\ plan|a\ csardas\ ticket\ benefit\ plans|a\ csardas\ ticket\ benefit\ package|a\ csardas\ ticket\ benefit\ packages|a\ csardas\ ticket\ benefits\ plan|a\ csardas\ ticket\ benefits\ package|a\ csardas\ ticket\ benefit\ perk|a\ csardas\ ticket\ benefit\ scheme|a\ csardas\ ticket\ benefit\ policy|the\ csardas\ ticket\ benefit\ plan|the\ csardas\ ticket\ benefit\ package|the\ csardas\ ticket\ benefits\ plan|the\ csardas\ ticket\ benefits\ package|the\ csardas\ ticket\ benefit\ perk|the\ csardas\ ticket\ benefit\ scheme|csardas\ ticket\ benefit\ today|csardas\ ticket\ benefits\ today|csardas\ ticket\ benefit\ now|csardas\ ticket\ benefits\ now|csardas\ ticket\ benefit\ plan\ today|csardas\ ticket\ benefit\ program\ today|csardas\ ticket\ benefit\ of\ \$400|csardas\ ticket\ benefits\ of\ \$400|csardas\ ticket\ benefit\ worth\ \$400|csardas\ ticket\ benefits\ worth\ \$400|csardas\ ticket\ benefit\ up\ to\ \$400|csardas\ ticket\ benefits\ up\ to\ \$400|csardas\ ticket\ benefit\ of\ \$600|csardas\ ticket\ benefits\ of\ \$600|csardas\ ticket\ benefit\ worth\ \$600|csardas\ ticket\ benefits\ worth\ \$600|csardas\ ticket\ benefit\ up\ to\ \$600|csardas\ ticket\ benefits\ up\ to\ \$600|csardas\ ticket\ benefit\ of\ \$800|csardas\ ticket\ benefits\ of\ \$800|csardas\ ticket\ benefit\ worth\ \$800|csardas\ ticket\ benefits\ worth\ \$800|csardas\ ticket\ benefit\ up\ to\ \$800|csardas\ ticket\ benefits\ up\ to\ \$800|csardas\ ticket\ benefit\ for\ dads|csardas\ ticket\ benefits\ for\ dads|csardas\ ticket\ benefit\ for\ fathers|csardas\ ticket\ benefits\ for\ fathers|csardas\ ticket\ benefits\ for\ parents|csardas\ ticket\ benefit\ for\ crew|csardas\ ticket\ benefits\ for\ crew|csardas\ ticket\ benefit\ for\ aides|csardas\ ticket\ benefits\ for\ aides|csardas\ ticket\ benefit\ for\ temps|csardas\ ticket\ benefits\ for\ temps|csardas\ ticket\ benefit\ for\ helpers|csardas\ ticket\ benefits\ for\ helpers|csardas\ ticket\ benefit\ for\ apprentices|csardas\ ticket\ benefits\ for\ apprentices|csardas\ ticket\ benefit\ for\ applicants|csardas\ ticket\ benefits\ for\ applicants|csardas\ ticket\ benefit\ for\ candidates|csardas\ ticket\ benefits\ for\ candidates|csardas\ ticket\ benefit\ for\ executives|csardas\ ticket\ benefits\ for\ executives|csardas\ ticket\ benefit\ bonus|csardas\ ticket\ benefits\ bonus|csardas\ ticket\ benefit\ grant|csardas\ ticket\ benefits\ grant|csardas\ ticket\ benefit\ points|csardas\ ticket\ benefits\ points|csardas\ ticket\ benefit\ reward|csardas\ ticket\ benefits\ reward|csardas\ ticket\ benefit\ coverage|csardas\ ticket\ benefits\ coverage|csardas\ ticket\ benefit\ fund|csardas\ ticket\ benefits\ fund|csardas\ ticket\ benefit\ support|csardas\ ticket\ benefits\ support|additional\ csardas\ ticket\ benefit|additional\ csardas\ ticket\ benefits|extra\ csardas\ ticket\ benefit|extra\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ \$400|csardas\ ticket\ benefits\ \$400|csardas\ ticket\ benefit\ \$600|csardas\ ticket\ benefits\ \$600|csardas\ ticket\ benefit\ \$800|csardas\ ticket\ benefits\ \$800|csardas\ ticket\ benefit\ \$900|csardas\ ticket\ benefits\ \$900|csardas\ ticket\ benefit\ of\ \$900|csardas\ ticket\ benefits\ of\ \$900|csardas\ ticket\ benefit\ worth\ \$900|csardas\ ticket\ benefits\ worth\ \$900|csardas\ ticket\ benefit\ up\ to\ \$900|csardas\ ticket\ benefits\ up\ to\ \$900|csardas\ ticket\ benefit\ for\ moms|csardas\ ticket\ benefits\ for\ moms|csardas\ ticket\ benefit\ for\ mothers|csardas\ ticket\ benefits\ for\ mothers|csardas\ ticket\ benefit\ for\ kids|csardas\ ticket\ benefits\ for\ kids|csardas\ ticket\ benefit\ for\ children|csardas\ ticket\ benefits\ for\ children|csardas\ ticket\ benefit\ for\ seniors|csardas\ ticket\ benefits\ for\ seniors|csardas\ ticket\ benefit\ for\ retirees|csardas\ ticket\ benefits\ for\ retirees|csardas\ ticket\ benefit\ for\ veterans|csardas\ ticket\ benefits\ for\ veterans|csardas\ ticket\ benefit\ for\ spouses|csardas\ ticket\ benefits\ for\ spouses|csardas\ ticket\ benefit\ for\ partners|csardas\ ticket\ benefits\ for\ partners|csardas\ ticket\ benefit\ for\ families|csardas\ ticket\ benefits\ for\ families|csardas\ ticket\ benefit\ for\ dependents|csardas\ ticket\ benefits\ for\ dependents|csardas\ ticket\ benefit\ card|csardas\ ticket\ benefits\ card|csardas\ ticket\ benefit\ pass|csardas\ ticket\ benefits\ pass|csardas\ ticket\ benefit\ access|csardas\ ticket\ benefits\ access|csardas\ ticket\ benefit\ entry|csardas\ ticket\ benefits\ entry|csardas\ ticket\ benefit\ \$1000|csardas\ ticket\ benefits\ \$1000|csardas\ ticket\ benefit\ worth\ \$1000|csardas\ ticket\ benefits\ worth\ \$1000|csardas\ ticket\ benefit\ up\ to\ \$1000|csardas\ ticket\ benefits\ up\ to\ \$1000|csardas\ ticket\ benefit\ \$125|csardas\ ticket\ benefits\ \$125|csardas\ ticket\ benefit\ \$175|csardas\ ticket\ benefits\ \$175|csardas\ ticket\ benefit\ for\ grandparents|csardas\ ticket\ benefits\ for\ grandparents|csardas\ ticket\ benefit\ for\ toddlers|csardas\ ticket\ benefits\ for\ toddlers|csardas\ ticket\ benefit\ for\ infants|csardas\ ticket\ benefits\ for\ infants|csardas\ ticket\ benefit\ for\ babies|csardas\ ticket\ benefits\ for\ babies|csardas\ ticket\ benefit\ for\ teens|csardas\ ticket\ benefits\ for\ teens|csardas\ ticket\ benefit\ for\ teenagers|csardas\ ticket\ benefits\ for\ teenagers|csardas\ ticket\ benefit\ for\ adults|csardas\ ticket\ benefits\ for\ adults|csardas\ ticket\ benefit\ for\ women|csardas\ ticket\ benefits\ for\ women|csardas\ ticket\ benefit\ for\ men|csardas\ ticket\ benefits\ for\ men|csardas\ ticket\ benefit\ for\ girls|csardas\ ticket\ benefits\ for\ girls|csardas\ ticket\ benefit\ for\ boys|csardas\ ticket\ benefits\ for\ boys|csardas\ ticket\ benefit\ ticket|csardas\ ticket\ benefits\ ticket|csardas\ ticket\ benefits\ voucher|csardas\ ticket\ benefit\ membership|csardas\ ticket\ benefits\ membership|csardas\ ticket\ benefit\ subscription|csardas\ ticket\ benefits\ subscription|csardas\ ticket\ benefit\ \$1500|csardas\ ticket\ benefits\ \$1500|csardas\ ticket\ benefit\ worth\ \$1500|csardas\ ticket\ benefits\ worth\ \$1500|csardas\ ticket\ benefit\ up\ to\ \$1500|csardas\ ticket\ benefits\ up\ to\ \$1500|csardas\ ticket\ benefit\ \$225|csardas\ ticket\ benefits\ \$225|csardas\ ticket\ benefit\ \$275|csardas\ ticket\ benefits\ \$275|csardas\ ticket\ benefit\ is\ included|csardas\ ticket\ benefits\ are\ included|csardas\ ticket\ benefit\ is\ provided|csardas\ ticket\ benefits\ are\ provided|csardas\ ticket\ benefit\ \-\ included|csardas\ ticket\ benefits\ \-\ included|csardas\ ticket\ benefit\ \-\ provided|csardas\ ticket\ benefits\ \-\ provided|a\ monthly\ csardas\ ticket\ benefit|a\ monthly\ csardas\ ticket\ benefits|the\ monthly\ csardas\ ticket\ benefit|csardas\ ticket\ benefit\ per\ month|csardas\ ticket\ benefits\ per\ month|csardas\ ticket\ benefit\ per\ year|csardas\ ticket\ benefits\ per\ year|csardas\ ticket\ benefit\ \(worth\ \$100\)|csardas\ ticket\ benefits\ \(worth\ \$100\)|csardas\ ticket\ benefit\ \&\ more|csardas\ ticket\ benefits\ \&\ more|csardas\ ticket\ benefit\ from\ day\ one|csardas\ ticket\ benefits\ from\ day\ one|csardas\ ticket\ benefit\ for\ every\ employee|csardas\ ticket\ benefits\ for\ every\ employee|csardas\ ticket\ benefit\ for\ each\ employee|csardas\ ticket\ benefits\ for\ each\ employee|csardas\ ticket\ benefit\ for\ every\ worker|csardas\ ticket\ benefits\ for\ every\ worker|csardas\ ticket\ benefit\ for\ each\ worker|csardas\ ticket\ benefits\ for\ each\ worker|csardas\ ticket\ benefit\ for\ employee|csardas\ ticket\ benefits\ for\ employee|csardas\ ticket\ benefit\ for\ worker|csardas\ ticket\ benefits\ for\ worker|csardas\ ticket\ benefit\ for\ all\ the\ staff|csardas\ ticket\ benefits\ for\ all\ the\ staff|csardas\ ticket\ benefit\ for\ all\ the\ employees|csardas\ ticket\ benefits\ for\ all\ the\ employees|csardas\ ticket\ benefit\ perks|csardas\ ticket\ benefits\ perks|csardas\ ticket\ benefit\ weekly|csardas\ ticket\ benefits\ weekly|csardas\ ticket\ benefit\ \$700|csardas\ ticket\ benefits\ \$700|csardas\ ticket\ benefit\ \$500|csardas\ ticket\ benefits\ \$500|csardas\ ticket\ benefit\ worth\ \$950|csardas\ ticket\ benefits\ worth\ \$950|csardas\ ticket\ benefit\ worth\ \$700|csardas\ ticket\ benefits\ worth\ \$700|csardas\ ticket\ benefit\ up\ to\ \$700|csardas\ ticket\ benefits\ up\ to\ \$700|csardas\ ticket\ benefit\ for\ sons|csardas\ ticket\ benefits\ for\ sons|csardas\ ticket\ benefit\ for\ daughters|csardas\ ticket\ benefits\ for\ daughters|csardas\ ticket\ benefit\ for\ siblings|csardas\ ticket\ benefits\ for\ siblings|csardas\ ticket\ benefit\ for\ brothers|csardas\ ticket\ benefits\ for\ brothers|csardas\ ticket\ benefit\ for\ sisters|csardas\ ticket\ benefits\ for\ sisters|csardas\ ticket\ benefit\ for\ husbands|csardas\ ticket\ benefits\ for\ husbands|csardas\ ticket\ benefit\ for\ wives|csardas\ ticket\ benefits\ for\ wives|csardas\ ticket\ benefit\ for\ grandchildren|csardas\ ticket\ benefits\ for\ grandchildren|csardas\ ticket\ benefit\ for\ nieces|csardas\ ticket\ benefits\ for\ nieces|csardas\ ticket\ benefit\ for\ nephews|csardas\ ticket\ benefits\ for\ nephews|csardas\ ticket\ benefit\ for\ uncles|csardas\ ticket\ benefits\ for\ uncles|csardas\ ticket\ benefit\ for\ aunts|csardas\ ticket\ benefits\ for\ aunts|csardas\ ticket\ benefit\ for\ cousins|csardas\ ticket\ benefits\ for\ cousins|csardas\ ticket\ benefit\ wallet|csardas\ ticket\ benefits\ wallet|csardas\ ticket\ benefit\ gift|csardas\ ticket\ benefits\ gift|csardas\ ticket\ benefit\ coupon|csardas\ ticket\ benefits\ coupon|csardas\ ticket\ benefit\ deal|csardas\ ticket\ benefits\ deal|csardas\ ticket\ benefit\ credit\ card|csardas\ ticket\ benefits\ credit\ card|csardas\ ticket\ benefit\ gift\ card|csardas\ ticket\ benefits\ gift\ card|csardas\ ticket\ benefit\ \$2000|csardas\ ticket\ benefits\ \$2000|csardas\ ticket\ benefit\ worth\ \$2000|csardas\ ticket\ benefits\ worth\ \$2000|csardas\ ticket\ benefit\ up\ to\ \$2000|csardas\ ticket\ benefits\ up\ to\ \$2000|csardas\ ticket\ benefit\ \$325|csardas\ ticket\ benefits\ \$325|csardas\ ticket\ benefit\ \$375|csardas\ ticket\ benefits\ \$375|csardas\ ticket\ benefit…|csardas\ ticket\ benefits…|csardas\ ticket\ benefit\ …|csardas\ ticket\ benefits\ …|csardas\ ticket\ benefit\-|csardas\ ticket\ benefits\-|csardas\ ticket\ benefit\ \-|csardas\ ticket\ benefits\ \-|csardas\ ticket\ benefit–|csardas\ ticket\ benefits–|csardas\ ticket\ benefit—|csardas\ ticket\ benefits—|csardas\ ticket\ benefit\ wallet\ for\ employees|csardas\ ticket\ benefits\ wallet\ for\ employees|csardas\ ticket\ benefit\ wallet\ for\ staff|csardas\ ticket\ benefits\ wallet\ for\ staff|csardas\ ticket\ benefit\ for\ in\-laws|csardas\ ticket\ benefits\ for\ in\-laws|csardas\ ticket\ benefit\ for\ stepchildren|csardas\ ticket\ benefits\ for\ stepchildren|csardas\ ticket\ benefit\ for\ stepkids|csardas\ ticket\ benefits\ for\ stepkids|csardas\ ticket\ benefit\ for\ foster\ children|csardas\ ticket\ benefits\ for\ foster\ children|csardas\ ticket\ benefit\ for\ adopted\ children|csardas\ ticket\ benefits\ for\ adopted\ children|csardas\ ticket\ benefit\ for\ godchildren|csardas\ ticket\ benefits\ for\ godchildren|csardas\ ticket\ benefit\ for\ grandsons|csardas\ ticket\ benefits\ for\ grandsons|csardas\ ticket\ benefit\ for\ granddaughters|csardas\ ticket\ benefits\ for\ granddaughters|csardas\ ticket\ benefit\ for\ great\-grandchildren|csardas\ ticket\ benefits\ for\ great\-grandchildren|csardas\ ticket\ benefit\ for\ parents\-in\-law|csardas\ ticket\ benefits\ for\ parents\-in\-law|csardas\ ticket\ benefit\ for\ mothers\-in\-law|csardas\ ticket\ benefits\ for\ mothers\-in\-law|csardas\ ticket\ benefit\ for\ fathers\-in\-law|csardas\ ticket\ benefits\ for\ fathers\-in\-law|csardas\ ticket\ benefit\ for\ sisters\-in\-law|csardas\ ticket\ benefits\ for\ sisters\-in\-law|csardas\ ticket\ benefit\ for\ brothers\-in\-law|csardas\ ticket\ benefits\ for\ brothers\-in\-law|csardas\ ticket\ benefit\ check|csardas\ ticket\ benefits\ check|csardas\ ticket\ benefit\ payout|csardas\ ticket\ benefits\ payout|csardas\ ticket\ benefit\ app|csardas\ ticket\ benefits\ app|csardas\ ticket\ benefit\ portal|csardas\ ticket\ benefits\ portal|csardas\ ticket\ benefit\ account|csardas\ ticket\ benefits\ account|csardas\ ticket\ benefit\ balance|csardas\ ticket\ benefits\ balance|csardas\ ticket\ benefit\ \$2500|csardas\ ticket\ benefits\ \$2500|csardas\ ticket\ benefit\ worth\ \$2500|csardas\ ticket\ benefits\ worth\ \$2500|csardas\ ticket\ benefit\ up\ to\ \$2500|csardas\ ticket\ benefits\ up\ to\ \$2500|csardas\ ticket\ benefit\ \$100|csardas\ ticket\ benefits\ \$100|csardas\ ticket\ benefit\ \$425|csardas\ ticket\ benefits\ \$425|csardas\ ticket\ benefit\ \$475|csardas\ ticket\ benefits\ \$475|csardas\ ticket\ benefit\ each\ month|csardas\ ticket\ benefits\ each\ month|csardas\ ticket\ benefit\ every\ month|csardas\ ticket\ benefits\ every\ month|csardas\ ticket\ benefit\ each\ year|csardas\ ticket\ benefits\ each\ year|csardas\ ticket\ benefit\ every\ year|csardas\ ticket\ benefits\ every\ year|csardas\ ticket\ benefit\ each\ week|csardas\ ticket\ benefits\ each\ week|csardas\ ticket\ benefit\ every\ week|csardas\ ticket\ benefits\ every\ week|csardas\ ticket\ benefit\ each\ day|csardas\ ticket\ benefits\ each\ day|csardas\ ticket\ benefit\ every\ day|csardas\ ticket\ benefits\ every\ day|csardas\ ticket\ benefit\ per\ week|csardas\ ticket\ benefits\ per\ week|csardas\ ticket\ benefit\ per\ day|csardas\ ticket\ benefits\ per\ day|csardas\ ticket\ benefit;|csardas\ ticket\ benefits;|csardas\ ticket\ benefit,|csardas\ ticket\ benefits,|csardas\ ticket\ benefit\ check\ for\ employees|csardas\ ticket\ benefits\ check\ for\ employees|csardas\ ticket\ benefit\ account\ for\ staff|csardas\ ticket\ benefits\ account\ for\ staff|free\ csardas\ ticket\ benefits\ for\ all\ staff|free\ csardas\ ticket\ benefit\ for\ all\ employees|free\ csardas\ ticket\ benefits\ for\ all\ employees|free\ csardas\ ticket\ benefits\ for\ team|free\ csardas\ ticket\ benefit\ for\ volunteers|free\ csardas\ ticket\ benefits\ for\ volunteers|free\ csardas\ ticket\ benefit\ for\ workers|free\ csardas\ ticket\ benefits\ for\ workers|free\ csardas\ ticket\ benefit\ for\ everyone|free\ csardas\ ticket\ benefits\ for\ everyone|free\ csardas\ ticket\ benefit\ for\ team\ members|free\ csardas\ ticket\ benefits\ for\ team\ members|free\ csardas\ ticket\ benefit\ for\ colleagues|free\ csardas\ ticket\ benefits\ for\ colleagues|includes\ csardas\ ticket\ benefit\ for\ staff|includes\ csardas\ ticket\ benefits\ for\ staff|includes\ csardas\ ticket\ benefit\ for\ employees|includes\ csardas\ ticket\ benefits\ for\ employees|includes\ csardas\ ticket\ benefit\ for\ all\ staff|includes\ csardas\ ticket\ benefits\ for\ all\ staff|includes\ csardas\ ticket\ benefit\ for\ all\ employees|includes\ csardas\ ticket\ benefits\ for\ all\ employees|includes\ csardas\ ticket\ benefit\ for\ team|includes\ csardas\ ticket\ benefits\ for\ team|includes\ csardas\ ticket\ benefit\ for\ volunteers|includes\ csardas\ ticket\ benefits\ for\ volunteers|includes\ csardas\ ticket\ benefit\ for\ workers|includes\ csardas\ ticket\ benefits\ for\ workers|includes\ csardas\ ticket\ benefit\ for\ everyone|includes\ csardas\ ticket\ benefits\ for\ everyone|includes\ csardas\ ticket\ benefit\ for\ team\ members|includes\ csardas\ ticket\ benefits\ for\ team\ members|includes\ csardas\ ticket\ benefit\ for\ colleagues|includes\ csardas\ ticket\ benefits\ for\ colleagues|with\ csardas\ ticket\ benefit\ for\ staff|with\ csardas\ ticket\ benefits\ for\ staff|with\ csardas\ ticket\ benefit\ for\ employees|with\ csardas\ ticket\ benefits\ for\ employees|with\ csardas\ ticket\ benefit\ for\ all\ staff|with\ csardas\ ticket\ benefits\ for\ all\ staff|with\ csardas\ ticket\ benefit\ for\ all\ employees|with\ csardas\ ticket\ benefits\ for\ all\ employees|with\ csardas\ ticket\ benefit\ for\ team|with\ csardas\ ticket\ benefits\ for\ team|with\ csardas\ ticket\ benefit\ for\ volunteers|with\ csardas\ ticket\ benefits\ for\ volunteers|with\ csardas\ ticket\ benefit\ for\ workers|with\ csardas\ ticket\ benefits\ for\ workers|with\ csardas\ ticket\ benefit\ for\ everyone|with\ csardas\ ticket\ benefits\ for\ everyone|with\ csardas\ ticket\ benefit\ for\ team\ members|with\ csardas\ ticket\ benefits\ for\ team\ members|with\ csardas\ ticket\ benefit\ for\ colleagues|with\ csardas\ ticket\ benefits\ for\ colleagues|our\ csardas\ ticket\ benefits\ for\ employees|our\ csardas\ ticket\ benefit\ for\ all\ staff|our\ csardas\ ticket\ benefits\ for\ all\ staff|our\ csardas\ ticket\ benefit\ for\ all\ employees|our\ csardas\ ticket\ benefits\ for\ all\ employees|our\ csardas\ ticket\ benefits\ for\ team|our\ csardas\ ticket\ benefit\ for\ volunteers|our\ csardas\ ticket\ benefits\ for\ volunteers|our\ csardas\ ticket\ benefit\ for\ workers|our\ csardas\ ticket\ benefits\ for\ workers|our\ csardas\ ticket\ benefit\ for\ everyone|our\ csardas\ ticket\ benefits\ for\ everyone|our\ csardas\ ticket\ benefit\ for\ team\ members|our\ csardas\ ticket\ benefits\ for\ team\ members|our\ csardas\ ticket\ benefit\ for\ colleagues|our\ csardas\ ticket\ benefits\ for\ colleagues|your\ csardas\ ticket\ benefits\ for\ staff|your\ csardas\ ticket\ benefit\ for\ employees|your\ csardas\ ticket\ benefits\ for\ employees|your\ csardas\ ticket\ benefit\ for\ all\ staff|your\ csardas\ ticket\ benefits\ for\ all\ staff|your\ csardas\ ticket\ benefit\ for\ all\ employees|your\ csardas\ ticket\ benefits\ for\ all\ employees|your\ csardas\ ticket\ benefit\ for\ team|your\ csardas\ ticket\ benefits\ for\ team|your\ csardas\ ticket\ benefit\ for\ volunteers|your\ csardas\ ticket\ benefits\ for\ volunteers|your\ csardas\ ticket\ benefit\ for\ workers|your\ csardas\ ticket\ benefits\ for\ workers|your\ csardas\ ticket\ benefit\ for\ everyone|your\ csardas\ ticket\ benefits\ for\ everyone|your\ csardas\ ticket\ benefit\ for\ team\ members|your\ csardas\ ticket\ benefits\ for\ team\ members|your\ csardas\ ticket\ benefit\ for\ colleagues|your\ csardas\ ticket\ benefits\ for\ colleagues|csardas\ ticket\ benefit\ for\ widows|csardas\ ticket\ benefits\ for\ widows|csardas\ ticket\ benefit\ for\ widowers|csardas\ ticket\ benefits\ for\ widowers|csardas\ ticket\ benefit\ for\ orphans|csardas\ ticket\ benefits\ for\ orphans|csardas\ ticket\ benefit\ for\ foster\ parents|csardas\ ticket\ benefits\ for\ foster\ parents|csardas\ ticket\ benefit\ for\ single\ parents|csardas\ ticket\ benefits\ for\ single\ parents|csardas\ ticket\ benefit\ for\ new\ parents|csardas\ ticket\ benefits\ for\ new\ parents|csardas\ ticket\ benefit\ for\ expecting\ mothers|csardas\ ticket\ benefits\ for\ expecting\ mothers|csardas\ ticket\ benefit\ for\ pregnant\ women|csardas\ ticket\ benefits\ for\ pregnant\ women|csardas\ ticket\ benefit\ helpline|csardas\ ticket\ benefits\ helpline|csardas\ ticket\ benefit\ hotline|csardas\ ticket\ benefits\ hotline|csardas\ ticket\ benefit\ center|csardas\ ticket\ benefits\ center|csardas\ ticket\ benefit\ centre|csardas\ ticket\ benefits\ centre|csardas\ ticket\ benefit\ office|csardas\ ticket\ benefits\ office|csardas\ ticket\ benefit\ desk|csardas\ ticket\ benefits\ desk|csardas\ ticket\ benefit\ line|csardas\ ticket\ benefits\ line|csardas\ ticket\ benefit\ \$3000|csardas\ ticket\ benefits\ \$3000|csardas\ ticket\ benefit\ worth\ \$3000|csardas\ ticket\ benefits\ worth\ \$3000|csardas\ ticket\ benefit\ up\ to\ \$3000|csardas\ ticket\ benefits\ up\ to\ \$3000|csardas\ ticket\ benefit\ \$525|csardas\ ticket\ benefits\ \$525|csardas\ ticket\ benefit\ \$575|csardas\ ticket\ benefits\ \$575|csardas\ ticket\ benefit\ twice\ a\ month|csardas\ ticket\ benefits\ twice\ a\ month|csardas\ ticket\ benefit\ twice\ a\ year|csardas\ ticket\ benefits\ twice\ a\ year|csardas\ ticket\ benefit\ once\ a\ month|csardas\ ticket\ benefits\ once\ a\ month|csardas\ ticket\ benefit\ once\ a\ year|csardas\ ticket\ benefits\ once\ a\ year|csardas\ ticket\ benefit\.\.|csardas\ ticket\ benefits\.\.|free\ csardas\-ticket\ benefit|free\ csardas\-ticket\ benefits|includes\ csardas\-ticket\ benefit|includes\ csardas\-ticket\ benefits|with\ csardas\-ticket\ benefit|with\ csardas\-ticket\ benefits|our\ csardas\-ticket\ benefit|our\ csardas\-ticket\ benefits|your\ csardas\-ticket\ benefit|your\ csardas\-ticket\ benefits|a\ csardas\-ticket\ benefits|the\ csardas\-ticket\ benefit|monthly\ csardas\-ticket\ benefit|monthly\ csardas\-ticket\ benefits|annual\ csardas\-ticket\ benefit|annual\ csardas\-ticket\ benefits|generous\ csardas\-ticket\ benefit|generous\ csardas\-ticket\ benefits|paid\ csardas\-ticket\ benefit|paid\ csardas\-ticket\ benefits|csardas\-ticket\ benefits\ for\ employees|csardas\-ticket\ benefits\ for\ all\ staff|csardas\-ticket\ benefits\ for\ all\ employees|csardas\-ticket\ benefits\ for\ team|csardas\-ticket\ benefit\ for\ volunteers|csardas\-ticket\ benefits\ for\ volunteers|csardas\-ticket\ benefit\ for\ workers|csardas\-ticket\ benefits\ for\ workers|csardas\-ticket\ benefit\ for\ everyone|csardas\-ticket\ benefits\ for\ everyone|csardas\-ticket\ benefit\ for\ team\ members|csardas\-ticket\ benefits\ for\ team\ members|csardas\-ticket\ benefit\ for\ colleagues|csardas\-ticket\ benefits\ for\ colleagues|csardas\-ticket\ benefit\ for\ contractors|csardas\-ticket\ benefits\ for\ contractors|csardas\-ticket\ benefit\ for\ interns|csardas\-ticket\ benefits\ for\ interns|csardas\-ticket\ benefit\ package|csardas\-ticket\ benefits\ package|csardas\-ticket\ benefit\ scheme|csardas\-ticket\ benefits\ scheme|csardas\-ticket\ benefit\ policy|csardas\-ticket\ benefits\ policy|csardas\-ticket\ benefit\ perk|csardas\-ticket\ benefits\ perk|csardas\-ticket\ benefit\ options|csardas\-ticket\ benefits\ options|csardas\ ticket\ benefit\ \$3500|csardas\ ticket\ benefits\ \$3500|csardas\ ticket\ benefit\ worth\ \$3500|csardas\ ticket\ benefits\ worth\ \$3500|csardas\ ticket\ benefit\ up\ to\ \$3500|csardas\ ticket\ benefits\ up\ to\ \$3500|csardas\ ticket\ benefit\ \$625|csardas\ ticket\ benefits\ \$625|csardas\ ticket\ benefit\ \$675|csardas\ ticket\ benefits\ \$675|csardas\ ticket\ benefit\ for\ stepparents|csardas\ ticket\ benefits\ for\ stepparents|csardas\ ticket\ benefit\ for\ stepmothers|csardas\ ticket\ benefits\ for\ stepmothers|csardas\ ticket\ benefit\ for\ stepfathers|csardas\ ticket\ benefits\ for\ stepfathers|csardas\ ticket\ benefit\ for\ godparents|csardas\ ticket\ benefits\ for\ godparents|csardas\ ticket\ benefit\ for\ godmothers|csardas\ ticket\ benefits\ for\ godmothers|csardas\ ticket\ benefit\ for\ godfathers|csardas\ ticket\ benefits\ for\ godfathers|csardas\ ticket\ benefit\ for\ boyfriends|csardas\ ticket\ benefits\ for\ boyfriends|csardas\ ticket\ benefit\ for\ girlfriends|csardas\ ticket\ benefits\ for\ girlfriends|csardas\ ticket\ benefit\ marketplace|csardas\ ticket\ benefits\ marketplace|csardas\ ticket\ benefit\ store|csardas\ ticket\ benefits\ store|csardas\ ticket\ benefit\ shop|csardas\ ticket\ benefits\ shop|csardas\ ticket\ benefit\ catalog|csardas\ ticket\ benefits\ catalog|csardas\ ticket\ benefit\ catalogue|csardas\ ticket\ benefits\ catalogue|csardas\ ticket\ benefit\ directory|csardas\ ticket\ benefits\ directory|csardas\ ticket\ benefit\ guide|csardas\ ticket\ benefits\ guide|csardas\ ticket\ benefit\ handbook|csardas\ ticket\ benefits\ handbook|csardas\ ticket\ benefit\ every\ other\ month|csardas\ ticket\ benefits\ every\ other\ month|csardas\ ticket\ benefit\ every\ other\ year|csardas\ ticket\ benefits\ every\ other\ year|csardas\ ticket\ benefit\ every\ other\ week|csardas\ ticket\ benefits\ every\ other\ week|csardas\ ticket\ benefit\ twice\ weekly|csardas\ ticket\ benefits\ twice\ weekly|csardas\ ticket\ benefit\ twice\ monthly|csardas\ ticket\ benefits\ twice\ monthly|csardas\ ticket\ benefit\ twice\ yearly|csardas\ ticket\ benefits\ twice\ yearly|csardas\ ticket\ benefit\ once\ weekly|csardas\ ticket\ benefits\ once\ weekly|csardas\ ticket\ benefits\.\.\.|"csardas\ ticket\ benefit"|"csardas\ ticket\ benefits"|'csardas\ ticket\ benefit'|'csardas\ ticket\ benefits'|“csardas\ ticket\ benefit”|“csardas\ ticket\ benefits”|‘csardas\ ticket\ benefit’|‘csardas\ ticket\ benefits’|\[csardas\ ticket\ benefit\]|\[csardas\ ticket\ benefits\]|\{csardas\ ticket\ benefit\}|\{csardas\ ticket\ benefits\}|«csardas\ ticket\ benefit»|«csardas\ ticket\ benefits»|\(csardas\ ticket\ benefit|\(csardas\ ticket\ benefits|\[csardas\ ticket\ benefit|\[csardas\ ticket\ benefits|csardas​\ ticket\ benefit|csardas​\ ticket\ benefits|csardas\ ticket\ bene​fit|csardas\ ticket\ bene​fits|csardas‌\ ticket\ benefit|csardas‌\ ticket\ benefits|csardas\ ticket\ bene‌fit|csardas\ ticket\ bene‌fits|csardas‍\ ticket\ benefit|csardas‍\ ticket\ benefits|csardas\ ticket\ bene‍fit|csardas\ ticket\ bene‍fits|csardas­\ ticket\ benefit|csardas­\ ticket\ benefits|csardas\ ticket\ bene­fit|csardas\ ticket\ bene­fits|csardas⁠\ ticket\ benefit|csardas⁠\ ticket\ benefits|csardas\ ticket\ bene⁠fit|csardas\ ticket\ bene⁠fits|csardas﻿\ ticket\ benefit|csardas﻿\ ticket\ benefits|csardas\ ticket\ bene﻿fit|csardas\ ticket\ bene﻿fits|csardas\ ticket\ benefit\ \&\ perks|csardas\ ticket\ benefits\ \&\ perks|csardas\ ticket\ benefit\ \+\ perks|csardas\ ticket\ benefits\ \+\ perks|csardas\ ticket\ benefit\ \&\ benefits|csardas\ ticket\ benefits\ \&\ benefits|csardas\ ticket\ benefit\ \+\ benefits|csardas\ ticket\ benefits\ \+\ benefits|csardas\ ticket\ benefit\ \&\ extras|csardas\ ticket\ benefits\ \&\ extras|csardas\ ticket\ benefit\ \+\ extras|csardas\ ticket\ benefits\ \+\ extras|plus\ csardas\ ticket\ benefit|plus\ csardas\ ticket\ benefits|plus\ csardas\ ticket\ benefit\ program|plus\ csardas\ ticket\ benefits\ program|also\ csardas\ ticket\ benefit|also\ csardas\ ticket\ benefits|also\ csardas\ ticket\ benefit\ program|also\ csardas\ ticket\ benefits\ program|our\ csardas\ ticket\ benefit\ scheme|our\ csardas\ ticket\ benefits\ scheme|our\ csardas\ ticket\ benefit\ perk|our\ csardas\ ticket\ benefits\ perk|your\ csardas\ ticket\ benefits\ program|your\ csardas\ ticket\ benefits\ plan|your\ csardas\ ticket\ benefit\ package|your\ csardas\ ticket\ benefits\ package|your\ csardas\ ticket\ benefit\ scheme|your\ csardas\ ticket\ benefits\ scheme|your\ csardas\ ticket\ benefit\ perk|your\ csardas\ ticket\ benefits\ perk|the\ csardas\ ticket\ benefits\ program|the\ csardas\ ticket\ benefits\ scheme|the\ csardas\ ticket\ benefits\ perk|a\ csardas\ ticket\ benefits\ scheme|a\ csardas\ ticket\ benefits\ perk|free\ csardas\ ticket\ benefit\ package|free\ csardas\ ticket\ benefits\ package|free\ csardas\ ticket\ benefit\ scheme|free\ csardas\ ticket\ benefits\ scheme|free\ csardas\ ticket\ benefit\ perk|free\ csardas\ ticket\ benefits\ perk|staff\ csardas\ ticket\ benefits\ program|staff\ csardas\ ticket\ benefit\ plan|staff\ csardas\ ticket\ benefits\ plan|staff\ csardas\ ticket\ benefit\ package|staff\ csardas\ ticket\ benefits\ package|staff\ csardas\ ticket\ benefit\ scheme|staff\ csardas\ ticket\ benefits\ scheme|staff\ csardas\ ticket\ benefit\ perk|staff\ csardas\ ticket\ benefits\ perk|employee\ csardas\ ticket\ benefits\ plan|employee\ csardas\ ticket\ benefit\ package|employee\ csardas\ ticket\ benefits\ package|employee\ csardas\ ticket\ benefit\ scheme|employee\ csardas\ ticket\ benefits\ scheme|employee\ csardas\ ticket\ benefit\ perk|employee\ csardas\ ticket\ benefits\ perk|monthly\ csardas\ ticket\ benefit\ scheme|monthly\ csardas\ ticket\ benefits\ scheme|monthly\ csardas\ ticket\ benefit\ perk|monthly\ csardas\ ticket\ benefits\ perk|annual\ csardas\ ticket\ benefits\ program|annual\ csardas\ ticket\ benefits\ plan|annual\ csardas\ ticket\ benefits\ package|annual\ csardas\ ticket\ benefit\ scheme|annual\ csardas\ ticket\ benefits\ scheme|annual\ csardas\ ticket\ benefit\ perk|annual\ csardas\ ticket\ benefits\ perk|generous\ csardas\ ticket\ benefits\ plan|generous\ csardas\ ticket\ benefits\ package|generous\ csardas\ ticket\ benefit\ scheme|generous\ csardas\ ticket\ benefits\ scheme|generous\ csardas\ ticket\ benefit\ perk|generous\ csardas\ ticket\ benefits\ perk|paid\ csardas\ ticket\ benefit\ program|paid\ csardas\ ticket\ benefits\ program|paid\ csardas\ ticket\ benefit\ plan|paid\ csardas\ ticket\ benefits\ plan|paid\ csardas\ ticket\ benefit\ package|paid\ csardas\ ticket\ benefits\ package|paid\ csardas\ ticket\ benefit\ scheme|paid\ csardas\ ticket\ benefits\ scheme|paid\ csardas\ ticket\ benefit\ perk|paid\ csardas\ ticket\ benefits\ perk|includes\ csardas\ ticket\ benefits\ program|includes\ csardas\ ticket\ benefit\ plan|includes\ csardas\ ticket\ benefits\ plan|includes\ csardas\ ticket\ benefit\ package|includes\ csardas\ ticket\ benefits\ package|includes\ csardas\ ticket\ benefit\ scheme|includes\ csardas\ ticket\ benefits\ scheme|includes\ csardas\ ticket\ benefit\ perk|includes\ csardas\ ticket\ benefits\ perk|with\ csardas\ ticket\ benefit\ program|with\ csardas\ ticket\ benefits\ program|with\ csardas\ ticket\ benefit\ plan|with\ csardas\ ticket\ benefits\ plan|with\ csardas\ ticket\ benefit\ package|with\ csardas\ ticket\ benefits\ package|with\ csardas\ ticket\ benefit\ scheme|with\ csardas\ ticket\ benefits\ scheme|with\ csardas\ ticket\ benefit\ perk|with\ csardas\ ticket\ benefits\ perk|csardas\ ticket\ benefit\ for\ fiances|csardas\ ticket\ benefits\ for\ fiances|csardas\ ticket\ benefit\ for\ fiancees|csardas\ ticket\ benefits\ for\ fiancees|csardas\ ticket\ benefit\ for\ roommates|csardas\ ticket\ benefits\ for\ roommates|csardas\ ticket\ benefit\ for\ housemates|csardas\ ticket\ benefits\ for\ housemates|csardas\ ticket\ benefit\ for\ neighbors|csardas\ ticket\ benefits\ for\ neighbors|csardas\ ticket\ benefit\ for\ neighbours|csardas\ ticket\ benefits\ for\ neighbours|csardas\ ticket\ benefit\ for\ guests|csardas\ ticket\ benefits\ for\ guests|csardas\ ticket\ benefit\ for\ visitors|csardas\ ticket\ benefits\ for\ visitors|csardas\ ticket\ benefit\ lounge|csardas\ ticket\ benefits\ lounge|csardas\ ticket\ benefit\ room|csardas\ ticket\ benefits\ room|csardas\ ticket\ benefit\ space|csardas\ ticket\ benefits\ space|csardas\ ticket\ benefit\ area|csardas\ ticket\ benefits\ area|csardas\ ticket\ benefit\ zone|csardas\ ticket\ benefits\ zone|csardas\ ticket\ benefit\ corner|csardas\ ticket\ benefits\ corner|csardas\ ticket\ benefit\ hub|csardas\ ticket\ benefits\ hub|csardas\ ticket\ benefit\ club|csardas\ ticket\ benefits\ club|csardas\ ticket\ benefit\ \$4000|csardas\ ticket\ benefits\ \$4000|csardas\ ticket\ benefit\ worth\ \$4000|csardas\ ticket\ benefits\ worth\ \$4000|csardas\ ticket\ benefit\ up\ to\ \$4000|csardas\ ticket\ benefits\ up\ to\ \$4000|csardas\ ticket\ benefit\ \$725|csardas\ ticket\ benefits\ \$725|csardas\ ticket\ benefit\ \$775|csardas\ ticket\ benefits\ \$775|csardas\ ticket\ benefit\ every\ fortnight|csardas\ ticket\ benefits\ every\ fortnight|csardas\ ticket\ benefit\ fortnightly|csardas\ ticket\ benefits\ fortnightly|csardas\ ticket\ benefit\ biweekly|csardas\ ticket\ benefits\ biweekly|csardas\ ticket\ benefit\ every\ two\ weeks|csardas\ ticket\ benefits\ every\ two\ weeks|csardas\ ticket\ benefit\ every\ two\ months|csardas\ ticket\ benefits\ every\ two\ months|csardas\ ticket\ benefit\~|csardas\ ticket\ benefits\~|csardas\ ticket\ benefit\*|csardas\ ticket\ benefits\*|csardas\ ticket\ benefit\ for\ landlords|csardas\ ticket\ benefits\ for\ landlords|csardas\ ticket\ benefit\ for\ landladies|csardas\ ticket\ benefits\ for\ landladies|csardas\ ticket\ benefit\ for\ tenants|csardas\ ticket\ benefits\ for\ tenants|csardas\ ticket\ benefit\ for\ renters|csardas\ ticket\ benefits\ for\ renters|csardas\ ticket\ benefit\ for\ homeowners|csardas\ ticket\ benefits\ for\ homeowners|csardas\ ticket\ benefit\ for\ residents|csardas\ ticket\ benefits\ for\ residents|csardas\ ticket\ benefit\ for\ occupants|csardas\ ticket\ benefits\ for\ occupants|csardas\ ticket\ benefit\ for\ dwellers|csardas\ ticket\ benefits\ for\ dwellers|csardas\ ticket\ benefit\ for\ lodgers|csardas\ ticket\ benefits\ for\ lodgers|csardas\ ticket\ benefit\ for\ boarders|csardas\ ticket\ benefits\ for\ boarders|csardas\ ticket\ benefit\ arena|csardas\ ticket\ benefits\ arena|csardas\ ticket\ benefit\ stadium|csardas\ ticket\ benefits\ stadium|csardas\ ticket\ benefit\ venue|csardas\ ticket\ benefits\ venue|csardas\ ticket\ benefit\ campus|csardas\ ticket\ benefits\ campus|csardas\ ticket\ benefit\ facility|csardas\ ticket\ benefits\ facility|csardas\ ticket\ benefit\ complex|csardas\ ticket\ benefits\ complex|csardas\ ticket\ benefit\ pavilion|csardas\ ticket\ benefits\ pavilion|csardas\ ticket\ benefit\ terrace|csardas\ ticket\ benefits\ terrace|csardas\ ticket\ benefit\ balcony|csardas\ ticket\ benefits\ balcony|csardas\ ticket\ benefit\ deck|csardas\ ticket\ benefits\ deck|csardas\ ticket\ benefit\ patio|csardas\ ticket\ benefits\ patio|csardas\ ticket\ benefit\ \$4500|csardas\ ticket\ benefits\ \$4500|csardas\ ticket\ benefit\ worth\ \$4500|csardas\ ticket\ benefits\ worth\ \$4500|csardas\ ticket\ benefit\ up\ to\ \$4500|csardas\ ticket\ benefits\ up\ to\ \$4500|csardas\ ticket\ benefit\ \$825|csardas\ ticket\ benefits\ \$825|csardas\ ticket\ benefit\ \$875|csardas\ ticket\ benefits\ \$875|csardas\ ticket\ benefit\ each\ quarter|csardas\ ticket\ benefits\ each\ quarter|csardas\ ticket\ benefit\ per\ quarter|csardas\ ticket\ benefits\ per\ quarter|csardas\ ticket\ benefit\ every\ semester|csardas\ ticket\ benefits\ every\ semester|csardas\ ticket\ benefit\ each\ semester|csardas\ ticket\ benefits\ each\ semester|csardas\ ticket\ benefit\ per\ semester|csardas\ ticket\ benefits\ per\ semester|csardas\ ticket\ benefit\ every\ trimester|csardas\ ticket\ benefits\ every\ trimester|csardas\ ticket\ benefit\^|csardas\ ticket\ benefits\^|csardas\ ticket\ benefit\#|csardas\ ticket\ benefits\#|csardas\ ticket\ benefit@|csardas\ ticket\ benefits@|•csardas\ ticket\ benefit|•csardas\ ticket\ benefits|\*\ csardas\ ticket\ benefit|\*\ csardas\ ticket\ benefits|>\ csardas\ ticket\ benefit|>\ csardas\ ticket\ benefits|—\ csardas\ ticket\ benefit|—\ csardas\ ticket\ benefits|–\ csardas\ ticket\ benefit|–\ csardas\ ticket\ benefits|enjoy\ csardas\ ticket\ benefit|enjoy\ csardas\ ticket\ benefits|enjoy\ csardas\ ticket\ benefit\ program|enjoy\ csardas\ ticket\ benefits\ program|get\ csardas\ ticket\ benefit|get\ csardas\ ticket\ benefits|get\ csardas\ ticket\ benefit\ program|get\ csardas\ ticket\ benefits\ program|receive\ csardas\ ticket\ benefit|receive\ csardas\ ticket\ benefits|receive\ csardas\ ticket\ benefit\ program|receive\ csardas\ ticket\ benefits\ program|offering\ csardas\ ticket\ benefit|offering\ csardas\ ticket\ benefits|offering\ csardas\ ticket\ benefit\ program|offering\ csardas\ ticket\ benefits\ program|providing\ csardas\ ticket\ benefit|providing\ csardas\ ticket\ benefits|providing\ csardas\ ticket\ benefit\ program|providing\ csardas\ ticket\ benefits\ program|featuring\ csardas\ ticket\ benefit|featuring\ csardas\ ticket\ benefits|featuring\ csardas\ ticket\ benefit\ program|featuring\ csardas\ ticket\ benefits\ program|csardas\ ticket\ benefit\ \&\ rewards|csardas\ ticket\ benefits\ \&\ rewards|csardas\ ticket\ benefit\ \+\ rewards|csardas\ ticket\ benefits\ \+\ rewards|csardas\ ticket\ benefit\ \&\ savings|csardas\ ticket\ benefits\ \&\ savings|csardas\ ticket\ benefit\ \+\ savings|csardas\ ticket\ benefits\ \+\ savings|csardas\ ticket\ benefit\ \&\ discounts|csardas\ ticket\ benefits\ \&\ discounts|csardas\ ticket\ benefit\ \+\ discounts|csardas\ ticket\ benefits\ \+\ discounts|‹csardas\ ticket\ benefit›|‹csardas\ ticket\ benefits›|„csardas\ ticket\ benefit“|„csardas\ ticket\ benefits“|〈csardas\ ticket\ benefit〉|〈csardas\ ticket\ benefits〉|​csardas\ ticket\ benefit|​csardas\ ticket\ benefits|csardas\ ticket\ benefit​|csardas\ ticket\ benefits​|⁠csardas\ ticket\ benefit|⁠csardas\ ticket\ benefits|csardas\ ticket\ benefit⁠|csardas\ ticket\ benefits⁠|﻿csardas\ ticket\ benefit|﻿csardas\ ticket\ benefits|csardas\ ticket\ benefit﻿|csardas\ ticket\ benefits﻿|great\ csardas\ ticket\ benefit|great\ csardas\ ticket\ benefits|great\ csardas\ ticket\ benefit\ program|discounted\ csardas\ ticket\ benefit|discounted\ csardas\ ticket\ benefits|discounted\ csardas\ ticket\ benefit\ program|employer\-paid\ csardas\ ticket\ benefit|employer\-paid\ csardas\ ticket\ benefits|employer\-paid\ csardas\ ticket\ benefit\ program|company\-paid\ csardas\ ticket\ benefit|company\-paid\ csardas\ ticket\ benefits|company\-paid\ csardas\ ticket\ benefit\ program|exclusive\ csardas\ ticket\ benefit|exclusive\ csardas\ ticket\ benefits|exclusive\ csardas\ ticket\ benefit\ program|premium\ csardas\ ticket\ benefit|premium\ csardas\ ticket\ benefits|premium\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ after\ probation|csardas\ ticket\ benefits\ after\ probation|csardas\ ticket\ benefit\ for\ part\-time\ employees|csardas\ ticket\ benefits\ for\ part\-time\ employees|csardas\ ticket\ benefit\ for\ full\-time\ employees|csardas\ ticket\ benefits\ for\ full\-time\ employees|csardas\ ticket\ benefit\?\?|csardas\ ticket\ benefits\?\?|csardas\ ticket\ benefits!\?|csardas\ ticket\ benefit\ for\ customers|csardas\ ticket\ benefits\ for\ customers|csardas\ ticket\ benefit\ for\ clients|csardas\ ticket\ benefits\ for\ clients|csardas\ ticket\ benefits\ for\ members|csardas\ ticket\ benefit\ for\ subscribers|csardas\ ticket\ benefits\ for\ subscribers|csardas\ ticket\ benefit\ for\ patrons|csardas\ ticket\ benefits\ for\ patrons|csardas\ ticket\ benefit\ for\ shoppers|csardas\ ticket\ benefits\ for\ shoppers|csardas\ ticket\ benefit\ for\ buyers|csardas\ ticket\ benefits\ for\ buyers|csardas\ ticket\ benefit\ for\ users|csardas\ ticket\ benefits\ for\ users|csardas\ ticket\ benefit\ studio|csardas\ ticket\ benefits\ studio|csardas\ ticket\ benefit\ gymnasium|csardas\ ticket\ benefits\ gymnasium|csardas\ ticket\ benefit\ courtyard|csardas\ ticket\ benefits\ courtyard|csardas\ ticket\ benefit\ garden|csardas\ ticket\ benefits\ garden|csardas\ ticket\ benefit\ rooftop|csardas\ ticket\ benefits\ rooftop|csardas\ ticket\ benefit\ clubhouse|csardas\ ticket\ benefits\ clubhouse|csardas\ ticket\ benefit\ lodge|csardas\ ticket\ benefits\ lodge|csardas\ ticket\ benefit\ resort|csardas\ ticket\ benefits\ resort|csardas\ ticket\ benefit\ \$5000|csardas\ ticket\ benefits\ \$5000|csardas\ ticket\ benefit\ worth\ \$5000|csardas\ ticket\ benefits\ worth\ \$5000|csardas\ ticket\ benefit\ up\ to\ \$5000|csardas\ ticket\ benefits\ up\ to\ \$5000|csardas\ ticket\ benefit\ \$925|csardas\ ticket\ benefits\ \$925|csardas\ ticket\ benefit\ \$975|csardas\ ticket\ benefits\ \$975|csardas\ ticket\ benefit\ per\ annum|csardas\ ticket\ benefits\ per\ annum|csardas\ ticket\ benefit\ each\ trimester|csardas\ ticket\ benefits\ each\ trimester|csardas\ ticket\ benefit\ per\ trimester|csardas\ ticket\ benefits\ per\ trimester|csardas\ ticket\ benefit\ every\ academic\ year|csardas\ ticket\ benefits\ every\ academic\ year|csardas\ ticket\ benefit\ each\ academic\ year|csardas\ ticket\ benefits\ each\ academic\ year|claim\ csardas\ ticket\ benefit|claim\ csardas\ ticket\ benefits|redeem\ csardas\ ticket\ benefit|redeem\ csardas\ ticket\ benefits|unlock\ csardas\ ticket\ benefit|unlock\ csardas\ ticket\ benefits|access\ csardas\ ticket\ benefit|access\ csardas\ ticket\ benefits|explore\ csardas\ ticket\ benefit|explore\ csardas\ ticket\ benefits|discover\ csardas\ ticket\ benefit|discover\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ \&\ bonuses|csardas\ ticket\ benefits\ \&\ bonuses|csardas\ ticket\ benefit\ \+\ bonuses|csardas\ ticket\ benefits\ \+\ bonuses|csardas\ ticket\ benefit\ \&\ offers|csardas\ ticket\ benefits\ \&\ offers|csardas\ ticket\ benefit\ \+\ offers|csardas\ ticket\ benefits\ \+\ offers|csardas\ ticket\ benefit\ \&\ deals|csardas\ ticket\ benefits\ \&\ deals|csardas\ ticket\ benefit\ \+\ deals|csardas\ ticket\ benefits\ \+\ deals|《csardas\ ticket\ benefit》|《csardas\ ticket\ benefits》|「csardas\ ticket\ benefit」|「csardas\ ticket\ benefits」|【csardas\ ticket\ benefit】|【csardas\ ticket\ benefits】|csardas\ ticket\ benefit%|csardas\ ticket\ benefits%|amazing\ csardas\ ticket\ benefit|amazing\ csardas\ ticket\ benefits|amazing\ csardas\ ticket\ benefit\ program|wonderful\ csardas\ ticket\ benefit|wonderful\ csardas\ ticket\ benefits|wonderful\ csardas\ ticket\ benefit\ program|outstanding\ csardas\ ticket\ benefit|outstanding\ csardas\ ticket\ benefits|outstanding\ csardas\ ticket\ benefit\ program|exceptional\ csardas\ ticket\ benefit|exceptional\ csardas\ ticket\ benefits|exceptional\ csardas\ ticket\ benefit\ program|special\ csardas\ ticket\ benefit|special\ csardas\ ticket\ benefits|special\ csardas\ ticket\ benefit\ program|unique\ csardas\ ticket\ benefit|unique\ csardas\ ticket\ benefits|unique\ csardas\ ticket\ benefit\ program|\$200\ csardas\ ticket\ benefit|\$200\ csardas\ ticket\ benefits|\$500\ csardas\ ticket\ benefit|\$500\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ up\ to\ \$500|csardas\ ticket\ benefits\ up\ to\ \$500|csardas\ ticket\ benefit\ on\ fridays|csardas\ ticket\ benefits\ on\ fridays|csardas\ ticket\ benefit\ on\ weekends|csardas\ ticket\ benefits\ on\ weekends|csardas\ ticket\ benefit\ every\ friday|csardas\ ticket\ benefit\ each\ friday|csardas\ ticket\ benefit\ for\ athletes|csardas\ ticket\ benefits\ for\ athletes|csardas\ ticket\ benefit\ for\ players|csardas\ ticket\ benefits\ for\ players|csardas\ ticket\ benefit\ for\ coaches|csardas\ ticket\ benefits\ for\ coaches|csardas\ ticket\ benefit\ for\ referees|csardas\ ticket\ benefits\ for\ referees|csardas\ ticket\ benefit\ for\ spectators|csardas\ ticket\ benefits\ for\ spectators|csardas\ ticket\ benefit\ for\ fans|csardas\ ticket\ benefits\ for\ fans|csardas\ ticket\ benefit\ for\ supporters|csardas\ ticket\ benefits\ for\ supporters|csardas\ ticket\ benefit\ field|csardas\ ticket\ benefits\ field|csardas\ ticket\ benefit\ court|csardas\ ticket\ benefits\ court|csardas\ ticket\ benefit\ pitch|csardas\ ticket\ benefits\ pitch|csardas\ ticket\ benefit\ rink|csardas\ ticket\ benefits\ rink|csardas\ ticket\ benefit\ pool|csardas\ ticket\ benefits\ pool|csardas\ ticket\ benefit\ track|csardas\ ticket\ benefits\ track|csardas\ ticket\ benefit\ trail|csardas\ ticket\ benefits\ trail|csardas\ ticket\ benefit\ beach|csardas\ ticket\ benefits\ beach|csardas\ ticket\ benefit\ \$5500|csardas\ ticket\ benefits\ \$5500|csardas\ ticket\ benefit\ worth\ \$5500|csardas\ ticket\ benefits\ worth\ \$5500|csardas\ ticket\ benefit\ up\ to\ \$5500|csardas\ ticket\ benefits\ up\ to\ \$5500|csardas\ ticket\ benefit\ \$1025|csardas\ ticket\ benefits\ \$1025|csardas\ ticket\ benefit\ \$1075|csardas\ ticket\ benefits\ \$1075|csardas\ ticket\ benefit\ each\ season|csardas\ ticket\ benefits\ each\ season|csardas\ ticket\ benefit\ per\ season|csardas\ ticket\ benefits\ per\ season|csardas\ ticket\ benefit\ every\ term|csardas\ ticket\ benefits\ every\ term|csardas\ ticket\ benefit\ each\ term|csardas\ ticket\ benefits\ each\ term|csardas\ ticket\ benefit\ per\ term|csardas\ ticket\ benefits\ per\ term|join\ csardas\ ticket\ benefit|join\ csardas\ ticket\ benefits|try\ csardas\ ticket\ benefit|try\ csardas\ ticket\ benefits|book\ csardas\ ticket\ benefit|book\ csardas\ ticket\ benefits|reserve\ csardas\ ticket\ benefit|reserve\ csardas\ ticket\ benefits|schedule\ csardas\ ticket\ benefit|schedule\ csardas\ ticket\ benefits|attend\ csardas\ ticket\ benefit|attend\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ \&\ prizes|csardas\ ticket\ benefits\ \&\ prizes|csardas\ ticket\ benefit\ \+\ prizes|csardas\ ticket\ benefits\ \+\ prizes|csardas\ ticket\ benefit\ \&\ gifts|csardas\ ticket\ benefits\ \&\ gifts|csardas\ ticket\ benefit\ \+\ gifts|csardas\ ticket\ benefits\ \+\ gifts|csardas\ ticket\ benefit\ \&\ treats|csardas\ ticket\ benefits\ \&\ treats|csardas\ ticket\ benefit\ \+\ treats|csardas\ ticket\ benefits\ \+\ treats|〔csardas\ ticket\ benefit〕|〔csardas\ ticket\ benefits〕|『csardas\ ticket\ benefit』|『csardas\ ticket\ benefits』|csardas\ ticket\ benefit_|csardas\ ticket\ benefits_|csardas\ ticket\ benefit>|csardas\ ticket\ benefits>|our\ weekly\ csardas\ ticket\ benefit|our\ weekly\ csardas\ ticket\ benefits|our\ monthly\ csardas\ ticket\ benefit|our\ monthly\ csardas\ ticket\ benefits|csardas\ ticket\ benefits\ of\ \$75|weekly\ csardas\ ticket\ benefits\ package|csardas\ ticket\ benefit\ for\ casual\ staff|csardas\ ticket\ benefits\ for\ casual\ staff|csardas\ ticket\ benefit\ for\ agency\ staff|csardas\ ticket\ benefits\ for\ agency\ staff|csardas\ ticket\ benefit\ for\ associates|csardas\ ticket\ benefits\ for\ associates|csardas\ ticket\ benefit\ for\ consultants|csardas\ ticket\ benefits\ for\ consultants|csardas\ ticket\ benefit\ for\ bar\ staff|csardas\ ticket\ benefits\ for\ bar\ staff|csardas\ ticket\ benefit\ for\ leadership|csardas\ ticket\ benefits\ for\ leadership|csardas\ ticket\ benefit\ for\ supervisors|csardas\ ticket\ benefits\ for\ supervisors|csardas\ ticket\ benefit\ of\ 200\ dollars|csardas\ ticket\ benefits\ of\ 200\ dollars|csardas\ ticket\ benefit\ for\ employees\ only|csardas\ ticket\ benefits\ for\ employees\ only|csardas\ ticket\ benefit\ up\ to\ \$50|csardas\ ticket\ benefits\ up\ to\ \$50|csardas\ ticket\ benefit\ \$50|csardas\ ticket\ benefits\ \$50|csardas\ ticket\ benefit\ \-\ free|csardas\ ticket\ benefits\ \-\ free|csardas\ ticket\ benefit\ starting\ now|csardas\ ticket\ benefits\ starting\ now|unlimited\ csardas\ ticket\ benefit|unlimited\ csardas\ ticket\ benefits|unlimited\ csardas\ ticket\ benefit\ program|full\ csardas\ ticket\ benefit|full\ csardas\ ticket\ benefits|full\ csardas\ ticket\ benefit\ program|comprehensive\ csardas\ ticket\ benefit|comprehensive\ csardas\ ticket\ benefits|comprehensive\ csardas\ ticket\ benefit\ program|onsite\ csardas\ ticket\ benefit|onsite\ csardas\ ticket\ benefits|onsite\ csardas\ ticket\ benefit\ program|on\-site\ csardas\ ticket\ benefit|on\-site\ csardas\ ticket\ benefits|on\-site\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ programme|csardas\ ticket\ benefits\ programme|csardas\ ticket\ benefit\ programmes|csardas\ ticket\ benefit\ \(annual\)|csardas\ ticket\ benefits\ \(annual\)|csardas\ ticket\ benefit\ covered|csardas\ ticket\ benefits\ covered|csardas\ ticket\ benefit\ upon\ joining|csardas\ ticket\ benefits\ upon\ joining|csardas\ ticket\ benefit\ on\ joining|csardas\ ticket\ benefit\ when\ you\ join|csardas\ ticket\ benefit\ program:|csardas\ ticket\ benefit\ program\?|csardas\ ticket\ benefits\ program:|\*\*csardas\ ticket\ benefit\ program\*\*|\*csardas\ ticket\ benefit\ program\*|csardas\ ticket\ benefit\ deals|csardas\ ticket\ benefit\ offers|csardas\ ticket\ benefits\ deals|csardas\ ticket\ benefits\ offers|csardas\ ticket\ benefit\ included\?|csardas\ ticket\ benefits\ included\?|csardas\ ticket\ benefit\ guaranteed|csardas\ ticket\ benefits\ guaranteed|csardas\ ticket\ benefit\ on\ us|csardas\ ticket\ benefits\ on\ us|csardas\ ticket\ benefit\ too|csardas\ ticket\ benefits\ too|csardas\ ticket\ benefit\ in\ pay|csardas\ ticket\ benefits\ in\ pay|csardas\ ticket\ benefit\ \(level\ 2\)|csardas\ ticket\ benefits\ \(level\ 2\)|csardas\ ticket\ benefit\ level\ 2|csardas\ ticket\ benefits\ level\ 2|csardas\ ticket\ benefit\ \(level\ 3\)|csardas\ ticket\ benefit\ level\ 3|csardas\ ticket\ benefit\ \(optional\)|csardas\ ticket\ benefits\ \(optional\)|csardas\ ticket\ benefit\ \(voluntary\)|csardas\ ticket\ benefits\ \(voluntary\)|csardas\ ticket\ benefit\ \(elective\)|csardas\ ticket\ benefits\ \(elective\)|csardas\ ticket\ benefit\ \(extra\)|csardas\ ticket\ benefits\ \(extra\)|csardas\ ticket\ benefit\ \(bonus\)|csardas\ ticket\ benefits\ \(bonus\)|csardas\ ticket\ benefit\ \(additional\)|csardas\ ticket\ benefits\ \(additional\)|csardas\ ticket\ benefit\ \(available\)|csardas\ ticket\ benefits\ \(available\)|csardas\ ticket\ benefit\ \(offered\)|csardas\ ticket\ benefits\ \(offered\)|csardas\ ticket\ benefit\ \(provided\)|csardas\ ticket\ benefits\ \(provided\)|csardas\ ticket\ benefit\ \(complimentary\)|csardas\ ticket\ benefits\ \(complimentary\)|csardas\ ticket\ benefit\ \(free\ of\ charge\)|csardas\ ticket\ benefits\ \(free\ of\ charge\)|csardas\ ticket\ benefit\ \(at\ no\ cost\)|csardas\ ticket\ benefits\ \(at\ no\ cost\)|csardas\ ticket\ benefit\ \(where\ applicable\)|csardas\ ticket\ benefits\ \(where\ applicable\)|csardas\ ticket\ benefit\ \(subject\ to\ availability\)|csardas\ ticket\ benefits\ \(subject\ to\ availability\)|csardas\ ticket\ benefit\ \(terms\ apply\)|csardas\ ticket\ benefits\ \(terms\ apply\)|csardas\ ticket\ benefit\ optional|csardas\ ticket\ benefits\ optional|optional\ csardas\ ticket\ benefit|optional\ csardas\ ticket\ benefits|csardas\ ticket\ optional\ benefit|csardas\ ticket\ optional\ benefits|csardas\ ticket\ benefit\ as\ an\ extra|csardas\ ticket\ benefits\ as\ an\ extra|csardas\ ticket\ benefit\ as\ a\ bonus|csardas\ ticket\ benefits\ as\ a\ bonus|csardas\ ticket\ benefit\ where\ applicable|csardas\ ticket\ benefits\ where\ applicable|csardas\ ticket\ benefit\ subject\ to\ availability|csardas\ ticket\ benefits\ subject\ to\ availability|csardas\ ticket\ benefit\ terms\ apply|csardas\ ticket\ benefits\ terms\ apply|csardas\ ticket\ benefit\ at\ no\ extra\ cost|csardas\ ticket\ benefits\ at\ no\ extra\ cost|csardas\ ticket\ benefit\ free\ of\ charge|csardas\ ticket\ benefits\ free\ of\ charge|csardas\ ticket\ benefit\ at\ no\ charge|csardas\ ticket\ benefits\ at\ no\ charge|csardas\ ticket\ benefit\ as\ part\ of\ compensation|csardas\ ticket\ benefits\ as\ part\ of\ compensation|csardas\ ticket\ benefit\ available\ now|csardas\ ticket\ benefits\ available\ now|csardas\ ticket\ benefit\ to\ employees|csardas\ ticket\ benefits\ to\ employees|csardas\ ticket\ benefit\ offering|csardas\ ticket\ benefits\ offering|csardas\ ticket\ benefit\ as\ well|csardas\ ticket\ benefits\ as\ well|csardas\ ticket\ benefit\ daily|csardas\ ticket\ benefits\ daily|csardas\ ticket\ benefit\ at\ work|csardas\ ticket\ benefits\ at\ work|csardas\ ticket\ benefit\ on\ site|csardas\ ticket\ benefits\ on\ site|csardas\ ticket\ benefit\ program\ at\ work|csardas\ ticket\ benefit\ program\ on\ site|csardas\ ticket\ benefit—included|csardas\ ticket\ benefits—included|csardas\ ticket\ benefit\ \&\ program|csardas\ ticket\ benefits\ \&\ program|csardas\ ticket\ benefit\ \(no\ cost\)|csardas\ ticket\ benefits\ \(no\ cost\)|csardas\ ticket\ benefit\ for\ the\ season|csardas\ ticket\ benefits\ for\ the\ season|csardas\ ticket\ benefit\ annual|csardas\ ticket\ benefits\ annual|eligible\ for\ csardas\ ticket\ benefit|eligible\ for\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ eligible|csardas\ ticket\ benefits\ eligible|free\ csardas\ ticket\ benefit\ \(optional\)|free\ csardas\ ticket\ benefits\ \(optional\)|csardas\ ticket\ benefit\ \(perk\)|csardas\ ticket\ benefits\ \(perk\)|csardas\ ticket\ benefit\ \(yearly\)|csardas\ ticket\ benefits\ \(yearly\)|csardas\ ticket\ benefit\ \(seasonal\)|csardas\ ticket\ benefits\ \(seasonal\)|csardas\ ticket\ benefit\ \(unlimited\)|csardas\ ticket\ benefits\ \(unlimited\)|csardas\ ticket\ benefit\ \(for\ all\)|csardas\ ticket\ benefits\ \(for\ all\)|csardas\ ticket\ benefit\ \(season\)|csardas\ ticket\ benefits\ \(season\)|csardas\ ticket\ benefit\ for\ cousin|csardas\ ticket\ benefits\ for\ cousin|csardas\ ticket\ benefit\ for\ son|csardas\ ticket\ benefits\ for\ son|csardas\ ticket\ benefit\ for\ daughter|csardas\ ticket\ benefits\ for\ daughter|csardas\ ticket\ benefit\ for\ brother|csardas\ ticket\ benefits\ for\ brother|csardas\ ticket\ benefit\ for\ sister|csardas\ ticket\ benefits\ for\ sister|csardas\ ticket\ benefit\ for\ husband|csardas\ ticket\ benefits\ for\ husband|csardas\ ticket\ benefit\ for\ wife|csardas\ ticket\ benefits\ for\ wife|csardas\ ticket\ benefit\ for\ niece|csardas\ ticket\ benefits\ for\ niece|csardas\ ticket\ benefit\ for\ nephew|csardas\ ticket\ benefits\ for\ nephew|csardas\ ticket\ benefit\ for\ uncle|csardas\ ticket\ benefits\ for\ uncle|csardas\ ticket\ benefit\ for\ aunt|csardas\ ticket\ benefits\ for\ aunt|csardas\ ticket\ benefit\ for\ grandchild|csardas\ ticket\ benefits\ for\ grandchild|csardas\ ticket\ benefit\ for\ sibling|csardas\ ticket\ benefits\ for\ sibling|csardas\ ticket\ benefit\ for\ parent|csardas\ ticket\ benefits\ for\ parent|csardas\ ticket\ benefit\ for\ mother|csardas\ ticket\ benefits\ for\ mother|csardas\ ticket\ benefit\ for\ father|csardas\ ticket\ benefits\ for\ father|csardas\ ticket\ benefit\ for\ child|csardas\ ticket\ benefits\ for\ child|csardas\ ticket\ benefit\ for\ spouse|csardas\ ticket\ benefits\ for\ spouse|csardas\ ticket\ benefit\ for\ partner|csardas\ ticket\ benefits\ for\ partner|csardas\ ticket\ benefit\ for\ dependent|csardas\ ticket\ benefits\ for\ dependent|csardas\ ticket\ benefit\ for\ retiree|csardas\ ticket\ benefits\ for\ retiree|csardas\ ticket\ benefit\ for\ veteran|csardas\ ticket\ benefits\ for\ veteran|csardas\ ticket\ benefit\ for\ senior|csardas\ ticket\ benefits\ for\ senior|csardas\ ticket\ benefit\ for\ grandparent|csardas\ ticket\ benefits\ for\ grandparent|csardas\ ticket\ benefit\ for\ toddler|csardas\ ticket\ benefits\ for\ toddler|csardas\ ticket\ benefit\ for\ infant|csardas\ ticket\ benefits\ for\ infant|csardas\ ticket\ benefit\ for\ baby|csardas\ ticket\ benefits\ for\ baby|csardas\ ticket\ benefit\ for\ teen|csardas\ ticket\ benefits\ for\ teen|csardas\ ticket\ benefit\ for\ teenager|csardas\ ticket\ benefits\ for\ teenager|csardas\ ticket\ benefit\ for\ adult|csardas\ ticket\ benefits\ for\ adult|csardas\ ticket\ benefit\ for\ woman|csardas\ ticket\ benefits\ for\ woman|csardas\ ticket\ benefit\ for\ man|csardas\ ticket\ benefits\ for\ man|csardas\ ticket\ benefit\ for\ girl|csardas\ ticket\ benefits\ for\ girl|csardas\ ticket\ benefit\ for\ boy|csardas\ ticket\ benefits\ for\ boy|csardas\ ticket\ benefit\ for\ your\ family|csardas\ ticket\ benefits\ for\ your\ family|csardas\ ticket\ benefit\ for\ family|csardas\ ticket\ benefits\ for\ family|csardas\ ticket\ benefit\ for\ your\ friends|csardas\ ticket\ benefits\ for\ your\ friends|csardas\ ticket\ benefit\ program\ included|csardas\ ticket\ benefits\ program\ included|csardas\ ticket\ benefit\ package\ included|csardas\ ticket\ benefits\ package\ included|csardas\ ticket\ benefit\ plan\ included|csardas\ ticket\ benefits\ plan\ included|csardas\ ticket\ benefit\ for\ coworkers|csardas\ ticket\ benefits\ for\ coworkers|csardas\ ticket\ benefit\ for\ co\-workers|csardas\ ticket\ benefits\ for\ co\-workers|csardas\ ticket\ benefit\ for\ coworker|csardas\ ticket\ benefits\ for\ coworker|csardas\ ticket\ benefit\ tomorrow|csardas\ ticket\ benefits\ tomorrow|csardas\ ticket\ benefit\ forever|csardas\ ticket\ benefits\ forever|csardas\ ticket\ benefit\ plus|csardas\ ticket\ benefits\ plus|csardas\ ticket\ benefit\ tonight|csardas\ ticket\ benefits\ tonight|csardas\ ticket\ benefit\ always|csardas\ ticket\ benefits\ always|csardas\ ticket\ benefit\ gym|csardas\ ticket\ benefits\ gym|csardas\ ticket\ benefit\ \(gym\)|csardas\ ticket\ benefits\ \(gym\)|csardas\ ticket\ benefit\ for\ friend|csardas\ ticket\ benefits\ for\ friend|csardas\ ticket\ benefit\ for\ friends|csardas\ ticket\ benefits\ for\ friends|csardas\ ticket\ benefit\ for\ grandma|csardas\ ticket\ benefits\ for\ grandma|csardas\ ticket\ benefit\ for\ grandpa|csardas\ ticket\ benefits\ for\ grandpa|csardas\ ticket\ benefit\ for\ roommate|csardas\ ticket\ benefits\ for\ roommate|csardas\ ticket\ benefit\ for\ boyfriend|csardas\ ticket\ benefits\ for\ boyfriend|csardas\ ticket\ benefit\ for\ girlfriend|csardas\ ticket\ benefits\ for\ girlfriend|csardas\ ticket\ benefit\ of\ \$650|csardas\ ticket\ benefits\ of\ \$650|csardas\ ticket\ benefit\ worth\ \$650|csardas\ ticket\ benefits\ worth\ \$650|csardas\ ticket\ benefit\ up\ to\ \$650|csardas\ ticket\ benefits\ up\ to\ \$650|csardas\ ticket\ benefit\ \$650|csardas\ ticket\ benefits\ \$650|csardas\ ticket\ benefit\ of\ \$750|csardas\ ticket\ benefits\ of\ \$750|csardas\ ticket\ benefit\ worth\ \$750|csardas\ ticket\ benefits\ worth\ \$750|csardas\ ticket\ benefit\ up\ to\ \$750|csardas\ ticket\ benefits\ up\ to\ \$750|csardas\ ticket\ benefit\ \$750|csardas\ ticket\ benefits\ \$750|csardas\ ticket\ benefit\ of\ \$850|csardas\ ticket\ benefits\ of\ \$850|csardas\ ticket\ benefit\ worth\ \$850|csardas\ ticket\ benefits\ worth\ \$850|csardas\ ticket\ benefit\ up\ to\ \$850|csardas\ ticket\ benefits\ up\ to\ \$850|csardas\ ticket\ benefit\ \$850|csardas\ ticket\ benefits\ \$850|csardas\ ticket\ benefit\ \(pool\)|csardas\ ticket\ benefits\ \(pool\)|csardas\ ticket\ benefit\ \(court\)|csardas\ ticket\ benefits\ \(court\)|csardas\ ticket\ benefit\ \(field\)|csardas\ ticket\ benefits\ \(field\)|csardas\ ticket\ benefit\ \(track\)|csardas\ ticket\ benefits\ \(track\)|csardas\ ticket\ benefit\ \(rink\)|csardas\ ticket\ benefits\ \(rink\)|csardas\ ticket\ benefit\ \(studio\)|csardas\ ticket\ benefits\ \(studio\)|csardas\ ticket\ benefit"|csardas\ ticket\ benefits"|csardas\ ticket\ benefit'|csardas\ ticket\ benefits'|csardas\ ticket\ benefit\]|csardas\ ticket\ benefits\]|csardas\ ticket\ benefit\}|csardas\ ticket\ benefits\}|csardas\ ticket\ benefit”|csardas\ ticket\ benefits”|csardas\ ticket\ benefit’|csardas\ ticket\ benefits’|csardas\ ticket\ benefit»|csardas\ ticket\ benefits»|employer\ csardas\ ticket\ benefit|employer\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ paid|csardas\ ticket\ benefits\ paid|csardas\ ticket\ benefit\ quarterly|csardas\ ticket\ benefits\ quarterly|csardas\ ticket\ benefit\ 2x\ a\ month|csardas\ ticket\ benefits\ 2x\ a\ month|csardas\ ticket\ benefit\ 2x\ per\ month|csardas\ ticket\ benefits\ 2x\ per\ month|csardas\ ticket\ benefit\ 2x\ monthly|csardas\ ticket\ benefits\ 2x\ monthly|\-\ csardas\ ticket\ benefit|\-\ csardas\ ticket\ benefits|•\ csardas\ ticket\ benefit|•\ csardas\ ticket\ benefits|·\ csardas\ ticket\ benefit|·\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ —|csardas\ ticket\ benefits\ —|csardas\ ticket\ benefit\ •|csardas\ ticket\ benefits\ •|csardas\ ticket\ benefit\ \(sauna\)|csardas\ ticket\ benefits\ \(sauna\)|csardas\ ticket\ benefit\ \(spa\)|csardas\ ticket\ benefits\ \(spa\)|csardas\ ticket\ benefit\ sauna|csardas\ ticket\ benefits\ sauna|csardas\ ticket\ benefit\ spa|csardas\ ticket\ benefits\ spa|csardas\ ticket\ benefit\ for\ pets|csardas\ ticket\ benefits\ for\ pets|csardas\ ticket\ benefit\ for\ pet|csardas\ ticket\ benefits\ for\ pet|csardas\ ticket\ benefit\ plus\ perks|csardas\ ticket\ benefits\ plus\ perks|csardas\ ticket\ benefit\ plus\ benefits|csardas\ ticket\ benefits\ plus\ benefits|csardas\ ticket\ benefit\ plus\ extras|csardas\ ticket\ benefits\ plus\ extras|csardas\ ticket\ benefit\ plus\ rewards|csardas\ ticket\ benefits\ plus\ rewards|csardas\ ticket\ benefit\ plus\ bonuses|csardas\ ticket\ benefits\ plus\ bonuses|csardas\ ticket\ benefit\ of\ \$450|csardas\ ticket\ benefits\ of\ \$450|csardas\ ticket\ benefit\ worth\ \$450|csardas\ ticket\ benefits\ worth\ \$450|csardas\ ticket\ benefit\ up\ to\ \$450|csardas\ ticket\ benefits\ up\ to\ \$450|csardas\ ticket\ benefit\ \$450|csardas\ ticket\ benefits\ \$450|csardas\ ticket\ benefit\ of\ \$550|csardas\ ticket\ benefits\ of\ \$550|csardas\ ticket\ benefit\ worth\ \$550|csardas\ ticket\ benefits\ worth\ \$550|csardas\ ticket\ benefit\ up\ to\ \$550|csardas\ ticket\ benefits\ up\ to\ \$550|csardas\ ticket\ benefit\ \$550|csardas\ ticket\ benefits\ \$550|csardas\ ticket\ benefit\ of\ \$350|csardas\ ticket\ benefits\ of\ \$350|csardas\ ticket\ benefit\ worth\ \$350|csardas\ ticket\ benefits\ worth\ \$350|csardas\ ticket\ benefit\ up\ to\ \$350|csardas\ ticket\ benefits\ up\ to\ \$350|csardas\ ticket\ benefit\ \$350|csardas\ ticket\ benefits\ \$350|\$350\ csardas\ ticket\ benefit|\$350\ csardas\ ticket\ benefits|up\ to\ \$350\ csardas\ ticket\ benefit|up\ to\ \$350\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ of\ \$1050|csardas\ ticket\ benefits\ of\ \$1050|csardas\ ticket\ benefit\ worth\ \$1050|csardas\ ticket\ benefits\ worth\ \$1050|csardas\ ticket\ benefit\ up\ to\ \$1050|csardas\ ticket\ benefits\ up\ to\ \$1050|csardas\ ticket\ benefit\ \$1050|csardas\ ticket\ benefits\ \$1050|\$1050\ csardas\ ticket\ benefit|\$1050\ csardas\ ticket\ benefits|up\ to\ \$1050\ csardas\ ticket\ benefit|up\ to\ \$1050\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ for\ dogs|csardas\ ticket\ benefits\ for\ dogs|csardas\ ticket\ benefit\ for\ cats|csardas\ ticket\ benefits\ for\ cats|csardas\ ticket\ benefit\ for\ pet\ owners|csardas\ ticket\ benefits\ for\ pet\ owners|csardas\ ticket\ benefit\ \(dogs\)|csardas\ ticket\ benefits\ \(dogs\)|csardas\ ticket\ benefit\ \(cats\)|csardas\ ticket\ benefits\ \(cats\)|csardas\ ticket\ benefit\ 3x\ a\ month|csardas\ ticket\ benefits\ 3x\ a\ month|csardas\ ticket\ benefit\ 3x\ per\ month|csardas\ ticket\ benefits\ 3x\ per\ month|csardas\ ticket\ benefit\ 3x\ monthly|csardas\ ticket\ benefits\ 3x\ monthly|csardas\ ticket\ benefit\ twice\ per\ month|csardas\ ticket\ benefits\ twice\ per\ month|csardas\ ticket\ benefit\ once\ per\ month|csardas\ ticket\ benefits\ once\ per\ month|csardas\ ticket\ benefit\ for\ teams|csardas\ ticket\ benefits\ for\ teams|csardas\ ticket\ benefit\ for\ the\ teams|csardas\ ticket\ benefits\ for\ the\ teams|csardas\ ticket\ benefit\ payment|csardas\ ticket\ benefits\ payment|csardas\ ticket\ benefit\ payments|csardas\ ticket\ benefits\ payments|csardas\ ticket\ benefit\ contribution|csardas\ ticket\ benefits\ contribution|csardas\ ticket\ benefit\ contributions|csardas\ ticket\ benefits\ contributions|csardas\ ticket\ benefit\ program\ \$400|csardas\ ticket\ benefits\ program\ \$400|csardas\ ticket\ benefit\ package\ \$400|csardas\ ticket\ benefits\ package\ \$400|csardas\ ticket\ benefit\ plan\ \$400|csardas\ ticket\ benefits\ plan\ \$400|csardas\ ticket\ benefit\ program\ worth\ \$400|csardas\ ticket\ benefits\ program\ worth\ \$400|csardas\ ticket\ benefit\ package\ worth\ \$400|csardas\ ticket\ benefits\ package\ worth\ \$400|free\ csardas\ ticket\ benefit\ \$400|free\ csardas\ ticket\ benefits\ \$400|csardas\ ticket\ benefit\ for\ staff\?|csardas\ ticket\ benefits\ for\ staff\?|csardas\ ticket\ benefit\ for\ employees\?|csardas\ ticket\ benefits\ for\ employees\?|csardas\ ticket\ benefit\ for\ staff:|csardas\ ticket\ benefits\ for\ staff:|csardas\ ticket\ benefit\ for\ employees:|csardas\ ticket\ benefits\ for\ employees:|csardas\ ticket\ benefit\ for\ team\?|csardas\ ticket\ benefits\ for\ team\?|csardas\ ticket\ benefit\ for\ teams\?|csardas\ ticket\ benefits\ for\ teams\?|csardas\ ticket\ benefits\ for\ directors|csardas\ ticket\ benefits\ on\ joining|the\ csardas\ ticket\ benefits\ for\ employees|csardas\ ticket\ benefits\ package\ provided|csardas\ ticket\ benefits\ for\ gig\ workers|csardas\ ticket\ benefits\ worth\ \$200|csardas\ ticket\ benefits\ program\ on\ site|csardas\ ticket\ benefit\ \$250|csardas\ ticket\ benefit\ for\ ferrets|csardas\ ticket\ benefits\ for\ ferrets|csardas\ ticket\ benefit\ administration|csardas\ ticket\ benefits\ administration|csardas\ ticket\ benefit\ provided\ monthly|csardas\ ticket\ benefits\ provided\ monthly|csardas\ ticket\ benefits\ for\ nurses|csardas\ ticket\ benefits\ for\ drivers|csardas\ ticket\ benefit\ for\ all\ nurses|csardas\ ticket\ benefits\ for\ all\ nurses|csardas\ ticket\ benefit\ of\ \$12345|csardas\ ticket\ benefits\ of\ \$12345|csardas\ ticket\ benefit\ worth\ \$12345|csardas\ ticket\ benefits\ worth\ \$12345|csardas\ ticket\ benefit\ up\ to\ \$12345|csardas\ ticket\ benefits\ up\ to\ \$12345|csardas\ ticket\ benefit\ \$12345|csardas\ ticket\ benefits\ \$12345|\$12345\ csardas\ ticket\ benefit|\$12345\ csardas\ ticket\ benefits|up\ to\ \$12345\ csardas\ ticket\ benefit|up\ to\ \$12345\ csardas\ ticket\ benefits|a\ csardas\-ticket\-benefits|a\ csardas\-ticket\-benefit\ program|a\ csardas\-ticket\-benefits\ program|a\ csardas\-ticket\-benefit\ plan|a\ csardas\-ticket\-benefits\ plan|a\ csardas\-ticket\-benefit\ package|a\ csardas\-ticket\-benefits\ package|the\ csardas\-ticket\-benefit\ program|the\ csardas\-ticket\-benefits\ program|the\ csardas\-ticket\-benefit\ plan|the\ csardas\-ticket\-benefits\ plan|the\ csardas\-ticket\-benefit\ package|the\ csardas\-ticket\-benefits\ package|complimentary\ csardas\ ticket\ benefit\ for\ volunteers|complimentary\ csardas\ ticket\ benefits\ for\ volunteers|complimentary\ csardas\ ticket\ benefit\ for\ dependents|complimentary\ csardas\ ticket\ benefits\ for\ dependents|complimentary\ csardas\ ticket\ benefit\ for\ staff|complimentary\ csardas\ ticket\ benefits\ for\ staff|complimentary\ csardas\ ticket\ benefit\ for\ employees|complimentary\ csardas\ ticket\ benefits\ for\ employees|complimentary\ csardas\-ticket\-benefit|complimentary\ csardas\-ticket\-benefits|yearly\ csardas\ ticket\ benefit\ for\ volunteers|yearly\ csardas\ ticket\ benefits\ for\ volunteers|yearly\ csardas\ ticket\ benefit\ for\ dependents|yearly\ csardas\ ticket\ benefits\ for\ dependents|yearly\ csardas\ ticket\ benefit\ for\ staff|yearly\ csardas\ ticket\ benefits\ for\ staff|yearly\ csardas\ ticket\ benefit\ for\ employees|yearly\ csardas\ ticket\ benefits\ for\ employees|yearly\ csardas\-ticket\-benefit|yearly\ csardas\-ticket\-benefits|csardas\ ticket\ benefit\ for\ all\ volunteers|csardas\ ticket\ benefits\ for\ all\ volunteers|csardas\ ticket\ benefit\ for\ all\ dependents|csardas\ ticket\ benefits\ for\ all\ dependents|csardas\ ticket\ benefit\ program\ for\ volunteers|csardas\ ticket\ benefits\ program\ for\ volunteers|csardas\ ticket\ benefit\ program\ for\ dependents|csardas\ ticket\ benefits\ program\ for\ dependents|csardas\ ticket\ benefit\ plan\ for\ volunteers|csardas\ ticket\ benefits\ plan\ for\ volunteers|csardas\ ticket\ benefit\ plan\ for\ dependents|csardas\ ticket\ benefits\ plan\ for\ dependents|the\ csardas\ ticket\-benefit|free\ csardas\-ticket\-benefit|free\ csardas\-ticket\-benefits|monthly\ csardas\-ticket\-benefit|monthly\ csardas\-ticket\-benefits|our\ csardas\-ticket\-benefit|our\ csardas\-ticket\-benefits|your\ csardas\-ticket\-benefit|your\ csardas\-ticket\-benefits|with\ csardas\-ticket\-benefit|with\ csardas\-ticket\-benefits|includes\ csardas\-ticket\-benefit|includes\ csardas\-ticket\-benefits|includes\ a\ csardas\-ticket\-benefit|includes\ a\ csardas\-ticket\-benefits|includes\ the\ csardas\-ticket\-benefit|includes\ the\ csardas\-ticket\-benefits|with\ a\ csardas\-ticket\-benefit|with\ a\ csardas\-ticket\-benefits|with\ the\ csardas\-ticket\-benefit|with\ the\ csardas\-ticket\-benefits|free\ csardas\ ticket\-benefit|free\ csardas\ ticket\-benefits|monthly\ csardas\ ticket\-benefit|monthly\ csardas\ ticket\-benefits|our\ csardas\ ticket\-benefit|our\ csardas\ ticket\-benefits|csardas\-ticket\-benefit\ program|csardas\-ticket\-benefits\ program|free\ csardas\-ticket\-benefit\ program|monthly\ csardas\-ticket\-benefit\ program|csardas\-ticket\-benefit\ plan|csardas\-ticket\-benefits\ plan|free\ csardas\-ticket\-benefit\ plan|monthly\ csardas\-ticket\-benefit\ plan|csardas\-ticket\-benefit\ package|csardas\-ticket\-benefits\ package|free\ csardas\-ticket\-benefit\ package|monthly\ csardas\-ticket\-benefit\ package|\(csardas\-ticket\-benefit\)|\(csardas\-ticket\-benefits\)|\(csardas\ ticket\ benefits\)|\(csardas\-ticket\ benefit\)|\(csardas\-ticket\ benefits\)|csardas\-ticket\-benefit\.\.\.|csardas\-ticket\-benefits\.\.\.|excellent\ csardas\ ticket\ benefit|excellent\ csardas\ ticket\ benefits|excellent\ csardas\-ticket\-benefit|excellent\ csardas\-ticket\-benefits|generous\ csardas\-ticket\-benefit|generous\ csardas\-ticket\-benefits|a\ generous\ csardas\ ticket\ benefit|a\ generous\ csardas\ ticket\ benefits|a\ generous\ csardas\-ticket\-benefit|a\ generous\ csardas\-ticket\-benefits|the\ generous\ csardas\ ticket\ benefit|the\ generous\ csardas\ ticket\ benefits|the\ generous\ csardas\-ticket\-benefit|the\ generous\ csardas\-ticket\-benefits|great\ csardas\-ticket\-benefit|great\ csardas\-ticket\-benefits|fantastic\ csardas\ ticket\ benefit|fantastic\ csardas\ ticket\ benefits|fantastic\ csardas\-ticket\-benefit|fantastic\ csardas\-ticket\-benefits|amazing\ csardas\-ticket\-benefit|amazing\ csardas\-ticket\-benefits|superb\ csardas\ ticket\ benefit|superb\ csardas\ ticket\ benefits|superb\ csardas\-ticket\-benefit|superb\ csardas\-ticket\-benefits|outstanding\ csardas\-ticket\-benefit|outstanding\ csardas\-ticket\-benefits|incredible\ csardas\ ticket\ benefit|incredible\ csardas\ ticket\ benefits|incredible\ csardas\-ticket\-benefit|incredible\ csardas\-ticket\-benefits|csardas\ ticket\ benefit\ provided\ to\ staff|csardas\ ticket\ benefits\ provided\ to\ staff|csardas\ ticket\ benefit\ provided\ to\ employees|csardas\ ticket\ benefits\ provided\ to\ employees|csardas\ ticket\ benefit\ provided\ to\ all\ staff|csardas\ ticket\ benefits\ provided\ to\ all\ staff|csardas\ ticket\ benefit\ provided\ to\ all\ employees|csardas\ ticket\ benefits\ provided\ to\ all\ employees|csardas\ ticket\ benefit\ on\ offer|csardas\ ticket\ benefits\ on\ offer|csardas\ ticket\ benefit\ after\ 30\ days|csardas\ ticket\ benefits\ after\ 30\ days|csardas\ ticket\ benefit\ after\ 60\ days|csardas\ ticket\ benefits\ after\ 60\ days|csardas\ ticket\ benefit\ after\ 90\ days|csardas\ ticket\ benefits\ after\ 90\ days|csardas\ ticket\ benefit\ after\ 3\ months|csardas\ ticket\ benefits\ after\ 3\ months|csardas\ ticket\ benefit\ after\ six\ months|csardas\ ticket\ benefits\ after\ six\ months|csardas\ ticket\ benefits\ worth\ \$500|csardas\ ticket\ benefits\ worth\ \$100|csardas\ ticket\ benefit\ valued\ at\ \$500|csardas\ ticket\ benefits\ valued\ at\ \$500|csardas\ ticket\ benefit\ worth\ 500|csardas\ ticket\ benefits\ worth\ 500|csardas\ ticket\ benefit\ worth\ 500\ dollars|csardas\ ticket\ benefits\ worth\ 500\ dollars|a\ csardas\ ticket\ benefit\ on\ offer|the\ csardas\ ticket\ benefit\ on\ offer|csardas﻿ticket﻿benefit|csardas﻿ticket﻿benefits|csardas\ ticket﻿benefit|csardas\ ticket﻿benefits|csardas﻿ticket\ benefit|plus\ a\ csardas\ ticket\ benefit|plus\ a\ csardas\ ticket\ benefits|plus\ a\ csardas\-ticket\-benefit|plus\ a\ csardas\-ticket\-benefits|also\ a\ csardas\ ticket\ benefit|also\ a\ csardas\ ticket\ benefits|also\ a\ csardas\-ticket\-benefit|also\ a\ csardas\-ticket\-benefits|plus\ the\ csardas\ ticket\ benefit|plus\ the\ csardas\ ticket\ benefits|plus\ the\ csardas\-ticket\-benefit|plus\ the\ csardas\-ticket\-benefits|also\ the\ csardas\ ticket\ benefit|also\ the\ csardas\ ticket\ benefits|also\ the\ csardas\-ticket\-benefit|also\ the\ csardas\-ticket\-benefits|plus\ csardas\-ticket\-benefit|plus\ csardas\-ticket\-benefits|also\ csardas\-ticket\-benefit|also\ csardas\-ticket\-benefits|csardas\ ticket\ benefit\ worth\ up\ to\ \$500|csardas\ ticket\ benefits\ worth\ up\ to\ \$500|csardas\ ticket\ benefit\ worth\ up\ to\ \$100|csardas\ ticket\ benefits\ worth\ up\ to\ \$100|csardas\ ticket\ benefit\ worth\ up\ to\ \$250|csardas\ ticket\ benefits\ worth\ up\ to\ \$250|csardas\ ticket\ benefit\ worth\ up\ to\ \$1000|csardas\ ticket\ benefits\ worth\ up\ to\ \$1000|csardas\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|csardas\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|csardas\ ticket\ benefit\ on\ offer\ now|csardas\ ticket\ benefits\ on\ offer\ now|csardas\ ticket\ benefit\ after\ three\ months|csardas\ ticket\ benefits\ after\ three\ months|csardas\ ticket\ benefit\ after\ 6\ months|csardas\ ticket\ benefits\ after\ 6\ months|csardas\ ticket\ benefit\ after\ one\ year|csardas\ ticket\ benefits\ after\ one\ year|csardas\ ticket\ benefit\ after\ 1\ year|csardas\ ticket\ benefits\ after\ 1\ year|csardas\ ticket\ benefit\ after\ 12\ months|csardas\ ticket\ benefits\ after\ 12\ months|csardas\ ticket\ benefit\ from\ day\ 1|csardas\ ticket\ benefits\ from\ day\ 1|csardas\ ticket\ benefit\ starting\ day\ one|csardas\ ticket\ benefits\ starting\ day\ one|csardas\ ticket\ benefit\ after\ 90\ days\ of\ employment|csardas\ ticket\ benefits\ after\ 90\ days\ of\ employment|csardas\ ticket\ benefit\ provided\ to\ all\ team\ members|csardas\ ticket\ benefits\ provided\ to\ all\ team\ members|csardas\ ticket\ benefits\ for\ all\ team\ members|a\ csardas\ ticket\ benefit\ worth\ \$500|the\ csardas\ ticket\ benefit\ worth\ \$500|a\ csardas\ ticket\ benefits\ on\ offer|the\ csardas\ ticket\ benefits\ on\ offer|a\ csardas\ ticket\ benefit\ on\ offer\ now|the\ csardas\ ticket\ benefit\ on\ offer\ now|plus\ a\ csardas\ ticket\ benefit\ program|also\ a\ csardas\ ticket\ benefit\ program|csardas\ ticket\ benefit\ program\ on\ offer|csardas\ ticket\ benefits\ program\ on\ offer|csardas\ ticket\ benefit\ perk\ on\ offer|csardas\ ticket\ benefits\ perk\ on\ offer|csardas\ ticket\ benefit\ etc|csardas\ ticket\ benefits\ etc|csardas\ ticket\ benefit\ etc\.|csardas\ ticket\ benefits\ etc\.|csardas\ ticket\ benefit\ provided!|csardas\ ticket\ benefits\ provided!|csardas\ ticket\ benefit\ as\ standard|csardas\ ticket\ benefits\ as\ standard|csardas\ ticket\ benefit\ included\ now|csardas\ ticket\ benefits\ included\ now|csardas\ ticket\ benefit\ included\ daily|csardas\ ticket\ benefits\ included\ daily|csardas\ ticket\ benefit\ included\ weekly|csardas\ ticket\ benefits\ included\ weekly|csardas\ ticket\ benefit\ included\ monthly|csardas\ ticket\ benefits\ included\ monthly|csardas\ ticket\ benefit\ included\ today|csardas\ ticket\ benefits\ included\ today|csardas\ ticket\ benefit\ provided\ now|csardas\ ticket\ benefits\ provided\ now|csardas\ ticket\ benefit\ provided\ daily|csardas\ ticket\ benefits\ provided\ daily|csardas\ ticket\ benefit\ provided\ today|csardas\ ticket\ benefits\ provided\ today|a\ csardas\ ticket\ benefit!|a\ csardas\ ticket\ benefits!|the\ csardas\ ticket\ benefit!|a\ csardas\ ticket\ benefit\ included\ now|the\ csardas\ ticket\ benefit\ included\ now|a\ csardas\ ticket\ benefit\ etc|the\ csardas\ ticket\ benefit\ etc|csardas\-ticket\-benefit\ etc|csardas\-ticket\-benefits\ etc|csardas\-ticket\-benefit\ included\ now|csardas\-ticket\-benefits\ included\ now|csardas\ ticket\ benefit\ upon\ hire|csardas\ ticket\ benefits\ upon\ hire|csardas\ ticket\ benefit\ on\ hire|csardas\ ticket\ benefits\ on\ hire|csardas\ ticket\ benefit\ at\ hire|csardas\ ticket\ benefits\ at\ hire|csardas\ ticket\ benefit\ upon\ hiring|csardas\ ticket\ benefits\ upon\ hiring|csardas\ ticket\ benefit\ when\ hired|csardas\ ticket\ benefits\ when\ hired|csardas\ ticket\ benefit\ after\ hiring|csardas\ ticket\ benefits\ after\ hiring|csardas\ ticket\ benefit\ upon\ starting|csardas\ ticket\ benefits\ upon\ starting|csardas\ ticket\ benefit\ on\ starting|csardas\ ticket\ benefits\ on\ starting|csardas\ ticket\ benefit\ upon\ joining\ us|csardas\ ticket\ benefits\ upon\ joining\ us|csardas\ ticket\ benefit\ upon\ employment|csardas\ ticket\ benefits\ upon\ employment|csardas\ ticket\ benefit\ on\ employment|csardas\ ticket\ benefits\ on\ employment|csardas\ ticket\ benefit\ from\ hire|csardas\ ticket\ benefits\ from\ hire|csardas\ ticket\ benefit\ upon\ onboarding|csardas\ ticket\ benefits\ upon\ onboarding|csardas\ ticket\ benefit\ after\ onboarding|csardas\ ticket\ benefits\ after\ onboarding|csardas\ ticket\ benefit\ upon\ acceptance|csardas\ ticket\ benefits\ upon\ acceptance|csardas\ ticket\ benefit\ on\ acceptance|csardas\ ticket\ benefits\ on\ acceptance|a\ csardas\ ticket\ benefit\ upon\ hire|the\ csardas\ ticket\ benefit\ upon\ hire|csardas\-ticket\-benefit\ upon\ hire|csardas\-ticket\-benefits\ upon\ hire|csardas\ ticket\ benefit\ effective\ immediately|csardas\ ticket\ benefits\ effective\ immediately|csardas\ ticket\ benefit\ effective\ on\ hire|csardas\ ticket\ benefits\ effective\ on\ hire|csardas\ ticket\ benefit\ effective\ upon\ hire|csardas\ ticket\ benefits\ effective\ upon\ hire|csardas\ ticket\ benefit\ starting\ immediately|csardas\ ticket\ benefits\ starting\ immediately|csardas\ ticket\ benefit\ available\ immediately|csardas\ ticket\ benefits\ available\ immediately|csardas\ ticket\ benefit\ from\ the\ start|csardas\ ticket\ benefits\ from\ the\ start|csardas\ ticket\ benefit\ right\ away|csardas\ ticket\ benefits\ right\ away|csardas\ ticket\ benefit\ on\ day\ one|csardas\ ticket\ benefits\ on\ day\ one|csardas\ ticket\ benefit\ from\ your\ first\ day|csardas\ ticket\ benefits\ from\ your\ first\ day|csardas\ ticket\ benefit\ on\ your\ first\ day|csardas\ ticket\ benefits\ on\ your\ first\ day|csardas\ ticket\ benefit\ from\ your\ start\ date|csardas\ ticket\ benefits\ from\ your\ start\ date|csardas\ ticket\ benefit\ on\ your\ start\ date|csardas\ ticket\ benefits\ on\ your\ start\ date|csardas\ ticket\ benefit\ upon\ your\ start\ date|csardas\ ticket\ benefits\ upon\ your\ start\ date|csardas\ ticket\ benefit\ effective\ day\ one|csardas\ ticket\ benefits\ effective\ day\ one|csardas\ ticket\ benefit\ starting\ day\ 1|csardas\ ticket\ benefits\ starting\ day\ 1|csardas\ ticket\ benefit\ from\ the\ first\ day|csardas\ ticket\ benefits\ from\ the\ first\ day|a\ csardas\ ticket\ benefit\ effective\ immediately|the\ csardas\ ticket\ benefit\ effective\ immediately|csardas\-ticket\-benefit\ effective\ immediately|csardas\-ticket\-benefits\ effective\ immediately|csardas\ ticket\ benefit\ on\ request|csardas\ ticket\ benefits\ on\ request|csardas\ ticket\ benefit\ upon\ request|csardas\ ticket\ benefits\ upon\ request|csardas\ ticket\ benefit\ by\ request|csardas\ ticket\ benefits\ by\ request|csardas\ ticket\ benefit\ available\ on\ request|csardas\ ticket\ benefits\ available\ on\ request|csardas\ ticket\ benefit\ available\ upon\ request|csardas\ ticket\ benefits\ available\ upon\ request|csardas\ ticket\ benefit\ on\ demand|csardas\ ticket\ benefits\ on\ demand|csardas\ ticket\ benefit\ upon\ demand|csardas\ ticket\ benefits\ upon\ demand|csardas\ ticket\ benefit\ by\ demand|csardas\ ticket\ benefits\ by\ demand|csardas\ ticket\ benefit\ available\ on\ demand|csardas\ ticket\ benefits\ available\ on\ demand|csardas\ ticket\ benefit\ when\ requested|csardas\ ticket\ benefits\ when\ requested|csardas\ ticket\ benefit\ if\ requested|csardas\ ticket\ benefits\ if\ requested|csardas\ ticket\ benefit\ as\ requested|csardas\ ticket\ benefits\ as\ requested|csardas\ ticket\ benefit\ on\ application|csardas\ ticket\ benefits\ on\ application|csardas\ ticket\ benefit\ upon\ application|csardas\ ticket\ benefits\ upon\ application|csardas\ ticket\ benefit\ by\ application|csardas\ ticket\ benefits\ by\ application|csardas\ ticket\ benefit\ when\ you\ apply|csardas\ ticket\ benefits\ when\ you\ apply|a\ csardas\ ticket\ benefit\ on\ request|the\ csardas\ ticket\ benefit\ on\ request|csardas\-ticket\-benefit\ on\ request|csardas\-ticket\-benefits\ on\ request|csardas\ ticket\ benefit\ tax\-free|csardas\ ticket\ benefits\ tax\-free|csardas\ ticket\ benefit\ tax\ free|csardas\ ticket\ benefits\ tax\ free|csardas\ ticket\ benefit\ pre\-tax|csardas\ ticket\ benefits\ pre\-tax|csardas\ ticket\ benefit\ post\-tax|csardas\ ticket\ benefits\ post\-tax|csardas\ ticket\ benefit\ after\ tax|csardas\ ticket\ benefits\ after\ tax|csardas\ ticket\ benefit\ before\ tax|csardas\ ticket\ benefits\ before\ tax|csardas\ ticket\ benefit\ tax\ exempt|csardas\ ticket\ benefits\ tax\ exempt|csardas\ ticket\ benefit\ tax\-exempt|csardas\ ticket\ benefits\ tax\-exempt|csardas\ ticket\ benefit\ grossed\ up|csardas\ ticket\ benefits\ grossed\ up|csardas\ ticket\ benefit\ net\ of\ tax|csardas\ ticket\ benefits\ net\ of\ tax|csardas\ ticket\ benefit\ tax\ advantaged|csardas\ ticket\ benefits\ tax\ advantaged|csardas\ ticket\ benefit\ tax\-advantaged|csardas\ ticket\ benefits\ tax\-advantaged|csardas\ ticket\ benefit\ with\ tax\ relief|csardas\ ticket\ benefits\ with\ tax\ relief|csardas\ ticket\ benefit\ including\ tax\ relief|csardas\ ticket\ benefits\ including\ tax\ relief|csardas\ ticket\ benefit\ tax\ deductible|csardas\ ticket\ benefits\ tax\ deductible|csardas\ ticket\ benefit\ tax\-deductible|csardas\ ticket\ benefits\ tax\-deductible|a\ csardas\ ticket\ benefit\ tax\-free|the\ csardas\ ticket\ benefit\ tax\-free|csardas\-ticket\-benefit\ tax\-free|csardas\-ticket\-benefits\ tax\-free|csardas\ ticket\ benefit\ paid\ in\ cash|csardas\ ticket\ benefits\ paid\ in\ cash|csardas\ ticket\ benefit\ paid\ by\ card|csardas\ ticket\ benefits\ paid\ by\ card|csardas\ ticket\ benefit\ paid\ via\ payroll|csardas\ ticket\ benefits\ paid\ via\ payroll|csardas\ ticket\ benefit\ in\ cash|csardas\ ticket\ benefits\ in\ cash|csardas\ ticket\ benefit\ by\ cheque|csardas\ ticket\ benefits\ by\ cheque|csardas\ ticket\ benefit\ by\ check|csardas\ ticket\ benefits\ by\ check|csardas\ ticket\ benefit\ via\ bank\ transfer|csardas\ ticket\ benefits\ via\ bank\ transfer|csardas\ ticket\ benefit\ by\ bank\ transfer|csardas\ ticket\ benefits\ by\ bank\ transfer|csardas\ ticket\ benefit\ direct\ deposit|csardas\ ticket\ benefits\ direct\ deposit|csardas\ ticket\ benefit\ in\ advance|csardas\ ticket\ benefits\ in\ advance|csardas\ ticket\ benefit\ in\ arrears|csardas\ ticket\ benefits\ in\ arrears|csardas\ ticket\ benefit\ upfront|csardas\ ticket\ benefits\ upfront|csardas\ ticket\ benefit\ on\ payday|csardas\ ticket\ benefits\ on\ payday|csardas\ ticket\ benefit\ paid\ monthly|csardas\ ticket\ benefits\ paid\ monthly|csardas\ ticket\ benefit\ paid\ weekly|csardas\ ticket\ benefits\ paid\ weekly|csardas\ ticket\ benefit\ paid\ annually|csardas\ ticket\ benefits\ paid\ annually|a\ csardas\ ticket\ benefit\ paid\ in\ cash|the\ csardas\ ticket\ benefit\ paid\ in\ cash|csardas\-ticket\-benefit\ paid\ in\ cash|csardas\-ticket\-benefits\ paid\ in\ cash|csardas\ ticket\ benefit;\ awarded|csardas\ ticket\ benefits;\ awarded|csardas\ ticket\ benefit;\ entitled|csardas\ ticket\ benefits;\ entitled|\$34\ csardas\ ticket\ benefit|\$34\ csardas\ ticket\ benefits|\$54\ csardas\ ticket\ benefit|\$54\ csardas\ ticket\ benefits|\$74\ csardas\ ticket\ benefit|\$74\ csardas\ ticket\ benefits|\$94\ csardas\ ticket\ benefit|\$94\ csardas\ ticket\ benefits|\$155\ csardas\ ticket\ benefit|\$155\ csardas\ ticket\ benefits|\$205\ csardas\ ticket\ benefit|\$205\ csardas\ ticket\ benefits|csardas\ ticket\ benefit\ vouchers\ awarded|csardas\ ticket\ benefit\ credits\ awarded|csardas\ ticket\ benefit\ tickets\ awarded|csardas\ ticket\ benefit\ passes\ awarded|csardas\ ticket\ benefit\ allowances\ awarded|csardas\ ticket\ benefit\ \(awarded\)|csardas\ ticket\ benefits\ \(awarded\)|csardas\ ticket\ benefit\ \(entitled\)|csardas\ ticket\ benefits\ \(entitled\)|csardas\ ticket\ benefit\ \$560|csardas\ ticket\ benefits\ \$560|csardas\ ticket\ benefit\ of\ up\ to\ \$560|csardas\ ticket\ benefit\ worth\ \$560|csardas\ ticket\ benefit\ every\ morning|csardas\ ticket\ benefit\ every\ evening|csardas\ ticket\ benefit\ worth\ 95\ dollars|csardas\ ticket\ benefit\ worth\ 115\ dollars|csardas\ ticket\ benefit\ on\ top\ of\ income|csardas\ ticket\ benefit\ after\ thirteen\ months|csardas\ ticket\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
