import express from 'express';
import { all, get, getSetting, parseJson, now } from '../db.js';
import { wrap } from '../util.js';
import {
  serializeHotel,
  serializeRestaurant,
  serializeBusiness,
} from '../helpers.js';
import { providerStatus, googlePlacesConfigured } from '../providers.js';
import { isEmailConfigured, isGoogleAuthConfigured, founderEmail } from '../auth.js';
import { mailStatus } from '../mail.js';

const router = express.Router();

function settingsPayload() {
  const keys = [
    'site_name',
    'company',
    'founder_name',
    'founder_username',
    'tagline',
    'headline',
    'subtitle',
    'footer_line1',
    'footer_line2',
    'footer_line3',
    'support_email',
    'registration_open',
    'allow_business_registration',
  ];
  const out = {};
  for (const k of keys) out[k] = getSetting(k, '');
  return out;
}

function approvedList(table, type, limit, where = '') {
  const rows = all(
    `SELECT * FROM ${table} WHERE status = 'approved' ${where} ORDER BY featured DESC, created_at DESC LIMIT ?`,
    [limit],
  );
  const ser = type === 'hotel' ? serializeHotel : type === 'restaurant' ? serializeRestaurant : serializeBusiness;
  return rows.map((r) => ser(r));
}

router.get('/meta', wrap(async (_req, res) => {
  const founderRow = get('SELECT id, username, display_name, avatar_url, city, country, bio, created_at FROM profiles WHERE username_lower = ?', [getSetting('founder_username', 'ZaheerK').toLowerCase()]);
  let founder = null;
  if (founderRow) {
    const badge = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [founderRow.id]);
    founder = { ...founderRow, blue_verified: Boolean(badge?.blue), gold_verified: Boolean(badge?.gold) };
  }
  res.json({
    settings: settingsPayload(),
    founder,
    integrations: {
      geocoding: 'openstreetmap',
      google_places: googlePlacesConfigured(),
      google_signin: isGoogleAuthConfigured(),
      email: isEmailConfigured(),
      google_analytics: Boolean(process.env.GOOGLE_ANALYTICS_ID),
      google_analytics_id: process.env.GOOGLE_ANALYTICS_ID || '',
      providers: providerStatus(),
      mail: mailStatus(),
      founder_binding_configured: Boolean(founderEmail()),
    },
  });
}));

router.get('/announcements', wrap(async (_req, res) => {
  const rows = all('SELECT id, title, body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 5');
  res.json({ announcements: rows });
}));

router.get('/home', wrap(async (req, res) => {
  const hotels = approvedList('hotels', 'hotel', 6);
  const restaurants = approvedList('restaurants', 'restaurant', 6);
  const businesses = approvedList('businesses', 'business', 6, "AND category NOT IN ('hotel','restaurant')");

  const recent = all(
    `SELECT * FROM (
       SELECT 'hotel' AS type, id, name, city, country, logo_url, cover_url, featured, status, created_at FROM hotels WHERE status = 'approved'
       UNION ALL
       SELECT 'restaurant', id, name, city, country, logo_url, cover_url, featured, status, created_at FROM restaurants WHERE status = 'approved'
       UNION ALL
       SELECT 'business', id, name, city, country, logo_url, cover_url, featured, status, created_at FROM businesses WHERE status = 'approved'
     ) ORDER BY created_at DESC LIMIT 12`,
  );

  // Popular destinations computed from real listings, refined by the Featured Cities setting.
  let destinations = [];
  const configured = parseJson(getSetting('featured_cities', ''), null);
  const cityCounts = all(
    `SELECT city, country, COUNT(*) AS listings FROM (
       SELECT city, country FROM hotels WHERE status = 'approved' AND city != ''
       UNION ALL SELECT city, country FROM restaurants WHERE status = 'approved' AND city != ''
       UNION ALL SELECT city, country FROM businesses WHERE status = 'approved' AND city != ''
     ) GROUP BY LOWER(city), LOWER(country) ORDER BY listings DESC LIMIT 24`,
  );
  if (Array.isArray(configured) && configured.length) {
    destinations = configured.slice(0, 12).map((d) => {
      const hit = cityCounts.find((c) => String(c.city).toLowerCase() === String(d.city || d.name || '').toLowerCase());
      return { name: d.name || d.city, city: d.city || d.name, country: d.country || '', listings: Number(hit?.listings || 0), note: d.note || '' };
    });
  } else {
    destinations = cityCounts.slice(0, 12).map((c) => ({ name: c.city, city: c.city, country: c.country, listings: Number(c.listings) }));
  }

  const reviewers = all(
    "SELECT r.rating, r.title, r.body, r.created_at, r.target_type, r.target_id, p.username, p.display_name FROM reviews r JOIN profiles p ON p.id = r.author_id WHERE r.status = 'published' ORDER BY r.created_at DESC LIMIT 4",
  );

  res.json({
    settings: settingsPayload(),
    featured: {
      hotels,
      restaurants,
      businesses,
    },
    recent,
    destinations,
    categories: [
      { key: 'hotels', label: 'Hotels & Stays', icon: 'hotel', count: Number(get("SELECT COUNT(*) AS c FROM hotels WHERE status = 'approved'").c) },
      { key: 'restaurants', label: 'Restaurants', icon: 'utensils', count: Number(get("SELECT COUNT(*) AS c FROM restaurants WHERE status = 'approved'").c) },
      { key: 'businesses', label: 'Businesses & Shops', icon: 'briefcase', count: Number(get("SELECT COUNT(*) AS c FROM businesses WHERE status = 'approved'").c) },
      { key: 'attractions', label: 'Attractions & Places', icon: 'compass', count: 0 },
      { key: 'services', label: 'Services', icon: 'concierge', count: Number(get("SELECT COUNT(*) AS c FROM businesses WHERE status = 'approved' AND category = 'services'").c) },
      { key: 'transport', label: 'Airports & Transport', icon: 'plane', count: 0 },
    ],
    counts: {
      hotels: Number(get('SELECT COUNT(*) AS c FROM hotels').c),
      restaurants: Number(get('SELECT COUNT(*) AS c FROM restaurants').c),
      businesses: Number(get('SELECT COUNT(*) AS c FROM businesses').c),
      reviews: Number(get("SELECT COUNT(*) AS c FROM reviews WHERE status = 'published'").c),
      users: Number(get('SELECT COUNT(*) AS c FROM profiles').c),
      countries: Number(get("SELECT COUNT(DISTINCT country) AS c FROM (SELECT country FROM hotels WHERE country != '' UNION ALL SELECT country FROM restaurants WHERE country != '' UNION ALL SELECT country FROM businesses WHERE country != '')").c),
    },
    reviews: reviewers,
    announcements: all('SELECT id, title, body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 3'),
    generated_at: now(),
  });
}));

router.get('/health', (_req, res) => res.json({ ok: true, name: 'AK FIND' }));

export default router;
