// Floating JobBuddy launcher + sidebar host, injected on every http(s) page.
// UI lives in a closed shadow root (page CSS can't touch it); the sidebar itself is an
// extension iframe (sidebar.html) that talks to this script over a private MessageChannel: the
// port is handed over once (nonce-checked) and page scripts never see the traffic.
(() => {
  if (window.top !== window || window.__jobbuddyLauncher) return;
  window.__jobbuddyLauncher = true;

  const NONCE = crypto.randomUUID();
  const SIDEBAR_URL = `${chrome.runtime.getURL("sidebar.html")}#k=${NONCE}`;
  const SIDEBAR_ORIGIN = new URL(SIDEBAR_URL).origin;
  const LOGO_URL = chrome.runtime.getURL("icons/icon128.png");
  const SITE = location.hostname.replace(/^www\./, "");

  let prefs = { hidden: false, hiddenSites: [], top: 0.42 };
  let shadow, tab, panel, frame, port, toastTimer;
  let isOpen = false;
  let requestedView = null; // e.g. "saved" when the popup opens the panel on that tab

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .tab {
      position: fixed; right: 0; z-index: 2147483646;
      display: flex; align-items: center;
      transform: translateX(8px); transition: transform .28s cubic-bezier(.22,1,.36,1), opacity .2s;
      font: 500 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, system-ui, sans-serif;
    }
    .tab:hover, .tab.dragging { transform: translateX(0); }
    .tab[hidden] { display: none; }
    .launch {
      position: relative; width: 54px; height: 50px; padding: 0 0 0 10px; margin: 0;
      display: flex; align-items: center; cursor: pointer; touch-action: none;
      border: 1px solid rgba(255,255,255,.08); border-right: 0; border-radius: 16px 0 0 16px;
      background: linear-gradient(155deg, #1d2745 0%, #0b1220 70%);
      box-shadow: 0 12px 32px -12px rgba(11,18,32,.75), inset 0 1px 0 rgba(255,255,255,.06);
      outline: none;
    }
    .launch::before {
      content: ""; position: absolute; inset: -1px 0 -1px -1px; border-radius: inherit; pointer-events: none;
      background: linear-gradient(155deg, rgba(52,224,161,.55), rgba(139,124,246,.45) 60%, transparent);
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor; mask-composite: exclude; padding: 1px;
      opacity: 0; transition: opacity .25s;
    }
    .tab:hover .launch::before, .launch:focus-visible::before { opacity: 1; }
    .logo {
      width: 30px; height: 30px; border-radius: 50%; display: block; pointer-events: none;
      box-shadow: 0 0 0 0 rgba(52,224,161,.45); animation: jb-pulse 2.4s ease-out 1s 2;
      transition: transform .25s cubic-bezier(.22,1,.36,1);
    }
    .tab:hover .logo { transform: scale(1.06) rotate(-6deg); }
    @keyframes jb-pulse { 0% { box-shadow: 0 0 0 0 rgba(52,224,161,.45); } 100% { box-shadow: 0 0 0 12px rgba(52,224,161,0); } }
    .label {
      position: absolute; right: calc(100% + 10px); top: 50%; white-space: nowrap; pointer-events: none;
      padding: 7px 10px; border-radius: 9px; color: #e8ecf5; background: #0b1220;
      box-shadow: 0 8px 24px -8px rgba(11,18,32,.6);
      opacity: 0; transform: translate(6px, -50%); transition: opacity .18s, transform .18s;
    }
    .label kbd {
      margin-left: 6px; padding: 1px 5px; border-radius: 5px; font: inherit; font-size: 11px;
      color: #9fb0c8; background: rgba(255,255,255,.08);
    }
    .tab:hover:not(.dragging) .label { opacity: 1; transform: translate(0, -50%); }
    .dismiss {
      position: absolute; top: -7px; left: -7px; width: 20px; height: 20px; padding: 0; margin: 0;
      display: grid; place-items: center; cursor: pointer;
      border: 1px solid rgba(255,255,255,.12); border-radius: 50%;
      color: #cbd5e1; background: #1a2238; box-shadow: 0 4px 10px rgba(0,0,0,.3);
      opacity: 0; transform: scale(.7); transition: opacity .15s, transform .15s, background .15s;
    }
    .dismiss:hover { background: #2a3452; color: #fff; }
    .tab:hover:not(.dragging) .dismiss { opacity: 1; transform: scale(1); }
    .dismiss svg { width: 10px; height: 10px; }

    .panel {
      position: fixed; top: 0; right: 0; z-index: 2147483647;
      width: min(400px, 100vw); height: 100vh; height: 100dvh;
      transform: translateX(calc(100% + 32px)); visibility: hidden;
      transition: transform .34s cubic-bezier(.22,1,.36,1), visibility 0s linear .34s;
      box-shadow: -28px 0 70px -24px rgba(15,23,42,.45), -1px 0 0 rgba(15,23,42,.08);
      border-radius: 18px 0 0 18px; overflow: hidden; background: #f6f7fb;
    }
    .panel.open { transform: none; visibility: visible; transition: transform .34s cubic-bezier(.22,1,.36,1); }
    .panel iframe { width: 100%; height: 100%; border: 0; display: block; color-scheme: normal; }

    .toast {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
      display: flex; align-items: center; gap: 12px; padding: 10px 10px 10px 14px; border-radius: 12px;
      font: 500 13px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, system-ui, sans-serif;
      color: #e8ecf5; background: #0b1220; box-shadow: 0 16px 40px -12px rgba(11,18,32,.6);
      opacity: 0; transform: translateY(10px); pointer-events: none; transition: opacity .2s, transform .2s;
    }
    .toast.show { opacity: 1; transform: none; pointer-events: auto; }
    .toast button {
      padding: 6px 10px; border: 0; border-radius: 8px; cursor: pointer;
      font: inherit; font-size: 12px; font-weight: 600; line-height: 1; color: #34e0a1; background: rgba(52,224,161,.1);
    }
    .toast button:hover { background: rgba(52,224,161,.18); }

    @media (prefers-reduced-motion: reduce) {
      .tab, .panel, .label, .dismiss, .toast, .logo { transition: none !important; animation: none !important; }
    }
  `;

  init();

  async function init() {
    try {
      const { launcher } = await chrome.storage.local.get("launcher");
      prefs = { ...prefs, ...(launcher || {}) };
    } catch { /* extension reloaded; keep defaults */ }
    mount();
    render();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.launcher) return;
      prefs = { ...prefs, ...(changes.launcher.newValue || {}) };
      render();
      post({ type: "page", page: pageInfo() });
    });
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "TOGGLE_SIDEBAR") { toggle(); sendResponse({ ok: true }); }
      else if (message?.type === "OPEN_SIDEBAR") { open(message.view); sendResponse({ ok: true }); }
      else if (message?.type === "GET_PAGE_INFO") sendResponse({ ok: true, page: pageInfo() });
      else if (message?.type === "EXTRACT_JOB") sendResponse({ ok: true, data: extractJob() });
    });
    window.addEventListener("resize", positionTab);
  }

  function mount() {
    const host = document.createElement("jobbuddy-root");
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>${CSS}</style>
      <div class="tab" hidden>
        <button class="launch" type="button" aria-label="Open JobBuddy">
          <img class="logo" alt="" src="${LOGO_URL}">
          <span class="label">JobBuddy<kbd>Alt J</kbd></span>
        </button>
        <button class="dismiss" type="button" aria-label="Hide JobBuddy on this site">
          <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 2l6 6M8 2L2 8"/></svg>
        </button>
      </div>
      <aside class="panel" aria-label="JobBuddy" role="dialog"></aside>
      <div class="toast" role="status"><span class="toast-text"></span><button type="button" class="undo">Undo</button></div>
    `;
    document.documentElement.appendChild(host);
    tab = shadow.querySelector(".tab");
    panel = shadow.querySelector(".panel");
    shadow.querySelector(".dismiss").addEventListener("click", hideOnSite);
    shadow.querySelector(".undo").addEventListener("click", () => { setSiteHidden(false); hideToast(); });
    enableDrag(shadow.querySelector(".launch"));
  }

  function render() {
    const hidden = prefs.hidden || prefs.hiddenSites.includes(SITE);
    tab.hidden = hidden || isOpen;
    positionTab();
  }

  function positionTab() {
    const ratio = Math.min(Math.max(Number(prefs.top) || 0.42, 0), 1);
    const max = window.innerHeight - 50 - 16;
    tab.style.top = `${Math.round(Math.max(16, Math.min(max, ratio * window.innerHeight)))}px`;
  }

  // Click to open; press-and-drag moves the tab vertically and remembers the position.
  function enableDrag(button) {
    let startY = 0, startTop = 0, dragging = false, pointerId = null;
    button.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      pointerId = event.pointerId;
      startY = event.clientY;
      startTop = tab.getBoundingClientRect().top;
      dragging = false;
      button.setPointerCapture(pointerId);
    });
    button.addEventListener("pointermove", event => {
      if (event.pointerId !== pointerId) return;
      const delta = event.clientY - startY;
      if (!dragging && Math.abs(delta) < 5) return;
      dragging = true;
      tab.classList.add("dragging");
      const top = Math.max(16, Math.min(window.innerHeight - 66, startTop + delta));
      tab.style.top = `${top}px`;
    });
    button.addEventListener("pointerup", event => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      tab.classList.remove("dragging");
      if (!dragging) return open();
      prefs.top = tab.getBoundingClientRect().top / window.innerHeight;
      savePrefs();
    });
    button.addEventListener("pointercancel", () => { pointerId = null; tab.classList.remove("dragging"); });
    button.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
    });
  }

  function open(view = null) {
    requestedView = view;
    if (!frame) {
      frame = document.createElement("iframe");
      frame.src = SIDEBAR_URL;
      frame.title = "JobBuddy";
      frame.allow = "clipboard-write";
      frame.addEventListener("load", connectFrame);
      panel.appendChild(frame);
    }
    isOpen = true;
    panel.classList.add("open");
    render();
    sendPage("opened");
    setTimeout(() => frame?.focus(), 60);
  }

  function close() {
    isOpen = false;
    panel.classList.remove("open");
    render();
  }

  function toggle() { isOpen ? close() : open(); }

  function connectFrame() {
    port?.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = event => onFrameMessage(event.data);
    frame.contentWindow.postMessage({ type: "connect", jb: NONCE }, SIDEBAR_ORIGIN, [channel.port2]);
  }

  function post(message) {
    port?.postMessage(message);
  }

  // Before the iframe connects there is no port; the view request then rides on the "ready" reply.
  function sendPage(type) {
    if (!port) return;
    post({ type, page: pageInfo(), view: requestedView });
    requestedView = null;
  }

  function onFrameMessage(message) {
    if (!message) return;
    if (message.type === "ready") sendPage("page");
    else if (message.type === "close") close();
    else if (message.type === "extract") post({ type: "extracted", data: extractJob() });
    else if (message.type === "setSiteHidden") setSiteHidden(Boolean(message.hidden));
  }

  function hideOnSite(event) {
    event.stopPropagation();
    setSiteHidden(true);
    showToast(`Hidden on ${SITE}. Press Alt+J anytime.`);
  }

  function setSiteHidden(hidden) {
    const sites = new Set(prefs.hiddenSites);
    hidden ? sites.add(SITE) : sites.delete(SITE);
    prefs.hiddenSites = [...sites];
    savePrefs();
    render();
  }

  function savePrefs() {
    chrome.storage.local.set({ launcher: prefs }).catch(() => {});
  }

  function showToast(text) {
    const toast = shadow.querySelector(".toast");
    toast.querySelector(".toast-text").textContent = text;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 5000);
  }

  function hideToast() { shadow.querySelector(".toast").classList.remove("show"); }

  function pageInfo() {
    return {
      url: canonicalUrl(),
      host: SITE,
      title: document.title,
      hasJob: Boolean(jsonLdJob() || siteFields().title),
      hiddenOnSite: prefs.hiddenSites.includes(SITE)
    };
  }

  // ---------- Job extraction ----------

  const SITE_SELECTORS = [
    { match: /linkedin\.com$/, title: ".job-details-jobs-unified-top-card__job-title, .top-card-layout__title, .jobs-unified-top-card__job-title",
      company: ".job-details-jobs-unified-top-card__company-name, .topcard__org-name-link, .jobs-unified-top-card__company-name",
      location: ".job-details-jobs-unified-top-card__primary-description-container .tvm__text, .topcard__flavor--bullet",
      description: "#job-details, .jobs-description__content, .show-more-less-html__markup" },
    { match: /indeed\./, title: "[data-testid='jobsearch-JobInfoHeader-title'], h1.jobsearch-JobInfoHeader-title",
      company: "[data-testid='inlineHeader-companyName'], [data-company-name]",
      location: "[data-testid='inlineHeader-companyLocation'], [data-testid='job-location']",
      description: "#jobDescriptionText" },
    { match: /naukri\.com$/, title: "[class*='jd-header-title']", company: "[class*='jd-header-comp-name'] a, [class*='jd-header-comp-name']",
      location: "[class*='jhc__location']", description: "[class*='job-desc']" },
    { match: /greenhouse\.io$/, title: ".app-title, .job__title h1, h1.section-header", company: ".company-name",
      location: ".location, .job__location", description: "#content, .job__description" },
    { match: /lever\.co$/, title: ".posting-headline h2", company: ".main-header-logo img[alt]",
      location: ".posting-categories .location, .posting-categories .sort-by-location",
      description: "[data-qa='job-description'], .section-wrapper.page-full-width" },
    { match: /glassdoor\./, title: "[data-test='job-title']", company: "[data-test='employer-name']",
      location: "[data-test='location']", description: "[class*='JobDetails_jobDescription']" },
    { match: /wellfound\.com$/, title: "h1", company: "a[href*='/company/'] span, a[href*='/company/']",
      location: "[class*='location']", description: "[class*='description']" }
  ];

  const JOB_BOARDS = /linkedin|indeed|naukri|glassdoor|monster|wellfound|greenhouse|lever|workday|instahyre|foundit|shine/i;

  function extractJob() {
    const ld = jsonLdJob() || {};
    const site = siteFields();
    const selection = String(window.getSelection() || "").trim();
    const titled = titleParts();
    // On job boards the tab title tracks the selected job ("Title | Company | LinkedIn"), which beats
    // guessing from DOM that also contains the results list.
    const board = JOB_BOARDS.test(SITE);
    const title = clean(ld.title || site.title || (board && titled.title) || document.querySelector("h1")?.innerText || titled.title || document.title);
    const description = selection.length > 120 ? selection : (ld.description || site.description || descriptionByHeading() || largestTextBlock());
    const company = companyName(clean(ld.company) || site.company || (board && titled.company) || companyFromDom() || companyFromHost() || titled.company || companyFromOwnDomain() || siteNameCompany());
    return {
      title: title.slice(0, 200),
      company: company.slice(0, 160),
      location: clean(ld.location || site.location).slice(0, 160),
      salary: clean(ld.salary).slice(0, 80),
      employmentType: clean(ld.employmentType).slice(0, 60),
      description: tidy(description).slice(0, 20000),
      jobId: linkedInJobId(),
      easyApply: hasEasyApply(),
      agency: /\b(on behalf of (our|a) client|our client is|recruitment (agency|consultan)|staffing (agency|firm))/i.test(description || ""),
      url: canonicalUrl(),
      source: ld.title ? "structured" : selection.length > 120 ? "selection" : site.title ? "site" : "page"
    };
  }

  function jsonLdJob() {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(script.textContent); } catch { continue; }
      const queue = [data].flat();
      while (queue.length) {
        const node = queue.shift();
        if (!node || typeof node !== "object") continue;
        if (Array.isArray(node["@graph"])) queue.push(...node["@graph"]);
        const type = [node["@type"]].flat().map(String);
        if (!type.includes("JobPosting")) continue;
        const org = [node.hiringOrganization].flat()[0];
        const place = [node.jobLocation].flat()[0]?.address || {};
        const remote = /TELECOMMUTE/i.test(node.jobLocationType || "") ? "Remote" : "";
        return {
          title: node.title,
          company: typeof org === "string" ? org : org?.name,
          location: [place.addressLocality, place.addressRegion, place.addressCountry?.name || place.addressCountry]
            .filter(v => typeof v === "string" && v).join(", ") || remote,
          description: htmlToText(node.description || ""),
          employmentType: [node.employmentType].flat().filter(Boolean).join(", ").replace(/_/g, " ").toLowerCase(),
          salary: salaryText(node.baseSalary)
        };
      }
    }
    return null;
  }

  function salaryText(base) {
    const value = base?.value;
    if (!value) return "";
    const amount = typeof value === "object"
      ? [value.minValue, value.maxValue].filter(v => v != null).join(" – ") || value.value
      : value;
    if (amount == null || amount === "") return "";
    const unit = value.unitText ? ` / ${String(value.unitText).toLowerCase()}` : "";
    return `${base.currency ? base.currency + " " : ""}${amount}${unit}`;
  }

  // ---------- Company fallbacks (job boards rarely expose it in one stable place) ----------

  const COMPANY_SELECTORS = [
    "[itemprop='hiringOrganization'] [itemprop='name']", "[itemprop='hiringOrganization']",
    "[data-testid*='company' i]", "[data-test*='employer' i]", "[data-company-name]",
    "[class*='company-name' i]", "[class*='companyName' i]", "[class*='company_name' i]", "[class*='employer-name' i]",
    "a[href*='/company/']", "a[href*='/companies/']", "a[href*='/cmp/']",
    "[aria-label^='Company, ' i]", "[class*='company' i]"
  ].join(", ");

  // First company-looking element after the job title, so sidebars/lists above it don't win.
  function companyFromDom() {
    const anchor = document.querySelector("h1, [class*='job-title' i], [class*='jobTitle' i]");
    for (const el of document.querySelectorAll(COMPANY_SELECTORS)) {
      if (anchor && el !== anchor && !anchor.contains(el) && !(anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const label = el.getAttribute("aria-label")?.match(/^company,\s*(.+?)\.?$/i)?.[1];
      const text = companyName(label || el.getAttribute("data-company-name") || el.innerText || el.textContent || "");
      if (text.length >= 2 && text.length <= 80 && !JOB_BOARDS.test(text) && !/^(company|about|follow|view|see|jobs?)\b/i.test(text)) return text;
    }
    return "";
  }

  // Hosted career pages carry the company in the URL: boards.greenhouse.io/acme, acme.wd1.myworkdayjobs.com, careers.acme.com …
  function companyFromHost() {
    const path = location.pathname.split("/").filter(Boolean);
    const boards = /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|recruitee\.com|breezy\.hr)$/;
    if (boards.test(SITE) && path[0] && !/^(jobs?|embed|o|v\d)$/i.test(path[0])) return slugToName(path[0]);
    const sub = SITE.match(/^([a-z0-9-]+)\.(wd\d+\.myworkdayjobs\.com|bamboohr\.com|zohorecruit\.\w+|freshteam\.com|keka\.com|darwinbox\.in)$/i);
    return sub ? slugToName(sub[1]) : "";
  }

  // Weakest guess: careers.acme.com or acme.com/careers → "Acme".
  function companyFromOwnDomain() {
    const own = SITE.match(/^(?:careers?|jobs)\.([a-z0-9-]+)\.[a-z.]+$/i) || (/\/(careers?|jobs)\b/i.test(location.pathname) && SITE.match(/^([a-z0-9-]+)\.[a-z.]{2,6}$/i));
    if (own && !JOB_BOARDS.test(own[1])) return slugToName(own[1]);
    return "";
  }

  // "Engineer at Acme | LinkedIn", "Acme hiring Engineer in Pune | LinkedIn", "Engineer - Acme - Pune | Indeed.com"
  function titleParts() {
    for (const raw of [meta("og:title"), document.title]) {
      // Drop only short trailing board labels ("LinkedIn", "Naukri.com"), not whole titles that mention a board.
      const parts = String(raw || "").replace(/^\(\d+\+?\)\s*/, "").replace(/\s+-\s+[\w.]+\s*$/, m => JOB_BOARDS.test(m) ? "" : m)
        .split(/\s+[|·–—]\s+/).map(clean).filter(part => part && !(JOB_BOARDS.test(part) && part.length < 25));
      const text = parts[0] || "";
      if (JOB_BOARDS.test(SITE) && parts.length >= 2) return { title: parts[0], company: parts[1] };
      let m = text.match(/^(.+?)\s+(?:job\s+)?at\s+(.+)$/i);
      if (m) return { title: m[1], company: m[2] };
      m = text.match(/^(.+?)\s+hiring\s+(.+?)(?:\s+in\s+.+)?$/i);
      if (m) return { title: m[2], company: m[1] };
      const dashed = text.split(/\s+-\s+/);
      if (JOB_BOARDS.test(SITE) && dashed.length >= 3) return { title: dashed[0], company: dashed[1] };
    }
    return {};
  }

  function siteNameCompany() {
    const name = meta("og:site_name") || meta("application-name");
    return name && !JOB_BOARDS.test(name) && !JOB_BOARDS.test(SITE) ? name : "";
  }

  // ---------- LinkedIn Easy Apply ----------

  function linkedInJobId() {
    if (!/linkedin\.com$/.test(SITE)) return "";
    const id = new URLSearchParams(location.search).get("currentJobId") || location.pathname.match(/\/jobs\/view\/(?:[^/]*?-)?(\d+)/)?.[1];
    return /^\d+$/.test(id || "") ? id : "";
  }

  // Same rules as content.js findEasyApplyButton(): the job's own CTA, never filter pills or result cards.
  function hasEasyApply() {
    if (!linkedInJobId()) return false;
    const excluded = [".search-reusables__filters-bar", ".search-reusables__filter-pill-button", "[role='listbox']",
      ".jobs-search-results-list", "li[data-occludable-job-id]", ".job-card-container", ".jobs-similar-jobs-list"].join(",");
    return [...document.querySelectorAll("button, a[href], [role='button']")].some(button => {
      if (button.closest(excluded) || button.hasAttribute("aria-pressed") || button.disabled) return false;
      if (button.getAttribute("aria-disabled") === "true" || !button.getClientRects().length) return false;
      const label = clean(button.getAttribute("aria-label"));
      if (/filter/i.test(label)) return false;
      return /^easy apply(\s|$)/i.test(clean(button.innerText ?? button.textContent)) || /^easy apply(\s|$)/i.test(label);
    });
  }

  // Strip ratings/review counts/followers that sit inside company elements ("Acme 4.1 ★ 1.2k Reviews").
  function companyName(value) {
    return clean(String(value || "").split("\n")[0])
      .replace(/\s+(\d\.\d\b|[★☆]).*$/, "")
      .replace(/\s*[·•|]\s*.*$/, "")
      .replace(/\s+\d[\d,.]*\s*(k\s*)?(reviews?|followers?|employees?|ratings?)\b.*$/i, "")
      .trim();
  }

  function slugToName(slug) {
    return decodeURIComponent(slug).replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase()).trim();
  }

  function siteFields() {
    const rule = SITE_SELECTORS.find(r => r.match.test(SITE));
    if (!rule) return {};
    const read = selector => {
      const el = selector && document.querySelector(selector);
      if (!el) return "";
      return el.tagName === "IMG" ? el.alt : (el.innerText ?? el.textContent);
    };
    return { title: clean(read(rule.title)), company: clean(read(rule.company)), location: clean(read(rule.location)), description: read(rule.description) };
  }

  // The block under an "About the job" / "Job description" heading, without the heading itself.
  function descriptionByHeading() {
    const heading = /^(about the job|job description|description|about the role|role overview|job details|the role|responsibilities)$/i;
    for (const h of document.querySelectorAll("h1, h2, h3, h4, strong, [role='heading']")) {
      if (!heading.test(clean(h.innerText ?? h.textContent))) continue;
      let after = "";
      for (let n = h.nextElementSibling; n; n = n.nextElementSibling) after += `${n.innerText ?? n.textContent}\n`;
      if (after.trim().length >= 150 && after.length < 40000) return after.trim();
      let el = h.parentElement;
      for (let depth = 0; el && depth < 4 && (el.innerText ?? el.textContent ?? "").length < 300; depth++) el = el.parentElement;
      const text = (el?.innerText ?? el?.textContent ?? "").replace(h.innerText ?? h.textContent, "").trim();
      if (text.length >= 150 && text.length < 40000) return text;
    }
    return "";
  }

  function largestTextBlock() {
    const candidates = document.querySelectorAll("[class*='description' i], [id*='description' i], [class*='job-detail' i], article, main");
    let best = "";
    for (const el of candidates) {
      const text = el.innerText || "";
      if (text.length > best.length && text.length < 40000) best = text;
    }
    return best;
  }

  function htmlToText(html) {
    const marked = String(html).replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6])>/gi, "\n").replace(/<li[^>]*>/gi, "• ");
    return new DOMParser().parseFromString(marked, "text/html").body.textContent || "";
  }

  function meta(property) {
    return document.querySelector(`meta[property="${property}"], meta[name="${property}"]`)?.content || "";
  }

  function canonicalUrl() {
    // LinkedIn search/collections pages show the selected job via ?currentJobId=…; store its permanent link.
    const jobId = /linkedin\.com$/.test(SITE) && new URLSearchParams(location.search).get("currentJobId");
    if (jobId && /^\d+$/.test(jobId)) return `https://www.linkedin.com/jobs/view/${jobId}/`;
    const link = document.querySelector('link[rel="canonical"]')?.href;
    // SPA job boards often keep a stale canonical; prefer the live URL when they differ in path.
    return link && new URL(link, location.href).pathname === location.pathname ? link : location.href;
  }

  function clean(value) { return String(value || "").replace(/\s+/g, " ").trim(); }
  function tidy(value) { return String(value || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(); }
})();
