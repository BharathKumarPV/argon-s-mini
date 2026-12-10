import { describe, it, expect, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithRouter } from './render';
import ProductCard from '../components/Marketplace/ProductCard';
import MobileBottomNav from '../components/Layout/MobileBottomNav';
import LoginPage from '../pages/LoginPage';
import { CartProvider } from '../context/CartContext';
import { LocationProvider } from '../context/LocationContext';
import { LanguageProvider } from '../i18n';
import CartDrawer from '../components/Cart/CartDrawer';
import type { Product } from '../types';

const mockProduct: Product = {
  id: 'prod-tomato-1',
  farmerId: 'farmer-1',
  commodityId: 'comm-1',
  title: 'Fresh Hybrid Tomatoes',
  description: 'Farm fresh Nashik tomatoes',
  quantity: 120,
  quantityKg: 120,
  unit: 'kg',
  price: 28,
  pricePerKg: 28,
  location: 'Sinnar, Maharashtra',
  images: '',
  isDemo: false,
  isActive: true,
  createdAt: new Date().toISOString(),
  farmer: {
    id: 'farmer-1',
    name: 'Ramesh Patil',
    farmerProfile: {
      district: 'Nashik',
      state: 'Maharashtra',
    },
  },
  commodity: {
    id: 'comm-1',
    name: 'Tomato',
    category: 'VEGETABLE',
    unit: 'kg',
  },
};

describe('Revision 2.1 Commerce UI & Security Suite', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('adds a product to the multi-farmer cart from ProductCard and updates CartDrawer', async () => {
    renderWithRouter(
      <LanguageProvider>
        <LocationProvider>
          <CartProvider>
            <ProductCard product={mockProduct} />
            <CartDrawer />
          </CartProvider>
        </LocationProvider>
      </LanguageProvider>,
      { withAuth: true }
    );

    const addBtn = screen.getByTestId('add-to-cart-prod-tomato-1');
    expect(addBtn).toBeInTheDocument();
    fireEvent.click(addBtn);

    const matches = await screen.findAllByText(/1 kg in cart/i);
    expect(matches.length).toBeGreaterThan(0);
  });

  it('renders MobileBottomNav with 5 accessible touch-target tabs', () => {
    renderWithRouter(
      <LanguageProvider>
        <LocationProvider>
          <CartProvider>
            <MobileBottomNav />
          </CartProvider>
        </LocationProvider>
      </LanguageProvider>,
      { withAuth: true }
    );

    const nav = screen.getByRole('navigation', { name: /Mobile primary navigation/i });
    expect(nav).toBeInTheDocument();
    expect(screen.getByText('Home')).toBeInTheDocument();
    expect(screen.getByText('Marketplace')).toBeInTheDocument();
    expect(screen.getByText('Mandis')).toBeInTheDocument();
    expect(screen.getByText('Cart')).toBeInTheDocument();
    expect(screen.getByText('Sign in')).toBeInTheDocument();
  });

  it('does not render client-side forged Google chooser accounts on LoginPage', () => {
    renderWithRouter(<LoginPage />, { route: '/login', withAuth: true });
    expect(screen.queryByTestId('google-account-chooser')).not.toBeInTheDocument();
    expect(screen.queryByText(/Choose a Google account to continue/i)).not.toBeInTheDocument();
  });
});
