/**
 * The native plugin bus — `plugin(name, …)` and `pluginfx(name, …)`.
 *
 * DreamFactory could hand work to a *native code plugin* addressed by name.
 * *Timelapse* (1996) is the heaviest user — 42 `plugin` calls and 4 `pluginfx`,
 * naming three plugins between them — and Titanic names none.
 *
 * DUST NAMES ONE, and this file said for a while that it did not. `CHECKERS.PRP`
 * calls `pluginfx ("checkmove", …)` twice, into the `CHECKERS.DLL` that ships
 * beside `DF.EXE` in the installer tree, and those two calls are the whole of
 * Bolivar's play: the script draws the board, validates the drag and counts the
 * dead, and asks the plugin what the opponent does. Answering 0 to it is not a
 * missing feature that shows as an error — the player moves, `automove ()` gets
 * a number where it wanted a move string, its `while findword (move, ",", …)`
 * loop runs zero times and `playerturn` goes straight back to true. So the game
 * looks like it is waiting for the player for ever. It is implemented in
 * {@link ../checkers}, which carries the rules.
 *
 * The lesson worth keeping is about the claim rather than the plugin: "no other
 * rip uses this" was true of the opcode COUNT in the sets and puppets and false
 * of the game, because a shop's props carry scripts too and they had not been
 * looked at.
 *
 * A plugin call is not one signature. Each of the three has its own, and each is
 * a small state machine over successive calls rather than a function — the first
 * call arms it, the middle ones drive it, and the bare `plugin("name")` tears it
 * down. That shape is why this is a module with state in it and not four lines
 * in `builtins/scene.ts`.
 *
 * ## The three, and what became of each
 *
 * **`xray`** — 32 calls, and implemented here. A moving aperture that reveals a
 * SECOND flat through the one on screen: the flashlight in world A, the glowstick
 * in the insect room, the x-ray specs in world E. See {@link XRayReveal}.
 *
 * **`scrollflat`** — 10 calls: the smooth turn, `lefttoframe` panning from the
 * mid-turn flat to the destination. The BOOTFILE writes that handler twice,
 *
 *     if minMemory
 *         lefttoframeMin (framenum)     / / gotoflat + visualeffect (turnhalfleft)
 *     else
 *         lefttoframe (framenum)        / / plugin ("scrollflat", …)
 *     endif
 *
 * and {@link freemem}/{@link sysmem} report a 1996-sized machine so the arrow
 * keys take the `Min` twin. But not every turn goes through that choice:
 * Atlantis's stasis room calls `lefttoframe` from its own flats. So the plugin
 * changes the flat as the `Min` twin does, without the pan.
 *
 * **`camera`** — 4 `pluginfx` calls, and registered without a store behind it.
 * `pluginfx("camera", path(0))` opens the photo album at the application folder
 * and `pluginfx("camera", path(0), variable("pic" @ n))` displays one shot,
 * each answering an error code the script turns into a dialog. The photographs
 * are FILES the player made in the game folder, which a browser has no equivalent
 * of; it answers 0 (no error) rather than raising a dialog about a store that was
 * never going to be there, and the album shows its furniture with nothing in it.
 */

/**
 * `plugin("xray", …)` — the reveal aperture, and the one plugin this port
 * implements.
 *
 * Three inventory items in Timelapse work this way, and all three are the same
 * mechanic: a light you drag across a dark picture, and what it passes over is
 * lit. The trick the 1996 engine plays is that the lit version is a WHOLE SECOND
 * FLAT sitting in the same stage file, and the "light" is a stencil — so nothing
 * is being illuminated, a second picture is being let through a hole.
 *
 * The naming makes it plain once you have `framename`, which the BOOTFILE builds
 * as `curworldchar @ frametype @ region @ "." @ frame`. The ordinary view is
 * frametype `0`; the hidden layers take a LETTER:
 *
 *   | call site        | visible (`0`) | hidden      | aperture     | held prop       |
 *   |------------------|---------------|-------------|--------------|-----------------|
 *   | `a.shp` 1963     | `a0005.…`     | `a0005.113` | `flashmask`  | `invflashlight` |
 *   | `a.shp` 1206     | `a0001.371`   | `ab001.371` | `glowmask`   | `invglowstick`  |
 *   | `e.shp` 0463     | `e0004.…`     | `ex004.…`   | `e4.13m`     | `e4.13o`        |
 *
 * `b` for the glowstick's black-light layer, `x` for the x-ray one. Measured
 * against the discs, every hidden flat lives in the SAME stage file as the
 * visible one it is revealed through — `ab001.371` and `a0001.371` are both in
 * `a027.stg`, `ex004.001` and `e0004.001` both in `e009.stg` — so the reveal
 * needs no second stage load, which is the fact that makes this cheap.
 *
 * ## The call sequence
 *
 * From `a.shp`'s glowstick, which is the clearest of the three:
 *
 *     propvisible (me, false)
 *     plugin ("xray", "ab001.371", currentflat (), "glowmask", "invglowstick")
 *     …
 *     propxy (me, x, y)
 *     visualeffect (nodraw, 0)
 *     plugin ("xray", makepoint (x, y), curstagenum, makepoint (x, y), curstagenum)
 *     …
 *     plugin ("xray")
 *
 * Arm with four names, drive with a packed point, tear down with none — and the
 * two forms are told apart by the TYPE of the second argument, a string naming a
 * flat against a number holding a point. The trailing stage number is repeated
 * on the drive call and carries nothing this port needs; the original plugin
 * presumably used it to confirm the caller had not walked off the stage the
 * aperture was armed for.
 *
 * `aimed` is false until the first drive call, and the reveal draws nothing while
 * it is: `invpickup` arms before the pointer has been anywhere, and centring the
 * aperture on a default anchor would flash a hole in the middle of the picture.
 */
export interface XRayReveal {
  /** the flat let through the aperture — a name in the OPEN stage file */
  hidden: string;
  /** the flat it is revealed over: `currentflat()` when the reveal was armed */
  base: string;
  /** the prop whose opaque pixels ARE the aperture — a stencil, never drawn */
  mask: string;
  /**
   * the prop the player is dragging.
   *
   * Recorded and not read: this port composites props after the flat on every
   * frame, so the glowstick already lands on top of its own glow without the
   * reveal having to place it. Kept because the original was told, and because a
   * reader comparing this to the script would otherwise wonder where it went.
   */
  light: string;
  /** aperture centre in screen space, valid only once `aimed` */
  x: number;
  y: number;
  /** whether a drive call has given the aperture a position yet */
  aimed: boolean;
}

/**
 * What the plugin bus is holding right now.
 *
 * One field today. It is a class rather than a bare `session.xray` so that the
 * next plugin — `scrollflat` if the memory report is ever raised, `camera` if the
 * photographs ever get somewhere to live — has an obvious place to land, and so
 * that {@link reset} stays one call rather than a list a new field can fall off.
 */
/**
 * `plugin("playsmacker", path, pt [, flags [, vol]])` — RAD Game Tools Smacker
 * (`SMK2`/`SMK4`) overlay player, shipped as `SmakPlug.dll` + `Smackw32.dll`
 * in DreamFactory 5 titles such as *My Disney Kitchen* (30 recipe videos).
 *
 * Contract from `SmakPlug.dll` (`0x20002584..0x20002b2e`):
 * - `pt`: top-left screen coordinates, or `(-1000, -1000)` (`0xfc18`) to centre
 *   the clip in the game window (`0x20002878..0x20002936`).
 * - `flags`: bitmask checked in the modal playback loop (`0x20002a4f..0x20002ab3`):
 *   - bit 0 (`1`): Space aborts (`GetAsyncKeyState(0x20)`, `0x20002477`)
 *   - bit 1 (`2`): mouse click aborts (`button()`, `0x20001c8b`)
 *   - bit 2 (`4`): Escape aborts (`GetAsyncKeyState(0x1b)`, `0x20002491`)
 *   - bit 3 (`8`): aspect-preserving fit to window (`0x2000275c..0x2000286f`)
 * - `vol`: `0..9` (default `9`), mapped via jump table `0x20002b2f` to
 *   `SmackVolumePan` `0..0x8000`; values outside `0..8` map to full volume
 *   (`0x8000`, `0x20002691..0x200026ff`).
 */
export const SMK_ABORT_SPACE = 1;
export const SMK_ABORT_CLICK = 2;
export const SMK_ABORT_ESC = 4;
export const SMK_FLAG_STRETCH = 8;
/** Sentinel coordinates meaning "centre on screen" (`SmakPlug.dll 0x20002878`). */
export const SMK_CENTER = -1000;

/** `SmakPlug.dll` volume jump table (`0x200026a7..0x200026f8`), divided by `0x8000`. */
const SMK_VOL_TABLE = [
  0,
  0x4000 / 0x8000,
  0x6000 / 0x8000,
  0x7000 / 0x8000,
  0x7800 / 0x8000,
  0x7c00 / 0x8000,
  0x7e00 / 0x8000,
  0x7f00 / 0x8000,
  0x7f80 / 0x8000,
  1,
] as const;

/** Map `SmakPlug.dll`'s volume argument (`0..9`, default `9`) to linear gain `0..1`. */
export function smackerVolume(vol: number): number {
  const n = Math.trunc(vol);
  if (n >= 0 && n < SMK_VOL_TABLE.length) return SMK_VOL_TABLE[n];
  return 1;
}

export interface SmackerPlayOpts {
  /** Top-left screen coordinates, or `(-1000, -1000)` to centre in the screen. */
  x: number;
  y: number;
  /** Abort / display bitmask (`SMK_ABORT_*`, `SMK_FLAG_STRETCH`). */
  flags: number;
  /** Audio volume `0..1`. */
  volume: number;
}

export class PluginBus {
  /** the armed `plugin("xray", …)` reveal, or null */
  xray: XRayReveal | null = null;

  /**
   * Drop everything the bus holds.
   *
   * A reveal is script-scoped state that survives a flat change — the aperture
   * stays armed while the player drags the glowstick around one picture — so the
   * scripts disarm it themselves, and thoroughly: `invdrop`, `leaveframe` and
   * both save-game entry points all check `mirrorflat != 0` and call
   * `plugin("xray")`. This exists for the paths a script is not on: a new game,
   * a loaded one, `closestagefile`. An aperture left armed over a stage that is
   * no longer open would reveal a flat name the new stage does not have, which
   * reads on screen as nothing happening and in the log as nothing at all.
   */
  reset(): void {
    this.xray = null;
  }
}
