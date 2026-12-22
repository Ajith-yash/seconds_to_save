'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const RECEIVER_TTL_MS = 15 * 60 * 1000; // 15 minutes
const ALERT_TTL_MS = 30 * 60 * 1000;    // 30 minutes

/**
 * Resolves a writable JSON storage directory:
 * - Locally: uses <project>/data/receivers.json and <project>/data/alerts.json
 * - On Vercel (read-only /var/task): automatically uses /tmp/seconds-to-save-data/
 *   so the function never throws EROFS and requires zero database setup.
 */
let cachedDataDir = null;
function getDataDir() {
  if (cachedDataDir) return cachedDataDir;

  const localDir = path.join(process.cwd(), 'data');
  try {
    fs.mkdirSync(localDir, { recursive: true });
    const probe = path.join(localDir, '.write-test');
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    cachedDataDir = localDir;
    return cachedDataDir;
  } catch {
    const tmpDir = path.join(os.tmpdir(), 'seconds-to-save-data');
    fs.mkdirSync(tmpDir, { recursive: true });
    // Seed from bundled data/*.json if present and not yet copied
    for (const file of ['receivers.json', 'alerts.json']) {
      const dst = path.join(tmpDir, file);
      if (!fs.existsSync(dst)) {
        const src = path.join(localDir, file);
        const initial = fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : '[]';
        fs.writeFileSync(dst, initial, 'utf8');
      }
    }
    cachedDataDir = tmpDir;
    return cachedDataDir;
  }
}

function readJsonArray(filename) {
  const filePath = path.join(getDataDir(), filename);
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonArray(filename, data) {
  const filePath = path.join(getDataDir(), filename);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
  }
  return req.body;
}

function resolveApiKey(req, body) {
  const fromHeader = String(req.headers['x-maps-api-key'] || '').trim();
  const fromBody = String((body && body.apiKey) || '').trim();
  const fromEnv = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();
  return fromHeader || fromBody || fromEnv;
}

async function handleConfig(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const googleMapsApiKey = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();
  return res.status(200).json({
    success: true,
    googleMapsApiKey,
    mapsConfigured: Boolean(googleMapsApiKey),
    storageMode: 'json-files',
  });
}

async function handlePlacesProxy(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const body = parseBody(req);
  const apiKey = resolveApiKey(req, body);
  if (!apiKey) {
    return res.status(400).json({ success: false, error: 'Enter your Google Maps API key first.' });
  }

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
  const body = parseBody(req);
  const apiKey = resolveApiKey(req, body);
  if (!apiKey) {
    return res.status(400).json({ success: false, error: 'Enter your Google Maps API key first.' });
  }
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

function handleReceivers(req, res) {
  const now = Date.now();
  const active = readJsonArray('receivers.json').filter(
    (r) => r && r.account_email && now - Date.parse(r.updated_at || 0) <= RECEIVER_TTL_MS
  );

  if (req.method === 'GET') {
    const excludeEmail = String(req.query?.exclude || '').trim().toLowerCase();
    const filtered = active
      .filter((r) => !excludeEmail || r.account_email.toLowerCase() !== excludeEmail)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    return res.status(200).json({ success: true, receivers: filtered });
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

    const updated = active.filter((r) => r.account_email.toLowerCase() !== email);
    updated.unshift({
      account_email: email,
      display_name: displayName,
      lat,
      lng,
      updated_at: new Date().toISOString(),
    });
    writeJsonArray('receivers.json', updated);
    return res.status(200).json({ success: true, email, lat, lng });
  }

  if (req.method === 'DELETE') {
    const email = String(req.query?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ success: false, error: 'email query parameter is required.' });
    }
    const remaining = active.filter((r) => r.account_email.toLowerCase() !== email);
    writeJsonArray('receivers.json', remaining);
    return res.status(200).json({ success: true });
  }

  return res.status(405).json({ success: false, error: 'Method Not Allowed' });
}

function handleAlerts(req, res) {
  const now = Date.now();
  const recent = readJsonArray('alerts.json').filter(
    (a) => a && a.id && now - Date.parse(a.created_at || 0) <= ALERT_TTL_MS
  );

  if (req.method === 'GET') {
    const receiverEmail = String(req.query?.email || '').trim().toLowerCase();
    const activeAlerts = recent
      .filter(
        (a) =>
          a.status === 'ACTIVE' &&
          (!receiverEmail || String(a.driver_email || '').toLowerCase() !== receiverEmail)
      )
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, 10);
    return res.status(200).json({ success: true, alerts: activeAlerts });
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
      const next = recent.map((a) => (a.id === alertId ? { ...a, status } : a));
      writeJsonArray('alerts.json', next);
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

    // Complete older active alerts from this same driver
    const next = recent.map((a) =>
      String(a.driver_email || '').toLowerCase() === driverEmail && a.status === 'ACTIVE'
        ? { ...a, status: 'COMPLETED' }
        : a
    );

    next.unshift({
      id: alertId,
      driver_email: driverEmail,
      ambulance_id: ambulanceId,
      destination,
      message,
      lat,
      lng,
      distance_text: distanceText,
      eta_text: etaText,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
    });

    writeJsonArray('alerts.json', next.slice(0, 50));

    // Count other active receivers
    const activeReceivers = readJsonArray('receivers.json').filter(
      (r) =>
        r &&
        r.account_email &&
        now - Date.parse(r.updated_at || 0) <= RECEIVER_TTL_MS &&
        r.account_email.toLowerCase() !== driverEmail
    );

    return res.status(201).json({
      success: true,
      alertId,
      otherActiveReceivers: activeReceivers.length,
    });
  }

  return res.status(405).json({ success: false, error: 'Method Not Allowed' });
}

/**
 * Single Vercel Serverless Function: /api
 * Zero database — stores live receivers & alerts in JSON files (receivers.json, alerts.json).
 */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const resource = String(req.query?.resource || '').trim().toLowerCase();

  try {
    if (resource === 'config') return await handleConfig(req, res);
    if (resource === 'places') return await handlePlacesProxy(req, res);
    if (resource === 'routes') return await handleRoutesProxy(req, res);
    if (resource === 'receivers') return handleReceivers(req, res);
    if (resource === 'alerts') return handleAlerts(req, res);

    return res.status(400).json({
      success: false,
      error: 'Unknown resource. Use ?resource=config|places|routes|receivers|alerts',
    });
  } catch (err) {
    console.error(`[api:${resource || 'unknown'}] Error:`, err.message);
    return res.status(500).json({ success: false, error: 'Server error while processing request.' });
  }
};
