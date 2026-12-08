import apiClient from './client';
import type {
  Order,
  ApiResponse,
  QuoteResponse,
  Fulfilment,
  LastMileMode,
  OrderStatus,
  OrderTrackingResponse,
  UpdateTrackingLocationPayload,
} from '../types';

export interface QuotePayload {
  productId: string;
  quantity: number;
  unit: string;
  fulfilment: Fulfilment;
  lastMile: LastMileMode;
  /** Buyer-entered local shop price, rupees per kg (optional). */
  referencePricePerKg?: number;
}

export interface CreateOrderPayload {
  items: Array<{ productId: string; quantity: number; unit: string }>;
  notes?: string;
  fulfilment: Fulfilment;
  lastMile: LastMileMode;
  acknowledgeAboveReference: boolean;
  referencePricePerKg?: number;
}

export const ordersApi = {
  list: (params?: Record<string, string | number>) =>
    apiClient.get<ApiResponse<Order[]>>('/orders', { params }),

  get: (id: string) => apiClient.get<{ order: Order }>(`/orders/${id}`),

  /** Landed-price preview shown BEFORE confirmation. The server recomputes on create. */
  quote: (data: QuotePayload) => apiClient.post<QuoteResponse>('/orders/quote', data),

  create: (data: CreateOrderPayload, idempotencyKey?: string) =>
    apiClient.post<{ order: Order }>(
      '/orders',
      data,
      idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined
    ),

  updateStatus: (id: string, status: OrderStatus) =>
    apiClient.patch<{ order: Order }>(`/orders/${id}/status`, { status }),

  getTracking: (id: string) =>
    apiClient.get<OrderTrackingResponse>(`/orders/${id}/tracking`),

  updateTrackingLocation: (id: string, data: UpdateTrackingLocationPayload) =>
    apiClient.post<OrderTrackingResponse>(`/orders/${id}/tracking/location`, data),

  simulateTrackingStep: (id: string) =>
    apiClient.post<OrderTrackingResponse>(`/orders/${id}/tracking/simulate-step`),
};

