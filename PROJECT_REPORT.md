# Auto-NCD — Project Report

## Executive summary

This repository (now named `Auto-NCD`) contains two related products:

1. A **React/Vite web-based studio and simulator** for demonstrating the workflow, configuring demo settings, inspecting extension source, and downloading an Auto-NCD Chrome extension ZIP.
2. A **Manifest V3 Chrome extension** intended to assist an authorized operator with NCD screening forms on Uttar Pradesh NHM's eKavach portal.

The web studio is not itself the portal automation. The actual portal interaction is implemented by the browser extension's content script and service worker. The extension is configured for `ekavach.nhm.up.gov.in`; it is not a general-purpose form-filling extension.

## What the actual extension does

On the configured eKavach site, the extension can:

- Detect member and screening pages and interact with screening sections such as Personal History, Hypertension, Diabetes, Oral, Breast, Cervical, and COPD.
- Load an Excel/CSV workbook locally in the browser, validate required columns, and map rows in sequence to screening slots.
- Use configured answers for history/question fields, while requiring operator involvement for clinical measurements and certain confirmation or verification steps.
- Preserve existing form values in relevant cases, stop when values/options or page state cannot be confidently resolved, and provide pause/resume and progress recovery behavior.
- Keep extension state, settings, logs, and imported Excel data in `chrome.storage.local`.
- In version 1.9.0, activation-code and device-registration checks are removed from the client workflow. Extension update checks still use a configured external Google Apps Script web app.

The extension interacts with the portal's page DOM; it does not call an eKavach API in this repository. DOM automation can break when the portal changes, and a successful automation step does not independently establish that a clinical entry is correct.

## How the parts fit together

### 1. React studio (the app served at localhost:3000)

`src/main.tsx` mounts the React application in `src/App.tsx`. The studio presents a dashboard, settings, activity/error views, a completed-patient tracker, and a simulated portal workflow.

- `src/components/PortalSimulator.tsx` and sample records in `src/types/screening.ts` power the **demo/simulation**. The simulator uses in-memory React state and timed steps; it does not drive the real Chrome tab or eKavach portal.
- `src/components/SettingsPanel.tsx` edits demo/configuration values. The studio saves these settings in browser `localStorage`.
- `src/components/ExtensionPackageView.tsx` displays the extension source and offers ZIP downloads and installation guidance.
- `src/data/extensionBundle.ts` imports the extension files as raw text and packages them in the browser. The Vite build also invokes `scripts/build-extension-zip.mjs` to build and verify a versioned ZIP.

### 2. Chrome extension

The extension is separate from the React studio:

- `manifest.json` declares Manifest V3, the popup, options page, background service worker, content scripts, permissions, and allowed sites.
- `popup.html` / `popup.js` / `popup.css` provide the toolbar UI and send messages to the background worker.
- `options.html` / `options.js` provide full-page configuration, workbook management, local password protection, and update controls.
- `background.js` is the MV3 service worker. It owns persistent extension state, receives messages, coordinates tabs and automation state, protects local settings, and handles update requests.
- `content.js` runs on the eKavach pages. It observes the page, finds form controls, fills eligible fields, tracks sections, and reports status back to the service worker.
- `native-dialog-bridge.js` is injected into the portal page's main JavaScript world to coordinate supported native confirmation dialogs.
- `excel-parser.js` uses the bundled `libs/xlsx.full.min.js` (SheetJS) to parse files in the browser. The parser validates required columns and numeric values; it does not need to upload a workbook to parse it.

Typical flow: the operator opens and logs into eKavach → opens the extension popup/options and imports a workbook/configures settings → the popup sends a start message to the service worker → the service worker and content script coordinate page/tab work → the content script updates the portal and sends progress back → the popup shows progress and asks the operator to handle gates or exceptions.

### 3. Backend and external services

There is **no application backend implementation in this repository**. Although `express` is listed as a dependency, the app scripts do not start an Express server. The extension points to a Google Apps Script web-app endpoint configured in `api-config.js` for public update checks and release delivery; it no longer sends activation, verification, device-registration, or administrator-panel requests. That deployed script is external to this codebase; its implementation, ownership, security, availability, quotas, and billing cannot be verified here. The extension also allows Google Drive/Google-hosted URLs for update delivery. Removing its client-side admin and activation UI does not change or transfer ownership of that external Google Apps Script project.

The local administrator password only protects settings in a Chrome profile. On first startup after this change, the extension clears the old local password hash and prompts the user to create a new password; it preserves automation settings, imported records, and progress. Passwords are stored as salted PBKDF2 hashes. This local password does not create Google Apps Script administrator access or control eKavach accounts. The existing day-based automation timer remains a separate local control: the local administrator can configure it or disable it for unlimited use. If it is enabled but not activated, automation remains paused until it is configured.

The screening data-entry workflow itself runs in the browser against the portal. The workbook is parsed locally, but its parsed dataset is saved to extension local storage for the automation to use; clear it after use and treat the Chrome profile as sensitive. The portal itself will of course receive whatever the operator submits.

The project has a Gemini package dependency and `metadata.json` describes a Gemini capability, and the README asks for `GEMINI_API_KEY`. However, the application and extension source inspected here contain no Gemini SDK/API call and no server-side Gemini implementation. Do not assume Gemini is active or that setting a key is required for the current workflow.

## Does it cost money to run?

| Item | Expected cost |
|---|---|
| Running the React studio locally | Usually no direct charge, apart from your computer and internet. |
| Running the extension in Chrome | No per-use Chrome fee. It requires a working eKavach account/access. |
| Workbook parsing and local extension logic | No metered API charge in the code inspected. |
| Extension update checks/downloads | Uses the external Google Apps Script/Google-hosted release endpoint; cost depends on its owner's Google account, quotas, and hosting arrangement. It is not required for the core automation workflow, but update checks may fail if the service is unavailable or rejects public requests. |
| Hosting the React studio publicly | May be free on a static host for a small project, or cost money depending on provider, traffic, and domain. |
| Chrome Web Store publishing | Google has historically charged a one-time developer registration fee (commonly US$5); check the current Chrome Web Store developer registration page before budgeting. |
| Gemini | No Gemini call was found, so this code does not appear to incur Gemini usage charges. If Gemini is added later, API billing may apply. |

This table excludes organizational costs, support, secure hosting, legal/compliance review, and maintaining the external update service.

## How to install and deploy

### Try it yourself (unpacked extension)

1. Start the studio with `npm run dev`, then open `http://localhost:3000/`.
2. Download the extension ZIP from the studio or use the latest generated versioned ZIP in `public/`.
3. Extract the ZIP so `manifest.json` is directly inside the extracted folder.
4. In Chrome, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select that folder.
5. Pin the extension. Log into the authorized eKavach portal manually and test on a non-production/test account or approved test records first.

The studio and the extension are distinct: installing/running the studio does not install the extension. The extension needs its site permissions and an authorized eKavach login. No activation code or device registration is required. The external update service is only used for update checks/downloads.

### Publish for other users

1. Obtain authorization to automate the target portal and confirm the portal owner permits it. Do not use real patient records for development or demo testing.
2. Decide whether to retain the external update endpoint or replace it with a release service you control. The original Apps Script owner cannot be removed or reassigned from this repository; ownership must be changed in Google's Apps Script/Drive access controls by its owner. Never embed private API secrets in extension files.
3. Make the workbook mapping and every auto-filled answer clinically and operationally valid for the intended facility. Require a qualified operator to verify measurements and review entries before submission.
4. Test supported portal versions, slow loads, missing fields, disabled sections, session expiry, duplicate/restarted patients, and recovery behavior. Use a staging environment or synthetic records wherever available.
5. Minimize extension permissions/host access, document what is stored locally and for how long, provide a clear-data path, publish a privacy policy, and review Chrome Web Store policies—especially because this extension handles health-related workflows.
6. Increment the version in `manifest.json`, build and inspect the ZIP, then validate the exact ZIP in a clean Chrome profile. The Vite build hook creates the versioned package and removes older matching ZIPs in `public/`, so preserve/archive release files elsewhere before building if you need them.
7. For personal/internal testing, distribute the ZIP or unpacked folder only through an approved channel. For general distribution, upload the packaged extension through the Chrome Web Store developer dashboard, complete the listing/privacy disclosures and review, then publish. For organization-only use, investigate Chrome Enterprise managed deployment and your organization's policies.
8. Maintain a release process: test portal changes, publish versioned updates, monitor support issues, and have a rollback/disable plan.

## Practical recommendations for real-life usefulness

- Treat it as **operator assistance**, not an autonomous clinical decision-maker. Do not use preconfigured defaults as a substitute for patient history or measured values.
- Start with one authorized operator and a small set of synthetic or approved test records; compare every automated field with the source record and portal result before scaling.
- Clarify who is responsible for data accuracy, incident response, and portal compatibility. Automation can save repetitive typing, but it can also enter information into the wrong patient or become inaccurate after a portal UI change.
- Protect the Chrome profile and imported workbooks. The workbook's parsed contents are stored locally by the extension until cleared; they are not made safe merely because there is no app backend.
- Before calling this production-ready, add repeatable automated tests around parsing, field matching, operator gates, failure/recovery, and supported portal versions, and have the portal owner/organization approve the workflow.

## Repository map

- [manifest.json](./manifest.json) — extension registration, permissions, and entry points
- [background.js](./background.js) — extension coordination, persistent state, local password protection, update communication
- [content.js](./content.js) — page-level portal automation
- [popup.js](./popup.js) and [options.js](./options.js) — extension interfaces
- [excel-parser.js](./excel-parser.js) — local workbook parsing and validation
- [src/App.tsx](./src/App.tsx) — React studio and simulator
- [src/components/PortalSimulator.tsx](./src/components/PortalSimulator.tsx) — simulated portal UI
- [src/data/extensionBundle.ts](./src/data/extensionBundle.ts) — in-app extension ZIP generation
- [scripts/build-extension-zip.mjs](./scripts/build-extension-zip.mjs) — build-time ZIP generation and integrity verification

## Evidence limits

This report is based on the checked-in source and configuration, not a live audit of the eKavach portal or the deployed Google Apps Script. It does not certify clinical safety, regulatory compliance, the external service's security, current Chrome Web Store fees, or production readiness.
