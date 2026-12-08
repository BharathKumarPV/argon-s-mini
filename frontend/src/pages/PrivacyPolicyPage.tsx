import LegalDocumentPage, { type LegalSection } from '../components/Legal/LegalDocumentPage';

const PRIVACY_SECTIONS: LegalSection[] = [
  {
    id: 'information-collected',
    tag: 'Data Inventory',
    title: 'Information We Collect',
    paragraphs: [
      'KisanConnect processes personal and commercial data in compliance with India’s Digital Personal Data Protection Act, 2023 (DPDP Act) and the Information Technology (Reasonable Security Practices and Procedures and Sensitive Personal Data or Information) Rules, 2011. We collect only the minimum data necessary to operate direct farmer-to-buyer trade, mandi price intelligence, and delivery logistics.',
    ],
    bullets: [
      'Account Identity Data: Full name, email address, account role (FARMER, BUYER, or ADMIN), authentication provider metadata (LOCAL or GOOGLE), and optional mobile phone number.',
      'Farmer & Buyer Profile Data: State, district, village, pin code, farm size and unit, preferred APMC markets, or buyer business/company name, buyer category, and optional GSTIN.',
      'Marketplace & Transaction Records: Produce listings, unit-normalized stock quantities (quantityKg), landed-price quotes, pooled batch allocations, order status history, counterparty reviews, and price alert thresholds.',
      'Payment Gateway Metadata: Order amount in paise, payment method (UPI, CARD, NETBANKING), gateway order/payment reference IDs, and refund timestamps. KisanConnect never stores raw card numbers, CVVs, or UPI PINs.',
    ],
  },
  {
    id: 'location-live-gps-tracking',
    tag: 'Location & Live GPS',
    title: 'Location & Real-Time Delivery / Rider GPS Telemetry',
    paragraphs: [
      'Location data powers three core functions on KisanConnect: (1) calculating farm-to-buyer haulage distance and regional APMC mandi price comparisons, (2) grouping compatible orders into pooled cluster truck batches, and (3) rendering the live delivery & rider tracking map on active orders.',
      'District-level coordinates are resolved from your declared State and District using our Indian regional centroid directory. When a Farmer or assigned transport partner chooses to broadcast live shipment movement using the "Share my live GPS" control, the browser’s Geolocation API (navigator.geolocation.watchPosition) transmits real-time latitude, longitude, heading, and speed to the order’s DeliveryTracking record.',
    ],
    bullets: [
      'Strict Participant Access Control: Real-time delivery coordinates, breadcrumb polylines, and ETA telemetry for an order (/api/orders/:id/tracking) are accessible exclusively to that order’s authenticated Buyer, Farmer, and platform Administrators. Unrelated users receive a 403 Forbidden response.',
      'Post-Acceptance Contact & Driver Privacy: Driver and counterparty mobile numbers remain masked while an order is PENDING and are revealed only after the Farmer accepts the order (ACCEPTED, PROCESSING, READY, or COMPLETED).',
      'Revoking Live GPS Sharing Anytime: Live browser GPS broadcasting is strictly opt-in per session. You can stop sharing immediately by clicking "Stop sharing live GPS", closing the tracking tab, or revoking location permissions in your browser settings.',
    ],
  },
  {
    id: 'google-oauth-signin',
    tag: 'Google OAuth 2.0',
    title: 'How Google Sign-In works (OAuth 2.0 & Minimal Scopes)',
    paragraphs: [
      'When you sign in using "Continue with Google", authentication is handled through Google Identity Services. Your browser receives a cryptographically signed Google ID token, which our backend verifies directly against Google’s public keys and our configured Google Client ID.',
    ],
    bullets: [
      'Minimal Identity Claims Requested: We read only your verified email address, display name, unique Google subject identifier (sub), and optional profile avatar URL.',
      'Zero Access to Private Google Workspace Data: KisanConnect does not request OAuth scopes for, nor can it read, send, or modify your Gmail messages, Google Drive documents, Google Calendar events, or Google Contacts.',
      'Role & District Onboarding: First-time Google sign-ins complete a brief onboarding step to confirm whether they are registering as a Farmer or Buyer and to select their State and District before an account record is finalized.',
    ],
  },
  {
    id: 'sessions-encryption-security',
    tag: 'Security Controls',
    title: 'Session Storage, Encryption & Infrastructure Security',
    paragraphs: [
      'KisanConnect implements defense-in-depth technical safeguards to protect account credentials, session tokens, and marketplace transactions against unauthorized access.',
    ],
    bullets: [
      'Salted Password Hashing: Local account passwords are hashed using bcrypt prior to storage; plaintext passwords are never logged, persisted, or returned in API payloads.',
      'Signed JWT Sessions: Authenticated sessions issue a short-lived signed JSON Web Token (JWT) stored in browser localStorage under the kisanconnect_token key to authorize API requests across page navigation.',
      'Transport & API Hardening: All production traffic is encrypted over HTTPS. Backend endpoints enforce Helmet HTTP security headers, strict CORS origin allow-listing, Zod request schema validation, and per-IP rate limiting on authentication and write routes.',
    ],
  },
  {
    id: 'data-sharing-disclosure',
    tag: 'Data Sharing',
    title: 'How We Share Information & Counterparty Visibility',
    paragraphs: [
      'KisanConnect does not sell, rent, or trade your personal data to advertising networks or data brokers. Personal information is shared only in the limited operational circumstances below:',
    ],
    bullets: [
      'Public Marketplace Profiles: A Farmer’s name, district, state, active produce listings, and aggregate ratings are visible to marketplace visitors so Buyers can evaluate offers. Email addresses are never exposed in public or order API responses.',
      'Order Counterparties: Once an order transitions to ACCEPTED or later, the Buyer and Farmer (and assigned delivery driver) can view each other’s phone number and delivery route telemetry to coordinate physical handover.',
      'Payment & Infrastructure Providers: Transaction references are exchanged with payment gateways and cloud hosting infrastructure strictly to process checkouts and persist database records.',
      'Legal Compliance: We may disclose records if required by a valid order from an Indian court, law enforcement agency, or regulatory authority under applicable law.',
    ],
  },
  {
    id: 'retention-dpdp-rights',
    tag: 'DPDP Act Rights',
    title: 'Data Retention Schedule & Your Rights Under the DPDP Act, 2023',
    paragraphs: [
      'As a Data Principal under India’s Digital Personal Data Protection Act, 2023, you have statutory rights over the personal data processed by KisanConnect:',
    ],
    bullets: [
      'Right to Access & Summary: Request a summary of your account profile, order history, and active listings processed by KisanConnect.',
      'Right to Correction & Updating: Update your profile, district location, mobile number, or farm/business details directly from your dashboard or by contacting support.',
      'Right to Erasure & Withdrawal of Consent: Request deletion of your account and personal identifiers. Completed order ledgers and payment audit trails may be retained in anonymized or archival form where required for tax and financial compliance.',
      'Breadcrumb Telemetry Retention: Fine-grained GPS tracking points (TrackingPoint records) are retained for active shipment verification and dispute resolution and may be pruned after order settlement.',
    ],
  },
  {
    id: 'childrens-privacy-storage',
    tag: 'Eligibility & Storage',
    title: 'Children’s Privacy (18+) & Browser Local Storage',
    paragraphs: [
      'KisanConnect is a commercial agricultural trade and market intelligence platform intended exclusively for individuals aged 18 years and older. We do not knowingly collect personal data from children under 18. If we become aware that a minor has created an account, we will promptly deactivate the account and purge associated personal data.',
      'Instead of third-party tracking cookies, KisanConnect uses browser localStorage strictly for essential session state (authentication token, user role summary, and onboarding draft preferences). Signing out immediately clears these keys from your browser.',
    ],
  },
  {
    id: 'grievance-officer-contact',
    tag: 'Grievance Officer',
    title: 'Data Protection & Grievance Officer Contact',
    paragraphs: [
      'To exercise your rights under the DPDP Act 2023, report a privacy concern, or request account deletion, please contact our designated Grievance Officer at bharathbalaji052@gmail.com from your registered email address.',
      'We verify the identity of the requester before acting on erasure or export requests and respond to all privacy inquiries within the timelines prescribed by Indian law.',
    ],
  },
];

export default function PrivacyPolicyPage() {
  return (
    <LegalDocumentPage
      badge="Privacy Policy"
      title="KisanConnect Privacy Policy"
      subtitle="Comprehensive disclosure of how KisanConnect collects, secures, and processes account data, Google OAuth 2.0 claims, and real-time delivery GPS telemetry under India’s DPDP Act, 2023."
      lastUpdated="December 8, 2026"
      siblingLink={{ to: '/terms', label: 'Read Terms of Service' }}
      sections={PRIVACY_SECTIONS}
      icon="privacy"
    />
  );
}
