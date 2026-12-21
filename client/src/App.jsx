import { useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth.jsx';
import { Avatar, Logo, Spinner } from './ui.jsx';
import Icon from './icons.jsx';
import Home from './pages/Home.jsx';
import Search from './pages/Search.jsx';
import MapPage from './pages/MapPage.jsx';
import ListPage from './pages/ListPage.jsx';
import HotelDetail from './pages/HotelDetail.jsx';
import RestaurantDetail from './pages/RestaurantDetail.jsx';
import BusinessDetail from './pages/BusinessDetail.jsx';
import ListingForm from './pages/ListingForm.jsx';
import Favorites from './pages/Favorites.jsx';
import Account from './pages/Account.jsx';
import Notifications from './pages/Notifications.jsx';
import PublicProfile from './pages/PublicProfile.jsx';
import Admin from './pages/Admin.jsx';
import { AuthPage, ForgotPage, ResetPage, VerifyPage } from './pages/Auth.jsx';
import NotFound from './pages/NotFound.jsx';

const DESKTOP_NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/search', label: 'Discover' },
  { to: '/hotels', label: 'Hotels' },
  { to: '/restaurants', label: 'Restaurants' },
  { to: '/businesses', label: 'Businesses' },
  { to: '/map', label: 'Map' },
  { to: '/favorites', label: 'Favorites' },
];

function ScrollTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  }, [pathname]);
  return null;
}

function RequireAuth({ children }) {
  const { user, ready } = useAuth();
  const location = useLocation();
  if (!ready) return <div className="page container"><div className="loading-block"><Spinner /> Loading…</div></div>;
  if (!user) return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  return children;
}

function RequireAdmin({ children }) {
  const { user, ready, isAdmin } = useAuth();
  if (!ready) return <div className="page container"><div className="loading-block"><Spinner /> Loading…</div></div>;
  if (!user) return <Navigate to="/login" state={{ from: '/admin' }} replace />;
  if (!isAdmin) return <Navigate to="/" replace />;
  return children;
}

function Layout() {
  const { user, ready, unread, isAdmin, logout } = useAuth();
  const location = useLocation();
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'dark');
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('akfind-theme', theme);
    } catch {
      /* private mode */
    }
  }, [theme]);

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  if (!ready) {
    return (
      <div className="splash" role="status" aria-live="polite">
        <div className="splash-inner">
          <Logo to={null} />
          <Spinner large />
          <p className="tagline">DISCOVER EVERYTHING. EVERYWHERE.</p>
        </div>
      </div>
    );
  }

  const inAdmin = location.pathname.startsWith('/admin');

  return (
    <div className="app">
      <ScrollTop />
      <header className="topbar">
        <div className="container row between" style={{ height: 'var(--header-h)' }}>
          <Logo />
          <nav className="nav-links" aria-label="Primary">
            {DESKTOP_NAV.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => (isActive ? 'active' : '')}>
                {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="nav-actions">
            <Link to="/search" className="icon-btn" aria-label="Search" title="Search">
              <Icon name="search" />
            </Link>
            <Link to="/notifications" className="icon-btn" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} title="Notifications" style={{ position: 'relative' }}>
              <Icon name="bell" />
              {unread > 0 && (
                <span className="dot" style={{ position: 'absolute', top: 2, right: 2, minWidth: 16, height: 16, padding: '0 3px', borderRadius: 9, background: 'var(--danger)', color: '#fff', fontSize: 10, fontWeight: 700, display: 'grid', placeItems: 'center' }}>
                  {unread > 9 ? '9+' : unread}
                </span>
              )}
            </Link>
            <button type="button" className="icon-btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`} title="Toggle theme">
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
            {isAdmin && (
              <Link to="/admin" className="btn sm ghost hide-mobile" title="Admin dashboard">
                <Icon name="shield" size={14} /> Admin
              </Link>
            )}
            {user ? (
              <Link to="/account" className="row" style={{ gap: 8, textDecoration: 'none', color: 'inherit' }} title="Account settings">
                <Avatar user={user} size="sm" />
              </Link>
            ) : (
              <Link to="/login" className="btn sm primary">
                <Icon name="user" size={14} /> <span className="hide-mobile">Sign in</span>
              </Link>
            )}
            <button type="button" className="icon-btn only-mobile" onClick={() => setMenuOpen((v) => !v)} aria-label="Menu" aria-expanded={menuOpen}>
              <Icon name={menuOpen ? 'x' : 'menu'} />
            </button>
          </div>
        </div>
        {menuOpen && (
          <div className="container only-mobile" style={{ paddingBottom: 12 }}>
            <div className="card pad stack" style={{ gap: 4 }}>
              {DESKTOP_NAV.map((n) => (
                <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => (isActive ? 'btn sm ghost active' : 'btn sm ghost')} style={{ justifyContent: 'flex-start' }}>
                  {n.label}
                </NavLink>
              ))}
              {isAdmin && (
                <Link to="/admin" className="btn sm ghost" style={{ justifyContent: 'flex-start' }}>
                  Admin dashboard
                </Link>
              )}
              {user && (
                <>
                  <Link to="/account" className="btn sm ghost" style={{ justifyContent: 'flex-start' }}>
                    Account settings
                  </Link>
                  <button type="button" className="btn sm ghost" style={{ justifyContent: 'flex-start' }} onClick={() => logout()}>
                    Sign out
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </header>

      <main className={inAdmin ? 'admin-page' : 'page'}>
        <Outlet />
      </main>

      {!inAdmin && (
        <footer className="footer">
          <div className="container">
            <div className="footer-grid">
              <div>
                <Logo />
                <p style={{ marginTop: 12, maxWidth: 320 }}>Discover hotels, restaurants, businesses, destinations, shops, and services worldwide.</p>
                <p className="tagline" style={{ marginTop: 8 }}>DISCOVER EVERYTHING. EVERYWHERE.</p>
              </div>
              <div>
                <h4>Discover</h4>
                <Link to="/search">Worldwide search</Link>
                <Link to="/hotels">Hotels & stays</Link>
                <Link to="/restaurants">Restaurants</Link>
                <Link to="/businesses">Businesses & shops</Link>
                <Link to="/map">Interactive map</Link>
              </div>
              <div>
                <h4>Account</h4>
                <Link to="/favorites">Favorites</Link>
                <Link to="/notifications">Notifications</Link>
                <Link to="/account">Account settings</Link>
                <Link to="/hotels/new">List your hotel</Link>
                <Link to="/businesses/new">Register a business</Link>
              </div>
              <div>
                <h4>AK GROUP</h4>
                <p style={{ margin: 0 }}>Founded by Zaheer Khan Zadran.</p>
                <p style={{ margin: '6px 0 0' }}>Official Founder: <Link to="/u/ZaheerK">ZaheerK</Link></p>
                <p style={{ margin: '6px 0 0' }}>
                  <Link to="/u/ZaheerK">Founder profile</Link>
                </p>
              </div>
            </div>
            <div className="footer-bottom">
              <span>© 2026 AK FIND. All Rights Reserved.</span>
              <span>A Product of AK GROUP. Founded by Zaheer Khan Zadran.</span>
            </div>
          </div>
        </footer>
      )}

      <nav className="bottomnav only-mobile" aria-label="Mobile navigation">
        <div className="bottomnav-inner">
          <NavLink to="/" end className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name="home" size={20} />
            <span>Home</span>
          </NavLink>
          <NavLink to="/search" className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name="search" size={20} />
            <span>Search</span>
          </NavLink>
          <NavLink to="/map" className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name="map" size={20} />
            <span>Map</span>
          </NavLink>
          <NavLink to="/favorites" className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name="heart" size={20} />
            <span>Favorites</span>
          </NavLink>
          <NavLink to={user ? '/account' : '/login'} className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon name="user" size={20} />
            <span>Profile</span>
          </NavLink>
        </div>
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="search" element={<Search />} />
        <Route path="discover" element={<Search />} />
        <Route path="map" element={<MapPage />} />
        <Route path="hotels" element={<ListPage type="hotel" />} />
        <Route path="restaurants" element={<ListPage type="restaurant" />} />
        <Route path="businesses" element={<ListPage type="business" />} />
        <Route path="hotels/new" element={<RequireAuth><ListingForm type="hotel" /></RequireAuth>} />
        <Route path="restaurants/new" element={<RequireAuth><ListingForm type="restaurant" /></RequireAuth>} />
        <Route path="businesses/new" element={<RequireAuth><ListingForm type="business" /></RequireAuth>} />
        <Route path="hotels/:id" element={<HotelDetail />} />
        <Route path="restaurants/:id" element={<RestaurantDetail />} />
        <Route path="businesses/:id" element={<BusinessDetail />} />
        <Route path="hotels/:id/edit" element={<RequireAuth><ListingForm type="hotel" /></RequireAuth>} />
        <Route path="restaurants/:id/edit" element={<RequireAuth><ListingForm type="restaurant" /></RequireAuth>} />
        <Route path="businesses/:id/edit" element={<RequireAuth><ListingForm type="business" /></RequireAuth>} />
        <Route path="favorites" element={<RequireAuth><Favorites /></RequireAuth>} />
        <Route path="notifications" element={<RequireAuth><Notifications /></RequireAuth>} />
        <Route path="account" element={<RequireAuth><Account /></RequireAuth>} />
        <Route path="u/:username" element={<PublicProfile />} />
        <Route path="login" element={<AuthPage mode="login" />} />
        <Route path="signup" element={<AuthPage mode="signup" />} />
        <Route path="forgot-password" element={<ForgotPage />} />
        <Route path="reset-password" element={<ResetPage />} />
        <Route path="verify-email" element={<VerifyPage />} />
        <Route path="admin" element={<RequireAdmin><Admin /></RequireAdmin>} />
        <Route path="admin/:tab" element={<RequireAdmin><Admin /></RequireAdmin>} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
