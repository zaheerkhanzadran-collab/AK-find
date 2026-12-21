import { all, get, run, uid, now, parseJson, tx } from './db.js';
import { HttpError } from './util.js';

export function notify(userId, type, title, body = '', link = '') {
  if (!userId) return;
  run(
    'INSERT INTO notifications (id, user_id, type, title, body, link, read, created_at) VALUES (?,?,?,?,?,?,0,?)',
    [uid(), userId, type, title, body, link, now()],
  );
}

export function adminLog(adminId, action, targetType = '', targetId = '', details = {}, ip = '') {
  run(
    'INSERT INTO admin_audit_logs (id, admin_id, action, target_type, target_id, details, ip, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [uid(), adminId, action, targetType, String(targetId || ''), JSON.stringify(details || {}), ip, now()],
  );
}

/**
 * Grant or revoke a verification badge with a complete audit record.
 * Enforcement of "admin only" happens in the route layer before this runs.
 */
export function setBadge(userId, badgeType, grant, adminId, reason, ip = '') {
  if (!['blue', 'gold'].includes(badgeType)) throw new HttpError(400, 'Unknown badge type');
  if (!reason || !reason.trim()) throw new HttpError(400, 'A reason is required for every badge change');
  const target = get('SELECT id FROM profiles WHERE id = ?', [userId]);
  if (!target) throw new HttpError(404, 'User not found');
  return tx(() => {
    const current = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [userId]) || {
      blue: 0,
      gold: 0,
    };
    const before = badgeType === 'blue' ? Boolean(current.blue) : Boolean(current.gold);
    if (before === grant) {
      throw new HttpError(409, `User ${grant ? 'already has' : 'does not have'} ${badgeType} verified`);
    }
    const next = {
      blue: badgeType === 'blue' ? (grant ? 1 : 0) : current.blue,
      gold: badgeType === 'gold' ? (grant ? 1 : 0) : current.gold,
    };
    run(
      `INSERT INTO verification_badges (user_id, blue, gold, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET blue = excluded.blue, gold = excluded.gold, updated_at = excluded.updated_at`,
      [userId, next.blue, next.gold, now()],
    );
    run(
      `INSERT INTO badge_audit_logs (id, user_id, badge_type, admin_id, action, previous_status, new_status, reason, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        uid(),
        userId,
        badgeType,
        adminId,
        grant ? 'grant' : 'revoke',
        before ? 'granted' : 'none',
        grant ? 'granted' : 'none',
        reason.trim(),
        now(),
      ],
    );
    adminLog(
      adminId,
      grant ? 'badge.grant' : 'badge.revoke',
      'user',
      userId,
      { badge_type: badgeType, reason: reason.trim(), previous: before, next: grant },
      ip,
    );
    notify(
      userId,
      'account',
      grant
        ? `${badgeType === 'blue' ? 'Blue' : 'Gold'} Verified granted`
        : `${badgeType === 'blue' ? 'Blue' : 'Gold'} Verified removed`,
      grant
        ? `An administrator granted you ${badgeType === 'blue' ? 'Blue' : 'Gold'} Verified. Reason: ${reason.trim()}`
        : `An administrator removed your ${badgeType === 'blue' ? 'Blue' : 'Gold'} Verified badge. Reason: ${reason.trim()}`,
      '/settings',
    );
    return { blue: Boolean(next.blue), gold: Boolean(next.gold) };
  });
}

export function ratingSummary(targetType, targetId) {
  const rows = all(
    `SELECT rating, COUNT(*) AS c FROM reviews
     WHERE target_type = ? AND target_id = ? AND status = 'published' GROUP BY rating`,
    [targetType, targetId],
  );
  let count = 0;
  let total = 0;
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of rows) {
    const n = Number(r.c);
    distribution[r.rating] = n;
    count += n;
    total += n * Number(r.rating);
  }
  return {
    average: count ? Math.round((total / count) * 10) / 10 : null,
    count,
    distribution,
  };
}

export function serializeReview(row, users = {}) {
  if (!row) return null;
  const author = users[row.author_id] || get(
    'SELECT id, username, display_name, avatar_url FROM profiles WHERE id = ?',
    [row.author_id],
  );
  const badge = author ? get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [author.id]) : null;
  const photos = all('SELECT url FROM review_photos WHERE review_id = ?', [row.id]).map((p) => p.url);
  return {
    id: row.id,
    target_type: row.target_type,
    target_id: row.target_id,
    rating: row.rating,
    title: row.title,
    body: row.body,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    photos,
    author: author
      ? {
          id: author.id,
          username: author.username,
          display_name: author.display_name,
          avatar_url: author.avatar_url,
          blue_verified: Boolean(badge?.blue),
          gold_verified: Boolean(badge?.gold),
        }
      : null,
  };
}

export function serializeHotel(row, { rooms = null } = {}) {
  if (!row) return null;
  const rating = ratingSummary('hotel', row.id);
  const out = {
    ...row,
    photos: parseJson(row.photos, []),
    facilities: parseJson(row.facilities, []),
    featured: Boolean(row.featured),
    rating_average: rating.average,
    rating_count: rating.count,
    type: 'hotel',
  };
  if (rooms) out.rooms = rooms.map(serializeRoom);
  return out;
}

export function serializeRoom(row) {
  return { ...row, price: row.price === null ? null : Number(row.price) };
}

export function serializeRestaurant(row, { menus = null } = {}) {
  if (!row) return null;
  const rating = ratingSummary('restaurant', row.id);
  const out = {
    ...row,
    photos: parseJson(row.photos, []),
    featured: Boolean(row.featured),
    rating_average: rating.average,
    rating_count: rating.count,
    type: 'restaurant',
  };
  if (menus) out.menus = menus;
  return out;
}

export function serializeBusiness(row, { products = null } = {}) {
  if (!row) return null;
  const rating = ratingSummary('business', row.id);
  const out = {
    ...row,
    photos: parseJson(row.photos, []),
    featured: Boolean(row.featured),
    owner_verified: Boolean(row.owner_verified),
    rating_average: rating.average,
    rating_count: rating.count,
    type: 'business',
  };
  if (products) out.products = products;
  return out;
}

export function serializeMenuItem(row) {
  if (!row) return null;
  return { ...row, price: row.price === null || row.price === '' ? null : row.price };
}

export function serializeBusinessClaim(row) {
  if (!row) return null;
  return { ...row, claimant_id: row.user_id ?? row.claimant_id ?? null };
}

export function assertOwnerOrAdmin(user, row, ownerField = 'owner_id') {
  if (!user) throw new HttpError(401, 'Sign in required');
  if (user.is_founder) return true;
  if (row[ownerField] === user.id) return true;
  if (user.is_admin && (user.permissions.includes('hotels.manage') || user.permissions.includes('restaurants.manage') || user.permissions.includes('businesses.manage'))) return true;
  throw new HttpError(403, 'You do not own this listing');
}

export function trackRecent(userId, targetType, targetId, title, address, lat, lng) {
  if (!userId) return;
  run(
    `INSERT INTO recently_viewed (id, user_id, target_type, target_id, title, address, lat, lng, viewed_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET viewed_at = excluded.viewed_at, title = excluded.title, address = excluded.address`,
    [uid(), userId, targetType, targetId, title || '', address || '', lat ?? null, lng ?? null, now()],
  );
}
