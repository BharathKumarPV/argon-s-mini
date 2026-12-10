# KisanConnect

**India's direct farm-to-consumer marketplace, live APMC mandi price intelligence, and real-time delivery tracking platform.**

KisanConnect connects farmers directly with consumers and bulk buyers with transparent delivered ("landed") pricing, live AGMARKNET wholesale benchmarks, multi-farmer checkout, secure online payments, and Uber/Rapido-style real-time delivery partner GPS tracking.

---

## Core Features

### 1. Direct Farm Marketplace & Multi-Farmer Checkout
- **Consumer-first marketplace**: search produce, filter by category, compare farm-gate prices against live APMC mandi benchmarks, and shop directly from verified farmers.
- **Multi-farmer basket & grouped checkout**: add items from multiple farmers into a unified cart (`CartDrawer` + `/checkout`) with automatic per-seller subtotals, stock validation (`PATCH /api/cart/items/:productId`), delivery date & time-slot selection, promo coupons (`KISAN50`, `FRESH10`), and single-transaction grouped payment.
- **Landed price transparency**: upfront itemization of farm produce cost, road-distance delivery fee, handling & packaging, platform fee, spoilage allowance, discounts, and applicable GST before order confirmation.
- **Pooled district batches**: buyers in the same district can share transport costs across a pooled cluster shipment, allocated proportionally by weight with largest-remainder paise reconciliation.
- **Inventory & unit accuracy**: supports `GRAM`, `PIECE`, and `MILLILITER` base units with separate logistics transport weight, atomic stock reservations, and per-farmer daily capacity tracking.

### 2. Real-Time Live Delivery Partner Tracking (Uber / Rapido-Style)
- **WebSocket & SSE live streaming**: authenticated order-room WebSocket server (`/ws/tracking?orderId=<id>&token=<jwt>`) with Server-Sent Events fallback (`/api/orders/:id/tracking/stream`) and 3-second polling resilience.
- **Smooth 60fps road-following map**: uses `@vis.gl/react-google-maps` (with Leaflet/OSM fallback) featuring `requestAnimationFrame` vehicle coordinate & bearing interpolation, Google Routes API (`Route.computeRoutes`) road-vertex snapping, traveled vs. remaining road polylines, route deviation recalculation (`> 200m`), camera follow/recenter controls, and stale GPS warnings (`> 90s`).
- **9-stage live delivery lifecycle**:
  1. Order confirmed
  2. Farmer preparing order
  3. Order ready for pickup
  4. Delivery partner assigned
  5. Delivery partner travelling to pickup
  6. Order picked up
  7. Delivery partner travelling to customer
  8. Delivery partner arriving
  9. Order delivered
- **Delivery partner GPS broadcaster (`/rider`)**: explicit geolocation permission flow, continuous `watchPosition` streaming with GPS accuracy display (`±Xm`), movement-threshold throttling, offline coordinate buffering with auto-flush on reconnect, and automatic tracking termination upon 6-digit doorstep OTP verification.
- **Strict room isolation & security**: only the order's buyer, assigned farmer/rider, or admin can view tracking; buyers are strictly blocked from submitting or modifying driver coordinates.

### 3. Live APMC Mandi Price Intelligence
- **AGMARKNET (`data.gov.in`) integration**: fetches live daily wholesale prices across Indian APMC markets with deduplicated commodity cards, 90-day price history charts, side-by-side mandi comparisons, and an interactive market map (`/mandi-map`).
- **Price alerts**: users can configure above/below target price alerts by commodity and market.

### 4. Payments, Addresses, & Multi-Role Operations
- **Payment gateway**: supports both Razorpay (`PAYMENT_GATEWAY_PROVIDER=razorpay` with HMAC webhook verification and idempotent `X-Refund-Idempotency` refunds) and a built-in HMAC-signed test gateway (`PAYMENT_GATEWAY_PROVIDER=test`) for UPI, Card, and NetBanking flows.
- **Saved delivery addresses**: Google Places autocomplete, GPS reverse-geocoding, pincode validation, and automatic persistence & recovery across sessions.
- **Role-based dashboards & i18n**: dedicated dashboards for Buyers (`/buyer-dashboard`), Farmers (`/farmer-dashboard`), Riders (`/rider`), and Admins (`/admin`), plus English & Kannada (`ಕನ್ನಡ`) language switching.
- **Strict order state machine & privacy**: enforces legal transitions (`PENDING → ACCEPTED → PROCESSING → READY → OUT_FOR_DELIVERY → COMPLETED` / `CANCELLED`), masks counterparty phone numbers until `ACCEPTED`, and never exposes private emails or raw farm coordinates publicly.

---

## Tech Stack

- **Frontend**: React 18, TypeScript, Vite, Tailwind CSS, `@vis.gl/react-google-maps`, Leaflet, Recharts, Lucide React
- **Backend**: Node.js, Express, TypeScript, Prisma ORM (SQLite dev / PostgreSQL production), Zod, JWT, Helmet, `express-rate-limit`, native RFC 6455 WebSocket Hub (`trackingHub.ts`)
- **Testing**: Vitest, Supertest, Testing Library (182 backend tests + 47 frontend tests)

---

## Quick Start

Prerequisites: **Node.js 18+**, **npm 9+**.

```bash
# 1. Install all dependencies and generate Prisma client
npm run install:all

# 2. Configure environment variables
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env

# 3. Push schema and seed initial data
npm run db:setup

# 4. Run full-stack dev server (port 3000)
npm run dev
```

For production builds:

```bash
npm run build
npm start
```

---

## Environment Variables

Defined in `backend/.env.example` and `frontend/.env.example`:

| Variable | Scope | Purpose |
|---|---|---|
| `DATABASE_URL` | Backend | Prisma connection string (SQLite for local dev, PostgreSQL for production) |
| `JWT_SECRET` | Backend | Signing key for auth tokens (**required & ≥16 chars in production**) |
| `PORT` | Backend | Server port (default `3000`) |
| `SERVE_FRONTEND` | Backend | Set `true` to serve `frontend/dist` directly from Express on port 3000 |
| `TRUST_PROXY` | Backend | Reverse proxy hop count for accurate client IP rate limiting |
| `CORS_ORIGINS` | Backend | Comma-separated allowed origins in production |
| `DATA_GOV_API_KEY` | Backend | AGMARKNET (`data.gov.in`) API key for live mandi price synchronization |
| `PAYMENT_GATEWAY_PROVIDER` | Backend | `test` (default HMAC simulator) or `razorpay` |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | Backend | Razorpay live/sandbox credentials & webhook verification |
| `GOOGLE_CLIENT_ID` | Backend | Optional Google OAuth 2.0 Web Client ID (must match `VITE_GOOGLE_CLIENT_ID`) |
| `VITE_API_URL` | Frontend | API base URL (defaults to same-origin `/api`) |
| `VITE_GOOGLE_MAPS_API_KEY` | Frontend | Google Maps Platform key for Maps, Routes, and Places |
| `VITE_GOOGLE_CLIENT_ID` | Frontend | Optional Google Sign-In client ID |

---

## Key API Endpoints

| Area | Method & Path | Description |
|---|---|---|
| **Auth & Addresses** | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/google` | Email/password & Google Identity sign-in |
| | `GET/POST/PATCH/DELETE /api/addresses` | Saved buyer delivery addresses & default selection |
| **Mandi Intelligence** | `GET /api/markets`, `GET /api/commodities`, `GET /api/prices/latest` | Live APMC markets, commodities, and wholesale prices |
| | `GET /api/prices/history`, `GET /api/prices/compare` | 90-day historical trends & cross-market comparisons |
| **Marketplace & Cart** | `GET /api/marketplace/products`, `GET /api/marketplace/offers` | Direct farm listings & landed-cost farmer ranking |
| | `GET /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/:productId` | Persistent cart with stock enforcement |
| **Checkout & Orders** | `POST /api/checkout/quote`, `POST /api/checkout/order-group` | Multi-farmer serviceability, fee allocation, and grouped order creation |
| | `POST /api/orders/quote`, `POST /api/orders`, `PATCH /api/orders/:id/status` | Single/pooled order creation & role-enforced state transitions |
| **Payments** | `POST /api/payments/initiate`, `POST /api/payments/:id/verify`, `POST /api/payments/webhook` | Payment initiation, verification, webhooks, and idempotent refunds |
| **Live Tracking & Rider** | `WS /ws/tracking?orderId=&token=` | Real-time order tracking room & driver GPS ingestion |
| | `GET /api/orders/:id/tracking`, `GET /api/orders/:id/tracking/stream` | Snapshot telemetry & authenticated SSE stream |
| | `POST /api/orders/:id/tracking/location`, `POST /api/orders/:id/tracking/simulate-step` | Driver GPS updates, 9-stage status updates, and route simulation |
| | `GET /api/rider/deliveries`, `POST /api/rider/deliveries/:id/accept`, `POST /api/rider/deliveries/:id/ping` | Rider dispatch start, 6-digit OTP generation, and continuous GPS pings |
| | `POST /api/orders/:id/delivery/otp/verify` | Verify 6-digit doorstep OTP, mark `COMPLETED`, and stop live tracking |
| **Health** | `GET /health`, `GET /api/health` | Service & database readiness check |

---

## Testing & Verification

```bash
npm run lint          # ESLint across backend + frontend (0 warnings allowed)
npm run typecheck     # TypeScript typecheck for backend + frontend
npm test              # Full Vitest suite (182 backend + 47 frontend = 229 tests)
npm run build         # Production TypeScript + Vite bundle build
```

Test coverage includes:
- Real SQLite transaction queue & idempotency tests (`sqliteQueue.test.ts`)
- End-to-end 9-stage live delivery tracking, GPS accuracy, breadcrumb throttling, and OTP auto-stop (`tracking.test.ts`)
- Multi-farmer fee allocation, inventory reservations, and unit conversions (`v2CommerceInventory.test.ts`, `units.test.ts`, `allocation.test.ts`)
- Payment gateway initiation, verification, idempotency, and webhooks (`paymentGateway.test.ts`)
- Frontend UI tests for auth, marketplace, checkout, live rider map, payment modal, and legal pages (`frontend/src/__tests__/`)

---

## Project Structure

```text
backend/
  prisma/             SQLite & PostgreSQL schemas + seed scripts
  src/
    config/           Environment & pricing configuration
    lib/              Geo utilities, unit conversions, paise math, SQLite queue
    middleware/       JWT auth, rate limiting, error handling
    routes/           Express API routers (auth, cart, checkout, orders, payments, tracking, rider, markets, admin)
    services/         trackingHub (WebSocket/SSE), orderService, paymentService, inventoryService, serviceabilityService, feeAllocationService
  tests/              22 Vitest test suites (182 tests)

frontend/
  src/
    api/              Axios API clients & response guards
    components/       Layout, Cart, Location, Marketplace, Orders (GoogleMapsTracking, LiveRiderMap), Payments, Charts, UI
    context/          CartContext, LocationContext
    hooks/            useAuth, useOrderTrackingSocket, useMandiPrices, useMarketplace
    i18n/             English & Kannada translations
    lib/              Formatters, geospatial tracking helpers, order UI helpers
    pages/            Home, Marketplace, Checkout, MandiMap, OrderTracking, RiderDashboard, Buyer/Farmer/Admin Dashboards
```

---

## License

MIT. Mandi benchmark data sourced from Government of India open data portals (`data.gov.in` / AGMARKNET).
