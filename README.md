# SECONDS TO SAVE — Zero-Database JSON Edition (Vercel Ready)

## Zero Database, Zero Setup
- **No PostgreSQL, No SQL, No external npm packages.**
- All live receiver locations and emergency alerts are stored in plain JSON files (`data/receivers.json` and `data/alerts.json` locally; automatically stored in `/tmp/seconds-to-save-data/` on Vercel's serverless runtime so it never fails on read-only folders).
- **Single Vercel Function (`api/index.js`):** Handles `config`, `places`, `routes`, `receivers`, and `alerts` through `/api?resource=...`.
- **Built-in API Key Box:** Paste your Google Maps API Key directly in the **Google Maps API Key** bar on the dashboard (saved in your browser's `localStorage`), or optionally set `GOOGLE_MAPS_API_KEY` in Vercel Environment Variables.

## Deploy to Vercel in 1 Step
1. Push this folder to GitHub (or drag-and-drop / import directly in Vercel).
2. Click **Deploy** — no environment variables or database setup required.
3. Open your live Vercel URL, paste your Google Maps API Key into the box at the top of the map, and click **Save & Load Map**.
