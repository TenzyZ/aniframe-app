/**
 * Zero-Cost Pluggable WebRTC Signaling Client (protocol v2).
 *
 * Exchanges ONLY small SDP offer/answer and ICE candidate envelopes (zero drawing traffic).
 * PBKDF2-SHA-256 over the room secret, salted with the room code, gives the topic id (`roomHash`)
 * and an AES-256-GCM key that seals every envelope. Relays and their subscribers still see the
 * topic id, message sizes and timing, but reading, forging or altering a message needs the secret.
 */

import { t } from '../i18n';

export type SignalingMessageType = 'offer' | 'answer' | 'ice' | 'room-full' | 'bye';

export interface SignalingEnvelope {
  v: 2;
  type: SignalingMessageType;
  roomHash: string;
  mid: string;
  fromPeerId: string;
  toPeerId?: string;
  sdp?: string;
  sdpType?: 'offer' | 'answer';
  candidate?: {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    usernameFragment?: string | null;
  };
  reason?: string;
  ts: number;
}

export interface P2pRoomCredentials {
  roomCode: string; // e.g. "ANI-7429"
  roomSecret: string; // e.g. "K8P2M9XQRT"
  joinCode: string; // e.g. "ANI-7429-K8P2M9XQRT"
}

export interface RoomKeys {
  roomHash: string; // 64-char hex topic id
  key: CryptoKey; // non-extractable AES-256-GCM key
}

export interface ISignalingClient {
  connect(): Promise<void>;
  send(msg: Omit<SignalingEnvelope, 'v' | 'roomHash' | 'mid' | 'ts'>): void;
  onMessage(handler: (msg: SignalingEnvelope) => void): () => void;
  onError(handler: (err: Error) => void): () => void;
  close(): void;
}

export interface SignalingClientOptions extends RoomKeys {
  peerId: string;
  customSignalingUrl?: string;
  relayUrls?: string[];
  connectTimeoutMs?: number;
}

export const DEFAULT_PUBLIC_SIGNALING_RELAYS: readonly string[] = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

const MAX_SIGNALING_JSON_CHARS = 64 * 1024;
const MAX_SDP_CHARS = 48 * 1024;
const MAX_CANDIDATE_CHARS = 4 * 1024;
const MAX_PEER_ID_CHARS = 128;
// Sealed form of the largest envelope: base64 adds a third, plus the GCM tag and the wrapper.
const MAX_WIRE_CHARS = 96 * 1024;
const MAX_MESSAGE_AGE_MS = 10 * 60 * 1000;
const MAX_SEEN_MIDS = 4096;
const ALLOWED_SIGNALING_TYPES = new Set<SignalingMessageType>([
  'offer',
  'answer',
  'ice',
  'room-full',
  'bye',
]);

const SECRET_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SECRET_LENGTH = 10;
const PBKDF2_ITERATIONS = 600_000;
const KDF_SALT = 'aniframe-p2p-v2:';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('No secure random number generator is available');
  }
  crypto.getRandomValues(out);
  return out;
}

export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function normalizeRoomSecret(raw: string | undefined): string {
  return (raw || '').trim().toUpperCase();
}

export async function deriveRoomKeys(roomCode: string, roomSecret: string): Promise<RoomKeys> {
  const secret = normalizeRoomSecret(roomSecret);
  if (!secret) {
    throw new Error(t('Enter the room passcode to join this P2P room.'));
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(t('P2P rooms need a secure page. Open Aniframe over HTTPS or use the app.'));
  }
  const material = await subtle.importKey('raw', textEncoder.encode(secret), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: textEncoder.encode(`${KDF_SALT}${normalizeRoomCode(roomCode)}`),
        iterations: PBKDF2_ITERATIONS,
      },
      material,
      512
    )
  );
  const roomHash = Array.from(bits.subarray(0, 32), (b) => b.toString(16).padStart(2, '0')).join('');
  const key = await subtle.importKey('raw', bits.subarray(32), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
  return { roomHash, key };
}

export function generateP2pRoomCredentials(): P2pRoomCredentials {
  const rb = randomBytes(2 + SECRET_LENGTH);
  // 4-digit human-friendly code: ANI-1000 .. ANI-9999
  const num = 1000 + (((rb[0] << 8) | rb[1]) % 9000);
  const roomCode = `ANI-${num}`;
  // Unambiguous room secret (the 32-char alphabet divides 256, so no modulo bias)
  let roomSecret = '';
  for (let i = 0; i < SECRET_LENGTH; i++) {
    roomSecret += SECRET_ALPHABET[rb[2 + i] % SECRET_ALPHABET.length];
  }
  const joinCode = `${roomCode}-${roomSecret}`;
  return { roomCode, roomSecret, joinCode };
}

function constantTimeStrEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Strictly validates an untrusted signaling JSON payload against the expected roomHash.
 * Drops malformed, oversized, or cross-room payloads.
 */
export function validateSignalingMessage(
  raw: unknown,
  expectedRoomHash: string
): SignalingEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (obj.v !== 2) return null;
  if (typeof obj.type !== 'string' || !ALLOWED_SIGNALING_TYPES.has(obj.type as SignalingMessageType)) {
    return null;
  }
  if (
    typeof obj.roomHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(obj.roomHash) ||
    !constantTimeStrEqual(obj.roomHash, expectedRoomHash)
  ) {
    return null;
  }
  if (
    typeof obj.fromPeerId !== 'string' ||
    obj.fromPeerId.trim().length === 0 ||
    obj.fromPeerId.length > MAX_PEER_ID_CHARS
  ) {
    return null;
  }
  if (
    obj.toPeerId !== undefined &&
    (typeof obj.toPeerId !== 'string' || obj.toPeerId.length > MAX_PEER_ID_CHARS)
  ) {
    return null;
  }
  if (typeof obj.mid !== 'string' || obj.mid.length === 0 || obj.mid.length > 64) {
    return null;
  }
  if (typeof obj.ts !== 'number' || !Number.isFinite(obj.ts)) {
    return null;
  }

  const type = obj.type as SignalingMessageType;
  const out: SignalingEnvelope = {
    v: 2,
    type,
    roomHash: obj.roomHash,
    mid: obj.mid,
    fromPeerId: obj.fromPeerId,
    ...(obj.toPeerId ? { toPeerId: obj.toPeerId } : {}),
    ts: obj.ts,
  };

  if (type === 'offer' || type === 'answer') {
    if (
      typeof obj.sdp !== 'string' ||
      obj.sdp.length === 0 ||
      obj.sdp.length > MAX_SDP_CHARS
    ) {
      return null;
    }
    out.sdp = obj.sdp;
    out.sdpType = type;
  } else if (type === 'ice') {
    if (!obj.candidate || typeof obj.candidate !== 'object' || Array.isArray(obj.candidate)) {
      return null;
    }
    const cand = obj.candidate as Record<string, unknown>;
    if (typeof cand.candidate !== 'string' || cand.candidate.length > MAX_CANDIDATE_CHARS) {
      return null;
    }
    out.candidate = {
      candidate: cand.candidate,
      sdpMid: typeof cand.sdpMid === 'string' || cand.sdpMid === null ? cand.sdpMid : undefined,
      sdpMLineIndex:
        typeof cand.sdpMLineIndex === 'number' || cand.sdpMLineIndex === null
          ? cand.sdpMLineIndex
          : undefined,
      usernameFragment:
        typeof cand.usernameFragment === 'string' || cand.usernameFragment === null
          ? cand.usernameFragment
          : undefined,
    };
  } else if (type === 'room-full' || type === 'bye') {
    if (typeof obj.reason === 'string') {
      out.reason = obj.reason.slice(0, 200);
    }
  }

  return out;
}

function makeMessageId(): string {
  const b = randomBytes(6);
  let hex = '';
  for (let i = 0; i < b.length; i++) {
    hex += b[i].toString(16).padStart(2, '0');
  }
  return `${Date.now().toString(36)}-${hex}`;
}

// --- Sealed envelopes: the only form that goes on the wire ---

type OutgoingSignalingMessage = Omit<SignalingEnvelope, 'v' | 'roomHash' | 'mid' | 'ts'>;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** Wire format: `{"v":2,"iv":"<base64, 12 bytes>","ct":"<base64, ciphertext + GCM tag>"}`. */
export async function sealEnvelope(env: SignalingEnvelope, keys: RoomKeys): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: textEncoder.encode(keys.roomHash) },
    keys.key,
    textEncoder.encode(JSON.stringify(env))
  );
  return JSON.stringify({ v: 2, iv: toBase64(iv), ct: toBase64(new Uint8Array(sealed)) });
}

/** Returns null unless the message was sealed for this room, is well formed and is recent. */
export async function openEnvelope(
  wire: string,
  keys: RoomKeys
): Promise<SignalingEnvelope | null> {
  if (wire.length > MAX_WIRE_CHARS) return null;
  try {
    const sealed = JSON.parse(wire) as { v?: unknown; iv?: unknown; ct?: unknown };
    if (sealed.v !== 2 || typeof sealed.iv !== 'string' || typeof sealed.ct !== 'string') {
      return null;
    }
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(sealed.iv),
        additionalData: textEncoder.encode(keys.roomHash),
      },
      keys.key,
      fromBase64(sealed.ct)
    );
    const env = validateSignalingMessage(JSON.parse(textDecoder.decode(plain)), keys.roomHash);
    return env && Math.abs(Date.now() - env.ts) <= MAX_MESSAGE_AGE_MS ? env : null;
  } catch {
    return null;
  }
}

/** Seals outgoing and opens incoming envelopes, each direction strictly in call order. */
class SealedChannel {
  private readonly options: SignalingClientOptions;
  private sending: Promise<void> = Promise.resolve();
  private receiving: Promise<void> = Promise.resolve();
  private seenMids = new Set<string>();

  constructor(options: SignalingClientOptions) {
    this.options = options;
  }

  send(msg: OutgoingSignalingMessage, publish: (wire: string) => void): void {
    const full: SignalingEnvelope = {
      ...msg,
      v: 2,
      roomHash: this.options.roomHash,
      mid: makeMessageId(),
      ts: Date.now(),
    };
    if (JSON.stringify(full).length > MAX_SIGNALING_JSON_CHARS) return;
    this.sending = this.sending
      .then(async () => publish(await sealEnvelope(full, this.options)))
      .catch(() => {});
  }

  receive(wire: string, deliver: (env: SignalingEnvelope) => void): void {
    this.receiving = this.receiving
      .then(async () => {
        const env = await openEnvelope(wire, this.options);
        if (!env) return;
        if (env.fromPeerId === this.options.peerId) return;
        if (env.toPeerId && env.toPeerId !== this.options.peerId) return;
        if (this.seenMids.has(env.mid)) return;

        this.seenMids.add(env.mid);
        if (this.seenMids.size > MAX_SEEN_MIDS) {
          const oldest = this.seenMids.values().next().value;
          if (oldest !== undefined) this.seenMids.delete(oldest);
        }
        deliver(env);
      })
      .catch(() => {});
  }

  /** Resolves once every send queued so far has been published. */
  flushed(): Promise<void> {
    return this.sending;
  }
}

// --- Minimal dependency-free MQTT v3.1.1 over WebSocket codec (QoS 0 pub/sub) ---

function encodeMqttRemainingLength(len: number): number[] {
  const out: number[] = [];
  let x = len;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 0x80;
    out.push(encodedByte);
  } while (x > 0);
  return out;
}

function encodeMqttString(str: string): Uint8Array {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >>> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function encodeMqttConnect(clientId: string, keepAliveSec = 30): Uint8Array {
  const protoName = encodeMqttString('MQTT');
  const varHeader = concatBytes([
    protoName,
    new Uint8Array([0x04, 0x02, (keepAliveSec >>> 8) & 0xff, keepAliveSec & 0xff]),
  ]);
  const payload = encodeMqttString(clientId);
  const remLen = encodeMqttRemainingLength(varHeader.length + payload.length);
  return concatBytes([new Uint8Array([0x10, ...remLen]), varHeader, payload]);
}

export function encodeMqttSubscribe(packetId: number, topic: string): Uint8Array {
  const topicBytes = encodeMqttString(topic);
  const body = concatBytes([
    new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff]),
    topicBytes,
    new Uint8Array([0x00]), // QoS 0
  ]);
  const remLen = encodeMqttRemainingLength(body.length);
  return concatBytes([new Uint8Array([0x82, ...remLen]), body]);
}

export function encodeMqttPublish(topic: string, textPayload: string): Uint8Array {
  const topicBytes = encodeMqttString(topic);
  const payloadBytes = textEncoder.encode(textPayload);
  const remLen = encodeMqttRemainingLength(topicBytes.length + payloadBytes.length);
  return concatBytes([new Uint8Array([0x30, ...remLen]), topicBytes, payloadBytes]);
}

export function decodeMqttPackets(
  buf: Uint8Array
): Array<{ packetType: number; topic?: string; payload?: string }> {
  const results: Array<{ packetType: number; topic?: string; payload?: string }> = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const headerByte = buf[offset];
    const packetType = (headerByte >>> 4) & 0x0f;
    const qos = (headerByte >>> 1) & 0x03;

    let multiplier = 1;
    let remLen = 0;
    let idx = offset + 1;
    let digit = 0;
    let validVarInt = false;

    while (idx < buf.length && multiplier <= 128 * 128 * 128) {
      digit = buf[idx++];
      remLen += (digit & 0x7f) * multiplier;
      if ((digit & 0x80) === 0) {
        validVarInt = true;
        break;
      }
      multiplier *= 128;
    }
    if (!validVarInt || idx + remLen > buf.length) break;

    const packetEnd = idx + remLen;
    if (packetType === 3) {
      // PUBLISH
      if (idx + 2 <= packetEnd) {
        const topicLen = (buf[idx] << 8) | buf[idx + 1];
        idx += 2;
        if (idx + topicLen <= packetEnd) {
          const topic = textDecoder.decode(buf.subarray(idx, idx + topicLen));
          idx += topicLen;
          if (qos > 0) idx += 2; // skip packetId for QoS 1/2
          if (idx <= packetEnd) {
            const payload = textDecoder.decode(buf.subarray(idx, packetEnd));
            results.push({ packetType, topic, payload });
          }
        }
      }
    } else {
      results.push({ packetType });
    }

    offset = packetEnd;
  }

  return results;
}

/**
 * Default zero-setup public multi-relay WSS signaling adapter.
 * Connects to free public MQTT-over-WSS brokers in parallel for automatic failover
 * and deduplicates envelopes by `mid`.
 */
export class PublicMultiRelaySignalingClient implements ISignalingClient {
  private readonly channel: SealedChannel;
  private readonly relayUrls: readonly string[];
  private readonly connectTimeoutMs: number;
  private readonly topic: string;

  private sockets = new Map<string, WebSocket>();
  private readyRelays = new Set<string>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private messageHandlers = new Set<(msg: SignalingEnvelope) => void>();
  private errorHandlers = new Set<(err: Error) => void>();
  private pendingOutgoing: string[] = [];
  private hasEverConnected = false;
  private closed = false;

  constructor(options: SignalingClientOptions) {
    this.channel = new SealedChannel(options);
    this.relayUrls =
      options.relayUrls && options.relayUrls.length > 0
        ? options.relayUrls
        : DEFAULT_PUBLIC_SIGNALING_RELAYS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 12_000;
    this.topic = `aniframe/sig/v2/${options.roomHash}`;
  }

  private scheduleRelayReconnect(relayUrl: string): void {
    if (this.closed || !this.hasEverConnected) return;
    if (this.reconnectTimers.has(relayUrl) || this.sockets.has(relayUrl)) return;

    const attempt = (this.reconnectAttempts.get(relayUrl) ?? 0) + 1;
    this.reconnectAttempts.set(relayUrl, attempt);
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(attempt - 1, 4)));

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(relayUrl);
      if (this.closed) return;
      this.openRelaySocket(relayUrl);
    }, delayMs);
    this.reconnectTimers.set(relayUrl, timer);
  }

  private openRelaySocket(
    relayUrl: string,
    onInitialReady?: (url: string) => void,
    onInitialFailed?: (url: string) => void
  ): void {
    if (this.closed) return;
    const prevTimer = this.reconnectTimers.get(relayUrl);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.reconnectTimers.delete(relayUrl);
    }

    try {
      const ws = new WebSocket(relayUrl, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.sockets.set(relayUrl, ws);

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          return;
        }
        // Random, so that no peer id appears on the wire outside a sealed envelope
        const clientId = `ink-${Math.random().toString(36).slice(2, 12)}`;
        ws.send(encodeMqttConnect(clientId, 30) as unknown as ArrayBuffer);
      };

      ws.onmessage = async (ev) => {
        if (this.closed) return;
        try {
          const rawBuf =
            ev.data instanceof ArrayBuffer
              ? new Uint8Array(ev.data)
              : ev.data instanceof Blob
                ? new Uint8Array(await ev.data.arrayBuffer())
                : null;
          if (!rawBuf) return;

          const packets = decodeMqttPackets(rawBuf);
          for (const pkt of packets) {
            if (pkt.packetType === 2) {
              // CONNACK -> subscribe to roomHash topic
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(encodeMqttSubscribe(1, this.topic) as unknown as ArrayBuffer);
              }
            } else if (pkt.packetType === 9) {
              // SUBACK -> relay ready
              this.reconnectAttempts.delete(relayUrl);
              this.readyRelays.add(relayUrl);
              this.flushPending();
              onInitialReady?.(relayUrl);
            } else if (pkt.packetType === 3 && pkt.topic === this.topic && pkt.payload) {
              this.handleIncomingPayload(pkt.payload);
            }
          }
        } catch {
          // ignore malformed relay frames
        }
      };

      ws.onerror = () => {
        if (!this.readyRelays.has(relayUrl)) {
          onInitialFailed?.(relayUrl);
        }
      };

      ws.onclose = () => {
        const wasCurrent = this.sockets.get(relayUrl) === ws;
        if (wasCurrent) {
          this.readyRelays.delete(relayUrl);
          this.sockets.delete(relayUrl);
        }
        onInitialFailed?.(relayUrl);
        if (!this.closed && this.hasEverConnected) {
          this.scheduleRelayReconnect(relayUrl);
        }
      };
    } catch {
      onInitialFailed?.(relayUrl);
      if (!this.closed && this.hasEverConnected) {
        this.scheduleRelayReconnect(relayUrl);
      }
    }
  }

  public connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('Signaling client already closed'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const failedRelays = new Set<string>();

      const timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(
            new Error(
              'Could not reach public WebRTC signaling relays. Check your internet connection or configure a custom signaling Worker URL.'
            )
          );
        }
      }, this.connectTimeoutMs);

      const markReady = (relayUrl: string) => {
        this.hasEverConnected = true;
        this.readyRelays.add(relayUrl);
        this.flushPending();
        if (!settled) {
          settled = true;
          clearTimeout(timeoutId);
          this.startKeepAlive();
          resolve();
        }
      };

      const markFailed = (relayUrl: string) => {
        if (settled) return;
        failedRelays.add(relayUrl);
        if (failedRelays.size >= this.relayUrls.length) {
          settled = true;
          clearTimeout(timeoutId);
          reject(new Error('All public WebRTC signaling relays failed to connect.'));
        }
      };

      for (const relayUrl of this.relayUrls) {
        this.openRelaySocket(relayUrl, markReady, markFailed);
      }
    });
  }

  private startKeepAlive(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      const ping = new Uint8Array([0xc0, 0x00]);
      for (const [url, ws] of this.sockets.entries()) {
        if (this.readyRelays.has(url) && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(ping as unknown as ArrayBuffer);
          } catch {
            // ignore
          }
        }
      }
    }, 20_000);
  }

  private flushPending(): void {
    if (this.pendingOutgoing.length === 0 || this.readyRelays.size === 0) return;
    const queued = this.pendingOutgoing.splice(0, this.pendingOutgoing.length);
    for (const wire of queued) {
      this.publishRaw(wire);
    }
  }

  private publishRaw(wire: string): void {
    const packet = encodeMqttPublish(this.topic, wire);
    for (const [url, ws] of this.sockets.entries()) {
      if (this.readyRelays.has(url) && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(packet as unknown as ArrayBuffer);
        } catch {
          // ignore single relay failure
        }
      }
    }
  }

  private handleIncomingPayload(wire: string): void {
    this.channel.receive(wire, (env) => {
      if (this.closed) return;
      this.messageHandlers.forEach((h) => h(env));
    });
  }

  public send(msg: OutgoingSignalingMessage): void {
    if (this.closed) return;
    this.channel.send(msg, (wire) => {
      if (this.readyRelays.size === 0) {
        if (this.pendingOutgoing.length < 64) {
          this.pendingOutgoing.push(wire);
        }
        return;
      }
      this.publishRaw(wire);
    });
  }

  public onMessage(handler: (msg: SignalingEnvelope) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  public onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  public close(): void {
    this.closed = true;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const ws of this.sockets.values()) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
    }
    // Sends already queued (the closing `bye`) go out before the sockets close.
    void this.channel.flushed().then(() => {
      for (const ws of this.sockets.values()) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      this.sockets.clear();
      this.readyRelays.clear();
      this.pendingOutgoing = [];
    });
  }
}

/**
 * Custom Cloudflare Worker WebSocket signaling adapter.
 * Connects to `wss://<worker-domain>/signal?roomHash=<64-hex>&peerId=<peerId>`
 * matching `docs/cloudflare-signaling-worker.js`.
 */
export class CustomWorkerSignalingClient implements ISignalingClient {
  private readonly channel: SealedChannel;
  private readonly roomHash: string;
  private readonly peerId: string;
  private readonly workerUrl: string;
  private readonly connectTimeoutMs: number;
  private ws: WebSocket | null = null;
  private messageHandlers = new Set<(msg: SignalingEnvelope) => void>();
  private errorHandlers = new Set<(err: Error) => void>();
  private closed = false;

  constructor(options: SignalingClientOptions & { customSignalingUrl: string }) {
    this.channel = new SealedChannel(options);
    this.roomHash = options.roomHash;
    this.peerId = options.peerId;
    this.workerUrl = options.customSignalingUrl.trim();
    this.connectTimeoutMs = options.connectTimeoutMs ?? 12_000;
  }

  public connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('Signaling client already closed'));
    }

    let finalUrl: string;
    try {
      const parsed = new URL(this.workerUrl);
      if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
      if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
      if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
        return Promise.reject(new Error('Custom signaling URL must use wss:// or https://'));
      }
      parsed.searchParams.set('roomHash', this.roomHash);
      parsed.searchParams.set('peerId', this.peerId);
      finalUrl = parsed.toString();
    } catch {
      return Promise.reject(new Error('Invalid custom signaling Worker URL'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.ws?.close();
          reject(new Error('Timed out connecting to custom signaling server'));
        }
      }, this.connectTimeoutMs);

      try {
        const ws = new WebSocket(finalUrl);
        this.ws = ws;

        ws.onopen = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeoutId);
            resolve();
          }
        };

        ws.onmessage = (ev) => {
          if (this.closed || typeof ev.data !== 'string') return;
          this.channel.receive(ev.data, (env) => {
            if (this.closed) return;
            this.messageHandlers.forEach((h) => h(env));
          });
        };

        ws.onerror = () => {
          const err = new Error('Custom signaling server connection error');
          this.errorHandlers.forEach((h) => h(err));
          if (!settled) {
            settled = true;
            clearTimeout(timeoutId);
            reject(err);
          }
        };

        ws.onclose = () => {
          if (this.ws === ws) this.ws = null;
          if (!settled) {
            settled = true;
            clearTimeout(timeoutId);
            reject(new Error('Custom signaling server closed before ready'));
          }
        };
      } catch (err: unknown) {
        clearTimeout(timeoutId);
        reject(err instanceof Error ? err : new Error('Failed to open signaling WebSocket'));
      }
    });
  }

  public send(msg: OutgoingSignalingMessage): void {
    const ws = this.ws;
    if (this.closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    this.channel.send(msg, (wire) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(wire);
    });
  }

  public onMessage(handler: (msg: SignalingEnvelope) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  public onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  public close(): void {
    this.closed = true;
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    void this.channel.flushed().then(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
  }
}

export function createSignalingClient(options: SignalingClientOptions): ISignalingClient {
  const customUrl = (options.customSignalingUrl || '').trim();
  if (customUrl) {
    return new CustomWorkerSignalingClient({ ...options, customSignalingUrl: customUrl });
  }
  return new PublicMultiRelaySignalingClient(options);
}
