import { useCallback, useEffect, useRef, useState } from 'react';
import { del, get, post } from './api.js';
import { useAuth } from './auth.jsx';
import { toast } from './ui.jsx';

/** Load favorites for the signed-in user and expose a toggle helper. */
export function useFavs() {
  const { user } = useAuth();
  const [favs, setFavs] = useState([]);

  const load = useCallback(async () => {
    if (!user) {
      setFavs([]);
      return;
    }
    try {
      const d = await get('/favorites');
      setFavs(d.favorites || []);
    } catch {
      /* keep previous */
    }
  }, [user]);

  useEffect(() => {
    load();
  }, [load]);

  const has = (type, id) => favs.some((f) => f.target_type === type && f.target_id === id);

  async function toggleFav(type, id, extra = {}) {
    if (!user) {
      toast('Sign in to save places to your favorites.', 'info');
      return;
    }
    const existing = favs.find((f) => f.target_type === type && f.target_id === id);
    try {
      if (existing) {
        await del(`/favorites/${existing.id}`);
        setFavs((prev) => prev.filter((f) => f.id !== existing.id));
        toast('Removed from favorites', 'ok');
      } else {
        const d = await post('/favorites', { target_type: type, target_id: id, ...extra });
        setFavs((prev) => [...prev.filter((f) => !(f.target_type === type && f.target_id === id)), d.favorite]);
        toast(d.already_saved ? 'Already in favorites' : 'Saved to favorites', 'ok');
      }
    } catch (e) {
      toast(e.message || 'Could not update favorites', 'error');
    }
  }

  return { favs, has, toggleFav, reload: load };
}

/** Small data-loading hook with loading/error state and a reload trigger. */
export function useAsync(fn, deps = []) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const seq = useRef(0);

  const run = useCallback(async () => {
    const my = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const d = await fn();
      if (my === seq.current) setData(d);
    } catch (e) {
      if (my === seq.current && e?.name !== 'AbortError') setError(e.message || 'Something went wrong');
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    run();
  }, [run]);

  return { data, loading, error, reload: run, setData };
}

export function qstr(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** Report a review / listing / user through the shared reports endpoint. */
export async function submitReport(payload) {
  return post('/reports', payload);
}

export function pretty(v) {
  return String(v ?? '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function errText(e) {
  return e?.message || 'Something went wrong. Please try again.';
}
