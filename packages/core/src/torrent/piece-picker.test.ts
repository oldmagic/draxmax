import { describe, expect, it } from 'vitest';

/**
 * Regression tests for the piece picker in patches/webtorrent. Upstream updates every peer for
 * every received block and, near the end of a download, rescans the piece list once per missing
 * piece. Both block the event loop (and with it the Web UI) for seconds in real swarms.
 */
const torrentSpec = 'webtorrent/lib/torrent.js';
const raritySpec = 'webtorrent/lib/rarity-map.js';
const { default: Torrent } = (await import(torrentSpec)) as { default: { prototype: object } };
const { default: RarityMap } = (await import(raritySpec)) as {
  default: new (torrent: unknown) => { getRarestPiece(filter: (i: number) => boolean): number };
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
    let scans = 0;
    const scan = torrent._rarityMap.getRarestPiece.bind(torrent._rarityMap);
    torrent._rarityMap.getRarestPiece = (filter) => (scans++, scan(filter));
    torrent._updateWire(wires[0]!);
    expect(wires[0]!.requests).toHaveLength(0);
    expect(scans).toBeLessThan(5);
  });

  it('still takes blocks over from a much slower peer', () => {
    const [fast, slow] = [makeWire(400_000), makeWire(1_000)];
    const torrent = makeTorrent(10, [fast, slow], true);
    slow.requests.push({ piece: 3, offset: 0, cb: () => {} });
    torrent._updateWire(fast);
    expect(fast.requests.map((r) => r.piece)).toContain(3);
  });
});
