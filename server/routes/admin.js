import express from 'express';
import {
  all,
  get,
  run,
  tx,
  uid,
  now,
  getSetting,
  parseJson,
} from '../db.js';
import { wrap, str, bad, notFound, conflict, forbid, rateLimit, clientIp, bool } from '../util.js';
import {
  requireAuth,
  requirePermission,
  requireFounder,
  hasPermission,
  ALL_PERMISSIONS,
  loadUser,
  revokeAllSessions,
  createToken,
} from '../auth.js';
import {
  notify,
  adminLog,
  setBadge,
  serializeReview,
  ratingSummary,
} from '../helpers.js';
import { providerStatus, googleTextSearch, nominatimSearch } from '../providers.js';
import { mailStatus, sendMail } from '../mail.js';

function appUrl(req) {
  const base = process.env.APP_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;
  return base.replace(/\/$/, '');
}

const router = express.Router();
router.use(requireAuth);
router.use((req, _res, next) => {
  if (!req.user.is_admin) return next(forbid('Administrator access required'));
  next();
});

const SETTING_KEYS = [
  'site_tagline',
  'homepage_headline',
  'homepage_subtitle',
  'reviews_moderation',
  'allow_business_registration',
  'allow_new_signups',
  'require_email_verification',
  'maintenance_mode',
  'featured_cities',
  'support_email',
];

function publicSettings() {
  const out = {};
  for (const key of SETTING_KEYS) out[key] = getSetting(key, '');
  return out;
}

function userSummary(row) {
  const roles = all('SELECT role FROM user_roles WHERE user_id = ?', [row.id]).map((r) => r.role);
  const perms = all('SELECT permission FROM admin_permissions WHERE user_id = ?', [row.id]).map((r) => r.permission);
  const badge = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [row.id]);
  const isFounder = roles.includes('founder');
  const isAdmin = isFounder || roles.includes('admin');
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    email: row.email,
    avatar_url: row.avatar_url,
    country: row.country,
    city: row.city,
    bio: row.bio,
    website: row.website,
    provider: row.provider,
    email_verified: Boolean(row.email_verified),
    moderation_status: row.moderation_status,
    moderation_reason: row.moderation_reason,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
    roles,
    permissions: isFounder ? [...ALL_PERMISSIONS] : perms,
    is_founder: isFounder,
    is_admin: isAdmin,
    blue_verified: Boolean(badge?.blue),
    gold_verified: Boolean(badge?.gold),
  };
}

function logRow(r) {
  const admin = r.admin_id ? get('SELECT username, display_name FROM profiles WHERE id = ?', [r.admin_id]) : null;
  return {
    ...r,
    details: parseJson(r.details, {}),
    admin_username: admin?.username || r.admin_id || 'system',
    admin_name: admin?.display_name || '',
  };
}

/* ------------------------------------------------------------------- stats */

router.get('/stats', requirePermission('stats.view'), wrap(async (req, res) => {
  const n = (sql, params = []) => Number(get(sql, params)?.c || 0);
  const since30 = new Date(Date.now() - 30 * 86400_000).toISOString();
  const since7 = new Date(Date.now() - 7 * 86400_000).toISOString();
  res.json({
    stats: {
      total_users: n('SELECT COUNT(*) AS c FROM profiles'),
      active_users: n("SELECT COUNT(*) AS c FROM profiles WHERE moderation_status = 'active'"),
      new_users_30d: n('SELECT COUNT(*) AS c FROM profiles WHERE created_at >= ?', [since30]),
      new_users_7d: n('SELECT COUNT(*) AS c FROM profiles WHERE created_at >= ?', [since7]),
      suspended_users: n("SELECT COUNT(*) AS c FROM profiles WHERE moderation_status = 'suspended'"),
      banned_users: n("SELECT COUNT(*) AS c FROM profiles WHERE moderation_status = 'banned'"),
      verified_email_users: n('SELECT COUNT(*) AS c FROM profiles WHERE email_verified = 1'),
      blue_verified_users: n('SELECT COUNT(*) AS c FROM verification_badges WHERE blue = 1'),
      gold_verified_users: n('SELECT COUNT(*) AS c FROM verification_badges WHERE gold = 1'),
      admin_accounts: n("SELECT COUNT(*) AS c FROM user_roles WHERE role IN ('admin','founder')"),
      founder_accounts: n("SELECT COUNT(*) AS c FROM user_roles WHERE role = 'founder'"),
      business_listings: n('SELECT COUNT(*) AS c FROM businesses'),
      pending_businesses: n("SELECT COUNT(*) AS c FROM businesses WHERE status = 'pending'"),
      pending_claims: n("SELECT COUNT(*) AS c FROM business_claims WHERE status = 'pending'"),
      hotels: n('SELECT COUNT(*) AS c FROM hotels'),
      hotel_rooms: n('SELECT COUNT(*) AS c FROM hotel_rooms'),
      restaurants: n('SELECT COUNT(*) AS c FROM restaurants'),
      menu_items: n('SELECT COUNT(*) AS c FROM restaurant_menus'),
      reviews: n('SELECT COUNT(*) AS c FROM reviews'),
      pending_reviews: n("SELECT COUNT(*) AS c FROM reviews WHERE status = 'pending'"),
      bookings: n('SELECT COUNT(*) AS c FROM hotel_bookings'),
      booking_requests_open: n("SELECT COUNT(*) AS c FROM hotel_bookings WHERE status = 'requested'"),
      reservations: n('SELECT COUNT(*) AS c FROM reservations'),
      open_reports: n("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
      notifications: n('SELECT COUNT(*) AS c FROM notifications'),
    },
    integrations: providerStatus(),
    email: mailStatus(),
  });
}));

/* ------------------------------------------------------------------- users */

router.get('/users', requirePermission('users.manage'), wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  const filter = String(req.query.filter || '');
  const page = Math.max(1, Number(req.query.page) || 1);
  const perPage = Math.min(50, Math.max(5, Number(req.query.per_page) || 20));
  const where = [];
  const params = [];
  if (q) {
    where.push("(p.username_lower LIKE ? OR p.email_lower LIKE ? OR p.display_name LIKE ?)");
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (filter === 'suspended') where.push("p.moderation_status = 'suspended'");
  if (filter === 'banned') where.push("p.moderation_status = 'banned'");
  if (filter === 'admins') where.push("p.id IN (SELECT user_id FROM user_roles WHERE role IN ('admin','founder'))");
  if (filter === 'blue') where.push("p.id IN (SELECT user_id FROM verification_badges WHERE blue = 1)");
  if (filter === 'gold') where.push("p.id IN (SELECT user_id FROM verification_badges WHERE gold = 1)");
  if (filter === 'unverified') where.push('p.email_verified = 0');
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(get(`SELECT COUNT(*) AS c FROM profiles p ${clause}`, params).c);
  const rows = all(
    `SELECT p.* FROM profiles p ${clause} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
    [...params, perPage, (page - 1) * perPage],
  );
  res.json({ users: rows.map(userSummary), total, page, per_page: perPage, pages: Math.ceil(total / perPage) || 1 });
}));

router.get('/users/:id', requirePermission('users.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM profiles WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('User not found');
  const badges = all('SELECT * FROM badge_audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', [row.id]);
  const listings = {
    hotels: all('SELECT id, name, status, city, country FROM hotels WHERE owner_id = ?', [row.id]),
    restaurants: all('SELECT id, name, status, city, country FROM restaurants WHERE owner_id = ?', [row.id]),
    businesses: all('SELECT id, name, status, city, country FROM businesses WHERE owner_id = ?', [row.id]),
  };
  const reviewsCount = get('SELECT COUNT(*) AS c FROM reviews WHERE author_id = ?', [row.id]).c;
  const reportsAgainst = all("SELECT * FROM reports WHERE target_type = 'user' AND target_id = ? ORDER BY created_at DESC LIMIT 20", [row.id]);
  const sessions = all('SELECT id, created_at, expires_at, ip, user_agent, revoked FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', [row.id]);
  res.json({ user: userSummary(row), badge_history: badges, listings, reviews_count: Number(reviewsCount), reports: reportsAgainst, sessions });
}));

router.patch('/users/:id', requirePermission('users.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM profiles WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('User not found');
  if (row.id === req.user.id) throw forbid('Use your account settings to edit your own profile');
  const b = req.body || {};
  const fields = ['display_name', 'bio', 'country', 'city', 'website'];
  const payload = {};
  for (const f of fields) {
    if (b[f] !== undefined) payload[f] = str(b[f], { name: f, max: f === 'bio' ? 500 : 120, required: false });
  }
  if (!Object.keys(payload).length) throw bad('Nothing to update');
  const sets = Object.keys(payload).map((k) => `${k} = ?`).join(', ');
  run(`UPDATE profiles SET ${sets} WHERE id = ?`, [...Object.values(payload), row.id]);
  adminLog(req.user.id, 'user.profile_edit', 'user', row.id, payload, clientIp(req));
  res.json({ user: userSummary(get('SELECT * FROM profiles WHERE id = ?', [row.id])) });
}));

function moderationAction(action) {
  return wrap(async (req, res) => {
    const row = get('SELECT * FROM profiles WHERE id = ?', [req.params.id]);
    if (!row) throw notFound('User not found');
    const target = loadUser(row.id);
    if (target.is_founder) throw forbid('The Founder account cannot be suspended, banned or restricted');
    if (row.id === req.user.id) throw forbid('You cannot moderate your own account');
    const reason = str(req.body?.reason, { name: 'Reason', min: 4, max: 400 });
    const status = action === 'suspend' ? 'suspended' : action === 'ban' ? 'banned' : 'active';
    run('UPDATE profiles SET moderation_status = ?, moderation_reason = ? WHERE id = ?', [status, action === 'restore' ? '' : reason, row.id]);
    if (action !== 'restore') revokeAllSessions(row.id);
    const titles = {
      suspend: 'Account suspended',
      ban: 'Account banned',
      restore: 'Account restored',
    };
    const bodies = {
      suspend: `Your account was suspended. Reason: ${reason}`,
      ban: `Your account was banned. Reason: ${reason}`,
      restore: `Your account was restored and is active again.`,
    };
    notify(row.id, 'security', titles[action], bodies[action], '');
    adminLog(req.user.id, `user.${action}`, 'user', row.id, { reason, previous_status: row.moderation_status, new_status: status }, clientIp(req));
    res.json({ user: userSummary(get('SELECT * FROM profiles WHERE id = ?', [row.id])) });
  });
}
router.post('/users/:id/suspend', requirePermission('users.manage'), moderationAction('suspend'));
router.post('/users/:id/ban', requirePermission('users.manage'), moderationAction('ban'));
router.post('/users/:id/restore', requirePermission('users.manage'), moderationAction('restore'));

// Secure admin-issued password reset link. Needed on free deployments without an email provider:
// forgot-password never returns tokens publicly, so an authorized admin can issue a one-time link.
router.post('/users/:id/reset-link', requirePermission('users.manage'), wrap(async (req, res) => {
  rateLimit(`admin-reset:${req.user.id}`, 30, 3600_000);
  const row = get('SELECT id, username, email, display_name FROM profiles WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('User not found');
  const target = loadUser(row.id);
  if (target.is_founder) throw forbid('The Founder account must initiate its own password reset');
  if (target.is_admin && !req.user.is_founder) throw forbid('Only the Founder can issue reset links for administrator accounts');
  const token = createToken(row.id, 'reset_password', '', 3600_000);
  const url = `${appUrl(req)}/reset-password?token=${token}`;
  const mail = await sendMail({
    to: row.email,
    subject: 'Reset your AK FIND password',
    text: `An administrator issued a password reset link for your AK FIND account (valid for 1 hour): ${url}\n\nIf you did not request this, contact AK FIND support immediately.`,
  });
  adminLog(req.user.id, 'user.reset_link', 'user', row.id, { username: row.username, emailed: mail.sent }, clientIp(req));
  notify(row.id, 'security', 'Password reset link issued', 'An administrator issued a password reset link for your account. It expires in 1 hour.', '/settings');
  res.json({
    ok: true,
    url,
    emailed: Boolean(mail.sent),
    email_configured: Boolean(mail.sent),
    reason: mail.sent ? undefined : mail.reason,
  });
}));

/* ---------------------------------------------------------------- badges */

router.get('/users/:id/badges', requirePermission('users.manage'), wrap(async (req, res) => {
  const row = get('SELECT id, username, display_name FROM profiles WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('User not found');
  const summary = userSummary(get('SELECT * FROM profiles WHERE id = ?', [row.id]));
  const history = all('SELECT * FROM badge_audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 100', [row.id]);
  res.json({
    user: { id: row.id, username: row.username, display_name: row.display_name, blue_verified: summary.blue_verified, gold_verified: summary.gold_verified, is_founder: summary.is_founder, is_admin: summary.is_admin },
    history: history.map(logRow),
  });
}));

router.post('/users/:id/badges', requirePermission('badges.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM profiles WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('User not found');
  const badgeType = str(req.body?.badge_type, { name: 'Badge type', max: 10 });
  const action = str(req.body?.action, { name: 'Action', max: 10 });
  const reason = str(req.body?.reason, { name: 'Reason', min: 5, max: 300 });
  if (!['blue', 'gold'].includes(badgeType)) throw bad('badge_type must be blue or gold');
  if (!['grant', 'revoke'].includes(action)) throw bad('action must be grant or revoke');
  const target = loadUser(row.id);
  if (target.is_founder) throw forbid("The Founder's badges are bound to the Founder account and cannot be granted or revoked");
  if (target.id === req.user.id) throw forbid('You cannot change your own verification badge');
  if (target.is_admin && badgeType === 'gold' && !req.user.is_founder) {
    throw forbid('Only the Founder can change Gold Verified for an administrator');
  }
  const result = setBadge(target.id, badgeType, action === 'grant', req.user.id, reason, clientIp(req));
  res.json({
    user: { id: target.id, blue_verified: result.blue, gold_verified: result.gold },
    history: all('SELECT * FROM badge_audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', [target.id]).map(logRow),
  });
}));

router.get('/badge-logs', requirePermission('badges.manage'), wrap(async (req, res) => {
  const rows = all('SELECT * FROM badge_audit_logs ORDER BY created_at DESC LIMIT 200');
  const withUser = rows.map((r) => {
    const u = get('SELECT username, display_name FROM profiles WHERE id = ?', [r.user_id]);
    return { ...logRow(r), target_username: u?.username || r.user_id, target_name: u?.display_name || '' };
  });
  res.json({ logs: withUser });
}));

/* --------------------------------------------------------- administrators */

router.get('/admins', requireFounder, wrap(async (req, res) => {
  const rows = all(
    `SELECT p.* FROM profiles p JOIN user_roles r ON r.user_id = p.id WHERE r.role IN ('admin','founder') ORDER BY r.role = 'founder' DESC, p.username`,
  );
  const admins = rows.map((row) => {
    const summary = userSummary(row);
    const role = get('SELECT granted_by, created_at FROM user_roles WHERE user_id = ? AND role IN (\'admin\',\'founder\') LIMIT 1', [row.id]);
    const grantedBy = role?.granted_by ? get('SELECT username FROM profiles WHERE id = ?', [role.granted_by]) : null;
    return { ...summary, appointed_at: role?.created_at || null, appointed_by: grantedBy?.username || null };
  });
  res.json({ admins, all_permissions: ALL_PERMISSIONS });
}));

router.post('/admins', requireFounder, wrap(async (req, res) => {
  const username = str(req.body?.username, { name: 'Username', min: 2, max: 40 }).toLowerCase();
  const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
  const clean = [...new Set(permissions)].filter((p) => ALL_PERMISSIONS.includes(p));
  if (!clean.length) throw bad('Choose at least one administrator permission');
  const row = get('SELECT * FROM profiles WHERE username_lower = ?', [username]);
  if (!row) throw notFound('No account with that username');
  const target = loadUser(row.id);
  if (target.is_founder) throw conflict('That account is the Founder');
  if (target.is_admin) throw conflict('That user is already an administrator');
  if (row.moderation_status !== 'active') throw bad('Restore the account before appointing it as administrator');
  tx(() => {
    run('INSERT INTO user_roles (id, user_id, role, granted_by, created_at) VALUES (?,?,?,?,?)', [uid(), row.id, 'admin', req.user.id, now()]);
    for (const p of clean) {
      run('INSERT INTO admin_permissions (id, user_id, permission, granted_by, created_at) VALUES (?,?,?,?,?)', [uid(), row.id, p, req.user.id, now()]);
    }
    adminLog(req.user.id, 'admin.appointed', 'user', row.id, { username: row.username, permissions: clean }, clientIp(req));
    notify(row.id, 'account', 'You are now an AK FIND administrator', `The Founder appointed you as administrator with permissions: ${clean.join(', ')}.`, '/admin');
  });
  res.status(201).json({ admin: userSummary(get('SELECT * FROM profiles WHERE id = ?', [row.id])) });
}));

router.patch('/admins/:id', requireFounder, wrap(async (req, res) => {
  const target = loadUser(req.params.id);
  if (!target) throw notFound('User not found');
  if (target.is_founder) throw forbid('The Founder permissions cannot be changed');
  if (!target.is_admin) throw bad('That user is not an administrator');
  const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
  const clean = [...new Set(permissions)].filter((p) => ALL_PERMISSIONS.includes(p));
  if (!clean.length) throw bad('An administrator needs at least one permission');
  tx(() => {
    run('DELETE FROM admin_permissions WHERE user_id = ?', [target.id]);
    for (const p of clean) {
      run('INSERT INTO admin_permissions (id, user_id, permission, granted_by, created_at) VALUES (?,?,?,?,?)', [uid(), target.id, p, req.user.id, now()]);
    }
    adminLog(req.user.id, 'admin.permissions_updated', 'user', target.id, { username: target.username, permissions: clean }, clientIp(req));
    notify(target.id, 'account', 'Administrator permissions updated', `Your permissions were updated: ${clean.join(', ')}.`, '/admin');
  });
  res.json({ admin: userSummary(get('SELECT * FROM profiles WHERE id = ?', [target.id])) });
}));

router.delete('/admins/:id', requireFounder, wrap(async (req, res) => {
  const target = loadUser(req.params.id);
  if (!target) throw notFound('User not found');
  if (target.is_founder) throw forbid('The Founder account cannot be removed');
  if (!target.is_admin) throw bad('That user is not an administrator');
  const reason = str(req.body?.reason, { name: 'Reason', min: 4, max: 300, required: false }) || 'Administrator access revoked by Founder';
  tx(() => {
    run("DELETE FROM user_roles WHERE user_id = ? AND role = 'admin'", [target.id]);
    run('DELETE FROM admin_permissions WHERE user_id = ?', [target.id]);
    adminLog(req.user.id, 'admin.removed', 'user', target.id, { username: target.username, reason }, clientIp(req));
    notify(target.id, 'account', 'Administrator access removed', `Your administrator access was removed by the Founder. Reason: ${reason}`, '');
  });
  revokeAllSessions(target.id);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------ listings mgmt */

const LISTINGS = {
  hotels: { table: 'hotels', permission: 'hotels.manage' },
  restaurants: { table: 'restaurants', permission: 'restaurants.manage' },
  businesses: { table: 'businesses', permission: 'businesses.manage' },
};

for (const [key, cfg] of Object.entries(LISTINGS)) {
  router.get(`/${key}`, requirePermission(cfg.permission), wrap(async (req, res) => {
    const status = String(req.query.status || '');
    const q = String(req.query.q || '').trim().toLowerCase();
    const where = [];
    const params = [];
    if (status) { where.push('L.status = ?'); params.push(status); }
    if (q) { where.push('(LOWER(L.name) LIKE ? OR LOWER(L.city) LIKE ? OR LOWER(L.country) LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = all(
      `SELECT L.*, (SELECT COUNT(*) FROM reviews r WHERE r.target_type = ? AND r.target_id = L.id AND r.status = 'published') AS rating_count,
              (SELECT ROUND(AVG(r.rating),1) FROM reviews r WHERE r.target_type = ? AND r.target_id = L.id AND r.status = 'published') AS rating_average
       FROM ${cfg.table} L ${clause} ORDER BY L.created_at DESC LIMIT 300`,
      [key.slice(0, -1), key.slice(0, -1), ...params],
    );
    res.json({ items: rows.map((r) => ({ ...r, photos: parseJson(r.photos, []), featured: Boolean(r.featured), owner_verified: Boolean(r.owner_verified) })) });
  }));

  router.patch(`/${key}/:id`, requirePermission(cfg.permission), wrap(async (req, res) => {
    const row = get(`SELECT * FROM ${cfg.table} WHERE id = ?`, [req.params.id]);
    if (!row) throw notFound('Listing not found');
    const b = req.body || {};
    const payload = {};
    if (b.status !== undefined) {
      if (!['approved', 'pending', 'rejected', 'suspended'].includes(b.status)) throw bad('Invalid listing status');
      payload.status = b.status;
    }
    if (b.featured !== undefined) payload.featured = bool(b.featured) ? 1 : 0;
    if (b.owner_verified !== undefined) payload.owner_verified = bool(b.owner_verified) ? 1 : 0;
    if (key === 'businesses' && b.category !== undefined) payload.category = str(b.category, { name: 'Category', max: 60, required: false });
    if (!Object.keys(payload).length) throw bad('Nothing to update');
    const sets = Object.keys(payload).map((k) => `${k} = ?`).join(', ');
    run(`UPDATE ${cfg.table} SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(payload), now(), row.id]);
    adminLog(req.user.id, `${key.slice(0, -1)}.admin_update`, key.slice(0, -1), row.id, { name: row.name, ...payload }, clientIp(req));
    if (payload.status && row.owner_id) {
      const messages = {
        approved: `Your listing "${row.name}" was approved and is now live on AK FIND.`,
        rejected: `Your listing "${row.name}" was not approved.`,
        suspended: `Your listing "${row.name}" was suspended by an administrator.`,
        pending: `Your listing "${row.name}" is pending review.`,
      };
      notify(row.owner_id, 'business', `Listing ${payload.status}`, messages[payload.status], `/${key}/${row.id}`);
    }
    res.json({ ok: true, item: get(`SELECT * FROM ${cfg.table} WHERE id = ?`, [row.id]) });
  }));

  router.delete(`/${key}/:id`, requirePermission(cfg.permission), wrap(async (req, res) => {
    const row = get(`SELECT * FROM ${cfg.table} WHERE id = ?`, [req.params.id]);
    if (!row) throw notFound('Listing not found');
    run(`UPDATE ${cfg.table} SET status = 'suspended', updated_at = ? WHERE id = ?`, [now(), row.id]);
    adminLog(req.user.id, `${key.slice(0, -1)}.suspended`, key.slice(0, -1), row.id, { name: row.name }, clientIp(req));
    res.json({ ok: true });
  }));
}

/* ------------------------------------------------------------ claims mgmt */

router.get('/claims', requirePermission('businesses.manage'), wrap(async (req, res) => {
  const status = String(req.query.status || 'pending');
  const rows = all(
    `SELECT c.*, b.name AS business_name, b.city AS business_city, b.country AS business_country, p.username AS claimant_username, p.email AS claimant_email
     FROM business_claims c LEFT JOIN businesses b ON b.id = c.business_id LEFT JOIN profiles p ON p.id = c.user_id
     ${status === 'all' ? '' : 'WHERE c.status = ?'} ORDER BY c.created_at DESC LIMIT 200`,
    status === 'all' ? [] : [status],
  );
  res.json({ claims: rows.map((c) => ({ ...c, claimant_id: c.user_id })) });
}));

router.patch('/claims/:id', requirePermission('businesses.manage'), wrap(async (req, res) => {
  const claim = get('SELECT * FROM business_claims WHERE id = ?', [req.params.id]);
  if (!claim) throw notFound('Claim not found');
  if (claim.status !== 'pending') throw conflict('This claim was already reviewed');
  const decision = str(req.body?.decision, { name: 'Decision', max: 20 });
  if (!['approved', 'rejected'].includes(decision)) throw bad('decision must be approved or rejected');
  const note = str(req.body?.note, { name: 'Note', max: 400, required: false });
  const business = get('SELECT * FROM businesses WHERE id = ?', [claim.business_id]);
  if (!business) throw notFound('Business not found');
  tx(() => {
    run('UPDATE business_claims SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?', [decision, req.user.id, note, now(), claim.id]);
    if (decision === 'approved') {
      run('UPDATE businesses SET owner_id = ?, owner_verified = 1, updated_at = ? WHERE id = ?', [claim.user_id, now(), business.id]);
      run("UPDATE business_claims SET status = 'rejected', review_note = 'Claim superseded by an approved ownership claim', reviewed_by = ?, reviewed_at = ? WHERE business_id = ? AND status = 'pending' AND id != ?", [req.user.id, now(), business.id, claim.id]);
    }
    adminLog(req.user.id, `claim.${decision}`, 'business_claim', claim.id, { business_id: business.id, claimant: claim.user_id, note }, clientIp(req));
    notify(claim.user_id, 'business', decision === 'approved' ? 'Business ownership verified' : 'Business claim rejected', decision === 'approved' ? `You are now the verified owner of ${business.name}.` : `Your claim for ${business.name} was rejected. ${note}`.trim(), `/businesses/${business.id}`);
  });
  res.json({ ok: true, claim: get('SELECT * FROM business_claims WHERE id = ?', [claim.id]) });
}));

/* ----------------------------------------------------------- reviews mgmt */

router.get('/reviews', requirePermission('reviews.manage'), wrap(async (req, res) => {
  const status = String(req.query.status || '');
  const rows = all(
    `SELECT * FROM reviews ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT 200`,
    status ? [status] : [],
  );
  const enriched = rows.map((r) => {
    const author = get('SELECT id, username, display_name, avatar_url FROM profiles WHERE id = ?', [r.author_id]);
    const table = { hotel: 'hotels', restaurant: 'restaurants', business: 'businesses' }[r.target_type];
    const target = table ? get(`SELECT id, name, city, country FROM ${table} WHERE id = ?`, [r.target_id]) : null;
    return { ...serializeReview(r), author, target: target || { id: r.target_id, name: r.target_type } };
  });
  res.json({ reviews: enriched });
}));

router.patch('/reviews/:id', requirePermission('reviews.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM reviews WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('Review not found');
  const status = str(req.body?.status, { name: 'Status', max: 20 });
  if (!['published', 'pending', 'hidden'].includes(status)) throw bad('status must be published, pending or hidden');
  run('UPDATE reviews SET status = ?, updated_at = ? WHERE id = ?', [status, now(), row.id]);
  adminLog(req.user.id, 'review.status', 'review', row.id, { previous_status: row.status, new_status: status, target: `${row.target_type}:${row.target_id}` }, clientIp(req));
  notify(row.author_id, 'review', `Review ${status === 'published' ? 'published' : status === 'hidden' ? 'hidden' : 'pending moderation'}`, status === 'hidden' ? 'An administrator hid your review after moderation.' : status === 'published' ? 'Your review is now published.' : 'Your review is pending moderation.', '/settings?tab=reviews');
  res.json({ ok: true, status });
}));

/* ----------------------------------------------------------- reports mgmt */

router.get('/reports', requirePermission('reports.manage'), wrap(async (req, res) => {
  const status = String(req.query.status || '');
  const rows = all(
    `SELECT r.*, p.username AS reporter_username FROM reports r LEFT JOIN profiles p ON p.id = r.reporter_id
     ${status && status !== 'all' ? 'WHERE r.status = ?' : ''} ORDER BY r.created_at DESC LIMIT 200`,
    status && status !== 'all' ? [status] : [],
  );
  const enriched = rows.map((r) => {
    let target = null;
    if (r.target_type === 'review') target = get('SELECT id, title, body, author_id FROM reviews WHERE id = ?', [r.target_id]);
    if (r.target_type === 'user') target = get('SELECT id, username, display_name, moderation_status FROM profiles WHERE id = ?', [r.target_id]);
    if (['hotel', 'restaurant', 'business'].includes(r.target_type)) {
      target = get(`SELECT id, name, city, country, status FROM ${r.target_type}s WHERE id = ?`, [r.target_id]);
    }
    return { ...r, target };
  });
  res.json({ reports: enriched });
}));

router.patch('/reports/:id', requirePermission('reports.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM reports WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('Report not found');
  const status = str(req.body?.status, { name: 'Status', max: 20 });
  if (!['resolved', 'dismissed', 'open'].includes(status)) throw bad('status must be resolved, dismissed or open');
  const note = str(req.body?.resolution_note, { name: 'Resolution note', max: 600, required: false });
  const action = str(req.body?.action, { name: 'Action', max: 30, required: false });
  tx(() => {
    run('UPDATE reports SET status = ?, resolution_note = ?, resolved_by = ?, updated_at = ? WHERE id = ?', [status, note, req.user.id, now(), row.id]);
    if (action === 'remove_review' && row.target_type === 'review') {
      run('DELETE FROM review_photos WHERE review_id = ?', [row.target_id]);
      run('DELETE FROM reviews WHERE id = ?', [row.target_id]);
    }
    if (action === 'suspend_target' && ['hotel', 'restaurant', 'business'].includes(row.target_type)) {
      run(`UPDATE ${row.target_type}s SET status = 'suspended', updated_at = ? WHERE id = ?`, [now(), row.target_id]);
    }
    if (action === 'suspend_user' && row.target_type === 'user') {
      const t = loadUser(row.target_id);
      if (t && !t.is_founder) {
        run("UPDATE profiles SET moderation_status = 'suspended', moderation_reason = ? WHERE id = ?", [note || row.reason, row.target_id]);
        revokeAllSessions(row.target_id);
      }
    }
    adminLog(req.user.id, 'report.reviewed', 'report', row.id, { status, note, action, target: `${row.target_type}:${row.target_id}` }, clientIp(req));
    notify(row.reporter_id, 'account', 'Your report was reviewed', `An administrator marked your report as ${status}. ${note}`.trim(), '');
  });
  res.json({ ok: true, report: get('SELECT * FROM reports WHERE id = ?', [row.id]) });
}));

/* ------------------------------------------------------ content & settings */

router.get('/announcements', wrap(async (_req, res) => {
  res.json({ announcements: all('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 100').map((a) => ({ ...a, active: Boolean(a.active) })) });
}));

router.post('/announcements', requirePermission('content.manage'), wrap(async (req, res) => {
  const title = str(req.body?.title, { name: 'Title', min: 3, max: 140 });
  const body = str(req.body?.body, { name: 'Message', min: 3, max: 2000 });
  const active = req.body?.active === false ? 0 : 1;
  const notifyUsers = req.body?.notify_users !== false;
  const id = uid();
  run('INSERT INTO announcements (id, title, body, active, created_by, created_at) VALUES (?,?,?,?,?,?)', [id, title, body, active, req.user.id, now()]);
  adminLog(req.user.id, 'announcement.created', 'announcement', id, { title, notify_users: notifyUsers }, clientIp(req));
  if (active && notifyUsers) {
    const users = all("SELECT id FROM profiles WHERE moderation_status = 'active'");
    for (const u of users) notify(u.id, 'announcement', title, body, '/notifications');
  }
  res.status(201).json({ announcement: get('SELECT * FROM announcements WHERE id = ?', [id]) });
}));

router.patch('/announcements/:id', requirePermission('content.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM announcements WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('Announcement not found');
  const title = req.body?.title !== undefined ? str(req.body.title, { name: 'Title', min: 3, max: 140 }) : row.title;
  const body = req.body?.body !== undefined ? str(req.body.body, { name: 'Message', min: 3, max: 2000 }) : row.body;
  const active = req.body?.active !== undefined ? (bool(req.body.active) ? 1 : 0) : row.active;
  run('UPDATE announcements SET title = ?, body = ?, active = ? WHERE id = ?', [title, body, active, row.id]);
  adminLog(req.user.id, 'announcement.updated', 'announcement', row.id, { title, active }, clientIp(req));
  res.json({ announcement: get('SELECT * FROM announcements WHERE id = ?', [row.id]) });
}));

router.delete('/announcements/:id', requirePermission('content.manage'), wrap(async (req, res) => {
  const row = get('SELECT * FROM announcements WHERE id = ?', [req.params.id]);
  if (!row) throw notFound('Announcement not found');
  run('DELETE FROM announcements WHERE id = ?', [row.id]);
  adminLog(req.user.id, 'announcement.deleted', 'announcement', row.id, { title: row.title }, clientIp(req));
  res.json({ ok: true });
}));

router.get('/settings', requirePermission('settings.manage'), wrap(async (_req, res) => {
  res.json({ settings: publicSettings(), stats: { users: Number(get('SELECT COUNT(*) AS c FROM profiles').c) } });
}));

router.patch('/settings', requirePermission('settings.manage'), wrap(async (req, res) => {
  const b = req.body || {};
  const updates = {};
  for (const key of SETTING_KEYS) {
    if (b[key] === undefined) continue;
    let value = b[key];
    if (typeof value === 'boolean') value = value ? '1' : '0';
    value = String(value ?? '');
    if (value.length > 5000) throw bad(`Setting ${key} is too long`);
    if (key === 'reviews_moderation' && !['auto', 'manual'].includes(value)) throw bad('reviews_moderation must be auto or manual');
    updates[key] = value;
  }
  if (!Object.keys(updates).length) throw bad('No settings supplied');
  tx(() => {
    for (const [key, value] of Object.entries(updates)) {
      run(
        `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [key, value, req.user.id, now()],
      );
    }
    adminLog(req.user.id, 'settings.updated', 'platform_settings', '', updates, clientIp(req));
  });
  res.json({ settings: publicSettings() });
}));

/* ------------------------------------------------------------- audit logs */

router.get('/logs', requirePermission('stats.view'), wrap(async (req, res) => {
  const action = String(req.query.action || '').trim();
  const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 80));
  const rows = all(
    `SELECT * FROM admin_audit_logs ${action ? 'WHERE action LIKE ?' : ''} ORDER BY created_at DESC LIMIT ?`,
    action ? [`${action}%`, limit] : [limit],
  );
  res.json({ logs: rows.map(logRow) });
}));

/* ---------------------------------------------------- integrations status */

router.get('/integrations', requirePermission('settings.manage'), wrap(async (_req, res) => {
  res.json({ providers: providerStatus(), email: mailStatus(), records: all('SELECT * FROM integrations') });
}));

router.post('/integrations/check', requirePermission('settings.manage'), wrap(async (req, res) => {
  rateLimit(`integrations:${req.user.id}`, 20, 10 * 60_000);
  const results = [];
  const save = (name, provider, status, details, lastError = '') => {
    run(
      `INSERT INTO integrations (name, provider, status, details, last_error, checked_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(name) DO UPDATE SET provider = excluded.provider, status = excluded.status, details = excluded.details, last_error = excluded.last_error, checked_at = excluded.checked_at`,
      [name, provider, status, details, String(lastError).slice(0, 400), now()],
    );
    results.push({ name, provider, status, details, last_error: lastError || null });
  };

  // OpenStreetMap / Nominatim (always available, no key needed)
  try {
    const r = await nominatimSearch('Kabul', 1);
    save('geocoding', 'OpenStreetMap Nominatim', r.length ? 'ok' : 'degraded', r.length ? `Responded with ${r.length} result(s).` : 'Responded without results.');
  } catch (err) {
    save('geocoding', 'OpenStreetMap Nominatim', 'error', 'Geocoding request failed.', err.message);
  }

  // Google Places (optional)
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      const r = await googleTextSearch('Kabul', 50);
      save('google_places', 'Google Places API', 'ok', `Key present; live Places search returned ${r.length} result(s).`);
    } catch (err) {
      save('google_places', 'Google Places API', 'error', 'Key present but the Places API request failed.', err.message);
    }
  } else {
    save('google_places', 'Google Places API', 'not_configured', 'Set GOOGLE_MAPS_API_KEY in server environment variables to enable Google Places results.');
  }

  // Google Sign-In (optional)
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    save('google_signin', 'Google OAuth 2.0', 'ok', 'Google Sign-In is configured. Authorized redirect URI: <app origin>/api/auth/google/callback');
  } else {
    save('google_signin', 'Google OAuth 2.0', 'not_configured', 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable Google Sign-In.');
  }

  // Email (optional)
  const mail = mailStatus();
  if (mail.configured) {
    save('email', 'Resend', 'ok', `Verification and password reset emails are sent through Resend from ${mail.from}.`);
  } else {
    save('email', 'Resend', 'not_configured', 'Set RESEND_API_KEY (and optionally MAIL_FROM) to send verification and password reset emails.');
  }

  // Google Analytics (optional, client-side only)
  save(
    'google_analytics',
    'Google Analytics',
    process.env.GOOGLE_ANALYTICS_ID ? 'ok' : 'not_configured',
    process.env.GOOGLE_ANALYTICS_ID ? 'Measurement ID configured and loaded on the client.' : 'Set GOOGLE_ANALYTICS_ID to enable analytics.',
  );

  adminLog(req.user.id, 'integrations.checked', 'integrations', '', { names: results.map((r) => `${r.name}:${r.status}`) }, clientIp(req));
  res.json({ providers: providerStatus(), email: mailStatus(), results });
}));

export default router;
