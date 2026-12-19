import { describe, expect, it, vi } from 'vitest';

/**
 * Regression tests for the piece picker in patches/webtorrent. Upstream updates every peer for
 * every received block, searches again for every block of a burst, and rescans the piece list once
 * per missing piece. All of these block the event loop (and with it the Web UI) for seconds.
 */
const torrentSpec = 'webtorrent/lib/torrent.js';
const raritySpec = 'webtorrent/lib/rarity-map.js';
const { default: Torrent } = (await import(torrentSpec)) as { default: { prototype: object } };
const { default: RarityMap } = (await import(raritySpec)) as {
  default: new (torrent: unknown) => { recalculate(): void };
};

type Callback = (err: Error | null, chunk?: Uint8Array) => void;

function makeWire(speed: number) {
  return {
    peerPieces: { get: () => true },
    requests: [] as { piece: number; offset: number; cb: Callback }[],
    downloaded: 1,
    peerChoking: false,
    downloadSpeed: () => speed,
    on() {},
    once() {},
    request(piece: number, offset: number, _length: number, cb: Callback) {
      this.requests.push({ piece, offset, cb });
    },
  };
}
type FakeWire = ReturnType<typeof makeWire>;

/** A torrent with just enough state for `_updateWire`. */
function makeTorrent(pieceCount: number, wires: FakeWire[], reserved: boolean) {
  const pieces = Array.from({ length: pieceCount }, () => ({
    _reservations: reserved ? 4 : 0,
    _chunks: 4,
    _cancellations: [] as number[],
    _buffer: null,
    missing: 4 * 16384,
    reserve() {
      if (this._cancellations.length) return this._cancellations.pop()!;
      return this._reservations < this._chunks ? this._reservations++ : -1;
    },
    cancel(i: number) {
      this._cancellations.push(i);
    },
    chunkOffset: (i: number) => i * 16384,
    chunkLength: () => 16384,
    set: () => false, // never the block that completes the piece
  }));
  const selection = { from: 0, to: pieceCount - 1, offset: 0, priority: 0 };
  const torrent = Object.assign(Object.create(Torrent.prototype) as object, {
    strategy: 'rarest',
    ready: true,
    destroyed: false,
    bitfield: { get: () => false },
    pieces,
    wires,
    _critical: [],
    _reservations: pieces.map(() => (reserved ? [wires[1]] : [])),
    _selections: { length: 1, get: () => selection, swap() {} },
    _debug() {},
    emit() {},
    on() {},
  }) as unknown as {
    _rarityMap: InstanceType<typeof RarityMap>;
    _updateWire(wire: FakeWire): void;
    _updateWireWrapper(): void;
  };
  torrent._rarityMap = new RarityMap(torrent);
  return torrent;
}

describe('webtorrent piece picker (patches/webtorrent)', () => {
  it('does not update the whole swarm for every received block', async () => {
    const wire = makeWire(1_000_000);
    const torrent = makeTorrent(50, [wire], false);
    let swarmUpdates = 0;
    torrent._updateWireWrapper = () => void swarmUpdates++;
    torrent._updateWire(wire);
    const blocks = wire.requests.splice(0);
    expect(blocks.length).toBeGreaterThan(20);
    for (const b of blocks) b.cb(null, new Uint8Array(16384));
    await new Promise((r) => setTimeout(r, 20));
    // The peer that delivered is topped up right away; the others wait for the shared update.
    expect(wire.requests.length).toBeGreaterThan(0);
    expect(swarmUpdates).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(swarmUpdates).toBe(1);
  });

  it('scans once, not once per piece, when every block is in flight elsewhere', () => {
    const wires = [makeWire(400_000), makeWire(400_000)];
    const torrent = makeTorrent(2000, wires, true);
    let lookups = 0;
    wires[0]!.peerPieces = { get: () => (lookups++, true) };
    torrent._updateWire(wires[0]!);
    expect(wires[0]!.requests).toHaveLength(0);
    expect(lookups).toBeLessThan(5 * 2000);
  });

  it('still takes blocks over from a much slower peer', () => {
    const [fast, slow] = [makeWire(400_000), makeWire(1_000)];
    const torrent = makeTorrent(10, [fast, slow], true);
    slow.requests.push({ piece: 3, offset: 0, cb: () => {} });
    torrent._updateWire(fast);
    expect(fast.requests.map((r) => r.piece)).toContain(3);
  });

  it('searches once for a burst of blocks, and not again while there is nothing to request', async () => {
    const wire = makeWire(1_000_000);
    const torrent = makeTorrent(50, [wire], false);
    torrent._updateWire(wire);
    const blocks = wire.requests.splice(0);
    let updates = 0;
    const update = torrent._updateWire.bind(torrent);
    torrent._updateWire = (w) => (updates++, update(w));
    wire.peerPieces = { get: () => false }; // the peer has nothing more to offer
    for (const b of blocks.splice(0, 20)) b.cb(null, new Uint8Array(16384));
    await new Promise((r) => setTimeout(r, 20));
    expect(updates).toBe(1);
    for (const b of blocks.splice(0, 20)) b.cb(null, new Uint8Array(16384));
    await new Promise((r) => setTimeout(r, 20));
    expect(updates).toBe(1);
    // The shared update picks the peer up again once it has something to offer.
    wire.peerPieces = { get: () => true };
    await new Promise((r) => setTimeout(r, 200));
    expect(wire.requests.length).toBeGreaterThan(0);
  });

  it('lets other work run while many peers are being updated', async () => {
    const wires = Array.from({ length: 10 }, () => makeWire(1_000_000));
    const torrent = makeTorrent(50, wires, false);
    let updates = 0;
    torrent._updateWire = () => {
      updates++;
      const until = performance.now() + 12;
      while (performance.now() < until);
    };
    torrent._updateWireWrapper();
    await new Promise((r) => setTimeout(r, 5));
    expect(updates).toBeLessThan(10);
    await vi.waitFor(() => expect(updates).toBe(10));
  });
});
