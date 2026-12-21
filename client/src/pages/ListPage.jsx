import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { get } from '../api.js';
import { useAsync, useFavs, qstr } from '../hooks.js';
import { Empty, ListingCard, Loading, Pagination } from '../ui.jsx';
import Icon from '../icons.jsx';

const META = {
  hotel: {
    title: 'Hotels & Stays Worldwide',
    sub: 'Discover hotels, resorts and stays around the world. Booking requests are sent to the property — availability is confirmed by the property, not invented.',
    icon: 'bed',
    cta: 'List your hotel',
    empty: 'No hotels found yet.',
    placeholder: 'Search hotels by name, city or country',
  },
  restaurant: {
    title: 'Restaurants Worldwide',
    sub: 'Explore restaurants, menus, cuisines and reservation requests. A reservation is confirmed only when the restaurant confirms it.',
    icon: 'utensils',
    cta: 'List your restaurant',
    empty: 'No restaurants found yet.',
    placeholder: 'Search restaurants by name, cuisine, city or country',
  },
  business: {
    title: 'Businesses, Shops & Services',
    sub: 'Discover businesses, shops and services worldwide — or register your own business and claim an existing listing.',
    icon: 'store',
    cta: 'Register your business',
    empty: 'No businesses found yet.',
    placeholder: 'Search businesses by name, category, city or country',
  },
};

export default function ListPage({ type }) {
  const meta = META[type] || META.business;
  const plural = `${type}s`;
  const [sp, setSp] = useSearchParams();
  const q = sp.get('q') || '';
  const country = sp.get('country') || '';
  const city = sp.get('city') || '';
  const page = Math.max(1, Number(sp.get('page')) || 1);
  const limit = 12;

  const [filters, setFilters] = useState({ q, country, city });
  useEffect(() => {
    setFilters({ q, country, city });
  }, [q, country, city]);

  const { has, toggleFav } = useFavs();
  const { data, loading, error } = useAsync(
    () => get(`/${plural}${qstr({ q, country, city, page, limit })}`),
    [plural, q, country, city, page],
  );

  const items = data?.[plural] || [];
  const total = Number(data?.total || 0);
  const pages = Math.max(1, Math.ceil(total / limit));

  function apply(e) {
    e.preventDefault();
    const next = {};
    if (filters.q.trim()) next.q = filters.q.trim();
    if (filters.country.trim()) next.country = filters.country.trim();
    if (filters.city.trim()) next.city = filters.city.trim();
    setSp(next);
  }

  return (
    <div className="page">
      <div className="container stack" style={{ gap: '1.5rem' }}>
        <section className="section" style={{ marginTop: 0 }}>
          <div className="section-head">
            <div>
              <span className="eyebrow">
                <Icon name={meta.icon} size={14} /> AK FIND · {plural.toUpperCase()}
              </span>
              <h1>{meta.title}</h1>
              <p style={{ maxWidth: 720 }}>{meta.sub}</p>
            </div>
            <Link to={`/${plural}/new`} className="btn primary">
              <Icon name="plus" size={16} /> {meta.cta}
            </Link>
          </div>

          <form className="card pad" onSubmit={apply} style={{ marginTop: '1rem' }}>
            <div className="form-grid">
              <div className="field" style={{ gridColumn: 'span 2' }}>
                <label htmlFor="lp-q">Search</label>
                <input id="lp-q" className="input" placeholder={meta.placeholder} value={filters.q} onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} />
              </div>
              <div className="field">
                <label htmlFor="lp-city">City</label>
                <input id="lp-city" className="input" placeholder="e.g. Dubai" value={filters.city} onChange={(e) => setFilters((f) => ({ ...f, city: e.target.value }))} />
              </div>
              <div className="field">
                <label htmlFor="lp-country">Country</label>
                <input id="lp-country" className="input" placeholder="e.g. UAE" value={filters.country} onChange={(e) => setFilters((f) => ({ ...f, country: e.target.value }))} />
              </div>
            </div>
            <div className="row" style={{ gap: 8, marginTop: '0.8rem' }}>
              <button className="btn primary" type="submit">
                <Icon name="search" size={15} /> Search
              </button>
              <button type="button" className="btn ghost" onClick={() => { setFilters({ q: '', country: '', city: '' }); setSp({}); }}>
                Clear filters
              </button>
              <span className="muted" style={{ marginLeft: 'auto' }}>{loading ? 'Searching…' : `${total} result${total === 1 ? '' : 's'}`}</span>
            </div>
          </form>
        </section>

        {loading ? (
          <Loading label="Loading listings…" />
        ) : error ? (
          <div className="card pad">
            <p className="error" style={{ margin: 0 }}>{error}</p>
          </div>
        ) : !items.length ? (
          <Empty icon={meta.icon} title={meta.empty}>
            Try a different search, or <Link to={`/${plural}/new`}>{meta.cta.toLowerCase()}</Link>.
          </Empty>
        ) : (
          <>
            <div className="cards">
              {items.map((item) => (
                <ListingCard key={item.id} item={item} type={type} isFav={has(type, item.id)} onFav={(it, t) => toggleFav(t, it.id)} />
              ))}
            </div>
            <Pagination
              page={page}
              pages={pages}
              onChange={(p) => {
                const next = new URLSearchParams(sp);
                if (p > 1) next.set('page', String(p)); else next.delete('page');
                setSp(next);
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
