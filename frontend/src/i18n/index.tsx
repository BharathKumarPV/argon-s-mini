import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';

export type LanguageCode = 'en' | 'kn';

const DICTIONARY: Record<LanguageCode, Record<string, string>> = {
  en: {
    'nav.mandiPrices': 'Mandi Prices',
    'nav.commodities': 'Commodities',
    'nav.marketplace': 'Marketplace',
    'nav.marketMap': 'Market Map',
    'nav.trackOrders': 'Track Orders',
    'nav.rider': 'Delivery Ops',
    'nav.deliverTo': 'Deliver to',
    'nav.selectAddress': 'Select Address',
    'nav.cart': 'Cart',
    'nav.home': 'Home',
    'nav.orders': 'Orders',
    'nav.account': 'Account',
    'market.title': 'Marketplace',
    'market.subtitle': 'Fresh produce directly from farmers with upfront delivered pricing.',
    'market.addToCart': 'Add to Cart',
    'market.inCart': 'In Cart',
    'market.outOfStock': 'Out of Stock',
    'market.lowStock': 'Low Stock',
    'cart.title': 'Your Farm Basket',
    'cart.empty': 'Your basket is empty. Add fresh produce from verified farmers.',
    'cart.proceedToCheckout': 'Proceed to Checkout',
    'checkout.title': 'Multi-Farmer Checkout',
    'otp.deliveryCode': 'Delivery Handoff OTP',
    'otp.shareWithRider': 'Share this 6-digit code with your farmer/rider only at doorstep handoff.',
  },
  kn: {
    'nav.mandiPrices': 'ಮಂಡಿ ಬೆಲೆಗಳು',
    'nav.commodities': 'ಬೆಳೆಗಳು',
    'nav.marketplace': 'ಮಾರುಕಟ್ಟೆ',
    'nav.marketMap': 'ಮಾರುಕಟ್ಟೆ ನಕ್ಷೆ',
    'nav.trackOrders': 'ಆರ್ಡರ್ ಟ್ರ್ಯಾಕ್',
    'nav.rider': 'ಡೆಲಿವರಿ',
    'nav.deliverTo': 'ವಿಳಾಸ',
    'nav.selectAddress': 'ವಿಳಾಸ ಆಯ್ಕೆಮಾಡಿ',
    'nav.cart': 'ಕಾರ್ಟ್',
    'nav.home': 'ಮುಖಪುಟ',
    'nav.orders': 'ಆರ್ಡರ್‌ಗಳು',
    'nav.account': 'ಖಾತೆ',
    'market.title': 'ನೇರ ರೈತ ಮಾರುಕಟ್ಟೆ',
    'market.subtitle': 'ರೈತರಿಂದ ನೇರವಾಗಿ ತಾಜಾ ಉತ್ಪನ್ನಗಳನ್ನು ಪಾರದರ್ಶಕ ಬೆಲೆಯಲ್ಲಿ ಖರೀದಿಸಿ.',
    'market.addToCart': 'ಕಾರ್ಟ್‌ಗೆ ಸೇರಿಸಿ',
    'market.inCart': 'ಕಾರ್ಟ್‌ನಲ್ಲಿದೆ',
    'market.outOfStock': 'ಸ್ಟಾಕ್ ಇಲ್ಲ',
    'market.lowStock': 'ಕಡಿಮೆ ಸ್ಟಾಕ್',
    'cart.title': 'ನಿಮ್ಮ ಕೃಷಿ ಬುಟ್ಟಿ',
    'cart.empty': 'ನಿಮ್ಮ ಬುಟ್ಟಿ ಖಾಲಿಯಾಗಿದೆ. ರೈತರಿಂದ ತಾಜಾ ಉತ್ಪನ್ನಗಳನ್ನು ಸೇರಿಸಿ.',
    'cart.proceedToCheckout': 'ಚೆಕ್‌ಔಟ್ ಮಾಡಿ',
    'checkout.title': 'ಚೆಕ್‌ಔಟ್ ಮತ್ತು ಪಾವತಿ',
    'otp.deliveryCode': 'ಡೆಲಿವರಿ OTP ಕೋಡ್',
    'otp.shareWithRider': 'ಉತ್ಪನ್ನ ಕೈಗೆ ಸಿಕ್ಕ ನಂತರ ಮಾತ್ರ ಈ 6 ಅಂಕಿಯ OTP ಕೋಡ್ ಹಂಚಿಕೊಳ್ಳಿ.',
  },
};

interface LanguageContextValue {
  lang: LanguageCode;
  setLang: (code: LanguageCode) => void;
  t: (key: string, fallback?: string) => string;
}

const LanguageContext = createContext<LanguageContextValue>({
  lang: 'en',
  setLang: () => undefined,
  t: (key, fallback) => fallback ?? DICTIONARY.en[key] ?? key,
});

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<LanguageCode>(() => {
    try {
      const saved = localStorage.getItem('kisan_lang');
      return saved === 'kn' ? 'kn' : 'en';
    } catch {
      return 'en';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('kisan_lang', lang);
    } catch {
      // ignore storage errors
    }
  }, [lang]);

  const setLang = useCallback((code: LanguageCode) => {
    setLangState(code);
  }, []);

  const t = useCallback(
    (key: string, fallback?: string) => {
      return DICTIONARY[lang]?.[key] ?? DICTIONARY.en[key] ?? fallback ?? key;
    },
    [lang]
  );

  return (
    <LanguageContext.Provider value={{ lang, setLang, t }}>
      {children}
    </LanguageContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useLanguage() {
  return useContext(LanguageContext);
}
