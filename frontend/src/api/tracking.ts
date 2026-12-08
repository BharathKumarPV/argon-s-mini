import apiClient from './client';
import type { OrderTrackingResponse, UpdateTrackingLocationPayload } from '../types';

export const trackingApi = {
  get: (orderId: string) =>
    apiClient.get<OrderTrackingResponse>(`/orders/${orderId}/tracking`),

  updateLocation: (orderId: string, payload: UpdateTrackingLocationPayload) =>
    apiClient.post<OrderTrackingResponse>(`/orders/${orderId}/tracking/location`, payload),

  simulateStep: (orderId: string) =>
    apiClient.post<OrderTrackingResponse>(`/orders/${orderId}/tracking/simulate-step`),
};
