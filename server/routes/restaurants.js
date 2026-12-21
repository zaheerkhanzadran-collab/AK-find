import express from 'express';
import { all, get, run, uid, now } from '../db.js';
import { wrap, str, num, slugify, bad, notFound, reference } from '../util.js';
import { requireAuth } from '../auth.js';
import { serializeRestaurant, serializeMenuItem, serializeReview, ratingSummary, notify, trackRecent } from '../helpers.js';

const router = express.Router();

function canManage(user) {
  return Boolean(user && (user.is_founder || (user.is_admin && user.permissions.includes('restaurants.manage'))));
}

router.get(
  '/',
  wrap(async (req, res) => {
    const where = [];
    const params = [];
    const q = String(req.query.q || '').trim();
    if (q) {
      const like = `%${q.toLowerCase()}%`;
      where.push('(LOWER(name) LIKE ? OR LOWER(cuisine) LIKE ? OR LOWER(city) LIKE ? OR LOWER(country) LIKE ?)');
      params.push(like, like, like, like);
    }
    if (req.query.country) {
      where.push('LOWER(country) = ?');
      params.push(String(req.query.country).toLowerCase());
    }
    if (req.query.city) {
      where.push('LOWER(city) = ?');
      params.push(String(req.query.city).toLowerCase());
    }
    if (req.query.cuisine) {
      where.push('LOWER(cuisine) LIKE ?');
      params.push(`%${String(req.query.cuisine).toLowerCase()}%`);
    }
    if (req.query.foodCategory) {
      where.push('LOWER(food_categories) LIKE ?');
      params.push(`%${String(req.query.foodCategory).toLowerCase()}%`);
    }
    const scope = String(req.query.scope || '');
    if (scope === 'mine' && req.user) {
      where.push('owner_id = ?');
      params.push(req.user.id);
    } else if ((scope === 'all' || scope === 'pending') && canManage(req.user)) {
      if (scope === 'pending') where.push("status = 'pending'");
    } else {
      where.push("status = 'approved'");
    }
    const minRating = num(req.query.minRating, { name: 'minRating', min: 0, max: 5 });
    const limit = Math.min(60, num(req.query.limit, { name: 'limit', min: 1, max: 60 }) ?? 24);
    const page = Math.max(1, num(req.query.page, { name: 'page', min: 1, max: 1000 }) ?? 1);
    const rows = all(
      `SELECT * FROM (
         SELECT r.*, (SELECT ROUND(AVG(v.rating), 1) FROM reviews v WHERE v.target_type = 'restaurant' AND v.target_id = r.id AND v.status = 'published') AS rating_average,
                   (SELECT COUNT(*) FROM reviews v WHERE v.target_type = 'restaurant' AND v.target_id = r.id AND v.status = 'published') AS rating_count
         FROM restaurants r WHERE ${where.join(' AND ') || '1 = 1'}
       ) ${minRating ? 'WHERE rating_average >= ?' : ''}
       ORDER BY featured DESC, created_at DESC LIMIT ? OFFSET ?`,
      minRating ? [...params, minRating, limit, (page - 1) * limit] : [...params, limit, (page - 1) * limit],
    );
    const total = get(`SELECT COUNT(*) AS c FROM restaurants WHERE ${where.join(' AND ') || '1 = 1'}`, params).c;
    res.json({ restaurants: rows.map((r) => serializeRestaurant(r)), total: Number(total), page, limit });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Restaurant not found');
    if (row.status !== 'approved' && row.owner_id !== req.user?.id && !canManage(req.user)) {
      throw notFound('Restaurant not found');
    }
    const menus = all('SELECT * FROM restaurant_menus WHERE restaurant_id = ? ORDER BY category ASC, name ASC', [row.id]);
    const reviews = all(
      "SELECT * FROM reviews WHERE target_type = 'restaurant' AND target_id = ? AND status = 'published' ORDER BY created_at DESC LIMIT 25",
      [row.id],
    ).map((r) => serializeReview(r));
    trackRecent(req.user?.id, 'restaurant', row.id, row.name, [row.city, row.country].filter(Boolean).join(', '), row.lat, row.lng);
    res.json({
      restaurant: serializeRestaurant(row, { menus }),
      reviews,
      rating: ratingSummary('restaurant', row.id),
      can_manage: row.owner_id === req.user?.id || canManage(req.user),
      reservation_policy:
        'Reservation requests are sent to the restaurant. A reservation is only confirmed when the restaurant confirms it.',
    });
  }),
);

function payloadOf(body, existing = null) {
  const b = body || {};
  const out = {};
  if (b.name !== undefined || !existing) out.name = str(b.name, { name: 'Restaurant name', min: 2, max: 120 });
  if (b.description !== undefined) out.description = str(b.description, { name: 'Description', max: 4000, required: false });
  if (b.logo_url !== undefined) out.logo_url = str(b.logo_url, { name: 'Logo URL', max: 400, required: false });
  if (b.address !== undefined) out.address = str(b.address, { name: 'Address', max: 300, required: false });
  if (b.country !== undefined) out.country = str(b.country, { name: 'Country', max: 80, required: false });
  if (b.city !== undefined) out.city = str(b.city, { name: 'City', max: 80, required: false });
  if (b.lat !== undefined) out.lat = num(b.lat, { name: 'Latitude', min: -90, max: 90 });
  if (b.lng !== undefined) out.lng = num(b.lng, { name: 'Longitude', min: -180, max: 180 });
  if (b.phone !== undefined) out.phone = str(b.phone, { name: 'Phone', max: 40, required: false });
  if (b.email !== undefined) out.email = str(b.email, { name: 'Email', max: 120, required: false });
  if (b.website !== undefined) out.website = str(b.website, { name: 'Website', max: 200, required: false });
  if (b.cuisine !== undefined) out.cuisine = str(b.cuisine, { name: 'Cuisine', max: 120, required: false });
  if (b.opening_hours !== undefined) out.opening_hours = str(b.opening_hours, { name: 'Opening hours', max: 300, required: false });
  if (b.price_range !== undefined) out.price_range = str(b.price_range, { name: 'Price range', max: 12, required: false });
  if (b.reservations_enabled !== undefined) out.reservations_enabled = b.reservations_enabled ? 1 : 0;
  if (b.food_categories !== undefined) {
    const list = Array.isArray(b.food_categories) ? b.food_categories : String(b.food_categories).split(',').map((s) => s.trim());
    out.food_categories = JSON.stringify(list.filter(Boolean).slice(0, 20).map((s) => String(s).slice(0, 40)));
  }
  if (b.photos !== undefined) {
    const list = Array.isArray(b.photos) ? b.photos : [b.photos];
    out.photos = JSON.stringify(list.filter((p) => typeof p === 'string').slice(0, 12));
  }
  return out;
}

router.post(
  '/',
  requireAuth,
  wrap(async (req, res) => {
    const payload = payloadOf(req.body);
    const id = uid();
    const ts = now();
    const status = canManage(req.user) ? 'approved' : 'pending';
    run(
      `INSERT INTO restaurants (id, owner_id, name, slug, description, logo_url, photos, address, country, city, lat, lng, phone, email, website, cuisine, opening_hours, price_range, food_categories, reservations_enabled, status, featured, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,0,?,?)`,
      [
        id,
        req.user.id,
        payload.name,
        `${slugify(payload.name)}-${id.slice(0, 6)}`,
        payload.description || '',
        payload.logo_url || '',
        payload.photos || '[]',
        payload.address || '',
        payload.country || '',
        payload.city || '',
        payload.lat ?? null,
        payload.lng ?? null,
        payload.phone || '',
        payload.email || '',
        payload.website || '',
        payload.cuisine || '',
        payload.opening_hours || '',
        payload.price_range || '',
        payload.food_categories || '[]',
        status,
        ts,
        ts,
      ],
    );
    notify(req.user.id, 'listing', 'Restaurant submitted', `${payload.name} was submitted for review.`, `/restaurants/${id}`);
    res.status(201).json({ restaurant: serializeRestaurant(get('SELECT * FROM restaurants WHERE id = ?', [id])) });
  }),
);

router.patch(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Restaurant not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    const payload = payloadOf(req.body, row);
    if (!Object.keys(payload).length) throw bad('Nothing to update.');
    payload.updated_at = now();
    if (canManage(req.user) && ['approved', 'pending', 'rejected', 'hidden'].includes(req.body.status)) payload.status = req.body.status;
    if (req.body.featured !== undefined && canManage(req.user)) payload.featured = req.body.featured ? 1 : 0;
    const keys = Object.keys(payload);
    run(`UPDATE restaurants SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [
      ...keys.map((k) => payload[k]),
      row.id,
    ]);
    res.json({ restaurant: serializeRestaurant(get('SELECT * FROM restaurants WHERE id = ?', [row.id])) });
  }),
);

router.delete(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Restaurant not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    run('DELETE FROM restaurant_menus WHERE restaurant_id = ?', [row.id]);
    run('DELETE FROM reservations WHERE restaurant_id = ?', [row.id]);
    run('DELETE FROM restaurants WHERE id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

router.post(
  '/:id/menu',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Restaurant not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    const b = req.body || {};
    const id = uid();
    run(
      'INSERT INTO restaurant_menus (id, restaurant_id, name, description, category, price, currency, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        id,
        row.id,
        str(b.name, { name: 'Item name', min: 2, max: 100 }),
        str(b.description, { name: 'Description', max: 500, required: false }),
        str(b.category, { name: 'Category', max: 60, required: false }) || 'Mains',
        num(b.price, { name: 'Price', min: 0, max: 1e7 }),
        str(b.currency, { name: 'Currency', max: 8, required: false }) || 'USD',
        now(),
      ],
    );
    res.status(201).json({ item: serializeMenuItem(get('SELECT * FROM restaurant_menus WHERE id = ?', [id])) });
  }),
);

router.delete(
  '/:id/menu/:itemId',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Restaurant not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    run('DELETE FROM restaurant_menus WHERE id = ? AND restaurant_id = ?', [req.params.itemId, row.id]);
    res.json({ ok: true });
  }),
);

router.post(
  '/:id/reservation-requests',
  requireAuth,
  wrap(async (req, res) => {
    const restaurant = get('SELECT * FROM restaurants WHERE id = ?', [req.params.id]);
    if (!restaurant || restaurant.status !== 'approved') throw notFound('Restaurant not found');
    if (!restaurant.reservations_enabled) throw bad('This restaurant is not accepting reservation requests right now.');
    const b = req.body || {};
    const id = uid();
    const ref = reference('AKR');
    const ts = now();
    run(
      `INSERT INTO reservations (id, restaurant_id, user_id, reference, guest_name, guest_email, guest_phone, date, time, party_size, notes, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'requested',?,?)`,
      [
        id,
        restaurant.id,
        req.user.id,
        ref,
        str(b.guest_name || req.user.display_name, { name: 'Guest name', min: 2, max: 80 }),
        str(b.guest_email || req.user.email, { name: 'Guest email', max: 254 }),
        str(b.guest_phone, { name: 'Guest phone', max: 40, required: false }),
        str(b.date, { name: 'Date', max: 20, pattern: /^\d{4}-\d{2}-\d{2}$/ }),
        str(b.time, { name: 'Time', max: 10, pattern: /^\d{2}:\d{2}$/ }),
        num(b.party_size, { name: 'Party size', min: 1, max: 100 }) ?? 2,
        str(b.notes, { name: 'Notes', max: 500, required: false }),
        ts,
        ts,
      ],
    );
    notify(req.user.id, 'reservation', 'Reservation request sent', `Your request ${ref} at ${restaurant.name} was sent. It is only confirmed when the restaurant confirms it.`, '/settings?tab=reservations');
    if (restaurant.owner_id) {
      notify(restaurant.owner_id, 'reservation', 'New reservation request', `${ref}: ${b.guest_name || req.user.display_name} — ${b.date} ${b.time}, party of ${b.party_size || 2}.`, '/settings?tab=reservations');
    }
    res.status(201).json({
      reservation: get('SELECT * FROM reservations WHERE id = ?', [id]),
      message: 'Reservation request received. Status stays "requested" until the restaurant confirms it.',
    });
  }),
);

export default router;
