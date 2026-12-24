/**
 * Rendering for puppet mode — the conversation close-ups (openpuppetfile).
 *
 * A puppet replaces the world display with a talking character composited
 * from up to 11 sprite layers (lip sync, blinks, gestures — see
 * {@link PUP_LAYERS}), a subtitle strip, and the choice "bevels": the rows of
 * clickable answer text along the bottom of the screen. The conversation
 * LOGIC (which line plays, which choices show) lives in
 * runtime/puppet.ts; this file only draws the current state and hit-tests
 * the bevels.
 *
 * The geometry below is not a design: every number is read out of TI.EXE, and
 * the routine that yielded it is named at each constant. The plaques the
 * answers sit on are not drawn at all — they are a picture the PUP carries
 * ({@link PupFile.bandLocation}), blitted over the room's interface band
 * before each redraw (0x440e30 -> 0x411e80), with bare `DrawString`s on top.
 */
import { PUP_LAYERS } from "@dreamfactory/engine/df/pup";
import { subtitleFont, wrapText } from "./fonts";
import { decodeShpFrame, ShpFrame } from "@dreamfactory/engine/df/shp";
import { indexedToRGBA, paletteToRGBA } from "@dreamfactory/engine/df/image";
import { LIT_PUPPET, groupPalette } from "@dreamfactory/engine/runtime/shading";
import { displayChannel, displayPalette, screenGammaGeneration } from "./screen-gamma";
import { GameSession } from "@dreamfactory/engine/runtime/session";
import type { DrawSignature } from "@dreamfactory/engine/runtime/signature";
/**
 * The conversation screen's geometry is TI.EXE's, measured against the two
 * 512×384 games with puppets — Titanic's 316 `.pup` files and Dust's 39 — and
 * the constants below are that size's numbers. Every one of them is something
 * the original COMPUTES from its screen (the band is the bottom 120 px, the
 * subtitle the 40 above it, the band plate anchored at (W/2, H-60)), so a
 * {@link PuppetView} is built for the screen it draws on and lays the same
 * formulas against it: RedJack's puppets are 640×480 and draw right that way.
 * The fixed sizes — 24-px rows, five of them, a 40-px caption bar — are kept,
 * which is a reading of RedJack's art rather than of RedJack.exe yet.
 */
import { SCREEN_W, SCREEN_H } from "./screen";
import { screenRules, type ScreenRules } from "./screen-rules";

/** the scene backdrop a puppet composites over (the live set view) */
export interface PuppetBackdrop {
  pixels: Uint8Array;
  width: number;
  height: number;
  palette: Uint8ClampedArray;
  /**
   * The view already in colour, for a room that has no CLUT (a DreamFactory 5
   * one — see CachedFrame.rgba). `pixels` still identifies the frame.
   */
  rgba?: Uint8ClampedArray;
  /** screen offset the backdrop is blitted at (`session.stageOrigin` for scrolled v5 stages) */
  originX?: number;
  originY?: number;
}

/**
 * The answer band: the bottom 120 px of the screen, exactly five 24-px rows.
 *
 * TI.EXE's bevel rect (0x440f60) is `{top: H + (i-5)*24, left: 0, bottom:
 * top+24, right: W}` — so the rows are numbered from the TOP of the band and a
 * single answer sits at y=264 whether there are one or five of them. That is
 * why {@link MAX_BEVELS} is 5 and not a soft limit: `puppetbevel` returns error
 * 0x2e on a sixth (0x43f676), because a sixth row would not fit the screen.
 */
const BEVEL_H = 24;
const MAX_BEVELS = 5;
const BAND_H = BEVEL_H * MAX_BEVELS;

/**
 * Show each answer's id beside its text, as `[101]` (#377).
 *
 * A speedrun sheet answers a conversation by id, `say([103,102,101])`, and the
 * ids are the script's, not on screen: finding them meant reading the puppet's
 * script, person by person. With this on, every answer row ends in its id, in
 * brackets and in a colour of its own, so it cannot be mistaken for anything
 * the game says. Off in play; the speedrun workbench turns it on, and Titanic's
 * hotspot toggle (O) turns it on and off with the hotspots.
 */
export const replyIds = { shown: false };

/** the dim grey the ids are drawn in: no palette entry, so nothing of the game's */
const REPLY_ID_INK = "#9a9a9a";
/** the region the close-up itself draws in — the screen above the band */
export const PUPPET_ART_H = SCREEN_H - BAND_H;
/**
 * The subtitle strip: the bottom 40 px of the ART region, not of the screen.
 * TI.EXE builds `{top: H-120-40, left: 0, bottom: H-120, right: W}` (0x441f27)
 * and, while a subtitle shows, shortens the layer clip by the same 40 px
 * (0x440981) — so the caption bar eats into the picture rather than sitting
 * under it.
 */
const SUBTITLE_H = 40;
const SUBTITLE_TOP = PUPPET_ART_H - SUBTITLE_H;
/** where the band plate is anchored: (W/2, H-60), computed at 0x440e3d/0x440e4f */
const BAND_ANCHOR_X = SCREEN_W / 2;
const BAND_ANCHOR_Y = SCREEN_H - 60;
/**
 * The four render params the text is drawn with. These are `puppetparam`
 * slots, not constants — the numbers here are only the fallback if the slot is
 * unset, and BOOTFILE's `boot()` moves the margin to 25 before any
 * conversation happens. See {@link GameSession.puppetParams}.
 */
const PARAM = {
  /**
   * slot 10 — left margin of the ANSWER ROWS only.
   *
   * The subtitle does not use it: its three MoveTo sites add an immediate 8
   * (0x441f8f, 0x442020, 0x442045) where the bevel loop reads the slot
   * (0x440f13). So the boot's 25 indents the answers to clear the plaque
   * rivets and leaves the caption bar where it is — see
   * {@link SUBTITLE_MARGIN_X}.
   */
  marginX: 10,
  /** slot 6 — text size; the face is Arial whatever slot 5 says */
  textSize: 6,
  /** slot 3 — answer text colour index */
  bevelColor: 3,
  /** slot 4 — colour of the frame around the answer you picked */
  chosenColor: 4,
} as const;
/** every DrawString sits at `rect.top + 16`; the second subtitle line at +32 */
const BASELINE = 16;
const LINE_PITCH = 16;
/**
 * The subtitle's own left margin — a hardcoded 8, not {@link PARAM.marginX}.
 * It pairs with {@link WRAP_LIMIT}: 8 + 496 = 504, so the caption bar has the
 * same 8 px of air on both sides, whatever the answer rows are indented by.
 */
const SUBTITLE_MARGIN_X = 8;
/** a subtitle wraps when it measures W-16 or wider (0x441f79) */
const WRAP_LIMIT = SCREEN_W - 16;
/** the subtitle draws in colour index 0 — white in every shipped PUP clut */
const SUBTITLE_COLOR = 0;
/** PenSize(3) before the chosen row is framed (0x4419c3) */
const FRAME_PEN = 3;

/**
 * A colour out of the puppet's own clut, by index — the table TI.EXE's
 * ForeColor indexes (0x41fd40).
 *
 * Read straight from `paletteRaw` rather than through {@link paletteToRGBA},
 * which forces index 0 to black for the transparent codec's sake. Index 0 is
 * exactly what the subtitle is drawn in, and it is white in every shipped PUP.
 * The channel byte matches paletteToRGBA's choice (the low byte of each 16-bit
 * Mac clut channel) so puppet text and puppet art agree on what 250 is.
 */
function clutColor(paletteRaw: Uint8Array, index: number): string {
  const b = index * 8;
  // through the display gamma, like the art it sits on — otherwise the ink is the
  // one thing on the puppet screen still at the raw palette's brightness
  const ch = (o: number, i: 0 | 1 | 2): number => displayChannel(paletteRaw[b + o] ?? 0, i);
  return `rgb(${ch(3, 0)}, ${ch(5, 1)}, ${ch(7, 2)})`;
}

/**
 * A DreamFactory 5 colour, 0x00RRGGBB. RedJack.exe keeps `puppetparam` slots 3
 * and 4 as `calcrgb` values (`and 0xffffff`, 0x42fe9c/0x42feb3) and hands slot 3
 * straight to the answer rows' text colour (0x430dc3), so it names no palette.
 */
function rgbColor(v: number): string {
  const ch = (shift: number, i: 0 | 1 | 2): number => displayChannel((v >> shift) & 0xff, i);
  return `rgb(${ch(16, 0)}, ${ch(8, 1)}, ${ch(0, 2)})`;
}

/** a v5 sprite's RGBA palette in v4's 8-byte-per-entry shape, for clutColor */
function rawFromRGBA(rgba: Uint8ClampedArray): Uint8Array {
  const out = new Uint8Array(256 * 8);
  for (let i = 0; i < 256; i++) {
    out[i * 8 + 3] = rgba[i * 4];
    out[i * 8 + 5] = rgba[i * 4 + 1];
    out[i * 8 + 7] = rgba[i * 4 + 2];
  }
  return out;
}

const FULL_SCREEN = { width: SCREEN_W, height: SCREEN_H };

export class PuppetView {
  /** where this engine's screen parts ways with the others (screen-rules.ts) */
  private get rules(): ScreenRules {
    return screenRules(this.session);
  }

  /**
   * The palette the puppet's TEXT is inked from. A v1/v4 puppet has one in its
   * header; a DreamFactory 5 one does not (df/pup.ts), and its answer band is
   * the sprite the answers are drawn on, so the ink comes out of the band's own
   * palette — a reading, not yet one checked against RedJack.exe.
   */
  private inkPalette(pup: { paletteRaw: Uint8Array; file: { containers: { data: Uint8Array }[] }; bandLocation: number }): Uint8Array {
    const v5 = pup.file.containers[0]?.data[2] === 5;
    if (!v5) return pup.paletteRaw;
    const cached = this.inks.get(pup);
    if (cached) return cached;
    let ink = pup.paletteRaw;
    const band = pup.file.containers[pup.bandLocation]?.data;
    try {
      const pal = band && decodeShpFrame(band).palette;
      if (pal) ink = rawFromRGBA(pal);
    } catch {
      /* no band to ink from: the empty palette stands */
    }
    this.inks.set(pup, ink);
    return ink;
  }
  private readonly inks = new WeakMap<object, Uint8Array>();

  /**
   * Cached layer composite of the active puppet stance — and of the ROOM behind
   * it, which is why the backdrop's own two buffers are part of what identifies
   * it (see {@link composite}).
   */
  private image: {
    key: string;
    rgba: Uint8ClampedArray;
    /** the backdrop this composite was built over, by identity */
    pixels: Uint8Array | null;
    palette: Uint8ClampedArray | null;
    backdropRgba: Uint8ClampedArray | null;
    originX: number;
    originY: number;
  } | null = null;
  /**
   * decoded puppet layer frames, keyed by "<pup name>:<container loc>". The
   * pup name MUST be part of the key: different PUP files hold different data
   * at the same container index, so keying by loc alone made a second
   * character reuse the first's decoded sprites (garbled overlap).
   */
  private readonly frames = new Map<string, ShpFrame>();
  /** the active puppet's answer-band plate, decoded once */
  private band: { key: string; frame: ShpFrame } | null = null;

  /**
   * The conversation geometry, from the screen the game runs on. Every figure
   * below is one TI.EXE computes from its screen (see the constants above the
   * class), so at 512×384 these ARE the constants — and RedJack, the one game
   * with puppets at 640×480, gets the same layout laid against its own edges.
   */
  readonly W: number;
  readonly H: number;
  /** the region the close-up draws in — the screen above the answer band */
  readonly artH: number;
  private readonly subtitleTop: number;
  private readonly bandAnchorX: number;
  private readonly bandAnchorY: number;
  private readonly wrapLimit: number;

  constructor(
    private readonly session: GameSession,
    size: { width: number; height: number } = FULL_SCREEN,
  ) {
    this.W = size.width;
    this.H = size.height;
    this.artH = this.H - BAND_H;
    this.subtitleTop = this.artH - SUBTITLE_H;
    this.bandAnchorX = this.W / 2;
    this.bandAnchorY = this.H - 60;
    this.wrapLimit = this.W - 16;
  }

  /** a `puppetparam` slot, or TI.EXE's own default for it if never written */
  private param(slot: number, fallback: number): number {
    return this.session.puppetParams.get(slot) ?? fallback;
  }

  /**
   * Decode (once, cached per pup) a layer sprite of the active puppet. The
   * cache key includes the pup name so switching characters never reuses the
   * previous one's sprites at the same container index.
   */
  layerFrame(loc: number): ShpFrame | null {
    const p = this.session.puppet;
    if (!p) return null;
    const key = `${p.name}:${loc}`;
    let f = this.frames.get(key);
    if (!f) {
      f = decodeShpFrame(p.pup.file.containers[loc].data);
      this.frames.set(key, f);
    }
    return f;
  }

  /**
   * Bevel row geometry (shared by render + click hit-test, so they can never
   * disagree) — TI.EXE 0x440f60, verbatim: full-width 24-px rows filling the
   * band top-down from y=264, at most five of them.
   *
   * The rows are fixed slots, NOT a stack anchored to the bottom edge: two
   * answers occupy 264 and 288 and the remaining plaques of the band plate
   * stay empty below them.
   */
  bevelRects(): { x: number; y: number; w: number; h: number }[] {
    const p = this.session.puppet;
    if (!p) return [];
    return p.bevels
      .slice(0, MAX_BEVELS)
      .map((_, i) => ({ x: 0, y: this.artH + i * BEVEL_H, w: this.W, h: BEVEL_H }));
  }

  /**
   * Break a subtitle the way TI.EXE does (0x441fab).
   *
   * One line if the whole string measures under {@link WRAP_LIMIT}; otherwise
   * the LAST space whose prefix still fits, with the tail — never measured —
   * on a second line. Two lines is the hard ceiling; there is no third.
   *
   * Where the original gives up, we don't: it scans for a literal space byte
   * and draws *nothing at all* when there is none, which is every Japanese
   * line long enough to need the break. Those fall through to the port's
   * CJK-aware wrapper (see {@link wrapText}) rather than vanishing.
   */
  private subtitleLines(text: string, measure: (s: string) => number): string[] {
    if (measure(text) < this.wrapLimit) return [text];
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] !== " ") continue;
      const head = text.slice(0, i);
      if (measure(head) < this.wrapLimit) return [head, text.slice(i + 1)];
    }
    return wrapText(text, this.wrapLimit, measure).slice(0, 2);
  }

  /** the choice-bevel index under a screen position, or -1 */
  bevelAt(x: number, y: number): number {
    const rects = this.bevelRects();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return i;
    }
    return -1;
  }

  /**
   * DreamFactory 5's `puppetbrightness` and `puppetcontrast`: the stance's
   * layers and the answer band are drawn through the puppet's record (0x430ad7,
   * 0x430d3d hand its slot to the blitter); the backdrop is not the puppet's
   */
  private puppetLit(pal: Uint8ClampedArray): Uint8ClampedArray {
    return this.rules.lightGroups ? groupPalette(pal, this.session.lights.group(LIT_PUPPET)!) : pal;
  }

  /**
   * Composite the puppet's pixels into `dest`, a full this.W×this.H RGBA
   * framebuffer owned by the caller (see engine/src/web/screen.ts).
   *
   * Two regions, from two sources: the close-up itself into the top
   * {@link this.artH} rows, and the PUP's own answer band
   * ({@link PupFile.bandLocation}) into the 120 below it. The canvas-drawn
   * text — subtitle strip and answer rows — is {@link drawOverlay}, kept
   * separate so the caller controls where the fade lands relative to it.
   */
  composite(dest: Uint8ClampedArray, backdrop: PuppetBackdrop | null): void {
    const p = this.session.puppet!;
    const W = this.W;
    const H = this.artH;
    // while a subtitle shows, the layers are clipped 40 px shorter still — the
    // caption bar is cut out of the picture, not added below it (0x440981)
    const showingSubtitle = this.session.puppetCtrl.subtitleShown();
    const clipY = showingSubtitle ? this.subtitleTop : H;
    // layer state for this instant: animLogic playback while a line is
    // spoken (~30 records/s: lip sync, blinks, gestures), else the held
    // pose from the last record
    const state = this.session.puppetCtrl.puppetFrame();
    // the display gamma is in the key because `rgba` below is post-gamma: without
    // it, moving the brightness mid-conversation would leave the character at the old one
    // until their next lip-sync frame changed the key by itself
    // DreamFactory 1's puppetgrab: the set's view stands in for layer 0 (below)
    const grab = this.rules.puppetGrab && this.session.puppetGrab;
    const grabLo = this.session.puppetParams.get(1) ?? 0;
    const grabHi = this.session.puppetParams.get(2) ?? 128;
    const key = `${p.name}:${p.stanceIdx}:${clipY}:${screenGammaGeneration()}:${
      grab ? `grab${grabLo}-${grabHi}` : "own"}:${
      state ? state.layers.map((l) => l.frame).join(",") : "-"}:${this.session.lights.key()}`;
    /**
     * ## AND THE ROOM IS PART OF THE PICTURE (#289)
     *
     * Compared by identity, not by content: a view's decoded frame and a room's
     * palette are each one object that lasts as long as the thing it belongs to
     * (RingCache; SetViewer.applyRoomClut builds a new one), so the same room
     * seen twice is the same two references and this stays a cache hit. It is
     * how the director tells its own repaints apart as well —
     * `sig.ref(this.room?.roomFrame())`.
     *
     * Left out, the cache would hold a picture of one room and reuse it in another.
     * Measured on `mwife.pup`: the backdrop is 96,875 of the conversation
     * screen's 135,168 pixels — Dust's stances are matte plates, so nearly
     * three quarters of a Dust conversation IS the room — and compositing the
     * same character over a different room changes none of them.
     *
     * What that looks like (#289): "at the very
     * beginning of the talk to the puppet, the background from the previous talk
     * is still visible for a very brief moment". Every conversation opens on the
     * character's neutral pose (PuppetCtrl.openPuppetFile's `defaultPose`), so
     * talking to the same person twice builds the identical key — and the screen
     * would come up over the room the LAST conversation happened in, until the
     * first lip-sync record moves the key along.
     */
    const backdropPixels = backdrop?.pixels ?? null;
    const backdropPalette = backdrop?.palette ?? null;
    const backdropRgba = backdrop?.rgba ?? null;
    const ox = backdrop?.originX ?? 0;
    const oy = backdrop?.originY ?? 0;
    if (
      this.image?.key !== key ||
      this.image.pixels !== backdropPixels ||
      this.image.palette !== backdropPalette ||
      this.image.backdropRgba !== backdropRgba ||
      this.image.originX !== ox ||
      this.image.originY !== oy
    ) {
      // the character composites OVER the live scene view; a stance's
      // "background" layer that is one flat colour is a key-colour matte
      // (SMETH1: all-247 plate), not a backdrop
      const rgba = new Uint8ClampedArray(W * H * 4);
      const pal = displayPalette(paletteToRGBA(p.pup.paletteRaw, 256));
      if (backdrop) {
        let view = backdrop.rgba;
        if (!view) {
          view = new Uint8ClampedArray(backdrop.width * backdrop.height * 4);
          indexedToRGBA(
            backdrop.pixels, backdrop.width, backdrop.height,
            grab ? grabPalette(pal, backdrop.palette, grabLo, grabHi) : backdrop.palette, view,
          );
        }
        const top = Math.max(0, -oy);
        const left = Math.max(0, -ox);
        const rows = Math.min(backdrop.height, H - oy);
        const cols = Math.min(backdrop.width, W - ox);
        if (cols > left) {
          for (let y = top; y < rows; y++) {
            const s = (y * backdrop.width + left) * 4;
            rgba.set(view.subarray(s, s + (cols - left) * 4), ((y + oy) * W + ox + left) * 4);
          }
        }
      }
      // The caption bar's own black, in the PICTURE rather than only on the
      // canvas. {@link drawOverlay} fills the same rect before it writes the
      // text (0x441f5a's EraseRect), and painting it twice is idempotent — but
      // the original has one screen surface, and everything that reads this
      // buffer expecting the presented picture was getting the room backdrop
      // through the caption instead. A fade-out taken mid-line is the case that
      // showed it (SetViewer.captureFrame).
      if (clipY < H) {
        for (let i = clipY * W * 4; i < H * W * 4; i += 4) {
          rgba[i] = 0;
          rgba[i + 1] = 0;
          rgba[i + 2] = 0;
          rgba[i + 3] = 255;
        }
      }
      const stance = p.pup.stances[p.stanceIdx] ?? p.pup.stances[0];
      if (stance && state) {
        for (let l = 0; l < PUP_LAYERS.length; l++) {
          const st = state.layers[l];
          const layer = stance.layers[l];
          if (!st || st.frame < 0 || !layer?.frames.length) continue;
          const loc = layer.frames[Math.min(st.frame, layer.frames.length - 1)];
          try {
            const f = this.layerFrame(loc)!;
            /**
             * Layer 0 is the puppet's background, and DreamFactory 1 says outright
             * whether to draw it: with `puppetgrab` set the loader never reads it
             * (DF.EXE 0x435a4b) and the draw puts the set's clean view in its place
             * (0x437165 -> 0x437380) — the backdrop above, coloured with the set's
             * entries [puppetparam 1, 2) over the puppet's palette. Without it the
             * layer is drawn like any other, flat or painted. Dust's flat plates
             * (mwife's all-166, cobb's all-223) are the grab case, and the painted
             * ones (dead.pup, the saloon games) the scripts clear the flag for.
             */
            if (l === 0 && this.rules.puppetGrab) {
              if (grab) continue;
            } else if (l === 0) {
              // Titanic and the others: not read out of their executables yet, so
              // the old rule of thumb — a one-colour layer 0 is a matte
              let flat = true;
              const first = f.indexed[0];
              for (let i = 1; i < f.width * f.height; i++) {
                if (f.opaque[i] && f.indexed[i] !== first) {
                  flat = false;
                  break;
                }
              }
              if (flat) continue; // key-colour matte: keep the scene
            }
            // the record's anchor minus the frame's stored offset
            const dx = st.x - f.posXraw;
            const dy = st.y - f.posYraw;
            // a v5 sprite colours through its own palette (df/shp.ts)
            const lp = this.puppetLit(f.palette ? displayPalette(f.palette) : pal);
            for (let yy = 0; yy < f.height; yy++) {
              const ty = dy + yy;
              if (ty < 0 || ty >= clipY) continue;
              for (let xx = 0; xx < f.width; xx++) {
                const tx = dx + xx;
                if (tx < 0 || tx >= W) continue;
                const s = yy * f.width + xx;
                if (!f.opaque[s]) continue;
                const c = f.indexed[s] * 4;
                const d = (ty * W + tx) * 4;
                rgba[d] = lp[c];
                rgba[d + 1] = lp[c + 1];
                rgba[d + 2] = lp[c + 2];
                rgba[d + 3] = 255;
              }
            }
          } catch {
            /* skip undecodable layer */
          }
        }
      }
      this.image = { key, rgba, pixels: backdropPixels, palette: backdropPalette, backdropRgba, originX: ox, originY: oy };
    }
    dest.set(this.image.rgba);
    this.compositeBand(dest);
  }

  /**
   * Paint the PUP's answer band into the bottom 120 rows.
   *
   * This is a picture, not something the engine draws: five riveted plaques,
   * one per bevel row, shipped inside every PUP and blitted over whatever the
   * room's interface band was showing before every bevel redraw (0x440e30 ->
   * 0x411e80). The anchor the original passes is (W/2, H-60) = (256, 324) and
   * the frame's own stored offset is (256, 60), so it lands at (0, 264) — the
   * same anchor-minus-offset rule the stance layers use.
   *
   * Effectively opaque: ten pixels in the whole 512×120 plate are keyed out
   * (one per plaque), so whatever the caller painted underneath shows through
   * only there.
   */
  private compositeBand(dest: Uint8ClampedArray): void {
    const p = this.session.puppet!;
    const key = `${p.name}:band`;
    if (this.band?.key !== key) {
      this.band = null;
      const loc = p.pup.bandLocation;
      const data = p.pup.file.containers[loc]?.data;
      if (!data) {
        this.session.onLog(`puppet ${p.name}: no answer band at container ${loc}`);
        return;
      }
      try {
        this.band = { key, frame: decodeShpFrame(data) };
      } catch (e) {
        this.session.onLog(`puppet ${p.name}: answer band: ${(e as Error).message}`);
        return;
      }
    }
    const f = this.band.frame;
    const pal = this.puppetLit(displayPalette(f.palette ?? paletteToRGBA(p.pup.paletteRaw, 256)));
    const dx = this.bandAnchorX - f.posXraw;
    const dy = this.bandAnchorY - f.posYraw;
    for (let yy = 0; yy < f.height; yy++) {
      const ty = dy + yy;
      if (ty < 0 || ty >= this.H) continue;
      for (let xx = 0; xx < f.width; xx++) {
        const tx = dx + xx;
        if (tx < 0 || tx >= this.W) continue;
        const s = yy * f.width + xx;
        if (!f.opaque[s]) continue;
        const c = f.indexed[s] * 4;
        const d = (ty * this.W + tx) * 4;
        dest[d] = pal[c];
        dest[d + 1] = pal[c + 1];
        dest[d + 2] = pal[c + 2];
        dest[d + 3] = 255;
      }
    }
  }

  /**
   * The conversation's contribution to the renderer's "has anything moved?" —
   * see engine/src/runtime/signature.ts. Covers BOTH {@link composite} and
   * {@link drawOverlay}, because from the frame loop's point of view they are
   * one picture.
   *
   * `animLogic` playback is the moving part: while a line is spoken the layer
   * records change ~30 times a second, and between lines the same held pose is
   * asked for over and over. Hashing the records themselves is therefore what
   * lets a character finish a sentence at full rate and then cost nothing while
   * the player reads the answers.
   *
   * `pressHeld` rather than the clock it consults: the invert box under a held
   * answer row is up or it is not, and the tick floor it waits on is only
   * interesting on the frame it expires.
   */
  drawSignature(sig: DrawSignature): void {
    const p = this.session.puppet;
    if (!p) {
      sig.bool(false);
      return;
    }
    sig.bool(true).bool(p.visible).str(p.name).num(p.stanceIdx);
    sig.bool(this.session.puppetCtrl.subtitleShown()).str(p.subtitle ?? "");
    const state = this.session.puppetCtrl.puppetFrame();
    sig.num(state ? state.layers.length : -1);
    if (state) for (const l of state.layers) sig.num(l.frame).num(l.x).num(l.y);
    sig.num(p.bevels.length).bool(replyIds.shown);
    for (const b of p.bevels) sig.str(b.text).num(b.id);
    sig.num(p.chosen ?? -1);
    const press = p.press;
    sig.num(press ? press.index : -1).bool(!!press && this.pressHeld(press));
  }

  /**
   * Draw the puppet's text over the already-blitted frame: the subtitle strip
   * while a line is spoken, then the answer rows.
   *
   * Both are bare `DrawString`s in the original — one call per line, no
   * ellipsis, no clipping, and no hover state. An answer that is
   * too long simply runs off the right edge, which is a thing the shipped
   * TAOOT scripts were written around rather than a thing the engine handled.
   */
  drawOverlay(ctx: CanvasRenderingContext2D): void {
    const p = this.session.puppet!;
    const pal = this.inkPalette(p.pup);
    const marginX = this.param(PARAM.marginX, 8);
    ctx.save();
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic"; // DrawString's pen y IS the baseline
    ctx.font = subtitleFont(this.param(PARAM.textSize, 12));
    // the caption bar: FillRect over the bottom 40 px of the picture, then at
    // most two lines of it (0x441ef0)
    if (this.session.puppetCtrl.subtitleShown()) {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, this.subtitleTop, this.W, SUBTITLE_H);
      ctx.fillStyle = clutColor(pal, SUBTITLE_COLOR);
      const lines = this.subtitleLines(p.subtitle, (s) => ctx.measureText(s).width);
      lines.forEach((ln, i) =>
        ctx.fillText(ln, SUBTITLE_MARGIN_X, this.subtitleTop + BASELINE + i * LINE_PITCH),
      );
    }
    // the answer rows, straight onto the band artwork (0x440e30)
    const rects = this.bevelRects();
    const ink = (slot: number, fallback: number): string =>
      this.rules.bevelInkIsRgb ? rgbColor(this.param(slot, fallback)) : clutColor(pal, this.param(slot, fallback));
    ctx.fillStyle = ink(PARAM.bevelColor, 250);
    rects.forEach((r, i) => ctx.fillText(p.bevels[i].text, r.x + marginX, r.y + BASELINE));
    if (replyIds.shown) {
      const answer = ctx.fillStyle;
      ctx.fillStyle = REPLY_ID_INK;
      rects.forEach((r, i) => {
        const after = r.x + marginX + ctx.measureText(p.bevels[i].text).width;
        ctx.fillText(` [${p.bevels[i].id}]`, after, r.y + BASELINE);
      });
      ctx.fillStyle = answer;
    }
    // QuickDraw frames INSIDE the rect, so a 3-px pen insets by half of it
    const frame = (i: number): void => {
      const r = rects[i];
      ctx.lineWidth = FRAME_PEN;
      ctx.strokeRect(r.x + FRAME_PEN / 2, r.y + FRAME_PEN / 2, r.w - FRAME_PEN, r.h - FRAME_PEN);
    };
    // While the button is down on a row, the tracker's box — and ONLY that
    // box. PenMode(1) is an INVERT mode, so the frame is the row's own pixels
    // flipped rather than a colour; "difference" against white is the canvas
    // spelling of it. The tracker erases it before returning (0x435260), and
    // only then does the caller frame the row in colour 251 (0x441b23) — so
    // the two are consecutive, never stacked.
    const press = p.press;
    const pressing = !!press && press.index < rects.length && this.pressHeld(press);
    if (pressing) {
      ctx.globalCompositeOperation = "difference";
      ctx.strokeStyle = "#fff";
      frame(press!.index);
      ctx.globalCompositeOperation = "source-over";
    } else if (p.chosen !== null && p.chosen < rects.length) {
      // the answer you picked stays framed while the character answers it,
      // until the script's next puppetclear
      ctx.strokeStyle = ink(PARAM.chosenColor, 251);
      frame(p.chosen);
    }
    ctx.restore();
  }

  /**
   * Is the press box still up? Until the tracker's tick floor has passed, and
   * after that only while the button is genuinely held inside the row — which
   * is what `StillDown` + `PtInRect` come to when the press is a real drag
   * rather than a click.
   */
  private pressHeld(press: { index: number; until: number }): boolean {
    if (this.session.clock.now < press.until) return true;
    if (!this.session.pointerDown) return false;
    return this.bevelAt(this.session.pointerX, this.session.pointerY) === press.index;
  }
}

/**
 * The palette a grabbed set view is drawn through: the puppet's own, with the
 * set's entries `[lo, hi)` copied over it — DF.EXE 0x437403, which walks the
 * set's palette (+0x1270, 8 bytes an entry) into the puppet's (+0x3a) from
 * puppetparam 1 up to puppetparam 2, 0 and 128 unless a script moves them.
 * Both palettes are display RGBA, 4 bytes an entry.
 */
export function grabPalette(
  puppet: Uint8ClampedArray,
  set: Uint8ClampedArray,
  lo: number,
  hi: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(puppet);
  for (let i = Math.max(0, lo); i < Math.min(hi, 256); i++) {
    out.set(set.subarray(i * 4, i * 4 + 4), i * 4);
  }
  return out;
}
