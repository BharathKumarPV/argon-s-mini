import { lazy, Suspense, useEffect, useState } from 'react';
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

const LoginPage = lazy(() => import('./pages/LoginPage'));
const RegisterPage = lazy(() => import('./pages/RegisterPage'));
const MandiPricesPage = lazy(() => import('./pages/MandiPricesPage'));
const MandiDetailPage = lazy(() => import('./pages/MandiDetailPage'));
const CommoditiesPage = lazy(() => import('./pages/CommoditiesPage'));
const CommodityDetailPage = lazy(() => import('./pages/CommodityDetailPage'));
const MarketplacePage = lazy(() => import('./pages/MarketplacePage'));
const ProductDetailPage = lazy(() => import('./pages/ProductDetailPage'));
const FarmerPublicPage = lazy(() => import('./pages/FarmerPublicPage'));
const PriceTrendsPage = lazy(() => import('./pages/PriceTrendsPage'));
const MandiComparePage = lazy(() => import('./pages/MandiComparePage'));
const MandiMapPage = lazy(() => import('./pages/MandiMapPage'));
const FarmerDashboardPage = lazy(() => import('./pages/FarmerDashboardPage'));
const BuyerDashboardPage = lazy(() => import('./pages/BuyerDashboardPage'));
const AdminDashboardPage = lazy(() => import('./pages/AdminDashboardPage'));
const OrderTrackingPage = lazy(() => import('./pages/OrderTrackingPage'));
const CheckoutPage = lazy(() => import('./pages/CheckoutPage'));
const RiderDashboardPage = lazy(() => import('./pages/RiderDashboardPage'));
const PrivacyPolicyPage = lazy(() => import('./pages/PrivacyPolicyPage'));
const TermsOfServicePage = lazy(() => import('./pages/TermsOfServicePage'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'));

function PageFallback() {
  return (
    <div className="max-w-7xl mx-auto px-4 py-12 flex items-center justify-center min-h-[50vh]">
      <div className="flex flex-col items-center gap-3 text-gray-500">
        <div className="w-8 h-8 border-2 border-primary-600 border-t-transparent rounded-full animate-spin" />
        <span className="text-sm font-medium">Loading...</span>
      </div>
    </div>
  );
}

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
                <Suspense fallback={<PageFallback />}>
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
                </Suspense>
              </Layout>
            </BrowserRouter>
          </CartProvider>
        </LocationProvider>
      </AuthProvider>
    </LanguageProvider>
  );
}
