import crypto from 'node:crypto';
import { all, get, run, tx, uid, now } from './db.js';
import { HttpError, unauth, forbid, parseCookies, clientIp } from './util.js';

export const ALL_PERMISSIONS = [
  'stats.view',
  'users.manage',
  'badges.manage',
  'businesses.manage',
  'hotels.manage',
  'restaurants.manage',
  'reviews.manage',
  'reports.manage',
  'content.manage',
  'settings.manage',
  'logs.view',
];

export const PERMISSION_LABELS = {
  'stats.view': 'View statistics',
  'users.manage': 'Manage users',
  'badges.manage': 'Grant / remove verification badges',
  'businesses.manage': 'Manage businesses',
  'hotels.manage': 'Manage hotels',
  'restaurants.manage': 'Manage restaurants',
  'reviews.manage': 'Moderate reviews',
  'reports.manage': 'Manage reports',
  'content.manage': 'Manage homepage content',
  'settings.manage': 'Manage application settings',
  'logs.view': 'View audit logs',
};

export const DEFAULT_ADMIN_PERMISSIONS = ALL_PERMISSIONS.filter((p) => p !== 'settings.manage');
export const SESSION_COOKIE = 'akf_session';
export const SESSION_DAYS = 30;
export const RESERVED_USERNAME = 'zaheerk';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, N, r, p, saltHex, hashHex] = stored.split('$');
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('hex');

export function founderEmail() {
  return (process.env.FOUNDER_EMAIL || '').trim().toLowerCase();
}

export function founderUsername() {
  return (process.env.FOUNDER_USERNAME || 'ZaheerK').trim();
}

export function isEmailConfigured() {
  return Boolean(process.env.RESEND_API_KEY);
}

export function isGoogleAuthConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

/* ------------------------------------------------------------------ sessions */

export function createSession(userId, req, res) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  run(
    'INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?)',
    [
      sha256(token),
      userId,
      now(),
      expires.toISOString(),
      clientIp(req),
      String(req.headers['user-agent'] || '').slice(0, 300),
    ],
  );
  setSessionCookie(res, req, token, expires);
  return token;
}

function setSessionCookie(res, req, token, expires) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.secure;
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${expires.toUTCString()}`,
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function destroySession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) run('UPDATE sessions SET revoked = 1 WHERE id = ?', [sha256(token)]);
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function revokeAllSessions(userId, exceptToken) {
  run('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND id != ?', [
    userId,
    exceptToken ? sha256(exceptToken) : '',
  ]);
}

export function currentToken(req) {
  return parseCookies(req)[SESSION_COOKIE] || '';
}

export function loadUser(userId) {
  const row = get('SELECT * FROM profiles WHERE id = ?', [userId]);
  if (!row) return null;
  const roles = all('SELECT role FROM user_roles WHERE user_id = ?', [userId]).map((r) => r.role);
  const perms = all('SELECT permission FROM admin_permissions WHERE user_id = ?', [userId]).map(
    (r) => r.permission,
  );
  const badge = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [userId]);
  const isFounder = roles.includes('founder');
  const isAdmin = isFounder || roles.includes('admin');
  return {
    ...row,
    roles,
    is_founder: isFounder,
    is_admin: isAdmin,
    permissions: isFounder ? [...ALL_PERMISSIONS] : perms,
    blue_verified: Boolean(badge?.blue),
    gold_verified: Boolean(badge?.gold),
    account: {
      status: row.moderation_status,
      reason: row.moderation_reason,
    },
  };
}

export function toClientUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    email: user.email,
    bio: user.bio,
    avatar_url: user.avatar_url,
    cover_url: user.cover_url,
    country: user.country,
    city: user.city,
    website: user.website,
    phone: user.phone,
    provider: user.provider,
    email_verified: Boolean(user.email_verified),
    created_at: user.created_at,
    last_login_at: user.last_login_at,
    is_founder: user.is_founder,
    is_admin: user.is_admin,
    permissions: user.permissions,
    roles: user.roles,
    blue_verified: user.blue_verified,
    gold_verified: user.gold_verified,
    moderation_status: user.moderation_status,
    moderation_reason: user.moderation_reason,
  };
}

/** Attaches req.user (full auth record) when a valid session cookie exists. */
export function attachUser(req, _res, next) {
  if (req.user !== undefined) return next();
  req.user = null;
  const token = currentToken(req);
  if (!token) return next();
  const session = get('SELECT * FROM sessions WHERE id = ?', [sha256(token)]);
  if (!session || session.revoked) return next();
  if (new Date(session.expires_at).getTime() < Date.now()) return next();
  const user = loadUser(session.user_id);
  if (!user) return next();
  if (user.moderation_status === 'banned') return next();
  req.user = user;
  req.sessionId = session.id;
  next();
}

export function requireAuth(req, _res, next) {
  if (!req.user) return next(unauth(req.method === 'GET' ? 'Sign in to continue' : 'Sign in required'));
  if (req.user.moderation_status === 'suspended') {
    return next(new HttpError(403, 'Your account is suspended. Contact support for help.'));
  }
  next();
}

export function hasPermission(user, permission) {
  if (!user) return false;
  if (user.is_founder) return true;
  return user.permissions.includes(permission);
}

export function requirePermission(permission) {
  return (req, _res, next) => {
    if (!req.user) return next(unauth());
    if (!hasPermission(req.user, permission)) return next(forbid());
    if (req.user.moderation_status === 'suspended') return next(forbid('Account suspended'));
    next();
  };
}

export function requireFounder(req, _res, next) {
  if (!req.user) return next(unauth());
  if (!req.user.is_founder) return next(forbid('Only the Founder can do that'));
  next();
}

/* -------------------------------------------------------------------- tokens */

export function createToken(userId, type, payload = '', ttlMs = 24 * 3600_000) {
  const token = randomToken();
  run(
    'INSERT INTO auth_tokens (id, user_id, type, token_hash, payload, created_at, expires_at) VALUES (?,?,?,?,?,?,?)',
    [uid(), userId, type, sha256(token), String(payload), now(), new Date(Date.now() + ttlMs).toISOString()],
  );
  return token;
}

export function consumeToken(token, type) {
  if (!token) return null;
  const row = get('SELECT * FROM auth_tokens WHERE token_hash = ? AND type = ?', [sha256(token), type]);
  if (!row || row.used_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  run('UPDATE auth_tokens SET used_at = ? WHERE id = ?', [now(), row.id]);
  return row;
}

export function peekToken(token, type) {
  if (!token) return null;
  const row = get('SELECT * FROM auth_tokens WHERE token_hash = ? AND type = ?', [sha256(token), type]);
  if (!row || row.used_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

/* ------------------------------------------------------------- founder policy */

/**
 * Founder privileges are bound to the authenticated account whose verified
 * email matches the server-configured FOUNDER_EMAIL. A username typed during
 * signup can never grant founder or admin rights.
 */
export function applyFounderPolicy(userId, actorId = 'system') {
  const configured = founderEmail();
  if (!configured) return { applied: false, reason: 'FOUNDER_EMAIL not configured' };
  const user = get('SELECT * FROM profiles WHERE id = ?', [userId]);
  if (!user) return { applied: false, reason: 'no user' };
  if (user.email_lower !== configured) return { applied: false, reason: 'not founder email' };
  if (!user.email_verified) return { applied: false, reason: 'founder email not verified' };

  tx(() => {
    const existingRole = get('SELECT id FROM user_roles WHERE user_id = ? AND role = ?', [userId, 'founder']);
    if (!existingRole) {
      run('INSERT INTO user_roles (id, user_id, role, granted_by, created_at) VALUES (?,?,?,?,?)', [
        uid(),
        userId,
        'founder',
        actorId,
        now(),
      ]);
    }
    for (const permission of ALL_PERMISSIONS) {
      if (!get('SELECT id FROM admin_permissions WHERE user_id = ? AND permission = ?', [userId, permission])) {
        run('INSERT INTO admin_permissions (id, user_id, permission, granted_by, created_at) VALUES (?,?,?,?,?)', [
          uid(),
          userId,
          permission,
          actorId,
          now(),
        ]);
      }
    }
    const badges = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [userId]);
    const hadBlue = Boolean(badges?.blue);
    const hadGold = Boolean(badges?.gold);
    if (!hadBlue || !hadGold) {
      run(
        `INSERT INTO verification_badges (user_id, blue, gold, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET blue = excluded.blue, gold = excluded.gold, updated_at = excluded.updated_at`,
        [userId, 1, 1, now()],
      );
      for (const [type, before] of [
        ['blue', hadBlue],
        ['gold', hadGold],
      ]) {
        if (before) continue;
        run(
          `INSERT INTO badge_audit_logs (id, user_id, badge_type, admin_id, action, previous_status, new_status, reason, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [uid(), userId, type, actorId, 'grant', 'none', 'granted', 'Founder account bootstrap (verified owner email)', now()],
        );
      }
    }
  });
  return { applied: true };
}

export function isUsernameReserved(username) {
  return String(username || '').toLowerCase() === RESERVED_USERNAME &&
    (founderEmail() === '' || true);
}
