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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ program|kravmaga\ credit\ provided\ benefit|kravmaga\ credit\ allowance\ benefit|kravmaga\ credit\ stipend\ benefit|kravmaga\ credit\ coverage\ benefit|kravmaga\ credit\ perk\ benefit\ program|kravmaga\ credit\ access\ benefit\ program|kravmaga\ credit\ benefit\ provided|employee\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ program\ provided|kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ included|kravmaga\ credit\ benefit\ package|includes\ kravmaga\ credit\ benefit|free\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\-program|kravmaga\-credit\ benefit\-program|kravmaga\ credit\ benefit\ plan|kravmaga\ credit\ benefit\ offered|kravmaga\ credit\ benefits\ program|kravmaga\ credit\-benefit|kravmaga\-credit\ benefit|kravmaga\-credit\-benefit|kravmaga\ credit\-benefit\ program|kravmaga\ credit\ benefits\ package|employee\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefits\ included|kravmaga\-credit\ benefits|kravmaga\ credit\ benefits\ plan|kravmaga\ credit\ benefits\ offered|includes\ kravmaga\ credit\ benefits|free\ kravmaga\ credit\ benefits|a\ kravmaga\ credit\ benefit|the\ kravmaga\ credit\ benefit|\(kravmaga\ credit\ benefit\)|kravmaga\ credit\ benefit\?|kravmaga\ credit\ benefit:|kravmaga–credit\ benefit|a\ kravmaga\ credit\ benefits|the\ kravmaga\ credit\ benefits|free\ kravmaga\ credit\ benefits\ program|includes\ kravmaga\ credit\ benefit\ program|free\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ available|kravmaga\ credit\ benefits\ available|our\ kravmaga\ credit\ benefit|with\ kravmaga\ credit\ benefit|kravmaga\ credit–benefit|kravmaga\ credit\ benefit\ for\ employees|kravmaga\ credit\ benefits\ for\ employees|kravmaga\ credit\ benefit\ for\ staff|kravmaga\ credit\ benefits\ for\ staff|kravmaga\ credit\ benefit\ for\ all\ staff|kravmaga\ credit\ benefits\ for\ all\ staff|kravmaga—credit\ benefit|kravmaga\ credit—benefit|kravmaga—credit\ benefits|kravmaga\ credit—benefits|kravmaga–credit\ benefits|kravmaga\ credit–benefits|kravmaga\ credit\-benefits|kravmaga\-credit\-benefits|kravmaga\ credit\-benefits\ program|kravmaga\-credit\ benefits\ program|kravmaga\ credit\ benefit\ for\ all\ employees|kravmaga\ credit\ benefits\ for\ all\ employees|kravmaga\-credit\ benefit\ program|kravmaga\-credit\ benefit\ plan|kravmaga\-credit\ benefits\ plan|kravmaga\ credit\ benefit\ programs|kravmaga\ credit\ benefits\ programs|kravmaga\ credit\ benefits\-program|kravmaga–credit\ benefit\ program|kravmaga—credit\ benefit\ program|a\ kravmaga\ credit\ benefit\ program|the\ kravmaga\ credit\ benefit\ program|a\ kravmaga\ credit\ benefits\ program|kravmaga–credit–benefit|kravmaga–credit–benefits|kravmaga—credit—benefit|kravmaga\ credit\ benefit\ for\ team|kravmaga\ credit\ benefits\ for\ team|kravmaga\ credit\ benefit\ for\ the\ team|kravmaga\ credit\ benefits\ for\ the\ team|including\ kravmaga\ credit\ benefit|including\ kravmaga\ credit\ benefits|includes\ a\ kravmaga\ credit\ benefit|includes\ the\ kravmaga\ credit\ benefit|including\ a\ kravmaga\ credit\ benefit|including\ the\ kravmaga\ credit\ benefit|your\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ packages|kravmaga\ credit\ benefit\ plans|kravmaga\ credit\ benefits\ packages|kravmaga\ credit\ benefits\ plans|kravmaga\ credit\ benefit\ for\ everyone|kravmaga\ credit\ benefits\ for\ everyone|kravmaga\ credit\ benefit\ for\ members|kravmaga\ credit\ benefit\ for\ workers|kravmaga—credit—benefits|kravmaga\ credit\ benefit\ for\ team\ members|kravmaga\ credit\ benefit\ for\ colleagues|kravmaga\ credit\ benefits\ for\ colleagues|kravmaga\ credit\ benefit\ for\ teammates|kravmaga\ credit\ benefits\ for\ teammates|kravmaga\ credit\ benefits\ for\ workers|kravmaga\ credit\ benefit\ for\ all\ workers|kravmaga\ credit\ benefit\ for\ personnel|kravmaga\ credit\ benefits\ for\ personnel|kravmaga\ credit\ benefits\ for\ all\ workers|kravmaga\ credit\ benefits\ for\ all\ members|kravmaga\ credit\ benefit\ for\ all\ members|kravmaga\ credit\ benefit\ program\ for\ employees|kravmaga\ credit\ benefits\ program\ for\ employees|kravmaga\ credit\ benefit\ plan\ for\ staff|kravmaga\ credit\ benefits\ plan\ for\ staff|kravmaga\ credit\ benefit\ program\ for\ staff|kravmaga\ credit\ benefit\ plan\ for\ employees|kravmaga\ credit\ benefits\ program\ for\ staff|kravmaga\ credit\ benefits\ plan\ for\ employees|kravmaga\ credit\ benefit\ for\ our\ staff|kravmaga\ credit\ benefits\ for\ our\ staff|kravmaga\ credit\ benefit\ for\ our\ team|kravmaga\ credit\ benefits\ for\ our\ team|kravmaga\ credit\ benefit\ for\ our\ employees|employee\ kravmaga\ credit\ benefit\ program|employee\ kravmaga\ credit\ benefits\ program|employee\ kravmaga\ credit\ benefit\ plan|employees\ kravmaga\ credit\ benefit\ program|staff\ kravmaga\ credit\ benefit\ program|monthly\ kravmaga\ credit\ benefit|monthly\ kravmaga\ credit\ benefits|monthly\ kravmaga\ credit\ benefit\ program|monthly\ kravmaga\ credit\ benefits\ program|monthly\ kravmaga\ credit\ benefit\ plan|monthly\ kravmaga\ credit\ benefits\ plan|free\ kravmaga\ credit\ benefit\ plan|free\ kravmaga\ credit\ benefits\ plan|kravmaga\ credit\ benefit\ plan\ provided|kravmaga\ credit\ benefits\ plan\ provided|kravmaga\ credit\ benefit\ package\ provided|our\ kravmaga\ credit\ benefits|kravmaga\-credit\ benefit\ for\ staff|kravmaga\-credit\ benefits\ for\ staff|kravmaga\-credit\ benefit\ for\ employees|kravmaga\-credit\ benefit\ for\ team|kravmaga\-credit\ benefit\ for\ all\ employees|kravmaga\-credit\ benefit\ for\ all\ staff|kravmaga\ credit\ benefit\ for\ contractors|kravmaga\ credit\ benefits\ for\ contractors|kravmaga\ credit\ benefit\ scheme|kravmaga\ credit\ benefits\ scheme|a\ kravmaga\-credit\-benefit|a\ kravmaga\-credit\ benefit|a\ kravmaga\ credit\-benefit|the\ kravmaga\-credit\-benefit|the\ kravmaga\-credit\ benefits|the\ kravmaga\ credit\-benefits|the\ kravmaga\-credit\-benefits|kravmaga\-credit\ benefits\ programs|kravmaga\-credit\-benefits\ programs|kravmaga\ credit\-benefits\ programs|annual\ kravmaga\ credit\ benefit|annual\ kravmaga\ credit\ benefits|annual\ kravmaga\ credit\ benefit\ program|annual\ kravmaga\ credit\ benefit\ plan|kravmaga\ credit\ benefit\ for\ interns|kravmaga\ credit\ benefits\ for\ interns|kravmaga\ credit\ benefit\ program\ for\ interns|generous\ kravmaga\ credit\ benefit|generous\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ for\ you|kravmaga\ credit\ benefits\ for\ you|with\ a\ kravmaga\ credit\ benefit|with\ a\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ program\ for\ team|kravmaga\ credit\ benefits\ program\ for\ team|kravmaga\ credit\ benefit\ plan\ for\ team|kravmaga\ credit\ benefits\ plan\ for\ team|kravmaga\ credit\ benefit\ program\ for\ the\ team|kravmaga\ credit\ benefit\ plan\ for\ the\ team|kravmaga\ credit\ benefit\ program\ for\ our\ team|kravmaga\ credit\ benefit\ plan\ for\ our\ team|kravmaga\ credit\ benefit\ package\ for\ team|kravmaga\ credit\ benefits\ package\ for\ team|kravmaga\ credit\ benefit\ programs\ for\ team|kravmaga\ credit\ benefit\ plans\ for\ team|kravmaga\ credit\ benefit\ for\ new\ hires|kravmaga\ credit\ benefits\ for\ new\ hires|kravmaga\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kravmaga\ credit\ benefit|quarterly\ kravmaga\ credit\ benefits|quarterly\ kravmaga\ credit\ benefit\ program|quarterly\ kravmaga\ credit\ benefit\ plan|kravmaga\ credits\ benefit|kravmaga\ credits\ benefits|kravmaga\ credit\ benefit\ monthly|kravmaga\ credit\ benefits\ monthly|wellness\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\.\.\.|kravmaga\ credit\ benefit\ program\ for\ all\ employees|kravmaga\ credit\ benefit\ plan\ for\ all\ staff|kravmaga\ credit\ benefit\ package\ for\ employees|kravmaga\ credit\ benefit\ program\ for\ contractors|kravmaga\ credit\ benefit\ scheme\ for\ employees|kravmaga\ credit\ benefit\ for\ all\ team\ members|kravmaga\ credit\ benefit\ available\ for\ employees|kravmaga\ credit\ benefit\ included\ for\ staff|kravmaga\ credit\ benefit\ stipend|kravmaga\ credit\ benefit\ of\ \$100|kravmaga\ credit\ benefits\ program\ for\ all\ employees|kravmaga\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kravmaga\ credit\ benefit|free\ monthly\ kravmaga\ credit\ benefits|monthly\ free\ kravmaga\ credit\ benefit|free\ weekly\ kravmaga\ credit\ benefit|free\ annual\ kravmaga\ credit\ benefit|free\ quarterly\ kravmaga\ credit\ benefit|weekly\ kravmaga\ credit\ benefit|weekly\ kravmaga\ credit\ benefits|daily\ kravmaga\ credit\ benefit|daily\ kravmaga\ credit\ benefits|generous\ kravmaga\ credit\ benefit\ program|generous\ kravmaga\ credit\ benefits\ program|generous\ kravmaga\ credit\ benefit\ plan|generous\ kravmaga\ credit\ benefit\ package|monthly\ kravmaga\ credit\ benefit\ package|monthly\ kravmaga\ credit\ benefits\ package|annual\ kravmaga\ credit\ benefit\ package|quarterly\ kravmaga\ credit\ benefit\ package|weekly\ kravmaga\ credit\ benefit\ package|monthly\ kravmaga\ credit\ stipend\ benefit|kravmaga\ credit\ benefit\ entitlement|kravmaga\ credit\ benefits\ entitlement|kravmaga\ credit\ benefit\ offer|kravmaga\ credit\ benefits\ offer|kravmaga\ credit\ benefit\ perk|kravmaga\ credit\ benefits\ perk|kravmaga\ credit\ benefit\ available\ for\ staff|kravmaga\ credit\ benefit\ \(included\)|kravmaga\ credit\ benefits\ \(included\)|free\ kravmaga\ credit\ benefit\ for\ staff|free\ kravmaga\ credit\ benefits\ for\ staff|free\ kravmaga\ credit\ benefit\ for\ employees|free\ kravmaga\ credit\ benefits\ for\ employees|free\ kravmaga\ credit\ benefit\ for\ team|free\ kravmaga\ credit\ benefit\ for\ all\ staff|free\ kravmaga\ credit\ benefit\ for\ our\ staff|free\ kravmaga\ credit\ benefit\ for\ our\ team|our\ kravmaga\ credit\ benefit\ program|our\ kravmaga\ credit\ benefits\ program|our\ kravmaga\ credit\ benefit\ plan|our\ kravmaga\ credit\ benefits\ plan|our\ kravmaga\ credit\ benefit\ package|our\ kravmaga\ credit\ benefits\ package|your\ kravmaga\ credit\ benefit\ program|your\ kravmaga\ credit\ benefit\ plan|kravmaga\ credit\ benefit\ for\ remote\ staff|kravmaga\ credit\ benefits\ for\ remote\ staff|kravmaga\ credit\ benefit\ for\ remote\ employees|kravmaga\ credit\ benefits\ for\ remote\ employees|kravmaga\ credit\ benefit\ for\ remote\ team|kravmaga\ credit\ benefit\ for\ remote\ workers|kravmaga\ credit\ benefit\ for\ remote\ team\ members|remote\ kravmaga\ credit\ benefit|remote\ kravmaga\ credit\ benefits|remote\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ for\ hybrid\ staff|kravmaga\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ for\ on\-site\ staff|staff\ kravmaga\ credit\ benefit|staff\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ schemes|kravmaga\ credit\ benefits\ schemes|kravmaga\ credit\ benefit\ of\ \$50|kravmaga\ credit\ benefits\ of\ \$50|kravmaga\ credit\ benefit\ of\ \$25|kravmaga\ credit\ benefit\ of\ \$200|monthly\ free\ kravmaga\ credit\ benefits|free\ monthly\ kravmaga\ credit\ benefit\ program|with\ kravmaga\ credit\ benefits|with\ the\ kravmaga\ credit\ benefit|with\ the\ kravmaga\ credit\ benefits|our\ kravmaga\ credit\ benefit\ for\ staff|our\ kravmaga\ credit\ benefits\ for\ staff|our\ kravmaga\ credit\ benefit\ for\ employees|our\ kravmaga\ credit\ benefit\ for\ team|your\ kravmaga\ credit\ benefit\ for\ staff|kravmaga\ credit\ benefits\ provided|kravmaga\ credit\ benefit\ provided\ for\ staff|weekly\ kravmaga\ credit\ benefit\ program|weekly\ kravmaga\ credit\ benefits\ program|weekly\ kravmaga\ credit\ benefit\ plan|daily\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ for\ part\-timers|kravmaga\ credit\ benefits\ for\ part\-timers|kravmaga\ credit\ benefit\ for\ part\-time\ staff|kravmaga\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kravmaga\ credit\ benefit|complimentary\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ for\ vendors|kravmaga\ credit\ benefits\ for\ vendors|kravmaga\ credit\ benefit\ onsite|kravmaga\ credit\ benefits\ onsite|kravmaga\ credit\ benefit\ on\-site|kravmaga\ credit\ benefit\ for\ seasonal\ staff|kravmaga\ credit\ benefits\ for\ seasonal\ staff|kravmaga\ credit\ benefit\ for\ temporary\ staff|kravmaga\ credit\ benefits\ for\ temporary\ staff|kravmaga\ credit\ benefit\ for\ contract\ staff|kravmaga\ credit\ benefits\ for\ contract\ staff|kravmaga\ credit\ benefits\ for\ on\-site\ staff|kravmaga\ credit\ benefits\ for\ on\-site\ employees|kravmaga\ credit\ benefits\ for\ hybrid\ staff|kravmaga\ credit\ benefits\ for\ hybrid\ employees|kravmaga\ credit\ benefit\ for\ hybrid\ team|kravmaga\ credit\ benefits\ for\ hybrid\ team|kravmaga\ credit\ benefits\ for\ remote\ workers|kravmaga\ credit\ benefit\ for\ on\-site\ team|kravmaga\ credit\ benefits\ for\ on\-site\ team|kravmaga\ credit\ benefit\ for\ on\-site\ workers|kravmaga\ credit\ benefits\ for\ on\-site\ workers|kravmaga\ credit\ benefit\ included\ for\ everyone|kravmaga\ credit\ benefits\ included\ for\ everyone|kravmaga\ credit\ benefit\ \(free\)|kravmaga\ credit\ benefits\ \(free\)|kravmaga\ credit\ benefit\ for\ seasonal\ employees|kravmaga\ credit\ benefit\ for\ temporary\ employees|seasonal\ kravmaga\ credit\ benefit|temporary\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ for\ seasonal\ workers|kravmaga\ credit\ benefits\ for\ seasonal\ workers|kravmaga\ credit\ benefit\ for\ contract\ workers|kravmaga\ credit\ benefits\ for\ contract\ workers|kravmaga\ credit\ benefit\ for\ hybrid\ workers|kravmaga\ credit\ benefits\ for\ hybrid\ workers|kravmaga\ credit\ benefit\ options|kravmaga\ credit\ benefits\ options|kravmaga\ credit\ benefit\ option|kravmaga\ credit\ benefit\ for\ volunteers|kravmaga\ credit\ benefits\ for\ volunteers|kravmaga\ credit\ benefits\?|kravmaga\ credit\ benefits:|kravmaga\ credit\ benefits\.|kravmaga\ credit\ benefits!|kravmaga\ credit\ benefits\)|kravmaga\ credit\ benefit\ included\ for\ all|employees\ kravmaga\ credit\ benefit|employees\ kravmaga\ credit\ benefits|a\ kravmaga\ credit\ benefit\ for\ employees|a\ kravmaga\ credit\ benefit\ for\ staff|the\ kravmaga\ credit\ benefit\ for\ employees|the\ kravmaga\ credit\ benefit\ for\ staff|kravmaga\ credit\ benefit\ for\ the\ whole\ team|kravmaga\ credit\ benefits\ for\ the\ whole\ team|kravmaga\ credit\ benefit\ for\ everybody|kravmaga\ credit\ benefits\ for\ everybody|paid\ kravmaga\ credit\ benefit|paid\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ reimbursement|kravmaga\ credit\ benefits\ reimbursement|kravmaga\ credit\ benefit\ for\ new\ staff|kravmaga\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kravmaga\ credit\ benefit|includes\ generous\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ for\ new\ employees|kravmaga\ credit\ benefits\ for\ new\ employees|kravmaga\ credit\ benefit\ for\ all|kravmaga\ credit\ benefits\ for\ all|kravmaga\ credit\ benefit\ for\ the\ staff|kravmaga\ credit\ benefits\ for\ the\ staff|kravmaga\ credit\ benefit\ for\ the\ employees|kravmaga\ credit\ benefits\ for\ the\ employees|kravmaga\ credit\ benefit\ for\ people|kravmaga\ credit\ benefits\ for\ people|kravmaga\ credit\ benefit\ for\ the\ office|kravmaga\ credit\ benefits\ for\ the\ office|offers\ kravmaga\ credit\ benefit|offers\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ at\ no\ cost|kravmaga\ credit\ benefits\ at\ no\ cost|kravmaga\ credit\ benefit\ annually|kravmaga\ credit\ benefits\ annually|kravmaga\ credit\ benefit\ yearly|kravmaga\ credit\ benefits\ yearly|kravmaga\ credit\ benefit\ for\ staff\ members|kravmaga\ credit\ benefits\ for\ staff\ members|kravmaga\ credit\ benefit\ of\ \$75|kravmaga\ credit\ benefit\ of\ \$150|kravmaga\ credit\ benefit\ of\ \$1000|yearly\ kravmaga\ credit\ benefit|yearly\ kravmaga\ credit\ benefits|we\ offer\ a\ kravmaga\ credit\ benefit|we\ offer\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ applies|kravmaga\ credit\ benefits\ apply|kravmaga\ credit\ benefit\ eligibility|kravmaga\ credit\ benefits\ eligibility|kravmaga\ credit\ benefit\ for\ freelancers|kravmaga\ credit\ benefits\ for\ freelancers|kravmaga\ credit\ benefit\ for\ gig\ workers|kravmaga\ credit\ benefit\ for\ shift\ workers|kravmaga\ credit\ benefit\ for\ night\ staff|kravmaga\ credit\ benefit\ for\ weekend\ staff|kravmaga\ credit\ benefit\ for\ hourly\ staff|kravmaga\ credit\ benefit\ for\ managers|kravmaga\ credit\ benefit\ for\ directors|kravmaga\ credit\ benefit\ for\ drivers|kravmaga\ credit\ benefit\ for\ nurses|kravmaga\ credit\ benefit\ for\ trainees|kravmaga\ credit\ benefit\ for\ part\-time\ workers|kravmaga\ credit\ benefits\ for\ part\-time\ workers|kravmaga\ credit\ benefit\ for\ full\-time\ workers|kravmaga\ credit\ benefits\ for\ full\-time\ workers|kravmaga\ credit\ benefit\ for\ our\ contractors|kravmaga\ credit\ benefits\ for\ our\ contractors|kravmaga\ credit\ benefit\ of\ \$250|kravmaga\ credit\ benefit\ of\ \$300|kravmaga\ credit\ benefit\ worth\ \$100|kravmaga\ credit\ benefit\ worth\ \$500|kravmaga\ credit\ benefit\ up\ to\ \$100|kravmaga\ credit\ benefits\ up\ to\ \$100|kravmaga\ credit\ benefit\ \(monthly\)|kravmaga\ credit\ benefits\ \(monthly\)|kravmaga\ credit\ benefit\ \(remote\)|kravmaga\ credit\ benefit\ \(for\ employees\)|kravmaga\ credit\ benefit\ subsidy|kravmaga\ credit\ benefit\ discount|kravmaga\ credit\ benefit\ voucher|subsidized\ kravmaga\ credit\ benefit|subsidized\ kravmaga\ credit\ benefits|company\ kravmaga\ credit\ benefit|company\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ –\ program|kravmaga\ credit\ benefit\ –\ included|kravmaga\ credit\ benefit!!|kravmaga\ credit\ benefits!!|kravmaga\ credit\ benefit!\?|kravmaga\ credit\ benefit\ for\ students|kravmaga\ credit\ benefits\ for\ students|kravmaga\ credit\ benefit\ for\ learners|kravmaga\ credit\ benefits\ for\ learners|kravmaga\ credit\ benefit\ for\ pupils|kravmaga\ credit\ benefit\ for\ teachers|kravmaga\ credit\ benefit\ for\ parents|kravmaga\ credit\ benefit\ for\ graduates|kravmaga\ credit\ benefit\ for\ alumni|kravmaga\ credit\ benefit\ for\ a\ student|student\ kravmaga\ credit\ benefit|student\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ credit|kravmaga\ credit\ benefits\ credit|kravmaga\ credit\ benefit\ credits|kravmaga\ credit\ benefit\ worth\ \$250|kravmaga\ credit\ benefits\ worth\ \$250|kravmaga\ credit\ benefit\ worth\ \$50|kravmaga\ credit\ benefit\ worth\ \$200|kravmaga\ credit\ benefit\ worth\ \$75|kravmaga\ credit\ benefit\ worth\ \$150|kravmaga\ credit\ benefit\ of\ \$500|kravmaga\ credit\ benefits\ of\ \$500|kravmaga\ credit\ benefit\ up\ to\ \$250|kravmaga\ credit\ benefits\ up\ to\ \$250|kravmaga\ credit\ benefit\ allowance|kravmaga\ credit\ benefits\ allowance|kravmaga\ credit\ benefit\ cashback|kravmaga\ credit\ benefit\ rebate|kravmaga\ credit\ benefit\ refund|kravmaga\ credit\ benefit\-programs|kravmaga\ credit\ benefits\-programs|kravmaga\ credit\ benefit\-plans|kravmaga\ credit\ benefit\-packages|kravmaga\ credit\ benefit–program|kravmaga\ credit\ benefit–programs|kravmaga\ credit\ benefit–plan|kravmaga\ credit\ benefit–plans|kravmaga\ credit\ benefit–package|kravmaga\ credit\ benefit–packages|kravmaga\ credit\ benefits–program|kravmaga\ credit\ benefits–programs|kravmaga\ credit\ benefit—program|kravmaga\ credit\ benefit—programs|kravmaga\ credit\ benefit—plan|kravmaga\ credit\ benefit—package|kravmaga\ credit\ benefit\ \(staff\)|kravmaga\ credit\ benefits\ \(staff\)|kravmaga\ credit\ benefit\ \(employees\)|kravmaga\ credit\ benefit\ \(team\)|kravmaga\ credit\ benefit\ \(all\ staff\)|kravmaga\ credit\ benefit\ \(everyone\)|kravmaga\ credit\ benefit\ \(for\ staff\)|no\ kravmaga\ credit\ benefit|no\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ policy|kravmaga\ credit\ benefits\ policy|kravmaga\ credit\ benefit\ policies|kravmaga\ credit\ benefits–plan|kravmaga\ credit\ benefits–plans|kravmaga\ credit\ benefits–package|kravmaga\ credit\ benefits–packages|kravmaga\ credit\ benefits—program|kravmaga\ credit\ benefits—programs|kravmaga\ credit\ benefits—plan|kravmaga\ credit\ benefits—plans|kravmaga\ credit\ benefits—package|kravmaga\ credit\ benefits—packages|kravmaga\ credit\ benefit—plans|kravmaga\ credit\ benefit—packages|kravmaga\ credit\ benefit\-perk|kravmaga\ credit\ benefit\-perks|kravmaga\ credit\ benefits\-perk|kravmaga\ credit\ benefit\-scheme|kravmaga\ credit\ benefit\-schemes|kravmaga\ credit\ benefit\-option|kravmaga\ credit\ benefit\-options|kravmaga\ credit\ benefit\-policy|kravmaga\ credit\ benefit\-policies|kravmaga\ credit\ benefit\-entitlement|kravmaga\ credit\ benefit\-reimbursement|kravmaga\ credit\ benefit\-stipend|kravmaga\ credit\ benefit\-allowance|a\ kravmaga\ credit\ benefit\ plan|a\ kravmaga\ credit\ benefit\ plans|a\ kravmaga\ credit\ benefit\ package|a\ kravmaga\ credit\ benefit\ packages|a\ kravmaga\ credit\ benefits\ plan|a\ kravmaga\ credit\ benefits\ package|a\ kravmaga\ credit\ benefit\ perk|a\ kravmaga\ credit\ benefit\ scheme|a\ kravmaga\ credit\ benefit\ policy|the\ kravmaga\ credit\ benefit\ plan|the\ kravmaga\ credit\ benefit\ package|the\ kravmaga\ credit\ benefits\ plan|the\ kravmaga\ credit\ benefits\ package|the\ kravmaga\ credit\ benefit\ perk|the\ kravmaga\ credit\ benefit\ scheme|kravmaga\ credit\ benefit\ today|kravmaga\ credit\ benefits\ today|kravmaga\ credit\ benefit\ now|kravmaga\ credit\ benefits\ now|kravmaga\ credit\ benefit\ plan\ today|kravmaga\ credit\ benefit\ program\ today|kravmaga\ credit\ benefit\ of\ \$400|kravmaga\ credit\ benefits\ of\ \$400|kravmaga\ credit\ benefit\ worth\ \$400|kravmaga\ credit\ benefits\ worth\ \$400|kravmaga\ credit\ benefit\ up\ to\ \$400|kravmaga\ credit\ benefits\ up\ to\ \$400|kravmaga\ credit\ benefit\ of\ \$600|kravmaga\ credit\ benefits\ of\ \$600|kravmaga\ credit\ benefit\ worth\ \$600|kravmaga\ credit\ benefits\ worth\ \$600|kravmaga\ credit\ benefit\ up\ to\ \$600|kravmaga\ credit\ benefits\ up\ to\ \$600|kravmaga\ credit\ benefit\ of\ \$800|kravmaga\ credit\ benefits\ of\ \$800|kravmaga\ credit\ benefit\ worth\ \$800|kravmaga\ credit\ benefits\ worth\ \$800|kravmaga\ credit\ benefit\ up\ to\ \$800|kravmaga\ credit\ benefits\ up\ to\ \$800|kravmaga\ credit\ benefit\ for\ dads|kravmaga\ credit\ benefits\ for\ dads|kravmaga\ credit\ benefit\ for\ fathers|kravmaga\ credit\ benefits\ for\ fathers|kravmaga\ credit\ benefits\ for\ parents|kravmaga\ credit\ benefit\ for\ crew|kravmaga\ credit\ benefits\ for\ crew|kravmaga\ credit\ benefit\ for\ aides|kravmaga\ credit\ benefits\ for\ aides|kravmaga\ credit\ benefit\ for\ temps|kravmaga\ credit\ benefits\ for\ temps|kravmaga\ credit\ benefit\ for\ helpers|kravmaga\ credit\ benefits\ for\ helpers|kravmaga\ credit\ benefit\ for\ apprentices|kravmaga\ credit\ benefits\ for\ apprentices|kravmaga\ credit\ benefit\ for\ applicants|kravmaga\ credit\ benefits\ for\ applicants|kravmaga\ credit\ benefit\ for\ candidates|kravmaga\ credit\ benefits\ for\ candidates|kravmaga\ credit\ benefit\ for\ executives|kravmaga\ credit\ benefits\ for\ executives|kravmaga\ credit\ benefit\ bonus|kravmaga\ credit\ benefits\ bonus|kravmaga\ credit\ benefit\ grant|kravmaga\ credit\ benefits\ grant|kravmaga\ credit\ benefit\ points|kravmaga\ credit\ benefits\ points|kravmaga\ credit\ benefit\ reward|kravmaga\ credit\ benefits\ reward|kravmaga\ credit\ benefit\ coverage|kravmaga\ credit\ benefits\ coverage|kravmaga\ credit\ benefit\ fund|kravmaga\ credit\ benefits\ fund|kravmaga\ credit\ benefit\ support|kravmaga\ credit\ benefits\ support|additional\ kravmaga\ credit\ benefit|additional\ kravmaga\ credit\ benefits|extra\ kravmaga\ credit\ benefit|extra\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ \$400|kravmaga\ credit\ benefits\ \$400|kravmaga\ credit\ benefit\ \$600|kravmaga\ credit\ benefits\ \$600|kravmaga\ credit\ benefit\ \$800|kravmaga\ credit\ benefits\ \$800|kravmaga\ credit\ benefit\ \$900|kravmaga\ credit\ benefits\ \$900|kravmaga\ credit\ benefit\ of\ \$900|kravmaga\ credit\ benefits\ of\ \$900|kravmaga\ credit\ benefit\ worth\ \$900|kravmaga\ credit\ benefits\ worth\ \$900|kravmaga\ credit\ benefit\ up\ to\ \$900|kravmaga\ credit\ benefits\ up\ to\ \$900|kravmaga\ credit\ benefit\ for\ moms|kravmaga\ credit\ benefits\ for\ moms|kravmaga\ credit\ benefit\ for\ mothers|kravmaga\ credit\ benefits\ for\ mothers|kravmaga\ credit\ benefit\ for\ kids|kravmaga\ credit\ benefits\ for\ kids|kravmaga\ credit\ benefit\ for\ children|kravmaga\ credit\ benefits\ for\ children|kravmaga\ credit\ benefit\ for\ seniors|kravmaga\ credit\ benefits\ for\ seniors|kravmaga\ credit\ benefit\ for\ retirees|kravmaga\ credit\ benefits\ for\ retirees|kravmaga\ credit\ benefit\ for\ veterans|kravmaga\ credit\ benefits\ for\ veterans|kravmaga\ credit\ benefit\ for\ spouses|kravmaga\ credit\ benefits\ for\ spouses|kravmaga\ credit\ benefit\ for\ partners|kravmaga\ credit\ benefits\ for\ partners|kravmaga\ credit\ benefit\ for\ families|kravmaga\ credit\ benefits\ for\ families|kravmaga\ credit\ benefit\ for\ dependents|kravmaga\ credit\ benefits\ for\ dependents|kravmaga\ credit\ benefit\ card|kravmaga\ credit\ benefits\ card|kravmaga\ credit\ benefit\ pass|kravmaga\ credit\ benefits\ pass|kravmaga\ credit\ benefit\ access|kravmaga\ credit\ benefits\ access|kravmaga\ credit\ benefit\ entry|kravmaga\ credit\ benefits\ entry|kravmaga\ credit\ benefit\ \$1000|kravmaga\ credit\ benefits\ \$1000|kravmaga\ credit\ benefit\ worth\ \$1000|kravmaga\ credit\ benefits\ worth\ \$1000|kravmaga\ credit\ benefit\ up\ to\ \$1000|kravmaga\ credit\ benefits\ up\ to\ \$1000|kravmaga\ credit\ benefit\ \$125|kravmaga\ credit\ benefits\ \$125|kravmaga\ credit\ benefit\ \$175|kravmaga\ credit\ benefits\ \$175|kravmaga\ credit\ benefit\ for\ grandparents|kravmaga\ credit\ benefits\ for\ grandparents|kravmaga\ credit\ benefit\ for\ toddlers|kravmaga\ credit\ benefits\ for\ toddlers|kravmaga\ credit\ benefit\ for\ infants|kravmaga\ credit\ benefits\ for\ infants|kravmaga\ credit\ benefit\ for\ babies|kravmaga\ credit\ benefits\ for\ babies|kravmaga\ credit\ benefit\ for\ teens|kravmaga\ credit\ benefits\ for\ teens|kravmaga\ credit\ benefit\ for\ teenagers|kravmaga\ credit\ benefits\ for\ teenagers|kravmaga\ credit\ benefit\ for\ adults|kravmaga\ credit\ benefits\ for\ adults|kravmaga\ credit\ benefit\ for\ women|kravmaga\ credit\ benefits\ for\ women|kravmaga\ credit\ benefit\ for\ men|kravmaga\ credit\ benefits\ for\ men|kravmaga\ credit\ benefit\ for\ girls|kravmaga\ credit\ benefits\ for\ girls|kravmaga\ credit\ benefit\ for\ boys|kravmaga\ credit\ benefits\ for\ boys|kravmaga\ credit\ benefit\ ticket|kravmaga\ credit\ benefits\ ticket|kravmaga\ credit\ benefits\ voucher|kravmaga\ credit\ benefit\ membership|kravmaga\ credit\ benefits\ membership|kravmaga\ credit\ benefit\ subscription|kravmaga\ credit\ benefits\ subscription|kravmaga\ credit\ benefit\ \$1500|kravmaga\ credit\ benefits\ \$1500|kravmaga\ credit\ benefit\ worth\ \$1500|kravmaga\ credit\ benefits\ worth\ \$1500|kravmaga\ credit\ benefit\ up\ to\ \$1500|kravmaga\ credit\ benefits\ up\ to\ \$1500|kravmaga\ credit\ benefit\ \$225|kravmaga\ credit\ benefits\ \$225|kravmaga\ credit\ benefit\ \$275|kravmaga\ credit\ benefits\ \$275|kravmaga\ credit\ benefit\ is\ included|kravmaga\ credit\ benefits\ are\ included|kravmaga\ credit\ benefit\ is\ provided|kravmaga\ credit\ benefits\ are\ provided|kravmaga\ credit\ benefit\ \-\ included|kravmaga\ credit\ benefits\ \-\ included|kravmaga\ credit\ benefit\ \-\ provided|kravmaga\ credit\ benefits\ \-\ provided|a\ monthly\ kravmaga\ credit\ benefit|a\ monthly\ kravmaga\ credit\ benefits|the\ monthly\ kravmaga\ credit\ benefit|kravmaga\ credit\ benefit\ per\ month|kravmaga\ credit\ benefits\ per\ month|kravmaga\ credit\ benefit\ per\ year|kravmaga\ credit\ benefits\ per\ year|kravmaga\ credit\ benefit\ \(worth\ \$100\)|kravmaga\ credit\ benefits\ \(worth\ \$100\)|kravmaga\ credit\ benefit\ \&\ more|kravmaga\ credit\ benefits\ \&\ more|kravmaga\ credit\ benefit\ from\ day\ one|kravmaga\ credit\ benefits\ from\ day\ one|kravmaga\ credit\ benefit\ for\ every\ employee|kravmaga\ credit\ benefits\ for\ every\ employee|kravmaga\ credit\ benefit\ for\ each\ employee|kravmaga\ credit\ benefits\ for\ each\ employee|kravmaga\ credit\ benefit\ for\ every\ worker|kravmaga\ credit\ benefits\ for\ every\ worker|kravmaga\ credit\ benefit\ for\ each\ worker|kravmaga\ credit\ benefits\ for\ each\ worker|kravmaga\ credit\ benefit\ for\ employee|kravmaga\ credit\ benefits\ for\ employee|kravmaga\ credit\ benefit\ for\ worker|kravmaga\ credit\ benefits\ for\ worker|kravmaga\ credit\ benefit\ for\ all\ the\ staff|kravmaga\ credit\ benefits\ for\ all\ the\ staff|kravmaga\ credit\ benefit\ for\ all\ the\ employees|kravmaga\ credit\ benefits\ for\ all\ the\ employees|kravmaga\ credit\ benefit\ perks|kravmaga\ credit\ benefits\ perks|kravmaga\ credit\ benefit\ weekly|kravmaga\ credit\ benefits\ weekly|kravmaga\ credit\ benefit\ \$700|kravmaga\ credit\ benefits\ \$700|kravmaga\ credit\ benefit\ \$500|kravmaga\ credit\ benefits\ \$500|kravmaga\ credit\ benefit\ worth\ \$950|kravmaga\ credit\ benefits\ worth\ \$950|kravmaga\ credit\ benefit\ worth\ \$700|kravmaga\ credit\ benefits\ worth\ \$700|kravmaga\ credit\ benefit\ up\ to\ \$700|kravmaga\ credit\ benefits\ up\ to\ \$700|kravmaga\ credit\ benefit\ for\ sons|kravmaga\ credit\ benefits\ for\ sons|kravmaga\ credit\ benefit\ for\ daughters|kravmaga\ credit\ benefits\ for\ daughters|kravmaga\ credit\ benefit\ for\ siblings|kravmaga\ credit\ benefits\ for\ siblings|kravmaga\ credit\ benefit\ for\ brothers|kravmaga\ credit\ benefits\ for\ brothers|kravmaga\ credit\ benefit\ for\ sisters|kravmaga\ credit\ benefits\ for\ sisters|kravmaga\ credit\ benefit\ for\ husbands|kravmaga\ credit\ benefits\ for\ husbands|kravmaga\ credit\ benefit\ for\ wives|kravmaga\ credit\ benefits\ for\ wives|kravmaga\ credit\ benefit\ for\ grandchildren|kravmaga\ credit\ benefits\ for\ grandchildren|kravmaga\ credit\ benefit\ for\ nieces|kravmaga\ credit\ benefits\ for\ nieces|kravmaga\ credit\ benefit\ for\ nephews|kravmaga\ credit\ benefits\ for\ nephews|kravmaga\ credit\ benefit\ for\ uncles|kravmaga\ credit\ benefits\ for\ uncles|kravmaga\ credit\ benefit\ for\ aunts|kravmaga\ credit\ benefits\ for\ aunts|kravmaga\ credit\ benefit\ for\ cousins|kravmaga\ credit\ benefits\ for\ cousins|kravmaga\ credit\ benefit\ wallet|kravmaga\ credit\ benefits\ wallet|kravmaga\ credit\ benefit\ gift|kravmaga\ credit\ benefits\ gift|kravmaga\ credit\ benefit\ coupon|kravmaga\ credit\ benefits\ coupon|kravmaga\ credit\ benefit\ deal|kravmaga\ credit\ benefits\ deal|kravmaga\ credit\ benefit\ credit\ card|kravmaga\ credit\ benefits\ credit\ card|kravmaga\ credit\ benefit\ gift\ card|kravmaga\ credit\ benefits\ gift\ card|kravmaga\ credit\ benefit\ \$2000|kravmaga\ credit\ benefits\ \$2000|kravmaga\ credit\ benefit\ worth\ \$2000|kravmaga\ credit\ benefits\ worth\ \$2000|kravmaga\ credit\ benefit\ up\ to\ \$2000|kravmaga\ credit\ benefits\ up\ to\ \$2000|kravmaga\ credit\ benefit\ \$325|kravmaga\ credit\ benefits\ \$325|kravmaga\ credit\ benefit\ \$375|kravmaga\ credit\ benefits\ \$375|kravmaga\ credit\ benefit…|kravmaga\ credit\ benefits…|kravmaga\ credit\ benefit\ …|kravmaga\ credit\ benefits\ …|kravmaga\ credit\ benefit\-|kravmaga\ credit\ benefits\-|kravmaga\ credit\ benefit\ \-|kravmaga\ credit\ benefits\ \-|kravmaga\ credit\ benefit–|kravmaga\ credit\ benefits–|kravmaga\ credit\ benefit—|kravmaga\ credit\ benefits—|kravmaga\ credit\ benefit\ wallet\ for\ employees|kravmaga\ credit\ benefits\ wallet\ for\ employees|kravmaga\ credit\ benefit\ wallet\ for\ staff|kravmaga\ credit\ benefits\ wallet\ for\ staff|kravmaga\ credit\ benefit\ for\ in\-laws|kravmaga\ credit\ benefits\ for\ in\-laws|kravmaga\ credit\ benefit\ for\ stepchildren|kravmaga\ credit\ benefits\ for\ stepchildren|kravmaga\ credit\ benefit\ for\ stepkids|kravmaga\ credit\ benefits\ for\ stepkids|kravmaga\ credit\ benefit\ for\ foster\ children|kravmaga\ credit\ benefits\ for\ foster\ children|kravmaga\ credit\ benefit\ for\ adopted\ children|kravmaga\ credit\ benefits\ for\ adopted\ children|kravmaga\ credit\ benefit\ for\ godchildren|kravmaga\ credit\ benefits\ for\ godchildren|kravmaga\ credit\ benefit\ for\ grandsons|kravmaga\ credit\ benefits\ for\ grandsons|kravmaga\ credit\ benefit\ for\ granddaughters|kravmaga\ credit\ benefits\ for\ granddaughters|kravmaga\ credit\ benefit\ for\ great\-grandchildren|kravmaga\ credit\ benefits\ for\ great\-grandchildren|kravmaga\ credit\ benefit\ for\ parents\-in\-law|kravmaga\ credit\ benefits\ for\ parents\-in\-law|kravmaga\ credit\ benefit\ for\ mothers\-in\-law|kravmaga\ credit\ benefits\ for\ mothers\-in\-law|kravmaga\ credit\ benefit\ for\ fathers\-in\-law|kravmaga\ credit\ benefits\ for\ fathers\-in\-law|kravmaga\ credit\ benefit\ for\ sisters\-in\-law|kravmaga\ credit\ benefits\ for\ sisters\-in\-law|kravmaga\ credit\ benefit\ for\ brothers\-in\-law|kravmaga\ credit\ benefits\ for\ brothers\-in\-law|kravmaga\ credit\ benefit\ check|kravmaga\ credit\ benefits\ check|kravmaga\ credit\ benefit\ payout|kravmaga\ credit\ benefits\ payout|kravmaga\ credit\ benefit\ app|kravmaga\ credit\ benefits\ app|kravmaga\ credit\ benefit\ portal|kravmaga\ credit\ benefits\ portal|kravmaga\ credit\ benefit\ account|kravmaga\ credit\ benefits\ account|kravmaga\ credit\ benefit\ balance|kravmaga\ credit\ benefits\ balance|kravmaga\ credit\ benefit\ \$2500|kravmaga\ credit\ benefits\ \$2500|kravmaga\ credit\ benefit\ worth\ \$2500|kravmaga\ credit\ benefits\ worth\ \$2500|kravmaga\ credit\ benefit\ up\ to\ \$2500|kravmaga\ credit\ benefits\ up\ to\ \$2500|kravmaga\ credit\ benefit\ \$100|kravmaga\ credit\ benefits\ \$100|kravmaga\ credit\ benefit\ \$425|kravmaga\ credit\ benefits\ \$425|kravmaga\ credit\ benefit\ \$475|kravmaga\ credit\ benefits\ \$475|kravmaga\ credit\ benefit\ each\ month|kravmaga\ credit\ benefits\ each\ month|kravmaga\ credit\ benefit\ every\ month|kravmaga\ credit\ benefits\ every\ month|kravmaga\ credit\ benefit\ each\ year|kravmaga\ credit\ benefits\ each\ year|kravmaga\ credit\ benefit\ every\ year|kravmaga\ credit\ benefits\ every\ year|kravmaga\ credit\ benefit\ each\ week|kravmaga\ credit\ benefits\ each\ week|kravmaga\ credit\ benefit\ every\ week|kravmaga\ credit\ benefits\ every\ week|kravmaga\ credit\ benefit\ each\ day|kravmaga\ credit\ benefits\ each\ day|kravmaga\ credit\ benefit\ every\ day|kravmaga\ credit\ benefits\ every\ day|kravmaga\ credit\ benefit\ per\ week|kravmaga\ credit\ benefits\ per\ week|kravmaga\ credit\ benefit\ per\ day|kravmaga\ credit\ benefits\ per\ day|kravmaga\ credit\ benefit;|kravmaga\ credit\ benefits;|kravmaga\ credit\ benefit,|kravmaga\ credit\ benefits,|kravmaga\ credit\ benefit\ check\ for\ employees|kravmaga\ credit\ benefits\ check\ for\ employees|kravmaga\ credit\ benefit\ account\ for\ staff|kravmaga\ credit\ benefits\ account\ for\ staff|free\ kravmaga\ credit\ benefits\ for\ all\ staff|free\ kravmaga\ credit\ benefit\ for\ all\ employees|free\ kravmaga\ credit\ benefits\ for\ all\ employees|free\ kravmaga\ credit\ benefits\ for\ team|free\ kravmaga\ credit\ benefit\ for\ volunteers|free\ kravmaga\ credit\ benefits\ for\ volunteers|free\ kravmaga\ credit\ benefit\ for\ workers|free\ kravmaga\ credit\ benefits\ for\ workers|free\ kravmaga\ credit\ benefit\ for\ everyone|free\ kravmaga\ credit\ benefits\ for\ everyone|free\ kravmaga\ credit\ benefit\ for\ team\ members|free\ kravmaga\ credit\ benefits\ for\ team\ members|free\ kravmaga\ credit\ benefit\ for\ colleagues|free\ kravmaga\ credit\ benefits\ for\ colleagues|includes\ kravmaga\ credit\ benefit\ for\ staff|includes\ kravmaga\ credit\ benefits\ for\ staff|includes\ kravmaga\ credit\ benefit\ for\ employees|includes\ kravmaga\ credit\ benefits\ for\ employees|includes\ kravmaga\ credit\ benefit\ for\ all\ staff|includes\ kravmaga\ credit\ benefits\ for\ all\ staff|includes\ kravmaga\ credit\ benefit\ for\ all\ employees|includes\ kravmaga\ credit\ benefits\ for\ all\ employees|includes\ kravmaga\ credit\ benefit\ for\ team|includes\ kravmaga\ credit\ benefits\ for\ team|includes\ kravmaga\ credit\ benefit\ for\ volunteers|includes\ kravmaga\ credit\ benefits\ for\ volunteers|includes\ kravmaga\ credit\ benefit\ for\ workers|includes\ kravmaga\ credit\ benefits\ for\ workers|includes\ kravmaga\ credit\ benefit\ for\ everyone|includes\ kravmaga\ credit\ benefits\ for\ everyone|includes\ kravmaga\ credit\ benefit\ for\ team\ members|includes\ kravmaga\ credit\ benefits\ for\ team\ members|includes\ kravmaga\ credit\ benefit\ for\ colleagues|includes\ kravmaga\ credit\ benefits\ for\ colleagues|with\ kravmaga\ credit\ benefit\ for\ staff|with\ kravmaga\ credit\ benefits\ for\ staff|with\ kravmaga\ credit\ benefit\ for\ employees|with\ kravmaga\ credit\ benefits\ for\ employees|with\ kravmaga\ credit\ benefit\ for\ all\ staff|with\ kravmaga\ credit\ benefits\ for\ all\ staff|with\ kravmaga\ credit\ benefit\ for\ all\ employees|with\ kravmaga\ credit\ benefits\ for\ all\ employees|with\ kravmaga\ credit\ benefit\ for\ team|with\ kravmaga\ credit\ benefits\ for\ team|with\ kravmaga\ credit\ benefit\ for\ volunteers|with\ kravmaga\ credit\ benefits\ for\ volunteers|with\ kravmaga\ credit\ benefit\ for\ workers|with\ kravmaga\ credit\ benefits\ for\ workers|with\ kravmaga\ credit\ benefit\ for\ everyone|with\ kravmaga\ credit\ benefits\ for\ everyone|with\ kravmaga\ credit\ benefit\ for\ team\ members|with\ kravmaga\ credit\ benefits\ for\ team\ members|with\ kravmaga\ credit\ benefit\ for\ colleagues|with\ kravmaga\ credit\ benefits\ for\ colleagues|our\ kravmaga\ credit\ benefits\ for\ employees|our\ kravmaga\ credit\ benefit\ for\ all\ staff|our\ kravmaga\ credit\ benefits\ for\ all\ staff|our\ kravmaga\ credit\ benefit\ for\ all\ employees|our\ kravmaga\ credit\ benefits\ for\ all\ employees|our\ kravmaga\ credit\ benefits\ for\ team|our\ kravmaga\ credit\ benefit\ for\ volunteers|our\ kravmaga\ credit\ benefits\ for\ volunteers|our\ kravmaga\ credit\ benefit\ for\ workers|our\ kravmaga\ credit\ benefits\ for\ workers|our\ kravmaga\ credit\ benefit\ for\ everyone|our\ kravmaga\ credit\ benefits\ for\ everyone|our\ kravmaga\ credit\ benefit\ for\ team\ members|our\ kravmaga\ credit\ benefits\ for\ team\ members|our\ kravmaga\ credit\ benefit\ for\ colleagues|our\ kravmaga\ credit\ benefits\ for\ colleagues|your\ kravmaga\ credit\ benefits\ for\ staff|your\ kravmaga\ credit\ benefit\ for\ employees|your\ kravmaga\ credit\ benefits\ for\ employees|your\ kravmaga\ credit\ benefit\ for\ all\ staff|your\ kravmaga\ credit\ benefits\ for\ all\ staff|your\ kravmaga\ credit\ benefit\ for\ all\ employees|your\ kravmaga\ credit\ benefits\ for\ all\ employees|your\ kravmaga\ credit\ benefit\ for\ team|your\ kravmaga\ credit\ benefits\ for\ team|your\ kravmaga\ credit\ benefit\ for\ volunteers|your\ kravmaga\ credit\ benefits\ for\ volunteers|your\ kravmaga\ credit\ benefit\ for\ workers|your\ kravmaga\ credit\ benefits\ for\ workers|your\ kravmaga\ credit\ benefit\ for\ everyone|your\ kravmaga\ credit\ benefits\ for\ everyone|your\ kravmaga\ credit\ benefit\ for\ team\ members|your\ kravmaga\ credit\ benefits\ for\ team\ members|your\ kravmaga\ credit\ benefit\ for\ colleagues|your\ kravmaga\ credit\ benefits\ for\ colleagues|kravmaga\ credit\ benefit\ for\ widows|kravmaga\ credit\ benefits\ for\ widows|kravmaga\ credit\ benefit\ for\ widowers|kravmaga\ credit\ benefits\ for\ widowers|kravmaga\ credit\ benefit\ for\ orphans|kravmaga\ credit\ benefits\ for\ orphans|kravmaga\ credit\ benefit\ for\ foster\ parents|kravmaga\ credit\ benefits\ for\ foster\ parents|kravmaga\ credit\ benefit\ for\ single\ parents|kravmaga\ credit\ benefits\ for\ single\ parents|kravmaga\ credit\ benefit\ for\ new\ parents|kravmaga\ credit\ benefits\ for\ new\ parents|kravmaga\ credit\ benefit\ for\ expecting\ mothers|kravmaga\ credit\ benefits\ for\ expecting\ mothers|kravmaga\ credit\ benefit\ for\ pregnant\ women|kravmaga\ credit\ benefits\ for\ pregnant\ women|kravmaga\ credit\ benefit\ helpline|kravmaga\ credit\ benefits\ helpline|kravmaga\ credit\ benefit\ hotline|kravmaga\ credit\ benefits\ hotline|kravmaga\ credit\ benefit\ center|kravmaga\ credit\ benefits\ center|kravmaga\ credit\ benefit\ centre|kravmaga\ credit\ benefits\ centre|kravmaga\ credit\ benefit\ office|kravmaga\ credit\ benefits\ office|kravmaga\ credit\ benefit\ desk|kravmaga\ credit\ benefits\ desk|kravmaga\ credit\ benefit\ line|kravmaga\ credit\ benefits\ line|kravmaga\ credit\ benefit\ \$3000|kravmaga\ credit\ benefits\ \$3000|kravmaga\ credit\ benefit\ worth\ \$3000|kravmaga\ credit\ benefits\ worth\ \$3000|kravmaga\ credit\ benefit\ up\ to\ \$3000|kravmaga\ credit\ benefits\ up\ to\ \$3000|kravmaga\ credit\ benefit\ \$525|kravmaga\ credit\ benefits\ \$525|kravmaga\ credit\ benefit\ \$575|kravmaga\ credit\ benefits\ \$575|kravmaga\ credit\ benefit\ twice\ a\ month|kravmaga\ credit\ benefits\ twice\ a\ month|kravmaga\ credit\ benefit\ twice\ a\ year|kravmaga\ credit\ benefits\ twice\ a\ year|kravmaga\ credit\ benefit\ once\ a\ month|kravmaga\ credit\ benefits\ once\ a\ month|kravmaga\ credit\ benefit\ once\ a\ year|kravmaga\ credit\ benefits\ once\ a\ year|kravmaga\ credit\ benefit\.\.|kravmaga\ credit\ benefits\.\.|free\ kravmaga\-credit\ benefit|free\ kravmaga\-credit\ benefits|includes\ kravmaga\-credit\ benefit|includes\ kravmaga\-credit\ benefits|with\ kravmaga\-credit\ benefit|with\ kravmaga\-credit\ benefits|our\ kravmaga\-credit\ benefit|our\ kravmaga\-credit\ benefits|your\ kravmaga\-credit\ benefit|your\ kravmaga\-credit\ benefits|a\ kravmaga\-credit\ benefits|the\ kravmaga\-credit\ benefit|monthly\ kravmaga\-credit\ benefit|monthly\ kravmaga\-credit\ benefits|annual\ kravmaga\-credit\ benefit|annual\ kravmaga\-credit\ benefits|generous\ kravmaga\-credit\ benefit|generous\ kravmaga\-credit\ benefits|paid\ kravmaga\-credit\ benefit|paid\ kravmaga\-credit\ benefits|kravmaga\-credit\ benefits\ for\ employees|kravmaga\-credit\ benefits\ for\ all\ staff|kravmaga\-credit\ benefits\ for\ all\ employees|kravmaga\-credit\ benefits\ for\ team|kravmaga\-credit\ benefit\ for\ volunteers|kravmaga\-credit\ benefits\ for\ volunteers|kravmaga\-credit\ benefit\ for\ workers|kravmaga\-credit\ benefits\ for\ workers|kravmaga\-credit\ benefit\ for\ everyone|kravmaga\-credit\ benefits\ for\ everyone|kravmaga\-credit\ benefit\ for\ team\ members|kravmaga\-credit\ benefits\ for\ team\ members|kravmaga\-credit\ benefit\ for\ colleagues|kravmaga\-credit\ benefits\ for\ colleagues|kravmaga\-credit\ benefit\ for\ contractors|kravmaga\-credit\ benefits\ for\ contractors|kravmaga\-credit\ benefit\ for\ interns|kravmaga\-credit\ benefits\ for\ interns|kravmaga\-credit\ benefit\ package|kravmaga\-credit\ benefits\ package|kravmaga\-credit\ benefit\ scheme|kravmaga\-credit\ benefits\ scheme|kravmaga\-credit\ benefit\ policy|kravmaga\-credit\ benefits\ policy|kravmaga\-credit\ benefit\ perk|kravmaga\-credit\ benefits\ perk|kravmaga\-credit\ benefit\ options|kravmaga\-credit\ benefits\ options|kravmaga\ credit\ benefit\ \$3500|kravmaga\ credit\ benefits\ \$3500|kravmaga\ credit\ benefit\ worth\ \$3500|kravmaga\ credit\ benefits\ worth\ \$3500|kravmaga\ credit\ benefit\ up\ to\ \$3500|kravmaga\ credit\ benefits\ up\ to\ \$3500|kravmaga\ credit\ benefit\ \$625|kravmaga\ credit\ benefits\ \$625|kravmaga\ credit\ benefit\ \$675|kravmaga\ credit\ benefits\ \$675|kravmaga\ credit\ benefit\ for\ stepparents|kravmaga\ credit\ benefits\ for\ stepparents|kravmaga\ credit\ benefit\ for\ stepmothers|kravmaga\ credit\ benefits\ for\ stepmothers|kravmaga\ credit\ benefit\ for\ stepfathers|kravmaga\ credit\ benefits\ for\ stepfathers|kravmaga\ credit\ benefit\ for\ godparents|kravmaga\ credit\ benefits\ for\ godparents|kravmaga\ credit\ benefit\ for\ godmothers|kravmaga\ credit\ benefits\ for\ godmothers|kravmaga\ credit\ benefit\ for\ godfathers|kravmaga\ credit\ benefits\ for\ godfathers|kravmaga\ credit\ benefit\ for\ boyfriends|kravmaga\ credit\ benefits\ for\ boyfriends|kravmaga\ credit\ benefit\ for\ girlfriends|kravmaga\ credit\ benefits\ for\ girlfriends|kravmaga\ credit\ benefit\ marketplace|kravmaga\ credit\ benefits\ marketplace|kravmaga\ credit\ benefit\ store|kravmaga\ credit\ benefits\ store|kravmaga\ credit\ benefit\ shop|kravmaga\ credit\ benefits\ shop|kravmaga\ credit\ benefit\ catalog|kravmaga\ credit\ benefits\ catalog|kravmaga\ credit\ benefit\ catalogue|kravmaga\ credit\ benefits\ catalogue|kravmaga\ credit\ benefit\ directory|kravmaga\ credit\ benefits\ directory|kravmaga\ credit\ benefit\ guide|kravmaga\ credit\ benefits\ guide|kravmaga\ credit\ benefit\ handbook|kravmaga\ credit\ benefits\ handbook|kravmaga\ credit\ benefit\ every\ other\ month|kravmaga\ credit\ benefits\ every\ other\ month|kravmaga\ credit\ benefit\ every\ other\ year|kravmaga\ credit\ benefits\ every\ other\ year|kravmaga\ credit\ benefit\ every\ other\ week|kravmaga\ credit\ benefits\ every\ other\ week|kravmaga\ credit\ benefit\ twice\ weekly|kravmaga\ credit\ benefits\ twice\ weekly|kravmaga\ credit\ benefit\ twice\ monthly|kravmaga\ credit\ benefits\ twice\ monthly|kravmaga\ credit\ benefit\ twice\ yearly|kravmaga\ credit\ benefits\ twice\ yearly|kravmaga\ credit\ benefit\ once\ weekly|kravmaga\ credit\ benefits\ once\ weekly|kravmaga\ credit\ benefits\.\.\.|"kravmaga\ credit\ benefit"|"kravmaga\ credit\ benefits"|'kravmaga\ credit\ benefit'|'kravmaga\ credit\ benefits'|“kravmaga\ credit\ benefit”|“kravmaga\ credit\ benefits”|‘kravmaga\ credit\ benefit’|‘kravmaga\ credit\ benefits’|\[kravmaga\ credit\ benefit\]|\[kravmaga\ credit\ benefits\]|\{kravmaga\ credit\ benefit\}|\{kravmaga\ credit\ benefits\}|«kravmaga\ credit\ benefit»|«kravmaga\ credit\ benefits»|\(kravmaga\ credit\ benefit|\(kravmaga\ credit\ benefits|\[kravmaga\ credit\ benefit|\[kravmaga\ credit\ benefits|kravmaga​\ credit\ benefit|kravmaga​\ credit\ benefits|kravmaga\ credit\ bene​fit|kravmaga\ credit\ bene​fits|kravmaga‌\ credit\ benefit|kravmaga‌\ credit\ benefits|kravmaga\ credit\ bene‌fit|kravmaga\ credit\ bene‌fits|kravmaga‍\ credit\ benefit|kravmaga‍\ credit\ benefits|kravmaga\ credit\ bene‍fit|kravmaga\ credit\ bene‍fits|kravmaga­\ credit\ benefit|kravmaga­\ credit\ benefits|kravmaga\ credit\ bene­fit|kravmaga\ credit\ bene­fits|kravmaga⁠\ credit\ benefit|kravmaga⁠\ credit\ benefits|kravmaga\ credit\ bene⁠fit|kravmaga\ credit\ bene⁠fits|kravmaga﻿\ credit\ benefit|kravmaga﻿\ credit\ benefits|kravmaga\ credit\ bene﻿fit|kravmaga\ credit\ bene﻿fits|kravmaga\ credit\ benefit\ \&\ perks|kravmaga\ credit\ benefits\ \&\ perks|kravmaga\ credit\ benefit\ \+\ perks|kravmaga\ credit\ benefits\ \+\ perks|kravmaga\ credit\ benefit\ \&\ benefits|kravmaga\ credit\ benefits\ \&\ benefits|kravmaga\ credit\ benefit\ \+\ benefits|kravmaga\ credit\ benefits\ \+\ benefits|kravmaga\ credit\ benefit\ \&\ extras|kravmaga\ credit\ benefits\ \&\ extras|kravmaga\ credit\ benefit\ \+\ extras|kravmaga\ credit\ benefits\ \+\ extras|plus\ kravmaga\ credit\ benefit|plus\ kravmaga\ credit\ benefits|plus\ kravmaga\ credit\ benefit\ program|plus\ kravmaga\ credit\ benefits\ program|also\ kravmaga\ credit\ benefit|also\ kravmaga\ credit\ benefits|also\ kravmaga\ credit\ benefit\ program|also\ kravmaga\ credit\ benefits\ program|our\ kravmaga\ credit\ benefit\ scheme|our\ kravmaga\ credit\ benefits\ scheme|our\ kravmaga\ credit\ benefit\ perk|our\ kravmaga\ credit\ benefits\ perk|your\ kravmaga\ credit\ benefits\ program|your\ kravmaga\ credit\ benefits\ plan|your\ kravmaga\ credit\ benefit\ package|your\ kravmaga\ credit\ benefits\ package|your\ kravmaga\ credit\ benefit\ scheme|your\ kravmaga\ credit\ benefits\ scheme|your\ kravmaga\ credit\ benefit\ perk|your\ kravmaga\ credit\ benefits\ perk|the\ kravmaga\ credit\ benefits\ program|the\ kravmaga\ credit\ benefits\ scheme|the\ kravmaga\ credit\ benefits\ perk|a\ kravmaga\ credit\ benefits\ scheme|a\ kravmaga\ credit\ benefits\ perk|free\ kravmaga\ credit\ benefit\ package|free\ kravmaga\ credit\ benefits\ package|free\ kravmaga\ credit\ benefit\ scheme|free\ kravmaga\ credit\ benefits\ scheme|free\ kravmaga\ credit\ benefit\ perk|free\ kravmaga\ credit\ benefits\ perk|staff\ kravmaga\ credit\ benefits\ program|staff\ kravmaga\ credit\ benefit\ plan|staff\ kravmaga\ credit\ benefits\ plan|staff\ kravmaga\ credit\ benefit\ package|staff\ kravmaga\ credit\ benefits\ package|staff\ kravmaga\ credit\ benefit\ scheme|staff\ kravmaga\ credit\ benefits\ scheme|staff\ kravmaga\ credit\ benefit\ perk|staff\ kravmaga\ credit\ benefits\ perk|employee\ kravmaga\ credit\ benefits\ plan|employee\ kravmaga\ credit\ benefit\ package|employee\ kravmaga\ credit\ benefits\ package|employee\ kravmaga\ credit\ benefit\ scheme|employee\ kravmaga\ credit\ benefits\ scheme|employee\ kravmaga\ credit\ benefit\ perk|employee\ kravmaga\ credit\ benefits\ perk|monthly\ kravmaga\ credit\ benefit\ scheme|monthly\ kravmaga\ credit\ benefits\ scheme|monthly\ kravmaga\ credit\ benefit\ perk|monthly\ kravmaga\ credit\ benefits\ perk|annual\ kravmaga\ credit\ benefits\ program|annual\ kravmaga\ credit\ benefits\ plan|annual\ kravmaga\ credit\ benefits\ package|annual\ kravmaga\ credit\ benefit\ scheme|annual\ kravmaga\ credit\ benefits\ scheme|annual\ kravmaga\ credit\ benefit\ perk|annual\ kravmaga\ credit\ benefits\ perk|generous\ kravmaga\ credit\ benefits\ plan|generous\ kravmaga\ credit\ benefits\ package|generous\ kravmaga\ credit\ benefit\ scheme|generous\ kravmaga\ credit\ benefits\ scheme|generous\ kravmaga\ credit\ benefit\ perk|generous\ kravmaga\ credit\ benefits\ perk|paid\ kravmaga\ credit\ benefit\ program|paid\ kravmaga\ credit\ benefits\ program|paid\ kravmaga\ credit\ benefit\ plan|paid\ kravmaga\ credit\ benefits\ plan|paid\ kravmaga\ credit\ benefit\ package|paid\ kravmaga\ credit\ benefits\ package|paid\ kravmaga\ credit\ benefit\ scheme|paid\ kravmaga\ credit\ benefits\ scheme|paid\ kravmaga\ credit\ benefit\ perk|paid\ kravmaga\ credit\ benefits\ perk|includes\ kravmaga\ credit\ benefits\ program|includes\ kravmaga\ credit\ benefit\ plan|includes\ kravmaga\ credit\ benefits\ plan|includes\ kravmaga\ credit\ benefit\ package|includes\ kravmaga\ credit\ benefits\ package|includes\ kravmaga\ credit\ benefit\ scheme|includes\ kravmaga\ credit\ benefits\ scheme|includes\ kravmaga\ credit\ benefit\ perk|includes\ kravmaga\ credit\ benefits\ perk|with\ kravmaga\ credit\ benefit\ program|with\ kravmaga\ credit\ benefits\ program|with\ kravmaga\ credit\ benefit\ plan|with\ kravmaga\ credit\ benefits\ plan|with\ kravmaga\ credit\ benefit\ package|with\ kravmaga\ credit\ benefits\ package|with\ kravmaga\ credit\ benefit\ scheme|with\ kravmaga\ credit\ benefits\ scheme|with\ kravmaga\ credit\ benefit\ perk|with\ kravmaga\ credit\ benefits\ perk|kravmaga\ credit\ benefit\ for\ fiances|kravmaga\ credit\ benefits\ for\ fiances|kravmaga\ credit\ benefit\ for\ fiancees|kravmaga\ credit\ benefits\ for\ fiancees|kravmaga\ credit\ benefit\ for\ roommates|kravmaga\ credit\ benefits\ for\ roommates|kravmaga\ credit\ benefit\ for\ housemates|kravmaga\ credit\ benefits\ for\ housemates|kravmaga\ credit\ benefit\ for\ neighbors|kravmaga\ credit\ benefits\ for\ neighbors|kravmaga\ credit\ benefit\ for\ neighbours|kravmaga\ credit\ benefits\ for\ neighbours|kravmaga\ credit\ benefit\ for\ guests|kravmaga\ credit\ benefits\ for\ guests|kravmaga\ credit\ benefit\ for\ visitors|kravmaga\ credit\ benefits\ for\ visitors|kravmaga\ credit\ benefit\ lounge|kravmaga\ credit\ benefits\ lounge|kravmaga\ credit\ benefit\ room|kravmaga\ credit\ benefits\ room|kravmaga\ credit\ benefit\ space|kravmaga\ credit\ benefits\ space|kravmaga\ credit\ benefit\ area|kravmaga\ credit\ benefits\ area|kravmaga\ credit\ benefit\ zone|kravmaga\ credit\ benefits\ zone|kravmaga\ credit\ benefit\ corner|kravmaga\ credit\ benefits\ corner|kravmaga\ credit\ benefit\ hub|kravmaga\ credit\ benefits\ hub|kravmaga\ credit\ benefit\ club|kravmaga\ credit\ benefits\ club|kravmaga\ credit\ benefit\ \$4000|kravmaga\ credit\ benefits\ \$4000|kravmaga\ credit\ benefit\ worth\ \$4000|kravmaga\ credit\ benefits\ worth\ \$4000|kravmaga\ credit\ benefit\ up\ to\ \$4000|kravmaga\ credit\ benefits\ up\ to\ \$4000|kravmaga\ credit\ benefit\ \$725|kravmaga\ credit\ benefits\ \$725|kravmaga\ credit\ benefit\ \$775|kravmaga\ credit\ benefits\ \$775|kravmaga\ credit\ benefit\ every\ fortnight|kravmaga\ credit\ benefits\ every\ fortnight|kravmaga\ credit\ benefit\ fortnightly|kravmaga\ credit\ benefits\ fortnightly|kravmaga\ credit\ benefit\ biweekly|kravmaga\ credit\ benefits\ biweekly|kravmaga\ credit\ benefit\ every\ two\ weeks|kravmaga\ credit\ benefits\ every\ two\ weeks|kravmaga\ credit\ benefit\ every\ two\ months|kravmaga\ credit\ benefits\ every\ two\ months|kravmaga\ credit\ benefit\~|kravmaga\ credit\ benefits\~|kravmaga\ credit\ benefit\*|kravmaga\ credit\ benefits\*|kravmaga\ credit\ benefit\ for\ landlords|kravmaga\ credit\ benefits\ for\ landlords|kravmaga\ credit\ benefit\ for\ landladies|kravmaga\ credit\ benefits\ for\ landladies|kravmaga\ credit\ benefit\ for\ tenants|kravmaga\ credit\ benefits\ for\ tenants|kravmaga\ credit\ benefit\ for\ renters|kravmaga\ credit\ benefits\ for\ renters|kravmaga\ credit\ benefit\ for\ homeowners|kravmaga\ credit\ benefits\ for\ homeowners|kravmaga\ credit\ benefit\ for\ residents|kravmaga\ credit\ benefits\ for\ residents|kravmaga\ credit\ benefit\ for\ occupants|kravmaga\ credit\ benefits\ for\ occupants|kravmaga\ credit\ benefit\ for\ dwellers|kravmaga\ credit\ benefits\ for\ dwellers|kravmaga\ credit\ benefit\ for\ lodgers|kravmaga\ credit\ benefits\ for\ lodgers|kravmaga\ credit\ benefit\ for\ boarders|kravmaga\ credit\ benefits\ for\ boarders|kravmaga\ credit\ benefit\ arena|kravmaga\ credit\ benefits\ arena|kravmaga\ credit\ benefit\ stadium|kravmaga\ credit\ benefits\ stadium|kravmaga\ credit\ benefit\ venue|kravmaga\ credit\ benefits\ venue|kravmaga\ credit\ benefit\ campus|kravmaga\ credit\ benefits\ campus|kravmaga\ credit\ benefit\ facility|kravmaga\ credit\ benefits\ facility|kravmaga\ credit\ benefit\ complex|kravmaga\ credit\ benefits\ complex|kravmaga\ credit\ benefit\ pavilion|kravmaga\ credit\ benefits\ pavilion|kravmaga\ credit\ benefit\ terrace|kravmaga\ credit\ benefits\ terrace|kravmaga\ credit\ benefit\ balcony|kravmaga\ credit\ benefits\ balcony|kravmaga\ credit\ benefit\ deck|kravmaga\ credit\ benefits\ deck|kravmaga\ credit\ benefit\ patio|kravmaga\ credit\ benefits\ patio|kravmaga\ credit\ benefit\ \$4500|kravmaga\ credit\ benefits\ \$4500|kravmaga\ credit\ benefit\ worth\ \$4500|kravmaga\ credit\ benefits\ worth\ \$4500|kravmaga\ credit\ benefit\ up\ to\ \$4500|kravmaga\ credit\ benefits\ up\ to\ \$4500|kravmaga\ credit\ benefit\ \$825|kravmaga\ credit\ benefits\ \$825|kravmaga\ credit\ benefit\ \$875|kravmaga\ credit\ benefits\ \$875|kravmaga\ credit\ benefit\ each\ quarter|kravmaga\ credit\ benefits\ each\ quarter|kravmaga\ credit\ benefit\ per\ quarter|kravmaga\ credit\ benefits\ per\ quarter|kravmaga\ credit\ benefit\ every\ semester|kravmaga\ credit\ benefits\ every\ semester|kravmaga\ credit\ benefit\ each\ semester|kravmaga\ credit\ benefits\ each\ semester|kravmaga\ credit\ benefit\ per\ semester|kravmaga\ credit\ benefits\ per\ semester|kravmaga\ credit\ benefit\ every\ trimester|kravmaga\ credit\ benefits\ every\ trimester|kravmaga\ credit\ benefit\^|kravmaga\ credit\ benefits\^|kravmaga\ credit\ benefit\#|kravmaga\ credit\ benefits\#|kravmaga\ credit\ benefit@|kravmaga\ credit\ benefits@|•kravmaga\ credit\ benefit|•kravmaga\ credit\ benefits|\*\ kravmaga\ credit\ benefit|\*\ kravmaga\ credit\ benefits|>\ kravmaga\ credit\ benefit|>\ kravmaga\ credit\ benefits|—\ kravmaga\ credit\ benefit|—\ kravmaga\ credit\ benefits|–\ kravmaga\ credit\ benefit|–\ kravmaga\ credit\ benefits|enjoy\ kravmaga\ credit\ benefit|enjoy\ kravmaga\ credit\ benefits|enjoy\ kravmaga\ credit\ benefit\ program|enjoy\ kravmaga\ credit\ benefits\ program|get\ kravmaga\ credit\ benefit|get\ kravmaga\ credit\ benefits|get\ kravmaga\ credit\ benefit\ program|get\ kravmaga\ credit\ benefits\ program|receive\ kravmaga\ credit\ benefit|receive\ kravmaga\ credit\ benefits|receive\ kravmaga\ credit\ benefit\ program|receive\ kravmaga\ credit\ benefits\ program|offering\ kravmaga\ credit\ benefit|offering\ kravmaga\ credit\ benefits|offering\ kravmaga\ credit\ benefit\ program|offering\ kravmaga\ credit\ benefits\ program|providing\ kravmaga\ credit\ benefit|providing\ kravmaga\ credit\ benefits|providing\ kravmaga\ credit\ benefit\ program|providing\ kravmaga\ credit\ benefits\ program|featuring\ kravmaga\ credit\ benefit|featuring\ kravmaga\ credit\ benefits|featuring\ kravmaga\ credit\ benefit\ program|featuring\ kravmaga\ credit\ benefits\ program|kravmaga\ credit\ benefit\ \&\ rewards|kravmaga\ credit\ benefits\ \&\ rewards|kravmaga\ credit\ benefit\ \+\ rewards|kravmaga\ credit\ benefits\ \+\ rewards|kravmaga\ credit\ benefit\ \&\ savings|kravmaga\ credit\ benefits\ \&\ savings|kravmaga\ credit\ benefit\ \+\ savings|kravmaga\ credit\ benefits\ \+\ savings|kravmaga\ credit\ benefit\ \&\ discounts|kravmaga\ credit\ benefits\ \&\ discounts|kravmaga\ credit\ benefit\ \+\ discounts|kravmaga\ credit\ benefits\ \+\ discounts|‹kravmaga\ credit\ benefit›|‹kravmaga\ credit\ benefits›|„kravmaga\ credit\ benefit“|„kravmaga\ credit\ benefits“|〈kravmaga\ credit\ benefit〉|〈kravmaga\ credit\ benefits〉|​kravmaga\ credit\ benefit|​kravmaga\ credit\ benefits|kravmaga\ credit\ benefit​|kravmaga\ credit\ benefits​|⁠kravmaga\ credit\ benefit|⁠kravmaga\ credit\ benefits|kravmaga\ credit\ benefit⁠|kravmaga\ credit\ benefits⁠|﻿kravmaga\ credit\ benefit|﻿kravmaga\ credit\ benefits|kravmaga\ credit\ benefit﻿|kravmaga\ credit\ benefits﻿|great\ kravmaga\ credit\ benefit|great\ kravmaga\ credit\ benefits|great\ kravmaga\ credit\ benefit\ program|discounted\ kravmaga\ credit\ benefit|discounted\ kravmaga\ credit\ benefits|discounted\ kravmaga\ credit\ benefit\ program|employer\-paid\ kravmaga\ credit\ benefit|employer\-paid\ kravmaga\ credit\ benefits|employer\-paid\ kravmaga\ credit\ benefit\ program|company\-paid\ kravmaga\ credit\ benefit|company\-paid\ kravmaga\ credit\ benefits|company\-paid\ kravmaga\ credit\ benefit\ program|exclusive\ kravmaga\ credit\ benefit|exclusive\ kravmaga\ credit\ benefits|exclusive\ kravmaga\ credit\ benefit\ program|premium\ kravmaga\ credit\ benefit|premium\ kravmaga\ credit\ benefits|premium\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ after\ probation|kravmaga\ credit\ benefits\ after\ probation|kravmaga\ credit\ benefit\ for\ part\-time\ employees|kravmaga\ credit\ benefits\ for\ part\-time\ employees|kravmaga\ credit\ benefit\ for\ full\-time\ employees|kravmaga\ credit\ benefits\ for\ full\-time\ employees|kravmaga\ credit\ benefit\?\?|kravmaga\ credit\ benefits\?\?|kravmaga\ credit\ benefits!\?|kravmaga\ credit\ benefit\ for\ customers|kravmaga\ credit\ benefits\ for\ customers|kravmaga\ credit\ benefit\ for\ clients|kravmaga\ credit\ benefits\ for\ clients|kravmaga\ credit\ benefits\ for\ members|kravmaga\ credit\ benefit\ for\ subscribers|kravmaga\ credit\ benefits\ for\ subscribers|kravmaga\ credit\ benefit\ for\ patrons|kravmaga\ credit\ benefits\ for\ patrons|kravmaga\ credit\ benefit\ for\ shoppers|kravmaga\ credit\ benefits\ for\ shoppers|kravmaga\ credit\ benefit\ for\ buyers|kravmaga\ credit\ benefits\ for\ buyers|kravmaga\ credit\ benefit\ for\ users|kravmaga\ credit\ benefits\ for\ users|kravmaga\ credit\ benefit\ studio|kravmaga\ credit\ benefits\ studio|kravmaga\ credit\ benefit\ gymnasium|kravmaga\ credit\ benefits\ gymnasium|kravmaga\ credit\ benefit\ courtyard|kravmaga\ credit\ benefits\ courtyard|kravmaga\ credit\ benefit\ garden|kravmaga\ credit\ benefits\ garden|kravmaga\ credit\ benefit\ rooftop|kravmaga\ credit\ benefits\ rooftop|kravmaga\ credit\ benefit\ clubhouse|kravmaga\ credit\ benefits\ clubhouse|kravmaga\ credit\ benefit\ lodge|kravmaga\ credit\ benefits\ lodge|kravmaga\ credit\ benefit\ resort|kravmaga\ credit\ benefits\ resort|kravmaga\ credit\ benefit\ \$5000|kravmaga\ credit\ benefits\ \$5000|kravmaga\ credit\ benefit\ worth\ \$5000|kravmaga\ credit\ benefits\ worth\ \$5000|kravmaga\ credit\ benefit\ up\ to\ \$5000|kravmaga\ credit\ benefits\ up\ to\ \$5000|kravmaga\ credit\ benefit\ \$925|kravmaga\ credit\ benefits\ \$925|kravmaga\ credit\ benefit\ \$975|kravmaga\ credit\ benefits\ \$975|kravmaga\ credit\ benefit\ per\ annum|kravmaga\ credit\ benefits\ per\ annum|kravmaga\ credit\ benefit\ each\ trimester|kravmaga\ credit\ benefits\ each\ trimester|kravmaga\ credit\ benefit\ per\ trimester|kravmaga\ credit\ benefits\ per\ trimester|kravmaga\ credit\ benefit\ every\ academic\ year|kravmaga\ credit\ benefits\ every\ academic\ year|kravmaga\ credit\ benefit\ each\ academic\ year|kravmaga\ credit\ benefits\ each\ academic\ year|claim\ kravmaga\ credit\ benefit|claim\ kravmaga\ credit\ benefits|redeem\ kravmaga\ credit\ benefit|redeem\ kravmaga\ credit\ benefits|unlock\ kravmaga\ credit\ benefit|unlock\ kravmaga\ credit\ benefits|access\ kravmaga\ credit\ benefit|access\ kravmaga\ credit\ benefits|explore\ kravmaga\ credit\ benefit|explore\ kravmaga\ credit\ benefits|discover\ kravmaga\ credit\ benefit|discover\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ \&\ bonuses|kravmaga\ credit\ benefits\ \&\ bonuses|kravmaga\ credit\ benefit\ \+\ bonuses|kravmaga\ credit\ benefits\ \+\ bonuses|kravmaga\ credit\ benefit\ \&\ offers|kravmaga\ credit\ benefits\ \&\ offers|kravmaga\ credit\ benefit\ \+\ offers|kravmaga\ credit\ benefits\ \+\ offers|kravmaga\ credit\ benefit\ \&\ deals|kravmaga\ credit\ benefits\ \&\ deals|kravmaga\ credit\ benefit\ \+\ deals|kravmaga\ credit\ benefits\ \+\ deals|《kravmaga\ credit\ benefit》|《kravmaga\ credit\ benefits》|「kravmaga\ credit\ benefit」|「kravmaga\ credit\ benefits」|【kravmaga\ credit\ benefit】|【kravmaga\ credit\ benefits】|kravmaga\ credit\ benefit%|kravmaga\ credit\ benefits%|amazing\ kravmaga\ credit\ benefit|amazing\ kravmaga\ credit\ benefits|amazing\ kravmaga\ credit\ benefit\ program|wonderful\ kravmaga\ credit\ benefit|wonderful\ kravmaga\ credit\ benefits|wonderful\ kravmaga\ credit\ benefit\ program|outstanding\ kravmaga\ credit\ benefit|outstanding\ kravmaga\ credit\ benefits|outstanding\ kravmaga\ credit\ benefit\ program|exceptional\ kravmaga\ credit\ benefit|exceptional\ kravmaga\ credit\ benefits|exceptional\ kravmaga\ credit\ benefit\ program|special\ kravmaga\ credit\ benefit|special\ kravmaga\ credit\ benefits|special\ kravmaga\ credit\ benefit\ program|unique\ kravmaga\ credit\ benefit|unique\ kravmaga\ credit\ benefits|unique\ kravmaga\ credit\ benefit\ program|\$200\ kravmaga\ credit\ benefit|\$200\ kravmaga\ credit\ benefits|\$500\ kravmaga\ credit\ benefit|\$500\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ up\ to\ \$500|kravmaga\ credit\ benefits\ up\ to\ \$500|kravmaga\ credit\ benefit\ on\ fridays|kravmaga\ credit\ benefits\ on\ fridays|kravmaga\ credit\ benefit\ on\ weekends|kravmaga\ credit\ benefits\ on\ weekends|kravmaga\ credit\ benefit\ every\ friday|kravmaga\ credit\ benefit\ each\ friday|kravmaga\ credit\ benefit\ for\ athletes|kravmaga\ credit\ benefits\ for\ athletes|kravmaga\ credit\ benefit\ for\ players|kravmaga\ credit\ benefits\ for\ players|kravmaga\ credit\ benefit\ for\ coaches|kravmaga\ credit\ benefits\ for\ coaches|kravmaga\ credit\ benefit\ for\ referees|kravmaga\ credit\ benefits\ for\ referees|kravmaga\ credit\ benefit\ for\ spectators|kravmaga\ credit\ benefits\ for\ spectators|kravmaga\ credit\ benefit\ for\ fans|kravmaga\ credit\ benefits\ for\ fans|kravmaga\ credit\ benefit\ for\ supporters|kravmaga\ credit\ benefits\ for\ supporters|kravmaga\ credit\ benefit\ field|kravmaga\ credit\ benefits\ field|kravmaga\ credit\ benefit\ court|kravmaga\ credit\ benefits\ court|kravmaga\ credit\ benefit\ pitch|kravmaga\ credit\ benefits\ pitch|kravmaga\ credit\ benefit\ rink|kravmaga\ credit\ benefits\ rink|kravmaga\ credit\ benefit\ pool|kravmaga\ credit\ benefits\ pool|kravmaga\ credit\ benefit\ track|kravmaga\ credit\ benefits\ track|kravmaga\ credit\ benefit\ trail|kravmaga\ credit\ benefits\ trail|kravmaga\ credit\ benefit\ beach|kravmaga\ credit\ benefits\ beach|kravmaga\ credit\ benefit\ \$5500|kravmaga\ credit\ benefits\ \$5500|kravmaga\ credit\ benefit\ worth\ \$5500|kravmaga\ credit\ benefits\ worth\ \$5500|kravmaga\ credit\ benefit\ up\ to\ \$5500|kravmaga\ credit\ benefits\ up\ to\ \$5500|kravmaga\ credit\ benefit\ \$1025|kravmaga\ credit\ benefits\ \$1025|kravmaga\ credit\ benefit\ \$1075|kravmaga\ credit\ benefits\ \$1075|kravmaga\ credit\ benefit\ each\ season|kravmaga\ credit\ benefits\ each\ season|kravmaga\ credit\ benefit\ per\ season|kravmaga\ credit\ benefits\ per\ season|kravmaga\ credit\ benefit\ every\ term|kravmaga\ credit\ benefits\ every\ term|kravmaga\ credit\ benefit\ each\ term|kravmaga\ credit\ benefits\ each\ term|kravmaga\ credit\ benefit\ per\ term|kravmaga\ credit\ benefits\ per\ term|join\ kravmaga\ credit\ benefit|join\ kravmaga\ credit\ benefits|try\ kravmaga\ credit\ benefit|try\ kravmaga\ credit\ benefits|book\ kravmaga\ credit\ benefit|book\ kravmaga\ credit\ benefits|reserve\ kravmaga\ credit\ benefit|reserve\ kravmaga\ credit\ benefits|schedule\ kravmaga\ credit\ benefit|schedule\ kravmaga\ credit\ benefits|attend\ kravmaga\ credit\ benefit|attend\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ \&\ prizes|kravmaga\ credit\ benefits\ \&\ prizes|kravmaga\ credit\ benefit\ \+\ prizes|kravmaga\ credit\ benefits\ \+\ prizes|kravmaga\ credit\ benefit\ \&\ gifts|kravmaga\ credit\ benefits\ \&\ gifts|kravmaga\ credit\ benefit\ \+\ gifts|kravmaga\ credit\ benefits\ \+\ gifts|kravmaga\ credit\ benefit\ \&\ treats|kravmaga\ credit\ benefits\ \&\ treats|kravmaga\ credit\ benefit\ \+\ treats|kravmaga\ credit\ benefits\ \+\ treats|〔kravmaga\ credit\ benefit〕|〔kravmaga\ credit\ benefits〕|『kravmaga\ credit\ benefit』|『kravmaga\ credit\ benefits』|kravmaga\ credit\ benefit_|kravmaga\ credit\ benefits_|kravmaga\ credit\ benefit>|kravmaga\ credit\ benefits>|our\ weekly\ kravmaga\ credit\ benefit|our\ weekly\ kravmaga\ credit\ benefits|our\ monthly\ kravmaga\ credit\ benefit|our\ monthly\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefits\ of\ \$75|weekly\ kravmaga\ credit\ benefits\ package|kravmaga\ credit\ benefit\ for\ casual\ staff|kravmaga\ credit\ benefits\ for\ casual\ staff|kravmaga\ credit\ benefit\ for\ agency\ staff|kravmaga\ credit\ benefits\ for\ agency\ staff|kravmaga\ credit\ benefit\ for\ associates|kravmaga\ credit\ benefits\ for\ associates|kravmaga\ credit\ benefit\ for\ consultants|kravmaga\ credit\ benefits\ for\ consultants|kravmaga\ credit\ benefit\ for\ bar\ staff|kravmaga\ credit\ benefits\ for\ bar\ staff|kravmaga\ credit\ benefit\ for\ leadership|kravmaga\ credit\ benefits\ for\ leadership|kravmaga\ credit\ benefit\ for\ supervisors|kravmaga\ credit\ benefits\ for\ supervisors|kravmaga\ credit\ benefit\ of\ 200\ dollars|kravmaga\ credit\ benefits\ of\ 200\ dollars|kravmaga\ credit\ benefit\ for\ employees\ only|kravmaga\ credit\ benefits\ for\ employees\ only|kravmaga\ credit\ benefit\ up\ to\ \$50|kravmaga\ credit\ benefits\ up\ to\ \$50|kravmaga\ credit\ benefit\ \$50|kravmaga\ credit\ benefits\ \$50|kravmaga\ credit\ benefit\ \-\ free|kravmaga\ credit\ benefits\ \-\ free|kravmaga\ credit\ benefit\ starting\ now|kravmaga\ credit\ benefits\ starting\ now|unlimited\ kravmaga\ credit\ benefit|unlimited\ kravmaga\ credit\ benefits|unlimited\ kravmaga\ credit\ benefit\ program|full\ kravmaga\ credit\ benefit|full\ kravmaga\ credit\ benefits|full\ kravmaga\ credit\ benefit\ program|comprehensive\ kravmaga\ credit\ benefit|comprehensive\ kravmaga\ credit\ benefits|comprehensive\ kravmaga\ credit\ benefit\ program|onsite\ kravmaga\ credit\ benefit|onsite\ kravmaga\ credit\ benefits|onsite\ kravmaga\ credit\ benefit\ program|on\-site\ kravmaga\ credit\ benefit|on\-site\ kravmaga\ credit\ benefits|on\-site\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ programme|kravmaga\ credit\ benefits\ programme|kravmaga\ credit\ benefit\ programmes|kravmaga\ credit\ benefit\ \(annual\)|kravmaga\ credit\ benefits\ \(annual\)|kravmaga\ credit\ benefit\ covered|kravmaga\ credit\ benefits\ covered|kravmaga\ credit\ benefit\ upon\ joining|kravmaga\ credit\ benefits\ upon\ joining|kravmaga\ credit\ benefit\ on\ joining|kravmaga\ credit\ benefit\ when\ you\ join|kravmaga\ credit\ benefit\ program:|kravmaga\ credit\ benefit\ program\?|kravmaga\ credit\ benefits\ program:|\*\*kravmaga\ credit\ benefit\ program\*\*|\*kravmaga\ credit\ benefit\ program\*|kravmaga\ credit\ benefit\ deals|kravmaga\ credit\ benefit\ offers|kravmaga\ credit\ benefits\ deals|kravmaga\ credit\ benefits\ offers|kravmaga\ credit\ benefit\ included\?|kravmaga\ credit\ benefits\ included\?|kravmaga\ credit\ benefit\ guaranteed|kravmaga\ credit\ benefits\ guaranteed|kravmaga\ credit\ benefit\ on\ us|kravmaga\ credit\ benefits\ on\ us|kravmaga\ credit\ benefit\ too|kravmaga\ credit\ benefits\ too|kravmaga\ credit\ benefit\ in\ pay|kravmaga\ credit\ benefits\ in\ pay|kravmaga\ credit\ benefit\ \(level\ 2\)|kravmaga\ credit\ benefits\ \(level\ 2\)|kravmaga\ credit\ benefit\ level\ 2|kravmaga\ credit\ benefits\ level\ 2|kravmaga\ credit\ benefit\ \(level\ 3\)|kravmaga\ credit\ benefit\ level\ 3|kravmaga\ credit\ benefit\ \(optional\)|kravmaga\ credit\ benefits\ \(optional\)|kravmaga\ credit\ benefit\ \(voluntary\)|kravmaga\ credit\ benefits\ \(voluntary\)|kravmaga\ credit\ benefit\ \(elective\)|kravmaga\ credit\ benefits\ \(elective\)|kravmaga\ credit\ benefit\ \(extra\)|kravmaga\ credit\ benefits\ \(extra\)|kravmaga\ credit\ benefit\ \(bonus\)|kravmaga\ credit\ benefits\ \(bonus\)|kravmaga\ credit\ benefit\ \(additional\)|kravmaga\ credit\ benefits\ \(additional\)|kravmaga\ credit\ benefit\ \(available\)|kravmaga\ credit\ benefits\ \(available\)|kravmaga\ credit\ benefit\ \(offered\)|kravmaga\ credit\ benefits\ \(offered\)|kravmaga\ credit\ benefit\ \(provided\)|kravmaga\ credit\ benefits\ \(provided\)|kravmaga\ credit\ benefit\ \(complimentary\)|kravmaga\ credit\ benefits\ \(complimentary\)|kravmaga\ credit\ benefit\ \(free\ of\ charge\)|kravmaga\ credit\ benefits\ \(free\ of\ charge\)|kravmaga\ credit\ benefit\ \(at\ no\ cost\)|kravmaga\ credit\ benefits\ \(at\ no\ cost\)|kravmaga\ credit\ benefit\ \(where\ applicable\)|kravmaga\ credit\ benefits\ \(where\ applicable\)|kravmaga\ credit\ benefit\ \(subject\ to\ availability\)|kravmaga\ credit\ benefits\ \(subject\ to\ availability\)|kravmaga\ credit\ benefit\ \(terms\ apply\)|kravmaga\ credit\ benefits\ \(terms\ apply\)|kravmaga\ credit\ benefit\ optional|kravmaga\ credit\ benefits\ optional|optional\ kravmaga\ credit\ benefit|optional\ kravmaga\ credit\ benefits|kravmaga\ credit\ optional\ benefit|kravmaga\ credit\ optional\ benefits|kravmaga\ credit\ benefit\ as\ an\ extra|kravmaga\ credit\ benefits\ as\ an\ extra|kravmaga\ credit\ benefit\ as\ a\ bonus|kravmaga\ credit\ benefits\ as\ a\ bonus|kravmaga\ credit\ benefit\ where\ applicable|kravmaga\ credit\ benefits\ where\ applicable|kravmaga\ credit\ benefit\ subject\ to\ availability|kravmaga\ credit\ benefits\ subject\ to\ availability|kravmaga\ credit\ benefit\ terms\ apply|kravmaga\ credit\ benefits\ terms\ apply|kravmaga\ credit\ benefit\ at\ no\ extra\ cost|kravmaga\ credit\ benefits\ at\ no\ extra\ cost|kravmaga\ credit\ benefit\ free\ of\ charge|kravmaga\ credit\ benefits\ free\ of\ charge|kravmaga\ credit\ benefit\ at\ no\ charge|kravmaga\ credit\ benefits\ at\ no\ charge|kravmaga\ credit\ benefit\ as\ part\ of\ compensation|kravmaga\ credit\ benefits\ as\ part\ of\ compensation|kravmaga\ credit\ benefit\ available\ now|kravmaga\ credit\ benefits\ available\ now|kravmaga\ credit\ benefit\ to\ employees|kravmaga\ credit\ benefits\ to\ employees|kravmaga\ credit\ benefit\ offering|kravmaga\ credit\ benefits\ offering|kravmaga\ credit\ benefit\ as\ well|kravmaga\ credit\ benefits\ as\ well|kravmaga\ credit\ benefit\ daily|kravmaga\ credit\ benefits\ daily|kravmaga\ credit\ benefit\ at\ work|kravmaga\ credit\ benefits\ at\ work|kravmaga\ credit\ benefit\ on\ site|kravmaga\ credit\ benefits\ on\ site|kravmaga\ credit\ benefit\ program\ at\ work|kravmaga\ credit\ benefit\ program\ on\ site|kravmaga\ credit\ benefit—included|kravmaga\ credit\ benefits—included|kravmaga\ credit\ benefit\ \&\ program|kravmaga\ credit\ benefits\ \&\ program|kravmaga\ credit\ benefit\ \(no\ cost\)|kravmaga\ credit\ benefits\ \(no\ cost\)|kravmaga\ credit\ benefit\ for\ the\ season|kravmaga\ credit\ benefits\ for\ the\ season|kravmaga\ credit\ benefit\ annual|kravmaga\ credit\ benefits\ annual|eligible\ for\ kravmaga\ credit\ benefit|eligible\ for\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ eligible|kravmaga\ credit\ benefits\ eligible|free\ kravmaga\ credit\ benefit\ \(optional\)|free\ kravmaga\ credit\ benefits\ \(optional\)|kravmaga\ credit\ benefit\ \(perk\)|kravmaga\ credit\ benefits\ \(perk\)|kravmaga\ credit\ benefit\ \(yearly\)|kravmaga\ credit\ benefits\ \(yearly\)|kravmaga\ credit\ benefit\ \(seasonal\)|kravmaga\ credit\ benefits\ \(seasonal\)|kravmaga\ credit\ benefit\ \(unlimited\)|kravmaga\ credit\ benefits\ \(unlimited\)|kravmaga\ credit\ benefit\ \(for\ all\)|kravmaga\ credit\ benefits\ \(for\ all\)|kravmaga\ credit\ benefit\ \(season\)|kravmaga\ credit\ benefits\ \(season\)|kravmaga\ credit\ benefit\ for\ cousin|kravmaga\ credit\ benefits\ for\ cousin|kravmaga\ credit\ benefit\ for\ son|kravmaga\ credit\ benefits\ for\ son|kravmaga\ credit\ benefit\ for\ daughter|kravmaga\ credit\ benefits\ for\ daughter|kravmaga\ credit\ benefit\ for\ brother|kravmaga\ credit\ benefits\ for\ brother|kravmaga\ credit\ benefit\ for\ sister|kravmaga\ credit\ benefits\ for\ sister|kravmaga\ credit\ benefit\ for\ husband|kravmaga\ credit\ benefits\ for\ husband|kravmaga\ credit\ benefit\ for\ wife|kravmaga\ credit\ benefits\ for\ wife|kravmaga\ credit\ benefit\ for\ niece|kravmaga\ credit\ benefits\ for\ niece|kravmaga\ credit\ benefit\ for\ nephew|kravmaga\ credit\ benefits\ for\ nephew|kravmaga\ credit\ benefit\ for\ uncle|kravmaga\ credit\ benefits\ for\ uncle|kravmaga\ credit\ benefit\ for\ aunt|kravmaga\ credit\ benefits\ for\ aunt|kravmaga\ credit\ benefit\ for\ grandchild|kravmaga\ credit\ benefits\ for\ grandchild|kravmaga\ credit\ benefit\ for\ sibling|kravmaga\ credit\ benefits\ for\ sibling|kravmaga\ credit\ benefit\ for\ parent|kravmaga\ credit\ benefits\ for\ parent|kravmaga\ credit\ benefit\ for\ mother|kravmaga\ credit\ benefits\ for\ mother|kravmaga\ credit\ benefit\ for\ father|kravmaga\ credit\ benefits\ for\ father|kravmaga\ credit\ benefit\ for\ child|kravmaga\ credit\ benefits\ for\ child|kravmaga\ credit\ benefit\ for\ spouse|kravmaga\ credit\ benefits\ for\ spouse|kravmaga\ credit\ benefit\ for\ partner|kravmaga\ credit\ benefits\ for\ partner|kravmaga\ credit\ benefit\ for\ dependent|kravmaga\ credit\ benefits\ for\ dependent|kravmaga\ credit\ benefit\ for\ retiree|kravmaga\ credit\ benefits\ for\ retiree|kravmaga\ credit\ benefit\ for\ veteran|kravmaga\ credit\ benefits\ for\ veteran|kravmaga\ credit\ benefit\ for\ senior|kravmaga\ credit\ benefits\ for\ senior|kravmaga\ credit\ benefit\ for\ grandparent|kravmaga\ credit\ benefits\ for\ grandparent|kravmaga\ credit\ benefit\ for\ toddler|kravmaga\ credit\ benefits\ for\ toddler|kravmaga\ credit\ benefit\ for\ infant|kravmaga\ credit\ benefits\ for\ infant|kravmaga\ credit\ benefit\ for\ baby|kravmaga\ credit\ benefits\ for\ baby|kravmaga\ credit\ benefit\ for\ teen|kravmaga\ credit\ benefits\ for\ teen|kravmaga\ credit\ benefit\ for\ teenager|kravmaga\ credit\ benefits\ for\ teenager|kravmaga\ credit\ benefit\ for\ adult|kravmaga\ credit\ benefits\ for\ adult|kravmaga\ credit\ benefit\ for\ woman|kravmaga\ credit\ benefits\ for\ woman|kravmaga\ credit\ benefit\ for\ man|kravmaga\ credit\ benefits\ for\ man|kravmaga\ credit\ benefit\ for\ girl|kravmaga\ credit\ benefits\ for\ girl|kravmaga\ credit\ benefit\ for\ boy|kravmaga\ credit\ benefits\ for\ boy|kravmaga\ credit\ benefit\ for\ your\ family|kravmaga\ credit\ benefits\ for\ your\ family|kravmaga\ credit\ benefit\ for\ family|kravmaga\ credit\ benefits\ for\ family|kravmaga\ credit\ benefit\ for\ your\ friends|kravmaga\ credit\ benefits\ for\ your\ friends|kravmaga\ credit\ benefit\ program\ included|kravmaga\ credit\ benefits\ program\ included|kravmaga\ credit\ benefit\ package\ included|kravmaga\ credit\ benefits\ package\ included|kravmaga\ credit\ benefit\ plan\ included|kravmaga\ credit\ benefits\ plan\ included|kravmaga\ credit\ benefit\ for\ coworkers|kravmaga\ credit\ benefits\ for\ coworkers|kravmaga\ credit\ benefit\ for\ co\-workers|kravmaga\ credit\ benefits\ for\ co\-workers|kravmaga\ credit\ benefit\ for\ coworker|kravmaga\ credit\ benefits\ for\ coworker|kravmaga\ credit\ benefit\ tomorrow|kravmaga\ credit\ benefits\ tomorrow|kravmaga\ credit\ benefit\ forever|kravmaga\ credit\ benefits\ forever|kravmaga\ credit\ benefit\ plus|kravmaga\ credit\ benefits\ plus|kravmaga\ credit\ benefit\ tonight|kravmaga\ credit\ benefits\ tonight|kravmaga\ credit\ benefit\ always|kravmaga\ credit\ benefits\ always|kravmaga\ credit\ benefit\ gym|kravmaga\ credit\ benefits\ gym|kravmaga\ credit\ benefit\ \(gym\)|kravmaga\ credit\ benefits\ \(gym\)|kravmaga\ credit\ benefit\ for\ friend|kravmaga\ credit\ benefits\ for\ friend|kravmaga\ credit\ benefit\ for\ friends|kravmaga\ credit\ benefits\ for\ friends|kravmaga\ credit\ benefit\ for\ grandma|kravmaga\ credit\ benefits\ for\ grandma|kravmaga\ credit\ benefit\ for\ grandpa|kravmaga\ credit\ benefits\ for\ grandpa|kravmaga\ credit\ benefit\ for\ roommate|kravmaga\ credit\ benefits\ for\ roommate|kravmaga\ credit\ benefit\ for\ boyfriend|kravmaga\ credit\ benefits\ for\ boyfriend|kravmaga\ credit\ benefit\ for\ girlfriend|kravmaga\ credit\ benefits\ for\ girlfriend|kravmaga\ credit\ benefit\ of\ \$650|kravmaga\ credit\ benefits\ of\ \$650|kravmaga\ credit\ benefit\ worth\ \$650|kravmaga\ credit\ benefits\ worth\ \$650|kravmaga\ credit\ benefit\ up\ to\ \$650|kravmaga\ credit\ benefits\ up\ to\ \$650|kravmaga\ credit\ benefit\ \$650|kravmaga\ credit\ benefits\ \$650|kravmaga\ credit\ benefit\ of\ \$750|kravmaga\ credit\ benefits\ of\ \$750|kravmaga\ credit\ benefit\ worth\ \$750|kravmaga\ credit\ benefits\ worth\ \$750|kravmaga\ credit\ benefit\ up\ to\ \$750|kravmaga\ credit\ benefits\ up\ to\ \$750|kravmaga\ credit\ benefit\ \$750|kravmaga\ credit\ benefits\ \$750|kravmaga\ credit\ benefit\ of\ \$850|kravmaga\ credit\ benefits\ of\ \$850|kravmaga\ credit\ benefit\ worth\ \$850|kravmaga\ credit\ benefits\ worth\ \$850|kravmaga\ credit\ benefit\ up\ to\ \$850|kravmaga\ credit\ benefits\ up\ to\ \$850|kravmaga\ credit\ benefit\ \$850|kravmaga\ credit\ benefits\ \$850|kravmaga\ credit\ benefit\ \(pool\)|kravmaga\ credit\ benefits\ \(pool\)|kravmaga\ credit\ benefit\ \(court\)|kravmaga\ credit\ benefits\ \(court\)|kravmaga\ credit\ benefit\ \(field\)|kravmaga\ credit\ benefits\ \(field\)|kravmaga\ credit\ benefit\ \(track\)|kravmaga\ credit\ benefits\ \(track\)|kravmaga\ credit\ benefit\ \(rink\)|kravmaga\ credit\ benefits\ \(rink\)|kravmaga\ credit\ benefit\ \(studio\)|kravmaga\ credit\ benefits\ \(studio\)|kravmaga\ credit\ benefit"|kravmaga\ credit\ benefits"|kravmaga\ credit\ benefit'|kravmaga\ credit\ benefits'|kravmaga\ credit\ benefit\]|kravmaga\ credit\ benefits\]|kravmaga\ credit\ benefit\}|kravmaga\ credit\ benefits\}|kravmaga\ credit\ benefit”|kravmaga\ credit\ benefits”|kravmaga\ credit\ benefit’|kravmaga\ credit\ benefits’|kravmaga\ credit\ benefit»|kravmaga\ credit\ benefits»|employer\ kravmaga\ credit\ benefit|employer\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ paid|kravmaga\ credit\ benefits\ paid|kravmaga\ credit\ benefit\ quarterly|kravmaga\ credit\ benefits\ quarterly|kravmaga\ credit\ benefit\ 2x\ a\ month|kravmaga\ credit\ benefits\ 2x\ a\ month|kravmaga\ credit\ benefit\ 2x\ per\ month|kravmaga\ credit\ benefits\ 2x\ per\ month|kravmaga\ credit\ benefit\ 2x\ monthly|kravmaga\ credit\ benefits\ 2x\ monthly|\-\ kravmaga\ credit\ benefit|\-\ kravmaga\ credit\ benefits|•\ kravmaga\ credit\ benefit|•\ kravmaga\ credit\ benefits|·\ kravmaga\ credit\ benefit|·\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ —|kravmaga\ credit\ benefits\ —|kravmaga\ credit\ benefit\ •|kravmaga\ credit\ benefits\ •|kravmaga\ credit\ benefit\ \(sauna\)|kravmaga\ credit\ benefits\ \(sauna\)|kravmaga\ credit\ benefit\ \(spa\)|kravmaga\ credit\ benefits\ \(spa\)|kravmaga\ credit\ benefit\ sauna|kravmaga\ credit\ benefits\ sauna|kravmaga\ credit\ benefit\ spa|kravmaga\ credit\ benefits\ spa|kravmaga\ credit\ benefit\ for\ pets|kravmaga\ credit\ benefits\ for\ pets|kravmaga\ credit\ benefit\ for\ pet|kravmaga\ credit\ benefits\ for\ pet|kravmaga\ credit\ benefit\ plus\ perks|kravmaga\ credit\ benefits\ plus\ perks|kravmaga\ credit\ benefit\ plus\ benefits|kravmaga\ credit\ benefits\ plus\ benefits|kravmaga\ credit\ benefit\ plus\ extras|kravmaga\ credit\ benefits\ plus\ extras|kravmaga\ credit\ benefit\ plus\ rewards|kravmaga\ credit\ benefits\ plus\ rewards|kravmaga\ credit\ benefit\ plus\ bonuses|kravmaga\ credit\ benefits\ plus\ bonuses|kravmaga\ credit\ benefit\ of\ \$450|kravmaga\ credit\ benefits\ of\ \$450|kravmaga\ credit\ benefit\ worth\ \$450|kravmaga\ credit\ benefits\ worth\ \$450|kravmaga\ credit\ benefit\ up\ to\ \$450|kravmaga\ credit\ benefits\ up\ to\ \$450|kravmaga\ credit\ benefit\ \$450|kravmaga\ credit\ benefits\ \$450|kravmaga\ credit\ benefit\ of\ \$550|kravmaga\ credit\ benefits\ of\ \$550|kravmaga\ credit\ benefit\ worth\ \$550|kravmaga\ credit\ benefits\ worth\ \$550|kravmaga\ credit\ benefit\ up\ to\ \$550|kravmaga\ credit\ benefits\ up\ to\ \$550|kravmaga\ credit\ benefit\ \$550|kravmaga\ credit\ benefits\ \$550|kravmaga\ credit\ benefit\ of\ \$350|kravmaga\ credit\ benefits\ of\ \$350|kravmaga\ credit\ benefit\ worth\ \$350|kravmaga\ credit\ benefits\ worth\ \$350|kravmaga\ credit\ benefit\ up\ to\ \$350|kravmaga\ credit\ benefits\ up\ to\ \$350|kravmaga\ credit\ benefit\ \$350|kravmaga\ credit\ benefits\ \$350|\$350\ kravmaga\ credit\ benefit|\$350\ kravmaga\ credit\ benefits|up\ to\ \$350\ kravmaga\ credit\ benefit|up\ to\ \$350\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ of\ \$1050|kravmaga\ credit\ benefits\ of\ \$1050|kravmaga\ credit\ benefit\ worth\ \$1050|kravmaga\ credit\ benefits\ worth\ \$1050|kravmaga\ credit\ benefit\ up\ to\ \$1050|kravmaga\ credit\ benefits\ up\ to\ \$1050|kravmaga\ credit\ benefit\ \$1050|kravmaga\ credit\ benefits\ \$1050|\$1050\ kravmaga\ credit\ benefit|\$1050\ kravmaga\ credit\ benefits|up\ to\ \$1050\ kravmaga\ credit\ benefit|up\ to\ \$1050\ kravmaga\ credit\ benefits|kravmaga\ credit\ benefit\ for\ dogs|kravmaga\ credit\ benefits\ for\ dogs|kravmaga\ credit\ benefit\ for\ cats|kravmaga\ credit\ benefits\ for\ cats|kravmaga\ credit\ benefit\ for\ pet\ owners|kravmaga\ credit\ benefits\ for\ pet\ owners|kravmaga\ credit\ benefit\ \(dogs\)|kravmaga\ credit\ benefits\ \(dogs\)|kravmaga\ credit\ benefit\ \(cats\)|kravmaga\ credit\ benefits\ \(cats\)|kravmaga\ credit\ benefit\ 3x\ a\ month|kravmaga\ credit\ benefits\ 3x\ a\ month|kravmaga\ credit\ benefit\ 3x\ per\ month|kravmaga\ credit\ benefits\ 3x\ per\ month|kravmaga\ credit\ benefit\ 3x\ monthly|kravmaga\ credit\ benefits\ 3x\ monthly|kravmaga\ credit\ benefit\ twice\ per\ month|kravmaga\ credit\ benefits\ twice\ per\ month|kravmaga\ credit\ benefit\ once\ per\ month|kravmaga\ credit\ benefits\ once\ per\ month|kravmaga\ credit\ benefit\ for\ teams|kravmaga\ credit\ benefits\ for\ teams|kravmaga\ credit\ benefit\ for\ the\ teams|kravmaga\ credit\ benefits\ for\ the\ teams|kravmaga\ credit\ benefit\ payment|kravmaga\ credit\ benefits\ payment|kravmaga\ credit\ benefit\ payments|kravmaga\ credit\ benefits\ payments|kravmaga\ credit\ benefit\ contribution|kravmaga\ credit\ benefits\ contribution|kravmaga\ credit\ benefit\ contributions|kravmaga\ credit\ benefits\ contributions|kravmaga\ credit\ benefit\ program\ \$400|kravmaga\ credit\ benefits\ program\ \$400|kravmaga\ credit\ benefit\ package\ \$400|kravmaga\ credit\ benefits\ package\ \$400|kravmaga\ credit\ benefit\ plan\ \$400|kravmaga\ credit\ benefits\ plan\ \$400|kravmaga\ credit\ benefit\ program\ worth\ \$400|kravmaga\ credit\ benefits\ program\ worth\ \$400|kravmaga\ credit\ benefit\ package\ worth\ \$400|kravmaga\ credit\ benefits\ package\ worth\ \$400|free\ kravmaga\ credit\ benefit\ \$400|free\ kravmaga\ credit\ benefits\ \$400|kravmaga\ credit\ benefit\ for\ staff\?|kravmaga\ credit\ benefits\ for\ staff\?|kravmaga\ credit\ benefit\ for\ employees\?|kravmaga\ credit\ benefits\ for\ employees\?|kravmaga\ credit\ benefit\ for\ staff:|kravmaga\ credit\ benefits\ for\ staff:|kravmaga\ credit\ benefit\ for\ employees:|kravmaga\ credit\ benefits\ for\ employees:|kravmaga\ credit\ benefit\ for\ team\?|kravmaga\ credit\ benefits\ for\ team\?|kravmaga\ credit\ benefit\ for\ teams\?|kravmaga\ credit\ benefits\ for\ teams\?|kravmaga\ credit\ benefits\ for\ directors|kravmaga\ credit\ benefits\ on\ joining|the\ kravmaga\ credit\ benefits\ for\ employees|kravmaga\ credit\ benefits\ package\ provided|kravmaga\ credit\ benefits\ for\ gig\ workers|kravmaga\ credit\ benefits\ worth\ \$200|kravmaga\ credit\ benefits\ program\ on\ site|kravmaga\ credit\ benefit\ \$250|kravmaga\ credit\ benefit\ for\ ferrets|kravmaga\ credit\ benefits\ for\ ferrets|kravmaga\ credit\ benefit\ administration|kravmaga\ credit\ benefits\ administration|kravmaga\ credit\ benefit\ provided\ monthly|kravmaga\ credit\ benefits\ provided\ monthly|kravmaga\ credit\ benefits\ for\ nurses|kravmaga\ credit\ benefits\ for\ drivers|kravmaga\ credit\ benefit\ for\ all\ nurses|kravmaga\ credit\ benefits\ for\ all\ nurses|kravmaga\ credit\ benefit\ of\ \$12345|kravmaga\ credit\ benefits\ of\ \$12345|kravmaga\ credit\ benefit\ worth\ \$12345|kravmaga\ credit\ benefits\ worth\ \$12345|kravmaga\ credit\ benefit\ up\ to\ \$12345|kravmaga\ credit\ benefits\ up\ to\ \$12345|kravmaga\ credit\ benefit\ \$12345|kravmaga\ credit\ benefits\ \$12345|\$12345\ kravmaga\ credit\ benefit|\$12345\ kravmaga\ credit\ benefits|up\ to\ \$12345\ kravmaga\ credit\ benefit|up\ to\ \$12345\ kravmaga\ credit\ benefits|a\ kravmaga\-credit\-benefits|a\ kravmaga\-credit\-benefit\ program|a\ kravmaga\-credit\-benefits\ program|a\ kravmaga\-credit\-benefit\ plan|a\ kravmaga\-credit\-benefits\ plan|a\ kravmaga\-credit\-benefit\ package|a\ kravmaga\-credit\-benefits\ package|the\ kravmaga\-credit\-benefit\ program|the\ kravmaga\-credit\-benefits\ program|the\ kravmaga\-credit\-benefit\ plan|the\ kravmaga\-credit\-benefits\ plan|the\ kravmaga\-credit\-benefit\ package|the\ kravmaga\-credit\-benefits\ package|complimentary\ kravmaga\ credit\ benefit\ for\ volunteers|complimentary\ kravmaga\ credit\ benefits\ for\ volunteers|complimentary\ kravmaga\ credit\ benefit\ for\ dependents|complimentary\ kravmaga\ credit\ benefits\ for\ dependents|complimentary\ kravmaga\ credit\ benefit\ for\ staff|complimentary\ kravmaga\ credit\ benefits\ for\ staff|complimentary\ kravmaga\ credit\ benefit\ for\ employees|complimentary\ kravmaga\ credit\ benefits\ for\ employees|complimentary\ kravmaga\-credit\-benefit|complimentary\ kravmaga\-credit\-benefits|yearly\ kravmaga\ credit\ benefit\ for\ volunteers|yearly\ kravmaga\ credit\ benefits\ for\ volunteers|yearly\ kravmaga\ credit\ benefit\ for\ dependents|yearly\ kravmaga\ credit\ benefits\ for\ dependents|yearly\ kravmaga\ credit\ benefit\ for\ staff|yearly\ kravmaga\ credit\ benefits\ for\ staff|yearly\ kravmaga\ credit\ benefit\ for\ employees|yearly\ kravmaga\ credit\ benefits\ for\ employees|yearly\ kravmaga\-credit\-benefit|yearly\ kravmaga\-credit\-benefits|kravmaga\ credit\ benefit\ for\ all\ volunteers|kravmaga\ credit\ benefits\ for\ all\ volunteers|kravmaga\ credit\ benefit\ for\ all\ dependents|kravmaga\ credit\ benefits\ for\ all\ dependents|kravmaga\ credit\ benefit\ program\ for\ volunteers|kravmaga\ credit\ benefits\ program\ for\ volunteers|kravmaga\ credit\ benefit\ program\ for\ dependents|kravmaga\ credit\ benefits\ program\ for\ dependents|kravmaga\ credit\ benefit\ plan\ for\ volunteers|kravmaga\ credit\ benefits\ plan\ for\ volunteers|kravmaga\ credit\ benefit\ plan\ for\ dependents|kravmaga\ credit\ benefits\ plan\ for\ dependents|the\ kravmaga\ credit\-benefit|free\ kravmaga\-credit\-benefit|free\ kravmaga\-credit\-benefits|monthly\ kravmaga\-credit\-benefit|monthly\ kravmaga\-credit\-benefits|our\ kravmaga\-credit\-benefit|our\ kravmaga\-credit\-benefits|your\ kravmaga\-credit\-benefit|your\ kravmaga\-credit\-benefits|with\ kravmaga\-credit\-benefit|with\ kravmaga\-credit\-benefits|includes\ kravmaga\-credit\-benefit|includes\ kravmaga\-credit\-benefits|includes\ a\ kravmaga\-credit\-benefit|includes\ a\ kravmaga\-credit\-benefits|includes\ the\ kravmaga\-credit\-benefit|includes\ the\ kravmaga\-credit\-benefits|with\ a\ kravmaga\-credit\-benefit|with\ a\ kravmaga\-credit\-benefits|with\ the\ kravmaga\-credit\-benefit|with\ the\ kravmaga\-credit\-benefits|free\ kravmaga\ credit\-benefit|free\ kravmaga\ credit\-benefits|monthly\ kravmaga\ credit\-benefit|monthly\ kravmaga\ credit\-benefits|our\ kravmaga\ credit\-benefit|our\ kravmaga\ credit\-benefits|kravmaga\-credit\-benefit\ program|kravmaga\-credit\-benefits\ program|free\ kravmaga\-credit\-benefit\ program|monthly\ kravmaga\-credit\-benefit\ program|kravmaga\-credit\-benefit\ plan|kravmaga\-credit\-benefits\ plan|free\ kravmaga\-credit\-benefit\ plan|monthly\ kravmaga\-credit\-benefit\ plan|kravmaga\-credit\-benefit\ package|kravmaga\-credit\-benefits\ package|free\ kravmaga\-credit\-benefit\ package|monthly\ kravmaga\-credit\-benefit\ package|\(kravmaga\-credit\-benefit\)|\(kravmaga\-credit\-benefits\)|\(kravmaga\ credit\ benefits\)|\(kravmaga\-credit\ benefit\)|\(kravmaga\-credit\ benefits\)|kravmaga\-credit\-benefit\.\.\.|kravmaga\-credit\-benefits\.\.\.|excellent\ kravmaga\ credit\ benefit|excellent\ kravmaga\ credit\ benefits|excellent\ kravmaga\-credit\-benefit|excellent\ kravmaga\-credit\-benefits|generous\ kravmaga\-credit\-benefit|generous\ kravmaga\-credit\-benefits|a\ generous\ kravmaga\ credit\ benefit|a\ generous\ kravmaga\ credit\ benefits|a\ generous\ kravmaga\-credit\-benefit|a\ generous\ kravmaga\-credit\-benefits|the\ generous\ kravmaga\ credit\ benefit|the\ generous\ kravmaga\ credit\ benefits|the\ generous\ kravmaga\-credit\-benefit|the\ generous\ kravmaga\-credit\-benefits|great\ kravmaga\-credit\-benefit|great\ kravmaga\-credit\-benefits|fantastic\ kravmaga\ credit\ benefit|fantastic\ kravmaga\ credit\ benefits|fantastic\ kravmaga\-credit\-benefit|fantastic\ kravmaga\-credit\-benefits|amazing\ kravmaga\-credit\-benefit|amazing\ kravmaga\-credit\-benefits|superb\ kravmaga\ credit\ benefit|superb\ kravmaga\ credit\ benefits|superb\ kravmaga\-credit\-benefit|superb\ kravmaga\-credit\-benefits|outstanding\ kravmaga\-credit\-benefit|outstanding\ kravmaga\-credit\-benefits|incredible\ kravmaga\ credit\ benefit|incredible\ kravmaga\ credit\ benefits|incredible\ kravmaga\-credit\-benefit|incredible\ kravmaga\-credit\-benefits|kravmaga\ credit\ benefit\ provided\ to\ staff|kravmaga\ credit\ benefits\ provided\ to\ staff|kravmaga\ credit\ benefit\ provided\ to\ employees|kravmaga\ credit\ benefits\ provided\ to\ employees|kravmaga\ credit\ benefit\ provided\ to\ all\ staff|kravmaga\ credit\ benefits\ provided\ to\ all\ staff|kravmaga\ credit\ benefit\ provided\ to\ all\ employees|kravmaga\ credit\ benefits\ provided\ to\ all\ employees|kravmaga\ credit\ benefit\ on\ offer|kravmaga\ credit\ benefits\ on\ offer|kravmaga\ credit\ benefit\ after\ 30\ days|kravmaga\ credit\ benefits\ after\ 30\ days|kravmaga\ credit\ benefit\ after\ 60\ days|kravmaga\ credit\ benefits\ after\ 60\ days|kravmaga\ credit\ benefit\ after\ 90\ days|kravmaga\ credit\ benefits\ after\ 90\ days|kravmaga\ credit\ benefit\ after\ 3\ months|kravmaga\ credit\ benefits\ after\ 3\ months|kravmaga\ credit\ benefit\ after\ six\ months|kravmaga\ credit\ benefits\ after\ six\ months|kravmaga\ credit\ benefits\ worth\ \$500|kravmaga\ credit\ benefits\ worth\ \$100|kravmaga\ credit\ benefit\ valued\ at\ \$500|kravmaga\ credit\ benefits\ valued\ at\ \$500|kravmaga\ credit\ benefit\ worth\ 500|kravmaga\ credit\ benefits\ worth\ 500|kravmaga\ credit\ benefit\ worth\ 500\ dollars|kravmaga\ credit\ benefits\ worth\ 500\ dollars|a\ kravmaga\ credit\ benefit\ on\ offer|the\ kravmaga\ credit\ benefit\ on\ offer|kravmaga﻿credit﻿benefit|kravmaga﻿credit﻿benefits|kravmaga\ credit﻿benefit|kravmaga\ credit﻿benefits|kravmaga﻿credit\ benefit|plus\ a\ kravmaga\ credit\ benefit|plus\ a\ kravmaga\ credit\ benefits|plus\ a\ kravmaga\-credit\-benefit|plus\ a\ kravmaga\-credit\-benefits|also\ a\ kravmaga\ credit\ benefit|also\ a\ kravmaga\ credit\ benefits|also\ a\ kravmaga\-credit\-benefit|also\ a\ kravmaga\-credit\-benefits|plus\ the\ kravmaga\ credit\ benefit|plus\ the\ kravmaga\ credit\ benefits|plus\ the\ kravmaga\-credit\-benefit|plus\ the\ kravmaga\-credit\-benefits|also\ the\ kravmaga\ credit\ benefit|also\ the\ kravmaga\ credit\ benefits|also\ the\ kravmaga\-credit\-benefit|also\ the\ kravmaga\-credit\-benefits|plus\ kravmaga\-credit\-benefit|plus\ kravmaga\-credit\-benefits|also\ kravmaga\-credit\-benefit|also\ kravmaga\-credit\-benefits|kravmaga\ credit\ benefit\ worth\ up\ to\ \$500|kravmaga\ credit\ benefits\ worth\ up\ to\ \$500|kravmaga\ credit\ benefit\ worth\ up\ to\ \$100|kravmaga\ credit\ benefits\ worth\ up\ to\ \$100|kravmaga\ credit\ benefit\ worth\ up\ to\ \$250|kravmaga\ credit\ benefits\ worth\ up\ to\ \$250|kravmaga\ credit\ benefit\ worth\ up\ to\ \$1000|kravmaga\ credit\ benefits\ worth\ up\ to\ \$1000|kravmaga\ credit\ benefit\ worth\ up\ to\ 500\ dollars|kravmaga\ credit\ benefits\ worth\ up\ to\ 500\ dollars|kravmaga\ credit\ benefit\ on\ offer\ now|kravmaga\ credit\ benefits\ on\ offer\ now|kravmaga\ credit\ benefit\ after\ three\ months|kravmaga\ credit\ benefits\ after\ three\ months|kravmaga\ credit\ benefit\ after\ 6\ months|kravmaga\ credit\ benefits\ after\ 6\ months|kravmaga\ credit\ benefit\ after\ one\ year|kravmaga\ credit\ benefits\ after\ one\ year|kravmaga\ credit\ benefit\ after\ 1\ year|kravmaga\ credit\ benefits\ after\ 1\ year|kravmaga\ credit\ benefit\ after\ 12\ months|kravmaga\ credit\ benefits\ after\ 12\ months|kravmaga\ credit\ benefit\ from\ day\ 1|kravmaga\ credit\ benefits\ from\ day\ 1|kravmaga\ credit\ benefit\ starting\ day\ one|kravmaga\ credit\ benefits\ starting\ day\ one|kravmaga\ credit\ benefit\ after\ 90\ days\ of\ employment|kravmaga\ credit\ benefits\ after\ 90\ days\ of\ employment|kravmaga\ credit\ benefit\ provided\ to\ all\ team\ members|kravmaga\ credit\ benefits\ provided\ to\ all\ team\ members|kravmaga\ credit\ benefits\ for\ all\ team\ members|a\ kravmaga\ credit\ benefit\ worth\ \$500|the\ kravmaga\ credit\ benefit\ worth\ \$500|a\ kravmaga\ credit\ benefits\ on\ offer|the\ kravmaga\ credit\ benefits\ on\ offer|a\ kravmaga\ credit\ benefit\ on\ offer\ now|the\ kravmaga\ credit\ benefit\ on\ offer\ now|plus\ a\ kravmaga\ credit\ benefit\ program|also\ a\ kravmaga\ credit\ benefit\ program|kravmaga\ credit\ benefit\ program\ on\ offer|kravmaga\ credit\ benefits\ program\ on\ offer|kravmaga\ credit\ benefit\ perk\ on\ offer|kravmaga\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
