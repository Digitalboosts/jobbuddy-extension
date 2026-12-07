// Return only an installation started from an allowed JobBuddy onboarding page.
const JOBBUDDY_STORE_ID = "obeaafndjmgcjkildmfkbbpjbbklfamp";
const INSTALL_FLOW_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function allowedOrigins() {
  const allowed = chrome.runtime.getManifest().externally_connectable?.matches || [];
  return allowed.map(pattern => {
    try { return new URL(pattern.replace(/\/\*$/, "/")).origin; }
    catch { return null; }
  }).filter(Boolean);
}

function ownStoreUrl(tab) {
  try {
    const store = new URL(tab.url || "");
    const extensionId = store.pathname.split("/").filter(Boolean).at(-1);
    if (store.origin !== "https://chromewebstore.google.com" ||
        !store.pathname.startsWith("/detail/") ||
        ![chrome.runtime.id, JOBBUDDY_STORE_ID].includes(extensionId)) return null;
    return store;
  } catch {
    return null;
  }
}

function hasInstallMarker(tab) {
  const store = ownStoreUrl(tab);
  return Boolean(store && (store.searchParams.has("jobbuddy_install_id") || store.searchParams.has("jobbuddy_return_to")));
}

// The onboarding URL written by JobBuddy right before it opened the store.
function returnTarget(href, flowId) {
  try {
    if (!flowId || !INSTALL_FLOW_ID.test(flowId)) return null;
    const target = new URL(href || "");
    if (target.username || target.password || target.pathname !== "/onboarding" ||
        target.searchParams.get("new") !== "1" ||
        target.searchParams.get("step") !== "extension" ||
        target.searchParams.get("install_flow") !== flowId) return null;
    return allowedOrigins().includes(target.origin) ? target : null;
  } catch {
    return null;
  }
}

function newestFirst(tabs) {
  return [...tabs].sort((a, b) => Number(b.active) - Number(a.active) ||
    (b.lastAccessed || 0) - (a.lastAccessed || 0));
}

function onboardingInstallIntent(tab) {
  const store = ownStoreUrl(tab);
  if (!store) return null;
  const flowId = store.searchParams.get("jobbuddy_install_id");
  const target = returnTarget(store.searchParams.get("jobbuddy_return_to"), flowId);
  return target ? { storeTab: tab, flowId, target } : null;
}

// The Web Store can rewrite its URL and drop our markers. Then the onboarding tab that is
// waiting for this install (its install_flow is set before the store opens) is the proof.
async function waitingOnboardingIntent(storeTabs) {
  const pages = await chrome.tabs.query({ url: allowedOrigins().map(origin => `${origin}/onboarding*`) });
  const page = newestFirst(pages.filter(tab => {
    try { return returnTarget(tab.url, new URL(tab.url).searchParams.get("install_flow")); }
    catch { return false; }
  }))[0];
  if (!page) return null;
  const target = new URL(page.url);
  const ownStores = storeTabs.filter(tab => ownStoreUrl(tab) && tab.id !== page.id);
  const storeTab = newestFirst(ownStores.filter(tab => tab.windowId === page.windowId))[0] ||
    newestFirst(ownStores)[0];
  return { storeTab, flowId: target.searchParams.get("install_flow"), target };
}

async function returnToJobBuddyAfterInstall() {
  const storeTabs = await chrome.tabs.query({ url: "https://chromewebstore.google.com/detail/*" });
  let intent = newestFirst(storeTabs.filter(onboardingInstallIntent))
    .map(onboardingInstallIntent)[0];
  // A store tab that still carries markers but fails validation is never trusted.
  if (!intent && !storeTabs.some(hasInstallMarker)) intent = await waitingOnboardingIntent(storeTabs);
  if (!intent) return;

  const { storeTab, flowId, target } = intent;
  const candidates = await chrome.tabs.query({ url: `${target.origin}/onboarding*` });
  const original = candidates.find(tab => {
    try {
      const url = new URL(tab.url || "");
      return tab.id !== storeTab?.id && url.origin === target.origin &&
        url.pathname === "/onboarding" && url.searchParams.get("install_flow") === flowId;
    } catch { return false; }
  });

  let destination;
  if (original) {
    // Reload makes externally_connectable available to a page opened before installation.
    if (original.url === target.href) {
      destination = await chrome.tabs.update(original.id, { active: true });
      await chrome.tabs.reload(original.id);
    } else {
      destination = await chrome.tabs.update(original.id, { active: true, url: target.href });
    }
  } else {
    destination = await chrome.tabs.create({ url: target.href, active: true, windowId: storeTab?.windowId });
  }
  if (destination?.windowId !== undefined) {
    await chrome.windows.update(destination.windowId, { focused: true });
  }
  // Only close this flow's store tab, after the destination is available.
  if (storeTab?.id !== undefined) await chrome.tabs.remove(storeTab.id);
}
