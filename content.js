let stopRequested = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = (root, selectors) => {
  for (const selector of selectors) {
    const value = root?.querySelector(selector)?.innerText?.trim();
    if (value) return value;
  }
  return "";
};
// The search-results layout keeps a card's job ID only in componentkey="job-card-component-ref-<id>".
const jobIdFrom = value => String(value || "").match(/(?:currentJobId=|jobs\/view\/|jobPosting:|job-card-component-ref-)(\d+)/)?.[1] || "";
const postedAgeHours = value => {
  const s = String(value || "").toLowerCase();
  if (/just now|minute/.test(s)) return (Number(s.match(/\d+/)?.[0] || 0) || 1) / 60;
  if (/hour/.test(s)) return Number(s.match(/\d+/)?.[0] || 0);
  if (/day/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 24;
  if (/week/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 168;
  if (/month/.test(s)) return Number(s.match(/\d+/)?.[0] || 0) * 720;
  return null;
};
// buildSearchUrl comes from shared.js (loaded before this file in manifest.json)

const LEGACY_CARD_SELECTORS = ["li[data-occludable-job-id]", "[data-job-id]", ".jobs-search-results__list-item", ".scaffold-layout__list-item"];
// Elements that can carry a job ID in LinkedIn's markup, old or new.
const JOB_ID_CARRIERS = "a[href*='/jobs/view/'], a[href*='currentJobId='], [data-occludable-job-id], [data-job-id], " +
  "[data-entity-urn*='jobPosting:'], [componentkey*='jobPosting'], [data-urn*='jobPosting:'], [componentkey^='job-card-component-ref-']";

// The job ID an element names in one of its own attributes.
function ownJobId(element) {
  if (element.dataset?.occludableJobId) return String(element.dataset.occludableJobId);
  if (element.dataset?.jobId) return String(element.dataset.jobId);
  for (const name of ["href", "data-entity-urn", "componentkey", "data-urn"]) {
    const id = jobIdFrom(element.getAttribute?.(name));
    if (id) return id;
  }
  return "";
}

function cardJobId(card) {
  if (!card) return "";
  const own = ownJobId(card);
  if (own) return own;
  for (const element of card.querySelectorAll(JOB_ID_CARRIERS)) {
    const id = ownJobId(element);
    if (id) return id;
  }
  return "";
}

function legacyCards() {
  return [...new Set(LEGACY_CARD_SELECTORS.flatMap(s => [...document.querySelectorAll(s)]))];
}

// The newer /jobs/search-results/ layout has no stable class names. Each card is found from the job
// ID it links to: the widest element holding that one job only. The result list is the parent
// holding the most such cards, which leaves out the detail pane and its few "similar jobs".
// Any attribute naming a job: covers markup that keeps the ID in an attribute this file does not know.
function anyAttributeJobId(element) {
  for (const attribute of element.attributes || []) {
    const id = jobIdFrom(attribute.value);
    if (id) return id;
  }
  return "";
}

function jobIdElements(elements, read) {
  const ids = new Map();
  for (const element of elements) {
    if (element.closest(`${DETAIL_SELECTOR}, ${APPLY_CONTAINER_SELECTOR}`)) continue;
    const id = read(element);
    if (id) ids.set(element, id);
  }
  return ids;
}

function cardsByJobId() {
  let ids = jobIdElements(document.querySelectorAll(JOB_ID_CARRIERS), ownJobId);
  if (new Set(ids.values()).size < 2) ids = jobIdElements(document.body?.querySelectorAll("*") || [], anyAttributeJobId);
  const idsIn = root => new Set([...ids].filter(([element]) => root.contains(element)).map(([, id]) => id));
  const lists = new Map();
  for (const [element, id] of ids) {
    let card = element;
    while (card.parentElement && card.parentElement !== document.body) {
      const inside = idsIn(card.parentElement);
      if (inside.size > 1 || !inside.has(id)) break;
      card = card.parentElement;
    }
    const parent = card.parentElement;
    if (!parent) continue;
    if (!lists.has(parent)) lists.set(parent, new Set());
    lists.get(parent).add(card);
  }
  const best = [...lists.values()].sort((a, b) => b.size - a.size)[0];
  return best && best.size > 1 ? [...best] : [];
}

function findCards() {
  const legacy = legacyCards().filter(card => cardJobId(card));
  return legacy.length ? legacy : cardsByJobId();
}

// Where a click opens the card's job: its link, or else its title, whose click reaches the card's
// handler. Never a button inside the card, which can be "Dismiss".
function cardClickTarget(card) {
  return card.querySelector("a[href*='/jobs/view/'], a[href*='currentJobId']") ||
    (card.matches?.("[role='button'], [role='link']") ? card : null) ||
    card.querySelector("[role='link'], [role='button']:not(button), strong, h3, p") || card;
}

// The element that scrolls the result list, so LinkedIn loads the rest of the page's jobs.
function resultsScrollPane() {
  const known = document.querySelector(".jobs-search-results-list") || document.querySelector(".scaffold-layout__list");
  if (known) return known;
  for (let element = findCards()[0]?.parentElement; element && element !== document.body; element = element.parentElement) {
    const overflow = window.getComputedStyle(element).overflowY;
    if (/(auto|scroll)/.test(overflow) && element.scrollHeight > element.clientHeight) return element;
  }
  return document.scrollingElement || document.documentElement;
}

async function waitForCards(timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout && !stopRequested) {
    const cards = findCards();
    if (cards.length) return cards;
    await sleep(400);
  }
  return [];
}

async function loadAllCards(maxJobs) {
  let last = 0;
  for (let stable = 0; stable < 4 && !stopRequested; ) {
    const pane = resultsScrollPane();
    pane.scrollTop = pane.scrollHeight;
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(700);
    const count = findCards().length;
    stable = count === last ? stable + 1 : 0;
    last = count;
    if (count >= maxJobs) break;
  }
  return findCards().slice(0, maxJobs);
}

function extractExperienceMentions(description) {
  const matches = description.match(/(?:\d+\s*(?:-|–|to)\s*\d+|\d+\+?)\s*(?:years?|yrs?)(?:\s+of\s+experience)?/gi) || [];
  return [...new Set(matches.map(x => x.trim()))];
}

// LinkedIn marks a job you already applied to with an "Applied" footer on its card and an
// "Applied 3 days ago" note in place of the Easy Apply button, so applying to it would fail.
// Whole short labels only, so titles like "Applied Scientist" don't match.
const APPLIED_LABEL = /^(?:applied|applied\s+(?:just now|(?:\d+|an?|one)\s+\w+\s+ago\b.*)|application submitted|see application)$/i;
function alreadyApplied(root) {
  if (!root?.querySelectorAll) return false;
  return [...root.querySelectorAll("li, span, a, p, strong")].some(element => {
    const label = compact(element.innerText || element.textContent);
    return label.length <= 80 && APPLIED_LABEL.test(label);
  });
}

// The top of the detail pane, with the job's apply button. Without a detail pane, `detail` is the
// whole page, whose job list shows other jobs' "Applied" footers, so nothing is read from it.
function detailTop(detail) {
  const top = detail.querySelector(".jobs-s-apply, .job-details-jobs-unified-top-card__container--two-pane, .jobs-unified-top-card, .job-details-jobs-unified-top-card");
  return top || (detail === document ? null : detail);
}

function appliedInDetail(detail) {
  return alreadyApplied(detailTop(detail));
}

// The bot fills Easy Apply forms only; a job whose only button opens the company's site fails.
function externalApplyOnly(detail) {
  const top = detailTop(detail);
  if (!top) return false;
  const buttons = [...top.querySelectorAll("button, a[href], [role='button']")].filter(visible);
  const names = buttons.map(button => `${buttonText(button)} ${compact(button.getAttribute("aria-label"))}`.trim());
  // A link into LinkedIn's own apply flow is Easy Apply, whatever it reads.
  const linkedInApplyFlow = buttons.some(button => /\/jobs\/view\/\d+\/apply\b|[?&]openSDUIApplyFlow=/i.test(button.getAttribute("href") || ""));
  return names.some(name => /^apply\b/i.test(name)) && !linkedInApplyFlow && !names.some(name => /^easy apply\b/i.test(name));
}

const DETAIL_SELECTOR = ".jobs-search__job-details--container, .jobs-details";
const DETAIL_TITLE_SELECTORS = ["h1", ".job-details-jobs-unified-top-card__job-title", ".jobs-unified-top-card__job-title"];

// A slow or missed click leaves the previous job in the detail pane; reading it then gives this
// job another job's title and description.
const NEW_LAYOUT_CARD_SELECTOR = "[componentkey^='job-card-component-ref-']";

// The open job's pane. The search-results layout has no pane class: it is the smallest section
// around the "About the job" heading that also holds the job's apply button, and no job card.
function detailPane() {
  const legacy = document.querySelector(DETAIL_SELECTOR);
  if (legacy) return legacy;
  const heading = [...document.querySelectorAll("h1, h2, h3")]
    .find(element => /^about the job$/i.test(compact(element.innerText || element.textContent)));
  for (let element = heading?.parentElement; element && element !== document.body; element = element.parentElement) {
    if (element.querySelector(NEW_LAYOUT_CARD_SELECTOR)) break;
    const hasApply = [...element.querySelectorAll("button, a[href], [role='button']")]
      .some(button => /^(?:easy )?apply\b/i.test(`${buttonText(button)} ${compact(button.getAttribute("aria-label"))}`.trim()));
    if (hasApply) return element;
  }
  return null;
}

// A card's own lines in the search-results layout: title, company, location. A line can hold a
// screen-reader copy ("Selected, <title>") next to the visible one, marked aria-hidden.
function cardLines(card) {
  return [...(card?.querySelectorAll("p") || [])]
    .map(p => p.querySelector(":scope > span[aria-hidden='true']") || p)
    .map(line => compact(line.innerText || line.textContent)).filter(line => line && line !== "·");
}

function detailShowsJob(id, card) {
  if (jobIdFrom(location.href) === id) return true;
  const detail = detailPane();
  if (!detail) return false;
  if (detail.querySelector(`a[href*='/jobs/view/${id}']`)) return true;
  const cardTitle = compact(text(card, [".job-card-list__title", "strong"])).toLowerCase();
  const detailTitle = compact(text(detail, DETAIL_TITLE_SELECTORS)).toLowerCase();
  return Boolean(cardTitle && detailTitle && cardTitle.includes(detailTitle));
}

async function waitForDetail(id, card, timeout) {
  const start = Date.now();
  while (!detailShowsJob(id, card)) {
    if (stopRequested || Date.now() - start > timeout) return false;
    await sleep(300);
  }
  return true;
}

// The newer layout has no description class: read the section under the "About the job" heading.
function aboutTheJobText(root) {
  const heading = [...root.querySelectorAll("h1, h2, h3, h4, strong")]
    .find(element => /^about the job$/i.test(compact(element.innerText || element.textContent)));
  for (let element = heading?.parentElement; element && element !== root; element = element.parentElement) {
    const body = compact(element.innerText || element.textContent).replace(/^about the job\s*/i, "");
    if (body.length > 80) return body;
  }
  return "";
}

async function collectCard(card, search, page, configuredExperienceYears, delayMs) {
  const id = cardJobId(card);
  if (!id) throw new Error("Job ID not found");
  card.scrollIntoView({ block: "center" });
  cardClickTarget(card).click();
  await sleep(delayMs);
  if (!await waitForDetail(id, card, 7000)) throw new Error("The job's details did not open.");
  const detail = detailPane() || document;
  if (appliedInDetail(detail) || externalApplyOnly(detail)) return null;
  const lines = cardLines(card);
  const title = text(detail, DETAIL_TITLE_SELECTORS) || text(card, [".job-card-list__title", "strong"]) || lines[0] || "";
  const company = text(detail, [".job-details-jobs-unified-top-card__company-name", ".jobs-unified-top-card__company-name"]) ||
    text(card, [".artdeco-entity-lockup__subtitle"]) || lines[1] || "";
  const header = text(detail, [".job-details-jobs-unified-top-card__container--two-pane", ".jobs-unified-top-card"]);
  const jobLocation = text(detail, [".job-details-jobs-unified-top-card__primary-description-container", ".jobs-unified-top-card__bullet"]) ||
    (lines.length > 3 ? lines[2] : "");
  const posted = [...detail.querySelectorAll("span, time")].map(e => e.innerText?.trim()).find(t => /(?:minute|hour|day|week|month)s? ago|just now/i.test(t || "")) || "";
  // detailShowsJob() flips true once the title/header renders, but the description body lands a beat
  // later — so don't settle for an empty first read; poll briefly so fewer jobs come back "partial".
  const readDescription = () =>
    text(detail, ["#job-details", ".jobs-description__content", ".jobs-box__html-content", "[data-testid='expandable-text-box']"]) ||
    aboutTheJobText(detail);
  let description = readDescription();
  for (let waited = 0; !description && !stopRequested && waited < 3000; waited += 250) {
    await sleep(250);
    description = readDescription();
  }
  const criteria = text(detail, [".job-details-jobs-unified-top-card__job-insight", ".jobs-unified-top-card__job-insight"]);
  const hiringTeam = text(detail, [".hirer-card__hirer-information", ".jobs-poster"]);
  const aboutCompany = text(detail, [".jobs-company__box", ".jobs-company"]);
  return {
    job_id: id, title, company, location: jobLocation,
    url: `https://www.linkedin.com/jobs/view/${id}`,
    search_term: search.term, page, posted_text: posted, posted_age_hours: postedAgeHours(posted),
    search_url: location.href, review_decision: "pending", filter_reasons: [],
    about_the_job: description, description, header_details: header, job_criteria: criteria,
    hiring_team: hiringTeam, about_company: aboutCompany,
    experience_mentions: extractExperienceMentions(description), configured_experience_years: configuredExperienceYears,
    collection_status: description ? "collected" : "partial",
    match: { job_id: id, score: null, status: "needs_review", reason: description ? "Not scored yet." : "Description unavailable." }
  };
}

// What the page held when no card was found, shown in the error so the layout can be supported.
function pageDiagnostics() {
  try {
    return readPageDiagnostics();
  } catch (error) {
    return `diagnostics unavailable: ${error.message}`;
  }
}

function readPageDiagnostics() {
  const count = selector => {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  };
  const ids = new Set();
  for (const element of document.body?.querySelectorAll("*") || []) {
    const id = anyAttributeJobId(element);
    if (id) ids.add(id);
  }
  const sample = document.querySelector("[componentkey], [data-view-name]");
  let version = "?";
  try {
    version = chrome.runtime.getManifest().version;
  } catch { /* not available */ }
  return [
    `v${version}`,
    `path ${location.pathname || new URL(location.href).pathname}`,
    `job links ${count("a[href*='/jobs/view/'], a[href*='currentJobId=']")}`,
    `job IDs ${ids.size}`,
    `legacy cards ${legacyCards().length}`,
    `li ${count("li")}`,
    `iframes ${count("iframe")}`,
    `componentkey ${count("[componentkey]")}`,
    `data-view-name ${count("[data-view-name]")}`,
    `sample ${sample ? `${sample.tagName.toLowerCase()} ${(sample.getAttribute("data-view-name") || sample.getAttribute("componentkey") || "").slice(0, 60)}` : "none"}`,
    `signed out ${Boolean(document.querySelector("form[action*='login'], a[href*='/login']")) && !count("nav")}`,
    `text "${compact(document.body?.innerText).slice(0, 120)}"`
  ].join("; ");
}

async function collect(config) {
  stopRequested = false;
  const all = [];
  let cardsFound = false;
  const seen = new Set((config.collectedJobIds || []).map(String));
  const postings = new Set(config.collectedPostings || []);
  const totalLimit = Number.isInteger(config.maxTotalJobs) && config.maxTotalJobs > 0 ? config.maxTotalJobs : Infinity;
  console.log("[JobCollector] collect() called with config:", config, "current URL:", location.href);
  searches: for (const search of config.searches || []) {
    if (seen.size >= totalLimit) break;
    const url = buildSearchUrl(search);
    // LinkedIn can redirect /jobs/search/ to /jobs/search-results/; both show the same search.
    const here = new URL(location.href);
    const sameSearch = /^\/jobs\/search(?:-results)?\/?$/.test(here.pathname) && here.searchParams.get("keywords") === search.term;
    console.log("[JobCollector] sameSearch check:", sameSearch, "expected keywords:", search.term, "actual keywords:", here.searchParams.get("keywords"));
    if (!sameSearch) {
      location.href = url;
      return { ok: true, navigating: true, message: "Search page opened. Press Start again." };
    }
    // Resume from whichever page the URL is already on (important for automated multi-page runs,
    // where each page load re-injects this content script and resets local state).
    const resumeStart = Number(new URL(location.href).searchParams.get("start") || 0);
    const resumePage = Math.floor(resumeStart / 25) + 1;
    for (let page = resumePage; page <= (search.maxPages || 1) && !stopRequested; page++) {
      if (seen.size >= totalLimit) break searches;
      const start = (page - 1) * 25;
      const current = new URL(location.href);
      if (Number(current.searchParams.get("start") || 0) !== start) {
        current.searchParams.set("start", start); location.href = current.toString();
        return { ok: true, navigating: true, message: `Page ${page} opened. Press Start again.` };
      }
      console.log("[JobCollector] waiting for job cards on page", page, "...");
      await waitForCards();
      const cards = await loadAllCards(search.maxJobs || 25);
      console.log("[JobCollector] found", cards.length, "cards on page", page);
      if (cards.length) cardsFound = true;
      for (const card of cards) {
        if (stopRequested) break;
        if (seen.size >= totalLimit) break searches;
        const cardId = cardJobId(card);
        if (cardId && seen.has(cardId)) continue;
        // Already-applied jobs are skipped without using the job limit.
        if (alreadyApplied(card)) {
          console.log("[JobCollector] skipping already-applied job", cardId);
          continue;
        }
        try {
          const collected = await collectCard(card, search, page, config.configuredExperienceYears, config.delayMs || 1500);
          if (!collected) {
            console.log("[JobCollector] skipping already-applied or external-apply job", cardId);
            continue;
          }
          if (seen.has(String(collected.job_id))) continue;
          const posting = postingKey(collected);
          if (posting && postings.has(posting)) {
            console.log("[JobCollector] skipping a repeat of an already collected job", cardId, "-", collected.title, "@", collected.company);
            continue;
          }
          if (posting) postings.add(posting);
          seen.add(String(collected.job_id));
          all.push(collected);
          console.log("[JobCollector] collected job", all.length, "/", cards.length, "-", collected.title, "@", collected.company);
        }
        catch (error) {
          console.error("[JobCollector] error collecting a card:", error);
          const id = cardJobId(card) || jobIdFrom(card.innerHTML);
          if (id && !seen.has(String(id))) {
            seen.add(String(id));
            all.push({ job_id: id, title: text(card, [".job-card-list__title", "strong"]) || cardLines(card)[0] || "", company: text(card, [".artdeco-entity-lockup__subtitle"]) || cardLines(card)[1] || "", location: "", url: `https://www.linkedin.com/jobs/view/${id}`, search_term: search.term, page, posted_text: "", posted_age_hours: null, search_url: location.href, review_decision: "pending", filter_reasons: [], about_the_job: "", collection_error: error.message, configured_experience_years: config.configuredExperienceYears, collection_status: "error", match: { job_id: id, score: null, status: "needs_review", reason: "Description unavailable." } });
          }
        }
        await chrome.runtime.sendMessage({ type: "JOBS_UPDATED", jobs: all, runState: { status: "running", collected: all.length, searchTerm: search.term, page } });
      }
    }
  }
  console.log("[JobCollector] collection finished, total collected:", all.length);
  // Nothing readable in the whole run: say so, or the dashboard just looks empty.
  if (!cardsFound && !seen.size && !stopRequested) {
    const diagnostics = pageDiagnostics();
    console.log("[JobCollector] No job cards found. Page details:", diagnostics);
    return { ok: false, error: "No jobs could be read from LinkedIn for this search. If that tab lists jobs, this extension version can't read its layout yet; otherwise widen your filters." +
      ` [Details: ${diagnostics}]` };
  }
  await chrome.runtime.sendMessage({ type: "JOBS_UPDATED", jobs: all, runState: { status: stopRequested ? "stopped" : "completed", collected: all.length, completedAt: new Date().toISOString() } });
  return { ok: true, count: all.length, limitReached: seen.size >= totalLimit };
}

let activeApplication = null;
const APPLICATION_STEP_LIMIT = 12;

function visible(element) {
  if (!element) return false;
  const style = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
}

function compact(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function cleanQuestionLabel(value) {
  const lines = String(value || "")
    .split(/\n+/)
    .map(line => compact(line).replace(/\bRequired\b/gi, "").replace(/\s*\*\s*$/, "").trim())
    .filter(Boolean);
  return (lines[0] || "Application question").slice(0, 220);
}

function normalizeKey(value) {
  return cleanQuestionLabel(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "application_question";
}

function buttonText(button) {
  return compact(
    button?.innerText ||
    button?.textContent ||
    button?.querySelector(".artdeco-button__text")?.textContent ||
    button?.getAttribute("aria-label") ||
    button?.title ||
    ""
  );
}

function findButton(root, pattern, includeDisabled = false) {
  return [...(root || document).querySelectorAll("button, [role='button'], input[type='submit']")]
    .filter(button => visible(button) && (includeDisabled || (!button.disabled && button.getAttribute("aria-disabled") !== "true")))
    .find(button => [buttonText(button), button.getAttribute("aria-label"), button.value]
      .some(name => name && pattern.test(name)));
}

// Events fired while the bot acts. A click() makes the browser fire trusted input/change events,
// so these must not count as the user taking over.
let botActing = 0;
function asBot(action) {
  botActing++;
  try {
    return action();
  } finally {
    botActing--;
  }
}

function clickElement(element) {
  asBot(() => {
    element.scrollIntoView({ block: "center", inline: "center" });
    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    element.click();
  });
}

function clickChoiceInput(input) {
  asBot(() => clickChoiceInputAsBot(input));
}

function clickChoiceInputAsBot(input) {
  const label = input.id
    ? [...document.querySelectorAll("label")].find(item => item.htmlFor === input.id)
    : input.closest("label");
  if (label && visible(label)) clickElement(label);
  else clickElement(input);
  if (input.type !== "radio" || input.checked) return;
  // LinkedIn sometimes ignores the label click; fall back to the input, then to the native setter.
  input.click();
  if (input.checked) return;
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "checked");
  if (descriptor?.set) descriptor.set.call(input, true);
  else input.checked = true;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const APPLY_CONTAINER_SELECTOR = [
  "dialog", "[role='dialog']", "[aria-modal='true']",
  ".jobs-easy-apply-modal", ".artdeco-modal", "[data-test-modal]",
  "[data-test-modal-container]"
].join(",");

function findApplyModal() {
  // Prefer the whole dialog: inner content wrappers often omit the footer buttons.
  const roots = [...document.querySelectorAll(APPLY_CONTAINER_SELECTOR)];
  for (const content of document.querySelectorAll(".jobs-easy-apply-content, form.jobs-easy-apply-form")) {
    roots.push(content.closest(APPLY_CONTAINER_SELECTOR) || content);
  }
  return [...new Set(roots)].filter(visible).find(root => {
    if (root.matches(".jobs-easy-apply-modal, .jobs-easy-apply-content, form.jobs-easy-apply-form") ||
        root.querySelector(".jobs-easy-apply-content, form.jobs-easy-apply-form")) return true;
    const label = root.getAttribute("aria-label") || "";
    const labelledBy = (root.getAttribute("aria-labelledby") || "").split(/\s+/)
      .map(id => document.getElementById(id)?.textContent || "").join(" ");
    const body = `${label} ${labelledBy} ${root.innerText || root.textContent || ""}`;
    if (/apply to|easy apply|submit application|contact info|application submitted|application sent/i.test(body)) return true;
    // Screening questions can be the first step, without an "Apply to" heading.
    return (/screening questions|additional questions|work experience|education|personal information/i.test(body) ||
      (activeApplication?.openingAttempted && body.includes("?"))) &&
      Boolean(root.querySelector("input:not([type='hidden']), select, textarea")) &&
      Boolean(findButton(root, /\bnext\b|continue|review/i, true));
  }) || null;
}

async function waitForApplyModal(timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (stopRequested) throw new Error("Application stopped by user.");
    const modal = findApplyModal();
    if (modal) return modal;
    await sleep(300);
  }
  return null;
}

async function reportApplicationState(state) {
  const job = activeApplication?.job || state.job;
  await chrome.runtime.sendMessage({ type: "APPLICATION_STATE", state: { job, ...state } }).catch(() => {});
}

// Human-in-the-loop: real (isTrusted) user input in the application dialog hands control to the
// user. The bot stops at its next checkpoint, never overwrites a value the user entered, and when
// the user clicks Resume it continues from whatever the dialog shows now. Events the bot
// dispatches itself are not trusted, so they never pause it.
class UserTookOver extends Error {
  constructor() {
    super("The user took over the application.");
    this.name = "UserTookOver";
  }
}

// The user closed the application, left it paused too long or stopped it: nothing to resume.
class TakeoverEnded extends Error {
  constructor(message) {
    super(message);
    this.name = "TakeoverEnded";
  }
}

class SubmittedByUser extends Error {
  constructor() {
    super("The user submitted the application.");
    this.name = "SubmittedByUser";
  }
}

const PAUSE_LIMIT_MS = 10 * 60 * 1000;
const MANUAL_LIMIT_MS = 20 * 60 * 1000;
const MAX_TAKEOVERS = 30;
// A click only takes over on a control; clicks on text or the dialog's scrollbar do not.
const INTERACTIVE_SELECTOR = "input, select, textarea, button, label, a, [role='button'], [role='option'], " +
  "[role='radio'], [role='checkbox'], [role='combobox'], [role='listbox'], [contenteditable='true']";
let takeoverHost = null;

function userEdited(element) {
  return Boolean(element && activeApplication?.userEdited?.has(element));
}

// The Easy Apply dialog, or a LinkedIn prompt over it such as "Save this application?".
function applicationDialogOpen() {
  return Boolean(findApplyModal()) || [...document.querySelectorAll(APPLY_CONTAINER_SELECTOR)].some(visible);
}

function onUserInput(event) {
  const app = activeApplication;
  if (!event.isTrusted || botActing || !app || app.finished) return;
  if (takeoverHost && event.composedPath?.().includes(takeoverHost)) return;
  const target = event.target?.closest ? event.target : null;
  if (!target?.closest(APPLY_CONTAINER_SELECTOR)) return;
  const field = target.closest("input, select, textarea");
  if (field && (event.type === "input" || event.type === "change")) {
    app.userEdited.add(field);
    app.userEditedAny = true;
  }
  if (event.type === "pointerdown" && !target.closest(INTERACTIVE_SELECTOR)) return;
  if (app.control === "bot") setControl("paused");
}

if (typeof document !== "undefined" && document.addEventListener) {
  for (const type of ["pointerdown", "keydown", "paste", "input", "change"]) {
    document.addEventListener(type, onUserInput, true);
  }
}

function setControl(control) {
  const app = activeApplication;
  if (!app || app.finished || app.control === control) return;
  app.control = control;
  app.controlSince = Date.now();
  console.log("[JobCollector] Control:", control);
  renderTakeover();
  reportApplicationState({ status: control === "bot" ? "filling" : control });
}

const TAKEOVER_CONTENT = {
  bot: {
    title: "JobBuddy is filling this application",
    detail: "Click into the form anytime to take over.",
    actions: [["Pause", "paused"]]
  },
  paused: {
    title: "Paused. You're in control",
    detail: "Your changes are kept. Resume when you're done, or submit it yourself.",
    actions: [["Resume", "bot", true], ["I'll finish it myself", "manual"]]
  },
  manual: {
    title: "You're finishing this application",
    detail: "JobBuddy will record it as applied once you submit.",
    actions: [["Hand back to JobBuddy", "bot", true]]
  }
};

const TAKEOVER_STYLE = `
  :host { all: initial; }
  .bar { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 2147483647;
    display: flex; align-items: center; gap: 14px; box-sizing: border-box; width: max-content;
    max-width: min(620px, calc(100vw - 32px)); padding: 12px 14px 12px 16px; border-radius: 14px;
    background: #111827; color: #f9fafb; box-shadow: 0 12px 32px rgba(0, 0, 0, .28);
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: #10b981;
    box-shadow: 0 0 0 4px rgba(16, 185, 129, .2); animation: pulse 1.4s ease-in-out infinite; }
  [data-mode="paused"] .dot { background: #f59e0b; box-shadow: 0 0 0 4px rgba(245, 158, 11, .2); animation: none; }
  [data-mode="manual"] .dot { background: #60a5fa; box-shadow: 0 0 0 4px rgba(96, 165, 250, .2); animation: none; }
  .text { display: flex; flex-direction: column; min-width: 0; }
  strong { font-weight: 600; }
  .text span { color: #9ca3af; font-size: 12px; }
  .actions { display: flex; flex: none; gap: 8px; margin-left: auto; }
  button { all: unset; cursor: pointer; padding: 7px 12px; border-radius: 8px; font-weight: 600; font-size: 12px;
    color: #e5e7eb; border: 1px solid rgba(255, 255, 255, .22); }
  button:hover { background: rgba(255, 255, 255, .08); }
  button:focus-visible { outline: 2px solid #34d399; outline-offset: 2px; }
  button.primary { background: #059669; border-color: #059669; color: #fff; }
  button.primary:hover { background: #047857; }
  @keyframes pulse { 50% { box-shadow: 0 0 0 7px rgba(16, 185, 129, 0); } }
  @media (max-width: 560px) { .bar { flex-wrap: wrap; } .actions { margin-left: 0; } }
`;

// The status bar on the LinkedIn page, in a shadow root so LinkedIn's styles do not reach it.
// Drawing it is best-effort: it never stops an application.
function renderTakeover() {
  try {
    drawTakeover();
  } catch (error) {
    console.warn("[JobCollector] Could not draw the JobBuddy status bar:", error.message);
  }
}

function drawTakeover() {
  const app = activeApplication;
  if (!app || app.finished) {
    takeoverHost?.remove();
    takeoverHost = null;
    return;
  }
  if (!takeoverHost?.isConnected) {
    takeoverHost = document.createElement("div");
    takeoverHost.id = "jobbuddy-takeover";
    const shadow = takeoverHost.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${TAKEOVER_STYLE}</style><div class="bar" role="status" aria-live="polite">
      <span class="dot"></span><div class="text"><strong></strong><span></span></div><div class="actions"></div></div>`;
    // LinkedIn's dialog must not treat the bar's clicks as clicks outside it.
    for (const type of ["pointerdown", "mousedown", "click", "keydown"]) {
      takeoverHost.addEventListener(type, event => event.stopPropagation());
    }
    document.documentElement.append(takeoverHost);
  }
  const content = TAKEOVER_CONTENT[app.control];
  const shadow = takeoverHost.shadowRoot;
  shadow.querySelector(".bar").dataset.mode = app.control;
  shadow.querySelector("strong").textContent = content.title;
  shadow.querySelector(".text span").textContent = content.detail;
  shadow.querySelector(".actions").replaceChildren(...content.actions.map(([label, control, primary]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (primary) button.className = "primary";
    button.addEventListener("click", () => setControl(control));
    return button;
  }));
}

// Waits while the user is in control. Returns when they hand control back; throws when they
// submit the application themselves, close it, or leave it paused too long.
async function waitForUser() {
  const app = activeApplication;
  let closedSince = 0;
  let heartbeat = Date.now();
  while (app.control !== "bot") {
    if (stopRequested) throw new TakeoverEnded("Application stopped by user.");
    if (submittedMessageVisible()) throw new SubmittedByUser();
    if (applicationDialogOpen()) closedSince = 0;
    else if (!closedSince) closedSince = Date.now();
    else if (Date.now() - closedSince > 2500) throw new TakeoverEnded("The application was closed before it was submitted.");
    const manual = app.control === "manual";
    if (Date.now() - app.controlSince > (manual ? MANUAL_LIMIT_MS : PAUSE_LIMIT_MS)) {
      throw new TakeoverEnded(manual
        ? "The application was not submitted within 20 minutes."
        : "The application stayed paused for 10 minutes and was stopped.");
    }
    // Keeps the dashboard current and the extension's background worker awake.
    if (Date.now() - heartbeat > 20000) {
      heartbeat = Date.now();
      reportApplicationState({ status: app.control });
    }
    await sleep(300);
  }
}

// Called before every change the bot makes. When the user has taken over, waits for them and
// then restarts the current step from the dialog as it is now.
async function checkpoint() {
  if (stopRequested) throw new Error("Application stopped by user.");
  if (!activeApplication || activeApplication.control === "bot") return;
  await waitForUser();
  throw new UserTookOver();
}

function labelByFor(root, id) {
  if (!id) return "";
  return [...root.querySelectorAll("label")].find(label => label.htmlFor === id)?.innerText || "";
}

function fieldLabel(field, root) {
  const explicit =
    field.getAttribute("aria-label") ||
    labelByFor(root, field.id) ||
    field.closest("label")?.innerText ||
    field.closest("fieldset")?.querySelector("legend")?.innerText ||
    field.closest(".jobs-easy-apply-form-element, .fb-dash-form-element, .artdeco-text-input--container, .jobs-easy-apply-form-section__grouping")?.querySelector("label, legend")?.innerText ||
    field.getAttribute("placeholder") ||
    field.name;
  return cleanQuestionLabel(explicit);
}

function requiredField(field, label = "", root = document) {
  const container = field.closest("fieldset, .jobs-easy-apply-form-element, .fb-dash-form-element, .artdeco-text-input--container, .jobs-easy-apply-form-section__grouping");
  // fieldLabel() removes the trailing '*'; inspect the raw associated label as well.
  const rawLabel = labelByFor(root, field.id) || field.closest("label")?.innerText ||
    container?.querySelector("label, legend")?.innerText || "";
  return Boolean(field.required || field.getAttribute("aria-required") === "true" ||
    /required|\*/i.test(`${label} ${rawLabel}`) || /required/i.test(container?.innerText || ""));
}

const PLACEHOLDER_OPTION = /^(select|choose)(?:\s+(?:an?|one|option|answer))?(?:\s+option)?(?:\s*\.\.\.)?$/i;

function selectOptions(select) {
  return [...select.options]
    .filter(option => compact(option.value || option.innerText) && !PLACEHOLDER_OPTION.test(compact(option.textContent)))
    .map(option => ({ value: option.value || option.innerText, label: compact(option.innerText || option.value) }));
}

function questionForField(field, type, root) {
  const label = fieldLabel(field, root);
  const question = {
    key: normalizeKey(label),
    label,
    type,
    required: requiredField(field, label, root),
    placeholder: field.getAttribute("placeholder") || ""
  };
  if (type === "select") question.options = selectOptions(field);
  const format = type === "text" || type === "textarea" ? fieldFormat(field, question) : "";
  if (format) question.format = format;
  return question;
}

// The option's name. With the other `inputs` of its group, text they all share (such as a question
// title every radio points to) is skipped: it names the question, not this option.
function labelForChoice(input, root, inputs = [input]) {
  const others = inputs.filter(other => other !== input).map(other => choiceLabelCandidates(other, root));
  const shared = (candidate, index) => others.length > 0 &&
    others.every(other => cleanQuestionLabel(other[index]) === cleanQuestionLabel(candidate));
  const candidates = choiceLabelCandidates(input, root);
  // When every source is shared, the first one is used as before.
  return cleanQuestionLabel(candidates.find((candidate, index) => compact(candidate) && !shared(candidate, index)) ||
    candidates.find(candidate => compact(candidate)));
}

function choiceLabelCandidates(input, root) {
  const text = element => compact(element?.innerText || element?.textContent);
  const referenced = (input.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
    .map(id => text(document.getElementById(id))).join(" ");
  // Newer layouts put the option text next to the radio, not in a <label>: take the text of the
  // widest wrapper that holds this option only.
  let wrapper = "";
  for (let element = input.parentElement; element && element !== root; element = element.parentElement) {
    if (element.matches("fieldset, [role='radiogroup'], [role='group']")) break;
    if ([...element.querySelectorAll("input[type='radio'], input[type='checkbox']")].some(other => other !== input)) break;
    wrapper = text(element);
    if (wrapper) break;
  }
  // "on" is the browser's default value for an input without one, not an option name.
  const value = input.value && input.value !== "on" ? input.value : "";
  return [
    labelByFor(root, input.id),
    input.getAttribute("aria-label"),
    referenced,
    input.closest("label")?.innerText,
    wrapper,
    value
  ];
}

function labelElementFor(input) {
  return input.id ? [...document.querySelectorAll("label")].find(item => item.htmlFor === input.id) : null;
}

// The element wrapping one radio question: its text, options and error message.
function choiceContainer(input, root) {
  const known = input.closest("[role='radiogroup'], .jobs-easy-apply-form-element, .fb-dash-form-element, [data-test-form-element]");
  if (known) return known;
  // Newer layouts use generated class names: take the widest ancestor holding only this question.
  let container = null;
  let count = 0;
  for (let element = input.parentElement; element && element !== root; element = element.parentElement) {
    const radios = [...element.querySelectorAll("input[type='radio']")];
    const otherFields = element.querySelector("input:not([type='radio']):not([type='hidden']), select, textarea");
    const otherGroup = input.name ? radios.some(radio => radio.name !== input.name) : count > 1 && radios.length > count;
    if (otherFields || otherGroup) break;
    count = radios.length;
    container = element;
  }
  return container;
}

const NON_QUESTION_TEXT = /^(?:\*|required|optional|this field is required|please\s.{0,60}|\d+\s*\/\s*\d+\s*pages?|\d+\s*%|select an? (?:option|answer))$/i;

// The question shown for a set of options, wherever LinkedIn puts it: an aria reference, a legend,
// or otherwise the closest visible text before the first option. Class names are never needed.
function choiceQuestion(inputs, root) {
  const optionLabels = new Set(inputs.map(input => labelForChoice(input, root, inputs).toLowerCase()));
  const usable = text => {
    const line = cleanQuestionLabel(text);
    // Tested before cleaning too: cleaning turns "This field is required" into "This field is".
    return line !== "Application question" && !optionLabels.has(line.toLowerCase()) &&
      !NON_QUESTION_TEXT.test(line) && !NON_QUESTION_TEXT.test(compact(text)) ? line : "";
  };
  const group = inputs[0].closest("fieldset, [role='radiogroup'], [role='group']");
  const referenced = (group?.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
    .map(id => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "").join(" ");
  for (const candidate of [referenced, group?.querySelector("legend")?.innerText || group?.querySelector("legend")?.textContent, group?.getAttribute("aria-label")]) {
    const label = usable(candidate);
    if (label) return { label, raw: candidate };
  }
  const optionElements = inputs.flatMap(input => [input.closest("label"), labelElementFor(input)]).filter(Boolean);
  const walker = root.ownerDocument?.createTreeWalker?.(root, NodeFilter.SHOW_TEXT);
  if (!walker) return { label: "", raw: "" };
  const before = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.compareDocumentPosition(inputs[0]) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    before.push(node);
  }
  for (const node of before.reverse()) {
    const parent = node.parentElement;
    if (!parent || !compact(node.textContent) || optionElements.some(option => option.contains(parent))) continue;
    if (parent.closest("h1, h2, h3, script, style, button") || !visible(parent)) continue;
    // Read the whole question block, not one text fragment of it, but stay out of earlier questions.
    let block = parent;
    while (block.parentElement && block.parentElement !== root &&
      !block.parentElement.querySelector("input:not([type='hidden']), select, textarea")) block = block.parentElement;
    const lines = String(block.innerText ?? block.textContent ?? "").split(/\n+/).map(compact).filter(Boolean);
    for (const line of lines.reverse()) {
      const label = usable(line);
      if (label) return { label, raw: compact(block.innerText ?? block.textContent) };
    }
  }
  return { label: "", raw: "" };
}

function collectChoiceGroups(root) {
  const groups = [];
  const seen = new Set();
  const choices = [...root.querySelectorAll("input[type='radio'], fieldset input[type='checkbox']")]
    .filter(input => !input.disabled);
  for (const input of choices) {
    if (seen.has(input)) continue;
    const fieldset = input.closest("fieldset");
    const container = input.type === "checkbox" ? fieldset : choiceContainer(input, root);
    const inputs = input.type === "radio" && input.name
      ? choices.filter(other => other.type === "radio" && other.name === input.name && other.form === input.form)
      : choices.filter(other => other.type === input.type && (container ? container.contains(other) : other === input));
    inputs.forEach(other => seen.add(other));
    // LinkedIn hides the native radio and draws its label instead.
    if (![container, ...inputs, ...inputs.map(other => other.closest("label") || labelElementFor(other))].some(visible)) continue;
    const question = choiceQuestion(inputs, root);
    const label = question.label || cleanQuestionLabel(inputs[0].name);
    groups.push({
      key: normalizeKey(label),
      label,
      type: input.type,
      required: inputs.some(other => other.required || other.getAttribute("aria-required") === "true") ||
        /\*|required/i.test(question.raw) || /\brequired\b|\*/i.test(container?.innerText || ""),
      options: inputs.map(other => ({ value: other.value || labelForChoice(other, root, inputs), label: labelForChoice(other, root, inputs) })),
      inputs
    });
  }
  return groups;
}

function findAnswer(question, answers = {}) {
  const direct = answers[question.key];
  if (direct !== undefined && direct !== null && direct !== "") return direct;
  const wanted = normalizeKey(question.label);
  for (const [key, value] of Object.entries(answers)) {
    if (normalizeKey(key) === wanted && value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function profileAnswer(label, profile = {}) {
  const lower = String(label || "").toLowerCase();
  if (/years?.*experience|experience.*years?/.test(lower)) {
    // Total career experience does not establish years with a specific technology.
    if (/experience\s+(?:do you have\s+)?(?:with|in|using|of)\s+\S/i.test(lower)) return "";
    return profile.experienceYears === undefined || profile.experienceYears === null ? "" : String(profile.experienceYears);
  }
  const fullName = profile.fullName || profile.name || "";
  if (/first\s*name/.test(lower)) return profile.firstName || fullName.split(/\s+/)[0] || "";
  if (/last\s*name/.test(lower)) return profile.lastName || fullName.split(/\s+/).slice(1).join(" ") || "";
  if (/full\s*name|legal\s*name|name/.test(lower)) return fullName;
  if (/e-?mail|email/.test(lower)) return profile.email || "";
  if (/phone|mobile|contact/.test(lower)) return profile.phone || "";
  if (/linkedin/.test(lower)) return profile.linkedin || "";
  if (/github/.test(lower)) return profile.github || "";
  if (/portfolio|website|personal\s*site/.test(lower)) return profile.portfolio || profile.github || "";
  if (/city|location|address/.test(lower)) return profile.location || "";
  if (/summary|headline|cover\s*letter/.test(lower)) return profile.summary || "";
  return "";
}

function setNativeValue(element, value) {
  asBot(() => {
    const prototype = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor?.set) descriptor.set.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function sameAnswer(a, b) {
  const left = compact(a).toLowerCase();
  const right = compact(b).toLowerCase();
  return Boolean(left && right) && left === right;
}

function chooseOption(options, answer) {
  const exact = options.find(option => sameAnswer(option.value, answer) || sameAnswer(option.label, answer));
  if (exact) return exact;
  let text = compact(answer).toLowerCase();
  if (text === "true") text = "yes";
  if (text === "false") text = "no";
  if (!text) return undefined;
  // "Yes, I am comfortable" -> "Yes". Only accept an unambiguous leading match.
  const leading = options.filter(option => {
    const label = compact(option.label || option.value).toLowerCase();
    return label && (text === label || text.startsWith(`${label} `) || text.startsWith(`${label},`) || text.startsWith(`${label}.`));
  });
  return leading.length === 1 ? leading[0] : undefined;
}

function describedByText(field) {
  return (field.getAttribute?.("aria-describedby") || "").split(/\s+/).filter(Boolean)
    .map(id => compact(document.getElementById(id)?.textContent)).filter(Boolean).join(" ");
}

function numericField(field, question) {
  const mode = field.getAttribute?.("inputmode") || "";
  return field.type === "number" || /numeric/i.test(field.id || "") || /numeric|decimal/i.test(mode) ||
    /^how many\b|\bnumber of\b|\byears? of\b.*\bexperience\b/i.test(question?.label || "");
}

function numericValue(field, value) {
  // Strip digit grouping so "6,00,000" stays one number.
  const number = String(value ?? "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/)?.[0];
  if (!number) return "";
  return /whole number|integer/i.test(describedByText(field)) ? String(Math.floor(Number(number))) : number;
}

// What the field accepts, read from LinkedIn's markup, so the Answer API can match it.
function fieldFormat(field, question) {
  const rules = [];
  if (numericField(field, question)) rules.push("a plain number only, no currency symbols, units, ranges or words");
  const max = Number(field.maxLength);
  if (max > 0 && max < 1000) rules.push(`at most ${max} characters`);
  return rules.join("; ");
}

function dataUrlToFile(answer) {
  if (!answer?.dataUrl) return null;
  const [meta, encoded] = String(answer.dataUrl).split(",");
  if (!encoded) return null;
  const mime = meta.match(/data:([^;]+)/)?.[1] || answer.type || "application/octet-stream";
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  return new File([bytes], answer.name || "resume.pdf", { type: mime });
}

function setFileInput(input, answer) {
  const file = dataUrlToFile(answer);
  if (!file) return false;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  asBot(() => {
    input.files = transfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  });
  return true;
}

async function getBackendResumeAnswer() {
  if (activeApplication?.resumeFile) return activeApplication.resumeFile;
  const response = await chrome.runtime.sendMessage({ type: "GET_BACKEND_RESUME" });
  if (!response?.ok || !response.file?.dataUrl) throw new Error(response?.error || "JobPilot resume file not found.");
  activeApplication.resumeFile = response.file;
  return response.file;
}

function uploadRoots(modal) {
  const roots = [...new Set([modal, document])];
  // LinkedIn can render upload controls in a portal or an open shadow root.
  for (let index = 0; index < roots.length; index++) {
    for (const element of roots[index].querySelectorAll("*")) {
      if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
    }
  }
  return roots;
}

const NOT_RESUME_PATTERN = /cover[\s_-]*letter|certificate|portfolio|photo|image|avatar/i;

function fileInputs(roots) {
  return [...new Set(roots.flatMap(root => [...root.querySelectorAll("input[type='file']")]))];
}

// What the input says about itself: its own attributes and the labels pointing at it.
function ownFileIdentity(input, roots) {
  const labels = roots.map(root => labelByFor(root, input.id)).join(" ");
  return compact(`${input.getAttribute("aria-label") || ""} ${labels} ${input.id || ""} ${input.name || ""} ${input.closest("label")?.innerText || ""}`);
}

// The file input that LinkedIn's "Upload resume" control opens. When the resume and cover letter
// inputs carry no telling id or label, the control is the only reliable link to the right one.
function inputForUploadControl(control, roots, modal) {
  if (!control) return null;
  const isFile = element => element?.matches?.("input[type='file']") && !element.disabled;
  const byId = id => id && roots.map(root => root.getElementById?.(id) || root.querySelector?.(`#${CSS.escape(id)}`)).find(isFile);
  const direct = byId(control.htmlFor) || control.querySelector("input[type='file']") || byId(control.getAttribute("aria-controls"));
  if (isFile(direct)) return direct;
  // Otherwise the input sits next to the control: take the closest ancestor holding exactly one.
  for (let element = control.parentElement; element; element = element.parentElement) {
    const inputs = [...element.querySelectorAll("input[type='file']")].filter(isFile);
    if (inputs.length === 1) return inputs[0];
    if (inputs.length > 1 || element === modal) break;
  }
  return null;
}

function resumeFileInput(modal) {
  const roots = uploadRoots(modal);
  const fromControl = inputForUploadControl(resumeUploadControl(modal), roots, modal);
  if (fromControl && !NOT_RESUME_PATTERN.test(ownFileIdentity(fromControl, roots))) return fromControl;
  const candidates = fileInputs(roots).filter(input => !input.disabled && input.isConnected !== false).map(input => {
    const own = ownFileIdentity(input, roots);
    // Only the input's own identity can rule it out; the surrounding section often mentions both
    // "resume" and "cover letter".
    if (NOT_RESUME_PATTERN.test(own)) return { input, score: 0 };
    const identity = `${fieldLabel(input, modal)} ${own}`;
    const inside = modal.contains(input) || modal.contains(input.getRootNode?.().host);
    // Hidden inputs are expected. Visibility is relevant to the upload label, not the input.
    if (/resume|\bcv\b/i.test(identity)) return { input, score: inside ? 4 : 3 };
    if (NOT_RESUME_PATTERN.test(identity)) return { input, score: 0 };
    const documentType = /pdf|msword|wordprocessingml|\.doc/i.test(input.accept || "");
    return { input, score: inside ? 2 : documentType ? 1 : 0 };
  }).filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score);
  if (!candidates.length) return null;
  // Do not guess between equally ambiguous document fields.
  if (candidates[0].score < 3 && candidates[1]?.score === candidates[0].score) return null;
  return candidates[0].input;
}

function resumeUploadControl(modal) {
  return [...modal.querySelectorAll("button, label, [role='button'], a")]
    .filter(control => visible(control) && !control.disabled)
    .find(control => /upload\s+(?:a\s+|new\s+|your\s+)?(?:resume|cv)|(?:resume|cv)\s+upload/i.test(
      `${buttonText(control)} ${control.getAttribute("aria-label") || ""}`
    ));
}

// Clicks an upload control and returns the file input it opens. The click on that input is
// cancelled, so the file picker never shows. This links "Upload resume" to its input when
// LinkedIn's inputs have no id, name or label to tell the resume and cover letter apart.
async function fileInputOpenedBy(control) {
  let opened = null;
  const catchPicker = event => {
    const target = event.composedPath?.()[0] || event.target;
    if (!target?.matches?.("input[type='file']")) return;
    opened = target;
    event.preventDefault();
  };
  window.addEventListener("click", catchPicker, true);
  try {
    clickElement(control);
    for (let wait = 0; wait < 10 && !opened; wait++) await sleep(100);
  } finally {
    window.removeEventListener("click", catchPicker, true);
  }
  return opened;
}

async function findResumeFileInput(modal, attempts = 40) {
  let clicked = false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (stopRequested) throw new Error("Application stopped by user.");
    const current = findApplyModal() || modal;
    const input = resumeFileInput(current);
    if (input) return input;
    const upload = resumeUploadControl(current);
    if (upload && !clicked) {
      // Some versions mount a file input only after the upload control is activated.
      clicked = true;
      const opened = await fileInputOpenedBy(upload);
      if (opened) return opened;
    }
    await sleep(250);
  }
  return null;
}

async function ensureBackendResume(modal) {
  const body = compact(modal.innerText);
  const looksLikeResumeStep = /\bresume\b|\bcv\b/i.test(body) && (
    /upload|select|pdf|docx?|less than/i.test(body) || Boolean(resumeFileInput(modal))
  );
  if (!looksLikeResumeStep || activeApplication?.resumeApplied) return;
  // The user chose a resume themselves; keep it.
  if (activeApplication?.userEditedAny && fileInputs(uploadRoots(modal)).some(userEdited)) return;
  const fileAnswer = await getBackendResumeAnswer();
  if (stopRequested) throw new Error("Application stopped by user.");
  const input = await findResumeFileInput(modal);
  if (!input) {
    const current = findApplyModal() || modal;
    const roots = uploadRoots(current);
    const inputs = fileInputs(roots);
    // Enough detail to adjust the matching when LinkedIn changes its markup.
    const details = inputs.map(input => `${input.id || input.name || "?"}[${input.accept || "*"}]${current.contains(input) ? " in-modal" : ""}`).join(", ");
    console.warn("[JobCollector] resume input not found", inputs.map(input => ({ input, identity: ownFileIdentity(input, roots) })));
    throw new Error(`Latest resume was not uploaded: LinkedIn resume file input not found. File inputs found: ${inputs.length} (${details}); upload control: ${Boolean(resumeUploadControl(current))}.`);
  }
  if (!setFileInput(input, fileAnswer)) throw new Error("Could not set the latest resume on the LinkedIn upload input.");
  activeApplication.resumeInput = input;
  await sleep(1500);
  if (input.getAttribute("aria-invalid") === "true") throw new Error("LinkedIn rejected the uploaded resume. Check the resume format/size in your profile.");
  activeApplication.resumeApplied = true;
}

function fieldHasValue(field) {
  if (field.type === "file") return field.files && field.files.length > 0;
  if (field.tagName === "SELECT") {
    const option = field.options[field.selectedIndex];
    return Boolean(field.value) && !option?.disabled && !/^(select|choose)(?:\s+(?:an?|one|option|answer))?(?:\s*\.\.\.)?$/i.test(compact(option?.textContent));
  }
  if (field.type === "checkbox" || field.type === "radio") return field.checked;
  return Boolean(compact(field.value));
}

function applyFieldAnswer(field, question, answer) {
  if (answer === undefined || answer === null || answer === "") return false;
  if (field.type === "file") return typeof answer === "object" && setFileInput(field, answer);
  if (field.tagName === "SELECT") {
    const option = chooseOption(selectOptions(field), String(answer));
    if (!option) return false;
    setNativeValue(field, option.value);
    return true;
  }
  if (field.type === "checkbox") {
    const yes = answer === true || /^(yes|true|1|agree)$/i.test(String(answer));
    if (yes && !field.checked) clickChoiceInput(field);
    return yes;
  }
  if (numericField(field, question)) {
    const number = numericValue(field, answer);
    if (!number) return false;
    setNativeValue(field, number);
    return true;
  }
  setNativeValue(field, String(answer));
  return true;
}

function repairNumericFields(modal) {
  if (!activeApplication || (activeApplication.numericRepairs || 0) >= 3) return false;
  let repaired = false;
  for (const field of [...modal.querySelectorAll("input")].filter(field => !field.disabled && fieldInvalid(field))) {
    if (!["text", "number", ""].includes(field.type || "")) continue;
    const question = questionForField(field, "text", modal);
    if (!numericField(field, question)) continue;
    const number = numericValue(field, field.value);
    if (number && number !== field.value) {
      console.log(`[JobCollector] Numeric fix: "${question.label}" ${describeAnswer(field.value)} -> "${number}"`);
      setNativeValue(field, number);
      repaired = true;
    }
  }
  if (repaired) activeApplication.numericRepairs = (activeApplication.numericRepairs || 0) + 1;
  return repaired;
}

function selectedChoice(group) {
  return group.options.filter((option, index) => group.inputs[index].checked).map(option => option.label).join(", ") || null;
}

function applyChoiceGroup(group, answer) {
  const selected = group.inputs.some(input => input.checked);
  if (answer === undefined || answer === null || answer === "") return selected;
  if (group.type === "radio") {
    const option = chooseOption(group.options, typeof answer === "boolean" ? (answer ? "Yes" : "No") : String(answer));
    // By position: LinkedIn can give every radio of a group the same value ("on").
    const index = option ? group.options.indexOf(option) : -1;
    if (index >= 0) {
      if (!group.inputs[index].checked) clickChoiceInput(group.inputs[index]);
      return group.inputs[index].checked;
    }
    return false;
  }
  const wanted = Array.isArray(answer) ? answer : [answer];
  let changed = false;
  group.options.forEach((option, index) => {
    const shouldCheck = wanted.some(value => sameAnswer(option.value, value) || sameAnswer(option.label, value));
    if (shouldCheck && !group.inputs[index].checked) {
      clickChoiceInput(group.inputs[index]);
      changed = true;
    }
  });
  return changed || group.inputs.some(input => input.checked);
}

function fieldInvalid(field) {
  if (field.getAttribute("aria-invalid") === "true" || field.validity?.valid === false) return true;
  const ids = (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
  return ids.some(id => {
    const error = document.getElementById(id);
    return error && visible(error) && /error/i.test(error.className || "") && compact(error.textContent);
  });
}

function applicationStepSignature(modal) {
  return JSON.stringify([
    [...modal.querySelectorAll("h2, h3, legend")].map(item => compact(item.textContent)),
    [...modal.querySelectorAll("input:not([type='hidden']), textarea, select")]
      .filter(field => !field.disabled && (field.type === "file" || visible(field)))
      .map(field => [field.id, field.name, field.type, fieldLabel(field, modal)]),
    [...modal.querySelectorAll("button")].map(buttonText)
  ]);
}

function findApplicationActions(modal) {
  const controls = [...modal.querySelectorAll("button, [role='button'], input[type='submit']")]
    .filter(button => visible(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true");
  const names = button => `${buttonText(button)} ${button.getAttribute("aria-label") || ""} ${button.value || ""}`;
  const markers = button => [...(button.attributes || [])]
    .filter(attribute => /^data-/.test(attribute.name))
    .map(attribute => `${attribute.name} ${attribute.value}`).join(" ");
  const identifies = (button, action) => new RegExp(`(?:^|[\\s_-])(?:${action})(?:$|[\\s_-])`, "i").test(markers(button));
  const candidates = controls.filter(button => {
    const name = names(button);
    return !/\b(back|previous|cancel|close|dismiss|discard|upload|follow)\b|save\s+(?:draft|for\s+later)/i.test(name) &&
      !identifies(button, "back|previous|cancel|close|dismiss|discard|upload") &&
      !button.matches("[type='reset'], .artdeco-modal__dismiss");
  });
  const classify = button => {
    const final = identifies(button, "submit") || /(?:submit|send)\s+(?:my\s+|your\s+)?application/i.test(names(button));
    return final ? { submit: button, next: null } : { submit: null, next: button };
  };
  // Structural role takes priority over the visible wording. An unknown primary action
  // can either advance or submit; the observed result determines what happened.
  const primary = candidates.filter(button =>
    button.matches(".artdeco-button--primary, [data-variant='primary'], [data-primary='true']") &&
    button.closest("footer, .jobs-easy-apply-footer, .artdeco-modal__actionbar, [role='toolbar']"));
  if (primary.length === 1) return classify(primary[0]);
  if (primary.length > 1) return { submit: null, next: null };
  const marked = candidates.filter(button => identifies(button, "submit|next|continue|review"));
  if (marked.length === 1) return classify(marked[0]);
  // A form-associated submit control can advance a multi-step form too; no label needed.
  const formActions = candidates.filter(button => button.type === "submit" && button.form);
  if (formActions.length === 1) return classify(formActions[0]);
  // Text is a compatibility fallback for older layouts, never the only detection method.
  const named = candidates.filter(button => /\b(next|continue|review)\b|(?:submit|send)\s+(?:my\s+|your\s+)?application/i.test(names(button)));
  return named.length === 1 ? classify(named[0]) : { submit: null, next: null };
}

async function waitForApplicationAction(timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await checkpoint();
    const modal = findApplyModal();
    if (modal) {
      const { submit, next } = findApplicationActions(modal);
      if (submit || next) return { modal, submit, next };
    }
    await sleep(250);
  }
  throw new Error("Could not find an enabled primary action in the LinkedIn application. Check required answers or validation.");
}

async function waitForApplicationStep(previousSignature, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await checkpoint();
    if (submittedMessageVisible()) return { submitted: true, modal: null, questions: [] };
    const modal = findApplyModal();
    if (modal) {
      const questions = collectValidationQuestions(modal);
      if (questions.length) return { modal, questions };
      if (applicationStepSignature(modal) !== previousSignature) return { modal, questions: [] };
    }
    await sleep(250);
  }
  const current = findApplyModal();
  const shown = current ? visibleValidationErrors(current).map(error => compact(error.textContent)) : [];
  console.error("[JobCollector] Step did not advance. Visible LinkedIn errors:", shown);
  throw new Error(`The form did not advance after clicking the LinkedIn primary action.${shown.length ? ` LinkedIn errors: ${shown.join("; ")}` : ""}`);
}

function collectValidationQuestions(root) {
  const questions = [];
  const groups = collectChoiceGroups(root);
  const fields = [...root.querySelectorAll("input, textarea, select")]
    .filter(field => !field.disabled && fieldInvalid(field));
  const validationText = describedByText;
  for (const field of fields) {
    if (field.type === "hidden" || field.type === "submit" || field.type === "button") continue;
    const group = groups.find(group => group.inputs.includes(field));
    if (group) {
      const { inputs, ...question } = group;
      noteReason(question, `LinkedIn validation error: ${validationText(field) || "invalid"} (answer given: ${describeAnswer(findAnswer(question, activeApplication?.answers) ?? null)}, selected: ${describeAnswer(selectedChoice(group))})`);
      questions.push({ ...question, required: true, rejected: rejection(findAnswer(question, activeApplication?.answers) ?? selectedChoice(group), validationText(field)) });
      continue;
    }
    if (field.type === "file" && (field === activeApplication?.resumeInput || /resume|\bcv\b/i.test(fieldLabel(field, root)))) {
      throw new Error("LinkedIn resume upload validation failed. Check the latest resume in your JobBuddy profile.");
    }
    const type = field.type === "file" ? "file" : field.tagName === "SELECT" ? "select" : field.tagName === "TEXTAREA" ? "textarea" : "text";
    const question = questionForField(field, type, root);
    noteReason(question, `LinkedIn validation error: ${validationText(field) || "invalid"} (field value: ${describeAnswer(field.value ?? null)})`);
    questions.push({ ...question, required: true, rejected: rejection(field.value, validationText(field)) });
  }

  // LinkedIn often shows "This field is required" next to a radio group without marking any input invalid.
  const seen = new Set(questions.map(question => question.key));
  for (const error of visibleValidationErrors(root)) {
    const container = error.closest?.(FORM_ELEMENT_SELECTOR) || fieldContainerForError(error, root);
    if (!container) continue;
    const message = compact(error.textContent);
    const group = groups.find(group => group.inputs.some(input => container.contains(input)));
    let question;
    if (group) {
      const { inputs, ...rest } = group;
      question = { ...rest, rejected: rejection(findAnswer(rest, activeApplication?.answers) ?? selectedChoice(group), message) };
      noteReason(question, `LinkedIn validation error: ${message} (answer given: ${describeAnswer(findAnswer(question, activeApplication?.answers) ?? null)}, selected: ${describeAnswer(selectedChoice(group))})`);
      console.warn("[JobCollector] Rejected question markup:", (container.outerHTML || "").slice(0, 4000));
    } else {
      const field = container.querySelector("input:not([type='hidden']), textarea, select");
      if (!field) continue;
      if (field.type === "file" && (field === activeApplication?.resumeInput || /resume|\bcv\b/i.test(fieldLabel(field, root)))) {
        throw new Error("LinkedIn resume upload validation failed. Check the latest resume in your JobBuddy profile.");
      }
      const type = field.type === "file" ? "file" : field.tagName === "SELECT" ? "select" : field.tagName === "TEXTAREA" ? "textarea" : "text";
      question = { ...questionForField(field, type, root), rejected: rejection(field.value, message) };
      noteReason(question, `LinkedIn validation error: ${message} (field value: ${describeAnswer(field.value ?? null)})`);
    }
    if (seen.has(question.key)) continue;
    seen.add(question.key);
    questions.push({ ...question, required: true });
  }
  return questions;
}

// The answer LinkedIn refused and its error text, sent back to the Answer API for a corrected answer.
function rejection(value, error) {
  const given = Array.isArray(value) ? value.join(", ") : value;
  if (given === undefined || given === null || given === "") return undefined;
  return { value: String(given), error: compact(error || "") };
}

const VALIDATION_ERROR_SELECTOR = [
  ".artdeco-inline-feedback--error", "[data-test-form-element-error-messages]",
  ".fb-dash-form-element-error", "[id$='-error']"
].join(",");
const VALIDATION_ERROR_TEXT = /^(?:this field is required|required|invalid(?: input| value| format| entry)?|(?:please\s+)?(?:make a selection|select an? (?:option|answer|response)|enter an? (?:valid\s+)?[\w\s]{1,40}))\.?$/i;

// LinkedIn's newer forms render "This field is required" without the old error classes.
function visibleValidationErrors(root) {
  const errors = new Set(root.querySelectorAll?.(VALIDATION_ERROR_SELECTOR) || []);
  for (const element of root.querySelectorAll?.("[role='alert'], span, div, p") || []) {
    if (element.querySelector?.("input, select, textarea, button")) continue;
    if (VALIDATION_ERROR_TEXT.test(compact(element.textContent))) errors.add(element);
  }
  const shown = [...errors].filter(error => visible(error) && compact(error.textContent));
  // Keep one element per message: the innermost.
  return shown.filter(error => !shown.some(other => other !== error && error.contains?.(other)));
}

function fieldContainerForError(error, root) {
  for (let element = error.parentElement; element && element !== root; element = element.parentElement) {
    if (element.querySelector("input:not([type='hidden']), select, textarea")) return element;
  }
  return null;
}

const FORM_ELEMENT_SELECTOR = [
  "[data-test-form-element]", ".jobs-easy-apply-form-element", ".fb-dash-form-element",
  "fieldset", ".artdeco-text-input--container"
].join(",");

function uniqueQuestions(questions) {
  const map = new Map();
  for (const question of questions) {
    if (!map.has(question.key)) map.set(question.key, question);
  }
  return [...map.values()];
}

function questionTextForApi(question) {
  const options = (question.options || []).map(option => option.label || option.value).filter(Boolean);
  const text = options.length ? `${question.label} (${options.join("/")})` : question.label;
  const notes = [];
  if (question.format) notes.push(`Answer format: ${question.format}`);
  if (question.rejected) {
    const error = question.rejected.error ? ` with the error "${question.rejected.error}"` : "";
    notes.push(`LinkedIn rejected the answer ${describeAnswer(question.rejected.value)}${error}; give a corrected answer in the format the field accepts`);
  }
  return notes.length ? `${text} [${notes.join(". ")}]` : text;
}

// A question goes to the Answer API once, plus a retry each time LinkedIn rejects its answer.
const MAX_ANSWER_ATTEMPTS = 3;

function canAskAnswerApi(question) {
  if (!activeApplication.apiAskedKeys.has(question.key)) return true;
  return Boolean(question.rejected) && (activeApplication.apiAttempts?.[question.key] || 0) < MAX_ANSWER_ATTEMPTS;
}

function answerFromApiMap(question, apiAnswers, apiQuestionText) {
  if (!apiAnswers) return undefined;
  if (apiAnswers[question.key] !== undefined) return apiAnswers[question.key];
  if (apiAnswers[question.label] !== undefined) return apiAnswers[question.label];
  if (apiAnswers[apiQuestionText] !== undefined) return apiAnswers[apiQuestionText];
  const target = normalizeKey(question.label);
  for (const [key, value] of Object.entries(apiAnswers)) {
    if (normalizeKey(key) === target && value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

async function sendAnswerRequest(message) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Answer API timeout.")), 55000); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function noteReason(question, reason) {
  if (!activeApplication) return;
  activeApplication.reasons ||= {};
  activeApplication.reasons[question.key] = reason;
}

function describeAnswer(value) {
  return typeof value === "string" ? `"${value}"` : JSON.stringify(value);
}

// With { screenshot: true } the form's screenshot goes along. A question is asked with a screenshot
// once, and again each time LinkedIn rejects its answer (up to MAX_ANSWER_ATTEMPTS in total).
async function resolveMissingWithAnswerApi(questions, modal, { screenshot = false } = {}) {
  activeApplication.screenshotAskedKeys ||= new Set();
  const askable = questions.filter(question => question.type !== "file" &&
    (canAskAnswerApi(question) || (screenshot && !activeApplication.screenshotAskedKeys.has(question.key))));
  if (!askable.length) return {};
  activeApplication.apiAttempts ||= {};
  askable.forEach(question => {
    if (screenshot) activeApplication.screenshotAskedKeys.add(question.key);
    activeApplication.apiAskedKeys.add(question.key);
    activeApplication.apiAttempts[question.key] = (activeApplication.apiAttempts[question.key] || 0) + 1;
    // Forget the rejected answer so it is not typed in again.
    if (question.rejected) {
      delete activeApplication.answers[question.key];
      delete activeApplication.answers[question.label];
    }
  });

  try {
    const apiQuestions = askable.map(questionTextForApi);
    const request = {
      type: "ANSWER_APPLICATION_QUESTIONS",
      questions: apiQuestions,
      preferences: activeApplication.profile?.preferences || {},
      withScreenshot: screenshot
    };
    // Same JSON the background script sends as the "questions" form field.
    console.log(JSON.stringify(apiQuestions));
    let response = await sendAnswerRequest(request).catch(error => ({ ok: false, error: error.message }));
    // One retry for transient network/server failures.
    if (!response?.ok) {
      console.warn("[JobCollector] Answer API attempt 1 failed, retrying:", response?.error);
      response = await sendAnswerRequest(request);
    }
    if (screenshot && response?.ok) {
      if (response.screenshotDataUrl) logScreenshot("[JobCollector] Screenshot sent to the Answer API:", response.screenshotDataUrl);
      else console.warn("[JobCollector] Screenshot could not be taken; the retry went without it.");
    }
    console.log("[JobCollector] Answer API response:", response?.raw ?? response);
    if (!response?.ok) throw new Error(response?.error || "No valid response from the Answer API.");

    const answers = {};
    askable.forEach((question, index) => {
      // The API returns answers in the same order as the questions it was sent.
      const value = answerFromApiMap(question, response.answers, apiQuestions[index]) ?? response.list?.[index]?.answer;
      console.log(`[JobCollector] Q: ${apiQuestions[index]} -> A: ${describeAnswer(value ?? null)}`);
      if (value === undefined || value === null || value === "") {
        const item = response.list?.[index];
        // No answer is guessed: the question stays empty and is reported as unresolved.
        noteReason(question, `API returned a null answer${item ? ` (found_in_resume: ${item.found_in_resume})` : " (question missing from the response)"}`);
        return;
      }
      answers[question.key] = value;
      answers[question.label] = value;
      activeApplication.answers[question.key] = value;
      activeApplication.answers[question.label] = value;
    });
    return answers;
  } catch (error) {
    activeApplication.answerError = error.message;
    askable.forEach(question => noteReason(question, `API call fail: ${error.message}`));
    console.error("[JobCollector] Answer API failed:", error.message);
    return {};
  }
}

function collectStepQuestions(modal) {
  const questions = [];
  const processed = new Set();
  for (const group of collectChoiceGroups(modal)) {
    group.inputs.forEach(input => processed.add(input));
    if (group.inputs.some(input => input.checked)) continue;
    const { inputs, ...question } = group;
    questions.push(question);
  }
  const fields = [...modal.querySelectorAll("input, textarea, select")]
    .filter(field => !field.disabled && !processed.has(field) && visible(field));
  for (const field of fields) {
    if (["hidden", "submit", "button", "radio", "file"].includes(field.type)) continue;
    if (field.type === "checkbox" && field.closest("fieldset")) continue;
    if (fieldHasValue(field)) continue;
    const type =
      field.tagName === "SELECT" ? "select" :
        field.tagName === "TEXTAREA" ? "textarea" :
          field.type === "checkbox" ? "checkbox" : "text";
    questions.push(questionForField(field, type, modal));
  }
  return uniqueQuestions(questions.filter(question => question.label && findAnswer(question, activeApplication.answers) === undefined));
}

// Questions the bot could not fill go to the Answer API again; if that gives no answer either,
// the API is asked once more with a screenshot of the form before the job fails.
// When LinkedIn showed a validation error (a rejected answer, or { invalid: true } after a click),
// the screenshot, with the error on it, goes with the first request.
async function resolveOrFail(questions, modal, { invalid = questions.some(question => question.rejected) } = {}) {
  const labels = questions.map(question => question.label);
  if (invalid) {
    console.warn("[JobCollector] LinkedIn showed invalid input, asking the Answer API with a screenshot:", labels);
  } else {
    if (Object.keys(await resolveMissingWithAnswerApi(questions, modal)).length) return;
    console.warn("[JobCollector] Could not fill, asking the Answer API again with a screenshot:", labels);
  }
  if (Object.keys(await resolveMissingWithAnswerApi(questions, modal, { screenshot: true })).length) return;
  failUnresolved(questions);
}

function failUnresolved(questions) {
  const details = questions.map(question => ({
    question: question.label,
    reason: activeApplication?.reasons?.[question.key] || activeApplication?.answerError || "Unknown",
    type: question.type,
    options: (question.options || []).map(option => option.label).join(" / ")
  }));
  console.error("[JobCollector] Unresolved required questions:");
  console.table?.(details);
  const summary = details.map(item => `"${item.question}" → ${item.reason}`).join("; ");
  throw new Error(`Required questions were not filled: ${summary}. Fill them in the LinkedIn tab manually and submit.`);
}

async function fillApplicationStep(modal, profile, answers) {
  const missing = [];
  const processed = new Set();

  await ensureBackendResume(modal);
  await resolveMissingWithAnswerApi(collectStepQuestions(modal), modal);

  const appliedGroups = [];
  for (const group of collectChoiceGroups(modal)) {
    group.inputs.forEach(input => processed.add(input));
    await checkpoint();
    // A choice the user made is kept.
    if (group.inputs.some(userEdited) && group.inputs.some(input => input.checked)) continue;
    const answer = findAnswer(group, answers);
    const filled = applyChoiceGroup(group, answer);
    console.log(`[JobCollector] Fill: "${group.label}" -> ${describeAnswer(answer ?? null)} -> selected ${describeAnswer(selectedChoice(group))}`);
    if (filled) appliedGroups.push(group);
    if (!filled && answer !== undefined) {
      noteReason(group, `Answer ${describeAnswer(answer)} did not match any option (options: ${group.options.map(option => option.label).join(" / ")})`);
    }
    if (!filled && group.required) missing.push({
      key: group.key,
      label: group.label,
      type: group.type,
      required: true,
      options: group.options
    });
  }

  const fields = [...modal.querySelectorAll("input, textarea, select")]
    .filter(field => !field.disabled && !processed.has(field) && (field.type === "file" || visible(field)));

  for (const field of fields) {
    if (field.type === "file" && activeApplication?.resumeApplied && (field === activeApplication.resumeInput || field === resumeFileInput(modal))) continue;
    if (["hidden", "submit", "button", "radio"].includes(field.type)) continue;
    if (field.type === "checkbox" && field.closest("fieldset")) continue;
    const type =
      field.type === "file" ? "file" :
        field.tagName === "SELECT" ? "select" :
          field.tagName === "TEXTAREA" ? "textarea" :
            field.type === "checkbox" ? "checkbox" : "text";
    const question = questionForField(field, type, modal);
    const explicitAnswer = findAnswer(question, answers);
    const invalid = fieldInvalid(field);
    await checkpoint();
    // A value the user entered is kept unless LinkedIn rejects it; a checkbox they set is kept as is.
    if (userEdited(field) && (field.type === "checkbox" || (fieldHasValue(field) && !invalid))) continue;
    if (fieldHasValue(field) && type !== "checkbox" && explicitAnswer === undefined && !invalid) continue;
    const fromProfile = profileAnswer(question.label, profile);
    const answer = explicitAnswer ?? (fromProfile || undefined);
    const filled = applyFieldAnswer(field, question, answer);
    if (!filled && question.required && !fieldHasValue(field)) {
      if (answer !== undefined && answer !== null && answer !== "") {
        noteReason(question, type === "select"
          ? `Answer ${describeAnswer(answer)} did not match any dropdown option (options: ${(question.options || []).map(option => option.label).join(" / ")})`
          : `Answer ${describeAnswer(answer)} could not be set in the field`);
      } else if (!activeApplication?.reasons?.[question.key]) {
        noteReason(question, "No answer from the API or the profile");
      }
      missing.push(question);
    }
  }

  await sleep(400);
  // A re-render can drop a selection made by the click; select it again directly.
  for (const group of appliedGroups) {
    if (group.inputs.some(input => input.checked) || group.inputs.some(userEdited)) continue;
    const answer = findAnswer(group, answers);
    console.warn(`[JobCollector] Selection for "${group.label}" was lost, selecting again.`);
    if (!applyChoiceGroup(group, answer) && group.required) missing.push({ key: group.key, label: group.label, type: group.type, required: true, options: group.options });
  }
  return uniqueQuestions([...missing, ...collectValidationQuestions(modal)]);
}

function findEasyApplyButton() {
  const scopes = [
    document.querySelector(".jobs-search__job-details--container"),
    document.querySelector(".jobs-details"),
    document.querySelector("main"),
    document
  ].filter(Boolean);
  for (const scope of scopes) {
    const candidates = [...scope.querySelectorAll("button, a[href], [role='button']")]
      .filter(button => visible(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true")
      .filter(button => !button.closest([
        ".search-reusables__filters-bar", ".search-reusables__filter-pill-button",
        "[role='listbox']", ".jobs-search-results-list", "li[data-occludable-job-id]",
        ".job-card-container", ".jobs-similar-jobs-list"
      ].join(",")))
      .filter(button => {
        const label = compact(button.getAttribute("aria-label"));
        const name = buttonText(button);
        if (/filter/i.test(label) || button.hasAttribute("aria-pressed")) return false;
        return /^easy apply(?:\s|$)/i.test(name) || /^easy apply(?:\s|$)/i.test(label);
      });
    // LinkedIn's actual application CTA takes precedence over generic matching controls.
    const button = candidates.find(item => item.matches(".jobs-apply-button, [data-live-test-job-apply-button]")) || candidates[0];
    if (button) return button;
  }
  throw new Error("No enabled LinkedIn Easy Apply button on this job (external Apply/filter buttons are excluded).");
}

// LinkedIn's Easy Apply link loads /jobs/view/<id>/apply/?openSDUIApplyFlow=true, which opens the
// dialog by itself once the page renders. Clicking Easy Apply there again would reload the page.
function onApplyFlowPage() {
  return /\/jobs\/view\/\d+\/apply\b|[?&]openSDUIApplyFlow=/i.test(String(location.href || ""));
}

async function openEasyApplyForm() {
  const existing = findApplyModal();
  if (existing) return existing;
  if (onApplyFlowPage()) {
    if (activeApplication) activeApplication.openingAttempted = true;
    const opened = await waitForApplyModal(15000);
    if (opened) return opened;
  }
  // LinkedIn re-renders the CTA during hydration. Never retry a detached DOM node.
  let lastButton = "none";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (stopRequested) throw new Error("Application stopped by user.");
    const button = await waitForEasyApplyButton(attempt === 0 ? 22000 : 5000);
    const modal = findApplyModal();
    if (modal) return modal;
    if (!button?.isConnected) continue;
    lastButton = `${button.tagName}#${button.id || ""} ${buttonText(button)}`;
    button.focus({ preventScroll: true });
    if (activeApplication) activeApplication.openingAttempted = true;
    clickElement(button);
    const opened = await waitForApplyModal(attempt === 2 ? 10000 : 4000);
    if (opened) return opened;
  }
  const dialogs = [...document.querySelectorAll(APPLY_CONTAINER_SELECTOR)].filter(visible)
    .map(root => `${root.tagName}#${root.id || ""}.${String(root.className || "").split(/\s+/).join(".")}`)
    .join(" | ") || "none";
  throw new Error(`LinkedIn Easy Apply form did not open. CTA: ${lastButton}. Visible dialogs: ${dialogs}. URL: ${location.href}`);
}

async function waitForEasyApplyButton(timeout = 22000) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeout) {
    if (stopRequested) throw new Error("Application stopped by user.");
    if (findApplyModal()) return null;
    try {
      return findEasyApplyButton();
    } catch (error) {
      lastError = error;
    }
    window.scrollTo({ top: 0, behavior: "instant" });
    await sleep(500);
  }
  throw lastError || new Error("LinkedIn Easy Apply button not found.");
}

function submittedMessageVisible() {
  const modal = findApplyModal();
  return /application submitted|your application was sent|application sent|successfully applied/i.test(modal?.innerText || document.body.innerText || "");
}

async function runEasyApply(payload) {
  stopRequested = false;
  const previous = payload.type === "RESUME_APPLY" && activeApplication?.job?.job_id === payload.job?.job_id ? activeApplication : null;
  const app = activeApplication = {
    job: payload.job,
    profile: payload.profile || {},
    answers: payload.answers || {},
    // Tri-state: submit unless the dashboard explicitly turned auto-submit off for this run.
    // (undefined — legacy / one-click paths — keeps LinkedIn's always-submit behaviour.)
    allowSubmit: payload.allowSubmit,
    apiAskedKeys: new Set(),
    screenshotAskedKeys: new Set(),
    resumeFile: previous?.resumeFile || null,
    resumeApplied: previous?.resumeApplied || false,
    resumeInput: previous?.resumeInput || null,
    control: "bot",
    controlSince: Date.now(),
    userEdited: new WeakSet(),
    userEditedAny: false,
    finished: false
  };
  try {
    return await runEasyApplySteps();
  } catch (error) {
    if (!(error instanceof SubmittedByUser)) throw error;
    await reportApplicationState({ status: "submitted" });
    return { ok: true, status: "submitted" };
  } finally {
    app.finished = true;
    if (activeApplication === app) renderTakeover();
  }
}

async function runEasyApplySteps() {
  await reportApplicationState({ status: "opening" });
  let modal = await openEasyApplyForm();
  renderTakeover();

  let takeovers = 0;
  for (let step = 0; step < APPLICATION_STEP_LIMIT; step++) {
    try {
      if (stopRequested) throw new Error("Application stopped by user.");
      await reportApplicationState({ status: "filling" });
      modal = findApplyModal() || modal;
      const missing = await fillApplicationStep(modal, activeApplication.profile, activeApplication.answers);
      if (missing.length) {
        await resolveOrFail(missing, modal);
        continue;
      }

      if (stopRequested) throw new Error("Application stopped by user.");
      if (submittedMessageVisible()) {
        await reportApplicationState({ status: "submitted" });
        return { ok: true, status: "submitted" };
      }
      const action = await waitForApplicationAction();
      modal = action.modal;
      const submit = action.submit;
      if (submit) {
        // Auto-submit off for this run: everything is filled, but the user presses Submit.
        if (activeApplication.allowSubmit === false) {
          await reportApplicationState({ status: "manual" });
          return {
            ok: false, status: "manual", needsUser: true,
            reason: "Reached LinkedIn's review step. Auto-submit is off — review the application and submit it yourself.",
          };
        }
        await checkpoint();
        await reportApplicationState({ status: "submitting" });
        clickElement(submit);
        await sleep(2500);
        await checkpoint();
        const afterSubmitModal = findApplyModal();
        const validationQuestions = afterSubmitModal ? collectValidationQuestions(afterSubmitModal) : [];
        if (validationQuestions.length) {
          if (repairNumericFields(afterSubmitModal)) continue;
          await resolveOrFail(uniqueQuestions(validationQuestions), afterSubmitModal, { invalid: true });
          continue;
        }
        if (submittedMessageVisible()) {
          await reportApplicationState({ status: "submitted" });
          return { ok: true, status: "submitted" };
        }
        throw new Error("No LinkedIn confirmation after clicking Submit.");
      }

      const next = action.next;
      if (next) {
        const previousSignature = applicationStepSignature(modal);
        await checkpoint();
        clickElement(next);
        const transition = await waitForApplicationStep(previousSignature);
        if (transition.submitted) {
          await reportApplicationState({ status: "submitted" });
          return { ok: true, status: "submitted" };
        }
        modal = transition.modal;
        const validationQuestions = transition.questions;
        if (validationQuestions.length) {
          if (repairNumericFields(findApplyModal() || modal)) continue;
          await resolveOrFail(uniqueQuestions(validationQuestions), findApplyModal() || modal, { invalid: true });
          continue;
        }
        continue;
      }

      if (submittedMessageVisible()) {
        await reportApplicationState({ status: "submitted" });
        return { ok: true, status: "submitted" };
      }

      throw new Error("No Next/Submit button in the LinkedIn Easy Apply form.");
    } catch (error) {
      if (error instanceof SubmittedByUser || error instanceof TakeoverEnded) throw error;
      // Whatever went wrong while the user was in control (a step they advanced, a field they
      // changed) is read again from the dialog once they hand control back.
      if (!(error instanceof UserTookOver)) {
        if (activeApplication.control === "bot") throw error;
        await waitForUser();
      }
      if (++takeovers > MAX_TAKEOVERS) throw new Error("The application was interrupted too many times.");
      // Redoing a step after a takeover does not use up the step limit.
      step--;
      modal = findApplyModal() || modal;
    }
  }

  throw new Error("The LinkedIn Easy Apply form has too many steps. Manual review is required.");
}

console.log("[JobCollector] content.js injected on", location.href);

// --- Platform content adapter ------------------------------------------------------------
// The content script's half of a platform adapter: the surface the background worker drives.
// content.js implements it for LinkedIn; a new platform ships its own content script that
// exposes the same shape (id, collect, apply, pageJobId). The message listener below
// dispatches through this adapter, so it carries no LinkedIn specifics of its own.
const ContentAdapter = {
  id: "linkedin",
  // Collect jobs from the current search results page.
  collect: (config) => collect(config),
  // Run (or resume) an application on the current job page.
  apply: (payload) => runEasyApply(payload),
  // The job id for the current page (used for APPLICATION_PAGE_READY).
  pageJobId: () => jobIdFrom(location.href),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === "APPLICATION_PAGE_READY") {
    respond({ jobId: ContentAdapter.pageJobId(), readyState: document.readyState });
    return;
  }
  if (message.type === "STOP") { stopRequested = true; respond({ ok: true }); return; }
  if (message.type === "COLLECT") {
    console.log(`[JobCollector] received COLLECT message from background (${ContentAdapter.id})`);
    ContentAdapter.collect(message.config).then(respond).catch(e => { console.error("[JobCollector] collect() threw:", e); respond({ ok: false, error: e.message }); });
    return true;
  }
  if (message.type === "APPLY_JOB" || message.type === "RESUME_APPLY") {
    console.log("[JobCollector] received", message.type, "message from background");
    ContentAdapter.apply(message).then(respond).catch(async e => {
      console.error("[JobCollector] runEasyApply() threw:", e);
      await reportApplicationState({ status: "error", error: e.message });
      respond({ ok: false, error: e.message });
    });
    return true;
  }
});

// Announce readiness only after the message listener can answer the background worker.
chrome.runtime.sendMessage({ type: "CONTENT_READY", href: location.href }).catch(() => {});
