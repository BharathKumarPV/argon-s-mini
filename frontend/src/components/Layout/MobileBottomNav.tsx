import { NavLink } from 'react-router-dom';
import { Home, ShoppingBag, BarChart3, Navigation, User, ShoppingCart } from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useCart } from '../../context/CartContext';
import { useLanguage } from '../../i18n';

export default function MobileBottomNav() {
  const { user, isAuthenticated } = useAuth();
  const { itemCount, openCart } = useCart();
  const { t } = useLanguage();

  const accountPath = !isAuthenticated
    ? '/login'
    : user?.role === 'FARMER'
      ? '/farmer-dashboard'
      : user?.role === 'RIDER'
        ? '/rider'
        : user?.role === 'ADMIN'
          ? '/admin-dashboard'
          : '/buyer-dashboard';

  return (
    <nav
      aria-label="Mobile primary navigation"
      className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-white/95 backdrop-blur-md border-t border-gray-200 pb-safe"
    >
      <div className="grid grid-cols-5 h-16">
        <NavLink
          to="/"
          end
          className={({ isActive }) =>
            `flex flex-col items-center justify-center gap-0.5 min-h-[44px] text-[11px] font-medium ${
              isActive ? 'text-[#15803D]' : 'text-gray-600'
            }`
          }
        >
          <Home className="w-5 h-5" />
          <span>{t('nav.home', 'Home')}</span>
        </NavLink>

        <NavLink
          to="/marketplace"
          className={({ isActive }) =>
            `flex flex-col items-center justify-center gap-0.5 min-h-[44px] text-[11px] font-medium ${
              isActive ? 'text-[#15803D]' : 'text-gray-600'
            }`
          }
        >
          <ShoppingBag className="w-5 h-5" />
          <span>{t('nav.marketplace', 'Shop')}</span>
        </NavLink>

        <button
          type="button"
          onClick={openCart}
          className="relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] text-[11px] font-medium text-gray-700"
        >
          <div className="relative">
            <ShoppingCart className="w-5 h-5 text-[#15803D]" />
            {itemCount > 0 && (
              <span className="absolute -top-1.5 -right-2.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#15803D] text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                {itemCount}
              </span>
            )}
          </div>
          <span>{t('nav.cart', 'Cart')}</span>
        </button>

        <NavLink
          to="/mandi-prices"
          className={({ isActive }) =>
            `flex flex-col items-center justify-center gap-0.5 min-h-[44px] text-[11px] font-medium ${
              isActive ? 'text-[#15803D]' : 'text-gray-600'
            }`
          }
        >
          <BarChart3 className="w-5 h-5" />
          <span>Mandis</span>
        </NavLink>

        <NavLink
          to={accountPath}
          className={({ isActive }) =>
            `flex flex-col items-center justify-center gap-0.5 min-h-[44px] text-[11px] font-medium ${
              isActive ? 'text-[#15803D]' : 'text-gray-600'
            }`
          }
        >
          {user?.role === 'RIDER' ? <Navigation className="w-5 h-5" /> : <User className="w-5 h-5" />}
          <span>{isAuthenticated ? t('nav.account', 'Account') : 'Sign in'}</span>
        </NavLink>
      </div>
    </nav>
  );
}
