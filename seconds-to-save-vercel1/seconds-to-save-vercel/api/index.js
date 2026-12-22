'use strict';

const { Pool } = require('@neondatabase/serverless');

let pool = null;
let schemaReady = false;

function getPool() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    const err = new Error('DATABASE_URL is not configured in Vercel Environment Variables.');
    err.code = 'MISSING_DATABASE_URL';
    throw err;
  }
  if (!pool) {
    pool = new Pool({
      connectionString: url,
      max: 5,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000,
    });
  }
  return pool;
}

async function ensureTables() {
  const db = getPool();
  if (schemaReady) return db;

  await db.query(`
    CREATE TABLE IF NOT EXISTS live_receivers (
      account_email TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS live_alerts (
      id TEXT PRIMARY KEY,
      driver_email TEXT NOT NULL,
      ambulance_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      message TEXT NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      distance_text TEXT,
      eta_text TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  schemaReady = true;
  return db;
}

function isSameOriginRequest(req) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  const origin = String(req.headers.origin || '').toLowerCase();
  const referer = String(req.headers.referer || '').toLowerCase();
  if (origin && host) {
    try {
      if (new URL(origin).host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  if (!origin && referer && host) {
    try {
      if (new URL(referer).host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
  }
  return req.body;
}

async function handleConfig(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ success: false, error: 'Cross-origin config access blocked.' });
  }

  const googleMapsApiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  const dbConfigured = Boolean((process.env.DATABASE_URL || '').trim());

  return res.status(200).json({
    success: true,
    googleMapsApiKey,
    mapsConfigured: Boolean(googleMapsApiKey),
    dbConfigured,
  });
}

async function handlePlacesProxy(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const apiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({ success: false, error: 'GOOGLE_MAPS_API_KEY is not configured in Vercel.' });
  }

  const body = parseBody(req);
  const textQuery = String(body.textQuery || '').trim().slice(0, 120);
  if (!textQuery) {
    return res.status(400).json({ success: false, error: 'textQuery is required.' });
  }

  const payload = {
    textQuery,
    maxResultCount: Math.min(Math.max(Number(body.maxResultCount) || 6, 1), 10),
  };
  if (body.locationBias && body.locationBias.circle && body.locationBias.circle.center) {
    payload.locationBias = body.locationBias;
  }

  const upstream = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location',
    },
    body: JSON.stringify(payload),
  });

  const data = await upstream.json().catch(() => ({}));
  return res.status(upstream.status).json(data);
}

async function handleRoutesProxy(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const apiKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({ success: false, error: 'GOOGLE_MAPS_API_KEY is not configured in Vercel.' });
  }

  const body = parseBody(req);
  if (!body.origin || !body.destination) {
    return res.status(400).json({ success: false, error: 'origin and destination are required.' });
  }

  const upstream = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.description,routes.polyline.encodedPolyline',
    },
    body: JSON.stringify({
      origin: body.origin,
      destination: body.destination,
      travelMode: 'DRIVE',
      computeAlternativeRoutes: true,
    }),
  });

  const data = await upstream.json().catch(() => ({}));
  return res.status(upstream.status).json(data);
}

async function handleReceivers(req, res) {
  const db = await ensureTables();

  if (req.method === 'GET') {
    const excludeEmail = String(req.query?.exclude || '').trim().toLowerCase();
    const result = await db.query(
      `SELECT account_email, display_name, lat, lng, updated_at
       FROM live_receivers
       WHERE updated_at > NOW() - INTERVAL '15 minutes'
         AND ($1 = '' OR LOWER(account_email) <> $1)
       ORDER BY updated_at DESC`,
      [excludeEmail]
    );
    return res.status(200).json({ success: true, receivers: result.rows });
  }

  if (req.method === 'POST') {
    const body = parseBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const displayName = String(body.displayName || email.split('@')[0] || 'Receiver').trim().slice(0, 80);
    const lat = Number(body.lat);
    const lng = Number(body.lng);

    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid receiver email is required.' });
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
      return res.status(400).json({ success: false, error: 'Valid latitude and longitude are required.' });
    }

    await db.query(
      `INSERT INTO live_receivers (account_email, display_name, lat, lng, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (account_email) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             lat = EXCLUDED.lat,
             lng = EXCLUDED.lng,
             updated_at = NOW()`,
      [email, displayName, lat, lng]
    );

    return res.status(200).json({ success: true, email, lat, lng });
  }

  if (req.method === 'DELETE') {
    const email = String(req.query?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ success: false, error: 'email query parameter is required.' });
    }
    await db.query(`DELETE FROM live_receivers WHERE LOWER(account_email) = $1`, [email]);
    return res.status(200).json({ success: true });
  }

  return res.status(405).json({ success: false, error: 'Method Not Allowed' });
}

async function handleAlerts(req, res) {
  const db = await ensureTables();

  if (req.method === 'GET') {
    const receiverEmail = String(req.query?.email || '').trim().toLowerCase();
    const result = await db.query(
      `SELECT id, driver_email, ambulance_id, destination, message,
              lat, lng, distance_text, eta_text, status, created_at
       FROM live_alerts
       WHERE status = 'ACTIVE'
         AND created_at > NOW() - INTERVAL '30 minutes'
         AND ($1 = '' OR LOWER(driver_email) <> $1)
       ORDER BY created_at DESC
       LIMIT 10`,
      [receiverEmail]
    );
    return res.status(200).json({ success: true, alerts: result.rows });
  }

  if (req.method === 'POST') {
    const body = parseBody(req);

    if (body.action === 'update_status') {
      const alertId = String(body.alertId || '').trim();
      const status = ['COMPLETED', 'CANCELLED'].includes(String(body.status || '').toUpperCase())
        ? String(body.status).toUpperCase()
        : 'COMPLETED';
      if (!alertId) {
        return res.status(400).json({ success: false, error: 'alertId is required.' });
      }
      await db.query(`UPDATE live_alerts SET status = $2 WHERE id = $1`, [alertId, status]);
      return res.status(200).json({ success: true, alertId, status });
    }

    const driverEmail = String(body.driverEmail || '').trim().toLowerCase();
    const ambulanceId = String(body.ambulanceId || 'TN-01-EM-0108').trim().slice(0, 64);
    const destination = String(body.destination || '').trim().slice(0, 200);
    const message = String(body.message || 'Emergency ambulance approaching. Please make way safely.').trim().slice(0, 400);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const distanceText = String(body.distance || '—').slice(0, 40);
    const etaText = String(body.eta || '—').slice(0, 40);

    if (!driverEmail || !driverEmail.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid driverEmail is required.' });
    }
    if (!destination) {
      return res.status(400).json({ success: false, error: 'destination is required.' });
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ success: false, error: 'Valid ambulance lat/lng are required.' });
    }

    const alertId = `ALT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

    await db.query(
      `UPDATE live_alerts SET status = 'COMPLETED'
       WHERE LOWER(driver_email) = $1 AND status = 'ACTIVE'`,
      [driverEmail]
    );

    await db.query(
      `INSERT INTO live_alerts
         (id, driver_email, ambulance_id, destination, message, lat, lng, distance_text, eta_text, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ACTIVE', NOW())`,
      [alertId, driverEmail, ambulanceId, destination, message, lat, lng, distanceText, etaText]
    );

    const countRes = await db.query(
      `SELECT COUNT(*)::int AS cnt
       FROM live_receivers
       WHERE updated_at > NOW() - INTERVAL '15 minutes'
         AND LOWER(account_email) <> $1`,
      [driverEmail]
    );

    return res.status(201).json({
      success: true,
      alertId,
      otherActiveReceivers: countRes.rows[0]?.cnt || 0,
    });
  }

  return res.status(405).json({ success: false, error: 'Method Not Allowed' });
}

/**
 * Single Vercel Serverless Function: /api
 * Routes all backend operations through ?resource=config|places|routes|receivers|alerts
 * Secrets (GOOGLE_MAPS_API_KEY, DATABASE_URL) stay strictly in Vercel Environment Variables.
 */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const resource = String(req.query?.resource || '').trim().toLowerCase();

  try {
    if (resource === 'config') return await handleConfig(req, res);
    if (resource === 'places') return await handlePlacesProxy(req, res);
    if (resource === 'routes') return await handleRoutesProxy(req, res);
    if (resource === 'receivers') return await handleReceivers(req, res);
    if (resource === 'alerts') return await handleAlerts(req, res);

    return res.status(400).json({
      success: false,
      error: 'Unknown resource. Use ?resource=config|places|routes|receivers|alerts',
    });
  } catch (err) {
    if (err && err.code === 'MISSING_DATABASE_URL') {
      return res.status(503).json({ success: false, error: err.message, code: 'MISSING_DATABASE_URL' });
    }
    console.error(`[api:${resource || 'unknown'}] Error:`, err.message);
    return res.status(500).json({ success: false, error: 'Server error while processing request.' });
  }
};
