import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import apiClient from '../api/client';
import { useOptionalAuth } from '../hooks/useAuth';

export interface SavedAddress {
  id: string;
  label: string;
  recipientName: string;
  phone: string;
  line1: string;
  line2?: string | null;
  landmark?: string | null;
  area?: string | null;
  city: string;
  district: string;
  state: string;
  pincode: string;
  postalCode?: string;
  latitude: number;
  longitude: number;
  placeId?: string | null;
  formattedAddress?: string | null;
  deliveryNotes?: string | null;
  isDefault: boolean;
}

interface LocationContextValue {
  addresses: SavedAddress[];
  selectedAddress: SavedAddress | null;
  activeAddress: SavedAddress | null;
  isAddressModalOpen: boolean;
  isLoadingAddresses: boolean;
  openAddressModal: () => void;
  closeAddressModal: () => void;
  selectAddress: (address: SavedAddress) => void;
  refreshAddresses: () => Promise<void>;
  saveNewAddress: (payload: Omit<SavedAddress, 'id' | 'isDefault'> & { isDefault?: boolean }) => Promise<SavedAddress>;
  deleteAddress: (id: string) => Promise<void>;
}

const LOCAL_SELECTED_ADDRESS_KEY = 'kisan_selected_address_v2';

const DEFAULT_FALLBACK_ADDRESS: SavedAddress = {
  id: 'local-default-blr',
  label: 'Home',
  recipientName: 'Guest Customer',
  phone: '+919876543210',
  line1: 'MG Road, Indiranagar',
  city: 'Bengaluru',
  district: 'Bengaluru',
  state: 'Karnataka',
  pincode: '560038',
  latitude: 12.9716,
  longitude: 77.5946,
  isDefault: true,
};

const LocationContext = createContext<LocationContextValue>({
  addresses: [],
  selectedAddress: DEFAULT_FALLBACK_ADDRESS,
  activeAddress: DEFAULT_FALLBACK_ADDRESS,
  isAddressModalOpen: false,
  isLoadingAddresses: false,
  openAddressModal: () => undefined,
  closeAddressModal: () => undefined,
  selectAddress: () => undefined,
  refreshAddresses: async () => undefined,
  saveNewAddress: async () => DEFAULT_FALLBACK_ADDRESS,
  deleteAddress: async () => undefined,
});

export function LocationProvider({ children }: { children: React.ReactNode }) {
  const auth = useOptionalAuth();
  const isAuthenticated = auth?.isAuthenticated ?? false;

  const [addresses, setAddresses] = useState<SavedAddress[]>([]);
  const [selectedAddress, setSelectedAddress] = useState<SavedAddress | null>(() => {
    try {
      const raw = localStorage.getItem(LOCAL_SELECTED_ADDRESS_KEY);
      if (raw) return JSON.parse(raw) as SavedAddress;
    } catch {
      // ignore
    }
    return DEFAULT_FALLBACK_ADDRESS;
  });
  const [isAddressModalOpen, setIsAddressModalOpen] = useState(false);
  const [isLoadingAddresses, setIsLoadingAddresses] = useState(false);

  const selectAddress = useCallback((addr: SavedAddress) => {
    setSelectedAddress(addr);
    try {
      localStorage.setItem(LOCAL_SELECTED_ADDRESS_KEY, JSON.stringify(addr));
    } catch {
      // ignore
    }
  }, []);

  const refreshAddresses = useCallback(async () => {
    if (!isAuthenticated) {
      setAddresses([]);
      return;
    }
    setIsLoadingAddresses(true);
    try {
      const { data } = await apiClient.get<{ addresses: SavedAddress[] }>('/addresses');
      const list = Array.isArray(data?.addresses) ? data.addresses : [];
      setAddresses(list);
      if (list.length > 0) {
        const def = list.find((a) => a.isDefault) ?? list[0];
        setSelectedAddress((prev) => {
          if (prev && list.some((a) => a.id === prev.id)) {
            return list.find((a) => a.id === prev.id) ?? def;
          }
          try {
            localStorage.setItem(LOCAL_SELECTED_ADDRESS_KEY, JSON.stringify(def));
          } catch {
            // ignore
          }
          return def;
        });
      } else {
        // User has no persisted addresses on the server yet: mark any cached DB ID as local
        // so checkout seamlessly persists it instead of sending a stale addressId.
        setSelectedAddress((prev) => {
          if (!prev) return DEFAULT_FALLBACK_ADDRESS;
          if (prev.id.startsWith('local-') || prev.id.startsWith('guest_')) {
            return prev;
          }
          const demoted: SavedAddress = {
            ...prev,
            id: `local-cached-${Date.now()}`,
          };
          try {
            localStorage.setItem(LOCAL_SELECTED_ADDRESS_KEY, JSON.stringify(demoted));
          } catch {
            // ignore
          }
          return demoted;
        });
      }
    } catch {
      // non-fatal
    } finally {
      setIsLoadingAddresses(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    refreshAddresses();
  }, [refreshAddresses]);

  const saveNewAddress = useCallback(
    async (payload: Omit<SavedAddress, 'id' | 'isDefault'> & { isDefault?: boolean }): Promise<SavedAddress> => {
      const cleanPincode = /^\d{6}$/.test(String(payload.pincode || '').trim())
        ? String(payload.pincode).trim()
        : '560001';
      const cleanPhone =
        String(payload.phone || '').trim().length >= 10
          ? String(payload.phone).trim().slice(0, 16)
          : '+919876543210';
      const cleanRecipient =
        String(payload.recipientName || '').trim().length >= 2
          ? String(payload.recipientName).trim().slice(0, 80)
          : 'Customer';
      const cleanLine1 =
        String(payload.line1 || '').trim().length >= 3
          ? String(payload.line1).trim().slice(0, 160)
          : 'Main Road';
      const cleanCity =
        String(payload.city || '').trim().length >= 2
          ? String(payload.city).trim().slice(0, 80)
          : 'Bengaluru';
      const cleanState =
        String(payload.state || '').trim().length >= 2
          ? String(payload.state).trim().slice(0, 80)
          : 'Karnataka';
      const normalized = {
        ...payload,
        label: String(payload.label || 'Home').trim().slice(0, 40) || 'Home',
        recipientName: cleanRecipient,
        phone: cleanPhone,
        line1: cleanLine1,
        city: cleanCity,
        district:
          String(payload.district || cleanCity).trim().length >= 2
            ? String(payload.district || cleanCity).trim().slice(0, 80)
            : cleanCity,
        state: cleanState,
        pincode: cleanPincode,
        latitude: Number.isFinite(Number(payload.latitude)) ? Number(payload.latitude) : 12.9716,
        longitude: Number.isFinite(Number(payload.longitude)) ? Number(payload.longitude) : 77.5946,
      };

      if (!isAuthenticated) {
        const guestAddr: SavedAddress = {
          ...normalized,
          id: `guest_${Date.now()}`,
          isDefault: true,
        };
        selectAddress(guestAddr);
        return guestAddr;
      }

      const { data } = await apiClient.post<{ address: SavedAddress }>('/addresses', {
        ...normalized,
        isDefault: payload.isDefault ?? true,
      });
      await refreshAddresses();
      if (data?.address && typeof data.address.id === 'string') {
        selectAddress(data.address);
        return data.address;
      }
      return DEFAULT_FALLBACK_ADDRESS;
    },
    [isAuthenticated, refreshAddresses, selectAddress]
  );

  const deleteAddress = useCallback(
    async (id: string) => {
      if (!isAuthenticated) return;
      await apiClient.delete(`/addresses/${id}`);
      await refreshAddresses();
    },
    [isAuthenticated, refreshAddresses]
  );

  return (
    <LocationContext.Provider
      value={{
        addresses,
        selectedAddress,
        activeAddress: selectedAddress,
        isAddressModalOpen,
        isLoadingAddresses,
        openAddressModal: () => setIsAddressModalOpen(true),
        closeAddressModal: () => setIsAddressModalOpen(false),
        selectAddress,
        refreshAddresses,
        saveNewAddress,
        deleteAddress,
      }}
    >
      {children}
    </LocationContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDeliveryLocation() {
  return useContext(LocationContext);
}
