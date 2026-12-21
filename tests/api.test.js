'use strict';
/**
 * AK FIND API regression suite.
 * Boots the real server against a fresh temporary SQLite data directory and
 * exercises auth, founder binding, badges + audit logs, admin appointment,
 * moderation, listings, booking/reservation requests, reviews, favorites,
 * uploads and privacy protections end-to-end over HTTP.
 *
 * Run: node --test tests/
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.TEST_PORT || 3197);
const BASE = `http://127.0.0.1:${PORT}/api`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'akfind-test-'));
const FOUNDER_EMAIL = 'founder@akfind.test';
let server;

async function waitForServer() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not start in time');
}

async function api(method, p, body, cookie) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  const c = setCookie.map((s) => s.split(';')[0]).join('; ');
  return { status: res.status, json, text, cookie: c };
}

function cookieFor(result) {
  assert.ok(result.cookie, `expected session cookie in response (status ${result.status}: ${result.text?.slice(0, 300)})`);
  return result.cookie;
}

function tokenFromUrl(url) {
  const m = /[?&]token=([^&#]+)/.exec(url || '');
  return m ? decodeURIComponent(m[1]) : null;
}

async function signup(username, email, displayName, password = 'Sup3rSecret!') {
  const r = await api('POST', '/auth/signup', { username, email, password, display_name: displayName });
  assert.equal(r.status, 201, `signup ${username}: ${r.text.slice(0, 400)}`);
  assert.ok(r.json.user, 'signup returns user');
  assert.ok(r.json.verify_url, 'verify_url returned when email is not configured');
  return { user: r.json.user, token: tokenFromUrl(r.json.verify_url), verifyUrl: r.json.verify_url };
}

async function verify(token) {
  const r = await api('POST', '/auth/verify-email', { token });
  assert.equal(r.status, 200, `verify-email: ${r.text.slice(0, 300)}`);
  return r;
}

async function login(identifier, password = 'Sup3rSecret!') {
  const r = await api('POST', '/auth/login', { identifier, password });
  assert.equal(r.status, 200, `login ${identifier}: ${r.text.slice(0, 300)}`);
  return { res: r, cookie: cookieFor(r), user: r.json.user };
}

before(async () => {
  server = spawn(process.execPath, [path.join('server', 'index.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      FOUNDER_EMAIL,
      APP_URL: `http://127.0.0.1:${PORT}`,
      // Ensure no live email/SMTP delivery in tests so verify_url is returned
      SMTP_HOST: '',
      RESEND_API_KEY: '',
      RESEND_FROM: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stdout.on('data', (d) => { logs += d; });
  server.stderr.on('data', (d) => { logs += d; });
  try {
    await waitForServer();
  } catch (err) {
    err.message += `\n--- server logs ---\n${logs}`;
    throw err;
  }
});

after(() => {
  if (server) server.kill('SIGTERM');
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
});

// --------------------------------------------------------------------------
// Shared state across ordered tests (node:test runs top-level tests in order)
const state = {};

test('founder email cannot be claimed without verifying it; normal user gets no founder rights', async () => {
  // Someone cannot register the reserved founder username with a different email
  const imposter = await api('POST', '/auth/signup', {
    username: 'ZaheerK', email: 'not-the-founder@example.com', password: 'Sup3rSecret!', display_name: 'Not The Founder',
  });
  assert.equal(imposter.status, 400, 'reserved founder username cannot be registered by others');
  assert.match(imposter.json.error, /reserved/i);

  // A normal verified user never receives founder or admin rights
  const normal = await signup('normal_user', 'normal@example.com', 'Normal User');
  await verify(normal.token);
  const nl = await login('normal@example.com', 'Sup3rSecret!');
  assert.equal(nl.user.is_founder, false);
  assert.equal(nl.user.is_admin, false);
  assert.deepEqual(nl.user.permissions, []);
  state.normalCookie = nl.cookie;

  // Real founder registers with FOUNDER_EMAIL; before verification no privileges
  const founder = await signup('Zaheer_Owner', FOUNDER_EMAIL, 'Zaheer Khan Zadran');
  assert.equal(founder.user.username, 'ZaheerK', 'founder email signup takes the official founder username');
  const unverifiedLogin = await api('POST', '/auth/login', { identifier: FOUNDER_EMAIL, password: 'Sup3rSecret!' });
  assert.equal(unverifiedLogin.status, 200, 'unverified accounts may sign in to resend verification');
  assert.equal(unverifiedLogin.json.user.is_founder, false, 'no founder privileges before email verification');
  assert.equal(unverifiedLogin.json.user.is_admin, false);
  assert.deepEqual(unverifiedLogin.json.user.permissions, []);
  assert.equal(unverifiedLogin.json.user.blue_verified, false);
  assert.equal(unverifiedLogin.json.user.gold_verified, false);
  const verified = await verify(founder.token);
  assert.equal(verified.json.founder_applied, true, 'founder policy applied on verified owner email');
  const fl = await login(FOUNDER_EMAIL, 'Sup3rSecret!');
  assert.equal(fl.user.is_founder, true);
  assert.equal(fl.user.is_admin, true);
  assert.equal(fl.user.username, 'ZaheerK');
  assert.equal(fl.user.blue_verified, true, 'founder has blue verified');
  assert.equal(fl.user.gold_verified, true, 'founder has gold verified');
  assert.ok(fl.user.permissions.includes('badges.manage'));
  state.founder = fl.user;
  state.founderCookie = fl.cookie;

  // Founder account cannot be deleted
  const del = await api('DELETE', '/auth/account', { confirm: 'DELETE', password: 'Sup3rSecret!' }, state.founderCookie);
  assert.equal(del.status, 403);

});

test('signup validates input and normal users cannot escalate privileges via profile update', async () => {
  const weak = await api('POST', '/auth/signup', { username: 'zz', email: 'bad', password: '123', display_name: 'X' });
  assert.ok([400, 422].includes(weak.status), `bad signup rejected, got ${weak.status}`);

  const alice = await signup('alice_01', 'alice@example.com', 'Alice One');
  state.alice = alice.user;
  state.aliceToken = alice.token;
  const av = await verify(alice.token);
  assert.equal(av.status, 200);
  const al = await login('alice@example.com', 'Sup3rSecret!');
  state.aliceCookie = al.cookie;

  const patch = await api('PATCH', '/auth/profile', {
    display_name: 'Alice Updated',
    bio: 'Hello world',
    city: 'Kabul',
    country: 'Afghanistan',
    is_founder: true,
    is_admin: true,
    permissions: ['badges.manage', 'stats.view'],
    blue_verified: true,
    gold_verified: true,
    moderation_status: 'active',
    role: 'founder',
  }, state.aliceCookie);
  assert.equal(patch.status, 200, patch.text.slice(0, 300));
  const u = patch.json.user;
  assert.equal(u.display_name, 'Alice Updated');
  assert.equal(u.is_founder, false, 'profile update cannot grant founder');
  assert.equal(u.is_admin, false, 'profile update cannot grant admin');
  assert.deepEqual(u.permissions, [], 'profile update cannot grant permissions');
  assert.equal(u.blue_verified, false, 'profile update cannot grant badges');
  assert.equal(u.gold_verified, false);

  // Normal users cannot reach admin endpoints
  for (const [m, p] of [
    ['GET', '/admin/stats'],
    ['GET', '/admin/users'],
    ['POST', `/admin/users/${state.alice.id}/badges`],
    ['POST', '/admin/admins'],
    ['GET', '/admin/badge-logs'],
    ['GET', '/admin/logs'],
  ]) {
    const r = await api(m, p, m === 'POST' ? { badge_type: 'blue', action: 'grant', reason: 'x', username: 'alice_01', permissions: ['stats.view'] } : undefined, state.aliceCookie);
    assert.equal(r.status, 403, `${m} ${p} must be forbidden for normal users (got ${r.status})`);
  }
  // Anonymous access is blocked too
  const anon = await api('GET', '/admin/stats');
  assert.equal(anon.status, 401);
});

test('founder grants and revokes Blue/Gold badges with audit trail', async () => {
  const stats = await api('GET', '/admin/stats', undefined, state.founderCookie);
  assert.equal(stats.status, 200, stats.text.slice(0, 300));
  assert.ok(stats.json.stats || stats.json.total_users !== undefined || Object.keys(stats.json).length > 0);

  const grantBlue = await api('POST', `/admin/users/${state.alice.id}/badges`, {
    badge_type: 'blue', action: 'grant', reason: 'Verified identity documents',
  }, state.founderCookie);
  assert.equal(grantBlue.status, 200, grantBlue.text.slice(0, 300));

  const grantGold = await api('POST', `/admin/users/${state.alice.id}/badges`, {
    badge_type: 'gold', action: 'grant', reason: 'Founder-approved gold badge',
  }, state.founderCookie);
  assert.equal(grantGold.status, 200, grantGold.text.slice(0, 300));

  const me = await api('GET', '/auth/me', undefined, state.aliceCookie);
  assert.equal(me.json.user.blue_verified, true);
  assert.equal(me.json.user.gold_verified, true);

  // Missing reason should be rejected
  const noReason = await api('POST', `/admin/users/${state.alice.id}/badges`, { badge_type: 'blue', action: 'revoke' }, state.founderCookie);
  assert.equal(noReason.status, 400, 'reason required for badge changes');

  const revokeGold = await api('POST', `/admin/users/${state.alice.id}/badges`, {
    badge_type: 'gold', action: 'revoke', reason: 'Revoked for review',
  }, state.founderCookie);
  assert.equal(revokeGold.status, 200, revokeGold.text.slice(0, 300));
  const me2 = await api('GET', '/auth/me', undefined, state.aliceCookie);
  assert.equal(me2.json.user.blue_verified, true);
  assert.equal(me2.json.user.gold_verified, false);

  const logs = await api('GET', '/admin/badge-logs', undefined, state.founderCookie);
  assert.equal(logs.status, 200, logs.text.slice(0, 300));
  const entries = logs.json.logs || logs.json.badge_logs || [];
  const aliceLogs = entries.filter((e) => e.user_id === state.alice.id);
  assert.ok(aliceLogs.length >= 2, 'badge audit entries recorded');
  const goldRevoke = aliceLogs.find((e) => e.badge_type === 'gold' && (e.action === 'revoke' || e.new_status === 'revoked'));
  assert.ok(goldRevoke, 'gold revoke audit entry exists');
  assert.equal(goldRevoke.reason, 'Revoked for review');
  assert.ok(goldRevoke.admin_id, 'admin id recorded');
  assert.ok(goldRevoke.created_at, 'date recorded');
});

test('only the founder can appoint/remove administrators and admin permissions are enforced', async () => {
  const bob = await signup('bob_02', 'bob@example.com', 'Bob Two');
  await verify(bob.token);
  const bl = await login('bob@example.com', 'Sup3rSecret!');
  state.bob = bl.user;
  state.bobCookie = bl.cookie;

  // Founder appoints bob with limited permissions
  const appt = await api('POST', '/admin/admins', {
    username: 'bob_02', permissions: ['stats.view', 'badges.manage'],
  }, state.founderCookie);
  assert.equal(appt.status, 201, appt.text.slice(0, 300));
  const bobAfter = await api('GET', '/auth/me', undefined, state.bobCookie);
  assert.equal(bobAfter.json.user.is_admin, true);
  assert.equal(bobAfter.json.user.is_founder, false);
  assert.deepEqual([...bobAfter.json.user.permissions].sort(), ['badges.manage', 'stats.view']);

  // Admin can see stats and manage badges, but not users or appoint admins
  assert.equal((await api('GET', '/admin/stats', undefined, state.bobCookie)).status, 200);
  assert.equal((await api('GET', '/admin/users', undefined, state.bobCookie)).status, 403);
  assert.equal((await api('POST', '/admin/admins', { username: 'alice_01', permissions: ['stats.view'] }, state.bobCookie)).status, 403);
  const bobDeleteAdmin = await api('DELETE', `/admin/admins/${state.bob.id}`, undefined, state.bobCookie);
  assert.equal(bobDeleteAdmin.status, 403, 'non-founder admin cannot remove admins');
  const bobSettings = await api('PATCH', '/admin/settings', { site_tagline: 'hacked' }, state.bobCookie);
  assert.equal(bobSettings.status, 403, 'non-founder admin lacks settings.manage');

  // Founder can adjust then remove admin
  const adjust = await api('PATCH', `/admin/admins/${state.bob.id}`, { permissions: ['stats.view'] }, state.founderCookie);
  assert.equal(adjust.status, 200, adjust.text.slice(0, 300));
  const me = await api('GET', '/auth/me', undefined, state.bobCookie);
  assert.deepEqual(me.json.user.permissions, ['stats.view']);

  const remove = await api('DELETE', `/admin/admins/${state.bob.id}`, undefined, state.founderCookie);
  assert.equal(remove.status, 200, remove.text.slice(0, 300));
  // Removing an administrator revokes their sessions; the account still signs in as a normal user
  const stale = await api('GET', '/auth/me', undefined, state.bobCookie);
  assert.ok(stale.status === 401 || stale.json?.user === null, 'revoked admin session no longer authenticates');
  const relog = await login('bob@example.com');
  state.bobCookie = relog.cookie;
  state.bob = relog.user;
  assert.equal(relog.user.is_admin, false);
  assert.deepEqual(relog.user.permissions, []);
  assert.equal((await api('GET', '/admin/stats', undefined, state.bobCookie)).status, 403);
});

test('moderation: suspend, restore, ban and account deletion', async () => {
  const carol = await signup('carol_03', 'carol@example.com', 'Carol Three');
  await verify(carol.token);
  const cl = await login('carol@example.com', 'Sup3rSecret!');

  const suspend = await api('POST', `/admin/users/${carol.user.id}/suspend`, { reason: 'Spam activity' }, state.founderCookie);
  assert.equal(suspend.status, 200, suspend.text.slice(0, 300));
  const blockedLogin = await api('POST', '/auth/login', { identifier: 'carol@example.com', password: 'Sup3rSecret!' });
  assert.ok([403, 401].includes(blockedLogin.status), 'suspended user cannot log in');

  const restore = await api('POST', `/admin/users/${carol.user.id}/restore`, { reason: 'Appeal accepted' }, state.founderCookie);
  assert.equal(restore.status, 200, restore.text.slice(0, 300));
  const loginAgain = await login('carol@example.com');
  assert.equal(loginAgain.user.moderation_status, 'active');

  const ban = await api('POST', `/admin/users/${carol.user.id}/ban`, { reason: 'Repeated abuse' }, state.founderCookie);
  assert.equal(ban.status, 200, ban.text.slice(0, 300));
  const banned = await api('GET', '/auth/me', undefined, loginAgain.cookie);
  assert.ok([401, 403].includes(banned.status) || !banned.json?.user, 'banned session is invalidated');

  const dave = await signup('dave_04', 'dave@example.com', 'Dave Four');
  await verify(dave.token);
  const dl = await login('dave@example.com');
  const del = await api('DELETE', '/auth/account', { confirm: 'dave_04', password: 'Sup3rSecret!' }, dl.cookie);
  assert.equal(del.status, 200, del.text.slice(0, 300));
  const gone = await api('GET', '/auth/me', undefined, dl.cookie);
  assert.ok([401, 403].includes(gone.status) || !gone.json?.user, 'deleted account session invalid');
  const relogin = await api('POST', '/auth/login', { identifier: 'dave@example.com', password: 'Sup3rSecret!' });
  assert.ok([401, 403, 404].includes(relogin.status), 'deleted account cannot log in');
});

test('listings: business/hotel/restaurant workflows, bookings, reservations, claims and admin management', async () => {
  // Alice registers a business; it starts pending and is not public
  const biz = await api('POST', '/businesses', {
    name: 'Kabul Carpets', description: 'Handmade carpets and textiles', category: 'Shop',
    city: 'Kabul', country: 'Afghanistan', address: 'Chicken Street', phone: '+93 700 000 000',
    products: ['Carpet A', 'Carpet B'], services: ['Export', 'Delivery'], photos: [],
  }, state.aliceCookie);
  assert.equal(biz.status, 201, biz.text.slice(0, 300));
  const bizId = biz.json.business.id;
  assert.notEqual(biz.json.business.status, 'approved', 'business created by normal user is pending');
  const pub = await api('GET', '/businesses');
  assert.ok(!pub.json.businesses.some((b) => b.id === bizId), 'pending business is not public');
  // Owner can see it with scope=mine
  const mine = await api('GET', '/businesses?scope=mine', undefined, state.aliceCookie);
  assert.ok(mine.json.businesses.some((b) => b.id === bizId));

  // Approve business from admin listings (pending listings are not claimable yet)
  const claimsBeforeApproval = await api('POST', `/businesses/${bizId}/claims`, {
    proof: 'I am the registered owner and can provide the trade licence.',
  }, state.bobCookie);
  assert.equal(claimsBeforeApproval.status, 404, 'pending listing cannot be claimed');
  const approve = await api('PATCH', `/admin/businesses/${bizId}`, { status: 'approved' }, state.founderCookie);
  assert.equal(approve.status, 200, approve.text.slice(0, 400));
  const detail = await api('GET', `/businesses/${bizId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.business.status, 'approved');
  assert.equal(detail.json.business.blue_verified || false, false, 'approval does not auto-grant blue badge');

  // Another user claims the now-approved listing; only an admin with businesses.manage can decide it
  const claim = await api('POST', `/businesses/${bizId}/claims`, {
    proof: 'I am the registered owner and can provide the trade licence.',
  }, state.bobCookie);
  assert.equal(claim.status, 201, claim.text.slice(0, 400));
  const claimId = claim.json.claim.id;
  const bobDecide = await api('PATCH', `/admin/claims/${claimId}`, { decision: 'approved' }, state.bobCookie);
  assert.equal(bobDecide.status, 403, 'normal users cannot decide ownership claims');

  const claimsList = await api('GET', '/admin/claims', undefined, state.founderCookie);
  assert.equal(claimsList.status, 200, claimsList.text.slice(0, 300));
  assert.ok((claimsList.json.claims || []).some((c) => c.id === claimId));
  const approveClaim = await api('PATCH', `/admin/claims/${claimId}`, { decision: 'approved', note: 'Trade licence reviewed' }, state.founderCookie);
  assert.equal(approveClaim.status, 200, approveClaim.text.slice(0, 300));
  const bobBiz = await api('GET', `/businesses/${bizId}`, undefined, state.bobCookie);
  assert.equal(bobBiz.json.can_manage, true, 'approved claimant becomes verified owner');
  const aliceBiz = await api('GET', `/businesses/${bizId}`, undefined, state.aliceCookie);
  assert.equal(aliceBiz.json.can_manage, false);

  // Hotel with rooms + booking request (inquiry, never auto-confirmed)
  const hotel = await api('POST', '/hotels', {
    name: 'Zadran Grand Hotel', description: 'City centre hotel', city: 'Kabul', country: 'Afghanistan',
    address: 'Shahr-e-Naw', phone: '+93 700 111 111', facilities: ['WiFi', 'Parking'],
    price_from: 55, currency: 'USD', lat: 34.5553, lng: 69.2075, policies: 'Free cancellation 24h before arrival',
  }, state.founderCookie);
  assert.equal(hotel.status, 201, hotel.text.slice(0, 300));
  const hotelId = hotel.json.hotel.id;
  assert.equal(hotel.json.hotel.status, 'approved', 'founder-created hotel is approved');

  const room = await api('POST', `/hotels/${hotelId}/rooms`, { name: 'Deluxe King', room_type: 'Deluxe', price: 75, capacity: 2, currency: 'USD' }, state.founderCookie);
  assert.equal(room.status, 201, room.text.slice(0, 300));

  const booking = await api('POST', `/hotels/${hotelId}/booking-requests`, {
    check_in: '2027-01-10', check_out: '2027-01-12', guests: 2, rooms: 1, guest_name: 'Alice One', guest_email: 'alice@example.com', notes: 'Late arrival',
  }, state.aliceCookie);
  assert.equal(booking.status, 201, booking.text.slice(0, 400));
  assert.equal(booking.json.booking.status, 'requested', 'booking request is not auto-confirmed');
  assert.ok(booking.json.booking.reference, 'booking reference issued');
  const bookingId = booking.json.booking.id;

  // Property owner (founder owns hotel) confirms it
  const confirm = await api('PATCH', `/bookings/${bookingId}/status`, { status: 'confirmed', note: 'Room available' }, state.founderCookie);
  assert.equal(confirm.status, 200, confirm.text.slice(0, 300));
  const bookings = await api('GET', '/bookings', undefined, state.aliceCookie);
  assert.ok(bookings.json.bookings.some((b) => b.id === bookingId && b.status === 'confirmed'));
  // Alice cannot confirm her own booking, but she may cancel it
  const selfConfirm = await api('PATCH', `/bookings/${bookingId}/status`, { status: 'confirmed' }, state.aliceCookie);
  assert.equal(selfConfirm.status, 403, 'guests cannot confirm a booking');
  const selfCancel = await api('PATCH', `/bookings/${bookingId}/status`, { status: 'cancelled' }, state.aliceCookie);
  assert.equal(selfCancel.status, 200, selfCancel.text.slice(0, 300));
  assert.equal(selfCancel.json.booking.status, 'cancelled');

  // Restaurant + menu + reservation request
  const rest = await api('POST', '/restaurants', {
    name: 'Kabul Kitchen', description: 'Afghan cuisine', cuisine: 'Afghan', city: 'Kabul', country: 'Afghanistan',
    price_range: '$$', opening_hours: '11:00-23:00', phone: '+93 700 222 222',
  }, state.founderCookie);
  assert.equal(rest.status, 201, rest.text.slice(0, 300));
  const restId = rest.json.restaurant.id;
  const menu = await api('POST', `/restaurants/${restId}/menu`, { name: 'Kabuli Pulao', category: 'Mains', price: 12, currency: 'USD', description: 'Lamb and rice' }, state.founderCookie);
  assert.equal(menu.status, 201, menu.text.slice(0, 300));

  const rsv = await api('POST', `/restaurants/${restId}/reservation-requests`, {
    date: '2027-02-05', time: '19:30', guests: 4, name: 'Alice One', email: 'alice@example.com', phone: '+93 700 333 333', notes: 'Window table',
  }, state.aliceCookie);
  assert.equal(rsv.status, 201, rsv.text.slice(0, 400));
  assert.ok(['requested', 'pending'].includes(rsv.json.reservation.status), 'reservation starts as request');
  const rsvId = rsv.json.reservation.id;
  const rsvConfirm = await api('PATCH', `/reservations/${rsvId}/status`, { status: 'confirmed', note: 'Table booked' }, state.founderCookie);
  assert.equal(rsvConfirm.status, 200, rsvConfirm.text.slice(0, 300));

  state.bizId = bizId;
  state.hotelId = hotelId;
  state.restId = restId;
  state.bookingId = bookingId;
  state.claimId = claimId;

  // Homepage meta reflects approved listings
  const home = await api('GET', '/home');
  assert.equal(home.status, 200);
  const all = JSON.stringify(home.json);
  assert.ok(all.includes('Zadran Grand Hotel') && all.includes('Kabul Kitchen') && all.includes('Kabul Carpets'));
});

test('reviews, favorites, notifications, uploads, reports and admin moderation', async () => {
  // Review hotel
  const rev = await api('POST', '/reviews', {
    target_type: 'hotel', target_id: state.hotelId, rating: 5, title: 'Great stay', body: 'Spotless room and friendly staff.',
  }, state.aliceCookie);
  assert.equal(rev.status, 201, rev.text.slice(0, 300));
  const reviewId = rev.json.review.id;

  // Duplicate review blocked
  const dup = await api('POST', '/reviews', { target_type: 'hotel', target_id: state.hotelId, rating: 4, body: 'Second review attempt.' }, state.aliceCookie);
  assert.equal(dup.status, 409, 'duplicate reviews blocked');

  // Invalid rating rejected
  const badRating = await api('POST', '/reviews', { target_type: 'restaurant', target_id: state.restId, rating: 9, body: 'Invalid rating value.' }, state.aliceCookie);
  assert.equal(badRating.status, 400);

  // Review another listing (restaurant) and favorite + report
  const rev2 = await api('POST', '/reviews', { target_type: 'restaurant', target_id: state.restId, rating: 4, body: 'Nice Kabuli pulao.' }, state.aliceCookie);
  assert.equal(rev2.status, 201, rev2.text.slice(0, 300));
  const review2Id = rev2.json.review.id;

  // Bob cannot edit Alice's review
  const editOther = await api('PATCH', `/reviews/${reviewId}`, { body: 'Tampered review text.' }, state.bobCookie);
  assert.equal(editOther.status, 403);

  // Alice edits her own review
  const editOwn = await api('PATCH', `/reviews/${reviewId}`, { rating: 4, body: 'Updated review after second night.' }, state.aliceCookie);
  assert.equal(editOwn.status, 200, editOwn.text.slice(0, 300));

  // Favorite & unfavorite
  const fav = await api('POST', '/favorites', { target_type: 'hotel', target_id: state.hotelId }, state.aliceCookie);
  assert.equal(fav.status, 201, fav.text.slice(0, 300));
  const favs = await api('GET', '/favorites', undefined, state.aliceCookie);
  assert.ok(favs.json.favorites.some((f) => f.target_id === state.hotelId));
  const unfav = await api('DELETE', `/favorites/${fav.json.favorite.id}`, undefined, state.aliceCookie);
  assert.equal(unfav.status, 200);
  // Bob cannot delete Alice's favorite
  const fav2 = await api('POST', '/favorites', { target_type: 'location', target_id: 'kabul-afghanistan', label: 'Kabul, Afghanistan' }, state.aliceCookie);
  const steal = await api('DELETE', `/favorites/${fav2.json.favorite.id}`, undefined, state.bobCookie);
  assert.equal(steal.status, 404);

  // Notifications exist for Alice (review published, booking status)
  const notifs = await api('GET', '/notifications', undefined, state.aliceCookie);
  assert.equal(notifs.status, 200);
  assert.ok(notifs.json.notifications.length >= 1, 'user notifications generated by real actions');

  // Photo upload + review photo
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const up = await api('POST', '/uploads', { data: png }, state.aliceCookie);
  assert.equal(up.status, 201, up.text.slice(0, 300));
  assert.ok(up.json.url.startsWith('/uploads/'));
  const badUp = await api('POST', '/uploads', { data: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' }, state.aliceCookie);
  assert.equal(badUp.status, 400, 'non-image upload rejected');
  const served = await fetch(`http://127.0.0.1:${PORT}${up.json.url}`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type') || '', /image\/png/);

  // Report a review, then admin resolves it
  const report = await api('POST', '/reports', { target_type: 'review', target_id: review2Id, reason: 'Spam', details: 'Looks promotional' }, state.bobCookie);
  assert.equal(report.status, 201, report.text.slice(0, 300));
  const reportId = report.json.report.id;
  const reports = await api('GET', '/admin/reports', undefined, state.founderCookie);
  assert.ok((reports.json.reports || []).some((r) => r.id === reportId));
  const resolve = await api('PATCH', `/admin/reports/${reportId}`, { status: 'resolved', resolution: 'No action required after review' }, state.founderCookie);
  assert.equal(resolve.status, 200, resolve.text.slice(0, 300));

  // Admin hides the spammy review via moderation
  const hide = await api('PATCH', `/admin/reviews/${review2Id}`, { status: 'hidden', note: 'Hidden after moderation review' }, state.founderCookie);
  assert.equal(hide.status, 200, hide.text.slice(0, 300));
  const pubList = await api('GET', `/reviews?target_type=restaurant&target_id=${state.restId}`);
  assert.ok(!pubList.json.reviews.some((r) => r.id === review2Id), 'hidden review removed from public list');
  const afterHide = await api('GET', `/restaurants/${state.restId}`);
  assert.ok(!(afterHide.json.reviews || []).some((r) => r.id === review2Id));

  // Review photos stored with alice review? create a review with photo on business
  const bizRev = await api('POST', '/reviews', { target_type: 'business', target_id: state.bizId, rating: 5, body: 'Beautiful carpets.', photos: [up.json.url] }, state.aliceCookie);
  assert.equal(bizRev.status, 201, bizRev.text.slice(0, 300));
  assert.ok((bizRev.json.review.photos || []).includes(up.json.url));
  // Delete own review works
  const delRev = await api('DELETE', `/reviews/${bizRev.json.review.id}`, undefined, state.aliceCookie);
  assert.equal(delRev.status, 200);
});

test('worldwide search, meta settings and integrations status are honest', async () => {
  const s = await api('GET', '/search?q=Kabul&source=local');
  assert.equal(s.status, 200, s.text.slice(0, 300));
  const text = JSON.stringify(s.json);
  assert.ok(text.includes('Zadran Grand Hotel') || text.includes('Kabul Carpets'), 'search finds created listings');

  const meta = await api('GET', '/meta');
  assert.equal(meta.status, 200);
  // Google / SMTP are not configured in this test env: status must say so
  const integrations = await api('GET', '/admin/integrations', undefined, state.founderCookie);
  assert.equal(integrations.status, 200, integrations.text.slice(0, 300));
  const iText = JSON.stringify(integrations.json);
  assert.ok(!/"google_maps"[^}]*"configured":true/.test(iText), 'no fake google maps success');

  // Admin settings update requires settings.manage
  const set = await api('PATCH', '/admin/settings', { site_tagline: 'DISCOVER EVERYTHING. EVERYWHERE.' }, state.founderCookie);
  assert.equal(set.status, 200, set.text.slice(0, 300));

  // Public settings endpoint must not leak secrets
  const pubSet = await api('GET', '/meta');
  const pText = JSON.stringify(pubSet.json);
  assert.ok(!pText.includes('password_hash'), 'public settings must not expose password hashes');
  // Env var NAMES may appear in setup guidance, but never as exported fields or secret values.
  for (const name of ['RESEND_API_KEY', 'SMTP_PASS', 'GOOGLE_MAPS_API_KEY', 'SESSION_SECRET', 'SUPABASE_SERVICE_ROLE_KEY']) {
    assert.ok(!pText.includes(`"${name}"`) && !pText.includes(`${name}=`), `public settings must not expose ${name} as a field or value`);
    const value = process.env[name];
    if (value) assert.ok(!pText.includes(value), `public settings must not expose the value of ${name}`);
  }

  // Password reset: public forgot-password never reveals or returns tokens
  const forgot = await api('POST', '/auth/forgot-password', { email: 'alice@example.com' });
  assert.equal(forgot.status, 200, forgot.text.slice(0, 300));
  assert.equal(forgot.json.email_configured, false);
  assert.ok(!forgot.json.reset_url && !forgot.json.reset_link && !forgot.json.token, 'reset tokens are never returned publicly');
  // Normal users cannot issue reset links; an authorized admin can when email is unconfigured
  const userReset = await api('POST', `/admin/users/${state.alice.id}/reset-link`, {}, state.aliceCookie);
  assert.equal(userReset.status, 403, 'normal users cannot issue reset links');
  const adminReset = await api('POST', `/admin/users/${state.alice.id}/reset-link`, {}, state.founderCookie);
  assert.equal(adminReset.status, 200, adminReset.text.slice(0, 300));
  const resetToken = tokenFromUrl(adminReset.json.url);
  assert.ok(resetToken, 'admin can issue a secure reset link');
  const reset = await api('POST', '/auth/reset-password', { token: resetToken, password: 'NewSecret#2027' });
  assert.equal(reset.status, 200, reset.text.slice(0, 300));
  const oldLogin = await api('POST', '/auth/login', { identifier: 'alice@example.com', password: 'Sup3rSecret!' });
  assert.equal(oldLogin.status, 401, 'old password no longer works');
  const newLogin = await login('alice@example.com', 'NewSecret#2027');
  state.aliceCookie = newLogin.cookie;

  // Logout invalidates session
  const logout = await api('POST', '/auth/logout', {}, state.aliceCookie);
  assert.equal(logout.status, 200);
  const afterLogout = await api('GET', '/auth/me', undefined, state.aliceCookie);
  assert.ok(afterLogout.status === 401 || !afterLogout.json?.user, 'session destroyed after logout');
});
