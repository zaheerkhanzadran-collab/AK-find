import { all, get, run, uid, now } from './db.js';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const bad = (msg, extra) => new HttpError(400, msg, extra);
export const unauth = (msg = 'Sign in required') => new HttpError(401, msg);
export const forbid = (msg = 'You do not have permission to do that') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const conflict = (msg) => new HttpError(409, msg);

export function wrap(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function str(value, { name = 'field', min = 0, max = 500, required = true, pattern } = {}) {
  const v = value === undefined || value === null ? '' : String(value).trim();
  if (!v) {
    if (required) throw bad(`${name} is required`);
    return '';
  }
  if (v.length < min) throw bad(`${name} must be at least ${min} characters`);
  if (v.length > max) throw bad(`${name} must be at most ${max} characters`);
  if (pattern && !pattern.test(v)) throw bad(`${name} has an invalid format`);
  return v;
}

export function num(value, { name = 'field', min = -Infinity, max = Infinity, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`${name} is required`);
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${name} must be a number`);
  if (n < min || n > max) throw bad(`${name} must be between ${min} and ${max}`);
  return n;
}

export function bool(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
export const USERNAME_RE = /^[A-Za-z0-9_.]{3,24}$/;

export function email(value, { name = 'email' } = {}) {
  const v = str(value, { name, max: 254 }).toLowerCase();
  if (!EMAIL_RE.test(v)) throw bad('Enter a valid email address');
  return v;
}

export function password(value) {
  const v = typeof value === 'string' ? value : '';
  if (v.length < 8) throw bad('Password must be at least 8 characters');
  if (v.length > 200) throw bad('Password is too long');
  if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) throw bad('Password must contain letters and numbers');
  return v;
}

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'item';
}

export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
}

/** Persistent, database-backed rate limiting so limits survive restarts. */
export function rateLimit(bucket, limit, windowMs) {
  const since = new Date(Date.now() - windowMs).toISOString();
  const key = `rl:${bucket}`;
  run('DELETE FROM rate_events WHERE bucket = ? AND created_at < ?', [key, since]);
  const row = get('SELECT COUNT(*) AS c FROM rate_events WHERE bucket = ?', [key]);
  if ((row?.c ?? 0) >= limit) {
    throw new HttpError(429, 'Too many requests. Please wait a moment and try again.');
  }
  run('INSERT INTO rate_events (id, bucket, created_at) VALUES (?,?,?)', [uid(), key, now()]);
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function reference(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
  return `${prefix}-${out}`;
}

export function publicProfile(row, extras = {}) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    bio: row.bio,
    avatar_url: row.avatar_url,
    cover_url: row.cover_url,
    country: row.country,
    city: row.city,
    website: row.website,
    created_at: row.created_at,
    email_verified: Boolean(row.email_verified),
    ...extras,
  };
}

export function listOf(sql, params) {
  return all(sql, params);
}
