import express from 'express';
import { all, get, run, uid, now, parseJson } from '../db.js';
import { wrap, str, num, clientIp, rateLimit, haversineKm, HttpError } from '../util.js';
import { requireAuth } from '../auth.js';
import {
  nominatimSearch,
  overpassNearby,
  googleTextSearch,
  googlePlacesConfigured,
  reverseGeocode,
} from '../providers.js';
import { serializeHotel, serializeRestaurant, serializeBusiness } from '../helpers.js';

const router = express.Router();

const KINDS = ['hotel', 'restaurant', 'business', 'shop', 'airport', 'attraction', 'service', 'place', 'city', 'address'];

function localListings(q, { kind, country, city, limit = 12 }) {
  const out = [];
  const like = `%${(q || '').toLowerCase()}%`;
  const matchKind = (k) => !kind || kind === k || kind === 'place' || kind === 'city';
  const base = (table, serializer, type) => {
    if (!matchKind(type)) return;
    const where = ["status = 'approved'"];
    const params = [];
    if (q) {
      where.push('(LOWER(name) LIKE ? OR LOWER(description) LIKE ? OR LOWER(city) LIKE ? OR LOWER(country) LIKE ?)');
      params.push(like, like, like, like);
    }
    if (country) {
      where.push('LOWER(country) = ?');
      params.push(country.toLowerCase());
    }
    if (city) {
      where.push('LOWER(city) = ?');
      params.push(city.toLowerCase());
    }
    const rows = all(`SELECT * FROM ${table} WHERE ${where.join(' AND ')} ORDER BY featured DESC, created_at DESC LIMIT ?`, [
      ...params,
      limit,
    ]);
    for (const row of rows) out.push(serializer(row));
  };
  base('hotels', serializeHotel, 'hotel');
  base('restaurants', serializeRestaurant, 'restaurant');
  base('businesses', serializeBusiness, 'business');
  return out;
}

router.get(
  '/suggest',
  wrap(async (req, res) => {
    const q = str(req.query.q, { name: 'Query', min: 1, max: 120 });
    rateLimit(`suggest:${clientIp(req)}`, 120, 60_000);
    const like = `%${q.toLowerCase()}%`;
    const local = [];
    for (const [table, type] of [
      ['hotels', 'hotel'],
      ['restaurants', 'restaurant'],
      ['businesses', 'business'],
    ]) {
      for (const row of all(
        `SELECT id, name, city, country FROM ${table} WHERE status = 'approved' AND LOWER(name) LIKE ? LIMIT 4`,
        [like],
      )) {
        local.push({
          id: row.id,
          name: row.name,
          city: row.city,
          country: row.country,
          kind: type,
          source: 'akfind',
          href: `/${type}s/${row.id}`,
        });
      }
    }
    let remote = [];
    let remoteError = null;
    try {
      const results = await nominatimSearch(q, { limit: 6 });
      remote = results.map((r) => ({
        id: r.id,
        name: r.name,
        address: r.address,
        city: r.city,
        country: r.country,
        kind: r.kind,
        source: 'openstreetmap',
        lat: r.lat,
        lng: r.lng,
        href: `/search?q=${encodeURIComponent(r.name)}&lat=${r.lat}&lng=${r.lng}`,
      }));
    } catch (err) {
      remoteError = err.message;
    }
    res.json({ suggestions: [...local, ...remote].slice(0, 12), remote_error: remoteError });
  }),
);

router.get(
  '/',
  wrap(async (req, res) => {
    rateLimit(`search:${clientIp(req)}`, 90, 60_000);
    const q = String(req.query.q || '').trim().slice(0, 160);
    const kind = req.query.kind ? String(req.query.kind) : '';
    if (kind && kind !== 'all' && !KINDS.includes(kind)) throw new HttpError(400, 'Unknown search category');
    const country = String(req.query.country || '').trim();
    const city = String(req.query.city || '').trim();
    const minRating = num(req.query.minRating, { name: 'minRating', min: 0, max: 5 });
    const radiusKm = num(req.query.radius, { name: 'radius', min: 0.5, max: 500 }) ?? 25;
    let lat = num(req.query.lat, { name: 'lat', min: -90, max: 90 });
    let lng = num(req.query.lng, { name: 'lng', min: -180, max: 180 });
    const sort = String(req.query.sort || 'relevance');
    const limit = Math.min(50, num(req.query.limit, { name: 'limit', min: 1, max: 50 }) ?? 24);
    const source = String(req.query.source || 'auto');
    const localOnly = source === 'local';

    const errors = [];
    let center = lat !== null && lng !== null ? { lat, lng, label: '' } : null;
    let provider = 'none';
    const results = [];

    if (q && !localOnly) {
      if (!center && !city && !country) {
        try {
          const geo = await nominatimSearch(q, { limit: 1 });
          if (geo[0]) center = { lat: geo[0].lat, lng: geo[0].lng, label: geo[0].name };
        } catch (err) {
          errors.push(`Location lookup: ${err.message}`);
        }
      }

      const wantGoogle = googlePlacesConfigured() && source !== 'openstreetmap';
      let usedGoogle = false;
      if (wantGoogle) {
        try {
          const places = await googleTextSearch({
            query: q,
            lat: center?.lat,
            lng: center?.lng,
            radius: Math.round(radiusKm * 1000),
            limit,
            kind: kind && kind !== 'all' ? kind : undefined,
          });
          for (const p of places) results.push(p);
          provider = 'google';
          usedGoogle = true;
        } catch (err) {
          errors.push(`Google Places: ${err.message}`);
        }
      }

      if (!usedGoogle) {
        provider = 'openstreetmap';
        try {
          const geo = await nominatimSearch(q, {
            limit: 8,
            countrycodes: country ? undefined : undefined,
          });
          for (const g of geo) {
            if (!kind || kind === 'all' || kind === 'city' || kind === 'place' || kind === 'address') {
              results.push(g);
            }
          }
          if (!center && geo[0]) center = { lat: geo[0].lat, lng: geo[0].lng, label: geo[0].name };
        } catch (err) {
          errors.push(`Place name search: ${err.message}`);
        }
        try {
          let poiCenter = center;
          if (!poiCenter && (city || country)) {
            try {
              const geo = await nominatimSearch([city, country].filter(Boolean).join(', '), { limit: 1 });
              if (geo[0]) poiCenter = { lat: geo[0].lat, lng: geo[0].lng, label: geo[0].name };
            } catch (err) {
              errors.push(`Area lookup: ${err.message}`);
            }
          }
          if (poiCenter) {
            const pois = await overpassNearby({
              lat: poiCenter.lat,
              lng: poiCenter.lng,
              radius: Math.round(radiusKm * 1000),
              category: kind && kind !== 'all' ? kind : 'all',
              limit: Math.min(80, limit * 2),
            });
            for (const p of pois) {
              if (!results.some((r) => r.id === p.id)) results.push(p);
            }
          }
        } catch (err) {
          errors.push(`OpenStreetMap places: ${err.message}`);
        }
      }
    }

    const listings = localListings(q, { kind, country, city, limit: 12 });

    // Filtering / distance / sorting
    let merged = results.map((item) => {
      let distance_km = null;
      if (center && item.lat !== null && item.lng !== null) {
        distance_km = Math.round(haversineKm(center.lat, center.lng, item.lat, item.lng) * 10) / 10;
      }
      return { ...item, distance_km };
    });

    if (kind && kind !== 'all') merged = merged.filter((r) => r.kind === kind);
    if (minRating) merged = merged.filter((r) => (r.rating ?? 0) >= minRating);
    if (center && req.query.useRadius === '1') {
      merged = merged.filter((r) => r.distance_km === null || r.distance_km <= radiusKm);
    }
    if (country) {
      const c = country.toLowerCase();
      merged = merged.filter((r) => !r.country || r.country.toLowerCase().includes(c));
    }
    if (sort === 'rating') merged.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    else if (sort === 'distance') merged.sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9));
    merged = merged.slice(0, limit);

    if (q && req.user) {
      run('INSERT INTO search_history (id, user_id, query, filters, result_count, created_at) VALUES (?,?,?,?,?,?)', [
        uid(),
        req.user.id,
        q,
        JSON.stringify({ kind: kind || 'all', country, city, minRating, radius: radiusKm, sort }),
        merged.length + listings.length,
        now(),
      ]);
    }

    res.json({
      query: q,
      kind: kind || 'all',
      center,
      provider,
      used_google: provider === 'google',
      google_configured: googlePlacesConfigured(),
      results: merged,
      listings,
      errors,
      attribution:
        provider === 'google'
          ? 'Results powered by Google Places'
          : 'Map data © OpenStreetMap contributors',
      total: merged.length + listings.length,
    });
  }),
);

router.get(
  '/reverse',
  wrap(async (req, res) => {
    const lat = num(req.query.lat, { name: 'lat', min: -90, max: 90, required: true });
    const lng = num(req.query.lng, { name: 'lng', min: -180, max: 180, required: true });
    rateLimit(`reverse:${clientIp(req)}`, 60, 60_000);
    res.json(await reverseGeocode(lat, lng));
  }),
);

router.get(
  '/history',
  requireAuth,
  wrap(async (req, res) => {
    const rows = all(
      'SELECT * FROM search_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 40',
      [req.user.id],
    );
    res.json({
      history: rows.map((r) => ({
        id: r.id,
        query: r.query,
        filters: parseJson(r.filters, {}),
        result_count: r.result_count,
        created_at: r.created_at,
      })),
    });
  }),
);

router.delete(
  '/history',
  requireAuth,
  wrap(async (req, res) => {
    if (req.query.id) run('DELETE FROM search_history WHERE id = ? AND user_id = ?', [req.query.id, req.user.id]);
    else run('DELETE FROM search_history WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  }),
);

router.get(
  '/recent',
  requireAuth,
  wrap(async (req, res) => {
    const rows = all('SELECT * FROM recently_viewed WHERE user_id = ? ORDER BY viewed_at DESC LIMIT 30', [
      req.user.id,
    ]);
    res.json({ recent: rows });
  }),
);

export default router;
