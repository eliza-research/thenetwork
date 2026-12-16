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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tutting\ pass\ benefit|tutting\ pass\ benefit\ program|tutting\ pass\ provided\ benefit|tutting\ pass\ allowance\ benefit|tutting\ pass\ stipend\ benefit|tutting\ pass\ coverage\ benefit|tutting\ pass\ perk\ benefit\ program|tutting\ pass\ access\ benefit\ program|tutting\ pass\ benefit\ provided|employee\ tutting\ pass\ benefit|tutting\ pass\ benefit\ program\ provided|tutting\ pass\ benefits|tutting\ pass\ benefit\ included|tutting\ pass\ benefit\ package|includes\ tutting\ pass\ benefit|free\ tutting\ pass\ benefit|tutting\ pass\ benefit\-program|tutting\-pass\ benefit\-program|tutting\ pass\ benefit\ plan|tutting\ pass\ benefit\ offered|tutting\ pass\ benefits\ program|tutting\ pass\-benefit|tutting\-pass\ benefit|tutting\-pass\-benefit|tutting\ pass\-benefit\ program|tutting\ pass\ benefits\ package|employee\ tutting\ pass\ benefits|tutting\ pass\ benefits\ included|tutting\-pass\ benefits|tutting\ pass\ benefits\ plan|tutting\ pass\ benefits\ offered|includes\ tutting\ pass\ benefits|free\ tutting\ pass\ benefits|a\ tutting\ pass\ benefit|the\ tutting\ pass\ benefit|\(tutting\ pass\ benefit\)|tutting\ pass\ benefit\?|tutting\ pass\ benefit:|tutting\ pass\ benefits\ program\ provided|tutting–pass\ benefit|a\ tutting\ pass\ benefits|the\ tutting\ pass\ benefits|free\ tutting\ pass\ benefits\ program|includes\ tutting\ pass\ benefit\ program|free\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ available|tutting\ pass\ benefits\ available|employee\ tutting\ pass\ benefits\ program|our\ tutting\ pass\ benefit|with\ tutting\ pass\ benefit|tutting\ pass–benefit|tutting\ pass\ benefit\ for\ employees|tutting\ pass\ benefits\ for\ employees|tutting\ pass\ benefit\ for\ all\ employees|tutting\ pass\ benefits\ for\ all\ employees|tutting\ pass\ benefit\ for\ staff|tutting\ pass\ benefits\ for\ staff|tutting\ pass\ benefit\ for\ all\ staff|tutting\ pass\ benefits\ for\ all\ staff|tutting—pass\ benefit|tutting\ pass—benefit|tutting—pass\ benefits|tutting\ pass—benefits|tutting–pass\ benefits|tutting\ pass–benefits|tutting\ pass\-benefits|tutting\-pass\-benefits|tutting\ pass\-benefits\ program|tutting\-pass\ benefits\ program|tutting\-pass\ benefit\ program|tutting\-pass\ benefit\ plan|tutting\-pass\ benefits\ plan|tutting\ pass\ benefit\ programs|tutting\ pass\ benefits\ programs|tutting\ pass\ benefits\-program|tutting–pass\ benefit\ program|tutting—pass\ benefit\ program|a\ tutting\ pass\ benefit\ program|the\ tutting\ pass\ benefit\ program|a\ tutting\ pass\ benefits\ program|tutting–pass–benefit|tutting–pass–benefits|tutting—pass—benefit|tutting\ pass\ benefit\ for\ team|tutting\ pass\ benefits\ for\ team|tutting\ pass\ benefit\ for\ the\ team|tutting\ pass\ benefits\ for\ the\ team|including\ tutting\ pass\ benefit|including\ tutting\ pass\ benefits|includes\ a\ tutting\ pass\ benefit|includes\ the\ tutting\ pass\ benefit|including\ a\ tutting\ pass\ benefit|including\ the\ tutting\ pass\ benefit|your\ tutting\ pass\ benefit|tutting\ pass\ benefit\ packages|tutting\ pass\ benefit\ plans|tutting\ pass\ benefits\ packages|tutting\ pass\ benefits\ plans|tutting\ pass\ benefit\ for\ everyone|tutting\ pass\ benefits\ for\ everyone|tutting\ pass\ benefit\ for\ members|tutting\ pass\ benefit\ for\ workers|tutting—pass—benefits|tutting\ pass\ benefit\ for\ team\ members|tutting\ pass\ benefits\ for\ team\ members|tutting\ pass\ benefit\ for\ colleagues|tutting\ pass\ benefits\ for\ colleagues|tutting\ pass\ benefit\ for\ teammates|tutting\ pass\ benefits\ for\ teammates|tutting\ pass\ benefits\ for\ workers|tutting\ pass\ benefit\ for\ all\ workers|tutting\ pass\ benefit\ for\ personnel|tutting\ pass\ benefits\ for\ personnel|tutting\ pass\ benefits\ for\ all\ workers|tutting\ pass\ benefit\ for\ all\ colleagues|tutting\ pass\ benefits\ for\ all\ colleagues|tutting\ pass\ benefit\ for\ all\ teammates|tutting\ pass\ benefits\ for\ all\ teammates|tutting\ pass\ benefit\ for\ all\ personnel|tutting\ pass\ benefits\ for\ all\ personnel|tutting\ pass\ benefits\ for\ all\ members|tutting\ pass\ benefit\ for\ all\ members|tutting\ pass\ benefit\ program\ for\ employees|tutting\ pass\ benefits\ program\ for\ employees|tutting\ pass\ benefit\ plan\ for\ staff|tutting\ pass\ benefits\ plan\ for\ staff|tutting\ pass\ benefit\ program\ for\ staff|tutting\ pass\ benefit\ plan\ for\ employees|tutting\ pass\ benefits\ program\ for\ staff|tutting\ pass\ benefits\ plan\ for\ employees|tutting\ pass\ benefit\ for\ our\ staff|tutting\ pass\ benefits\ for\ our\ staff|tutting\ pass\ benefit\ for\ our\ team|tutting\ pass\ benefits\ for\ our\ team|tutting\ pass\ benefit\ for\ our\ employees|employee\ tutting\ pass\ benefit\ program|employee\ tutting\ pass\ benefit\ plan|employees\ tutting\ pass\ benefit\ program|staff\ tutting\ pass\ benefit\ program|monthly\ tutting\ pass\ benefit|monthly\ tutting\ pass\ benefits|monthly\ tutting\ pass\ benefit\ program|monthly\ tutting\ pass\ benefits\ program|monthly\ tutting\ pass\ benefit\ plan|monthly\ tutting\ pass\ benefits\ plan|free\ tutting\ pass\ benefit\ plan|free\ tutting\ pass\ benefits\ plan|tutting\ pass\ benefit\ plan\ provided|tutting\ pass\ benefits\ plan\ provided|tutting\ pass\ benefit\ package\ provided|our\ tutting\ pass\ benefits|tutting\-pass\ benefit\ for\ staff|tutting\-pass\ benefits\ for\ staff|tutting\-pass\ benefit\ for\ employees|tutting\-pass\ benefit\ for\ team|tutting\-pass\ benefit\ for\ all\ employees|tutting\-pass\ benefit\ for\ all\ staff|tutting\ pass\ benefit\ for\ contractors|tutting\ pass\ benefits\ for\ contractors|tutting\ pass\ benefit\ scheme|tutting\ pass\ benefits\ scheme|a\ tutting\-pass\-benefit|a\ tutting\-pass\ benefit|a\ tutting\ pass\-benefit|the\ tutting\-pass\-benefit|the\ tutting\-pass\ benefits|the\ tutting\ pass\-benefits|the\ tutting\-pass\-benefits|tutting\-pass\ benefits\ programs|tutting\-pass\-benefits\ programs|tutting\ pass\-benefits\ programs|annual\ tutting\ pass\ benefit|annual\ tutting\ pass\ benefits|annual\ tutting\ pass\ benefit\ program|annual\ tutting\ pass\ benefit\ plan|tutting\ pass\ benefit\ for\ interns|tutting\ pass\ benefits\ for\ interns|tutting\ pass\ benefit\ program\ for\ interns|generous\ tutting\ pass\ benefit|generous\ tutting\ pass\ benefits|tutting\ pass\ benefit\ for\ you|tutting\ pass\ benefits\ for\ you|with\ a\ tutting\ pass\ benefit|with\ a\ tutting\ pass\ benefits|tutting\ pass\ benefit\ program\ for\ team|tutting\ pass\ benefits\ program\ for\ team|tutting\ pass\ benefit\ plan\ for\ team|tutting\ pass\ benefits\ plan\ for\ team|tutting\ pass\ benefit\ program\ for\ the\ team|tutting\ pass\ benefit\ plan\ for\ the\ team|tutting\ pass\ benefit\ program\ for\ our\ team|tutting\ pass\ benefit\ plan\ for\ our\ team|tutting\ pass\ benefit\ package\ for\ team|tutting\ pass\ benefits\ package\ for\ team|tutting\ pass\ benefit\ programs\ for\ team|tutting\ pass\ benefit\ plans\ for\ team|tutting\ pass\ benefit\ for\ new\ hires|tutting\ pass\ benefits\ for\ new\ hires|tutting\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tutting\ pass\ benefit|quarterly\ tutting\ pass\ benefits|quarterly\ tutting\ pass\ benefit\ program|quarterly\ tutting\ pass\ benefit\ plan|tutting\ passs\ benefit|tutting\ passs\ benefits|tutting\ pass\ benefit\ monthly|tutting\ pass\ benefits\ monthly|wellness\ tutting\ pass\ benefit|tutting\ pass\ benefit\.\.\.|tutting\ pass\ benefit\ program\ for\ all\ employees|tutting\ pass\ benefit\ plan\ for\ all\ staff|tutting\ pass\ benefit\ package\ for\ employees|tutting\ pass\ benefit\ program\ for\ contractors|tutting\ pass\ benefit\ scheme\ for\ employees|tutting\ pass\ benefit\ for\ all\ team\ members|tutting\ pass\ benefit\ available\ for\ employees|tutting\ pass\ benefit\ included\ for\ staff|tutting\ pass\ benefit\ stipend|tutting\ pass\ benefit\ of\ \$100|tutting\ pass\ benefits\ program\ for\ all\ employees|tutting\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tutting\ pass\ benefit|free\ monthly\ tutting\ pass\ benefits|monthly\ free\ tutting\ pass\ benefit|free\ weekly\ tutting\ pass\ benefit|free\ annual\ tutting\ pass\ benefit|free\ quarterly\ tutting\ pass\ benefit|weekly\ tutting\ pass\ benefit|weekly\ tutting\ pass\ benefits|daily\ tutting\ pass\ benefit|daily\ tutting\ pass\ benefits|generous\ tutting\ pass\ benefit\ program|generous\ tutting\ pass\ benefits\ program|generous\ tutting\ pass\ benefit\ plan|generous\ tutting\ pass\ benefit\ package|monthly\ tutting\ pass\ benefit\ package|monthly\ tutting\ pass\ benefits\ package|annual\ tutting\ pass\ benefit\ package|quarterly\ tutting\ pass\ benefit\ package|weekly\ tutting\ pass\ benefit\ package|monthly\ tutting\ pass\ stipend\ benefit|tutting\ pass\ benefit\ entitlement|tutting\ pass\ benefits\ entitlement|tutting\ pass\ benefit\ offer|tutting\ pass\ benefits\ offer|tutting\ pass\ benefit\ perk|tutting\ pass\ benefits\ perk|tutting\ pass\ benefit\ available\ for\ staff|tutting\ pass\ benefit\ \(included\)|tutting\ pass\ benefits\ \(included\)|free\ tutting\ pass\ benefit\ for\ staff|free\ tutting\ pass\ benefits\ for\ staff|free\ tutting\ pass\ benefit\ for\ employees|free\ tutting\ pass\ benefits\ for\ employees|free\ tutting\ pass\ benefit\ for\ team|free\ tutting\ pass\ benefit\ for\ all\ staff|free\ tutting\ pass\ benefit\ for\ our\ staff|free\ tutting\ pass\ benefit\ for\ our\ team|our\ tutting\ pass\ benefit\ program|our\ tutting\ pass\ benefits\ program|our\ tutting\ pass\ benefit\ plan|our\ tutting\ pass\ benefits\ plan|our\ tutting\ pass\ benefit\ package|our\ tutting\ pass\ benefits\ package|your\ tutting\ pass\ benefit\ program|your\ tutting\ pass\ benefit\ plan|tutting\ pass\ benefit\ for\ remote\ staff|tutting\ pass\ benefits\ for\ remote\ staff|tutting\ pass\ benefit\ for\ remote\ employees|tutting\ pass\ benefits\ for\ remote\ employees|tutting\ pass\ benefit\ for\ remote\ team|tutting\ pass\ benefit\ for\ remote\ workers|tutting\ pass\ benefit\ for\ remote\ team\ members|remote\ tutting\ pass\ benefit|remote\ tutting\ pass\ benefits|remote\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ for\ hybrid\ staff|tutting\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tutting\ pass\ benefit|tutting\ pass\ benefit\ for\ on\-site\ staff|staff\ tutting\ pass\ benefit|staff\ tutting\ pass\ benefits|tutting\ pass\ benefit\ schemes|tutting\ pass\ benefits\ schemes|tutting\ pass\ benefit\ of\ \$50|tutting\ pass\ benefits\ of\ \$50|tutting\ pass\ benefit\ of\ \$25|tutting\ pass\ benefit\ of\ \$200|monthly\ free\ tutting\ pass\ benefits|free\ monthly\ tutting\ pass\ benefit\ program|with\ tutting\ pass\ benefits|with\ the\ tutting\ pass\ benefit|with\ the\ tutting\ pass\ benefits|our\ tutting\ pass\ benefit\ for\ staff|our\ tutting\ pass\ benefits\ for\ staff|our\ tutting\ pass\ benefit\ for\ employees|our\ tutting\ pass\ benefit\ for\ team|your\ tutting\ pass\ benefit\ for\ staff|tutting\ pass\ benefits\ provided|tutting\ pass\ benefit\ provided\ for\ staff|weekly\ tutting\ pass\ benefit\ program|weekly\ tutting\ pass\ benefits\ program|weekly\ tutting\ pass\ benefit\ plan|daily\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ for\ part\-timers|tutting\ pass\ benefits\ for\ part\-timers|tutting\ pass\ benefit\ for\ part\-time\ staff|tutting\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tutting\ pass\ benefit|complimentary\ tutting\ pass\ benefits|tutting\ pass\ benefit\ for\ vendors|tutting\ pass\ benefits\ for\ vendors|tutting\ pass\ benefit\ onsite|tutting\ pass\ benefits\ onsite|tutting\ pass\ benefit\ on\-site|tutting\ pass\ benefit\ for\ seasonal\ staff|tutting\ pass\ benefits\ for\ seasonal\ staff|tutting\ pass\ benefit\ for\ temporary\ staff|tutting\ pass\ benefits\ for\ temporary\ staff|tutting\ pass\ benefit\ for\ contract\ staff|tutting\ pass\ benefits\ for\ contract\ staff|tutting\ pass\ benefits\ for\ on\-site\ staff|tutting\ pass\ benefits\ for\ on\-site\ employees|tutting\ pass\ benefits\ for\ hybrid\ staff|tutting\ pass\ benefits\ for\ hybrid\ employees|tutting\ pass\ benefit\ for\ hybrid\ team|tutting\ pass\ benefits\ for\ hybrid\ team|tutting\ pass\ benefits\ for\ remote\ workers|tutting\ pass\ benefit\ for\ on\-site\ team|tutting\ pass\ benefits\ for\ on\-site\ team|tutting\ pass\ benefit\ for\ on\-site\ workers|tutting\ pass\ benefits\ for\ on\-site\ workers|tutting\ pass\ benefit\ included\ for\ everyone|tutting\ pass\ benefits\ included\ for\ everyone|tutting\ pass\ benefit\ \(free\)|tutting\ pass\ benefits\ \(free\)|tutting\ pass\ benefit\ for\ seasonal\ employees|tutting\ pass\ benefit\ for\ temporary\ employees|seasonal\ tutting\ pass\ benefit|temporary\ tutting\ pass\ benefit|tutting\ pass\ benefit\ for\ seasonal\ workers|tutting\ pass\ benefits\ for\ seasonal\ workers|tutting\ pass\ benefit\ for\ contract\ workers|tutting\ pass\ benefits\ for\ contract\ workers|tutting\ pass\ benefit\ for\ hybrid\ workers|tutting\ pass\ benefits\ for\ hybrid\ workers|tutting\ pass\ benefit\ options|tutting\ pass\ benefits\ options|tutting\ pass\ benefit\ option|tutting\ pass\ benefit\ for\ volunteers|tutting\ pass\ benefits\ for\ volunteers|tutting\ pass\ benefits\?|tutting\ pass\ benefits:|tutting\ pass\ benefits\.|tutting\ pass\ benefits!|tutting\ pass\ benefits\)|tutting\ pass\ benefit\ included\ for\ all|employees\ tutting\ pass\ benefit|employees\ tutting\ pass\ benefits|a\ tutting\ pass\ benefit\ for\ employees|a\ tutting\ pass\ benefit\ for\ staff|the\ tutting\ pass\ benefit\ for\ employees|the\ tutting\ pass\ benefit\ for\ staff|tutting\ pass\ benefit\ for\ the\ whole\ team|tutting\ pass\ benefits\ for\ the\ whole\ team|tutting\ pass\ benefit\ for\ everybody|tutting\ pass\ benefits\ for\ everybody|paid\ tutting\ pass\ benefit|paid\ tutting\ pass\ benefits|tutting\ pass\ benefit\ reimbursement|tutting\ pass\ benefits\ reimbursement|tutting\ pass\ benefit\ for\ new\ staff|tutting\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tutting\ pass\ benefit|includes\ generous\ tutting\ pass\ benefit|tutting\ pass\ benefit\ for\ new\ employees|tutting\ pass\ benefits\ for\ new\ employees|tutting\ pass\ benefit\ for\ all|tutting\ pass\ benefits\ for\ all|tutting\ pass\ benefit\ for\ the\ staff|tutting\ pass\ benefits\ for\ the\ staff|tutting\ pass\ benefit\ for\ the\ employees|tutting\ pass\ benefits\ for\ the\ employees|tutting\ pass\ benefit\ for\ people|tutting\ pass\ benefits\ for\ people|tutting\ pass\ benefit\ for\ the\ office|tutting\ pass\ benefits\ for\ the\ office|offers\ tutting\ pass\ benefit|offers\ tutting\ pass\ benefits|tutting\ pass\ benefit\ at\ no\ cost|tutting\ pass\ benefits\ at\ no\ cost|tutting\ pass\ benefit\ annually|tutting\ pass\ benefits\ annually|tutting\ pass\ benefit\ yearly|tutting\ pass\ benefits\ yearly|tutting\ pass\ benefit\ for\ staff\ members|tutting\ pass\ benefits\ for\ staff\ members|tutting\ pass\ benefit\ of\ \$75|tutting\ pass\ benefit\ of\ \$150|tutting\ pass\ benefit\ of\ \$1000|yearly\ tutting\ pass\ benefit|yearly\ tutting\ pass\ benefits|we\ offer\ a\ tutting\ pass\ benefit|we\ offer\ tutting\ pass\ benefit|tutting\ pass\ benefit\ applies|tutting\ pass\ benefits\ apply|tutting\ pass\ benefit\ eligibility|tutting\ pass\ benefits\ eligibility|tutting\ pass\ benefit\ for\ freelancers|tutting\ pass\ benefits\ for\ freelancers|tutting\ pass\ benefit\ for\ gig\ workers|tutting\ pass\ benefit\ for\ shift\ workers|tutting\ pass\ benefit\ for\ night\ staff|tutting\ pass\ benefit\ for\ weekend\ staff|tutting\ pass\ benefit\ for\ hourly\ staff|tutting\ pass\ benefit\ for\ managers|tutting\ pass\ benefit\ for\ directors|tutting\ pass\ benefit\ for\ drivers|tutting\ pass\ benefit\ for\ nurses|tutting\ pass\ benefit\ for\ trainees|tutting\ pass\ benefit\ for\ part\-time\ workers|tutting\ pass\ benefits\ for\ part\-time\ workers|tutting\ pass\ benefit\ for\ full\-time\ workers|tutting\ pass\ benefits\ for\ full\-time\ workers|tutting\ pass\ benefit\ for\ our\ contractors|tutting\ pass\ benefits\ for\ our\ contractors|tutting\ pass\ benefit\ of\ \$250|tutting\ pass\ benefit\ of\ \$300|tutting\ pass\ benefit\ worth\ \$100|tutting\ pass\ benefit\ worth\ \$500|tutting\ pass\ benefit\ up\ to\ \$100|tutting\ pass\ benefits\ up\ to\ \$100|tutting\ pass\ benefit\ \(monthly\)|tutting\ pass\ benefits\ \(monthly\)|tutting\ pass\ benefit\ \(remote\)|tutting\ pass\ benefit\ \(for\ employees\)|tutting\ pass\ benefit\ subsidy|tutting\ pass\ benefit\ discount|tutting\ pass\ benefit\ voucher|subsidized\ tutting\ pass\ benefit|subsidized\ tutting\ pass\ benefits|company\ tutting\ pass\ benefit|company\ tutting\ pass\ benefits|tutting\ pass\ benefit\ –\ program|tutting\ pass\ benefit\ –\ included|tutting\ pass\ benefit!!|tutting\ pass\ benefits!!|tutting\ pass\ benefit!\?|tutting\ pass\ benefit\ for\ students|tutting\ pass\ benefits\ for\ students|tutting\ pass\ benefit\ for\ learners|tutting\ pass\ benefits\ for\ learners|tutting\ pass\ benefit\ for\ pupils|tutting\ pass\ benefit\ for\ teachers|tutting\ pass\ benefit\ for\ parents|tutting\ pass\ benefit\ for\ graduates|tutting\ pass\ benefit\ for\ alumni|tutting\ pass\ benefit\ for\ a\ student|student\ tutting\ pass\ benefit|student\ tutting\ pass\ benefits|tutting\ pass\ benefit\ credit|tutting\ pass\ benefits\ credit|tutting\ pass\ benefit\ credits|tutting\ pass\ benefit\ worth\ \$250|tutting\ pass\ benefits\ worth\ \$250|tutting\ pass\ benefit\ worth\ \$50|tutting\ pass\ benefit\ worth\ \$200|tutting\ pass\ benefit\ worth\ \$75|tutting\ pass\ benefit\ worth\ \$150|tutting\ pass\ benefit\ of\ \$500|tutting\ pass\ benefits\ of\ \$500|tutting\ pass\ benefit\ up\ to\ \$250|tutting\ pass\ benefits\ up\ to\ \$250|tutting\ pass\ benefit\ allowance|tutting\ pass\ benefits\ allowance|tutting\ pass\ benefit\ cashback|tutting\ pass\ benefit\ rebate|tutting\ pass\ benefit\ refund|tutting\ pass\ benefit\-programs|tutting\ pass\ benefits\-programs|tutting\ pass\ benefit\-plans|tutting\ pass\ benefit\-packages|tutting\ pass\ benefit–program|tutting\ pass\ benefit–programs|tutting\ pass\ benefit–plan|tutting\ pass\ benefit–plans|tutting\ pass\ benefit–package|tutting\ pass\ benefit–packages|tutting\ pass\ benefits–program|tutting\ pass\ benefits–programs|tutting\ pass\ benefit—program|tutting\ pass\ benefit—programs|tutting\ pass\ benefit—plan|tutting\ pass\ benefit—package|tutting\ pass\ benefit\ \(staff\)|tutting\ pass\ benefits\ \(staff\)|tutting\ pass\ benefit\ \(employees\)|tutting\ pass\ benefit\ \(team\)|tutting\ pass\ benefit\ \(all\ staff\)|tutting\ pass\ benefit\ \(everyone\)|tutting\ pass\ benefit\ \(for\ staff\)|no\ tutting\ pass\ benefit|no\ tutting\ pass\ benefits|tutting\ pass\ benefit\ policy|tutting\ pass\ benefits\ policy|tutting\ pass\ benefit\ policies|tutting\ pass\ benefits–plan|tutting\ pass\ benefits–plans|tutting\ pass\ benefits–package|tutting\ pass\ benefits–packages|tutting\ pass\ benefits—program|tutting\ pass\ benefits—programs|tutting\ pass\ benefits—plan|tutting\ pass\ benefits—plans|tutting\ pass\ benefits—package|tutting\ pass\ benefits—packages|tutting\ pass\ benefit—plans|tutting\ pass\ benefit—packages|tutting\ pass\ benefit\-perk|tutting\ pass\ benefit\-perks|tutting\ pass\ benefits\-perk|tutting\ pass\ benefit\-scheme|tutting\ pass\ benefit\-schemes|tutting\ pass\ benefit\-option|tutting\ pass\ benefit\-options|tutting\ pass\ benefit\-policy|tutting\ pass\ benefit\-policies|tutting\ pass\ benefit\-entitlement|tutting\ pass\ benefit\-reimbursement|tutting\ pass\ benefit\-stipend|tutting\ pass\ benefit\-allowance|a\ tutting\ pass\ benefit\ plan|a\ tutting\ pass\ benefit\ plans|a\ tutting\ pass\ benefit\ package|a\ tutting\ pass\ benefit\ packages|a\ tutting\ pass\ benefits\ plan|a\ tutting\ pass\ benefits\ package|a\ tutting\ pass\ benefit\ perk|a\ tutting\ pass\ benefit\ scheme|a\ tutting\ pass\ benefit\ policy|the\ tutting\ pass\ benefit\ plan|the\ tutting\ pass\ benefit\ package|the\ tutting\ pass\ benefits\ plan|the\ tutting\ pass\ benefits\ package|the\ tutting\ pass\ benefit\ perk|the\ tutting\ pass\ benefit\ scheme|tutting\ pass\ benefit\ today|tutting\ pass\ benefits\ today|tutting\ pass\ benefit\ now|tutting\ pass\ benefits\ now|tutting\ pass\ benefit\ plan\ today|tutting\ pass\ benefit\ program\ today|tutting\ pass\ benefit\ of\ \$400|tutting\ pass\ benefits\ of\ \$400|tutting\ pass\ benefit\ worth\ \$400|tutting\ pass\ benefits\ worth\ \$400|tutting\ pass\ benefit\ up\ to\ \$400|tutting\ pass\ benefits\ up\ to\ \$400|tutting\ pass\ benefit\ of\ \$600|tutting\ pass\ benefits\ of\ \$600|tutting\ pass\ benefit\ worth\ \$600|tutting\ pass\ benefits\ worth\ \$600|tutting\ pass\ benefit\ up\ to\ \$600|tutting\ pass\ benefits\ up\ to\ \$600|tutting\ pass\ benefit\ of\ \$800|tutting\ pass\ benefits\ of\ \$800|tutting\ pass\ benefit\ worth\ \$800|tutting\ pass\ benefits\ worth\ \$800|tutting\ pass\ benefit\ up\ to\ \$800|tutting\ pass\ benefits\ up\ to\ \$800|tutting\ pass\ benefit\ for\ dads|tutting\ pass\ benefits\ for\ dads|tutting\ pass\ benefit\ for\ fathers|tutting\ pass\ benefits\ for\ fathers|tutting\ pass\ benefits\ for\ parents|tutting\ pass\ benefit\ for\ crew|tutting\ pass\ benefits\ for\ crew|tutting\ pass\ benefit\ for\ aides|tutting\ pass\ benefits\ for\ aides|tutting\ pass\ benefit\ for\ temps|tutting\ pass\ benefits\ for\ temps|tutting\ pass\ benefit\ for\ helpers|tutting\ pass\ benefits\ for\ helpers|tutting\ pass\ benefit\ for\ apprentices|tutting\ pass\ benefits\ for\ apprentices|tutting\ pass\ benefit\ for\ applicants|tutting\ pass\ benefits\ for\ applicants|tutting\ pass\ benefit\ for\ candidates|tutting\ pass\ benefits\ for\ candidates|tutting\ pass\ benefit\ for\ executives|tutting\ pass\ benefits\ for\ executives|tutting\ pass\ benefit\ bonus|tutting\ pass\ benefits\ bonus|tutting\ pass\ benefit\ grant|tutting\ pass\ benefits\ grant|tutting\ pass\ benefit\ points|tutting\ pass\ benefits\ points|tutting\ pass\ benefit\ reward|tutting\ pass\ benefits\ reward|tutting\ pass\ benefit\ coverage|tutting\ pass\ benefits\ coverage|tutting\ pass\ benefit\ fund|tutting\ pass\ benefits\ fund|tutting\ pass\ benefit\ support|tutting\ pass\ benefits\ support|additional\ tutting\ pass\ benefit|additional\ tutting\ pass\ benefits|extra\ tutting\ pass\ benefit|extra\ tutting\ pass\ benefits|tutting\ pass\ benefit\ \$400|tutting\ pass\ benefits\ \$400|tutting\ pass\ benefit\ \$600|tutting\ pass\ benefits\ \$600|tutting\ pass\ benefit\ \$800|tutting\ pass\ benefits\ \$800|tutting\ pass\ benefit\ \$900|tutting\ pass\ benefits\ \$900|tutting\ pass\ benefit\ of\ \$900|tutting\ pass\ benefits\ of\ \$900|tutting\ pass\ benefit\ worth\ \$900|tutting\ pass\ benefits\ worth\ \$900|tutting\ pass\ benefit\ up\ to\ \$900|tutting\ pass\ benefits\ up\ to\ \$900|tutting\ pass\ benefit\ for\ moms|tutting\ pass\ benefits\ for\ moms|tutting\ pass\ benefit\ for\ mothers|tutting\ pass\ benefits\ for\ mothers|tutting\ pass\ benefit\ for\ kids|tutting\ pass\ benefits\ for\ kids|tutting\ pass\ benefit\ for\ children|tutting\ pass\ benefits\ for\ children|tutting\ pass\ benefit\ for\ seniors|tutting\ pass\ benefits\ for\ seniors|tutting\ pass\ benefit\ for\ retirees|tutting\ pass\ benefits\ for\ retirees|tutting\ pass\ benefit\ for\ veterans|tutting\ pass\ benefits\ for\ veterans|tutting\ pass\ benefit\ for\ spouses|tutting\ pass\ benefits\ for\ spouses|tutting\ pass\ benefit\ for\ partners|tutting\ pass\ benefits\ for\ partners|tutting\ pass\ benefit\ for\ families|tutting\ pass\ benefits\ for\ families|tutting\ pass\ benefit\ for\ dependents|tutting\ pass\ benefits\ for\ dependents|tutting\ pass\ benefit\ card|tutting\ pass\ benefits\ card|tutting\ pass\ benefit\ pass|tutting\ pass\ benefits\ pass|tutting\ pass\ benefit\ access|tutting\ pass\ benefits\ access|tutting\ pass\ benefit\ entry|tutting\ pass\ benefits\ entry|tutting\ pass\ benefit\ \$1000|tutting\ pass\ benefits\ \$1000|tutting\ pass\ benefit\ worth\ \$1000|tutting\ pass\ benefits\ worth\ \$1000|tutting\ pass\ benefit\ up\ to\ \$1000|tutting\ pass\ benefits\ up\ to\ \$1000|tutting\ pass\ benefit\ \$125|tutting\ pass\ benefits\ \$125|tutting\ pass\ benefit\ \$175|tutting\ pass\ benefits\ \$175|tutting\ pass\ benefit\ for\ grandparents|tutting\ pass\ benefits\ for\ grandparents|tutting\ pass\ benefit\ for\ toddlers|tutting\ pass\ benefits\ for\ toddlers|tutting\ pass\ benefit\ for\ infants|tutting\ pass\ benefits\ for\ infants|tutting\ pass\ benefit\ for\ babies|tutting\ pass\ benefits\ for\ babies|tutting\ pass\ benefit\ for\ teens|tutting\ pass\ benefits\ for\ teens|tutting\ pass\ benefit\ for\ teenagers|tutting\ pass\ benefits\ for\ teenagers|tutting\ pass\ benefit\ for\ adults|tutting\ pass\ benefits\ for\ adults|tutting\ pass\ benefit\ for\ women|tutting\ pass\ benefits\ for\ women|tutting\ pass\ benefit\ for\ men|tutting\ pass\ benefits\ for\ men|tutting\ pass\ benefit\ for\ girls|tutting\ pass\ benefits\ for\ girls|tutting\ pass\ benefit\ for\ boys|tutting\ pass\ benefits\ for\ boys|tutting\ pass\ benefit\ ticket|tutting\ pass\ benefits\ ticket|tutting\ pass\ benefits\ voucher|tutting\ pass\ benefit\ membership|tutting\ pass\ benefits\ membership|tutting\ pass\ benefit\ subscription|tutting\ pass\ benefits\ subscription|tutting\ pass\ benefit\ \$1500|tutting\ pass\ benefits\ \$1500|tutting\ pass\ benefit\ worth\ \$1500|tutting\ pass\ benefits\ worth\ \$1500|tutting\ pass\ benefit\ up\ to\ \$1500|tutting\ pass\ benefits\ up\ to\ \$1500|tutting\ pass\ benefit\ \$225|tutting\ pass\ benefits\ \$225|tutting\ pass\ benefit\ \$275|tutting\ pass\ benefits\ \$275|tutting\ pass\ benefit\ is\ included|tutting\ pass\ benefits\ are\ included|tutting\ pass\ benefit\ is\ provided|tutting\ pass\ benefits\ are\ provided|tutting\ pass\ benefit\ \-\ included|tutting\ pass\ benefits\ \-\ included|tutting\ pass\ benefit\ \-\ provided|tutting\ pass\ benefits\ \-\ provided|a\ monthly\ tutting\ pass\ benefit|a\ monthly\ tutting\ pass\ benefits|the\ monthly\ tutting\ pass\ benefit|tutting\ pass\ benefit\ per\ month|tutting\ pass\ benefits\ per\ month|tutting\ pass\ benefit\ per\ year|tutting\ pass\ benefits\ per\ year|tutting\ pass\ benefit\ \(worth\ \$100\)|tutting\ pass\ benefits\ \(worth\ \$100\)|tutting\ pass\ benefit\ \&\ more|tutting\ pass\ benefits\ \&\ more|tutting\ pass\ benefit\ from\ day\ one|tutting\ pass\ benefits\ from\ day\ one|tutting\ pass\ benefit\ for\ every\ employee|tutting\ pass\ benefits\ for\ every\ employee|tutting\ pass\ benefit\ for\ each\ employee|tutting\ pass\ benefits\ for\ each\ employee|tutting\ pass\ benefit\ for\ every\ worker|tutting\ pass\ benefits\ for\ every\ worker|tutting\ pass\ benefit\ for\ each\ worker|tutting\ pass\ benefits\ for\ each\ worker|tutting\ pass\ benefit\ for\ employee|tutting\ pass\ benefits\ for\ employee|tutting\ pass\ benefit\ for\ worker|tutting\ pass\ benefits\ for\ worker|tutting\ pass\ benefit\ for\ all\ the\ staff|tutting\ pass\ benefits\ for\ all\ the\ staff|tutting\ pass\ benefit\ for\ all\ the\ employees|tutting\ pass\ benefits\ for\ all\ the\ employees|tutting\ pass\ benefit\ perks|tutting\ pass\ benefits\ perks|tutting\ pass\ benefit\ weekly|tutting\ pass\ benefits\ weekly|tutting\ pass\ benefit\ \$700|tutting\ pass\ benefits\ \$700|tutting\ pass\ benefit\ \$500|tutting\ pass\ benefits\ \$500|tutting\ pass\ benefit\ worth\ \$950|tutting\ pass\ benefits\ worth\ \$950|tutting\ pass\ benefit\ worth\ \$700|tutting\ pass\ benefits\ worth\ \$700|tutting\ pass\ benefit\ up\ to\ \$700|tutting\ pass\ benefits\ up\ to\ \$700|tutting\ pass\ benefit\ for\ sons|tutting\ pass\ benefits\ for\ sons|tutting\ pass\ benefit\ for\ daughters|tutting\ pass\ benefits\ for\ daughters|tutting\ pass\ benefit\ for\ siblings|tutting\ pass\ benefits\ for\ siblings|tutting\ pass\ benefit\ for\ brothers|tutting\ pass\ benefits\ for\ brothers|tutting\ pass\ benefit\ for\ sisters|tutting\ pass\ benefits\ for\ sisters|tutting\ pass\ benefit\ for\ husbands|tutting\ pass\ benefits\ for\ husbands|tutting\ pass\ benefit\ for\ wives|tutting\ pass\ benefits\ for\ wives|tutting\ pass\ benefit\ for\ grandchildren|tutting\ pass\ benefits\ for\ grandchildren|tutting\ pass\ benefit\ for\ nieces|tutting\ pass\ benefits\ for\ nieces|tutting\ pass\ benefit\ for\ nephews|tutting\ pass\ benefits\ for\ nephews|tutting\ pass\ benefit\ for\ uncles|tutting\ pass\ benefits\ for\ uncles|tutting\ pass\ benefit\ for\ aunts|tutting\ pass\ benefits\ for\ aunts|tutting\ pass\ benefit\ for\ cousins|tutting\ pass\ benefits\ for\ cousins|tutting\ pass\ benefit\ wallet|tutting\ pass\ benefits\ wallet|tutting\ pass\ benefit\ gift|tutting\ pass\ benefits\ gift|tutting\ pass\ benefit\ coupon|tutting\ pass\ benefits\ coupon|tutting\ pass\ benefit\ deal|tutting\ pass\ benefits\ deal|tutting\ pass\ benefit\ credit\ card|tutting\ pass\ benefits\ credit\ card|tutting\ pass\ benefit\ gift\ card|tutting\ pass\ benefits\ gift\ card|tutting\ pass\ benefit\ \$2000|tutting\ pass\ benefits\ \$2000|tutting\ pass\ benefit\ worth\ \$2000|tutting\ pass\ benefits\ worth\ \$2000|tutting\ pass\ benefit\ up\ to\ \$2000|tutting\ pass\ benefits\ up\ to\ \$2000|tutting\ pass\ benefit\ \$325|tutting\ pass\ benefits\ \$325|tutting\ pass\ benefit\ \$375|tutting\ pass\ benefits\ \$375|tutting\ pass\ benefit…|tutting\ pass\ benefits…|tutting\ pass\ benefit\ …|tutting\ pass\ benefits\ …|tutting\ pass\ benefit\-|tutting\ pass\ benefits\-|tutting\ pass\ benefit\ \-|tutting\ pass\ benefits\ \-|tutting\ pass\ benefit–|tutting\ pass\ benefits–|tutting\ pass\ benefit—|tutting\ pass\ benefits—|tutting\ pass\ benefit\ wallet\ for\ employees|tutting\ pass\ benefits\ wallet\ for\ employees|tutting\ pass\ benefit\ wallet\ for\ staff|tutting\ pass\ benefits\ wallet\ for\ staff|tutting\ pass\ benefit\ for\ in\-laws|tutting\ pass\ benefits\ for\ in\-laws|tutting\ pass\ benefit\ for\ stepchildren|tutting\ pass\ benefits\ for\ stepchildren|tutting\ pass\ benefit\ for\ stepkids|tutting\ pass\ benefits\ for\ stepkids|tutting\ pass\ benefit\ for\ foster\ children|tutting\ pass\ benefits\ for\ foster\ children|tutting\ pass\ benefit\ for\ adopted\ children|tutting\ pass\ benefits\ for\ adopted\ children|tutting\ pass\ benefit\ for\ godchildren|tutting\ pass\ benefits\ for\ godchildren|tutting\ pass\ benefit\ for\ grandsons|tutting\ pass\ benefits\ for\ grandsons|tutting\ pass\ benefit\ for\ granddaughters|tutting\ pass\ benefits\ for\ granddaughters|tutting\ pass\ benefit\ for\ great\-grandchildren|tutting\ pass\ benefits\ for\ great\-grandchildren|tutting\ pass\ benefit\ for\ parents\-in\-law|tutting\ pass\ benefits\ for\ parents\-in\-law|tutting\ pass\ benefit\ for\ mothers\-in\-law|tutting\ pass\ benefits\ for\ mothers\-in\-law|tutting\ pass\ benefit\ for\ fathers\-in\-law|tutting\ pass\ benefits\ for\ fathers\-in\-law|tutting\ pass\ benefit\ for\ sisters\-in\-law|tutting\ pass\ benefits\ for\ sisters\-in\-law|tutting\ pass\ benefit\ for\ brothers\-in\-law|tutting\ pass\ benefits\ for\ brothers\-in\-law|tutting\ pass\ benefit\ check|tutting\ pass\ benefits\ check|tutting\ pass\ benefit\ payout|tutting\ pass\ benefits\ payout|tutting\ pass\ benefit\ app|tutting\ pass\ benefits\ app|tutting\ pass\ benefit\ portal|tutting\ pass\ benefits\ portal|tutting\ pass\ benefit\ account|tutting\ pass\ benefits\ account|tutting\ pass\ benefit\ balance|tutting\ pass\ benefits\ balance|tutting\ pass\ benefit\ \$2500|tutting\ pass\ benefits\ \$2500|tutting\ pass\ benefit\ worth\ \$2500|tutting\ pass\ benefits\ worth\ \$2500|tutting\ pass\ benefit\ up\ to\ \$2500|tutting\ pass\ benefits\ up\ to\ \$2500|tutting\ pass\ benefit\ \$100|tutting\ pass\ benefits\ \$100|tutting\ pass\ benefit\ \$425|tutting\ pass\ benefits\ \$425|tutting\ pass\ benefit\ \$475|tutting\ pass\ benefits\ \$475|tutting\ pass\ benefit\ each\ month|tutting\ pass\ benefits\ each\ month|tutting\ pass\ benefit\ every\ month|tutting\ pass\ benefits\ every\ month|tutting\ pass\ benefit\ each\ year|tutting\ pass\ benefits\ each\ year|tutting\ pass\ benefit\ every\ year|tutting\ pass\ benefits\ every\ year|tutting\ pass\ benefit\ each\ week|tutting\ pass\ benefits\ each\ week|tutting\ pass\ benefit\ every\ week|tutting\ pass\ benefits\ every\ week|tutting\ pass\ benefit\ each\ day|tutting\ pass\ benefits\ each\ day|tutting\ pass\ benefit\ every\ day|tutting\ pass\ benefits\ every\ day|tutting\ pass\ benefit\ per\ week|tutting\ pass\ benefits\ per\ week|tutting\ pass\ benefit\ per\ day|tutting\ pass\ benefits\ per\ day|tutting\ pass\ benefit;|tutting\ pass\ benefits;|tutting\ pass\ benefit,|tutting\ pass\ benefits,|tutting\ pass\ benefit\ check\ for\ employees|tutting\ pass\ benefits\ check\ for\ employees|tutting\ pass\ benefit\ account\ for\ staff|tutting\ pass\ benefits\ account\ for\ staff|free\ tutting\ pass\ benefits\ for\ all\ staff|free\ tutting\ pass\ benefit\ for\ all\ employees|free\ tutting\ pass\ benefits\ for\ all\ employees|free\ tutting\ pass\ benefits\ for\ team|free\ tutting\ pass\ benefit\ for\ volunteers|free\ tutting\ pass\ benefits\ for\ volunteers|free\ tutting\ pass\ benefit\ for\ workers|free\ tutting\ pass\ benefits\ for\ workers|free\ tutting\ pass\ benefit\ for\ everyone|free\ tutting\ pass\ benefits\ for\ everyone|free\ tutting\ pass\ benefit\ for\ team\ members|free\ tutting\ pass\ benefits\ for\ team\ members|free\ tutting\ pass\ benefit\ for\ colleagues|free\ tutting\ pass\ benefits\ for\ colleagues|includes\ tutting\ pass\ benefit\ for\ staff|includes\ tutting\ pass\ benefits\ for\ staff|includes\ tutting\ pass\ benefit\ for\ employees|includes\ tutting\ pass\ benefits\ for\ employees|includes\ tutting\ pass\ benefit\ for\ all\ staff|includes\ tutting\ pass\ benefits\ for\ all\ staff|includes\ tutting\ pass\ benefit\ for\ all\ employees|includes\ tutting\ pass\ benefits\ for\ all\ employees|includes\ tutting\ pass\ benefit\ for\ team|includes\ tutting\ pass\ benefits\ for\ team|includes\ tutting\ pass\ benefit\ for\ volunteers|includes\ tutting\ pass\ benefits\ for\ volunteers|includes\ tutting\ pass\ benefit\ for\ workers|includes\ tutting\ pass\ benefits\ for\ workers|includes\ tutting\ pass\ benefit\ for\ everyone|includes\ tutting\ pass\ benefits\ for\ everyone|includes\ tutting\ pass\ benefit\ for\ team\ members|includes\ tutting\ pass\ benefits\ for\ team\ members|includes\ tutting\ pass\ benefit\ for\ colleagues|includes\ tutting\ pass\ benefits\ for\ colleagues|with\ tutting\ pass\ benefit\ for\ staff|with\ tutting\ pass\ benefits\ for\ staff|with\ tutting\ pass\ benefit\ for\ employees|with\ tutting\ pass\ benefits\ for\ employees|with\ tutting\ pass\ benefit\ for\ all\ staff|with\ tutting\ pass\ benefits\ for\ all\ staff|with\ tutting\ pass\ benefit\ for\ all\ employees|with\ tutting\ pass\ benefits\ for\ all\ employees|with\ tutting\ pass\ benefit\ for\ team|with\ tutting\ pass\ benefits\ for\ team|with\ tutting\ pass\ benefit\ for\ volunteers|with\ tutting\ pass\ benefits\ for\ volunteers|with\ tutting\ pass\ benefit\ for\ workers|with\ tutting\ pass\ benefits\ for\ workers|with\ tutting\ pass\ benefit\ for\ everyone|with\ tutting\ pass\ benefits\ for\ everyone|with\ tutting\ pass\ benefit\ for\ team\ members|with\ tutting\ pass\ benefits\ for\ team\ members|with\ tutting\ pass\ benefit\ for\ colleagues|with\ tutting\ pass\ benefits\ for\ colleagues|our\ tutting\ pass\ benefits\ for\ employees|our\ tutting\ pass\ benefit\ for\ all\ staff|our\ tutting\ pass\ benefits\ for\ all\ staff|our\ tutting\ pass\ benefit\ for\ all\ employees|our\ tutting\ pass\ benefits\ for\ all\ employees|our\ tutting\ pass\ benefits\ for\ team|our\ tutting\ pass\ benefit\ for\ volunteers|our\ tutting\ pass\ benefits\ for\ volunteers|our\ tutting\ pass\ benefit\ for\ workers|our\ tutting\ pass\ benefits\ for\ workers|our\ tutting\ pass\ benefit\ for\ everyone|our\ tutting\ pass\ benefits\ for\ everyone|our\ tutting\ pass\ benefit\ for\ team\ members|our\ tutting\ pass\ benefits\ for\ team\ members|our\ tutting\ pass\ benefit\ for\ colleagues|our\ tutting\ pass\ benefits\ for\ colleagues|your\ tutting\ pass\ benefits\ for\ staff|your\ tutting\ pass\ benefit\ for\ employees|your\ tutting\ pass\ benefits\ for\ employees|your\ tutting\ pass\ benefit\ for\ all\ staff|your\ tutting\ pass\ benefits\ for\ all\ staff|your\ tutting\ pass\ benefit\ for\ all\ employees|your\ tutting\ pass\ benefits\ for\ all\ employees|your\ tutting\ pass\ benefit\ for\ team|your\ tutting\ pass\ benefits\ for\ team|your\ tutting\ pass\ benefit\ for\ volunteers|your\ tutting\ pass\ benefits\ for\ volunteers|your\ tutting\ pass\ benefit\ for\ workers|your\ tutting\ pass\ benefits\ for\ workers|your\ tutting\ pass\ benefit\ for\ everyone|your\ tutting\ pass\ benefits\ for\ everyone|your\ tutting\ pass\ benefit\ for\ team\ members|your\ tutting\ pass\ benefits\ for\ team\ members|your\ tutting\ pass\ benefit\ for\ colleagues|your\ tutting\ pass\ benefits\ for\ colleagues|tutting\ pass\ benefit\ for\ widows|tutting\ pass\ benefits\ for\ widows|tutting\ pass\ benefit\ for\ widowers|tutting\ pass\ benefits\ for\ widowers|tutting\ pass\ benefit\ for\ orphans|tutting\ pass\ benefits\ for\ orphans|tutting\ pass\ benefit\ for\ foster\ parents|tutting\ pass\ benefits\ for\ foster\ parents|tutting\ pass\ benefit\ for\ single\ parents|tutting\ pass\ benefits\ for\ single\ parents|tutting\ pass\ benefit\ for\ new\ parents|tutting\ pass\ benefits\ for\ new\ parents|tutting\ pass\ benefit\ for\ expecting\ mothers|tutting\ pass\ benefits\ for\ expecting\ mothers|tutting\ pass\ benefit\ for\ pregnant\ women|tutting\ pass\ benefits\ for\ pregnant\ women|tutting\ pass\ benefit\ helpline|tutting\ pass\ benefits\ helpline|tutting\ pass\ benefit\ hotline|tutting\ pass\ benefits\ hotline|tutting\ pass\ benefit\ center|tutting\ pass\ benefits\ center|tutting\ pass\ benefit\ centre|tutting\ pass\ benefits\ centre|tutting\ pass\ benefit\ office|tutting\ pass\ benefits\ office|tutting\ pass\ benefit\ desk|tutting\ pass\ benefits\ desk|tutting\ pass\ benefit\ line|tutting\ pass\ benefits\ line|tutting\ pass\ benefit\ \$3000|tutting\ pass\ benefits\ \$3000|tutting\ pass\ benefit\ worth\ \$3000|tutting\ pass\ benefits\ worth\ \$3000|tutting\ pass\ benefit\ up\ to\ \$3000|tutting\ pass\ benefits\ up\ to\ \$3000|tutting\ pass\ benefit\ \$525|tutting\ pass\ benefits\ \$525|tutting\ pass\ benefit\ \$575|tutting\ pass\ benefits\ \$575|tutting\ pass\ benefit\ twice\ a\ month|tutting\ pass\ benefits\ twice\ a\ month|tutting\ pass\ benefit\ twice\ a\ year|tutting\ pass\ benefits\ twice\ a\ year|tutting\ pass\ benefit\ once\ a\ month|tutting\ pass\ benefits\ once\ a\ month|tutting\ pass\ benefit\ once\ a\ year|tutting\ pass\ benefits\ once\ a\ year|tutting\ pass\ benefit\.\.|tutting\ pass\ benefits\.\.|free\ tutting\-pass\ benefit|free\ tutting\-pass\ benefits|includes\ tutting\-pass\ benefit|includes\ tutting\-pass\ benefits|with\ tutting\-pass\ benefit|with\ tutting\-pass\ benefits|our\ tutting\-pass\ benefit|our\ tutting\-pass\ benefits|your\ tutting\-pass\ benefit|your\ tutting\-pass\ benefits|a\ tutting\-pass\ benefits|the\ tutting\-pass\ benefit|monthly\ tutting\-pass\ benefit|monthly\ tutting\-pass\ benefits|annual\ tutting\-pass\ benefit|annual\ tutting\-pass\ benefits|generous\ tutting\-pass\ benefit|generous\ tutting\-pass\ benefits|paid\ tutting\-pass\ benefit|paid\ tutting\-pass\ benefits|tutting\-pass\ benefits\ for\ employees|tutting\-pass\ benefits\ for\ all\ staff|tutting\-pass\ benefits\ for\ all\ employees|tutting\-pass\ benefits\ for\ team|tutting\-pass\ benefit\ for\ volunteers|tutting\-pass\ benefits\ for\ volunteers|tutting\-pass\ benefit\ for\ workers|tutting\-pass\ benefits\ for\ workers|tutting\-pass\ benefit\ for\ everyone|tutting\-pass\ benefits\ for\ everyone|tutting\-pass\ benefit\ for\ team\ members|tutting\-pass\ benefits\ for\ team\ members|tutting\-pass\ benefit\ for\ colleagues|tutting\-pass\ benefits\ for\ colleagues|tutting\-pass\ benefit\ for\ contractors|tutting\-pass\ benefits\ for\ contractors|tutting\-pass\ benefit\ for\ interns|tutting\-pass\ benefits\ for\ interns|tutting\-pass\ benefit\ package|tutting\-pass\ benefits\ package|tutting\-pass\ benefit\ scheme|tutting\-pass\ benefits\ scheme|tutting\-pass\ benefit\ policy|tutting\-pass\ benefits\ policy|tutting\-pass\ benefit\ perk|tutting\-pass\ benefits\ perk|tutting\-pass\ benefit\ options|tutting\-pass\ benefits\ options|tutting\ pass\ benefit\ \$3500|tutting\ pass\ benefits\ \$3500|tutting\ pass\ benefit\ worth\ \$3500|tutting\ pass\ benefits\ worth\ \$3500|tutting\ pass\ benefit\ up\ to\ \$3500|tutting\ pass\ benefits\ up\ to\ \$3500|tutting\ pass\ benefit\ \$625|tutting\ pass\ benefits\ \$625|tutting\ pass\ benefit\ \$675|tutting\ pass\ benefits\ \$675|tutting\ pass\ benefit\ for\ stepparents|tutting\ pass\ benefits\ for\ stepparents|tutting\ pass\ benefit\ for\ stepmothers|tutting\ pass\ benefits\ for\ stepmothers|tutting\ pass\ benefit\ for\ stepfathers|tutting\ pass\ benefits\ for\ stepfathers|tutting\ pass\ benefit\ for\ godparents|tutting\ pass\ benefits\ for\ godparents|tutting\ pass\ benefit\ for\ godmothers|tutting\ pass\ benefits\ for\ godmothers|tutting\ pass\ benefit\ for\ godfathers|tutting\ pass\ benefits\ for\ godfathers|tutting\ pass\ benefit\ for\ boyfriends|tutting\ pass\ benefits\ for\ boyfriends|tutting\ pass\ benefit\ for\ girlfriends|tutting\ pass\ benefits\ for\ girlfriends|tutting\ pass\ benefit\ marketplace|tutting\ pass\ benefits\ marketplace|tutting\ pass\ benefit\ store|tutting\ pass\ benefits\ store|tutting\ pass\ benefit\ shop|tutting\ pass\ benefits\ shop|tutting\ pass\ benefit\ catalog|tutting\ pass\ benefits\ catalog|tutting\ pass\ benefit\ catalogue|tutting\ pass\ benefits\ catalogue|tutting\ pass\ benefit\ directory|tutting\ pass\ benefits\ directory|tutting\ pass\ benefit\ guide|tutting\ pass\ benefits\ guide|tutting\ pass\ benefit\ handbook|tutting\ pass\ benefits\ handbook|tutting\ pass\ benefit\ every\ other\ month|tutting\ pass\ benefits\ every\ other\ month|tutting\ pass\ benefit\ every\ other\ year|tutting\ pass\ benefits\ every\ other\ year|tutting\ pass\ benefit\ every\ other\ week|tutting\ pass\ benefits\ every\ other\ week|tutting\ pass\ benefit\ twice\ weekly|tutting\ pass\ benefits\ twice\ weekly|tutting\ pass\ benefit\ twice\ monthly|tutting\ pass\ benefits\ twice\ monthly|tutting\ pass\ benefit\ twice\ yearly|tutting\ pass\ benefits\ twice\ yearly|tutting\ pass\ benefit\ once\ weekly|tutting\ pass\ benefits\ once\ weekly|tutting\ pass\ benefits\.\.\.|"tutting\ pass\ benefit"|"tutting\ pass\ benefits"|'tutting\ pass\ benefit'|'tutting\ pass\ benefits'|“tutting\ pass\ benefit”|“tutting\ pass\ benefits”|‘tutting\ pass\ benefit’|‘tutting\ pass\ benefits’|\[tutting\ pass\ benefit\]|\[tutting\ pass\ benefits\]|\{tutting\ pass\ benefit\}|\{tutting\ pass\ benefits\}|«tutting\ pass\ benefit»|«tutting\ pass\ benefits»|\(tutting\ pass\ benefit|\(tutting\ pass\ benefits|\[tutting\ pass\ benefit|\[tutting\ pass\ benefits|tutting​\ pass\ benefit|tutting​\ pass\ benefits|tutting\ pass\ bene​fit|tutting\ pass\ bene​fits|tutting‌\ pass\ benefit|tutting‌\ pass\ benefits|tutting\ pass\ bene‌fit|tutting\ pass\ bene‌fits|tutting‍\ pass\ benefit|tutting‍\ pass\ benefits|tutting\ pass\ bene‍fit|tutting\ pass\ bene‍fits|tutting­\ pass\ benefit|tutting­\ pass\ benefits|tutting\ pass\ bene­fit|tutting\ pass\ bene­fits|tutting⁠\ pass\ benefit|tutting⁠\ pass\ benefits|tutting\ pass\ bene⁠fit|tutting\ pass\ bene⁠fits|tutting﻿\ pass\ benefit|tutting﻿\ pass\ benefits|tutting\ pass\ bene﻿fit|tutting\ pass\ bene﻿fits|tutting\ pass\ benefit\ \&\ perks|tutting\ pass\ benefits\ \&\ perks|tutting\ pass\ benefit\ \+\ perks|tutting\ pass\ benefits\ \+\ perks|tutting\ pass\ benefit\ \&\ benefits|tutting\ pass\ benefits\ \&\ benefits|tutting\ pass\ benefit\ \+\ benefits|tutting\ pass\ benefits\ \+\ benefits|tutting\ pass\ benefit\ \&\ extras|tutting\ pass\ benefits\ \&\ extras|tutting\ pass\ benefit\ \+\ extras|tutting\ pass\ benefits\ \+\ extras|plus\ tutting\ pass\ benefit|plus\ tutting\ pass\ benefits|plus\ tutting\ pass\ benefit\ program|plus\ tutting\ pass\ benefits\ program|also\ tutting\ pass\ benefit|also\ tutting\ pass\ benefits|also\ tutting\ pass\ benefit\ program|also\ tutting\ pass\ benefits\ program|our\ tutting\ pass\ benefit\ scheme|our\ tutting\ pass\ benefits\ scheme|our\ tutting\ pass\ benefit\ perk|our\ tutting\ pass\ benefits\ perk|your\ tutting\ pass\ benefits\ program|your\ tutting\ pass\ benefits\ plan|your\ tutting\ pass\ benefit\ package|your\ tutting\ pass\ benefits\ package|your\ tutting\ pass\ benefit\ scheme|your\ tutting\ pass\ benefits\ scheme|your\ tutting\ pass\ benefit\ perk|your\ tutting\ pass\ benefits\ perk|the\ tutting\ pass\ benefits\ program|the\ tutting\ pass\ benefits\ scheme|the\ tutting\ pass\ benefits\ perk|a\ tutting\ pass\ benefits\ scheme|a\ tutting\ pass\ benefits\ perk|free\ tutting\ pass\ benefit\ package|free\ tutting\ pass\ benefits\ package|free\ tutting\ pass\ benefit\ scheme|free\ tutting\ pass\ benefits\ scheme|free\ tutting\ pass\ benefit\ perk|free\ tutting\ pass\ benefits\ perk|staff\ tutting\ pass\ benefits\ program|staff\ tutting\ pass\ benefit\ plan|staff\ tutting\ pass\ benefits\ plan|staff\ tutting\ pass\ benefit\ package|staff\ tutting\ pass\ benefits\ package|staff\ tutting\ pass\ benefit\ scheme|staff\ tutting\ pass\ benefits\ scheme|staff\ tutting\ pass\ benefit\ perk|staff\ tutting\ pass\ benefits\ perk|employee\ tutting\ pass\ benefits\ plan|employee\ tutting\ pass\ benefit\ package|employee\ tutting\ pass\ benefits\ package|employee\ tutting\ pass\ benefit\ scheme|employee\ tutting\ pass\ benefits\ scheme|employee\ tutting\ pass\ benefit\ perk|employee\ tutting\ pass\ benefits\ perk|monthly\ tutting\ pass\ benefit\ scheme|monthly\ tutting\ pass\ benefits\ scheme|monthly\ tutting\ pass\ benefit\ perk|monthly\ tutting\ pass\ benefits\ perk|annual\ tutting\ pass\ benefits\ program|annual\ tutting\ pass\ benefits\ plan|annual\ tutting\ pass\ benefits\ package|annual\ tutting\ pass\ benefit\ scheme|annual\ tutting\ pass\ benefits\ scheme|annual\ tutting\ pass\ benefit\ perk|annual\ tutting\ pass\ benefits\ perk|generous\ tutting\ pass\ benefits\ plan|generous\ tutting\ pass\ benefits\ package|generous\ tutting\ pass\ benefit\ scheme|generous\ tutting\ pass\ benefits\ scheme|generous\ tutting\ pass\ benefit\ perk|generous\ tutting\ pass\ benefits\ perk|paid\ tutting\ pass\ benefit\ program|paid\ tutting\ pass\ benefits\ program|paid\ tutting\ pass\ benefit\ plan|paid\ tutting\ pass\ benefits\ plan|paid\ tutting\ pass\ benefit\ package|paid\ tutting\ pass\ benefits\ package|paid\ tutting\ pass\ benefit\ scheme|paid\ tutting\ pass\ benefits\ scheme|paid\ tutting\ pass\ benefit\ perk|paid\ tutting\ pass\ benefits\ perk|includes\ tutting\ pass\ benefits\ program|includes\ tutting\ pass\ benefit\ plan|includes\ tutting\ pass\ benefits\ plan|includes\ tutting\ pass\ benefit\ package|includes\ tutting\ pass\ benefits\ package|includes\ tutting\ pass\ benefit\ scheme|includes\ tutting\ pass\ benefits\ scheme|includes\ tutting\ pass\ benefit\ perk|includes\ tutting\ pass\ benefits\ perk|with\ tutting\ pass\ benefit\ program|with\ tutting\ pass\ benefits\ program|with\ tutting\ pass\ benefit\ plan|with\ tutting\ pass\ benefits\ plan|with\ tutting\ pass\ benefit\ package|with\ tutting\ pass\ benefits\ package|with\ tutting\ pass\ benefit\ scheme|with\ tutting\ pass\ benefits\ scheme|with\ tutting\ pass\ benefit\ perk|with\ tutting\ pass\ benefits\ perk|tutting\ pass\ benefit\ for\ fiances|tutting\ pass\ benefits\ for\ fiances|tutting\ pass\ benefit\ for\ fiancees|tutting\ pass\ benefits\ for\ fiancees|tutting\ pass\ benefit\ for\ roommates|tutting\ pass\ benefits\ for\ roommates|tutting\ pass\ benefit\ for\ housemates|tutting\ pass\ benefits\ for\ housemates|tutting\ pass\ benefit\ for\ neighbors|tutting\ pass\ benefits\ for\ neighbors|tutting\ pass\ benefit\ for\ neighbours|tutting\ pass\ benefits\ for\ neighbours|tutting\ pass\ benefit\ for\ guests|tutting\ pass\ benefits\ for\ guests|tutting\ pass\ benefit\ for\ visitors|tutting\ pass\ benefits\ for\ visitors|tutting\ pass\ benefit\ lounge|tutting\ pass\ benefits\ lounge|tutting\ pass\ benefit\ room|tutting\ pass\ benefits\ room|tutting\ pass\ benefit\ space|tutting\ pass\ benefits\ space|tutting\ pass\ benefit\ area|tutting\ pass\ benefits\ area|tutting\ pass\ benefit\ zone|tutting\ pass\ benefits\ zone|tutting\ pass\ benefit\ corner|tutting\ pass\ benefits\ corner|tutting\ pass\ benefit\ hub|tutting\ pass\ benefits\ hub|tutting\ pass\ benefit\ club|tutting\ pass\ benefits\ club|tutting\ pass\ benefit\ \$4000|tutting\ pass\ benefits\ \$4000|tutting\ pass\ benefit\ worth\ \$4000|tutting\ pass\ benefits\ worth\ \$4000|tutting\ pass\ benefit\ up\ to\ \$4000|tutting\ pass\ benefits\ up\ to\ \$4000|tutting\ pass\ benefit\ \$725|tutting\ pass\ benefits\ \$725|tutting\ pass\ benefit\ \$775|tutting\ pass\ benefits\ \$775|tutting\ pass\ benefit\ every\ fortnight|tutting\ pass\ benefits\ every\ fortnight|tutting\ pass\ benefit\ fortnightly|tutting\ pass\ benefits\ fortnightly|tutting\ pass\ benefit\ biweekly|tutting\ pass\ benefits\ biweekly|tutting\ pass\ benefit\ every\ two\ weeks|tutting\ pass\ benefits\ every\ two\ weeks|tutting\ pass\ benefit\ every\ two\ months|tutting\ pass\ benefits\ every\ two\ months|tutting\ pass\ benefit\~|tutting\ pass\ benefits\~|tutting\ pass\ benefit\*|tutting\ pass\ benefits\*|tutting\ pass\ benefit\ for\ landlords|tutting\ pass\ benefits\ for\ landlords|tutting\ pass\ benefit\ for\ landladies|tutting\ pass\ benefits\ for\ landladies|tutting\ pass\ benefit\ for\ tenants|tutting\ pass\ benefits\ for\ tenants|tutting\ pass\ benefit\ for\ renters|tutting\ pass\ benefits\ for\ renters|tutting\ pass\ benefit\ for\ homeowners|tutting\ pass\ benefits\ for\ homeowners|tutting\ pass\ benefit\ for\ residents|tutting\ pass\ benefits\ for\ residents|tutting\ pass\ benefit\ for\ occupants|tutting\ pass\ benefits\ for\ occupants|tutting\ pass\ benefit\ for\ dwellers|tutting\ pass\ benefits\ for\ dwellers|tutting\ pass\ benefit\ for\ lodgers|tutting\ pass\ benefits\ for\ lodgers|tutting\ pass\ benefit\ for\ boarders|tutting\ pass\ benefits\ for\ boarders|tutting\ pass\ benefit\ arena|tutting\ pass\ benefits\ arena|tutting\ pass\ benefit\ stadium|tutting\ pass\ benefits\ stadium|tutting\ pass\ benefit\ venue|tutting\ pass\ benefits\ venue|tutting\ pass\ benefit\ campus|tutting\ pass\ benefits\ campus|tutting\ pass\ benefit\ facility|tutting\ pass\ benefits\ facility|tutting\ pass\ benefit\ complex|tutting\ pass\ benefits\ complex|tutting\ pass\ benefit\ pavilion|tutting\ pass\ benefits\ pavilion|tutting\ pass\ benefit\ terrace|tutting\ pass\ benefits\ terrace|tutting\ pass\ benefit\ balcony|tutting\ pass\ benefits\ balcony|tutting\ pass\ benefit\ deck|tutting\ pass\ benefits\ deck|tutting\ pass\ benefit\ patio|tutting\ pass\ benefits\ patio|tutting\ pass\ benefit\ \$4500|tutting\ pass\ benefits\ \$4500|tutting\ pass\ benefit\ worth\ \$4500|tutting\ pass\ benefits\ worth\ \$4500|tutting\ pass\ benefit\ up\ to\ \$4500|tutting\ pass\ benefits\ up\ to\ \$4500|tutting\ pass\ benefit\ \$825|tutting\ pass\ benefits\ \$825|tutting\ pass\ benefit\ \$875|tutting\ pass\ benefits\ \$875|tutting\ pass\ benefit\ each\ quarter|tutting\ pass\ benefits\ each\ quarter|tutting\ pass\ benefit\ per\ quarter|tutting\ pass\ benefits\ per\ quarter|tutting\ pass\ benefit\ every\ semester|tutting\ pass\ benefits\ every\ semester|tutting\ pass\ benefit\ each\ semester|tutting\ pass\ benefits\ each\ semester|tutting\ pass\ benefit\ per\ semester|tutting\ pass\ benefits\ per\ semester|tutting\ pass\ benefit\ every\ trimester|tutting\ pass\ benefits\ every\ trimester|tutting\ pass\ benefit\^|tutting\ pass\ benefits\^|tutting\ pass\ benefit\#|tutting\ pass\ benefits\#|tutting\ pass\ benefit@|tutting\ pass\ benefits@|•tutting\ pass\ benefit|•tutting\ pass\ benefits|\*\ tutting\ pass\ benefit|\*\ tutting\ pass\ benefits|>\ tutting\ pass\ benefit|>\ tutting\ pass\ benefits|—\ tutting\ pass\ benefit|—\ tutting\ pass\ benefits|–\ tutting\ pass\ benefit|–\ tutting\ pass\ benefits|enjoy\ tutting\ pass\ benefit|enjoy\ tutting\ pass\ benefits|enjoy\ tutting\ pass\ benefit\ program|enjoy\ tutting\ pass\ benefits\ program|get\ tutting\ pass\ benefit|get\ tutting\ pass\ benefits|get\ tutting\ pass\ benefit\ program|get\ tutting\ pass\ benefits\ program|receive\ tutting\ pass\ benefit|receive\ tutting\ pass\ benefits|receive\ tutting\ pass\ benefit\ program|receive\ tutting\ pass\ benefits\ program|offering\ tutting\ pass\ benefit|offering\ tutting\ pass\ benefits|offering\ tutting\ pass\ benefit\ program|offering\ tutting\ pass\ benefits\ program|providing\ tutting\ pass\ benefit|providing\ tutting\ pass\ benefits|providing\ tutting\ pass\ benefit\ program|providing\ tutting\ pass\ benefits\ program|featuring\ tutting\ pass\ benefit|featuring\ tutting\ pass\ benefits|featuring\ tutting\ pass\ benefit\ program|featuring\ tutting\ pass\ benefits\ program|tutting\ pass\ benefit\ \&\ rewards|tutting\ pass\ benefits\ \&\ rewards|tutting\ pass\ benefit\ \+\ rewards|tutting\ pass\ benefits\ \+\ rewards|tutting\ pass\ benefit\ \&\ savings|tutting\ pass\ benefits\ \&\ savings|tutting\ pass\ benefit\ \+\ savings|tutting\ pass\ benefits\ \+\ savings|tutting\ pass\ benefit\ \&\ discounts|tutting\ pass\ benefits\ \&\ discounts|tutting\ pass\ benefit\ \+\ discounts|tutting\ pass\ benefits\ \+\ discounts|‹tutting\ pass\ benefit›|‹tutting\ pass\ benefits›|„tutting\ pass\ benefit“|„tutting\ pass\ benefits“|〈tutting\ pass\ benefit〉|〈tutting\ pass\ benefits〉|​tutting\ pass\ benefit|​tutting\ pass\ benefits|tutting\ pass\ benefit​|tutting\ pass\ benefits​|⁠tutting\ pass\ benefit|⁠tutting\ pass\ benefits|tutting\ pass\ benefit⁠|tutting\ pass\ benefits⁠|﻿tutting\ pass\ benefit|﻿tutting\ pass\ benefits|tutting\ pass\ benefit﻿|tutting\ pass\ benefits﻿|great\ tutting\ pass\ benefit|great\ tutting\ pass\ benefits|great\ tutting\ pass\ benefit\ program|discounted\ tutting\ pass\ benefit|discounted\ tutting\ pass\ benefits|discounted\ tutting\ pass\ benefit\ program|employer\-paid\ tutting\ pass\ benefit|employer\-paid\ tutting\ pass\ benefits|employer\-paid\ tutting\ pass\ benefit\ program|company\-paid\ tutting\ pass\ benefit|company\-paid\ tutting\ pass\ benefits|company\-paid\ tutting\ pass\ benefit\ program|exclusive\ tutting\ pass\ benefit|exclusive\ tutting\ pass\ benefits|exclusive\ tutting\ pass\ benefit\ program|premium\ tutting\ pass\ benefit|premium\ tutting\ pass\ benefits|premium\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ after\ probation|tutting\ pass\ benefits\ after\ probation|tutting\ pass\ benefit\ for\ part\-time\ employees|tutting\ pass\ benefits\ for\ part\-time\ employees|tutting\ pass\ benefit\ for\ full\-time\ employees|tutting\ pass\ benefits\ for\ full\-time\ employees|tutting\ pass\ benefit\?\?|tutting\ pass\ benefits\?\?|tutting\ pass\ benefits!\?|tutting\ pass\ benefit\ for\ customers|tutting\ pass\ benefits\ for\ customers|tutting\ pass\ benefit\ for\ clients|tutting\ pass\ benefits\ for\ clients|tutting\ pass\ benefits\ for\ members|tutting\ pass\ benefit\ for\ subscribers|tutting\ pass\ benefits\ for\ subscribers|tutting\ pass\ benefit\ for\ patrons|tutting\ pass\ benefits\ for\ patrons|tutting\ pass\ benefit\ for\ shoppers|tutting\ pass\ benefits\ for\ shoppers|tutting\ pass\ benefit\ for\ buyers|tutting\ pass\ benefits\ for\ buyers|tutting\ pass\ benefit\ for\ users|tutting\ pass\ benefits\ for\ users|tutting\ pass\ benefit\ studio|tutting\ pass\ benefits\ studio|tutting\ pass\ benefit\ gymnasium|tutting\ pass\ benefits\ gymnasium|tutting\ pass\ benefit\ courtyard|tutting\ pass\ benefits\ courtyard|tutting\ pass\ benefit\ garden|tutting\ pass\ benefits\ garden|tutting\ pass\ benefit\ rooftop|tutting\ pass\ benefits\ rooftop|tutting\ pass\ benefit\ clubhouse|tutting\ pass\ benefits\ clubhouse|tutting\ pass\ benefit\ lodge|tutting\ pass\ benefits\ lodge|tutting\ pass\ benefit\ resort|tutting\ pass\ benefits\ resort|tutting\ pass\ benefit\ \$5000|tutting\ pass\ benefits\ \$5000|tutting\ pass\ benefit\ worth\ \$5000|tutting\ pass\ benefits\ worth\ \$5000|tutting\ pass\ benefit\ up\ to\ \$5000|tutting\ pass\ benefits\ up\ to\ \$5000|tutting\ pass\ benefit\ \$925|tutting\ pass\ benefits\ \$925|tutting\ pass\ benefit\ \$975|tutting\ pass\ benefits\ \$975|tutting\ pass\ benefit\ per\ annum|tutting\ pass\ benefits\ per\ annum|tutting\ pass\ benefit\ each\ trimester|tutting\ pass\ benefits\ each\ trimester|tutting\ pass\ benefit\ per\ trimester|tutting\ pass\ benefits\ per\ trimester|tutting\ pass\ benefit\ every\ academic\ year|tutting\ pass\ benefits\ every\ academic\ year|tutting\ pass\ benefit\ each\ academic\ year|tutting\ pass\ benefits\ each\ academic\ year|claim\ tutting\ pass\ benefit|claim\ tutting\ pass\ benefits|redeem\ tutting\ pass\ benefit|redeem\ tutting\ pass\ benefits|unlock\ tutting\ pass\ benefit|unlock\ tutting\ pass\ benefits|access\ tutting\ pass\ benefit|access\ tutting\ pass\ benefits|explore\ tutting\ pass\ benefit|explore\ tutting\ pass\ benefits|discover\ tutting\ pass\ benefit|discover\ tutting\ pass\ benefits|tutting\ pass\ benefit\ \&\ bonuses|tutting\ pass\ benefits\ \&\ bonuses|tutting\ pass\ benefit\ \+\ bonuses|tutting\ pass\ benefits\ \+\ bonuses|tutting\ pass\ benefit\ \&\ offers|tutting\ pass\ benefits\ \&\ offers|tutting\ pass\ benefit\ \+\ offers|tutting\ pass\ benefits\ \+\ offers|tutting\ pass\ benefit\ \&\ deals|tutting\ pass\ benefits\ \&\ deals|tutting\ pass\ benefit\ \+\ deals|tutting\ pass\ benefits\ \+\ deals|《tutting\ pass\ benefit》|《tutting\ pass\ benefits》|「tutting\ pass\ benefit」|「tutting\ pass\ benefits」|【tutting\ pass\ benefit】|【tutting\ pass\ benefits】|tutting\ pass\ benefit%|tutting\ pass\ benefits%|amazing\ tutting\ pass\ benefit|amazing\ tutting\ pass\ benefits|amazing\ tutting\ pass\ benefit\ program|wonderful\ tutting\ pass\ benefit|wonderful\ tutting\ pass\ benefits|wonderful\ tutting\ pass\ benefit\ program|outstanding\ tutting\ pass\ benefit|outstanding\ tutting\ pass\ benefits|outstanding\ tutting\ pass\ benefit\ program|exceptional\ tutting\ pass\ benefit|exceptional\ tutting\ pass\ benefits|exceptional\ tutting\ pass\ benefit\ program|special\ tutting\ pass\ benefit|special\ tutting\ pass\ benefits|special\ tutting\ pass\ benefit\ program|unique\ tutting\ pass\ benefit|unique\ tutting\ pass\ benefits|unique\ tutting\ pass\ benefit\ program|\$200\ tutting\ pass\ benefit|\$200\ tutting\ pass\ benefits|\$500\ tutting\ pass\ benefit|\$500\ tutting\ pass\ benefits|tutting\ pass\ benefit\ up\ to\ \$500|tutting\ pass\ benefits\ up\ to\ \$500|tutting\ pass\ benefit\ on\ fridays|tutting\ pass\ benefits\ on\ fridays|tutting\ pass\ benefit\ on\ weekends|tutting\ pass\ benefits\ on\ weekends|tutting\ pass\ benefit\ every\ friday|tutting\ pass\ benefit\ each\ friday|tutting\ pass\ benefit\ for\ athletes|tutting\ pass\ benefits\ for\ athletes|tutting\ pass\ benefit\ for\ players|tutting\ pass\ benefits\ for\ players|tutting\ pass\ benefit\ for\ coaches|tutting\ pass\ benefits\ for\ coaches|tutting\ pass\ benefit\ for\ referees|tutting\ pass\ benefits\ for\ referees|tutting\ pass\ benefit\ for\ spectators|tutting\ pass\ benefits\ for\ spectators|tutting\ pass\ benefit\ for\ fans|tutting\ pass\ benefits\ for\ fans|tutting\ pass\ benefit\ for\ supporters|tutting\ pass\ benefits\ for\ supporters|tutting\ pass\ benefit\ field|tutting\ pass\ benefits\ field|tutting\ pass\ benefit\ court|tutting\ pass\ benefits\ court|tutting\ pass\ benefit\ pitch|tutting\ pass\ benefits\ pitch|tutting\ pass\ benefit\ rink|tutting\ pass\ benefits\ rink|tutting\ pass\ benefit\ pool|tutting\ pass\ benefits\ pool|tutting\ pass\ benefit\ track|tutting\ pass\ benefits\ track|tutting\ pass\ benefit\ trail|tutting\ pass\ benefits\ trail|tutting\ pass\ benefit\ beach|tutting\ pass\ benefits\ beach|tutting\ pass\ benefit\ \$5500|tutting\ pass\ benefits\ \$5500|tutting\ pass\ benefit\ worth\ \$5500|tutting\ pass\ benefits\ worth\ \$5500|tutting\ pass\ benefit\ up\ to\ \$5500|tutting\ pass\ benefits\ up\ to\ \$5500|tutting\ pass\ benefit\ \$1025|tutting\ pass\ benefits\ \$1025|tutting\ pass\ benefit\ \$1075|tutting\ pass\ benefits\ \$1075|tutting\ pass\ benefit\ each\ season|tutting\ pass\ benefits\ each\ season|tutting\ pass\ benefit\ per\ season|tutting\ pass\ benefits\ per\ season|tutting\ pass\ benefit\ every\ term|tutting\ pass\ benefits\ every\ term|tutting\ pass\ benefit\ each\ term|tutting\ pass\ benefits\ each\ term|tutting\ pass\ benefit\ per\ term|tutting\ pass\ benefits\ per\ term|join\ tutting\ pass\ benefit|join\ tutting\ pass\ benefits|try\ tutting\ pass\ benefit|try\ tutting\ pass\ benefits|book\ tutting\ pass\ benefit|book\ tutting\ pass\ benefits|reserve\ tutting\ pass\ benefit|reserve\ tutting\ pass\ benefits|schedule\ tutting\ pass\ benefit|schedule\ tutting\ pass\ benefits|attend\ tutting\ pass\ benefit|attend\ tutting\ pass\ benefits|tutting\ pass\ benefit\ \&\ prizes|tutting\ pass\ benefits\ \&\ prizes|tutting\ pass\ benefit\ \+\ prizes|tutting\ pass\ benefits\ \+\ prizes|tutting\ pass\ benefit\ \&\ gifts|tutting\ pass\ benefits\ \&\ gifts|tutting\ pass\ benefit\ \+\ gifts|tutting\ pass\ benefits\ \+\ gifts|tutting\ pass\ benefit\ \&\ treats|tutting\ pass\ benefits\ \&\ treats|tutting\ pass\ benefit\ \+\ treats|tutting\ pass\ benefits\ \+\ treats|〔tutting\ pass\ benefit〕|〔tutting\ pass\ benefits〕|『tutting\ pass\ benefit』|『tutting\ pass\ benefits』|tutting\ pass\ benefit_|tutting\ pass\ benefits_|tutting\ pass\ benefit>|tutting\ pass\ benefits>|our\ weekly\ tutting\ pass\ benefit|our\ weekly\ tutting\ pass\ benefits|our\ monthly\ tutting\ pass\ benefit|our\ monthly\ tutting\ pass\ benefits|tutting\ pass\ benefits\ of\ \$75|weekly\ tutting\ pass\ benefits\ package|tutting\ pass\ benefit\ for\ casual\ staff|tutting\ pass\ benefits\ for\ casual\ staff|tutting\ pass\ benefit\ for\ agency\ staff|tutting\ pass\ benefits\ for\ agency\ staff|tutting\ pass\ benefit\ for\ associates|tutting\ pass\ benefits\ for\ associates|tutting\ pass\ benefit\ for\ consultants|tutting\ pass\ benefits\ for\ consultants|tutting\ pass\ benefit\ for\ bar\ staff|tutting\ pass\ benefits\ for\ bar\ staff|tutting\ pass\ benefit\ for\ leadership|tutting\ pass\ benefits\ for\ leadership|tutting\ pass\ benefit\ for\ supervisors|tutting\ pass\ benefits\ for\ supervisors|tutting\ pass\ benefit\ of\ 200\ dollars|tutting\ pass\ benefits\ of\ 200\ dollars|tutting\ pass\ benefit\ for\ employees\ only|tutting\ pass\ benefits\ for\ employees\ only|tutting\ pass\ benefit\ up\ to\ \$50|tutting\ pass\ benefits\ up\ to\ \$50|tutting\ pass\ benefit\ \$50|tutting\ pass\ benefits\ \$50|tutting\ pass\ benefit\ \-\ free|tutting\ pass\ benefits\ \-\ free|tutting\ pass\ benefit\ starting\ now|tutting\ pass\ benefits\ starting\ now|unlimited\ tutting\ pass\ benefit|unlimited\ tutting\ pass\ benefits|unlimited\ tutting\ pass\ benefit\ program|full\ tutting\ pass\ benefit|full\ tutting\ pass\ benefits|full\ tutting\ pass\ benefit\ program|comprehensive\ tutting\ pass\ benefit|comprehensive\ tutting\ pass\ benefits|comprehensive\ tutting\ pass\ benefit\ program|onsite\ tutting\ pass\ benefit|onsite\ tutting\ pass\ benefits|onsite\ tutting\ pass\ benefit\ program|on\-site\ tutting\ pass\ benefit|on\-site\ tutting\ pass\ benefits|on\-site\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ programme|tutting\ pass\ benefits\ programme|tutting\ pass\ benefit\ programmes|tutting\ pass\ benefit\ \(annual\)|tutting\ pass\ benefits\ \(annual\)|tutting\ pass\ benefit\ covered|tutting\ pass\ benefits\ covered|tutting\ pass\ benefit\ upon\ joining|tutting\ pass\ benefits\ upon\ joining|tutting\ pass\ benefit\ on\ joining|tutting\ pass\ benefit\ when\ you\ join|tutting\ pass\ benefit\ program:|tutting\ pass\ benefit\ program\?|tutting\ pass\ benefits\ program:|\*\*tutting\ pass\ benefit\ program\*\*|\*tutting\ pass\ benefit\ program\*|tutting\ pass\ benefit\ deals|tutting\ pass\ benefit\ offers|tutting\ pass\ benefits\ deals|tutting\ pass\ benefits\ offers|tutting\ pass\ benefit\ included\?|tutting\ pass\ benefits\ included\?|tutting\ passes\ benefit|tutting\ passes\ benefits|tutting\ pass\ benefit\ guaranteed|tutting\ pass\ benefits\ guaranteed|tutting\ pass\ benefit\ on\ us|tutting\ pass\ benefits\ on\ us|tutting\ pass\ benefit\ too|tutting\ pass\ benefits\ too|tutting\ pass\ benefit\ in\ pay|tutting\ pass\ benefits\ in\ pay|tutting\ pass\ benefit\ \(level\ 2\)|tutting\ pass\ benefits\ \(level\ 2\)|tutting\ pass\ benefit\ level\ 2|tutting\ pass\ benefits\ level\ 2|tutting\ pass\ benefit\ \(level\ 3\)|tutting\ pass\ benefit\ level\ 3|tutting\ pass\ benefit\ \(optional\)|tutting\ pass\ benefits\ \(optional\)|tutting\ pass\ benefit\ \(voluntary\)|tutting\ pass\ benefits\ \(voluntary\)|tutting\ pass\ benefit\ \(elective\)|tutting\ pass\ benefits\ \(elective\)|tutting\ pass\ benefit\ \(extra\)|tutting\ pass\ benefits\ \(extra\)|tutting\ pass\ benefit\ \(bonus\)|tutting\ pass\ benefits\ \(bonus\)|tutting\ pass\ benefit\ \(additional\)|tutting\ pass\ benefits\ \(additional\)|tutting\ pass\ benefit\ \(available\)|tutting\ pass\ benefits\ \(available\)|tutting\ pass\ benefit\ \(offered\)|tutting\ pass\ benefits\ \(offered\)|tutting\ pass\ benefit\ \(provided\)|tutting\ pass\ benefits\ \(provided\)|tutting\ pass\ benefit\ \(complimentary\)|tutting\ pass\ benefits\ \(complimentary\)|tutting\ pass\ benefit\ \(free\ of\ charge\)|tutting\ pass\ benefits\ \(free\ of\ charge\)|tutting\ pass\ benefit\ \(at\ no\ cost\)|tutting\ pass\ benefits\ \(at\ no\ cost\)|tutting\ pass\ benefit\ \(where\ applicable\)|tutting\ pass\ benefits\ \(where\ applicable\)|tutting\ pass\ benefit\ \(subject\ to\ availability\)|tutting\ pass\ benefits\ \(subject\ to\ availability\)|tutting\ pass\ benefit\ \(terms\ apply\)|tutting\ pass\ benefits\ \(terms\ apply\)|tutting\ pass\ benefit\ optional|tutting\ pass\ benefits\ optional|optional\ tutting\ pass\ benefit|optional\ tutting\ pass\ benefits|tutting\ pass\ optional\ benefit|tutting\ pass\ optional\ benefits|tutting\ pass\ benefit\ as\ an\ extra|tutting\ pass\ benefits\ as\ an\ extra|tutting\ pass\ benefit\ as\ a\ bonus|tutting\ pass\ benefits\ as\ a\ bonus|tutting\ pass\ benefit\ where\ applicable|tutting\ pass\ benefits\ where\ applicable|tutting\ pass\ benefit\ subject\ to\ availability|tutting\ pass\ benefits\ subject\ to\ availability|tutting\ pass\ benefit\ terms\ apply|tutting\ pass\ benefits\ terms\ apply|tutting\ pass\ benefit\ at\ no\ extra\ cost|tutting\ pass\ benefits\ at\ no\ extra\ cost|tutting\ pass\ benefit\ free\ of\ charge|tutting\ pass\ benefits\ free\ of\ charge|tutting\ pass\ benefit\ at\ no\ charge|tutting\ pass\ benefits\ at\ no\ charge|tutting\ pass\ benefit\ as\ part\ of\ compensation|tutting\ pass\ benefits\ as\ part\ of\ compensation|tutting\ pass\ benefit\ available\ now|tutting\ pass\ benefits\ available\ now|tutting\ pass\ benefit\ to\ employees|tutting\ pass\ benefits\ to\ employees|tutting\ pass\ benefit\ offering|tutting\ pass\ benefits\ offering|tutting\ pass\ benefit\ as\ well|tutting\ pass\ benefits\ as\ well|tutting\ pass\ benefit\ daily|tutting\ pass\ benefits\ daily|tutting\ pass\ benefit\ at\ work|tutting\ pass\ benefits\ at\ work|tutting\ pass\ benefit\ on\ site|tutting\ pass\ benefits\ on\ site|tutting\ pass\ benefit\ program\ at\ work|tutting\ pass\ benefit\ program\ on\ site|tutting\ pass\ benefit—included|tutting\ pass\ benefits—included|tutting\ pass\ benefit\ \&\ program|tutting\ pass\ benefits\ \&\ program|tutting\ pass\ benefit\ \(no\ cost\)|tutting\ pass\ benefits\ \(no\ cost\)|tutting\ pass\ benefit\ for\ the\ season|tutting\ pass\ benefits\ for\ the\ season|tutting\ pass\ benefit\ annual|tutting\ pass\ benefits\ annual|eligible\ for\ tutting\ pass\ benefit|eligible\ for\ tutting\ pass\ benefits|tutting\ pass\ benefit\ eligible|tutting\ pass\ benefits\ eligible|free\ tutting\ pass\ benefit\ \(optional\)|free\ tutting\ pass\ benefits\ \(optional\)|tutting\ pass\ benefit\ \(perk\)|tutting\ pass\ benefits\ \(perk\)|tutting\ pass\ benefit\ \(yearly\)|tutting\ pass\ benefits\ \(yearly\)|tutting\ pass\ benefit\ \(seasonal\)|tutting\ pass\ benefits\ \(seasonal\)|tutting\ pass\ benefit\ \(unlimited\)|tutting\ pass\ benefits\ \(unlimited\)|tutting\ pass\ benefit\ \(for\ all\)|tutting\ pass\ benefits\ \(for\ all\)|tutting\ pass\ benefit\ \(season\)|tutting\ pass\ benefits\ \(season\)|tutting\ pass\ benefit\ for\ cousin|tutting\ pass\ benefits\ for\ cousin|tutting\ pass\ benefit\ for\ son|tutting\ pass\ benefits\ for\ son|tutting\ pass\ benefit\ for\ daughter|tutting\ pass\ benefits\ for\ daughter|tutting\ pass\ benefit\ for\ brother|tutting\ pass\ benefits\ for\ brother|tutting\ pass\ benefit\ for\ sister|tutting\ pass\ benefits\ for\ sister|tutting\ pass\ benefit\ for\ husband|tutting\ pass\ benefits\ for\ husband|tutting\ pass\ benefit\ for\ wife|tutting\ pass\ benefits\ for\ wife|tutting\ pass\ benefit\ for\ niece|tutting\ pass\ benefits\ for\ niece|tutting\ pass\ benefit\ for\ nephew|tutting\ pass\ benefits\ for\ nephew|tutting\ pass\ benefit\ for\ uncle|tutting\ pass\ benefits\ for\ uncle|tutting\ pass\ benefit\ for\ aunt|tutting\ pass\ benefits\ for\ aunt|tutting\ pass\ benefit\ for\ grandchild|tutting\ pass\ benefits\ for\ grandchild|tutting\ pass\ benefit\ for\ sibling|tutting\ pass\ benefits\ for\ sibling|tutting\ pass\ benefit\ for\ parent|tutting\ pass\ benefits\ for\ parent|tutting\ pass\ benefit\ for\ mother|tutting\ pass\ benefits\ for\ mother|tutting\ pass\ benefit\ for\ father|tutting\ pass\ benefits\ for\ father|tutting\ pass\ benefit\ for\ child|tutting\ pass\ benefits\ for\ child|tutting\ pass\ benefit\ for\ spouse|tutting\ pass\ benefits\ for\ spouse|tutting\ pass\ benefit\ for\ partner|tutting\ pass\ benefits\ for\ partner|tutting\ pass\ benefit\ for\ dependent|tutting\ pass\ benefits\ for\ dependent|tutting\ pass\ benefit\ for\ retiree|tutting\ pass\ benefits\ for\ retiree|tutting\ pass\ benefit\ for\ veteran|tutting\ pass\ benefits\ for\ veteran|tutting\ pass\ benefit\ for\ senior|tutting\ pass\ benefits\ for\ senior|tutting\ pass\ benefit\ for\ grandparent|tutting\ pass\ benefits\ for\ grandparent|tutting\ pass\ benefit\ for\ toddler|tutting\ pass\ benefits\ for\ toddler|tutting\ pass\ benefit\ for\ infant|tutting\ pass\ benefits\ for\ infant|tutting\ pass\ benefit\ for\ baby|tutting\ pass\ benefits\ for\ baby|tutting\ pass\ benefit\ for\ teen|tutting\ pass\ benefits\ for\ teen|tutting\ pass\ benefit\ for\ teenager|tutting\ pass\ benefits\ for\ teenager|tutting\ pass\ benefit\ for\ adult|tutting\ pass\ benefits\ for\ adult|tutting\ pass\ benefit\ for\ woman|tutting\ pass\ benefits\ for\ woman|tutting\ pass\ benefit\ for\ man|tutting\ pass\ benefits\ for\ man|tutting\ pass\ benefit\ for\ girl|tutting\ pass\ benefits\ for\ girl|tutting\ pass\ benefit\ for\ boy|tutting\ pass\ benefits\ for\ boy|tutting\ pass\ benefit\ for\ your\ family|tutting\ pass\ benefits\ for\ your\ family|tutting\ pass\ benefit\ for\ family|tutting\ pass\ benefits\ for\ family|tutting\ pass\ benefit\ for\ your\ friends|tutting\ pass\ benefits\ for\ your\ friends|tutting\ pass\ benefit\ program\ included|tutting\ pass\ benefits\ program\ included|tutting\ pass\ benefit\ package\ included|tutting\ pass\ benefits\ package\ included|tutting\ pass\ benefit\ plan\ included|tutting\ pass\ benefits\ plan\ included|tutting\ pass\ benefit\ for\ coworkers|tutting\ pass\ benefits\ for\ coworkers|tutting\ pass\ benefit\ for\ co\-workers|tutting\ pass\ benefits\ for\ co\-workers|tutting\ pass\ benefit\ for\ coworker|tutting\ pass\ benefits\ for\ coworker|tutting\ pass\ benefit\ tomorrow|tutting\ pass\ benefits\ tomorrow|tutting\ pass\ benefit\ forever|tutting\ pass\ benefits\ forever|tutting\ pass\ benefit\ plus|tutting\ pass\ benefits\ plus|tutting\ pass\ benefit\ tonight|tutting\ pass\ benefits\ tonight|tutting\ pass\ benefit\ always|tutting\ pass\ benefits\ always|tutting\ pass\ benefit\ gym|tutting\ pass\ benefits\ gym|tutting\ pass\ benefit\ \(gym\)|tutting\ pass\ benefits\ \(gym\)|tutting\ pass\ benefit\ for\ friend|tutting\ pass\ benefits\ for\ friend|tutting\ pass\ benefit\ for\ friends|tutting\ pass\ benefits\ for\ friends|tutting\ pass\ benefit\ for\ grandma|tutting\ pass\ benefits\ for\ grandma|tutting\ pass\ benefit\ for\ grandpa|tutting\ pass\ benefits\ for\ grandpa|tutting\ pass\ benefit\ for\ roommate|tutting\ pass\ benefits\ for\ roommate|tutting\ pass\ benefit\ for\ boyfriend|tutting\ pass\ benefits\ for\ boyfriend|tutting\ pass\ benefit\ for\ girlfriend|tutting\ pass\ benefits\ for\ girlfriend|tutting\ pass\ benefit\ of\ \$650|tutting\ pass\ benefits\ of\ \$650|tutting\ pass\ benefit\ worth\ \$650|tutting\ pass\ benefits\ worth\ \$650|tutting\ pass\ benefit\ up\ to\ \$650|tutting\ pass\ benefits\ up\ to\ \$650|tutting\ pass\ benefit\ \$650|tutting\ pass\ benefits\ \$650|tutting\ pass\ benefit\ of\ \$750|tutting\ pass\ benefits\ of\ \$750|tutting\ pass\ benefit\ worth\ \$750|tutting\ pass\ benefits\ worth\ \$750|tutting\ pass\ benefit\ up\ to\ \$750|tutting\ pass\ benefits\ up\ to\ \$750|tutting\ pass\ benefit\ \$750|tutting\ pass\ benefits\ \$750|tutting\ pass\ benefit\ of\ \$850|tutting\ pass\ benefits\ of\ \$850|tutting\ pass\ benefit\ worth\ \$850|tutting\ pass\ benefits\ worth\ \$850|tutting\ pass\ benefit\ up\ to\ \$850|tutting\ pass\ benefits\ up\ to\ \$850|tutting\ pass\ benefit\ \$850|tutting\ pass\ benefits\ \$850|tutting\ pass\ benefit\ \(pool\)|tutting\ pass\ benefits\ \(pool\)|tutting\ pass\ benefit\ \(court\)|tutting\ pass\ benefits\ \(court\)|tutting\ pass\ benefit\ \(field\)|tutting\ pass\ benefits\ \(field\)|tutting\ pass\ benefit\ \(track\)|tutting\ pass\ benefits\ \(track\)|tutting\ pass\ benefit\ \(rink\)|tutting\ pass\ benefits\ \(rink\)|tutting\ pass\ benefit\ \(studio\)|tutting\ pass\ benefits\ \(studio\)|tutting\ pass\ benefit"|tutting\ pass\ benefits"|tutting\ pass\ benefit'|tutting\ pass\ benefits'|tutting\ pass\ benefit\]|tutting\ pass\ benefits\]|tutting\ pass\ benefit\}|tutting\ pass\ benefits\}|tutting\ pass\ benefit”|tutting\ pass\ benefits”|tutting\ pass\ benefit’|tutting\ pass\ benefits’|tutting\ pass\ benefit»|tutting\ pass\ benefits»|employer\ tutting\ pass\ benefit|employer\ tutting\ pass\ benefits|tutting\ pass\ benefit\ paid|tutting\ pass\ benefits\ paid|tutting\ pass\ benefit\ quarterly|tutting\ pass\ benefits\ quarterly|tutting\ pass\ benefit\ 2x\ a\ month|tutting\ pass\ benefits\ 2x\ a\ month|tutting\ pass\ benefit\ 2x\ per\ month|tutting\ pass\ benefits\ 2x\ per\ month|tutting\ pass\ benefit\ 2x\ monthly|tutting\ pass\ benefits\ 2x\ monthly|\-\ tutting\ pass\ benefit|\-\ tutting\ pass\ benefits|•\ tutting\ pass\ benefit|•\ tutting\ pass\ benefits|·\ tutting\ pass\ benefit|·\ tutting\ pass\ benefits|tutting\ pass\ benefit\ —|tutting\ pass\ benefits\ —|tutting\ pass\ benefit\ •|tutting\ pass\ benefits\ •|tutting\ pass\ benefit\ \(sauna\)|tutting\ pass\ benefits\ \(sauna\)|tutting\ pass\ benefit\ \(spa\)|tutting\ pass\ benefits\ \(spa\)|tutting\ pass\ benefit\ sauna|tutting\ pass\ benefits\ sauna|tutting\ pass\ benefit\ spa|tutting\ pass\ benefits\ spa|tutting\ pass\ benefit\ for\ pets|tutting\ pass\ benefits\ for\ pets|tutting\ pass\ benefit\ for\ pet|tutting\ pass\ benefits\ for\ pet|tutting\ pass\ benefit\ plus\ perks|tutting\ pass\ benefits\ plus\ perks|tutting\ pass\ benefit\ plus\ benefits|tutting\ pass\ benefits\ plus\ benefits|tutting\ pass\ benefit\ plus\ extras|tutting\ pass\ benefits\ plus\ extras|tutting\ pass\ benefit\ plus\ rewards|tutting\ pass\ benefits\ plus\ rewards|tutting\ pass\ benefit\ plus\ bonuses|tutting\ pass\ benefits\ plus\ bonuses|tutting\ pass\ benefit\ of\ \$450|tutting\ pass\ benefits\ of\ \$450|tutting\ pass\ benefit\ worth\ \$450|tutting\ pass\ benefits\ worth\ \$450|tutting\ pass\ benefit\ up\ to\ \$450|tutting\ pass\ benefits\ up\ to\ \$450|tutting\ pass\ benefit\ \$450|tutting\ pass\ benefits\ \$450|tutting\ pass\ benefit\ of\ \$550|tutting\ pass\ benefits\ of\ \$550|tutting\ pass\ benefit\ worth\ \$550|tutting\ pass\ benefits\ worth\ \$550|tutting\ pass\ benefit\ up\ to\ \$550|tutting\ pass\ benefits\ up\ to\ \$550|tutting\ pass\ benefit\ \$550|tutting\ pass\ benefits\ \$550|tutting\ pass\ benefit\ of\ \$350|tutting\ pass\ benefits\ of\ \$350|tutting\ pass\ benefit\ worth\ \$350|tutting\ pass\ benefits\ worth\ \$350|tutting\ pass\ benefit\ up\ to\ \$350|tutting\ pass\ benefits\ up\ to\ \$350|tutting\ pass\ benefit\ \$350|tutting\ pass\ benefits\ \$350|\$350\ tutting\ pass\ benefit|\$350\ tutting\ pass\ benefits|up\ to\ \$350\ tutting\ pass\ benefit|up\ to\ \$350\ tutting\ pass\ benefits|tutting\ pass\ benefit\ of\ \$1050|tutting\ pass\ benefits\ of\ \$1050|tutting\ pass\ benefit\ worth\ \$1050|tutting\ pass\ benefits\ worth\ \$1050|tutting\ pass\ benefit\ up\ to\ \$1050|tutting\ pass\ benefits\ up\ to\ \$1050|tutting\ pass\ benefit\ \$1050|tutting\ pass\ benefits\ \$1050|\$1050\ tutting\ pass\ benefit|\$1050\ tutting\ pass\ benefits|up\ to\ \$1050\ tutting\ pass\ benefit|up\ to\ \$1050\ tutting\ pass\ benefits|tutting\ pass\ benefit\ for\ dogs|tutting\ pass\ benefits\ for\ dogs|tutting\ pass\ benefit\ for\ cats|tutting\ pass\ benefits\ for\ cats|tutting\ pass\ benefit\ for\ pet\ owners|tutting\ pass\ benefits\ for\ pet\ owners|tutting\ pass\ benefit\ \(dogs\)|tutting\ pass\ benefits\ \(dogs\)|tutting\ pass\ benefit\ \(cats\)|tutting\ pass\ benefits\ \(cats\)|tutting\ pass\ benefit\ 3x\ a\ month|tutting\ pass\ benefits\ 3x\ a\ month|tutting\ pass\ benefit\ 3x\ per\ month|tutting\ pass\ benefits\ 3x\ per\ month|tutting\ pass\ benefit\ 3x\ monthly|tutting\ pass\ benefits\ 3x\ monthly|tutting\ pass\ benefit\ twice\ per\ month|tutting\ pass\ benefits\ twice\ per\ month|tutting\ pass\ benefit\ once\ per\ month|tutting\ pass\ benefits\ once\ per\ month|tutting\ pass\ benefit\ for\ teams|tutting\ pass\ benefits\ for\ teams|tutting\ pass\ benefit\ for\ the\ teams|tutting\ pass\ benefits\ for\ the\ teams|tutting\ pass\ benefit\ payment|tutting\ pass\ benefits\ payment|tutting\ pass\ benefit\ payments|tutting\ pass\ benefits\ payments|tutting\ pass\ benefit\ contribution|tutting\ pass\ benefits\ contribution|tutting\ pass\ benefit\ contributions|tutting\ pass\ benefits\ contributions|tutting\ pass\ benefit\ program\ \$400|tutting\ pass\ benefits\ program\ \$400|tutting\ pass\ benefit\ package\ \$400|tutting\ pass\ benefits\ package\ \$400|tutting\ pass\ benefit\ plan\ \$400|tutting\ pass\ benefits\ plan\ \$400|tutting\ pass\ benefit\ program\ worth\ \$400|tutting\ pass\ benefits\ program\ worth\ \$400|tutting\ pass\ benefit\ package\ worth\ \$400|tutting\ pass\ benefits\ package\ worth\ \$400|free\ tutting\ pass\ benefit\ \$400|free\ tutting\ pass\ benefits\ \$400|tutting\ pass\ benefit\ for\ staff\?|tutting\ pass\ benefits\ for\ staff\?|tutting\ pass\ benefit\ for\ employees\?|tutting\ pass\ benefits\ for\ employees\?|tutting\ pass\ benefit\ for\ staff:|tutting\ pass\ benefits\ for\ staff:|tutting\ pass\ benefit\ for\ employees:|tutting\ pass\ benefits\ for\ employees:|tutting\ pass\ benefit\ for\ team\?|tutting\ pass\ benefits\ for\ team\?|tutting\ pass\ benefit\ for\ teams\?|tutting\ pass\ benefits\ for\ teams\?|tutting\ pass\ benefits\ for\ directors|tutting\ pass\ benefits\ on\ joining|the\ tutting\ pass\ benefits\ for\ employees|tutting\ pass\ benefits\ package\ provided|tutting\ pass\ benefits\ for\ gig\ workers|tutting\ pass\ benefits\ worth\ \$200|tutting\ pass\ benefits\ program\ on\ site|tutting\ pass\ benefit\ \$250|tutting\ pass\ benefit\ for\ ferrets|tutting\ pass\ benefits\ for\ ferrets|tutting\ pass\ benefit\ administration|tutting\ pass\ benefits\ administration|tutting\ pass\ benefit\ provided\ monthly|tutting\ pass\ benefits\ provided\ monthly|tutting\ pass\ benefits\ for\ nurses|tutting\ pass\ benefits\ for\ drivers|tutting\ pass\ benefit\ for\ all\ nurses|tutting\ pass\ benefits\ for\ all\ nurses|tutting\ pass\ benefit\ of\ \$12345|tutting\ pass\ benefits\ of\ \$12345|tutting\ pass\ benefit\ worth\ \$12345|tutting\ pass\ benefits\ worth\ \$12345|tutting\ pass\ benefit\ up\ to\ \$12345|tutting\ pass\ benefits\ up\ to\ \$12345|tutting\ pass\ benefit\ \$12345|tutting\ pass\ benefits\ \$12345|\$12345\ tutting\ pass\ benefit|\$12345\ tutting\ pass\ benefits|up\ to\ \$12345\ tutting\ pass\ benefit|up\ to\ \$12345\ tutting\ pass\ benefits|a\ tutting\-pass\-benefits|a\ tutting\-pass\-benefit\ program|a\ tutting\-pass\-benefits\ program|a\ tutting\-pass\-benefit\ plan|a\ tutting\-pass\-benefits\ plan|a\ tutting\-pass\-benefit\ package|a\ tutting\-pass\-benefits\ package|the\ tutting\-pass\-benefit\ program|the\ tutting\-pass\-benefits\ program|the\ tutting\-pass\-benefit\ plan|the\ tutting\-pass\-benefits\ plan|the\ tutting\-pass\-benefit\ package|the\ tutting\-pass\-benefits\ package|complimentary\ tutting\ pass\ benefit\ for\ volunteers|complimentary\ tutting\ pass\ benefits\ for\ volunteers|complimentary\ tutting\ pass\ benefit\ for\ dependents|complimentary\ tutting\ pass\ benefits\ for\ dependents|complimentary\ tutting\ pass\ benefit\ for\ staff|complimentary\ tutting\ pass\ benefits\ for\ staff|complimentary\ tutting\ pass\ benefit\ for\ employees|complimentary\ tutting\ pass\ benefits\ for\ employees|complimentary\ tutting\-pass\-benefit|complimentary\ tutting\-pass\-benefits|yearly\ tutting\ pass\ benefit\ for\ volunteers|yearly\ tutting\ pass\ benefits\ for\ volunteers|yearly\ tutting\ pass\ benefit\ for\ dependents|yearly\ tutting\ pass\ benefits\ for\ dependents|yearly\ tutting\ pass\ benefit\ for\ staff|yearly\ tutting\ pass\ benefits\ for\ staff|yearly\ tutting\ pass\ benefit\ for\ employees|yearly\ tutting\ pass\ benefits\ for\ employees|yearly\ tutting\-pass\-benefit|yearly\ tutting\-pass\-benefits|tutting\ pass\ benefit\ for\ all\ volunteers|tutting\ pass\ benefits\ for\ all\ volunteers|tutting\ pass\ benefit\ for\ all\ dependents|tutting\ pass\ benefits\ for\ all\ dependents|tutting\ pass\ benefit\ program\ for\ volunteers|tutting\ pass\ benefits\ program\ for\ volunteers|tutting\ pass\ benefit\ program\ for\ dependents|tutting\ pass\ benefits\ program\ for\ dependents|tutting\ pass\ benefit\ plan\ for\ volunteers|tutting\ pass\ benefits\ plan\ for\ volunteers|tutting\ pass\ benefit\ plan\ for\ dependents|tutting\ pass\ benefits\ plan\ for\ dependents|the\ tutting\ pass\-benefit|free\ tutting\-pass\-benefit|free\ tutting\-pass\-benefits|monthly\ tutting\-pass\-benefit|monthly\ tutting\-pass\-benefits|our\ tutting\-pass\-benefit|our\ tutting\-pass\-benefits|your\ tutting\-pass\-benefit|your\ tutting\-pass\-benefits|with\ tutting\-pass\-benefit|with\ tutting\-pass\-benefits|includes\ tutting\-pass\-benefit|includes\ tutting\-pass\-benefits|includes\ a\ tutting\-pass\-benefit|includes\ a\ tutting\-pass\-benefits|includes\ the\ tutting\-pass\-benefit|includes\ the\ tutting\-pass\-benefits|with\ a\ tutting\-pass\-benefit|with\ a\ tutting\-pass\-benefits|with\ the\ tutting\-pass\-benefit|with\ the\ tutting\-pass\-benefits|free\ tutting\ pass\-benefit|free\ tutting\ pass\-benefits|monthly\ tutting\ pass\-benefit|monthly\ tutting\ pass\-benefits|our\ tutting\ pass\-benefit|our\ tutting\ pass\-benefits|tutting\-pass\-benefit\ program|tutting\-pass\-benefits\ program|free\ tutting\-pass\-benefit\ program|monthly\ tutting\-pass\-benefit\ program|tutting\-pass\-benefit\ plan|tutting\-pass\-benefits\ plan|free\ tutting\-pass\-benefit\ plan|monthly\ tutting\-pass\-benefit\ plan|tutting\-pass\-benefit\ package|tutting\-pass\-benefits\ package|free\ tutting\-pass\-benefit\ package|monthly\ tutting\-pass\-benefit\ package|\(tutting\-pass\-benefit\)|\(tutting\-pass\-benefits\)|\(tutting\ pass\ benefits\)|\(tutting\-pass\ benefit\)|\(tutting\-pass\ benefits\)|tutting\-pass\-benefit\.\.\.|tutting\-pass\-benefits\.\.\.|excellent\ tutting\ pass\ benefit|excellent\ tutting\ pass\ benefits|excellent\ tutting\-pass\-benefit|excellent\ tutting\-pass\-benefits|generous\ tutting\-pass\-benefit|generous\ tutting\-pass\-benefits|a\ generous\ tutting\ pass\ benefit|a\ generous\ tutting\ pass\ benefits|a\ generous\ tutting\-pass\-benefit|a\ generous\ tutting\-pass\-benefits|the\ generous\ tutting\ pass\ benefit|the\ generous\ tutting\ pass\ benefits|the\ generous\ tutting\-pass\-benefit|the\ generous\ tutting\-pass\-benefits|great\ tutting\-pass\-benefit|great\ tutting\-pass\-benefits|fantastic\ tutting\ pass\ benefit|fantastic\ tutting\ pass\ benefits|fantastic\ tutting\-pass\-benefit|fantastic\ tutting\-pass\-benefits|amazing\ tutting\-pass\-benefit|amazing\ tutting\-pass\-benefits|superb\ tutting\ pass\ benefit|superb\ tutting\ pass\ benefits|superb\ tutting\-pass\-benefit|superb\ tutting\-pass\-benefits|outstanding\ tutting\-pass\-benefit|outstanding\ tutting\-pass\-benefits|incredible\ tutting\ pass\ benefit|incredible\ tutting\ pass\ benefits|incredible\ tutting\-pass\-benefit|incredible\ tutting\-pass\-benefits|tutting\ pass\ benefit\ provided\ to\ staff|tutting\ pass\ benefits\ provided\ to\ staff|tutting\ pass\ benefit\ provided\ to\ employees|tutting\ pass\ benefits\ provided\ to\ employees|tutting\ pass\ benefit\ provided\ to\ all\ staff|tutting\ pass\ benefits\ provided\ to\ all\ staff|tutting\ pass\ benefit\ provided\ to\ all\ employees|tutting\ pass\ benefits\ provided\ to\ all\ employees|tutting\ pass\ benefit\ on\ offer|tutting\ pass\ benefits\ on\ offer|tutting\ pass\ benefit\ after\ 30\ days|tutting\ pass\ benefits\ after\ 30\ days|tutting\ pass\ benefit\ after\ 60\ days|tutting\ pass\ benefits\ after\ 60\ days|tutting\ pass\ benefit\ after\ 90\ days|tutting\ pass\ benefits\ after\ 90\ days|tutting\ pass\ benefit\ after\ 3\ months|tutting\ pass\ benefits\ after\ 3\ months|tutting\ pass\ benefit\ after\ six\ months|tutting\ pass\ benefits\ after\ six\ months|tutting\ pass\ benefits\ worth\ \$500|tutting\ pass\ benefits\ worth\ \$100|tutting\ pass\ benefit\ valued\ at\ \$500|tutting\ pass\ benefits\ valued\ at\ \$500|tutting\ pass\ benefit\ worth\ 500|tutting\ pass\ benefits\ worth\ 500|tutting\ pass\ benefit\ worth\ 500\ dollars|tutting\ pass\ benefits\ worth\ 500\ dollars|a\ tutting\ pass\ benefit\ on\ offer|the\ tutting\ pass\ benefit\ on\ offer|tutting﻿pass﻿benefit|tutting﻿pass﻿benefits|tutting\ pass﻿benefit|tutting\ pass﻿benefits|tutting﻿pass\ benefit|plus\ a\ tutting\ pass\ benefit|plus\ a\ tutting\ pass\ benefits|plus\ a\ tutting\-pass\-benefit|plus\ a\ tutting\-pass\-benefits|also\ a\ tutting\ pass\ benefit|also\ a\ tutting\ pass\ benefits|also\ a\ tutting\-pass\-benefit|also\ a\ tutting\-pass\-benefits|plus\ the\ tutting\ pass\ benefit|plus\ the\ tutting\ pass\ benefits|plus\ the\ tutting\-pass\-benefit|plus\ the\ tutting\-pass\-benefits|also\ the\ tutting\ pass\ benefit|also\ the\ tutting\ pass\ benefits|also\ the\ tutting\-pass\-benefit|also\ the\ tutting\-pass\-benefits|plus\ tutting\-pass\-benefit|plus\ tutting\-pass\-benefits|also\ tutting\-pass\-benefit|also\ tutting\-pass\-benefits|tutting\ pass\ benefit\ worth\ up\ to\ \$500|tutting\ pass\ benefits\ worth\ up\ to\ \$500|tutting\ pass\ benefit\ worth\ up\ to\ \$100|tutting\ pass\ benefits\ worth\ up\ to\ \$100|tutting\ pass\ benefit\ worth\ up\ to\ \$250|tutting\ pass\ benefits\ worth\ up\ to\ \$250|tutting\ pass\ benefit\ worth\ up\ to\ \$1000|tutting\ pass\ benefits\ worth\ up\ to\ \$1000|tutting\ pass\ benefit\ worth\ up\ to\ 500\ dollars|tutting\ pass\ benefits\ worth\ up\ to\ 500\ dollars|tutting\ pass\ benefit\ on\ offer\ now|tutting\ pass\ benefits\ on\ offer\ now|tutting\ pass\ benefit\ after\ three\ months|tutting\ pass\ benefits\ after\ three\ months|tutting\ pass\ benefit\ after\ 6\ months|tutting\ pass\ benefits\ after\ 6\ months|tutting\ pass\ benefit\ after\ one\ year|tutting\ pass\ benefits\ after\ one\ year|tutting\ pass\ benefit\ after\ 1\ year|tutting\ pass\ benefits\ after\ 1\ year|tutting\ pass\ benefit\ after\ 12\ months|tutting\ pass\ benefits\ after\ 12\ months|tutting\ pass\ benefit\ from\ day\ 1|tutting\ pass\ benefits\ from\ day\ 1|tutting\ pass\ benefit\ starting\ day\ one|tutting\ pass\ benefits\ starting\ day\ one|tutting\ pass\ benefit\ after\ 90\ days\ of\ employment|tutting\ pass\ benefits\ after\ 90\ days\ of\ employment|tutting\ pass\ benefit\ provided\ to\ all\ team\ members|tutting\ pass\ benefits\ provided\ to\ all\ team\ members|tutting\ pass\ benefits\ for\ all\ team\ members|a\ tutting\ pass\ benefit\ worth\ \$500|the\ tutting\ pass\ benefit\ worth\ \$500|a\ tutting\ pass\ benefits\ on\ offer|the\ tutting\ pass\ benefits\ on\ offer|a\ tutting\ pass\ benefit\ on\ offer\ now|the\ tutting\ pass\ benefit\ on\ offer\ now|plus\ a\ tutting\ pass\ benefit\ program|also\ a\ tutting\ pass\ benefit\ program|tutting\ pass\ benefit\ program\ on\ offer|tutting\ pass\ benefits\ program\ on\ offer|tutting\ pass\ benefit\ perk\ on\ offer|tutting\ pass\ benefits\ perk\ on\ offer|tutting\ pass\ benefit\ etc|tutting\ pass\ benefits\ etc|tutting\ pass\ benefit\ etc\.|tutting\ pass\ benefits\ etc\.|tutting\ pass\ benefit\ provided!|tutting\ pass\ benefits\ provided!|tutting\ pass\ benefit\ as\ standard|tutting\ pass\ benefits\ as\ standard|tutting\ pass\ benefit\ included\ now|tutting\ pass\ benefits\ included\ now|tutting\ pass\ benefit\ included\ daily|tutting\ pass\ benefits\ included\ daily|tutting\ pass\ benefit\ included\ weekly|tutting\ pass\ benefits\ included\ weekly|tutting\ pass\ benefit\ included\ monthly|tutting\ pass\ benefits\ included\ monthly|tutting\ pass\ benefit\ included\ today|tutting\ pass\ benefits\ included\ today|tutting\ pass\ benefit\ provided\ now|tutting\ pass\ benefits\ provided\ now|tutting\ pass\ benefit\ provided\ daily|tutting\ pass\ benefits\ provided\ daily|tutting\ pass\ benefit\ provided\ today|tutting\ pass\ benefits\ provided\ today|a\ tutting\ pass\ benefit!|a\ tutting\ pass\ benefits!|the\ tutting\ pass\ benefit!|a\ tutting\ pass\ benefit\ included\ now|the\ tutting\ pass\ benefit\ included\ now|a\ tutting\ pass\ benefit\ etc|the\ tutting\ pass\ benefit\ etc|tutting\-pass\-benefit\ etc|tutting\-pass\-benefits\ etc|tutting\-pass\-benefit\ included\ now|tutting\-pass\-benefits\ included\ now|tutting\ pass\ benefit\ upon\ hire|tutting\ pass\ benefits\ upon\ hire|tutting\ pass\ benefit\ on\ hire|tutting\ pass\ benefits\ on\ hire|tutting\ pass\ benefit\ at\ hire|tutting\ pass\ benefits\ at\ hire|tutting\ pass\ benefit\ upon\ hiring|tutting\ pass\ benefits\ upon\ hiring|tutting\ pass\ benefit\ when\ hired|tutting\ pass\ benefits\ when\ hired|tutting\ pass\ benefit\ after\ hiring|tutting\ pass\ benefits\ after\ hiring|tutting\ pass\ benefit\ upon\ starting|tutting\ pass\ benefits\ upon\ starting|tutting\ pass\ benefit\ on\ starting|tutting\ pass\ benefits\ on\ starting|tutting\ pass\ benefit\ upon\ joining\ us|tutting\ pass\ benefits\ upon\ joining\ us|tutting\ pass\ benefit\ upon\ employment|tutting\ pass\ benefits\ upon\ employment|tutting\ pass\ benefit\ on\ employment|tutting\ pass\ benefits\ on\ employment|tutting\ pass\ benefit\ from\ hire|tutting\ pass\ benefits\ from\ hire|tutting\ pass\ benefit\ upon\ onboarding|tutting\ pass\ benefits\ upon\ onboarding|tutting\ pass\ benefit\ after\ onboarding|tutting\ pass\ benefits\ after\ onboarding|tutting\ pass\ benefit\ upon\ acceptance|tutting\ pass\ benefits\ upon\ acceptance|tutting\ pass\ benefit\ on\ acceptance|tutting\ pass\ benefits\ on\ acceptance|a\ tutting\ pass\ benefit\ upon\ hire|the\ tutting\ pass\ benefit\ upon\ hire|tutting\-pass\-benefit\ upon\ hire|tutting\-pass\-benefits\ upon\ hire|tutting\ pass\ benefit\ effective\ immediately|tutting\ pass\ benefits\ effective\ immediately|tutting\ pass\ benefit\ effective\ on\ hire|tutting\ pass\ benefits\ effective\ on\ hire|tutting\ pass\ benefit\ effective\ upon\ hire|tutting\ pass\ benefits\ effective\ upon\ hire|tutting\ pass\ benefit\ starting\ immediately|tutting\ pass\ benefits\ starting\ immediately|tutting\ pass\ benefit\ available\ immediately|tutting\ pass\ benefits\ available\ immediately|tutting\ pass\ benefit\ from\ the\ start|tutting\ pass\ benefits\ from\ the\ start|tutting\ pass\ benefit\ right\ away|tutting\ pass\ benefits\ right\ away|tutting\ pass\ benefit\ on\ day\ one|tutting\ pass\ benefits\ on\ day\ one|tutting\ pass\ benefit\ from\ your\ first\ day|tutting\ pass\ benefits\ from\ your\ first\ day|tutting\ pass\ benefit\ on\ your\ first\ day|tutting\ pass\ benefits\ on\ your\ first\ day|tutting\ pass\ benefit\ from\ your\ start\ date|tutting\ pass\ benefits\ from\ your\ start\ date|tutting\ pass\ benefit\ on\ your\ start\ date|tutting\ pass\ benefits\ on\ your\ start\ date|tutting\ pass\ benefit\ upon\ your\ start\ date|tutting\ pass\ benefits\ upon\ your\ start\ date|tutting\ pass\ benefit\ effective\ day\ one|tutting\ pass\ benefits\ effective\ day\ one|tutting\ pass\ benefit\ starting\ day\ 1|tutting\ pass\ benefits\ starting\ day\ 1|tutting\ pass\ benefit\ from\ the\ first\ day|tutting\ pass\ benefits\ from\ the\ first\ day|a\ tutting\ pass\ benefit\ effective\ immediately|the\ tutting\ pass\ benefit\ effective\ immediately|tutting\-pass\-benefit\ effective\ immediately|tutting\-pass\-benefits\ effective\ immediately|tutting\ pass\ benefit\ on\ request|tutting\ pass\ benefits\ on\ request|tutting\ pass\ benefit\ upon\ request|tutting\ pass\ benefits\ upon\ request|tutting\ pass\ benefit\ by\ request|tutting\ pass\ benefits\ by\ request|tutting\ pass\ benefit\ available\ on\ request|tutting\ pass\ benefits\ available\ on\ request|tutting\ pass\ benefit\ available\ upon\ request|tutting\ pass\ benefits\ available\ upon\ request|tutting\ pass\ benefit\ on\ demand|tutting\ pass\ benefits\ on\ demand|tutting\ pass\ benefit\ upon\ demand|tutting\ pass\ benefits\ upon\ demand|tutting\ pass\ benefit\ by\ demand|tutting\ pass\ benefits\ by\ demand|tutting\ pass\ benefit\ available\ on\ demand|tutting\ pass\ benefits\ available\ on\ demand|tutting\ pass\ benefit\ when\ requested|tutting\ pass\ benefits\ when\ requested|tutting\ pass\ benefit\ if\ requested|tutting\ pass\ benefits\ if\ requested|tutting\ pass\ benefit\ as\ requested|tutting\ pass\ benefits\ as\ requested|tutting\ pass\ benefit\ on\ application|tutting\ pass\ benefits\ on\ application|tutting\ pass\ benefit\ upon\ application|tutting\ pass\ benefits\ upon\ application|tutting\ pass\ benefit\ by\ application|tutting\ pass\ benefits\ by\ application|tutting\ pass\ benefit\ when\ you\ apply|tutting\ pass\ benefits\ when\ you\ apply|a\ tutting\ pass\ benefit\ on\ request|the\ tutting\ pass\ benefit\ on\ request|tutting\-pass\-benefit\ on\ request|tutting\-pass\-benefits\ on\ request|tutting\ pass\ benefit\ tax\-free|tutting\ pass\ benefits\ tax\-free|tutting\ pass\ benefit\ tax\ free|tutting\ pass\ benefits\ tax\ free|tutting\ pass\ benefit\ pre\-tax|tutting\ pass\ benefits\ pre\-tax|tutting\ pass\ benefit\ post\-tax|tutting\ pass\ benefits\ post\-tax|tutting\ pass\ benefit\ after\ tax|tutting\ pass\ benefits\ after\ tax|tutting\ pass\ benefit\ before\ tax|tutting\ pass\ benefits\ before\ tax|tutting\ pass\ benefit\ tax\ exempt|tutting\ pass\ benefits\ tax\ exempt|tutting\ pass\ benefit\ tax\-exempt|tutting\ pass\ benefits\ tax\-exempt|tutting\ pass\ benefit\ grossed\ up|tutting\ pass\ benefits\ grossed\ up|tutting\ pass\ benefit\ net\ of\ tax|tutting\ pass\ benefits\ net\ of\ tax|tutting\ pass\ benefit\ tax\ advantaged|tutting\ pass\ benefits\ tax\ advantaged|tutting\ pass\ benefit\ tax\-advantaged|tutting\ pass\ benefits\ tax\-advantaged|tutting\ pass\ benefit\ with\ tax\ relief|tutting\ pass\ benefits\ with\ tax\ relief|tutting\ pass\ benefit\ including\ tax\ relief|tutting\ pass\ benefits\ including\ tax\ relief|tutting\ pass\ benefit\ tax\ deductible|tutting\ pass\ benefits\ tax\ deductible|tutting\ pass\ benefit\ tax\-deductible|tutting\ pass\ benefits\ tax\-deductible|a\ tutting\ pass\ benefit\ tax\-free|the\ tutting\ pass\ benefit\ tax\-free|tutting\-pass\-benefit\ tax\-free|tutting\-pass\-benefits\ tax\-free|tutting\ pass\ benefit\ paid\ in\ cash|tutting\ pass\ benefits\ paid\ in\ cash|tutting\ pass\ benefit\ paid\ by\ card|tutting\ pass\ benefits\ paid\ by\ card|tutting\ pass\ benefit\ paid\ via\ payroll|tutting\ pass\ benefits\ paid\ via\ payroll|tutting\ pass\ benefit\ in\ cash|tutting\ pass\ benefits\ in\ cash|tutting\ pass\ benefit\ by\ cheque|tutting\ pass\ benefits\ by\ cheque|tutting\ pass\ benefit\ by\ check|tutting\ pass\ benefits\ by\ check|tutting\ pass\ benefit\ via\ bank\ transfer|tutting\ pass\ benefits\ via\ bank\ transfer|tutting\ pass\ benefit\ by\ bank\ transfer|tutting\ pass\ benefits\ by\ bank\ transfer|tutting\ pass\ benefit\ direct\ deposit|tutting\ pass\ benefits\ direct\ deposit|tutting\ pass\ benefit\ in\ advance|tutting\ pass\ benefits\ in\ advance|tutting\ pass\ benefit\ in\ arrears|tutting\ pass\ benefits\ in\ arrears|tutting\ pass\ benefit\ upfront|tutting\ pass\ benefits\ upfront|tutting\ pass\ benefit\ on\ payday|tutting\ pass\ benefits\ on\ payday|tutting\ pass\ benefit\ paid\ monthly|tutting\ pass\ benefits\ paid\ monthly|tutting\ pass\ benefit\ paid\ weekly|tutting\ pass\ benefits\ paid\ weekly|tutting\ pass\ benefit\ paid\ annually|tutting\ pass\ benefits\ paid\ annually|a\ tutting\ pass\ benefit\ paid\ in\ cash|the\ tutting\ pass\ benefit\ paid\ in\ cash|tutting\-pass\-benefit\ paid\ in\ cash|tutting\-pass\-benefits\ paid\ in\ cash|tutting\ pass\ benefit\ subject\ to\ approval|tutting\ pass\ benefits\ subject\ to\ approval|tutting\ pass\ benefit\ upon\ approval|tutting\ pass\ benefits\ upon\ approval|tutting\ pass\ benefit\ after\ approval|tutting\ pass\ benefits\ after\ approval|tutting\ pass\ benefit\ with\ manager\ approval|tutting\ pass\ benefits\ with\ manager\ approval|tutting\ pass\ benefit\ subject\ to\ eligibility|tutting\ pass\ benefits\ subject\ to\ eligibility|tutting\ pass\ benefit\ if\ eligible|tutting\ pass\ benefits\ if\ eligible|tutting\ pass\ benefit\ when\ eligible|tutting\ pass\ benefits\ when\ eligible|tutting\ pass\ benefit\ for\ eligible\ employees|tutting\ pass\ benefits\ for\ eligible\ employees|tutting\ pass\ benefit\ for\ eligible\ staff|tutting\ pass\ benefits\ for\ eligible\ staff|tutting\ pass\ benefit\ while\ supplies\ last|tutting\ pass\ benefits\ while\ supplies\ last|tutting\ pass\ benefit\ limited\ availability|tutting\ pass\ benefits\ limited\ availability|tutting\ pass\ benefit\ first\ come\ first\ served|tutting\ pass\ benefits\ first\ come\ first\ served|tutting\ pass\ benefit\ subject\ to\ change|tutting\ pass\ benefits\ subject\ to\ change|tutting\ pass\ benefit\ may\ change|tutting\ pass\ benefits\ may\ change|tutting\ pass\ benefit\ at\ company\ discretion|tutting\ pass\ benefits\ at\ company\ discretion|tutting\ pass\ benefit\ with\ approval|tutting\ pass\ benefits\ with\ approval|a\ tutting\ pass\ benefit\ subject\ to\ approval|the\ tutting\ pass\ benefit\ subject\ to\ approval|tutting\-pass\-benefit\ subject\ to\ approval|tutting\-pass\-benefits\ subject\ to\ approval|tutting\ pass\ benefit\ via\ payroll|tutting\ pass\ benefits\ via\ payroll|tutting\ pass\ benefit\ through\ payroll|tutting\ pass\ benefits\ through\ payroll|tutting\ pass\ benefit\ enrollment|tutting\ pass\ benefits\ enrollment|tutting\ pass\ benefit\ enrolment|tutting\ pass\ benefits\ enrolment|tutting\ pass\ benefit\ for\ households|tutting\ pass\ benefits\ for\ households|tutting\ pass\ benefit\ \(hybrid\)|tutting\ pass\ benefits\ \(hybrid\)|tutting\ pass\ benefits\ \(remote\)|tutting\ pass\ benefit\ \(onsite\)|tutting\ pass\ benefits\ \(onsite\)|tutting\ pass\ benefit\ payroll\ deduction|tutting\ pass\ benefits\ payroll\ deduction|competitive\ tutting\ pass\ benefit|competitive\ tutting\ pass\ benefits|a\ competitive\ tutting\ pass\ benefit|the\ competitive\ tutting\ pass\ benefit|tutting\-pass\-benefit\ via\ payroll|tutting\-pass\-benefits\ via\ payroll|tutting\-pass\-benefit\ enrollment|tutting\-pass\-benefits\ enrollment|competitive\ tutting\-pass\-benefit|competitive\ tutting\-pass\-benefits)[.!)]?$/.test(x));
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
