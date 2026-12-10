import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import apiClient, { apiError } from '../api/client';
import { useOptionalAuth } from '../hooks/useAuth';
import type { Product } from '../types';

export interface CartLineItem {
  id: string;
  productId: string;
  saleUnits: number;
  baseUnits: number;
  unitPricePaise: number;
  lineSubtotalPaise: number;
  availableSaleUnits: number;
  inStock: boolean;
  product: {
    id: string;
    title: string;
    price: number;
    pricePaise?: number;
    unit: string;
    baseUnitType?: string;
    saleUnitSizeBase?: number;
    quantity: number;
    quantityKg?: number | null;
    location: string;
    imageUrl?: string | null;
    farmerId: string;
    farmerName?: string;
    farmer?: {
      id: string;
      name: string;
      farmerProfile?: {
        farmName?: string | null;
        district?: string;
        state?: string;
        minOrderPaise?: number;
      } | null;
    };
  };
}

export interface SellerCartGroup {
  farmerId: string;
  farmerName: string;
  items: CartLineItem[];
  subtotalPaise: number;
  minOrderPaise: number;
  meetsMinOrder: boolean;
}

interface CartContextValue {
  items: CartLineItem[];
  sellerGroups: SellerCartGroup[];
  itemCount: number;
  subtotalPaise: number;
  isCartOpen: boolean;
  isLoading: boolean;
  cartError: string | null;
  clearCartError: () => void;
  openCart: () => void;
  closeCart: () => void;
  addToCart: (product: Product, saleUnits?: number) => Promise<void>;
  updateQuantity: (productId: string, saleUnits: number) => Promise<void>;
  removeFromCart: (productId: string) => Promise<void>;
  clearCart: () => Promise<void>;
  refreshCart: () => Promise<void>;
  getProductQuantityInCart: (productId: string) => number;
}

const GUEST_CART_STORAGE_KEY = 'kisan_guest_cart_v2';

const CartContext = createContext<CartContextValue>({
  items: [],
  sellerGroups: [],
  itemCount: 0,
  subtotalPaise: 0,
  isCartOpen: false,
  isLoading: false,
  cartError: null,
  clearCartError: () => undefined,
  openCart: () => undefined,
  closeCart: () => undefined,
  addToCart: async () => undefined,
  updateQuantity: async () => undefined,
  removeFromCart: async () => undefined,
  clearCart: async () => undefined,
  refreshCart: async () => undefined,
  getProductQuantityInCart: () => 0,
});

function groupLinesBySeller(items: CartLineItem[]): SellerCartGroup[] {
  const map = new Map<string, CartLineItem[]>();
  for (const item of items) {
    const fid = item.product.farmerId || item.product.farmer?.id || 'direct-farmer';
    const arr = map.get(fid) ?? [];
    arr.push(item);
    map.set(fid, arr);
  }
  const groups: SellerCartGroup[] = [];
  for (const [farmerId, groupItems] of map.entries()) {
    const first = groupItems[0]?.product;
    const farmerName =
      first?.farmer?.farmerProfile?.farmName ||
      first?.farmer?.name ||
      first?.farmerName ||
      'Verified Farm Seller';
    const subtotalPaise = groupItems.reduce((s, i) => s + i.lineSubtotalPaise, 0);
    const minOrderPaise = first?.farmer?.farmerProfile?.minOrderPaise ?? 5000;
    groups.push({
      farmerId,
      farmerName,
      items: groupItems,
      subtotalPaise,
      minOrderPaise,
      meetsMinOrder: subtotalPaise >= minOrderPaise,
    });
  }
  return groups;
}

export function CartProvider({ children }: { children: React.ReactNode }) {
  const auth = useOptionalAuth();
  const isAuthenticated = auth?.isAuthenticated ?? false;
  const userRole = auth?.user?.role;

  const [items, setItems] = useState<CartLineItem[]>(() => {
    try {
      const raw = localStorage.getItem(GUEST_CART_STORAGE_KEY);
      if (raw) return JSON.parse(raw) as CartLineItem[];
    } catch {
      // ignore
    }
    return [];
  });
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [cartError, setCartError] = useState<string | null>(null);

  const normalizeServerItem = useCallback((raw: Record<string, unknown>): CartLineItem => {
    const product = (raw.product ?? {}) as CartLineItem['product'];
    const saleUnits = Number(raw.saleUnits ?? 1);
    const liveUnitPricePaise = Number(
      raw.unitPricePaise ??
        raw.liveUnitPricePaise ??
        product.pricePaise ??
        Math.round(Number(product.price ?? 0) * 100)
    );
    const lineSubtotalPaise = Number(raw.lineSubtotalPaise ?? liveUnitPricePaise * saleUnits);
    const availableSaleUnits = Number(
      raw.availableSaleUnits ??
        raw.maxAvailableSaleUnits ??
        Math.max(1, Math.floor(Number(product.quantity ?? saleUnits)))
    );
    return {
      id: String(raw.id ?? `item_${raw.productId}`),
      productId: String(raw.productId),
      saleUnits,
      baseUnits: Number(raw.baseUnits ?? raw.requestedBaseUnits ?? saleUnits * 1000),
      unitPricePaise: liveUnitPricePaise,
      lineSubtotalPaise,
      availableSaleUnits,
      inStock: raw.inStock !== undefined ? Boolean(raw.inStock) : !raw.insufficientStock,
      product,
    };
  }, []);

  const persistGuestItems = useCallback((next: CartLineItem[]) => {
    setItems(next);
    try {
      localStorage.setItem(GUEST_CART_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  const refreshCart = useCallback(async () => {
    if (!isAuthenticated || (userRole && userRole !== 'BUYER' && userRole !== 'ADMIN')) {
      return;
    }
    setIsLoading(true);
    try {
      const { data } = await apiClient.get<{
        cart: { items: Array<Record<string, unknown>> };
      }>('/cart');
      const serverItems = Array.isArray(data?.cart?.items)
        ? data.cart.items.map(normalizeServerItem)
        : [];
      setItems(serverItems);
    } catch {
      // keep existing items on transient failure
    } finally {
      setIsLoading(false);
    }
  }, [isAuthenticated, userRole, normalizeServerItem]);

  // Merge guest cart into server cart when buyer logs in
  useEffect(() => {
    if (!isAuthenticated || (userRole && userRole !== 'BUYER' && userRole !== 'ADMIN')) return;
    let rawGuest: CartLineItem[] = [];
    try {
      const raw = localStorage.getItem(GUEST_CART_STORAGE_KEY);
      if (raw) rawGuest = JSON.parse(raw) as CartLineItem[];
    } catch {
      rawGuest = [];
    }

    if (rawGuest.length > 0) {
      localStorage.removeItem(GUEST_CART_STORAGE_KEY);
      apiClient
        .post('/cart/merge', {
          items: rawGuest.map((i) => ({ productId: i.productId, saleUnits: i.saleUnits })),
        })
        .then(() => refreshCart())
        .catch(() => refreshCart());
    } else {
      refreshCart();
    }
  }, [isAuthenticated, userRole, refreshCart]);

  const addToCart = useCallback(
    async (product: Product, saleUnits = 1) => {
      const cleanUnits = Math.max(1, Math.round(saleUnits));
      setCartError(null);
      if (isAuthenticated && (userRole === 'BUYER' || userRole === 'ADMIN')) {
        try {
          // POST /cart/items increments by delta `cleanUnits` on the server
          await apiClient.post('/cart/items', {
            productId: product.id,
            saleUnits: cleanUnits,
          });
          await refreshCart();
        } catch (err) {
          setCartError(apiError(err, 'Could not add item to cart.').message);
        }
        return;
      }

      const unitPricePaise = product.pricePaise ?? Math.round(product.price * 100);
      const saleSize = (product as unknown as { saleUnitSizeBase?: number }).saleUnitSizeBase ?? 1000;
      const maxAvail = Math.max(1, Math.floor(product.quantity));
      const existingIdx = items.findIndex((i) => i.productId === product.id);
      const next = [...items];
      if (existingIdx >= 0) {
        const cur = next[existingIdx];
        const updatedUnits = Math.min(maxAvail, cur.saleUnits + cleanUnits);
        next[existingIdx] = {
          ...cur,
          saleUnits: updatedUnits,
          baseUnits: updatedUnits * saleSize,
          lineSubtotalPaise: updatedUnits * unitPricePaise,
          availableSaleUnits: maxAvail,
        };
      } else {
        const initialUnits = Math.min(maxAvail, cleanUnits);
        next.push({
          id: `guest_item_${product.id}`,
          productId: product.id,
          saleUnits: initialUnits,
          baseUnits: initialUnits * saleSize,
          unitPricePaise,
          lineSubtotalPaise: initialUnits * unitPricePaise,
          availableSaleUnits: maxAvail,
          inStock: product.quantity > 0,
          product: {
            id: product.id,
            title: product.title,
            price: product.price,
            pricePaise: unitPricePaise,
            unit: product.unit,
            quantity: product.quantity,
            quantityKg: product.quantityKg,
            location: product.location,
            imageUrl: product.imageUrl,
            farmerId: product.farmerId,
            farmer: product.farmer
              ? {
                  id: product.farmer.id,
                  name: product.farmer.name,
                  farmerProfile: product.farmer.farmerProfile,
                }
              : undefined,
          },
        });
      }
      persistGuestItems(next);
    },
    [isAuthenticated, userRole, items, refreshCart, persistGuestItems]
  );

  const updateQuantity = useCallback(
    async (productId: string, saleUnits: number) => {
      const cleanUnits = Math.max(0, Math.round(saleUnits));
      setCartError(null);
      if (isAuthenticated && (userRole === 'BUYER' || userRole === 'ADMIN')) {
        try {
          if (cleanUnits === 0) {
            await apiClient.delete(`/cart/items/${productId}`);
          } else {
            // PATCH /cart/items/:productId sets the exact target quantity (unlike POST which increments)
            await apiClient.patch(`/cart/items/${productId}`, { saleUnits: cleanUnits });
          }
          await refreshCart();
        } catch (err) {
          setCartError(apiError(err, 'Could not update quantity.').message);
          await refreshCart();
        }
        return;
      }

      if (cleanUnits <= 0) {
        persistGuestItems(items.filter((i) => i.productId !== productId));
        return;
      }
      const next = items.map((i) =>
        i.productId === productId
          ? {
              ...i,
              saleUnits: Math.min(i.availableSaleUnits || cleanUnits, cleanUnits),
              lineSubtotalPaise:
                Math.min(i.availableSaleUnits || cleanUnits, cleanUnits) * i.unitPricePaise,
            }
          : i
      );
      persistGuestItems(next);
    },
    [isAuthenticated, userRole, items, refreshCart, persistGuestItems]
  );

  const removeFromCart = useCallback(
    async (productId: string) => {
      await updateQuantity(productId, 0);
    },
    [updateQuantity]
  );

  const clearCart = useCallback(async () => {
    setCartError(null);
    if (isAuthenticated && (userRole === 'BUYER' || userRole === 'ADMIN')) {
      await apiClient.delete('/cart').catch(() => undefined);
    }
    persistGuestItems([]);
  }, [isAuthenticated, userRole, persistGuestItems]);

  const getProductQuantityInCart = useCallback(
    (productId: string) => {
      return items.find((i) => i.productId === productId)?.saleUnits ?? 0;
    },
    [items]
  );

  const sellerGroups = useMemo(() => groupLinesBySeller(items), [items]);
  const itemCount = useMemo(() => items.reduce((sum, i) => sum + i.saleUnits, 0), [items]);
  const subtotalPaise = useMemo(
    () => items.reduce((sum, i) => sum + i.lineSubtotalPaise, 0),
    [items]
  );

  return (
    <CartContext.Provider
      value={{
        items,
        sellerGroups,
        itemCount,
        subtotalPaise,
        isCartOpen,
        isLoading,
        cartError,
        clearCartError: () => setCartError(null),
        openCart: () => setIsCartOpen(true),
        closeCart: () => setIsCartOpen(false),
        addToCart,
        updateQuantity,
        removeFromCart,
        clearCart,
        refreshCart,
        getProductQuantityInCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCart() {
  return useContext(CartContext);
}
