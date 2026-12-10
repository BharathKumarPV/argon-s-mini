import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { getJwtSecret } from '../config/env';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type NineDeliveryStage =
  | 'ORDER_CONFIRMED'
  | 'FARMER_PREPARING'
  | 'READY_FOR_PICKUP'
  | 'PARTNER_ASSIGNED'
  | 'TRAVELLING_TO_PICKUP'
  | 'ORDER_PICKED_UP'
  | 'TRAVELLING_TO_CUSTOMER'
  | 'ARRIVING'
  | 'ORDER_DELIVERED';

export interface NineStageDefinition {
  stage: NineDeliveryStage;
  stepNumber: number;
  label: string;
  description: string;
}

export const NINE_DELIVERY_STAGES: readonly NineStageDefinition[] = [
  {
    stage: 'ORDER_CONFIRMED',
    stepNumber: 1,
    label: 'Order confirmed',
    description: 'Order verified and confirmed with the farm',
  },
  {
    stage: 'FARMER_PREPARING',
    stepNumber: 2,
    label: 'Farmer preparing order',
    description: 'Harvesting, sorting, and quality-grading produce',
  },
  {
    stage: 'READY_FOR_PICKUP',
    stepNumber: 3,
    label: 'Order ready for pickup',
    description: 'Packed and staged at farm gate for dispatch',
  },
  {
    stage: 'PARTNER_ASSIGNED',
    stepNumber: 4,
    label: 'Delivery partner assigned',
    description: 'Verified transport partner assigned to your order',
  },
  {
    stage: 'TRAVELLING_TO_PICKUP',
    stepNumber: 5,
    label: 'Delivery partner travelling to pickup',
    description: 'Driver en route to farm pickup location',
  },
  {
    stage: 'ORDER_PICKED_UP',
    stepNumber: 6,
    label: 'Order picked up',
    description: 'Produce loaded into delivery vehicle',
  },
  {
    stage: 'TRAVELLING_TO_CUSTOMER',
    stepNumber: 7,
    label: 'Delivery partner travelling to customer',
    description: 'On the road heading toward your delivery address',
  },
  {
    stage: 'ARRIVING',
    stepNumber: 8,
    label: 'Delivery partner arriving',
    description: 'Driver is within 2 km of your doorstep',
  },
  {
    stage: 'ORDER_DELIVERED',
    stepNumber: 9,
    label: 'Order delivered',
    description: 'Completed and verified at doorstep',
  },
];

export interface LiveTelemetryMeta {
  orderId: string;
  deliveryPartnerId?: string | null;
  accuracyMeters?: number | null;
  deliveryStage?: NineDeliveryStage;
  driverOnline: boolean;
  lastUpdatedEpochMs: number;
}

interface WsClientConnection {
  id: string;
  socket: Duplex;
  orderId: string;
  userId: string;
  userRole: string;
  isAlive: boolean;
}

/**
 * Derives the current 9-stage delivery stage from orderStatus, 5-stage trackingStatus,
 * route completion percentage, and optional explicit stage override.
 */
export function resolveNineDeliveryStage(
  orderStatus: string,
  trackingStatus: string,
  progressPct: number,
  explicitStage?: NineDeliveryStage | null
): NineDeliveryStage {
  if (orderStatus === 'COMPLETED' || orderStatus === 'DELIVERED' || trackingStatus === 'DELIVERED') {
    return 'ORDER_DELIVERED';
  }
  if (explicitStage && NINE_DELIVERY_STAGES.some((s) => s.stage === explicitStage)) {
    return explicitStage;
  }
  if (trackingStatus === 'NEAR_DROP') {
    return 'ARRIVING';
  }
  if (trackingStatus === 'IN_TRANSIT' || orderStatus === 'OUT_FOR_DELIVERY') {
    return progressPct >= 88 ? 'ARRIVING' : 'TRAVELLING_TO_CUSTOMER';
  }
  if (trackingStatus === 'PICKED_UP') {
    return 'ORDER_PICKED_UP';
  }
  if (orderStatus === 'READY' || orderStatus === 'PACKED') {
    return progressPct > 2 ? 'TRAVELLING_TO_PICKUP' : 'PARTNER_ASSIGNED';
  }
  if (orderStatus === 'PROCESSING') {
    return 'FARMER_PREPARING';
  }
  if (orderStatus === 'ACCEPTED' || orderStatus === 'CONFIRMED') {
    return progressPct > 0 ? 'PARTNER_ASSIGNED' : 'ORDER_CONFIRMED';
  }
  return 'ORDER_CONFIRMED';
}

export function buildNineStageTimeline(currentStage: NineDeliveryStage) {
  const activeIdx = NINE_DELIVERY_STAGES.findIndex((s) => s.stage === currentStage);
  const resolvedIdx = activeIdx >= 0 ? activeIdx : 0;
  return NINE_DELIVERY_STAGES.map((item, idx) => ({
    ...item,
    completed: idx <= resolvedIdx,
    current: idx === resolvedIdx,
  }));
}

/**
 * Encodes a UTF-8 JSON string into an unmasked RFC 6455 WebSocket text frame (server -> client).
 */
export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;

  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

/**
 * Decodes a masked RFC 6455 WebSocket frame from a client buffer.
 */
export function decodeWsClientFrame(buffer: Buffer): { opcode: number; text: string } | null {
  if (buffer.length < 2) return null;
  const firstByte = buffer[0];
  const secondByte = buffer[1];
  const opcode = firstByte & 0x0f;
  const isMasked = (secondByte & 0x80) !== 0;
  let payloadLen = secondByte & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < 4) return null;
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return null;
    payloadLen = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }

  const maskLen = isMasked ? 4 : 0;
  if (buffer.length < offset + maskLen + payloadLen) return null;

  const payload = Buffer.alloc(payloadLen);
  if (isMasked) {
    const mask = buffer.subarray(offset, offset + 4);
    const dataStart = offset + 4;
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = buffer[dataStart + i] ^ mask[i % 4];
    }
  } else {
    buffer.copy(payload, 0, offset, offset + payloadLen);
  }

  return {
    opcode,
    text: payload.toString('utf8'),
  };
}

class RealTimeTrackingHub {
  private wsRooms = new Map<string, Set<WsClientConnection>>();
  private sseRooms = new Map<string, Set<Response>>();
  private telemetryMeta = new Map<string, LiveTelemetryMeta>();
  private locationUpdateHandler:
    | ((params: {
        orderId: string;
        user: { id: string; role: string; email: string; name: string };
        data: Record<string, unknown>;
      }) => Promise<unknown>)
    | null = null;

  public registerLocationUpdateHandler(
    handler: (params: {
      orderId: string;
      user: { id: string; role: string; email: string; name: string };
      data: Record<string, unknown>;
    }) => Promise<unknown>
  ): void {
    this.locationUpdateHandler = handler;
  }

  public setTelemetryMeta(orderId: string, partial: Partial<LiveTelemetryMeta>): LiveTelemetryMeta {
    const existing = this.telemetryMeta.get(orderId) ?? {
      orderId,
      driverOnline: true,
      lastUpdatedEpochMs: Date.now(),
    };
    const next: LiveTelemetryMeta = {
      ...existing,
      ...partial,
      orderId,
      lastUpdatedEpochMs: partial.lastUpdatedEpochMs ?? Date.now(),
    };
    this.telemetryMeta.set(orderId, next);
    return next;
  }

  public getTelemetryMeta(orderId: string): LiveTelemetryMeta | undefined {
    return this.telemetryMeta.get(orderId);
  }

  public addSseClient(orderId: string, res: Response): () => void {
    let room = this.sseRooms.get(orderId);
    if (!room) {
      room = new Set();
      this.sseRooms.set(orderId, room);
    }
    room.add(res);

    return () => {
      room?.delete(res);
      if (room && room.size === 0) {
        this.sseRooms.delete(orderId);
      }
    };
  }

  public broadcastOrderTracking(
    orderId: string,
    eventType: 'tracking:init' | 'tracking:location_updated' | 'tracking:status_updated' | 'tracking:completed',
    payload: unknown
  ): void {
    const envelope = JSON.stringify({
      type: eventType,
      orderId,
      timestamp: new Date().toISOString(),
      payload,
    });

    // 1. Broadcast to all WebSocket clients in room `order:<orderId>`
    const wsClients = this.wsRooms.get(orderId);
    if (wsClients && wsClients.size > 0) {
      const frame = encodeWsTextFrame(envelope);
      for (const client of wsClients) {
        try {
          client.socket.write(frame);
        } catch {
          wsClients.delete(client);
        }
      }
    }

    // 2. Broadcast to all SSE clients in room `order:<orderId>`
    const sseClients = this.sseRooms.get(orderId);
    if (sseClients && sseClients.size > 0) {
      const sseFrame = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(sseFrame);
          // Also emit default message event for standard EventSource.onmessage listeners
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch {
          sseClients.delete(res);
        }
      }
    }
  }

  public getRoomSubscriberCount(orderId: string): { ws: number; sse: number } {
    return {
      ws: this.wsRooms.get(orderId)?.size ?? 0,
      sse: this.sseRooms.get(orderId)?.size ?? 0,
    };
  }

  public attachToServer(server: HttpServer): void {
    server.on('upgrade', async (req: IncomingMessage, socket: Duplex) => {
      try {
        const rawUrl = req.url || '';
        const parsedUrl = new URL(rawUrl, 'http://localhost');
        if (parsedUrl.pathname !== '/ws/tracking') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }

        const wsKey = req.headers['sec-websocket-key'];
        if (!wsKey || typeof wsKey !== 'string') {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }

        const orderId = parsedUrl.searchParams.get('orderId')?.trim() || '';
        const queryToken = parsedUrl.searchParams.get('token')?.trim() || '';
        const authHeader = req.headers['authorization'];
        const bearerToken =
          authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const token = queryToken || bearerToken;

        if (!orderId || !token) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        let decoded: { id: string; email: string; role: string; name: string };
        try {
          decoded = jwt.verify(token, getJwtSecret()) as {
            id: string;
            email: string;
            role: string;
            name: string;
          };
        } catch {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        // Order-level room authorization check
        const order = await prisma.order.findUnique({
          where: { id: orderId },
          select: { id: true, buyerId: true, farmerId: true, riderId: true, status: true },
        });

        if (!order) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }

        const isAuthorized =
          decoded.role === 'ADMIN' ||
          decoded.role === 'RIDER' ||
          order.buyerId === decoded.id ||
          order.farmerId === decoded.id ||
          order.riderId === decoded.id;

        if (!isAuthorized) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }

        // Complete RFC 6455 WebSocket Handshake
        const acceptDigest = crypto
          .createHash('sha1')
          .update(wsKey + WS_GUID)
          .digest('base64');

        const handshakeHeaders = [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${acceptDigest}`,
          '\r\n',
        ].join('\r\n');

        socket.write(handshakeHeaders);

        const clientConn: WsClientConnection = {
          id: crypto.randomUUID(),
          socket,
          orderId,
          userId: decoded.id,
          userRole: decoded.role,
          isAlive: true,
        };

        let room = this.wsRooms.get(orderId);
        if (!room) {
          room = new Set();
          this.wsRooms.set(orderId, room);
        }
        room.add(clientConn);

        // If delivery partner connects, mark driverOnline = true
        if (decoded.role === 'FARMER' || decoded.role === 'RIDER') {
          this.setTelemetryMeta(orderId, {
            deliveryPartnerId: decoded.id,
            driverOnline: true,
          });
        }

        // Send initial connection ack
        socket.write(
          encodeWsTextFrame(
            JSON.stringify({
              type: 'ws:connected',
              orderId,
              room: `order:${orderId}`,
              role: decoded.role,
              timestamp: new Date().toISOString(),
            })
          )
        );

        socket.on('data', async (chunk: Buffer) => {
          const frame = decodeWsClientFrame(chunk);
          if (!frame) return;

          // Close frame (opcode 0x08)
          if (frame.opcode === 0x08) {
            room?.delete(clientConn);
            socket.end();
            return;
          }

          // Ping frame (opcode 0x09) -> reply with Pong (0x8A)
          if (frame.opcode === 0x09) {
            socket.write(Buffer.from([0x8a, 0x00]));
            return;
          }

          if (frame.opcode === 0x01 && frame.text) {
            try {
              const msg = JSON.parse(frame.text) as {
                type?: string;
                data?: Record<string, unknown>;
              };
              if (msg.type === 'ping') {
                socket.write(
                  encodeWsTextFrame(
                    JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() })
                  )
                );
                return;
              }

              if (msg.type === 'rider:location_update' && msg.data) {
                // Prevent customers (BUYER) from modifying driver coordinates over WebSocket
                const canPublish =
                  decoded.role === 'ADMIN' ||
                  decoded.role === 'RIDER' ||
                  (decoded.role === 'FARMER' && order.farmerId === decoded.id);
                if (!canPublish) {
                  socket.write(
                    encodeWsTextFrame(
                      JSON.stringify({
                        type: 'ws:error',
                        code: 'FORBIDDEN',
                        error: 'Customers are not permitted to modify delivery partner coordinates.',
                      })
                    )
                  );
                  return;
                }

                if (this.locationUpdateHandler) {
                  await this.locationUpdateHandler({
                    orderId,
                    user: decoded,
                    data: msg.data,
                  });
                }
              }
            } catch {
              // Ignore malformed client frames
            }
          }
        });

        const cleanup = () => {
          const currentRoom = this.wsRooms.get(orderId);
          if (currentRoom) {
            currentRoom.delete(clientConn);
            if (currentRoom.size === 0) {
              this.wsRooms.delete(orderId);
            }
          }
        };

        socket.on('close', cleanup);
        socket.on('error', cleanup);
        socket.on('end', cleanup);
      } catch {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
    });
  }
}

export const trackingHub = new RealTimeTrackingHub();
