import { HttpError } from './util.js';

export const UA = 'AKFIND/1.0 (worldwide discovery; https://akfind.app)';

export function providerStatus() {
  return {
    googleMaps: Boolean(process.env.GOOGLE_MAPS_API_KEY),
    googleAuth: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    googleAnalytics: Boolean(process.env.GOOGLE_ANALYTICS_ID),
    email: Boolean(process.env.RESEND_API_KEY),
    supabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
    openstreetmap: true,
  };
}

/* ------------------------------------------------------------------- caching */

const cache = new Map();
const CACHE_TTL = 5 * 60_000;

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl = CACHE_TTL) {
  if (cache.size > 500) {
    for (const [k, v] of cache) if (v.expires < Date.now()) cache.delete(k);
  }
  cache.set(key, { value, expires: Date.now() + ttl });
  return value;
}

async function fetchJson(url, { headers = {}, timeout = 15000, method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new HttpError(502, `Upstream provider error (${res.status}): ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `Provider request failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------- Nominatim (geocoding) */

let nominatimChain = Promise.resolve();
let lastNominatimCall = 0;

function nominatimThrottle() {
  // Nominatim usage policy: max 1 request per second.
  nominatimChain = nominatimChain.then(async () => {
    const wait = Math.max(0, 1100 - (Date.now() - lastNominatimCall));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimCall = Date.now();
  });
  return nominatimChain;
}

const NOMINATIM = 'https://nominatim.openstreetmap.org';

const NOMINATIM_KIND = {
  country: 'country',
  state: 'city',
  city: 'city',
  town: 'city',
  village: 'city',
  municipality: 'city',
  county: 'city',
  administrative: 'city',
  houses: 'address',
  building: 'address',
  road: 'address',
  amenity: 'address',
  postcode: 'address',
};

export async function nominatimSearch(query, { limit = 10, countrycodes, viewbox } = {}) {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    addressdetails: '1',
    limit: String(limit),
    'accept-language': 'en',
  });
  if (countrycodes) params.set('countrycodes', countrycodes);
  if (viewbox) {
    params.set('viewbox', viewbox);
    params.set('bounded', '0');
  }
  const key = `nom:${params.toString()}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  await nominatimThrottle();
  const data = await fetchJson(`${NOMINATIM}/search?${params.toString()}`);
  const results = (Array.isArray(data) ? data : []).map((item) => {
    const a = item.address || {};
    const typeKind = NOMINATIM_KIND[item.type] || NOMINATIM_KIND[item.class] || null;
    return {
      id: `nom:${item.osm_type || 'p'}/${item.osm_id || item.place_id}`,
      source: 'openstreetmap',
      kind: typeKind || 'place',
      name: item.name || item.display_name.split(',')[0],
      category: item.type || item.class || '',
      address: item.display_name,
      city: a.city || a.town || a.village || a.county || '',
      country: a.country || '',
      country_code: (a.country_code || '').toUpperCase(),
      lat: Number(item.lat),
      lng: Number(item.lon),
      rating: null,
      rating_count: 0,
      phone: '',
      website: '',
      photo_url: '',
      opening_hours: '',
    };
  });
  return cacheSet(key, results);
}

export async function reverseGeocode(lat, lng) {
  const key = `rev:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  await nominatimThrottle();
  try {
    const data = await fetchJson(
      `${NOMINATIM}/reverse?lat=${lat}&lon=${lng}&format=jsonv2&addressdetails=1&accept-language=en`,
    );
    const value = {
      address: data.display_name || '',
      city: data.address?.city || data.address?.town || data.address?.village || '',
      country: data.address?.country || '',
      country_code: (data.address?.country_code || '').toUpperCase(),
    };
    return cacheSet(key, value, 30 * 60_000);
  } catch {
    return { address: '', city: '', country: '', country_code: '' };
  }
}

/* ----------------------------------------------------------- Overpass (POIs) */

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const CATEGORY_FILTERS = {
  hotel: '["tourism"~"^(hotel|guest_house|hostel|motel|resort|apartment)$"]',
  restaurant: '["amenity"~"^(restaurant|cafe|fast_food|food_court|bar|pub|ice_cream)$"]',
  shop: '["shop"]',
  airport: '["aeroway"~"^(aerodrome|terminal)$"]',
  attraction: '["tourism"~"^(attraction|museum|viewpoint|theme_park|zoo|gallery|aquarium|artwork)$"]',
  service: '["amenity"~"^(bank|hospital|clinic|pharmacy|post_office|fuel|police|library|place_of_worship)$"]',
  business: '["office"]',
  business2: '["craft"]',
  business3: '["industrial"]',
  city: '["place"~"^(city|town|village)$"]',
};

export function classifyTags(tags = {}) {
  const t = (v) => String(v || '').toLowerCase();
  if (t(tags.tourism) && /hotel|hostel|motel|guest_house|resort|apartment/.test(t(tags.tourism))) {
    return { kind: 'hotel', category: t(tags.tourism).replace('_', ' ') };
  }
  if (t(tags.aeroway) === 'aerodrome' || t(tags.aeroway) === 'terminal') {
    return { kind: 'airport', category: 'airport' };
  }
  if (/restaurant|cafe|fast_food|bar|pub|food_court|ice_cream/.test(t(tags.amenity))) {
    return { kind: 'restaurant', category: t(tags.amenity).replace('_', ' ') };
  }
  if (tags.shop) return { kind: 'shop', category: t(tags.shop).replace('_', ' ') };
  if (/attraction|museum|viewpoint|theme_park|zoo|gallery|aquarium/.test(t(tags.tourism))) {
    return { kind: 'attraction', category: t(tags.tourism).replace('_', ' ') };
  }
  if (tags.office || tags.craft || tags.industrial) {
    return { kind: 'business', category: t(tags.office || tags.craft || tags.industrial).replace('_', ' ') };
  }
  if (tags.amenity) return { kind: 'service', category: t(tags.amenity).replace('_', ' ') };
  if (tags.place && /city|town|village/.test(t(tags.place))) return { kind: 'city', category: t(tags.place) };
  return { kind: 'place', category: t(tags.tourism || tags.leisure || tags.amenity || 'place') };
}

function osmAddress(tags = {}) {
  const parts = [
    [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' '),
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'],
    tags['addr:state'],
    tags['addr:country'],
  ].filter(Boolean);
  return parts.join(', ');
}

function osmPhoto(tags = {}) {
  const image = tags.image || tags['image:url'];
  if (typeof image === 'string' && /^https?:\/\//.test(image)) return image;
  return '';
}

export async function overpassQuery(query) {
  const key = `ovp:${query}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  let lastError = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const data = await fetchJson(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
        timeout: 25000,
      });
      return cacheSet(key, data, 10 * 60_000);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new HttpError(502, 'OpenStreetMap data service is unavailable');
}

export async function overpassNearby({ lat, lng, radius = 4000, category = 'all', limit = 40 }) {
  const filters =
    category && CATEGORY_FILTERS[category]
      ? [CATEGORY_FILTERS[category]]
      : ['["tourism"]', '["amenity"]', '["shop"]', '["office"]', '["tourism"~"attraction"]'];
  const body = filters
    .map((f) => `nwr${f}(around:${Math.round(radius)},${lat},${lng});`)
    .join('\n  ');
  const query = `[out:json][timeout:25];\n(\n  ${body}\n);\nout center ${limit};`;
  const data = await overpassQuery(query);
  return (data.elements || [])
    .filter((el) => el.tags && el.tags.name)
    .map((el) => {
      const { kind, category: cat } = classifyTags(el.tags);
      const address = osmAddress(el.tags);
      return {
        id: `osm:${el.type}/${el.id}`,
        source: 'openstreetmap',
        kind,
        category: cat,
        name: el.tags.name,
        address,
        city: el.tags['addr:city'] || '',
        country: el.tags['addr:country'] || '',
        lat: el.lat ?? el.center?.lat ?? null,
        lng: el.lon ?? el.center?.lon ?? null,
        rating: null,
        rating_count: 0,
        phone: el.tags.phone || el.tags['contact:phone'] || '',
        website: el.tags.website || el.tags['contact:website'] || '',
        photo_url: osmPhoto(el.tags),
        opening_hours: el.tags.opening_hours || '',
      };
    })
    .filter((item) => item.lat !== null && item.lng !== null);
}

/* ------------------------------------------------------------ Google Places */

const GOOGLE_KIND_MAP = [
  ['hotel', /lodging|hotel|resort|hostel|motel/i],
  ['restaurant', /restaurant|cafe|bakery|bar|meal|food/i],
  ['airport', /airport/i],
  ['attraction', /tourist_attraction|museum|park|zoo|aquarium|landmark/i],
  ['shop', /store|shop|market|mall/i],
  ['service', /bank|hospital|pharmacy|post_office|gas_station|police|school|university/i],
  ['business', /finance|real_estate|lawyer|accounting|insurance|corporate|office/i],
];

function googleKind(types = []) {
  const joined = types.join(' ');
  for (const [kind, re] of GOOGLE_KIND_MAP) if (re.test(joined)) return kind;
  return 'place';
}

export function googlePlacesConfigured() {
  return Boolean(process.env.GOOGLE_MAPS_API_KEY);
}

export async function googleTextSearch({ query, lat, lng, radius = 10000, limit = 20, kind }) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new HttpError(503, 'GOOGLE_MAPS_API_KEY is not configured');
  const includedType = {
    hotel: 'lodging',
    restaurant: 'restaurant',
    attraction: 'tourist_attraction',
    airport: 'airport',
    shop: 'store',
    service: 'bank',
  }[kind];
  const body = {
    textQuery: query,
    pageSize: Math.min(20, limit),
    languageCode: 'en',
  };
  if (lat && lng) {
    body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: Math.min(50000, radius) } };
  }
  if (includedType) body.includedType = includedType;

  const data = await fetchJson('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask':
        'places.id,places.displayName,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.types,places.websiteUri,places.nationalPhoneNumber,places.photos,places.regularOpeningHours,places.primaryType,places.shortFormattedAddress',
    },
    body: JSON.stringify(body),
    timeout: 20000,
  });
  const places = data.places || [];
  return places.map((p) => {
    const photoName = p.photos?.[0]?.name || '';
    return {
      id: `google:${p.id}`,
      source: 'google',
      kind: googleKind(p.types || []),
      category: (p.primaryType || (p.types || [])[0] || '').replace(/_/g, ' '),
      name: p.displayName?.text || 'Unknown place',
      address: p.formattedAddress || p.shortFormattedAddress || '',
      city: '',
      country: '',
      lat: p.location?.latitude ?? null,
      lng: p.location?.longitude ?? null,
      rating: typeof p.rating === 'number' ? p.rating : null,
      rating_count: p.userRatingCount ?? 0,
      phone: p.nationalPhoneNumber || '',
      website: p.websiteUri || '',
      photo_url: photoName ? `/api/places/photo?ref=${encodeURIComponent(photoName)}` : '',
      opening_hours: (p.regularOpeningHours?.weekdayDescriptions || []).join(' · '),
    };
  });
}

export async function googlePlacePhoto(name) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) throw new HttpError(503, 'GOOGLE_MAPS_API_KEY is not configured');
  const url = `https://places.googleapis.com/v1/${name}/media?maxWidthPx=800&key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new HttpError(502, `Google photo request failed (${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { contentType: res.headers.get('content-type') || 'image/jpeg', buffer };
  } finally {
    clearTimeout(timer);
  }
}
