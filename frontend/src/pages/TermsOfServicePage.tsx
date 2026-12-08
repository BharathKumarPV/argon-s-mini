import LegalDocumentPage, { type LegalSection } from '../components/Legal/LegalDocumentPage';

const TERMS_SECTIONS: LegalSection[] = [
  {
    id: 'definitions-platform-role',
    tag: 'Platform Role',
    title: 'Definitions & Platform Role',
    paragraphs: [
      'KisanConnect operates as a digital agricultural market intelligence and direct farmer-to-buyer marketplace facilitating transparent produce trade across India. These Terms & Conditions govern access to and use of the KisanConnect web platform, APIs, mandi price benchmarks, landed-cost calculators, and real-time delivery tracking services.',
      'KisanConnect acts solely as a technology intermediary and market intelligence platform connecting registered Farmers (producers, FPOs, and primary sellers), Wholesale and Retail Buyers, and coordinated Transport/Delivery partners. Unless explicitly stated in writing, KisanConnect does not take title to agricultural commodities listed on the marketplace.',
    ],
    bullets: [
      '"Farmer" refers to an agricultural producer or authorized seller listing harvested produce lots with origin state, district, and farm-gate pricing.',
      '"Buyer" refers to a wholesale trader, retailer, processor, institutional kitchen, or consumer purchasing produce lots directly from Farmers.',
      '"Landed Quote" refers to the all-inclusive delivered price computed in integer paise prior to order confirmation, combining farm-gate value, haulage, packaging, last-mile handling, spoilage buffer, payment gateway fee, and platform fee.',
    ],
  },
  {
    id: 'eligibility-verification-listings',
    tag: 'Accounts & Listings',
    title: 'Account Eligibility, Verification & Listing Accuracy',
    paragraphs: [
      'To register an account or place/accept orders on KisanConnect, you must be at least 18 years of age and legally competent to enter into binding contracts under the Indian Contract Act, 1872. Users may authenticate via email and salted password or Google OAuth 2.0 Sign-In.',
      'Farmers and Buyers are responsible for maintaining accurate profile metadata—specifically their State, District, Village/Company name, and optional GSTIN or mobile number—because haulage distance, pooled cluster batching, and regional APMC mandi comparisons depend directly on declared locations.',
    ],
    bullets: [
      'Farmers warrant that all listed commodities are genuinely available in the stated quantity (kg, quintal, tonne, box, or dozen), accurately graded, and free from undisclosed adulteration.',
      'Listing weights for weight-based units are normalized server-side into authoritative kilograms (quantityKg) to prevent unit-conversion discrepancies during checkout and stock reservation.',
      'Counterparty mobile numbers remain masked while an order is PENDING and are disclosed only to the transacting Farmer and Buyer once the order status reaches ACCEPTED, PROCESSING, READY, or COMPLETED.',
    ],
  },
  {
    id: 'pricing-batch-transport',
    tag: 'Pricing & Pooling',
    title: 'Pricing Transparency, Pooled Batch vs Single-Parcel Transport & Cutoffs',
    paragraphs: [
      'Before an order is created, KisanConnect computes an itemized Landed Quote comparing the total delivered cost per kilogram against the matched regional APMC mandi modal price (or a buyer-supplied local reference price). When an order exceeds the reference benchmark beyond the configured threshold, the Buyer must explicitly acknowledge the price difference before checkout proceeds.',
      'Buyers may select between Direct Single-Parcel Dispatch (SINGLE) and Pooled Cluster Batch Transport (BATCH), as well as Doorstep Delivery (DOORSTEP) or Community Drop Point (COMMUNITY_DROP) last-mile options.',
    ],
    bullets: [
      'Pooled Batch (BATCH): Orders from the same farm origin to the same buyer district cluster are grouped into a shared truck pool (default 2,000 kg capacity, 500 kg minimum lock threshold) with a 36-hour cutoff window, reducing per-kilogram haulage and bulk packaging costs.',
      'Single-Parcel (SINGLE): Dedicated dispatch calculated at the full per-kilogram distance tariff without waiting for a cluster pool to fill.',
      'Cutoff & Repricing: When a pooled batch reaches its minimum threshold or cutoff window and locks, each participating order’s transport share is recalculated proportionally so savings from higher pool utilization are credited transparently.',
    ],
  },
  {
    id: 'orders-tracking-inspection',
    tag: 'Fulfilment & Tracking',
    title: 'Orders, Live Delivery Tracking, Inspection & Risk of Loss',
    paragraphs: [
      'Submitting an order reserves stock immediately from the Farmer’s active listing. Once the Farmer accepts the order (ACCEPTED) or moves it to preparation (PROCESSING / READY), KisanConnect initializes real-time Delivery Tracking with resolved pickup and drop-off coordinates, assigned driver and vehicle details, breadcrumb route polylines, remaining distance, and estimated time of arrival (ETA).',
      'Buyers or their authorized representatives must inspect produce lots upon arrival at the designated Doorstep or Community Drop Point before confirming delivery completion.',
    ],
    bullets: [
      'Live GPS Telemetry: Farmers, assigned transport partners, and administrators may broadcast live browser GPS coordinates or update shipment stages (ASSIGNED, PICKED_UP, IN_TRANSIT, NEAR_DROP, DELIVERED) accessible only to the order’s Buyer, Farmer, and platform administrators.',
      'Inspection at Delivery: Any material weight shortage (>3% beyond standard moisture/transit allowance) or severe quality mismatch must be recorded at delivery and reported within 12 hours of arrival.',
      'Risk of Loss: Risk of physical loss or damage remains with the Farmer prior to dispatch, transfers to the designated carrier during transit, and passes to the Buyer upon confirmed delivery at the drop-off point.',
    ],
  },
  {
    id: 'payments-cancellations-refunds',
    tag: 'Payments & Refunds',
    title: 'Checkout, payments, and refunds (Cancellations & Stock Restoration)',
    paragraphs: [
      'All monetary amounts on KisanConnect are denominated in Indian Rupees (INR) and computed in integer paise. Checkout supports UPI, Debit/Credit Cards, and NetBanking with server-verified gateway signatures and idempotency keys to prevent duplicate charges.',
      'Either the Buyer or Farmer may cancel an order while it is in PENDING or ACCEPTED status prior to physical dispatch, subject to batch lock rules.',
    ],
    bullets: [
      'Automatic Stock Restoration: Cancelling an order atomically restores the reserved quantity (including authoritative quantityKg) back to the Farmer’s product listing and recalculates any open pooled batch totals.',
      'Refund Processing: If a paid order (paymentStatus: PAID) is cancelled prior to dispatch, KisanConnect initiates an automatic full refund against the original gateway transaction.',
      'Settlement Timelines: UPI refunds typically settle within 1–3 business days, while Card and NetBanking refunds settle within 5–7 business days depending on the issuing bank.',
    ],
  },
  {
    id: 'mandi-data-attribution',
    tag: 'AGMARKNET Data',
    title: 'Mandi Price Benchmark Data Attribution & Reasonable Use',
    paragraphs: [
      'Public market intelligence pages, historical price trend charts, and cross-mandi comparison tables incorporate wholesale agricultural commodity prices published by the Directorate of Marketing & Inspection (DMI), Ministry of Agriculture and Farmers Welfare, Government of India, via the Open Government Data Platform India (data.gov.in / AGMARKNET).',
      'Mandi modal, minimum, and maximum rates are provided as informational benchmarks to promote fair price discovery and do not constitute binding financial or commodity futures advice.',
    ],
    bullets: [
      'Data Freshness: Each price table and API response displays source attribution, retrieval timestamps, and synchronization status so users can distinguish live AGMARKNET feeds from fallback reference records.',
      'Unit Normalization: Official AGMARKNET rates reported in INR per Quintal (100 kg) are normalized to INR per kilogram when comparing against farm-direct listings.',
    ],
  },
  {
    id: 'prohibited-activities',
    tag: 'Acceptable Use',
    title: 'Prohibited Activities & Marketplace Integrity',
    paragraphs: [
      'To preserve fair agricultural trade and platform reliability, users agree not to misuse KisanConnect services, APIs, or counterparty data.',
    ],
    bullets: [
      'No Unauthorized Scraping or Rate Abuse: Automated harvesting of farmer contact details, bulk scraping of price endpoints, or bypassing per-IP rate limits is strictly prohibited.',
      'No Fraudulent Listings or Wash Trading: Posting fictitious inventory, manipulating mandi comparison metrics, or submitting fake reviews on self-controlled accounts will result in immediate account suspension.',
      'No GPS Spoofing: Submitting falsified delivery tracking coordinates to misrepresent shipment progress or trigger premature order completion is a violation of these Terms.',
      'No Off-Platform Fee Circumvention: Using KisanConnect to discover counterparties and subsequently cancelling confirmed orders solely to evade pooled transport commitments is prohibited.',
    ],
  },
  {
    id: 'liability-disputes-governing-law',
    tag: 'Legal & Jurisdiction',
    title: 'Limitation of Liability, Dispute Resolution & Governing Law',
    paragraphs: [
      'To the maximum extent permitted under applicable Indian law, KisanConnect provides market intelligence data and platform software on an "as-is" and "as-available" basis. KisanConnect’s aggregate liability for any claim arising out of a specific marketplace order shall not exceed the platform and logistics fees actually paid for that order.',
      'These Terms & Conditions are governed by and construed in accordance with the laws of the Republic of India, including the Information Technology Act, 2000, the Consumer Protection Act, 2019 (to the extent applicable), and the Indian Contract Act, 1872.',
    ],
    bullets: [
      'Amicable Resolution: Counterparties agree to first attempt good-faith resolution of quantity, quality, or delivery disputes through KisanConnect support within 7 days of delivery.',
      'Jurisdiction: Subject to statutory consumer protections, courts located in Karnataka, India shall have exclusive jurisdiction over disputes arising under these Terms.',
    ],
  },
  {
    id: 'grievance-redressal-updates',
    tag: 'Grievance & Updates',
    title: 'Grievance Redressal & Policy Updates',
    paragraphs: [
      'In accordance with the Information Technology (Intermediary Guidelines and Digital Media Ethics Code) Rules, 2021, users may report platform grievances, listing violations, payment discrepancies, or account concerns directly to our designated Grievance Officer at bharathbalaji052@gmail.com.',
      'We acknowledge grievance submissions within 24 hours and endeavor to resolve complaints within 15 days of receipt. When material changes are made to these Terms & Conditions, we update the effective date at the top of this page.',
    ],
  },
];

export default function TermsOfServicePage() {
  return (
    <LegalDocumentPage
      badge="Terms & Conditions"
      title="KisanConnect Terms of Service"
      subtitle="Operating rules, direct farm-to-buyer marketplace policies, pooled transport terms, live delivery tracking disclosures, and governing law."
      lastUpdated="December 8, 2026"
      siblingLink={{ to: '/privacy', label: 'Read Privacy Policy' }}
      sections={TERMS_SECTIONS}
      icon="terms"
    />
  );
}
