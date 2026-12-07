# JobBuddy — Chrome Extension

Collects search results and visible job details from the logged-in LinkedIn Jobs page into `{ "jobs": [...] }` JSON. It is driven by the JobBuddy website (Next.js frontend): when you click **Collect Jobs** on the dashboard, the extension opens a LinkedIn tab, applies the filters, and collects and stores the data job by job.

## Install

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select the `linkedin-job-collector` folder.
4. Copy the **Extension ID** from the extension card and set it as `NEXT_PUBLIC_LINKEDIN_EXTENSION_ID` in the JobBuddy frontend `.env` (this connects the two).
5. Right-click the extension icon → **Options** to view or change the frontend URL (default `https://jobbuddy.pro`; use `http://localhost:4028` for local development), experience years, delay and API sync settings.

## Website-driven flow

### Automatic onboarding return (1.0.1)

JobBuddy's **Add to Chrome** link includes `jobbuddy_install_id` (a UUID) and
`jobbuddy_return_to` (the saved `/onboarding?new=1&step=extension&install_flow=…` URL).
On a fresh install, `install-return.js` finds that marked store tab, validates
the origin against `externally_connectable.matches`, and returns to the original
onboarding tab with the matching UUID. It reloads the page to expose extension
messaging; if the original tab is gone, it opens a replacement in the store window.
Only after returning successfully does it close that installation's store tab.
Updates, direct store installs and unrelated store tabs are left alone. Existing
configuration and collected jobs are preserved. No additional permissions are needed.

The website automatically checks PING and displays its animated success state.
Upload the **1.0.1** release ZIP to the Chrome Web Store to enable automatic return
for public installations. For local testing, load this folder unpacked; add any
new deployed website origin to `externally_connectable.matches` before releasing.
Checks: `node --test tests/*.test.cjs` (includes install, update, return validation,
missing original tab, and failed tab operations).

### Collection and applications

1. On the dashboard, set the filters and **Total jobs to collect / apply**, then click **Collect Jobs**. The extension only collects jobs; it does not apply automatically.
2. After collection, click **Match with Resume**. This calls the `/jobs/match/` API and shows scores on the dashboard.
3. Review the scores and click **Apply** on an individual job. One click applies to that job only; the next job does not start on its own.
4. For every empty question in the Easy Apply popup, the extension calls `POST /application/answer/` (Bearer token, questions + preferences) and fills the answers straight into the LinkedIn form. A `null` answer is not guessed. If a required question still cannot be filled (no answer, or an answer that does not fit the field), the extension asks once more with a screenshot of the form and fills that answer. When LinkedIn marks an answer invalid (e.g. "Please enter a valid ..."), the question goes straight to the API with a screenshot showing the error, and the new answer is filled (up to 3 tries per question). Only if this also fails does that job's attempt end in an error (you can finish it manually in the LinkedIn tab); no form is shown on the dashboard. The resume is uploaded automatically from the saved profile.
5. The application attempt limit is persisted in extension storage. Both submitted and failed attempts count; duplicate jobs and concurrent Apply requests are blocked. Match scores and application statuses survive a page refresh.
6. **Stop** halts the active operation. After an update, reload the extension and refresh the LinkedIn and JobBuddy tabs.

Clicking the extension icon opens a quick-save popup (`popup.html`): job title, company and description, with **Fetch** to auto-fill from the current tab, **Open full panel** for the on-page sidebar, and **Job Board** to open the configured frontend URL. Collection is started from the website; Settings lives in the popup's ⋮ menu.

## Quick-access sidebar

`launcher.js` adds a draggable JobBuddy tab to the right edge of every http(s) page (hide per site with its ×; **Alt+J** toggles the panel anywhere). The panel is `sidebar.html` in an isolated iframe: add a job (auto-filled from JSON-LD `JobPosting` data, site-specific selectors or selected text) and manage saved jobs. Jobs are stored locally as `trackedJobs`; the website can read them with the external `GET_TRACKED_JOBS` message.

### One-click Easy Apply

When **Fetch** runs on a LinkedIn job that has an enabled **Easy Apply** button, the sidebar shows **Apply with JobBuddy**. It saves the job and runs the same apply flow as the dashboard (`startManualApplication`), shows live progress, and marks the tracked job **Applied** on submit. Saved Easy Apply jobs get an **Easy Apply** chip too. External "Apply ↗" jobs are not automated.

Apply needs the user's backend session. The extension keeps it as `jobbuddySession`, which survives `CLEAR_APPLICATION`. It is saved automatically on every dashboard `START_APPLY`; the website should also send it right after login and clear it on logout:

```js
chrome.runtime.sendMessage(EXTENSION_ID, { type: "SET_SESSION", backend: { apiBaseUrl, token, preferences }, profile });
chrome.runtime.sendMessage(EXTENSION_ID, { type: "CLEAR_SESSION" });
```

## Output

Each object includes job ID, title, company, location, canonical URL, search metadata, posting age, description, header details, criteria, hiring team, company section, experience mentions, collection status/errors, and an unscored `match` placeholder.

## Important

- The extension does not bypass CAPTCHA, login, access control or LinkedIn rate limits.
- Keep a slow, human-scale delay (recommended 1500–3000 ms).
- If LinkedIn changes its UI, the selectors in `content.js` may need updating.
- The API token is stored in `chrome.storage.local` in the local browser profile. Use a backend proxy for highly sensitive, long-lived secrets.

## Automatic resume upload

On the Easy Apply resume step, the extension calls the authenticated `GET /resume/`, downloads the last URL in `uploaded_resume_urls`, and uploads it to the LinkedIn file input. Plain URL lists are expected in append order (last = latest); for timestamped records the newest timestamp is used. `resume_information.uploaded_resume_urls` is also supported. Generated resumes and unrelated profile URLs are not used.

The dashboard never asks for a resume file manually. A missing/expired file, a download failure or a LinkedIn upload validation failure becomes an application error; update the resume in your profile and retry the application. The backend bearer token is not forwarded to signed storage URLs.

Checks: `node --test tests/*.test.cjs`. Live LinkedIn uploads must be verified in the browser.

## Apply attempt limit

The dashboard's **Total jobs to collect / apply** field (default 5, allowed 1–100) limits both the total unique collected jobs and the manual application attempts, including failures. `Max pages` and `Max jobs / page` do not override the total limit. API callers can send `config.maxTotalJobs` for collection and `config.application.maxApplications` for applying. The dashboard sends the same number for both; for older dashboard messages the application limit is also applied to collection. The extension enforces this limit on individual Apply requests too; collected jobs that were not attempted keep their collection status.

Resume input detection supports hidden inputs, portal inputs outside the modal, upload labels and open shadow roots. If no upload control is found, it still waits for a delayed input to mount.
# JobBuddy-extension
