/**
 * The scheduler's three tables in a RedJack save: loops, crickets and walks,
 * each written as RedJack.exe's own table (docs/engine/formats/savegame-v5.md,
 * "The scheduler tables") out of the port's model of it, and read back into it.
 *
 * Two clocks meet here. A loop's or a cricket's count is in PASSES, which is
 * what the port counts too. A loop made with a negative period runs on the
 * tick clock instead (Scheduler GameLoop.deadline), and its deadline (+6) is
 * zeroed on load, so it fires on the first pass after one (0x43da7e).
 *
 * Every pause is a nesting COUNTER in the engine (+2 of each record, one up
 * per pause and one down per resume), and the table is written as it stands, so
 * the count goes in as the port holds it — a slot paused twice is a 2 — and
 * comes back as that many pauses.
 */
import { pstrAt, writePstrAt } from "../df/binary";
import { TABLE } from "../df/savegame-v5";
import { isLogic, truthy, type Value } from "./interp";
import type { GameSession } from "./session";

const put16 = (d: Uint8Array, off: number, s: string): void => writePstrAt(d, off, s, 15);

/** format one loop argument as MDKitchen.exe 0x422c50 writes it into the +0x1e call string */
function formatLoopArg(v: Value): string {
  if (typeof v === "string") return `"${v}"`;
  if (isLogic(v)) return truthy(v) ? "true" : "false";
  return String(v);
}

function parseLoopScalar(tok: string): Value | null {
  const lower = tok.toLowerCase();
  if (lower === "true") return 1;
  if (lower === "false") return 0;
  if (!/^[+-]?\d+$/.test(tok)) return null;
  const num = Number(tok);
  return Number.isSafeInteger(num) ? num : null;
}

/** A quoted argument can contain commas, parentheses and significant spaces. */
function readLoopArg(text: string): { value: Value; rest: string } | null {
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    if (end < 0) return null;
    return { value: text.slice(1, end), rest: text.slice(end + 1).trimStart() };
  }
  const comma = text.indexOf(",");
  const end = comma < 0 ? text.length : comma;
  const value = parseLoopScalar(text.slice(0, end).trim());
  if (value === null) return null;
  return { value, rest: text.slice(end) };
}

/** Read a v5 call, also accepting the older bare handler form. */
function parseLoopCall(raw: string): { handler: string; args?: Value[] } | null {
  const trimmed = raw.trim();
  const open = trimmed.indexOf("(");
  const handler = open < 0 ? trimmed : trimmed.slice(0, open).trimEnd();
  if (!handler || /[)",]/.test(handler)) return null;
  if (open < 0) return { handler };
  if (!trimmed.endsWith(")")) return null;
  let rest = trimmed.slice(open + 1, -1).trim();
  if (!rest) return { handler };
  const args: Value[] = [];
  for (;;) {
    const arg = readLoopArg(rest);
    if (!arg) return null;
    args.push(arg.value);
    if (!arg.rest) return { handler, args };
    if (!arg.rest.startsWith(",")) return null;
    rest = arg.rest.slice(1).trimStart();
  }
}

// ---- loops (LOO*, 64 × 0x9e) ------------------------------------------------------

/** `makeloop`'s kinds as the engine numbers them (0x41bc00); there is no set kind */
const LOOP_KIND: Record<string, number> = { actor: 1, prop: 2, scene: 3, flat: 4 };
const KIND_NAME = ["", "actor", "prop", "scene", "flat"];

/** A live loop cannot be represented by the fixed fields of a v5 save. */
export class LoopSaveError extends Error {}

const CALL_LIMIT = 127;
const TARGET_LIMIT = 15;
const latin1 = (s: string): boolean => Array.from(s).every((c) => c.charCodeAt(0) <= 0xff);

/**
 * writePstrAt truncates and substitutes non-Latin-1 characters. Either can
 * change the callback. No escape for a quote in a string argument is known.
 */
function loopStatement(name: string, handler: string, args: Value[] = []): string {
  const detail = `Loop on ${name} calling ${handler}`;
  if (name.length > TARGET_LIMIT || !latin1(name)) {
    throw new LoopSaveError(`${detail} needs a target that fits in ${TARGET_LIMIT} Latin-1 bytes.`);
  }
  if (!handler || handler.trim() !== handler || /[()",]/.test(handler)) {
    throw new LoopSaveError(`${detail} needs a plain handler name.`);
  }
  if (args.some((v) => typeof v === "string" && v.includes('"'))) {
    throw new LoopSaveError(`${detail} has a double quote in a string argument.`);
  }
  if (args.some((v) => typeof v === "number" && !Number.isSafeInteger(v))) {
    throw new LoopSaveError(`${detail} has a number that cannot be saved as an integer.`);
  }
  const call = `${handler}(${args.map(formatLoopArg).join(",")})`;
  if (call.length > CALL_LIMIT || !latin1(call)) {
    throw new LoopSaveError(`${detail} must fit in ${CALL_LIMIT} Latin-1 bytes.`);
  }
  return call;
}

export function encodeLoops(session: GameSession): Uint8Array {
  const { slots, stride } = TABLE.loops;
  const out = new Uint8Array(slots * stride);
  const v = new DataView(out.buffer);
  let slot = 0;
  for (const l of session.scheduler.loops) {
    const kind = LOOP_KIND[l.kind];
    if (!kind || slot >= slots) {
      session.onLog(`savegame: a ${l.kind} loop on ${l.name} has no place in a RedJack save — left out`);
      continue;
    }
    const call = loopStatement(l.name, l.handler, l.args);
    const at = slot++ * stride;
    v.setInt16(at + 0x00, 1, true);
    v.setInt16(at + 0x02, l.paused ? Math.max(1, l.pauseDepth ?? 1) : 0, true);
    v.setInt16(at + 0x04, kind, true);
    // a clock loop's tick at +6 (never 0, which reads as a counted one) and no count
    const timed = l.deadline !== undefined;
    v.setInt32(at + 0x06, timed ? Math.max(1, l.deadline ?? 1) : 0, true);
    v.setInt32(at + 0x0a, timed ? 0 : Math.max(1, l.count), true);
    put16(out, at + 0x0e, l.name);
    writePstrAt(out, at + 0x1e, call, CALL_LIMIT);
  }
  return out;
}

function readLoopStatement(bytes: Uint8Array, at: number) {
  // A damaged length byte must not read through into the next field or slot.
  if (bytes[at + 0x0e] > TARGET_LIMIT || bytes[at + 0x1e] > CALL_LIMIT) return null;
  return parseLoopCall(pstrAt(bytes, at + 0x1e));
}

export function decodeLoops(session: GameSession, bytes: Uint8Array): void {
  const { slots, stride } = TABLE.loops;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < slots && (i + 1) * stride <= bytes.length; i++) {
    const at = i * stride;
    if (!v.getInt16(at, true)) continue;
    const kind = KIND_NAME[v.getInt16(at + 0x04, true)] ?? "";
    if (!kind) continue;
    // a timed loop's deadline is meaningless in another process and is zeroed
    // on load, which leaves its pass count, 0: it fires on the first pass
    const passes = v.getInt32(at + 0x06, true) ? 0 : v.getInt32(at + 0x0a, true);
    const parsed = readLoopStatement(bytes, at);
    if (!parsed) {
      session.onLog(`opengame: invalid loop in slot ${i} — left out`);
      continue;
    }
    const name = pstrAt(bytes, at + 0x0e);
    session.scheduler.restoreLoop(kind, name, parsed.handler, passes, 0, parsed.args);
    const l = session.scheduler.loops.at(-1);
    const pause = v.getInt16(at + 0x02, true);
    if (l && pause > 0) {
      l.paused = true;
      l.pauseDepth = pause;
    }
  }
}

// ---- crickets (BAL*, 16 × 0x54) ---------------------------------------------------

export function encodeCrickets(session: GameSession): Uint8Array {
  const { slots, stride } = TABLE.crickets;
  const out = new Uint8Array(slots * stride);
  const v = new DataView(out.buffer);
  session.scheduler.crickets.table.slice(0, slots).forEach((c, i) => {
    const at = i * stride;
    v.setInt16(at + 0x00, 1, true);
    v.setInt16(at + 0x02, c.paused ? Math.max(1, c.pauseDepth ?? 1) : 0, true);
    v.setInt32(at + 0x04, c.x, true);
    v.setInt32(at + 0x08, c.y, true);
    v.setInt32(at + 0x0c, c.radius, true);
    v.setInt32(at + 0x10, c.base, true);
    v.setInt32(at + 0x14, c.jitter, true);
    v.setInt32(at + 0x18, c.count, true);
    // the camera point it last measured from, the distance and bearing it
    // measured (0x41d870..0x41d8d1) and whether it is armed (0x41db35,
    // 0x41db5f), as the engine keeps them in the record it writes
    const m = c.measured;
    v.setInt32(at + 0x1c, m?.camX ?? 0, true);
    v.setInt32(at + 0x20, m?.camY ?? 0, true);
    v.setInt32(at + 0x24, m?.dist ?? 0, true);
    v.setInt32(at + 0x28, m?.bearing ?? 0, true);
    v.setInt16(at + 0x2c, c.armed ? 1 : 0, true);
    // the volume the mixer reads is recomputed every pass; −1 is its "not yet"
    v.setInt16(at + 0x2e, -1, true);
    put16(out, at + 0x34, c.setName);
    put16(out, at + 0x44, c.name);
  });
  return out;
}

export function decodeCrickets(session: GameSession, bytes: Uint8Array): void {
  const { slots, stride } = TABLE.crickets;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < slots && (i + 1) * stride <= bytes.length; i++) {
    const at = i * stride;
    if (!v.getInt16(at, true)) continue;
    session.scheduler.crickets.restore({
      name: pstrAt(bytes, at + 0x44),
      set: pstrAt(bytes, at + 0x34),
      x: v.getInt32(at + 0x04, true),
      y: v.getInt32(at + 0x08, true),
      radius: v.getInt32(at + 0x0c, true),
      base: v.getInt32(at + 0x10, true),
      jitter: v.getInt32(at + 0x14, true),
      next: v.getInt32(at + 0x18, true),
      armed: v.getInt16(at + 0x2c, true) !== 0,
      // a load puts the record back as it was written, the cache with it: the
      // first pass measures again only if the camera's point is not this one
      measured: {
        camX: v.getInt32(at + 0x1c, true),
        camY: v.getInt32(at + 0x20, true),
        dist: v.getInt32(at + 0x24, true),
        bearing: v.getInt32(at + 0x28, true),
      },
    });
    const c = session.scheduler.crickets.table.at(-1);
    const pause = v.getInt16(at + 0x02, true);
    if (c && pause > 0) {
      c.paused = true;
      c.pauseDepth = pause;
    }
  }
}

// ---- walks (WAL*, 16 × 0x80) and their routes (DRIV) ------------------------------

/** the walk modes (savegame-v5.md): a turn, a straight walk, a point, a route */
const MODE = { turn: 0, star: 1, xyz: 2, path: 3 } as const;

/** a route as a DRIV container: the length at 0x18, the count at 0x20, points from 0x34 */
function driv(points: { x: number; y: number; z: number; cum: number }[]): Uint8Array {
  const d = new Uint8Array(0x34 + points.length * 16);
  const v = new DataView(d.buffer);
  v.setUint32(0, 0x00050000, true);
  v.setUint32(4, 0x44524956, true); // 'DRIV'
  v.setInt32(0x18, Math.round(points.at(-1)?.cum ?? 0), true);
  v.setInt32(0x20, points.length, true);
  points.forEach((p, i) => {
    const at = 0x34 + i * 16;
    v.setInt32(at, p.x, true);
    v.setInt32(at + 4, p.y, true);
    v.setInt32(at + 8, p.z, true);
    v.setInt32(at + 12, Math.round(i ? p.cum - points[i - 1].cum : 0), true);
  });
  return d;
}

function undriv(d: Uint8Array): { x: number; y: number; z: number; cum: number }[] {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const out: { x: number; y: number; z: number; cum: number }[] = [];
  let cum = 0;
  for (let i = 0, n = v.getInt32(0x20, true); i < n && 0x34 + (i + 1) * 16 <= d.length; i++) {
    const at = 0x34 + i * 16;
    cum += i ? v.getInt32(at + 12, true) : 0;
    out.push({ x: v.getInt32(at, true), y: v.getInt32(at + 4, true), z: v.getInt32(at + 8, true), cum });
  }
  return out;
}

export function encodeWalks(
  session: GameSession,
  _handle: (file: string) => number,
): { table: Uint8Array; routes: Uint8Array[] } {
  const { slots, stride } = TABLE.walks;
  const out = new Uint8Array(slots * stride);
  const v = new DataView(out.buffer);
  const routes: Uint8Array[] = [];
  let slot = 0;
  for (const [key, w] of session.scheduler.walks) {
    if (slot >= slots) break;
    const a = session.actorRuntime.get(key);
    if (!a) continue;
    const at = slot++ * stride;
    let mode: number = MODE.star;
    if (w.turnOnly) mode = MODE.turn;
    else if (w.path) mode = MODE.path;
    else if (w.arriveStar === "custom") mode = MODE.xyz;
    v.setInt16(at + 0x00, 1, true);
    v.setInt16(at + 0x02, w.paused ? Math.max(1, w.pauseDepth ?? 1) : 0, true);
    v.setInt16(at + 0x04, mode, true);
    v.setInt32(at + 0x08, w.turnTo ?? -1, true);
    v.setInt32(at + 0x0c, a.deg, true);
    v.setInt32(at + 0x18, w.sx, true);
    v.setInt32(at + 0x1c, w.sy, true);
    v.setInt32(at + 0x20, w.sz, true);
    // a route slot's handle is non-zero, which is what tells the loader a DRIV follows
    v.setUint32(at + 0x24, w.path ? routes.length + 1 : 0, true);
    v.setInt32(at + 0x28, Math.round(w.progress), true);
    // the engine keeps start − target, the port target − start
    v.setInt32(at + 0x2c, -w.dx, true);
    v.setInt32(at + 0x30, -w.dy, true);
    v.setInt32(at + 0x34, -w.dz, true);
    v.setInt32(at + 0x38, Math.max(1, Math.round(w.dist)), true);
    put16(out, at + 0x40, a.name);
    put16(out, at + 0x50, w.arriveStar ?? "");
    if (w.path) routes.push(driv(w.path));
  }
  return { table: out, routes };
}

export function decodeWalks(
  session: GameSession,
  table: Uint8Array,
  routes: Uint8Array[],
  _file: (handle: number) => string,
): void {
  const { slots, stride } = TABLE.walks;
  const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let route = 0;
  for (let i = 0; i < slots && (i + 1) * stride <= table.length; i++) {
    const at = i * stride;
    if (!v.getInt16(at, true)) continue;
    const mode = v.getInt16(at + 0x04, true);
    const name = pstrAt(table, at + 0x40);
    const path = v.getUint32(at + 0x24, true) && routes[route] ? undriv(routes[route++]) : undefined;
    const turnTo = v.getInt32(at + 0x08, true);
    const ok = session.scheduler.restoreWalk(name, {
      turnOnly: mode === MODE.turn,
      paused: v.getInt16(at + 0x02, true) > 0,
      pauseDepth: Math.max(0, v.getInt16(at + 0x02, true)),
      turnTo: turnTo >= 0 ? turnTo : undefined,
      sx: v.getInt32(at + 0x18, true),
      sy: v.getInt32(at + 0x1c, true),
      sz: v.getInt32(at + 0x20, true),
      dx: -v.getInt32(at + 0x2c, true),
      dy: -v.getInt32(at + 0x30, true),
      dz: -v.getInt32(at + 0x34, true),
      dist: v.getInt32(at + 0x38, true),
      progress: v.getInt32(at + 0x28, true),
      arriveStar: pstrAt(table, at + 0x50) || undefined,
      path: path && path.length >= 2 ? path : undefined,
    });
    if (!ok) session.onLog(`opengame: ${name} was saved walking and is not in the reopened casts — left standing`);
  }
}
