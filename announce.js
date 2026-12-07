// Tells the JobBuddy web app this extension's ID, so the app can reach any build (Web Store or
// unpacked from any folder) through externally_connectable. Runs only on JobBuddy's own pages.
(() => {
  const announce = () =>
    window.postMessage({ type: "JOBBUDDY_EXTENSION_ID", id: chrome.runtime.id }, location.origin);
  window.addEventListener("message", event => {
    if (event.source === window && event.data?.type === "JOBBUDDY_EXTENSION_ID_REQUEST") announce();
  });
  announce();
})();
