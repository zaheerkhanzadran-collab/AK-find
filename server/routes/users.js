import express from 'express';
import { all, get } from '../db.js';
import { wrap, notFound } from '../util.js';
import {
  serializeHotel,
  serializeRestaurant,
  serializeBusiness,
  serializeReview,
  ratingSummary,
} from '../helpers.js';

const router = express.Router();

router.get(
  '/:username',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM profiles WHERE username_lower = ?', [req.params.username.toLowerCase()]);
    if (!row) throw notFound('User not found');
    if (row.moderation_status === 'banned') throw notFound('User not found');
    const roles = all('SELECT role FROM user_roles WHERE user_id = ?', [row.id]).map((r) => r.role);
    const badge = get('SELECT blue, gold FROM verification_badges WHERE user_id = ?', [row.id]);
    const isFounder = roles.includes('founder');

    const hotels = all("SELECT * FROM hotels WHERE owner_id = ? AND status = 'approved' ORDER BY created_at DESC", [row.id]).map((h) =>
      serializeHotel(h),
    );
    const restaurants = all(
      "SELECT * FROM restaurants WHERE owner_id = ? AND status = 'approved' ORDER BY created_at DESC",
      [row.id],
    ).map((r) => serializeRestaurant(r));
    const businesses = all(
      "SELECT * FROM businesses WHERE owner_id = ? AND status = 'approved' ORDER BY created_at DESC",
      [row.id],
    ).map((b) => serializeBusiness(b));

    const reviewRows = all(
      "SELECT * FROM reviews WHERE author_id = ? AND status = 'published' ORDER BY created_at DESC LIMIT 30",
      [row.id],
    );

    res.json({
      profile: {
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
        blue_verified: Boolean(badge?.blue),
        gold_verified: Boolean(badge?.gold),
        is_founder: isFounder,
        is_admin: isFounder || roles.includes('admin'),
      },
      listings: {
        hotels,
        restaurants,
        businesses,
      },
      reviews: reviewRows.map((r) => serializeReview(r, { [row.id]: row })),
      stats: {
        listings: hotels.length + restaurants.length + businesses.length,
        reviews: reviewRows.length,
      },
    });
  }),
);

router.get(
  '/:username/reviews',
  wrap(async (req, res) => {
    const row = get('SELECT * FROM profiles WHERE username_lower = ?', [req.params.username.toLowerCase()]);
    if (!row) throw notFound('User not found');
    const reviews = all(
      "SELECT * FROM reviews WHERE author_id = ? AND status = 'published' ORDER BY created_at DESC",
      [row.id],
    ).map((r) => serializeReview(r, { [row.id]: row }));
    res.json({ reviews });
  }),
);

router.get(
  '/:username/rating',
  wrap(async (req, res) => {
    const row = get('SELECT id FROM profiles WHERE username_lower = ?', [req.params.username.toLowerCase()]);
    if (!row) throw notFound('User not found');
    res.json(ratingSummary('user', row.id));
  }),
);

export default router;
