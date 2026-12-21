import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { all, get, run, uid, now, getSetting, UPLOAD_DIR } from '../db.js';
import { wrap, str, bad, notFound, conflict, forbid, HttpError, rateLimit, clientIp } from '../util.js';
import { requireAuth, hasPermission } from '../auth.js';
import { serializeReview, notify, adminLog, trackRecent } from '../helpers.js';

const router = express.Router();
const TARGETS = ['hotel', 'restaurant', 'business'];
const TABLE_FOR = { hotel: 'hotels', restaurant: 'restaurants', business: 'businesses' };
const REPORT_TARGETS = ['review', 'hotel', 'restaurant', 'business', 'user'];

function cleanPhotos(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => typeof p === 'string' && /^(\/uploads\/[\w.-]+|https?:\/\/\S+)$/.test(p) && p.length <= 400)
    .slice(0, 6);
}

/* ------------------------------------------------------------------ uploads */

router.post(
  '/uploads',
  requireAuth,
  wrap(async (req, res) => {
    rateLimit(`upload:${req.user.id}`, 60, 10 * 60_000);
    const files = Array.isArray(req.body?.files) ? req.body.files : req.body?.data ? [req.body.data] : [];
    if (!files.length) throw bad('No image supplied');
    if (files.length > 6) throw bad('You can upload at most 6 images at a time');
    const kinds = { png: 'png', jpeg: 'jpg', jpg: 'jpg', webp: 'webp', gif: 'gif' };
    const urls = [];
    for (const item of files) {
      if (typeof item !== 'string') throw bad('Invalid image payload');
      const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(item);
      if (!m) throw bad('Only PNG, JPEG, WebP or GIF images are allowed');
      const buf = Buffer.from(m[2], 'base64');
      if (!buf.length) throw bad('Empty image');
      if (buf.length > 3 * 1024 * 1024) throw bad('Each image must be 3 MB or smaller');
      const ext = kinds[m[1].toLowerCase()];
      const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
      urls.push(`/uploads/${name}`);
    }
    run(
      'INSERT INTO admin_audit_logs (id, admin_id, action, target_type, target_id, details, ip, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [uid(), req.user.id, 'upload.images', 'uploads', '', { count: urls.length }, clientIp(req) || '', now()],
    );
    res.status(201).json({ urls, url: urls[0] });
  }),
);

/* ------------------------------------------------------------------ reviews */

router.get(
  '/reviews',
  wrap(async (req, res) => {
    const targetType = String(req.query.target_type || '');
    const targetId = String(req.query.target_id || '');
    if (!TARGETS.includes(targetType) || !targetId) throw bad('target_type and target_id are required');
    const rows = all(
      "SELECT * FROM reviews WHERE target_type = ? AND target_id = ? AND status = 'published' ORDER BY created_at DESC LIMIT 100",
      [targetType, targetId],
    );
    res.json({ reviews: rows.map((r) => serializeReview(r)) });
  }),
);

router.get(
  '/reviews/mine',
  requireAuth,
  wrap(async (req, res) => {
    const rows = all('SELECT * FROM reviews WHERE author_id = ? ORDER BY created_at DESC LIMIT 100', [req.user.id]);
    const enriched = rows.map((r) => {
      const table = TABLE_FOR[r.target_type];
      const target = table ? get(`SELECT id, name, city, country FROM ${table} WHERE id = ?`, [r.target_id]) : get('SELECT id, display_name AS name, city, country FROM profiles WHERE id = ?', [r.target_id]);
      return { ...serializeReview(r), target: target || null };
    });
    res.json({ reviews: enriched });
  }),
);

router.post(
  '/reviews',
  requireAuth,
  wrap(async (req, res) => {
    rateLimit(`review:${req.user.id}`, 20, 3600_000);
    const b = req.body || {};
    const targetType = str(b.target_type, { name: 'Target type', max: 20 });
    if (!TARGETS.includes(targetType)) throw bad('Reviews are only allowed for hotels, restaurants and businesses');
    const targetId = str(b.target_id, { name: 'Target', max: 60 });
    const table = TABLE_FOR[targetType];
    const target = get(`SELECT id, name, owner_id, status FROM ${table} WHERE id = ?`, [targetId]);
    if (!target || target.status !== 'approved') throw notFound('Listing not found');
    const rating = Number(b.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('Rating must be a whole number from 1 to 5');
    const title = str(b.title, { name: 'Title', max: 120, required: false });
    const body = str(b.body, { name: 'Review', min: 3, max: 3000 });
    const photos = cleanPhotos(b.photos);

    const dup = get('SELECT id FROM reviews WHERE author_id = ? AND target_type = ? AND target_id = ?', [req.user.id, targetType, targetId]);
    if (dup) throw conflict('You already reviewed this listing. Edit your existing review instead.');

    const manual = getSetting('reviews_moderation', 'auto') === 'manual';
    const id = uid();
    const ts = now();
    run(
      'INSERT INTO reviews (id, target_type, target_id, author_id, rating, title, body, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, targetType, targetId, req.user.id, rating, title, body, manual ? 'pending' : 'published', ts, ts],
    );
    for (const url of photos) run('INSERT INTO review_photos (id, review_id, url, created_at) VALUES (?,?,?,?)', [uid(), id, url, ts]);
    if (manual) {
      notify(req.user.id, 'review', 'Review submitted', 'Your review is waiting for moderation and will appear once approved.', `/settings?tab=reviews`);
    } else {
      notify(req.user.id, 'review', 'Review published', `Your review of ${target.name} is live.`, `/settings?tab=reviews`);
      if (target.owner_id && target.owner_id !== req.user.id) {
        notify(target.owner_id, 'review', 'New review', `${req.user.display_name} rated ${target.name} ${rating}/5.`, `/${targetType}s/${targetId}`);
      }
    }
    res.status(201).json({ review: serializeReview(get('SELECT * FROM reviews WHERE id = ?', [id])) });
  }),
);

router.patch(
  '/reviews/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM reviews WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Review not found');
    if (row.author_id !== req.user.id) throw forbid('You can only edit your own review');
    const b = req.body || {};
    const rating = b.rating === undefined ? row.rating : Number(b.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('Rating must be a whole number from 1 to 5');
    const title = b.title === undefined ? row.title : str(b.title, { name: 'Title', max: 120, required: false });
    const body = b.body === undefined ? row.body : str(b.body, { name: 'Review', min: 3, max: 3000 });
    const manual = getSetting('reviews_moderation', 'auto') === 'manual';
    const status = manual ? 'pending' : 'published';
    run('UPDATE reviews SET rating = ?, title = ?, body = ?, status = ?, updated_at = ? WHERE id = ?', [
      rating,
      title,
      body,
      status,
      now(),
      row.id,
    ]);
    if (b.photos !== undefined) {
      run('DELETE FROM review_photos WHERE review_id = ?', [row.id]);
      for (const url of cleanPhotos(b.photos)) {
        run('INSERT INTO review_photos (id, review_id, url, created_at) VALUES (?,?,?,?)', [uid(), row.id, url, now()]);
      }
    }
    res.json({ review: serializeReview(get('SELECT * FROM reviews WHERE id = ?', [row.id])) });
  }),
);

router.delete(
  '/reviews/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM reviews WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Review not found');
    const isModerator = req.user.is_admin && hasPermission(req.user, 'reviews.manage');
    if (row.author_id !== req.user.id && !isModerator) throw forbid('You can only delete your own review');
    run('DELETE FROM review_photos WHERE review_id = ?', [row.id]);
    run('DELETE FROM reviews WHERE id = ?', [row.id]);
    if (row.author_id !== req.user.id) {
      adminLog(req.user.id, 'review.deleted', 'review', row.id, { author_id: row.author_id, target: `${row.target_type}:${row.target_id}` }, clientIp(req));
      notify(row.author_id, 'review', 'Review removed', 'An administrator removed your review after moderation.', '/settings?tab=reviews');
    }
    res.json({ ok: true });
  }),
);

/* ----------------------------------------------------------------- favorites */

function favoriteRow(row) {
  const table = { hotel: 'hotels', restaurant: 'restaurants', business: 'businesses' }[row.target_type];
  let target = null;
  if (table) {
    const t = get(`SELECT id, name, city, country, logo_url, lat, lng, status FROM ${table} WHERE id = ?`, [row.target_id]);
    if (t) {
      const rating = get(
        "SELECT ROUND(AVG(rating), 1) AS a, COUNT(*) AS c FROM reviews WHERE target_type = ? AND target_id = ? AND status = 'published'",
        [row.target_type, row.target_id],
      );
      target = { ...t, rating_average: rating?.a ?? null, rating_count: Number(rating?.c || 0) };
    }
  }
  return {
    id: row.id,
    target_type: row.target_type,
    target_id: row.target_id,
    label: row.label,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    created_at: row.created_at,
    target,
    href: table ? `/${row.target_type}s/${row.target_id}` : `/search?q=${encodeURIComponent(row.label || '')}&lat=${row.lat ?? ''}&lng=${row.lng ?? ''}`,
  };
}

router.get(
  '/favorites',
  requireAuth,
  wrap(async (req, res) => {
    const rows = all('SELECT * FROM favorites WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]);
    res.json({ favorites: rows.map(favoriteRow) });
  }),
);

router.post(
  '/favorites',
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const targetType = str(b.target_type, { name: 'Target type', max: 20 });
    if (!['hotel', 'restaurant', 'business', 'destination', 'location'].includes(targetType)) {
      throw bad('You can save hotels, restaurants, businesses, destinations and locations');
    }
    const targetId = str(b.target_id, { name: 'Target', max: 120 });
    let label = str(b.label, { name: 'Label', max: 160, required: false });
    let address = str(b.address, { name: 'Address', max: 300, required: false });
    if (TABLE_FOR[targetType]) {
      const t = get(`SELECT name, city, country FROM ${TABLE_FOR[targetType]} WHERE id = ?`, [targetId]);
      if (!t) throw notFound('Listing not found');
      label = label || t.name;
      address = address || [t.city, t.country].filter(Boolean).join(', ');
    }
    if (!label) throw bad('Add a label so you can recognise this saved place');
    const existing = get('SELECT * FROM favorites WHERE user_id = ? AND target_type = ? AND target_id = ?', [req.user.id, targetType, targetId]);
    if (existing) return res.json({ favorite: favoriteRow(existing), already_saved: true });
    const id = uid();
    run(
      'INSERT INTO favorites (id, user_id, target_type, target_id, label, address, lat, lng, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, req.user.id, targetType, targetId, label, address, b.lat ?? null, b.lng ?? null, now()],
    );
    res.status(201).json({ favorite: favoriteRow(get('SELECT * FROM favorites WHERE id = ?', [id])) });
  }),
);

router.delete(
  '/favorites/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM favorites WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) throw notFound('Favorite not found');
    run('DELETE FROM favorites WHERE id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

/* ----------------------------------------------------------- recent viewing */

router.post(
  '/recent',
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const targetType = str(b.target_type, { name: 'Target type', max: 30 });
    if (!['hotel', 'restaurant', 'business', 'destination', 'location'].includes(targetType)) throw bad('Unknown target type');
    trackRecent(
      req.user.id,
      targetType,
      str(b.target_id, { name: 'Target', max: 120 }),
      str(b.title, { name: 'Title', max: 200, required: false }),
      str(b.address, { name: 'Address', max: 300, required: false }),
      typeof b.lat === 'number' ? b.lat : null,
      typeof b.lng === 'number' ? b.lng : null,
    );
    res.json({ ok: true });
  }),
);

/* --------------------------------------------------------- notifications */

router.get(
  '/notifications',
  requireAuth,
  wrap(async (req, res) => {
    const unreadOnly = req.query.unread === '1';
    const rows = all(
      `SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? 'AND read = 0' : ''} ORDER BY created_at DESC LIMIT 100`,
      [req.user.id],
    );
    const unread = get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0', [req.user.id]).c;
    res.json({ notifications: rows.map((n) => ({ ...n, read: Boolean(n.read) })), unread: Number(unread) });
  }),
);

router.post(
  '/notifications/read-all',
  requireAuth,
  wrap(async (req, res) => {
    run('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0', [req.user.id]);
    res.json({ ok: true });
  }),
);

router.post(
  '/notifications/:id/read',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT id FROM notifications WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) throw notFound('Notification not found');
    run('UPDATE notifications SET read = 1 WHERE id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

router.delete(
  '/notifications/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT id FROM notifications WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!row) throw notFound('Notification not found');
    run('DELETE FROM notifications WHERE id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

/* ----------------------------------------------------------------- reports */

router.post(
  '/reports',
  requireAuth,
  wrap(async (req, res) => {
    rateLimit(`report:${req.user.id}`, 20, 3600_000);
    const b = req.body || {};
    const targetType = str(b.target_type, { name: 'Target type', max: 20 });
    if (!REPORT_TARGETS.includes(targetType)) throw bad('Unknown report target');
    const targetId = str(b.target_id, { name: 'Target', max: 120 });
    const reason = str(b.reason, { name: 'Reason', min: 3, max: 120 });
    const details = str(b.details, { name: 'Details', max: 1500, required: false });
    const dup = get(
      "SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'",
      [req.user.id, targetType, targetId],
    );
    if (dup) throw conflict('You already reported this — an administrator is reviewing it.');
    const id = uid();
    const ts = now();
    run(
      'INSERT INTO reports (id, reporter_id, target_type, target_id, reason, details, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, req.user.id, targetType, targetId, reason, details, 'open', ts, ts],
    );
    res.status(201).json({ report: get('SELECT * FROM reports WHERE id = ?', [id]), message: 'Report received. An administrator will review it.' });
  }),
);

/* ----------------------------------------------------- bookings & reservations */

function bookingView(row) {
  const hotel = get('SELECT id, name, city, country, owner_id FROM hotels WHERE id = ?', [row.hotel_id]);
  return { ...row, hotel: hotel || null, hotel_name: hotel?.name || '', hotel_owner_id: hotel?.owner_id || null };
}

router.get(
  '/bookings',
  requireAuth,
  wrap(async (req, res) => {
    const incoming = req.query.incoming === '1';
    let rows;
    if (incoming) {
      rows = all(
        `SELECT b.* FROM hotel_bookings b JOIN hotels h ON h.id = b.hotel_id
         WHERE h.owner_id = ? OR (b.hotel_id = ? AND ? = 1) ORDER BY b.created_at DESC LIMIT 200`,
        [req.user.id, req.query.hotel_id || '', req.user.is_admin && hasPermission(req.user, 'hotels.manage') ? 1 : 0],
      );
    } else {
      rows = all('SELECT * FROM hotel_bookings WHERE user_id = ? ORDER BY created_at DESC LIMIT 200', [req.user.id]);
    }
    res.json({ bookings: rows.map(bookingView), live_inventory: false });
  }),
);

router.patch(
  '/bookings/:id/status',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM hotel_bookings WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Booking not found');
    const hotel = get('SELECT id, name, owner_id FROM hotels WHERE id = ?', [row.hotel_id]);
    const isOwner = hotel && hotel.owner_id === req.user.id;
    const isModerator = req.user.is_admin && hasPermission(req.user, 'hotels.manage');
    const isRequester = row.user_id === req.user.id;
    const status = str(req.body?.status, { name: 'Status', max: 20 });
    if (!['confirmed', 'declined', 'cancelled', 'completed'].includes(status)) throw bad('Unknown booking status');
    if (isOwner || isModerator) {
      if (row.status === 'cancelled' && status !== 'cancelled') throw bad('A cancelled request cannot change status');
    } else if (isRequester) {
      if (status !== 'cancelled') throw forbid('Only the property can confirm or decline a booking request');
      if (!['requested', 'confirmed'].includes(row.status)) throw bad(`A ${row.status} booking cannot be cancelled`);
    } else {
      throw forbid('You cannot update this booking');
    }
    const note = str(req.body?.note, { name: 'Note', max: 500, required: false });
    run('UPDATE hotel_bookings SET status = ?, status_note = ?, handled_by = ?, updated_at = ? WHERE id = ?', [
      status,
      note || row.status_note,
      req.user.id,
      now(),
      row.id,
    ]);
    const messages = {
      confirmed: `Your booking ${row.reference} at ${hotel?.name || 'the property'} was confirmed by the property.`,
      declined: `Your booking ${row.reference} at ${hotel?.name || 'the property'} was declined by the property.`,
      cancelled: `Booking ${row.reference} at ${hotel?.name || 'the property'} was cancelled.`,
      completed: `Your stay ${row.reference} at ${hotel?.name || 'the property'} was marked as completed.`,
    };
    if (row.user_id && row.user_id !== req.user.id) {
      notify(row.user_id, 'booking', `Booking ${status}`, messages[status], '/settings?tab=bookings');
    }
    if (hotel?.owner_id && hotel.owner_id !== req.user.id) {
      notify(hotel.owner_id, 'booking', `Booking ${status}`, `${row.reference} was ${status} by the guest.`, '/settings?tab=bookings');
    }
    if (isModerator) adminLog(req.user.id, 'booking.status', 'hotel_booking', row.id, { status, note }, clientIp(req));
    res.json({ booking: bookingView(get('SELECT * FROM hotel_bookings WHERE id = ?', [row.id])) });
  }),
);

function reservationView(row) {
  const restaurant = get('SELECT id, name, city, country, owner_id FROM restaurants WHERE id = ?', [row.restaurant_id]);
  return { ...row, restaurant: restaurant || null, restaurant_name: restaurant?.name || '', restaurant_owner_id: restaurant?.owner_id || null };
}

router.get(
  '/reservations',
  requireAuth,
  wrap(async (req, res) => {
    const incoming = req.query.incoming === '1';
    let rows;
    if (incoming) {
      rows = all(
        `SELECT r.* FROM reservations r JOIN restaurants t ON t.id = r.restaurant_id
         WHERE t.owner_id = ? OR (r.restaurant_id = ? AND ? = 1) ORDER BY r.created_at DESC LIMIT 200`,
        [req.user.id, req.query.restaurant_id || '', req.user.is_admin && hasPermission(req.user, 'restaurants.manage') ? 1 : 0],
      );
    } else {
      rows = all('SELECT * FROM reservations WHERE user_id = ? ORDER BY created_at DESC LIMIT 200', [req.user.id]);
    }
    res.json({ reservations: rows.map(reservationView) });
  }),
);

router.patch(
  '/reservations/:id/status',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM reservations WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Reservation not found');
    const restaurant = get('SELECT id, name, owner_id FROM restaurants WHERE id = ?', [row.restaurant_id]);
    const isOwner = restaurant && restaurant.owner_id === req.user.id;
    const isModerator = req.user.is_admin && hasPermission(req.user, 'restaurants.manage');
    const isRequester = row.user_id === req.user.id;
    const status = str(req.body?.status, { name: 'Status', max: 20 });
    if (!['confirmed', 'declined', 'cancelled', 'completed'].includes(status)) throw bad('Unknown reservation status');
    if (isOwner || isModerator) {
      if (row.status === 'cancelled' && status !== 'cancelled') throw bad('A cancelled reservation cannot change status');
    } else if (isRequester) {
      if (status !== 'cancelled') throw forbid('Only the restaurant can confirm or decline a reservation');
      if (!['requested', 'confirmed'].includes(row.status)) throw bad(`A ${row.status} reservation cannot be cancelled`);
    } else {
      throw forbid('You cannot update this reservation');
    }
    const note = str(req.body?.note, { name: 'Note', max: 500, required: false });
    run('UPDATE reservations SET status = ?, status_note = ?, handled_by = ?, updated_at = ? WHERE id = ?', [
      status,
      note || row.status_note,
      req.user.id,
      now(),
      row.id,
    ]);
    const messages = {
      confirmed: `${restaurant?.name || 'The restaurant'} confirmed your reservation ${row.reference}.`,
      declined: `${restaurant?.name || 'The restaurant'} declined your reservation ${row.reference}.`,
      cancelled: `Reservation ${row.reference} at ${restaurant?.name || 'the restaurant'} was cancelled.`,
      completed: `Reservation ${row.reference} was marked as completed.`,
    };
    if (row.user_id && row.user_id !== req.user.id) {
      notify(row.user_id, 'reservation', `Reservation ${status}`, messages[status], '/settings?tab=reservations');
    }
    if (restaurant?.owner_id && restaurant.owner_id !== req.user.id) {
      notify(restaurant.owner_id, 'reservation', `Reservation ${status}`, `${row.reference} was ${status} by the guest.`, '/settings?tab=reservations');
    }
    if (isModerator) adminLog(req.user.id, 'reservation.status', 'reservation', row.id, { status, note }, clientIp(req));
    res.json({ reservation: reservationView(get('SELECT * FROM reservations WHERE id = ?', [row.id])) });
  }),
);

export default router;
