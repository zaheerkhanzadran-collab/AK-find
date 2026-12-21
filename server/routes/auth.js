import express from 'express';
import crypto from 'node:crypto';
import { all, get, run, tx, uid, now, getSetting, parseJson } from '../db.js';
import {
  wrap,
  str,
  email as emailField,
  password as passwordField,
  USERNAME_RE,
  rateLimit,
  clientIp,
  HttpError,
  bad,
  unauth,
  conflict,
  parseCookies,
  EMAIL_RE,
  bool,
} from '../util.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  revokeAllSessions,
  currentToken,
  loadUser,
  toClientUser,
  applyFounderPolicy,
  createToken,
  consumeToken,
  peekToken,
  requireAuth,
  founderEmail,
  founderUsername,
  RESERVED_USERNAME,
  isEmailConfigured,
  isGoogleAuthConfigured,
} from '../auth.js';
import { sendMail } from '../mail.js';
import { notify, adminLog } from '../helpers.js';

const router = express.Router();

function appUrl(req) {
  const base = process.env.APP_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;
  return base.replace(/\/$/, '');
}

async function issueVerification(req, user) {
  const token = createToken(user.id, 'verify_email', '', 48 * 3600_000);
  const link = `${appUrl(req)}/verify-email?token=${token}`;
  const mail = await sendMail({
    to: user.email,
    subject: 'Verify your AK FIND email address',
    text: `Welcome to AK FIND — Discover Everything. Everywhere.\n\nVerify your email address: ${link}\n\nThis link expires in 48 hours.`,
  });
  return { link, sent: mail.sent, reason: mail.reason || '' };
}

router.post(
  '/signup',
  wrap(async (req, res) => {
    rateLimit(`signup:${clientIp(req)}`, 20, 3600_000);
    if (getSetting('registration_open', 'true') !== 'true') {
      throw new HttpError(403, 'New registrations are currently closed.');
    }
    const requestedUsername = str(req.body.username, {
      name: 'Username',
      min: 3,
      max: 24,
      pattern: USERNAME_RE,
    });
    const mail = emailField(req.body.email);
    const pw = passwordField(req.body.password);
    const display = str(req.body.display_name || requestedUsername, {
      name: 'Display name',
      min: 2,
      max: 60,
    });

    const isFounderSignup = Boolean(founderEmail()) && mail === founderEmail();
    let username = requestedUsername;
    if (isFounderSignup) {
      username = founderUsername();
      if (!USERNAME_RE.test(username)) username = 'ZaheerK';
    } else if (requestedUsername.toLowerCase() === RESERVED_USERNAME) {
      throw bad('The username ZaheerK is reserved for the founder account.');
    }

    if (get('SELECT id FROM profiles WHERE username_lower = ?', [username.toLowerCase()])) {
      throw conflict(isFounderSignup ? 'The founder username is already registered.' : 'That username is already taken.');
    }
    if (get('SELECT id FROM profiles WHERE email_lower = ?', [mail])) {
      throw conflict('An account with that email already exists. Try signing in instead.');
    }

    const id = uid();
    const ts = now();
    run(
      `INSERT INTO profiles (id, username, username_lower, display_name, email, email_lower, password_hash, provider, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [id, username, username.toLowerCase(), display, mail, mail, hashPassword(pw), 'password', ts, ts],
    );
    run('INSERT INTO verification_badges (user_id, blue, gold, updated_at) VALUES (?,0,0,?)', [id, ts]);
    notify(
      id,
      'account',
      'Welcome to AK FIND',
      'Verify your email address to unlock your full account.',
      '/settings',
    );

    const user = loadUser(id);
    const delivery = await issueVerification(req, user);
    res.status(201).json({
      user: toClientUser(user),
      email_sent: delivery.sent,
      message: delivery.sent
        ? 'Account created. Check your inbox for the verification link.'
        : 'Account created. Email delivery is not configured yet — use the verification link below to verify your address.',
      verify_url: delivery.sent ? null : delivery.link,
      email_delivery_reason: delivery.reason,
    });
  }),
);

router.post(
  '/verify-email',
  wrap(async (req, res) => {
    rateLimit(`verify:${clientIp(req)}`, 40, 900_000);
    const token = str(req.body.token, { name: 'Token', max: 200 });
    const row = consumeToken(token, 'verify_email');
    if (!row) throw bad('This verification link is invalid or has expired. Request a new one.');
    const ts = now();
    run('UPDATE profiles SET email_verified = 1, updated_at = ? WHERE id = ?', [ts, row.user_id]);
    const founder = applyFounderPolicy(row.user_id);
    notify(row.user_id, 'account', 'Email verified', 'Your email address is now verified.', '/settings');
    const user = loadUser(row.user_id);
    res.json({
      user: toClientUser(user),
      founder_applied: founder.applied,
      message: founder.applied
        ? 'Email verified. Founder privileges are active on your account.'
        : 'Email verified.',
    });
  }),
);

router.post(
  '/resend-verification',
  wrap(async (req, res) => {
    rateLimit(`resend:${clientIp(req)}`, 10, 900_000);
    if (!req.user) throw unauth();
    if (req.user.email_verified) throw bad('Your email is already verified.');
    const delivery = await issueVerification(req, req.user);
    res.json({
      email_sent: delivery.sent,
      message: delivery.sent
        ? 'Verification email sent. Check your inbox.'
        : 'Email delivery is not configured yet — use the link below.',
      verify_url: delivery.sent ? null : delivery.link,
      email_delivery_reason: delivery.reason,
    });
  }),
);

router.post(
  '/login',
  wrap(async (req, res) => {
    const raw = req.body.identifier || req.body.email || req.body.username || '';
    const identifier = str(raw, { name: 'Email or username', max: 254 }).toLowerCase();
    const pw = str(req.body.password, { name: 'Password', max: 200 });
    rateLimit(`login:${clientIp(req)}:${identifier}`, 12, 900_000);

    const user = get(
      'SELECT * FROM profiles WHERE email_lower = ? OR username_lower = ?',
      [identifier, identifier],
    );
    if (!user || !user.password_hash || !verifyPassword(pw, user.password_hash)) {
      throw new HttpError(401, 'Incorrect email/username or password.');
    }
    if (user.moderation_status === 'banned') {
      throw new HttpError(403, `This account is banned. Reason: ${user.moderation_reason || 'Policy violation'}`);
    }
    if (user.moderation_status === 'suspended') {
      throw new HttpError(403, `This account is suspended. Reason: ${user.moderation_reason || 'Contact support for help'}`);
    }
    run('UPDATE profiles SET last_login_at = ? WHERE id = ?', [now(), user.id]);
    createSession(user.id, req, res);
    const founder = applyFounderPolicy(user.id);
    const fresh = loadUser(user.id);
    res.json({ user: toClientUser(fresh), founder_applied: founder.applied });
  }),
);

router.post(
  '/logout',
  wrap(async (req, res) => {
    destroySession(req, res);
    res.json({ ok: true });
  }),
);

router.get(
  '/me',
  wrap(async (req, res) => {
    const unread = req.user
      ? get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0', [req.user.id]).c
      : 0;
    res.json({ user: toClientUser(req.user), unread_notifications: Number(unread) });
  }),
);

router.get(
  '/sessions',
  requireAuth,
  wrap(async (req, res) => {
    const rows = all(
      'SELECT id, created_at, expires_at, ip, user_agent FROM sessions WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC',
      [req.user.id],
    );
    res.json({
      sessions: rows.map((s) => ({
        id: s.id,
        created_at: s.created_at,
        expires_at: s.expires_at,
        ip: s.ip,
        user_agent: s.user_agent,
        current: s.id === req.sessionId,
      })),
    });
  }),
);

router.delete(
  '/sessions/:id',
  requireAuth,
  wrap(async (req, res) => {
    if (req.params.id === req.sessionId) {
      destroySession(req, res);
    } else {
      run('UPDATE sessions SET revoked = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    }
    res.json({ ok: true });
  }),
);

/* --------------------------------------------------------- password recovery */

router.post(
  '/forgot-password',
  wrap(async (req, res) => {
    const mail = emailField(req.body.email);
    rateLimit(`forgot:${clientIp(req)}`, 8, 3600_000);
    const user = get('SELECT * FROM profiles WHERE email_lower = ?', [mail]);
    if (!user) {
      // Never reveal whether an account exists.
      return res.json({
        email_sent: false,
        email_configured: isEmailConfigured(),
        message: 'If an account exists for that email, a password reset link has been issued.',
      });
    }
    const token = createToken(user.id, 'reset_password', '', 3600_000);
    const link = `${appUrl(req)}/reset-password?token=${token}`;
    const delivery = await sendMail({
      to: user.email,
      subject: 'Reset your AK FIND password',
      text: `Reset your AK FIND password using this link (valid for 1 hour): ${link}\n\nIf you did not request this, you can ignore this email.`,
    });
    res.json({
      email_sent: delivery.sent,
      email_configured: isEmailConfigured(),
      message: delivery.sent
        ? 'If an account exists for that email, a password reset link has been sent.'
        : 'Email delivery is not configured, so the reset link could not be emailed. Ask an administrator to issue a secure reset link from the admin dashboard.',
      reason: delivery.sent ? undefined : delivery.reason,
    });
  }),
);

router.post(
  '/reset-password',
  wrap(async (req, res) => {
    rateLimit(`reset:${clientIp(req)}`, 20, 900_000);
    const token = str(req.body.token, { name: 'Token', max: 200 });
    const pw = passwordField(req.body.password);
    const row = consumeToken(token, 'reset_password');
    if (!row) throw bad('This password reset link is invalid or has expired.');
    run('UPDATE profiles SET password_hash = ?, updated_at = ? WHERE id = ?', [hashPassword(pw), now(), row.user_id]);
    revokeAllSessions(row.user_id);
    notify(row.user_id, 'security', 'Password changed', 'Your password was reset and all sessions were signed out.', '/settings');
    const user = loadUser(row.user_id);
    res.json({ ok: true, user: toClientUser(user) });
  }),
);

router.post(
  '/change-password',
  requireAuth,
  wrap(async (req, res) => {
    rateLimit(`chpw:${req.user.id}`, 10, 900_000);
    const current = str(req.body.current_password, { name: 'Current password', max: 200 });
    const next = passwordField(req.body.new_password);
    if (!req.user.password_hash || !verifyPassword(current, req.user.password_hash)) {
      throw bad('Your current password is incorrect.');
    }
    run('UPDATE profiles SET password_hash = ?, updated_at = ? WHERE id = ?', [hashPassword(next), now(), req.user.id]);
    revokeAllSessions(req.user.id, currentToken(req));
    notify(req.user.id, 'security', 'Password changed', 'Your password was updated. Other sessions were signed out.', '/settings');
    res.json({ ok: true });
  }),
);

router.post(
  '/change-email',
  requireAuth,
  wrap(async (req, res) => {
    const next = emailField(req.body.email);
    const pw = str(req.body.password, { name: 'Password', max: 200 });
    rateLimit(`chmail:${req.user.id}`, 5, 3600_000);
    if (req.user.password_hash && !verifyPassword(pw, req.user.password_hash)) {
      throw bad('Your password is incorrect.');
    }
    if (next === req.user.email_lower) throw bad('That is already your email address.');
    if (get('SELECT id FROM profiles WHERE email_lower = ? AND id != ?', [next, req.user.id])) {
      throw conflict('That email is already in use.');
    }
    tx(() => {
      run('UPDATE profiles SET email = ?, email_lower = ?, email_verified = 0, updated_at = ? WHERE id = ?', [
        next,
        next,
        now(),
        req.user.id,
      ]);
    });
    const token = createToken(req.user.id, 'verify_email', next, 48 * 3600_000);
    const link = `${appUrl(req)}/verify-email?token=${token}`;
    const delivery = await sendMail({
      to: next,
      subject: 'Verify your new AK FIND email address',
      text: `Confirm your new AK FIND email address: ${link}`,
    });
    notify(req.user.id, 'security', 'Email address changed', `A verification link was issued for ${next}.`, '/settings');
    res.json({
      email_sent: delivery.sent,
      verify_url: delivery.sent ? null : link,
      message: delivery.sent
        ? 'Verification link sent to your new email address.'
        : 'Email delivery is not configured — verify with the link below.',
    });
  }),
);

/* ------------------------------------------------------------------ profile */

router.patch(
  '/profile',
  requireAuth,
  wrap(async (req, res) => {
    const b = req.body || {};
    const updates = {};
    if (b.display_name !== undefined) updates.display_name = str(b.display_name, { name: 'Display name', min: 2, max: 60 });
    if (b.username !== undefined) {
      const u = str(b.username, { name: 'Username', min: 3, max: 24, pattern: USERNAME_RE });
      const lower = u.toLowerCase();
      if (lower === RESERVED_USERNAME && lower !== req.user.username_lower) {
        throw bad('The username ZaheerK is reserved for the founder account.');
      }
      if (req.user.is_founder && lower !== RESERVED_USERNAME) {
        throw bad(`The founder account must keep the username ${founderUsername()}.`);
      }
      if (get('SELECT id FROM profiles WHERE username_lower = ? AND id != ?', [lower, req.user.id])) {
        throw conflict('That username is already taken.');
      }
      updates.username = u;
      updates.username_lower = lower;
    }
    if (b.bio !== undefined) updates.bio = str(b.bio, { name: 'Bio', max: 500, required: false });
    if (b.country !== undefined) updates.country = str(b.country, { name: 'Country', max: 80, required: false });
    if (b.city !== undefined) updates.city = str(b.city, { name: 'City', max: 80, required: false });
    if (b.phone !== undefined) updates.phone = str(b.phone, { name: 'Phone', max: 40, required: false });
    if (b.website !== undefined) {
      const w = str(b.website, { name: 'Website', max: 200, required: false });
      if (w && !/^https?:\/\//i.test(w)) throw bad('Website must start with http:// or https://');
      updates.website = w;
    }
    if (b.avatar_url !== undefined) updates.avatar_url = str(b.avatar_url, { name: 'Avatar URL', max: 300, required: false });
    if (b.cover_url !== undefined) updates.cover_url = str(b.cover_url, { name: 'Cover URL', max: 300, required: false });
    if (!Object.keys(updates).length) throw bad('Nothing to update.');
    updates.updated_at = now();
    const keys = Object.keys(updates);
    run(
      `UPDATE profiles SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map((k) => updates[k]), req.user.id],
    );
    res.json({ user: toClientUser(loadUser(req.user.id)) });
  }),
);

router.delete(
  '/account',
  requireAuth,
  wrap(async (req, res) => {
    const confirm = str(req.body.confirm, { name: 'Confirmation', max: 60 });
    if (confirm.toLowerCase() !== req.user.username.toLowerCase() && confirm !== 'DELETE') {
      throw bad('Type your username to confirm account deletion.');
    }
    if (req.user.password_hash) {
      const pw = str(req.body.password, { name: 'Password', max: 200 });
      if (!verifyPassword(pw, req.user.password_hash)) throw bad('Your password is incorrect.');
    }
    if (req.user.is_founder) {
      throw new HttpError(403, 'The founder account cannot be deleted while founder privileges are bound to it.');
    }
    const id = req.user.id;
    tx(() => {
      for (const table of [
        'sessions',
        'auth_tokens',
        'user_roles',
        'admin_permissions',
        'verification_badges',
        'favorites',
        'search_history',
        'recently_viewed',
        'notifications',
        'business_inquiries',
      ]) {
        run(`DELETE FROM ${table} WHERE user_id = ?`, [id]);
      }
      const reviewIds = all('SELECT id FROM reviews WHERE author_id = ?', [id]).map((r) => r.id);
      for (const rid of reviewIds) {
        run('DELETE FROM review_photos WHERE review_id = ?', [rid]);
      }
      run('DELETE FROM reviews WHERE author_id = ?', [id]);
      run('UPDATE business_claims SET user_id = ? WHERE user_id = ?', ['deleted-user', id]).catch?.(() => {});
      run('DELETE FROM business_claims WHERE user_id = ?', [id]);
      run('UPDATE hotel_bookings SET user_id = NULL WHERE user_id = ?', [id]);
      run('UPDATE reservations SET user_id = NULL WHERE user_id = ?', [id]);
      run('DELETE FROM profiles WHERE id = ?', [id]);
    });
    adminLog('system', 'account.deleted', 'user', id, {}, clientIp(req));
    destroySession(req, res);
    res.json({ ok: true });
  }),
);

/* -------------------------------------------------------- Google Sign-In */

router.get('/google/start', (req, res) => {
  if (!isGoogleAuthConfigured()) {
    return res.status(503).json({
      error: 'Google Sign-In is not configured.',
      setup: 'Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Settings → Environment variables, then register the callback URL in Google Cloud Console.',
    });
  }
  const state = crypto.randomBytes(16).toString('hex');
  const next = String(req.query.next || '/').startsWith('/') ? String(req.query.next || '/') : '/';
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.secure;
  res.append(
    'Set-Cookie',
    `akf_oauth_state=${state}.${Buffer.from(next).toString('base64url')}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
  );
  const redirectUri = `${appUrl(req)}/api/auth/google/callback`;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('access_type', 'online');
  url.searchParams.set('prompt', 'select_account');
  res.redirect(url.toString());
});

router.get(
  '/google/callback',
  wrap(async (req, res) => {
    if (!isGoogleAuthConfigured()) throw new HttpError(503, 'Google Sign-In is not configured.');
    const { code, state } = req.query;
    const cookie = parseCookies(req).akf_oauth_state || '';
    const [savedState, nextEncoded = ''] = cookie.split('.');
    let next = '/';
    try {
      next = decodeURIComponent(Buffer.from(nextEncoded, 'base64url').toString()) || '/';
    } catch {
      next = '/';
    }
    const failRedirect = (msg) => res.redirect(`/login?error=${encodeURIComponent(msg)}&next=${encodeURIComponent(next)}`);
    if (!code || !state || !savedState || state !== savedState) {
      return failRedirect('Google sign-in could not be verified. Please try again.');
    }
    res.append('Set-Cookie', 'akf_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');

    const redirectUri = `${appUrl(req)}/api/auth/google/callback`;
    let tokenResponse;
    try {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(code),
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      tokenResponse = await r.json();
      if (!r.ok) throw new Error(tokenResponse.error_description || 'token exchange failed');
    } catch (err) {
      return failRedirect(`Google sign-in failed: ${err.message}`);
    }

    let payload;
    try {
      payload = parseJson(Buffer.from(tokenResponse.id_token.split('.')[1], 'base64url').toString(), null);
    } catch {
      return failRedirect('Google returned an unreadable identity token.');
    }
    if (!payload || payload.aud !== process.env.GOOGLE_CLIENT_ID) {
      return failRedirect('Google identity token could not be validated.');
    }
    if (!payload.email) return failRedirect('Google did not return an email address.');
    const mail = String(payload.email).toLowerCase();
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    const googleSub = String(payload.sub || '');
    const displayName = String(payload.name || mail.split('@')[0]).slice(0, 60);
    const picture = String(payload.picture || '');

    let user = get('SELECT * FROM profiles WHERE google_sub = ?', [googleSub]);
    if (!user) {
      user = get('SELECT * FROM profiles WHERE email_lower = ?', [mail]);
      if (user) {
        run('UPDATE profiles SET google_sub = ?, updated_at = ? WHERE id = ?', [googleSub, now(), user.id]);
      }
    }
    if (user && user.moderation_status === 'banned') {
      return failRedirect(`This account is banned. Reason: ${user.moderation_reason || 'Policy violation'}`);
    }
    if (!user) {
      const isFounderSignup = Boolean(founderEmail()) && mail === founderEmail();
      const base =
        isFounderSignup
          ? founderUsername()
          : (mail.split('@')[0].replace(/[^a-zA-Z0-9_.]/g, '').slice(0, 20) || 'user') || 'user';
      let username = base.length < 3 ? `${base}user` : base;
      let candidate = username;
      let n = 1;
      while (get('SELECT id FROM profiles WHERE username_lower = ?', [candidate.toLowerCase()]) ||
        (!isFounderSignup && candidate.toLowerCase() === RESERVED_USERNAME)) {
        n += 1;
        candidate = `${username}${n}`.slice(0, 24);
      }
      const id = uid();
      const ts = now();
      run(
        `INSERT INTO profiles (id, username, username_lower, display_name, email, email_lower, provider, google_sub, avatar_url, email_verified, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, candidate, candidate.toLowerCase(), displayName, mail, mail, 'google', googleSub, picture, verified ? 1 : 0, ts, ts],
      );
      run('INSERT INTO verification_badges (user_id, blue, gold, updated_at) VALUES (?,0,0,?)', [id, ts]);
      notify(id, 'account', 'Welcome to AK FIND', 'Your account was created with Google Sign-In.', '/settings');
      user = get('SELECT * FROM profiles WHERE id = ?', [id]);
    } else if (verified && !user.email_verified) {
      run('UPDATE profiles SET email_verified = 1, updated_at = ? WHERE id = ?', [now(), user.id]);
    }

    run('UPDATE profiles SET last_login_at = ? WHERE id = ?', [now(), user.id]);
    createSession(user.id, req, res);
    applyFounderPolicy(user.id);
    res.redirect(next);
  }),
);

router.get(
  '/google/status',
  wrap(async (_req, res) => {
    res.json({ configured: isGoogleAuthConfigured() });
  }),
);

export default router;
