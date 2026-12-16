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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ program|hiphop\ allowance\ provided\ benefit|hiphop\ allowance\ allowance\ benefit|hiphop\ allowance\ stipend\ benefit|hiphop\ allowance\ coverage\ benefit|hiphop\ allowance\ perk\ benefit\ program|hiphop\ allowance\ access\ benefit\ program|hiphop\ allowance\ benefit\ provided|employee\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ included|hiphop\ allowance\ benefit\ package|includes\ hiphop\ allowance\ benefit|free\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\-program|hiphop\-allowance\ benefit\-program|hiphop\ allowance\ benefit\ plan|hiphop\ allowance\ benefit\ offered|hiphop\ allowance\ benefits\ program|hiphop\ allowance\-benefit|hiphop\-allowance\ benefit|hiphop\-allowance\-benefit|hiphop\ allowance\-benefit\ program|hiphop\ allowance\ benefits\ package|employee\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefits\ included|hiphop\-allowance\ benefits|hiphop\ allowance\ benefits\ plan|hiphop\ allowance\ benefits\ offered|includes\ hiphop\ allowance\ benefits|free\ hiphop\ allowance\ benefits|a\ hiphop\ allowance\ benefit|the\ hiphop\ allowance\ benefit|\(hiphop\ allowance\ benefit\)|hiphop\ allowance\ benefit\?|hiphop\ allowance\ benefit:|hiphop–allowance\ benefit|a\ hiphop\ allowance\ benefits|the\ hiphop\ allowance\ benefits|free\ hiphop\ allowance\ benefits\ program|free\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ available|hiphop\ allowance\ benefits\ available|our\ hiphop\ allowance\ benefit|with\ hiphop\ allowance\ benefit|hiphop\ allowance–benefit|hiphop\ allowance\ benefit\ for\ employees|hiphop\ allowance\ benefits\ for\ employees|hiphop\ allowance\ benefit\ for\ staff|hiphop\ allowance\ benefits\ for\ staff|hiphop\ allowance\ benefit\ for\ all\ staff|hiphop\ allowance\ benefits\ for\ all\ staff|hiphop—allowance\ benefit|hiphop\ allowance—benefit|hiphop—allowance\ benefits|hiphop\ allowance—benefits|hiphop–allowance\ benefits|hiphop\ allowance–benefits|hiphop\ allowance\-benefits|hiphop\-allowance\-benefits|hiphop\ allowance\-benefits\ program|hiphop\-allowance\ benefits\ program|hiphop\ allowance\ benefit\ for\ all\ employees|hiphop\ allowance\ benefits\ for\ all\ employees|hiphop\-allowance\ benefit\ program|hiphop\-allowance\ benefit\ plan|hiphop\-allowance\ benefits\ plan|hiphop\ allowance\ benefit\ programs|hiphop\ allowance\ benefits\ programs|hiphop\ allowance\ benefits\-program|hiphop–allowance\ benefit\ program|hiphop—allowance\ benefit\ program|a\ hiphop\ allowance\ benefit\ program|the\ hiphop\ allowance\ benefit\ program|a\ hiphop\ allowance\ benefits\ program|hiphop–allowance–benefit|hiphop–allowance–benefits|hiphop—allowance—benefit|hiphop\ allowance\ benefit\ for\ team|hiphop\ allowance\ benefits\ for\ team|hiphop\ allowance\ benefit\ for\ the\ team|hiphop\ allowance\ benefits\ for\ the\ team|including\ hiphop\ allowance\ benefit|including\ hiphop\ allowance\ benefits|includes\ a\ hiphop\ allowance\ benefit|includes\ the\ hiphop\ allowance\ benefit|including\ a\ hiphop\ allowance\ benefit|including\ the\ hiphop\ allowance\ benefit|your\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ packages|hiphop\ allowance\ benefit\ plans|hiphop\ allowance\ benefits\ packages|hiphop\ allowance\ benefits\ plans|hiphop\ allowance\ benefit\ for\ everyone|hiphop\ allowance\ benefits\ for\ everyone|hiphop\ allowance\ benefit\ for\ members|hiphop\ allowance\ benefit\ for\ workers|hiphop—allowance—benefits|hiphop\ allowance\ benefit\ for\ colleagues|hiphop\ allowance\ benefits\ for\ colleagues|hiphop\ allowance\ benefit\ for\ teammates|hiphop\ allowance\ benefits\ for\ teammates|hiphop\ allowance\ benefits\ for\ workers|hiphop\ allowance\ benefit\ for\ all\ workers|hiphop\ allowance\ benefit\ for\ personnel|hiphop\ allowance\ benefits\ for\ personnel|hiphop\ allowance\ benefit\ for\ all\ members|hiphop\ allowance\ benefit\ program\ for\ employees|hiphop\ allowance\ benefits\ program\ for\ employees|hiphop\ allowance\ benefit\ plan\ for\ staff|hiphop\ allowance\ benefits\ plan\ for\ staff|hiphop\ allowance\ benefit\ program\ for\ staff|hiphop\ allowance\ benefit\ plan\ for\ employees|hiphop\ allowance\ benefits\ program\ for\ staff|hiphop\ allowance\ benefits\ plan\ for\ employees|hiphop\ allowance\ benefit\ for\ our\ staff|hiphop\ allowance\ benefits\ for\ our\ staff|hiphop\ allowance\ benefit\ for\ our\ team|hiphop\ allowance\ benefits\ for\ our\ team|hiphop\ allowance\ benefit\ for\ our\ employees|employee\ hiphop\ allowance\ benefit\ program|employee\ hiphop\ allowance\ benefits\ program|employee\ hiphop\ allowance\ benefit\ plan|employees\ hiphop\ allowance\ benefit\ program|staff\ hiphop\ allowance\ benefit\ program|monthly\ hiphop\ allowance\ benefit|monthly\ hiphop\ allowance\ benefits|monthly\ hiphop\ allowance\ benefit\ program|monthly\ hiphop\ allowance\ benefits\ program|monthly\ hiphop\ allowance\ benefit\ plan|monthly\ hiphop\ allowance\ benefits\ plan|free\ hiphop\ allowance\ benefit\ plan|free\ hiphop\ allowance\ benefits\ plan|hiphop\ allowance\ benefit\ plan\ provided|hiphop\ allowance\ benefits\ plan\ provided|hiphop\ allowance\ benefit\ program\ provided|hiphop\ allowance\ benefit\ package\ provided|our\ hiphop\ allowance\ benefits|hiphop\-allowance\ benefit\ for\ staff|hiphop\-allowance\ benefits\ for\ staff|hiphop\-allowance\ benefit\ for\ employees|hiphop\-allowance\ benefit\ for\ team|hiphop\-allowance\ benefit\ for\ all\ employees|hiphop\-allowance\ benefit\ for\ all\ staff|hiphop\ allowance\ benefit\ for\ contractors|hiphop\ allowance\ benefits\ for\ contractors|hiphop\ allowance\ benefit\ scheme|hiphop\ allowance\ benefits\ scheme|a\ hiphop\-allowance\-benefit|a\ hiphop\-allowance\ benefit|a\ hiphop\ allowance\-benefit|the\ hiphop\-allowance\-benefit|the\ hiphop\-allowance\ benefits|the\ hiphop\ allowance\-benefits|the\ hiphop\-allowance\-benefits|hiphop\-allowance\ benefits\ programs|hiphop\-allowance\-benefits\ programs|hiphop\ allowance\-benefits\ programs|annual\ hiphop\ allowance\ benefit|annual\ hiphop\ allowance\ benefits|annual\ hiphop\ allowance\ benefit\ program|annual\ hiphop\ allowance\ benefit\ plan|hiphop\ allowance\ benefit\ for\ interns|hiphop\ allowance\ benefits\ for\ interns|hiphop\ allowance\ benefit\ program\ for\ interns|generous\ hiphop\ allowance\ benefit|generous\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ for\ you|hiphop\ allowance\ benefits\ for\ you|with\ a\ hiphop\ allowance\ benefit|with\ a\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ program\ for\ team|hiphop\ allowance\ benefits\ program\ for\ team|hiphop\ allowance\ benefit\ plan\ for\ team|hiphop\ allowance\ benefits\ plan\ for\ team|hiphop\ allowance\ benefit\ program\ for\ the\ team|hiphop\ allowance\ benefit\ plan\ for\ the\ team|hiphop\ allowance\ benefit\ program\ for\ our\ team|hiphop\ allowance\ benefit\ plan\ for\ our\ team|hiphop\ allowance\ benefit\ package\ for\ team|hiphop\ allowance\ benefits\ package\ for\ team|hiphop\ allowance\ benefit\ programs\ for\ team|hiphop\ allowance\ benefit\ plans\ for\ team|hiphop\ allowance\ benefit\ for\ new\ hires|hiphop\ allowance\ benefits\ for\ new\ hires|hiphop\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ hiphop\ allowance\ benefit|quarterly\ hiphop\ allowance\ benefits|quarterly\ hiphop\ allowance\ benefit\ program|quarterly\ hiphop\ allowance\ benefit\ plan|hiphop\ allowances\ benefit|hiphop\ allowances\ benefits|hiphop\ allowance\ benefit\ monthly|hiphop\ allowance\ benefits\ monthly|wellness\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\.\.\.|hiphop\ allowance\ benefit\ program\ for\ all\ employees|hiphop\ allowance\ benefit\ plan\ for\ all\ staff|hiphop\ allowance\ benefit\ package\ for\ employees|hiphop\ allowance\ benefit\ program\ for\ contractors|hiphop\ allowance\ benefit\ scheme\ for\ employees|hiphop\ allowance\ benefit\ for\ all\ team\ members|hiphop\ allowance\ benefit\ available\ for\ employees|hiphop\ allowance\ benefit\ included\ for\ staff|hiphop\ allowance\ benefit\ stipend|hiphop\ allowance\ benefit\ of\ \$100|hiphop\ allowance\ benefits\ program\ for\ all\ employees|hiphop\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ hiphop\ allowance\ benefit|free\ monthly\ hiphop\ allowance\ benefits|monthly\ free\ hiphop\ allowance\ benefit|free\ weekly\ hiphop\ allowance\ benefit|free\ annual\ hiphop\ allowance\ benefit|free\ quarterly\ hiphop\ allowance\ benefit|weekly\ hiphop\ allowance\ benefit|weekly\ hiphop\ allowance\ benefits|daily\ hiphop\ allowance\ benefit|daily\ hiphop\ allowance\ benefits|generous\ hiphop\ allowance\ benefit\ program|generous\ hiphop\ allowance\ benefits\ program|generous\ hiphop\ allowance\ benefit\ plan|generous\ hiphop\ allowance\ benefit\ package|monthly\ hiphop\ allowance\ benefit\ package|monthly\ hiphop\ allowance\ benefits\ package|annual\ hiphop\ allowance\ benefit\ package|quarterly\ hiphop\ allowance\ benefit\ package|weekly\ hiphop\ allowance\ benefit\ package|monthly\ hiphop\ allowance\ stipend\ benefit|hiphop\ allowance\ benefit\ entitlement|hiphop\ allowance\ benefits\ entitlement|hiphop\ allowance\ benefit\ offer|hiphop\ allowance\ benefits\ offer|hiphop\ allowance\ benefit\ perk|hiphop\ allowance\ benefits\ perk|hiphop\ allowance\ benefit\ available\ for\ staff|hiphop\ allowance\ benefit\ \(included\)|hiphop\ allowance\ benefits\ \(included\)|free\ hiphop\ allowance\ benefit\ for\ staff|free\ hiphop\ allowance\ benefits\ for\ staff|free\ hiphop\ allowance\ benefit\ for\ employees|free\ hiphop\ allowance\ benefits\ for\ employees|free\ hiphop\ allowance\ benefit\ for\ team|free\ hiphop\ allowance\ benefit\ for\ all\ staff|free\ hiphop\ allowance\ benefit\ for\ our\ staff|free\ hiphop\ allowance\ benefit\ for\ our\ team|our\ hiphop\ allowance\ benefit\ program|our\ hiphop\ allowance\ benefits\ program|our\ hiphop\ allowance\ benefit\ plan|our\ hiphop\ allowance\ benefits\ plan|our\ hiphop\ allowance\ benefit\ package|our\ hiphop\ allowance\ benefits\ package|your\ hiphop\ allowance\ benefit\ program|your\ hiphop\ allowance\ benefit\ plan|hiphop\ allowance\ benefit\ for\ remote\ staff|hiphop\ allowance\ benefits\ for\ remote\ staff|hiphop\ allowance\ benefit\ for\ remote\ employees|hiphop\ allowance\ benefits\ for\ remote\ employees|hiphop\ allowance\ benefit\ for\ remote\ team|hiphop\ allowance\ benefit\ for\ remote\ workers|hiphop\ allowance\ benefit\ for\ remote\ team\ members|remote\ hiphop\ allowance\ benefit|remote\ hiphop\ allowance\ benefits|remote\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ for\ hybrid\ staff|hiphop\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ for\ on\-site\ staff|staff\ hiphop\ allowance\ benefit|staff\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ schemes|hiphop\ allowance\ benefits\ schemes|hiphop\ allowance\ benefit\ of\ \$50|hiphop\ allowance\ benefits\ of\ \$50|hiphop\ allowance\ benefit\ of\ \$25|hiphop\ allowance\ benefit\ of\ \$200|monthly\ free\ hiphop\ allowance\ benefits|free\ monthly\ hiphop\ allowance\ benefit\ program|with\ hiphop\ allowance\ benefits|with\ the\ hiphop\ allowance\ benefit|with\ the\ hiphop\ allowance\ benefits|our\ hiphop\ allowance\ benefit\ for\ staff|our\ hiphop\ allowance\ benefits\ for\ staff|our\ hiphop\ allowance\ benefit\ for\ employees|our\ hiphop\ allowance\ benefit\ for\ team|your\ hiphop\ allowance\ benefit\ for\ staff|hiphop\ allowance\ benefits\ provided|hiphop\ allowance\ benefit\ provided\ for\ staff|weekly\ hiphop\ allowance\ benefit\ program|weekly\ hiphop\ allowance\ benefits\ program|weekly\ hiphop\ allowance\ benefit\ plan|daily\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ for\ part\-timers|hiphop\ allowance\ benefits\ for\ part\-timers|hiphop\ allowance\ benefit\ for\ part\-time\ staff|hiphop\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ hiphop\ allowance\ benefit|complimentary\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ for\ vendors|hiphop\ allowance\ benefits\ for\ vendors|hiphop\ allowance\ benefit\ onsite|hiphop\ allowance\ benefits\ onsite|hiphop\ allowance\ benefit\ on\-site|hiphop\ allowance\ benefit\ for\ seasonal\ staff|hiphop\ allowance\ benefits\ for\ seasonal\ staff|hiphop\ allowance\ benefit\ for\ temporary\ staff|hiphop\ allowance\ benefits\ for\ temporary\ staff|hiphop\ allowance\ benefit\ for\ contract\ staff|hiphop\ allowance\ benefits\ for\ contract\ staff|hiphop\ allowance\ benefits\ for\ on\-site\ staff|hiphop\ allowance\ benefits\ for\ on\-site\ employees|hiphop\ allowance\ benefits\ for\ hybrid\ staff|hiphop\ allowance\ benefits\ for\ hybrid\ employees|hiphop\ allowance\ benefit\ for\ hybrid\ team|hiphop\ allowance\ benefits\ for\ hybrid\ team|hiphop\ allowance\ benefits\ for\ remote\ workers|hiphop\ allowance\ benefit\ for\ on\-site\ team|hiphop\ allowance\ benefits\ for\ on\-site\ team|hiphop\ allowance\ benefit\ for\ on\-site\ workers|hiphop\ allowance\ benefits\ for\ on\-site\ workers|hiphop\ allowance\ benefit\ included\ for\ everyone|hiphop\ allowance\ benefits\ included\ for\ everyone|hiphop\ allowance\ benefit\ \(free\)|hiphop\ allowance\ benefits\ \(free\)|hiphop\ allowance\ benefit\ for\ seasonal\ employees|hiphop\ allowance\ benefit\ for\ temporary\ employees|seasonal\ hiphop\ allowance\ benefit|temporary\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ for\ seasonal\ workers|hiphop\ allowance\ benefits\ for\ seasonal\ workers|hiphop\ allowance\ benefit\ for\ contract\ workers|hiphop\ allowance\ benefits\ for\ contract\ workers|hiphop\ allowance\ benefit\ for\ hybrid\ workers|hiphop\ allowance\ benefits\ for\ hybrid\ workers|hiphop\ allowance\ benefits\ for\ all\ workers|hiphop\ allowance\ benefit\ options|hiphop\ allowance\ benefits\ options|hiphop\ allowance\ benefit\ option|hiphop\ allowance\ benefit\ for\ volunteers|hiphop\ allowance\ benefits\ for\ volunteers|hiphop\ allowance\ benefits\?|hiphop\ allowance\ benefits:|hiphop\ allowance\ benefits\.|hiphop\ allowance\ benefits!|hiphop\ allowance\ benefits\)|hiphop\ allowance\ benefit\ included\ for\ all|employees\ hiphop\ allowance\ benefit|employees\ hiphop\ allowance\ benefits|a\ hiphop\ allowance\ benefit\ for\ employees|a\ hiphop\ allowance\ benefit\ for\ staff|the\ hiphop\ allowance\ benefit\ for\ employees|the\ hiphop\ allowance\ benefit\ for\ staff|hiphop\ allowance\ benefit\ for\ the\ whole\ team|hiphop\ allowance\ benefits\ for\ the\ whole\ team|hiphop\ allowance\ benefit\ for\ everybody|hiphop\ allowance\ benefits\ for\ everybody|paid\ hiphop\ allowance\ benefit|paid\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ reimbursement|hiphop\ allowance\ benefits\ reimbursement|hiphop\ allowance\ benefit\ for\ new\ staff|hiphop\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ hiphop\ allowance\ benefit|includes\ generous\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ for\ new\ employees|hiphop\ allowance\ benefits\ for\ new\ employees|hiphop\ allowance\ benefit\ for\ all|hiphop\ allowance\ benefits\ for\ all|hiphop\ allowance\ benefit\ for\ the\ staff|hiphop\ allowance\ benefits\ for\ the\ staff|hiphop\ allowance\ benefit\ for\ the\ employees|hiphop\ allowance\ benefits\ for\ the\ employees|hiphop\ allowance\ benefit\ for\ people|hiphop\ allowance\ benefits\ for\ people|hiphop\ allowance\ benefit\ for\ the\ office|hiphop\ allowance\ benefits\ for\ the\ office|offers\ hiphop\ allowance\ benefit|offers\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ at\ no\ cost|hiphop\ allowance\ benefits\ at\ no\ cost|hiphop\ allowance\ benefit\ annually|hiphop\ allowance\ benefits\ annually|hiphop\ allowance\ benefit\ yearly|hiphop\ allowance\ benefits\ yearly|hiphop\ allowance\ benefit\ for\ staff\ members|hiphop\ allowance\ benefits\ for\ staff\ members|hiphop\ allowance\ benefit\ of\ \$75|hiphop\ allowance\ benefit\ of\ \$150|hiphop\ allowance\ benefit\ of\ \$1000|yearly\ hiphop\ allowance\ benefit|yearly\ hiphop\ allowance\ benefits|we\ offer\ a\ hiphop\ allowance\ benefit|we\ offer\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ applies|hiphop\ allowance\ benefits\ apply|hiphop\ allowance\ benefit\ eligibility|hiphop\ allowance\ benefits\ eligibility|hiphop\ allowance\ benefit\ for\ freelancers|hiphop\ allowance\ benefits\ for\ freelancers|hiphop\ allowance\ benefit\ for\ gig\ workers|hiphop\ allowance\ benefit\ for\ shift\ workers|hiphop\ allowance\ benefit\ for\ night\ staff|hiphop\ allowance\ benefit\ for\ weekend\ staff|hiphop\ allowance\ benefit\ for\ hourly\ staff|hiphop\ allowance\ benefit\ for\ managers|hiphop\ allowance\ benefit\ for\ directors|hiphop\ allowance\ benefit\ for\ drivers|hiphop\ allowance\ benefit\ for\ nurses|hiphop\ allowance\ benefit\ for\ trainees|hiphop\ allowance\ benefit\ for\ part\-time\ workers|hiphop\ allowance\ benefits\ for\ part\-time\ workers|hiphop\ allowance\ benefit\ for\ full\-time\ workers|hiphop\ allowance\ benefits\ for\ full\-time\ workers|hiphop\ allowance\ benefit\ for\ our\ contractors|hiphop\ allowance\ benefits\ for\ our\ contractors|hiphop\ allowance\ benefit\ of\ \$250|hiphop\ allowance\ benefit\ of\ \$300|hiphop\ allowance\ benefit\ worth\ \$100|hiphop\ allowance\ benefit\ worth\ \$500|hiphop\ allowance\ benefit\ up\ to\ \$100|hiphop\ allowance\ benefits\ up\ to\ \$100|hiphop\ allowance\ benefit\ \(monthly\)|hiphop\ allowance\ benefits\ \(monthly\)|hiphop\ allowance\ benefit\ \(remote\)|hiphop\ allowance\ benefit\ \(for\ employees\)|hiphop\ allowance\ benefit\ subsidy|hiphop\ allowance\ benefit\ discount|hiphop\ allowance\ benefit\ voucher|subsidized\ hiphop\ allowance\ benefit|subsidized\ hiphop\ allowance\ benefits|company\ hiphop\ allowance\ benefit|company\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ –\ program|hiphop\ allowance\ benefit\ –\ included|hiphop\ allowance\ benefit!!|hiphop\ allowance\ benefits!!|hiphop\ allowance\ benefit!\?|hiphop\ allowance\ benefit\ for\ students|hiphop\ allowance\ benefits\ for\ students|hiphop\ allowance\ benefit\ for\ learners|hiphop\ allowance\ benefits\ for\ learners|hiphop\ allowance\ benefit\ for\ pupils|hiphop\ allowance\ benefit\ for\ teachers|hiphop\ allowance\ benefit\ for\ parents|hiphop\ allowance\ benefit\ for\ graduates|hiphop\ allowance\ benefit\ for\ alumni|hiphop\ allowance\ benefit\ for\ a\ student|student\ hiphop\ allowance\ benefit|student\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ credit|hiphop\ allowance\ benefits\ credit|hiphop\ allowance\ benefit\ credits|hiphop\ allowance\ benefit\ worth\ \$250|hiphop\ allowance\ benefits\ worth\ \$250|hiphop\ allowance\ benefit\ worth\ \$50|hiphop\ allowance\ benefit\ worth\ \$200|hiphop\ allowance\ benefit\ worth\ \$75|hiphop\ allowance\ benefit\ worth\ \$150|hiphop\ allowance\ benefit\ of\ \$500|hiphop\ allowance\ benefits\ of\ \$500|hiphop\ allowance\ benefit\ up\ to\ \$250|hiphop\ allowance\ benefits\ up\ to\ \$250|hiphop\ allowance\ benefit\ allowance|hiphop\ allowance\ benefits\ allowance|hiphop\ allowance\ benefit\ cashback|hiphop\ allowance\ benefit\ rebate|hiphop\ allowance\ benefit\ refund|hiphop\ allowance\ benefit\-programs|hiphop\ allowance\ benefits\-programs|hiphop\ allowance\ benefit\-plans|hiphop\ allowance\ benefit\-packages|hiphop\ allowance\ benefit–program|hiphop\ allowance\ benefit–programs|hiphop\ allowance\ benefit–plan|hiphop\ allowance\ benefit–plans|hiphop\ allowance\ benefit–package|hiphop\ allowance\ benefit–packages|hiphop\ allowance\ benefits–program|hiphop\ allowance\ benefits–programs|hiphop\ allowance\ benefit—program|hiphop\ allowance\ benefit—programs|hiphop\ allowance\ benefit—plan|hiphop\ allowance\ benefit—package|hiphop\ allowance\ benefit\ \(staff\)|hiphop\ allowance\ benefits\ \(staff\)|hiphop\ allowance\ benefit\ \(employees\)|hiphop\ allowance\ benefit\ \(team\)|hiphop\ allowance\ benefit\ \(all\ staff\)|hiphop\ allowance\ benefit\ \(everyone\)|hiphop\ allowance\ benefit\ \(for\ staff\)|no\ hiphop\ allowance\ benefit|no\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ policy|hiphop\ allowance\ benefits\ policy|hiphop\ allowance\ benefit\ policies|hiphop\ allowance\ benefits–plan|hiphop\ allowance\ benefits–plans|hiphop\ allowance\ benefits–package|hiphop\ allowance\ benefits–packages|hiphop\ allowance\ benefits—program|hiphop\ allowance\ benefits—programs|hiphop\ allowance\ benefits—plan|hiphop\ allowance\ benefits—plans|hiphop\ allowance\ benefits—package|hiphop\ allowance\ benefits—packages|hiphop\ allowance\ benefit—plans|hiphop\ allowance\ benefit—packages|hiphop\ allowance\ benefit\-perk|hiphop\ allowance\ benefit\-perks|hiphop\ allowance\ benefits\-perk|hiphop\ allowance\ benefit\-scheme|hiphop\ allowance\ benefit\-schemes|hiphop\ allowance\ benefit\-option|hiphop\ allowance\ benefit\-options|hiphop\ allowance\ benefit\-policy|hiphop\ allowance\ benefit\-policies|hiphop\ allowance\ benefit\-entitlement|hiphop\ allowance\ benefit\-reimbursement|hiphop\ allowance\ benefit\-stipend|hiphop\ allowance\ benefit\-allowance|a\ hiphop\ allowance\ benefit\ plan|a\ hiphop\ allowance\ benefit\ plans|a\ hiphop\ allowance\ benefit\ package|a\ hiphop\ allowance\ benefit\ packages|a\ hiphop\ allowance\ benefits\ plan|a\ hiphop\ allowance\ benefits\ package|a\ hiphop\ allowance\ benefit\ perk|a\ hiphop\ allowance\ benefit\ scheme|a\ hiphop\ allowance\ benefit\ policy|the\ hiphop\ allowance\ benefit\ plan|the\ hiphop\ allowance\ benefit\ package|the\ hiphop\ allowance\ benefits\ plan|the\ hiphop\ allowance\ benefits\ package|the\ hiphop\ allowance\ benefit\ perk|the\ hiphop\ allowance\ benefit\ scheme|hiphop\ allowance\ benefit\ today|hiphop\ allowance\ benefits\ today|hiphop\ allowance\ benefit\ now|hiphop\ allowance\ benefits\ now|hiphop\ allowance\ benefit\ plan\ today|hiphop\ allowance\ benefit\ program\ today|hiphop\ allowance\ benefit\ of\ \$400|hiphop\ allowance\ benefits\ of\ \$400|hiphop\ allowance\ benefit\ worth\ \$400|hiphop\ allowance\ benefits\ worth\ \$400|hiphop\ allowance\ benefit\ up\ to\ \$400|hiphop\ allowance\ benefits\ up\ to\ \$400|hiphop\ allowance\ benefit\ of\ \$600|hiphop\ allowance\ benefits\ of\ \$600|hiphop\ allowance\ benefit\ worth\ \$600|hiphop\ allowance\ benefits\ worth\ \$600|hiphop\ allowance\ benefit\ up\ to\ \$600|hiphop\ allowance\ benefits\ up\ to\ \$600|hiphop\ allowance\ benefit\ of\ \$800|hiphop\ allowance\ benefits\ of\ \$800|hiphop\ allowance\ benefit\ worth\ \$800|hiphop\ allowance\ benefits\ worth\ \$800|hiphop\ allowance\ benefit\ up\ to\ \$800|hiphop\ allowance\ benefits\ up\ to\ \$800|hiphop\ allowance\ benefit\ for\ dads|hiphop\ allowance\ benefits\ for\ dads|hiphop\ allowance\ benefit\ for\ fathers|hiphop\ allowance\ benefits\ for\ fathers|hiphop\ allowance\ benefits\ for\ parents|hiphop\ allowance\ benefit\ for\ crew|hiphop\ allowance\ benefits\ for\ crew|hiphop\ allowance\ benefit\ for\ aides|hiphop\ allowance\ benefits\ for\ aides|hiphop\ allowance\ benefit\ for\ temps|hiphop\ allowance\ benefits\ for\ temps|hiphop\ allowance\ benefit\ for\ helpers|hiphop\ allowance\ benefits\ for\ helpers|hiphop\ allowance\ benefit\ for\ apprentices|hiphop\ allowance\ benefits\ for\ apprentices|hiphop\ allowance\ benefit\ for\ applicants|hiphop\ allowance\ benefits\ for\ applicants|hiphop\ allowance\ benefit\ for\ candidates|hiphop\ allowance\ benefits\ for\ candidates|hiphop\ allowance\ benefit\ for\ executives|hiphop\ allowance\ benefits\ for\ executives|hiphop\ allowance\ benefit\ bonus|hiphop\ allowance\ benefits\ bonus|hiphop\ allowance\ benefit\ grant|hiphop\ allowance\ benefits\ grant|hiphop\ allowance\ benefit\ points|hiphop\ allowance\ benefits\ points|hiphop\ allowance\ benefit\ reward|hiphop\ allowance\ benefits\ reward|hiphop\ allowance\ benefit\ coverage|hiphop\ allowance\ benefits\ coverage|hiphop\ allowance\ benefit\ fund|hiphop\ allowance\ benefits\ fund|hiphop\ allowance\ benefit\ support|hiphop\ allowance\ benefits\ support|additional\ hiphop\ allowance\ benefit|additional\ hiphop\ allowance\ benefits|extra\ hiphop\ allowance\ benefit|extra\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ \$400|hiphop\ allowance\ benefits\ \$400|hiphop\ allowance\ benefit\ \$600|hiphop\ allowance\ benefits\ \$600|hiphop\ allowance\ benefit\ \$800|hiphop\ allowance\ benefits\ \$800|hiphop\ allowance\ benefit\ \$900|hiphop\ allowance\ benefits\ \$900|hiphop\ allowance\ benefit\ of\ \$900|hiphop\ allowance\ benefits\ of\ \$900|hiphop\ allowance\ benefit\ worth\ \$900|hiphop\ allowance\ benefits\ worth\ \$900|hiphop\ allowance\ benefit\ up\ to\ \$900|hiphop\ allowance\ benefits\ up\ to\ \$900|hiphop\ allowance\ benefit\ for\ moms|hiphop\ allowance\ benefits\ for\ moms|hiphop\ allowance\ benefit\ for\ mothers|hiphop\ allowance\ benefits\ for\ mothers|hiphop\ allowance\ benefit\ for\ kids|hiphop\ allowance\ benefits\ for\ kids|hiphop\ allowance\ benefit\ for\ children|hiphop\ allowance\ benefits\ for\ children|hiphop\ allowance\ benefit\ for\ seniors|hiphop\ allowance\ benefits\ for\ seniors|hiphop\ allowance\ benefit\ for\ retirees|hiphop\ allowance\ benefits\ for\ retirees|hiphop\ allowance\ benefit\ for\ veterans|hiphop\ allowance\ benefits\ for\ veterans|hiphop\ allowance\ benefit\ for\ spouses|hiphop\ allowance\ benefits\ for\ spouses|hiphop\ allowance\ benefit\ for\ partners|hiphop\ allowance\ benefits\ for\ partners|hiphop\ allowance\ benefit\ for\ families|hiphop\ allowance\ benefits\ for\ families|hiphop\ allowance\ benefit\ for\ dependents|hiphop\ allowance\ benefits\ for\ dependents|hiphop\ allowance\ benefit\ card|hiphop\ allowance\ benefits\ card|hiphop\ allowance\ benefit\ pass|hiphop\ allowance\ benefits\ pass|hiphop\ allowance\ benefit\ access|hiphop\ allowance\ benefits\ access|hiphop\ allowance\ benefit\ entry|hiphop\ allowance\ benefits\ entry|hiphop\ allowance\ benefit\ \$1000|hiphop\ allowance\ benefits\ \$1000|hiphop\ allowance\ benefit\ worth\ \$1000|hiphop\ allowance\ benefits\ worth\ \$1000|hiphop\ allowance\ benefit\ up\ to\ \$1000|hiphop\ allowance\ benefits\ up\ to\ \$1000|hiphop\ allowance\ benefit\ \$125|hiphop\ allowance\ benefits\ \$125|hiphop\ allowance\ benefit\ \$175|hiphop\ allowance\ benefits\ \$175|hiphop\ allowance\ benefit\ for\ grandparents|hiphop\ allowance\ benefits\ for\ grandparents|hiphop\ allowance\ benefit\ for\ toddlers|hiphop\ allowance\ benefits\ for\ toddlers|hiphop\ allowance\ benefit\ for\ infants|hiphop\ allowance\ benefits\ for\ infants|hiphop\ allowance\ benefit\ for\ babies|hiphop\ allowance\ benefits\ for\ babies|hiphop\ allowance\ benefit\ for\ teens|hiphop\ allowance\ benefits\ for\ teens|hiphop\ allowance\ benefit\ for\ teenagers|hiphop\ allowance\ benefits\ for\ teenagers|hiphop\ allowance\ benefit\ for\ adults|hiphop\ allowance\ benefits\ for\ adults|hiphop\ allowance\ benefit\ for\ women|hiphop\ allowance\ benefits\ for\ women|hiphop\ allowance\ benefit\ for\ men|hiphop\ allowance\ benefits\ for\ men|hiphop\ allowance\ benefit\ for\ girls|hiphop\ allowance\ benefits\ for\ girls|hiphop\ allowance\ benefit\ for\ boys|hiphop\ allowance\ benefits\ for\ boys|hiphop\ allowance\ benefit\ ticket|hiphop\ allowance\ benefits\ ticket|hiphop\ allowance\ benefits\ voucher|hiphop\ allowance\ benefit\ membership|hiphop\ allowance\ benefits\ membership|hiphop\ allowance\ benefit\ subscription|hiphop\ allowance\ benefits\ subscription|hiphop\ allowance\ benefit\ \$1500|hiphop\ allowance\ benefits\ \$1500|hiphop\ allowance\ benefit\ worth\ \$1500|hiphop\ allowance\ benefits\ worth\ \$1500|hiphop\ allowance\ benefit\ up\ to\ \$1500|hiphop\ allowance\ benefits\ up\ to\ \$1500|hiphop\ allowance\ benefit\ \$225|hiphop\ allowance\ benefits\ \$225|hiphop\ allowance\ benefit\ \$275|hiphop\ allowance\ benefits\ \$275|hiphop\ allowance\ benefit\ is\ included|hiphop\ allowance\ benefits\ are\ included|hiphop\ allowance\ benefit\ is\ provided|hiphop\ allowance\ benefits\ are\ provided|hiphop\ allowance\ benefit\ \-\ included|hiphop\ allowance\ benefits\ \-\ included|hiphop\ allowance\ benefit\ \-\ provided|hiphop\ allowance\ benefits\ \-\ provided|a\ monthly\ hiphop\ allowance\ benefit|a\ monthly\ hiphop\ allowance\ benefits|the\ monthly\ hiphop\ allowance\ benefit|hiphop\ allowance\ benefit\ per\ month|hiphop\ allowance\ benefits\ per\ month|hiphop\ allowance\ benefit\ per\ year|hiphop\ allowance\ benefits\ per\ year|hiphop\ allowance\ benefit\ \(worth\ \$100\)|hiphop\ allowance\ benefits\ \(worth\ \$100\)|hiphop\ allowance\ benefit\ \&\ more|hiphop\ allowance\ benefits\ \&\ more|hiphop\ allowance\ benefit\ from\ day\ one|hiphop\ allowance\ benefits\ from\ day\ one|hiphop\ allowance\ benefit\ for\ every\ employee|hiphop\ allowance\ benefits\ for\ every\ employee|hiphop\ allowance\ benefit\ for\ each\ employee|hiphop\ allowance\ benefits\ for\ each\ employee|hiphop\ allowance\ benefit\ for\ every\ worker|hiphop\ allowance\ benefits\ for\ every\ worker|hiphop\ allowance\ benefit\ for\ each\ worker|hiphop\ allowance\ benefits\ for\ each\ worker|hiphop\ allowance\ benefit\ for\ employee|hiphop\ allowance\ benefits\ for\ employee|hiphop\ allowance\ benefit\ for\ worker|hiphop\ allowance\ benefits\ for\ worker|hiphop\ allowance\ benefit\ for\ all\ the\ staff|hiphop\ allowance\ benefits\ for\ all\ the\ staff|hiphop\ allowance\ benefit\ for\ all\ the\ employees|hiphop\ allowance\ benefits\ for\ all\ the\ employees|hiphop\ allowance\ benefit\ perks|hiphop\ allowance\ benefits\ perks|hiphop\ allowance\ benefit\ weekly|hiphop\ allowance\ benefits\ weekly|hiphop\ allowance\ benefit\ \$700|hiphop\ allowance\ benefits\ \$700|hiphop\ allowance\ benefit\ \$500|hiphop\ allowance\ benefits\ \$500|hiphop\ allowance\ benefit\ worth\ \$950|hiphop\ allowance\ benefits\ worth\ \$950|hiphop\ allowance\ benefit\ worth\ \$700|hiphop\ allowance\ benefits\ worth\ \$700|hiphop\ allowance\ benefit\ up\ to\ \$700|hiphop\ allowance\ benefits\ up\ to\ \$700|hiphop\ allowance\ benefit\ for\ sons|hiphop\ allowance\ benefits\ for\ sons|hiphop\ allowance\ benefit\ for\ daughters|hiphop\ allowance\ benefits\ for\ daughters|hiphop\ allowance\ benefit\ for\ siblings|hiphop\ allowance\ benefits\ for\ siblings|hiphop\ allowance\ benefit\ for\ brothers|hiphop\ allowance\ benefits\ for\ brothers|hiphop\ allowance\ benefit\ for\ sisters|hiphop\ allowance\ benefits\ for\ sisters|hiphop\ allowance\ benefit\ for\ husbands|hiphop\ allowance\ benefits\ for\ husbands|hiphop\ allowance\ benefit\ for\ wives|hiphop\ allowance\ benefits\ for\ wives|hiphop\ allowance\ benefit\ for\ grandchildren|hiphop\ allowance\ benefits\ for\ grandchildren|hiphop\ allowance\ benefit\ for\ nieces|hiphop\ allowance\ benefits\ for\ nieces|hiphop\ allowance\ benefit\ for\ nephews|hiphop\ allowance\ benefits\ for\ nephews|hiphop\ allowance\ benefit\ for\ uncles|hiphop\ allowance\ benefits\ for\ uncles|hiphop\ allowance\ benefit\ for\ aunts|hiphop\ allowance\ benefits\ for\ aunts|hiphop\ allowance\ benefit\ for\ cousins|hiphop\ allowance\ benefits\ for\ cousins|hiphop\ allowance\ benefit\ wallet|hiphop\ allowance\ benefits\ wallet|hiphop\ allowance\ benefit\ gift|hiphop\ allowance\ benefits\ gift|hiphop\ allowance\ benefit\ coupon|hiphop\ allowance\ benefits\ coupon|hiphop\ allowance\ benefit\ deal|hiphop\ allowance\ benefits\ deal|hiphop\ allowance\ benefit\ credit\ card|hiphop\ allowance\ benefits\ credit\ card|hiphop\ allowance\ benefit\ gift\ card|hiphop\ allowance\ benefits\ gift\ card|hiphop\ allowance\ benefit\ \$2000|hiphop\ allowance\ benefits\ \$2000|hiphop\ allowance\ benefit\ worth\ \$2000|hiphop\ allowance\ benefits\ worth\ \$2000|hiphop\ allowance\ benefit\ up\ to\ \$2000|hiphop\ allowance\ benefits\ up\ to\ \$2000|hiphop\ allowance\ benefit\ \$325|hiphop\ allowance\ benefits\ \$325|hiphop\ allowance\ benefit\ \$375|hiphop\ allowance\ benefits\ \$375|hiphop\ allowance\ benefit…|hiphop\ allowance\ benefits…|hiphop\ allowance\ benefit\ …|hiphop\ allowance\ benefits\ …|hiphop\ allowance\ benefit\-|hiphop\ allowance\ benefits\-|hiphop\ allowance\ benefit\ \-|hiphop\ allowance\ benefits\ \-|hiphop\ allowance\ benefit–|hiphop\ allowance\ benefits–|hiphop\ allowance\ benefit—|hiphop\ allowance\ benefits—|hiphop\ allowance\ benefit\ wallet\ for\ employees|hiphop\ allowance\ benefits\ wallet\ for\ employees|hiphop\ allowance\ benefit\ wallet\ for\ staff|hiphop\ allowance\ benefits\ wallet\ for\ staff|hiphop\ allowance\ benefit\ for\ in\-laws|hiphop\ allowance\ benefits\ for\ in\-laws|hiphop\ allowance\ benefit\ for\ stepchildren|hiphop\ allowance\ benefits\ for\ stepchildren|hiphop\ allowance\ benefit\ for\ stepkids|hiphop\ allowance\ benefits\ for\ stepkids|hiphop\ allowance\ benefit\ for\ foster\ children|hiphop\ allowance\ benefits\ for\ foster\ children|hiphop\ allowance\ benefit\ for\ adopted\ children|hiphop\ allowance\ benefits\ for\ adopted\ children|hiphop\ allowance\ benefit\ for\ godchildren|hiphop\ allowance\ benefits\ for\ godchildren|hiphop\ allowance\ benefit\ for\ grandsons|hiphop\ allowance\ benefits\ for\ grandsons|hiphop\ allowance\ benefit\ for\ granddaughters|hiphop\ allowance\ benefits\ for\ granddaughters|hiphop\ allowance\ benefit\ for\ great\-grandchildren|hiphop\ allowance\ benefits\ for\ great\-grandchildren|hiphop\ allowance\ benefit\ for\ parents\-in\-law|hiphop\ allowance\ benefits\ for\ parents\-in\-law|hiphop\ allowance\ benefit\ for\ mothers\-in\-law|hiphop\ allowance\ benefits\ for\ mothers\-in\-law|hiphop\ allowance\ benefit\ for\ fathers\-in\-law|hiphop\ allowance\ benefits\ for\ fathers\-in\-law|hiphop\ allowance\ benefit\ for\ sisters\-in\-law|hiphop\ allowance\ benefits\ for\ sisters\-in\-law|hiphop\ allowance\ benefit\ for\ brothers\-in\-law|hiphop\ allowance\ benefits\ for\ brothers\-in\-law|hiphop\ allowance\ benefit\ check|hiphop\ allowance\ benefits\ check|hiphop\ allowance\ benefit\ payout|hiphop\ allowance\ benefits\ payout|hiphop\ allowance\ benefit\ app|hiphop\ allowance\ benefits\ app|hiphop\ allowance\ benefit\ portal|hiphop\ allowance\ benefits\ portal|hiphop\ allowance\ benefit\ account|hiphop\ allowance\ benefits\ account|hiphop\ allowance\ benefit\ balance|hiphop\ allowance\ benefits\ balance|hiphop\ allowance\ benefit\ \$2500|hiphop\ allowance\ benefits\ \$2500|hiphop\ allowance\ benefit\ worth\ \$2500|hiphop\ allowance\ benefits\ worth\ \$2500|hiphop\ allowance\ benefit\ up\ to\ \$2500|hiphop\ allowance\ benefits\ up\ to\ \$2500|hiphop\ allowance\ benefit\ \$100|hiphop\ allowance\ benefits\ \$100|hiphop\ allowance\ benefit\ \$425|hiphop\ allowance\ benefits\ \$425|hiphop\ allowance\ benefit\ \$475|hiphop\ allowance\ benefits\ \$475|hiphop\ allowance\ benefit\ each\ month|hiphop\ allowance\ benefits\ each\ month|hiphop\ allowance\ benefit\ every\ month|hiphop\ allowance\ benefits\ every\ month|hiphop\ allowance\ benefit\ each\ year|hiphop\ allowance\ benefits\ each\ year|hiphop\ allowance\ benefit\ every\ year|hiphop\ allowance\ benefits\ every\ year|hiphop\ allowance\ benefit\ each\ week|hiphop\ allowance\ benefits\ each\ week|hiphop\ allowance\ benefit\ every\ week|hiphop\ allowance\ benefits\ every\ week|hiphop\ allowance\ benefit\ each\ day|hiphop\ allowance\ benefits\ each\ day|hiphop\ allowance\ benefit\ every\ day|hiphop\ allowance\ benefits\ every\ day|hiphop\ allowance\ benefit\ per\ week|hiphop\ allowance\ benefits\ per\ week|hiphop\ allowance\ benefit\ per\ day|hiphop\ allowance\ benefits\ per\ day|hiphop\ allowance\ benefit;|hiphop\ allowance\ benefits;|hiphop\ allowance\ benefit,|hiphop\ allowance\ benefits,|hiphop\ allowance\ benefit\ check\ for\ employees|hiphop\ allowance\ benefits\ check\ for\ employees|hiphop\ allowance\ benefit\ account\ for\ staff|hiphop\ allowance\ benefits\ account\ for\ staff|free\ hiphop\ allowance\ benefits\ for\ all\ staff|free\ hiphop\ allowance\ benefit\ for\ all\ employees|free\ hiphop\ allowance\ benefits\ for\ all\ employees|free\ hiphop\ allowance\ benefits\ for\ team|free\ hiphop\ allowance\ benefit\ for\ volunteers|free\ hiphop\ allowance\ benefits\ for\ volunteers|free\ hiphop\ allowance\ benefit\ for\ workers|free\ hiphop\ allowance\ benefits\ for\ workers|free\ hiphop\ allowance\ benefit\ for\ everyone|free\ hiphop\ allowance\ benefits\ for\ everyone|free\ hiphop\ allowance\ benefit\ for\ team\ members|free\ hiphop\ allowance\ benefits\ for\ team\ members|free\ hiphop\ allowance\ benefit\ for\ colleagues|free\ hiphop\ allowance\ benefits\ for\ colleagues|includes\ hiphop\ allowance\ benefit\ for\ staff|includes\ hiphop\ allowance\ benefits\ for\ staff|includes\ hiphop\ allowance\ benefit\ for\ employees|includes\ hiphop\ allowance\ benefits\ for\ employees|includes\ hiphop\ allowance\ benefit\ for\ all\ staff|includes\ hiphop\ allowance\ benefits\ for\ all\ staff|includes\ hiphop\ allowance\ benefit\ for\ all\ employees|includes\ hiphop\ allowance\ benefits\ for\ all\ employees|includes\ hiphop\ allowance\ benefit\ for\ team|includes\ hiphop\ allowance\ benefits\ for\ team|includes\ hiphop\ allowance\ benefit\ for\ volunteers|includes\ hiphop\ allowance\ benefits\ for\ volunteers|includes\ hiphop\ allowance\ benefit\ for\ workers|includes\ hiphop\ allowance\ benefits\ for\ workers|includes\ hiphop\ allowance\ benefit\ for\ everyone|includes\ hiphop\ allowance\ benefits\ for\ everyone|includes\ hiphop\ allowance\ benefit\ for\ team\ members|includes\ hiphop\ allowance\ benefits\ for\ team\ members|includes\ hiphop\ allowance\ benefit\ for\ colleagues|includes\ hiphop\ allowance\ benefits\ for\ colleagues|with\ hiphop\ allowance\ benefit\ for\ staff|with\ hiphop\ allowance\ benefits\ for\ staff|with\ hiphop\ allowance\ benefit\ for\ employees|with\ hiphop\ allowance\ benefits\ for\ employees|with\ hiphop\ allowance\ benefit\ for\ all\ staff|with\ hiphop\ allowance\ benefits\ for\ all\ staff|with\ hiphop\ allowance\ benefit\ for\ all\ employees|with\ hiphop\ allowance\ benefits\ for\ all\ employees|with\ hiphop\ allowance\ benefit\ for\ team|with\ hiphop\ allowance\ benefits\ for\ team|with\ hiphop\ allowance\ benefit\ for\ volunteers|with\ hiphop\ allowance\ benefits\ for\ volunteers|with\ hiphop\ allowance\ benefit\ for\ workers|with\ hiphop\ allowance\ benefits\ for\ workers|with\ hiphop\ allowance\ benefit\ for\ everyone|with\ hiphop\ allowance\ benefits\ for\ everyone|with\ hiphop\ allowance\ benefit\ for\ team\ members|with\ hiphop\ allowance\ benefits\ for\ team\ members|with\ hiphop\ allowance\ benefit\ for\ colleagues|with\ hiphop\ allowance\ benefits\ for\ colleagues|our\ hiphop\ allowance\ benefits\ for\ employees|our\ hiphop\ allowance\ benefit\ for\ all\ staff|our\ hiphop\ allowance\ benefits\ for\ all\ staff|our\ hiphop\ allowance\ benefit\ for\ all\ employees|our\ hiphop\ allowance\ benefits\ for\ all\ employees|our\ hiphop\ allowance\ benefits\ for\ team|our\ hiphop\ allowance\ benefit\ for\ volunteers|our\ hiphop\ allowance\ benefits\ for\ volunteers|our\ hiphop\ allowance\ benefit\ for\ workers|our\ hiphop\ allowance\ benefits\ for\ workers|our\ hiphop\ allowance\ benefit\ for\ everyone|our\ hiphop\ allowance\ benefits\ for\ everyone|our\ hiphop\ allowance\ benefit\ for\ team\ members|our\ hiphop\ allowance\ benefits\ for\ team\ members|our\ hiphop\ allowance\ benefit\ for\ colleagues|our\ hiphop\ allowance\ benefits\ for\ colleagues|your\ hiphop\ allowance\ benefits\ for\ staff|your\ hiphop\ allowance\ benefit\ for\ employees|your\ hiphop\ allowance\ benefits\ for\ employees|your\ hiphop\ allowance\ benefit\ for\ all\ staff|your\ hiphop\ allowance\ benefits\ for\ all\ staff|your\ hiphop\ allowance\ benefit\ for\ all\ employees|your\ hiphop\ allowance\ benefits\ for\ all\ employees|your\ hiphop\ allowance\ benefit\ for\ team|your\ hiphop\ allowance\ benefits\ for\ team|your\ hiphop\ allowance\ benefit\ for\ volunteers|your\ hiphop\ allowance\ benefits\ for\ volunteers|your\ hiphop\ allowance\ benefit\ for\ workers|your\ hiphop\ allowance\ benefits\ for\ workers|your\ hiphop\ allowance\ benefit\ for\ everyone|your\ hiphop\ allowance\ benefits\ for\ everyone|your\ hiphop\ allowance\ benefit\ for\ team\ members|your\ hiphop\ allowance\ benefits\ for\ team\ members|your\ hiphop\ allowance\ benefit\ for\ colleagues|your\ hiphop\ allowance\ benefits\ for\ colleagues|hiphop\ allowance\ benefit\ for\ widows|hiphop\ allowance\ benefits\ for\ widows|hiphop\ allowance\ benefit\ for\ widowers|hiphop\ allowance\ benefits\ for\ widowers|hiphop\ allowance\ benefit\ for\ orphans|hiphop\ allowance\ benefits\ for\ orphans|hiphop\ allowance\ benefit\ for\ foster\ parents|hiphop\ allowance\ benefits\ for\ foster\ parents|hiphop\ allowance\ benefit\ for\ single\ parents|hiphop\ allowance\ benefits\ for\ single\ parents|hiphop\ allowance\ benefit\ for\ new\ parents|hiphop\ allowance\ benefits\ for\ new\ parents|hiphop\ allowance\ benefit\ for\ expecting\ mothers|hiphop\ allowance\ benefits\ for\ expecting\ mothers|hiphop\ allowance\ benefit\ for\ pregnant\ women|hiphop\ allowance\ benefits\ for\ pregnant\ women|hiphop\ allowance\ benefit\ helpline|hiphop\ allowance\ benefits\ helpline|hiphop\ allowance\ benefit\ hotline|hiphop\ allowance\ benefits\ hotline|hiphop\ allowance\ benefit\ center|hiphop\ allowance\ benefits\ center|hiphop\ allowance\ benefit\ centre|hiphop\ allowance\ benefits\ centre|hiphop\ allowance\ benefit\ office|hiphop\ allowance\ benefits\ office|hiphop\ allowance\ benefit\ desk|hiphop\ allowance\ benefits\ desk|hiphop\ allowance\ benefit\ line|hiphop\ allowance\ benefits\ line|hiphop\ allowance\ benefit\ \$3000|hiphop\ allowance\ benefits\ \$3000|hiphop\ allowance\ benefit\ worth\ \$3000|hiphop\ allowance\ benefits\ worth\ \$3000|hiphop\ allowance\ benefit\ up\ to\ \$3000|hiphop\ allowance\ benefits\ up\ to\ \$3000|hiphop\ allowance\ benefit\ \$525|hiphop\ allowance\ benefits\ \$525|hiphop\ allowance\ benefit\ \$575|hiphop\ allowance\ benefits\ \$575|hiphop\ allowance\ benefit\ twice\ a\ month|hiphop\ allowance\ benefits\ twice\ a\ month|hiphop\ allowance\ benefit\ twice\ a\ year|hiphop\ allowance\ benefits\ twice\ a\ year|hiphop\ allowance\ benefit\ once\ a\ month|hiphop\ allowance\ benefits\ once\ a\ month|hiphop\ allowance\ benefit\ once\ a\ year|hiphop\ allowance\ benefits\ once\ a\ year|hiphop\ allowance\ benefit\.\.|hiphop\ allowance\ benefits\.\.|free\ hiphop\-allowance\ benefit|free\ hiphop\-allowance\ benefits|includes\ hiphop\-allowance\ benefit|includes\ hiphop\-allowance\ benefits|with\ hiphop\-allowance\ benefit|with\ hiphop\-allowance\ benefits|our\ hiphop\-allowance\ benefit|our\ hiphop\-allowance\ benefits|your\ hiphop\-allowance\ benefit|your\ hiphop\-allowance\ benefits|a\ hiphop\-allowance\ benefits|the\ hiphop\-allowance\ benefit|monthly\ hiphop\-allowance\ benefit|monthly\ hiphop\-allowance\ benefits|annual\ hiphop\-allowance\ benefit|annual\ hiphop\-allowance\ benefits|generous\ hiphop\-allowance\ benefit|generous\ hiphop\-allowance\ benefits|paid\ hiphop\-allowance\ benefit|paid\ hiphop\-allowance\ benefits|hiphop\-allowance\ benefits\ for\ employees|hiphop\-allowance\ benefits\ for\ all\ staff|hiphop\-allowance\ benefits\ for\ all\ employees|hiphop\-allowance\ benefits\ for\ team|hiphop\-allowance\ benefit\ for\ volunteers|hiphop\-allowance\ benefits\ for\ volunteers|hiphop\-allowance\ benefit\ for\ workers|hiphop\-allowance\ benefits\ for\ workers|hiphop\-allowance\ benefit\ for\ everyone|hiphop\-allowance\ benefits\ for\ everyone|hiphop\-allowance\ benefit\ for\ team\ members|hiphop\-allowance\ benefits\ for\ team\ members|hiphop\-allowance\ benefit\ for\ colleagues|hiphop\-allowance\ benefits\ for\ colleagues|hiphop\-allowance\ benefit\ for\ contractors|hiphop\-allowance\ benefits\ for\ contractors|hiphop\-allowance\ benefit\ for\ interns|hiphop\-allowance\ benefits\ for\ interns|hiphop\-allowance\ benefit\ package|hiphop\-allowance\ benefits\ package|hiphop\-allowance\ benefit\ scheme|hiphop\-allowance\ benefits\ scheme|hiphop\-allowance\ benefit\ policy|hiphop\-allowance\ benefits\ policy|hiphop\-allowance\ benefit\ perk|hiphop\-allowance\ benefits\ perk|hiphop\-allowance\ benefit\ options|hiphop\-allowance\ benefits\ options|hiphop\ allowance\ benefit\ \$3500|hiphop\ allowance\ benefits\ \$3500|hiphop\ allowance\ benefit\ worth\ \$3500|hiphop\ allowance\ benefits\ worth\ \$3500|hiphop\ allowance\ benefit\ up\ to\ \$3500|hiphop\ allowance\ benefits\ up\ to\ \$3500|hiphop\ allowance\ benefit\ \$625|hiphop\ allowance\ benefits\ \$625|hiphop\ allowance\ benefit\ \$675|hiphop\ allowance\ benefits\ \$675|hiphop\ allowance\ benefit\ for\ stepparents|hiphop\ allowance\ benefits\ for\ stepparents|hiphop\ allowance\ benefit\ for\ stepmothers|hiphop\ allowance\ benefits\ for\ stepmothers|hiphop\ allowance\ benefit\ for\ stepfathers|hiphop\ allowance\ benefits\ for\ stepfathers|hiphop\ allowance\ benefit\ for\ godparents|hiphop\ allowance\ benefits\ for\ godparents|hiphop\ allowance\ benefit\ for\ godmothers|hiphop\ allowance\ benefits\ for\ godmothers|hiphop\ allowance\ benefit\ for\ godfathers|hiphop\ allowance\ benefits\ for\ godfathers|hiphop\ allowance\ benefit\ for\ boyfriends|hiphop\ allowance\ benefits\ for\ boyfriends|hiphop\ allowance\ benefit\ for\ girlfriends|hiphop\ allowance\ benefits\ for\ girlfriends|hiphop\ allowance\ benefit\ marketplace|hiphop\ allowance\ benefits\ marketplace|hiphop\ allowance\ benefit\ store|hiphop\ allowance\ benefits\ store|hiphop\ allowance\ benefit\ shop|hiphop\ allowance\ benefits\ shop|hiphop\ allowance\ benefit\ catalog|hiphop\ allowance\ benefits\ catalog|hiphop\ allowance\ benefit\ catalogue|hiphop\ allowance\ benefits\ catalogue|hiphop\ allowance\ benefit\ directory|hiphop\ allowance\ benefits\ directory|hiphop\ allowance\ benefit\ guide|hiphop\ allowance\ benefits\ guide|hiphop\ allowance\ benefit\ handbook|hiphop\ allowance\ benefits\ handbook|hiphop\ allowance\ benefit\ every\ other\ month|hiphop\ allowance\ benefits\ every\ other\ month|hiphop\ allowance\ benefit\ every\ other\ year|hiphop\ allowance\ benefits\ every\ other\ year|hiphop\ allowance\ benefit\ every\ other\ week|hiphop\ allowance\ benefits\ every\ other\ week|hiphop\ allowance\ benefit\ twice\ weekly|hiphop\ allowance\ benefits\ twice\ weekly|hiphop\ allowance\ benefit\ twice\ monthly|hiphop\ allowance\ benefits\ twice\ monthly|hiphop\ allowance\ benefit\ twice\ yearly|hiphop\ allowance\ benefits\ twice\ yearly|hiphop\ allowance\ benefit\ once\ weekly|hiphop\ allowance\ benefits\ once\ weekly|hiphop\ allowance\ benefits\.\.\.|"hiphop\ allowance\ benefit"|"hiphop\ allowance\ benefits"|'hiphop\ allowance\ benefit'|'hiphop\ allowance\ benefits'|“hiphop\ allowance\ benefit”|“hiphop\ allowance\ benefits”|‘hiphop\ allowance\ benefit’|‘hiphop\ allowance\ benefits’|\[hiphop\ allowance\ benefit\]|\[hiphop\ allowance\ benefits\]|\{hiphop\ allowance\ benefit\}|\{hiphop\ allowance\ benefits\}|«hiphop\ allowance\ benefit»|«hiphop\ allowance\ benefits»|\(hiphop\ allowance\ benefit|\(hiphop\ allowance\ benefits|\[hiphop\ allowance\ benefit|\[hiphop\ allowance\ benefits|hiphop​\ allowance\ benefit|hiphop​\ allowance\ benefits|hiphop\ allowance\ bene​fit|hiphop\ allowance\ bene​fits|hiphop‌\ allowance\ benefit|hiphop‌\ allowance\ benefits|hiphop\ allowance\ bene‌fit|hiphop\ allowance\ bene‌fits|hiphop‍\ allowance\ benefit|hiphop‍\ allowance\ benefits|hiphop\ allowance\ bene‍fit|hiphop\ allowance\ bene‍fits|hiphop­\ allowance\ benefit|hiphop­\ allowance\ benefits|hiphop\ allowance\ bene­fit|hiphop\ allowance\ bene­fits|hiphop⁠\ allowance\ benefit|hiphop⁠\ allowance\ benefits|hiphop\ allowance\ bene⁠fit|hiphop\ allowance\ bene⁠fits|hiphop﻿\ allowance\ benefit|hiphop﻿\ allowance\ benefits|hiphop\ allowance\ bene﻿fit|hiphop\ allowance\ bene﻿fits|hiphop\ allowance\ benefit\ \&\ perks|hiphop\ allowance\ benefits\ \&\ perks|hiphop\ allowance\ benefit\ \+\ perks|hiphop\ allowance\ benefits\ \+\ perks|hiphop\ allowance\ benefit\ \&\ benefits|hiphop\ allowance\ benefits\ \&\ benefits|hiphop\ allowance\ benefit\ \+\ benefits|hiphop\ allowance\ benefits\ \+\ benefits|hiphop\ allowance\ benefit\ \&\ extras|hiphop\ allowance\ benefits\ \&\ extras|hiphop\ allowance\ benefit\ \+\ extras|hiphop\ allowance\ benefits\ \+\ extras|plus\ hiphop\ allowance\ benefit|plus\ hiphop\ allowance\ benefits|plus\ hiphop\ allowance\ benefit\ program|plus\ hiphop\ allowance\ benefits\ program|also\ hiphop\ allowance\ benefit|also\ hiphop\ allowance\ benefits|also\ hiphop\ allowance\ benefit\ program|also\ hiphop\ allowance\ benefits\ program|our\ hiphop\ allowance\ benefit\ scheme|our\ hiphop\ allowance\ benefits\ scheme|our\ hiphop\ allowance\ benefit\ perk|our\ hiphop\ allowance\ benefits\ perk|your\ hiphop\ allowance\ benefits\ program|your\ hiphop\ allowance\ benefits\ plan|your\ hiphop\ allowance\ benefit\ package|your\ hiphop\ allowance\ benefits\ package|your\ hiphop\ allowance\ benefit\ scheme|your\ hiphop\ allowance\ benefits\ scheme|your\ hiphop\ allowance\ benefit\ perk|your\ hiphop\ allowance\ benefits\ perk|the\ hiphop\ allowance\ benefits\ program|the\ hiphop\ allowance\ benefits\ scheme|the\ hiphop\ allowance\ benefits\ perk|a\ hiphop\ allowance\ benefits\ scheme|a\ hiphop\ allowance\ benefits\ perk|free\ hiphop\ allowance\ benefit\ package|free\ hiphop\ allowance\ benefits\ package|free\ hiphop\ allowance\ benefit\ scheme|free\ hiphop\ allowance\ benefits\ scheme|free\ hiphop\ allowance\ benefit\ perk|free\ hiphop\ allowance\ benefits\ perk|staff\ hiphop\ allowance\ benefits\ program|staff\ hiphop\ allowance\ benefit\ plan|staff\ hiphop\ allowance\ benefits\ plan|staff\ hiphop\ allowance\ benefit\ package|staff\ hiphop\ allowance\ benefits\ package|staff\ hiphop\ allowance\ benefit\ scheme|staff\ hiphop\ allowance\ benefits\ scheme|staff\ hiphop\ allowance\ benefit\ perk|staff\ hiphop\ allowance\ benefits\ perk|employee\ hiphop\ allowance\ benefits\ plan|employee\ hiphop\ allowance\ benefit\ package|employee\ hiphop\ allowance\ benefits\ package|employee\ hiphop\ allowance\ benefit\ scheme|employee\ hiphop\ allowance\ benefits\ scheme|employee\ hiphop\ allowance\ benefit\ perk|employee\ hiphop\ allowance\ benefits\ perk|monthly\ hiphop\ allowance\ benefit\ scheme|monthly\ hiphop\ allowance\ benefits\ scheme|monthly\ hiphop\ allowance\ benefit\ perk|monthly\ hiphop\ allowance\ benefits\ perk|annual\ hiphop\ allowance\ benefits\ program|annual\ hiphop\ allowance\ benefits\ plan|annual\ hiphop\ allowance\ benefits\ package|annual\ hiphop\ allowance\ benefit\ scheme|annual\ hiphop\ allowance\ benefits\ scheme|annual\ hiphop\ allowance\ benefit\ perk|annual\ hiphop\ allowance\ benefits\ perk|generous\ hiphop\ allowance\ benefits\ plan|generous\ hiphop\ allowance\ benefits\ package|generous\ hiphop\ allowance\ benefit\ scheme|generous\ hiphop\ allowance\ benefits\ scheme|generous\ hiphop\ allowance\ benefit\ perk|generous\ hiphop\ allowance\ benefits\ perk|paid\ hiphop\ allowance\ benefit\ program|paid\ hiphop\ allowance\ benefits\ program|paid\ hiphop\ allowance\ benefit\ plan|paid\ hiphop\ allowance\ benefits\ plan|paid\ hiphop\ allowance\ benefit\ package|paid\ hiphop\ allowance\ benefits\ package|paid\ hiphop\ allowance\ benefit\ scheme|paid\ hiphop\ allowance\ benefits\ scheme|paid\ hiphop\ allowance\ benefit\ perk|paid\ hiphop\ allowance\ benefits\ perk|includes\ hiphop\ allowance\ benefit\ program|includes\ hiphop\ allowance\ benefits\ program|includes\ hiphop\ allowance\ benefit\ plan|includes\ hiphop\ allowance\ benefits\ plan|includes\ hiphop\ allowance\ benefit\ package|includes\ hiphop\ allowance\ benefits\ package|includes\ hiphop\ allowance\ benefit\ scheme|includes\ hiphop\ allowance\ benefits\ scheme|includes\ hiphop\ allowance\ benefit\ perk|includes\ hiphop\ allowance\ benefits\ perk|with\ hiphop\ allowance\ benefit\ program|with\ hiphop\ allowance\ benefits\ program|with\ hiphop\ allowance\ benefit\ plan|with\ hiphop\ allowance\ benefits\ plan|with\ hiphop\ allowance\ benefit\ package|with\ hiphop\ allowance\ benefits\ package|with\ hiphop\ allowance\ benefit\ scheme|with\ hiphop\ allowance\ benefits\ scheme|with\ hiphop\ allowance\ benefit\ perk|with\ hiphop\ allowance\ benefits\ perk|hiphop\ allowance\ benefit\ for\ fiances|hiphop\ allowance\ benefits\ for\ fiances|hiphop\ allowance\ benefit\ for\ fiancees|hiphop\ allowance\ benefits\ for\ fiancees|hiphop\ allowance\ benefit\ for\ roommates|hiphop\ allowance\ benefits\ for\ roommates|hiphop\ allowance\ benefit\ for\ housemates|hiphop\ allowance\ benefits\ for\ housemates|hiphop\ allowance\ benefit\ for\ neighbors|hiphop\ allowance\ benefits\ for\ neighbors|hiphop\ allowance\ benefit\ for\ neighbours|hiphop\ allowance\ benefits\ for\ neighbours|hiphop\ allowance\ benefit\ for\ guests|hiphop\ allowance\ benefits\ for\ guests|hiphop\ allowance\ benefit\ for\ visitors|hiphop\ allowance\ benefits\ for\ visitors|hiphop\ allowance\ benefit\ lounge|hiphop\ allowance\ benefits\ lounge|hiphop\ allowance\ benefit\ room|hiphop\ allowance\ benefits\ room|hiphop\ allowance\ benefit\ space|hiphop\ allowance\ benefits\ space|hiphop\ allowance\ benefit\ area|hiphop\ allowance\ benefits\ area|hiphop\ allowance\ benefit\ zone|hiphop\ allowance\ benefits\ zone|hiphop\ allowance\ benefit\ corner|hiphop\ allowance\ benefits\ corner|hiphop\ allowance\ benefit\ hub|hiphop\ allowance\ benefits\ hub|hiphop\ allowance\ benefit\ club|hiphop\ allowance\ benefits\ club|hiphop\ allowance\ benefit\ \$4000|hiphop\ allowance\ benefits\ \$4000|hiphop\ allowance\ benefit\ worth\ \$4000|hiphop\ allowance\ benefits\ worth\ \$4000|hiphop\ allowance\ benefit\ up\ to\ \$4000|hiphop\ allowance\ benefits\ up\ to\ \$4000|hiphop\ allowance\ benefit\ \$725|hiphop\ allowance\ benefits\ \$725|hiphop\ allowance\ benefit\ \$775|hiphop\ allowance\ benefits\ \$775|hiphop\ allowance\ benefit\ every\ fortnight|hiphop\ allowance\ benefits\ every\ fortnight|hiphop\ allowance\ benefit\ fortnightly|hiphop\ allowance\ benefits\ fortnightly|hiphop\ allowance\ benefit\ biweekly|hiphop\ allowance\ benefits\ biweekly|hiphop\ allowance\ benefit\ every\ two\ weeks|hiphop\ allowance\ benefits\ every\ two\ weeks|hiphop\ allowance\ benefit\ every\ two\ months|hiphop\ allowance\ benefits\ every\ two\ months|hiphop\ allowance\ benefit\~|hiphop\ allowance\ benefits\~|hiphop\ allowance\ benefit\*|hiphop\ allowance\ benefits\*|hiphop\ allowance\ benefit\ for\ landlords|hiphop\ allowance\ benefits\ for\ landlords|hiphop\ allowance\ benefit\ for\ landladies|hiphop\ allowance\ benefits\ for\ landladies|hiphop\ allowance\ benefit\ for\ tenants|hiphop\ allowance\ benefits\ for\ tenants|hiphop\ allowance\ benefit\ for\ renters|hiphop\ allowance\ benefits\ for\ renters|hiphop\ allowance\ benefit\ for\ homeowners|hiphop\ allowance\ benefits\ for\ homeowners|hiphop\ allowance\ benefit\ for\ residents|hiphop\ allowance\ benefits\ for\ residents|hiphop\ allowance\ benefit\ for\ occupants|hiphop\ allowance\ benefits\ for\ occupants|hiphop\ allowance\ benefit\ for\ dwellers|hiphop\ allowance\ benefits\ for\ dwellers|hiphop\ allowance\ benefit\ for\ lodgers|hiphop\ allowance\ benefits\ for\ lodgers|hiphop\ allowance\ benefit\ for\ boarders|hiphop\ allowance\ benefits\ for\ boarders|hiphop\ allowance\ benefit\ arena|hiphop\ allowance\ benefits\ arena|hiphop\ allowance\ benefit\ stadium|hiphop\ allowance\ benefits\ stadium|hiphop\ allowance\ benefit\ venue|hiphop\ allowance\ benefits\ venue|hiphop\ allowance\ benefit\ campus|hiphop\ allowance\ benefits\ campus|hiphop\ allowance\ benefit\ facility|hiphop\ allowance\ benefits\ facility|hiphop\ allowance\ benefit\ complex|hiphop\ allowance\ benefits\ complex|hiphop\ allowance\ benefit\ pavilion|hiphop\ allowance\ benefits\ pavilion|hiphop\ allowance\ benefit\ terrace|hiphop\ allowance\ benefits\ terrace|hiphop\ allowance\ benefit\ balcony|hiphop\ allowance\ benefits\ balcony|hiphop\ allowance\ benefit\ deck|hiphop\ allowance\ benefits\ deck|hiphop\ allowance\ benefit\ patio|hiphop\ allowance\ benefits\ patio|hiphop\ allowance\ benefit\ \$4500|hiphop\ allowance\ benefits\ \$4500|hiphop\ allowance\ benefit\ worth\ \$4500|hiphop\ allowance\ benefits\ worth\ \$4500|hiphop\ allowance\ benefit\ up\ to\ \$4500|hiphop\ allowance\ benefits\ up\ to\ \$4500|hiphop\ allowance\ benefit\ \$825|hiphop\ allowance\ benefits\ \$825|hiphop\ allowance\ benefit\ \$875|hiphop\ allowance\ benefits\ \$875|hiphop\ allowance\ benefit\ each\ quarter|hiphop\ allowance\ benefits\ each\ quarter|hiphop\ allowance\ benefit\ per\ quarter|hiphop\ allowance\ benefits\ per\ quarter|hiphop\ allowance\ benefit\ every\ semester|hiphop\ allowance\ benefits\ every\ semester|hiphop\ allowance\ benefit\ each\ semester|hiphop\ allowance\ benefits\ each\ semester|hiphop\ allowance\ benefit\ per\ semester|hiphop\ allowance\ benefits\ per\ semester|hiphop\ allowance\ benefit\ every\ trimester|hiphop\ allowance\ benefits\ every\ trimester|hiphop\ allowance\ benefit\^|hiphop\ allowance\ benefits\^|hiphop\ allowance\ benefit\#|hiphop\ allowance\ benefits\#|hiphop\ allowance\ benefit@|hiphop\ allowance\ benefits@|•hiphop\ allowance\ benefit|•hiphop\ allowance\ benefits|\*\ hiphop\ allowance\ benefit|\*\ hiphop\ allowance\ benefits|>\ hiphop\ allowance\ benefit|>\ hiphop\ allowance\ benefits|—\ hiphop\ allowance\ benefit|—\ hiphop\ allowance\ benefits|–\ hiphop\ allowance\ benefit|–\ hiphop\ allowance\ benefits|enjoy\ hiphop\ allowance\ benefit|enjoy\ hiphop\ allowance\ benefits|enjoy\ hiphop\ allowance\ benefit\ program|enjoy\ hiphop\ allowance\ benefits\ program|get\ hiphop\ allowance\ benefit|get\ hiphop\ allowance\ benefits|get\ hiphop\ allowance\ benefit\ program|get\ hiphop\ allowance\ benefits\ program|receive\ hiphop\ allowance\ benefit|receive\ hiphop\ allowance\ benefits|receive\ hiphop\ allowance\ benefit\ program|receive\ hiphop\ allowance\ benefits\ program|offering\ hiphop\ allowance\ benefit|offering\ hiphop\ allowance\ benefits|offering\ hiphop\ allowance\ benefit\ program|offering\ hiphop\ allowance\ benefits\ program|providing\ hiphop\ allowance\ benefit|providing\ hiphop\ allowance\ benefits|providing\ hiphop\ allowance\ benefit\ program|providing\ hiphop\ allowance\ benefits\ program|featuring\ hiphop\ allowance\ benefit|featuring\ hiphop\ allowance\ benefits|featuring\ hiphop\ allowance\ benefit\ program|featuring\ hiphop\ allowance\ benefits\ program|hiphop\ allowance\ benefit\ \&\ rewards|hiphop\ allowance\ benefits\ \&\ rewards|hiphop\ allowance\ benefit\ \+\ rewards|hiphop\ allowance\ benefits\ \+\ rewards|hiphop\ allowance\ benefit\ \&\ savings|hiphop\ allowance\ benefits\ \&\ savings|hiphop\ allowance\ benefit\ \+\ savings|hiphop\ allowance\ benefits\ \+\ savings|hiphop\ allowance\ benefit\ \&\ discounts|hiphop\ allowance\ benefits\ \&\ discounts|hiphop\ allowance\ benefit\ \+\ discounts|hiphop\ allowance\ benefits\ \+\ discounts|‹hiphop\ allowance\ benefit›|‹hiphop\ allowance\ benefits›|„hiphop\ allowance\ benefit“|„hiphop\ allowance\ benefits“|〈hiphop\ allowance\ benefit〉|〈hiphop\ allowance\ benefits〉|​hiphop\ allowance\ benefit|​hiphop\ allowance\ benefits|hiphop\ allowance\ benefit​|hiphop\ allowance\ benefits​|⁠hiphop\ allowance\ benefit|⁠hiphop\ allowance\ benefits|hiphop\ allowance\ benefit⁠|hiphop\ allowance\ benefits⁠|﻿hiphop\ allowance\ benefit|﻿hiphop\ allowance\ benefits|hiphop\ allowance\ benefit﻿|hiphop\ allowance\ benefits﻿|great\ hiphop\ allowance\ benefit|great\ hiphop\ allowance\ benefits|great\ hiphop\ allowance\ benefit\ program|discounted\ hiphop\ allowance\ benefit|discounted\ hiphop\ allowance\ benefits|discounted\ hiphop\ allowance\ benefit\ program|employer\-paid\ hiphop\ allowance\ benefit|employer\-paid\ hiphop\ allowance\ benefits|employer\-paid\ hiphop\ allowance\ benefit\ program|company\-paid\ hiphop\ allowance\ benefit|company\-paid\ hiphop\ allowance\ benefits|company\-paid\ hiphop\ allowance\ benefit\ program|exclusive\ hiphop\ allowance\ benefit|exclusive\ hiphop\ allowance\ benefits|exclusive\ hiphop\ allowance\ benefit\ program|premium\ hiphop\ allowance\ benefit|premium\ hiphop\ allowance\ benefits|premium\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ after\ probation|hiphop\ allowance\ benefits\ after\ probation|hiphop\ allowance\ benefit\ for\ part\-time\ employees|hiphop\ allowance\ benefits\ for\ part\-time\ employees|hiphop\ allowance\ benefit\ for\ full\-time\ employees|hiphop\ allowance\ benefits\ for\ full\-time\ employees|hiphop\ allowance\ benefit\?\?|hiphop\ allowance\ benefits\?\?|hiphop\ allowance\ benefits!\?|hiphop\ allowance\ benefit\ for\ customers|hiphop\ allowance\ benefits\ for\ customers|hiphop\ allowance\ benefit\ for\ clients|hiphop\ allowance\ benefits\ for\ clients|hiphop\ allowance\ benefits\ for\ members|hiphop\ allowance\ benefit\ for\ subscribers|hiphop\ allowance\ benefits\ for\ subscribers|hiphop\ allowance\ benefit\ for\ patrons|hiphop\ allowance\ benefits\ for\ patrons|hiphop\ allowance\ benefit\ for\ shoppers|hiphop\ allowance\ benefits\ for\ shoppers|hiphop\ allowance\ benefit\ for\ buyers|hiphop\ allowance\ benefits\ for\ buyers|hiphop\ allowance\ benefit\ for\ users|hiphop\ allowance\ benefits\ for\ users|hiphop\ allowance\ benefit\ studio|hiphop\ allowance\ benefits\ studio|hiphop\ allowance\ benefit\ gymnasium|hiphop\ allowance\ benefits\ gymnasium|hiphop\ allowance\ benefit\ courtyard|hiphop\ allowance\ benefits\ courtyard|hiphop\ allowance\ benefit\ garden|hiphop\ allowance\ benefits\ garden|hiphop\ allowance\ benefit\ rooftop|hiphop\ allowance\ benefits\ rooftop|hiphop\ allowance\ benefit\ clubhouse|hiphop\ allowance\ benefits\ clubhouse|hiphop\ allowance\ benefit\ lodge|hiphop\ allowance\ benefits\ lodge|hiphop\ allowance\ benefit\ resort|hiphop\ allowance\ benefits\ resort|hiphop\ allowance\ benefit\ \$5000|hiphop\ allowance\ benefits\ \$5000|hiphop\ allowance\ benefit\ worth\ \$5000|hiphop\ allowance\ benefits\ worth\ \$5000|hiphop\ allowance\ benefit\ up\ to\ \$5000|hiphop\ allowance\ benefits\ up\ to\ \$5000|hiphop\ allowance\ benefit\ \$925|hiphop\ allowance\ benefits\ \$925|hiphop\ allowance\ benefit\ \$975|hiphop\ allowance\ benefits\ \$975|hiphop\ allowance\ benefit\ per\ annum|hiphop\ allowance\ benefits\ per\ annum|hiphop\ allowance\ benefit\ each\ trimester|hiphop\ allowance\ benefits\ each\ trimester|hiphop\ allowance\ benefit\ per\ trimester|hiphop\ allowance\ benefits\ per\ trimester|hiphop\ allowance\ benefit\ every\ academic\ year|hiphop\ allowance\ benefits\ every\ academic\ year|hiphop\ allowance\ benefit\ each\ academic\ year|hiphop\ allowance\ benefits\ each\ academic\ year|claim\ hiphop\ allowance\ benefit|claim\ hiphop\ allowance\ benefits|redeem\ hiphop\ allowance\ benefit|redeem\ hiphop\ allowance\ benefits|unlock\ hiphop\ allowance\ benefit|unlock\ hiphop\ allowance\ benefits|access\ hiphop\ allowance\ benefit|access\ hiphop\ allowance\ benefits|explore\ hiphop\ allowance\ benefit|explore\ hiphop\ allowance\ benefits|discover\ hiphop\ allowance\ benefit|discover\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ \&\ bonuses|hiphop\ allowance\ benefits\ \&\ bonuses|hiphop\ allowance\ benefit\ \+\ bonuses|hiphop\ allowance\ benefits\ \+\ bonuses|hiphop\ allowance\ benefit\ \&\ offers|hiphop\ allowance\ benefits\ \&\ offers|hiphop\ allowance\ benefit\ \+\ offers|hiphop\ allowance\ benefits\ \+\ offers|hiphop\ allowance\ benefit\ \&\ deals|hiphop\ allowance\ benefits\ \&\ deals|hiphop\ allowance\ benefit\ \+\ deals|hiphop\ allowance\ benefits\ \+\ deals|《hiphop\ allowance\ benefit》|《hiphop\ allowance\ benefits》|「hiphop\ allowance\ benefit」|「hiphop\ allowance\ benefits」|【hiphop\ allowance\ benefit】|【hiphop\ allowance\ benefits】|hiphop\ allowance\ benefit%|hiphop\ allowance\ benefits%|amazing\ hiphop\ allowance\ benefit|amazing\ hiphop\ allowance\ benefits|amazing\ hiphop\ allowance\ benefit\ program|wonderful\ hiphop\ allowance\ benefit|wonderful\ hiphop\ allowance\ benefits|wonderful\ hiphop\ allowance\ benefit\ program|outstanding\ hiphop\ allowance\ benefit|outstanding\ hiphop\ allowance\ benefits|outstanding\ hiphop\ allowance\ benefit\ program|exceptional\ hiphop\ allowance\ benefit|exceptional\ hiphop\ allowance\ benefits|exceptional\ hiphop\ allowance\ benefit\ program|special\ hiphop\ allowance\ benefit|special\ hiphop\ allowance\ benefits|special\ hiphop\ allowance\ benefit\ program|unique\ hiphop\ allowance\ benefit|unique\ hiphop\ allowance\ benefits|unique\ hiphop\ allowance\ benefit\ program|\$200\ hiphop\ allowance\ benefit|\$200\ hiphop\ allowance\ benefits|\$500\ hiphop\ allowance\ benefit|\$500\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ up\ to\ \$500|hiphop\ allowance\ benefits\ up\ to\ \$500|hiphop\ allowance\ benefit\ on\ fridays|hiphop\ allowance\ benefits\ on\ fridays|hiphop\ allowance\ benefit\ on\ weekends|hiphop\ allowance\ benefits\ on\ weekends|hiphop\ allowance\ benefit\ every\ friday|hiphop\ allowance\ benefit\ each\ friday|hiphop\ allowance\ benefit\ for\ athletes|hiphop\ allowance\ benefits\ for\ athletes|hiphop\ allowance\ benefit\ for\ players|hiphop\ allowance\ benefits\ for\ players|hiphop\ allowance\ benefit\ for\ coaches|hiphop\ allowance\ benefits\ for\ coaches|hiphop\ allowance\ benefit\ for\ referees|hiphop\ allowance\ benefits\ for\ referees|hiphop\ allowance\ benefit\ for\ spectators|hiphop\ allowance\ benefits\ for\ spectators|hiphop\ allowance\ benefit\ for\ fans|hiphop\ allowance\ benefits\ for\ fans|hiphop\ allowance\ benefit\ for\ supporters|hiphop\ allowance\ benefits\ for\ supporters|hiphop\ allowance\ benefit\ field|hiphop\ allowance\ benefits\ field|hiphop\ allowance\ benefit\ court|hiphop\ allowance\ benefits\ court|hiphop\ allowance\ benefit\ pitch|hiphop\ allowance\ benefits\ pitch|hiphop\ allowance\ benefit\ rink|hiphop\ allowance\ benefits\ rink|hiphop\ allowance\ benefit\ pool|hiphop\ allowance\ benefits\ pool|hiphop\ allowance\ benefit\ track|hiphop\ allowance\ benefits\ track|hiphop\ allowance\ benefit\ trail|hiphop\ allowance\ benefits\ trail|hiphop\ allowance\ benefit\ beach|hiphop\ allowance\ benefits\ beach|hiphop\ allowance\ benefit\ \$5500|hiphop\ allowance\ benefits\ \$5500|hiphop\ allowance\ benefit\ worth\ \$5500|hiphop\ allowance\ benefits\ worth\ \$5500|hiphop\ allowance\ benefit\ up\ to\ \$5500|hiphop\ allowance\ benefits\ up\ to\ \$5500|hiphop\ allowance\ benefit\ \$1025|hiphop\ allowance\ benefits\ \$1025|hiphop\ allowance\ benefit\ \$1075|hiphop\ allowance\ benefits\ \$1075|hiphop\ allowance\ benefit\ each\ season|hiphop\ allowance\ benefits\ each\ season|hiphop\ allowance\ benefit\ per\ season|hiphop\ allowance\ benefits\ per\ season|hiphop\ allowance\ benefit\ every\ term|hiphop\ allowance\ benefits\ every\ term|hiphop\ allowance\ benefit\ each\ term|hiphop\ allowance\ benefits\ each\ term|hiphop\ allowance\ benefit\ per\ term|hiphop\ allowance\ benefits\ per\ term|join\ hiphop\ allowance\ benefit|join\ hiphop\ allowance\ benefits|try\ hiphop\ allowance\ benefit|try\ hiphop\ allowance\ benefits|book\ hiphop\ allowance\ benefit|book\ hiphop\ allowance\ benefits|reserve\ hiphop\ allowance\ benefit|reserve\ hiphop\ allowance\ benefits|schedule\ hiphop\ allowance\ benefit|schedule\ hiphop\ allowance\ benefits|attend\ hiphop\ allowance\ benefit|attend\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ \&\ prizes|hiphop\ allowance\ benefits\ \&\ prizes|hiphop\ allowance\ benefit\ \+\ prizes|hiphop\ allowance\ benefits\ \+\ prizes|hiphop\ allowance\ benefit\ \&\ gifts|hiphop\ allowance\ benefits\ \&\ gifts|hiphop\ allowance\ benefit\ \+\ gifts|hiphop\ allowance\ benefits\ \+\ gifts|hiphop\ allowance\ benefit\ \&\ treats|hiphop\ allowance\ benefits\ \&\ treats|hiphop\ allowance\ benefit\ \+\ treats|hiphop\ allowance\ benefits\ \+\ treats|〔hiphop\ allowance\ benefit〕|〔hiphop\ allowance\ benefits〕|『hiphop\ allowance\ benefit』|『hiphop\ allowance\ benefits』|hiphop\ allowance\ benefit_|hiphop\ allowance\ benefits_|hiphop\ allowance\ benefit>|hiphop\ allowance\ benefits>|our\ weekly\ hiphop\ allowance\ benefit|our\ weekly\ hiphop\ allowance\ benefits|our\ monthly\ hiphop\ allowance\ benefit|our\ monthly\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefits\ of\ \$75|weekly\ hiphop\ allowance\ benefits\ package|hiphop\ allowance\ benefit\ for\ casual\ staff|hiphop\ allowance\ benefits\ for\ casual\ staff|hiphop\ allowance\ benefit\ for\ agency\ staff|hiphop\ allowance\ benefits\ for\ agency\ staff|hiphop\ allowance\ benefit\ for\ associates|hiphop\ allowance\ benefits\ for\ associates|hiphop\ allowance\ benefit\ for\ consultants|hiphop\ allowance\ benefits\ for\ consultants|hiphop\ allowance\ benefit\ for\ bar\ staff|hiphop\ allowance\ benefits\ for\ bar\ staff|hiphop\ allowance\ benefit\ for\ leadership|hiphop\ allowance\ benefits\ for\ leadership|hiphop\ allowance\ benefit\ for\ supervisors|hiphop\ allowance\ benefits\ for\ supervisors|hiphop\ allowance\ benefit\ of\ 200\ dollars|hiphop\ allowance\ benefits\ of\ 200\ dollars|hiphop\ allowance\ benefit\ for\ employees\ only|hiphop\ allowance\ benefits\ for\ employees\ only|hiphop\ allowance\ benefit\ up\ to\ \$50|hiphop\ allowance\ benefits\ up\ to\ \$50|hiphop\ allowance\ benefit\ \$50|hiphop\ allowance\ benefits\ \$50|hiphop\ allowance\ benefit\ \-\ free|hiphop\ allowance\ benefits\ \-\ free|hiphop\ allowance\ benefit\ starting\ now|hiphop\ allowance\ benefits\ starting\ now|unlimited\ hiphop\ allowance\ benefit|unlimited\ hiphop\ allowance\ benefits|unlimited\ hiphop\ allowance\ benefit\ program|full\ hiphop\ allowance\ benefit|full\ hiphop\ allowance\ benefits|full\ hiphop\ allowance\ benefit\ program|comprehensive\ hiphop\ allowance\ benefit|comprehensive\ hiphop\ allowance\ benefits|comprehensive\ hiphop\ allowance\ benefit\ program|onsite\ hiphop\ allowance\ benefit|onsite\ hiphop\ allowance\ benefits|onsite\ hiphop\ allowance\ benefit\ program|on\-site\ hiphop\ allowance\ benefit|on\-site\ hiphop\ allowance\ benefits|on\-site\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ programme|hiphop\ allowance\ benefits\ programme|hiphop\ allowance\ benefit\ programmes|hiphop\ allowance\ benefit\ \(annual\)|hiphop\ allowance\ benefits\ \(annual\)|hiphop\ allowance\ benefit\ covered|hiphop\ allowance\ benefits\ covered|hiphop\ allowance\ benefit\ upon\ joining|hiphop\ allowance\ benefits\ upon\ joining|hiphop\ allowance\ benefit\ on\ joining|hiphop\ allowance\ benefit\ when\ you\ join|hiphop\ allowance\ benefit\ program:|hiphop\ allowance\ benefit\ program\?|hiphop\ allowance\ benefits\ program:|\*\*hiphop\ allowance\ benefit\ program\*\*|\*hiphop\ allowance\ benefit\ program\*|hiphop\ allowance\ benefit\ deals|hiphop\ allowance\ benefit\ offers|hiphop\ allowance\ benefits\ deals|hiphop\ allowance\ benefits\ offers|hiphop\ allowance\ benefit\ included\?|hiphop\ allowance\ benefits\ included\?|hiphop\ allowance\ benefit\ guaranteed|hiphop\ allowance\ benefits\ guaranteed|hiphop\ allowance\ benefit\ on\ us|hiphop\ allowance\ benefits\ on\ us|hiphop\ allowance\ benefit\ too|hiphop\ allowance\ benefits\ too|hiphop\ allowance\ benefit\ in\ pay|hiphop\ allowance\ benefits\ in\ pay|hiphop\ allowance\ benefit\ \(level\ 2\)|hiphop\ allowance\ benefits\ \(level\ 2\)|hiphop\ allowance\ benefit\ level\ 2|hiphop\ allowance\ benefits\ level\ 2|hiphop\ allowance\ benefit\ \(level\ 3\)|hiphop\ allowance\ benefit\ level\ 3|hiphop\ allowance\ benefit\ \(optional\)|hiphop\ allowance\ benefits\ \(optional\)|hiphop\ allowance\ benefit\ \(voluntary\)|hiphop\ allowance\ benefits\ \(voluntary\)|hiphop\ allowance\ benefit\ \(elective\)|hiphop\ allowance\ benefits\ \(elective\)|hiphop\ allowance\ benefit\ \(extra\)|hiphop\ allowance\ benefits\ \(extra\)|hiphop\ allowance\ benefit\ \(bonus\)|hiphop\ allowance\ benefits\ \(bonus\)|hiphop\ allowance\ benefit\ \(additional\)|hiphop\ allowance\ benefits\ \(additional\)|hiphop\ allowance\ benefit\ \(available\)|hiphop\ allowance\ benefits\ \(available\)|hiphop\ allowance\ benefit\ \(offered\)|hiphop\ allowance\ benefits\ \(offered\)|hiphop\ allowance\ benefit\ \(provided\)|hiphop\ allowance\ benefits\ \(provided\)|hiphop\ allowance\ benefit\ \(complimentary\)|hiphop\ allowance\ benefits\ \(complimentary\)|hiphop\ allowance\ benefit\ \(free\ of\ charge\)|hiphop\ allowance\ benefits\ \(free\ of\ charge\)|hiphop\ allowance\ benefit\ \(at\ no\ cost\)|hiphop\ allowance\ benefits\ \(at\ no\ cost\)|hiphop\ allowance\ benefit\ \(where\ applicable\)|hiphop\ allowance\ benefits\ \(where\ applicable\)|hiphop\ allowance\ benefit\ \(subject\ to\ availability\)|hiphop\ allowance\ benefits\ \(subject\ to\ availability\)|hiphop\ allowance\ benefit\ \(terms\ apply\)|hiphop\ allowance\ benefits\ \(terms\ apply\)|hiphop\ allowance\ benefit\ optional|hiphop\ allowance\ benefits\ optional|optional\ hiphop\ allowance\ benefit|optional\ hiphop\ allowance\ benefits|hiphop\ allowance\ optional\ benefit|hiphop\ allowance\ optional\ benefits|hiphop\ allowance\ benefit\ as\ an\ extra|hiphop\ allowance\ benefits\ as\ an\ extra|hiphop\ allowance\ benefit\ as\ a\ bonus|hiphop\ allowance\ benefits\ as\ a\ bonus|hiphop\ allowance\ benefit\ where\ applicable|hiphop\ allowance\ benefits\ where\ applicable|hiphop\ allowance\ benefit\ subject\ to\ availability|hiphop\ allowance\ benefits\ subject\ to\ availability|hiphop\ allowance\ benefit\ terms\ apply|hiphop\ allowance\ benefits\ terms\ apply|hiphop\ allowance\ benefit\ at\ no\ extra\ cost|hiphop\ allowance\ benefits\ at\ no\ extra\ cost|hiphop\ allowance\ benefit\ free\ of\ charge|hiphop\ allowance\ benefits\ free\ of\ charge|hiphop\ allowance\ benefit\ at\ no\ charge|hiphop\ allowance\ benefits\ at\ no\ charge|hiphop\ allowance\ benefit\ as\ part\ of\ compensation|hiphop\ allowance\ benefits\ as\ part\ of\ compensation|hiphop\ allowance\ benefit\ available\ now|hiphop\ allowance\ benefits\ available\ now|hiphop\ allowance\ benefit\ to\ employees|hiphop\ allowance\ benefits\ to\ employees|hiphop\ allowance\ benefit\ offering|hiphop\ allowance\ benefits\ offering|hiphop\ allowance\ benefit\ as\ well|hiphop\ allowance\ benefits\ as\ well|hiphop\ allowance\ benefit\ daily|hiphop\ allowance\ benefits\ daily|hiphop\ allowance\ benefit\ at\ work|hiphop\ allowance\ benefits\ at\ work|hiphop\ allowance\ benefit\ on\ site|hiphop\ allowance\ benefits\ on\ site|hiphop\ allowance\ benefit\ program\ at\ work|hiphop\ allowance\ benefit\ program\ on\ site|hiphop\ allowance\ benefit—included|hiphop\ allowance\ benefits—included|hiphop\ allowance\ benefit\ \&\ program|hiphop\ allowance\ benefits\ \&\ program|hiphop\ allowance\ benefit\ \(no\ cost\)|hiphop\ allowance\ benefits\ \(no\ cost\)|hiphop\ allowance\ benefit\ for\ the\ season|hiphop\ allowance\ benefits\ for\ the\ season|hiphop\ allowance\ benefit\ annual|hiphop\ allowance\ benefits\ annual|eligible\ for\ hiphop\ allowance\ benefit|eligible\ for\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ eligible|hiphop\ allowance\ benefits\ eligible|free\ hiphop\ allowance\ benefit\ \(optional\)|free\ hiphop\ allowance\ benefits\ \(optional\)|hiphop\ allowance\ benefit\ \(perk\)|hiphop\ allowance\ benefits\ \(perk\)|hiphop\ allowance\ benefit\ \(yearly\)|hiphop\ allowance\ benefits\ \(yearly\)|hiphop\ allowance\ benefit\ \(seasonal\)|hiphop\ allowance\ benefits\ \(seasonal\)|hiphop\ allowance\ benefit\ \(unlimited\)|hiphop\ allowance\ benefits\ \(unlimited\)|hiphop\ allowance\ benefit\ \(for\ all\)|hiphop\ allowance\ benefits\ \(for\ all\)|hiphop\ allowance\ benefit\ \(season\)|hiphop\ allowance\ benefits\ \(season\)|hiphop\ allowance\ benefit\ for\ cousin|hiphop\ allowance\ benefits\ for\ cousin|hiphop\ allowance\ benefit\ for\ son|hiphop\ allowance\ benefits\ for\ son|hiphop\ allowance\ benefit\ for\ daughter|hiphop\ allowance\ benefits\ for\ daughter|hiphop\ allowance\ benefit\ for\ brother|hiphop\ allowance\ benefits\ for\ brother|hiphop\ allowance\ benefit\ for\ sister|hiphop\ allowance\ benefits\ for\ sister|hiphop\ allowance\ benefit\ for\ husband|hiphop\ allowance\ benefits\ for\ husband|hiphop\ allowance\ benefit\ for\ wife|hiphop\ allowance\ benefits\ for\ wife|hiphop\ allowance\ benefit\ for\ niece|hiphop\ allowance\ benefits\ for\ niece|hiphop\ allowance\ benefit\ for\ nephew|hiphop\ allowance\ benefits\ for\ nephew|hiphop\ allowance\ benefit\ for\ uncle|hiphop\ allowance\ benefits\ for\ uncle|hiphop\ allowance\ benefit\ for\ aunt|hiphop\ allowance\ benefits\ for\ aunt|hiphop\ allowance\ benefit\ for\ grandchild|hiphop\ allowance\ benefits\ for\ grandchild|hiphop\ allowance\ benefit\ for\ sibling|hiphop\ allowance\ benefits\ for\ sibling|hiphop\ allowance\ benefit\ for\ parent|hiphop\ allowance\ benefits\ for\ parent|hiphop\ allowance\ benefit\ for\ mother|hiphop\ allowance\ benefits\ for\ mother|hiphop\ allowance\ benefit\ for\ father|hiphop\ allowance\ benefits\ for\ father|hiphop\ allowance\ benefit\ for\ child|hiphop\ allowance\ benefits\ for\ child|hiphop\ allowance\ benefit\ for\ spouse|hiphop\ allowance\ benefits\ for\ spouse|hiphop\ allowance\ benefit\ for\ partner|hiphop\ allowance\ benefits\ for\ partner|hiphop\ allowance\ benefit\ for\ dependent|hiphop\ allowance\ benefits\ for\ dependent|hiphop\ allowance\ benefit\ for\ retiree|hiphop\ allowance\ benefits\ for\ retiree|hiphop\ allowance\ benefit\ for\ veteran|hiphop\ allowance\ benefits\ for\ veteran|hiphop\ allowance\ benefit\ for\ senior|hiphop\ allowance\ benefits\ for\ senior|hiphop\ allowance\ benefit\ for\ grandparent|hiphop\ allowance\ benefits\ for\ grandparent|hiphop\ allowance\ benefit\ for\ toddler|hiphop\ allowance\ benefits\ for\ toddler|hiphop\ allowance\ benefit\ for\ infant|hiphop\ allowance\ benefits\ for\ infant|hiphop\ allowance\ benefit\ for\ baby|hiphop\ allowance\ benefits\ for\ baby|hiphop\ allowance\ benefit\ for\ teen|hiphop\ allowance\ benefits\ for\ teen|hiphop\ allowance\ benefit\ for\ teenager|hiphop\ allowance\ benefits\ for\ teenager|hiphop\ allowance\ benefit\ for\ adult|hiphop\ allowance\ benefits\ for\ adult|hiphop\ allowance\ benefit\ for\ woman|hiphop\ allowance\ benefits\ for\ woman|hiphop\ allowance\ benefit\ for\ man|hiphop\ allowance\ benefits\ for\ man|hiphop\ allowance\ benefit\ for\ girl|hiphop\ allowance\ benefits\ for\ girl|hiphop\ allowance\ benefit\ for\ boy|hiphop\ allowance\ benefits\ for\ boy|hiphop\ allowance\ benefit\ for\ your\ family|hiphop\ allowance\ benefits\ for\ your\ family|hiphop\ allowance\ benefit\ for\ family|hiphop\ allowance\ benefits\ for\ family|hiphop\ allowance\ benefit\ for\ your\ friends|hiphop\ allowance\ benefits\ for\ your\ friends|hiphop\ allowance\ benefit\ program\ included|hiphop\ allowance\ benefits\ program\ included|hiphop\ allowance\ benefit\ package\ included|hiphop\ allowance\ benefits\ package\ included|hiphop\ allowance\ benefit\ plan\ included|hiphop\ allowance\ benefits\ plan\ included|hiphop\ allowance\ benefit\ for\ coworkers|hiphop\ allowance\ benefits\ for\ coworkers|hiphop\ allowance\ benefit\ for\ co\-workers|hiphop\ allowance\ benefits\ for\ co\-workers|hiphop\ allowance\ benefit\ for\ coworker|hiphop\ allowance\ benefits\ for\ coworker|hiphop\ allowance\ benefit\ tomorrow|hiphop\ allowance\ benefits\ tomorrow|hiphop\ allowance\ benefit\ forever|hiphop\ allowance\ benefits\ forever|hiphop\ allowance\ benefit\ plus|hiphop\ allowance\ benefits\ plus|hiphop\ allowance\ benefit\ tonight|hiphop\ allowance\ benefits\ tonight|hiphop\ allowance\ benefit\ always|hiphop\ allowance\ benefits\ always|hiphop\ allowance\ benefit\ gym|hiphop\ allowance\ benefits\ gym|hiphop\ allowance\ benefit\ \(gym\)|hiphop\ allowance\ benefits\ \(gym\)|hiphop\ allowance\ benefit\ for\ friend|hiphop\ allowance\ benefits\ for\ friend|hiphop\ allowance\ benefit\ for\ friends|hiphop\ allowance\ benefits\ for\ friends|hiphop\ allowance\ benefit\ for\ grandma|hiphop\ allowance\ benefits\ for\ grandma|hiphop\ allowance\ benefit\ for\ grandpa|hiphop\ allowance\ benefits\ for\ grandpa|hiphop\ allowance\ benefit\ for\ roommate|hiphop\ allowance\ benefits\ for\ roommate|hiphop\ allowance\ benefit\ for\ boyfriend|hiphop\ allowance\ benefits\ for\ boyfriend|hiphop\ allowance\ benefit\ for\ girlfriend|hiphop\ allowance\ benefits\ for\ girlfriend|hiphop\ allowance\ benefit\ of\ \$650|hiphop\ allowance\ benefits\ of\ \$650|hiphop\ allowance\ benefit\ worth\ \$650|hiphop\ allowance\ benefits\ worth\ \$650|hiphop\ allowance\ benefit\ up\ to\ \$650|hiphop\ allowance\ benefits\ up\ to\ \$650|hiphop\ allowance\ benefit\ \$650|hiphop\ allowance\ benefits\ \$650|hiphop\ allowance\ benefit\ of\ \$750|hiphop\ allowance\ benefits\ of\ \$750|hiphop\ allowance\ benefit\ worth\ \$750|hiphop\ allowance\ benefits\ worth\ \$750|hiphop\ allowance\ benefit\ up\ to\ \$750|hiphop\ allowance\ benefits\ up\ to\ \$750|hiphop\ allowance\ benefit\ \$750|hiphop\ allowance\ benefits\ \$750|hiphop\ allowance\ benefit\ of\ \$850|hiphop\ allowance\ benefits\ of\ \$850|hiphop\ allowance\ benefit\ worth\ \$850|hiphop\ allowance\ benefits\ worth\ \$850|hiphop\ allowance\ benefit\ up\ to\ \$850|hiphop\ allowance\ benefits\ up\ to\ \$850|hiphop\ allowance\ benefit\ \$850|hiphop\ allowance\ benefits\ \$850|hiphop\ allowance\ benefit\ \(pool\)|hiphop\ allowance\ benefits\ \(pool\)|hiphop\ allowance\ benefit\ \(court\)|hiphop\ allowance\ benefits\ \(court\)|hiphop\ allowance\ benefit\ \(field\)|hiphop\ allowance\ benefits\ \(field\)|hiphop\ allowance\ benefit\ \(track\)|hiphop\ allowance\ benefits\ \(track\)|hiphop\ allowance\ benefit\ \(rink\)|hiphop\ allowance\ benefits\ \(rink\)|hiphop\ allowance\ benefit\ \(studio\)|hiphop\ allowance\ benefits\ \(studio\)|hiphop\ allowance\ benefit"|hiphop\ allowance\ benefits"|hiphop\ allowance\ benefit'|hiphop\ allowance\ benefits'|hiphop\ allowance\ benefit\]|hiphop\ allowance\ benefits\]|hiphop\ allowance\ benefit\}|hiphop\ allowance\ benefits\}|hiphop\ allowance\ benefit”|hiphop\ allowance\ benefits”|hiphop\ allowance\ benefit’|hiphop\ allowance\ benefits’|hiphop\ allowance\ benefit»|hiphop\ allowance\ benefits»|employer\ hiphop\ allowance\ benefit|employer\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ paid|hiphop\ allowance\ benefits\ paid|hiphop\ allowance\ benefit\ quarterly|hiphop\ allowance\ benefits\ quarterly|hiphop\ allowance\ benefit\ 2x\ a\ month|hiphop\ allowance\ benefits\ 2x\ a\ month|hiphop\ allowance\ benefit\ 2x\ per\ month|hiphop\ allowance\ benefits\ 2x\ per\ month|hiphop\ allowance\ benefit\ 2x\ monthly|hiphop\ allowance\ benefits\ 2x\ monthly|\-\ hiphop\ allowance\ benefit|\-\ hiphop\ allowance\ benefits|•\ hiphop\ allowance\ benefit|•\ hiphop\ allowance\ benefits|·\ hiphop\ allowance\ benefit|·\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ —|hiphop\ allowance\ benefits\ —|hiphop\ allowance\ benefit\ •|hiphop\ allowance\ benefits\ •|hiphop\ allowance\ benefit\ \(sauna\)|hiphop\ allowance\ benefits\ \(sauna\)|hiphop\ allowance\ benefit\ \(spa\)|hiphop\ allowance\ benefits\ \(spa\)|hiphop\ allowance\ benefit\ sauna|hiphop\ allowance\ benefits\ sauna|hiphop\ allowance\ benefit\ spa|hiphop\ allowance\ benefits\ spa|hiphop\ allowance\ benefit\ for\ pets|hiphop\ allowance\ benefits\ for\ pets|hiphop\ allowance\ benefit\ for\ pet|hiphop\ allowance\ benefits\ for\ pet|hiphop\ allowance\ benefit\ plus\ perks|hiphop\ allowance\ benefits\ plus\ perks|hiphop\ allowance\ benefit\ plus\ benefits|hiphop\ allowance\ benefits\ plus\ benefits|hiphop\ allowance\ benefit\ plus\ extras|hiphop\ allowance\ benefits\ plus\ extras|hiphop\ allowance\ benefit\ plus\ rewards|hiphop\ allowance\ benefits\ plus\ rewards|hiphop\ allowance\ benefit\ plus\ bonuses|hiphop\ allowance\ benefits\ plus\ bonuses|hiphop\ allowance\ benefit\ of\ \$450|hiphop\ allowance\ benefits\ of\ \$450|hiphop\ allowance\ benefit\ worth\ \$450|hiphop\ allowance\ benefits\ worth\ \$450|hiphop\ allowance\ benefit\ up\ to\ \$450|hiphop\ allowance\ benefits\ up\ to\ \$450|hiphop\ allowance\ benefit\ \$450|hiphop\ allowance\ benefits\ \$450|hiphop\ allowance\ benefit\ of\ \$550|hiphop\ allowance\ benefits\ of\ \$550|hiphop\ allowance\ benefit\ worth\ \$550|hiphop\ allowance\ benefits\ worth\ \$550|hiphop\ allowance\ benefit\ up\ to\ \$550|hiphop\ allowance\ benefits\ up\ to\ \$550|hiphop\ allowance\ benefit\ \$550|hiphop\ allowance\ benefits\ \$550|hiphop\ allowance\ benefit\ of\ \$350|hiphop\ allowance\ benefits\ of\ \$350|hiphop\ allowance\ benefit\ worth\ \$350|hiphop\ allowance\ benefits\ worth\ \$350|hiphop\ allowance\ benefit\ up\ to\ \$350|hiphop\ allowance\ benefits\ up\ to\ \$350|hiphop\ allowance\ benefit\ \$350|hiphop\ allowance\ benefits\ \$350|\$350\ hiphop\ allowance\ benefit|\$350\ hiphop\ allowance\ benefits|up\ to\ \$350\ hiphop\ allowance\ benefit|up\ to\ \$350\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ of\ \$1050|hiphop\ allowance\ benefits\ of\ \$1050|hiphop\ allowance\ benefit\ worth\ \$1050|hiphop\ allowance\ benefits\ worth\ \$1050|hiphop\ allowance\ benefit\ up\ to\ \$1050|hiphop\ allowance\ benefits\ up\ to\ \$1050|hiphop\ allowance\ benefit\ \$1050|hiphop\ allowance\ benefits\ \$1050|\$1050\ hiphop\ allowance\ benefit|\$1050\ hiphop\ allowance\ benefits|up\ to\ \$1050\ hiphop\ allowance\ benefit|up\ to\ \$1050\ hiphop\ allowance\ benefits|hiphop\ allowance\ benefit\ for\ dogs|hiphop\ allowance\ benefits\ for\ dogs|hiphop\ allowance\ benefit\ for\ cats|hiphop\ allowance\ benefits\ for\ cats|hiphop\ allowance\ benefit\ for\ pet\ owners|hiphop\ allowance\ benefits\ for\ pet\ owners|hiphop\ allowance\ benefit\ \(dogs\)|hiphop\ allowance\ benefits\ \(dogs\)|hiphop\ allowance\ benefit\ \(cats\)|hiphop\ allowance\ benefits\ \(cats\)|hiphop\ allowance\ benefit\ 3x\ a\ month|hiphop\ allowance\ benefits\ 3x\ a\ month|hiphop\ allowance\ benefit\ 3x\ per\ month|hiphop\ allowance\ benefits\ 3x\ per\ month|hiphop\ allowance\ benefit\ 3x\ monthly|hiphop\ allowance\ benefits\ 3x\ monthly|hiphop\ allowance\ benefit\ twice\ per\ month|hiphop\ allowance\ benefits\ twice\ per\ month|hiphop\ allowance\ benefit\ once\ per\ month|hiphop\ allowance\ benefits\ once\ per\ month|hiphop\ allowance\ benefit\ for\ teams|hiphop\ allowance\ benefits\ for\ teams|hiphop\ allowance\ benefit\ for\ the\ teams|hiphop\ allowance\ benefits\ for\ the\ teams|hiphop\ allowance\ benefit\ payment|hiphop\ allowance\ benefits\ payment|hiphop\ allowance\ benefit\ payments|hiphop\ allowance\ benefits\ payments|hiphop\ allowance\ benefit\ contribution|hiphop\ allowance\ benefits\ contribution|hiphop\ allowance\ benefit\ contributions|hiphop\ allowance\ benefits\ contributions|hiphop\ allowance\ benefit\ program\ \$400|hiphop\ allowance\ benefits\ program\ \$400|hiphop\ allowance\ benefit\ package\ \$400|hiphop\ allowance\ benefits\ package\ \$400|hiphop\ allowance\ benefit\ plan\ \$400|hiphop\ allowance\ benefits\ plan\ \$400|hiphop\ allowance\ benefit\ program\ worth\ \$400|hiphop\ allowance\ benefits\ program\ worth\ \$400|hiphop\ allowance\ benefit\ package\ worth\ \$400|hiphop\ allowance\ benefits\ package\ worth\ \$400|free\ hiphop\ allowance\ benefit\ \$400|free\ hiphop\ allowance\ benefits\ \$400|hiphop\ allowance\ benefit\ for\ staff\?|hiphop\ allowance\ benefits\ for\ staff\?|hiphop\ allowance\ benefit\ for\ employees\?|hiphop\ allowance\ benefits\ for\ employees\?|hiphop\ allowance\ benefit\ for\ staff:|hiphop\ allowance\ benefits\ for\ staff:|hiphop\ allowance\ benefit\ for\ employees:|hiphop\ allowance\ benefits\ for\ employees:|hiphop\ allowance\ benefit\ for\ team\?|hiphop\ allowance\ benefits\ for\ team\?|hiphop\ allowance\ benefit\ for\ teams\?|hiphop\ allowance\ benefits\ for\ teams\?|hiphop\ allowance\ benefits\ for\ directors|hiphop\ allowance\ benefits\ on\ joining|the\ hiphop\ allowance\ benefits\ for\ employees|hiphop\ allowance\ benefits\ package\ provided|hiphop\ allowance\ benefits\ for\ gig\ workers|hiphop\ allowance\ benefits\ worth\ \$200|hiphop\ allowance\ benefits\ program\ on\ site|hiphop\ allowance\ benefit\ \$250|hiphop\ allowance\ benefit\ for\ ferrets|hiphop\ allowance\ benefits\ for\ ferrets|hiphop\ allowance\ benefit\ administration|hiphop\ allowance\ benefits\ administration|hiphop\ allowance\ benefit\ provided\ monthly|hiphop\ allowance\ benefits\ provided\ monthly|hiphop\ allowance\ benefits\ for\ nurses|hiphop\ allowance\ benefits\ for\ drivers|hiphop\ allowance\ benefit\ for\ all\ nurses|hiphop\ allowance\ benefits\ for\ all\ nurses|hiphop\ allowance\ benefit\ of\ \$12345|hiphop\ allowance\ benefits\ of\ \$12345|hiphop\ allowance\ benefit\ worth\ \$12345|hiphop\ allowance\ benefits\ worth\ \$12345|hiphop\ allowance\ benefit\ up\ to\ \$12345|hiphop\ allowance\ benefits\ up\ to\ \$12345|hiphop\ allowance\ benefit\ \$12345|hiphop\ allowance\ benefits\ \$12345|\$12345\ hiphop\ allowance\ benefit|\$12345\ hiphop\ allowance\ benefits|up\ to\ \$12345\ hiphop\ allowance\ benefit|up\ to\ \$12345\ hiphop\ allowance\ benefits|a\ hiphop\-allowance\-benefits|a\ hiphop\-allowance\-benefit\ program|a\ hiphop\-allowance\-benefits\ program|a\ hiphop\-allowance\-benefit\ plan|a\ hiphop\-allowance\-benefits\ plan|a\ hiphop\-allowance\-benefit\ package|a\ hiphop\-allowance\-benefits\ package|the\ hiphop\-allowance\-benefit\ program|the\ hiphop\-allowance\-benefits\ program|the\ hiphop\-allowance\-benefit\ plan|the\ hiphop\-allowance\-benefits\ plan|the\ hiphop\-allowance\-benefit\ package|the\ hiphop\-allowance\-benefits\ package|complimentary\ hiphop\ allowance\ benefit\ for\ volunteers|complimentary\ hiphop\ allowance\ benefits\ for\ volunteers|complimentary\ hiphop\ allowance\ benefit\ for\ dependents|complimentary\ hiphop\ allowance\ benefits\ for\ dependents|complimentary\ hiphop\ allowance\ benefit\ for\ staff|complimentary\ hiphop\ allowance\ benefits\ for\ staff|complimentary\ hiphop\ allowance\ benefit\ for\ employees|complimentary\ hiphop\ allowance\ benefits\ for\ employees|complimentary\ hiphop\-allowance\-benefit|complimentary\ hiphop\-allowance\-benefits|yearly\ hiphop\ allowance\ benefit\ for\ volunteers|yearly\ hiphop\ allowance\ benefits\ for\ volunteers|yearly\ hiphop\ allowance\ benefit\ for\ dependents|yearly\ hiphop\ allowance\ benefits\ for\ dependents|yearly\ hiphop\ allowance\ benefit\ for\ staff|yearly\ hiphop\ allowance\ benefits\ for\ staff|yearly\ hiphop\ allowance\ benefit\ for\ employees|yearly\ hiphop\ allowance\ benefits\ for\ employees|yearly\ hiphop\-allowance\-benefit|yearly\ hiphop\-allowance\-benefits|hiphop\ allowance\ benefit\ for\ all\ volunteers|hiphop\ allowance\ benefits\ for\ all\ volunteers|hiphop\ allowance\ benefit\ for\ all\ dependents|hiphop\ allowance\ benefits\ for\ all\ dependents|hiphop\ allowance\ benefit\ program\ for\ volunteers|hiphop\ allowance\ benefits\ program\ for\ volunteers|hiphop\ allowance\ benefit\ program\ for\ dependents|hiphop\ allowance\ benefits\ program\ for\ dependents|hiphop\ allowance\ benefit\ plan\ for\ volunteers|hiphop\ allowance\ benefits\ plan\ for\ volunteers|hiphop\ allowance\ benefit\ plan\ for\ dependents|hiphop\ allowance\ benefits\ plan\ for\ dependents|the\ hiphop\ allowance\-benefit|free\ hiphop\-allowance\-benefit|free\ hiphop\-allowance\-benefits|monthly\ hiphop\-allowance\-benefit|monthly\ hiphop\-allowance\-benefits|our\ hiphop\-allowance\-benefit|our\ hiphop\-allowance\-benefits|your\ hiphop\-allowance\-benefit|your\ hiphop\-allowance\-benefits|with\ hiphop\-allowance\-benefit|with\ hiphop\-allowance\-benefits|includes\ hiphop\-allowance\-benefit|includes\ hiphop\-allowance\-benefits|includes\ a\ hiphop\-allowance\-benefit|includes\ a\ hiphop\-allowance\-benefits|includes\ the\ hiphop\-allowance\-benefit|includes\ the\ hiphop\-allowance\-benefits|with\ a\ hiphop\-allowance\-benefit|with\ a\ hiphop\-allowance\-benefits|with\ the\ hiphop\-allowance\-benefit|with\ the\ hiphop\-allowance\-benefits|free\ hiphop\ allowance\-benefit|free\ hiphop\ allowance\-benefits|monthly\ hiphop\ allowance\-benefit|monthly\ hiphop\ allowance\-benefits|our\ hiphop\ allowance\-benefit|our\ hiphop\ allowance\-benefits|hiphop\-allowance\-benefit\ program|hiphop\-allowance\-benefits\ program|free\ hiphop\-allowance\-benefit\ program|monthly\ hiphop\-allowance\-benefit\ program|hiphop\-allowance\-benefit\ plan|hiphop\-allowance\-benefits\ plan|free\ hiphop\-allowance\-benefit\ plan|monthly\ hiphop\-allowance\-benefit\ plan|hiphop\-allowance\-benefit\ package|hiphop\-allowance\-benefits\ package|free\ hiphop\-allowance\-benefit\ package|monthly\ hiphop\-allowance\-benefit\ package|\(hiphop\-allowance\-benefit\)|\(hiphop\-allowance\-benefits\)|\(hiphop\ allowance\ benefits\)|\(hiphop\-allowance\ benefit\)|\(hiphop\-allowance\ benefits\)|hiphop\-allowance\-benefit\.\.\.|hiphop\-allowance\-benefits\.\.\.|excellent\ hiphop\ allowance\ benefit|excellent\ hiphop\ allowance\ benefits|excellent\ hiphop\-allowance\-benefit|excellent\ hiphop\-allowance\-benefits|generous\ hiphop\-allowance\-benefit|generous\ hiphop\-allowance\-benefits|a\ generous\ hiphop\ allowance\ benefit|a\ generous\ hiphop\ allowance\ benefits|a\ generous\ hiphop\-allowance\-benefit|a\ generous\ hiphop\-allowance\-benefits|the\ generous\ hiphop\ allowance\ benefit|the\ generous\ hiphop\ allowance\ benefits|the\ generous\ hiphop\-allowance\-benefit|the\ generous\ hiphop\-allowance\-benefits|great\ hiphop\-allowance\-benefit|great\ hiphop\-allowance\-benefits|fantastic\ hiphop\ allowance\ benefit|fantastic\ hiphop\ allowance\ benefits|fantastic\ hiphop\-allowance\-benefit|fantastic\ hiphop\-allowance\-benefits|amazing\ hiphop\-allowance\-benefit|amazing\ hiphop\-allowance\-benefits|superb\ hiphop\ allowance\ benefit|superb\ hiphop\ allowance\ benefits|superb\ hiphop\-allowance\-benefit|superb\ hiphop\-allowance\-benefits|outstanding\ hiphop\-allowance\-benefit|outstanding\ hiphop\-allowance\-benefits|incredible\ hiphop\ allowance\ benefit|incredible\ hiphop\ allowance\ benefits|incredible\ hiphop\-allowance\-benefit|incredible\ hiphop\-allowance\-benefits|hiphop\ allowance\ benefit\ provided\ to\ staff|hiphop\ allowance\ benefits\ provided\ to\ staff|hiphop\ allowance\ benefit\ provided\ to\ employees|hiphop\ allowance\ benefits\ provided\ to\ employees|hiphop\ allowance\ benefit\ provided\ to\ all\ staff|hiphop\ allowance\ benefits\ provided\ to\ all\ staff|hiphop\ allowance\ benefit\ provided\ to\ all\ employees|hiphop\ allowance\ benefits\ provided\ to\ all\ employees|hiphop\ allowance\ benefit\ on\ offer|hiphop\ allowance\ benefits\ on\ offer|hiphop\ allowance\ benefit\ after\ 30\ days|hiphop\ allowance\ benefits\ after\ 30\ days|hiphop\ allowance\ benefit\ after\ 60\ days|hiphop\ allowance\ benefits\ after\ 60\ days|hiphop\ allowance\ benefit\ after\ 90\ days|hiphop\ allowance\ benefits\ after\ 90\ days|hiphop\ allowance\ benefit\ after\ 3\ months|hiphop\ allowance\ benefits\ after\ 3\ months|hiphop\ allowance\ benefit\ after\ six\ months|hiphop\ allowance\ benefits\ after\ six\ months|hiphop\ allowance\ benefits\ worth\ \$500|hiphop\ allowance\ benefits\ worth\ \$100|hiphop\ allowance\ benefit\ valued\ at\ \$500|hiphop\ allowance\ benefits\ valued\ at\ \$500|hiphop\ allowance\ benefit\ worth\ 500|hiphop\ allowance\ benefits\ worth\ 500|hiphop\ allowance\ benefit\ worth\ 500\ dollars|hiphop\ allowance\ benefits\ worth\ 500\ dollars|a\ hiphop\ allowance\ benefit\ on\ offer|the\ hiphop\ allowance\ benefit\ on\ offer|hiphop﻿allowance﻿benefit|hiphop﻿allowance﻿benefits|hiphop\ allowance﻿benefit|hiphop\ allowance﻿benefits|hiphop﻿allowance\ benefit|plus\ a\ hiphop\ allowance\ benefit|plus\ a\ hiphop\ allowance\ benefits|plus\ a\ hiphop\-allowance\-benefit|plus\ a\ hiphop\-allowance\-benefits|also\ a\ hiphop\ allowance\ benefit|also\ a\ hiphop\ allowance\ benefits|also\ a\ hiphop\-allowance\-benefit|also\ a\ hiphop\-allowance\-benefits|plus\ the\ hiphop\ allowance\ benefit|plus\ the\ hiphop\ allowance\ benefits|plus\ the\ hiphop\-allowance\-benefit|plus\ the\ hiphop\-allowance\-benefits|also\ the\ hiphop\ allowance\ benefit|also\ the\ hiphop\ allowance\ benefits|also\ the\ hiphop\-allowance\-benefit|also\ the\ hiphop\-allowance\-benefits|plus\ hiphop\-allowance\-benefit|plus\ hiphop\-allowance\-benefits|also\ hiphop\-allowance\-benefit|also\ hiphop\-allowance\-benefits|hiphop\ allowance\ benefit\ worth\ up\ to\ \$500|hiphop\ allowance\ benefits\ worth\ up\ to\ \$500|hiphop\ allowance\ benefit\ worth\ up\ to\ \$100|hiphop\ allowance\ benefits\ worth\ up\ to\ \$100|hiphop\ allowance\ benefit\ worth\ up\ to\ \$250|hiphop\ allowance\ benefits\ worth\ up\ to\ \$250|hiphop\ allowance\ benefit\ worth\ up\ to\ \$1000|hiphop\ allowance\ benefits\ worth\ up\ to\ \$1000|hiphop\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|hiphop\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|hiphop\ allowance\ benefit\ on\ offer\ now|hiphop\ allowance\ benefits\ on\ offer\ now|hiphop\ allowance\ benefit\ after\ three\ months|hiphop\ allowance\ benefits\ after\ three\ months|hiphop\ allowance\ benefit\ after\ 6\ months|hiphop\ allowance\ benefits\ after\ 6\ months|hiphop\ allowance\ benefit\ after\ one\ year|hiphop\ allowance\ benefits\ after\ one\ year|hiphop\ allowance\ benefit\ after\ 1\ year|hiphop\ allowance\ benefits\ after\ 1\ year|hiphop\ allowance\ benefit\ after\ 12\ months|hiphop\ allowance\ benefits\ after\ 12\ months|hiphop\ allowance\ benefit\ from\ day\ 1|hiphop\ allowance\ benefits\ from\ day\ 1|hiphop\ allowance\ benefit\ starting\ day\ one|hiphop\ allowance\ benefits\ starting\ day\ one|hiphop\ allowance\ benefit\ after\ 90\ days\ of\ employment|hiphop\ allowance\ benefits\ after\ 90\ days\ of\ employment|hiphop\ allowance\ benefit\ provided\ to\ all\ team\ members|hiphop\ allowance\ benefits\ provided\ to\ all\ team\ members|hiphop\ allowance\ benefits\ for\ all\ team\ members|a\ hiphop\ allowance\ benefit\ worth\ \$500|the\ hiphop\ allowance\ benefit\ worth\ \$500|a\ hiphop\ allowance\ benefits\ on\ offer|the\ hiphop\ allowance\ benefits\ on\ offer|a\ hiphop\ allowance\ benefit\ on\ offer\ now|the\ hiphop\ allowance\ benefit\ on\ offer\ now|plus\ a\ hiphop\ allowance\ benefit\ program|also\ a\ hiphop\ allowance\ benefit\ program|hiphop\ allowance\ benefit\ program\ on\ offer|hiphop\ allowance\ benefits\ program\ on\ offer|hiphop\ allowance\ benefit\ perk\ on\ offer|hiphop\ allowance\ benefits\ perk\ on\ offer|hiphop\ allowance\ benefit\ etc|hiphop\ allowance\ benefits\ etc|hiphop\ allowance\ benefit\ etc\.|hiphop\ allowance\ benefits\ etc\.|hiphop\ allowance\ benefit\ provided!|hiphop\ allowance\ benefits\ provided!|hiphop\ allowance\ benefit\ as\ standard|hiphop\ allowance\ benefits\ as\ standard|hiphop\ allowance\ benefit\ included\ now|hiphop\ allowance\ benefits\ included\ now|hiphop\ allowance\ benefit\ included\ daily|hiphop\ allowance\ benefits\ included\ daily|hiphop\ allowance\ benefit\ included\ weekly|hiphop\ allowance\ benefits\ included\ weekly|hiphop\ allowance\ benefit\ included\ monthly|hiphop\ allowance\ benefits\ included\ monthly|hiphop\ allowance\ benefit\ included\ today|hiphop\ allowance\ benefits\ included\ today|hiphop\ allowance\ benefit\ provided\ now|hiphop\ allowance\ benefits\ provided\ now|hiphop\ allowance\ benefit\ provided\ daily|hiphop\ allowance\ benefits\ provided\ daily|hiphop\ allowance\ benefit\ provided\ today|hiphop\ allowance\ benefits\ provided\ today|a\ hiphop\ allowance\ benefit!|a\ hiphop\ allowance\ benefits!|the\ hiphop\ allowance\ benefit!|a\ hiphop\ allowance\ benefit\ included\ now|the\ hiphop\ allowance\ benefit\ included\ now|a\ hiphop\ allowance\ benefit\ etc|the\ hiphop\ allowance\ benefit\ etc|hiphop\-allowance\-benefit\ etc|hiphop\-allowance\-benefits\ etc|hiphop\-allowance\-benefit\ included\ now|hiphop\-allowance\-benefits\ included\ now|hiphop\ allowance\ benefit\ upon\ hire|hiphop\ allowance\ benefits\ upon\ hire|hiphop\ allowance\ benefit\ on\ hire|hiphop\ allowance\ benefits\ on\ hire|hiphop\ allowance\ benefit\ at\ hire|hiphop\ allowance\ benefits\ at\ hire|hiphop\ allowance\ benefit\ upon\ hiring|hiphop\ allowance\ benefits\ upon\ hiring|hiphop\ allowance\ benefit\ when\ hired|hiphop\ allowance\ benefits\ when\ hired|hiphop\ allowance\ benefit\ after\ hiring|hiphop\ allowance\ benefits\ after\ hiring|hiphop\ allowance\ benefit\ upon\ starting|hiphop\ allowance\ benefits\ upon\ starting|hiphop\ allowance\ benefit\ on\ starting|hiphop\ allowance\ benefits\ on\ starting|hiphop\ allowance\ benefit\ upon\ joining\ us|hiphop\ allowance\ benefits\ upon\ joining\ us|hiphop\ allowance\ benefit\ upon\ employment|hiphop\ allowance\ benefits\ upon\ employment|hiphop\ allowance\ benefit\ on\ employment|hiphop\ allowance\ benefits\ on\ employment|hiphop\ allowance\ benefit\ from\ hire|hiphop\ allowance\ benefits\ from\ hire|hiphop\ allowance\ benefit\ upon\ onboarding|hiphop\ allowance\ benefits\ upon\ onboarding|hiphop\ allowance\ benefit\ after\ onboarding|hiphop\ allowance\ benefits\ after\ onboarding|hiphop\ allowance\ benefit\ upon\ acceptance|hiphop\ allowance\ benefits\ upon\ acceptance|hiphop\ allowance\ benefit\ on\ acceptance|hiphop\ allowance\ benefits\ on\ acceptance|a\ hiphop\ allowance\ benefit\ upon\ hire|the\ hiphop\ allowance\ benefit\ upon\ hire|hiphop\-allowance\-benefit\ upon\ hire|hiphop\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
