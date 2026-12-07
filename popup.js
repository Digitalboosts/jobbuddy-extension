// Toolbar popup: quick-save a job, auto-filled from the active tab when the launcher is on it.
const $ = selector => document.querySelector(selector);
const form = $("#job-form");
let tab = null;
let page = null; // set when launcher.js is running in the active tab
let toastTimer;

async function toTab(type, extra = {}) {
  if (!tab?.id) return null;
  return chrome.tabs.sendMessage(tab.id, { type, ...extra }).catch(() => null);
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const response = await toTab("GET_PAGE_INFO");
  page = response?.page || null;
  $("#fetch").hidden = !page;
  $("#open-panel").hidden = !page;
  if (page?.hasJob) {
    $("#fetch").classList.add("detected");
    $("#fetch-sub").textContent = `Job posting detected on ${page.host}`;
  }
  const draft = (await chrome.storage.session?.get("popupDraft").catch(() => ({})))?.popupDraft;
  if (draft?.tabUrl === tab?.url) for (const name of ["title", "company", "description"]) form.elements[name].value = draft[name] || "";
  updateCount();
  renderCount();
  form.title.focus();
}

$("#fetch").addEventListener("click", async () => {
  const button = $("#fetch");
  button.classList.add("loading");
  $("#fetch-title").textContent = "Reading this page…";
  $("#fetch-cta").textContent = "";
  const [response] = await Promise.all([toTab("EXTRACT_JOB"), new Promise(r => setTimeout(r, 400))]);
  button.classList.remove("loading");
  $("#fetch-title").textContent = "Auto-fill from this page";
  $("#fetch-cta").textContent = "Fetch";
  const data = response?.data || {};
  let filled = 0;
  for (const name of ["title", "company", "description"]) {
    const value = (data[name] || "").trim();
    if (!value) continue;
    const input = form.elements[name];
    input.value = value;
    input.classList.remove("filled");
    void input.offsetWidth;
    input.classList.add("filled");
    input.closest(".field").classList.remove("invalid");
    filled++;
  }
  page.extracted = data;
  updateCount();
  saveDraft();
  toast(filled ? `Filled ${filled} fields from this page` : "Couldn't find job details here. Try selecting the description first.", !filled);
});

form.addEventListener("input", event => {
  event.target.closest(".field")?.classList.remove("invalid");
  updateCount();
  saveDraft();
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  const missing = ["title", "company"].filter(name => !form.elements[name].value.trim());
  for (const name of missing) {
    const field = form.elements[name].closest(".field");
    field.classList.remove("invalid");
    void field.offsetWidth;
    field.classList.add("invalid");
  }
  if (missing.length) return form.elements[missing[0]].focus();

  const extracted = page?.extracted || {};
  const { updated } = await saveTrackedJob({
    title: form.title.value.trim(),
    company: form.company.value.trim(),
    description: form.description.value.trim(),
    location: extracted.location || "",
    salary: extracted.salary || "",
    agency: Boolean(extracted.agency),
    url: extracted.url || page?.url || (/^https?:/.test(tab?.url || "") ? tab.url : ""),
    source_host: page?.host || ""
  });

  const submit = $("#submit");
  submit.classList.add("done");
  submit.querySelector(".btn-label").textContent = updated ? "Updated" : "Saved to tracker";
  form.reset();
  updateCount();
  chrome.storage.session?.remove("popupDraft").catch(() => {});
  renderCount();
  setTimeout(() => {
    submit.classList.remove("done");
    submit.querySelector(".btn-label").textContent = "Save Job";
  }, 1600);
});

$("#open-panel").addEventListener("click", async () => {
  await toTab("OPEN_SIDEBAR");
  window.close();
});

$("#saved-link").addEventListener("click", async () => {
  if (page) await toTab("OPEN_SIDEBAR", { view: "saved" });
  else await chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" });
  window.close();
});

$("#board-link").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "OPEN_FRONTEND" });
  window.close();
});

const menu = $("#menu");
const menuBtn = $("#menu-btn");
function setMenu(open) { menu.hidden = !open; menuBtn.setAttribute("aria-expanded", String(open)); }
menuBtn.addEventListener("click", event => { event.stopPropagation(); setMenu(menu.hidden); });
document.addEventListener("click", event => { if (!menu.contains(event.target)) setMenu(false); });
menu.addEventListener("click", async event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action) return;
  await chrome.runtime.sendMessage({ type: action === "settings" ? "OPEN_OPTIONS" : "OPEN_FRONTEND" });
  window.close();
});

function updateCount() {
  const n = form.description.value.length;
  $("#desc-count").textContent = n ? `${n.toLocaleString()} chars` : "";
}

async function renderCount() {
  const { trackedJobs = [] } = await chrome.storage.local.get("trackedJobs");
  $("#saved-count").textContent = trackedJobs.length;
}

// Keep what the user typed if the popup closes (e.g. clicking into the page to copy text).
function saveDraft() {
  const draft = { tabUrl: tab?.url };
  for (const name of ["title", "company", "description"]) draft[name] = form.elements[name].value;
  chrome.storage.session?.set({ popupDraft: draft }).catch(() => {});
}

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("error", isError);
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 2600);
}

init();
