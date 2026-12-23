# Auto-NCD

Auto-NCD contains a React/Vite studio and a separate Chrome extension for operator-assisted NCD screening workflows on Uttar Pradesh NHM's eKavach portal.

The studio is a simulator and extension packager; it does not automate the live portal. The Manifest V3 extension runs in Chrome, reads eligible local Excel/CSV data, and assists with portal form entry. Operators remain responsible for reviewing information and completing clinical decisions.

## Run the studio

Requirements: Node.js and npm.

```powershell
npm install --legacy-peer-deps
npm run dev
```

Open `http://localhost:3000`. The legacy peer-dependency option may be needed because of the current Vite/esbuild dependency constraints.

## Install the extension locally

1. In the studio, download the Auto-NCD extension ZIP, or use the latest `public/Auto-NCD v*.zip`.
2. Extract the ZIP. `manifest.json` should be at the extracted folder's top level.
3. Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the extracted folder.
4. Pin **Auto-NCD**, sign in to an authorized eKavach account, and test only with approved test records before operational use.

The extension needs no activation code or Gemini API key. Its optional update checks use an external Google Apps Script endpoint configured in `api-config.js`; that service is not hosted or administered by this repository. Core automation runs in Chrome, but imported workbook data is retained in Chrome local storage until cleared. Do not use real patient information for development or commit patient data to Git.

## Build and safety notes

```powershell
npm run lint
npm run build
```

The build produces the studio assets and verifies a versioned extension ZIP. Its packaging script removes older Auto-NCD/NAND NCD ZIP archives from `public/`; save any release archives you need before building.

This software assists an operator; it is not a clinical decision system. Confirm authorization to use the target portal and verify every entry before submission.

For architecture, behavior, limitations, and deployment guidance, see [PROJECT_REPORT.md](./PROJECT_REPORT.md).
