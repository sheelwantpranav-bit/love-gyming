# Love Gyming — Static Offline-First Gym Tracker (Cloudflare Pages + GitHub Sync)

A 100% static, offline-first **Android PWA** gym workout tracker powered by on-phone **IndexedDB (Dexie.js)**, built with **Vite + `vite-plugin-pwa`**, and deployable free on **Cloudflare Pages**. Includes optional **Private GitHub Sync** exporting clean text-only workout data (`data/workouts.json` and `data/summary.md`) for an AI agent while keeping all progress photos **strictly local** on your phone.

## Features

- **100% Local & Offline-First (IndexedDB / Dexie.js):** Zero server, zero Mac required. Works at the gym with zero signal.
- **Strict `PREV` Targets:** Shows the matching set from your last *prior* session (strictly excluding today's workout), with **tap-to-fill** `PREV` pills and a subtle `▲` highlight when beaten (higher weight, same weight + more reps, or higher `weight × reps`). Clean UI with no RPE, RIR, or soreness grids.
- **Live Finger-Tracking Swipe Pager:** Slide smoothly between **`Log` · `Plan` · `History` · `Progress` · `Data`** with a synced sliding pill indicator.
- **Weekly Routines & Streak:** Build reusable routines (e.g. `Back & Biceps`, `Shoulders & Legs`), assign them to Mon–Sun, minimize done exercises with **`✓ Finished`**, and track your weekly streak via the 7-dot strip.
- **Profile & Strictly Local Progress Photos:** Track your name, monthly weight trend, and progress photos (auto-compressed client-side to max `1200px` JPEG). Photos are **never** uploaded to GitHub.
- **Local Backups & Exports:** Download **Workouts CSV**, **Body Progress CSV**, or a **Full Local JSON Backup (includes photos)** anytime offline.
- **Private GitHub Sync (in `Data` tab):** Stores `owner`, `repo`, `branch` (`main`), and a Fine-Grained PAT in `localStorage` only. Syncs **only** `data/workouts.json` (with `set_volume`) and `data/summary.md` (PRs + last 30 days) serially (`GET` latest `sha` → `PUT`) with offline queueing and auto-sync when back online.

## Deploy Free to Cloudflare Pages

1. Push this repository to GitHub.
2. Open **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git**.
3. Select this repo and use:
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
4. Deploy — Cloudflare gives you a permanent `https://...pages.dev` URL.
5. Open that `https://` URL in **Android Chrome → `⋮` → Install app** to install **Love Gyming** full-screen with offline support!

## Setting Up Private GitHub Sync

1. Create a **private** GitHub repository (e.g., `gym-data`).
2. Create a **Fine-Grained Personal Access Token** (`GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens`):
   - **Repository access:** Only select repositories → pick `gym-data`.
   - **Permissions:** **Contents → Read and write** (nothing else needed).
3. Open **Love Gyming → `Data` tab → Private GitHub Sync**, enter `Owner`, `Repository`, `Branch` (`main`), and paste your PAT.
4. Tap **Save GitHub Settings**, then **Test Connection** and **Sync Now**.

> Your PAT is stored only in your phone's `localStorage` and never hardcoded in code. A built-in safety guard blocks any `photo_data`, `photo_blob`, or `data:image/` string from ever being sent to GitHub.

## Local Development & Verification

```bash
npm install
npm run dev      # local dev server
npm run build    # pure static dist/ output
npm run preview  # preview built dist/
npm test         # IndexedDB, PREV, offline queue & zero-photo-leak tests
```
