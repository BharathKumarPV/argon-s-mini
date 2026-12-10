import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Navigation, ChevronDown, ChevronUp, KeyRound } from 'lucide-react';
import { useOptionalAuth } from '../../hooks/useAuth';
import { ordersApi } from '../../api/orders';
import type { Order } from '../../types';

export default function ActiveOrderMiniBar() {
  const auth = useOptionalAuth();
  const isAuthenticated = auth?.isAuthenticated ?? false;
  const userRole = auth?.user?.role;

  const [activeOrder, setActiveOrder] = useState<Order | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!isAuthenticated || (userRole !== 'BUYER' && userRole !== 'FARMER')) {
      setActiveOrder(null);
      return;
    }

    let mounted = true;
    const fetchActive = () => {
      ordersApi
        .list({ limit: 5 })
        .then(({ data }) => {
          if (!mounted) return;
          const live = (data.data ?? []).find((o) =>
            ['ACCEPTED', 'PROCESSING', 'READY', 'OUT_FOR_DELIVERY'].includes(o.status)
          );
          setActiveOrder(live ?? null);
        })
        .catch(() => undefined);
    };

    fetchActive();
    const timer = setInterval(fetchActive, 20000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [isAuthenticated, userRole]);

  if (!activeOrder) return null;

  return (
    <div className="fixed bottom-16 md:bottom-4 right-3 left-3 md:left-auto md:w-96 z-30">
      <div className="rounded-2xl bg-[#14532D] text-white shadow-lg border border-white/15 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <Link
            to={`/orders/${activeOrder.id}/track`}
            className="flex items-center gap-2.5 min-w-0 flex-1"
          >
            <div className="w-8 h-8 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <Navigation className="w-4 h-4 text-amber-300" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold truncate">
                Order #{activeOrder.id.slice(-6)} · {activeOrder.status.replace(/_/g, ' ')}
              </p>
              {!collapsed && (
                <p className="text-[11px] text-green-200 truncate">
                  Tap for live rider map & delivery handoff OTP
                </p>
              )}
            </div>
          </Link>

          <div className="flex items-center gap-1.5 shrink-0">
            <Link
              to={`/orders/${activeOrder.id}/track`}
              className="px-2.5 py-1 rounded-lg bg-amber-400 text-[#14532D] text-xs font-bold inline-flex items-center gap-1"
            >
              <KeyRound className="w-3 h-3" /> Track
            </Link>
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              aria-label={collapsed ? 'Expand active order bar' : 'Collapse active order bar'}
              className="p-1 rounded-lg hover:bg-white/10"
            >
              {collapsed ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
