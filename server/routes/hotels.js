import express from 'express';
import { all, get, run, uid, now, parseJson } from '../db.js';
import {
  wrap,
  str,
  num,
  slugify,
  bad,
  notFound,
  conflict,
  requireAuthCompat,
  reference,
  clientIp,
} from '../util.js';
import { requireAuth, requirePermission, hasPermission } from '../auth.js';
import {
  serializeHotel,
  serializeRoom,
  serializeReview,
  ratingSummary,
  notify,
  trackRecent,
  adminLog,
} from '../helpers.js';
import { providerStatus } from '../providers.js';

const router = express.Router();

function canManage(user) {
  return Boolean(user && (user.is_founder || (user.is_admin && user.permissions.includes('hotels.manage'))));
}

function hotelFilters(req, user) {
  const where = [];
  const params = [];
  const q = String(req.query.q || '').trim();
  if (q) {
    where.push('(LOWER(h.name) LIKE ? OR LOWER(h.city) LIKE ? OR LOWER(h.country) LIKE ?)');
    const like = `%${q.toLowerCase()}%`;
    params.push(like, like, like);
  }
  if (req.query.country) {
    where.push('LOWER(h.country) = ?');
    params.push(String(req.query.country).toLowerCase());
  }
  if (req.query.city) {
    where.push('LOWER(h.city) = ?');
    params.push(String(req.query.city).toLowerCase());
  }
  const minPrice = num(req.query.minPrice, { name: 'minPrice', min: 0, max: 1e7 });
  const maxPrice = num(req.query.maxPrice, { name: 'maxPrice', min: 0, max: 1e7 });
  if (minPrice !== null) {
    where.push('h.price_from IS NOT NULL AND h.price_from >= ?');
    params.push(minPrice);
  }
  if (maxPrice !== null) {
    where.push('h.price_from IS NOT NULL AND h.price_from <= ?');
    params.push(maxPrice);
  }
  if (req.query.featured === '1') where.push('h.featured = 1');
  const scope = String(req.query.scope || '');
  if (scope === 'mine' && user) {
    where.push('h.owner_id = ?');
    params.push(user.id);
  } else if ((scope === 'all' || scope === 'pending') && canManage(user)) {
    if (scope === 'pending') where.push("h.status = 'pending'");
  } else if (scope === 'mine') {
    where.push('1 = 0');
  } else {
    where.push("h.status = 'approved'");
  }
  return { where, params };
}

router.get(
  '/',
  wrap(async (req, res) => {
    const { where, params } = hotelFilters(req, req.user);
    const limit = Math.min(60, num(req.query.limit, { name: 'limit', min: 1, max: 60 }) ?? 24);
    const page = Math.max(1, num(req.query.page, { name: 'page', min: 1, max: 1000 }) ?? 1);
    const minRating = num(req.query.minRating, { name: 'minRating', min: 0, max: 5 });
    const rows = all(
      `SELECT * FROM (
         SELECT h.*, (SELECT ROUND(AVG(r.rating), 1) FROM reviews r WHERE r.target_type = 'hotel' AND r.target_id = h.id AND r.status = 'published') AS rating_average,
                   (SELECT COUNT(*) FROM reviews r WHERE r.target_type = 'hotel' AND r.target_id = h.id AND r.status = 'published') AS rating_count
         FROM hotels h WHERE ${where.join(' AND ') || '1 = 1'}
       ) ${minRating ? 'WHERE rating_average >= ?' : ''}
       ORDER BY featured DESC, created_at DESC LIMIT ? OFFSET ?`,
      minRating ? [...params, minRating, limit, (page - 1) * limit] : [...params, limit, (page - 1) * limit],
    );
    const total = get(
      `SELECT COUNT(*) AS c FROM hotels h WHERE ${where.join(' AND ') || '1 = 1'}`,
      params,
    ).c;
    res.json({ hotels: rows.map((h) => serializeHotel(h)), total: Number(total), page, limit });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Hotel not found');
    if (row.status !== 'approved' && row.owner_id !== req.user?.id && !canManage(req.user)) {
      throw notFound('Hotel not found');
    }
    const rooms = all('SELECT * FROM hotel_rooms WHERE hotel_id = ? ORDER BY price ASC, name ASC', [row.id]);
    const reviews = all(
      "SELECT * FROM reviews WHERE target_type = 'hotel' AND target_id = ? AND status = 'published' ORDER BY created_at DESC LIMIT 25",
      [row.id],
    ).map((r) => serializeReview(r));
    trackRecent(req.user?.id, 'hotel', row.id, row.name, [row.city, row.country].filter(Boolean).join(', '), row.lat, row.lng);
    res.json({
      hotel: serializeHotel(row, { rooms }),
      reviews,
      rating: ratingSummary('hotel', row.id),
      availability: {
        live_inventory: false,
        provider: null,
        message:
          'Live room availability is not connected to an inventory provider for this property, so requests are sent to the property as a booking inquiry.',
      },
      can_manage: row.owner_id === req.user?.id || canManage(req.user),
    });
  }),
);

function hotelPayload(body, existing = null) {
  const b = body || {};
  const out = {};
  if (b.name !== undefined || !existing) out.name = str(b.name, { name: 'Hotel name', min: 2, max: 120 });
  if (b.description !== undefined) out.description = str(b.description, { name: 'Description', max: 4000, required: false });
  if (b.logo_url !== undefined) out.logo_url = str(b.logo_url, { name: 'Logo URL', max: 400, required: false });
  if (b.address !== undefined) out.address = str(b.address, { name: 'Address', max: 300, required: false });
  if (b.country !== undefined) out.country = str(b.country, { name: 'Country', max: 80, required: false });
  if (b.city !== undefined) out.city = str(b.city, { name: 'City', max: 80, required: false });
  if (b.lat !== undefined) out.lat = num(b.lat, { name: 'Latitude', min: -90, max: 90 });
  if (b.lng !== undefined) out.lng = num(b.lng, { name: 'Longitude', min: -180, max: 180 });
  if (b.phone !== undefined) out.phone = str(b.phone, { name: 'Phone', max: 40, required: false });
  if (b.website !== undefined) out.website = str(b.website, { name: 'Website', max: 200, required: false });
  if (b.policies !== undefined) out.policies = str(b.policies, { name: 'Policies', max: 2000, required: false });
  if (b.price_from !== undefined) out.price_from = num(b.price_from, { name: 'Price from', min: 0, max: 1e7 });
  if (b.currency !== undefined) out.currency = str(b.currency, { name: 'Currency', max: 8, required: false }) || 'USD';
  if (b.facilities !== undefined) {
    const list = Array.isArray(b.facilities) ? b.facilities : String(b.facilities).split(',').map((s) => s.trim());
    out.facilities = JSON.stringify(list.filter(Boolean).slice(0, 30).map((s) => String(s).slice(0, 60)));
  }
  if (b.photos !== undefined) {
    const list = Array.isArray(b.photos) ? b.photos : [b.photos];
    out.photos = JSON.stringify(list.filter((p) => typeof p === 'string' && p.slice(0, 400)).slice(0, 12));
  }
  return out;
}

router.post(
  '/',
  requireAuth,
  wrap(async (req, res) => {
    const payload = hotelPayload(req.body);
    if (!payload.city && !payload.country) throw bad('Add at least a city or country so travellers can find the hotel.');
    const id = uid();
    const ts = now();
    const slug = `${slugify(payload.name)}-${id.slice(0, 6)}`;
    const status = canManage(req.user) ? 'approved' : 'pending';
    run(
      `INSERT INTO hotels (id, owner_id, name, slug, description, logo_url, photos, address, country, city, lat, lng, phone, website, facilities, policies, price_from, currency, status, featured, source, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'akfind',?,?)`,
      [
        id,
        req.user.id,
        payload.name,
        slug,
        payload.description || '',
        payload.logo_url || '',
        payload.photos || '[]',
        payload.address || '',
        payload.country || '',
        payload.city || '',
        payload.lat ?? null,
        payload.lng ?? null,
        payload.phone || '',
        payload.website || '',
        payload.facilities || '[]',
        payload.policies || '',
        payload.price_from ?? null,
        payload.currency || 'USD',
        status,
        ts,
        ts,
      ],
    );
    notify(req.user.id, 'listing', 'Hotel submitted', `${payload.name} was submitted for review.`, `/hotels/${id}`);
    if (canManage(req.user)) notify(req.user.id, 'listing', 'Hotel published', `${payload.name} is live.`, `/hotels/${id}`);
    res.status(201).json({ hotel: serializeHotel(get('SELECT * FROM hotels WHERE id = ?', [id])) });
  }),
);

router.patch(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Hotel not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) {
      throw new (await import('../util.js')).HttpError(403, 'You do not own this hotel listing');
    }
    const payload = hotelPayload(req.body, row);
    if (!Object.keys(payload).length) throw bad('Nothing to update.');
    payload.updated_at = now();
    if (canManage(req.user) && req.body.status && ['approved', 'pending', 'rejected', 'hidden'].includes(req.body.status)) {
      payload.status = req.body.status;
    }
    if (req.body.featured !== undefined && canManage(req.user)) payload.featured = req.body.featured ? 1 : 0;
    const keys = Object.keys(payload);
    run(
      `UPDATE hotels SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map((k) => payload[k]), row.id],
    );
    res.json({ hotel: serializeHotel(get('SELECT * FROM hotels WHERE id = ?', [row.id])) });
  }),
);

router.delete(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Hotel not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) {
      throw new (await import('../util.js')).HttpError(403, 'You do not own this hotel listing');
    }
    run('DELETE FROM hotel_rooms WHERE hotel_id = ?', [row.id]);
    run('DELETE FROM hotel_bookings WHERE hotel_id = ?', [row.id]);
    run('DELETE FROM hotels WHERE id = ?', [row.id]);
    if (canManage(req.user)) adminLog(req.user.id, 'hotel.deleted', 'hotel', row.id, { name: row.name }, clientIp(req));
    res.json({ ok: true });
  }),
);

router.post(
  '/:id/rooms',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Hotel not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    const b = req.body || {};
    const id = uid();
    run(
      `INSERT INTO hotel_rooms (id, hotel_id, name, room_type, description, price, currency, capacity, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        id,
        row.id,
        str(b.name, { name: 'Room name', min: 2, max: 80 }),
        str(b.room_type, { name: 'Room type', max: 60, required: false }) || 'Standard',
        str(b.description, { name: 'Description', max: 600, required: false }),
        num(b.price, { name: 'Price', min: 0, max: 1e7 }),
        str(b.currency, { name: 'Currency', max: 8, required: false }) || row.currency || 'USD',
        num(b.capacity, { name: 'Capacity', min: 1, max: 50 }) ?? 2,
        now(),
      ],
    );
    res.status(201).json({ room: serializeRoom(get('SELECT * FROM hotel_rooms WHERE id = ?', [id])) });
  }),
);

router.delete(
  '/:id/rooms/:roomId',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Hotel not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this listing');
    run('DELETE FROM hotel_rooms WHERE id = ? AND hotel_id = ?', [req.params.roomId, row.id]);
    res.json({ ok: true });
  }),
);

router.post(
  '/:id/booking-requests',
  requireAuth,
  wrap(async (req, res) => {
    const hotel = get('SELECT * FROM hotels WHERE id = ?', [req.params.id]);
    if (!hotel || hotel.status !== 'approved') throw notFound('Hotel not found');
    const b = req.body || {};
    const checkIn = str(b.check_in, { name: 'Check-in date', max: 20, pattern: /^\d{4}-\d{2}-\d{2}$/ });
    const checkOut = str(b.check_out, { name: 'Check-out date', max: 20, pattern: /^\d{4}-\d{2}-\d{2}$/ });
    if (new Date(checkOut) <= new Date(checkIn)) throw bad('Check-out must be after check-in');
    const id = uid();
    const ref = reference('AKB');
    const ts = now();
    run(
      `INSERT INTO hotel_bookings (id, hotel_id, user_id, reference, guest_name, guest_email, guest_phone, check_in, check_out, guests, rooms, notes, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'requested',?,?)`,
      [
        id,
        hotel.id,
        req.user.id,
        ref,
        str(b.guest_name || req.user.display_name, { name: 'Guest name', min: 2, max: 80 }),
        str(b.guest_email || req.user.email, { name: 'Guest email', max: 254 }),
        str(b.guest_phone, { name: 'Guest phone', max: 40, required: false }),
        checkIn,
        checkOut,
        num(b.guests, { name: 'Guests', min: 1, max: 50 }) ?? 1,
        num(b.rooms, { name: 'Rooms', min: 1, max: 20 }) ?? 1,
        str(b.notes, { name: 'Notes', max: 600, required: false }),
        ts,
        ts,
      ],
    );
    notify(
      req.user.id,
      'booking',
      'Booking request sent',
      `Your request ${ref} for ${hotel.name} was sent to the property. The booking is only confirmed once the property confirms it.`,
      '/settings?tab=bookings',
    );
    if (hotel.owner_id) {
      notify(
        hotel.owner_id,
        'booking',
        'New booking request',
        `${ref}: ${b.guest_name || req.user.display_name} requested ${checkIn} → ${checkOut}.`,
        '/settings?tab=bookings',
      );
    }
    res.status(201).json({
      booking: get('SELECT * FROM hotel_bookings WHERE id = ?', [id]),
      live_inventory: false,
      message:
        'Booking request received. Status is "requested" until the property confirms it — no availability or confirmation has been invented.',
    });
  }),
);

router.get(
  '/:id/availability',
  wrap(async (req, res) => {
    const hotel = get('SELECT id FROM hotels WHERE id = ?', [req.params.id]);
    if (!hotel) throw notFound('Hotel not found');
    res.json({
      live_inventory: false,
      provider: null,
      integrations: providerStatus(),
      message:
        'Live availability requires a connected inventory provider. AK FIND does not display invented availability; send a booking inquiry instead.',
    });
  }),
);

export default router;
