/**
 * DreamFactory 5 tiled stages (`TILE` containers) and true-colour stage
 * rendering (engine/src/df/stg.ts, runtime/stage.ts, runtime/builtins/df5-look.ts,
 * web/screen-director.ts).
 *
 *   npx vitest run engine/tests/stg-tiles.ts
 *
 * In My Disney Kitchen, `kitchen.stag` (2400×480, 2×10 tiles of 240×240) and
 * `signin.stag` (640×480, 3×4 tiles of 160×160) point each flat's frame ref at a
 * `TILE` container listing `STEP` tiles, each carrying its own 256-colour
 * palette (MDKitchen.exe 0x412dc2..0x412dfb, 0x4159c3, 0x416730). Needs no game
 * data.
 */
import { expect, test } from "vitest";
import { ContainerBuilder } from "@dreamfactory/engine/df/build";
import { decodeTiledV5, isV5Tile, readStgFile, readStgTiles } from "@dreamfactory/engine/df/stg";
import { NullAudioSink } from "@dreamfactory/engine/runtime/audio";
import { packPoint } from "@dreamfactory/engine/runtime/point";
import { GameSession } from "@dreamfactory/engine/runtime/session";
import { ScreenDirector } from "@dreamfactory/engine/web/screen-director";
import { PuppetView } from "@dreamfactory/engine/web/puppet-view";
import { resetScreenGamma, setScreenGamma } from "@dreamfactory/engine/web/screen-gamma";

/** build a minimal v5 STEP container filled with palette index `idx`, whose palette[idx] = [r, g, b] */
function makeStepV5(w: number, h: number, idx: number, rgb: readonly [number, number, number]): Uint8Array {
  // each row uses mode 1 (literal): 1 mode byte + w pixel bytes
  const pixelsLen = h * (1 + w);
  const out = new Uint8Array(0x428 + pixelsLen);
  const v = new DataView(out.buffer);
  out.set([0, 0, 5, 0, 0x50, 0x45, 0x54, 0x53]); // "PETS" (STEP backwards)
  v.setUint32(0x18, 0x428 + pixelsLen, true);
  v.setInt16(0x20, h, true);
  v.setInt16(0x22, w, true);
  v.setUint32(0x24, 1, true); // keyframe
  // BGRA palette at 0x28
  const p = 0x28 + idx * 4;
  out[p] = rgb[2];
  out[p + 1] = rgb[1];
  out[p + 2] = rgb[0];
  out[p + 3] = 0;
  let o = 0x428;
  for (let y = 0; y < h; y++) {
    out[o++] = 1 << 2; // row mode 1: literal
    out.fill(idx, o, o + w);
    o += w;
  }
  return out;
}

/** build a v5 tiled STAG file: `rows × cols` tiles of `tw × th`, each with its own palette colour */
function buildTiledStag(
  rows: number,
  cols: number,
  tw: number,
  th: number,
  tileColors: readonly (readonly [number, number, number])[],
): Uint8Array {
  const b = new ContainerBuilder();
  const stageW = cols * tw;
  const stageH = rows * th;

  // container 0: STAG header (1 flat)
  const c0 = b.reserve(0x54 + 50).data;
  const v0 = new DataView(c0.buffer, c0.byteOffset, c0.byteLength);
  c0.set([0, 0, 5, 0, 0x47, 0x41, 0x54, 0x53]); // "GATS" (STAG)
  v0.setInt16(0x18, rows, true);
  v0.setInt16(0x1a, cols, true);
  v0.setInt16(0x1c, th, true);
  v0.setInt16(0x1e, tw, true);
  v0.setInt16(0x30, stageW, true);
  v0.setInt16(0x32, stageH, true);
  v0.setInt32(0x34, 1, true); // mainScriptLocation = 1
  c0[0x40] = 7;
  c0.set([... "kitchen"].map((ch) => ch.charCodeAt(0)), 0x41);
  v0.setInt32(0x50, 1, true); // 1 flat

  // container 1: empty main script
  b.add(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]));
  // container 2: TILE directory (filled once tile STEP containers are allocated)
  const tileRef = b.reserve(0x20 + rows * cols * 28);
  // container 3: empty flat script
  const flatScriptRef = b.add(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]));
  // container 4: empty FLAT click logic
  const clickBytes = new Uint8Array(0x20);
  clickBytes.set([0, 0, 5, 0, 0x54, 0x41, 0x4c, 0x46]); // "TALF" (FLAT)
  const clickRef = b.add(clickBytes);

  // fill flat 0 record at 0x54 (50 bytes)
  v0.setInt32(0x54 + 10, flatScriptRef, true);
  v0.setInt32(0x54 + 14, tileRef.loc, true);
  v0.setInt32(0x54 + 18, clickRef, true);
  v0.setInt16(0x54 + 26, stageH, true);
  v0.setInt16(0x54 + 28, stageW, true);
  c0[0x54 + 34] = 8;
  c0.set([..."kitchen0"].map((ch) => ch.charCodeAt(0)), 0x54 + 35);

  // fill TILE directory + STEP containers — every tile uses pixel index 1 with a different palette!
  const td = tileRef.data;
  const tv = new DataView(td.buffer, td.byteOffset, td.byteLength);
  td.set([0, 0, 5, 0, 0x45, 0x4c, 0x49, 0x54]); // "ELIT" (TILE)
  tv.setInt32(0x1c, rows * cols, true);
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const stepBytes = makeStepV5(tw, th, 1, tileColors[idx]);
      const stepRef = b.add(stepBytes);
      const o = 0x20 + idx * 28;
      tv.setInt16(o + 8, r, true);
      tv.setInt16(o + 10, c, true);
      tv.setInt32(o + 12, stepRef, true);
      tv.setInt16(o + 16, r * th, true);
      tv.setInt16(o + 18, c * tw, true);
      tv.setInt16(o + 20, (r + 1) * th, true);
      tv.setInt16(o + 22, (c + 1) * tw, true);
      tv.setInt32(o + 24, stepBytes.length, true);
      idx++;
    }
  }
  return b.bytes();
}

const COLORS: readonly (readonly [number, number, number])[] = [
  [0xe0, 0x10, 0x20], // tile (0,0) red
  [0x10, 0xd0, 0x30], // tile (0,1) green
  [0x20, 0x40, 0xf0], // tile (0,2) blue
  [0xf0, 0xd0, 0x10], // tile (1,0) yellow
  [0xc0, 0x20, 0xe0], // tile (1,1) magenta
  [0x10, 0xc0, 0xd0], // tile (1,2) cyan
];

test("readStgFile reads the v5 tile grid and decodeTiledV5 joins tiles with distinct palettes", () => {
  const bytes = buildTiledStag(2, 3, 4, 3, COLORS);
  const stg = readStgFile(bytes);
  expect(stg.version).toBe(5);
  expect(stg.screen).toEqual({ width: 12, height: 6 });
  expect(stg.tileGrid).toEqual({ rows: 2, cols: 3, tileWidth: 4, tileHeight: 3 });

  const tileData = stg.file.containers[stg.flats[0].locationFrame].data;
  expect(isV5Tile(tileData)).toBe(true);
  const tiles = readStgTiles(tileData);
  expect(tiles).toHaveLength(6);
  expect(tiles[5]).toMatchObject({ row: 1, col: 2, top: 3, left: 8, bottom: 6, right: 12 });

  const joined = decodeTiledV5(stg.file, tileData);
  expect([joined.width, joined.height]).toEqual([12, 6]);
  // sample one pixel inside each tile — every tile had pixel index 1, so only true-colour joining keeps all 6 colours
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 3; c++) {
      const o = ((r * 3 + 1) * 12 + (c * 4 + 2)) * 4;
      expect([...joined.rgba.subarray(o, o + 4)]).toEqual([...COLORS[r * 3 + c], 255]);
    }
  }
});

test("StageController.flatImage and stagecolor read true-colour tiled flats at stageOrigin", async () => {
  const bytes = buildTiledStag(2, 3, 4, 3, COLORS);
  const files = new Map([["kitchen.stag", bytes]]);
  const session = new GameSession((n) => files.get(n.toLowerCase()) ?? null, new NullAudioSink());
  session.onLog = () => {};
  session.isV5 = true;

  expect(await session.stageCtrl.openStageFile("kitchen.stag")).toBe(true);
  const flat = session.stageCtrl.flatImage()!;
  expect(flat.rgba).toBeDefined();
  expect([flat.width, flat.height]).toEqual([12, 6]);

  const stagecolor = (x: number, y: number) =>
    session.interp.builtins.get("stagecolor")!(session.interp, [packPoint(x, y)], {} as never, undefined as never);

  // origin (0,0): tile (0,0) at (1,1), tile (1,2) at (9,4)
  expect(await stagecolor(1, 1)).toBe(0xe01020);
  expect(await stagecolor(9, 4)).toBe(0x10c0d0);
  // scrolled left by 8 px (`stageorigin (-8, 0)`): screen (1, 1) now lands on flat (9, 1) = tile (0,2)
  session.stageOrigin = { x: -8, y: 0 };
  expect(await stagecolor(1, 1)).toBe(0x2040f0);
  expect(await stagecolor(1, 4)).toBe(0x10c0d0);
  expect(await stagecolor(4, 1)).toBe(0); // past right edge (x = 12)
});

test("ScreenDirector draws a scrolled tiled flat in true colour and applies stagebrightness", async () => {
  setScreenGamma(1.0);
  try {
    const bytes = buildTiledStag(2, 3, 4, 3, COLORS); // 12×6 stage on a 6×6 screen
    const files = new Map([["kitchen.stag", bytes]]);
    const session = new GameSession((n) => files.get(n.toLowerCase()) ?? null, new NullAudioSink());
    session.onLog = () => {};
    session.isV5 = true;
    await session.stageCtrl.openStageFile("kitchen.stag");

    const director = new ScreenDirector(session, { width: 6, height: 6 });

    // scroll to (-4, 0): screen x=0..3 shows tile (*,1) and x=4..5 shows tile (*,2)
    session.stageOrigin = { x: -4, y: 0 };
    expect(director.paintWorldInto()).toBe("flat");
    const px = (x: number, y: number) => [...director.screen.frame.subarray((y * 6 + x) * 4, (y * 6 + x) * 4 + 4)];
    expect(px(1, 1)).toEqual([...COLORS[1], 255]); // green tile (0,1)
    expect(px(5, 1)).toEqual([...COLORS[2], 255]); // blue tile (0,2)
    expect(px(1, 4)).toEqual([...COLORS[4], 255]); // magenta tile (1,1)
    expect(px(5, 4)).toEqual([...COLORS[5], 255]); // cyan tile (1,2)

    // stagebrightness shifts the true-colour flat too
    session.lights.stage.bright = [10, 0, -10];
    expect(director.paintWorldInto()).toBe("flat");
    expect(px(1, 1)).toEqual([0x10 + 10, 0xd0, 0x30 - 10, 255]);

    // flatBackdrop carries the true-colour rgba and stageOrigin for PuppetView
    const backdrop = director.flatBackdrop()!;
    expect(backdrop.rgba).toBeDefined();
    expect([backdrop.width, backdrop.height, backdrop.originX, backdrop.originY]).toEqual([12, 6, -4, 0]);

    // PuppetView.composite clips wide backdrops to the viewport without overflowing
    // row stride and invalidates its cache when origin or shading changes.
    // Height 126 = 120 px answer band + 6 px art region matching the 12×6 stage.
    const puppetView = new PuppetView(session, { width: 6, height: 126 });
    (session.puppetCtrl as unknown as { puppet: unknown }).puppet = {
      name: "test.pup",
      visible: true,
      pup: {
        file: { containers: [] },
        paletteRaw: new Uint8Array(256 * 8),
        bandLocation: 0,
        stances: [],
      },
      stance: null,
      anim: null,
      speech: null,
      choices: [],
    };
    const out = new Uint8ClampedArray(6 * 126 * 4);
    puppetView.composite(out, backdrop);
    expect([...out.subarray((0 * 6 + 1) * 4, (0 * 6 + 1) * 4 + 4)]).toEqual([0x10 + 10, 0xd0, 0x30 - 10, 255]);
    expect([...out.subarray((0 * 6 + 5) * 4, (0 * 6 + 5) * 4 + 4)]).toEqual([0x20 + 10, 0x40, 0xf0 - 10, 255]);
    // Scrolling stageOrigin invalidates the cached puppet composite
    session.stageOrigin = { x: -8, y: 0 };
    puppetView.composite(out, director.flatBackdrop()!);
    expect([...out.subarray((0 * 6 + 1) * 4, (0 * 6 + 1) * 4 + 4)]).toEqual([0x20 + 10, 0x40, 0xf0 - 10, 255]);
  } finally {
    resetScreenGamma();
  }
});
