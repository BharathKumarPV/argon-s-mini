import React, { useState, useEffect } from 'react';
import {
  MapPin,
  Navigation,
  Search,
  X,
  Check,
  Plus,
  Trash2,
  AlertCircle,
  Loader2,
  Home,
  Briefcase,
} from 'lucide-react';
import apiClient, { apiError } from '../../api/client';
import { useDeliveryLocation, SavedAddress } from '../../context/LocationContext';
import { useOptionalAuth } from '../../hooks/useAuth';
import { INDIAN_STATES } from '../../lib/states';

interface PlacePrediction {
  placeId: string;
  mainText: string;
  secondaryText: string;
  fullText: string;
}

export default function AddressPickerModal() {
  const {
    addresses,
    selectedAddress,
    isAddressModalOpen,
    closeAddressModal,
    selectAddress,
    saveNewAddress,
    deleteAddress,
  } = useDeliveryLocation();
  const auth = useOptionalAuth();

  const [tab, setTab] = useState<'saved' | 'new'>('saved');
  const [searchQuery, setSearchQuery] = useState('');
  const [predictions, setPredictions] = useState<PlacePrediction[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isLocatingGps, setIsLocatingGps] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Form fields for new address
  const [label, setLabel] = useState<'Home' | 'Work' | 'Other'>('Home');
  const [recipientName, setRecipientName] = useState(auth?.user?.name || '');
  const [phone, setPhone] = useState(auth?.user?.mobile || '+919876543210');
  const [line1, setLine1] = useState('');
  const [landmark, setLandmark] = useState('');
  const [city, setCity] = useState('Bengaluru');
  const [district, setDistrict] = useState('Bengaluru');
  const [stateName, setStateName] = useState('Karnataka');
  const [pincode, setPincode] = useState('560038');
  const [latitude, setLatitude] = useState(12.9716);
  const [longitude, setLongitude] = useState(77.5946);
  const [placeId, setPlaceId] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (isAddressModalOpen) {
      setErrorMsg(null);
      if (auth?.user?.name && !recipientName) setRecipientName(auth.user.name);
      if (addresses.length === 0) setTab('new');
      else setTab('saved');
    }
  }, [isAddressModalOpen, addresses.length, auth?.user?.name, recipientName]);

  // Debounced Google Places API (New) autocomplete via backend proxy
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setPredictions([]);
      return;
    }
    const timer = setTimeout(async () => {
      setIsSearching(true);
      try {
        const { data } = await apiClient.post<{ predictions: PlacePrediction[] }>(
          '/maps/places-autocomplete',
          {
            input: q,
            lat: latitude,
            lng: longitude,
          }
        );
        setPredictions(data.predictions ?? []);
      } catch {
        setPredictions([]);
      } finally {
        setIsSearching(false);
      }
    }, 280);
    return () => clearTimeout(timer);
  }, [searchQuery, latitude, longitude]);

  if (!isAddressModalOpen) return null;

  const handleSelectPrediction = async (pred: PlacePrediction) => {
    setErrorMsg(null);
    setPredictions([]);
    setSearchQuery(pred.fullText);
    try {
      const { data } = await apiClient.get<{
        placeId: string;
        formattedAddress: string;
        latitude: number;
        longitude: number;
        city: string;
        district: string;
        state: string;
        pincode: string;
      }>(`/maps/place-details/${encodeURIComponent(pred.placeId)}`);

      setPlaceId(data.placeId);
      setLine1(pred.mainText || data.formattedAddress);
      if (data.city) setCity(data.city);
      if (data.district) setDistrict(data.district);
      if (data.state) setStateName(data.state);
      if (data.pincode && /^\d{6}$/.test(data.pincode)) setPincode(data.pincode);
      if (typeof data.latitude === 'number') setLatitude(data.latitude);
      if (typeof data.longitude === 'number') setLongitude(data.longitude);
      setTab('new');
    } catch (err) {
      setErrorMsg(apiError(err, 'Could not fetch place details. Please fill address fields below.').message);
      setLine1(pred.fullText);
      setTab('new');
    }
  };

  /**
   * Click-only HTML5 Geolocation API (FR-09 / Section 4):
   * Never auto-fires on mount; only invoked when the customer explicitly clicks "Use Current Location".
   */
  const handleUseCurrentLocation = () => {
    setErrorMsg(null);
    if (!('geolocation' in navigator)) {
      setErrorMsg('Geolocation is not supported by your browser. Please search or enter your address manually.');
      setTab('new');
      return;
    }

    setIsLocatingGps(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        setLatitude(lat);
        setLongitude(lng);
        try {
          const { data } = await apiClient.post<{
            formattedAddress: string;
            line1?: string;
            city: string;
            district: string;
            state: string;
            pincode: string;
          }>('/maps/reverse-geocode', { lat, lng });

          setLine1(data.line1 || data.formattedAddress || 'Current GPS Location');
          if (data.city) setCity(data.city);
          if (data.district) setDistrict(data.district);
          if (data.state) setStateName(data.state);
          if (data.pincode && /^\d{6}$/.test(data.pincode)) setPincode(data.pincode);
        } catch {
          setLine1(`GPS Pin (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
        } finally {
          setIsLocatingGps(false);
          setTab('new');
        }
      },
      (geoErr) => {
        setIsLocatingGps(false);
        setTab('new');
        if (geoErr.code === geoErr.PERMISSION_DENIED) {
          setErrorMsg('Location permission was denied. Search your area or enter your pincode and address below.');
        } else {
          setErrorMsg('Could not detect current GPS location. Please enter your address details below.');
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  };

  const handleNudgePin = async (dLat: number, dLng: number) => {
    const nextLat = Number((latitude + dLat).toFixed(6));
    const nextLng = Number((longitude + dLng).toFixed(6));
    setLatitude(nextLat);
    setLongitude(nextLng);
    try {
      const { data } = await apiClient.post<{
        formattedAddress: string;
        city: string;
        district: string;
        state: string;
        pincode: string;
      }>('/maps/reverse-geocode', { lat: nextLat, lng: nextLng });
      if (data.city) setCity(data.city);
      if (data.district) setDistrict(data.district);
      if (data.state) setStateName(data.state);
      if (data.pincode && /^\d{6}$/.test(data.pincode)) setPincode(data.pincode);
    } catch {
      // keep manual fields
    }
  };

  const handleSaveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!recipientName.trim() || !line1.trim() || !city.trim() || !/^\d{6}$/.test(pincode.trim())) {
      setErrorMsg('Please enter recipient name, street address, city, and a valid 6-digit pincode.');
      return;
    }
    setIsSaving(true);
    try {
      await saveNewAddress({
        label,
        recipientName: recipientName.trim(),
        phone: phone.trim() || '+919876543210',
        line1: line1.trim(),
        landmark: landmark.trim() || null,
        city: city.trim(),
        district: district.trim() || city.trim(),
        state: stateName,
        pincode: pincode.trim(),
        latitude,
        longitude,
        placeId: placeId ?? null,
        isDefault: true,
      });
      closeAddressModal();
    } catch (err) {
      setErrorMsg(apiError(err, 'Failed to save delivery address').message);
    } finally {
      setIsSaving(false);
    }
  };

  const handleChooseSaved = (addr: SavedAddress) => {
    selectAddress(addr);
    closeAddressModal();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Select delivery address"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-2xl sm:rounded-2xl border border-gray-200 shadow-xl max-h-[92dvh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-gray-100">
          <div className="flex items-center gap-2">
            <MapPin className="w-5 h-5 text-[#15803D]" />
            <h2 className="text-base font-semibold text-gray-900">Delivery Location</h2>
          </div>
          <button
            type="button"
            onClick={closeAddressModal}
            aria-label="Close address modal"
            className="w-10 h-10 rounded-lg flex items-center justify-center text-gray-500 hover:bg-gray-100"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4">
          {/* Click-only GPS button + Google Places Autocomplete Search */}
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={handleUseCurrentLocation}
              disabled={isLocatingGps}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-green-50 hover:bg-green-100 border border-[#15803D]/25 text-[#15803D] text-sm font-medium flex items-center justify-center gap-2 transition-colors"
            >
              {isLocatingGps ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Navigation className="w-4 h-4" />
              )}
              <span>{isLocatingGps ? 'Detecting GPS coordinates...' : 'Use Current Location (GPS)'}</span>
            </button>

            <div className="relative">
              <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search area, society, street or pincode..."
                className="w-full min-h-[44px] pl-10 pr-4 py-2 rounded-xl border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-green-600"
              />
              {isSearching && (
                <Loader2 className="w-4 h-4 text-gray-400 animate-spin absolute right-3.5 top-1/2 -translate-y-1/2" />
              )}
            </div>

            {predictions.length > 0 && (
              <div className="rounded-xl border border-gray-200 bg-white shadow-md divide-y divide-gray-100 max-h-48 overflow-y-auto">
                {predictions.map((p) => (
                  <button
                    key={p.placeId}
                    type="button"
                    onClick={() => handleSelectPrediction(p)}
                    className="w-full px-3.5 py-2.5 text-left hover:bg-green-50 flex items-start gap-2.5 transition-colors"
                  >
                    <MapPin className="w-4 h-4 text-[#15803D] shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-gray-900 truncate">{p.mainText}</p>
                      <p className="text-[11px] text-gray-500 truncate">{p.secondaryText}</p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-700 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Mode Tabs */}
          <div className="flex gap-2 border-b border-gray-100 pb-2">
            <button
              type="button"
              onClick={() => setTab('saved')}
              className={`min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                tab === 'saved'
                  ? 'bg-[#15803D] text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              Saved Addresses ({addresses.length || (selectedAddress ? 1 : 0)})
            </button>
            <button
              type="button"
              onClick={() => setTab('new')}
              className={`min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 transition-colors ${
                tab === 'new'
                  ? 'bg-[#15803D] text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              <Plus className="w-3.5 h-3.5" /> Add / Pin Address
            </button>
          </div>

          {tab === 'saved' ? (
            <div className="space-y-2.5">
              {(addresses.length > 0 ? addresses : selectedAddress ? [selectedAddress] : []).map((addr) => {
                const isSelected = selectedAddress?.id === addr.id;
                return (
                  <div
                    key={addr.id}
                    className={`rounded-xl border p-3.5 transition-colors ${
                      isSelected
                        ? 'border-[#15803D] bg-green-50/50'
                        : 'border-gray-200 bg-white hover:border-gray-300'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => handleChooseSaved(addr)}
                        className="text-left flex-1 min-w-0"
                      >
                        <div className="flex items-center gap-2 mb-1">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-gray-200 text-[11px] font-semibold text-gray-800">
                            {addr.label === 'Work' ? (
                              <Briefcase className="w-3 h-3 text-[#15803D]" />
                            ) : (
                              <Home className="w-3 h-3 text-[#15803D]" />
                            )}
                            {addr.label}
                          </span>
                          <span className="text-xs font-medium text-gray-900 truncate">
                            {addr.recipientName}
                          </span>
                          <span className="text-xs text-gray-500 tabular-nums">{addr.phone}</span>
                        </div>
                        <p className="text-xs text-gray-700 line-clamp-2">
                          {addr.line1}
                          {addr.landmark ? `, Near ${addr.landmark}` : ''}, {addr.city}, {addr.state} -{' '}
                          <strong className="tabular-nums">{addr.pincode}</strong>
                        </p>
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleChooseSaved(addr)}
                          className="min-h-[38px] px-3 rounded-lg bg-[#15803D] text-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          <Check className="w-3.5 h-3.5" /> Deliver Here
                        </button>
                        {addresses.length > 1 && !addr.id.startsWith('local-') && (
                          <button
                            type="button"
                            onClick={() => deleteAddress(addr.id)}
                            aria-label="Delete address"
                            className="w-9 h-9 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 flex items-center justify-center"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <form onSubmit={handleSaveAddress} className="space-y-3.5">
              {/* Interactive Map Pin Fine-Tuning Card */}
              <div className="rounded-xl bg-[#F8F9F7] border border-gray-200 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-gray-800 flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-[#15803D]" />
                    Map Pin Coordinates ({latitude.toFixed(4)}, {longitude.toFixed(4)})
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleNudgePin(0.002, 0)}
                      className="px-2 py-1 text-[11px] rounded bg-white border border-gray-200 hover:bg-gray-50"
                      title="Move pin North"
                    >
                      N
                    </button>
                    <button
                      type="button"
                      onClick={() => handleNudgePin(-0.002, 0)}
                      className="px-2 py-1 text-[11px] rounded bg-white border border-gray-200 hover:bg-gray-50"
                      title="Move pin South"
                    >
                      S
                    </button>
                    <button
                      type="button"
                      onClick={() => handleNudgePin(0, 0.002)}
                      className="px-2 py-1 text-[11px] rounded bg-white border border-gray-200 hover:bg-gray-50"
                      title="Move pin East"
                    >
                      E
                    </button>
                    <button
                      type="button"
                      onClick={() => handleNudgePin(0, -0.002)}
                      className="px-2 py-1 text-[11px] rounded bg-white border border-gray-200 hover:bg-gray-50"
                      title="Move pin West"
                    >
                      W
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-gray-500">
                  Fine-tune your doorstep delivery pin so farmers and riders calculate accurate road distance.
                </p>
              </div>

              <div className="grid grid-cols-3 gap-2">
                {(['Home', 'Work', 'Other'] as const).map((l) => (
                  <button
                    key={l}
                    type="button"
                    onClick={() => setLabel(l)}
                    className={`min-h-[40px] rounded-lg text-xs font-medium border transition-colors ${
                      label === l
                        ? 'bg-green-50 border-[#15803D] text-[#15803D]'
                        : 'bg-white border-gray-200 text-gray-700'
                    }`}
                  >
                    {l}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Recipient Name *</label>
                  <input
                    type="text"
                    required
                    value={recipientName}
                    onChange={(e) => setRecipientName(e.target.value)}
                    placeholder="Full name"
                    className="input min-h-[42px]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Mobile Number *</label>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+91 9876543210"
                    className="input min-h-[42px]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  House / Flat / Street Address *
                </label>
                <input
                  type="text"
                  required
                  value={line1}
                  onChange={(e) => setLine1(e.target.value)}
                  placeholder="House no, building, street, area"
                  className="input min-h-[42px]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Landmark (Optional)</label>
                  <input
                    type="text"
                    value={landmark}
                    onChange={(e) => setLandmark(e.target.value)}
                    placeholder="Near temple, metro, park"
                    className="input min-h-[42px]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">6-Digit Pincode *</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={pincode}
                    onChange={(e) => setPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="560038"
                    className="input min-h-[42px] tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">City *</label>
                  <input
                    type="text"
                    required
                    value={city}
                    onChange={(e) => {
                      setCity(e.target.value);
                      setDistrict(e.target.value);
                    }}
                    className="input min-h-[42px]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">District *</label>
                  <input
                    type="text"
                    required
                    value={district}
                    onChange={(e) => setDistrict(e.target.value)}
                    className="input min-h-[42px]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">State *</label>
                  <select
                    value={stateName}
                    onChange={(e) => setStateName(e.target.value)}
                    className="select min-h-[42px]"
                  >
                    {INDIAN_STATES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={isSaving}
                className="w-full min-h-[44px] btn-primary justify-center text-sm"
              >
                {isSaving ? 'Saving Address...' : 'Save & Use This Address'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
