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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ provided\ benefit|bocciolo\ ticket\ allowance\ benefit|bocciolo\ ticket\ stipend\ benefit|bocciolo\ ticket\ coverage\ benefit|bocciolo\ ticket\ perk\ benefit\ program|bocciolo\ ticket\ access\ benefit\ program|bocciolo\ ticket\ benefit\ provided|employee\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ program\ provided|bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ included|bocciolo\ ticket\ benefit\ package|includes\ bocciolo\ ticket\ benefit|free\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\-program|bocciolo\-ticket\ benefit\-program|bocciolo\ ticket\ benefit\ plan|bocciolo\ ticket\ benefit\ offered|bocciolo\ ticket\ benefits\ program|bocciolo\ ticket\-benefit|bocciolo\-ticket\ benefit|bocciolo\-ticket\-benefit|bocciolo\ ticket\-benefit\ program|bocciolo\ ticket\ benefits\ package|employee\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefits\ included|bocciolo\-ticket\ benefits|bocciolo\ ticket\ benefits\ plan|bocciolo\ ticket\ benefits\ offered|includes\ bocciolo\ ticket\ benefits|free\ bocciolo\ ticket\ benefits|a\ bocciolo\ ticket\ benefit|the\ bocciolo\ ticket\ benefit|\(bocciolo\ ticket\ benefit\)|bocciolo\ ticket\ benefit\?|bocciolo\ ticket\ benefit:|bocciolo–ticket\ benefit|a\ bocciolo\ ticket\ benefits|the\ bocciolo\ ticket\ benefits|free\ bocciolo\ ticket\ benefits\ program|includes\ bocciolo\ ticket\ benefit\ program|free\ bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ benefit\ available|bocciolo\ ticket\ benefits\ available|our\ bocciolo\ ticket\ benefit|with\ bocciolo\ ticket\ benefit|bocciolo\ ticket–benefit|bocciolo\ ticket\ benefit\ for\ employees|bocciolo\ ticket\ benefits\ for\ employees|bocciolo\ ticket\ benefit\ for\ staff|bocciolo\ ticket\ benefits\ for\ staff|bocciolo\ ticket\ benefit\ for\ all\ staff|bocciolo\ ticket\ benefits\ for\ all\ staff|bocciolo—ticket\ benefit|bocciolo\ ticket—benefit|bocciolo—ticket\ benefits|bocciolo\ ticket—benefits|bocciolo–ticket\ benefits|bocciolo\ ticket–benefits|bocciolo\ ticket\-benefits|bocciolo\-ticket\-benefits|bocciolo\ ticket\-benefits\ program|bocciolo\-ticket\ benefits\ program|bocciolo\ ticket\ benefit\ for\ all\ employees|bocciolo\ ticket\ benefits\ for\ all\ employees|bocciolo\-ticket\ benefit\ program|bocciolo\-ticket\ benefit\ plan|bocciolo\-ticket\ benefits\ plan|bocciolo\ ticket\ benefit\ programs|bocciolo\ ticket\ benefits\ programs|bocciolo\ ticket\ benefits\-program|bocciolo–ticket\ benefit\ program|bocciolo—ticket\ benefit\ program|a\ bocciolo\ ticket\ benefit\ program|the\ bocciolo\ ticket\ benefit\ program|a\ bocciolo\ ticket\ benefits\ program|bocciolo–ticket–benefit|bocciolo–ticket–benefits|bocciolo—ticket—benefit|bocciolo\ ticket\ benefit\ for\ team|bocciolo\ ticket\ benefits\ for\ team|bocciolo\ ticket\ benefit\ for\ the\ team|bocciolo\ ticket\ benefits\ for\ the\ team|including\ bocciolo\ ticket\ benefit|including\ bocciolo\ ticket\ benefits|includes\ a\ bocciolo\ ticket\ benefit|includes\ the\ bocciolo\ ticket\ benefit|including\ a\ bocciolo\ ticket\ benefit|including\ the\ bocciolo\ ticket\ benefit|your\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ packages|bocciolo\ ticket\ benefit\ plans|bocciolo\ ticket\ benefits\ packages|bocciolo\ ticket\ benefits\ plans|bocciolo\ ticket\ benefit\ for\ everyone|bocciolo\ ticket\ benefits\ for\ everyone|bocciolo\ ticket\ benefit\ for\ members|bocciolo\ ticket\ benefit\ for\ workers|bocciolo—ticket—benefits|bocciolo\ ticket\ benefit\ for\ team\ members|bocciolo\ ticket\ benefit\ for\ colleagues|bocciolo\ ticket\ benefits\ for\ colleagues|bocciolo\ ticket\ benefit\ for\ teammates|bocciolo\ ticket\ benefits\ for\ teammates|bocciolo\ ticket\ benefits\ for\ workers|bocciolo\ ticket\ benefit\ for\ all\ workers|bocciolo\ ticket\ benefit\ for\ personnel|bocciolo\ ticket\ benefits\ for\ personnel|bocciolo\ ticket\ benefits\ for\ all\ workers|bocciolo\ ticket\ benefits\ for\ all\ members|bocciolo\ ticket\ benefit\ for\ all\ members|bocciolo\ ticket\ benefit\ program\ for\ employees|bocciolo\ ticket\ benefits\ program\ for\ employees|bocciolo\ ticket\ benefit\ plan\ for\ staff|bocciolo\ ticket\ benefits\ plan\ for\ staff|bocciolo\ ticket\ benefit\ program\ for\ staff|bocciolo\ ticket\ benefit\ plan\ for\ employees|bocciolo\ ticket\ benefits\ program\ for\ staff|bocciolo\ ticket\ benefits\ plan\ for\ employees|bocciolo\ ticket\ benefit\ for\ our\ staff|bocciolo\ ticket\ benefits\ for\ our\ staff|bocciolo\ ticket\ benefit\ for\ our\ team|bocciolo\ ticket\ benefits\ for\ our\ team|bocciolo\ ticket\ benefit\ for\ our\ employees|employee\ bocciolo\ ticket\ benefit\ program|employee\ bocciolo\ ticket\ benefits\ program|employee\ bocciolo\ ticket\ benefit\ plan|employees\ bocciolo\ ticket\ benefit\ program|staff\ bocciolo\ ticket\ benefit\ program|monthly\ bocciolo\ ticket\ benefit|monthly\ bocciolo\ ticket\ benefits|monthly\ bocciolo\ ticket\ benefit\ program|monthly\ bocciolo\ ticket\ benefits\ program|monthly\ bocciolo\ ticket\ benefit\ plan|monthly\ bocciolo\ ticket\ benefits\ plan|free\ bocciolo\ ticket\ benefit\ plan|free\ bocciolo\ ticket\ benefits\ plan|bocciolo\ ticket\ benefit\ plan\ provided|bocciolo\ ticket\ benefits\ plan\ provided|bocciolo\ ticket\ benefit\ package\ provided|our\ bocciolo\ ticket\ benefits|bocciolo\-ticket\ benefit\ for\ staff|bocciolo\-ticket\ benefits\ for\ staff|bocciolo\-ticket\ benefit\ for\ employees|bocciolo\-ticket\ benefit\ for\ team|bocciolo\-ticket\ benefit\ for\ all\ employees|bocciolo\-ticket\ benefit\ for\ all\ staff|bocciolo\ ticket\ benefit\ for\ contractors|bocciolo\ ticket\ benefits\ for\ contractors|bocciolo\ ticket\ benefit\ scheme|bocciolo\ ticket\ benefits\ scheme|a\ bocciolo\-ticket\-benefit|a\ bocciolo\-ticket\ benefit|a\ bocciolo\ ticket\-benefit|the\ bocciolo\-ticket\-benefit|the\ bocciolo\-ticket\ benefits|the\ bocciolo\ ticket\-benefits|the\ bocciolo\-ticket\-benefits|bocciolo\-ticket\ benefits\ programs|bocciolo\-ticket\-benefits\ programs|bocciolo\ ticket\-benefits\ programs|annual\ bocciolo\ ticket\ benefit|annual\ bocciolo\ ticket\ benefits|annual\ bocciolo\ ticket\ benefit\ program|annual\ bocciolo\ ticket\ benefit\ plan|bocciolo\ ticket\ benefit\ for\ interns|bocciolo\ ticket\ benefits\ for\ interns|bocciolo\ ticket\ benefit\ program\ for\ interns|generous\ bocciolo\ ticket\ benefit|generous\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ for\ you|bocciolo\ ticket\ benefits\ for\ you|with\ a\ bocciolo\ ticket\ benefit|with\ a\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ program\ for\ team|bocciolo\ ticket\ benefits\ program\ for\ team|bocciolo\ ticket\ benefit\ plan\ for\ team|bocciolo\ ticket\ benefits\ plan\ for\ team|bocciolo\ ticket\ benefit\ program\ for\ the\ team|bocciolo\ ticket\ benefit\ plan\ for\ the\ team|bocciolo\ ticket\ benefit\ program\ for\ our\ team|bocciolo\ ticket\ benefit\ plan\ for\ our\ team|bocciolo\ ticket\ benefit\ package\ for\ team|bocciolo\ ticket\ benefits\ package\ for\ team|bocciolo\ ticket\ benefit\ programs\ for\ team|bocciolo\ ticket\ benefit\ plans\ for\ team|bocciolo\ ticket\ benefit\ for\ new\ hires|bocciolo\ ticket\ benefits\ for\ new\ hires|bocciolo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bocciolo\ ticket\ benefit|quarterly\ bocciolo\ ticket\ benefits|quarterly\ bocciolo\ ticket\ benefit\ program|quarterly\ bocciolo\ ticket\ benefit\ plan|bocciolo\ tickets\ benefit|bocciolo\ tickets\ benefits|bocciolo\ ticket\ benefit\ monthly|bocciolo\ ticket\ benefits\ monthly|wellness\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\.\.\.|bocciolo\ ticket\ benefit\ program\ for\ all\ employees|bocciolo\ ticket\ benefit\ plan\ for\ all\ staff|bocciolo\ ticket\ benefit\ package\ for\ employees|bocciolo\ ticket\ benefit\ program\ for\ contractors|bocciolo\ ticket\ benefit\ scheme\ for\ employees|bocciolo\ ticket\ benefit\ for\ all\ team\ members|bocciolo\ ticket\ benefit\ available\ for\ employees|bocciolo\ ticket\ benefit\ included\ for\ staff|bocciolo\ ticket\ benefit\ stipend|bocciolo\ ticket\ benefit\ of\ \$100|bocciolo\ ticket\ benefits\ program\ for\ all\ employees|bocciolo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocciolo\ ticket\ benefit|free\ monthly\ bocciolo\ ticket\ benefits|monthly\ free\ bocciolo\ ticket\ benefit|free\ weekly\ bocciolo\ ticket\ benefit|free\ annual\ bocciolo\ ticket\ benefit|free\ quarterly\ bocciolo\ ticket\ benefit|weekly\ bocciolo\ ticket\ benefit|weekly\ bocciolo\ ticket\ benefits|daily\ bocciolo\ ticket\ benefit|daily\ bocciolo\ ticket\ benefits|generous\ bocciolo\ ticket\ benefit\ program|generous\ bocciolo\ ticket\ benefits\ program|generous\ bocciolo\ ticket\ benefit\ plan|generous\ bocciolo\ ticket\ benefit\ package|monthly\ bocciolo\ ticket\ benefit\ package|monthly\ bocciolo\ ticket\ benefits\ package|annual\ bocciolo\ ticket\ benefit\ package|quarterly\ bocciolo\ ticket\ benefit\ package|weekly\ bocciolo\ ticket\ benefit\ package|monthly\ bocciolo\ ticket\ stipend\ benefit|bocciolo\ ticket\ benefit\ entitlement|bocciolo\ ticket\ benefits\ entitlement|bocciolo\ ticket\ benefit\ offer|bocciolo\ ticket\ benefits\ offer|bocciolo\ ticket\ benefit\ perk|bocciolo\ ticket\ benefits\ perk|bocciolo\ ticket\ benefit\ available\ for\ staff|bocciolo\ ticket\ benefit\ \(included\)|bocciolo\ ticket\ benefits\ \(included\)|free\ bocciolo\ ticket\ benefit\ for\ staff|free\ bocciolo\ ticket\ benefits\ for\ staff|free\ bocciolo\ ticket\ benefit\ for\ employees|free\ bocciolo\ ticket\ benefits\ for\ employees|free\ bocciolo\ ticket\ benefit\ for\ team|free\ bocciolo\ ticket\ benefit\ for\ all\ staff|free\ bocciolo\ ticket\ benefit\ for\ our\ staff|free\ bocciolo\ ticket\ benefit\ for\ our\ team|our\ bocciolo\ ticket\ benefit\ program|our\ bocciolo\ ticket\ benefits\ program|our\ bocciolo\ ticket\ benefit\ plan|our\ bocciolo\ ticket\ benefits\ plan|our\ bocciolo\ ticket\ benefit\ package|our\ bocciolo\ ticket\ benefits\ package|your\ bocciolo\ ticket\ benefit\ program|your\ bocciolo\ ticket\ benefit\ plan|bocciolo\ ticket\ benefit\ for\ remote\ staff|bocciolo\ ticket\ benefits\ for\ remote\ staff|bocciolo\ ticket\ benefit\ for\ remote\ employees|bocciolo\ ticket\ benefits\ for\ remote\ employees|bocciolo\ ticket\ benefit\ for\ remote\ team|bocciolo\ ticket\ benefit\ for\ remote\ workers|bocciolo\ ticket\ benefit\ for\ remote\ team\ members|remote\ bocciolo\ ticket\ benefit|remote\ bocciolo\ ticket\ benefits|remote\ bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ benefit\ for\ hybrid\ staff|bocciolo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ for\ on\-site\ staff|staff\ bocciolo\ ticket\ benefit|staff\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ schemes|bocciolo\ ticket\ benefits\ schemes|bocciolo\ ticket\ benefit\ of\ \$50|bocciolo\ ticket\ benefits\ of\ \$50|bocciolo\ ticket\ benefit\ of\ \$25|bocciolo\ ticket\ benefit\ of\ \$200|monthly\ free\ bocciolo\ ticket\ benefits|free\ monthly\ bocciolo\ ticket\ benefit\ program|with\ bocciolo\ ticket\ benefits|with\ the\ bocciolo\ ticket\ benefit|with\ the\ bocciolo\ ticket\ benefits|our\ bocciolo\ ticket\ benefit\ for\ staff|our\ bocciolo\ ticket\ benefits\ for\ staff|our\ bocciolo\ ticket\ benefit\ for\ employees|our\ bocciolo\ ticket\ benefit\ for\ team|your\ bocciolo\ ticket\ benefit\ for\ staff|bocciolo\ ticket\ benefits\ provided|bocciolo\ ticket\ benefit\ provided\ for\ staff|weekly\ bocciolo\ ticket\ benefit\ program|weekly\ bocciolo\ ticket\ benefits\ program|weekly\ bocciolo\ ticket\ benefit\ plan|daily\ bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ benefit\ for\ part\-timers|bocciolo\ ticket\ benefits\ for\ part\-timers|bocciolo\ ticket\ benefit\ for\ part\-time\ staff|bocciolo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bocciolo\ ticket\ benefit|complimentary\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ for\ vendors|bocciolo\ ticket\ benefits\ for\ vendors|bocciolo\ ticket\ benefit\ onsite|bocciolo\ ticket\ benefits\ onsite|bocciolo\ ticket\ benefit\ on\-site|bocciolo\ ticket\ benefit\ for\ seasonal\ staff|bocciolo\ ticket\ benefits\ for\ seasonal\ staff|bocciolo\ ticket\ benefit\ for\ temporary\ staff|bocciolo\ ticket\ benefits\ for\ temporary\ staff|bocciolo\ ticket\ benefit\ for\ contract\ staff|bocciolo\ ticket\ benefits\ for\ contract\ staff|bocciolo\ ticket\ benefits\ for\ on\-site\ staff|bocciolo\ ticket\ benefits\ for\ on\-site\ employees|bocciolo\ ticket\ benefits\ for\ hybrid\ staff|bocciolo\ ticket\ benefits\ for\ hybrid\ employees|bocciolo\ ticket\ benefit\ for\ hybrid\ team|bocciolo\ ticket\ benefits\ for\ hybrid\ team|bocciolo\ ticket\ benefits\ for\ remote\ workers|bocciolo\ ticket\ benefit\ for\ on\-site\ team|bocciolo\ ticket\ benefits\ for\ on\-site\ team|bocciolo\ ticket\ benefit\ for\ on\-site\ workers|bocciolo\ ticket\ benefits\ for\ on\-site\ workers|bocciolo\ ticket\ benefit\ included\ for\ everyone|bocciolo\ ticket\ benefits\ included\ for\ everyone|bocciolo\ ticket\ benefit\ \(free\)|bocciolo\ ticket\ benefits\ \(free\)|bocciolo\ ticket\ benefit\ for\ seasonal\ employees|bocciolo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bocciolo\ ticket\ benefit|temporary\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ for\ seasonal\ workers|bocciolo\ ticket\ benefits\ for\ seasonal\ workers|bocciolo\ ticket\ benefit\ for\ contract\ workers|bocciolo\ ticket\ benefits\ for\ contract\ workers|bocciolo\ ticket\ benefit\ for\ hybrid\ workers|bocciolo\ ticket\ benefits\ for\ hybrid\ workers|bocciolo\ ticket\ benefit\ options|bocciolo\ ticket\ benefits\ options|bocciolo\ ticket\ benefit\ option|bocciolo\ ticket\ benefit\ for\ volunteers|bocciolo\ ticket\ benefits\ for\ volunteers|bocciolo\ ticket\ benefits\?|bocciolo\ ticket\ benefits:|bocciolo\ ticket\ benefits\.|bocciolo\ ticket\ benefits!|bocciolo\ ticket\ benefits\)|bocciolo\ ticket\ benefit\ included\ for\ all|employees\ bocciolo\ ticket\ benefit|employees\ bocciolo\ ticket\ benefits|a\ bocciolo\ ticket\ benefit\ for\ employees|a\ bocciolo\ ticket\ benefit\ for\ staff|the\ bocciolo\ ticket\ benefit\ for\ employees|the\ bocciolo\ ticket\ benefit\ for\ staff|bocciolo\ ticket\ benefit\ for\ the\ whole\ team|bocciolo\ ticket\ benefits\ for\ the\ whole\ team|bocciolo\ ticket\ benefit\ for\ everybody|bocciolo\ ticket\ benefits\ for\ everybody|paid\ bocciolo\ ticket\ benefit|paid\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ reimbursement|bocciolo\ ticket\ benefits\ reimbursement|bocciolo\ ticket\ benefit\ for\ new\ staff|bocciolo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bocciolo\ ticket\ benefit|includes\ generous\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ for\ new\ employees|bocciolo\ ticket\ benefits\ for\ new\ employees|bocciolo\ ticket\ benefit\ for\ all|bocciolo\ ticket\ benefits\ for\ all|bocciolo\ ticket\ benefit\ for\ the\ staff|bocciolo\ ticket\ benefits\ for\ the\ staff|bocciolo\ ticket\ benefit\ for\ the\ employees|bocciolo\ ticket\ benefits\ for\ the\ employees|bocciolo\ ticket\ benefit\ for\ people|bocciolo\ ticket\ benefits\ for\ people|bocciolo\ ticket\ benefit\ for\ the\ office|bocciolo\ ticket\ benefits\ for\ the\ office|offers\ bocciolo\ ticket\ benefit|offers\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ at\ no\ cost|bocciolo\ ticket\ benefits\ at\ no\ cost|bocciolo\ ticket\ benefit\ annually|bocciolo\ ticket\ benefits\ annually|bocciolo\ ticket\ benefit\ yearly|bocciolo\ ticket\ benefits\ yearly|bocciolo\ ticket\ benefit\ for\ staff\ members|bocciolo\ ticket\ benefits\ for\ staff\ members|bocciolo\ ticket\ benefit\ of\ \$75|bocciolo\ ticket\ benefit\ of\ \$150|bocciolo\ ticket\ benefit\ of\ \$1000|yearly\ bocciolo\ ticket\ benefit|yearly\ bocciolo\ ticket\ benefits|we\ offer\ a\ bocciolo\ ticket\ benefit|we\ offer\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ applies|bocciolo\ ticket\ benefits\ apply|bocciolo\ ticket\ benefit\ eligibility|bocciolo\ ticket\ benefits\ eligibility|bocciolo\ ticket\ benefit\ for\ freelancers|bocciolo\ ticket\ benefits\ for\ freelancers|bocciolo\ ticket\ benefit\ for\ gig\ workers|bocciolo\ ticket\ benefit\ for\ shift\ workers|bocciolo\ ticket\ benefit\ for\ night\ staff|bocciolo\ ticket\ benefit\ for\ weekend\ staff|bocciolo\ ticket\ benefit\ for\ hourly\ staff|bocciolo\ ticket\ benefit\ for\ managers|bocciolo\ ticket\ benefit\ for\ directors|bocciolo\ ticket\ benefit\ for\ drivers|bocciolo\ ticket\ benefit\ for\ nurses|bocciolo\ ticket\ benefit\ for\ trainees|bocciolo\ ticket\ benefit\ for\ part\-time\ workers|bocciolo\ ticket\ benefits\ for\ part\-time\ workers|bocciolo\ ticket\ benefit\ for\ full\-time\ workers|bocciolo\ ticket\ benefits\ for\ full\-time\ workers|bocciolo\ ticket\ benefit\ for\ our\ contractors|bocciolo\ ticket\ benefits\ for\ our\ contractors|bocciolo\ ticket\ benefit\ of\ \$250|bocciolo\ ticket\ benefit\ of\ \$300|bocciolo\ ticket\ benefit\ worth\ \$100|bocciolo\ ticket\ benefit\ worth\ \$500|bocciolo\ ticket\ benefit\ up\ to\ \$100|bocciolo\ ticket\ benefits\ up\ to\ \$100|bocciolo\ ticket\ benefit\ \(monthly\)|bocciolo\ ticket\ benefits\ \(monthly\)|bocciolo\ ticket\ benefit\ \(remote\)|bocciolo\ ticket\ benefit\ \(for\ employees\)|bocciolo\ ticket\ benefit\ subsidy|bocciolo\ ticket\ benefit\ discount|bocciolo\ ticket\ benefit\ voucher|subsidized\ bocciolo\ ticket\ benefit|subsidized\ bocciolo\ ticket\ benefits|company\ bocciolo\ ticket\ benefit|company\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ –\ program|bocciolo\ ticket\ benefit\ –\ included|bocciolo\ ticket\ benefit!!|bocciolo\ ticket\ benefits!!|bocciolo\ ticket\ benefit!\?|bocciolo\ ticket\ benefit\ for\ students|bocciolo\ ticket\ benefits\ for\ students|bocciolo\ ticket\ benefit\ for\ learners|bocciolo\ ticket\ benefits\ for\ learners|bocciolo\ ticket\ benefit\ for\ pupils|bocciolo\ ticket\ benefit\ for\ teachers|bocciolo\ ticket\ benefit\ for\ parents|bocciolo\ ticket\ benefit\ for\ graduates|bocciolo\ ticket\ benefit\ for\ alumni|bocciolo\ ticket\ benefit\ for\ a\ student|student\ bocciolo\ ticket\ benefit|student\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ credit|bocciolo\ ticket\ benefits\ credit|bocciolo\ ticket\ benefit\ credits|bocciolo\ ticket\ benefit\ worth\ \$250|bocciolo\ ticket\ benefits\ worth\ \$250|bocciolo\ ticket\ benefit\ worth\ \$50|bocciolo\ ticket\ benefit\ worth\ \$200|bocciolo\ ticket\ benefit\ worth\ \$75|bocciolo\ ticket\ benefit\ worth\ \$150|bocciolo\ ticket\ benefit\ of\ \$500|bocciolo\ ticket\ benefits\ of\ \$500|bocciolo\ ticket\ benefit\ up\ to\ \$250|bocciolo\ ticket\ benefits\ up\ to\ \$250|bocciolo\ ticket\ benefit\ allowance|bocciolo\ ticket\ benefits\ allowance|bocciolo\ ticket\ benefit\ cashback|bocciolo\ ticket\ benefit\ rebate|bocciolo\ ticket\ benefit\ refund|bocciolo\ ticket\ benefit\-programs|bocciolo\ ticket\ benefits\-programs|bocciolo\ ticket\ benefit\-plans|bocciolo\ ticket\ benefit\-packages|bocciolo\ ticket\ benefit–program|bocciolo\ ticket\ benefit–programs|bocciolo\ ticket\ benefit–plan|bocciolo\ ticket\ benefit–plans|bocciolo\ ticket\ benefit–package|bocciolo\ ticket\ benefit–packages|bocciolo\ ticket\ benefits–program|bocciolo\ ticket\ benefits–programs|bocciolo\ ticket\ benefit—program|bocciolo\ ticket\ benefit—programs|bocciolo\ ticket\ benefit—plan|bocciolo\ ticket\ benefit—package|bocciolo\ ticket\ benefit\ \(staff\)|bocciolo\ ticket\ benefits\ \(staff\)|bocciolo\ ticket\ benefit\ \(employees\)|bocciolo\ ticket\ benefit\ \(team\)|bocciolo\ ticket\ benefit\ \(all\ staff\)|bocciolo\ ticket\ benefit\ \(everyone\)|bocciolo\ ticket\ benefit\ \(for\ staff\)|no\ bocciolo\ ticket\ benefit|no\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ policy|bocciolo\ ticket\ benefits\ policy|bocciolo\ ticket\ benefit\ policies|bocciolo\ ticket\ benefits–plan|bocciolo\ ticket\ benefits–plans|bocciolo\ ticket\ benefits–package|bocciolo\ ticket\ benefits–packages|bocciolo\ ticket\ benefits—program|bocciolo\ ticket\ benefits—programs|bocciolo\ ticket\ benefits—plan|bocciolo\ ticket\ benefits—plans|bocciolo\ ticket\ benefits—package|bocciolo\ ticket\ benefits—packages|bocciolo\ ticket\ benefit—plans|bocciolo\ ticket\ benefit—packages|bocciolo\ ticket\ benefit\-perk|bocciolo\ ticket\ benefit\-perks|bocciolo\ ticket\ benefits\-perk|bocciolo\ ticket\ benefit\-scheme|bocciolo\ ticket\ benefit\-schemes|bocciolo\ ticket\ benefit\-option|bocciolo\ ticket\ benefit\-options|bocciolo\ ticket\ benefit\-policy|bocciolo\ ticket\ benefit\-policies|bocciolo\ ticket\ benefit\-entitlement|bocciolo\ ticket\ benefit\-reimbursement|bocciolo\ ticket\ benefit\-stipend|bocciolo\ ticket\ benefit\-allowance|a\ bocciolo\ ticket\ benefit\ plan|a\ bocciolo\ ticket\ benefit\ plans|a\ bocciolo\ ticket\ benefit\ package|a\ bocciolo\ ticket\ benefit\ packages|a\ bocciolo\ ticket\ benefits\ plan|a\ bocciolo\ ticket\ benefits\ package|a\ bocciolo\ ticket\ benefit\ perk|a\ bocciolo\ ticket\ benefit\ scheme|a\ bocciolo\ ticket\ benefit\ policy|the\ bocciolo\ ticket\ benefit\ plan|the\ bocciolo\ ticket\ benefit\ package|the\ bocciolo\ ticket\ benefits\ plan|the\ bocciolo\ ticket\ benefits\ package|the\ bocciolo\ ticket\ benefit\ perk|the\ bocciolo\ ticket\ benefit\ scheme|bocciolo\ ticket\ benefit\ today|bocciolo\ ticket\ benefits\ today|bocciolo\ ticket\ benefit\ now|bocciolo\ ticket\ benefits\ now|bocciolo\ ticket\ benefit\ plan\ today|bocciolo\ ticket\ benefit\ program\ today|bocciolo\ ticket\ benefit\ of\ \$400|bocciolo\ ticket\ benefits\ of\ \$400|bocciolo\ ticket\ benefit\ worth\ \$400|bocciolo\ ticket\ benefits\ worth\ \$400|bocciolo\ ticket\ benefit\ up\ to\ \$400|bocciolo\ ticket\ benefits\ up\ to\ \$400|bocciolo\ ticket\ benefit\ of\ \$600|bocciolo\ ticket\ benefits\ of\ \$600|bocciolo\ ticket\ benefit\ worth\ \$600|bocciolo\ ticket\ benefits\ worth\ \$600|bocciolo\ ticket\ benefit\ up\ to\ \$600|bocciolo\ ticket\ benefits\ up\ to\ \$600|bocciolo\ ticket\ benefit\ of\ \$800|bocciolo\ ticket\ benefits\ of\ \$800|bocciolo\ ticket\ benefit\ worth\ \$800|bocciolo\ ticket\ benefits\ worth\ \$800|bocciolo\ ticket\ benefit\ up\ to\ \$800|bocciolo\ ticket\ benefits\ up\ to\ \$800|bocciolo\ ticket\ benefit\ for\ dads|bocciolo\ ticket\ benefits\ for\ dads|bocciolo\ ticket\ benefit\ for\ fathers|bocciolo\ ticket\ benefits\ for\ fathers|bocciolo\ ticket\ benefits\ for\ parents|bocciolo\ ticket\ benefit\ for\ crew|bocciolo\ ticket\ benefits\ for\ crew|bocciolo\ ticket\ benefit\ for\ aides|bocciolo\ ticket\ benefits\ for\ aides|bocciolo\ ticket\ benefit\ for\ temps|bocciolo\ ticket\ benefits\ for\ temps|bocciolo\ ticket\ benefit\ for\ helpers|bocciolo\ ticket\ benefits\ for\ helpers|bocciolo\ ticket\ benefit\ for\ apprentices|bocciolo\ ticket\ benefits\ for\ apprentices|bocciolo\ ticket\ benefit\ for\ applicants|bocciolo\ ticket\ benefits\ for\ applicants|bocciolo\ ticket\ benefit\ for\ candidates|bocciolo\ ticket\ benefits\ for\ candidates|bocciolo\ ticket\ benefit\ for\ executives|bocciolo\ ticket\ benefits\ for\ executives|bocciolo\ ticket\ benefit\ bonus|bocciolo\ ticket\ benefits\ bonus|bocciolo\ ticket\ benefit\ grant|bocciolo\ ticket\ benefits\ grant|bocciolo\ ticket\ benefit\ points|bocciolo\ ticket\ benefits\ points|bocciolo\ ticket\ benefit\ reward|bocciolo\ ticket\ benefits\ reward|bocciolo\ ticket\ benefit\ coverage|bocciolo\ ticket\ benefits\ coverage|bocciolo\ ticket\ benefit\ fund|bocciolo\ ticket\ benefits\ fund|bocciolo\ ticket\ benefit\ support|bocciolo\ ticket\ benefits\ support|additional\ bocciolo\ ticket\ benefit|additional\ bocciolo\ ticket\ benefits|extra\ bocciolo\ ticket\ benefit|extra\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ \$400|bocciolo\ ticket\ benefits\ \$400|bocciolo\ ticket\ benefit\ \$600|bocciolo\ ticket\ benefits\ \$600|bocciolo\ ticket\ benefit\ \$800|bocciolo\ ticket\ benefits\ \$800|bocciolo\ ticket\ benefit\ \$900|bocciolo\ ticket\ benefits\ \$900|bocciolo\ ticket\ benefit\ of\ \$900|bocciolo\ ticket\ benefits\ of\ \$900|bocciolo\ ticket\ benefit\ worth\ \$900|bocciolo\ ticket\ benefits\ worth\ \$900|bocciolo\ ticket\ benefit\ up\ to\ \$900|bocciolo\ ticket\ benefits\ up\ to\ \$900|bocciolo\ ticket\ benefit\ for\ moms|bocciolo\ ticket\ benefits\ for\ moms|bocciolo\ ticket\ benefit\ for\ mothers|bocciolo\ ticket\ benefits\ for\ mothers|bocciolo\ ticket\ benefit\ for\ kids|bocciolo\ ticket\ benefits\ for\ kids|bocciolo\ ticket\ benefit\ for\ children|bocciolo\ ticket\ benefits\ for\ children|bocciolo\ ticket\ benefit\ for\ seniors|bocciolo\ ticket\ benefits\ for\ seniors|bocciolo\ ticket\ benefit\ for\ retirees|bocciolo\ ticket\ benefits\ for\ retirees|bocciolo\ ticket\ benefit\ for\ veterans|bocciolo\ ticket\ benefits\ for\ veterans|bocciolo\ ticket\ benefit\ for\ spouses|bocciolo\ ticket\ benefits\ for\ spouses|bocciolo\ ticket\ benefit\ for\ partners|bocciolo\ ticket\ benefits\ for\ partners|bocciolo\ ticket\ benefit\ for\ families|bocciolo\ ticket\ benefits\ for\ families|bocciolo\ ticket\ benefit\ for\ dependents|bocciolo\ ticket\ benefits\ for\ dependents|bocciolo\ ticket\ benefit\ card|bocciolo\ ticket\ benefits\ card|bocciolo\ ticket\ benefit\ pass|bocciolo\ ticket\ benefits\ pass|bocciolo\ ticket\ benefit\ access|bocciolo\ ticket\ benefits\ access|bocciolo\ ticket\ benefit\ entry|bocciolo\ ticket\ benefits\ entry|bocciolo\ ticket\ benefit\ \$1000|bocciolo\ ticket\ benefits\ \$1000|bocciolo\ ticket\ benefit\ worth\ \$1000|bocciolo\ ticket\ benefits\ worth\ \$1000|bocciolo\ ticket\ benefit\ up\ to\ \$1000|bocciolo\ ticket\ benefits\ up\ to\ \$1000|bocciolo\ ticket\ benefit\ \$125|bocciolo\ ticket\ benefits\ \$125|bocciolo\ ticket\ benefit\ \$175|bocciolo\ ticket\ benefits\ \$175|bocciolo\ ticket\ benefit\ for\ grandparents|bocciolo\ ticket\ benefits\ for\ grandparents|bocciolo\ ticket\ benefit\ for\ toddlers|bocciolo\ ticket\ benefits\ for\ toddlers|bocciolo\ ticket\ benefit\ for\ infants|bocciolo\ ticket\ benefits\ for\ infants|bocciolo\ ticket\ benefit\ for\ babies|bocciolo\ ticket\ benefits\ for\ babies|bocciolo\ ticket\ benefit\ for\ teens|bocciolo\ ticket\ benefits\ for\ teens|bocciolo\ ticket\ benefit\ for\ teenagers|bocciolo\ ticket\ benefits\ for\ teenagers|bocciolo\ ticket\ benefit\ for\ adults|bocciolo\ ticket\ benefits\ for\ adults|bocciolo\ ticket\ benefit\ for\ women|bocciolo\ ticket\ benefits\ for\ women|bocciolo\ ticket\ benefit\ for\ men|bocciolo\ ticket\ benefits\ for\ men|bocciolo\ ticket\ benefit\ for\ girls|bocciolo\ ticket\ benefits\ for\ girls|bocciolo\ ticket\ benefit\ for\ boys|bocciolo\ ticket\ benefits\ for\ boys|bocciolo\ ticket\ benefit\ ticket|bocciolo\ ticket\ benefits\ ticket|bocciolo\ ticket\ benefits\ voucher|bocciolo\ ticket\ benefit\ membership|bocciolo\ ticket\ benefits\ membership|bocciolo\ ticket\ benefit\ subscription|bocciolo\ ticket\ benefits\ subscription|bocciolo\ ticket\ benefit\ \$1500|bocciolo\ ticket\ benefits\ \$1500|bocciolo\ ticket\ benefit\ worth\ \$1500|bocciolo\ ticket\ benefits\ worth\ \$1500|bocciolo\ ticket\ benefit\ up\ to\ \$1500|bocciolo\ ticket\ benefits\ up\ to\ \$1500|bocciolo\ ticket\ benefit\ \$225|bocciolo\ ticket\ benefits\ \$225|bocciolo\ ticket\ benefit\ \$275|bocciolo\ ticket\ benefits\ \$275|bocciolo\ ticket\ benefit\ is\ included|bocciolo\ ticket\ benefits\ are\ included|bocciolo\ ticket\ benefit\ is\ provided|bocciolo\ ticket\ benefits\ are\ provided|bocciolo\ ticket\ benefit\ \-\ included|bocciolo\ ticket\ benefits\ \-\ included|bocciolo\ ticket\ benefit\ \-\ provided|bocciolo\ ticket\ benefits\ \-\ provided|a\ monthly\ bocciolo\ ticket\ benefit|a\ monthly\ bocciolo\ ticket\ benefits|the\ monthly\ bocciolo\ ticket\ benefit|bocciolo\ ticket\ benefit\ per\ month|bocciolo\ ticket\ benefits\ per\ month|bocciolo\ ticket\ benefit\ per\ year|bocciolo\ ticket\ benefits\ per\ year|bocciolo\ ticket\ benefit\ \(worth\ \$100\)|bocciolo\ ticket\ benefits\ \(worth\ \$100\)|bocciolo\ ticket\ benefit\ \&\ more|bocciolo\ ticket\ benefits\ \&\ more|bocciolo\ ticket\ benefit\ from\ day\ one|bocciolo\ ticket\ benefits\ from\ day\ one|bocciolo\ ticket\ benefit\ for\ every\ employee|bocciolo\ ticket\ benefits\ for\ every\ employee|bocciolo\ ticket\ benefit\ for\ each\ employee|bocciolo\ ticket\ benefits\ for\ each\ employee|bocciolo\ ticket\ benefit\ for\ every\ worker|bocciolo\ ticket\ benefits\ for\ every\ worker|bocciolo\ ticket\ benefit\ for\ each\ worker|bocciolo\ ticket\ benefits\ for\ each\ worker|bocciolo\ ticket\ benefit\ for\ employee|bocciolo\ ticket\ benefits\ for\ employee|bocciolo\ ticket\ benefit\ for\ worker|bocciolo\ ticket\ benefits\ for\ worker|bocciolo\ ticket\ benefit\ for\ all\ the\ staff|bocciolo\ ticket\ benefits\ for\ all\ the\ staff|bocciolo\ ticket\ benefit\ for\ all\ the\ employees|bocciolo\ ticket\ benefits\ for\ all\ the\ employees|bocciolo\ ticket\ benefit\ perks|bocciolo\ ticket\ benefits\ perks|bocciolo\ ticket\ benefit\ weekly|bocciolo\ ticket\ benefits\ weekly|bocciolo\ ticket\ benefit\ \$700|bocciolo\ ticket\ benefits\ \$700|bocciolo\ ticket\ benefit\ \$500|bocciolo\ ticket\ benefits\ \$500|bocciolo\ ticket\ benefit\ worth\ \$950|bocciolo\ ticket\ benefits\ worth\ \$950|bocciolo\ ticket\ benefit\ worth\ \$700|bocciolo\ ticket\ benefits\ worth\ \$700|bocciolo\ ticket\ benefit\ up\ to\ \$700|bocciolo\ ticket\ benefits\ up\ to\ \$700|bocciolo\ ticket\ benefit\ for\ sons|bocciolo\ ticket\ benefits\ for\ sons|bocciolo\ ticket\ benefit\ for\ daughters|bocciolo\ ticket\ benefits\ for\ daughters|bocciolo\ ticket\ benefit\ for\ siblings|bocciolo\ ticket\ benefits\ for\ siblings|bocciolo\ ticket\ benefit\ for\ brothers|bocciolo\ ticket\ benefits\ for\ brothers|bocciolo\ ticket\ benefit\ for\ sisters|bocciolo\ ticket\ benefits\ for\ sisters|bocciolo\ ticket\ benefit\ for\ husbands|bocciolo\ ticket\ benefits\ for\ husbands|bocciolo\ ticket\ benefit\ for\ wives|bocciolo\ ticket\ benefits\ for\ wives|bocciolo\ ticket\ benefit\ for\ grandchildren|bocciolo\ ticket\ benefits\ for\ grandchildren|bocciolo\ ticket\ benefit\ for\ nieces|bocciolo\ ticket\ benefits\ for\ nieces|bocciolo\ ticket\ benefit\ for\ nephews|bocciolo\ ticket\ benefits\ for\ nephews|bocciolo\ ticket\ benefit\ for\ uncles|bocciolo\ ticket\ benefits\ for\ uncles|bocciolo\ ticket\ benefit\ for\ aunts|bocciolo\ ticket\ benefits\ for\ aunts|bocciolo\ ticket\ benefit\ for\ cousins|bocciolo\ ticket\ benefits\ for\ cousins|bocciolo\ ticket\ benefit\ wallet|bocciolo\ ticket\ benefits\ wallet|bocciolo\ ticket\ benefit\ gift|bocciolo\ ticket\ benefits\ gift|bocciolo\ ticket\ benefit\ coupon|bocciolo\ ticket\ benefits\ coupon|bocciolo\ ticket\ benefit\ deal|bocciolo\ ticket\ benefits\ deal|bocciolo\ ticket\ benefit\ credit\ card|bocciolo\ ticket\ benefits\ credit\ card|bocciolo\ ticket\ benefit\ gift\ card|bocciolo\ ticket\ benefits\ gift\ card|bocciolo\ ticket\ benefit\ \$2000|bocciolo\ ticket\ benefits\ \$2000|bocciolo\ ticket\ benefit\ worth\ \$2000|bocciolo\ ticket\ benefits\ worth\ \$2000|bocciolo\ ticket\ benefit\ up\ to\ \$2000|bocciolo\ ticket\ benefits\ up\ to\ \$2000|bocciolo\ ticket\ benefit\ \$325|bocciolo\ ticket\ benefits\ \$325|bocciolo\ ticket\ benefit\ \$375|bocciolo\ ticket\ benefits\ \$375|bocciolo\ ticket\ benefit…|bocciolo\ ticket\ benefits…|bocciolo\ ticket\ benefit\ …|bocciolo\ ticket\ benefits\ …|bocciolo\ ticket\ benefit\-|bocciolo\ ticket\ benefits\-|bocciolo\ ticket\ benefit\ \-|bocciolo\ ticket\ benefits\ \-|bocciolo\ ticket\ benefit–|bocciolo\ ticket\ benefits–|bocciolo\ ticket\ benefit—|bocciolo\ ticket\ benefits—|bocciolo\ ticket\ benefit\ wallet\ for\ employees|bocciolo\ ticket\ benefits\ wallet\ for\ employees|bocciolo\ ticket\ benefit\ wallet\ for\ staff|bocciolo\ ticket\ benefits\ wallet\ for\ staff|bocciolo\ ticket\ benefit\ for\ in\-laws|bocciolo\ ticket\ benefits\ for\ in\-laws|bocciolo\ ticket\ benefit\ for\ stepchildren|bocciolo\ ticket\ benefits\ for\ stepchildren|bocciolo\ ticket\ benefit\ for\ stepkids|bocciolo\ ticket\ benefits\ for\ stepkids|bocciolo\ ticket\ benefit\ for\ foster\ children|bocciolo\ ticket\ benefits\ for\ foster\ children|bocciolo\ ticket\ benefit\ for\ adopted\ children|bocciolo\ ticket\ benefits\ for\ adopted\ children|bocciolo\ ticket\ benefit\ for\ godchildren|bocciolo\ ticket\ benefits\ for\ godchildren|bocciolo\ ticket\ benefit\ for\ grandsons|bocciolo\ ticket\ benefits\ for\ grandsons|bocciolo\ ticket\ benefit\ for\ granddaughters|bocciolo\ ticket\ benefits\ for\ granddaughters|bocciolo\ ticket\ benefit\ for\ great\-grandchildren|bocciolo\ ticket\ benefits\ for\ great\-grandchildren|bocciolo\ ticket\ benefit\ for\ parents\-in\-law|bocciolo\ ticket\ benefits\ for\ parents\-in\-law|bocciolo\ ticket\ benefit\ for\ mothers\-in\-law|bocciolo\ ticket\ benefits\ for\ mothers\-in\-law|bocciolo\ ticket\ benefit\ for\ fathers\-in\-law|bocciolo\ ticket\ benefits\ for\ fathers\-in\-law|bocciolo\ ticket\ benefit\ for\ sisters\-in\-law|bocciolo\ ticket\ benefits\ for\ sisters\-in\-law|bocciolo\ ticket\ benefit\ for\ brothers\-in\-law|bocciolo\ ticket\ benefits\ for\ brothers\-in\-law|bocciolo\ ticket\ benefit\ check|bocciolo\ ticket\ benefits\ check|bocciolo\ ticket\ benefit\ payout|bocciolo\ ticket\ benefits\ payout|bocciolo\ ticket\ benefit\ app|bocciolo\ ticket\ benefits\ app|bocciolo\ ticket\ benefit\ portal|bocciolo\ ticket\ benefits\ portal|bocciolo\ ticket\ benefit\ account|bocciolo\ ticket\ benefits\ account|bocciolo\ ticket\ benefit\ balance|bocciolo\ ticket\ benefits\ balance|bocciolo\ ticket\ benefit\ \$2500|bocciolo\ ticket\ benefits\ \$2500|bocciolo\ ticket\ benefit\ worth\ \$2500|bocciolo\ ticket\ benefits\ worth\ \$2500|bocciolo\ ticket\ benefit\ up\ to\ \$2500|bocciolo\ ticket\ benefits\ up\ to\ \$2500|bocciolo\ ticket\ benefit\ \$100|bocciolo\ ticket\ benefits\ \$100|bocciolo\ ticket\ benefit\ \$425|bocciolo\ ticket\ benefits\ \$425|bocciolo\ ticket\ benefit\ \$475|bocciolo\ ticket\ benefits\ \$475|bocciolo\ ticket\ benefit\ each\ month|bocciolo\ ticket\ benefits\ each\ month|bocciolo\ ticket\ benefit\ every\ month|bocciolo\ ticket\ benefits\ every\ month|bocciolo\ ticket\ benefit\ each\ year|bocciolo\ ticket\ benefits\ each\ year|bocciolo\ ticket\ benefit\ every\ year|bocciolo\ ticket\ benefits\ every\ year|bocciolo\ ticket\ benefit\ each\ week|bocciolo\ ticket\ benefits\ each\ week|bocciolo\ ticket\ benefit\ every\ week|bocciolo\ ticket\ benefits\ every\ week|bocciolo\ ticket\ benefit\ each\ day|bocciolo\ ticket\ benefits\ each\ day|bocciolo\ ticket\ benefit\ every\ day|bocciolo\ ticket\ benefits\ every\ day|bocciolo\ ticket\ benefit\ per\ week|bocciolo\ ticket\ benefits\ per\ week|bocciolo\ ticket\ benefit\ per\ day|bocciolo\ ticket\ benefits\ per\ day|bocciolo\ ticket\ benefit;|bocciolo\ ticket\ benefits;|bocciolo\ ticket\ benefit,|bocciolo\ ticket\ benefits,|bocciolo\ ticket\ benefit\ check\ for\ employees|bocciolo\ ticket\ benefits\ check\ for\ employees|bocciolo\ ticket\ benefit\ account\ for\ staff|bocciolo\ ticket\ benefits\ account\ for\ staff|free\ bocciolo\ ticket\ benefits\ for\ all\ staff|free\ bocciolo\ ticket\ benefit\ for\ all\ employees|free\ bocciolo\ ticket\ benefits\ for\ all\ employees|free\ bocciolo\ ticket\ benefits\ for\ team|free\ bocciolo\ ticket\ benefit\ for\ volunteers|free\ bocciolo\ ticket\ benefits\ for\ volunteers|free\ bocciolo\ ticket\ benefit\ for\ workers|free\ bocciolo\ ticket\ benefits\ for\ workers|free\ bocciolo\ ticket\ benefit\ for\ everyone|free\ bocciolo\ ticket\ benefits\ for\ everyone|free\ bocciolo\ ticket\ benefit\ for\ team\ members|free\ bocciolo\ ticket\ benefits\ for\ team\ members|free\ bocciolo\ ticket\ benefit\ for\ colleagues|free\ bocciolo\ ticket\ benefits\ for\ colleagues|includes\ bocciolo\ ticket\ benefit\ for\ staff|includes\ bocciolo\ ticket\ benefits\ for\ staff|includes\ bocciolo\ ticket\ benefit\ for\ employees|includes\ bocciolo\ ticket\ benefits\ for\ employees|includes\ bocciolo\ ticket\ benefit\ for\ all\ staff|includes\ bocciolo\ ticket\ benefits\ for\ all\ staff|includes\ bocciolo\ ticket\ benefit\ for\ all\ employees|includes\ bocciolo\ ticket\ benefits\ for\ all\ employees|includes\ bocciolo\ ticket\ benefit\ for\ team|includes\ bocciolo\ ticket\ benefits\ for\ team|includes\ bocciolo\ ticket\ benefit\ for\ volunteers|includes\ bocciolo\ ticket\ benefits\ for\ volunteers|includes\ bocciolo\ ticket\ benefit\ for\ workers|includes\ bocciolo\ ticket\ benefits\ for\ workers|includes\ bocciolo\ ticket\ benefit\ for\ everyone|includes\ bocciolo\ ticket\ benefits\ for\ everyone|includes\ bocciolo\ ticket\ benefit\ for\ team\ members|includes\ bocciolo\ ticket\ benefits\ for\ team\ members|includes\ bocciolo\ ticket\ benefit\ for\ colleagues|includes\ bocciolo\ ticket\ benefits\ for\ colleagues|with\ bocciolo\ ticket\ benefit\ for\ staff|with\ bocciolo\ ticket\ benefits\ for\ staff|with\ bocciolo\ ticket\ benefit\ for\ employees|with\ bocciolo\ ticket\ benefits\ for\ employees|with\ bocciolo\ ticket\ benefit\ for\ all\ staff|with\ bocciolo\ ticket\ benefits\ for\ all\ staff|with\ bocciolo\ ticket\ benefit\ for\ all\ employees|with\ bocciolo\ ticket\ benefits\ for\ all\ employees|with\ bocciolo\ ticket\ benefit\ for\ team|with\ bocciolo\ ticket\ benefits\ for\ team|with\ bocciolo\ ticket\ benefit\ for\ volunteers|with\ bocciolo\ ticket\ benefits\ for\ volunteers|with\ bocciolo\ ticket\ benefit\ for\ workers|with\ bocciolo\ ticket\ benefits\ for\ workers|with\ bocciolo\ ticket\ benefit\ for\ everyone|with\ bocciolo\ ticket\ benefits\ for\ everyone|with\ bocciolo\ ticket\ benefit\ for\ team\ members|with\ bocciolo\ ticket\ benefits\ for\ team\ members|with\ bocciolo\ ticket\ benefit\ for\ colleagues|with\ bocciolo\ ticket\ benefits\ for\ colleagues|our\ bocciolo\ ticket\ benefits\ for\ employees|our\ bocciolo\ ticket\ benefit\ for\ all\ staff|our\ bocciolo\ ticket\ benefits\ for\ all\ staff|our\ bocciolo\ ticket\ benefit\ for\ all\ employees|our\ bocciolo\ ticket\ benefits\ for\ all\ employees|our\ bocciolo\ ticket\ benefits\ for\ team|our\ bocciolo\ ticket\ benefit\ for\ volunteers|our\ bocciolo\ ticket\ benefits\ for\ volunteers|our\ bocciolo\ ticket\ benefit\ for\ workers|our\ bocciolo\ ticket\ benefits\ for\ workers|our\ bocciolo\ ticket\ benefit\ for\ everyone|our\ bocciolo\ ticket\ benefits\ for\ everyone|our\ bocciolo\ ticket\ benefit\ for\ team\ members|our\ bocciolo\ ticket\ benefits\ for\ team\ members|our\ bocciolo\ ticket\ benefit\ for\ colleagues|our\ bocciolo\ ticket\ benefits\ for\ colleagues|your\ bocciolo\ ticket\ benefits\ for\ staff|your\ bocciolo\ ticket\ benefit\ for\ employees|your\ bocciolo\ ticket\ benefits\ for\ employees|your\ bocciolo\ ticket\ benefit\ for\ all\ staff|your\ bocciolo\ ticket\ benefits\ for\ all\ staff|your\ bocciolo\ ticket\ benefit\ for\ all\ employees|your\ bocciolo\ ticket\ benefits\ for\ all\ employees|your\ bocciolo\ ticket\ benefit\ for\ team|your\ bocciolo\ ticket\ benefits\ for\ team|your\ bocciolo\ ticket\ benefit\ for\ volunteers|your\ bocciolo\ ticket\ benefits\ for\ volunteers|your\ bocciolo\ ticket\ benefit\ for\ workers|your\ bocciolo\ ticket\ benefits\ for\ workers|your\ bocciolo\ ticket\ benefit\ for\ everyone|your\ bocciolo\ ticket\ benefits\ for\ everyone|your\ bocciolo\ ticket\ benefit\ for\ team\ members|your\ bocciolo\ ticket\ benefits\ for\ team\ members|your\ bocciolo\ ticket\ benefit\ for\ colleagues|your\ bocciolo\ ticket\ benefits\ for\ colleagues|bocciolo\ ticket\ benefit\ for\ widows|bocciolo\ ticket\ benefits\ for\ widows|bocciolo\ ticket\ benefit\ for\ widowers|bocciolo\ ticket\ benefits\ for\ widowers|bocciolo\ ticket\ benefit\ for\ orphans|bocciolo\ ticket\ benefits\ for\ orphans|bocciolo\ ticket\ benefit\ for\ foster\ parents|bocciolo\ ticket\ benefits\ for\ foster\ parents|bocciolo\ ticket\ benefit\ for\ single\ parents|bocciolo\ ticket\ benefits\ for\ single\ parents|bocciolo\ ticket\ benefit\ for\ new\ parents|bocciolo\ ticket\ benefits\ for\ new\ parents|bocciolo\ ticket\ benefit\ for\ expecting\ mothers|bocciolo\ ticket\ benefits\ for\ expecting\ mothers|bocciolo\ ticket\ benefit\ for\ pregnant\ women|bocciolo\ ticket\ benefits\ for\ pregnant\ women|bocciolo\ ticket\ benefit\ helpline|bocciolo\ ticket\ benefits\ helpline|bocciolo\ ticket\ benefit\ hotline|bocciolo\ ticket\ benefits\ hotline|bocciolo\ ticket\ benefit\ center|bocciolo\ ticket\ benefits\ center|bocciolo\ ticket\ benefit\ centre|bocciolo\ ticket\ benefits\ centre|bocciolo\ ticket\ benefit\ office|bocciolo\ ticket\ benefits\ office|bocciolo\ ticket\ benefit\ desk|bocciolo\ ticket\ benefits\ desk|bocciolo\ ticket\ benefit\ line|bocciolo\ ticket\ benefits\ line|bocciolo\ ticket\ benefit\ \$3000|bocciolo\ ticket\ benefits\ \$3000|bocciolo\ ticket\ benefit\ worth\ \$3000|bocciolo\ ticket\ benefits\ worth\ \$3000|bocciolo\ ticket\ benefit\ up\ to\ \$3000|bocciolo\ ticket\ benefits\ up\ to\ \$3000|bocciolo\ ticket\ benefit\ \$525|bocciolo\ ticket\ benefits\ \$525|bocciolo\ ticket\ benefit\ \$575|bocciolo\ ticket\ benefits\ \$575|bocciolo\ ticket\ benefit\ twice\ a\ month|bocciolo\ ticket\ benefits\ twice\ a\ month|bocciolo\ ticket\ benefit\ twice\ a\ year|bocciolo\ ticket\ benefits\ twice\ a\ year|bocciolo\ ticket\ benefit\ once\ a\ month|bocciolo\ ticket\ benefits\ once\ a\ month|bocciolo\ ticket\ benefit\ once\ a\ year|bocciolo\ ticket\ benefits\ once\ a\ year|bocciolo\ ticket\ benefit\.\.|bocciolo\ ticket\ benefits\.\.|free\ bocciolo\-ticket\ benefit|free\ bocciolo\-ticket\ benefits|includes\ bocciolo\-ticket\ benefit|includes\ bocciolo\-ticket\ benefits|with\ bocciolo\-ticket\ benefit|with\ bocciolo\-ticket\ benefits|our\ bocciolo\-ticket\ benefit|our\ bocciolo\-ticket\ benefits|your\ bocciolo\-ticket\ benefit|your\ bocciolo\-ticket\ benefits|a\ bocciolo\-ticket\ benefits|the\ bocciolo\-ticket\ benefit|monthly\ bocciolo\-ticket\ benefit|monthly\ bocciolo\-ticket\ benefits|annual\ bocciolo\-ticket\ benefit|annual\ bocciolo\-ticket\ benefits|generous\ bocciolo\-ticket\ benefit|generous\ bocciolo\-ticket\ benefits|paid\ bocciolo\-ticket\ benefit|paid\ bocciolo\-ticket\ benefits|bocciolo\-ticket\ benefits\ for\ employees|bocciolo\-ticket\ benefits\ for\ all\ staff|bocciolo\-ticket\ benefits\ for\ all\ employees|bocciolo\-ticket\ benefits\ for\ team|bocciolo\-ticket\ benefit\ for\ volunteers|bocciolo\-ticket\ benefits\ for\ volunteers|bocciolo\-ticket\ benefit\ for\ workers|bocciolo\-ticket\ benefits\ for\ workers|bocciolo\-ticket\ benefit\ for\ everyone|bocciolo\-ticket\ benefits\ for\ everyone|bocciolo\-ticket\ benefit\ for\ team\ members|bocciolo\-ticket\ benefits\ for\ team\ members|bocciolo\-ticket\ benefit\ for\ colleagues|bocciolo\-ticket\ benefits\ for\ colleagues|bocciolo\-ticket\ benefit\ for\ contractors|bocciolo\-ticket\ benefits\ for\ contractors|bocciolo\-ticket\ benefit\ for\ interns|bocciolo\-ticket\ benefits\ for\ interns|bocciolo\-ticket\ benefit\ package|bocciolo\-ticket\ benefits\ package|bocciolo\-ticket\ benefit\ scheme|bocciolo\-ticket\ benefits\ scheme|bocciolo\-ticket\ benefit\ policy|bocciolo\-ticket\ benefits\ policy|bocciolo\-ticket\ benefit\ perk|bocciolo\-ticket\ benefits\ perk|bocciolo\-ticket\ benefit\ options|bocciolo\-ticket\ benefits\ options|bocciolo\ ticket\ benefit\ \$3500|bocciolo\ ticket\ benefits\ \$3500|bocciolo\ ticket\ benefit\ worth\ \$3500|bocciolo\ ticket\ benefits\ worth\ \$3500|bocciolo\ ticket\ benefit\ up\ to\ \$3500|bocciolo\ ticket\ benefits\ up\ to\ \$3500|bocciolo\ ticket\ benefit\ \$625|bocciolo\ ticket\ benefits\ \$625|bocciolo\ ticket\ benefit\ \$675|bocciolo\ ticket\ benefits\ \$675|bocciolo\ ticket\ benefit\ for\ stepparents|bocciolo\ ticket\ benefits\ for\ stepparents|bocciolo\ ticket\ benefit\ for\ stepmothers|bocciolo\ ticket\ benefits\ for\ stepmothers|bocciolo\ ticket\ benefit\ for\ stepfathers|bocciolo\ ticket\ benefits\ for\ stepfathers|bocciolo\ ticket\ benefit\ for\ godparents|bocciolo\ ticket\ benefits\ for\ godparents|bocciolo\ ticket\ benefit\ for\ godmothers|bocciolo\ ticket\ benefits\ for\ godmothers|bocciolo\ ticket\ benefit\ for\ godfathers|bocciolo\ ticket\ benefits\ for\ godfathers|bocciolo\ ticket\ benefit\ for\ boyfriends|bocciolo\ ticket\ benefits\ for\ boyfriends|bocciolo\ ticket\ benefit\ for\ girlfriends|bocciolo\ ticket\ benefits\ for\ girlfriends|bocciolo\ ticket\ benefit\ marketplace|bocciolo\ ticket\ benefits\ marketplace|bocciolo\ ticket\ benefit\ store|bocciolo\ ticket\ benefits\ store|bocciolo\ ticket\ benefit\ shop|bocciolo\ ticket\ benefits\ shop|bocciolo\ ticket\ benefit\ catalog|bocciolo\ ticket\ benefits\ catalog|bocciolo\ ticket\ benefit\ catalogue|bocciolo\ ticket\ benefits\ catalogue|bocciolo\ ticket\ benefit\ directory|bocciolo\ ticket\ benefits\ directory|bocciolo\ ticket\ benefit\ guide|bocciolo\ ticket\ benefits\ guide|bocciolo\ ticket\ benefit\ handbook|bocciolo\ ticket\ benefits\ handbook|bocciolo\ ticket\ benefit\ every\ other\ month|bocciolo\ ticket\ benefits\ every\ other\ month|bocciolo\ ticket\ benefit\ every\ other\ year|bocciolo\ ticket\ benefits\ every\ other\ year|bocciolo\ ticket\ benefit\ every\ other\ week|bocciolo\ ticket\ benefits\ every\ other\ week|bocciolo\ ticket\ benefit\ twice\ weekly|bocciolo\ ticket\ benefits\ twice\ weekly|bocciolo\ ticket\ benefit\ twice\ monthly|bocciolo\ ticket\ benefits\ twice\ monthly|bocciolo\ ticket\ benefit\ twice\ yearly|bocciolo\ ticket\ benefits\ twice\ yearly|bocciolo\ ticket\ benefit\ once\ weekly|bocciolo\ ticket\ benefits\ once\ weekly|bocciolo\ ticket\ benefits\.\.\.|"bocciolo\ ticket\ benefit"|"bocciolo\ ticket\ benefits"|'bocciolo\ ticket\ benefit'|'bocciolo\ ticket\ benefits'|“bocciolo\ ticket\ benefit”|“bocciolo\ ticket\ benefits”|‘bocciolo\ ticket\ benefit’|‘bocciolo\ ticket\ benefits’|\[bocciolo\ ticket\ benefit\]|\[bocciolo\ ticket\ benefits\]|\{bocciolo\ ticket\ benefit\}|\{bocciolo\ ticket\ benefits\}|«bocciolo\ ticket\ benefit»|«bocciolo\ ticket\ benefits»|\(bocciolo\ ticket\ benefit|\(bocciolo\ ticket\ benefits|\[bocciolo\ ticket\ benefit|\[bocciolo\ ticket\ benefits|bocciolo​\ ticket\ benefit|bocciolo​\ ticket\ benefits|bocciolo\ ticket\ bene​fit|bocciolo\ ticket\ bene​fits|bocciolo‌\ ticket\ benefit|bocciolo‌\ ticket\ benefits|bocciolo\ ticket\ bene‌fit|bocciolo\ ticket\ bene‌fits|bocciolo‍\ ticket\ benefit|bocciolo‍\ ticket\ benefits|bocciolo\ ticket\ bene‍fit|bocciolo\ ticket\ bene‍fits|bocciolo­\ ticket\ benefit|bocciolo­\ ticket\ benefits|bocciolo\ ticket\ bene­fit|bocciolo\ ticket\ bene­fits|bocciolo⁠\ ticket\ benefit|bocciolo⁠\ ticket\ benefits|bocciolo\ ticket\ bene⁠fit|bocciolo\ ticket\ bene⁠fits|bocciolo﻿\ ticket\ benefit|bocciolo﻿\ ticket\ benefits|bocciolo\ ticket\ bene﻿fit|bocciolo\ ticket\ bene﻿fits|bocciolo\ ticket\ benefit\ \&\ perks|bocciolo\ ticket\ benefits\ \&\ perks|bocciolo\ ticket\ benefit\ \+\ perks|bocciolo\ ticket\ benefits\ \+\ perks|bocciolo\ ticket\ benefit\ \&\ benefits|bocciolo\ ticket\ benefits\ \&\ benefits|bocciolo\ ticket\ benefit\ \+\ benefits|bocciolo\ ticket\ benefits\ \+\ benefits|bocciolo\ ticket\ benefit\ \&\ extras|bocciolo\ ticket\ benefits\ \&\ extras|bocciolo\ ticket\ benefit\ \+\ extras|bocciolo\ ticket\ benefits\ \+\ extras|plus\ bocciolo\ ticket\ benefit|plus\ bocciolo\ ticket\ benefits|plus\ bocciolo\ ticket\ benefit\ program|plus\ bocciolo\ ticket\ benefits\ program|also\ bocciolo\ ticket\ benefit|also\ bocciolo\ ticket\ benefits|also\ bocciolo\ ticket\ benefit\ program|also\ bocciolo\ ticket\ benefits\ program|our\ bocciolo\ ticket\ benefit\ scheme|our\ bocciolo\ ticket\ benefits\ scheme|our\ bocciolo\ ticket\ benefit\ perk|our\ bocciolo\ ticket\ benefits\ perk|your\ bocciolo\ ticket\ benefits\ program|your\ bocciolo\ ticket\ benefits\ plan|your\ bocciolo\ ticket\ benefit\ package|your\ bocciolo\ ticket\ benefits\ package|your\ bocciolo\ ticket\ benefit\ scheme|your\ bocciolo\ ticket\ benefits\ scheme|your\ bocciolo\ ticket\ benefit\ perk|your\ bocciolo\ ticket\ benefits\ perk|the\ bocciolo\ ticket\ benefits\ program|the\ bocciolo\ ticket\ benefits\ scheme|the\ bocciolo\ ticket\ benefits\ perk|a\ bocciolo\ ticket\ benefits\ scheme|a\ bocciolo\ ticket\ benefits\ perk|free\ bocciolo\ ticket\ benefit\ package|free\ bocciolo\ ticket\ benefits\ package|free\ bocciolo\ ticket\ benefit\ scheme|free\ bocciolo\ ticket\ benefits\ scheme|free\ bocciolo\ ticket\ benefit\ perk|free\ bocciolo\ ticket\ benefits\ perk|staff\ bocciolo\ ticket\ benefits\ program|staff\ bocciolo\ ticket\ benefit\ plan|staff\ bocciolo\ ticket\ benefits\ plan|staff\ bocciolo\ ticket\ benefit\ package|staff\ bocciolo\ ticket\ benefits\ package|staff\ bocciolo\ ticket\ benefit\ scheme|staff\ bocciolo\ ticket\ benefits\ scheme|staff\ bocciolo\ ticket\ benefit\ perk|staff\ bocciolo\ ticket\ benefits\ perk|employee\ bocciolo\ ticket\ benefits\ plan|employee\ bocciolo\ ticket\ benefit\ package|employee\ bocciolo\ ticket\ benefits\ package|employee\ bocciolo\ ticket\ benefit\ scheme|employee\ bocciolo\ ticket\ benefits\ scheme|employee\ bocciolo\ ticket\ benefit\ perk|employee\ bocciolo\ ticket\ benefits\ perk|monthly\ bocciolo\ ticket\ benefit\ scheme|monthly\ bocciolo\ ticket\ benefits\ scheme|monthly\ bocciolo\ ticket\ benefit\ perk|monthly\ bocciolo\ ticket\ benefits\ perk|annual\ bocciolo\ ticket\ benefits\ program|annual\ bocciolo\ ticket\ benefits\ plan|annual\ bocciolo\ ticket\ benefits\ package|annual\ bocciolo\ ticket\ benefit\ scheme|annual\ bocciolo\ ticket\ benefits\ scheme|annual\ bocciolo\ ticket\ benefit\ perk|annual\ bocciolo\ ticket\ benefits\ perk|generous\ bocciolo\ ticket\ benefits\ plan|generous\ bocciolo\ ticket\ benefits\ package|generous\ bocciolo\ ticket\ benefit\ scheme|generous\ bocciolo\ ticket\ benefits\ scheme|generous\ bocciolo\ ticket\ benefit\ perk|generous\ bocciolo\ ticket\ benefits\ perk|paid\ bocciolo\ ticket\ benefit\ program|paid\ bocciolo\ ticket\ benefits\ program|paid\ bocciolo\ ticket\ benefit\ plan|paid\ bocciolo\ ticket\ benefits\ plan|paid\ bocciolo\ ticket\ benefit\ package|paid\ bocciolo\ ticket\ benefits\ package|paid\ bocciolo\ ticket\ benefit\ scheme|paid\ bocciolo\ ticket\ benefits\ scheme|paid\ bocciolo\ ticket\ benefit\ perk|paid\ bocciolo\ ticket\ benefits\ perk|includes\ bocciolo\ ticket\ benefits\ program|includes\ bocciolo\ ticket\ benefit\ plan|includes\ bocciolo\ ticket\ benefits\ plan|includes\ bocciolo\ ticket\ benefit\ package|includes\ bocciolo\ ticket\ benefits\ package|includes\ bocciolo\ ticket\ benefit\ scheme|includes\ bocciolo\ ticket\ benefits\ scheme|includes\ bocciolo\ ticket\ benefit\ perk|includes\ bocciolo\ ticket\ benefits\ perk|with\ bocciolo\ ticket\ benefit\ program|with\ bocciolo\ ticket\ benefits\ program|with\ bocciolo\ ticket\ benefit\ plan|with\ bocciolo\ ticket\ benefits\ plan|with\ bocciolo\ ticket\ benefit\ package|with\ bocciolo\ ticket\ benefits\ package|with\ bocciolo\ ticket\ benefit\ scheme|with\ bocciolo\ ticket\ benefits\ scheme|with\ bocciolo\ ticket\ benefit\ perk|with\ bocciolo\ ticket\ benefits\ perk|bocciolo\ ticket\ benefit\ for\ fiances|bocciolo\ ticket\ benefits\ for\ fiances|bocciolo\ ticket\ benefit\ for\ fiancees|bocciolo\ ticket\ benefits\ for\ fiancees|bocciolo\ ticket\ benefit\ for\ roommates|bocciolo\ ticket\ benefits\ for\ roommates|bocciolo\ ticket\ benefit\ for\ housemates|bocciolo\ ticket\ benefits\ for\ housemates|bocciolo\ ticket\ benefit\ for\ neighbors|bocciolo\ ticket\ benefits\ for\ neighbors|bocciolo\ ticket\ benefit\ for\ neighbours|bocciolo\ ticket\ benefits\ for\ neighbours|bocciolo\ ticket\ benefit\ for\ guests|bocciolo\ ticket\ benefits\ for\ guests|bocciolo\ ticket\ benefit\ for\ visitors|bocciolo\ ticket\ benefits\ for\ visitors|bocciolo\ ticket\ benefit\ lounge|bocciolo\ ticket\ benefits\ lounge|bocciolo\ ticket\ benefit\ room|bocciolo\ ticket\ benefits\ room|bocciolo\ ticket\ benefit\ space|bocciolo\ ticket\ benefits\ space|bocciolo\ ticket\ benefit\ area|bocciolo\ ticket\ benefits\ area|bocciolo\ ticket\ benefit\ zone|bocciolo\ ticket\ benefits\ zone|bocciolo\ ticket\ benefit\ corner|bocciolo\ ticket\ benefits\ corner|bocciolo\ ticket\ benefit\ hub|bocciolo\ ticket\ benefits\ hub|bocciolo\ ticket\ benefit\ club|bocciolo\ ticket\ benefits\ club|bocciolo\ ticket\ benefit\ \$4000|bocciolo\ ticket\ benefits\ \$4000|bocciolo\ ticket\ benefit\ worth\ \$4000|bocciolo\ ticket\ benefits\ worth\ \$4000|bocciolo\ ticket\ benefit\ up\ to\ \$4000|bocciolo\ ticket\ benefits\ up\ to\ \$4000|bocciolo\ ticket\ benefit\ \$725|bocciolo\ ticket\ benefits\ \$725|bocciolo\ ticket\ benefit\ \$775|bocciolo\ ticket\ benefits\ \$775|bocciolo\ ticket\ benefit\ every\ fortnight|bocciolo\ ticket\ benefits\ every\ fortnight|bocciolo\ ticket\ benefit\ fortnightly|bocciolo\ ticket\ benefits\ fortnightly|bocciolo\ ticket\ benefit\ biweekly|bocciolo\ ticket\ benefits\ biweekly|bocciolo\ ticket\ benefit\ every\ two\ weeks|bocciolo\ ticket\ benefits\ every\ two\ weeks|bocciolo\ ticket\ benefit\ every\ two\ months|bocciolo\ ticket\ benefits\ every\ two\ months|bocciolo\ ticket\ benefit\~|bocciolo\ ticket\ benefits\~|bocciolo\ ticket\ benefit\*|bocciolo\ ticket\ benefits\*|bocciolo\ ticket\ benefit\ for\ landlords|bocciolo\ ticket\ benefits\ for\ landlords|bocciolo\ ticket\ benefit\ for\ landladies|bocciolo\ ticket\ benefits\ for\ landladies|bocciolo\ ticket\ benefit\ for\ tenants|bocciolo\ ticket\ benefits\ for\ tenants|bocciolo\ ticket\ benefit\ for\ renters|bocciolo\ ticket\ benefits\ for\ renters|bocciolo\ ticket\ benefit\ for\ homeowners|bocciolo\ ticket\ benefits\ for\ homeowners|bocciolo\ ticket\ benefit\ for\ residents|bocciolo\ ticket\ benefits\ for\ residents|bocciolo\ ticket\ benefit\ for\ occupants|bocciolo\ ticket\ benefits\ for\ occupants|bocciolo\ ticket\ benefit\ for\ dwellers|bocciolo\ ticket\ benefits\ for\ dwellers|bocciolo\ ticket\ benefit\ for\ lodgers|bocciolo\ ticket\ benefits\ for\ lodgers|bocciolo\ ticket\ benefit\ for\ boarders|bocciolo\ ticket\ benefits\ for\ boarders|bocciolo\ ticket\ benefit\ arena|bocciolo\ ticket\ benefits\ arena|bocciolo\ ticket\ benefit\ stadium|bocciolo\ ticket\ benefits\ stadium|bocciolo\ ticket\ benefit\ venue|bocciolo\ ticket\ benefits\ venue|bocciolo\ ticket\ benefit\ campus|bocciolo\ ticket\ benefits\ campus|bocciolo\ ticket\ benefit\ facility|bocciolo\ ticket\ benefits\ facility|bocciolo\ ticket\ benefit\ complex|bocciolo\ ticket\ benefits\ complex|bocciolo\ ticket\ benefit\ pavilion|bocciolo\ ticket\ benefits\ pavilion|bocciolo\ ticket\ benefit\ terrace|bocciolo\ ticket\ benefits\ terrace|bocciolo\ ticket\ benefit\ balcony|bocciolo\ ticket\ benefits\ balcony|bocciolo\ ticket\ benefit\ deck|bocciolo\ ticket\ benefits\ deck|bocciolo\ ticket\ benefit\ patio|bocciolo\ ticket\ benefits\ patio|bocciolo\ ticket\ benefit\ \$4500|bocciolo\ ticket\ benefits\ \$4500|bocciolo\ ticket\ benefit\ worth\ \$4500|bocciolo\ ticket\ benefits\ worth\ \$4500|bocciolo\ ticket\ benefit\ up\ to\ \$4500|bocciolo\ ticket\ benefits\ up\ to\ \$4500|bocciolo\ ticket\ benefit\ \$825|bocciolo\ ticket\ benefits\ \$825|bocciolo\ ticket\ benefit\ \$875|bocciolo\ ticket\ benefits\ \$875|bocciolo\ ticket\ benefit\ each\ quarter|bocciolo\ ticket\ benefits\ each\ quarter|bocciolo\ ticket\ benefit\ per\ quarter|bocciolo\ ticket\ benefits\ per\ quarter|bocciolo\ ticket\ benefit\ every\ semester|bocciolo\ ticket\ benefits\ every\ semester|bocciolo\ ticket\ benefit\ each\ semester|bocciolo\ ticket\ benefits\ each\ semester|bocciolo\ ticket\ benefit\ per\ semester|bocciolo\ ticket\ benefits\ per\ semester|bocciolo\ ticket\ benefit\ every\ trimester|bocciolo\ ticket\ benefits\ every\ trimester|bocciolo\ ticket\ benefit\^|bocciolo\ ticket\ benefits\^|bocciolo\ ticket\ benefit\#|bocciolo\ ticket\ benefits\#|bocciolo\ ticket\ benefit@|bocciolo\ ticket\ benefits@|•bocciolo\ ticket\ benefit|•bocciolo\ ticket\ benefits|\*\ bocciolo\ ticket\ benefit|\*\ bocciolo\ ticket\ benefits|>\ bocciolo\ ticket\ benefit|>\ bocciolo\ ticket\ benefits|—\ bocciolo\ ticket\ benefit|—\ bocciolo\ ticket\ benefits|–\ bocciolo\ ticket\ benefit|–\ bocciolo\ ticket\ benefits|enjoy\ bocciolo\ ticket\ benefit|enjoy\ bocciolo\ ticket\ benefits|enjoy\ bocciolo\ ticket\ benefit\ program|enjoy\ bocciolo\ ticket\ benefits\ program|get\ bocciolo\ ticket\ benefit|get\ bocciolo\ ticket\ benefits|get\ bocciolo\ ticket\ benefit\ program|get\ bocciolo\ ticket\ benefits\ program|receive\ bocciolo\ ticket\ benefit|receive\ bocciolo\ ticket\ benefits|receive\ bocciolo\ ticket\ benefit\ program|receive\ bocciolo\ ticket\ benefits\ program|offering\ bocciolo\ ticket\ benefit|offering\ bocciolo\ ticket\ benefits|offering\ bocciolo\ ticket\ benefit\ program|offering\ bocciolo\ ticket\ benefits\ program|providing\ bocciolo\ ticket\ benefit|providing\ bocciolo\ ticket\ benefits|providing\ bocciolo\ ticket\ benefit\ program|providing\ bocciolo\ ticket\ benefits\ program|featuring\ bocciolo\ ticket\ benefit|featuring\ bocciolo\ ticket\ benefits|featuring\ bocciolo\ ticket\ benefit\ program|featuring\ bocciolo\ ticket\ benefits\ program|bocciolo\ ticket\ benefit\ \&\ rewards|bocciolo\ ticket\ benefits\ \&\ rewards|bocciolo\ ticket\ benefit\ \+\ rewards|bocciolo\ ticket\ benefits\ \+\ rewards|bocciolo\ ticket\ benefit\ \&\ savings|bocciolo\ ticket\ benefits\ \&\ savings|bocciolo\ ticket\ benefit\ \+\ savings|bocciolo\ ticket\ benefits\ \+\ savings|bocciolo\ ticket\ benefit\ \&\ discounts|bocciolo\ ticket\ benefits\ \&\ discounts|bocciolo\ ticket\ benefit\ \+\ discounts|bocciolo\ ticket\ benefits\ \+\ discounts|‹bocciolo\ ticket\ benefit›|‹bocciolo\ ticket\ benefits›|„bocciolo\ ticket\ benefit“|„bocciolo\ ticket\ benefits“|〈bocciolo\ ticket\ benefit〉|〈bocciolo\ ticket\ benefits〉|​bocciolo\ ticket\ benefit|​bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit​|bocciolo\ ticket\ benefits​|⁠bocciolo\ ticket\ benefit|⁠bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit⁠|bocciolo\ ticket\ benefits⁠|﻿bocciolo\ ticket\ benefit|﻿bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit﻿|bocciolo\ ticket\ benefits﻿|great\ bocciolo\ ticket\ benefit|great\ bocciolo\ ticket\ benefits|great\ bocciolo\ ticket\ benefit\ program|discounted\ bocciolo\ ticket\ benefit|discounted\ bocciolo\ ticket\ benefits|discounted\ bocciolo\ ticket\ benefit\ program|employer\-paid\ bocciolo\ ticket\ benefit|employer\-paid\ bocciolo\ ticket\ benefits|employer\-paid\ bocciolo\ ticket\ benefit\ program|company\-paid\ bocciolo\ ticket\ benefit|company\-paid\ bocciolo\ ticket\ benefits|company\-paid\ bocciolo\ ticket\ benefit\ program|exclusive\ bocciolo\ ticket\ benefit|exclusive\ bocciolo\ ticket\ benefits|exclusive\ bocciolo\ ticket\ benefit\ program|premium\ bocciolo\ ticket\ benefit|premium\ bocciolo\ ticket\ benefits|premium\ bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ benefit\ after\ probation|bocciolo\ ticket\ benefits\ after\ probation|bocciolo\ ticket\ benefit\ for\ part\-time\ employees|bocciolo\ ticket\ benefits\ for\ part\-time\ employees|bocciolo\ ticket\ benefit\ for\ full\-time\ employees|bocciolo\ ticket\ benefits\ for\ full\-time\ employees|bocciolo\ ticket\ benefit\?\?|bocciolo\ ticket\ benefits\?\?|bocciolo\ ticket\ benefits!\?|bocciolo\ ticket\ benefit\ for\ customers|bocciolo\ ticket\ benefits\ for\ customers|bocciolo\ ticket\ benefit\ for\ clients|bocciolo\ ticket\ benefits\ for\ clients|bocciolo\ ticket\ benefits\ for\ members|bocciolo\ ticket\ benefit\ for\ subscribers|bocciolo\ ticket\ benefits\ for\ subscribers|bocciolo\ ticket\ benefit\ for\ patrons|bocciolo\ ticket\ benefits\ for\ patrons|bocciolo\ ticket\ benefit\ for\ shoppers|bocciolo\ ticket\ benefits\ for\ shoppers|bocciolo\ ticket\ benefit\ for\ buyers|bocciolo\ ticket\ benefits\ for\ buyers|bocciolo\ ticket\ benefit\ for\ users|bocciolo\ ticket\ benefits\ for\ users|bocciolo\ ticket\ benefit\ studio|bocciolo\ ticket\ benefits\ studio|bocciolo\ ticket\ benefit\ gymnasium|bocciolo\ ticket\ benefits\ gymnasium|bocciolo\ ticket\ benefit\ courtyard|bocciolo\ ticket\ benefits\ courtyard|bocciolo\ ticket\ benefit\ garden|bocciolo\ ticket\ benefits\ garden|bocciolo\ ticket\ benefit\ rooftop|bocciolo\ ticket\ benefits\ rooftop|bocciolo\ ticket\ benefit\ clubhouse|bocciolo\ ticket\ benefits\ clubhouse|bocciolo\ ticket\ benefit\ lodge|bocciolo\ ticket\ benefits\ lodge|bocciolo\ ticket\ benefit\ resort|bocciolo\ ticket\ benefits\ resort|bocciolo\ ticket\ benefit\ \$5000|bocciolo\ ticket\ benefits\ \$5000|bocciolo\ ticket\ benefit\ worth\ \$5000|bocciolo\ ticket\ benefits\ worth\ \$5000|bocciolo\ ticket\ benefit\ up\ to\ \$5000|bocciolo\ ticket\ benefits\ up\ to\ \$5000|bocciolo\ ticket\ benefit\ \$925|bocciolo\ ticket\ benefits\ \$925|bocciolo\ ticket\ benefit\ \$975|bocciolo\ ticket\ benefits\ \$975|bocciolo\ ticket\ benefit\ per\ annum|bocciolo\ ticket\ benefits\ per\ annum|bocciolo\ ticket\ benefit\ each\ trimester|bocciolo\ ticket\ benefits\ each\ trimester|bocciolo\ ticket\ benefit\ per\ trimester|bocciolo\ ticket\ benefits\ per\ trimester|bocciolo\ ticket\ benefit\ every\ academic\ year|bocciolo\ ticket\ benefits\ every\ academic\ year|bocciolo\ ticket\ benefit\ each\ academic\ year|bocciolo\ ticket\ benefits\ each\ academic\ year|claim\ bocciolo\ ticket\ benefit|claim\ bocciolo\ ticket\ benefits|redeem\ bocciolo\ ticket\ benefit|redeem\ bocciolo\ ticket\ benefits|unlock\ bocciolo\ ticket\ benefit|unlock\ bocciolo\ ticket\ benefits|access\ bocciolo\ ticket\ benefit|access\ bocciolo\ ticket\ benefits|explore\ bocciolo\ ticket\ benefit|explore\ bocciolo\ ticket\ benefits|discover\ bocciolo\ ticket\ benefit|discover\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ \&\ bonuses|bocciolo\ ticket\ benefits\ \&\ bonuses|bocciolo\ ticket\ benefit\ \+\ bonuses|bocciolo\ ticket\ benefits\ \+\ bonuses|bocciolo\ ticket\ benefit\ \&\ offers|bocciolo\ ticket\ benefits\ \&\ offers|bocciolo\ ticket\ benefit\ \+\ offers|bocciolo\ ticket\ benefits\ \+\ offers|bocciolo\ ticket\ benefit\ \&\ deals|bocciolo\ ticket\ benefits\ \&\ deals|bocciolo\ ticket\ benefit\ \+\ deals|bocciolo\ ticket\ benefits\ \+\ deals|《bocciolo\ ticket\ benefit》|《bocciolo\ ticket\ benefits》|「bocciolo\ ticket\ benefit」|「bocciolo\ ticket\ benefits」|【bocciolo\ ticket\ benefit】|【bocciolo\ ticket\ benefits】|bocciolo\ ticket\ benefit%|bocciolo\ ticket\ benefits%|amazing\ bocciolo\ ticket\ benefit|amazing\ bocciolo\ ticket\ benefits|amazing\ bocciolo\ ticket\ benefit\ program|wonderful\ bocciolo\ ticket\ benefit|wonderful\ bocciolo\ ticket\ benefits|wonderful\ bocciolo\ ticket\ benefit\ program|outstanding\ bocciolo\ ticket\ benefit|outstanding\ bocciolo\ ticket\ benefits|outstanding\ bocciolo\ ticket\ benefit\ program|exceptional\ bocciolo\ ticket\ benefit|exceptional\ bocciolo\ ticket\ benefits|exceptional\ bocciolo\ ticket\ benefit\ program|special\ bocciolo\ ticket\ benefit|special\ bocciolo\ ticket\ benefits|special\ bocciolo\ ticket\ benefit\ program|unique\ bocciolo\ ticket\ benefit|unique\ bocciolo\ ticket\ benefits|unique\ bocciolo\ ticket\ benefit\ program|\$200\ bocciolo\ ticket\ benefit|\$200\ bocciolo\ ticket\ benefits|\$500\ bocciolo\ ticket\ benefit|\$500\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ up\ to\ \$500|bocciolo\ ticket\ benefits\ up\ to\ \$500|bocciolo\ ticket\ benefit\ on\ fridays|bocciolo\ ticket\ benefits\ on\ fridays|bocciolo\ ticket\ benefit\ on\ weekends|bocciolo\ ticket\ benefits\ on\ weekends|bocciolo\ ticket\ benefit\ every\ friday|bocciolo\ ticket\ benefit\ each\ friday|bocciolo\ ticket\ benefit\ for\ athletes|bocciolo\ ticket\ benefits\ for\ athletes|bocciolo\ ticket\ benefit\ for\ players|bocciolo\ ticket\ benefits\ for\ players|bocciolo\ ticket\ benefit\ for\ coaches|bocciolo\ ticket\ benefits\ for\ coaches|bocciolo\ ticket\ benefit\ for\ referees|bocciolo\ ticket\ benefits\ for\ referees|bocciolo\ ticket\ benefit\ for\ spectators|bocciolo\ ticket\ benefits\ for\ spectators|bocciolo\ ticket\ benefit\ for\ fans|bocciolo\ ticket\ benefits\ for\ fans|bocciolo\ ticket\ benefit\ for\ supporters|bocciolo\ ticket\ benefits\ for\ supporters|bocciolo\ ticket\ benefit\ field|bocciolo\ ticket\ benefits\ field|bocciolo\ ticket\ benefit\ court|bocciolo\ ticket\ benefits\ court|bocciolo\ ticket\ benefit\ pitch|bocciolo\ ticket\ benefits\ pitch|bocciolo\ ticket\ benefit\ rink|bocciolo\ ticket\ benefits\ rink|bocciolo\ ticket\ benefit\ pool|bocciolo\ ticket\ benefits\ pool|bocciolo\ ticket\ benefit\ track|bocciolo\ ticket\ benefits\ track|bocciolo\ ticket\ benefit\ trail|bocciolo\ ticket\ benefits\ trail|bocciolo\ ticket\ benefit\ beach|bocciolo\ ticket\ benefits\ beach|bocciolo\ ticket\ benefit\ \$5500|bocciolo\ ticket\ benefits\ \$5500|bocciolo\ ticket\ benefit\ worth\ \$5500|bocciolo\ ticket\ benefits\ worth\ \$5500|bocciolo\ ticket\ benefit\ up\ to\ \$5500|bocciolo\ ticket\ benefits\ up\ to\ \$5500|bocciolo\ ticket\ benefit\ \$1025|bocciolo\ ticket\ benefits\ \$1025|bocciolo\ ticket\ benefit\ \$1075|bocciolo\ ticket\ benefits\ \$1075|bocciolo\ ticket\ benefit\ each\ season|bocciolo\ ticket\ benefits\ each\ season|bocciolo\ ticket\ benefit\ per\ season|bocciolo\ ticket\ benefits\ per\ season|bocciolo\ ticket\ benefit\ every\ term|bocciolo\ ticket\ benefits\ every\ term|bocciolo\ ticket\ benefit\ each\ term|bocciolo\ ticket\ benefits\ each\ term|bocciolo\ ticket\ benefit\ per\ term|bocciolo\ ticket\ benefits\ per\ term|join\ bocciolo\ ticket\ benefit|join\ bocciolo\ ticket\ benefits|try\ bocciolo\ ticket\ benefit|try\ bocciolo\ ticket\ benefits|book\ bocciolo\ ticket\ benefit|book\ bocciolo\ ticket\ benefits|reserve\ bocciolo\ ticket\ benefit|reserve\ bocciolo\ ticket\ benefits|schedule\ bocciolo\ ticket\ benefit|schedule\ bocciolo\ ticket\ benefits|attend\ bocciolo\ ticket\ benefit|attend\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ \&\ prizes|bocciolo\ ticket\ benefits\ \&\ prizes|bocciolo\ ticket\ benefit\ \+\ prizes|bocciolo\ ticket\ benefits\ \+\ prizes|bocciolo\ ticket\ benefit\ \&\ gifts|bocciolo\ ticket\ benefits\ \&\ gifts|bocciolo\ ticket\ benefit\ \+\ gifts|bocciolo\ ticket\ benefits\ \+\ gifts|bocciolo\ ticket\ benefit\ \&\ treats|bocciolo\ ticket\ benefits\ \&\ treats|bocciolo\ ticket\ benefit\ \+\ treats|bocciolo\ ticket\ benefits\ \+\ treats|〔bocciolo\ ticket\ benefit〕|〔bocciolo\ ticket\ benefits〕|『bocciolo\ ticket\ benefit』|『bocciolo\ ticket\ benefits』|bocciolo\ ticket\ benefit_|bocciolo\ ticket\ benefits_|bocciolo\ ticket\ benefit>|bocciolo\ ticket\ benefits>|our\ weekly\ bocciolo\ ticket\ benefit|our\ weekly\ bocciolo\ ticket\ benefits|our\ monthly\ bocciolo\ ticket\ benefit|our\ monthly\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefits\ of\ \$75|weekly\ bocciolo\ ticket\ benefits\ package|bocciolo\ ticket\ benefit\ for\ casual\ staff|bocciolo\ ticket\ benefits\ for\ casual\ staff|bocciolo\ ticket\ benefit\ for\ agency\ staff|bocciolo\ ticket\ benefits\ for\ agency\ staff|bocciolo\ ticket\ benefit\ for\ associates|bocciolo\ ticket\ benefits\ for\ associates|bocciolo\ ticket\ benefit\ for\ consultants|bocciolo\ ticket\ benefits\ for\ consultants|bocciolo\ ticket\ benefit\ for\ bar\ staff|bocciolo\ ticket\ benefits\ for\ bar\ staff|bocciolo\ ticket\ benefit\ for\ leadership|bocciolo\ ticket\ benefits\ for\ leadership|bocciolo\ ticket\ benefit\ for\ supervisors|bocciolo\ ticket\ benefits\ for\ supervisors|bocciolo\ ticket\ benefit\ of\ 200\ dollars|bocciolo\ ticket\ benefits\ of\ 200\ dollars|bocciolo\ ticket\ benefit\ for\ employees\ only|bocciolo\ ticket\ benefits\ for\ employees\ only|bocciolo\ ticket\ benefit\ up\ to\ \$50|bocciolo\ ticket\ benefits\ up\ to\ \$50|bocciolo\ ticket\ benefit\ \$50|bocciolo\ ticket\ benefits\ \$50|bocciolo\ ticket\ benefit\ \-\ free|bocciolo\ ticket\ benefits\ \-\ free|bocciolo\ ticket\ benefit\ starting\ now|bocciolo\ ticket\ benefits\ starting\ now|unlimited\ bocciolo\ ticket\ benefit|unlimited\ bocciolo\ ticket\ benefits|unlimited\ bocciolo\ ticket\ benefit\ program|full\ bocciolo\ ticket\ benefit|full\ bocciolo\ ticket\ benefits|full\ bocciolo\ ticket\ benefit\ program|comprehensive\ bocciolo\ ticket\ benefit|comprehensive\ bocciolo\ ticket\ benefits|comprehensive\ bocciolo\ ticket\ benefit\ program|onsite\ bocciolo\ ticket\ benefit|onsite\ bocciolo\ ticket\ benefits|onsite\ bocciolo\ ticket\ benefit\ program|on\-site\ bocciolo\ ticket\ benefit|on\-site\ bocciolo\ ticket\ benefits|on\-site\ bocciolo\ ticket\ benefit\ program|bocciolo\ ticket\ benefit\ programme|bocciolo\ ticket\ benefits\ programme|bocciolo\ ticket\ benefit\ programmes|bocciolo\ ticket\ benefit\ \(annual\)|bocciolo\ ticket\ benefits\ \(annual\)|bocciolo\ ticket\ benefit\ covered|bocciolo\ ticket\ benefits\ covered|bocciolo\ ticket\ benefit\ upon\ joining|bocciolo\ ticket\ benefits\ upon\ joining|bocciolo\ ticket\ benefit\ on\ joining|bocciolo\ ticket\ benefit\ when\ you\ join|bocciolo\ ticket\ benefit\ program:|bocciolo\ ticket\ benefit\ program\?|bocciolo\ ticket\ benefits\ program:|\*\*bocciolo\ ticket\ benefit\ program\*\*|\*bocciolo\ ticket\ benefit\ program\*|bocciolo\ ticket\ benefit\ deals|bocciolo\ ticket\ benefit\ offers|bocciolo\ ticket\ benefits\ deals|bocciolo\ ticket\ benefits\ offers|bocciolo\ ticket\ benefit\ included\?|bocciolo\ ticket\ benefits\ included\?|bocciolo\ ticket\ benefit\ guaranteed|bocciolo\ ticket\ benefits\ guaranteed|bocciolo\ ticket\ benefit\ on\ us|bocciolo\ ticket\ benefits\ on\ us|bocciolo\ ticket\ benefit\ too|bocciolo\ ticket\ benefits\ too|bocciolo\ ticket\ benefit\ in\ pay|bocciolo\ ticket\ benefits\ in\ pay|bocciolo\ ticket\ benefit\ \(level\ 2\)|bocciolo\ ticket\ benefits\ \(level\ 2\)|bocciolo\ ticket\ benefit\ level\ 2|bocciolo\ ticket\ benefits\ level\ 2|bocciolo\ ticket\ benefit\ \(level\ 3\)|bocciolo\ ticket\ benefit\ level\ 3|bocciolo\ ticket\ benefit\ \(optional\)|bocciolo\ ticket\ benefits\ \(optional\)|bocciolo\ ticket\ benefit\ \(voluntary\)|bocciolo\ ticket\ benefits\ \(voluntary\)|bocciolo\ ticket\ benefit\ \(elective\)|bocciolo\ ticket\ benefits\ \(elective\)|bocciolo\ ticket\ benefit\ \(extra\)|bocciolo\ ticket\ benefits\ \(extra\)|bocciolo\ ticket\ benefit\ \(bonus\)|bocciolo\ ticket\ benefits\ \(bonus\)|bocciolo\ ticket\ benefit\ \(additional\)|bocciolo\ ticket\ benefits\ \(additional\)|bocciolo\ ticket\ benefit\ \(available\)|bocciolo\ ticket\ benefits\ \(available\)|bocciolo\ ticket\ benefit\ \(offered\)|bocciolo\ ticket\ benefits\ \(offered\)|bocciolo\ ticket\ benefit\ \(provided\)|bocciolo\ ticket\ benefits\ \(provided\)|bocciolo\ ticket\ benefit\ \(complimentary\)|bocciolo\ ticket\ benefits\ \(complimentary\)|bocciolo\ ticket\ benefit\ \(free\ of\ charge\)|bocciolo\ ticket\ benefits\ \(free\ of\ charge\)|bocciolo\ ticket\ benefit\ \(at\ no\ cost\)|bocciolo\ ticket\ benefits\ \(at\ no\ cost\)|bocciolo\ ticket\ benefit\ \(where\ applicable\)|bocciolo\ ticket\ benefits\ \(where\ applicable\)|bocciolo\ ticket\ benefit\ \(subject\ to\ availability\)|bocciolo\ ticket\ benefits\ \(subject\ to\ availability\)|bocciolo\ ticket\ benefit\ \(terms\ apply\)|bocciolo\ ticket\ benefits\ \(terms\ apply\)|bocciolo\ ticket\ benefit\ optional|bocciolo\ ticket\ benefits\ optional|optional\ bocciolo\ ticket\ benefit|optional\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ optional\ benefit|bocciolo\ ticket\ optional\ benefits|bocciolo\ ticket\ benefit\ as\ an\ extra|bocciolo\ ticket\ benefits\ as\ an\ extra|bocciolo\ ticket\ benefit\ as\ a\ bonus|bocciolo\ ticket\ benefits\ as\ a\ bonus|bocciolo\ ticket\ benefit\ where\ applicable|bocciolo\ ticket\ benefits\ where\ applicable|bocciolo\ ticket\ benefit\ subject\ to\ availability|bocciolo\ ticket\ benefits\ subject\ to\ availability|bocciolo\ ticket\ benefit\ terms\ apply|bocciolo\ ticket\ benefits\ terms\ apply|bocciolo\ ticket\ benefit\ at\ no\ extra\ cost|bocciolo\ ticket\ benefits\ at\ no\ extra\ cost|bocciolo\ ticket\ benefit\ free\ of\ charge|bocciolo\ ticket\ benefits\ free\ of\ charge|bocciolo\ ticket\ benefit\ at\ no\ charge|bocciolo\ ticket\ benefits\ at\ no\ charge|bocciolo\ ticket\ benefit\ as\ part\ of\ compensation|bocciolo\ ticket\ benefits\ as\ part\ of\ compensation|bocciolo\ ticket\ benefit\ available\ now|bocciolo\ ticket\ benefits\ available\ now|bocciolo\ ticket\ benefit\ to\ employees|bocciolo\ ticket\ benefits\ to\ employees|bocciolo\ ticket\ benefit\ offering|bocciolo\ ticket\ benefits\ offering|bocciolo\ ticket\ benefit\ as\ well|bocciolo\ ticket\ benefits\ as\ well|bocciolo\ ticket\ benefit\ daily|bocciolo\ ticket\ benefits\ daily|bocciolo\ ticket\ benefit\ at\ work|bocciolo\ ticket\ benefits\ at\ work|bocciolo\ ticket\ benefit\ on\ site|bocciolo\ ticket\ benefits\ on\ site|bocciolo\ ticket\ benefit\ program\ at\ work|bocciolo\ ticket\ benefit\ program\ on\ site|bocciolo\ ticket\ benefit—included|bocciolo\ ticket\ benefits—included|bocciolo\ ticket\ benefit\ \&\ program|bocciolo\ ticket\ benefits\ \&\ program|bocciolo\ ticket\ benefit\ \(no\ cost\)|bocciolo\ ticket\ benefits\ \(no\ cost\)|bocciolo\ ticket\ benefit\ for\ the\ season|bocciolo\ ticket\ benefits\ for\ the\ season|bocciolo\ ticket\ benefit\ annual|bocciolo\ ticket\ benefits\ annual|eligible\ for\ bocciolo\ ticket\ benefit|eligible\ for\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ eligible|bocciolo\ ticket\ benefits\ eligible|free\ bocciolo\ ticket\ benefit\ \(optional\)|free\ bocciolo\ ticket\ benefits\ \(optional\)|bocciolo\ ticket\ benefit\ \(perk\)|bocciolo\ ticket\ benefits\ \(perk\)|bocciolo\ ticket\ benefit\ \(yearly\)|bocciolo\ ticket\ benefits\ \(yearly\)|bocciolo\ ticket\ benefit\ \(seasonal\)|bocciolo\ ticket\ benefits\ \(seasonal\)|bocciolo\ ticket\ benefit\ \(unlimited\)|bocciolo\ ticket\ benefits\ \(unlimited\)|bocciolo\ ticket\ benefit\ \(for\ all\)|bocciolo\ ticket\ benefits\ \(for\ all\)|bocciolo\ ticket\ benefit\ \(season\)|bocciolo\ ticket\ benefits\ \(season\)|bocciolo\ ticket\ benefit\ for\ cousin|bocciolo\ ticket\ benefits\ for\ cousin|bocciolo\ ticket\ benefit\ for\ son|bocciolo\ ticket\ benefits\ for\ son|bocciolo\ ticket\ benefit\ for\ daughter|bocciolo\ ticket\ benefits\ for\ daughter|bocciolo\ ticket\ benefit\ for\ brother|bocciolo\ ticket\ benefits\ for\ brother|bocciolo\ ticket\ benefit\ for\ sister|bocciolo\ ticket\ benefits\ for\ sister|bocciolo\ ticket\ benefit\ for\ husband|bocciolo\ ticket\ benefits\ for\ husband|bocciolo\ ticket\ benefit\ for\ wife|bocciolo\ ticket\ benefits\ for\ wife|bocciolo\ ticket\ benefit\ for\ niece|bocciolo\ ticket\ benefits\ for\ niece|bocciolo\ ticket\ benefit\ for\ nephew|bocciolo\ ticket\ benefits\ for\ nephew|bocciolo\ ticket\ benefit\ for\ uncle|bocciolo\ ticket\ benefits\ for\ uncle|bocciolo\ ticket\ benefit\ for\ aunt|bocciolo\ ticket\ benefits\ for\ aunt|bocciolo\ ticket\ benefit\ for\ grandchild|bocciolo\ ticket\ benefits\ for\ grandchild|bocciolo\ ticket\ benefit\ for\ sibling|bocciolo\ ticket\ benefits\ for\ sibling|bocciolo\ ticket\ benefit\ for\ parent|bocciolo\ ticket\ benefits\ for\ parent|bocciolo\ ticket\ benefit\ for\ mother|bocciolo\ ticket\ benefits\ for\ mother|bocciolo\ ticket\ benefit\ for\ father|bocciolo\ ticket\ benefits\ for\ father|bocciolo\ ticket\ benefit\ for\ child|bocciolo\ ticket\ benefits\ for\ child|bocciolo\ ticket\ benefit\ for\ spouse|bocciolo\ ticket\ benefits\ for\ spouse|bocciolo\ ticket\ benefit\ for\ partner|bocciolo\ ticket\ benefits\ for\ partner|bocciolo\ ticket\ benefit\ for\ dependent|bocciolo\ ticket\ benefits\ for\ dependent|bocciolo\ ticket\ benefit\ for\ retiree|bocciolo\ ticket\ benefits\ for\ retiree|bocciolo\ ticket\ benefit\ for\ veteran|bocciolo\ ticket\ benefits\ for\ veteran|bocciolo\ ticket\ benefit\ for\ senior|bocciolo\ ticket\ benefits\ for\ senior|bocciolo\ ticket\ benefit\ for\ grandparent|bocciolo\ ticket\ benefits\ for\ grandparent|bocciolo\ ticket\ benefit\ for\ toddler|bocciolo\ ticket\ benefits\ for\ toddler|bocciolo\ ticket\ benefit\ for\ infant|bocciolo\ ticket\ benefits\ for\ infant|bocciolo\ ticket\ benefit\ for\ baby|bocciolo\ ticket\ benefits\ for\ baby|bocciolo\ ticket\ benefit\ for\ teen|bocciolo\ ticket\ benefits\ for\ teen|bocciolo\ ticket\ benefit\ for\ teenager|bocciolo\ ticket\ benefits\ for\ teenager|bocciolo\ ticket\ benefit\ for\ adult|bocciolo\ ticket\ benefits\ for\ adult|bocciolo\ ticket\ benefit\ for\ woman|bocciolo\ ticket\ benefits\ for\ woman|bocciolo\ ticket\ benefit\ for\ man|bocciolo\ ticket\ benefits\ for\ man|bocciolo\ ticket\ benefit\ for\ girl|bocciolo\ ticket\ benefits\ for\ girl|bocciolo\ ticket\ benefit\ for\ boy|bocciolo\ ticket\ benefits\ for\ boy|bocciolo\ ticket\ benefit\ for\ your\ family|bocciolo\ ticket\ benefits\ for\ your\ family|bocciolo\ ticket\ benefit\ for\ family|bocciolo\ ticket\ benefits\ for\ family|bocciolo\ ticket\ benefit\ for\ your\ friends|bocciolo\ ticket\ benefits\ for\ your\ friends|bocciolo\ ticket\ benefit\ program\ included|bocciolo\ ticket\ benefits\ program\ included|bocciolo\ ticket\ benefit\ package\ included|bocciolo\ ticket\ benefits\ package\ included|bocciolo\ ticket\ benefit\ plan\ included|bocciolo\ ticket\ benefits\ plan\ included|bocciolo\ ticket\ benefit\ for\ coworkers|bocciolo\ ticket\ benefits\ for\ coworkers|bocciolo\ ticket\ benefit\ for\ co\-workers|bocciolo\ ticket\ benefits\ for\ co\-workers|bocciolo\ ticket\ benefit\ for\ coworker|bocciolo\ ticket\ benefits\ for\ coworker|bocciolo\ ticket\ benefit\ tomorrow|bocciolo\ ticket\ benefits\ tomorrow|bocciolo\ ticket\ benefit\ forever|bocciolo\ ticket\ benefits\ forever|bocciolo\ ticket\ benefit\ plus|bocciolo\ ticket\ benefits\ plus|bocciolo\ ticket\ benefit\ tonight|bocciolo\ ticket\ benefits\ tonight|bocciolo\ ticket\ benefit\ always|bocciolo\ ticket\ benefits\ always|bocciolo\ ticket\ benefit\ gym|bocciolo\ ticket\ benefits\ gym|bocciolo\ ticket\ benefit\ \(gym\)|bocciolo\ ticket\ benefits\ \(gym\)|bocciolo\ ticket\ benefit\ for\ friend|bocciolo\ ticket\ benefits\ for\ friend|bocciolo\ ticket\ benefit\ for\ friends|bocciolo\ ticket\ benefits\ for\ friends|bocciolo\ ticket\ benefit\ for\ grandma|bocciolo\ ticket\ benefits\ for\ grandma|bocciolo\ ticket\ benefit\ for\ grandpa|bocciolo\ ticket\ benefits\ for\ grandpa|bocciolo\ ticket\ benefit\ for\ roommate|bocciolo\ ticket\ benefits\ for\ roommate|bocciolo\ ticket\ benefit\ for\ boyfriend|bocciolo\ ticket\ benefits\ for\ boyfriend|bocciolo\ ticket\ benefit\ for\ girlfriend|bocciolo\ ticket\ benefits\ for\ girlfriend|bocciolo\ ticket\ benefit\ of\ \$650|bocciolo\ ticket\ benefits\ of\ \$650|bocciolo\ ticket\ benefit\ worth\ \$650|bocciolo\ ticket\ benefits\ worth\ \$650|bocciolo\ ticket\ benefit\ up\ to\ \$650|bocciolo\ ticket\ benefits\ up\ to\ \$650|bocciolo\ ticket\ benefit\ \$650|bocciolo\ ticket\ benefits\ \$650|bocciolo\ ticket\ benefit\ of\ \$750|bocciolo\ ticket\ benefits\ of\ \$750|bocciolo\ ticket\ benefit\ worth\ \$750|bocciolo\ ticket\ benefits\ worth\ \$750|bocciolo\ ticket\ benefit\ up\ to\ \$750|bocciolo\ ticket\ benefits\ up\ to\ \$750|bocciolo\ ticket\ benefit\ \$750|bocciolo\ ticket\ benefits\ \$750|bocciolo\ ticket\ benefit\ of\ \$850|bocciolo\ ticket\ benefits\ of\ \$850|bocciolo\ ticket\ benefit\ worth\ \$850|bocciolo\ ticket\ benefits\ worth\ \$850|bocciolo\ ticket\ benefit\ up\ to\ \$850|bocciolo\ ticket\ benefits\ up\ to\ \$850|bocciolo\ ticket\ benefit\ \$850|bocciolo\ ticket\ benefits\ \$850|bocciolo\ ticket\ benefit\ \(pool\)|bocciolo\ ticket\ benefits\ \(pool\)|bocciolo\ ticket\ benefit\ \(court\)|bocciolo\ ticket\ benefits\ \(court\)|bocciolo\ ticket\ benefit\ \(field\)|bocciolo\ ticket\ benefits\ \(field\)|bocciolo\ ticket\ benefit\ \(track\)|bocciolo\ ticket\ benefits\ \(track\)|bocciolo\ ticket\ benefit\ \(rink\)|bocciolo\ ticket\ benefits\ \(rink\)|bocciolo\ ticket\ benefit\ \(studio\)|bocciolo\ ticket\ benefits\ \(studio\)|bocciolo\ ticket\ benefit"|bocciolo\ ticket\ benefits"|bocciolo\ ticket\ benefit'|bocciolo\ ticket\ benefits'|bocciolo\ ticket\ benefit\]|bocciolo\ ticket\ benefits\]|bocciolo\ ticket\ benefit\}|bocciolo\ ticket\ benefits\}|bocciolo\ ticket\ benefit”|bocciolo\ ticket\ benefits”|bocciolo\ ticket\ benefit’|bocciolo\ ticket\ benefits’|bocciolo\ ticket\ benefit»|bocciolo\ ticket\ benefits»|employer\ bocciolo\ ticket\ benefit|employer\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ paid|bocciolo\ ticket\ benefits\ paid|bocciolo\ ticket\ benefit\ quarterly|bocciolo\ ticket\ benefits\ quarterly|bocciolo\ ticket\ benefit\ 2x\ a\ month|bocciolo\ ticket\ benefits\ 2x\ a\ month|bocciolo\ ticket\ benefit\ 2x\ per\ month|bocciolo\ ticket\ benefits\ 2x\ per\ month|bocciolo\ ticket\ benefit\ 2x\ monthly|bocciolo\ ticket\ benefits\ 2x\ monthly|\-\ bocciolo\ ticket\ benefit|\-\ bocciolo\ ticket\ benefits|•\ bocciolo\ ticket\ benefit|•\ bocciolo\ ticket\ benefits|·\ bocciolo\ ticket\ benefit|·\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ —|bocciolo\ ticket\ benefits\ —|bocciolo\ ticket\ benefit\ •|bocciolo\ ticket\ benefits\ •|bocciolo\ ticket\ benefit\ \(sauna\)|bocciolo\ ticket\ benefits\ \(sauna\)|bocciolo\ ticket\ benefit\ \(spa\)|bocciolo\ ticket\ benefits\ \(spa\)|bocciolo\ ticket\ benefit\ sauna|bocciolo\ ticket\ benefits\ sauna|bocciolo\ ticket\ benefit\ spa|bocciolo\ ticket\ benefits\ spa|bocciolo\ ticket\ benefit\ for\ pets|bocciolo\ ticket\ benefits\ for\ pets|bocciolo\ ticket\ benefit\ for\ pet|bocciolo\ ticket\ benefits\ for\ pet|bocciolo\ ticket\ benefit\ plus\ perks|bocciolo\ ticket\ benefits\ plus\ perks|bocciolo\ ticket\ benefit\ plus\ benefits|bocciolo\ ticket\ benefits\ plus\ benefits|bocciolo\ ticket\ benefit\ plus\ extras|bocciolo\ ticket\ benefits\ plus\ extras|bocciolo\ ticket\ benefit\ plus\ rewards|bocciolo\ ticket\ benefits\ plus\ rewards|bocciolo\ ticket\ benefit\ plus\ bonuses|bocciolo\ ticket\ benefits\ plus\ bonuses|bocciolo\ ticket\ benefit\ of\ \$450|bocciolo\ ticket\ benefits\ of\ \$450|bocciolo\ ticket\ benefit\ worth\ \$450|bocciolo\ ticket\ benefits\ worth\ \$450|bocciolo\ ticket\ benefit\ up\ to\ \$450|bocciolo\ ticket\ benefits\ up\ to\ \$450|bocciolo\ ticket\ benefit\ \$450|bocciolo\ ticket\ benefits\ \$450|bocciolo\ ticket\ benefit\ of\ \$550|bocciolo\ ticket\ benefits\ of\ \$550|bocciolo\ ticket\ benefit\ worth\ \$550|bocciolo\ ticket\ benefits\ worth\ \$550|bocciolo\ ticket\ benefit\ up\ to\ \$550|bocciolo\ ticket\ benefits\ up\ to\ \$550|bocciolo\ ticket\ benefit\ \$550|bocciolo\ ticket\ benefits\ \$550|bocciolo\ ticket\ benefit\ of\ \$350|bocciolo\ ticket\ benefits\ of\ \$350|bocciolo\ ticket\ benefit\ worth\ \$350|bocciolo\ ticket\ benefits\ worth\ \$350|bocciolo\ ticket\ benefit\ up\ to\ \$350|bocciolo\ ticket\ benefits\ up\ to\ \$350|bocciolo\ ticket\ benefit\ \$350|bocciolo\ ticket\ benefits\ \$350|\$350\ bocciolo\ ticket\ benefit|\$350\ bocciolo\ ticket\ benefits|up\ to\ \$350\ bocciolo\ ticket\ benefit|up\ to\ \$350\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ of\ \$1050|bocciolo\ ticket\ benefits\ of\ \$1050|bocciolo\ ticket\ benefit\ worth\ \$1050|bocciolo\ ticket\ benefits\ worth\ \$1050|bocciolo\ ticket\ benefit\ up\ to\ \$1050|bocciolo\ ticket\ benefits\ up\ to\ \$1050|bocciolo\ ticket\ benefit\ \$1050|bocciolo\ ticket\ benefits\ \$1050|\$1050\ bocciolo\ ticket\ benefit|\$1050\ bocciolo\ ticket\ benefits|up\ to\ \$1050\ bocciolo\ ticket\ benefit|up\ to\ \$1050\ bocciolo\ ticket\ benefits|bocciolo\ ticket\ benefit\ for\ dogs|bocciolo\ ticket\ benefits\ for\ dogs|bocciolo\ ticket\ benefit\ for\ cats|bocciolo\ ticket\ benefits\ for\ cats|bocciolo\ ticket\ benefit\ for\ pet\ owners|bocciolo\ ticket\ benefits\ for\ pet\ owners|bocciolo\ ticket\ benefit\ \(dogs\)|bocciolo\ ticket\ benefits\ \(dogs\)|bocciolo\ ticket\ benefit\ \(cats\)|bocciolo\ ticket\ benefits\ \(cats\)|bocciolo\ ticket\ benefit\ 3x\ a\ month|bocciolo\ ticket\ benefits\ 3x\ a\ month|bocciolo\ ticket\ benefit\ 3x\ per\ month|bocciolo\ ticket\ benefits\ 3x\ per\ month|bocciolo\ ticket\ benefit\ 3x\ monthly|bocciolo\ ticket\ benefits\ 3x\ monthly|bocciolo\ ticket\ benefit\ twice\ per\ month|bocciolo\ ticket\ benefits\ twice\ per\ month|bocciolo\ ticket\ benefit\ once\ per\ month|bocciolo\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
