import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import TermsOfServicePage from '../pages/TermsOfServicePage';
import PrivacyPolicyPage from '../pages/PrivacyPolicyPage';
import LiveRiderMap from '../components/Orders/LiveRiderMap';
import OrderHistoryList from '../components/Orders/OrderHistoryList';
import OrderTrackingPage from '../pages/OrderTrackingPage';
import { ordersApi } from '../api/orders';
import type { Order } from '../types';

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    user: {
      id: 'u-farmer-1',
      name: 'Ramesh Patil',
      email: 'ramesh@farm.in',
      role: 'FARMER',
    },
    isLoading: false,
  }),
  useOptionalAuth: () => ({
    user: {
      id: 'u-farmer-1',
      name: 'Ramesh Patil',
      email: 'ramesh@farm.in',
      role: 'FARMER',
    },
    isLoading: false,
  }),
}));

vi.mock('leaflet', () => {
  const createMarker = () => {
    const m = {
      addTo: () => m,
      bindPopup: () => m,
      setLatLng: () => m,
      setIcon: () => m,
      setPopupContent: () => m,
    };
    return m;
  };
  const createPolyline = () => {
    const p = {
      addTo: () => p,
      setLatLngs: () => p,
    };
    return p;
  };
  const createMap = () => {
    const map = {
      setView: () => map,
      fitBounds: () => map,
      remove: () => undefined,
      invalidateSize: () => undefined,
    };
    return map;
  };
  const L = {
    map: () => createMap(),
    tileLayer: () => ({ addTo: () => undefined }),
    divIcon: () => ({}),
    marker: () => createMarker(),
    polyline: () => createPolyline(),
  };
  return { default: L, ...L };
});

const routerFuture = { v7_startTransition: true, v7_relativeSplatPath: true };

describe('Legal Pages & Active TOC Highlighting', () => {
  it('renders complete Terms & Conditions with all 9 sections and dynamic TOC selection', () => {
    render(
      <MemoryRouter initialEntries={['/terms']} future={routerFuture}>
        <TermsOfServicePage />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: /KisanConnect Terms of Service/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /1\. Definitions & Platform Role/i })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        name: /3\. Pricing Transparency, Pooled Batch vs Single-Parcel Transport & Cutoffs/i,
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        name: /4\. Orders, Live Delivery Tracking, Inspection & Risk of Loss/i,
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        name: /8\. Limitation of Liability, Dispute Resolution & Governing Law/i,
      })
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /9\. Grievance Redressal & Policy Updates/i })).toBeInTheDocument();

    // Verify dynamic TOC click updates aria-current="location"
    const firstTocLink = screen.getByRole('link', { name: /1\. Definitions & Platform Role/i });
    const fourthTocLink = screen.getByRole('link', {
      name: /4\. Orders, Live Delivery Tracking, Inspection & Risk of Loss/i,
    });
    expect(firstTocLink).toHaveAttribute('aria-current', 'location');
    expect(fourthTocLink).not.toHaveAttribute('aria-current');

    fireEvent.click(fourthTocLink);
    expect(fourthTocLink).toHaveAttribute('aria-current', 'location');
    expect(firstTocLink).not.toHaveAttribute('aria-current');
  });

  it('renders complete Privacy Policy covering DPDP Act 2023, Live GPS Telemetry, and Google OAuth 2.0', () => {
    render(
      <MemoryRouter initialEntries={['/privacy']} future={routerFuture}>
        <PrivacyPolicyPage />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: /KisanConnect Privacy Policy/i })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /2\. Location & Real-Time Delivery \/ Rider GPS Telemetry/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /3\. How Google Sign-In works/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        name: /6\. Data Retention Schedule & Your Rights Under the DPDP Act, 2023/i,
      })
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /bharathbalaji052@gmail\.com/i })).toBeInTheDocument();
  });
});

describe('LiveRiderMap & OrderTrackingPage', () => {
  const sampleTrackingResponse = {
    orderId: 'ord-track-1',
    orderStatus: 'PROCESSING' as const,
    fulfilment: 'BATCH' as const,
    quantityKg: 250,
    contactVisible: true,
    canUpdateLocation: true,
    canSimulate: true,
    tracking: {
      id: 'trk-1',
      orderId: 'ord-track-1',
      batchId: 'batch-1',
      status: 'IN_TRANSIT' as const,
      driverName: 'Suresh Jadhav',
      driverPhone: '9876543210',
      vehicleNumber: 'MH-15-KC-4021',
      pickupLat: 19.9975,
      pickupLng: 73.7898,
      pickupLabel: 'Nashik, Maharashtra',
      dropoffLat: 18.5204,
      dropoffLng: 73.8567,
      dropoffLabel: 'Pune, Maharashtra',
      currentLat: 19.25,
      currentLng: 73.82,
      headingDeg: 175,
      speedKmh: 46,
      distanceRemainingKm: 81.4,
      etaMinutes: 109,
      lastPingAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      points: [
        { id: 'pt-1', trackingId: 'trk-1', lat: 19.9975, lng: 73.7898, recordedAt: new Date().toISOString() },
        { id: 'pt-2', trackingId: 'trk-1', lat: 19.25, lng: 73.82, recordedAt: new Date().toISOString() },
      ],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders LiveRiderMap telemetry, stepper, and advances simulation step on click', async () => {
    vi.spyOn(ordersApi, 'getTracking').mockResolvedValue({
      data: sampleTrackingResponse,
    } as never);

    const simulateSpy = vi.spyOn(ordersApi, 'simulateTrackingStep').mockResolvedValue({
      data: {
        ...sampleTrackingResponse,
        tracking: {
          ...sampleTrackingResponse.tracking,
          status: 'NEAR_DROP',
          distanceRemainingKm: 18.2,
          etaMinutes: 25,
        },
      },
    } as never);

    render(
      <MemoryRouter future={routerFuture}>
        <LiveRiderMap orderId="ord-track-1" />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/Live Delivery & Rider Telemetry/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/Nashik, Maharashtra → Pune, Maharashtra/i)).toBeInTheDocument();
    expect(screen.getByText(/109 mins/i)).toBeInTheDocument();
    expect(screen.getByText(/81\.4 km/i)).toBeInTheDocument();
    expect(screen.getByText(/MH-15-KC-4021/i)).toBeInTheDocument();
    expect(screen.getByText(/9876543210/i)).toBeInTheDocument();

    const simBtn = screen.getByRole('button', { name: /Simulate movement step/i });
    fireEvent.click(simBtn);

    await waitFor(() => {
      expect(simulateSpy).toHaveBeenCalledWith('ord-track-1');
      expect(screen.getByText(/18\.2 km/i)).toBeInTheDocument();
      expect(screen.getByText(/25 mins/i)).toBeInTheDocument();
    });
  });

  it('renders dedicated OrderTrackingPage at /orders/:id/track', async () => {
    vi.spyOn(ordersApi, 'get').mockResolvedValue({
      data: {
        order: {
          id: 'ord-track-1',
          buyerId: 'u-buyer-1',
          farmerId: 'u-farmer-1',
          status: 'PROCESSING',
          totalAmount: 4500,
          totalPaise: 450000,
          quantityKg: 250,
          fulfilment: 'BATCH',
          lastMile: 'DOORSTEP',
          contactVisible: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          buyer: { id: 'u-buyer-1', name: 'Metro Fresh Buyers', mobile: '9123456780' },
          farmer: { id: 'u-farmer-1', name: 'Ramesh Patil', mobile: '9876543210' },
          items: [
            {
              id: 'item-1',
              orderId: 'ord-track-1',
              productId: 'prod-1',
              quantity: 250,
              unit: 'KG',
              price: 18,
              product: { id: 'prod-1', title: 'Nashik Red Onion Grade A' },
            },
          ],
        },
      },
    } as never);

    vi.spyOn(ordersApi, 'getTracking').mockResolvedValue({
      data: sampleTrackingResponse,
    } as never);

    render(
      <MemoryRouter initialEntries={['/orders/ord-track-1/track']} future={routerFuture}>
        <Routes>
          <Route path="/orders/:id/track" element={<OrderTrackingPage />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Nashik Red Onion Grade A/i })).toBeInTheDocument();
    });

    expect(screen.getByText(/Metro Fresh Buyers/i)).toBeInTheDocument();
    expect(screen.getByText(/Pooled Cluster Truck \(BATCH\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Live Delivery & Rider Telemetry/i)).toBeInTheDocument();

    // Verify top-level Zoom in, Zoom out, and Fit to view controls on OrderTrackingPage
    const zoomInButtons = screen.getAllByRole('button', { name: /Zoom in/i });
    const zoomOutButtons = screen.getAllByRole('button', { name: /Zoom out/i });
    const fitToViewButtons = screen.getAllByRole('button', { name: /Fit to view/i });

    expect(zoomInButtons.length).toBeGreaterThanOrEqual(1);
    expect(zoomOutButtons.length).toBeGreaterThanOrEqual(1);
    expect(fitToViewButtons.length).toBeGreaterThanOrEqual(1);

    fireEvent.click(zoomInButtons[0]);
    fireEvent.click(zoomOutButtons[0]);
    fireEvent.click(fitToViewButtons[0]);
  });

  it('renders OrderHistoryList with shipment status, telemetry, filter tabs, and direct tracking links', () => {
    const sampleOrders: Order[] = [
      {
        id: 'ord-active-101',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'READY',
        totalAmount: 3200,
        totalPaise: 320000,
        quantityKg: 200,
        fulfilment: 'BATCH',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        farmer: { id: 'u-farmer-1', name: 'Ramesh Patil' },
        buyer: { id: 'u-buyer-1', name: 'Metro Fresh Buyers' },
        items: [
          {
            id: 'it-101',
            orderId: 'ord-active-101',
            productId: 'p-1',
            quantity: 200,
            unit: 'KG',
            price: 16,
            product: { id: 'p-1', title: 'Lasalgaon Red Onion' },
          },
        ],
        deliveryTracking: {
          id: 'trk-101',
          status: 'IN_TRANSIT',
          pickupLabel: 'Lasalgaon, Nashik',
          dropoffLabel: 'Pune Market Yard',
          distanceRemainingKm: 64.5,
          etaMinutes: 88,
          vehicleNumber: 'MH-15-KC-4021',
        },
      },
      {
        id: 'ord-done-102',
        buyerId: 'u-buyer-1',
        farmerId: 'u-farmer-1',
        status: 'COMPLETED',
        totalAmount: 1800,
        totalPaise: 180000,
        quantityKg: 100,
        fulfilment: 'SINGLE',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        farmer: { id: 'u-farmer-1', name: 'Ramesh Patil' },
        buyer: { id: 'u-buyer-1', name: 'Metro Fresh Buyers' },
        items: [
          {
            id: 'it-102',
            orderId: 'ord-done-102',
            productId: 'p-2',
            quantity: 100,
            unit: 'KG',
            price: 18,
            product: { id: 'p-2', title: 'Pune Fresh Tomato' },
          },
        ],
        deliveryTracking: {
          id: 'trk-102',
          status: 'DELIVERED',
          pickupLabel: 'Pune Farm',
          dropoffLabel: 'Mumbai Hub',
          distanceRemainingKm: 0,
          etaMinutes: 0,
        },
      },
    ];

    render(
      <MemoryRouter future={routerFuture}>
        <OrderHistoryList orders={sampleOrders} role="BUYER" />
      </MemoryRouter>
    );

    expect(screen.getByText('Lasalgaon Red Onion')).toBeInTheDocument();
    expect(screen.getByText('In Transit')).toBeInTheDocument();
    expect(screen.getByText(/64\.5 km left/i)).toBeInTheDocument();
    expect(screen.getByText(/ETA 88 mins/i)).toBeInTheDocument();

    const trackLink = screen.getByRole('link', { name: /Track delivery/i });
    expect(trackLink).toHaveAttribute('href', '/orders/ord-active-101/track');

    // Filter to Active only
    fireEvent.click(screen.getByRole('button', { name: /Active \(1\)/i }));
    expect(screen.getByText('Lasalgaon Red Onion')).toBeInTheDocument();
    expect(screen.queryByText('Pune Fresh Tomato')).not.toBeInTheDocument();

    // Filter to Delivered only
    fireEvent.click(screen.getByRole('button', { name: /Delivered \(1\)/i }));
    expect(screen.getByText('Pune Fresh Tomato')).toBeInTheDocument();
    expect(screen.queryByText('Lasalgaon Red Onion')).not.toBeInTheDocument();
  });
});
