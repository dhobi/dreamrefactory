/**
 * MOV playback — full-screen cutscenes and interactive object close-ups.
 *
 * A movie owns the whole screen while it plays: it carries its own palette,
 * its own click regions, its own event sounds and (for cutscenes) its own
 * soundtrack. Playback is MODAL from the script's point of view: playmovie()
 * blocks until the movie — and any sub-movies it chains to — has finished.
 *
 * The host viewer (viewer.ts) forwards clicks/ticks here while {@link playing}
 * and paints {@link frame}; everything else about movies lives in this file.
 */
import {
  FLAG_ANY_INPUT_ABORTS,
  MovClickRegion,
  MovFile,
  MovFrame,
  MovSegment,
} from "@dreamfactory/engine/df/mov";
import { openMovFile } from "@dreamfactory/engine/df/mov-any";
import {
  TICK_MS,
  bedRuntimeMs,
  frameHoldMs,
  frameHoldTicks,
  frameWaits,
  segmentInterval,
} from "@dreamfactory/engine/df/mov-pace";
import { segmentAudio, soundtrackFor } from "@dreamfactory/engine/df/mov-sound";
import { Container } from "@dreamfactory/engine/df/container";
import {
  compositeFrameV1,
} from "@dreamfactory/engine/df/mov-v1";
import { EffectScreenV1, fadePaletteV1 } from "@dreamfactory/engine/df/mov-v1-effects";
import { decodeFrameV5, frameSizeV5, paletteV5 } from "@dreamfactory/engine/df/image-v5";
import { decodeAudioContainer } from "@dreamfactory/engine/df/audio";
import { decodeSmk, type SmkFrame } from "@dreamfactory/engine/df/smk";
import {
  FrameBuffer,
  decodeFrame,
  paletteToRGBA,
} from "@dreamfactory/engine/df/image";
import { displayPalette, screenGammaGeneration } from "./screen-gamma";
import { GameSession } from "@dreamfactory/engine/runtime/session";
import { MovieVoicesV5 } from "@dreamfactory/engine/runtime/movie-voices-v5";
import { ticksAt } from "@dreamfactory/engine/runtime/clock";
import { volumeKey } from "@dreamfactory/engine/runtime/puppet";
import { PlayHandle } from "@dreamfactory/engine/runtime/audio";
import {
  SMK_ABORT_CLICK,
  SMK_ABORT_ESC,
  SMK_ABORT_SPACE,
  SMK_CENTER,
  SMK_FLAG_STRETCH,
  type SmackerPlayOpts,
} from "@dreamfactory/engine/runtime/plugins";
import { df5FileName } from "@dreamfactory/engine/runtime/builtins/df5-files";

/** one decoded movie frame, as indexed pixels */
interface MovieImage {
  pixels: Uint8Array;
  width: number;
  height: number;
  /** a v5 frame's own palette (image-v5.ts); absent, the segment's is used */
  palette?: Uint8ClampedArray;
  /**
   * A DreamFactory 1 film's first transition, still drawing: 1 where the film
   * has drawn, and the rest is what was on screen before it (the room) —
   * df/mov-v1-effects.ts, "What a transition draws OVER". Absent = all drawn.
   */
  drawn?: Uint8Array;
}

/** cross-movie call stack limit, matching TI.EXE */
const MOVIE_CALL_DEPTH = 5;

/**
 * A segment's palette as the screen shows it.
 *
 * Nothing version-specific in here. `paletteToRGBA`'s v4 reserve pins 255 to
 * white, and that is right for v1 too: on a segment's first frame 0xff is a
 * colour and not transparency, and the colour is white, so no entry-255-is-
 * entry-0 alias belongs on the RGBA. `movFileFromV1` names the six films that
 * show it.
 */
function moviePalette(seg: MovSegment): Uint8ClampedArray {
  return paletteToRGBA(seg.paletteRaw, 256, seg.file.order);
}

export class MoviePlayer {
  onLog: (line: string) => void = () => {};

  /**
   * ESC ends the SEGMENT rather than the sequence — off, and no shipped film
   * turns it on.
   *
   * The original's rule is the whole sequence (see {@link key}): state 2 clears
   * the next-segment pointer at `0x4493a9` instead of following it, and that is
   * what every TAOOT film gets. But the Nightdive intro is a screen this port
   * puts up on its own, not a film TI.EXE ever played — two segments, the film
   * and then the ownership question — and there the two halves want different
   * answers: press past the film you have seen before, but the question still
   * has to be answered (issue #171).
   *
   * A per-player opt-in rather than a rule change, because the rule is right for
   * everything the game ships. Combines with {@link MovFile.keySkips}, which is
   * per SEGMENT: the intro's film sets it and its question does not, so ESC
   * carries you from the one to the other and then stops mattering.
   */
  escapeSkipsSegment = false;

  /** active movie playback (cutscene / object close-up). The per-picture
   *  fields (frames, meta, palette, interval…) are the CURRENT SEGMENT's —
   *  a movie is a chain of them (MovFile.segments) and enterSegment() swaps
   *  the lot when one segment's exit leads to the next. */
  private active: {
    fileName: string;
    frames: MovieImage[];
    /** frame types/regions/targets — the movie's own state machine */
    meta: MovFrame[];
    /** frame name (lowercase) -> index, for jump targets */
    frameByName: Map<string, number>;
    /** named event-sound chunks: name (lowercase) -> container location */
    sounds: Map<string, number>;
    /** sound name (lowercase) -> the frame it carries on to when it ends */
    soundFollows: Map<string, string>;
    /** the jump the sound now playing has armed — see {@link MoviePlayer.tick} */
    soundJump: { frame: number; sound: PlayHandle } | null;
    containers: Container[];
    hasRegions: boolean;
    /** ESC may abort this movie (MOV header flag bit 0) — see {@link skip} */
    keySkips: boolean;
    palette: Uint8ClampedArray;
    /** the display gamma `palette` was built at — see the frame getter */
    paletteGen: number;
    pos: number;
    /** ms per frame; 0 = wait for clicks (click-through object movies) */
    interval: number;
    lastTick: number;
    /** the current frame's deadline, set once on entering it (scheduleFrame);
     *  ticks if `deadlineTicked`, else ms. null = none yet */
    deadline: number | null;
    deadlineTicked: boolean;
    deadlinePending: boolean;
    /** frame indices for actionframe(1)/(2) (-1 = none); see recordAction */
    actionFrame1: number;
    actionFrame2: number;
    /** the whole file, for the segment chain */
    mov: MovFile;
    /** the segment on screen (mov.segments[segIdx]) */
    seg: MovSegment;
    segIdx: number;
    /** tick() time the segment started at (0 until the first tick), the
     *  clock the segment's cues are measured against */
    segStartMs: number;
    /** cues already fired this segment (they fire once, TI.EXE 0x44af59) */
    cuesFired: Set<number>;
  } | null = null;
  /** cross-movie return stack (type-4 call / type-5 return, TI.EXE depth 5) */
  private callStack: { movie: string; frame: number }[] = [];
  /**
   * Handles for the event sounds the movie has fired, so the end of the
   * sequence can stop them. They play on the shared "sound" channel next to
   * room ambience and sound loops, so the channel can't just be halted — the
   * movie's own plays are stopped one by one.
   */
  private eventSounds: PlayHandle[] = [];
  private readonly voicesV5 = new MovieVoicesV5();
  /**
   * What a DreamFactory 1 film has put on the screen: each frame's transition
   * (record +0x06 — wipes, slides, fades; df/mov-v1-effects.ts) drawn over the
   * picture before it, one step a tick, and the palette level the fades leave.
   * Kept across segments and chained films, as the screen is; a sequence's end
   * forgets it.
   */
  private readonly screenV1 = new EffectScreenV1();
  /** when the frame on screen started its transition (tick() time), null = not yet */
  private fxStartV1: number | null = null;
  /** ticks of it that have passed, as of the last tick() */
  private fxElapsedV1 = 0;
  /** the frame {@link screenV1} is drawing — anything else is shown as it is */
  private fxFrameV1: MovieImage | null = null;
  /** the faded palette last built, keyed by level and gamma generation */
  private fxPaletteV1: { key: string; palette: Uint8ClampedArray } | null = null;
  /**
   * Resolver for the blocking playmovie() promise. Set by the top-level
   * play() call and held pending across a whole chain of sub-movies
   * (mainc -> pursopen …); only the final exit (finish) resolves it, so
   * the script stays suspended until the entire sequence ends.
   */
  private resolveWhenDone: (() => void) | null = null;
  /**
   * Active Smacker (`SMK2`/`SMK4`) overlay playback from `plugin("playsmacker")`.
   * Kept separate from {@link active} so native `.mov` state-machine playback is
   * untouched while sharing ScreenDirector's overlay compositor and modal input.
   */
  private smk: {
    fileName: string;
    cacheKey: string;
    frames: SmkFrame[];
    frameMs: number;
    originX: number;
    originY: number;
    displayW: number;
    displayH: number;
    covers: boolean;
    flags: number;
    pos: number;
    startMs: number | null;
    sound: PlayHandle | null;
    paletteCache: { pos: number; gen: number; palette: Uint8ClampedArray } | null;
    scaledCache: { pos: number; pixels: Uint8Array } | null;
  } | null = null;
  private resolveSmkDone: (() => void) | null = null;
  /** Both movie formats share the screen. Playing either one or abandoning invalidates older fetches. */
  private playGeneration = 0;

  constructor(
    private readonly session: GameSession,
    /** the movie sequence has fully ended — the host reveals the world */
    private readonly onFinished: () => void,
  ) {}

  get playing(): boolean {
    return this.active !== null || this.smk !== null;
  }

  /**
   * The clip on screen, lowercase, or null.
   *
   * `playing` alone can't tell "the cutscene I was watching has ended" from
   * "it ended and the script has already started the next one" — and a caller
   * pressing ESC through a sequence of them has to know which, or it reads its
   * own success as a failure.
   */
  get playingFile(): string | null {
    return this.active?.fileName ?? this.smk?.fileName ?? null;
  }

  /**
   * The regions of the frame playback is sitting on — empty unless the movie
   * is a frame WITH regions, i.e. unless it is waiting modally for a click.
   *
   * `playing` can't answer "is the engine waiting for me?": it is just
   * `active !== null`, which stays true for the whole time an interactive
   * movie sits on a region frame. A harness driving a playthrough has to tell
   * "still animating" from "waiting", and then know WHERE the exit is —
   * clickableAt() only answers for a point you already guessed.
   */
  get waitingRegions(): readonly MovClickRegion[] {
    const m = this.active;
    if (!m?.hasRegions) return [];
    return m.meta[Math.min(m.pos, m.meta.length - 1)]?.regions ?? [];
  }

  /**
   * Which frame of the active clip is on screen, or -1 when none is.
   *
   * `frame` below mints a fresh object every call, so it cannot answer "the
   * same picture as last time?" by identity — and an interactive movie PARKED
   * on a region frame keeps `playing` true indefinitely while showing one
   * unchanging image, which is exactly the case the renderer wants to stop
   * redrawing (see SetViewer.render).
   */
  get framePos(): number {
    const m = this.active;
    if (m) return Math.min(m.pos, m.frames.length - 1);
    const s = this.smk;
    return s ? Math.min(s.pos, s.frames.length - 1) : -1;
  }

  /** how far through the active clip playback is, 0..1, or -1 when none is playing */
  get progress(): number {
    const m = this.active;
    if (m) return m.frames.length ? Math.min(m.pos, m.frames.length - 1) / m.frames.length : -1;
    const s = this.smk;
    return s?.frames.length ? Math.min(s.pos, s.frames.length - 1) / s.frames.length : -1;
  }

  /** the film's frame as it stands, without advancing it — a frame that ran no tick (#542) */
  currentFrame(): MovieImage | null {
    if (this.active) return this.shown();
    const s = this.smk;
    return s ? s.frames[Math.min(s.pos, s.frames.length - 1)] : null;
  }

  /**
   * Where the transition of the frame on screen has got to — it changes
   * whenever the picture does without {@link framePos} changing (a DreamFactory
   * 1 wipe or fade, drawn a step a tick). 0 for every other film.
   */
  get effectStep(): number {
    const m = this.active;
    return m?.seg.dfV1 ? this.screenV1.step(this.fxElapsedV1) : 0;
  }

  /**
   * The picture on screen: the frame, or for a DreamFactory 1 film the frame
   * as far as its transition has drawn it. With `now`, the transition's clock
   * is advanced to it first (a frame entered without a time starts here).
   */
  private shown(now?: number): MovieImage {
    const m = this.active!;
    const f = m.frames[Math.min(m.pos, m.frames.length - 1)];
    if (!m.seg.dfV1 || this.fxFrameV1 !== f) return f;
    if (now !== undefined) {
      this.fxStartV1 ??= now;
      this.fxElapsedV1 = this.session.clock.ticked
        ? ticksAt(now) - ticksAt(this.fxStartV1)
        : Math.floor((now - this.fxStartV1) / TICK_MS);
    }
    // settled, the screen IS the frame: no copy reaches outside a frame's dirty
    // rect, and an empty one repeats the picture before it (both checked over
    // the disc by dust/tests/movie-effects.ts)
    const busy = this.screenV1.busy(this.fxElapsedV1);
    const { pixels, drawn } = this.screenV1.at(this.fxElapsedV1);
    if ((!busy && !drawn) || pixels.length !== f.pixels.length) return f;
    return drawn ? { ...f, pixels, drawn } : { ...f, pixels };
  }

  /** put a v1 frame up through its transition — see {@link screenV1} */
  private enterEffectV1(idx: number): void {
    const m = this.active!;
    const f = m.frames[idx];
    const meta = m.meta[idx];
    this.screenV1.enter(
      // nobody draws it: a blank film keeps the plain blit and skips the work
      this.session.drawsPictures ? meta.effectV1 : undefined,
      frameHoldTicks(m.seg, idx),
      f.pixels,
      f.width,
      f.height,
    );
    this.fxFrameV1 = f;
    this.fxStartV1 = null;
    this.fxElapsedV1 = 0;
  }

  /** the palette a v1 film's fades have left the screen at */
  private paletteShown(m: NonNullable<MoviePlayer["active"]>): Uint8ClampedArray {
    if (!m.seg.dfV1) return m.palette;
    const { level } = this.screenV1.at(this.fxElapsedV1);
    if (level.from === "movie" && level.s === 0) return m.palette;
    const key = `${m.segIdx}:${m.fileName}:${level.from}:${level.s}/${level.d}:${m.paletteGen}`;
    if (this.fxPaletteV1?.key !== key)
      this.fxPaletteV1 = { key, palette: displayPalette(fadePaletteV1(moviePalette(m.seg), level)) };
    return this.fxPaletteV1.palette;
  }

  /** the frame to paint right now (with the movie's own palette and where on
   *  the screen the segment says it sits — see MovSegment.originX), or null */
  get frame():
    | (MovieImage & {
        palette: Uint8ClampedArray;
        originX: number;
        originY: number;
      })
    | null {
    const m = this.active;
    if (m) {
      const f = this.shown();
      // A segment bakes its palette once, so a brightness change made DURING a movie
      // has to be picked up here — the original's F-keys are in the window proc and
      // work over a playing movie, and a two-minute cutscene is exactly when someone
      // reaches for them.
      const gen = screenGammaGeneration();
      if (m.paletteGen !== gen) {
        m.palette = displayPalette(moviePalette(m.seg));
        m.paletteGen = gen;
      }
      return {
        ...f,
        // a v5 frame brings its own palette, run through the same display gamma
        palette: f.palette ? displayPalette(f.palette) : this.paletteShown(m),
        originX: m.seg.originX,
        originY: m.seg.originY,
      };
    }
    const s = this.smk;
    if (!s) return null;
    const pos = Math.min(s.pos, s.frames.length - 1);
    const f = s.frames[pos];
    const gen = screenGammaGeneration();
    if (s.paletteCache?.pos !== pos || s.paletteCache.gen !== gen) {
      s.paletteCache = { pos, gen, palette: displayPalette(f.palette) };
    }
    let pixels = f.pixels;
    if (s.displayW !== f.width || s.displayH !== f.height) {
      if (s.scaledCache?.pos !== pos) {
        s.scaledCache = {
          pos,
          pixels: scaleIndexedNearest(f.pixels, f.width, f.height, s.displayW, s.displayH),
        };
      }
      pixels = s.scaledCache.pixels;
    }
    return {
      pixels,
      width: s.displayW,
      height: s.displayH,
      palette: s.paletteCache.palette,
      originX: s.originX,
      originY: s.originY,
    };
  }

  /**
   * Play a movie MODALLY: resolves when the movie (and any chained sub-movie)
   * finishes, so the calling script blocks. A chained continuation
   * (resolveWhenDone already pending) reuses the outstanding promise rather
   * than minting a new one — the original top-level call owns completion.
   */
  /** every movie this chain has loaded, for release when the chain ends */
  private readonly played = new Set<string>();

  async play(fileName: string, startFrame = 0): Promise<void> {
    const gen = ++this.playGeneration;
    if (this.smk) this.finishSmk(true);
    // the puppets whose lines the film voices, read before its first frame (#50)
    this.session.prepareMovieCaptions(fileName);
    const chained = this.resolveWhenDone !== null;
    // fresh top-level play: reset the action-frame set the script will query
    if (!chained) this.session.movieActions.clear();
    /**
     * FETCH IT FIRST. `load` reads the provider synchronously, and on a browser
     * source the provider only answers for what has already arrived — so the
     * first play of any film that was not preloaded missed, logged "not
     * available", and the script carried on as though the movie had ended.
     *
     * Timelapse is the game with no preload list at all: its `boot()` ends in
     * `enterworld ("I")` and every name it opens is built by concatenation, so
     * `readBootPlan` finds nothing to fetch ahead of time and EVERY film arrives
     * on the miss that wants it. The journal is the plain case — `dojournal` is
     * `playmovie (curworldchar @ "098.Mov")` then `"099.Mov"` — and it reported
     * as the journal doing nothing the first time you opened it and working the
     * second, because the failed first attempt is what pulled the file in.
     *
     * The other two games hid this: their BOOTFILEs name their films as string
     * literals, so the boot plan has already fetched them.
     *
     * Only when it is NOT already in hand, and that is not an optimisation. An
     * `await` that runs turns `load` into something that happens a microtask
     * after the call, and a modal film is expected to be ON SCREEN the moment
     * `playmovie` is entered — TAOOT's `abandon()` releases a script blocked in
     * one, the nightdive question waits on its own last frame, and Dust's
     * growls are sequenced against a film that is already running. With the
     * file present nothing is awaited, so the body reaches `load` in the
     * caller's own turn exactly as it always did.
     */
    const key = fileName.toLowerCase();
    if (!this.session.files(key)) await this.session.ensureFile(key);
    // A stale miss must not finish a newer chain either.
    if (this.playGeneration !== gen) return;
    if (!this.load(fileName, startFrame)) {
      // nothing to play — end the sequence (resolves any pending chain promise)
      this.finish();
      return;
    }
    if (chained) return;
    return new Promise<void>((resolve) => {
      this.resolveWhenDone = resolve;
    });
  }

  /** Synchronous cache lookup for Smacker bytes by exact path or basename. */
  private cachedSmackerBytes(
    fileName: string,
  ): { data: Uint8Array; cacheKey: string; displayName: string } | null {
    const exactKey = fileName.toLowerCase();
    const baseKey = df5FileName(fileName).toLowerCase();
    const displayName = baseKey || exactKey;
    const hitExact = this.session.files(exactKey);
    if (hitExact) return { data: hitExact, cacheKey: exactKey, displayName };
    if (baseKey && baseKey !== exactKey) {
      const hitBase = this.session.files(baseKey);
      if (hitBase) return { data: hitBase, cacheKey: baseKey, displayName };
    }
    return null;
  }

  /** Fetch missing Smacker bytes on demand (basename first for RipFiles stores, then exact key). */
  private async fetchSmackerBytes(
    fileName: string,
    gen: number,
  ): Promise<{ data: Uint8Array; cacheKey: string; displayName: string } | null> {
    const exactKey = fileName.toLowerCase();
    const baseKey = df5FileName(fileName).toLowerCase();
    const displayName = baseKey || exactKey;
    await this.session.ensureFile(displayName);
    if (this.playGeneration !== gen) return null;
    const hit = this.cachedSmackerBytes(fileName);
    if (hit || !baseKey || baseKey === exactKey) return hit;
    await this.session.ensureFile(exactKey);
    if (this.playGeneration !== gen) return null;
    return this.cachedSmackerBytes(fileName);
  }

  /**
   * Play a Smacker (`SMK2`/`SMK4`) overlay modally via `plugin("playsmacker")`.
   * Resolves when all frames finish or the player aborts per `opts.flags`.
   *
   * When the file is already cached synchronously, nothing is awaited before
   * playback starts — matching {@link play}'s same-turn contract.
   */
  async playSmacker(
    fileName: string,
    opts: SmackerPlayOpts,
    screen?: { width: number; height: number },
  ): Promise<void> {
    const gen = ++this.playGeneration;
    if (this.smk) this.finishSmk(true);
    if (this.active) this.finish(true);
    const loaded = this.cachedSmackerBytes(fileName) ?? (await this.fetchSmackerBytes(fileName, gen));
    if (this.playGeneration !== gen) return;
    if (!loaded) {
      this.onLog(`playsmacker: "${fileName}" not available`);
      return;
    }
    let decoded;
    try {
      decoded = decodeSmk(loaded.data, this.session.drawsPictures);
    } catch (e) {
      this.onLog(`playsmacker: ${fileName}: ${(e as Error).message}`);
      return;
    }
    if (!decoded.frames.length) return;

    // Re-check right before installing in case another clip started before decode completed
    if (this.smk) this.finishSmk(true);
    if (this.active) this.finish(true);

    const { width, height, frameMs } = decoded.header;
    const layout = smackerLayout(width, height, opts, screen);
    const covers =
      screen !== undefined &&
      layout.originX <= 0 &&
      layout.originY <= 0 &&
      layout.originX + layout.displayW >= screen.width &&
      layout.originY + layout.displayH >= screen.height;

    this.session.events.flush();
    const sound =
      decoded.audio && opts.volume > 0
        ? this.session.audio.play("voice", decoded.audio, { volume: opts.volume })
        : null;
    this.smk = {
      fileName: loaded.displayName,
      cacheKey: loaded.cacheKey,
      frames: decoded.frames,
      frameMs,
      originX: layout.originX,
      originY: layout.originY,
      displayW: layout.displayW,
      displayH: layout.displayH,
      covers,
      flags: opts.flags,
      pos: 0,
      startMs: null,
      sound,
      paletteCache: null,
      scaledCache: null,
    };
    const audioDesc = decoded.audio
      ? `, ${(decoded.audio.samples.length / decoded.audio.sampleRate).toFixed(1)}s audio`
      : "";
    this.onLog(
      `smacker: ${this.smk.fileName} (${decoded.frames.length} frames, ${layout.displayW}x${layout.displayH} at ${layout.originX},${layout.originY}${audioDesc})`,
    );
    return new Promise<void>((resolve) => {
      this.resolveSmkDone = resolve;
    });
  }

  /** parse + install a movie as the active one; false if unavailable/empty */
  private load(fileName: string, startFrame = 0): boolean {
    this.played.add(fileName.toLowerCase());
    const data = this.session.files(fileName.toLowerCase());
    if (!data) {
      this.onLog(`playmovie: "${fileName}" not available`);
      return false;
    }
    let mov;
    try {
      // whichever engine wrote the film, the same MovFile, so nothing below this
      // line has to care (engine/src/df/mov-any.ts)
      mov = openMovFile(data).mov;
    } catch (e) {
      this.onLog(`playmovie: ${fileName}: ${(e as Error).message}`);
      return false;
    }
    if (!mov.frames.length) return false;
    return this.enterSegment(mov, fileName.toLowerCase(), 0, startFrame);
  }

  /**
   * Install one segment of a movie as what is on screen. Segment 0 is how a
   * movie starts; a later one is where a segment's type-1 exit leads
   * (endSegment) — same picture pipeline, fresh palette/frames/cues, and the
   * soundtrack rule from TI.EXE's segment reload (0x44956f): a segment that
   * brings audio of its own replaces the bed, one that brings none INHERITS
   * the playing one (tour.mov's 18 slide segments carry no audio — the
   * narration bed from segment 0 plays across them all).
   */
  private enterSegment(
    mov: MovFile,
    fileName: string,
    segIdx: number,
    startFrame = 0,
  ): boolean {
    const seg = mov.segments[segIdx];
    this.voicesV5.stop();
    // Frames are delta-encoded per segment: decode all in order. A v1 frame is
    // then COMPOSITED over the one before it — its 0/0xff pixels are
    // transparent (DF.EXE's movie blit keys them out; see compositeFrameV1) —
    // and the composite lives in the copy, never in the decode buffer, exactly
    // as the original keeps its delta state raw and keys at the blit.
    const fb = new FrameBuffer();
    const frames: MovieImage[] = [];
    let shown: Uint8Array | null = null;
    let blank: Uint8Array | null = null;
    for (const f of seg.frames) {
      const data = mov.file.containers[f.locationFrame].data;
      if (seg.dfV5 && !this.session.drawsPictures) {
        // nobody draws it (session.drawsPictures): one blank of the frame's size,
        // shared, stands in for the picture, and the film paces as it would
        const { width, height } = frameSizeV5(data);
        if (blank?.length !== width * height) blank = new Uint8Array(width * height);
        frames.push({ pixels: blank, width, height, palette: paletteV5(data) });
        continue;
      }
      if (!this.session.drawsPictures && !seg.dfV5) {
        // and a v1 or v4 film the same way: the frame record says its size
        if (blank?.length !== f.width * f.height) blank = new Uint8Array(f.width * f.height);
        frames.push({ pixels: blank, width: f.width, height: f.height });
        continue;
      }
      if (seg.dfV5) {
        const d = decodeFrameV5(data, fb);
        frames.push({ pixels: fb.pixels.slice(0, d.width * d.height), width: d.width, height: d.height, palette: paletteV5(data) });
        continue;
      }
      const d = decodeFrame(data, fb, mov.file.order);
      const pixels = fb.pixels.slice(0, d.width * d.height);
      if (seg.dfV1) {
        compositeFrameV1(pixels, shown);
        shown = pixels;
      }
      frames.push({ pixels, width: d.width, height: d.height });
    }
    if (!frames.length) return false;

    const hasRegions = seg.frames.some((f) => f.regions.length > 0);

    // The soundtrack, and the rate the picture runs at: both from the shared
    // rules (df/mov-sound.ts, df/mov-pace.ts) rather than from a reading of the
    // loop table kept here. The movie editor plays films too, and a bed the
    // editor computes differently is a preview of a film the game does not play.
    const audio = segmentAudio(seg);
    const audioSec = audio?.audioSec ?? 0;
    const interval = segmentInterval(seg, frames.length, audioSec, segIdx, mov.segments.length);

    // now that the frame interval is known, play the soundtrack (finish() stops
    // the "voice" channel, so it can never outlive the movie). A segment that
    // brings audio REPLACES whatever bed is playing (TI.EXE halts the bed
    // channel before rewiring it, 0x449593); one that brings none takes no
    // branch here at all and INHERITS the previous segment's, still running
    // (tour.mov's 18 slide segments carry no audio — the narration bed from
    // segment 0 plays across them all).
    if (audio) {
      this.session.audio.halt("voice");
      // ...for as long as it will be UP, which is not the same as this segment's
      // own picture: the segments after it that bring no bed inherit this one
      // (see the paragraph above, and bedRuntimeMs).
      const bed = soundtrackFor(seg, audio, interval, frames.length, bedRuntimeMs(mov, segIdx));
      const bedHandle = this.session.audio.play(
        "voice",
        { sampleRate: bed.sampleRate, samples: bed.samples },
        bed.loop ? { loop: true, loopStart: bed.loopStart } : undefined,
      );
      // a bed that speaks puppet lines is captioned chunk by chunk (#50): a
      // looping bed is its distinct chunks, a run (or a v1 playlist) the
      // authored order
      const played = bed.loop && !seg.dfV1 ? audio.unique : audio.resampled;
      this.session.captionMovieBed(fileName, played.map((c) => c.length / audio.rate), bed.loop, bedHandle);
    }
    const frameByName = new Map<string, number>();
    seg.frames.forEach(
      (f, i) => f.name && frameByName.set(f.name.toLowerCase(), i),
    );
    // Everything the player pressed while this was loading is DISCARDED, and the
    // original is unambiguous about it: `playmovie` is one function that reads
    // the .MOV containers and then calls flushevents unconditionally (TI.EXE
    // 0x449104) immediately before the playback loop at 0x449200 — no ret or
    // padding anywhere between the three. A multi-segment film gets it per
    // segment, because the chain jumps back from 0x4494ba to 0x448bd8, upstream
    // of the flush.
    //
    // This is the whole of issue #5. A close-up is slow to fetch, the player
    // clicks the sofa three more times while it loads, those clicks queue (the
    // ordinary rule — see EventQueue), and the drain in SetViewer.tick then
    // replayed them into the room the moment the close-up closed, re-opening it
    // once per banked click.
    this.session.events.flush();
    this.active = {
      fileName,
      frames,
      meta: seg.frames,
      frameByName,
      sounds: seg.sounds,
      soundFollows: seg.soundFollows,
      soundJump: null,
      containers: mov.file.containers,
      hasRegions,
      keySkips: seg.keySkips,
      palette: displayPalette(moviePalette(seg)),
      paletteGen: screenGammaGeneration(),
      pos: Math.min(Math.max(startFrame, 0), frames.length - 1),
      interval,
      lastTick: 0,
      deadline: null,
      deadlineTicked: false,
      deadlinePending: true,
      actionFrame1: seg.actionFrame1
        ? (frameByName.get(seg.actionFrame1.toLowerCase()) ?? -1)
        : -1,
      actionFrame2: seg.actionFrame2
        ? (frameByName.get(seg.actionFrame2.toLowerCase()) ?? -1)
        : -1,
      mov,
      seg,
      segIdx,
      segStartMs: 0,
      cuesFired: new Set(),
    };
    this.recordAction(this.active.pos);
    if (seg.dfV1) {
      this.screenV1.startSegment();
      this.enterEffectV1(this.active.pos);
    }
    let segment = "";
    if (segIdx) segment = ` segment ${segIdx + 1}/${mov.segments.length}`;
    else if (mov.segments.length > 1) segment = ` (1/${mov.segments.length} segments)`;
    const heard = audioSec ? `, ${audioSec.toFixed(1)}s audio` : "";
    this.onLog(`movie: ${fileName}${segment} (${frames.length} frames${heard}${hasRegions ? ", interactive" : ""})`);
    // The frame a segment OPENS on is a frame entered, so its entry sound fires
    // like any other — {@link enter} does both halves for every later frame, and
    // doing only the actionframe one here would leave the first frame's sound the
    // one sound in a film that never plays.
    //
    // 55 start frames in 29 of the English tree's 275 movies carry one, and they
    // are the ones that could hardly be anything else: `crowd1` on the bomb
    // blast, `seagwaves` over the debris, `cave drips.SE` down the Red Jack
    // shaft, `final.01` on all four endings, room tone opening each of
    // leave.mov's and sink*.mov's ten segments, and the credits' `newtick` — the
    // stopwatch tick the player hears over the opening titles, which is #51.
    //
    // The films are authored around it firing, which is the other half of the
    // evidence. A `waitsForVoice` frame holds until the movie's own sounds are
    // done, and where a segment has both, the two line up:
    //
    //     SAIL1-4.MOV   "sail1snd" 6.08s   holds at 6.67s
    //     STACKDN/UP    "lstep1.SE" 0.19s  holds at 0.23s
    //     TOPUP.MOV     "lstep3.SE" 0.14s  holds at 0.70s
    //     leave.mov s3  "shipup"    6.13s  holds at 5.98s
    //
    // and the tour narration clips are the reason to be sure: tour2/tour8 open
    // on a SPOKEN LINE (`burns_t.02`, `trask1.091a`) with 8 of their 9 frames
    // waiting for voice. Without this they ran mute and 1.3 s long against a
    // line of 8.5 s.
    const startSound = this.active.meta[this.active.pos].sound;
    if (startSound) this.playSound(startSound);
    return true;
  }

  /**
   * A segment's exit: the next segment of the chain if one follows, the end
   * of the movie if not. This is what a type-1 "exit" action really is — only
   * the LAST segment's exit ends the film (module comment in df/mov.ts).
   */
  private endSegment(): void {
    const m = this.active;
    if (m && m.segIdx + 1 < m.mov.segments.length) {
      this.enterSegment(m.mov, m.fileName, m.segIdx + 1);
    } else {
      this.finish();
    }
  }

  /**
   * Sticky-record the actionframe() bits as playback enters a frame: the
   * script's `actionframe(1)`/`(2)` (session.movieActions) report whether this
   * play passed through the movie's action-frame-1 / action-frame-2 (named in
   * the movie header). TAOOT: turning the car light on lands on "lightson" -> 1;
   * knocking at the purser window lands on "openit"/"endit" -> 1/2.
   */
  private recordAction(idx: number): void {
    const m = this.active;
    if (!m) return;
    if (idx === m.actionFrame1) this.session.movieActions.add(1);
    if (idx === m.actionFrame2) this.session.movieActions.add(2);
  }

  /**
   * The current frame's click region under a point, or null. Shared by
   * {@link click} and {@link clickableAt} so the hover cursor can never promise
   * a click the movie wouldn't act on.
   */
  private regionAt(x: number, y: number): MovClickRegion | null {
    const m = this.active;
    if (!m?.hasRegions) return null;
    const regions = m.meta[m.pos].regions;
    if (!regions.length) return null; // animation in flight
    // regions are picture-relative; the mouse is screen-relative, and the
    // engine subtracts the segment's screen origin before testing (0x44ad08).
    // (0,0) — i.e. a no-op — for every interactive movie in the corpus.
    x -= m.seg.originX;
    y -= m.seg.originY;
    return (
      regions.find(
        (r) =>
          x >= Math.min(r.x0, r.x1) &&
          x <= Math.max(r.x0, r.x1) &&
          y >= Math.min(r.y0, r.y1) &&
          y <= Math.max(r.y0, r.y1),
      ) ?? null
    );
  }

  /**
   * Would a click at this point do anything? Read-only counterpart of
   * {@link click}, for the host's hover cursor.
   *
   * A click-through movie (no regions anywhere) advances on ANY click, but only
   * while it is actually waiting for one — a timed movie (interval > 0) plays
   * itself out and ignores clicks entirely.
   */
  clickableAt(x: number, y: number): boolean {
    const m = this.active;
    if (m) {
      if (!m.hasRegions) return m.interval === 0;
      return !!this.regionAt(x, y);
    }
    if (this.smk) return (this.smk.flags & SMK_ABORT_CLICK) !== 0;
    return false;
  }

  /** click during a movie: only region frames react (modal wait) */
  click(x: number, y: number): void {
    const m = this.active;
    if (!m) {
      if (this.smk && (this.smk.flags & SMK_ABORT_CLICK) !== 0) {
        this.onLog(`smacker: ${this.smk.fileName} skipped by click at frame ${this.smk.pos}`);
        this.finishSmk(true);
      }
      return;
    }
    // pure click-through movies (no regions anywhere): any click steps
    if (!m.hasRegions) {
      if (m.interval === 0) {
        m.pos++;
        if (m.pos >= m.frames.length) this.finish(true);
      }
      return;
    }
    const regions = m.meta[m.pos].regions;
    if (!regions.length) return; // animation in flight
    const region = this.regionAt(x, y);
    const hit = region ? ` -> type ${region.type} "${region.target || region.event}"` : " (no region hit)";
    this.onLog(`movie click (${x},${y}) frame ${m.pos}${hit}`);
    if (!region) return;
    if (region.sound) this.playSound(region.sound);
    m.lastTick = 0;
    // The frame this click advances into may carry the SAME sound the click
    // just fired (ABE.MOV: the region on frame 17 and frame 18 both say sound
    // 2). One authored moment, one playback — enter() skips the exact repeat.
    this.clickSound = region.sound;
    this.action(region.type, region.target, region.event);
    this.clickSound = "";
  }

  /** the sound the in-flight click fired, for enter()'s repeat guard */
  private clickSound = "";

  /**
   * A key while the movie owns the screen. Returns true if it aborted it.
   *
   * A key during a movie is the movie's to interpret, not the host's and not
   * the script's: the original has ONE event queue, and whichever modal loop
   * is running pops from it (the main interactive loop takes anything, TI.EXE
   * 0x431c43; a text prompt takes keys only, 0x440756; the movie loop takes
   * keys and its own kinds, 0x44a16b). So while a movie plays, the key never
   * reaches the script chain — the movie consumed it — and the abort rule
   * lives here rather than at whatever routed the keystroke in.
   *
   * The rule (TI.EXE 0x44a460, the movie's key filter): the event must be a
   * FRESH keydown carrying the 0x1fa0 marker — set for ESC and for any key
   * held with Ctrl, which is {@link special} — and its character must be
   * `.` (what the window proc translates ESC to) or `q`. Both land on the
   * same instruction: `return movieHeader[0x18] & 1`, i.e. {@link
   * MovFile.keySkips}. Ctrl+0..9 and Ctrl+T are the only other keys with
   * cases and neither aborts; an auto-repeat is a different event kind and is
   * ignored, so holding ESC down skips one movie, not the next as well.
   *
   * Aborting ends the whole SEQUENCE, not the clip: the original records
   * state 2, and state 2 is what makes it clear the movie's next-segment
   * pointer (0x4493a9) instead of following it. So this drops the return
   * stack — a type-5 region has nothing to come back to once the sequence is
   * over — and finishes, resolving the blocked playmovie() exactly as a
   * natural end would. The frame's own action is NOT run: an abort is not the
   * exit region being clicked, which matters for the close-ups whose exit
   * chains to another movie.
   *
   * What the movie already did stands: the action-frame bits are recorded on
   * ENTERING a frame (recordAction), so a movie skipped after passing its
   * action frame still reports it to actionframe(), and one skipped before
   * still doesn't — the same as pressing ESC at that moment in the original.
   *
   * {@link escapeSkipsSegment} is the one way out, and no shipped film takes it.
   */
  private keySmacker(keyName: string, special: boolean): boolean {
    const s = this.smk;
    if (!s) return false;
    if (volumeKey(this.session, keyName)) return true;
    const spaceAbort = (s.flags & SMK_ABORT_SPACE) !== 0 && keyName === " ";
    const escAbort = (s.flags & SMK_ABORT_ESC) !== 0 && ((special && keyName === ".") || keyName === "Escape");
    if (!spaceAbort && !escAbort) return false;
    this.onLog(`smacker: ${s.fileName} skipped by ${spaceAbort ? "Space" : "Escape"} at frame ${s.pos}`);
    this.finishSmk(true);
    return true;
  }

  key(keyName: string, special = false): boolean {
    const m = this.active;
    if (!m) return this.keySmacker(keyName, special);
    // The movie filter's table (0x44a584/0x44a544) is byte-identical to the
    // spoken line's, so the volume digits work over a clip too — which is where
    // a player most wants them. They do not abort it: the arm answers 0.
    if (volumeKey(this.session, keyName)) return true;
    if (!special || (keyName !== "." && keyName !== "q")) return false;
    if (!m.keySkips) return false;
    if (this.escapeSkipsSegment && m.segIdx + 1 < m.mov.segments.length) {
      this.onLog(
        `movie: ${m.fileName} segment ${m.segIdx + 1} skipped at frame ${m.pos}`,
      );
      this.endSegment();
      return true;
    }
    this.onLog(`movie: ${m.fileName} skipped at frame ${m.pos}`);
    this.finish(true);
    return true;
  }

  /** event sounds live in the movie's own chunk table, banks as fallback */
  private playSound(name: string): void {
    const m = this.active;
    if (!m) return;
    const loc = m.sounds.get(name.toLowerCase());
    // V5 resolves only the current scene's MSND (RedJack 0x4503d0).
    const optionsV5 = m.seg.soundOptionsV5?.get(name.toLowerCase());
    if (m.seg.dfV5 && !optionsV5) return;
    const snd =
      loc !== undefined
        ? decodeAudioContainer(m.containers[loc].data, m.mov.file.order)
        : this.session.audioLib.sound(name);
    if (!snd) return;
    // keep the handle: an event sound belongs to the movie that fired it and
    // must die with it (see finish). Drop finished handles as we go so a long
    // interactive movie doesn't accumulate them.
    this.eventSounds = this.eventSounds.filter((h) => !h.done);
    const handle = optionsV5
      ? this.voicesV5.play(this.session.audio, snd, optionsV5)
      : this.session.audio.play("sound", snd);
    if (handle) {
      this.eventSounds.push(handle);
      // a sound named by a puppet line's ident is that line, voiced (#50)
      this.session.captionMovieSound(m.fileName, name, handle);
    }
    // ...and the sound may carry the picture on when it ends
    // (MovSegment.soundFollows). Armed here and cleared by any sound that names
    // no frame, exactly as the original stores the lookup unconditionally: that
    // is how bedcards.mov's "sil" both cuts the watch's monologue and stops the
    // chain when the player clicks away from it.
    const follow = m.soundFollows.get(name.toLowerCase());
    const frame =
      follow !== undefined
        ? m.frameByName.get(follow.toLowerCase())
        : undefined;
    // V5 stores the follow target before arbitration, even if the sound loses.
    m.soundJump = frame === undefined ? null : {
      frame, sound: handle ?? { done: true, stop() {} },
    };
  }

  /** move playback to a frame, firing its entry sound (faucet on/off…) */
  private enter(idx: number): void {
    const m = this.active!;
    m.pos = idx;
    m.deadlinePending = true;
    if (m.seg.dfV1) this.enterEffectV1(idx);
    this.recordAction(idx);
    const sound = m.meta[idx].sound;
    if (sound && sound !== this.clickSound) this.playSound(sound);
  }

  /**
   * Set the deadline of the frame just entered. TI.EXE (retail) does it once per
   * frame, before the wait loop, at 0x44aa04..0x44aa43:
   *
   * ```
   * 0x44a9ff: call 0x41de90                 ; now, in ticks
   * 0x44aa04: cmp  dword ptr [0x48c4e8], 0  ; the frame INDEX
   * 0x44aa0d: je   0x44aa1a                 ; frame 0 -> rebase
   * 0x44aa14: test byte ptr [eax + 6], 8    ; flags bit 3 (MovFrame.holdsDeadline)
   * 0x44aa18: jne  0x44aa20                 ; set -> keep the running deadline
   * 0x44aa1a: mov  [0x48c3bc], esi          ; deadline = now
   * 0x44aa2b: ...                           ; deadline += max(hold, floor)
   * ```
   *
   * The deadline is kept in the unit the clock is compared in — ticks under
   * stepped time, ms otherwise (#542) — and rebased if that changes mid-film.
   * Only the Titanic-era format; the other families keep their scheduler.
   */
  private scheduleFrame(now: number): void {
    const m = this.active;
    if (!m || m.seg.dfV0 || m.seg.dfV1 || m.seg.dfV5 || !m.deadlinePending) return;
    const ticked = this.session.clock.ticked;
    if (
      m.deadline === null ||
      m.deadlineTicked !== ticked ||
      m.pos === 0 ||
      !m.meta[m.pos].holdsDeadline
    )
      m.deadline = ticked ? ticksAt(now) : now;
    m.deadline += ticked ? frameHoldTicks(m.seg, m.pos) : frameHoldMs(m.seg, m.pos);
    m.deadlineTicked = ticked;
    m.deadlinePending = false;
  }

  /**
   * Apply a type-code action (region click or region-less frame). Codes from
   * TI.EXE's movie loop: 1 exit · 2 goto target · 3 chain to event movie ·
   * 4 call event movie (resume at target on return) · 5 return · 6/7 step.
   */
  private action(type: number, target: string, event: string): void {
    const m = this.active!;
    switch (type) {
      case 2: {
        const idx = m.frameByName.get(target.toLowerCase());
        if (idx === undefined) {
          this.onLog(`movie: no frame named "${target}"`);
          this.finish();
        } else {
          this.enter(idx);
        }
        return;
      }
      case 3:
      case 4: {
        if (type === 4) {
          const idx = m.frameByName.get(target.toLowerCase());
          if (idx !== undefined && this.callStack.length < MOVIE_CALL_DEPTH) {
            this.callStack.push({ movie: m.fileName, frame: idx });
          }
        }
        this.chainTo(event);
        return;
      }
      case 5: {
        const ret = this.callStack.pop();
        if (ret) this.chainTo(ret.movie, ret.frame);
        else this.finish();
        return;
      }
      case 6:
        // stepping past the last frame is an authored error in TI.EXE ("Can't
        // go to next frame."); treating it as the segment's exit is the
        // lenient stand-in
        if (m.pos + 1 < m.frames.length) this.enter(m.pos + 1);
        else this.endSegment();
        return;
      case 7:
        if (m.pos > 0) this.enter(m.pos - 1);
        return;
      default:
        this.endSegment(); // 1 = exit (the SEGMENT — the movie only if it is the last)
    }
  }

  /**
   * Chain to the next movie in a sequence, keeping the blocking playmovie
   * promise (resolveWhenDone) pending so the script stays suspended across the
   * whole chain. Drop the current movie first so its region-less frame can't
   * auto-advance again during the (possibly async) load of the next one. An
   * empty target means there's nothing to chain to — end the sequence.
   */
  private chainTo(next: string, startFrame = 0): void {
    this.active = null;
    if (!next) {
      this.finish();
      return;
    }
    // reuses the pending resolveWhenDone (play() sees a chained continuation)
    void this.session.onPlayMovie(next, startFrame);
  }

  /**
   * Clock tick: self-paced movies advance region-less frames by running the
   * frame's own auto-action. Returns the frame to draw, or null once the
   * movie has ended (an advance may finish the sequence mid-tick).
   */
  private tickSmacker(now: number): MovieImage | null {
    const s = this.smk!;
    if (s.startMs === null) s.startMs = now;
    const nextPos = Math.floor((now - s.startMs) / s.frameMs);
    if (nextPos >= s.frames.length) {
      this.finishSmk(false);
      return null;
    }
    s.pos = Math.max(0, nextPos);
    return s.frames[s.pos];
  }

  tick(now: number): MovieImage | null {
    if (this.smk) return this.tickSmacker(now);
    const m = this.active;
    if (!m) return null;
    if (!m.segStartMs) m.segStartMs = now;
    // Cues first, and OUTSIDE the self-pacing gate: a timed jump fires out of
    // ANY wait — a hold, or a region frame's modal one (TI.EXE polls 0x44ae90
    // from both wait loops). Each fires once, on the segment's own clock.
    // TAOOT's tour.mov is the shipped case: its authored ship's-logo loop (frame 6,
    // a backward goto) is left at tick 200 by the jump to "Name 12".
    for (let c = 0; c < m.seg.cues.length; c++) {
      const cue = m.seg.cues[c];
      const early = this.session.clock.ticked
        ? ticksAt(now) - ticksAt(m.segStartMs) < cue.tick
        : now - m.segStartMs < cue.tick * TICK_MS;
      if (m.cuesFired.has(c) || early)
        continue;
      m.cuesFired.add(c);
      const idx = m.frameByName.get(cue.target.toLowerCase());
      this.onLog(
        `movie cue: tick ${cue.tick} -> "${cue.target}"${idx === undefined ? " (no such frame)" : ""}`,
      );
      if (idx !== undefined) {
        m.lastTick = now;
        this.enter(idx);
      }
    }
    // A spoken line that names a follow-on frame comes due the same way, and for
    // the same reason: the poll that fires it (TI.EXE 0x44a7f5) runs in both wait
    // loops, so the jump leaves a region frame's modal wait as readily as a hold.
    // The original asks whether the sound channel still carries the armed sound's
    // NAME, which is why a line the player cut short jumps too — a stopped handle
    // reads done here exactly as a finished one does.
    if (m.soundJump?.sound.done) {
      const { frame } = m.soundJump;
      m.soundJump = null;
      m.lastTick = now;
      this.enter(frame);
    }
    // A frame waits for a click only if it HAS regions and does not carry flags
    // bit 2 — the original zeroes the region count on a bit-2 frame unless a
    // click is already in hand (0x44979f), so playback falls through to the
    // frame's own action and plays on. That is what makes the camel ride, the
    // deck washes and the fires loop: the last frame of the cycle carries a
    // backward `goto` nothing would ever reach if the frame stopped for its own
    // click rect. See MovFrame.playsThroughRegions.
    this.scheduleFrame(now);
    const waits = frameWaits(m.seg, m.pos);
    if (m.interval > 0 && !waits) {
      if (!m.lastTick) m.lastTick = now;
      // The FILM's own hold, not a rate we invented: max(frame, movie floor) —
      // see mov-pace.frameHoldMs. `interval` still decides whether this movie is
      // self-paced at all (0 = a click-through close-up).
      // Under stepped time counted in TICKS, as the original counts it: in
      // milliseconds a 1-tick frame on a clock read in whole ms would miss every
      // 16 ms tick (#542). Normal play keeps the milliseconds. A film with a
      // deadline (see scheduleFrame) waits for that, in the same unit.
      const ticked = this.session.clock.ticked;
      let held: boolean;
      if (m.deadline !== null) held = (ticked ? ticksAt(now) : now) >= m.deadline;
      else if (ticked) held = ticksAt(now) - ticksAt(m.lastTick) >= frameHoldTicks(m.seg, m.pos);
      else held = now - m.lastTick >= frameHoldMs(m.seg, m.pos);
      if (held) {
        // ...and a frame may be authored to wait for the SPOKEN LINE as well
        // (flags bit 0). What it waits on is the original's VOICE channel, which
        // is where `voicesound()` puts a line — in this port that is the movie's
        // own event sounds, not the `"voice"` channel our soundtrack happens to be
        // named after. Waiting on the soundtrack instead hangs the film outright:
        // a loop-table bed is played looping and never reports done.
        //
        // TAOOT leave.mov's frame 68 is the case, and it is why that film's last line
        // outlives its picture: frame 41 fires Morrow's "morrow2.83" (3.34 s) and
        // the second-to-last frame holds until he has finished saying it.
        const frame = m.meta[m.pos];
        const waitingForSound = m.seg.dfV5
          ? (frame.waitsForVoice && this.voicesV5.busy(false)) ||
            (frame.waitsForEffects && this.voicesV5.busy(true))
          : frame.waitsForVoice && this.eventSounds.some((h) => !h.done);
        if (waitingForSound) {
          return this.shown(now);
        }
        m.lastTick = now;
        // run the region-less frame's own auto-action (step/chain/exit)
        const f = m.meta[m.pos];
        this.action(f.type, f.target, f.event);
        this.scheduleFrame(now);
      }
    }
    return this.active ? this.shown(now) : null;
  }

  /**
   * The movie sequence has fully ended: reveal the world and unblock the script.
   *
   * `dismissed` = the player ended it outright (ESC, or clicking past the last
   * frame of a click-through close-up). Together with whether the clip was
   * INTERACTIVE at all, it decides whether the movie's spoken lines are cut —
   * see below.
   */
  /**
   * Give up the film because the GAME is being replaced.
   *
   * A load is a film's ESC as far as the film is concerned: nobody is going to
   * watch the rest of it, and the one thing that must not happen is a film left
   * pending. A `MoviePlayer` belongs to a `SetViewer`, a load builds a new
   * viewer, and nothing disposes the old one — so the film would stop being
   * ticked (the viewer forwards those) while `resolveWhenDone` stayed pending for
   * ever. The script that called `playmovie()` awaits that promise inside a
   * tracked dispatch, so `session.scriptBusy` would never come back down: the
   * game would look locked and the workbench's own `load()` — which waits for
   * `quiet` — could never finish. Measured with a real load over `logo.mov`: the promise
   * was still unsettled six seconds later.
   *
   * `finish(true)` and not a teardown of its own, because the dismissal path is
   * already the right one and already thought through — it flushes the event
   * queue the way TI.EXE does, hands the chain's bytes back (a cutscene is tens
   * of megabytes), halts the bed and, for a film somebody cut short, its event
   * sounds. `dismissed` is exactly true here: nobody let this one finish.
   */
  abandon(): void {
    this.playGeneration++;
    if (this.smk || this.resolveSmkDone) {
      this.onLog(`smacker: ${this.smk?.fileName ?? "clip"} abandoned — the game was replaced`);
      this.finishSmk(true);
    }
    if (!this.active && !this.resolveWhenDone) return;
    this.onLog(
      `movie: ${this.active?.fileName ?? "sequence"} abandoned — the game was replaced`,
    );
    this.finish(true);
  }

  private finishSmk(_dismissed: boolean): void {
    const s = this.smk;
    this.smk = null;
    if (s) {
      this.session.events.flush();
      s.sound?.stop();
      this.session.onMoviesDone?.([s.cacheKey]);
      if (s.covers) this.session.fade.oweReveal(true);
      this.onFinished();
    }
    const resolve = this.resolveSmkDone;
    this.resolveSmkDone = null;
    if (resolve) resolve();
  }

  private finish(dismissed = false): void {
    // read before dropping it: an interactive clip's lines are the player's to
    // cut short, a cutscene's are not
    const interactive = this.active?.hasRegions ?? false;
    // ...and the other half of the movie's event-queue rule (TI.EXE 0x449330):
    // on the way out it flushes again UNLESS the film wanted any input to abort
    // it. So the click that dismissed a close-up dies with the close-up instead
    // of reaching the room behind it. No TAOOT movie sets the bit, but read it
    // rather than assume it — the same as keySkips (MovFile.flags).
    const anyInputAborts = this.active ? (this.active.seg.flags & FLAG_ANY_INPUT_ABORTS) !== 0 : false;
    if (this.active && !anyInputAborts) {
      this.session.events.flush();
    }
    this.active = null;
    this.callStack = [];
    // the sequence's screen is gone with it (a v1 film's transitions draw over it)
    this.screenV1.reset();
    this.fxFrameV1 = null;
    this.fxPaletteV1 = null;
    // Hand the chain's movies back. This is the safe moment and the only one: a
    // type-5 region RETURNS to a movie played earlier in the chain (callStack),
    // so nothing may be released until the whole sequence is over — which is
    // exactly what being here means. The host drops their bytes; a movie the
    // player opens again is a refetch away, and the big ones are cutscenes that
    // are never opened again at all.
    if (this.played.size) {
      const names = [...this.played];
      this.played.clear();
      this.session.onMoviesDone?.(names);
    }
    // The soundtrack bed — halted with the film, which is TI.EXE's own teardown
    // (0x449d40, the no-next-segment path: it stops the bed channel). This
    // BRIEFLY worked the other way — the bed was left to outlive a film shorter
    // than it, because the TAOOT demo's trailer.mov "looked good but was cut way too
    // soon" at 9.8 s against 92 s of narration. That film was never 9.8 s: the
    // port was playing 1 of its 13 SEGMENTS (MovFile.segments), and with the
    // rest of the picture back the bed and the film end together, the way the
    // engine says they do.
    this.session.audio.halt("voice");
    this.voicesV5.stop();
    // ...and the event sounds, but only for a clip the PLAYER was driving. A
    // frame-entry sound is often a full spoken line — TAOOT's LENIN.MOV fires Penny's
    // "penny2.29" (3.5 s) on entering its middle frame — and an interactive clip
    // is dismissed by a click that can land long before the line ends. The script
    // then runs straight on to the next puppetspeak, so an unstopped line talks
    // over Penny's next sentence. That is why this stop exists, and the OK button
    // is the reason it cannot key off the click itself: clicking OK steps to a
    // frame whose own auto-action exits a tick later, so the finish arrives from
    // the clock. What is true of every such clip is that it HAS regions.
    //
    // A cutscene is the opposite case: nobody dismissed it, the film simply ran
    // out, and the line was timed to play there — cutting it is the bug.
    // leave.mov fires Morrow's "Tell them we did our best" (`morrow2.83`, 3.34 s)
    // on entering frame 41 of 70, and the frame interval comes from the 5.57 s
    // `cloop3` bed: frame 41 arrives at 3.26 s, the film ends at 5.57 s, and the
    // line was cut with 1.03 s to run. Measured across the corpus, 16 of the 52
    // region-less movies with audio fire a sound they leave no room for — and
    // pacing the film to fit instead is no fix: conkdead.mov's 2.32 s splash
    // lands 4 frames from the end, which would stretch a 4.55 s clip to 37.7 s.
    // A splash fired on the last frame is MEANT to ring out past the picture.
    if (dismissed || interactive) for (const h of this.eventSounds) h.stop();
    this.eventSounds.length = 0;
    // Reveal whatever the movie transitioned to. blackscreen() paints the
    // screen black one-shot before an intro movie (TAOOT's bomb openstage:
    // blackscreen -> playmovie("bombopen.mov") -> setvisible(false) with no
    // blacktoscreen to follow); in our retained renderer that leaves fade.level
    // pinned at 1, so the flat would stay black after the movie. Only ARM the
    // reveal here: the script resumes from its playmovie() the moment we
    // resolve below, and it usually has more to say about the screen (boot()
    // opens the flat and plays the date caption under the black before
    // advanceday fades in). session.tickFade lifts the black once the script
    // has gone quiet without establishing a fade of its own.
    //
    // ...and the frozen frame a fade-out was holding is VOID. A movie owns the
    // screen outright while it plays (SetViewer.screenOwner ranks it above a
    // held fade, because it carries its own palette and its own pixels), so
    // whatever picture a `screentoblack` froze before it is not what should
    // come back afterwards. Leaving it deadlocks the reveal armed above:
    // tickFade will not lift a black while a snapshot is held, and the only
    // things that clear one are a `blacktoscreen` ramp, `blackscreen()` and
    // `visualeffect` — none of which a script that ended on a movie need ever
    // issue. TAOOT's demo trunk is the case: `transtoflat("trunk.stg")`
    // screentoblacks (snapshot taken), opens the stage, plays `trnkopen.mov`
    // and stops. The trunk was open, composited and 172k lit pixels in the
    // framebuffer, behind a screen that stayed black for ever.
    this.session.fade.oweReveal(true);
    this.onFinished();
    // release the script blocked in playmovie() (whole chain done)
    const resolve = this.resolveWhenDone;
    this.resolveWhenDone = null;
    if (resolve) resolve();
  }
}

/**
 * Compute Smacker overlay placement and dimensions (`SmakPlug.dll 0x2000275c..0x20002936`):
 * - `flags & SMK_FLAG_STRETCH`: aspect-preserving fit centred in `screen`.
 * - `opts.x === -1000 && opts.y === -1000`: native size centred in `screen`.
 * - otherwise: native size at `(opts.x, opts.y)`.
 */
function smackerLayout(
  width: number,
  height: number,
  opts: SmackerPlayOpts,
  screen?: { width: number; height: number },
): { originX: number; originY: number; displayW: number; displayH: number } {
  if ((opts.flags & SMK_FLAG_STRETCH) !== 0 && screen && screen.width > 0 && screen.height > 0) {
    let displayW = screen.width;
    let displayH = Math.trunc((height * screen.width) / width);
    if (displayH > screen.height) {
      displayH = screen.height;
      displayW = Math.trunc((width * screen.height) / height);
    }
    displayW = Math.max(1, displayW);
    displayH = Math.max(1, displayH);
    return {
      originX: Math.trunc((screen.width - displayW) / 2),
      originY: Math.trunc((screen.height - displayH) / 2),
      displayW,
      displayH,
    };
  }
  const center = opts.x === SMK_CENTER && opts.y === SMK_CENTER && screen !== undefined;
  return {
    originX: center ? Math.trunc((screen.width - width) / 2) : opts.x,
    originY: center ? Math.trunc((screen.height - height) / 2) : opts.y,
    displayW: width,
    displayH: height,
  };
}

/** Nearest-neighbor scale for indexed 8-bit Smacker frames when `SMK_FLAG_STRETCH` is set. */
function scaleIndexedNearest(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const syOff = Math.trunc((y * srcH) / dstH) * srcW;
    const dyOff = y * dstW;
    for (let x = 0; x < dstW; x++) {
      dst[dyOff + x] = src[syOff + Math.trunc((x * srcW) / dstW)];
    }
  }
  return dst;
}
