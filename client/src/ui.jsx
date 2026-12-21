import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { uploadImage } from './api.js';

/* ------------------------------ toasts ------------------------------ */
const toastListeners = new Set();
let toastSeq = 0;
export function toast(message, type = 'info') {
  if (!message) return;
  const item = { id: ++toastSeq, message: String(message), type };
  toastListeners.forEach((fn) => fn({ kind: 'add', item }));
  setTimeout(() => toastListeners.forEach((fn) => fn({ kind: 'remove', id: item.id })), type === 'error' ? 5600 : 3800);
}
export function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    const fn = (ev) => setItems((prev) => (ev.kind === 'add' ? [...prev.slice(-3), ev.item] : prev.filter((x) => x.id !== ev.id)));
    toastListeners.add(fn);
    return () => toastListeners.delete(fn);
  }, []);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.type}`}>
          <Icon name={t.type === 'error' ? 'info' : t.type === 'ok' ? 'check' : 'spark'} size={16} />
          <span>{t.message}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------ brand ------------------------------ */
export function BrandMark() {
  return (
    <span className="brand-mark">
      <svg viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="10.5" cy="10.5" r="6.6" />
        <path d="M15.6 15.6 21 21" />
        <path d="M8 13.2l2.5-5.2 2.5 5.2M9 11.6h3.2" strokeWidth="1.9" />
      </svg>
    </span>
  );
}
export function Logo({ to = '/', sub = true }) {
  const inner = (
    <>
      <BrandMark />
      <span className="brand-name">
        AK <span>FIND</span>
        {sub && <span className="brand-sub">AK GROUP</span>}
      </span>
    </>
  );
  return to ? (
    <Link to={to} className="brand" aria-label="AK FIND home">
      {inner}
    </Link>
  ) : (
    <span className="brand">{inner}</span>
  );
}

/* ------------------------------ basic ui ------------------------------ */
export function Spinner({ large }) {
  return <span className={`spinner${large ? ' lg' : ''}`} aria-label="Loading" />;
}
export function Loading({ label = 'Loading…' }) {
  return (
    <div className="loading-block">
      <Spinner /> <span>{label}</span>
    </div>
  );
}
export function Empty({ icon = 'compass', title, children }) {
  return (
    <div className="empty">
      <div className="eicon">
        <Icon name={icon} />
      </div>
      {title && <h3>{title}</h3>}
      {children && <p>{children}</p>}
    </div>
  );
}

export function Avatar({ user, src, size = 'md', alt }) {
  const url = src || user?.avatar_url;
  const label = user?.display_name || user?.username || 'User';
  const initials = label.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase();
  return (
    <span className={`avatar ${size}`}>
      {url ? <img src={url} alt={alt || label} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : initials || <Icon name="user" size={16} />}
    </span>
  );
}

export function Stars({ value = 0, count, showValue }) {
  const v = Number(value) || 0;
  const rounded = Math.round(v);
  return (
    <span className="stars" title={`${v.toFixed(1)} out of 5`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <Icon key={i} name="star" filled={i <= rounded} className={i <= rounded ? 'on' : ''} />
      ))}
      {showValue && v > 0 && <span style={{ marginLeft: 3 }}>{v.toFixed(1)}</span>}
      {count !== undefined && count !== null && <span style={{ marginLeft: 3 }}>({count})</span>}
    </span>
  );
}

export function Badges({ user, compact }) {
  if (!user) return null;
  const out = [];
  if (user.is_founder) {
    out.push(
      <span key="f" className="vbadge founder" title="Gold Verified Founder — founder of AK GROUP">
        <Icon name="crown" /> {compact ? 'FOUNDER' : 'GOLD VERIFIED FOUNDER'}
      </span>,
    );
  }
  if (user.is_admin && !user.is_founder) {
    out.push(
      <span key="a" className="vbadge admin" title="Administrator verified by the Founder">
        <Icon name="shield" /> {compact ? 'ADMIN' : 'BLUE + GOLD ADMIN VERIFIED'}
      </span>,
    );
  }
  if (user.blue_verified && !user.is_founder && !user.is_admin) {
    out.push(
      <span key="b" className="vbadge blue" title="Blue Verified — granted by an authorised AK FIND administrator">
        <Icon name="check" /> Blue Verified
      </span>,
    );
  }
  if (user.gold_verified) {
    out.push(
      <span key="g" className="vbadge gold" title="Gold Verified — granted by an authorised AK FIND administrator">
        <Icon name="check" /> Gold Verified
      </span>,
    );
  }
  if (user.email_verified && !out.length && !compact) {
    out.push(
      <span key="e" className="vbadge status approved" title="Email address verified">
        <Icon name="mail" /> Email verified
      </span>,
    );
  }
  return <>{out}</>;
}

export function Modal({ open, onClose, title, children, footer }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className="modal" role="dialog" aria-modal="true">
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        {children}
        {footer && <div className="row" style={{ justifyContent: 'flex-end', marginTop: '1rem' }}>{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs({ tabs, value, onChange }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => {
        const key = typeof t === 'string' ? t : t.key;
        const label = typeof t === 'string' ? t : t.label;
        return (
          <button key={key} role="tab" aria-selected={value === key} className={value === key ? 'active' : ''} onClick={() => onChange(key)}>
            {label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------ image upload ------------------------------ */
export function ImageUploader({ value = [], onChange, max = 8, compact }) {
  const inputRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const list = Array.isArray(value) ? value : value ? [value] : [];
  async function onFiles(e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    setBusy(true);
    const added = [];
    for (const f of files.slice(0, Math.max(0, max - list.length))) {
      try {
        added.push(await uploadImage(f));
      } catch (err) {
        toast(err.message, 'error');
      }
    }
    setBusy(false);
    if (added.length) onChange([...list, ...added].slice(0, max));
  }
  return (
    <div>
      <div className="upload-zone" onClick={() => inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && inputRef.current?.click()}>
        {busy ? (
          <span className="row" style={{ justifyContent: 'center' }}>
            <Spinner /> Uploading…
          </span>
        ) : (
          <span className="row" style={{ justifyContent: 'center' }}>
            <Icon name="upload" size={16} /> {compact ? 'Upload photo' : `Upload photos (up to ${max})`}
          </span>
        )}
      </div>
      <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={onFiles} />
      {!!list.length && (
        <div className="upload-preview">
          {list.map((url, i) => (
            <div key={url + i} style={{ position: 'relative' }}>
              <img src={url} alt={`Upload ${i + 1}`} />
              <button
                type="button"
                onClick={() => onChange(list.filter((_, idx) => idx !== i))}
                aria-label="Remove image"
                style={{ position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: '50%', border: 'none', background: '#f87171', color: '#fff', cursor: 'pointer', display: 'grid', placeItems: 'center' }}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ listing card ------------------------------ */
export const TYPE_META = {
  hotel: { icon: 'bed', label: 'Hotel', path: '/hotels', priceUnit: '/night' },
  restaurant: { icon: 'utensils', label: 'Restaurant', path: '/restaurants', priceUnit: '' },
  business: { icon: 'store', label: 'Business', path: '/businesses', priceUnit: '' },
  place: { icon: 'mapPin', label: 'Place', path: '', priceUnit: '' },
};

export function photoOf(item) {
  if (!item) return '';
  if (Array.isArray(item.photos) && item.photos.length) return item.photos[0];
  return item.cover_url || item.logo_url || '';
}

export function ListingCard({ item, type, isFav, onFav, extra }) {
  if (!item) return null;
  const t = type || item.type || item.kind || 'business';
  const meta = TYPE_META[t] || TYPE_META.business;
  const href = meta.path ? `${meta.path}/${item.id}` : '#';
  const photo = photoOf(item);
  const loc = [item.city, item.country].filter(Boolean).join(', ');
  const rating = Number(item.rating_average ?? item.rating ?? 0);
  const price = item.price_from ?? item.price ?? null;
  return (
    <div className="card hover listing-card">
      <div className="listing-media-wrap" style={{ position: 'relative' }}>
        <Link to={href} className="listing-media" aria-label={item.name}>
          {photo ? <img src={photo} alt={item.name} loading="lazy" /> : <div className="placeholder"><Icon name={meta.icon} /></div>}
          <span className="tag"><Icon name={meta.icon} size={12} /> {item.cuisine || item.category || meta.label}</span>
        </Link>
        {onFav && (
          <button
            type="button"
            className={`fav-btn${isFav ? ' on' : ''}`}
            onClick={(e) => {
              e.preventDefault();
              onFav(item, t);
            }}
            aria-label={isFav ? 'Remove from favorites' : 'Save to favorites'}
            title={isFav ? 'Saved' : 'Save to favorites'}
          >
            <Icon name="heart" filled={isFav} />
          </button>
        )}
      </div>
      <Link to={href} className="listing-body">
        <h3>{item.name}</h3>
        <div className="listing-meta">
          <Icon name="mapPin" /> <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.address && !loc ? item.address : loc || item.address || 'Worldwide'}</span>
        </div>
        <div className="listing-foot">
          {rating > 0 ? <Stars value={rating} count={item.rating_count} showValue /> : <span className="muted" style={{ fontSize: '0.76rem' }}>No reviews yet</span>}
          {price !== null && price !== undefined && price !== '' ? (
            <span className="price">
              {item.currency || '$'}
              {Number(price).toLocaleString()} <small>{meta.priceUnit}</small>
            </span>
          ) : null}
        </div>
        {extra}
      </Link>
    </div>
  );
}

export function Pagination({ page, pages, onChange }) {
  if (!pages || pages <= 1) return null;
  return (
    <div className="row" style={{ justifyContent: 'center', marginTop: '1.4rem' }}>
      <button className="btn sm" disabled={page <= 1} onClick={() => onChange(page - 1)}>
        <Icon name="chevronLeft" size={14} /> Prev
      </button>
      <span className="pill">
        Page {page} of {pages}
      </span>
      <button className="btn sm" disabled={page >= pages} onClick={() => onChange(page + 1)}>
        Next <Icon name="chevronRight" size={14} />
      </button>
    </div>
  );
}

export function StatusPill({ status }) {
  if (!status) return null;
  return <span className={`vbadge status ${status}`}>{status}</span>;
}

export function SectionHead({ title, link, linkLabel = 'View all', sub }) {
  return (
    <div className="section-head">
      <div>
        <h2>{title}</h2>
        {sub && <p style={{ margin: '0.2rem 0 0', fontSize: '0.86rem' }}>{sub}</p>}
      </div>
      {link && (
        <Link to={link}>
          {linkLabel} <Icon name="arrowRight" size={13} style={{ verticalAlign: 'middle' }} />
        </Link>
      )}
    </div>
  );
}
