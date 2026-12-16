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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:blitzball\ credit\ benefit|blitzball\ credit\ benefit\ program|blitzball\ credit\ provided\ benefit|blitzball\ credit\ allowance\ benefit|blitzball\ credit\ stipend\ benefit|blitzball\ credit\ coverage\ benefit|blitzball\ credit\ perk\ benefit\ program|blitzball\ credit\ access\ benefit\ program|blitzball\ credit\ benefit\ provided|employee\ blitzball\ credit\ benefit|blitzball\ credit\ benefits|blitzball\ credit\ benefit\ included|blitzball\ credit\ benefit\ package|includes\ blitzball\ credit\ benefit|free\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\-program|blitzball\-credit\ benefit\-program|blitzball\ credit\ benefit\ plan|blitzball\ credit\ benefit\ offered|blitzball\ credit\ benefits\ program|blitzball\ credit\-benefit|blitzball\-credit\ benefit|blitzball\-credit\-benefit|blitzball\ credit\-benefit\ program|blitzball\ credit\ benefits\ package|employee\ blitzball\ credit\ benefits|blitzball\ credit\ benefits\ included|blitzball\-credit\ benefits|blitzball\ credit\ benefits\ plan|blitzball\ credit\ benefits\ offered|includes\ blitzball\ credit\ benefits|free\ blitzball\ credit\ benefits|a\ blitzball\ credit\ benefit|the\ blitzball\ credit\ benefit|\(blitzball\ credit\ benefit\)|blitzball\ credit\ benefit\?|blitzball\ credit\ benefit:|blitzball–credit\ benefit|a\ blitzball\ credit\ benefits|the\ blitzball\ credit\ benefits|free\ blitzball\ credit\ benefits\ program|free\ blitzball\ credit\ benefit\ program|blitzball\ credit\ benefit\ available|blitzball\ credit\ benefits\ available|our\ blitzball\ credit\ benefit|with\ blitzball\ credit\ benefit|blitzball\ credit–benefit|blitzball\ credit\ benefit\ for\ employees|blitzball\ credit\ benefits\ for\ employees|blitzball\ credit\ benefit\ for\ staff|blitzball\ credit\ benefits\ for\ staff|blitzball\ credit\ benefit\ for\ all\ staff|blitzball\ credit\ benefits\ for\ all\ staff|blitzball—credit\ benefit|blitzball\ credit—benefit|blitzball—credit\ benefits|blitzball\ credit—benefits|blitzball–credit\ benefits|blitzball\ credit–benefits|blitzball\ credit\-benefits|blitzball\-credit\-benefits|blitzball\ credit\-benefits\ program|blitzball\-credit\ benefits\ program|blitzball\ credit\ benefit\ for\ all\ employees|blitzball\ credit\ benefits\ for\ all\ employees|blitzball\-credit\ benefit\ program|blitzball\-credit\ benefit\ plan|blitzball\-credit\ benefits\ plan|blitzball\ credit\ benefit\ programs|blitzball\ credit\ benefits\ programs|blitzball\ credit\ benefits\-program|blitzball–credit\ benefit\ program|blitzball—credit\ benefit\ program|a\ blitzball\ credit\ benefit\ program|the\ blitzball\ credit\ benefit\ program|a\ blitzball\ credit\ benefits\ program|blitzball–credit–benefit|blitzball–credit–benefits|blitzball—credit—benefit|blitzball\ credit\ benefit\ for\ team|blitzball\ credit\ benefits\ for\ team|blitzball\ credit\ benefit\ for\ the\ team|blitzball\ credit\ benefits\ for\ the\ team|including\ blitzball\ credit\ benefit|including\ blitzball\ credit\ benefits|includes\ a\ blitzball\ credit\ benefit|includes\ the\ blitzball\ credit\ benefit|including\ a\ blitzball\ credit\ benefit|including\ the\ blitzball\ credit\ benefit|your\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ packages|blitzball\ credit\ benefit\ plans|blitzball\ credit\ benefits\ packages|blitzball\ credit\ benefits\ plans|blitzball\ credit\ benefit\ for\ everyone|blitzball\ credit\ benefits\ for\ everyone|blitzball\ credit\ benefit\ for\ members|blitzball\ credit\ benefit\ for\ workers|blitzball—credit—benefits|blitzball\ credit\ benefit\ for\ colleagues|blitzball\ credit\ benefits\ for\ colleagues|blitzball\ credit\ benefit\ for\ teammates|blitzball\ credit\ benefits\ for\ teammates|blitzball\ credit\ benefits\ for\ workers|blitzball\ credit\ benefit\ for\ all\ workers|blitzball\ credit\ benefit\ for\ personnel|blitzball\ credit\ benefits\ for\ personnel|blitzball\ credit\ benefit\ for\ all\ members|blitzball\ credit\ benefit\ program\ for\ employees|blitzball\ credit\ benefits\ program\ for\ employees|blitzball\ credit\ benefit\ plan\ for\ staff|blitzball\ credit\ benefits\ plan\ for\ staff|blitzball\ credit\ benefit\ program\ for\ staff|blitzball\ credit\ benefit\ plan\ for\ employees|blitzball\ credit\ benefits\ program\ for\ staff|blitzball\ credit\ benefits\ plan\ for\ employees|blitzball\ credit\ benefit\ for\ our\ staff|blitzball\ credit\ benefits\ for\ our\ staff|blitzball\ credit\ benefit\ for\ our\ team|blitzball\ credit\ benefits\ for\ our\ team|blitzball\ credit\ benefit\ for\ our\ employees|employee\ blitzball\ credit\ benefit\ program|employee\ blitzball\ credit\ benefits\ program|employee\ blitzball\ credit\ benefit\ plan|employees\ blitzball\ credit\ benefit\ program|staff\ blitzball\ credit\ benefit\ program|monthly\ blitzball\ credit\ benefit|monthly\ blitzball\ credit\ benefits|monthly\ blitzball\ credit\ benefit\ program|monthly\ blitzball\ credit\ benefits\ program|monthly\ blitzball\ credit\ benefit\ plan|monthly\ blitzball\ credit\ benefits\ plan|free\ blitzball\ credit\ benefit\ plan|free\ blitzball\ credit\ benefits\ plan|blitzball\ credit\ benefit\ plan\ provided|blitzball\ credit\ benefits\ plan\ provided|blitzball\ credit\ benefit\ program\ provided|blitzball\ credit\ benefit\ package\ provided|our\ blitzball\ credit\ benefits|blitzball\-credit\ benefit\ for\ staff|blitzball\-credit\ benefits\ for\ staff|blitzball\-credit\ benefit\ for\ employees|blitzball\-credit\ benefit\ for\ team|blitzball\-credit\ benefit\ for\ all\ employees|blitzball\-credit\ benefit\ for\ all\ staff|blitzball\ credit\ benefit\ for\ contractors|blitzball\ credit\ benefits\ for\ contractors|blitzball\ credit\ benefit\ scheme|blitzball\ credit\ benefits\ scheme|a\ blitzball\-credit\-benefit|a\ blitzball\-credit\ benefit|a\ blitzball\ credit\-benefit|the\ blitzball\-credit\-benefit|the\ blitzball\-credit\ benefits|the\ blitzball\ credit\-benefits|the\ blitzball\-credit\-benefits|blitzball\-credit\ benefits\ programs|blitzball\-credit\-benefits\ programs|blitzball\ credit\-benefits\ programs|annual\ blitzball\ credit\ benefit|annual\ blitzball\ credit\ benefits|annual\ blitzball\ credit\ benefit\ program|annual\ blitzball\ credit\ benefit\ plan|blitzball\ credit\ benefit\ for\ interns|blitzball\ credit\ benefits\ for\ interns|blitzball\ credit\ benefit\ program\ for\ interns|generous\ blitzball\ credit\ benefit|generous\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ for\ you|blitzball\ credit\ benefits\ for\ you|with\ a\ blitzball\ credit\ benefit|with\ a\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ program\ for\ team|blitzball\ credit\ benefits\ program\ for\ team|blitzball\ credit\ benefit\ plan\ for\ team|blitzball\ credit\ benefits\ plan\ for\ team|blitzball\ credit\ benefit\ program\ for\ the\ team|blitzball\ credit\ benefit\ plan\ for\ the\ team|blitzball\ credit\ benefit\ program\ for\ our\ team|blitzball\ credit\ benefit\ plan\ for\ our\ team|blitzball\ credit\ benefit\ package\ for\ team|blitzball\ credit\ benefits\ package\ for\ team|blitzball\ credit\ benefit\ programs\ for\ team|blitzball\ credit\ benefit\ plans\ for\ team|blitzball\ credit\ benefit\ for\ new\ hires|blitzball\ credit\ benefits\ for\ new\ hires|blitzball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ blitzball\ credit\ benefit|quarterly\ blitzball\ credit\ benefits|quarterly\ blitzball\ credit\ benefit\ program|quarterly\ blitzball\ credit\ benefit\ plan|blitzball\ credits\ benefit|blitzball\ credits\ benefits|blitzball\ credit\ benefit\ monthly|blitzball\ credit\ benefits\ monthly|wellness\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\.\.\.|blitzball\ credit\ benefit\ program\ for\ all\ employees|blitzball\ credit\ benefit\ plan\ for\ all\ staff|blitzball\ credit\ benefit\ package\ for\ employees|blitzball\ credit\ benefit\ program\ for\ contractors|blitzball\ credit\ benefit\ scheme\ for\ employees|blitzball\ credit\ benefit\ for\ all\ team\ members|blitzball\ credit\ benefit\ available\ for\ employees|blitzball\ credit\ benefit\ included\ for\ staff|blitzball\ credit\ benefit\ stipend|blitzball\ credit\ benefit\ of\ \$100|blitzball\ credit\ benefits\ program\ for\ all\ employees|blitzball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ blitzball\ credit\ benefit|free\ monthly\ blitzball\ credit\ benefits|monthly\ free\ blitzball\ credit\ benefit|free\ weekly\ blitzball\ credit\ benefit|free\ annual\ blitzball\ credit\ benefit|free\ quarterly\ blitzball\ credit\ benefit|weekly\ blitzball\ credit\ benefit|weekly\ blitzball\ credit\ benefits|daily\ blitzball\ credit\ benefit|daily\ blitzball\ credit\ benefits|generous\ blitzball\ credit\ benefit\ program|generous\ blitzball\ credit\ benefits\ program|generous\ blitzball\ credit\ benefit\ plan|generous\ blitzball\ credit\ benefit\ package|monthly\ blitzball\ credit\ benefit\ package|monthly\ blitzball\ credit\ benefits\ package|annual\ blitzball\ credit\ benefit\ package|quarterly\ blitzball\ credit\ benefit\ package|weekly\ blitzball\ credit\ benefit\ package|monthly\ blitzball\ credit\ stipend\ benefit|blitzball\ credit\ benefit\ entitlement|blitzball\ credit\ benefits\ entitlement|blitzball\ credit\ benefit\ offer|blitzball\ credit\ benefits\ offer|blitzball\ credit\ benefit\ perk|blitzball\ credit\ benefits\ perk|blitzball\ credit\ benefit\ available\ for\ staff|blitzball\ credit\ benefit\ \(included\)|blitzball\ credit\ benefits\ \(included\)|free\ blitzball\ credit\ benefit\ for\ staff|free\ blitzball\ credit\ benefits\ for\ staff|free\ blitzball\ credit\ benefit\ for\ employees|free\ blitzball\ credit\ benefits\ for\ employees|free\ blitzball\ credit\ benefit\ for\ team|free\ blitzball\ credit\ benefit\ for\ all\ staff|free\ blitzball\ credit\ benefit\ for\ our\ staff|free\ blitzball\ credit\ benefit\ for\ our\ team|our\ blitzball\ credit\ benefit\ program|our\ blitzball\ credit\ benefits\ program|our\ blitzball\ credit\ benefit\ plan|our\ blitzball\ credit\ benefits\ plan|our\ blitzball\ credit\ benefit\ package|our\ blitzball\ credit\ benefits\ package|your\ blitzball\ credit\ benefit\ program|your\ blitzball\ credit\ benefit\ plan|blitzball\ credit\ benefit\ for\ remote\ staff|blitzball\ credit\ benefits\ for\ remote\ staff|blitzball\ credit\ benefit\ for\ remote\ employees|blitzball\ credit\ benefits\ for\ remote\ employees|blitzball\ credit\ benefit\ for\ remote\ team|blitzball\ credit\ benefit\ for\ remote\ workers|blitzball\ credit\ benefit\ for\ remote\ team\ members|remote\ blitzball\ credit\ benefit|remote\ blitzball\ credit\ benefits|remote\ blitzball\ credit\ benefit\ program|blitzball\ credit\ benefit\ for\ hybrid\ staff|blitzball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ for\ on\-site\ staff|staff\ blitzball\ credit\ benefit|staff\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ schemes|blitzball\ credit\ benefits\ schemes|blitzball\ credit\ benefit\ of\ \$50|blitzball\ credit\ benefits\ of\ \$50|blitzball\ credit\ benefit\ of\ \$25|blitzball\ credit\ benefit\ of\ \$200|monthly\ free\ blitzball\ credit\ benefits|free\ monthly\ blitzball\ credit\ benefit\ program|with\ blitzball\ credit\ benefits|with\ the\ blitzball\ credit\ benefit|with\ the\ blitzball\ credit\ benefits|our\ blitzball\ credit\ benefit\ for\ staff|our\ blitzball\ credit\ benefits\ for\ staff|our\ blitzball\ credit\ benefit\ for\ employees|our\ blitzball\ credit\ benefit\ for\ team|your\ blitzball\ credit\ benefit\ for\ staff|blitzball\ credit\ benefits\ provided|blitzball\ credit\ benefit\ provided\ for\ staff|weekly\ blitzball\ credit\ benefit\ program|weekly\ blitzball\ credit\ benefits\ program|weekly\ blitzball\ credit\ benefit\ plan|daily\ blitzball\ credit\ benefit\ program|blitzball\ credit\ benefit\ for\ part\-timers|blitzball\ credit\ benefits\ for\ part\-timers|blitzball\ credit\ benefit\ for\ part\-time\ staff|blitzball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ blitzball\ credit\ benefit|complimentary\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ for\ vendors|blitzball\ credit\ benefits\ for\ vendors|blitzball\ credit\ benefit\ onsite|blitzball\ credit\ benefits\ onsite|blitzball\ credit\ benefit\ on\-site|blitzball\ credit\ benefit\ for\ seasonal\ staff|blitzball\ credit\ benefits\ for\ seasonal\ staff|blitzball\ credit\ benefit\ for\ temporary\ staff|blitzball\ credit\ benefits\ for\ temporary\ staff|blitzball\ credit\ benefit\ for\ contract\ staff|blitzball\ credit\ benefits\ for\ contract\ staff|blitzball\ credit\ benefits\ for\ on\-site\ staff|blitzball\ credit\ benefits\ for\ on\-site\ employees|blitzball\ credit\ benefits\ for\ hybrid\ staff|blitzball\ credit\ benefits\ for\ hybrid\ employees|blitzball\ credit\ benefit\ for\ hybrid\ team|blitzball\ credit\ benefits\ for\ hybrid\ team|blitzball\ credit\ benefits\ for\ remote\ workers|blitzball\ credit\ benefit\ for\ on\-site\ team|blitzball\ credit\ benefits\ for\ on\-site\ team|blitzball\ credit\ benefit\ for\ on\-site\ workers|blitzball\ credit\ benefits\ for\ on\-site\ workers|blitzball\ credit\ benefit\ included\ for\ everyone|blitzball\ credit\ benefits\ included\ for\ everyone|blitzball\ credit\ benefit\ \(free\)|blitzball\ credit\ benefits\ \(free\)|blitzball\ credit\ benefit\ for\ seasonal\ employees|blitzball\ credit\ benefit\ for\ temporary\ employees|seasonal\ blitzball\ credit\ benefit|temporary\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ for\ seasonal\ workers|blitzball\ credit\ benefits\ for\ seasonal\ workers|blitzball\ credit\ benefit\ for\ contract\ workers|blitzball\ credit\ benefits\ for\ contract\ workers|blitzball\ credit\ benefit\ for\ hybrid\ workers|blitzball\ credit\ benefits\ for\ hybrid\ workers|blitzball\ credit\ benefits\ for\ all\ workers|blitzball\ credit\ benefit\ options|blitzball\ credit\ benefits\ options|blitzball\ credit\ benefit\ option|blitzball\ credit\ benefit\ for\ volunteers|blitzball\ credit\ benefits\ for\ volunteers|blitzball\ credit\ benefits\?|blitzball\ credit\ benefits:|blitzball\ credit\ benefits\.|blitzball\ credit\ benefits!|blitzball\ credit\ benefits\)|blitzball\ credit\ benefit\ included\ for\ all|employees\ blitzball\ credit\ benefit|employees\ blitzball\ credit\ benefits|a\ blitzball\ credit\ benefit\ for\ employees|a\ blitzball\ credit\ benefit\ for\ staff|the\ blitzball\ credit\ benefit\ for\ employees|the\ blitzball\ credit\ benefit\ for\ staff|blitzball\ credit\ benefit\ for\ the\ whole\ team|blitzball\ credit\ benefits\ for\ the\ whole\ team|blitzball\ credit\ benefit\ for\ everybody|blitzball\ credit\ benefits\ for\ everybody|paid\ blitzball\ credit\ benefit|paid\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ reimbursement|blitzball\ credit\ benefits\ reimbursement|blitzball\ credit\ benefit\ for\ new\ staff|blitzball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ blitzball\ credit\ benefit|includes\ generous\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ for\ new\ employees|blitzball\ credit\ benefits\ for\ new\ employees|blitzball\ credit\ benefit\ for\ all|blitzball\ credit\ benefits\ for\ all|blitzball\ credit\ benefit\ for\ the\ staff|blitzball\ credit\ benefits\ for\ the\ staff|blitzball\ credit\ benefit\ for\ the\ employees|blitzball\ credit\ benefits\ for\ the\ employees|blitzball\ credit\ benefit\ for\ people|blitzball\ credit\ benefits\ for\ people|blitzball\ credit\ benefit\ for\ the\ office|blitzball\ credit\ benefits\ for\ the\ office|offers\ blitzball\ credit\ benefit|offers\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ at\ no\ cost|blitzball\ credit\ benefits\ at\ no\ cost|blitzball\ credit\ benefit\ annually|blitzball\ credit\ benefits\ annually|blitzball\ credit\ benefit\ yearly|blitzball\ credit\ benefits\ yearly|blitzball\ credit\ benefit\ for\ staff\ members|blitzball\ credit\ benefits\ for\ staff\ members|blitzball\ credit\ benefit\ of\ \$75|blitzball\ credit\ benefit\ of\ \$150|blitzball\ credit\ benefit\ of\ \$1000|yearly\ blitzball\ credit\ benefit|yearly\ blitzball\ credit\ benefits|we\ offer\ a\ blitzball\ credit\ benefit|we\ offer\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ applies|blitzball\ credit\ benefits\ apply|blitzball\ credit\ benefit\ eligibility|blitzball\ credit\ benefits\ eligibility|blitzball\ credit\ benefit\ for\ freelancers|blitzball\ credit\ benefits\ for\ freelancers|blitzball\ credit\ benefit\ for\ gig\ workers|blitzball\ credit\ benefit\ for\ shift\ workers|blitzball\ credit\ benefit\ for\ night\ staff|blitzball\ credit\ benefit\ for\ weekend\ staff|blitzball\ credit\ benefit\ for\ hourly\ staff|blitzball\ credit\ benefit\ for\ managers|blitzball\ credit\ benefit\ for\ directors|blitzball\ credit\ benefit\ for\ drivers|blitzball\ credit\ benefit\ for\ nurses|blitzball\ credit\ benefit\ for\ trainees|blitzball\ credit\ benefit\ for\ part\-time\ workers|blitzball\ credit\ benefits\ for\ part\-time\ workers|blitzball\ credit\ benefit\ for\ full\-time\ workers|blitzball\ credit\ benefits\ for\ full\-time\ workers|blitzball\ credit\ benefit\ for\ our\ contractors|blitzball\ credit\ benefits\ for\ our\ contractors|blitzball\ credit\ benefit\ of\ \$250|blitzball\ credit\ benefit\ of\ \$300|blitzball\ credit\ benefit\ worth\ \$100|blitzball\ credit\ benefit\ worth\ \$500|blitzball\ credit\ benefit\ up\ to\ \$100|blitzball\ credit\ benefits\ up\ to\ \$100|blitzball\ credit\ benefit\ \(monthly\)|blitzball\ credit\ benefits\ \(monthly\)|blitzball\ credit\ benefit\ \(remote\)|blitzball\ credit\ benefit\ \(for\ employees\)|blitzball\ credit\ benefit\ subsidy|blitzball\ credit\ benefit\ discount|blitzball\ credit\ benefit\ voucher|subsidized\ blitzball\ credit\ benefit|subsidized\ blitzball\ credit\ benefits|company\ blitzball\ credit\ benefit|company\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ –\ program|blitzball\ credit\ benefit\ –\ included|blitzball\ credit\ benefit!!|blitzball\ credit\ benefits!!|blitzball\ credit\ benefit!\?|blitzball\ credit\ benefit\ for\ students|blitzball\ credit\ benefits\ for\ students|blitzball\ credit\ benefit\ for\ learners|blitzball\ credit\ benefits\ for\ learners|blitzball\ credit\ benefit\ for\ pupils|blitzball\ credit\ benefit\ for\ teachers|blitzball\ credit\ benefit\ for\ parents|blitzball\ credit\ benefit\ for\ graduates|blitzball\ credit\ benefit\ for\ alumni|blitzball\ credit\ benefit\ for\ a\ student|student\ blitzball\ credit\ benefit|student\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ credit|blitzball\ credit\ benefits\ credit|blitzball\ credit\ benefit\ credits|blitzball\ credit\ benefit\ worth\ \$250|blitzball\ credit\ benefits\ worth\ \$250|blitzball\ credit\ benefit\ worth\ \$50|blitzball\ credit\ benefit\ worth\ \$200|blitzball\ credit\ benefit\ worth\ \$75|blitzball\ credit\ benefit\ worth\ \$150|blitzball\ credit\ benefit\ of\ \$500|blitzball\ credit\ benefits\ of\ \$500|blitzball\ credit\ benefit\ up\ to\ \$250|blitzball\ credit\ benefits\ up\ to\ \$250|blitzball\ credit\ benefit\ allowance|blitzball\ credit\ benefits\ allowance|blitzball\ credit\ benefit\ cashback|blitzball\ credit\ benefit\ rebate|blitzball\ credit\ benefit\ refund|blitzball\ credit\ benefit\-programs|blitzball\ credit\ benefits\-programs|blitzball\ credit\ benefit\-plans|blitzball\ credit\ benefit\-packages|blitzball\ credit\ benefit–program|blitzball\ credit\ benefit–programs|blitzball\ credit\ benefit–plan|blitzball\ credit\ benefit–plans|blitzball\ credit\ benefit–package|blitzball\ credit\ benefit–packages|blitzball\ credit\ benefits–program|blitzball\ credit\ benefits–programs|blitzball\ credit\ benefit—program|blitzball\ credit\ benefit—programs|blitzball\ credit\ benefit—plan|blitzball\ credit\ benefit—package|blitzball\ credit\ benefit\ \(staff\)|blitzball\ credit\ benefits\ \(staff\)|blitzball\ credit\ benefit\ \(employees\)|blitzball\ credit\ benefit\ \(team\)|blitzball\ credit\ benefit\ \(all\ staff\)|blitzball\ credit\ benefit\ \(everyone\)|blitzball\ credit\ benefit\ \(for\ staff\)|no\ blitzball\ credit\ benefit|no\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ policy|blitzball\ credit\ benefits\ policy|blitzball\ credit\ benefit\ policies|blitzball\ credit\ benefits–plan|blitzball\ credit\ benefits–plans|blitzball\ credit\ benefits–package|blitzball\ credit\ benefits–packages|blitzball\ credit\ benefits—program|blitzball\ credit\ benefits—programs|blitzball\ credit\ benefits—plan|blitzball\ credit\ benefits—plans|blitzball\ credit\ benefits—package|blitzball\ credit\ benefits—packages|blitzball\ credit\ benefit—plans|blitzball\ credit\ benefit—packages|blitzball\ credit\ benefit\-perk|blitzball\ credit\ benefit\-perks|blitzball\ credit\ benefits\-perk|blitzball\ credit\ benefit\-scheme|blitzball\ credit\ benefit\-schemes|blitzball\ credit\ benefit\-option|blitzball\ credit\ benefit\-options|blitzball\ credit\ benefit\-policy|blitzball\ credit\ benefit\-policies|blitzball\ credit\ benefit\-entitlement|blitzball\ credit\ benefit\-reimbursement|blitzball\ credit\ benefit\-stipend|blitzball\ credit\ benefit\-allowance|a\ blitzball\ credit\ benefit\ plan|a\ blitzball\ credit\ benefit\ plans|a\ blitzball\ credit\ benefit\ package|a\ blitzball\ credit\ benefit\ packages|a\ blitzball\ credit\ benefits\ plan|a\ blitzball\ credit\ benefits\ package|a\ blitzball\ credit\ benefit\ perk|a\ blitzball\ credit\ benefit\ scheme|a\ blitzball\ credit\ benefit\ policy|the\ blitzball\ credit\ benefit\ plan|the\ blitzball\ credit\ benefit\ package|the\ blitzball\ credit\ benefits\ plan|the\ blitzball\ credit\ benefits\ package|the\ blitzball\ credit\ benefit\ perk|the\ blitzball\ credit\ benefit\ scheme|blitzball\ credit\ benefit\ today|blitzball\ credit\ benefits\ today|blitzball\ credit\ benefit\ now|blitzball\ credit\ benefits\ now|blitzball\ credit\ benefit\ plan\ today|blitzball\ credit\ benefit\ program\ today|blitzball\ credit\ benefit\ of\ \$400|blitzball\ credit\ benefits\ of\ \$400|blitzball\ credit\ benefit\ worth\ \$400|blitzball\ credit\ benefits\ worth\ \$400|blitzball\ credit\ benefit\ up\ to\ \$400|blitzball\ credit\ benefits\ up\ to\ \$400|blitzball\ credit\ benefit\ of\ \$600|blitzball\ credit\ benefits\ of\ \$600|blitzball\ credit\ benefit\ worth\ \$600|blitzball\ credit\ benefits\ worth\ \$600|blitzball\ credit\ benefit\ up\ to\ \$600|blitzball\ credit\ benefits\ up\ to\ \$600|blitzball\ credit\ benefit\ of\ \$800|blitzball\ credit\ benefits\ of\ \$800|blitzball\ credit\ benefit\ worth\ \$800|blitzball\ credit\ benefits\ worth\ \$800|blitzball\ credit\ benefit\ up\ to\ \$800|blitzball\ credit\ benefits\ up\ to\ \$800|blitzball\ credit\ benefit\ for\ dads|blitzball\ credit\ benefits\ for\ dads|blitzball\ credit\ benefit\ for\ fathers|blitzball\ credit\ benefits\ for\ fathers|blitzball\ credit\ benefits\ for\ parents|blitzball\ credit\ benefit\ for\ crew|blitzball\ credit\ benefits\ for\ crew|blitzball\ credit\ benefit\ for\ aides|blitzball\ credit\ benefits\ for\ aides|blitzball\ credit\ benefit\ for\ temps|blitzball\ credit\ benefits\ for\ temps|blitzball\ credit\ benefit\ for\ helpers|blitzball\ credit\ benefits\ for\ helpers|blitzball\ credit\ benefit\ for\ apprentices|blitzball\ credit\ benefits\ for\ apprentices|blitzball\ credit\ benefit\ for\ applicants|blitzball\ credit\ benefits\ for\ applicants|blitzball\ credit\ benefit\ for\ candidates|blitzball\ credit\ benefits\ for\ candidates|blitzball\ credit\ benefit\ for\ executives|blitzball\ credit\ benefits\ for\ executives|blitzball\ credit\ benefit\ bonus|blitzball\ credit\ benefits\ bonus|blitzball\ credit\ benefit\ grant|blitzball\ credit\ benefits\ grant|blitzball\ credit\ benefit\ points|blitzball\ credit\ benefits\ points|blitzball\ credit\ benefit\ reward|blitzball\ credit\ benefits\ reward|blitzball\ credit\ benefit\ coverage|blitzball\ credit\ benefits\ coverage|blitzball\ credit\ benefit\ fund|blitzball\ credit\ benefits\ fund|blitzball\ credit\ benefit\ support|blitzball\ credit\ benefits\ support|additional\ blitzball\ credit\ benefit|additional\ blitzball\ credit\ benefits|extra\ blitzball\ credit\ benefit|extra\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ \$400|blitzball\ credit\ benefits\ \$400|blitzball\ credit\ benefit\ \$600|blitzball\ credit\ benefits\ \$600|blitzball\ credit\ benefit\ \$800|blitzball\ credit\ benefits\ \$800|blitzball\ credit\ benefit\ \$900|blitzball\ credit\ benefits\ \$900|blitzball\ credit\ benefit\ of\ \$900|blitzball\ credit\ benefits\ of\ \$900|blitzball\ credit\ benefit\ worth\ \$900|blitzball\ credit\ benefits\ worth\ \$900|blitzball\ credit\ benefit\ up\ to\ \$900|blitzball\ credit\ benefits\ up\ to\ \$900|blitzball\ credit\ benefit\ for\ moms|blitzball\ credit\ benefits\ for\ moms|blitzball\ credit\ benefit\ for\ mothers|blitzball\ credit\ benefits\ for\ mothers|blitzball\ credit\ benefit\ for\ kids|blitzball\ credit\ benefits\ for\ kids|blitzball\ credit\ benefit\ for\ children|blitzball\ credit\ benefits\ for\ children|blitzball\ credit\ benefit\ for\ seniors|blitzball\ credit\ benefits\ for\ seniors|blitzball\ credit\ benefit\ for\ retirees|blitzball\ credit\ benefits\ for\ retirees|blitzball\ credit\ benefit\ for\ veterans|blitzball\ credit\ benefits\ for\ veterans|blitzball\ credit\ benefit\ for\ spouses|blitzball\ credit\ benefits\ for\ spouses|blitzball\ credit\ benefit\ for\ partners|blitzball\ credit\ benefits\ for\ partners|blitzball\ credit\ benefit\ for\ families|blitzball\ credit\ benefits\ for\ families|blitzball\ credit\ benefit\ for\ dependents|blitzball\ credit\ benefits\ for\ dependents|blitzball\ credit\ benefit\ card|blitzball\ credit\ benefits\ card|blitzball\ credit\ benefit\ pass|blitzball\ credit\ benefits\ pass|blitzball\ credit\ benefit\ access|blitzball\ credit\ benefits\ access|blitzball\ credit\ benefit\ entry|blitzball\ credit\ benefits\ entry|blitzball\ credit\ benefit\ \$1000|blitzball\ credit\ benefits\ \$1000|blitzball\ credit\ benefit\ worth\ \$1000|blitzball\ credit\ benefits\ worth\ \$1000|blitzball\ credit\ benefit\ up\ to\ \$1000|blitzball\ credit\ benefits\ up\ to\ \$1000|blitzball\ credit\ benefit\ \$125|blitzball\ credit\ benefits\ \$125|blitzball\ credit\ benefit\ \$175|blitzball\ credit\ benefits\ \$175|blitzball\ credit\ benefit\ for\ grandparents|blitzball\ credit\ benefits\ for\ grandparents|blitzball\ credit\ benefit\ for\ toddlers|blitzball\ credit\ benefits\ for\ toddlers|blitzball\ credit\ benefit\ for\ infants|blitzball\ credit\ benefits\ for\ infants|blitzball\ credit\ benefit\ for\ babies|blitzball\ credit\ benefits\ for\ babies|blitzball\ credit\ benefit\ for\ teens|blitzball\ credit\ benefits\ for\ teens|blitzball\ credit\ benefit\ for\ teenagers|blitzball\ credit\ benefits\ for\ teenagers|blitzball\ credit\ benefit\ for\ adults|blitzball\ credit\ benefits\ for\ adults|blitzball\ credit\ benefit\ for\ women|blitzball\ credit\ benefits\ for\ women|blitzball\ credit\ benefit\ for\ men|blitzball\ credit\ benefits\ for\ men|blitzball\ credit\ benefit\ for\ girls|blitzball\ credit\ benefits\ for\ girls|blitzball\ credit\ benefit\ for\ boys|blitzball\ credit\ benefits\ for\ boys|blitzball\ credit\ benefit\ ticket|blitzball\ credit\ benefits\ ticket|blitzball\ credit\ benefits\ voucher|blitzball\ credit\ benefit\ membership|blitzball\ credit\ benefits\ membership|blitzball\ credit\ benefit\ subscription|blitzball\ credit\ benefits\ subscription|blitzball\ credit\ benefit\ \$1500|blitzball\ credit\ benefits\ \$1500|blitzball\ credit\ benefit\ worth\ \$1500|blitzball\ credit\ benefits\ worth\ \$1500|blitzball\ credit\ benefit\ up\ to\ \$1500|blitzball\ credit\ benefits\ up\ to\ \$1500|blitzball\ credit\ benefit\ \$225|blitzball\ credit\ benefits\ \$225|blitzball\ credit\ benefit\ \$275|blitzball\ credit\ benefits\ \$275|blitzball\ credit\ benefit\ is\ included|blitzball\ credit\ benefits\ are\ included|blitzball\ credit\ benefit\ is\ provided|blitzball\ credit\ benefits\ are\ provided|blitzball\ credit\ benefit\ \-\ included|blitzball\ credit\ benefits\ \-\ included|blitzball\ credit\ benefit\ \-\ provided|blitzball\ credit\ benefits\ \-\ provided|a\ monthly\ blitzball\ credit\ benefit|a\ monthly\ blitzball\ credit\ benefits|the\ monthly\ blitzball\ credit\ benefit|blitzball\ credit\ benefit\ per\ month|blitzball\ credit\ benefits\ per\ month|blitzball\ credit\ benefit\ per\ year|blitzball\ credit\ benefits\ per\ year|blitzball\ credit\ benefit\ \(worth\ \$100\)|blitzball\ credit\ benefits\ \(worth\ \$100\)|blitzball\ credit\ benefit\ \&\ more|blitzball\ credit\ benefits\ \&\ more|blitzball\ credit\ benefit\ from\ day\ one|blitzball\ credit\ benefits\ from\ day\ one|blitzball\ credit\ benefit\ for\ every\ employee|blitzball\ credit\ benefits\ for\ every\ employee|blitzball\ credit\ benefit\ for\ each\ employee|blitzball\ credit\ benefits\ for\ each\ employee|blitzball\ credit\ benefit\ for\ every\ worker|blitzball\ credit\ benefits\ for\ every\ worker|blitzball\ credit\ benefit\ for\ each\ worker|blitzball\ credit\ benefits\ for\ each\ worker|blitzball\ credit\ benefit\ for\ employee|blitzball\ credit\ benefits\ for\ employee|blitzball\ credit\ benefit\ for\ worker|blitzball\ credit\ benefits\ for\ worker|blitzball\ credit\ benefit\ for\ all\ the\ staff|blitzball\ credit\ benefits\ for\ all\ the\ staff|blitzball\ credit\ benefit\ for\ all\ the\ employees|blitzball\ credit\ benefits\ for\ all\ the\ employees|blitzball\ credit\ benefit\ perks|blitzball\ credit\ benefits\ perks|blitzball\ credit\ benefit\ weekly|blitzball\ credit\ benefits\ weekly|blitzball\ credit\ benefit\ \$700|blitzball\ credit\ benefits\ \$700|blitzball\ credit\ benefit\ \$500|blitzball\ credit\ benefits\ \$500|blitzball\ credit\ benefit\ worth\ \$950|blitzball\ credit\ benefits\ worth\ \$950|blitzball\ credit\ benefit\ worth\ \$700|blitzball\ credit\ benefits\ worth\ \$700|blitzball\ credit\ benefit\ up\ to\ \$700|blitzball\ credit\ benefits\ up\ to\ \$700|blitzball\ credit\ benefit\ for\ sons|blitzball\ credit\ benefits\ for\ sons|blitzball\ credit\ benefit\ for\ daughters|blitzball\ credit\ benefits\ for\ daughters|blitzball\ credit\ benefit\ for\ siblings|blitzball\ credit\ benefits\ for\ siblings|blitzball\ credit\ benefit\ for\ brothers|blitzball\ credit\ benefits\ for\ brothers|blitzball\ credit\ benefit\ for\ sisters|blitzball\ credit\ benefits\ for\ sisters|blitzball\ credit\ benefit\ for\ husbands|blitzball\ credit\ benefits\ for\ husbands|blitzball\ credit\ benefit\ for\ wives|blitzball\ credit\ benefits\ for\ wives|blitzball\ credit\ benefit\ for\ grandchildren|blitzball\ credit\ benefits\ for\ grandchildren|blitzball\ credit\ benefit\ for\ nieces|blitzball\ credit\ benefits\ for\ nieces|blitzball\ credit\ benefit\ for\ nephews|blitzball\ credit\ benefits\ for\ nephews|blitzball\ credit\ benefit\ for\ uncles|blitzball\ credit\ benefits\ for\ uncles|blitzball\ credit\ benefit\ for\ aunts|blitzball\ credit\ benefits\ for\ aunts|blitzball\ credit\ benefit\ for\ cousins|blitzball\ credit\ benefits\ for\ cousins|blitzball\ credit\ benefit\ wallet|blitzball\ credit\ benefits\ wallet|blitzball\ credit\ benefit\ gift|blitzball\ credit\ benefits\ gift|blitzball\ credit\ benefit\ coupon|blitzball\ credit\ benefits\ coupon|blitzball\ credit\ benefit\ deal|blitzball\ credit\ benefits\ deal|blitzball\ credit\ benefit\ credit\ card|blitzball\ credit\ benefits\ credit\ card|blitzball\ credit\ benefit\ gift\ card|blitzball\ credit\ benefits\ gift\ card|blitzball\ credit\ benefit\ \$2000|blitzball\ credit\ benefits\ \$2000|blitzball\ credit\ benefit\ worth\ \$2000|blitzball\ credit\ benefits\ worth\ \$2000|blitzball\ credit\ benefit\ up\ to\ \$2000|blitzball\ credit\ benefits\ up\ to\ \$2000|blitzball\ credit\ benefit\ \$325|blitzball\ credit\ benefits\ \$325|blitzball\ credit\ benefit\ \$375|blitzball\ credit\ benefits\ \$375|blitzball\ credit\ benefit…|blitzball\ credit\ benefits…|blitzball\ credit\ benefit\ …|blitzball\ credit\ benefits\ …|blitzball\ credit\ benefit\-|blitzball\ credit\ benefits\-|blitzball\ credit\ benefit\ \-|blitzball\ credit\ benefits\ \-|blitzball\ credit\ benefit–|blitzball\ credit\ benefits–|blitzball\ credit\ benefit—|blitzball\ credit\ benefits—|blitzball\ credit\ benefit\ wallet\ for\ employees|blitzball\ credit\ benefits\ wallet\ for\ employees|blitzball\ credit\ benefit\ wallet\ for\ staff|blitzball\ credit\ benefits\ wallet\ for\ staff|blitzball\ credit\ benefit\ for\ in\-laws|blitzball\ credit\ benefits\ for\ in\-laws|blitzball\ credit\ benefit\ for\ stepchildren|blitzball\ credit\ benefits\ for\ stepchildren|blitzball\ credit\ benefit\ for\ stepkids|blitzball\ credit\ benefits\ for\ stepkids|blitzball\ credit\ benefit\ for\ foster\ children|blitzball\ credit\ benefits\ for\ foster\ children|blitzball\ credit\ benefit\ for\ adopted\ children|blitzball\ credit\ benefits\ for\ adopted\ children|blitzball\ credit\ benefit\ for\ godchildren|blitzball\ credit\ benefits\ for\ godchildren|blitzball\ credit\ benefit\ for\ grandsons|blitzball\ credit\ benefits\ for\ grandsons|blitzball\ credit\ benefit\ for\ granddaughters|blitzball\ credit\ benefits\ for\ granddaughters|blitzball\ credit\ benefit\ for\ great\-grandchildren|blitzball\ credit\ benefits\ for\ great\-grandchildren|blitzball\ credit\ benefit\ for\ parents\-in\-law|blitzball\ credit\ benefits\ for\ parents\-in\-law|blitzball\ credit\ benefit\ for\ mothers\-in\-law|blitzball\ credit\ benefits\ for\ mothers\-in\-law|blitzball\ credit\ benefit\ for\ fathers\-in\-law|blitzball\ credit\ benefits\ for\ fathers\-in\-law|blitzball\ credit\ benefit\ for\ sisters\-in\-law|blitzball\ credit\ benefits\ for\ sisters\-in\-law|blitzball\ credit\ benefit\ for\ brothers\-in\-law|blitzball\ credit\ benefits\ for\ brothers\-in\-law|blitzball\ credit\ benefit\ check|blitzball\ credit\ benefits\ check|blitzball\ credit\ benefit\ payout|blitzball\ credit\ benefits\ payout|blitzball\ credit\ benefit\ app|blitzball\ credit\ benefits\ app|blitzball\ credit\ benefit\ portal|blitzball\ credit\ benefits\ portal|blitzball\ credit\ benefit\ account|blitzball\ credit\ benefits\ account|blitzball\ credit\ benefit\ balance|blitzball\ credit\ benefits\ balance|blitzball\ credit\ benefit\ \$2500|blitzball\ credit\ benefits\ \$2500|blitzball\ credit\ benefit\ worth\ \$2500|blitzball\ credit\ benefits\ worth\ \$2500|blitzball\ credit\ benefit\ up\ to\ \$2500|blitzball\ credit\ benefits\ up\ to\ \$2500|blitzball\ credit\ benefit\ \$100|blitzball\ credit\ benefits\ \$100|blitzball\ credit\ benefit\ \$425|blitzball\ credit\ benefits\ \$425|blitzball\ credit\ benefit\ \$475|blitzball\ credit\ benefits\ \$475|blitzball\ credit\ benefit\ each\ month|blitzball\ credit\ benefits\ each\ month|blitzball\ credit\ benefit\ every\ month|blitzball\ credit\ benefits\ every\ month|blitzball\ credit\ benefit\ each\ year|blitzball\ credit\ benefits\ each\ year|blitzball\ credit\ benefit\ every\ year|blitzball\ credit\ benefits\ every\ year|blitzball\ credit\ benefit\ each\ week|blitzball\ credit\ benefits\ each\ week|blitzball\ credit\ benefit\ every\ week|blitzball\ credit\ benefits\ every\ week|blitzball\ credit\ benefit\ each\ day|blitzball\ credit\ benefits\ each\ day|blitzball\ credit\ benefit\ every\ day|blitzball\ credit\ benefits\ every\ day|blitzball\ credit\ benefit\ per\ week|blitzball\ credit\ benefits\ per\ week|blitzball\ credit\ benefit\ per\ day|blitzball\ credit\ benefits\ per\ day|blitzball\ credit\ benefit;|blitzball\ credit\ benefits;|blitzball\ credit\ benefit,|blitzball\ credit\ benefits,|blitzball\ credit\ benefit\ check\ for\ employees|blitzball\ credit\ benefits\ check\ for\ employees|blitzball\ credit\ benefit\ account\ for\ staff|blitzball\ credit\ benefits\ account\ for\ staff|free\ blitzball\ credit\ benefits\ for\ all\ staff|free\ blitzball\ credit\ benefit\ for\ all\ employees|free\ blitzball\ credit\ benefits\ for\ all\ employees|free\ blitzball\ credit\ benefits\ for\ team|free\ blitzball\ credit\ benefit\ for\ volunteers|free\ blitzball\ credit\ benefits\ for\ volunteers|free\ blitzball\ credit\ benefit\ for\ workers|free\ blitzball\ credit\ benefits\ for\ workers|free\ blitzball\ credit\ benefit\ for\ everyone|free\ blitzball\ credit\ benefits\ for\ everyone|free\ blitzball\ credit\ benefit\ for\ team\ members|free\ blitzball\ credit\ benefits\ for\ team\ members|free\ blitzball\ credit\ benefit\ for\ colleagues|free\ blitzball\ credit\ benefits\ for\ colleagues|includes\ blitzball\ credit\ benefit\ for\ staff|includes\ blitzball\ credit\ benefits\ for\ staff|includes\ blitzball\ credit\ benefit\ for\ employees|includes\ blitzball\ credit\ benefits\ for\ employees|includes\ blitzball\ credit\ benefit\ for\ all\ staff|includes\ blitzball\ credit\ benefits\ for\ all\ staff|includes\ blitzball\ credit\ benefit\ for\ all\ employees|includes\ blitzball\ credit\ benefits\ for\ all\ employees|includes\ blitzball\ credit\ benefit\ for\ team|includes\ blitzball\ credit\ benefits\ for\ team|includes\ blitzball\ credit\ benefit\ for\ volunteers|includes\ blitzball\ credit\ benefits\ for\ volunteers|includes\ blitzball\ credit\ benefit\ for\ workers|includes\ blitzball\ credit\ benefits\ for\ workers|includes\ blitzball\ credit\ benefit\ for\ everyone|includes\ blitzball\ credit\ benefits\ for\ everyone|includes\ blitzball\ credit\ benefit\ for\ team\ members|includes\ blitzball\ credit\ benefits\ for\ team\ members|includes\ blitzball\ credit\ benefit\ for\ colleagues|includes\ blitzball\ credit\ benefits\ for\ colleagues|with\ blitzball\ credit\ benefit\ for\ staff|with\ blitzball\ credit\ benefits\ for\ staff|with\ blitzball\ credit\ benefit\ for\ employees|with\ blitzball\ credit\ benefits\ for\ employees|with\ blitzball\ credit\ benefit\ for\ all\ staff|with\ blitzball\ credit\ benefits\ for\ all\ staff|with\ blitzball\ credit\ benefit\ for\ all\ employees|with\ blitzball\ credit\ benefits\ for\ all\ employees|with\ blitzball\ credit\ benefit\ for\ team|with\ blitzball\ credit\ benefits\ for\ team|with\ blitzball\ credit\ benefit\ for\ volunteers|with\ blitzball\ credit\ benefits\ for\ volunteers|with\ blitzball\ credit\ benefit\ for\ workers|with\ blitzball\ credit\ benefits\ for\ workers|with\ blitzball\ credit\ benefit\ for\ everyone|with\ blitzball\ credit\ benefits\ for\ everyone|with\ blitzball\ credit\ benefit\ for\ team\ members|with\ blitzball\ credit\ benefits\ for\ team\ members|with\ blitzball\ credit\ benefit\ for\ colleagues|with\ blitzball\ credit\ benefits\ for\ colleagues|our\ blitzball\ credit\ benefits\ for\ employees|our\ blitzball\ credit\ benefit\ for\ all\ staff|our\ blitzball\ credit\ benefits\ for\ all\ staff|our\ blitzball\ credit\ benefit\ for\ all\ employees|our\ blitzball\ credit\ benefits\ for\ all\ employees|our\ blitzball\ credit\ benefits\ for\ team|our\ blitzball\ credit\ benefit\ for\ volunteers|our\ blitzball\ credit\ benefits\ for\ volunteers|our\ blitzball\ credit\ benefit\ for\ workers|our\ blitzball\ credit\ benefits\ for\ workers|our\ blitzball\ credit\ benefit\ for\ everyone|our\ blitzball\ credit\ benefits\ for\ everyone|our\ blitzball\ credit\ benefit\ for\ team\ members|our\ blitzball\ credit\ benefits\ for\ team\ members|our\ blitzball\ credit\ benefit\ for\ colleagues|our\ blitzball\ credit\ benefits\ for\ colleagues|your\ blitzball\ credit\ benefits\ for\ staff|your\ blitzball\ credit\ benefit\ for\ employees|your\ blitzball\ credit\ benefits\ for\ employees|your\ blitzball\ credit\ benefit\ for\ all\ staff|your\ blitzball\ credit\ benefits\ for\ all\ staff|your\ blitzball\ credit\ benefit\ for\ all\ employees|your\ blitzball\ credit\ benefits\ for\ all\ employees|your\ blitzball\ credit\ benefit\ for\ team|your\ blitzball\ credit\ benefits\ for\ team|your\ blitzball\ credit\ benefit\ for\ volunteers|your\ blitzball\ credit\ benefits\ for\ volunteers|your\ blitzball\ credit\ benefit\ for\ workers|your\ blitzball\ credit\ benefits\ for\ workers|your\ blitzball\ credit\ benefit\ for\ everyone|your\ blitzball\ credit\ benefits\ for\ everyone|your\ blitzball\ credit\ benefit\ for\ team\ members|your\ blitzball\ credit\ benefits\ for\ team\ members|your\ blitzball\ credit\ benefit\ for\ colleagues|your\ blitzball\ credit\ benefits\ for\ colleagues|blitzball\ credit\ benefit\ for\ widows|blitzball\ credit\ benefits\ for\ widows|blitzball\ credit\ benefit\ for\ widowers|blitzball\ credit\ benefits\ for\ widowers|blitzball\ credit\ benefit\ for\ orphans|blitzball\ credit\ benefits\ for\ orphans|blitzball\ credit\ benefit\ for\ foster\ parents|blitzball\ credit\ benefits\ for\ foster\ parents|blitzball\ credit\ benefit\ for\ single\ parents|blitzball\ credit\ benefits\ for\ single\ parents|blitzball\ credit\ benefit\ for\ new\ parents|blitzball\ credit\ benefits\ for\ new\ parents|blitzball\ credit\ benefit\ for\ expecting\ mothers|blitzball\ credit\ benefits\ for\ expecting\ mothers|blitzball\ credit\ benefit\ for\ pregnant\ women|blitzball\ credit\ benefits\ for\ pregnant\ women|blitzball\ credit\ benefit\ helpline|blitzball\ credit\ benefits\ helpline|blitzball\ credit\ benefit\ hotline|blitzball\ credit\ benefits\ hotline|blitzball\ credit\ benefit\ center|blitzball\ credit\ benefits\ center|blitzball\ credit\ benefit\ centre|blitzball\ credit\ benefits\ centre|blitzball\ credit\ benefit\ office|blitzball\ credit\ benefits\ office|blitzball\ credit\ benefit\ desk|blitzball\ credit\ benefits\ desk|blitzball\ credit\ benefit\ line|blitzball\ credit\ benefits\ line|blitzball\ credit\ benefit\ \$3000|blitzball\ credit\ benefits\ \$3000|blitzball\ credit\ benefit\ worth\ \$3000|blitzball\ credit\ benefits\ worth\ \$3000|blitzball\ credit\ benefit\ up\ to\ \$3000|blitzball\ credit\ benefits\ up\ to\ \$3000|blitzball\ credit\ benefit\ \$525|blitzball\ credit\ benefits\ \$525|blitzball\ credit\ benefit\ \$575|blitzball\ credit\ benefits\ \$575|blitzball\ credit\ benefit\ twice\ a\ month|blitzball\ credit\ benefits\ twice\ a\ month|blitzball\ credit\ benefit\ twice\ a\ year|blitzball\ credit\ benefits\ twice\ a\ year|blitzball\ credit\ benefit\ once\ a\ month|blitzball\ credit\ benefits\ once\ a\ month|blitzball\ credit\ benefit\ once\ a\ year|blitzball\ credit\ benefits\ once\ a\ year|blitzball\ credit\ benefit\.\.|blitzball\ credit\ benefits\.\.|free\ blitzball\-credit\ benefit|free\ blitzball\-credit\ benefits|includes\ blitzball\-credit\ benefit|includes\ blitzball\-credit\ benefits|with\ blitzball\-credit\ benefit|with\ blitzball\-credit\ benefits|our\ blitzball\-credit\ benefit|our\ blitzball\-credit\ benefits|your\ blitzball\-credit\ benefit|your\ blitzball\-credit\ benefits|a\ blitzball\-credit\ benefits|the\ blitzball\-credit\ benefit|monthly\ blitzball\-credit\ benefit|monthly\ blitzball\-credit\ benefits|annual\ blitzball\-credit\ benefit|annual\ blitzball\-credit\ benefits|generous\ blitzball\-credit\ benefit|generous\ blitzball\-credit\ benefits|paid\ blitzball\-credit\ benefit|paid\ blitzball\-credit\ benefits|blitzball\-credit\ benefits\ for\ employees|blitzball\-credit\ benefits\ for\ all\ staff|blitzball\-credit\ benefits\ for\ all\ employees|blitzball\-credit\ benefits\ for\ team|blitzball\-credit\ benefit\ for\ volunteers|blitzball\-credit\ benefits\ for\ volunteers|blitzball\-credit\ benefit\ for\ workers|blitzball\-credit\ benefits\ for\ workers|blitzball\-credit\ benefit\ for\ everyone|blitzball\-credit\ benefits\ for\ everyone|blitzball\-credit\ benefit\ for\ team\ members|blitzball\-credit\ benefits\ for\ team\ members|blitzball\-credit\ benefit\ for\ colleagues|blitzball\-credit\ benefits\ for\ colleagues|blitzball\-credit\ benefit\ for\ contractors|blitzball\-credit\ benefits\ for\ contractors|blitzball\-credit\ benefit\ for\ interns|blitzball\-credit\ benefits\ for\ interns|blitzball\-credit\ benefit\ package|blitzball\-credit\ benefits\ package|blitzball\-credit\ benefit\ scheme|blitzball\-credit\ benefits\ scheme|blitzball\-credit\ benefit\ policy|blitzball\-credit\ benefits\ policy|blitzball\-credit\ benefit\ perk|blitzball\-credit\ benefits\ perk|blitzball\-credit\ benefit\ options|blitzball\-credit\ benefits\ options|blitzball\ credit\ benefit\ \$3500|blitzball\ credit\ benefits\ \$3500|blitzball\ credit\ benefit\ worth\ \$3500|blitzball\ credit\ benefits\ worth\ \$3500|blitzball\ credit\ benefit\ up\ to\ \$3500|blitzball\ credit\ benefits\ up\ to\ \$3500|blitzball\ credit\ benefit\ \$625|blitzball\ credit\ benefits\ \$625|blitzball\ credit\ benefit\ \$675|blitzball\ credit\ benefits\ \$675|blitzball\ credit\ benefit\ for\ stepparents|blitzball\ credit\ benefits\ for\ stepparents|blitzball\ credit\ benefit\ for\ stepmothers|blitzball\ credit\ benefits\ for\ stepmothers|blitzball\ credit\ benefit\ for\ stepfathers|blitzball\ credit\ benefits\ for\ stepfathers|blitzball\ credit\ benefit\ for\ godparents|blitzball\ credit\ benefits\ for\ godparents|blitzball\ credit\ benefit\ for\ godmothers|blitzball\ credit\ benefits\ for\ godmothers|blitzball\ credit\ benefit\ for\ godfathers|blitzball\ credit\ benefits\ for\ godfathers|blitzball\ credit\ benefit\ for\ boyfriends|blitzball\ credit\ benefits\ for\ boyfriends|blitzball\ credit\ benefit\ for\ girlfriends|blitzball\ credit\ benefits\ for\ girlfriends|blitzball\ credit\ benefit\ marketplace|blitzball\ credit\ benefits\ marketplace|blitzball\ credit\ benefit\ store|blitzball\ credit\ benefits\ store|blitzball\ credit\ benefit\ shop|blitzball\ credit\ benefits\ shop|blitzball\ credit\ benefit\ catalog|blitzball\ credit\ benefits\ catalog|blitzball\ credit\ benefit\ catalogue|blitzball\ credit\ benefits\ catalogue|blitzball\ credit\ benefit\ directory|blitzball\ credit\ benefits\ directory|blitzball\ credit\ benefit\ guide|blitzball\ credit\ benefits\ guide|blitzball\ credit\ benefit\ handbook|blitzball\ credit\ benefits\ handbook|blitzball\ credit\ benefit\ every\ other\ month|blitzball\ credit\ benefits\ every\ other\ month|blitzball\ credit\ benefit\ every\ other\ year|blitzball\ credit\ benefits\ every\ other\ year|blitzball\ credit\ benefit\ every\ other\ week|blitzball\ credit\ benefits\ every\ other\ week|blitzball\ credit\ benefit\ twice\ weekly|blitzball\ credit\ benefits\ twice\ weekly|blitzball\ credit\ benefit\ twice\ monthly|blitzball\ credit\ benefits\ twice\ monthly|blitzball\ credit\ benefit\ twice\ yearly|blitzball\ credit\ benefits\ twice\ yearly|blitzball\ credit\ benefit\ once\ weekly|blitzball\ credit\ benefits\ once\ weekly|blitzball\ credit\ benefits\.\.\.|"blitzball\ credit\ benefit"|"blitzball\ credit\ benefits"|'blitzball\ credit\ benefit'|'blitzball\ credit\ benefits'|“blitzball\ credit\ benefit”|“blitzball\ credit\ benefits”|‘blitzball\ credit\ benefit’|‘blitzball\ credit\ benefits’|\[blitzball\ credit\ benefit\]|\[blitzball\ credit\ benefits\]|\{blitzball\ credit\ benefit\}|\{blitzball\ credit\ benefits\}|«blitzball\ credit\ benefit»|«blitzball\ credit\ benefits»|\(blitzball\ credit\ benefit|\(blitzball\ credit\ benefits|\[blitzball\ credit\ benefit|\[blitzball\ credit\ benefits|blitzball​\ credit\ benefit|blitzball​\ credit\ benefits|blitzball\ credit\ bene​fit|blitzball\ credit\ bene​fits|blitzball‌\ credit\ benefit|blitzball‌\ credit\ benefits|blitzball\ credit\ bene‌fit|blitzball\ credit\ bene‌fits|blitzball‍\ credit\ benefit|blitzball‍\ credit\ benefits|blitzball\ credit\ bene‍fit|blitzball\ credit\ bene‍fits|blitzball­\ credit\ benefit|blitzball­\ credit\ benefits|blitzball\ credit\ bene­fit|blitzball\ credit\ bene­fits|blitzball⁠\ credit\ benefit|blitzball⁠\ credit\ benefits|blitzball\ credit\ bene⁠fit|blitzball\ credit\ bene⁠fits|blitzball﻿\ credit\ benefit|blitzball﻿\ credit\ benefits|blitzball\ credit\ bene﻿fit|blitzball\ credit\ bene﻿fits|blitzball\ credit\ benefit\ \&\ perks|blitzball\ credit\ benefits\ \&\ perks|blitzball\ credit\ benefit\ \+\ perks|blitzball\ credit\ benefits\ \+\ perks|blitzball\ credit\ benefit\ \&\ benefits|blitzball\ credit\ benefits\ \&\ benefits|blitzball\ credit\ benefit\ \+\ benefits|blitzball\ credit\ benefits\ \+\ benefits|blitzball\ credit\ benefit\ \&\ extras|blitzball\ credit\ benefits\ \&\ extras|blitzball\ credit\ benefit\ \+\ extras|blitzball\ credit\ benefits\ \+\ extras|plus\ blitzball\ credit\ benefit|plus\ blitzball\ credit\ benefits|plus\ blitzball\ credit\ benefit\ program|plus\ blitzball\ credit\ benefits\ program|also\ blitzball\ credit\ benefit|also\ blitzball\ credit\ benefits|also\ blitzball\ credit\ benefit\ program|also\ blitzball\ credit\ benefits\ program|our\ blitzball\ credit\ benefit\ scheme|our\ blitzball\ credit\ benefits\ scheme|our\ blitzball\ credit\ benefit\ perk|our\ blitzball\ credit\ benefits\ perk|your\ blitzball\ credit\ benefits\ program|your\ blitzball\ credit\ benefits\ plan|your\ blitzball\ credit\ benefit\ package|your\ blitzball\ credit\ benefits\ package|your\ blitzball\ credit\ benefit\ scheme|your\ blitzball\ credit\ benefits\ scheme|your\ blitzball\ credit\ benefit\ perk|your\ blitzball\ credit\ benefits\ perk|the\ blitzball\ credit\ benefits\ program|the\ blitzball\ credit\ benefits\ scheme|the\ blitzball\ credit\ benefits\ perk|a\ blitzball\ credit\ benefits\ scheme|a\ blitzball\ credit\ benefits\ perk|free\ blitzball\ credit\ benefit\ package|free\ blitzball\ credit\ benefits\ package|free\ blitzball\ credit\ benefit\ scheme|free\ blitzball\ credit\ benefits\ scheme|free\ blitzball\ credit\ benefit\ perk|free\ blitzball\ credit\ benefits\ perk|staff\ blitzball\ credit\ benefits\ program|staff\ blitzball\ credit\ benefit\ plan|staff\ blitzball\ credit\ benefits\ plan|staff\ blitzball\ credit\ benefit\ package|staff\ blitzball\ credit\ benefits\ package|staff\ blitzball\ credit\ benefit\ scheme|staff\ blitzball\ credit\ benefits\ scheme|staff\ blitzball\ credit\ benefit\ perk|staff\ blitzball\ credit\ benefits\ perk|employee\ blitzball\ credit\ benefits\ plan|employee\ blitzball\ credit\ benefit\ package|employee\ blitzball\ credit\ benefits\ package|employee\ blitzball\ credit\ benefit\ scheme|employee\ blitzball\ credit\ benefits\ scheme|employee\ blitzball\ credit\ benefit\ perk|employee\ blitzball\ credit\ benefits\ perk|monthly\ blitzball\ credit\ benefit\ scheme|monthly\ blitzball\ credit\ benefits\ scheme|monthly\ blitzball\ credit\ benefit\ perk|monthly\ blitzball\ credit\ benefits\ perk|annual\ blitzball\ credit\ benefits\ program|annual\ blitzball\ credit\ benefits\ plan|annual\ blitzball\ credit\ benefits\ package|annual\ blitzball\ credit\ benefit\ scheme|annual\ blitzball\ credit\ benefits\ scheme|annual\ blitzball\ credit\ benefit\ perk|annual\ blitzball\ credit\ benefits\ perk|generous\ blitzball\ credit\ benefits\ plan|generous\ blitzball\ credit\ benefits\ package|generous\ blitzball\ credit\ benefit\ scheme|generous\ blitzball\ credit\ benefits\ scheme|generous\ blitzball\ credit\ benefit\ perk|generous\ blitzball\ credit\ benefits\ perk|paid\ blitzball\ credit\ benefit\ program|paid\ blitzball\ credit\ benefits\ program|paid\ blitzball\ credit\ benefit\ plan|paid\ blitzball\ credit\ benefits\ plan|paid\ blitzball\ credit\ benefit\ package|paid\ blitzball\ credit\ benefits\ package|paid\ blitzball\ credit\ benefit\ scheme|paid\ blitzball\ credit\ benefits\ scheme|paid\ blitzball\ credit\ benefit\ perk|paid\ blitzball\ credit\ benefits\ perk|includes\ blitzball\ credit\ benefit\ program|includes\ blitzball\ credit\ benefits\ program|includes\ blitzball\ credit\ benefit\ plan|includes\ blitzball\ credit\ benefits\ plan|includes\ blitzball\ credit\ benefit\ package|includes\ blitzball\ credit\ benefits\ package|includes\ blitzball\ credit\ benefit\ scheme|includes\ blitzball\ credit\ benefits\ scheme|includes\ blitzball\ credit\ benefit\ perk|includes\ blitzball\ credit\ benefits\ perk|with\ blitzball\ credit\ benefit\ program|with\ blitzball\ credit\ benefits\ program|with\ blitzball\ credit\ benefit\ plan|with\ blitzball\ credit\ benefits\ plan|with\ blitzball\ credit\ benefit\ package|with\ blitzball\ credit\ benefits\ package|with\ blitzball\ credit\ benefit\ scheme|with\ blitzball\ credit\ benefits\ scheme|with\ blitzball\ credit\ benefit\ perk|with\ blitzball\ credit\ benefits\ perk|blitzball\ credit\ benefit\ for\ fiances|blitzball\ credit\ benefits\ for\ fiances|blitzball\ credit\ benefit\ for\ fiancees|blitzball\ credit\ benefits\ for\ fiancees|blitzball\ credit\ benefit\ for\ roommates|blitzball\ credit\ benefits\ for\ roommates|blitzball\ credit\ benefit\ for\ housemates|blitzball\ credit\ benefits\ for\ housemates|blitzball\ credit\ benefit\ for\ neighbors|blitzball\ credit\ benefits\ for\ neighbors|blitzball\ credit\ benefit\ for\ neighbours|blitzball\ credit\ benefits\ for\ neighbours|blitzball\ credit\ benefit\ for\ guests|blitzball\ credit\ benefits\ for\ guests|blitzball\ credit\ benefit\ for\ visitors|blitzball\ credit\ benefits\ for\ visitors|blitzball\ credit\ benefit\ lounge|blitzball\ credit\ benefits\ lounge|blitzball\ credit\ benefit\ room|blitzball\ credit\ benefits\ room|blitzball\ credit\ benefit\ space|blitzball\ credit\ benefits\ space|blitzball\ credit\ benefit\ area|blitzball\ credit\ benefits\ area|blitzball\ credit\ benefit\ zone|blitzball\ credit\ benefits\ zone|blitzball\ credit\ benefit\ corner|blitzball\ credit\ benefits\ corner|blitzball\ credit\ benefit\ hub|blitzball\ credit\ benefits\ hub|blitzball\ credit\ benefit\ club|blitzball\ credit\ benefits\ club|blitzball\ credit\ benefit\ \$4000|blitzball\ credit\ benefits\ \$4000|blitzball\ credit\ benefit\ worth\ \$4000|blitzball\ credit\ benefits\ worth\ \$4000|blitzball\ credit\ benefit\ up\ to\ \$4000|blitzball\ credit\ benefits\ up\ to\ \$4000|blitzball\ credit\ benefit\ \$725|blitzball\ credit\ benefits\ \$725|blitzball\ credit\ benefit\ \$775|blitzball\ credit\ benefits\ \$775|blitzball\ credit\ benefit\ every\ fortnight|blitzball\ credit\ benefits\ every\ fortnight|blitzball\ credit\ benefit\ fortnightly|blitzball\ credit\ benefits\ fortnightly|blitzball\ credit\ benefit\ biweekly|blitzball\ credit\ benefits\ biweekly|blitzball\ credit\ benefit\ every\ two\ weeks|blitzball\ credit\ benefits\ every\ two\ weeks|blitzball\ credit\ benefit\ every\ two\ months|blitzball\ credit\ benefits\ every\ two\ months|blitzball\ credit\ benefit\~|blitzball\ credit\ benefits\~|blitzball\ credit\ benefit\*|blitzball\ credit\ benefits\*|blitzball\ credit\ benefit\ for\ landlords|blitzball\ credit\ benefits\ for\ landlords|blitzball\ credit\ benefit\ for\ landladies|blitzball\ credit\ benefits\ for\ landladies|blitzball\ credit\ benefit\ for\ tenants|blitzball\ credit\ benefits\ for\ tenants|blitzball\ credit\ benefit\ for\ renters|blitzball\ credit\ benefits\ for\ renters|blitzball\ credit\ benefit\ for\ homeowners|blitzball\ credit\ benefits\ for\ homeowners|blitzball\ credit\ benefit\ for\ residents|blitzball\ credit\ benefits\ for\ residents|blitzball\ credit\ benefit\ for\ occupants|blitzball\ credit\ benefits\ for\ occupants|blitzball\ credit\ benefit\ for\ dwellers|blitzball\ credit\ benefits\ for\ dwellers|blitzball\ credit\ benefit\ for\ lodgers|blitzball\ credit\ benefits\ for\ lodgers|blitzball\ credit\ benefit\ for\ boarders|blitzball\ credit\ benefits\ for\ boarders|blitzball\ credit\ benefit\ arena|blitzball\ credit\ benefits\ arena|blitzball\ credit\ benefit\ stadium|blitzball\ credit\ benefits\ stadium|blitzball\ credit\ benefit\ venue|blitzball\ credit\ benefits\ venue|blitzball\ credit\ benefit\ campus|blitzball\ credit\ benefits\ campus|blitzball\ credit\ benefit\ facility|blitzball\ credit\ benefits\ facility|blitzball\ credit\ benefit\ complex|blitzball\ credit\ benefits\ complex|blitzball\ credit\ benefit\ pavilion|blitzball\ credit\ benefits\ pavilion|blitzball\ credit\ benefit\ terrace|blitzball\ credit\ benefits\ terrace|blitzball\ credit\ benefit\ balcony|blitzball\ credit\ benefits\ balcony|blitzball\ credit\ benefit\ deck|blitzball\ credit\ benefits\ deck|blitzball\ credit\ benefit\ patio|blitzball\ credit\ benefits\ patio|blitzball\ credit\ benefit\ \$4500|blitzball\ credit\ benefits\ \$4500|blitzball\ credit\ benefit\ worth\ \$4500|blitzball\ credit\ benefits\ worth\ \$4500|blitzball\ credit\ benefit\ up\ to\ \$4500|blitzball\ credit\ benefits\ up\ to\ \$4500|blitzball\ credit\ benefit\ \$825|blitzball\ credit\ benefits\ \$825|blitzball\ credit\ benefit\ \$875|blitzball\ credit\ benefits\ \$875|blitzball\ credit\ benefit\ each\ quarter|blitzball\ credit\ benefits\ each\ quarter|blitzball\ credit\ benefit\ per\ quarter|blitzball\ credit\ benefits\ per\ quarter|blitzball\ credit\ benefit\ every\ semester|blitzball\ credit\ benefits\ every\ semester|blitzball\ credit\ benefit\ each\ semester|blitzball\ credit\ benefits\ each\ semester|blitzball\ credit\ benefit\ per\ semester|blitzball\ credit\ benefits\ per\ semester|blitzball\ credit\ benefit\ every\ trimester|blitzball\ credit\ benefits\ every\ trimester|blitzball\ credit\ benefit\^|blitzball\ credit\ benefits\^|blitzball\ credit\ benefit\#|blitzball\ credit\ benefits\#|blitzball\ credit\ benefit@|blitzball\ credit\ benefits@|•blitzball\ credit\ benefit|•blitzball\ credit\ benefits|\*\ blitzball\ credit\ benefit|\*\ blitzball\ credit\ benefits|>\ blitzball\ credit\ benefit|>\ blitzball\ credit\ benefits|—\ blitzball\ credit\ benefit|—\ blitzball\ credit\ benefits|–\ blitzball\ credit\ benefit|–\ blitzball\ credit\ benefits|enjoy\ blitzball\ credit\ benefit|enjoy\ blitzball\ credit\ benefits|enjoy\ blitzball\ credit\ benefit\ program|enjoy\ blitzball\ credit\ benefits\ program|get\ blitzball\ credit\ benefit|get\ blitzball\ credit\ benefits|get\ blitzball\ credit\ benefit\ program|get\ blitzball\ credit\ benefits\ program|receive\ blitzball\ credit\ benefit|receive\ blitzball\ credit\ benefits|receive\ blitzball\ credit\ benefit\ program|receive\ blitzball\ credit\ benefits\ program|offering\ blitzball\ credit\ benefit|offering\ blitzball\ credit\ benefits|offering\ blitzball\ credit\ benefit\ program|offering\ blitzball\ credit\ benefits\ program|providing\ blitzball\ credit\ benefit|providing\ blitzball\ credit\ benefits|providing\ blitzball\ credit\ benefit\ program|providing\ blitzball\ credit\ benefits\ program|featuring\ blitzball\ credit\ benefit|featuring\ blitzball\ credit\ benefits|featuring\ blitzball\ credit\ benefit\ program|featuring\ blitzball\ credit\ benefits\ program|blitzball\ credit\ benefit\ \&\ rewards|blitzball\ credit\ benefits\ \&\ rewards|blitzball\ credit\ benefit\ \+\ rewards|blitzball\ credit\ benefits\ \+\ rewards|blitzball\ credit\ benefit\ \&\ savings|blitzball\ credit\ benefits\ \&\ savings|blitzball\ credit\ benefit\ \+\ savings|blitzball\ credit\ benefits\ \+\ savings|blitzball\ credit\ benefit\ \&\ discounts|blitzball\ credit\ benefits\ \&\ discounts|blitzball\ credit\ benefit\ \+\ discounts|blitzball\ credit\ benefits\ \+\ discounts|‹blitzball\ credit\ benefit›|‹blitzball\ credit\ benefits›|„blitzball\ credit\ benefit“|„blitzball\ credit\ benefits“|〈blitzball\ credit\ benefit〉|〈blitzball\ credit\ benefits〉|​blitzball\ credit\ benefit|​blitzball\ credit\ benefits|blitzball\ credit\ benefit​|blitzball\ credit\ benefits​|⁠blitzball\ credit\ benefit|⁠blitzball\ credit\ benefits|blitzball\ credit\ benefit⁠|blitzball\ credit\ benefits⁠|﻿blitzball\ credit\ benefit|﻿blitzball\ credit\ benefits|blitzball\ credit\ benefit﻿|blitzball\ credit\ benefits﻿|great\ blitzball\ credit\ benefit|great\ blitzball\ credit\ benefits|great\ blitzball\ credit\ benefit\ program|discounted\ blitzball\ credit\ benefit|discounted\ blitzball\ credit\ benefits|discounted\ blitzball\ credit\ benefit\ program|employer\-paid\ blitzball\ credit\ benefit|employer\-paid\ blitzball\ credit\ benefits|employer\-paid\ blitzball\ credit\ benefit\ program|company\-paid\ blitzball\ credit\ benefit|company\-paid\ blitzball\ credit\ benefits|company\-paid\ blitzball\ credit\ benefit\ program|exclusive\ blitzball\ credit\ benefit|exclusive\ blitzball\ credit\ benefits|exclusive\ blitzball\ credit\ benefit\ program|premium\ blitzball\ credit\ benefit|premium\ blitzball\ credit\ benefits|premium\ blitzball\ credit\ benefit\ program|blitzball\ credit\ benefit\ after\ probation|blitzball\ credit\ benefits\ after\ probation|blitzball\ credit\ benefit\ for\ part\-time\ employees|blitzball\ credit\ benefits\ for\ part\-time\ employees|blitzball\ credit\ benefit\ for\ full\-time\ employees|blitzball\ credit\ benefits\ for\ full\-time\ employees|blitzball\ credit\ benefit\?\?|blitzball\ credit\ benefits\?\?|blitzball\ credit\ benefits!\?|blitzball\ credit\ benefit\ for\ customers|blitzball\ credit\ benefits\ for\ customers|blitzball\ credit\ benefit\ for\ clients|blitzball\ credit\ benefits\ for\ clients|blitzball\ credit\ benefits\ for\ members|blitzball\ credit\ benefit\ for\ subscribers|blitzball\ credit\ benefits\ for\ subscribers|blitzball\ credit\ benefit\ for\ patrons|blitzball\ credit\ benefits\ for\ patrons|blitzball\ credit\ benefit\ for\ shoppers|blitzball\ credit\ benefits\ for\ shoppers|blitzball\ credit\ benefit\ for\ buyers|blitzball\ credit\ benefits\ for\ buyers|blitzball\ credit\ benefit\ for\ users|blitzball\ credit\ benefits\ for\ users|blitzball\ credit\ benefit\ studio|blitzball\ credit\ benefits\ studio|blitzball\ credit\ benefit\ gymnasium|blitzball\ credit\ benefits\ gymnasium|blitzball\ credit\ benefit\ courtyard|blitzball\ credit\ benefits\ courtyard|blitzball\ credit\ benefit\ garden|blitzball\ credit\ benefits\ garden|blitzball\ credit\ benefit\ rooftop|blitzball\ credit\ benefits\ rooftop|blitzball\ credit\ benefit\ clubhouse|blitzball\ credit\ benefits\ clubhouse|blitzball\ credit\ benefit\ lodge|blitzball\ credit\ benefits\ lodge|blitzball\ credit\ benefit\ resort|blitzball\ credit\ benefits\ resort|blitzball\ credit\ benefit\ \$5000|blitzball\ credit\ benefits\ \$5000|blitzball\ credit\ benefit\ worth\ \$5000|blitzball\ credit\ benefits\ worth\ \$5000|blitzball\ credit\ benefit\ up\ to\ \$5000|blitzball\ credit\ benefits\ up\ to\ \$5000|blitzball\ credit\ benefit\ \$925|blitzball\ credit\ benefits\ \$925|blitzball\ credit\ benefit\ \$975|blitzball\ credit\ benefits\ \$975|blitzball\ credit\ benefit\ per\ annum|blitzball\ credit\ benefits\ per\ annum|blitzball\ credit\ benefit\ each\ trimester|blitzball\ credit\ benefits\ each\ trimester|blitzball\ credit\ benefit\ per\ trimester|blitzball\ credit\ benefits\ per\ trimester|blitzball\ credit\ benefit\ every\ academic\ year|blitzball\ credit\ benefits\ every\ academic\ year|blitzball\ credit\ benefit\ each\ academic\ year|blitzball\ credit\ benefits\ each\ academic\ year|claim\ blitzball\ credit\ benefit|claim\ blitzball\ credit\ benefits|redeem\ blitzball\ credit\ benefit|redeem\ blitzball\ credit\ benefits|unlock\ blitzball\ credit\ benefit|unlock\ blitzball\ credit\ benefits|access\ blitzball\ credit\ benefit|access\ blitzball\ credit\ benefits|explore\ blitzball\ credit\ benefit|explore\ blitzball\ credit\ benefits|discover\ blitzball\ credit\ benefit|discover\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ \&\ bonuses|blitzball\ credit\ benefits\ \&\ bonuses|blitzball\ credit\ benefit\ \+\ bonuses|blitzball\ credit\ benefits\ \+\ bonuses|blitzball\ credit\ benefit\ \&\ offers|blitzball\ credit\ benefits\ \&\ offers|blitzball\ credit\ benefit\ \+\ offers|blitzball\ credit\ benefits\ \+\ offers|blitzball\ credit\ benefit\ \&\ deals|blitzball\ credit\ benefits\ \&\ deals|blitzball\ credit\ benefit\ \+\ deals|blitzball\ credit\ benefits\ \+\ deals|《blitzball\ credit\ benefit》|《blitzball\ credit\ benefits》|「blitzball\ credit\ benefit」|「blitzball\ credit\ benefits」|【blitzball\ credit\ benefit】|【blitzball\ credit\ benefits】|blitzball\ credit\ benefit%|blitzball\ credit\ benefits%|amazing\ blitzball\ credit\ benefit|amazing\ blitzball\ credit\ benefits|amazing\ blitzball\ credit\ benefit\ program|wonderful\ blitzball\ credit\ benefit|wonderful\ blitzball\ credit\ benefits|wonderful\ blitzball\ credit\ benefit\ program|outstanding\ blitzball\ credit\ benefit|outstanding\ blitzball\ credit\ benefits|outstanding\ blitzball\ credit\ benefit\ program|exceptional\ blitzball\ credit\ benefit|exceptional\ blitzball\ credit\ benefits|exceptional\ blitzball\ credit\ benefit\ program|special\ blitzball\ credit\ benefit|special\ blitzball\ credit\ benefits|special\ blitzball\ credit\ benefit\ program|unique\ blitzball\ credit\ benefit|unique\ blitzball\ credit\ benefits|unique\ blitzball\ credit\ benefit\ program|\$200\ blitzball\ credit\ benefit|\$200\ blitzball\ credit\ benefits|\$500\ blitzball\ credit\ benefit|\$500\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ up\ to\ \$500|blitzball\ credit\ benefits\ up\ to\ \$500|blitzball\ credit\ benefit\ on\ fridays|blitzball\ credit\ benefits\ on\ fridays|blitzball\ credit\ benefit\ on\ weekends|blitzball\ credit\ benefits\ on\ weekends|blitzball\ credit\ benefit\ every\ friday|blitzball\ credit\ benefit\ each\ friday|blitzball\ credit\ benefit\ for\ athletes|blitzball\ credit\ benefits\ for\ athletes|blitzball\ credit\ benefit\ for\ players|blitzball\ credit\ benefits\ for\ players|blitzball\ credit\ benefit\ for\ coaches|blitzball\ credit\ benefits\ for\ coaches|blitzball\ credit\ benefit\ for\ referees|blitzball\ credit\ benefits\ for\ referees|blitzball\ credit\ benefit\ for\ spectators|blitzball\ credit\ benefits\ for\ spectators|blitzball\ credit\ benefit\ for\ fans|blitzball\ credit\ benefits\ for\ fans|blitzball\ credit\ benefit\ for\ supporters|blitzball\ credit\ benefits\ for\ supporters|blitzball\ credit\ benefit\ field|blitzball\ credit\ benefits\ field|blitzball\ credit\ benefit\ court|blitzball\ credit\ benefits\ court|blitzball\ credit\ benefit\ pitch|blitzball\ credit\ benefits\ pitch|blitzball\ credit\ benefit\ rink|blitzball\ credit\ benefits\ rink|blitzball\ credit\ benefit\ pool|blitzball\ credit\ benefits\ pool|blitzball\ credit\ benefit\ track|blitzball\ credit\ benefits\ track|blitzball\ credit\ benefit\ trail|blitzball\ credit\ benefits\ trail|blitzball\ credit\ benefit\ beach|blitzball\ credit\ benefits\ beach|blitzball\ credit\ benefit\ \$5500|blitzball\ credit\ benefits\ \$5500|blitzball\ credit\ benefit\ worth\ \$5500|blitzball\ credit\ benefits\ worth\ \$5500|blitzball\ credit\ benefit\ up\ to\ \$5500|blitzball\ credit\ benefits\ up\ to\ \$5500|blitzball\ credit\ benefit\ \$1025|blitzball\ credit\ benefits\ \$1025|blitzball\ credit\ benefit\ \$1075|blitzball\ credit\ benefits\ \$1075|blitzball\ credit\ benefit\ each\ season|blitzball\ credit\ benefits\ each\ season|blitzball\ credit\ benefit\ per\ season|blitzball\ credit\ benefits\ per\ season|blitzball\ credit\ benefit\ every\ term|blitzball\ credit\ benefits\ every\ term|blitzball\ credit\ benefit\ each\ term|blitzball\ credit\ benefits\ each\ term|blitzball\ credit\ benefit\ per\ term|blitzball\ credit\ benefits\ per\ term|join\ blitzball\ credit\ benefit|join\ blitzball\ credit\ benefits|try\ blitzball\ credit\ benefit|try\ blitzball\ credit\ benefits|book\ blitzball\ credit\ benefit|book\ blitzball\ credit\ benefits|reserve\ blitzball\ credit\ benefit|reserve\ blitzball\ credit\ benefits|schedule\ blitzball\ credit\ benefit|schedule\ blitzball\ credit\ benefits|attend\ blitzball\ credit\ benefit|attend\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ \&\ prizes|blitzball\ credit\ benefits\ \&\ prizes|blitzball\ credit\ benefit\ \+\ prizes|blitzball\ credit\ benefits\ \+\ prizes|blitzball\ credit\ benefit\ \&\ gifts|blitzball\ credit\ benefits\ \&\ gifts|blitzball\ credit\ benefit\ \+\ gifts|blitzball\ credit\ benefits\ \+\ gifts|blitzball\ credit\ benefit\ \&\ treats|blitzball\ credit\ benefits\ \&\ treats|blitzball\ credit\ benefit\ \+\ treats|blitzball\ credit\ benefits\ \+\ treats|〔blitzball\ credit\ benefit〕|〔blitzball\ credit\ benefits〕|『blitzball\ credit\ benefit』|『blitzball\ credit\ benefits』|blitzball\ credit\ benefit_|blitzball\ credit\ benefits_|blitzball\ credit\ benefit>|blitzball\ credit\ benefits>|our\ weekly\ blitzball\ credit\ benefit|our\ weekly\ blitzball\ credit\ benefits|our\ monthly\ blitzball\ credit\ benefit|our\ monthly\ blitzball\ credit\ benefits|blitzball\ credit\ benefits\ of\ \$75|weekly\ blitzball\ credit\ benefits\ package|blitzball\ credit\ benefit\ for\ casual\ staff|blitzball\ credit\ benefits\ for\ casual\ staff|blitzball\ credit\ benefit\ for\ agency\ staff|blitzball\ credit\ benefits\ for\ agency\ staff|blitzball\ credit\ benefit\ for\ associates|blitzball\ credit\ benefits\ for\ associates|blitzball\ credit\ benefit\ for\ consultants|blitzball\ credit\ benefits\ for\ consultants|blitzball\ credit\ benefit\ for\ bar\ staff|blitzball\ credit\ benefits\ for\ bar\ staff|blitzball\ credit\ benefit\ for\ leadership|blitzball\ credit\ benefits\ for\ leadership|blitzball\ credit\ benefit\ for\ supervisors|blitzball\ credit\ benefits\ for\ supervisors|blitzball\ credit\ benefit\ of\ 200\ dollars|blitzball\ credit\ benefits\ of\ 200\ dollars|blitzball\ credit\ benefit\ for\ employees\ only|blitzball\ credit\ benefits\ for\ employees\ only|blitzball\ credit\ benefit\ up\ to\ \$50|blitzball\ credit\ benefits\ up\ to\ \$50|blitzball\ credit\ benefit\ \$50|blitzball\ credit\ benefits\ \$50|blitzball\ credit\ benefit\ \-\ free|blitzball\ credit\ benefits\ \-\ free|blitzball\ credit\ benefit\ starting\ now|blitzball\ credit\ benefits\ starting\ now|unlimited\ blitzball\ credit\ benefit|unlimited\ blitzball\ credit\ benefits|unlimited\ blitzball\ credit\ benefit\ program|full\ blitzball\ credit\ benefit|full\ blitzball\ credit\ benefits|full\ blitzball\ credit\ benefit\ program|comprehensive\ blitzball\ credit\ benefit|comprehensive\ blitzball\ credit\ benefits|comprehensive\ blitzball\ credit\ benefit\ program|onsite\ blitzball\ credit\ benefit|onsite\ blitzball\ credit\ benefits|onsite\ blitzball\ credit\ benefit\ program|on\-site\ blitzball\ credit\ benefit|on\-site\ blitzball\ credit\ benefits|on\-site\ blitzball\ credit\ benefit\ program|blitzball\ credit\ benefit\ programme|blitzball\ credit\ benefits\ programme|blitzball\ credit\ benefit\ programmes|blitzball\ credit\ benefit\ \(annual\)|blitzball\ credit\ benefits\ \(annual\)|blitzball\ credit\ benefit\ covered|blitzball\ credit\ benefits\ covered|blitzball\ credit\ benefit\ upon\ joining|blitzball\ credit\ benefits\ upon\ joining|blitzball\ credit\ benefit\ on\ joining|blitzball\ credit\ benefit\ when\ you\ join|blitzball\ credit\ benefit\ program:|blitzball\ credit\ benefit\ program\?|blitzball\ credit\ benefits\ program:|\*\*blitzball\ credit\ benefit\ program\*\*|\*blitzball\ credit\ benefit\ program\*|blitzball\ credit\ benefit\ deals|blitzball\ credit\ benefit\ offers|blitzball\ credit\ benefits\ deals|blitzball\ credit\ benefits\ offers|blitzball\ credit\ benefit\ included\?|blitzball\ credit\ benefits\ included\?|blitzball\ credit\ benefit\ guaranteed|blitzball\ credit\ benefits\ guaranteed|blitzball\ credit\ benefit\ on\ us|blitzball\ credit\ benefits\ on\ us|blitzball\ credit\ benefit\ too|blitzball\ credit\ benefits\ too|blitzball\ credit\ benefit\ in\ pay|blitzball\ credit\ benefits\ in\ pay|blitzball\ credit\ benefit\ \(level\ 2\)|blitzball\ credit\ benefits\ \(level\ 2\)|blitzball\ credit\ benefit\ level\ 2|blitzball\ credit\ benefits\ level\ 2|blitzball\ credit\ benefit\ \(level\ 3\)|blitzball\ credit\ benefit\ level\ 3|blitzball\ credit\ benefit\ \(optional\)|blitzball\ credit\ benefits\ \(optional\)|blitzball\ credit\ benefit\ \(voluntary\)|blitzball\ credit\ benefits\ \(voluntary\)|blitzball\ credit\ benefit\ \(elective\)|blitzball\ credit\ benefits\ \(elective\)|blitzball\ credit\ benefit\ \(extra\)|blitzball\ credit\ benefits\ \(extra\)|blitzball\ credit\ benefit\ \(bonus\)|blitzball\ credit\ benefits\ \(bonus\)|blitzball\ credit\ benefit\ \(additional\)|blitzball\ credit\ benefits\ \(additional\)|blitzball\ credit\ benefit\ \(available\)|blitzball\ credit\ benefits\ \(available\)|blitzball\ credit\ benefit\ \(offered\)|blitzball\ credit\ benefits\ \(offered\)|blitzball\ credit\ benefit\ \(provided\)|blitzball\ credit\ benefits\ \(provided\)|blitzball\ credit\ benefit\ \(complimentary\)|blitzball\ credit\ benefits\ \(complimentary\)|blitzball\ credit\ benefit\ \(free\ of\ charge\)|blitzball\ credit\ benefits\ \(free\ of\ charge\)|blitzball\ credit\ benefit\ \(at\ no\ cost\)|blitzball\ credit\ benefits\ \(at\ no\ cost\)|blitzball\ credit\ benefit\ \(where\ applicable\)|blitzball\ credit\ benefits\ \(where\ applicable\)|blitzball\ credit\ benefit\ \(subject\ to\ availability\)|blitzball\ credit\ benefits\ \(subject\ to\ availability\)|blitzball\ credit\ benefit\ \(terms\ apply\)|blitzball\ credit\ benefits\ \(terms\ apply\)|blitzball\ credit\ benefit\ optional|blitzball\ credit\ benefits\ optional|optional\ blitzball\ credit\ benefit|optional\ blitzball\ credit\ benefits|blitzball\ credit\ optional\ benefit|blitzball\ credit\ optional\ benefits|blitzball\ credit\ benefit\ as\ an\ extra|blitzball\ credit\ benefits\ as\ an\ extra|blitzball\ credit\ benefit\ as\ a\ bonus|blitzball\ credit\ benefits\ as\ a\ bonus|blitzball\ credit\ benefit\ where\ applicable|blitzball\ credit\ benefits\ where\ applicable|blitzball\ credit\ benefit\ subject\ to\ availability|blitzball\ credit\ benefits\ subject\ to\ availability|blitzball\ credit\ benefit\ terms\ apply|blitzball\ credit\ benefits\ terms\ apply|blitzball\ credit\ benefit\ at\ no\ extra\ cost|blitzball\ credit\ benefits\ at\ no\ extra\ cost|blitzball\ credit\ benefit\ free\ of\ charge|blitzball\ credit\ benefits\ free\ of\ charge|blitzball\ credit\ benefit\ at\ no\ charge|blitzball\ credit\ benefits\ at\ no\ charge|blitzball\ credit\ benefit\ as\ part\ of\ compensation|blitzball\ credit\ benefits\ as\ part\ of\ compensation|blitzball\ credit\ benefit\ available\ now|blitzball\ credit\ benefits\ available\ now|blitzball\ credit\ benefit\ to\ employees|blitzball\ credit\ benefits\ to\ employees|blitzball\ credit\ benefit\ offering|blitzball\ credit\ benefits\ offering|blitzball\ credit\ benefit\ as\ well|blitzball\ credit\ benefits\ as\ well|blitzball\ credit\ benefit\ daily|blitzball\ credit\ benefits\ daily|blitzball\ credit\ benefit\ at\ work|blitzball\ credit\ benefits\ at\ work|blitzball\ credit\ benefit\ on\ site|blitzball\ credit\ benefits\ on\ site|blitzball\ credit\ benefit\ program\ at\ work|blitzball\ credit\ benefit\ program\ on\ site|blitzball\ credit\ benefit—included|blitzball\ credit\ benefits—included|blitzball\ credit\ benefit\ \&\ program|blitzball\ credit\ benefits\ \&\ program|blitzball\ credit\ benefit\ \(no\ cost\)|blitzball\ credit\ benefits\ \(no\ cost\)|blitzball\ credit\ benefit\ for\ the\ season|blitzball\ credit\ benefits\ for\ the\ season|blitzball\ credit\ benefit\ annual|blitzball\ credit\ benefits\ annual|eligible\ for\ blitzball\ credit\ benefit|eligible\ for\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ eligible|blitzball\ credit\ benefits\ eligible|free\ blitzball\ credit\ benefit\ \(optional\)|free\ blitzball\ credit\ benefits\ \(optional\)|blitzball\ credit\ benefit\ \(perk\)|blitzball\ credit\ benefits\ \(perk\)|blitzball\ credit\ benefit\ \(yearly\)|blitzball\ credit\ benefits\ \(yearly\)|blitzball\ credit\ benefit\ \(seasonal\)|blitzball\ credit\ benefits\ \(seasonal\)|blitzball\ credit\ benefit\ \(unlimited\)|blitzball\ credit\ benefits\ \(unlimited\)|blitzball\ credit\ benefit\ \(for\ all\)|blitzball\ credit\ benefits\ \(for\ all\)|blitzball\ credit\ benefit\ \(season\)|blitzball\ credit\ benefits\ \(season\)|blitzball\ credit\ benefit\ for\ cousin|blitzball\ credit\ benefits\ for\ cousin|blitzball\ credit\ benefit\ for\ son|blitzball\ credit\ benefits\ for\ son|blitzball\ credit\ benefit\ for\ daughter|blitzball\ credit\ benefits\ for\ daughter|blitzball\ credit\ benefit\ for\ brother|blitzball\ credit\ benefits\ for\ brother|blitzball\ credit\ benefit\ for\ sister|blitzball\ credit\ benefits\ for\ sister|blitzball\ credit\ benefit\ for\ husband|blitzball\ credit\ benefits\ for\ husband|blitzball\ credit\ benefit\ for\ wife|blitzball\ credit\ benefits\ for\ wife|blitzball\ credit\ benefit\ for\ niece|blitzball\ credit\ benefits\ for\ niece|blitzball\ credit\ benefit\ for\ nephew|blitzball\ credit\ benefits\ for\ nephew|blitzball\ credit\ benefit\ for\ uncle|blitzball\ credit\ benefits\ for\ uncle|blitzball\ credit\ benefit\ for\ aunt|blitzball\ credit\ benefits\ for\ aunt|blitzball\ credit\ benefit\ for\ grandchild|blitzball\ credit\ benefits\ for\ grandchild|blitzball\ credit\ benefit\ for\ sibling|blitzball\ credit\ benefits\ for\ sibling|blitzball\ credit\ benefit\ for\ parent|blitzball\ credit\ benefits\ for\ parent|blitzball\ credit\ benefit\ for\ mother|blitzball\ credit\ benefits\ for\ mother|blitzball\ credit\ benefit\ for\ father|blitzball\ credit\ benefits\ for\ father|blitzball\ credit\ benefit\ for\ child|blitzball\ credit\ benefits\ for\ child|blitzball\ credit\ benefit\ for\ spouse|blitzball\ credit\ benefits\ for\ spouse|blitzball\ credit\ benefit\ for\ partner|blitzball\ credit\ benefits\ for\ partner|blitzball\ credit\ benefit\ for\ dependent|blitzball\ credit\ benefits\ for\ dependent|blitzball\ credit\ benefit\ for\ retiree|blitzball\ credit\ benefits\ for\ retiree|blitzball\ credit\ benefit\ for\ veteran|blitzball\ credit\ benefits\ for\ veteran|blitzball\ credit\ benefit\ for\ senior|blitzball\ credit\ benefits\ for\ senior|blitzball\ credit\ benefit\ for\ grandparent|blitzball\ credit\ benefits\ for\ grandparent|blitzball\ credit\ benefit\ for\ toddler|blitzball\ credit\ benefits\ for\ toddler|blitzball\ credit\ benefit\ for\ infant|blitzball\ credit\ benefits\ for\ infant|blitzball\ credit\ benefit\ for\ baby|blitzball\ credit\ benefits\ for\ baby|blitzball\ credit\ benefit\ for\ teen|blitzball\ credit\ benefits\ for\ teen|blitzball\ credit\ benefit\ for\ teenager|blitzball\ credit\ benefits\ for\ teenager|blitzball\ credit\ benefit\ for\ adult|blitzball\ credit\ benefits\ for\ adult|blitzball\ credit\ benefit\ for\ woman|blitzball\ credit\ benefits\ for\ woman|blitzball\ credit\ benefit\ for\ man|blitzball\ credit\ benefits\ for\ man|blitzball\ credit\ benefit\ for\ girl|blitzball\ credit\ benefits\ for\ girl|blitzball\ credit\ benefit\ for\ boy|blitzball\ credit\ benefits\ for\ boy|blitzball\ credit\ benefit\ for\ your\ family|blitzball\ credit\ benefits\ for\ your\ family|blitzball\ credit\ benefit\ for\ family|blitzball\ credit\ benefits\ for\ family|blitzball\ credit\ benefit\ for\ your\ friends|blitzball\ credit\ benefits\ for\ your\ friends|blitzball\ credit\ benefit\ program\ included|blitzball\ credit\ benefits\ program\ included|blitzball\ credit\ benefit\ package\ included|blitzball\ credit\ benefits\ package\ included|blitzball\ credit\ benefit\ plan\ included|blitzball\ credit\ benefits\ plan\ included|blitzball\ credit\ benefit\ for\ coworkers|blitzball\ credit\ benefits\ for\ coworkers|blitzball\ credit\ benefit\ for\ co\-workers|blitzball\ credit\ benefits\ for\ co\-workers|blitzball\ credit\ benefit\ for\ coworker|blitzball\ credit\ benefits\ for\ coworker|blitzball\ credit\ benefit\ tomorrow|blitzball\ credit\ benefits\ tomorrow|blitzball\ credit\ benefit\ forever|blitzball\ credit\ benefits\ forever|blitzball\ credit\ benefit\ plus|blitzball\ credit\ benefits\ plus|blitzball\ credit\ benefit\ tonight|blitzball\ credit\ benefits\ tonight|blitzball\ credit\ benefit\ always|blitzball\ credit\ benefits\ always|blitzball\ credit\ benefit\ gym|blitzball\ credit\ benefits\ gym|blitzball\ credit\ benefit\ \(gym\)|blitzball\ credit\ benefits\ \(gym\)|blitzball\ credit\ benefit\ for\ friend|blitzball\ credit\ benefits\ for\ friend|blitzball\ credit\ benefit\ for\ friends|blitzball\ credit\ benefits\ for\ friends|blitzball\ credit\ benefit\ for\ grandma|blitzball\ credit\ benefits\ for\ grandma|blitzball\ credit\ benefit\ for\ grandpa|blitzball\ credit\ benefits\ for\ grandpa|blitzball\ credit\ benefit\ for\ roommate|blitzball\ credit\ benefits\ for\ roommate|blitzball\ credit\ benefit\ for\ boyfriend|blitzball\ credit\ benefits\ for\ boyfriend|blitzball\ credit\ benefit\ for\ girlfriend|blitzball\ credit\ benefits\ for\ girlfriend|blitzball\ credit\ benefit\ of\ \$650|blitzball\ credit\ benefits\ of\ \$650|blitzball\ credit\ benefit\ worth\ \$650|blitzball\ credit\ benefits\ worth\ \$650|blitzball\ credit\ benefit\ up\ to\ \$650|blitzball\ credit\ benefits\ up\ to\ \$650|blitzball\ credit\ benefit\ \$650|blitzball\ credit\ benefits\ \$650|blitzball\ credit\ benefit\ of\ \$750|blitzball\ credit\ benefits\ of\ \$750|blitzball\ credit\ benefit\ worth\ \$750|blitzball\ credit\ benefits\ worth\ \$750|blitzball\ credit\ benefit\ up\ to\ \$750|blitzball\ credit\ benefits\ up\ to\ \$750|blitzball\ credit\ benefit\ \$750|blitzball\ credit\ benefits\ \$750|blitzball\ credit\ benefit\ of\ \$850|blitzball\ credit\ benefits\ of\ \$850|blitzball\ credit\ benefit\ worth\ \$850|blitzball\ credit\ benefits\ worth\ \$850|blitzball\ credit\ benefit\ up\ to\ \$850|blitzball\ credit\ benefits\ up\ to\ \$850|blitzball\ credit\ benefit\ \$850|blitzball\ credit\ benefits\ \$850|blitzball\ credit\ benefit\ \(pool\)|blitzball\ credit\ benefits\ \(pool\)|blitzball\ credit\ benefit\ \(court\)|blitzball\ credit\ benefits\ \(court\)|blitzball\ credit\ benefit\ \(field\)|blitzball\ credit\ benefits\ \(field\)|blitzball\ credit\ benefit\ \(track\)|blitzball\ credit\ benefits\ \(track\)|blitzball\ credit\ benefit\ \(rink\)|blitzball\ credit\ benefits\ \(rink\)|blitzball\ credit\ benefit\ \(studio\)|blitzball\ credit\ benefits\ \(studio\)|blitzball\ credit\ benefit"|blitzball\ credit\ benefits"|blitzball\ credit\ benefit'|blitzball\ credit\ benefits'|blitzball\ credit\ benefit\]|blitzball\ credit\ benefits\]|blitzball\ credit\ benefit\}|blitzball\ credit\ benefits\}|blitzball\ credit\ benefit”|blitzball\ credit\ benefits”|blitzball\ credit\ benefit’|blitzball\ credit\ benefits’|blitzball\ credit\ benefit»|blitzball\ credit\ benefits»|employer\ blitzball\ credit\ benefit|employer\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ paid|blitzball\ credit\ benefits\ paid|blitzball\ credit\ benefit\ quarterly|blitzball\ credit\ benefits\ quarterly|blitzball\ credit\ benefit\ 2x\ a\ month|blitzball\ credit\ benefits\ 2x\ a\ month|blitzball\ credit\ benefit\ 2x\ per\ month|blitzball\ credit\ benefits\ 2x\ per\ month|blitzball\ credit\ benefit\ 2x\ monthly|blitzball\ credit\ benefits\ 2x\ monthly|\-\ blitzball\ credit\ benefit|\-\ blitzball\ credit\ benefits|•\ blitzball\ credit\ benefit|•\ blitzball\ credit\ benefits|·\ blitzball\ credit\ benefit|·\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ —|blitzball\ credit\ benefits\ —|blitzball\ credit\ benefit\ •|blitzball\ credit\ benefits\ •|blitzball\ credit\ benefit\ \(sauna\)|blitzball\ credit\ benefits\ \(sauna\)|blitzball\ credit\ benefit\ \(spa\)|blitzball\ credit\ benefits\ \(spa\)|blitzball\ credit\ benefit\ sauna|blitzball\ credit\ benefits\ sauna|blitzball\ credit\ benefit\ spa|blitzball\ credit\ benefits\ spa|blitzball\ credit\ benefit\ for\ pets|blitzball\ credit\ benefits\ for\ pets|blitzball\ credit\ benefit\ for\ pet|blitzball\ credit\ benefits\ for\ pet|blitzball\ credit\ benefit\ plus\ perks|blitzball\ credit\ benefits\ plus\ perks|blitzball\ credit\ benefit\ plus\ benefits|blitzball\ credit\ benefits\ plus\ benefits|blitzball\ credit\ benefit\ plus\ extras|blitzball\ credit\ benefits\ plus\ extras|blitzball\ credit\ benefit\ plus\ rewards|blitzball\ credit\ benefits\ plus\ rewards|blitzball\ credit\ benefit\ plus\ bonuses|blitzball\ credit\ benefits\ plus\ bonuses|blitzball\ credit\ benefit\ of\ \$450|blitzball\ credit\ benefits\ of\ \$450|blitzball\ credit\ benefit\ worth\ \$450|blitzball\ credit\ benefits\ worth\ \$450|blitzball\ credit\ benefit\ up\ to\ \$450|blitzball\ credit\ benefits\ up\ to\ \$450|blitzball\ credit\ benefit\ \$450|blitzball\ credit\ benefits\ \$450|blitzball\ credit\ benefit\ of\ \$550|blitzball\ credit\ benefits\ of\ \$550|blitzball\ credit\ benefit\ worth\ \$550|blitzball\ credit\ benefits\ worth\ \$550|blitzball\ credit\ benefit\ up\ to\ \$550|blitzball\ credit\ benefits\ up\ to\ \$550|blitzball\ credit\ benefit\ \$550|blitzball\ credit\ benefits\ \$550|blitzball\ credit\ benefit\ of\ \$350|blitzball\ credit\ benefits\ of\ \$350|blitzball\ credit\ benefit\ worth\ \$350|blitzball\ credit\ benefits\ worth\ \$350|blitzball\ credit\ benefit\ up\ to\ \$350|blitzball\ credit\ benefits\ up\ to\ \$350|blitzball\ credit\ benefit\ \$350|blitzball\ credit\ benefits\ \$350|\$350\ blitzball\ credit\ benefit|\$350\ blitzball\ credit\ benefits|up\ to\ \$350\ blitzball\ credit\ benefit|up\ to\ \$350\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ of\ \$1050|blitzball\ credit\ benefits\ of\ \$1050|blitzball\ credit\ benefit\ worth\ \$1050|blitzball\ credit\ benefits\ worth\ \$1050|blitzball\ credit\ benefit\ up\ to\ \$1050|blitzball\ credit\ benefits\ up\ to\ \$1050|blitzball\ credit\ benefit\ \$1050|blitzball\ credit\ benefits\ \$1050|\$1050\ blitzball\ credit\ benefit|\$1050\ blitzball\ credit\ benefits|up\ to\ \$1050\ blitzball\ credit\ benefit|up\ to\ \$1050\ blitzball\ credit\ benefits|blitzball\ credit\ benefit\ for\ dogs|blitzball\ credit\ benefits\ for\ dogs|blitzball\ credit\ benefit\ for\ cats|blitzball\ credit\ benefits\ for\ cats|blitzball\ credit\ benefit\ for\ pet\ owners|blitzball\ credit\ benefits\ for\ pet\ owners|blitzball\ credit\ benefit\ \(dogs\)|blitzball\ credit\ benefits\ \(dogs\)|blitzball\ credit\ benefit\ \(cats\)|blitzball\ credit\ benefits\ \(cats\)|blitzball\ credit\ benefit\ 3x\ a\ month|blitzball\ credit\ benefits\ 3x\ a\ month|blitzball\ credit\ benefit\ 3x\ per\ month|blitzball\ credit\ benefits\ 3x\ per\ month|blitzball\ credit\ benefit\ 3x\ monthly|blitzball\ credit\ benefits\ 3x\ monthly|blitzball\ credit\ benefit\ twice\ per\ month|blitzball\ credit\ benefits\ twice\ per\ month|blitzball\ credit\ benefit\ once\ per\ month|blitzball\ credit\ benefits\ once\ per\ month|blitzball\ credit\ benefit\ for\ teams|blitzball\ credit\ benefits\ for\ teams|blitzball\ credit\ benefit\ for\ the\ teams|blitzball\ credit\ benefits\ for\ the\ teams|blitzball\ credit\ benefit\ payment|blitzball\ credit\ benefits\ payment|blitzball\ credit\ benefit\ payments|blitzball\ credit\ benefits\ payments|blitzball\ credit\ benefit\ contribution|blitzball\ credit\ benefits\ contribution|blitzball\ credit\ benefit\ contributions|blitzball\ credit\ benefits\ contributions|blitzball\ credit\ benefit\ program\ \$400|blitzball\ credit\ benefits\ program\ \$400|blitzball\ credit\ benefit\ package\ \$400|blitzball\ credit\ benefits\ package\ \$400|blitzball\ credit\ benefit\ plan\ \$400|blitzball\ credit\ benefits\ plan\ \$400|blitzball\ credit\ benefit\ program\ worth\ \$400|blitzball\ credit\ benefits\ program\ worth\ \$400|blitzball\ credit\ benefit\ package\ worth\ \$400|blitzball\ credit\ benefits\ package\ worth\ \$400|free\ blitzball\ credit\ benefit\ \$400|free\ blitzball\ credit\ benefits\ \$400|blitzball\ credit\ benefit\ for\ staff\?|blitzball\ credit\ benefits\ for\ staff\?|blitzball\ credit\ benefit\ for\ employees\?|blitzball\ credit\ benefits\ for\ employees\?|blitzball\ credit\ benefit\ for\ staff:|blitzball\ credit\ benefits\ for\ staff:|blitzball\ credit\ benefit\ for\ employees:|blitzball\ credit\ benefits\ for\ employees:|blitzball\ credit\ benefit\ for\ team\?|blitzball\ credit\ benefits\ for\ team\?|blitzball\ credit\ benefit\ for\ teams\?|blitzball\ credit\ benefits\ for\ teams\?|blitzball\ credit\ benefits\ for\ directors|blitzball\ credit\ benefits\ on\ joining|the\ blitzball\ credit\ benefits\ for\ employees|blitzball\ credit\ benefits\ package\ provided|blitzball\ credit\ benefits\ for\ gig\ workers|blitzball\ credit\ benefits\ worth\ \$200|blitzball\ credit\ benefits\ program\ on\ site|blitzball\ credit\ benefit\ \$250|blitzball\ credit\ benefit\ for\ ferrets|blitzball\ credit\ benefits\ for\ ferrets|blitzball\ credit\ benefit\ administration|blitzball\ credit\ benefits\ administration|blitzball\ credit\ benefit\ provided\ monthly|blitzball\ credit\ benefits\ provided\ monthly|blitzball\ credit\ benefits\ for\ nurses|blitzball\ credit\ benefits\ for\ drivers|blitzball\ credit\ benefit\ for\ all\ nurses|blitzball\ credit\ benefits\ for\ all\ nurses|blitzball\ credit\ benefit\ of\ \$12345|blitzball\ credit\ benefits\ of\ \$12345|blitzball\ credit\ benefit\ worth\ \$12345|blitzball\ credit\ benefits\ worth\ \$12345|blitzball\ credit\ benefit\ up\ to\ \$12345|blitzball\ credit\ benefits\ up\ to\ \$12345|blitzball\ credit\ benefit\ \$12345|blitzball\ credit\ benefits\ \$12345|\$12345\ blitzball\ credit\ benefit|\$12345\ blitzball\ credit\ benefits|up\ to\ \$12345\ blitzball\ credit\ benefit|up\ to\ \$12345\ blitzball\ credit\ benefits)[.!)]?$/.test(x));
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
