import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { AuthProvider } from './hooks/useAuth.tsx';
import { LanguageProvider } from './i18n';
import { LocationProvider } from './context/LocationContext';
import { CartProvider } from './context/CartContext';
import Navbar from './components/Layout/Navbar';
import Footer from './components/Layout/Footer';
import MobileBottomNav from './components/Layout/MobileBottomNav';
import AddressPickerModal from './components/Location/AddressPickerModal';
import CartDrawer from './components/Cart/CartDrawer';
import ActiveOrderMiniBar from './components/Orders/ActiveOrderMiniBar';
import ProtectedRoute from './components/Auth/ProtectedRoute';

import HomePage from './pages/HomePage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import MandiPricesPage from './pages/MandiPricesPage';
import MandiDetailPage from './pages/MandiDetailPage';
import CommoditiesPage from './pages/CommoditiesPage';
import CommodityDetailPage from './pages/CommodityDetailPage';
import MarketplacePage from './pages/MarketplacePage';
import ProductDetailPage from './pages/ProductDetailPage';
import FarmerPublicPage from './pages/FarmerPublicPage';
import PriceTrendsPage from './pages/PriceTrendsPage';
import MandiComparePage from './pages/MandiComparePage';
import MandiMapPage from './pages/MandiMapPage';
import FarmerDashboardPage from './pages/FarmerDashboardPage';
import BuyerDashboardPage from './pages/BuyerDashboardPage';
import AdminDashboardPage from './pages/AdminDashboardPage';
import OrderTrackingPage from './pages/OrderTrackingPage';
import CheckoutPage from './pages/CheckoutPage';
import RiderDashboardPage from './pages/RiderDashboardPage';
import PrivacyPolicyPage from './pages/PrivacyPolicyPage';
import TermsOfServicePage from './pages/TermsOfServicePage';
import NotFoundPage from './pages/NotFoundPage';

function Layout({ children }: { children: React.ReactNode }) {
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);

  useEffect(() => {
    const handleQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', handleQuotaExceeded);
  }, []);

  return (
    <div className="min-h-screen flex flex-col">
      {gmpQuotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      <Navbar />
      <main className="flex-1 pb-20 md:pb-0">{children}</main>
      <Footer />
      <ActiveOrderMiniBar />
      <MobileBottomNav />
      <AddressPickerModal />
      <CartDrawer />
    </div>
  );
}

export default function App() {
  return (
    <LanguageProvider>
      <AuthProvider>
        <LocationProvider>
          <CartProvider>
            <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
              <Layout>
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route path="/login" element={<LoginPage />} />
                  <Route path="/register" element={<RegisterPage />} />
                  <Route path="/mandi-prices" element={<MandiPricesPage />} />
                  <Route path="/mandi-prices/:id" element={<MandiDetailPage />} />
                  <Route path="/commodities" element={<CommoditiesPage />} />
                  <Route path="/commodities/:id" element={<CommodityDetailPage />} />
                  <Route path="/marketplace" element={<MarketplacePage />} />
                  <Route path="/marketplace/:id" element={<ProductDetailPage />} />
                  <Route path="/checkout" element={<CheckoutPage />} />
                  <Route path="/farmers/:id" element={<FarmerPublicPage />} />
                  <Route path="/price-trends" element={<PriceTrendsPage />} />
                  <Route path="/mandi-compare" element={<MandiComparePage />} />
                  <Route path="/mandi-map" element={<MandiMapPage />} />
                  <Route path="/privacy" element={<PrivacyPolicyPage />} />
                  <Route path="/terms" element={<TermsOfServicePage />} />
                  <Route
                    path="/orders/:id/track"
                    element={
                      <ProtectedRoute roles={['FARMER', 'BUYER', 'RIDER', 'ADMIN']}>
                        <OrderTrackingPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/rider"
                    element={
                      <ProtectedRoute roles={['FARMER', 'RIDER', 'ADMIN']}>
                        <RiderDashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/farmer-dashboard"
                    element={
                      <ProtectedRoute roles={['FARMER', 'ADMIN']}>
                        <FarmerDashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/buyer-dashboard"
                    element={
                      <ProtectedRoute roles={['BUYER', 'ADMIN']}>
                        <BuyerDashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/admin-dashboard"
                    element={
                      <ProtectedRoute roles={['ADMIN']}>
                        <AdminDashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="*" element={<NotFoundPage />} />
                </Routes>
              </Layout>
            </BrowserRouter>
          </CartProvider>
        </LocationProvider>
      </AuthProvider>
    </LanguageProvider>
  );
}
