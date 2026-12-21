import express from 'express';
import { all, get, run, uid, now } from '../db.js';
import { wrap, str, num, slugify, bad, notFound, conflict } from '../util.js';
import { requireAuth } from '../auth.js';
import { serializeBusiness, serializeBusinessClaim, notify, trackRecent } from '../helpers.js';

const router = express.Router();

function canManage(user) {
  return Boolean(user && (user.is_founder || (user.is_admin && user.permissions.includes('businesses.manage'))));
}

router.get(
  '/',
  wrap(async (req, res) => {
    const where = [];
    const params = [];
    const q = String(req.query.q || '').trim();
    if (q) {
      const like = `%${q.toLowerCase()}%`;
      where.push('(LOWER(name) LIKE ? OR LOWER(category) LIKE ? OR LOWER(city) LIKE ? OR LOWER(country) LIKE ? OR LOWER(description) LIKE ?)');
      params.push(like, like, like, like, like);
    }
    if (req.query.country) {
      where.push('LOWER(country) = ?');
      params.push(String(req.query.country).toLowerCase());
    }
    if (req.query.city) {
      where.push('LOWER(city) = ?');
      params.push(String(req.query.city).toLowerCase());
    }
    if (req.query.category) {
      where.push('LOWER(category) = ?');
      params.push(String(req.query.category).toLowerCase());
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
    if (req.query.featured === '1') where.push('featured = 1');
    const limit = Math.min(60, num(req.query.limit, { name: 'limit', min: 1, max: 60 }) ?? 24);
    const page = Math.max(1, num(req.query.page, { name: 'page', min: 1, max: 1000 }) ?? 1);
    const rows = all(
      `SELECT * FROM businesses WHERE ${where.join(' AND ') || '1 = 1'} ORDER BY featured DESC, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit],
    );
    const total = get(`SELECT COUNT(*) AS c FROM businesses WHERE ${where.join(' AND ') || '1 = 1'}`, params).c;
    res.json({ businesses: rows.map((b) => serializeBusiness(b)), total: Number(total), page, limit });
  }),
);

router.get(
  '/:id',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Business not found');
    if (row.status !== 'approved' && row.owner_id !== req.user?.id && !canManage(req.user)) {
      throw notFound('Business not found');
    }
    trackRecent(req.user?.id, 'business', row.id, row.name, [row.city, row.country].filter(Boolean).join(', '), row.lat, row.lng);
    const inquiries = req.user && (row.owner_id === req.user.id || canManage(req.user))
      ? all('SELECT * FROM business_inquiries WHERE business_id = ? ORDER BY created_at DESC LIMIT 100', [row.id])
      : [];
    const claims = req.user
      ? all('SELECT * FROM business_claims WHERE business_id = ? AND (claimant_id = ? OR ? = 1) ORDER BY created_at DESC', [row.id, req.user.id, canManage(req.user) ? 1 : 0])
      : [];
    res.json({
      business: serializeBusiness(row),
      can_manage: row.owner_id === req.user?.id || canManage(req.user),
      can_claim: Boolean(req.user && row.owner_id !== req.user.id && !claims.some((c) => c.claimant_id === req.user.id && c.status === 'pending')),
      claims: claims.map((c) => ({ ...serializeBusinessClaim(c) })),
      inquiries,
      ownership_verification:
        'Ownership is verified by an AK FIND administrator reviewing your claim proof. Verified badges (Blue/Gold) are granted separately by authorised admins — never automatically to businesses.',
    });
  }),
);

function payloadOf(body, existing = null) {
  const b = body || {};
  const out = {};
  if (b.name !== undefined || !existing) out.name = str(b.name, { name: 'Business name', min: 2, max: 120 });
  if (b.description !== undefined) out.description = str(b.description, { name: 'Description', max: 4000, required: false });
  if (b.logo_url !== undefined) out.logo_url = str(b.logo_url, { name: 'Logo URL', max: 400, required: false });
  if (b.cover_url !== undefined) out.cover_url = str(b.cover_url, { name: 'Cover image URL', max: 400, required: false });
  if (b.address !== undefined) out.address = str(b.address, { name: 'Address', max: 300, required: false });
  if (b.country !== undefined) out.country = str(b.country, { name: 'Country', max: 80, required: false });
  if (b.city !== undefined) out.city = str(b.city, { name: 'City', max: 80, required: false });
  if (b.lat !== undefined) out.lat = num(b.lat, { name: 'Latitude', min: -90, max: 90 });
  if (b.lng !== undefined) out.lng = num(b.lng, { name: 'Longitude', min: -180, max: 180 });
  if (b.phone !== undefined) out.phone = str(b.phone, { name: 'Phone', max: 40, required: false });
  if (b.email !== undefined) out.email = str(b.email, { name: 'Email', max: 120, required: false });
  if (b.website !== undefined) out.website = str(b.website, { name: 'Website', max: 200, required: false });
  if (b.category !== undefined) out.category = str(b.category, { name: 'Category', max: 80, required: false });
  if (b.opening_hours !== undefined) out.opening_hours = str(b.opening_hours, { name: 'Opening hours', max: 300, required: false });
  if (b.products !== undefined) {
    const list = Array.isArray(b.products) ? b.products : String(b.products).split('\n');
    out.products = JSON.stringify(list.filter(Boolean).slice(0, 100).map((s) => String(s).slice(0, 120)));
  }
  if (b.services !== undefined) {
    const list = Array.isArray(b.services) ? b.services : String(b.services).split(',');
    out.services = JSON.stringify(list.filter(Boolean).slice(0, 60).map((s) => String(s).slice(0, 120)));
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
    run(
      `INSERT INTO businesses (id, owner_id, name, slug, description, logo_url, cover_url, photos, address, country, city, lat, lng, phone, email, website, category, opening_hours, products, services, status, featured, ownership_verified, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,0,?,?)`,
      [
        id,
        req.user.id,
        payload.name,
        `${slugify(payload.name)}-${id.slice(0, 6)}`,
        payload.description || '',
        payload.logo_url || '',
        payload.cover_url || '',
        payload.photos || '[]',
        payload.address || '',
        payload.country || '',
        payload.city || '',
        payload.lat ?? null,
        payload.lng ?? null,
        payload.phone || '',
        payload.email || '',
        payload.website || '',
        payload.category || '',
        payload.opening_hours || '',
        payload.products || '[]',
        payload.services || '[]',
        ts,
        ts,
      ],
    );
    notify(req.user.id, 'listing', 'Business submitted', `${payload.name} was submitted for review.`, `/businesses/${id}`);
    res.status(201).json({ business: serializeBusiness(get('SELECT * FROM businesses WHERE id = ?', [id])) });
  }),
);

router.patch(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Business not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this business listing');
    const payload = payloadOf(req.body, row);
    if (!Object.keys(payload).length) throw bad('Nothing to update.');
    payload.updated_at = now();
    if (canManage(req.user)) {
      if (['approved', 'pending', 'rejected', 'hidden'].includes(req.body.status)) payload.status = req.body.status;
      if (req.body.featured !== undefined) payload.featured = req.body.featured ? 1 : 0;
      if (req.body.ownership_verified !== undefined) payload.ownership_verified = req.body.ownership_verified ? 1 : 0;
    }
    const keys = Object.keys(payload);
    run(`UPDATE businesses SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [
      ...keys.map((k) => payload[k]),
      row.id,
    ]);
    res.json({ business: serializeBusiness(get('SELECT * FROM businesses WHERE id = ?', [row.id])) });
  }),
);

router.delete(
  '/:id',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Business not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this business listing');
    run('DELETE FROM business_claims WHERE business_id = ?', [row.id]);
    run('DELETE FROM business_inquiries WHERE business_id = ?', [row.id]);
    run('DELETE FROM businesses WHERE id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

router.post(
  '/:id/claims',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row || row.status !== 'approved') throw notFound('Business not found');
    if (row.owner_id === req.user.id) throw bad('You already own this business listing.');
    const pending = get("SELECT id FROM business_claims WHERE business_id = ? AND claimant_id = ? AND status = 'pending'", [row.id, req.user.id]);
    if (pending) throw conflict('You already have a pending claim for this business.');
    const b = req.body || {};
    const id = uid();
    run(
      'INSERT INTO business_claims (id, business_id, claimant_id, proof, status, created_at) VALUES (?,?,?,?,?,?)',
      [id, row.id, req.user.id, str(b.proof, { name: 'Proof / explanation', min: 10, max: 1000 }), 'pending', now()],
    );
    if (row.owner_id) notify(row.owner_id, 'business', 'Ownership claim submitted', `A user requested ownership of ${row.name}. An administrator will review it.`, `/businesses/${row.id}`);
    const admins = all("SELECT user_id FROM user_roles WHERE role IN ('founder','admin')");
    for (const a of admins) notify(a.user_id, 'business', 'Business claim pending', `${req.user.username} requested ownership of ${row.name}.`, '/admin/claims');
    res.status(201).json({ claim: get('SELECT * FROM business_claims WHERE id = ?', [id]) });
  }),
);

router.post(
  '/:id/inquiries',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row || row.status !== 'approved') throw notFound('Business not found');
    const b = req.body || {};
    const id = uid();
    const ts = now();
    run(
      'INSERT INTO business_inquiries (id, business_id, user_id, name, email, phone, message, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [
        id,
        row.id,
        req.user?.id || null,
        str(b.name, { name: 'Your name', min: 2, max: 80 }),
        str(b.email, { name: 'Email', max: 200 }),
        str(b.phone, { name: 'Phone', max: 40, required: false }),
        str(b.message, { name: 'Message', min: 5, max: 2000 }),
        'new',
        ts,
      ],
    );
    if (row.owner_id) notify(row.owner_id, 'business', 'New business inquiry', `${b.name}: ${String(b.message).slice(0, 120)}`, `/businesses/${row.id}`);
    res.status(201).json({ inquiry: get('SELECT * FROM business_inquiries WHERE id = ?', [id]), message: 'Inquiry delivered to the business owner.' });
  }),
);

router.post(
  '/:id/inquiries/:inquiryId/reply',
  requireAuth,
  wrap(async (req, res) => {
    const row = get('SELECT * FROM businesses WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('Business not found');
    if (row.owner_id !== req.user.id && !canManage(req.user)) throw bad('You do not own this business listing');
    const inq = get('SELECT * FROM business_inquiries WHERE id = ? AND business_id = ?', [req.params.inquiryId, row.id]);
    if (!inq) throw notFound('Inquiry not found');
    run("UPDATE business_inquiries SET status = 'replied' WHERE id = ?", [inq.id]);
    notify(inq.user_id, 'business', 'Business replied to your inquiry', `${row.name} replied to your inquiry.`, `/businesses/${row.id}`);
    res.json({ ok: true });
  }),
);

export default router;
