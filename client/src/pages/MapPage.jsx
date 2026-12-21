import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { get } from '../api.js';
import { useAsync } from '../hooks.js';
import { Empty, Loading, Stars } from '../ui.jsx';
import Icon from '../icons.jsx';
import MapView from '../mapview.jsx';

const KIND_FILTERS = [
  { key: 'all', label: 'All places', icon: 'grid' },
  { key: 'hotel', label: 'Hotels', icon: 'bed' },
  { key: 'restaurant', label: 'Restaurants', icon: 'utensils' },
  { key: 'business', label: 'Businesses', icon: 'store' },
];

export default function MapPage() {
  const [kind, setKind] = useState('all');
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState(null);

  const { data, loading, error } = useAsync(async () => {
    const [h, r, b] = await Promise.all([
      get('/hotels?limit=60'),
      get('/restaurants?limit=60'),
      get('/businesses?limit=60'),
    ]);
    const all = [
      ...(h.hotels || []).map((x) => ({ ...x, kind: 'hotel' })),
      ...(r.restaurants || []).map((x) => ({ ...x, kind: 'restaurant' })),
      ...(b.businesses || []).map((x) => ({ ...x, kind: 'business' })),
    ];
    return all.filter((x) => x.lat !== null && x.lat !== undefined && x.lng !== null && x.lng !== undefined && Number.isFinite(Number(x.lat)) && Number.isFinite(Number(x.lng)));
  }, []);

  const all = data || [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((x) => {
      if (kind !== 'all' && x.kind !== kind) return false;
      if (!q) return true;
      return [x.name, x.city, x.country, x.address, x.category, x.cuisine].filter(Boolean).some((v) => String(v).toLowerCase().includes(q));
    });
  }, [all, kind, query]);

  const markers = useMemo(
    () =>
      filtered.map((x) => ({
        id: x.id,
        name: x.name,
        type: x.kind,
        lat: Number(x.lat),
        lng: Number(x.lng),
        subtitle: [x.city, x.country].filter(Boolean).join(', '),
        href: `/${x.kind}s/${x.id}`,
      })),
    [filtered],
  );

  return (
    <div className="page">
      <div className="container stack" style={{ gap: '1.2rem' }}>
        <section className="section" style={{ marginTop: 0 }}>
          <div className="section-head">
            <div>
              <span className="eyebrow">
                <Icon name="map" size={14} /> INTERACTIVE MAP
              </span>
              <h1>Explore the map</h1>
              <p style={{ maxWidth: 720 }}>
                Search mapped hotels, restaurants and businesses. Select a marker to see details and get directions.
              </p>
            </div>
          </div>
          <div className="card pad" style={{ marginTop: '1rem' }}>
            <div className="search-box">
              <div className="search-inner">
                <Icon name="search" className="search-icon" />
                <input
                  className="input"
                  placeholder="Search places on the map (name, city, country)"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search places on the map"
                />
              </div>
            </div>
            <div className="chips" style={{ marginTop: '0.8rem' }}>
              {KIND_FILTERS.map((f) => (
                <button key={f.key} type="button" className={`chip${kind === f.key ? ' active' : ''}`} onClick={() => setKind(f.key)}>
                  <Icon name={f.icon} size={13} /> {f.label}
                </button>
              ))}
              <span className="pill" style={{ marginLeft: 'auto' }}>
                {filtered.length} mapped place{filtered.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>
        </section>

        {loading ? (
          <Loading label="Loading map places…" />
        ) : error ? (
          <div className="card pad"><p className="error" style={{ margin: 0 }}>{error}</p></div>
        ) : (
          <div className="map-results grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) 320px', gap: '1rem' }}>
            <div>
              <MapView items={markers} activeId={activeId} onSelect={(it) => setActiveId(it.id)} height={520} />
            </div>
            <div className="stack" style={{ gap: '0.6rem', maxHeight: 520, overflowY: 'auto' }}>
              {!filtered.length ? (
                <Empty icon="mapPin" title="No mapped places match">
                  {all.length ? 'Try another search or filter.' : 'Listings with a map location will appear here once added.'}
                </Empty>
              ) : (
                filtered.map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    onClick={() => setActiveId(x.id)}
                    className="card pad hover"
                    style={{ textAlign: 'left', cursor: 'pointer', borderColor: activeId === x.id ? 'var(--border-strong)' : undefined }}
                  >
                    <div className="row between" style={{ gap: 8 }}>
                      <strong>{x.name}</strong>
                      <span className="pill">{x.kind}</span>
                    </div>
                    <div className="listing-meta" style={{ marginTop: 4 }}>
                      <Icon name="mapPin" size={13} /> {[x.city, x.country].filter(Boolean).join(', ') || x.address || 'Worldwide'}
                    </div>
                    <div className="row between" style={{ marginTop: 8 }}>
                      {Number(x.rating_average) > 0 ? <Stars value={Number(x.rating_average)} count={x.rating_count} showValue /> : <span className="muted" style={{ fontSize: '0.76rem' }}>No reviews yet</span>}
                      <Link to={`/${x.kind}s/${x.id}`} className="btn sm ghost" onClick={(e) => e.stopPropagation()}>
                        View <Icon name="arrowRight" size={12} />
                      </Link>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        <p className="hint">
          <Icon name="info" size={13} /> Map tiles © OpenStreetMap contributors. Directions open in your preferred maps app from each listing page.
        </p>
      </div>
    </div>
  );
}
