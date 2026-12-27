import { BinaryReader } from "./binary";
import { ByteOrder, PC, detectByteOrder, little } from "./byte-order";

/**
 * Every DreamFactory file is a sequence of "containers" indexed by a
 * position table that follows the 1024-byte file header.
 * Port of DFfile::readFileIntoMemory (dfet/libs/DFfile/DFfile.cpp).
 */
export interface Container {
  id: number;
  data: Uint8Array;
  /** true for a number with no container behind it (its `data` is a zeroed stand-in) */
  gap?: boolean;
}

/**
 * An index into {@link DFContainerFile.containers} — how every DF format
 * cross-references data ("the scene's view table is container N"). The per-
 * format readers name such fields in several inherited-from-dfet ways
 * (`location`, `locationViews`, `containerLoc`, …); they are all this one idea.
 */
export type ContainerRef = number;

export interface DFFileHeader {
  fourCC: number;
  fileSize: number;
  containerCount: number;
  /** Reserved position slots for disc archives with the DF5 block layout. */
  tableCapacity?: number;
  /**
   * The container numbers the file has freed, newest first — the order the
   * engine would hand them out again.
   *
   * A deleted container leaves its number behind for the next new one. The
   * number's slot in the position table then holds the next free NUMBER instead
   * of a file offset, so the free ones form a chain, and the header keeps how
   * many there are (+0x18) and where the chain starts (+0x1c). Read out of
   * MDKitchen.exe (My Disney Kitchen, DreamFactory 5), whose file module its own
   * asserts call STAR.C:
   *
   *     0x48f0a0  delete n: slot[n] = first (0x48f16f), first = n (0x48f18b),
   *               count + 1 (0x48f191)
   *     0x48ee90  add: while count != 0 (0x48eebc) take n = first (0x48eec0),
   *               first = slot[n] (0x48eefe), count - 1 (0x48ef0b)
   */
  free: number[];
}

export interface DFContainerFile {
  header: DFFileHeader;
  containers: Container[];
  /**
   * The original 1024-byte file header, kept verbatim so
   * {@link writeContainerFile} round-trips the fields this reader does not
   * interpret, including the file and authoring tags.
   */
  headerRaw: Uint8Array;
  /**
   * Which way round this file's integers are ({@link file://./byte-order.ts}).
   *
   * Carried on the FILE rather than passed down every call because a per-format
   * reader takes a `DFContainerFile` and reaches into whichever containers it
   * likes: the question is answered once, at the envelope, and every field read
   * out of the thing afterwards inherits the answer. `"le"` on every rip in this
   * repository but Skull Cracker's, which is a Macintosh one.
   */
  order: ByteOrder;
}

// SHOP, TRAK, MOVE, STAG and BOOT, as stored on the My Disney Kitchen disc.
const DF5_BLOCK_TAGS = new Set(["POHSDP5D", "KARTTS5D", "EVOMEM5D", "GATSPF5D", "TOOBTR5D"]);

/** the fixed file header; the container position table follows it */
export const HEADER_SIZE = 1024;
/** the header's free list ({@link DFFileHeader.free}): how many numbers, and the first */
const FREE_COUNT_AT = 24;
const FIRST_FREE_AT = 28;
/** each container record starts with {i32 id, u32 size}, then the bytes */
export const RECORD_HEADER_SIZE = 8;
// 8 zero bytes (not 0) so downstream header peeks on a gap container never
// read out of bounds
const EMPTY = new Uint8Array(8);

/**
 * Copy-on-write one container and hand its bytes to `edit` — the shape every
 * editor edit that is not whole-container art takes (a name, a rectangle, a
 * stored degree). Containers are subarray views into the loaded file's buffer,
 * which must stay pristine, so the patch replaces the container it touches with
 * a copy; {@link writeContainerFile} then serializes the file with only those
 * bytes changed. False for a container that isn't there or is a gap — the table
 * that pointed at it said otherwise.
 */
export function patchContainerData(
  file: DFContainerFile,
  loc: number,
  edit: (d: Uint8Array) => void,
): boolean {
  const old = file.containers[loc];
  if (!old || old.gap) return false;
  const data = old.data.slice();
  edit(data);
  file.containers[loc] = { id: old.id, data };
  return true;
}

/** read the {id, size, bytes} container record at an absolute file position */
export function readContainerAt(data: Uint8Array, pos: number, order: ByteOrder = PC): Container {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const le = little(order);
  const id = view.getInt32(pos, le);
  const size = view.getUint32(pos + 4, le);
  return { id, data: data.subarray(pos + RECORD_HEADER_SIZE, pos + RECORD_HEADER_SIZE + size) };
}

/**
 * Open a container file.
 *
 * `order` is detected from the file itself when not given, which is what every
 * caller wants: nothing above this knows whether a rip came off a PC or a Mac,
 * and {@link detectByteOrder} answers from the header's own size field. Pass one
 * only to read a file whose header cannot be trusted to say — a builder's
 * output, or a hand-made fixture.
 */
export function readContainerFile(
  data: Uint8Array,
  order: ByteOrder = detectByteOrder(data),
): DFContainerFile {
  const r = new BinaryReader(data, 0, order);
  const fourCC = r.i32();
  const fileSize = r.i32();
  r.skip(8); // space and extent counts in the block layout
  const capacity = r.u32();
  const containerCount = r.i32();
  const freeCount = r.i32();
  const firstFree = r.i32();

  const positions = new Uint32Array(containerCount);
  r.seek(HEADER_SIZE);
  for (let i = 0; i < containerCount; i++) positions[i] = r.u32();

  const free = freeNumbers(positions, freeCount, firstFree);
  const header: DFFileHeader = { fourCC, fileSize, containerCount, free };
  // Only these disc type/creator pairs have been checked. Builders, saves and
  // older formats share the version word but have their own layout contracts.
  const tags = String.fromCharCode(...data.subarray(32, 40));
  if (little(order) && fourCC === 0x10000 && DF5_BLOCK_TAGS.has(tags)) {
    // Never size an output from a reservation that did not fit in the input.
    header.tableCapacity = capacity % 128 === 0 && HEADER_SIZE + 4 * capacity <= data.length ? capacity : 0;
  }

  const freed = new Set(free);
  const containers: Container[] = [];
  for (let i = 0; i < containerCount; i++) {
    // ...and an entry pointing inside the header has no container either: the
    // builder's own gaps are such a slot, a 0 with no free list naming it
    if (freed.has(i) || positions[i] <= HEADER_SIZE) {
      containers.push({ id: i, data: EMPTY, gap: true });
      continue;
    }
    containers.push(readContainerAt(data, positions[i], order));
  }
  return { header, containers, headerRaw: data.slice(0, HEADER_SIZE), order };
}

/**
 * Walk the free list ({@link DFFileHeader.free}).
 *
 * The slots have to be followed rather than recognised by how small they are:
 * a file may hold more containers than the header has bytes (My Disney Kitchen's
 * `chartablec.shop` has 3416), so a free slot can hold a number past 1024. The
 * walk ends at 0 whatever the count says, because container 0 is every format's
 * own header and is never deleted, and at a number it has already been to.
 */
function freeNumbers(slots: Uint32Array, count: number, first: number): number[] {
  const free = new Set<number>();
  for (let n = first; free.size < count && n > 0 && n < slots.length && !free.has(n); n = slots[n]) free.add(n);
  return [...free];
}

/**
 * Reserialize a container file — the export path of the browser editors
 * (editors/puppets.html, editors/tracks.html, editors/sets.html). Containers
 * are laid out sequentially after the position table; a gap gets no record, and
 * its slot goes back to what it was: the next free number if the header's free
 * list names it ({@link DFFileHeader.free}), 0 if not. On DF5 disc archives
 * the position table reserves groups of 128 slots and each record occupies
 * whole 64-byte blocks. Repacking discards the old physical holes.
 */
export function writeContainerFile(file: DFContainerFile): Uint8Array {
  const { header, containers } = file;
  // whichever way round the file was read, it is written back the same way, so
  // an edit-and-export round trip is byte-identical on a Mac rip too
  const le = little(file.order ?? PC);
  const isGap = (i: number): boolean => containers[i].gap === true;
  const free = header.free.filter((n) => n >= 0 && n < containers.length && isGap(n));
  const nextFree = new Map(free.map((n, i) => [n, free[i + 1] ?? 0]));

  const blocked = header.tableCapacity !== undefined;
  const slots = blocked
    ? Math.max(header.tableCapacity ?? 0, 128, Math.ceil(containers.length / 128) * 128)
    : containers.length;
  const recordSize = (c: Container): number => {
    const n = RECORD_HEADER_SIZE + c.data.length;
    return blocked ? Math.ceil(n / 64) * 64 : n;
  };
  const first = HEADER_SIZE + slots * 4;
  let total = first;
  for (const c of containers) if (!c.gap) total += recordSize(c);

  const out = new Uint8Array(total);
  out.set(file.headerRaw.subarray(0, HEADER_SIZE));
  const view = new DataView(out.buffer);
  view.setInt32(0, header.fourCC, le);
  view.setInt32(4, total, le);
  view.setInt32(20, containers.length, le);
  view.setInt32(FREE_COUNT_AT, free.length, le);
  view.setInt32(FIRST_FREE_AT, free[0] ?? 0, le);

  if (blocked) {
    // The physical free extents point into the old file. The independent
    // list of reusable slot numbers still applies, including its order.
    const extents = Math.min(64, view.getUint32(12, true));
    out.fill(0, 0x200, 0x200 + extents * 8);
    view.setUint32(8, 0, true);
    view.setUint32(12, 0, true);
    view.setUint32(16, slots, true);
  }

  let pos = first;
  for (let i = 0; i < containers.length; i++) {
    if (isGap(i)) {
      view.setUint32(HEADER_SIZE + i * 4, nextFree.get(i) ?? 0, le);
      continue;
    }
    view.setUint32(HEADER_SIZE + i * 4, pos, le);
    view.setInt32(pos, containers[i].id, le);
    view.setUint32(pos + 4, containers[i].data.length, le);
    out.set(containers[i].data, pos + RECORD_HEADER_SIZE);
    pos += recordSize(containers[i]);
  }
  return out;
}
