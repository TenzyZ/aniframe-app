import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  CustomWorkerSignalingClient,
  PublicMultiRelaySignalingClient,
  RoomKeys,
  SignalingEnvelope,
  decodeMqttPackets,
  deriveRoomKeys,
  encodeMqttPublish,
  openEnvelope,
  sealEnvelope,
} from '../../services/webrtcSignaling';
import { WebRtcHostHub } from '../../services/webrtcHostHub';

const SDP = 'v=0\r\no=- 1 2 IN IP4 203.0.113.77\r\nsecret-sdp-marker\r\n';
const IP = '203.0.113.77';

/** Every byte a client put on any socket, including URLs. */
let wireLog: string[] = [];
let sockets: FakeWebSocket[] = [];

/** A tiny MQTT broker: like a public relay, it forwards each publish to every subscriber. */
class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = 'arraybuffer';
  topic: string | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    wireLog.push(url);
    sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }

  send(data: Uint8Array | string) {
    if (typeof data === 'string') {
      wireLog.push(data);
      return;
    }
    wireLog.push(new TextDecoder().decode(data));
    const packetType = data[0] >>> 4;
    if (packetType === 1) this.reply([0x20, 0x02, 0x00, 0x00]);
    if (packetType === 8) {
      this.topic = new TextDecoder().decode(data.subarray(6, data.length - 1));
      this.reply([0x90, 0x03, 0x00, 0x01, 0x00]);
    }
    if (packetType === 3) {
      const { topic } = decodeMqttPackets(data)[0];
      for (const socket of sockets) {
        if (socket.topic === topic) socket.reply(data);
      }
    }
  }

  reply(bytes: number[] | Uint8Array) {
    const data = new Uint8Array(bytes).buffer;
    queueMicrotask(() => this.onmessage?.({ data }));
  }

  close() {
    this.readyState = 3;
  }
}

/** Publishes arbitrary bytes on a topic, as anyone subscribed to the broker can. */
function inject(topic: string, payload: string) {
  const packet = encodeMqttPublish(topic, payload);
  for (const socket of sockets) {
    if (socket.topic === topic) socket.reply(packet);
  }
}

function makeClient(keys: RoomKeys, peerId: string) {
  return new PublicMultiRelaySignalingClient({ ...keys, peerId, relayUrls: ['wss://relay.test'] });
}

function envelope(keys: RoomKeys, over: Partial<SignalingEnvelope> = {}): SignalingEnvelope {
  return {
    v: 2,
    type: 'offer',
    roomHash: keys.roomHash,
    mid: `mid-${Math.random().toString(36).slice(2)}`,
    fromPeerId: 'guest-peer-4711',
    sdp: SDP,
    ts: Date.now(),
    ...over,
  };
}

let keys: RoomKeys;
let wrongKeys: RoomKeys;

beforeAll(async () => {
  keys = await deriveRoomKeys('ANI-7429', 'K8P2M9XQRT');
  wrongKeys = await deriveRoomKeys('ANI-7429', 'K8P2M9XQRS');
});

beforeEach(() => {
  wireLog = [];
  sockets = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Sealed signaling (protocol v2)', () => {
  it('refuses to derive keys without a secret or without WebCrypto', async () => {
    await expect(deriveRoomKeys('ANI-7429', '  ')).rejects.toThrow(/passcode/);
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    await expect(deriveRoomKeys('ANI-7429', 'K8P2M9XQRT')).rejects.toThrow(/secure page/);
  });

  it('keeps the key inside WebCrypto', () => {
    expect(keys.key.extractable).toBe(false);
    expect(keys.key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
  });

  it('puts no SDP, IP, peer id or message type on the wire', async () => {
    const host = makeClient(keys, 'host-peer-9001');
    const guest = makeClient(keys, 'guest-peer-4711');
    const received: SignalingEnvelope[] = [];
    host.onMessage((env) => received.push(env));
    await host.connect();
    await guest.connect();

    guest.send({ type: 'offer', fromPeerId: 'guest-peer-4711', toPeerId: 'host-peer-9001', sdp: SDP });
    guest.send({
      type: 'ice',
      fromPeerId: 'guest-peer-4711',
      candidate: { candidate: `candidate:1 1 udp 1 ${IP} 9 typ host` },
    });
    await vi.waitFor(() => expect(received).toHaveLength(2));

    const wire = wireLog.join('\n');
    for (const leak of [IP, 'secret-sdp-marker', 'peer-4711', 'peer-9001', 'offer', 'type', 'candidate']) {
      expect(wire).not.toContain(leak);
    }
    expect(wire).toContain(`aniframe/sig/v2/${keys.roomHash}`);
    expect(received[0].sdp).toBe(SDP);
    host.close();
    guest.close();
  });

  it('seals the custom Worker messages the same way, with a fresh IV each time', async () => {
    const client = new CustomWorkerSignalingClient({
      ...keys,
      peerId: 'guest-peer-4711',
      customSignalingUrl: 'wss://worker.test/signal',
    });
    await client.connect();
    wireLog = [];
    client.send({ type: 'offer', fromPeerId: 'guest-peer-4711', sdp: SDP });
    client.send({ type: 'offer', fromPeerId: 'guest-peer-4711', sdp: SDP });
    client.close();
    await vi.waitFor(() => expect(sockets[0].readyState).toBe(3));

    expect(wireLog).toHaveLength(2);
    const [first, second] = wireLog.map((w) => JSON.parse(w) as Record<string, string>);
    expect(Object.keys(first)).toEqual(['v', 'iv', 'ct']);
    expect(first.iv).not.toBe(second.iv);
    expect((await openEnvelope(wireLog[0], keys))?.sdp).toBe(SDP);
  });

  it('cannot be opened with the wrong secret, even on the right topic', async () => {
    expect(wrongKeys.roomHash).not.toBe(keys.roomHash);
    const wire = await sealEnvelope(envelope(keys), keys);
    expect(await openEnvelope(wire, keys)).not.toBeNull();
    expect(await openEnvelope(wire, wrongKeys)).toBeNull();
    expect(await openEnvelope(wire, { roomHash: keys.roomHash, key: wrongKeys.key })).toBeNull();
    expect(await openEnvelope(wire, { roomHash: wrongKeys.roomHash, key: keys.key })).toBeNull();
  });

  it('drops tampered, plain v1, stale and replayed messages before any handler', async () => {
    const host = makeClient(keys, 'host-peer-9001');
    const received: SignalingEnvelope[] = [];
    host.onMessage((env) => received.push(env));
    await host.connect();
    const topic = `aniframe/sig/v2/${keys.roomHash}`;

    const sealed = JSON.parse(await sealEnvelope(envelope(keys), keys)) as { ct: string };
    const flipped = (sealed.ct[0] === 'A' ? 'B' : 'A') + sealed.ct.slice(1);
    inject(topic, JSON.stringify({ ...sealed, ct: flipped }));
    inject(topic, JSON.stringify(envelope(keys)));
    inject(topic, JSON.stringify({ ...envelope(keys), v: 1 }));
    const elevenMinutes = 11 * 60 * 1000;
    inject(topic, await sealEnvelope(envelope(keys, { ts: Date.now() - elevenMinutes }), keys));
    inject(topic, await sealEnvelope(envelope(keys, { ts: Date.now() + elevenMinutes }), keys));
    const good = await sealEnvelope(envelope(keys, { mid: 'good' }), keys);
    inject(topic, good);
    inject(topic, good);
    inject(topic, await sealEnvelope(envelope(keys, { mid: 'sentinel' }), keys));

    await vi.waitFor(() => expect(received[received.length - 1]?.mid).toBe('sentinel'));
    expect(received.map((env) => env.mid)).toEqual(['good', 'sentinel']);
    host.close();
  });

  it('does not let someone who knows only the topic make the host hub handle an offer', async () => {
    let peerConnections = 0;
    class FakePeerConnection {
      connectionState = 'new';
      localDescription = null;
      onicecandidate = null;
      onconnectionstatechange = null;
      ondatachannel = null;
      constructor() {
        peerConnections += 1;
      }
      async setRemoteDescription() {}
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0\r\nanswer\r\n' };
      }
      async setLocalDescription() {}
      async addIceCandidate() {}
      close() {}
    }
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);

    const hub = new WebRtcHostHub({
      ...keys,
      hostPeerId: 'host-peer-9001',
      signalingClient: makeClient(keys, 'host-peer-9001'),
    });
    await hub.start();
    const topic = `aniframe/sig/v2/${keys.roomHash}`;

    inject(topic, JSON.stringify(envelope(keys, { fromPeerId: 'attacker' })));
    inject(topic, JSON.stringify({ ...envelope(keys, { fromPeerId: 'attacker' }), v: 1 }));
    const forged = { roomHash: keys.roomHash, key: wrongKeys.key };
    inject(topic, await sealEnvelope(envelope(keys, { fromPeerId: 'attacker' }), forged));
    await new Promise((r) => setTimeout(r, 50));
    expect(peerConnections).toBe(0);

    inject(topic, await sealEnvelope(envelope(keys), keys));
    await vi.waitFor(() => expect(peerConnections).toBe(1));
    hub.close();
  });

  it('keeps message order through the pending queue and sends a closing bye', async () => {
    const host = makeClient(keys, 'host-peer-9001');
    const received: SignalingEnvelope[] = [];
    host.onMessage((env) => received.push(env));
    await host.connect();

    const guest = makeClient(keys, 'guest-peer-4711');
    // Large offer first: unordered sealing or opening would let the small candidates overtake it
    guest.send({ type: 'offer', fromPeerId: 'guest-peer-4711', sdp: 'a'.repeat(48 * 1024) });
    for (let i = 0; i < 10; i++) {
      guest.send({ type: 'ice', fromPeerId: 'guest-peer-4711', candidate: { candidate: `c${i}` } });
    }
    await guest.connect();
    guest.send({ type: 'bye', fromPeerId: 'guest-peer-4711' });
    guest.close();

    await vi.waitFor(() => expect(received).toHaveLength(12));
    expect(received.map((env) => env.candidate?.candidate ?? env.type)).toEqual([
      'offer',
      ...Array.from({ length: 10 }, (_, i) => `c${i}`),
      'bye',
    ]);
    host.close();
  });
});
