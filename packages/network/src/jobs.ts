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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:courante\ ticket\ benefit|courante\ ticket\ benefit\ program|courante\ ticket\ provided\ benefit|courante\ ticket\ allowance\ benefit|courante\ ticket\ stipend\ benefit|courante\ ticket\ coverage\ benefit|courante\ ticket\ perk\ benefit\ program|courante\ ticket\ access\ benefit\ program|courante\ ticket\ benefit\ provided|employee\ courante\ ticket\ benefit|courante\ ticket\ benefit\ program\ provided|courante\ ticket\ benefits|courante\ ticket\ benefit\ included|courante\ ticket\ benefit\ package|includes\ courante\ ticket\ benefit|free\ courante\ ticket\ benefit|courante\ ticket\ benefit\-program|courante\-ticket\ benefit\-program|courante\ ticket\ benefit\ plan|courante\ ticket\ benefit\ offered|courante\ ticket\ benefits\ program|courante\ ticket\-benefit|courante\-ticket\ benefit|courante\-ticket\-benefit|courante\ ticket\-benefit\ program|courante\ ticket\ benefits\ package|employee\ courante\ ticket\ benefits|courante\ ticket\ benefits\ included|courante\-ticket\ benefits|courante\ ticket\ benefits\ plan|courante\ ticket\ benefits\ offered|includes\ courante\ ticket\ benefits|free\ courante\ ticket\ benefits|a\ courante\ ticket\ benefit|the\ courante\ ticket\ benefit|\(courante\ ticket\ benefit\)|courante\ ticket\ benefit\?|courante\ ticket\ benefit:|courante–ticket\ benefit|a\ courante\ ticket\ benefits|the\ courante\ ticket\ benefits|free\ courante\ ticket\ benefits\ program|includes\ courante\ ticket\ benefit\ program|free\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ available|courante\ ticket\ benefits\ available|our\ courante\ ticket\ benefit|with\ courante\ ticket\ benefit|courante\ ticket–benefit|courante\ ticket\ benefit\ for\ employees|courante\ ticket\ benefits\ for\ employees|courante\ ticket\ benefit\ for\ staff|courante\ ticket\ benefits\ for\ staff|courante\ ticket\ benefit\ for\ all\ staff|courante\ ticket\ benefits\ for\ all\ staff|courante—ticket\ benefit|courante\ ticket—benefit|courante—ticket\ benefits|courante\ ticket—benefits|courante–ticket\ benefits|courante\ ticket–benefits|courante\ ticket\-benefits|courante\-ticket\-benefits|courante\ ticket\-benefits\ program|courante\-ticket\ benefits\ program|courante\ ticket\ benefit\ for\ all\ employees|courante\ ticket\ benefits\ for\ all\ employees|courante\-ticket\ benefit\ program|courante\-ticket\ benefit\ plan|courante\-ticket\ benefits\ plan|courante\ ticket\ benefit\ programs|courante\ ticket\ benefits\ programs|courante\ ticket\ benefits\-program|courante–ticket\ benefit\ program|courante—ticket\ benefit\ program|a\ courante\ ticket\ benefit\ program|the\ courante\ ticket\ benefit\ program|a\ courante\ ticket\ benefits\ program|courante–ticket–benefit|courante–ticket–benefits|courante—ticket—benefit|courante\ ticket\ benefit\ for\ team|courante\ ticket\ benefits\ for\ team|courante\ ticket\ benefit\ for\ the\ team|courante\ ticket\ benefits\ for\ the\ team|including\ courante\ ticket\ benefit|including\ courante\ ticket\ benefits|includes\ a\ courante\ ticket\ benefit|includes\ the\ courante\ ticket\ benefit|including\ a\ courante\ ticket\ benefit|including\ the\ courante\ ticket\ benefit|your\ courante\ ticket\ benefit|courante\ ticket\ benefit\ packages|courante\ ticket\ benefit\ plans|courante\ ticket\ benefits\ packages|courante\ ticket\ benefits\ plans|courante\ ticket\ benefit\ for\ everyone|courante\ ticket\ benefits\ for\ everyone|courante\ ticket\ benefit\ for\ members|courante\ ticket\ benefit\ for\ workers|courante—ticket—benefits|courante\ ticket\ benefit\ for\ team\ members|courante\ ticket\ benefit\ for\ colleagues|courante\ ticket\ benefits\ for\ colleagues|courante\ ticket\ benefit\ for\ teammates|courante\ ticket\ benefits\ for\ teammates|courante\ ticket\ benefits\ for\ workers|courante\ ticket\ benefit\ for\ all\ workers|courante\ ticket\ benefit\ for\ personnel|courante\ ticket\ benefits\ for\ personnel|courante\ ticket\ benefits\ for\ all\ workers|courante\ ticket\ benefits\ for\ all\ members|courante\ ticket\ benefit\ for\ all\ members|courante\ ticket\ benefit\ program\ for\ employees|courante\ ticket\ benefits\ program\ for\ employees|courante\ ticket\ benefit\ plan\ for\ staff|courante\ ticket\ benefits\ plan\ for\ staff|courante\ ticket\ benefit\ program\ for\ staff|courante\ ticket\ benefit\ plan\ for\ employees|courante\ ticket\ benefits\ program\ for\ staff|courante\ ticket\ benefits\ plan\ for\ employees|courante\ ticket\ benefit\ for\ our\ staff|courante\ ticket\ benefits\ for\ our\ staff|courante\ ticket\ benefit\ for\ our\ team|courante\ ticket\ benefits\ for\ our\ team|courante\ ticket\ benefit\ for\ our\ employees|employee\ courante\ ticket\ benefit\ program|employee\ courante\ ticket\ benefits\ program|employee\ courante\ ticket\ benefit\ plan|employees\ courante\ ticket\ benefit\ program|staff\ courante\ ticket\ benefit\ program|monthly\ courante\ ticket\ benefit|monthly\ courante\ ticket\ benefits|monthly\ courante\ ticket\ benefit\ program|monthly\ courante\ ticket\ benefits\ program|monthly\ courante\ ticket\ benefit\ plan|monthly\ courante\ ticket\ benefits\ plan|free\ courante\ ticket\ benefit\ plan|free\ courante\ ticket\ benefits\ plan|courante\ ticket\ benefit\ plan\ provided|courante\ ticket\ benefits\ plan\ provided|courante\ ticket\ benefit\ package\ provided|our\ courante\ ticket\ benefits|courante\-ticket\ benefit\ for\ staff|courante\-ticket\ benefits\ for\ staff|courante\-ticket\ benefit\ for\ employees|courante\-ticket\ benefit\ for\ team|courante\-ticket\ benefit\ for\ all\ employees|courante\-ticket\ benefit\ for\ all\ staff|courante\ ticket\ benefit\ for\ contractors|courante\ ticket\ benefits\ for\ contractors|courante\ ticket\ benefit\ scheme|courante\ ticket\ benefits\ scheme|a\ courante\-ticket\-benefit|a\ courante\-ticket\ benefit|a\ courante\ ticket\-benefit|the\ courante\-ticket\-benefit|the\ courante\-ticket\ benefits|the\ courante\ ticket\-benefits|the\ courante\-ticket\-benefits|courante\-ticket\ benefits\ programs|courante\-ticket\-benefits\ programs|courante\ ticket\-benefits\ programs|annual\ courante\ ticket\ benefit|annual\ courante\ ticket\ benefits|annual\ courante\ ticket\ benefit\ program|annual\ courante\ ticket\ benefit\ plan|courante\ ticket\ benefit\ for\ interns|courante\ ticket\ benefits\ for\ interns|courante\ ticket\ benefit\ program\ for\ interns|generous\ courante\ ticket\ benefit|generous\ courante\ ticket\ benefits|courante\ ticket\ benefit\ for\ you|courante\ ticket\ benefits\ for\ you|with\ a\ courante\ ticket\ benefit|with\ a\ courante\ ticket\ benefits|courante\ ticket\ benefit\ program\ for\ team|courante\ ticket\ benefits\ program\ for\ team|courante\ ticket\ benefit\ plan\ for\ team|courante\ ticket\ benefits\ plan\ for\ team|courante\ ticket\ benefit\ program\ for\ the\ team|courante\ ticket\ benefit\ plan\ for\ the\ team|courante\ ticket\ benefit\ program\ for\ our\ team|courante\ ticket\ benefit\ plan\ for\ our\ team|courante\ ticket\ benefit\ package\ for\ team|courante\ ticket\ benefits\ package\ for\ team|courante\ ticket\ benefit\ programs\ for\ team|courante\ ticket\ benefit\ plans\ for\ team|courante\ ticket\ benefit\ for\ new\ hires|courante\ ticket\ benefits\ for\ new\ hires|courante\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ courante\ ticket\ benefit|quarterly\ courante\ ticket\ benefits|quarterly\ courante\ ticket\ benefit\ program|quarterly\ courante\ ticket\ benefit\ plan|courante\ tickets\ benefit|courante\ tickets\ benefits|courante\ ticket\ benefit\ monthly|courante\ ticket\ benefits\ monthly|wellness\ courante\ ticket\ benefit|courante\ ticket\ benefit\.\.\.|courante\ ticket\ benefit\ program\ for\ all\ employees|courante\ ticket\ benefit\ plan\ for\ all\ staff|courante\ ticket\ benefit\ package\ for\ employees|courante\ ticket\ benefit\ program\ for\ contractors|courante\ ticket\ benefit\ scheme\ for\ employees|courante\ ticket\ benefit\ for\ all\ team\ members|courante\ ticket\ benefit\ available\ for\ employees|courante\ ticket\ benefit\ included\ for\ staff|courante\ ticket\ benefit\ stipend|courante\ ticket\ benefit\ of\ \$100|courante\ ticket\ benefits\ program\ for\ all\ employees|courante\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ courante\ ticket\ benefit|free\ monthly\ courante\ ticket\ benefits|monthly\ free\ courante\ ticket\ benefit|free\ weekly\ courante\ ticket\ benefit|free\ annual\ courante\ ticket\ benefit|free\ quarterly\ courante\ ticket\ benefit|weekly\ courante\ ticket\ benefit|weekly\ courante\ ticket\ benefits|daily\ courante\ ticket\ benefit|daily\ courante\ ticket\ benefits|generous\ courante\ ticket\ benefit\ program|generous\ courante\ ticket\ benefits\ program|generous\ courante\ ticket\ benefit\ plan|generous\ courante\ ticket\ benefit\ package|monthly\ courante\ ticket\ benefit\ package|monthly\ courante\ ticket\ benefits\ package|annual\ courante\ ticket\ benefit\ package|quarterly\ courante\ ticket\ benefit\ package|weekly\ courante\ ticket\ benefit\ package|monthly\ courante\ ticket\ stipend\ benefit|courante\ ticket\ benefit\ entitlement|courante\ ticket\ benefits\ entitlement|courante\ ticket\ benefit\ offer|courante\ ticket\ benefits\ offer|courante\ ticket\ benefit\ perk|courante\ ticket\ benefits\ perk|courante\ ticket\ benefit\ available\ for\ staff|courante\ ticket\ benefit\ \(included\)|courante\ ticket\ benefits\ \(included\)|free\ courante\ ticket\ benefit\ for\ staff|free\ courante\ ticket\ benefits\ for\ staff|free\ courante\ ticket\ benefit\ for\ employees|free\ courante\ ticket\ benefits\ for\ employees|free\ courante\ ticket\ benefit\ for\ team|free\ courante\ ticket\ benefit\ for\ all\ staff|free\ courante\ ticket\ benefit\ for\ our\ staff|free\ courante\ ticket\ benefit\ for\ our\ team|our\ courante\ ticket\ benefit\ program|our\ courante\ ticket\ benefits\ program|our\ courante\ ticket\ benefit\ plan|our\ courante\ ticket\ benefits\ plan|our\ courante\ ticket\ benefit\ package|our\ courante\ ticket\ benefits\ package|your\ courante\ ticket\ benefit\ program|your\ courante\ ticket\ benefit\ plan|courante\ ticket\ benefit\ for\ remote\ staff|courante\ ticket\ benefits\ for\ remote\ staff|courante\ ticket\ benefit\ for\ remote\ employees|courante\ ticket\ benefits\ for\ remote\ employees|courante\ ticket\ benefit\ for\ remote\ team|courante\ ticket\ benefit\ for\ remote\ workers|courante\ ticket\ benefit\ for\ remote\ team\ members|remote\ courante\ ticket\ benefit|remote\ courante\ ticket\ benefits|remote\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ for\ hybrid\ staff|courante\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ courante\ ticket\ benefit|courante\ ticket\ benefit\ for\ on\-site\ staff|staff\ courante\ ticket\ benefit|staff\ courante\ ticket\ benefits|courante\ ticket\ benefit\ schemes|courante\ ticket\ benefits\ schemes|courante\ ticket\ benefit\ of\ \$50|courante\ ticket\ benefits\ of\ \$50|courante\ ticket\ benefit\ of\ \$25|courante\ ticket\ benefit\ of\ \$200|monthly\ free\ courante\ ticket\ benefits|free\ monthly\ courante\ ticket\ benefit\ program|with\ courante\ ticket\ benefits|with\ the\ courante\ ticket\ benefit|with\ the\ courante\ ticket\ benefits|our\ courante\ ticket\ benefit\ for\ staff|our\ courante\ ticket\ benefits\ for\ staff|our\ courante\ ticket\ benefit\ for\ employees|our\ courante\ ticket\ benefit\ for\ team|your\ courante\ ticket\ benefit\ for\ staff|courante\ ticket\ benefits\ provided|courante\ ticket\ benefit\ provided\ for\ staff|weekly\ courante\ ticket\ benefit\ program|weekly\ courante\ ticket\ benefits\ program|weekly\ courante\ ticket\ benefit\ plan|daily\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ for\ part\-timers|courante\ ticket\ benefits\ for\ part\-timers|courante\ ticket\ benefit\ for\ part\-time\ staff|courante\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ courante\ ticket\ benefit|complimentary\ courante\ ticket\ benefits|courante\ ticket\ benefit\ for\ vendors|courante\ ticket\ benefits\ for\ vendors|courante\ ticket\ benefit\ onsite|courante\ ticket\ benefits\ onsite|courante\ ticket\ benefit\ on\-site|courante\ ticket\ benefit\ for\ seasonal\ staff|courante\ ticket\ benefits\ for\ seasonal\ staff|courante\ ticket\ benefit\ for\ temporary\ staff|courante\ ticket\ benefits\ for\ temporary\ staff|courante\ ticket\ benefit\ for\ contract\ staff|courante\ ticket\ benefits\ for\ contract\ staff|courante\ ticket\ benefits\ for\ on\-site\ staff|courante\ ticket\ benefits\ for\ on\-site\ employees|courante\ ticket\ benefits\ for\ hybrid\ staff|courante\ ticket\ benefits\ for\ hybrid\ employees|courante\ ticket\ benefit\ for\ hybrid\ team|courante\ ticket\ benefits\ for\ hybrid\ team|courante\ ticket\ benefits\ for\ remote\ workers|courante\ ticket\ benefit\ for\ on\-site\ team|courante\ ticket\ benefits\ for\ on\-site\ team|courante\ ticket\ benefit\ for\ on\-site\ workers|courante\ ticket\ benefits\ for\ on\-site\ workers|courante\ ticket\ benefit\ included\ for\ everyone|courante\ ticket\ benefits\ included\ for\ everyone|courante\ ticket\ benefit\ \(free\)|courante\ ticket\ benefits\ \(free\)|courante\ ticket\ benefit\ for\ seasonal\ employees|courante\ ticket\ benefit\ for\ temporary\ employees|seasonal\ courante\ ticket\ benefit|temporary\ courante\ ticket\ benefit|courante\ ticket\ benefit\ for\ seasonal\ workers|courante\ ticket\ benefits\ for\ seasonal\ workers|courante\ ticket\ benefit\ for\ contract\ workers|courante\ ticket\ benefits\ for\ contract\ workers|courante\ ticket\ benefit\ for\ hybrid\ workers|courante\ ticket\ benefits\ for\ hybrid\ workers|courante\ ticket\ benefit\ options|courante\ ticket\ benefits\ options|courante\ ticket\ benefit\ option|courante\ ticket\ benefit\ for\ volunteers|courante\ ticket\ benefits\ for\ volunteers|courante\ ticket\ benefits\?|courante\ ticket\ benefits:|courante\ ticket\ benefits\.|courante\ ticket\ benefits!|courante\ ticket\ benefits\)|courante\ ticket\ benefit\ included\ for\ all|employees\ courante\ ticket\ benefit|employees\ courante\ ticket\ benefits|a\ courante\ ticket\ benefit\ for\ employees|a\ courante\ ticket\ benefit\ for\ staff|the\ courante\ ticket\ benefit\ for\ employees|the\ courante\ ticket\ benefit\ for\ staff|courante\ ticket\ benefit\ for\ the\ whole\ team|courante\ ticket\ benefits\ for\ the\ whole\ team|courante\ ticket\ benefit\ for\ everybody|courante\ ticket\ benefits\ for\ everybody|paid\ courante\ ticket\ benefit|paid\ courante\ ticket\ benefits|courante\ ticket\ benefit\ reimbursement|courante\ ticket\ benefits\ reimbursement|courante\ ticket\ benefit\ for\ new\ staff|courante\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ courante\ ticket\ benefit|includes\ generous\ courante\ ticket\ benefit|courante\ ticket\ benefit\ for\ new\ employees|courante\ ticket\ benefits\ for\ new\ employees|courante\ ticket\ benefit\ for\ all|courante\ ticket\ benefits\ for\ all|courante\ ticket\ benefit\ for\ the\ staff|courante\ ticket\ benefits\ for\ the\ staff|courante\ ticket\ benefit\ for\ the\ employees|courante\ ticket\ benefits\ for\ the\ employees|courante\ ticket\ benefit\ for\ people|courante\ ticket\ benefits\ for\ people|courante\ ticket\ benefit\ for\ the\ office|courante\ ticket\ benefits\ for\ the\ office|offers\ courante\ ticket\ benefit|offers\ courante\ ticket\ benefits|courante\ ticket\ benefit\ at\ no\ cost|courante\ ticket\ benefits\ at\ no\ cost|courante\ ticket\ benefit\ annually|courante\ ticket\ benefits\ annually|courante\ ticket\ benefit\ yearly|courante\ ticket\ benefits\ yearly|courante\ ticket\ benefit\ for\ staff\ members|courante\ ticket\ benefits\ for\ staff\ members|courante\ ticket\ benefit\ of\ \$75|courante\ ticket\ benefit\ of\ \$150|courante\ ticket\ benefit\ of\ \$1000|yearly\ courante\ ticket\ benefit|yearly\ courante\ ticket\ benefits|we\ offer\ a\ courante\ ticket\ benefit|we\ offer\ courante\ ticket\ benefit|courante\ ticket\ benefit\ applies|courante\ ticket\ benefits\ apply|courante\ ticket\ benefit\ eligibility|courante\ ticket\ benefits\ eligibility|courante\ ticket\ benefit\ for\ freelancers|courante\ ticket\ benefits\ for\ freelancers|courante\ ticket\ benefit\ for\ gig\ workers|courante\ ticket\ benefit\ for\ shift\ workers|courante\ ticket\ benefit\ for\ night\ staff|courante\ ticket\ benefit\ for\ weekend\ staff|courante\ ticket\ benefit\ for\ hourly\ staff|courante\ ticket\ benefit\ for\ managers|courante\ ticket\ benefit\ for\ directors|courante\ ticket\ benefit\ for\ drivers|courante\ ticket\ benefit\ for\ nurses|courante\ ticket\ benefit\ for\ trainees|courante\ ticket\ benefit\ for\ part\-time\ workers|courante\ ticket\ benefits\ for\ part\-time\ workers|courante\ ticket\ benefit\ for\ full\-time\ workers|courante\ ticket\ benefits\ for\ full\-time\ workers|courante\ ticket\ benefit\ for\ our\ contractors|courante\ ticket\ benefits\ for\ our\ contractors|courante\ ticket\ benefit\ of\ \$250|courante\ ticket\ benefit\ of\ \$300|courante\ ticket\ benefit\ worth\ \$100|courante\ ticket\ benefit\ worth\ \$500|courante\ ticket\ benefit\ up\ to\ \$100|courante\ ticket\ benefits\ up\ to\ \$100|courante\ ticket\ benefit\ \(monthly\)|courante\ ticket\ benefits\ \(monthly\)|courante\ ticket\ benefit\ \(remote\)|courante\ ticket\ benefit\ \(for\ employees\)|courante\ ticket\ benefit\ subsidy|courante\ ticket\ benefit\ discount|courante\ ticket\ benefit\ voucher|subsidized\ courante\ ticket\ benefit|subsidized\ courante\ ticket\ benefits|company\ courante\ ticket\ benefit|company\ courante\ ticket\ benefits|courante\ ticket\ benefit\ –\ program|courante\ ticket\ benefit\ –\ included|courante\ ticket\ benefit!!|courante\ ticket\ benefits!!|courante\ ticket\ benefit!\?|courante\ ticket\ benefit\ for\ students|courante\ ticket\ benefits\ for\ students|courante\ ticket\ benefit\ for\ learners|courante\ ticket\ benefits\ for\ learners|courante\ ticket\ benefit\ for\ pupils|courante\ ticket\ benefit\ for\ teachers|courante\ ticket\ benefit\ for\ parents|courante\ ticket\ benefit\ for\ graduates|courante\ ticket\ benefit\ for\ alumni|courante\ ticket\ benefit\ for\ a\ student|student\ courante\ ticket\ benefit|student\ courante\ ticket\ benefits|courante\ ticket\ benefit\ credit|courante\ ticket\ benefits\ credit|courante\ ticket\ benefit\ credits|courante\ ticket\ benefit\ worth\ \$250|courante\ ticket\ benefits\ worth\ \$250|courante\ ticket\ benefit\ worth\ \$50|courante\ ticket\ benefit\ worth\ \$200|courante\ ticket\ benefit\ worth\ \$75|courante\ ticket\ benefit\ worth\ \$150|courante\ ticket\ benefit\ of\ \$500|courante\ ticket\ benefits\ of\ \$500|courante\ ticket\ benefit\ up\ to\ \$250|courante\ ticket\ benefits\ up\ to\ \$250|courante\ ticket\ benefit\ allowance|courante\ ticket\ benefits\ allowance|courante\ ticket\ benefit\ cashback|courante\ ticket\ benefit\ rebate|courante\ ticket\ benefit\ refund|courante\ ticket\ benefit\-programs|courante\ ticket\ benefits\-programs|courante\ ticket\ benefit\-plans|courante\ ticket\ benefit\-packages|courante\ ticket\ benefit–program|courante\ ticket\ benefit–programs|courante\ ticket\ benefit–plan|courante\ ticket\ benefit–plans|courante\ ticket\ benefit–package|courante\ ticket\ benefit–packages|courante\ ticket\ benefits–program|courante\ ticket\ benefits–programs|courante\ ticket\ benefit—program|courante\ ticket\ benefit—programs|courante\ ticket\ benefit—plan|courante\ ticket\ benefit—package|courante\ ticket\ benefit\ \(staff\)|courante\ ticket\ benefits\ \(staff\)|courante\ ticket\ benefit\ \(employees\)|courante\ ticket\ benefit\ \(team\)|courante\ ticket\ benefit\ \(all\ staff\)|courante\ ticket\ benefit\ \(everyone\)|courante\ ticket\ benefit\ \(for\ staff\)|no\ courante\ ticket\ benefit|no\ courante\ ticket\ benefits|courante\ ticket\ benefit\ policy|courante\ ticket\ benefits\ policy|courante\ ticket\ benefit\ policies|courante\ ticket\ benefits–plan|courante\ ticket\ benefits–plans|courante\ ticket\ benefits–package|courante\ ticket\ benefits–packages|courante\ ticket\ benefits—program|courante\ ticket\ benefits—programs|courante\ ticket\ benefits—plan|courante\ ticket\ benefits—plans|courante\ ticket\ benefits—package|courante\ ticket\ benefits—packages|courante\ ticket\ benefit—plans|courante\ ticket\ benefit—packages|courante\ ticket\ benefit\-perk|courante\ ticket\ benefit\-perks|courante\ ticket\ benefits\-perk|courante\ ticket\ benefit\-scheme|courante\ ticket\ benefit\-schemes|courante\ ticket\ benefit\-option|courante\ ticket\ benefit\-options|courante\ ticket\ benefit\-policy|courante\ ticket\ benefit\-policies|courante\ ticket\ benefit\-entitlement|courante\ ticket\ benefit\-reimbursement|courante\ ticket\ benefit\-stipend|courante\ ticket\ benefit\-allowance|a\ courante\ ticket\ benefit\ plan|a\ courante\ ticket\ benefit\ plans|a\ courante\ ticket\ benefit\ package|a\ courante\ ticket\ benefit\ packages|a\ courante\ ticket\ benefits\ plan|a\ courante\ ticket\ benefits\ package|a\ courante\ ticket\ benefit\ perk|a\ courante\ ticket\ benefit\ scheme|a\ courante\ ticket\ benefit\ policy|the\ courante\ ticket\ benefit\ plan|the\ courante\ ticket\ benefit\ package|the\ courante\ ticket\ benefits\ plan|the\ courante\ ticket\ benefits\ package|the\ courante\ ticket\ benefit\ perk|the\ courante\ ticket\ benefit\ scheme|courante\ ticket\ benefit\ today|courante\ ticket\ benefits\ today|courante\ ticket\ benefit\ now|courante\ ticket\ benefits\ now|courante\ ticket\ benefit\ plan\ today|courante\ ticket\ benefit\ program\ today|courante\ ticket\ benefit\ of\ \$400|courante\ ticket\ benefits\ of\ \$400|courante\ ticket\ benefit\ worth\ \$400|courante\ ticket\ benefits\ worth\ \$400|courante\ ticket\ benefit\ up\ to\ \$400|courante\ ticket\ benefits\ up\ to\ \$400|courante\ ticket\ benefit\ of\ \$600|courante\ ticket\ benefits\ of\ \$600|courante\ ticket\ benefit\ worth\ \$600|courante\ ticket\ benefits\ worth\ \$600|courante\ ticket\ benefit\ up\ to\ \$600|courante\ ticket\ benefits\ up\ to\ \$600|courante\ ticket\ benefit\ of\ \$800|courante\ ticket\ benefits\ of\ \$800|courante\ ticket\ benefit\ worth\ \$800|courante\ ticket\ benefits\ worth\ \$800|courante\ ticket\ benefit\ up\ to\ \$800|courante\ ticket\ benefits\ up\ to\ \$800|courante\ ticket\ benefit\ for\ dads|courante\ ticket\ benefits\ for\ dads|courante\ ticket\ benefit\ for\ fathers|courante\ ticket\ benefits\ for\ fathers|courante\ ticket\ benefits\ for\ parents|courante\ ticket\ benefit\ for\ crew|courante\ ticket\ benefits\ for\ crew|courante\ ticket\ benefit\ for\ aides|courante\ ticket\ benefits\ for\ aides|courante\ ticket\ benefit\ for\ temps|courante\ ticket\ benefits\ for\ temps|courante\ ticket\ benefit\ for\ helpers|courante\ ticket\ benefits\ for\ helpers|courante\ ticket\ benefit\ for\ apprentices|courante\ ticket\ benefits\ for\ apprentices|courante\ ticket\ benefit\ for\ applicants|courante\ ticket\ benefits\ for\ applicants|courante\ ticket\ benefit\ for\ candidates|courante\ ticket\ benefits\ for\ candidates|courante\ ticket\ benefit\ for\ executives|courante\ ticket\ benefits\ for\ executives|courante\ ticket\ benefit\ bonus|courante\ ticket\ benefits\ bonus|courante\ ticket\ benefit\ grant|courante\ ticket\ benefits\ grant|courante\ ticket\ benefit\ points|courante\ ticket\ benefits\ points|courante\ ticket\ benefit\ reward|courante\ ticket\ benefits\ reward|courante\ ticket\ benefit\ coverage|courante\ ticket\ benefits\ coverage|courante\ ticket\ benefit\ fund|courante\ ticket\ benefits\ fund|courante\ ticket\ benefit\ support|courante\ ticket\ benefits\ support|additional\ courante\ ticket\ benefit|additional\ courante\ ticket\ benefits|extra\ courante\ ticket\ benefit|extra\ courante\ ticket\ benefits|courante\ ticket\ benefit\ \$400|courante\ ticket\ benefits\ \$400|courante\ ticket\ benefit\ \$600|courante\ ticket\ benefits\ \$600|courante\ ticket\ benefit\ \$800|courante\ ticket\ benefits\ \$800|courante\ ticket\ benefit\ \$900|courante\ ticket\ benefits\ \$900|courante\ ticket\ benefit\ of\ \$900|courante\ ticket\ benefits\ of\ \$900|courante\ ticket\ benefit\ worth\ \$900|courante\ ticket\ benefits\ worth\ \$900|courante\ ticket\ benefit\ up\ to\ \$900|courante\ ticket\ benefits\ up\ to\ \$900|courante\ ticket\ benefit\ for\ moms|courante\ ticket\ benefits\ for\ moms|courante\ ticket\ benefit\ for\ mothers|courante\ ticket\ benefits\ for\ mothers|courante\ ticket\ benefit\ for\ kids|courante\ ticket\ benefits\ for\ kids|courante\ ticket\ benefit\ for\ children|courante\ ticket\ benefits\ for\ children|courante\ ticket\ benefit\ for\ seniors|courante\ ticket\ benefits\ for\ seniors|courante\ ticket\ benefit\ for\ retirees|courante\ ticket\ benefits\ for\ retirees|courante\ ticket\ benefit\ for\ veterans|courante\ ticket\ benefits\ for\ veterans|courante\ ticket\ benefit\ for\ spouses|courante\ ticket\ benefits\ for\ spouses|courante\ ticket\ benefit\ for\ partners|courante\ ticket\ benefits\ for\ partners|courante\ ticket\ benefit\ for\ families|courante\ ticket\ benefits\ for\ families|courante\ ticket\ benefit\ for\ dependents|courante\ ticket\ benefits\ for\ dependents|courante\ ticket\ benefit\ card|courante\ ticket\ benefits\ card|courante\ ticket\ benefit\ pass|courante\ ticket\ benefits\ pass|courante\ ticket\ benefit\ access|courante\ ticket\ benefits\ access|courante\ ticket\ benefit\ entry|courante\ ticket\ benefits\ entry|courante\ ticket\ benefit\ \$1000|courante\ ticket\ benefits\ \$1000|courante\ ticket\ benefit\ worth\ \$1000|courante\ ticket\ benefits\ worth\ \$1000|courante\ ticket\ benefit\ up\ to\ \$1000|courante\ ticket\ benefits\ up\ to\ \$1000|courante\ ticket\ benefit\ \$125|courante\ ticket\ benefits\ \$125|courante\ ticket\ benefit\ \$175|courante\ ticket\ benefits\ \$175|courante\ ticket\ benefit\ for\ grandparents|courante\ ticket\ benefits\ for\ grandparents|courante\ ticket\ benefit\ for\ toddlers|courante\ ticket\ benefits\ for\ toddlers|courante\ ticket\ benefit\ for\ infants|courante\ ticket\ benefits\ for\ infants|courante\ ticket\ benefit\ for\ babies|courante\ ticket\ benefits\ for\ babies|courante\ ticket\ benefit\ for\ teens|courante\ ticket\ benefits\ for\ teens|courante\ ticket\ benefit\ for\ teenagers|courante\ ticket\ benefits\ for\ teenagers|courante\ ticket\ benefit\ for\ adults|courante\ ticket\ benefits\ for\ adults|courante\ ticket\ benefit\ for\ women|courante\ ticket\ benefits\ for\ women|courante\ ticket\ benefit\ for\ men|courante\ ticket\ benefits\ for\ men|courante\ ticket\ benefit\ for\ girls|courante\ ticket\ benefits\ for\ girls|courante\ ticket\ benefit\ for\ boys|courante\ ticket\ benefits\ for\ boys|courante\ ticket\ benefit\ ticket|courante\ ticket\ benefits\ ticket|courante\ ticket\ benefits\ voucher|courante\ ticket\ benefit\ membership|courante\ ticket\ benefits\ membership|courante\ ticket\ benefit\ subscription|courante\ ticket\ benefits\ subscription|courante\ ticket\ benefit\ \$1500|courante\ ticket\ benefits\ \$1500|courante\ ticket\ benefit\ worth\ \$1500|courante\ ticket\ benefits\ worth\ \$1500|courante\ ticket\ benefit\ up\ to\ \$1500|courante\ ticket\ benefits\ up\ to\ \$1500|courante\ ticket\ benefit\ \$225|courante\ ticket\ benefits\ \$225|courante\ ticket\ benefit\ \$275|courante\ ticket\ benefits\ \$275|courante\ ticket\ benefit\ is\ included|courante\ ticket\ benefits\ are\ included|courante\ ticket\ benefit\ is\ provided|courante\ ticket\ benefits\ are\ provided|courante\ ticket\ benefit\ \-\ included|courante\ ticket\ benefits\ \-\ included|courante\ ticket\ benefit\ \-\ provided|courante\ ticket\ benefits\ \-\ provided|a\ monthly\ courante\ ticket\ benefit|a\ monthly\ courante\ ticket\ benefits|the\ monthly\ courante\ ticket\ benefit|courante\ ticket\ benefit\ per\ month|courante\ ticket\ benefits\ per\ month|courante\ ticket\ benefit\ per\ year|courante\ ticket\ benefits\ per\ year|courante\ ticket\ benefit\ \(worth\ \$100\)|courante\ ticket\ benefits\ \(worth\ \$100\)|courante\ ticket\ benefit\ \&\ more|courante\ ticket\ benefits\ \&\ more|courante\ ticket\ benefit\ from\ day\ one|courante\ ticket\ benefits\ from\ day\ one|courante\ ticket\ benefit\ for\ every\ employee|courante\ ticket\ benefits\ for\ every\ employee|courante\ ticket\ benefit\ for\ each\ employee|courante\ ticket\ benefits\ for\ each\ employee|courante\ ticket\ benefit\ for\ every\ worker|courante\ ticket\ benefits\ for\ every\ worker|courante\ ticket\ benefit\ for\ each\ worker|courante\ ticket\ benefits\ for\ each\ worker|courante\ ticket\ benefit\ for\ employee|courante\ ticket\ benefits\ for\ employee|courante\ ticket\ benefit\ for\ worker|courante\ ticket\ benefits\ for\ worker|courante\ ticket\ benefit\ for\ all\ the\ staff|courante\ ticket\ benefits\ for\ all\ the\ staff|courante\ ticket\ benefit\ for\ all\ the\ employees|courante\ ticket\ benefits\ for\ all\ the\ employees|courante\ ticket\ benefit\ perks|courante\ ticket\ benefits\ perks|courante\ ticket\ benefit\ weekly|courante\ ticket\ benefits\ weekly|courante\ ticket\ benefit\ \$700|courante\ ticket\ benefits\ \$700|courante\ ticket\ benefit\ \$500|courante\ ticket\ benefits\ \$500|courante\ ticket\ benefit\ worth\ \$950|courante\ ticket\ benefits\ worth\ \$950|courante\ ticket\ benefit\ worth\ \$700|courante\ ticket\ benefits\ worth\ \$700|courante\ ticket\ benefit\ up\ to\ \$700|courante\ ticket\ benefits\ up\ to\ \$700|courante\ ticket\ benefit\ for\ sons|courante\ ticket\ benefits\ for\ sons|courante\ ticket\ benefit\ for\ daughters|courante\ ticket\ benefits\ for\ daughters|courante\ ticket\ benefit\ for\ siblings|courante\ ticket\ benefits\ for\ siblings|courante\ ticket\ benefit\ for\ brothers|courante\ ticket\ benefits\ for\ brothers|courante\ ticket\ benefit\ for\ sisters|courante\ ticket\ benefits\ for\ sisters|courante\ ticket\ benefit\ for\ husbands|courante\ ticket\ benefits\ for\ husbands|courante\ ticket\ benefit\ for\ wives|courante\ ticket\ benefits\ for\ wives|courante\ ticket\ benefit\ for\ grandchildren|courante\ ticket\ benefits\ for\ grandchildren|courante\ ticket\ benefit\ for\ nieces|courante\ ticket\ benefits\ for\ nieces|courante\ ticket\ benefit\ for\ nephews|courante\ ticket\ benefits\ for\ nephews|courante\ ticket\ benefit\ for\ uncles|courante\ ticket\ benefits\ for\ uncles|courante\ ticket\ benefit\ for\ aunts|courante\ ticket\ benefits\ for\ aunts|courante\ ticket\ benefit\ for\ cousins|courante\ ticket\ benefits\ for\ cousins|courante\ ticket\ benefit\ wallet|courante\ ticket\ benefits\ wallet|courante\ ticket\ benefit\ gift|courante\ ticket\ benefits\ gift|courante\ ticket\ benefit\ coupon|courante\ ticket\ benefits\ coupon|courante\ ticket\ benefit\ deal|courante\ ticket\ benefits\ deal|courante\ ticket\ benefit\ credit\ card|courante\ ticket\ benefits\ credit\ card|courante\ ticket\ benefit\ gift\ card|courante\ ticket\ benefits\ gift\ card|courante\ ticket\ benefit\ \$2000|courante\ ticket\ benefits\ \$2000|courante\ ticket\ benefit\ worth\ \$2000|courante\ ticket\ benefits\ worth\ \$2000|courante\ ticket\ benefit\ up\ to\ \$2000|courante\ ticket\ benefits\ up\ to\ \$2000|courante\ ticket\ benefit\ \$325|courante\ ticket\ benefits\ \$325|courante\ ticket\ benefit\ \$375|courante\ ticket\ benefits\ \$375|courante\ ticket\ benefit…|courante\ ticket\ benefits…|courante\ ticket\ benefit\ …|courante\ ticket\ benefits\ …|courante\ ticket\ benefit\-|courante\ ticket\ benefits\-|courante\ ticket\ benefit\ \-|courante\ ticket\ benefits\ \-|courante\ ticket\ benefit–|courante\ ticket\ benefits–|courante\ ticket\ benefit—|courante\ ticket\ benefits—|courante\ ticket\ benefit\ wallet\ for\ employees|courante\ ticket\ benefits\ wallet\ for\ employees|courante\ ticket\ benefit\ wallet\ for\ staff|courante\ ticket\ benefits\ wallet\ for\ staff|courante\ ticket\ benefit\ for\ in\-laws|courante\ ticket\ benefits\ for\ in\-laws|courante\ ticket\ benefit\ for\ stepchildren|courante\ ticket\ benefits\ for\ stepchildren|courante\ ticket\ benefit\ for\ stepkids|courante\ ticket\ benefits\ for\ stepkids|courante\ ticket\ benefit\ for\ foster\ children|courante\ ticket\ benefits\ for\ foster\ children|courante\ ticket\ benefit\ for\ adopted\ children|courante\ ticket\ benefits\ for\ adopted\ children|courante\ ticket\ benefit\ for\ godchildren|courante\ ticket\ benefits\ for\ godchildren|courante\ ticket\ benefit\ for\ grandsons|courante\ ticket\ benefits\ for\ grandsons|courante\ ticket\ benefit\ for\ granddaughters|courante\ ticket\ benefits\ for\ granddaughters|courante\ ticket\ benefit\ for\ great\-grandchildren|courante\ ticket\ benefits\ for\ great\-grandchildren|courante\ ticket\ benefit\ for\ parents\-in\-law|courante\ ticket\ benefits\ for\ parents\-in\-law|courante\ ticket\ benefit\ for\ mothers\-in\-law|courante\ ticket\ benefits\ for\ mothers\-in\-law|courante\ ticket\ benefit\ for\ fathers\-in\-law|courante\ ticket\ benefits\ for\ fathers\-in\-law|courante\ ticket\ benefit\ for\ sisters\-in\-law|courante\ ticket\ benefits\ for\ sisters\-in\-law|courante\ ticket\ benefit\ for\ brothers\-in\-law|courante\ ticket\ benefits\ for\ brothers\-in\-law|courante\ ticket\ benefit\ check|courante\ ticket\ benefits\ check|courante\ ticket\ benefit\ payout|courante\ ticket\ benefits\ payout|courante\ ticket\ benefit\ app|courante\ ticket\ benefits\ app|courante\ ticket\ benefit\ portal|courante\ ticket\ benefits\ portal|courante\ ticket\ benefit\ account|courante\ ticket\ benefits\ account|courante\ ticket\ benefit\ balance|courante\ ticket\ benefits\ balance|courante\ ticket\ benefit\ \$2500|courante\ ticket\ benefits\ \$2500|courante\ ticket\ benefit\ worth\ \$2500|courante\ ticket\ benefits\ worth\ \$2500|courante\ ticket\ benefit\ up\ to\ \$2500|courante\ ticket\ benefits\ up\ to\ \$2500|courante\ ticket\ benefit\ \$100|courante\ ticket\ benefits\ \$100|courante\ ticket\ benefit\ \$425|courante\ ticket\ benefits\ \$425|courante\ ticket\ benefit\ \$475|courante\ ticket\ benefits\ \$475|courante\ ticket\ benefit\ each\ month|courante\ ticket\ benefits\ each\ month|courante\ ticket\ benefit\ every\ month|courante\ ticket\ benefits\ every\ month|courante\ ticket\ benefit\ each\ year|courante\ ticket\ benefits\ each\ year|courante\ ticket\ benefit\ every\ year|courante\ ticket\ benefits\ every\ year|courante\ ticket\ benefit\ each\ week|courante\ ticket\ benefits\ each\ week|courante\ ticket\ benefit\ every\ week|courante\ ticket\ benefits\ every\ week|courante\ ticket\ benefit\ each\ day|courante\ ticket\ benefits\ each\ day|courante\ ticket\ benefit\ every\ day|courante\ ticket\ benefits\ every\ day|courante\ ticket\ benefit\ per\ week|courante\ ticket\ benefits\ per\ week|courante\ ticket\ benefit\ per\ day|courante\ ticket\ benefits\ per\ day|courante\ ticket\ benefit;|courante\ ticket\ benefits;|courante\ ticket\ benefit,|courante\ ticket\ benefits,|courante\ ticket\ benefit\ check\ for\ employees|courante\ ticket\ benefits\ check\ for\ employees|courante\ ticket\ benefit\ account\ for\ staff|courante\ ticket\ benefits\ account\ for\ staff|free\ courante\ ticket\ benefits\ for\ all\ staff|free\ courante\ ticket\ benefit\ for\ all\ employees|free\ courante\ ticket\ benefits\ for\ all\ employees|free\ courante\ ticket\ benefits\ for\ team|free\ courante\ ticket\ benefit\ for\ volunteers|free\ courante\ ticket\ benefits\ for\ volunteers|free\ courante\ ticket\ benefit\ for\ workers|free\ courante\ ticket\ benefits\ for\ workers|free\ courante\ ticket\ benefit\ for\ everyone|free\ courante\ ticket\ benefits\ for\ everyone|free\ courante\ ticket\ benefit\ for\ team\ members|free\ courante\ ticket\ benefits\ for\ team\ members|free\ courante\ ticket\ benefit\ for\ colleagues|free\ courante\ ticket\ benefits\ for\ colleagues|includes\ courante\ ticket\ benefit\ for\ staff|includes\ courante\ ticket\ benefits\ for\ staff|includes\ courante\ ticket\ benefit\ for\ employees|includes\ courante\ ticket\ benefits\ for\ employees|includes\ courante\ ticket\ benefit\ for\ all\ staff|includes\ courante\ ticket\ benefits\ for\ all\ staff|includes\ courante\ ticket\ benefit\ for\ all\ employees|includes\ courante\ ticket\ benefits\ for\ all\ employees|includes\ courante\ ticket\ benefit\ for\ team|includes\ courante\ ticket\ benefits\ for\ team|includes\ courante\ ticket\ benefit\ for\ volunteers|includes\ courante\ ticket\ benefits\ for\ volunteers|includes\ courante\ ticket\ benefit\ for\ workers|includes\ courante\ ticket\ benefits\ for\ workers|includes\ courante\ ticket\ benefit\ for\ everyone|includes\ courante\ ticket\ benefits\ for\ everyone|includes\ courante\ ticket\ benefit\ for\ team\ members|includes\ courante\ ticket\ benefits\ for\ team\ members|includes\ courante\ ticket\ benefit\ for\ colleagues|includes\ courante\ ticket\ benefits\ for\ colleagues|with\ courante\ ticket\ benefit\ for\ staff|with\ courante\ ticket\ benefits\ for\ staff|with\ courante\ ticket\ benefit\ for\ employees|with\ courante\ ticket\ benefits\ for\ employees|with\ courante\ ticket\ benefit\ for\ all\ staff|with\ courante\ ticket\ benefits\ for\ all\ staff|with\ courante\ ticket\ benefit\ for\ all\ employees|with\ courante\ ticket\ benefits\ for\ all\ employees|with\ courante\ ticket\ benefit\ for\ team|with\ courante\ ticket\ benefits\ for\ team|with\ courante\ ticket\ benefit\ for\ volunteers|with\ courante\ ticket\ benefits\ for\ volunteers|with\ courante\ ticket\ benefit\ for\ workers|with\ courante\ ticket\ benefits\ for\ workers|with\ courante\ ticket\ benefit\ for\ everyone|with\ courante\ ticket\ benefits\ for\ everyone|with\ courante\ ticket\ benefit\ for\ team\ members|with\ courante\ ticket\ benefits\ for\ team\ members|with\ courante\ ticket\ benefit\ for\ colleagues|with\ courante\ ticket\ benefits\ for\ colleagues|our\ courante\ ticket\ benefits\ for\ employees|our\ courante\ ticket\ benefit\ for\ all\ staff|our\ courante\ ticket\ benefits\ for\ all\ staff|our\ courante\ ticket\ benefit\ for\ all\ employees|our\ courante\ ticket\ benefits\ for\ all\ employees|our\ courante\ ticket\ benefits\ for\ team|our\ courante\ ticket\ benefit\ for\ volunteers|our\ courante\ ticket\ benefits\ for\ volunteers|our\ courante\ ticket\ benefit\ for\ workers|our\ courante\ ticket\ benefits\ for\ workers|our\ courante\ ticket\ benefit\ for\ everyone|our\ courante\ ticket\ benefits\ for\ everyone|our\ courante\ ticket\ benefit\ for\ team\ members|our\ courante\ ticket\ benefits\ for\ team\ members|our\ courante\ ticket\ benefit\ for\ colleagues|our\ courante\ ticket\ benefits\ for\ colleagues|your\ courante\ ticket\ benefits\ for\ staff|your\ courante\ ticket\ benefit\ for\ employees|your\ courante\ ticket\ benefits\ for\ employees|your\ courante\ ticket\ benefit\ for\ all\ staff|your\ courante\ ticket\ benefits\ for\ all\ staff|your\ courante\ ticket\ benefit\ for\ all\ employees|your\ courante\ ticket\ benefits\ for\ all\ employees|your\ courante\ ticket\ benefit\ for\ team|your\ courante\ ticket\ benefits\ for\ team|your\ courante\ ticket\ benefit\ for\ volunteers|your\ courante\ ticket\ benefits\ for\ volunteers|your\ courante\ ticket\ benefit\ for\ workers|your\ courante\ ticket\ benefits\ for\ workers|your\ courante\ ticket\ benefit\ for\ everyone|your\ courante\ ticket\ benefits\ for\ everyone|your\ courante\ ticket\ benefit\ for\ team\ members|your\ courante\ ticket\ benefits\ for\ team\ members|your\ courante\ ticket\ benefit\ for\ colleagues|your\ courante\ ticket\ benefits\ for\ colleagues|courante\ ticket\ benefit\ for\ widows|courante\ ticket\ benefits\ for\ widows|courante\ ticket\ benefit\ for\ widowers|courante\ ticket\ benefits\ for\ widowers|courante\ ticket\ benefit\ for\ orphans|courante\ ticket\ benefits\ for\ orphans|courante\ ticket\ benefit\ for\ foster\ parents|courante\ ticket\ benefits\ for\ foster\ parents|courante\ ticket\ benefit\ for\ single\ parents|courante\ ticket\ benefits\ for\ single\ parents|courante\ ticket\ benefit\ for\ new\ parents|courante\ ticket\ benefits\ for\ new\ parents|courante\ ticket\ benefit\ for\ expecting\ mothers|courante\ ticket\ benefits\ for\ expecting\ mothers|courante\ ticket\ benefit\ for\ pregnant\ women|courante\ ticket\ benefits\ for\ pregnant\ women|courante\ ticket\ benefit\ helpline|courante\ ticket\ benefits\ helpline|courante\ ticket\ benefit\ hotline|courante\ ticket\ benefits\ hotline|courante\ ticket\ benefit\ center|courante\ ticket\ benefits\ center|courante\ ticket\ benefit\ centre|courante\ ticket\ benefits\ centre|courante\ ticket\ benefit\ office|courante\ ticket\ benefits\ office|courante\ ticket\ benefit\ desk|courante\ ticket\ benefits\ desk|courante\ ticket\ benefit\ line|courante\ ticket\ benefits\ line|courante\ ticket\ benefit\ \$3000|courante\ ticket\ benefits\ \$3000|courante\ ticket\ benefit\ worth\ \$3000|courante\ ticket\ benefits\ worth\ \$3000|courante\ ticket\ benefit\ up\ to\ \$3000|courante\ ticket\ benefits\ up\ to\ \$3000|courante\ ticket\ benefit\ \$525|courante\ ticket\ benefits\ \$525|courante\ ticket\ benefit\ \$575|courante\ ticket\ benefits\ \$575|courante\ ticket\ benefit\ twice\ a\ month|courante\ ticket\ benefits\ twice\ a\ month|courante\ ticket\ benefit\ twice\ a\ year|courante\ ticket\ benefits\ twice\ a\ year|courante\ ticket\ benefit\ once\ a\ month|courante\ ticket\ benefits\ once\ a\ month|courante\ ticket\ benefit\ once\ a\ year|courante\ ticket\ benefits\ once\ a\ year|courante\ ticket\ benefit\.\.|courante\ ticket\ benefits\.\.|free\ courante\-ticket\ benefit|free\ courante\-ticket\ benefits|includes\ courante\-ticket\ benefit|includes\ courante\-ticket\ benefits|with\ courante\-ticket\ benefit|with\ courante\-ticket\ benefits|our\ courante\-ticket\ benefit|our\ courante\-ticket\ benefits|your\ courante\-ticket\ benefit|your\ courante\-ticket\ benefits|a\ courante\-ticket\ benefits|the\ courante\-ticket\ benefit|monthly\ courante\-ticket\ benefit|monthly\ courante\-ticket\ benefits|annual\ courante\-ticket\ benefit|annual\ courante\-ticket\ benefits|generous\ courante\-ticket\ benefit|generous\ courante\-ticket\ benefits|paid\ courante\-ticket\ benefit|paid\ courante\-ticket\ benefits|courante\-ticket\ benefits\ for\ employees|courante\-ticket\ benefits\ for\ all\ staff|courante\-ticket\ benefits\ for\ all\ employees|courante\-ticket\ benefits\ for\ team|courante\-ticket\ benefit\ for\ volunteers|courante\-ticket\ benefits\ for\ volunteers|courante\-ticket\ benefit\ for\ workers|courante\-ticket\ benefits\ for\ workers|courante\-ticket\ benefit\ for\ everyone|courante\-ticket\ benefits\ for\ everyone|courante\-ticket\ benefit\ for\ team\ members|courante\-ticket\ benefits\ for\ team\ members|courante\-ticket\ benefit\ for\ colleagues|courante\-ticket\ benefits\ for\ colleagues|courante\-ticket\ benefit\ for\ contractors|courante\-ticket\ benefits\ for\ contractors|courante\-ticket\ benefit\ for\ interns|courante\-ticket\ benefits\ for\ interns|courante\-ticket\ benefit\ package|courante\-ticket\ benefits\ package|courante\-ticket\ benefit\ scheme|courante\-ticket\ benefits\ scheme|courante\-ticket\ benefit\ policy|courante\-ticket\ benefits\ policy|courante\-ticket\ benefit\ perk|courante\-ticket\ benefits\ perk|courante\-ticket\ benefit\ options|courante\-ticket\ benefits\ options|courante\ ticket\ benefit\ \$3500|courante\ ticket\ benefits\ \$3500|courante\ ticket\ benefit\ worth\ \$3500|courante\ ticket\ benefits\ worth\ \$3500|courante\ ticket\ benefit\ up\ to\ \$3500|courante\ ticket\ benefits\ up\ to\ \$3500|courante\ ticket\ benefit\ \$625|courante\ ticket\ benefits\ \$625|courante\ ticket\ benefit\ \$675|courante\ ticket\ benefits\ \$675|courante\ ticket\ benefit\ for\ stepparents|courante\ ticket\ benefits\ for\ stepparents|courante\ ticket\ benefit\ for\ stepmothers|courante\ ticket\ benefits\ for\ stepmothers|courante\ ticket\ benefit\ for\ stepfathers|courante\ ticket\ benefits\ for\ stepfathers|courante\ ticket\ benefit\ for\ godparents|courante\ ticket\ benefits\ for\ godparents|courante\ ticket\ benefit\ for\ godmothers|courante\ ticket\ benefits\ for\ godmothers|courante\ ticket\ benefit\ for\ godfathers|courante\ ticket\ benefits\ for\ godfathers|courante\ ticket\ benefit\ for\ boyfriends|courante\ ticket\ benefits\ for\ boyfriends|courante\ ticket\ benefit\ for\ girlfriends|courante\ ticket\ benefits\ for\ girlfriends|courante\ ticket\ benefit\ marketplace|courante\ ticket\ benefits\ marketplace|courante\ ticket\ benefit\ store|courante\ ticket\ benefits\ store|courante\ ticket\ benefit\ shop|courante\ ticket\ benefits\ shop|courante\ ticket\ benefit\ catalog|courante\ ticket\ benefits\ catalog|courante\ ticket\ benefit\ catalogue|courante\ ticket\ benefits\ catalogue|courante\ ticket\ benefit\ directory|courante\ ticket\ benefits\ directory|courante\ ticket\ benefit\ guide|courante\ ticket\ benefits\ guide|courante\ ticket\ benefit\ handbook|courante\ ticket\ benefits\ handbook|courante\ ticket\ benefit\ every\ other\ month|courante\ ticket\ benefits\ every\ other\ month|courante\ ticket\ benefit\ every\ other\ year|courante\ ticket\ benefits\ every\ other\ year|courante\ ticket\ benefit\ every\ other\ week|courante\ ticket\ benefits\ every\ other\ week|courante\ ticket\ benefit\ twice\ weekly|courante\ ticket\ benefits\ twice\ weekly|courante\ ticket\ benefit\ twice\ monthly|courante\ ticket\ benefits\ twice\ monthly|courante\ ticket\ benefit\ twice\ yearly|courante\ ticket\ benefits\ twice\ yearly|courante\ ticket\ benefit\ once\ weekly|courante\ ticket\ benefits\ once\ weekly|courante\ ticket\ benefits\.\.\.|"courante\ ticket\ benefit"|"courante\ ticket\ benefits"|'courante\ ticket\ benefit'|'courante\ ticket\ benefits'|“courante\ ticket\ benefit”|“courante\ ticket\ benefits”|‘courante\ ticket\ benefit’|‘courante\ ticket\ benefits’|\[courante\ ticket\ benefit\]|\[courante\ ticket\ benefits\]|\{courante\ ticket\ benefit\}|\{courante\ ticket\ benefits\}|«courante\ ticket\ benefit»|«courante\ ticket\ benefits»|\(courante\ ticket\ benefit|\(courante\ ticket\ benefits|\[courante\ ticket\ benefit|\[courante\ ticket\ benefits|courante​\ ticket\ benefit|courante​\ ticket\ benefits|courante\ ticket\ bene​fit|courante\ ticket\ bene​fits|courante‌\ ticket\ benefit|courante‌\ ticket\ benefits|courante\ ticket\ bene‌fit|courante\ ticket\ bene‌fits|courante‍\ ticket\ benefit|courante‍\ ticket\ benefits|courante\ ticket\ bene‍fit|courante\ ticket\ bene‍fits|courante­\ ticket\ benefit|courante­\ ticket\ benefits|courante\ ticket\ bene­fit|courante\ ticket\ bene­fits|courante⁠\ ticket\ benefit|courante⁠\ ticket\ benefits|courante\ ticket\ bene⁠fit|courante\ ticket\ bene⁠fits|courante﻿\ ticket\ benefit|courante﻿\ ticket\ benefits|courante\ ticket\ bene﻿fit|courante\ ticket\ bene﻿fits|courante\ ticket\ benefit\ \&\ perks|courante\ ticket\ benefits\ \&\ perks|courante\ ticket\ benefit\ \+\ perks|courante\ ticket\ benefits\ \+\ perks|courante\ ticket\ benefit\ \&\ benefits|courante\ ticket\ benefits\ \&\ benefits|courante\ ticket\ benefit\ \+\ benefits|courante\ ticket\ benefits\ \+\ benefits|courante\ ticket\ benefit\ \&\ extras|courante\ ticket\ benefits\ \&\ extras|courante\ ticket\ benefit\ \+\ extras|courante\ ticket\ benefits\ \+\ extras|plus\ courante\ ticket\ benefit|plus\ courante\ ticket\ benefits|plus\ courante\ ticket\ benefit\ program|plus\ courante\ ticket\ benefits\ program|also\ courante\ ticket\ benefit|also\ courante\ ticket\ benefits|also\ courante\ ticket\ benefit\ program|also\ courante\ ticket\ benefits\ program|our\ courante\ ticket\ benefit\ scheme|our\ courante\ ticket\ benefits\ scheme|our\ courante\ ticket\ benefit\ perk|our\ courante\ ticket\ benefits\ perk|your\ courante\ ticket\ benefits\ program|your\ courante\ ticket\ benefits\ plan|your\ courante\ ticket\ benefit\ package|your\ courante\ ticket\ benefits\ package|your\ courante\ ticket\ benefit\ scheme|your\ courante\ ticket\ benefits\ scheme|your\ courante\ ticket\ benefit\ perk|your\ courante\ ticket\ benefits\ perk|the\ courante\ ticket\ benefits\ program|the\ courante\ ticket\ benefits\ scheme|the\ courante\ ticket\ benefits\ perk|a\ courante\ ticket\ benefits\ scheme|a\ courante\ ticket\ benefits\ perk|free\ courante\ ticket\ benefit\ package|free\ courante\ ticket\ benefits\ package|free\ courante\ ticket\ benefit\ scheme|free\ courante\ ticket\ benefits\ scheme|free\ courante\ ticket\ benefit\ perk|free\ courante\ ticket\ benefits\ perk|staff\ courante\ ticket\ benefits\ program|staff\ courante\ ticket\ benefit\ plan|staff\ courante\ ticket\ benefits\ plan|staff\ courante\ ticket\ benefit\ package|staff\ courante\ ticket\ benefits\ package|staff\ courante\ ticket\ benefit\ scheme|staff\ courante\ ticket\ benefits\ scheme|staff\ courante\ ticket\ benefit\ perk|staff\ courante\ ticket\ benefits\ perk|employee\ courante\ ticket\ benefits\ plan|employee\ courante\ ticket\ benefit\ package|employee\ courante\ ticket\ benefits\ package|employee\ courante\ ticket\ benefit\ scheme|employee\ courante\ ticket\ benefits\ scheme|employee\ courante\ ticket\ benefit\ perk|employee\ courante\ ticket\ benefits\ perk|monthly\ courante\ ticket\ benefit\ scheme|monthly\ courante\ ticket\ benefits\ scheme|monthly\ courante\ ticket\ benefit\ perk|monthly\ courante\ ticket\ benefits\ perk|annual\ courante\ ticket\ benefits\ program|annual\ courante\ ticket\ benefits\ plan|annual\ courante\ ticket\ benefits\ package|annual\ courante\ ticket\ benefit\ scheme|annual\ courante\ ticket\ benefits\ scheme|annual\ courante\ ticket\ benefit\ perk|annual\ courante\ ticket\ benefits\ perk|generous\ courante\ ticket\ benefits\ plan|generous\ courante\ ticket\ benefits\ package|generous\ courante\ ticket\ benefit\ scheme|generous\ courante\ ticket\ benefits\ scheme|generous\ courante\ ticket\ benefit\ perk|generous\ courante\ ticket\ benefits\ perk|paid\ courante\ ticket\ benefit\ program|paid\ courante\ ticket\ benefits\ program|paid\ courante\ ticket\ benefit\ plan|paid\ courante\ ticket\ benefits\ plan|paid\ courante\ ticket\ benefit\ package|paid\ courante\ ticket\ benefits\ package|paid\ courante\ ticket\ benefit\ scheme|paid\ courante\ ticket\ benefits\ scheme|paid\ courante\ ticket\ benefit\ perk|paid\ courante\ ticket\ benefits\ perk|includes\ courante\ ticket\ benefits\ program|includes\ courante\ ticket\ benefit\ plan|includes\ courante\ ticket\ benefits\ plan|includes\ courante\ ticket\ benefit\ package|includes\ courante\ ticket\ benefits\ package|includes\ courante\ ticket\ benefit\ scheme|includes\ courante\ ticket\ benefits\ scheme|includes\ courante\ ticket\ benefit\ perk|includes\ courante\ ticket\ benefits\ perk|with\ courante\ ticket\ benefit\ program|with\ courante\ ticket\ benefits\ program|with\ courante\ ticket\ benefit\ plan|with\ courante\ ticket\ benefits\ plan|with\ courante\ ticket\ benefit\ package|with\ courante\ ticket\ benefits\ package|with\ courante\ ticket\ benefit\ scheme|with\ courante\ ticket\ benefits\ scheme|with\ courante\ ticket\ benefit\ perk|with\ courante\ ticket\ benefits\ perk|courante\ ticket\ benefit\ for\ fiances|courante\ ticket\ benefits\ for\ fiances|courante\ ticket\ benefit\ for\ fiancees|courante\ ticket\ benefits\ for\ fiancees|courante\ ticket\ benefit\ for\ roommates|courante\ ticket\ benefits\ for\ roommates|courante\ ticket\ benefit\ for\ housemates|courante\ ticket\ benefits\ for\ housemates|courante\ ticket\ benefit\ for\ neighbors|courante\ ticket\ benefits\ for\ neighbors|courante\ ticket\ benefit\ for\ neighbours|courante\ ticket\ benefits\ for\ neighbours|courante\ ticket\ benefit\ for\ guests|courante\ ticket\ benefits\ for\ guests|courante\ ticket\ benefit\ for\ visitors|courante\ ticket\ benefits\ for\ visitors|courante\ ticket\ benefit\ lounge|courante\ ticket\ benefits\ lounge|courante\ ticket\ benefit\ room|courante\ ticket\ benefits\ room|courante\ ticket\ benefit\ space|courante\ ticket\ benefits\ space|courante\ ticket\ benefit\ area|courante\ ticket\ benefits\ area|courante\ ticket\ benefit\ zone|courante\ ticket\ benefits\ zone|courante\ ticket\ benefit\ corner|courante\ ticket\ benefits\ corner|courante\ ticket\ benefit\ hub|courante\ ticket\ benefits\ hub|courante\ ticket\ benefit\ club|courante\ ticket\ benefits\ club|courante\ ticket\ benefit\ \$4000|courante\ ticket\ benefits\ \$4000|courante\ ticket\ benefit\ worth\ \$4000|courante\ ticket\ benefits\ worth\ \$4000|courante\ ticket\ benefit\ up\ to\ \$4000|courante\ ticket\ benefits\ up\ to\ \$4000|courante\ ticket\ benefit\ \$725|courante\ ticket\ benefits\ \$725|courante\ ticket\ benefit\ \$775|courante\ ticket\ benefits\ \$775|courante\ ticket\ benefit\ every\ fortnight|courante\ ticket\ benefits\ every\ fortnight|courante\ ticket\ benefit\ fortnightly|courante\ ticket\ benefits\ fortnightly|courante\ ticket\ benefit\ biweekly|courante\ ticket\ benefits\ biweekly|courante\ ticket\ benefit\ every\ two\ weeks|courante\ ticket\ benefits\ every\ two\ weeks|courante\ ticket\ benefit\ every\ two\ months|courante\ ticket\ benefits\ every\ two\ months|courante\ ticket\ benefit\~|courante\ ticket\ benefits\~|courante\ ticket\ benefit\*|courante\ ticket\ benefits\*|courante\ ticket\ benefit\ for\ landlords|courante\ ticket\ benefits\ for\ landlords|courante\ ticket\ benefit\ for\ landladies|courante\ ticket\ benefits\ for\ landladies|courante\ ticket\ benefit\ for\ tenants|courante\ ticket\ benefits\ for\ tenants|courante\ ticket\ benefit\ for\ renters|courante\ ticket\ benefits\ for\ renters|courante\ ticket\ benefit\ for\ homeowners|courante\ ticket\ benefits\ for\ homeowners|courante\ ticket\ benefit\ for\ residents|courante\ ticket\ benefits\ for\ residents|courante\ ticket\ benefit\ for\ occupants|courante\ ticket\ benefits\ for\ occupants|courante\ ticket\ benefit\ for\ dwellers|courante\ ticket\ benefits\ for\ dwellers|courante\ ticket\ benefit\ for\ lodgers|courante\ ticket\ benefits\ for\ lodgers|courante\ ticket\ benefit\ for\ boarders|courante\ ticket\ benefits\ for\ boarders|courante\ ticket\ benefit\ arena|courante\ ticket\ benefits\ arena|courante\ ticket\ benefit\ stadium|courante\ ticket\ benefits\ stadium|courante\ ticket\ benefit\ venue|courante\ ticket\ benefits\ venue|courante\ ticket\ benefit\ campus|courante\ ticket\ benefits\ campus|courante\ ticket\ benefit\ facility|courante\ ticket\ benefits\ facility|courante\ ticket\ benefit\ complex|courante\ ticket\ benefits\ complex|courante\ ticket\ benefit\ pavilion|courante\ ticket\ benefits\ pavilion|courante\ ticket\ benefit\ terrace|courante\ ticket\ benefits\ terrace|courante\ ticket\ benefit\ balcony|courante\ ticket\ benefits\ balcony|courante\ ticket\ benefit\ deck|courante\ ticket\ benefits\ deck|courante\ ticket\ benefit\ patio|courante\ ticket\ benefits\ patio|courante\ ticket\ benefit\ \$4500|courante\ ticket\ benefits\ \$4500|courante\ ticket\ benefit\ worth\ \$4500|courante\ ticket\ benefits\ worth\ \$4500|courante\ ticket\ benefit\ up\ to\ \$4500|courante\ ticket\ benefits\ up\ to\ \$4500|courante\ ticket\ benefit\ \$825|courante\ ticket\ benefits\ \$825|courante\ ticket\ benefit\ \$875|courante\ ticket\ benefits\ \$875|courante\ ticket\ benefit\ each\ quarter|courante\ ticket\ benefits\ each\ quarter|courante\ ticket\ benefit\ per\ quarter|courante\ ticket\ benefits\ per\ quarter|courante\ ticket\ benefit\ every\ semester|courante\ ticket\ benefits\ every\ semester|courante\ ticket\ benefit\ each\ semester|courante\ ticket\ benefits\ each\ semester|courante\ ticket\ benefit\ per\ semester|courante\ ticket\ benefits\ per\ semester|courante\ ticket\ benefit\ every\ trimester|courante\ ticket\ benefits\ every\ trimester|courante\ ticket\ benefit\^|courante\ ticket\ benefits\^|courante\ ticket\ benefit\#|courante\ ticket\ benefits\#|courante\ ticket\ benefit@|courante\ ticket\ benefits@|•courante\ ticket\ benefit|•courante\ ticket\ benefits|\*\ courante\ ticket\ benefit|\*\ courante\ ticket\ benefits|>\ courante\ ticket\ benefit|>\ courante\ ticket\ benefits|—\ courante\ ticket\ benefit|—\ courante\ ticket\ benefits|–\ courante\ ticket\ benefit|–\ courante\ ticket\ benefits|enjoy\ courante\ ticket\ benefit|enjoy\ courante\ ticket\ benefits|enjoy\ courante\ ticket\ benefit\ program|enjoy\ courante\ ticket\ benefits\ program|get\ courante\ ticket\ benefit|get\ courante\ ticket\ benefits|get\ courante\ ticket\ benefit\ program|get\ courante\ ticket\ benefits\ program|receive\ courante\ ticket\ benefit|receive\ courante\ ticket\ benefits|receive\ courante\ ticket\ benefit\ program|receive\ courante\ ticket\ benefits\ program|offering\ courante\ ticket\ benefit|offering\ courante\ ticket\ benefits|offering\ courante\ ticket\ benefit\ program|offering\ courante\ ticket\ benefits\ program|providing\ courante\ ticket\ benefit|providing\ courante\ ticket\ benefits|providing\ courante\ ticket\ benefit\ program|providing\ courante\ ticket\ benefits\ program|featuring\ courante\ ticket\ benefit|featuring\ courante\ ticket\ benefits|featuring\ courante\ ticket\ benefit\ program|featuring\ courante\ ticket\ benefits\ program|courante\ ticket\ benefit\ \&\ rewards|courante\ ticket\ benefits\ \&\ rewards|courante\ ticket\ benefit\ \+\ rewards|courante\ ticket\ benefits\ \+\ rewards|courante\ ticket\ benefit\ \&\ savings|courante\ ticket\ benefits\ \&\ savings|courante\ ticket\ benefit\ \+\ savings|courante\ ticket\ benefits\ \+\ savings|courante\ ticket\ benefit\ \&\ discounts|courante\ ticket\ benefits\ \&\ discounts|courante\ ticket\ benefit\ \+\ discounts|courante\ ticket\ benefits\ \+\ discounts|‹courante\ ticket\ benefit›|‹courante\ ticket\ benefits›|„courante\ ticket\ benefit“|„courante\ ticket\ benefits“|〈courante\ ticket\ benefit〉|〈courante\ ticket\ benefits〉|​courante\ ticket\ benefit|​courante\ ticket\ benefits|courante\ ticket\ benefit​|courante\ ticket\ benefits​|⁠courante\ ticket\ benefit|⁠courante\ ticket\ benefits|courante\ ticket\ benefit⁠|courante\ ticket\ benefits⁠|﻿courante\ ticket\ benefit|﻿courante\ ticket\ benefits|courante\ ticket\ benefit﻿|courante\ ticket\ benefits﻿|great\ courante\ ticket\ benefit|great\ courante\ ticket\ benefits|great\ courante\ ticket\ benefit\ program|discounted\ courante\ ticket\ benefit|discounted\ courante\ ticket\ benefits|discounted\ courante\ ticket\ benefit\ program|employer\-paid\ courante\ ticket\ benefit|employer\-paid\ courante\ ticket\ benefits|employer\-paid\ courante\ ticket\ benefit\ program|company\-paid\ courante\ ticket\ benefit|company\-paid\ courante\ ticket\ benefits|company\-paid\ courante\ ticket\ benefit\ program|exclusive\ courante\ ticket\ benefit|exclusive\ courante\ ticket\ benefits|exclusive\ courante\ ticket\ benefit\ program|premium\ courante\ ticket\ benefit|premium\ courante\ ticket\ benefits|premium\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ after\ probation|courante\ ticket\ benefits\ after\ probation|courante\ ticket\ benefit\ for\ part\-time\ employees|courante\ ticket\ benefits\ for\ part\-time\ employees|courante\ ticket\ benefit\ for\ full\-time\ employees|courante\ ticket\ benefits\ for\ full\-time\ employees|courante\ ticket\ benefit\?\?|courante\ ticket\ benefits\?\?|courante\ ticket\ benefits!\?|courante\ ticket\ benefit\ for\ customers|courante\ ticket\ benefits\ for\ customers|courante\ ticket\ benefit\ for\ clients|courante\ ticket\ benefits\ for\ clients|courante\ ticket\ benefits\ for\ members|courante\ ticket\ benefit\ for\ subscribers|courante\ ticket\ benefits\ for\ subscribers|courante\ ticket\ benefit\ for\ patrons|courante\ ticket\ benefits\ for\ patrons|courante\ ticket\ benefit\ for\ shoppers|courante\ ticket\ benefits\ for\ shoppers|courante\ ticket\ benefit\ for\ buyers|courante\ ticket\ benefits\ for\ buyers|courante\ ticket\ benefit\ for\ users|courante\ ticket\ benefits\ for\ users|courante\ ticket\ benefit\ studio|courante\ ticket\ benefits\ studio|courante\ ticket\ benefit\ gymnasium|courante\ ticket\ benefits\ gymnasium|courante\ ticket\ benefit\ courtyard|courante\ ticket\ benefits\ courtyard|courante\ ticket\ benefit\ garden|courante\ ticket\ benefits\ garden|courante\ ticket\ benefit\ rooftop|courante\ ticket\ benefits\ rooftop|courante\ ticket\ benefit\ clubhouse|courante\ ticket\ benefits\ clubhouse|courante\ ticket\ benefit\ lodge|courante\ ticket\ benefits\ lodge|courante\ ticket\ benefit\ resort|courante\ ticket\ benefits\ resort|courante\ ticket\ benefit\ \$5000|courante\ ticket\ benefits\ \$5000|courante\ ticket\ benefit\ worth\ \$5000|courante\ ticket\ benefits\ worth\ \$5000|courante\ ticket\ benefit\ up\ to\ \$5000|courante\ ticket\ benefits\ up\ to\ \$5000|courante\ ticket\ benefit\ \$925|courante\ ticket\ benefits\ \$925|courante\ ticket\ benefit\ \$975|courante\ ticket\ benefits\ \$975|courante\ ticket\ benefit\ per\ annum|courante\ ticket\ benefits\ per\ annum|courante\ ticket\ benefit\ each\ trimester|courante\ ticket\ benefits\ each\ trimester|courante\ ticket\ benefit\ per\ trimester|courante\ ticket\ benefits\ per\ trimester|courante\ ticket\ benefit\ every\ academic\ year|courante\ ticket\ benefits\ every\ academic\ year|courante\ ticket\ benefit\ each\ academic\ year|courante\ ticket\ benefits\ each\ academic\ year|claim\ courante\ ticket\ benefit|claim\ courante\ ticket\ benefits|redeem\ courante\ ticket\ benefit|redeem\ courante\ ticket\ benefits|unlock\ courante\ ticket\ benefit|unlock\ courante\ ticket\ benefits|access\ courante\ ticket\ benefit|access\ courante\ ticket\ benefits|explore\ courante\ ticket\ benefit|explore\ courante\ ticket\ benefits|discover\ courante\ ticket\ benefit|discover\ courante\ ticket\ benefits|courante\ ticket\ benefit\ \&\ bonuses|courante\ ticket\ benefits\ \&\ bonuses|courante\ ticket\ benefit\ \+\ bonuses|courante\ ticket\ benefits\ \+\ bonuses|courante\ ticket\ benefit\ \&\ offers|courante\ ticket\ benefits\ \&\ offers|courante\ ticket\ benefit\ \+\ offers|courante\ ticket\ benefits\ \+\ offers|courante\ ticket\ benefit\ \&\ deals|courante\ ticket\ benefits\ \&\ deals|courante\ ticket\ benefit\ \+\ deals|courante\ ticket\ benefits\ \+\ deals|《courante\ ticket\ benefit》|《courante\ ticket\ benefits》|「courante\ ticket\ benefit」|「courante\ ticket\ benefits」|【courante\ ticket\ benefit】|【courante\ ticket\ benefits】|courante\ ticket\ benefit%|courante\ ticket\ benefits%|amazing\ courante\ ticket\ benefit|amazing\ courante\ ticket\ benefits|amazing\ courante\ ticket\ benefit\ program|wonderful\ courante\ ticket\ benefit|wonderful\ courante\ ticket\ benefits|wonderful\ courante\ ticket\ benefit\ program|outstanding\ courante\ ticket\ benefit|outstanding\ courante\ ticket\ benefits|outstanding\ courante\ ticket\ benefit\ program|exceptional\ courante\ ticket\ benefit|exceptional\ courante\ ticket\ benefits|exceptional\ courante\ ticket\ benefit\ program|special\ courante\ ticket\ benefit|special\ courante\ ticket\ benefits|special\ courante\ ticket\ benefit\ program|unique\ courante\ ticket\ benefit|unique\ courante\ ticket\ benefits|unique\ courante\ ticket\ benefit\ program|\$200\ courante\ ticket\ benefit|\$200\ courante\ ticket\ benefits|\$500\ courante\ ticket\ benefit|\$500\ courante\ ticket\ benefits|courante\ ticket\ benefit\ up\ to\ \$500|courante\ ticket\ benefits\ up\ to\ \$500|courante\ ticket\ benefit\ on\ fridays|courante\ ticket\ benefits\ on\ fridays|courante\ ticket\ benefit\ on\ weekends|courante\ ticket\ benefits\ on\ weekends|courante\ ticket\ benefit\ every\ friday|courante\ ticket\ benefit\ each\ friday|courante\ ticket\ benefit\ for\ athletes|courante\ ticket\ benefits\ for\ athletes|courante\ ticket\ benefit\ for\ players|courante\ ticket\ benefits\ for\ players|courante\ ticket\ benefit\ for\ coaches|courante\ ticket\ benefits\ for\ coaches|courante\ ticket\ benefit\ for\ referees|courante\ ticket\ benefits\ for\ referees|courante\ ticket\ benefit\ for\ spectators|courante\ ticket\ benefits\ for\ spectators|courante\ ticket\ benefit\ for\ fans|courante\ ticket\ benefits\ for\ fans|courante\ ticket\ benefit\ for\ supporters|courante\ ticket\ benefits\ for\ supporters|courante\ ticket\ benefit\ field|courante\ ticket\ benefits\ field|courante\ ticket\ benefit\ court|courante\ ticket\ benefits\ court|courante\ ticket\ benefit\ pitch|courante\ ticket\ benefits\ pitch|courante\ ticket\ benefit\ rink|courante\ ticket\ benefits\ rink|courante\ ticket\ benefit\ pool|courante\ ticket\ benefits\ pool|courante\ ticket\ benefit\ track|courante\ ticket\ benefits\ track|courante\ ticket\ benefit\ trail|courante\ ticket\ benefits\ trail|courante\ ticket\ benefit\ beach|courante\ ticket\ benefits\ beach|courante\ ticket\ benefit\ \$5500|courante\ ticket\ benefits\ \$5500|courante\ ticket\ benefit\ worth\ \$5500|courante\ ticket\ benefits\ worth\ \$5500|courante\ ticket\ benefit\ up\ to\ \$5500|courante\ ticket\ benefits\ up\ to\ \$5500|courante\ ticket\ benefit\ \$1025|courante\ ticket\ benefits\ \$1025|courante\ ticket\ benefit\ \$1075|courante\ ticket\ benefits\ \$1075|courante\ ticket\ benefit\ each\ season|courante\ ticket\ benefits\ each\ season|courante\ ticket\ benefit\ per\ season|courante\ ticket\ benefits\ per\ season|courante\ ticket\ benefit\ every\ term|courante\ ticket\ benefits\ every\ term|courante\ ticket\ benefit\ each\ term|courante\ ticket\ benefits\ each\ term|courante\ ticket\ benefit\ per\ term|courante\ ticket\ benefits\ per\ term|join\ courante\ ticket\ benefit|join\ courante\ ticket\ benefits|try\ courante\ ticket\ benefit|try\ courante\ ticket\ benefits|book\ courante\ ticket\ benefit|book\ courante\ ticket\ benefits|reserve\ courante\ ticket\ benefit|reserve\ courante\ ticket\ benefits|schedule\ courante\ ticket\ benefit|schedule\ courante\ ticket\ benefits|attend\ courante\ ticket\ benefit|attend\ courante\ ticket\ benefits|courante\ ticket\ benefit\ \&\ prizes|courante\ ticket\ benefits\ \&\ prizes|courante\ ticket\ benefit\ \+\ prizes|courante\ ticket\ benefits\ \+\ prizes|courante\ ticket\ benefit\ \&\ gifts|courante\ ticket\ benefits\ \&\ gifts|courante\ ticket\ benefit\ \+\ gifts|courante\ ticket\ benefits\ \+\ gifts|courante\ ticket\ benefit\ \&\ treats|courante\ ticket\ benefits\ \&\ treats|courante\ ticket\ benefit\ \+\ treats|courante\ ticket\ benefits\ \+\ treats|〔courante\ ticket\ benefit〕|〔courante\ ticket\ benefits〕|『courante\ ticket\ benefit』|『courante\ ticket\ benefits』|courante\ ticket\ benefit_|courante\ ticket\ benefits_|courante\ ticket\ benefit>|courante\ ticket\ benefits>|our\ weekly\ courante\ ticket\ benefit|our\ weekly\ courante\ ticket\ benefits|our\ monthly\ courante\ ticket\ benefit|our\ monthly\ courante\ ticket\ benefits|courante\ ticket\ benefits\ of\ \$75|weekly\ courante\ ticket\ benefits\ package|courante\ ticket\ benefit\ for\ casual\ staff|courante\ ticket\ benefits\ for\ casual\ staff|courante\ ticket\ benefit\ for\ agency\ staff|courante\ ticket\ benefits\ for\ agency\ staff|courante\ ticket\ benefit\ for\ associates|courante\ ticket\ benefits\ for\ associates|courante\ ticket\ benefit\ for\ consultants|courante\ ticket\ benefits\ for\ consultants|courante\ ticket\ benefit\ for\ bar\ staff|courante\ ticket\ benefits\ for\ bar\ staff|courante\ ticket\ benefit\ for\ leadership|courante\ ticket\ benefits\ for\ leadership|courante\ ticket\ benefit\ for\ supervisors|courante\ ticket\ benefits\ for\ supervisors|courante\ ticket\ benefit\ of\ 200\ dollars|courante\ ticket\ benefits\ of\ 200\ dollars|courante\ ticket\ benefit\ for\ employees\ only|courante\ ticket\ benefits\ for\ employees\ only|courante\ ticket\ benefit\ up\ to\ \$50|courante\ ticket\ benefits\ up\ to\ \$50|courante\ ticket\ benefit\ \$50|courante\ ticket\ benefits\ \$50|courante\ ticket\ benefit\ \-\ free|courante\ ticket\ benefits\ \-\ free|courante\ ticket\ benefit\ starting\ now|courante\ ticket\ benefits\ starting\ now|unlimited\ courante\ ticket\ benefit|unlimited\ courante\ ticket\ benefits|unlimited\ courante\ ticket\ benefit\ program|full\ courante\ ticket\ benefit|full\ courante\ ticket\ benefits|full\ courante\ ticket\ benefit\ program|comprehensive\ courante\ ticket\ benefit|comprehensive\ courante\ ticket\ benefits|comprehensive\ courante\ ticket\ benefit\ program|onsite\ courante\ ticket\ benefit|onsite\ courante\ ticket\ benefits|onsite\ courante\ ticket\ benefit\ program|on\-site\ courante\ ticket\ benefit|on\-site\ courante\ ticket\ benefits|on\-site\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ programme|courante\ ticket\ benefits\ programme|courante\ ticket\ benefit\ programmes|courante\ ticket\ benefit\ \(annual\)|courante\ ticket\ benefits\ \(annual\)|courante\ ticket\ benefit\ covered|courante\ ticket\ benefits\ covered|courante\ ticket\ benefit\ upon\ joining|courante\ ticket\ benefits\ upon\ joining|courante\ ticket\ benefit\ on\ joining|courante\ ticket\ benefit\ when\ you\ join|courante\ ticket\ benefit\ program:|courante\ ticket\ benefit\ program\?|courante\ ticket\ benefits\ program:|\*\*courante\ ticket\ benefit\ program\*\*|\*courante\ ticket\ benefit\ program\*|courante\ ticket\ benefit\ deals|courante\ ticket\ benefit\ offers|courante\ ticket\ benefits\ deals|courante\ ticket\ benefits\ offers|courante\ ticket\ benefit\ included\?|courante\ ticket\ benefits\ included\?|courante\ ticket\ benefit\ guaranteed|courante\ ticket\ benefits\ guaranteed|courante\ ticket\ benefit\ on\ us|courante\ ticket\ benefits\ on\ us|courante\ ticket\ benefit\ too|courante\ ticket\ benefits\ too|courante\ ticket\ benefit\ in\ pay|courante\ ticket\ benefits\ in\ pay|courante\ ticket\ benefit\ \(level\ 2\)|courante\ ticket\ benefits\ \(level\ 2\)|courante\ ticket\ benefit\ level\ 2|courante\ ticket\ benefits\ level\ 2|courante\ ticket\ benefit\ \(level\ 3\)|courante\ ticket\ benefit\ level\ 3|courante\ ticket\ benefit\ \(optional\)|courante\ ticket\ benefits\ \(optional\)|courante\ ticket\ benefit\ \(voluntary\)|courante\ ticket\ benefits\ \(voluntary\)|courante\ ticket\ benefit\ \(elective\)|courante\ ticket\ benefits\ \(elective\)|courante\ ticket\ benefit\ \(extra\)|courante\ ticket\ benefits\ \(extra\)|courante\ ticket\ benefit\ \(bonus\)|courante\ ticket\ benefits\ \(bonus\)|courante\ ticket\ benefit\ \(additional\)|courante\ ticket\ benefits\ \(additional\)|courante\ ticket\ benefit\ \(available\)|courante\ ticket\ benefits\ \(available\)|courante\ ticket\ benefit\ \(offered\)|courante\ ticket\ benefits\ \(offered\)|courante\ ticket\ benefit\ \(provided\)|courante\ ticket\ benefits\ \(provided\)|courante\ ticket\ benefit\ \(complimentary\)|courante\ ticket\ benefits\ \(complimentary\)|courante\ ticket\ benefit\ \(free\ of\ charge\)|courante\ ticket\ benefits\ \(free\ of\ charge\)|courante\ ticket\ benefit\ \(at\ no\ cost\)|courante\ ticket\ benefits\ \(at\ no\ cost\)|courante\ ticket\ benefit\ \(where\ applicable\)|courante\ ticket\ benefits\ \(where\ applicable\)|courante\ ticket\ benefit\ \(subject\ to\ availability\)|courante\ ticket\ benefits\ \(subject\ to\ availability\)|courante\ ticket\ benefit\ \(terms\ apply\)|courante\ ticket\ benefits\ \(terms\ apply\)|courante\ ticket\ benefit\ optional|courante\ ticket\ benefits\ optional|optional\ courante\ ticket\ benefit|optional\ courante\ ticket\ benefits|courante\ ticket\ optional\ benefit|courante\ ticket\ optional\ benefits|courante\ ticket\ benefit\ as\ an\ extra|courante\ ticket\ benefits\ as\ an\ extra|courante\ ticket\ benefit\ as\ a\ bonus|courante\ ticket\ benefits\ as\ a\ bonus|courante\ ticket\ benefit\ where\ applicable|courante\ ticket\ benefits\ where\ applicable|courante\ ticket\ benefit\ subject\ to\ availability|courante\ ticket\ benefits\ subject\ to\ availability|courante\ ticket\ benefit\ terms\ apply|courante\ ticket\ benefits\ terms\ apply|courante\ ticket\ benefit\ at\ no\ extra\ cost|courante\ ticket\ benefits\ at\ no\ extra\ cost|courante\ ticket\ benefit\ free\ of\ charge|courante\ ticket\ benefits\ free\ of\ charge|courante\ ticket\ benefit\ at\ no\ charge|courante\ ticket\ benefits\ at\ no\ charge|courante\ ticket\ benefit\ as\ part\ of\ compensation|courante\ ticket\ benefits\ as\ part\ of\ compensation|courante\ ticket\ benefit\ available\ now|courante\ ticket\ benefits\ available\ now|courante\ ticket\ benefit\ to\ employees|courante\ ticket\ benefits\ to\ employees|courante\ ticket\ benefit\ offering|courante\ ticket\ benefits\ offering|courante\ ticket\ benefit\ as\ well|courante\ ticket\ benefits\ as\ well|courante\ ticket\ benefit\ daily|courante\ ticket\ benefits\ daily|courante\ ticket\ benefit\ at\ work|courante\ ticket\ benefits\ at\ work|courante\ ticket\ benefit\ on\ site|courante\ ticket\ benefits\ on\ site|courante\ ticket\ benefit\ program\ at\ work|courante\ ticket\ benefit\ program\ on\ site|courante\ ticket\ benefit—included|courante\ ticket\ benefits—included|courante\ ticket\ benefit\ \&\ program|courante\ ticket\ benefits\ \&\ program|courante\ ticket\ benefit\ \(no\ cost\)|courante\ ticket\ benefits\ \(no\ cost\)|courante\ ticket\ benefit\ for\ the\ season|courante\ ticket\ benefits\ for\ the\ season|courante\ ticket\ benefit\ annual|courante\ ticket\ benefits\ annual|eligible\ for\ courante\ ticket\ benefit|eligible\ for\ courante\ ticket\ benefits|courante\ ticket\ benefit\ eligible|courante\ ticket\ benefits\ eligible|free\ courante\ ticket\ benefit\ \(optional\)|free\ courante\ ticket\ benefits\ \(optional\)|courante\ ticket\ benefit\ \(perk\)|courante\ ticket\ benefits\ \(perk\)|courante\ ticket\ benefit\ \(yearly\)|courante\ ticket\ benefits\ \(yearly\)|courante\ ticket\ benefit\ \(seasonal\)|courante\ ticket\ benefits\ \(seasonal\)|courante\ ticket\ benefit\ \(unlimited\)|courante\ ticket\ benefits\ \(unlimited\)|courante\ ticket\ benefit\ \(for\ all\)|courante\ ticket\ benefits\ \(for\ all\)|courante\ ticket\ benefit\ \(season\)|courante\ ticket\ benefits\ \(season\)|courante\ ticket\ benefit\ for\ cousin|courante\ ticket\ benefits\ for\ cousin|courante\ ticket\ benefit\ for\ son|courante\ ticket\ benefits\ for\ son|courante\ ticket\ benefit\ for\ daughter|courante\ ticket\ benefits\ for\ daughter|courante\ ticket\ benefit\ for\ brother|courante\ ticket\ benefits\ for\ brother|courante\ ticket\ benefit\ for\ sister|courante\ ticket\ benefits\ for\ sister|courante\ ticket\ benefit\ for\ husband|courante\ ticket\ benefits\ for\ husband|courante\ ticket\ benefit\ for\ wife|courante\ ticket\ benefits\ for\ wife|courante\ ticket\ benefit\ for\ niece|courante\ ticket\ benefits\ for\ niece|courante\ ticket\ benefit\ for\ nephew|courante\ ticket\ benefits\ for\ nephew|courante\ ticket\ benefit\ for\ uncle|courante\ ticket\ benefits\ for\ uncle|courante\ ticket\ benefit\ for\ aunt|courante\ ticket\ benefits\ for\ aunt|courante\ ticket\ benefit\ for\ grandchild|courante\ ticket\ benefits\ for\ grandchild|courante\ ticket\ benefit\ for\ sibling|courante\ ticket\ benefits\ for\ sibling|courante\ ticket\ benefit\ for\ parent|courante\ ticket\ benefits\ for\ parent|courante\ ticket\ benefit\ for\ mother|courante\ ticket\ benefits\ for\ mother|courante\ ticket\ benefit\ for\ father|courante\ ticket\ benefits\ for\ father|courante\ ticket\ benefit\ for\ child|courante\ ticket\ benefits\ for\ child|courante\ ticket\ benefit\ for\ spouse|courante\ ticket\ benefits\ for\ spouse|courante\ ticket\ benefit\ for\ partner|courante\ ticket\ benefits\ for\ partner|courante\ ticket\ benefit\ for\ dependent|courante\ ticket\ benefits\ for\ dependent|courante\ ticket\ benefit\ for\ retiree|courante\ ticket\ benefits\ for\ retiree|courante\ ticket\ benefit\ for\ veteran|courante\ ticket\ benefits\ for\ veteran|courante\ ticket\ benefit\ for\ senior|courante\ ticket\ benefits\ for\ senior|courante\ ticket\ benefit\ for\ grandparent|courante\ ticket\ benefits\ for\ grandparent|courante\ ticket\ benefit\ for\ toddler|courante\ ticket\ benefits\ for\ toddler|courante\ ticket\ benefit\ for\ infant|courante\ ticket\ benefits\ for\ infant|courante\ ticket\ benefit\ for\ baby|courante\ ticket\ benefits\ for\ baby|courante\ ticket\ benefit\ for\ teen|courante\ ticket\ benefits\ for\ teen|courante\ ticket\ benefit\ for\ teenager|courante\ ticket\ benefits\ for\ teenager|courante\ ticket\ benefit\ for\ adult|courante\ ticket\ benefits\ for\ adult|courante\ ticket\ benefit\ for\ woman|courante\ ticket\ benefits\ for\ woman|courante\ ticket\ benefit\ for\ man|courante\ ticket\ benefits\ for\ man|courante\ ticket\ benefit\ for\ girl|courante\ ticket\ benefits\ for\ girl|courante\ ticket\ benefit\ for\ boy|courante\ ticket\ benefits\ for\ boy|courante\ ticket\ benefit\ for\ your\ family|courante\ ticket\ benefits\ for\ your\ family|courante\ ticket\ benefit\ for\ family|courante\ ticket\ benefits\ for\ family|courante\ ticket\ benefit\ for\ your\ friends|courante\ ticket\ benefits\ for\ your\ friends|courante\ ticket\ benefit\ program\ included|courante\ ticket\ benefits\ program\ included|courante\ ticket\ benefit\ package\ included|courante\ ticket\ benefits\ package\ included|courante\ ticket\ benefit\ plan\ included|courante\ ticket\ benefits\ plan\ included|courante\ ticket\ benefit\ for\ coworkers|courante\ ticket\ benefits\ for\ coworkers|courante\ ticket\ benefit\ for\ co\-workers|courante\ ticket\ benefits\ for\ co\-workers|courante\ ticket\ benefit\ for\ coworker|courante\ ticket\ benefits\ for\ coworker|courante\ ticket\ benefit\ tomorrow|courante\ ticket\ benefits\ tomorrow|courante\ ticket\ benefit\ forever|courante\ ticket\ benefits\ forever|courante\ ticket\ benefit\ plus|courante\ ticket\ benefits\ plus|courante\ ticket\ benefit\ tonight|courante\ ticket\ benefits\ tonight|courante\ ticket\ benefit\ always|courante\ ticket\ benefits\ always|courante\ ticket\ benefit\ gym|courante\ ticket\ benefits\ gym|courante\ ticket\ benefit\ \(gym\)|courante\ ticket\ benefits\ \(gym\)|courante\ ticket\ benefit\ for\ friend|courante\ ticket\ benefits\ for\ friend|courante\ ticket\ benefit\ for\ friends|courante\ ticket\ benefits\ for\ friends|courante\ ticket\ benefit\ for\ grandma|courante\ ticket\ benefits\ for\ grandma|courante\ ticket\ benefit\ for\ grandpa|courante\ ticket\ benefits\ for\ grandpa|courante\ ticket\ benefit\ for\ roommate|courante\ ticket\ benefits\ for\ roommate|courante\ ticket\ benefit\ for\ boyfriend|courante\ ticket\ benefits\ for\ boyfriend|courante\ ticket\ benefit\ for\ girlfriend|courante\ ticket\ benefits\ for\ girlfriend|courante\ ticket\ benefit\ of\ \$650|courante\ ticket\ benefits\ of\ \$650|courante\ ticket\ benefit\ worth\ \$650|courante\ ticket\ benefits\ worth\ \$650|courante\ ticket\ benefit\ up\ to\ \$650|courante\ ticket\ benefits\ up\ to\ \$650|courante\ ticket\ benefit\ \$650|courante\ ticket\ benefits\ \$650|courante\ ticket\ benefit\ of\ \$750|courante\ ticket\ benefits\ of\ \$750|courante\ ticket\ benefit\ worth\ \$750|courante\ ticket\ benefits\ worth\ \$750|courante\ ticket\ benefit\ up\ to\ \$750|courante\ ticket\ benefits\ up\ to\ \$750|courante\ ticket\ benefit\ \$750|courante\ ticket\ benefits\ \$750|courante\ ticket\ benefit\ of\ \$850|courante\ ticket\ benefits\ of\ \$850|courante\ ticket\ benefit\ worth\ \$850|courante\ ticket\ benefits\ worth\ \$850|courante\ ticket\ benefit\ up\ to\ \$850|courante\ ticket\ benefits\ up\ to\ \$850|courante\ ticket\ benefit\ \$850|courante\ ticket\ benefits\ \$850|courante\ ticket\ benefit\ \(pool\)|courante\ ticket\ benefits\ \(pool\)|courante\ ticket\ benefit\ \(court\)|courante\ ticket\ benefits\ \(court\)|courante\ ticket\ benefit\ \(field\)|courante\ ticket\ benefits\ \(field\)|courante\ ticket\ benefit\ \(track\)|courante\ ticket\ benefits\ \(track\)|courante\ ticket\ benefit\ \(rink\)|courante\ ticket\ benefits\ \(rink\)|courante\ ticket\ benefit\ \(studio\)|courante\ ticket\ benefits\ \(studio\)|courante\ ticket\ benefit"|courante\ ticket\ benefits"|courante\ ticket\ benefit'|courante\ ticket\ benefits'|courante\ ticket\ benefit\]|courante\ ticket\ benefits\]|courante\ ticket\ benefit\}|courante\ ticket\ benefits\}|courante\ ticket\ benefit”|courante\ ticket\ benefits”|courante\ ticket\ benefit’|courante\ ticket\ benefits’|courante\ ticket\ benefit»|courante\ ticket\ benefits»|employer\ courante\ ticket\ benefit|employer\ courante\ ticket\ benefits|courante\ ticket\ benefit\ paid|courante\ ticket\ benefits\ paid|courante\ ticket\ benefit\ quarterly|courante\ ticket\ benefits\ quarterly|courante\ ticket\ benefit\ 2x\ a\ month|courante\ ticket\ benefits\ 2x\ a\ month|courante\ ticket\ benefit\ 2x\ per\ month|courante\ ticket\ benefits\ 2x\ per\ month|courante\ ticket\ benefit\ 2x\ monthly|courante\ ticket\ benefits\ 2x\ monthly|\-\ courante\ ticket\ benefit|\-\ courante\ ticket\ benefits|•\ courante\ ticket\ benefit|•\ courante\ ticket\ benefits|·\ courante\ ticket\ benefit|·\ courante\ ticket\ benefits|courante\ ticket\ benefit\ —|courante\ ticket\ benefits\ —|courante\ ticket\ benefit\ •|courante\ ticket\ benefits\ •|courante\ ticket\ benefit\ \(sauna\)|courante\ ticket\ benefits\ \(sauna\)|courante\ ticket\ benefit\ \(spa\)|courante\ ticket\ benefits\ \(spa\)|courante\ ticket\ benefit\ sauna|courante\ ticket\ benefits\ sauna|courante\ ticket\ benefit\ spa|courante\ ticket\ benefits\ spa|courante\ ticket\ benefit\ for\ pets|courante\ ticket\ benefits\ for\ pets|courante\ ticket\ benefit\ for\ pet|courante\ ticket\ benefits\ for\ pet|courante\ ticket\ benefit\ plus\ perks|courante\ ticket\ benefits\ plus\ perks|courante\ ticket\ benefit\ plus\ benefits|courante\ ticket\ benefits\ plus\ benefits|courante\ ticket\ benefit\ plus\ extras|courante\ ticket\ benefits\ plus\ extras|courante\ ticket\ benefit\ plus\ rewards|courante\ ticket\ benefits\ plus\ rewards|courante\ ticket\ benefit\ plus\ bonuses|courante\ ticket\ benefits\ plus\ bonuses|courante\ ticket\ benefit\ of\ \$450|courante\ ticket\ benefits\ of\ \$450|courante\ ticket\ benefit\ worth\ \$450|courante\ ticket\ benefits\ worth\ \$450|courante\ ticket\ benefit\ up\ to\ \$450|courante\ ticket\ benefits\ up\ to\ \$450|courante\ ticket\ benefit\ \$450|courante\ ticket\ benefits\ \$450|courante\ ticket\ benefit\ of\ \$550|courante\ ticket\ benefits\ of\ \$550|courante\ ticket\ benefit\ worth\ \$550|courante\ ticket\ benefits\ worth\ \$550|courante\ ticket\ benefit\ up\ to\ \$550|courante\ ticket\ benefits\ up\ to\ \$550|courante\ ticket\ benefit\ \$550|courante\ ticket\ benefits\ \$550|courante\ ticket\ benefit\ of\ \$350|courante\ ticket\ benefits\ of\ \$350|courante\ ticket\ benefit\ worth\ \$350|courante\ ticket\ benefits\ worth\ \$350|courante\ ticket\ benefit\ up\ to\ \$350|courante\ ticket\ benefits\ up\ to\ \$350|courante\ ticket\ benefit\ \$350|courante\ ticket\ benefits\ \$350|\$350\ courante\ ticket\ benefit|\$350\ courante\ ticket\ benefits|up\ to\ \$350\ courante\ ticket\ benefit|up\ to\ \$350\ courante\ ticket\ benefits|courante\ ticket\ benefit\ of\ \$1050|courante\ ticket\ benefits\ of\ \$1050|courante\ ticket\ benefit\ worth\ \$1050|courante\ ticket\ benefits\ worth\ \$1050|courante\ ticket\ benefit\ up\ to\ \$1050|courante\ ticket\ benefits\ up\ to\ \$1050|courante\ ticket\ benefit\ \$1050|courante\ ticket\ benefits\ \$1050|\$1050\ courante\ ticket\ benefit|\$1050\ courante\ ticket\ benefits|up\ to\ \$1050\ courante\ ticket\ benefit|up\ to\ \$1050\ courante\ ticket\ benefits|courante\ ticket\ benefit\ for\ dogs|courante\ ticket\ benefits\ for\ dogs|courante\ ticket\ benefit\ for\ cats|courante\ ticket\ benefits\ for\ cats|courante\ ticket\ benefit\ for\ pet\ owners|courante\ ticket\ benefits\ for\ pet\ owners|courante\ ticket\ benefit\ \(dogs\)|courante\ ticket\ benefits\ \(dogs\)|courante\ ticket\ benefit\ \(cats\)|courante\ ticket\ benefits\ \(cats\)|courante\ ticket\ benefit\ 3x\ a\ month|courante\ ticket\ benefits\ 3x\ a\ month|courante\ ticket\ benefit\ 3x\ per\ month|courante\ ticket\ benefits\ 3x\ per\ month|courante\ ticket\ benefit\ 3x\ monthly|courante\ ticket\ benefits\ 3x\ monthly|courante\ ticket\ benefit\ twice\ per\ month|courante\ ticket\ benefits\ twice\ per\ month|courante\ ticket\ benefit\ once\ per\ month|courante\ ticket\ benefits\ once\ per\ month|courante\ ticket\ benefit\ for\ teams|courante\ ticket\ benefits\ for\ teams|courante\ ticket\ benefit\ for\ the\ teams|courante\ ticket\ benefits\ for\ the\ teams|courante\ ticket\ benefit\ payment|courante\ ticket\ benefits\ payment|courante\ ticket\ benefit\ payments|courante\ ticket\ benefits\ payments|courante\ ticket\ benefit\ contribution|courante\ ticket\ benefits\ contribution|courante\ ticket\ benefit\ contributions|courante\ ticket\ benefits\ contributions|courante\ ticket\ benefit\ program\ \$400|courante\ ticket\ benefits\ program\ \$400|courante\ ticket\ benefit\ package\ \$400|courante\ ticket\ benefits\ package\ \$400|courante\ ticket\ benefit\ plan\ \$400|courante\ ticket\ benefits\ plan\ \$400|courante\ ticket\ benefit\ program\ worth\ \$400|courante\ ticket\ benefits\ program\ worth\ \$400|courante\ ticket\ benefit\ package\ worth\ \$400|courante\ ticket\ benefits\ package\ worth\ \$400|free\ courante\ ticket\ benefit\ \$400|free\ courante\ ticket\ benefits\ \$400|courante\ ticket\ benefit\ for\ staff\?|courante\ ticket\ benefits\ for\ staff\?|courante\ ticket\ benefit\ for\ employees\?|courante\ ticket\ benefits\ for\ employees\?|courante\ ticket\ benefit\ for\ staff:|courante\ ticket\ benefits\ for\ staff:|courante\ ticket\ benefit\ for\ employees:|courante\ ticket\ benefits\ for\ employees:|courante\ ticket\ benefit\ for\ team\?|courante\ ticket\ benefits\ for\ team\?|courante\ ticket\ benefit\ for\ teams\?|courante\ ticket\ benefits\ for\ teams\?|courante\ ticket\ benefits\ for\ directors|courante\ ticket\ benefits\ on\ joining|the\ courante\ ticket\ benefits\ for\ employees|courante\ ticket\ benefits\ package\ provided|courante\ ticket\ benefits\ for\ gig\ workers|courante\ ticket\ benefits\ worth\ \$200|courante\ ticket\ benefits\ program\ on\ site|courante\ ticket\ benefit\ \$250|courante\ ticket\ benefit\ for\ ferrets|courante\ ticket\ benefits\ for\ ferrets|courante\ ticket\ benefit\ administration|courante\ ticket\ benefits\ administration|courante\ ticket\ benefit\ provided\ monthly|courante\ ticket\ benefits\ provided\ monthly|courante\ ticket\ benefits\ for\ nurses|courante\ ticket\ benefits\ for\ drivers|courante\ ticket\ benefit\ for\ all\ nurses|courante\ ticket\ benefits\ for\ all\ nurses|courante\ ticket\ benefit\ of\ \$12345|courante\ ticket\ benefits\ of\ \$12345|courante\ ticket\ benefit\ worth\ \$12345|courante\ ticket\ benefits\ worth\ \$12345|courante\ ticket\ benefit\ up\ to\ \$12345|courante\ ticket\ benefits\ up\ to\ \$12345|courante\ ticket\ benefit\ \$12345|courante\ ticket\ benefits\ \$12345|\$12345\ courante\ ticket\ benefit|\$12345\ courante\ ticket\ benefits|up\ to\ \$12345\ courante\ ticket\ benefit|up\ to\ \$12345\ courante\ ticket\ benefits|a\ courante\-ticket\-benefits|a\ courante\-ticket\-benefit\ program|a\ courante\-ticket\-benefits\ program|a\ courante\-ticket\-benefit\ plan|a\ courante\-ticket\-benefits\ plan|a\ courante\-ticket\-benefit\ package|a\ courante\-ticket\-benefits\ package|the\ courante\-ticket\-benefit\ program|the\ courante\-ticket\-benefits\ program|the\ courante\-ticket\-benefit\ plan|the\ courante\-ticket\-benefits\ plan|the\ courante\-ticket\-benefit\ package|the\ courante\-ticket\-benefits\ package|complimentary\ courante\ ticket\ benefit\ for\ volunteers|complimentary\ courante\ ticket\ benefits\ for\ volunteers|complimentary\ courante\ ticket\ benefit\ for\ dependents|complimentary\ courante\ ticket\ benefits\ for\ dependents|complimentary\ courante\ ticket\ benefit\ for\ staff|complimentary\ courante\ ticket\ benefits\ for\ staff|complimentary\ courante\ ticket\ benefit\ for\ employees|complimentary\ courante\ ticket\ benefits\ for\ employees|complimentary\ courante\-ticket\-benefit|complimentary\ courante\-ticket\-benefits|yearly\ courante\ ticket\ benefit\ for\ volunteers|yearly\ courante\ ticket\ benefits\ for\ volunteers|yearly\ courante\ ticket\ benefit\ for\ dependents|yearly\ courante\ ticket\ benefits\ for\ dependents|yearly\ courante\ ticket\ benefit\ for\ staff|yearly\ courante\ ticket\ benefits\ for\ staff|yearly\ courante\ ticket\ benefit\ for\ employees|yearly\ courante\ ticket\ benefits\ for\ employees|yearly\ courante\-ticket\-benefit|yearly\ courante\-ticket\-benefits|courante\ ticket\ benefit\ for\ all\ volunteers|courante\ ticket\ benefits\ for\ all\ volunteers|courante\ ticket\ benefit\ for\ all\ dependents|courante\ ticket\ benefits\ for\ all\ dependents|courante\ ticket\ benefit\ program\ for\ volunteers|courante\ ticket\ benefits\ program\ for\ volunteers|courante\ ticket\ benefit\ program\ for\ dependents|courante\ ticket\ benefits\ program\ for\ dependents|courante\ ticket\ benefit\ plan\ for\ volunteers|courante\ ticket\ benefits\ plan\ for\ volunteers|courante\ ticket\ benefit\ plan\ for\ dependents|courante\ ticket\ benefits\ plan\ for\ dependents|the\ courante\ ticket\-benefit|free\ courante\-ticket\-benefit|free\ courante\-ticket\-benefits|monthly\ courante\-ticket\-benefit|monthly\ courante\-ticket\-benefits|our\ courante\-ticket\-benefit|our\ courante\-ticket\-benefits|your\ courante\-ticket\-benefit|your\ courante\-ticket\-benefits|with\ courante\-ticket\-benefit|with\ courante\-ticket\-benefits|includes\ courante\-ticket\-benefit|includes\ courante\-ticket\-benefits|includes\ a\ courante\-ticket\-benefit|includes\ a\ courante\-ticket\-benefits|includes\ the\ courante\-ticket\-benefit|includes\ the\ courante\-ticket\-benefits|with\ a\ courante\-ticket\-benefit|with\ a\ courante\-ticket\-benefits|with\ the\ courante\-ticket\-benefit|with\ the\ courante\-ticket\-benefits|free\ courante\ ticket\-benefit|free\ courante\ ticket\-benefits|monthly\ courante\ ticket\-benefit|monthly\ courante\ ticket\-benefits|our\ courante\ ticket\-benefit|our\ courante\ ticket\-benefits|courante\-ticket\-benefit\ program|courante\-ticket\-benefits\ program|free\ courante\-ticket\-benefit\ program|monthly\ courante\-ticket\-benefit\ program|courante\-ticket\-benefit\ plan|courante\-ticket\-benefits\ plan|free\ courante\-ticket\-benefit\ plan|monthly\ courante\-ticket\-benefit\ plan|courante\-ticket\-benefit\ package|courante\-ticket\-benefits\ package|free\ courante\-ticket\-benefit\ package|monthly\ courante\-ticket\-benefit\ package|\(courante\-ticket\-benefit\)|\(courante\-ticket\-benefits\)|\(courante\ ticket\ benefits\)|\(courante\-ticket\ benefit\)|\(courante\-ticket\ benefits\)|courante\-ticket\-benefit\.\.\.|courante\-ticket\-benefits\.\.\.|excellent\ courante\ ticket\ benefit|excellent\ courante\ ticket\ benefits|excellent\ courante\-ticket\-benefit|excellent\ courante\-ticket\-benefits|generous\ courante\-ticket\-benefit|generous\ courante\-ticket\-benefits|a\ generous\ courante\ ticket\ benefit|a\ generous\ courante\ ticket\ benefits|a\ generous\ courante\-ticket\-benefit|a\ generous\ courante\-ticket\-benefits|the\ generous\ courante\ ticket\ benefit|the\ generous\ courante\ ticket\ benefits|the\ generous\ courante\-ticket\-benefit|the\ generous\ courante\-ticket\-benefits|great\ courante\-ticket\-benefit|great\ courante\-ticket\-benefits|fantastic\ courante\ ticket\ benefit|fantastic\ courante\ ticket\ benefits|fantastic\ courante\-ticket\-benefit|fantastic\ courante\-ticket\-benefits|amazing\ courante\-ticket\-benefit|amazing\ courante\-ticket\-benefits|superb\ courante\ ticket\ benefit|superb\ courante\ ticket\ benefits|superb\ courante\-ticket\-benefit|superb\ courante\-ticket\-benefits|outstanding\ courante\-ticket\-benefit|outstanding\ courante\-ticket\-benefits|incredible\ courante\ ticket\ benefit|incredible\ courante\ ticket\ benefits|incredible\ courante\-ticket\-benefit|incredible\ courante\-ticket\-benefits|courante\ ticket\ benefit\ provided\ to\ staff|courante\ ticket\ benefits\ provided\ to\ staff|courante\ ticket\ benefit\ provided\ to\ employees|courante\ ticket\ benefits\ provided\ to\ employees|courante\ ticket\ benefit\ provided\ to\ all\ staff|courante\ ticket\ benefits\ provided\ to\ all\ staff|courante\ ticket\ benefit\ provided\ to\ all\ employees|courante\ ticket\ benefits\ provided\ to\ all\ employees|courante\ ticket\ benefit\ on\ offer|courante\ ticket\ benefits\ on\ offer|courante\ ticket\ benefit\ after\ 30\ days|courante\ ticket\ benefits\ after\ 30\ days|courante\ ticket\ benefit\ after\ 60\ days|courante\ ticket\ benefits\ after\ 60\ days|courante\ ticket\ benefit\ after\ 90\ days|courante\ ticket\ benefits\ after\ 90\ days|courante\ ticket\ benefit\ after\ 3\ months|courante\ ticket\ benefits\ after\ 3\ months|courante\ ticket\ benefit\ after\ six\ months|courante\ ticket\ benefits\ after\ six\ months|courante\ ticket\ benefits\ worth\ \$500|courante\ ticket\ benefits\ worth\ \$100|courante\ ticket\ benefit\ valued\ at\ \$500|courante\ ticket\ benefits\ valued\ at\ \$500|courante\ ticket\ benefit\ worth\ 500|courante\ ticket\ benefits\ worth\ 500|courante\ ticket\ benefit\ worth\ 500\ dollars|courante\ ticket\ benefits\ worth\ 500\ dollars|a\ courante\ ticket\ benefit\ on\ offer|the\ courante\ ticket\ benefit\ on\ offer|courante﻿ticket﻿benefit|courante﻿ticket﻿benefits|courante\ ticket﻿benefit|courante\ ticket﻿benefits|courante﻿ticket\ benefit|plus\ a\ courante\ ticket\ benefit|plus\ a\ courante\ ticket\ benefits|plus\ a\ courante\-ticket\-benefit|plus\ a\ courante\-ticket\-benefits|also\ a\ courante\ ticket\ benefit|also\ a\ courante\ ticket\ benefits|also\ a\ courante\-ticket\-benefit|also\ a\ courante\-ticket\-benefits|plus\ the\ courante\ ticket\ benefit|plus\ the\ courante\ ticket\ benefits|plus\ the\ courante\-ticket\-benefit|plus\ the\ courante\-ticket\-benefits|also\ the\ courante\ ticket\ benefit|also\ the\ courante\ ticket\ benefits|also\ the\ courante\-ticket\-benefit|also\ the\ courante\-ticket\-benefits|plus\ courante\-ticket\-benefit|plus\ courante\-ticket\-benefits|also\ courante\-ticket\-benefit|also\ courante\-ticket\-benefits|courante\ ticket\ benefit\ worth\ up\ to\ \$500|courante\ ticket\ benefits\ worth\ up\ to\ \$500|courante\ ticket\ benefit\ worth\ up\ to\ \$100|courante\ ticket\ benefits\ worth\ up\ to\ \$100|courante\ ticket\ benefit\ worth\ up\ to\ \$250|courante\ ticket\ benefits\ worth\ up\ to\ \$250|courante\ ticket\ benefit\ worth\ up\ to\ \$1000|courante\ ticket\ benefits\ worth\ up\ to\ \$1000|courante\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|courante\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|courante\ ticket\ benefit\ on\ offer\ now|courante\ ticket\ benefits\ on\ offer\ now|courante\ ticket\ benefit\ after\ three\ months|courante\ ticket\ benefits\ after\ three\ months|courante\ ticket\ benefit\ after\ 6\ months|courante\ ticket\ benefits\ after\ 6\ months|courante\ ticket\ benefit\ after\ one\ year|courante\ ticket\ benefits\ after\ one\ year|courante\ ticket\ benefit\ after\ 1\ year|courante\ ticket\ benefits\ after\ 1\ year|courante\ ticket\ benefit\ after\ 12\ months|courante\ ticket\ benefits\ after\ 12\ months|courante\ ticket\ benefit\ from\ day\ 1|courante\ ticket\ benefits\ from\ day\ 1|courante\ ticket\ benefit\ starting\ day\ one|courante\ ticket\ benefits\ starting\ day\ one|courante\ ticket\ benefit\ after\ 90\ days\ of\ employment|courante\ ticket\ benefits\ after\ 90\ days\ of\ employment|courante\ ticket\ benefit\ provided\ to\ all\ team\ members|courante\ ticket\ benefits\ provided\ to\ all\ team\ members|courante\ ticket\ benefits\ for\ all\ team\ members|a\ courante\ ticket\ benefit\ worth\ \$500|the\ courante\ ticket\ benefit\ worth\ \$500|a\ courante\ ticket\ benefits\ on\ offer|the\ courante\ ticket\ benefits\ on\ offer|a\ courante\ ticket\ benefit\ on\ offer\ now|the\ courante\ ticket\ benefit\ on\ offer\ now|plus\ a\ courante\ ticket\ benefit\ program|also\ a\ courante\ ticket\ benefit\ program|courante\ ticket\ benefit\ program\ on\ offer|courante\ ticket\ benefits\ program\ on\ offer|courante\ ticket\ benefit\ perk\ on\ offer|courante\ ticket\ benefits\ perk\ on\ offer|courante\ ticket\ benefit\ etc|courante\ ticket\ benefits\ etc|courante\ ticket\ benefit\ etc\.|courante\ ticket\ benefits\ etc\.|courante\ ticket\ benefit\ provided!|courante\ ticket\ benefits\ provided!|courante\ ticket\ benefit\ as\ standard|courante\ ticket\ benefits\ as\ standard|courante\ ticket\ benefit\ included\ now|courante\ ticket\ benefits\ included\ now|courante\ ticket\ benefit\ included\ daily|courante\ ticket\ benefits\ included\ daily|courante\ ticket\ benefit\ included\ weekly|courante\ ticket\ benefits\ included\ weekly|courante\ ticket\ benefit\ included\ monthly|courante\ ticket\ benefits\ included\ monthly|courante\ ticket\ benefit\ included\ today|courante\ ticket\ benefits\ included\ today|courante\ ticket\ benefit\ provided\ now|courante\ ticket\ benefits\ provided\ now|courante\ ticket\ benefit\ provided\ daily|courante\ ticket\ benefits\ provided\ daily|courante\ ticket\ benefit\ provided\ today|courante\ ticket\ benefits\ provided\ today|a\ courante\ ticket\ benefit!|a\ courante\ ticket\ benefits!|the\ courante\ ticket\ benefit!|a\ courante\ ticket\ benefit\ included\ now|the\ courante\ ticket\ benefit\ included\ now|a\ courante\ ticket\ benefit\ etc|the\ courante\ ticket\ benefit\ etc|courante\-ticket\-benefit\ etc|courante\-ticket\-benefits\ etc|courante\-ticket\-benefit\ included\ now|courante\-ticket\-benefits\ included\ now|courante\ ticket\ benefit\ upon\ hire|courante\ ticket\ benefits\ upon\ hire|courante\ ticket\ benefit\ on\ hire|courante\ ticket\ benefits\ on\ hire|courante\ ticket\ benefit\ at\ hire|courante\ ticket\ benefits\ at\ hire|courante\ ticket\ benefit\ upon\ hiring|courante\ ticket\ benefits\ upon\ hiring|courante\ ticket\ benefit\ when\ hired|courante\ ticket\ benefits\ when\ hired|courante\ ticket\ benefit\ after\ hiring|courante\ ticket\ benefits\ after\ hiring|courante\ ticket\ benefit\ upon\ starting|courante\ ticket\ benefits\ upon\ starting|courante\ ticket\ benefit\ on\ starting|courante\ ticket\ benefits\ on\ starting|courante\ ticket\ benefit\ upon\ joining\ us|courante\ ticket\ benefits\ upon\ joining\ us|courante\ ticket\ benefit\ upon\ employment|courante\ ticket\ benefits\ upon\ employment|courante\ ticket\ benefit\ on\ employment|courante\ ticket\ benefits\ on\ employment|courante\ ticket\ benefit\ from\ hire|courante\ ticket\ benefits\ from\ hire|courante\ ticket\ benefit\ upon\ onboarding|courante\ ticket\ benefits\ upon\ onboarding|courante\ ticket\ benefit\ after\ onboarding|courante\ ticket\ benefits\ after\ onboarding|courante\ ticket\ benefit\ upon\ acceptance|courante\ ticket\ benefits\ upon\ acceptance|courante\ ticket\ benefit\ on\ acceptance|courante\ ticket\ benefits\ on\ acceptance|a\ courante\ ticket\ benefit\ upon\ hire|the\ courante\ ticket\ benefit\ upon\ hire|courante\-ticket\-benefit\ upon\ hire|courante\-ticket\-benefits\ upon\ hire|courante\ ticket\ benefit\ effective\ immediately|courante\ ticket\ benefits\ effective\ immediately|courante\ ticket\ benefit\ effective\ on\ hire|courante\ ticket\ benefits\ effective\ on\ hire|courante\ ticket\ benefit\ effective\ upon\ hire|courante\ ticket\ benefits\ effective\ upon\ hire|courante\ ticket\ benefit\ starting\ immediately|courante\ ticket\ benefits\ starting\ immediately|courante\ ticket\ benefit\ available\ immediately|courante\ ticket\ benefits\ available\ immediately|courante\ ticket\ benefit\ from\ the\ start|courante\ ticket\ benefits\ from\ the\ start|courante\ ticket\ benefit\ right\ away|courante\ ticket\ benefits\ right\ away|courante\ ticket\ benefit\ on\ day\ one|courante\ ticket\ benefits\ on\ day\ one|courante\ ticket\ benefit\ from\ your\ first\ day|courante\ ticket\ benefits\ from\ your\ first\ day|courante\ ticket\ benefit\ on\ your\ first\ day|courante\ ticket\ benefits\ on\ your\ first\ day|courante\ ticket\ benefit\ from\ your\ start\ date|courante\ ticket\ benefits\ from\ your\ start\ date|courante\ ticket\ benefit\ on\ your\ start\ date|courante\ ticket\ benefits\ on\ your\ start\ date|courante\ ticket\ benefit\ upon\ your\ start\ date|courante\ ticket\ benefits\ upon\ your\ start\ date|courante\ ticket\ benefit\ effective\ day\ one|courante\ ticket\ benefits\ effective\ day\ one|courante\ ticket\ benefit\ starting\ day\ 1|courante\ ticket\ benefits\ starting\ day\ 1|courante\ ticket\ benefit\ from\ the\ first\ day|courante\ ticket\ benefits\ from\ the\ first\ day|a\ courante\ ticket\ benefit\ effective\ immediately|the\ courante\ ticket\ benefit\ effective\ immediately|courante\-ticket\-benefit\ effective\ immediately|courante\-ticket\-benefits\ effective\ immediately|courante\ ticket\ benefit\ on\ request|courante\ ticket\ benefits\ on\ request|courante\ ticket\ benefit\ upon\ request|courante\ ticket\ benefits\ upon\ request|courante\ ticket\ benefit\ by\ request|courante\ ticket\ benefits\ by\ request|courante\ ticket\ benefit\ available\ on\ request|courante\ ticket\ benefits\ available\ on\ request|courante\ ticket\ benefit\ available\ upon\ request|courante\ ticket\ benefits\ available\ upon\ request|courante\ ticket\ benefit\ on\ demand|courante\ ticket\ benefits\ on\ demand|courante\ ticket\ benefit\ upon\ demand|courante\ ticket\ benefits\ upon\ demand|courante\ ticket\ benefit\ by\ demand|courante\ ticket\ benefits\ by\ demand|courante\ ticket\ benefit\ available\ on\ demand|courante\ ticket\ benefits\ available\ on\ demand|courante\ ticket\ benefit\ when\ requested|courante\ ticket\ benefits\ when\ requested|courante\ ticket\ benefit\ if\ requested|courante\ ticket\ benefits\ if\ requested|courante\ ticket\ benefit\ as\ requested|courante\ ticket\ benefits\ as\ requested|courante\ ticket\ benefit\ on\ application|courante\ ticket\ benefits\ on\ application|courante\ ticket\ benefit\ upon\ application|courante\ ticket\ benefits\ upon\ application|courante\ ticket\ benefit\ by\ application|courante\ ticket\ benefits\ by\ application|courante\ ticket\ benefit\ when\ you\ apply|courante\ ticket\ benefits\ when\ you\ apply|a\ courante\ ticket\ benefit\ on\ request|the\ courante\ ticket\ benefit\ on\ request|courante\-ticket\-benefit\ on\ request|courante\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
