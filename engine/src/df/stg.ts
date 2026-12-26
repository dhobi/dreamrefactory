import { latin1, writeNameAt } from "./binary";
import { DFContainerFile, patchContainerData, readContainerFile } from "./container";
import { FrameBuffer } from "./image";
import { decodeFrameV5, isKeyFrameV5, isV5Frame, paletteV5 } from "./image-v5";
import { versionOf, type DfVersion } from "./version";

/**
 * STG files — "stages": full-screen 2D UI layers (flats) with their own
 * scripts. MAIN.STG is the standard in-game frame (the wood-panelled band
 * below the 512×264 view); INVEN1/2.STG are the inventory screens; the
 * mini-games (BLKJACK, FIGHT, …) are multi-flat stages.
 *
 * Container 0 header: palette @56 (256×8), flat count @2120, then 46-byte
 * flat records @2124. Container 1 is the stage's main script. Flat images
 * use the common frame codec.
 *
 * ## Both engines, one reader
 *
 * Dust (DreamFactory 1) calls these `.FLT` and its boot says
 * `openstagefile("new.flt")` — the same builtin, a renamed extension — and the
 * MODEL is the same one: flats, each with a script, a picture and a table of
 * clickable regions. So this reads both, which is the opposite of the call made
 * for SET (see {@link file://./set-v1.ts}, where v1 movement is a different idea
 * and got its own file).
 *
 * What differs is where the fields sit, and v4 is the one that grew:
 *
 *                       v1 (.FLT)      v4 (.STG)
 *   palette                  0x24           0x38
 *   stage name                  -           2104
 *   flat count               2100           2120
 *   flat record              28 B           46 B
 *   region count      +0 of the      +1028 of the click-logic container
 *
 * A v1 flat record carries only the three container refs and its name; the
 * `condition`, `width` and `height` that v4 added are not there, so a v1 flat is
 * reported at the stage's own screen size, which is what it is — 512x384, from
 * the header, for every flat on the disc.
 */

export interface StgFlat {
  condition: number;
  locationScript: number;
  locationFrame: number;
  locationClickLogic: number;
  width: number;
  height: number;
  name: string;
  /** byte offset of this 46-byte record in container 0 (edit target — see
   *  {@link patchFlatName}) */
  record: number;
}

/**
 * A clickable region of a flat, decoded from its click-logic container. The
 * rect is stored Y-first (top, left, bottom, right) like SET hotspots; a click
 * inside it runs `script`'s mousedown handler (e.g. gotopage(3), exitmap,
 * jumpbaby(...) on the deck map).
 */
export interface StgRegion {
  top: number;
  left: number;
  bottom: number;
  right: number;
  /** container index of the region's mousedown script */
  script: number;
  name: string;
  /** byte offset of this 32-byte record in the flat's click-logic container
   *  (edit target — see {@link patchRegionName} / {@link patchRegionRect}) */
  record: number;
}

/**
 * DreamFactory 5 stage tile grid, read from container 0 at +0x18..+0x1f
 * (MDKitchen.exe 0x412dc2..0x412de6). When `rows > 1 || cols > 1`, each flat's
 * `locationFrame` is a `TILE` container rather than a single `STEP`
 * (0x4159c3, 0x416b63).
 */
export interface StgTileGrid {
  rows: number;
  cols: number;
  tileWidth: number;
  tileHeight: number;
}

/**
 * One 28-byte tile record inside a DreamFactory 5 `TILE` container (from +0x20,
 * after the 24-byte v5 prefix and the i32 tile count at +0x1c). Each record
 * points to a `STEP` container with its own 256-colour palette.
 */
export interface StgTile {
  row: number;
  col: number;
  /** container index of this tile's `STEP` picture */
  location: number;
  top: number;
  left: number;
  bottom: number;
  right: number;
  /** unpadded byte size of the referenced `STEP` container */
  size: number;
}

export interface StgFile {
  file: DFContainerFile;
  /** which engine wrote it — 1 is Dust's `.FLT`, 4 is Titanic's `.STG` */
  version: StgVersion;
  paletteRaw: Uint8Array;
  /**
   * The stage's OWN name, as `currentstage()` answers it — not its filename.
   *
   * A 16-byte Pascal string abutting the flat count, and it went unnoticed for as
   * long as it did because on Titanic it is a copy of the filename: all fifteen of
   * its stages say `"main.stg"`, `"map.stg"`, `"bomb.stg"` and so on, so answering
   * `currentstage()` with the file was indistinguishable from answering with this.
   *
   * A v1 `.FLT` has one too, 20 bytes earlier at c0+2084 — this was read as "v1
   * has no such field" until DF.EXE's own stage parser was read (`add ebx, 0x824`
   * then the Pascal-string copy at `0x401146`). All 20 of Dust's carry a real one,
   * and six of them do NOT match their filename: `CREDITS.FLT` says `"cred.flt"`,
   * `INVEN/HIST.FLT` `"DBhist.flt"`, `INVEN/PAGES.FLT` `"TORN.flt"`,
   * `SALGAMES.FLT` `"cardflats"`, `UNDER/SNAKE.FLT` `"puzzle"`, `NEW.FLT` `"new"`
   * — so on Dust the distinction is visible in the data, the way Timelapse's
   * `"interface"` made it visible on v4 (#325).
   *
   * Timelapse is where the two part company. Its 155 world stages all say
   * `"stagename"` — the authoring tool's unfilled default, left as shipped — and
   * `p.stg` alone says **`"interface"`**, which is the name its BOOTFILE tests:
   *
   *     if arg = " "
   *         if currentstage () = "interface"
   *             endinterface ()
   *         else
   *             begininterface (1)
   *
   * So SPACE opened the panel and could never close it again: `currentstage()`
   * answered `"p.stg"`, the test failed, and the branch that puts the panel away
   * was unreachable. The two Titanic stages that DON'T match their filename are
   * `inven1.stg` and `inven2.stg`, both `"inven.stg"`, and nothing compares
   * `currentstage()` against either — the inventory's own `switch currentstage()`
   * runs after `transfromflat()` has already popped back to the stage underneath.
   *
   * The FILE is still reachable: `currentstage()` leaves it in `result()`, which
   * is how the game's own `begininterface` reads both —
   * `laststage = currentstage ()` and then `laststage = result ()`.
   */
  refName: string;
  /**
   * The screen this stage was authored against, out of its own container-0
   * header — 512×384 on Titanic and Dust, 640×480 on Timelapse.
   *
   * The runtime does not read it: a framebuffer has to exist before the first
   * file is parsed, so the shell declares its game's size when it builds the host
   * (`engine/src/web/screen.ts` says why, and its table is this field measured
   * across the three rips). But a TOOL is in the opposite position — it is handed
   * a file and asked what is in it — and the file's own answer beats a default
   * that happens to be right for two games out of three.
   *
   * Both versions store it: v4 at 0x28, v1 at 0x1c. Every flat record already
   * falls back to it for its own width and height, which is how a v1 `.FLT` —
   * whose records carry neither — has any size at all.
   */
  screen: { width: number; height: number };
  /**
   * Container index of the stage's MAIN SCRIPT — the one that carries `openstage`
   * and, in `MAIN.STG`, the shared library every room calls into.
   *
   * Read out of both engines, because the corpus cannot tell this field from any
   * other constant: it holds 1 in all 388 shipped `.stg`/`.flt`. TI.EXE's stage
   * parser `0x4451b0` takes it from c0+44, right after the screen size it checks
   * either side of it:
   *
   *     0x4452b0: add  eax, 0x838              ; = c0 + 2104, the ref name
   *     0x4452c0: mov  edx, [eax - 0x80c]      ; = c0 + 44, THIS
   *     0x4452c8: mov  [edi + 0x18], edx       ;   -> stage->mainScript
   *     0x4452ea: call 0x4385f0                ; ...and opens that container
   *
   * and DF.EXE's `0x4010a0` takes v1's from c0+32, in the same relation to the
   * same neighbours (`mov eax, [eax+0x20]` at `0x401107`, between the two
   * `cmp word [ebx+0x1c/0x1e]` screen checks).
   *
   * SET has an offset for this and SHP has one; a fixed container 1 "by
   * convention" would be a gap of ours, not the format's (#325).
   */
  mainScriptLocation: number;
  /**
   * DreamFactory 5 tile grid (container 0 +0x18..+0x1f). Present on v5 stages;
   * when `rows > 1 || cols > 1` each flat's frame container is a `TILE`
   * directory whose tiles are individual `STEP` containers.
   */
  tileGrid?: StgTileGrid;
  flats: StgFlat[];
}

/** container 0: the palette and the flat table, per version */
const C0_BY_VERSION = {
  4: { palette: 56, flatCount: 2120, flats: 2124, flatSize: 46, screen: 0x28, mainScript: 44, refName: 2104 },
  // v1's name is 20 bytes before v4's, which is the same shift the palette and the
  // screen size take (36/56, 0x1c/0x28) — and 2104 is the first FLAT RECORD here,
  // so reading a name there reported the low bytes of a container ref as one
  // (measured: two NULs on all 20 of Dust's, which is how the field was mistaken
  // for absent).
  1: { palette: 36, flatCount: 2100, flats: 2104, flatSize: 28, screen: 0x1c, mainScript: 32, refName: 2084 },
  // DreamFactory 5 (RedJack) has no palette here — each flat's picture carries
  // its own (image-v5.ts) — so v4's fields past it close up by 0x800, less the
  // eight the 24-byte v5 container prefix and a moved screen size take: the name
  // is 0x40, the count 0x50 and the flats from 0x54. A flat is 50 bytes, v4's
  // 46 with four more after its first word (as a v5 film's frame record is).
  // The main script is at 0x34: Flat.c's open keeps it (0x412d5b → 0x4c78a4) and
  // runs the stage's handlers out of that container (0x414510 → 0x43beb0). 0x28
  // is something else, and only control.stag has a 1 there too — trunk.stag says
  // 53 and its openstage never ran, so the cave's chest never opened.
  5: { palette: -1, flatCount: 0x50, flats: 0x54, flatSize: 50, screen: 0x30, mainScript: 0x34, refName: 0x40 },
} as const;

/** the flat record. `-1` is a field the version does not store. */
const FLAT_BY_VERSION = {
  4: { condition: 0, script: 6, frame: 10, clickLogic: 14, height: 22, width: 24, name: 30 },
  1: { condition: -1, script: 0, frame: 4, clickLogic: 8, height: -1, width: -1, name: 12 },
  5: { condition: 0, script: 10, frame: 14, clickLogic: 18, height: 26, width: 28, name: 34 },
} as const;

/**
 * A click-logic container. The records are the same 32 bytes in both engines —
 * {i32 flag, i16 top/left/bottom/right, i32 script, pstr name} — and only the
 * header ahead of the count differs: v4 puts 1028 bytes there, v1 nothing at all.
 * Sizes confirm it exactly on every v1 flat: 100 = 4 + 3*32, 36 = 4 + 1*32,
 * 420 = 4 + 13*32.
 */
const REGION_BY_VERSION = {
  4: { count: 1028, first: 1032, size: 32, top: 4, script: 12, name: 16 },
  1: { count: 0, first: 4, size: 32, top: 4, script: 12, name: 16 },
  // v5's FLAT container: the count straight after the prefix, and each region
  // v4's with eight more bytes in front (a word that is 1 on every one shipped)
  5: { count: 0x1c, first: 0x20, size: 40, top: 12, script: 20, name: 24 },
} as const;

/** the v4 record, which the stage BUILDER writes (stg-build.ts) */
const REGION = REGION_BY_VERSION[4];

/** the stage versions this reader knows: v1, v4, and v5's own tables */
export type StgVersion = DfVersion | 5;

/** characters that fit the name fields (the length byte is not counted) */
export const FLAT_NAME_FIELD = 15;
export const REGION_NAME_FIELD = 15;
/** the stage's own name field, which abuts the flat count 16 bytes later */
export const STAGE_NAME_FIELD = 15;

/** is this container a DreamFactory 5 `TILE` directory (`00 00 05 00 "ELIT"`)? */
export function isV5Tile(data: Uint8Array): boolean {
  return (
    data.length >= 0x20 &&
    data[0] === 0 &&
    data[1] === 0 &&
    data[2] === 5 &&
    data[3] === 0 &&
    data[4] === 0x45 &&
    data[5] === 0x4c &&
    data[6] === 0x49 &&
    data[7] === 0x54
  );
}

/**
 * Decode a DreamFactory 5 `TILE` container's tile table: 24-byte prefix, i32
 * count at +0x1c, then 28-byte records from +0x20: two i32 zeros, i16 row,
 * i16 col, i32 STEP container index, i16 top/left/bottom/right, i32 size.
 * Verified against MDKitchen.exe 0x415a69 / 0x4167df and all 25 TILE
 * containers in My Disney Kitchen.
 */
export function readStgTiles(data: Uint8Array): StgTile[] {
  if (!isV5Tile(data)) return [];
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = v.getInt32(0x1c, true);
  if (count < 0 || 0x20 + count * 28 > data.length) return [];
  const out: StgTile[] = [];
  for (let i = 0; i < count; i++) {
    const o = 0x20 + i * 28;
    out.push({
      row: v.getInt16(o + 8, true),
      col: v.getInt16(o + 10, true),
      location: v.getInt32(o + 12, true),
      top: v.getInt16(o + 16, true),
      left: v.getInt16(o + 18, true),
      bottom: v.getInt16(o + 20, true),
      right: v.getInt16(o + 22, true),
      size: v.getInt32(o + 24, true),
    });
  }
  return out;
}

function blitTileRGBA(
  step: Uint8Array,
  tile: StgTile,
  fb: FrameBuffer,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): void {
  if (!isKeyFrameV5(step)) fb.pixels.fill(0);
  const d = decodeFrameV5(step, fb);
  const pal = paletteV5(step);
  const rectH = tile.bottom > tile.top ? tile.bottom - tile.top : d.height;
  const rectW = tile.right > tile.left ? tile.right - tile.left : d.width;
  const y0 = Math.max(0, -tile.top);
  const x0 = Math.max(0, -tile.left);
  const y1 = Math.min(d.height, rectH, height - tile.top);
  const x1 = Math.min(d.width, rectW, width - tile.left);
  for (let y = y0; y < y1; y++) {
    const srcRow = y * d.width;
    const dstRow = (tile.top + y) * width + tile.left;
    for (let x = x0; x < x1; x++) {
      const p = fb.pixels[srcRow + x] * 4;
      const o = (dstRow + x) * 4;
      rgba[o] = pal[p];
      rgba[o + 1] = pal[p + 1];
      rgba[o + 2] = pal[p + 2];
      rgba[o + 3] = 255;
    }
  }
}

/**
 * Decode a DreamFactory 5 tiled flat (`TILE` container) into one true-colour
 * RGBA image. Each tile is its own `STEP` with its own 256-colour palette
 * (My Disney Kitchen's `kitchen.stag` has 20 tiles and up to 20 distinct
 * palettes per 2400×480 flat), so the joined picture cannot share one CLUT.
 */
export function decodeTiledV5(
  file: DFContainerFile,
  tileData: Uint8Array,
  hintWidth = 0,
  hintHeight = 0,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const tiles = readStgTiles(tileData);
  let width = Math.max(0, hintWidth);
  let height = Math.max(0, hintHeight);
  for (const t of tiles) {
    if (t.right > width) width = t.right;
    if (t.bottom > height) height = t.bottom;
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  const fb = new FrameBuffer();
  for (const t of tiles) {
    const step = file.containers[t.location];
    if (!step || step.gap || !isV5Frame(step.data)) continue;
    blitTileRGBA(step.data, t, fb, rgba, width, height);
  }
  return { rgba, width, height };
}


/**
 * Decode a flat's click-logic container: a 1028-byte header, an int32 region
 * count @0x404, then `count` 32-byte records — {i32 flag, i16 top/left/bottom/
 * right, i32 scriptContainer, char[16] name}. Verified across all MAP.STG
 * decks (size always == 1032 + count*32).
 */
export function readStgRegions(data: Uint8Array, version: StgVersion = 4): StgRegion[] {
  const at = REGION_BY_VERSION[version];
  const REGION = at;
  if (data.length < at.first) return [];
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = v.getInt32(at.count, true);
  if (count < 0 || at.first + count * REGION.size > data.length) return [];
  const out: StgRegion[] = [];
  for (let r = 0; r < count; r++) {
    const o = at.first + r * REGION.size;
    // name is a pascal string: length byte at +16, then the characters
    const nameLen = Math.min(data[o + REGION.name], REGION_NAME_FIELD);
    const name = latin1(data.subarray(o + REGION.name + 1, o + REGION.name + 1 + nameLen));
    out.push({
      top: v.getInt16(o + REGION.top, true),
      left: v.getInt16(o + REGION.top + 2, true),
      bottom: v.getInt16(o + REGION.top + 4, true),
      right: v.getInt16(o + REGION.top + 6, true),
      script: v.getInt32(o + REGION.script, true),
      name,
      record: o,
    });
  }
  return out;
}

export function readStgFile(data: Uint8Array): StgFile {
  const file = readContainerFile(data);
  const c0 = file.containers[0].data;
  const v = new DataView(c0.buffer, c0.byteOffset, c0.byteLength);
  /**
   * v1 when the file says so, v4 otherwise — and NOT a throw on anything else.
   *
   * This reader never asked for a version before, so demanding one now would
   * reject callers that were always fine. `engine/src/df/stg-build.ts` is one: the
   * language chooser's stage is generated at run time and leaves the tag at 0,
   * which never mattered because there was only ever one layout. Widening a
   * reader should add a case, not take one away.
   */
  const tag = versionOf(c0);
  const version: StgVersion = tag === 1 || tag === 5 ? tag : 4;
  const C0 = C0_BY_VERSION[version];
  const FLAT = FLAT_BY_VERSION[version];
  // a v1 flat stores no size of its own, so it is the whole screen — which is
  // what the header says it is, and what every flat on the Dust disc measures
  const screenW = v.getInt16(C0.screen, true);
  const screenH = v.getInt16(C0.screen + 2, true);

  // v5 keeps no stage palette: an empty one, and each flat's own is used
  const paletteRaw = C0.palette < 0 ? new Uint8Array(256 * 8) : c0.subarray(C0.palette, C0.palette + 256 * 8);
  // the stage's own name — see StgFile.refName
  let refName = "";
  if (c0.length > C0.refName) {
    const n = Math.min(c0[C0.refName], STAGE_NAME_FIELD);
    refName = latin1(c0.subarray(C0.refName + 1, C0.refName + 1 + n));
  }
  const mainScriptLocation = v.getInt32(C0.mainScript, true);
  let tileGrid: StgTileGrid | undefined;
  if (version === 5 && c0.length >= 0x20) {
    const rows = v.getInt16(0x18, true);
    const cols = v.getInt16(0x1a, true);
    const tileHeight = v.getInt16(0x1c, true);
    const tileWidth = v.getInt16(0x1e, true);
    if (rows > 0 && cols > 0) tileGrid = { rows, cols, tileWidth, tileHeight };
  }
  const count = v.getInt32(C0.flatCount, true);
  const flats: StgFlat[] = [];
  let off = C0.flats;
  for (let i = 0; i < count; i++) {
    const condition = FLAT.condition < 0 ? 0 : v.getInt32(off + FLAT.condition, true);
    const locationScript = v.getInt32(off + FLAT.script, true);
    const locationFrame = v.getInt32(off + FLAT.frame, true);
    const locationClickLogic = v.getInt32(off + FLAT.clickLogic, true);
    const height = FLAT.height < 0 ? screenH : v.getInt16(off + FLAT.height, true);
    const width = FLAT.width < 0 ? screenW : v.getInt16(off + FLAT.width, true);
    const len = Math.min(c0[off + FLAT.name], FLAT_NAME_FIELD);
    const name = latin1(c0.subarray(off + FLAT.name + 1, off + FLAT.name + 1 + len));
    flats.push({
      condition,
      locationScript,
      locationFrame,
      locationClickLogic,
      width,
      height,
      name,
      record: off,
    });
    off += C0.flatSize;
  }
  return {
    file, version, paletteRaw, refName, mainScriptLocation,
    ...(tileGrid ? { tileGrid } : {}),
    screen: { width: screenW, height: screenH }, flats,
  };
}

// ---------------------------------------------------------------------------
// Edits — the write path of the stage editor (editors/stages.html)
// ---------------------------------------------------------------------------
// Two containers hold everything editable that is not art: the flat names live
// in container 0's flat table, and a flat's regions in its own click-logic
// container. Flat ART is replaced by the caller, which swaps a whole container
// for an `encodeFrame` result (see taoot/tests/auto/stg-editor.ts).

const i16clamp = (v: number): number => Math.max(-32768, Math.min(32767, Math.round(v)));

/**
 * A flat's name — what `gotoflat`/`transtoflat` asks for and what
 * `currentflat()` answers, so renaming one means renaming it in the scripts
 * that call for it too. Stored in container 0's flat table.
 */
export function patchFlatName(stg: StgFile, flatIdx: number, name: string): string {
  const flat = stg.flats[flatIdx];
  if (!flat) return "";
  let stored = flat.name;
  // through the SAME tables the read used, so an edit lands on the byte the
  // name came out of whichever engine wrote the file
  const name0 = FLAT_BY_VERSION[stg.version].name;
  const pal = C0_BY_VERSION[stg.version].palette;
  patchContainerData(stg.file, 0, (d) => {
    stored = writeNameAt(d, flat.record + name0, name, FLAT_NAME_FIELD);
    // the palette is a window into container 0, which the copy just replaced
    if (pal >= 0) stg.paletteRaw = d.subarray(pal, pal + 256 * 8);
  });
  flat.name = stored;
  return stored;
}

/**
 * A region's name — the "button" identity a script reaches with
 * `sendtobutton`/`pointinbutton` and which `indextobutton` enumerates. Same
 * caveat as a flat's: the scripts name it too.
 */
export function patchRegionName(
  stg: StgFile,
  flat: StgFlat,
  region: StgRegion,
  name: string,
): string {
  let stored = region.name;
  patchContainerData(stg.file, flat.locationClickLogic, (d) => {
    stored = writeNameAt(d, region.record + REGION_BY_VERSION[stg.version].name, name, REGION_NAME_FIELD);
  });
  region.name = stored;
  return stored;
}

/**
 * A region's clickable rectangle, in flat pixels (a flat is the whole 512×384
 * screen, so these are screen coordinates). Stored Y-first — top, left, bottom,
 * right — and callers pass the edges by name so the axis order stays in one
 * place. The parsed region is updated with the bytes, since it is what the
 * editor draws its overlay from.
 */
export function patchRegionRect(
  stg: StgFile,
  flat: StgFlat,
  region: StgRegion,
  rect: { top: number; left: number; bottom: number; right: number },
): boolean {
  const next = {
    top: i16clamp(rect.top),
    left: i16clamp(rect.left),
    bottom: i16clamp(rect.bottom),
    right: i16clamp(rect.right),
  };
  const ok = patchContainerData(stg.file, flat.locationClickLogic, (d) => {
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const at = region.record + REGION_BY_VERSION[stg.version].top;
    v.setInt16(at, next.top, true);
    v.setInt16(at + 2, next.left, true);
    v.setInt16(at + 4, next.bottom, true);
    v.setInt16(at + 6, next.right, true);
  });
  if (ok) Object.assign(region, next);
  return ok;
}
