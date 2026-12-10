import { useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  ShoppingBag,
  ShoppingCart,
  BarChart3,
  MapPin,
  TrendingUp,
  Navigation,
  Menu,
  X,
  Sprout,
  LogOut,
  User,
  ChevronDown,
  Truck,
  Globe,
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useCart } from '../../context/CartContext';
import { useDeliveryLocation } from '../../context/LocationContext';
import { useLanguage } from '../../i18n';
import { stripDemoTag } from '../../lib/format';

const mainNav = [
  { to: '/mandi-prices', label: 'Mandi Prices', icon: BarChart3 },
  { to: '/commodities', label: 'Commodities', icon: TrendingUp },
  { to: '/marketplace', label: 'Marketplace', icon: ShoppingBag },
  { to: '/mandi-map', label: 'Market Map', icon: MapPin },
  { to: '/mandi-map?tab=tracking', label: 'Track Orders', icon: Navigation },
];

export default function Navbar() {
  const { user, logout, isAuthenticated } = useAuth();
  const { itemCount, openCart } = useCart();
  const { activeAddress, openAddressModal } = useDeliveryLocation();
  const { lang, setLang } = useLanguage();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  const handleLogout = () => {
    logout();
    setUserMenuOpen(false);
    navigate('/');
  };

  const getDashboardPath = () => {
    if (!user) return '/login';
    if (user.role === 'FARMER') return '/farmer-dashboard';
    if (user.role === 'BUYER') return '/buyer-dashboard';
    if (user.role === 'ADMIN') return '/admin-dashboard';
    return '/';
  };

  const displayName = stripDemoTag(user?.name) || user?.name || '';
  const initial = (displayName[0] ?? 'U').toUpperCase();
  const canUseRiderPortal = isAuthenticated && user && (user.role === 'FARMER' || user.role === 'ADMIN');

  return (
    <nav className="bg-white border-b border-gray-200 sticky top-0 z-40">
      <div className="max-w-7xl mx-auto px-3 sm:px-5 lg:px-6 xl:px-8">
        <div className="flex items-center justify-between h-16 gap-2">
          {/* Logo + Location Pill */}
          <div className="flex items-center gap-2 min-w-0 shrink-0">
            <Link to="/" className="flex items-center gap-2 shrink-0">
              <div className="w-8 h-8 bg-green-700 rounded-lg flex items-center justify-center shrink-0">
                <Sprout className="w-5 h-5 text-white" />
              </div>
              <span className="text-base sm:text-lg font-bold text-green-800 whitespace-nowrap">
                KisanConnect
              </span>
            </Link>

            <button
              type="button"
              onClick={openAddressModal}
              data-testid="navbar-location-btn"
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 bg-[#F8F9F7] hover:border-green-600/40 text-xs text-gray-700 max-w-[145px] xl:max-w-[190px] shrink-0 transition-colors"
              title="Change delivery location"
            >
              <MapPin className="w-3.5 h-3.5 text-green-700 shrink-0" />
              <span className="truncate font-medium">
                {activeAddress
                  ? `${activeAddress.city || activeAddress.district} ${activeAddress.pincode || activeAddress.postalCode || ''}`
                  : 'Set delivery location'}
              </span>
            </button>
          </div>

          {/* Desktop Nav — strict single-line links with whitespace-nowrap shrink-0 */}
          <div className="hidden lg:flex items-center gap-0.5 xl:gap-1 shrink-0">
            {mainNav.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) =>
                  `inline-flex items-center gap-1.5 px-2.5 xl:px-3 py-2 rounded-lg text-xs xl:text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                    isActive
                      ? 'bg-green-50 text-green-700'
                      : 'text-gray-600 hover:text-green-700 hover:bg-gray-50'
                  }`
                }
              >
                <Icon className="w-3.5 h-3.5 xl:w-4 xl:h-4 shrink-0" />
                <span>{label}</span>
              </NavLink>
            ))}
          </div>

          {/* Right side (Desktop / Laptop) */}
          <div className="hidden lg:flex items-center gap-1.5 xl:gap-2 shrink-0">
            {/* Language Switcher */}
            <button
              type="button"
              onClick={() => setLang(lang === 'en' ? 'kn' : 'en')}
              aria-label="Toggle language"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-700 hover:bg-gray-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Globe className="w-3.5 h-3.5 text-green-700 shrink-0" />
              <span>{lang === 'en' ? 'ಕನ್ನಡ' : 'EN'}</span>
            </button>

            {/* Cart Drawer Trigger */}
            <button
              type="button"
              onClick={openCart}
              data-testid="navbar-cart-btn"
              aria-label="Open farm cart"
              className="relative inline-flex items-center gap-1.5 px-2.5 xl:px-3 py-1.5 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-xs font-semibold text-gray-800 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingCart className="w-4 h-4 text-green-700 shrink-0" />
              <span>Cart</span>
              {itemCount > 0 && (
                <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-green-700 text-white text-[10px] font-bold tabular-nums">
                  {itemCount}
                </span>
              )}
            </button>

            {isAuthenticated && user ? (
              <div className="relative shrink-0">
                <button
                  onClick={() => setUserMenuOpen(!userMenuOpen)}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs xl:text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors whitespace-nowrap"
                >
                  <div className="w-7 h-7 bg-green-100 rounded-full flex items-center justify-center shrink-0">
                    <span className="text-green-700 text-xs font-bold">{initial}</span>
                  </div>
                  <span className="max-w-[96px] xl:max-w-[125px] truncate">{displayName}</span>
                  <ChevronDown className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                </button>

                {userMenuOpen && (
                  <div className="absolute right-0 mt-1 w-52 bg-white rounded-xl border border-gray-200 shadow-lg py-1 z-50">
                    <div className="px-3 py-2 border-b border-gray-100">
                      <p className="text-xs text-gray-500">Signed in as</p>
                      <p className="text-sm font-medium text-gray-800 truncate">{user.email}</p>
                      <span className={`badge mt-1 ${user.role === 'FARMER' ? 'badge-green' : user.role === 'BUYER' ? 'badge-amber' : 'badge-blue'}`}>
                        {user.role}
                      </span>
                    </div>
                    <Link
                      to={getDashboardPath()}
                      onClick={() => setUserMenuOpen(false)}
                      className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                    >
                      <LayoutDashboard className="w-4 h-4" />
                      Dashboard
                    </Link>
                    {canUseRiderPortal && (
                      <Link
                        to="/rider"
                        onClick={() => setUserMenuOpen(false)}
                        className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                      >
                        <Truck className="w-4 h-4 text-green-700" />
                        Delivery & OTP Ops
                      </Link>
                    )}
                    <button
                      onClick={handleLogout}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-red-600 hover:bg-red-50"
                    >
                      <LogOut className="w-4 h-4" />
                      Sign out
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <>
                <Link to="/login" className="btn-ghost text-xs xl:text-sm whitespace-nowrap shrink-0">
                  Sign in
                </Link>
                <Link to="/register" className="btn-primary text-xs xl:text-sm whitespace-nowrap shrink-0">
                  Get started
                </Link>
              </>
            )}
          </div>

          {/* Mobile & Tablet compact controls (< 1024px) */}
          <div className="flex lg:hidden items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={openAddressModal}
              aria-label="Delivery location"
              className="sm:hidden p-2 rounded-lg text-green-700 hover:bg-green-50 shrink-0"
            >
              <MapPin className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={openCart}
              aria-label="Open cart"
              className="relative p-2 rounded-lg text-gray-700 hover:bg-gray-100 shrink-0"
            >
              <ShoppingCart className="w-4 h-4 text-green-700" />
              {itemCount > 0 && (
                <span className="absolute top-1 right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-green-700 text-white text-[9px] font-bold flex items-center justify-center tabular-nums">
                  {itemCount}
                </span>
              )}
            </button>
            {isAuthenticated && user ? (
              <Link
                to={getDashboardPath()}
                className="flex items-center gap-1 px-1.5 py-1 rounded-lg text-xs font-medium text-gray-700 hover:bg-gray-50 min-w-0"
              >
                <div className="w-6 h-6 bg-green-100 rounded-full flex items-center justify-center shrink-0">
                  <span className="text-green-700 text-[11px] font-bold">{initial}</span>
                </div>
                <span className="max-w-[80px] truncate hidden sm:inline">{displayName}</span>
              </Link>
            ) : (
              <Link to="/login" className="btn-ghost px-2 py-1.5 text-xs whitespace-nowrap shrink-0">
                Sign in
              </Link>
            )}
            <button
              type="button"
              aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileOpen}
              className="p-2 rounded-lg text-gray-600 hover:bg-gray-100 shrink-0"
              onClick={() => setMobileOpen(!mobileOpen)}
            >
              {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>

      {/* Mobile & Tablet menu drawer */}
      {mobileOpen && (
        <div className="lg:hidden border-t border-gray-200 bg-white pb-3">
          <div className="px-4 pt-2 space-y-1">
            <button
              type="button"
              onClick={() => {
                setMobileOpen(false);
                openAddressModal();
              }}
              className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg bg-[#F8F9F7] border border-gray-200 text-xs font-medium text-gray-800 mb-1"
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <MapPin className="w-4 h-4 text-green-700 shrink-0" />
                <span className="truncate">
                  {activeAddress
                    ? `Deliver to: ${activeAddress.city || activeAddress.district} (${activeAddress.pincode || activeAddress.postalCode || ''})`
                    : 'Set delivery location'}
                </span>
              </span>
              <span className="text-green-700 font-semibold shrink-0">Change</span>
            </button>

            {mainNav.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium ${
                    isActive ? 'bg-green-50 text-green-700' : 'text-gray-700'
                  }`
                }
              >
                <Icon className="w-4 h-4" />
                {label}
              </NavLink>
            ))}
          </div>

          <div className="px-4 pt-2 border-t border-gray-100 mt-2 space-y-1">
            <button
              type="button"
              onClick={() => setLang(lang === 'en' ? 'kn' : 'en')}
              className="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium text-gray-700"
            >
              <Globe className="w-4 h-4 text-green-700" />
              Language: {lang === 'en' ? 'English (Switch to ಕನ್ನಡ)' : 'ಕನ್ನಡ (Switch to English)'}
            </button>
            {isAuthenticated && user ? (
              <>
                <Link
                  to={getDashboardPath()}
                  onClick={() => setMobileOpen(false)}
                  className="flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium text-gray-700"
                >
                  <LayoutDashboard className="w-4 h-4" />
                  Dashboard
                </Link>
                {canUseRiderPortal && (
                  <Link
                    to="/rider"
                    onClick={() => setMobileOpen(false)}
                    className="flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium text-gray-700"
                  >
                    <Truck className="w-4 h-4 text-green-700" />
                    Delivery & OTP Ops
                  </Link>
                )}
                <button
                  onClick={() => {
                    handleLogout();
                    setMobileOpen(false);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium text-red-600"
                >
                  <LogOut className="w-4 h-4" />
                  Sign out
                </button>
              </>
            ) : (
              <>
                <Link
                  to="/login"
                  onClick={() => setMobileOpen(false)}
                  className="flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm text-gray-700"
                >
                  <User className="w-4 h-4" /> Sign in
                </Link>
                <Link
                  to="/register"
                  onClick={() => setMobileOpen(false)}
                  className="flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium bg-green-700 text-white"
                >
                  Get started
                </Link>
              </>
            )}
          </div>
        </div>
      )}

      {/* Close dropdown on outside click */}
      {userMenuOpen && (
        <div className="fixed inset-0 z-40" onClick={() => setUserMenuOpen(false)} />
      )}
    </nav>
  );
}
