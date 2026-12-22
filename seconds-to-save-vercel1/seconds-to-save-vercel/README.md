# SECONDS TO SAVE — Smart Ambulance Alert Service (Vercel + Single API Function)

## Architecture
- **Frontend (`public/`):** Login page (`index.html`), Driver & Receiver dashboard (`driver.html`), and shared styles (`css/style.css`). Never prompts users for API keys and never stores secrets in `localStorage`.
- **Single Vercel Serverless Function (`api/index.js`):** Handles all backend routes through one function (`/api?resource=...`):
  - `GET /api?resource=config` — same-origin protected config check & Maps JS loader key from `process.env.GOOGLE_MAPS_API_KEY`.
  - `POST /api?resource=places` — server-side proxy to Google Places API (New) so your API key is not sent in browser headers.
  - `POST /api?resource=routes` — server-side proxy to Google Routes API (`computeRoutes`).
  - `GET / POST / DELETE /api?resource=receivers` — live receiver GPS sharing in Neon PostgreSQL (excludes the driver's own account).
  - `GET / POST /api?resource=alerts` — cross-account emergency alerts in Neon PostgreSQL (never alerts the driver's own account).

## Vercel Environment Variables (Required)
Add these in **Vercel Project → Settings → Environment Variables** (never commit `.env` to GitHub):
1. `GOOGLE_MAPS_API_KEY` — Your Google Maps Platform Maps Demo Key (or restricted Google Maps API key).
2. `DATABASE_URL` — Your Neon PostgreSQL pooled connection string.

Tables (`live_receivers` and `live_alerts`) are created automatically on first request.
