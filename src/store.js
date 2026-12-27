// In-memory state. One Node process = one thread, so any synchronous block is atomic.
export const users = new Map(), orders = new Map(), offers = new Map(), idempotency = new Map(), events = new Set();

// Geo index: riders bucketed into ~1.1 km cells, so a search only scans nearby cells.
const CELL = 0.01, cells = new Map();
const key = (x, y) => `${x}:${y}`;
export function moveRider(rider, loc) {
  const next = key(Math.floor(loc.lat / CELL), Math.floor(loc.lng / CELL));
  if (rider.cell !== next) {
    cells.get(rider.cell)?.delete(rider.id);
    if (!cells.has(next)) cells.set(next, new Set());
    cells.get(next).add(rider.id);
    rider.cell = next;
  }
  rider.location = loc;
  rider.lastPing = Date.now();
}
export const isOnline = r => Date.now() - (r.lastPing || 0) < Number(process.env.OFFLINE_MS || 60000);
export function ridersNear(p, radiusKm) {
  const cx = Math.floor(p.lat / CELL), cy = Math.floor(p.lng / CELL);
  const dx = Math.ceil(radiusKm / 1.1), dy = Math.ceil(radiusKm / (1.1 * Math.cos(p.lat * Math.PI / 180)));
  const found = [];
  for (let x = cx - dx; x <= cx + dx; x++)
    for (let y = cy - dy; y <= cy + dy; y++)
      for (const id of cells.get(key(x, y)) || []) found.push(users.get(id));
  return found.filter(isOnline);
}
