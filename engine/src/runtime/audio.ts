import { DFContainerFile, readContainerFile } from "../df/container";
import { decodeAudioContainer, DecodedAudio, resampleTo } from "../df/audio";
import { AudioBank, readAudioBank, readBankTables } from "../df/banks";
import { ticksAt, ticksFor } from "./clock";

/**
 * Audio playback behind the script commands. Three channels, mirroring the
 * engine's command families:
 *   sound  — singlesound/multiplesound/haltsound/sounddone
 *   voice  — voicesound/haltvoice/voicedone
 *   theme  — playtheme/halttheme (looping music from a bank's loop chunks)
 */
export type AudioChannel = "sound" | "voice" | "theme";

export interface PlayOpts {
  loop?: boolean;
  /** where a loop goes round to, in seconds (a DreamFactory 1 film's bed) */
  loopStart?: number;
  overlap?: boolean;
  /** 0..1 (crickets attenuate with distance) */
  volume?: number;
  /**
   * -1 (left) .. 1 (right) — a BALANCE, as TI.EXE's mixer pans (0x424b90): the
   * far ear falls off linearly to the side and the centre is full in both, not
   * an equal-power pan. See `panFrom255` in scheduler.ts for the 0..255 scale.
   */
  pan?: number;
  /** Fixed left/right attenuation for a mono source (DirectSound-style balance). */
  stereoGains?: readonly [number, number];
}

/** a single playback — crickets hold onto it to avoid re-firing mid-sound */
export interface PlayHandle {
  readonly done: boolean;
  stop(): void;
  /**
   * Move a sound that is already playing: a new volume and pan, as
   * {@link PlayOpts} has them. A DreamFactory 5 cricket is re-placed whenever
   * the camera moves (RedJack.exe 0x41d810), so the surf swells as you walk to
   * the water instead of keeping the level it started at.
   */
  place?(volume: number, pan: number): void;
  /**
   * Loop a sound that is already playing, or stop looping it: off, it plays
   * out the time round it is in and ends. TI.EXE's `soundloop` flips the loop
   * flag of every channel playing the sound (0x425740 -> 0x401d40), and
   * nothing else — an AudioBufferSourceNode's `loop` is writable while it plays.
   */
  setLoop?(on: boolean): void;
}

export interface AudioSink {
  play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle;
  halt(channel: AudioChannel): void;
  isDone(channel: AudioChannel): boolean;
  /**
   * Persistent per-channel master gain (0..1), multiplied on top of each play's
   * own gain (crickets' distance falloff, etc.). Backs the game's volume
   * settings: wavevolume() drives the sound+voice channels, themevol() the
   * theme channel. Survives across individual plays on the channel.
   */
  setChannelVolume(channel: AudioChannel, volume: number): void;
  /**
   * Hold everything where it is, without ending it — the game paused, not the
   * sound stopped. TI.EXE gets this for free: its wave device is fed by its own
   * code (the `WOM_DONE` callback at `0x406e40` only retires finished headers,
   * it never queues the next one), so anything that stops the engine — a modal
   * file dialog owning the thread — drains the queue and goes quiet, and picks
   * up mid-phrase when the engine runs again. Nothing mutes it; it starves.
   */
  setSuspended(on: boolean): void;
  /**
   * SILENCE, kept separately from the volume the game sets.
   *
   * A listener's switch, not the game's: `wavevolume ()` and `themevol ()` write
   * {@link setChannelVolume} whenever a script feels like it — a room change, a
   * movie, the panel's own sliders — so a mute implemented by writing zero there
   * is undone by the next thing the game says about volume. This multiplies on
   * top instead, and the volume underneath is remembered, so unmuting returns to
   * whatever the game has meanwhile decided rather than to a number we kept.
   *
   * Not suspension: {@link setSuspended} stops the context clock, which is right
   * for a paused game and wrong here — a muted run must still play out at the
   * speed it would with sound, or the thing being timed is not the thing.
   *
   * Optional, so a test sink that has no notion of it stays as it is.
   */
  setMuted?(on: boolean): void;
}

/**
 * A sink that stands in until a real one can exist. In the browser an
 * AudioContext may only be built from a user gesture, so the session plays into
 * this until {@link attach} hands it the real sink.
 *
 * A dropped one-shot is a moment that has passed — it is simply lost. A LOOP is
 * different: it is *state*. The engine records the theme it started
 * (`currentThemeName`) and a sound loop as flagged on, so nothing would ever
 * restart them: the room stays silent until the next set change. Today the page
 * only opens a set from a click, which unlocks audio first — this is the
 * guarantee that keeps that from being load-bearing (and it holds for any
 * entry that isn't a real gesture: a programmatic start, a future autoplay
 * rule). Loops are held and started on attach, with the handle already handed
 * out forwarding to the real one, so a later haltsound/halttheme still reaches
 * the play it was meant for.
 */
export class DeferredAudioSink implements AudioSink {
  private real: AudioSink | null = null;
  private readonly volumes = new Map<AudioChannel, number>();
  private readonly held = new Map<
    AudioChannel,
    { audio: DecodedAudio; opts?: PlayOpts; real: PlayHandle | null; stopped: boolean }
  >();

  get attached(): boolean {
    return this.real !== null;
  }

  /** the real sink exists now: apply the volumes, start the held loops */
  attach(sink: AudioSink): void {
    this.real = sink;
    if (this.suspended) sink.setSuspended(true);
    if (this.muted) sink.setMuted?.(true);
    for (const [c, v] of this.volumes) sink.setChannelVolume(c, v);
    this.volumes.clear();
    for (const [c, h] of this.held) {
      if (!h.stopped) h.real = sink.play(c, h.audio, h.opts);
    }
    this.held.clear();
  }

  play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle {
    if (this.real) return this.real.play(channel, audio, opts);
    if (!opts?.loop) return { done: true, stop() {} };
    const h = { audio, opts, real: null as PlayHandle | null, stopped: false };
    this.held.set(channel, h);
    return {
      get done() {
        return h.stopped || (h.real ? h.real.done : false);
      },
      stop() {
        h.stopped = true;
        h.real?.stop();
      },
      place(volume, pan) {
        h.opts = { ...h.opts, volume, pan };
        h.real?.place?.(volume, pan);
      },
      setLoop(on) {
        h.opts = { ...h.opts, loop: on };
        h.real?.setLoop?.(on);
      },
    };
  }

  halt(channel: AudioChannel): void {
    const h = this.held.get(channel);
    if (h) h.stopped = true;
    this.held.delete(channel);
    this.real?.halt(channel);
  }

  isDone(channel: AudioChannel): boolean {
    return this.real ? this.real.isDone(channel) : !this.held.has(channel);
  }

  setChannelVolume(channel: AudioChannel, volume: number): void {
    if (this.real) this.real.setChannelVolume(channel, volume);
    else this.volumes.set(channel, volume);
  }

  /** nothing is audible yet, so there is nothing to hold — but a real sink
   *  attached mid-suspension must arrive suspended, not blaring. */
  private suspended = false;
  /** and muted, for the same reason: the switch can be flipped before the first
   *  gesture that is allowed to build an AudioContext */
  private muted = false;
  setMuted(on: boolean): void {
    this.muted = on;
    this.real?.setMuted?.(on);
  }
  setSuspended(on: boolean): void {
    this.suspended = on;
    this.real?.setSuspended(on);
  }
}

/** one recorded play; `cut` is the question a test usually means to ask */
interface RecordedPlay {
  channel: AudioChannel;
  seconds: number;
  loop: boolean;
  volume: number;
  pan: number;
  /** set when whoever started this play stopped it through its handle */
  stopped: boolean;
  /**
   * Set when the SINK ended it rather than its owner: a `halt`, or a later play
   * taking the channel over. This is the half a no-op sink would be blind to —
   * see {@link NullAudioSink.play} — and it is how a spoken line gets cut by
   * whatever speaks next without anybody calling stop().
   *
   * It means "the channel was taken from it", NOT "it was audibly cut short":
   * this sink has no clock, so it cannot tell a line stopped mid-word from one
   * that had finished seconds earlier and was merely superseded. ocredits.mov's
   * five spoken lines are all `displaced` and none of them is cut. Answering the
   * audible question needs a real clock — stamp the play, compare the halt
   * against the duration — which is a browser measurement.
   */
  displaced: boolean;
}

/** headless/no-op sink that still answers isDone(); records calls for tests */
/**
 * The session's sink: the real one, plus each channel's END in game time, so
 * that under speedrun time `voicedone`/`sounddone` are answered by the clip's
 * own length rather than by the sound card (#508).
 *
 * The original waits on speech through waveOut (`voicedone`, 0x44d8c0), i.e.
 * in real time, and so does play here; but a real-time wait is the one thing
 * that makes a slow machine cost passes, so speedrun time asks "has this line's
 * length of game time gone by" instead. The sound still plays; it just no
 * longer decides anything.
 */
export class TimedAudio implements AudioSink {
  /** the tick each channel's sound ends on — Infinity for a loop */
  private endsAt: Partial<Record<AudioChannel, number>> = {};

  constructor(
    readonly inner: AudioSink,
    private readonly now: () => number,
    private readonly nominal: () => boolean,
  ) {}

  play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle {
    const ms = (audio.samples.length / Math.max(1, audio.sampleRate)) * 1000;
    // in ticks, as Clock.sleep is and for its reason: in ms against a clock read
    // in whole ms, a clip ended a tick apart by where the ticks fell (#542)
    const start = ticksAt(this.now());
    const length = Math.max(1, ticksFor(ms));
    let end = opts?.loop ? Number.POSITIVE_INFINITY : start + length;
    // An overlapping play (a soundloop, a cricket, a V5 film effect) does not
    // take the channel, as WebAudioSink does not make it the channel's play
    if (!opts?.overlap) this.endsAt[channel] = end;
    const handle = this.inner.play(channel, audio, opts);
    let stopped = false;
    const nominal = this.nominal;
    // `currentsound()` asks the handle rather than the channel, so the handle
    // follows the same rule: under speedrun time it is over when its length of
    // game time has gone by, or when the next play on its channel replaced it
    //
    // "Replaced" compares END TICKS, as it compared end times before (#542): two
    // loops on one channel both end at Infinity and neither replaces the other.
    // Compared by which play it was, every loop read the other as its
    // replacement, called itself done, and was started again every tick — the
    // sinking's deck loop, 270 copies deep.
    // An overlapping play is never replaced: it only ends or is stopped.
    const over = (): boolean =>
      ticksAt(this.now()) >= end || (!opts?.overlap && this.endsAt[channel] !== end);
    return {
      get done(): boolean {
        return stopped || (nominal() ? over() : handle.done);
      },
      stop: (): void => {
        stopped = true;
        handle.stop();
      },
      place: handle.place ? (volume: number, pan: number) => handle.place?.(volume, pan) : undefined,
      setLoop: (on: boolean): void => {
        // off: over at the end of the time round it is in; on: never over
        const was = end;
        end = on ? Number.POSITIVE_INFINITY : start + Math.max(1, Math.ceil((ticksAt(this.now()) - start) / length)) * length;
        if (!opts?.overlap && this.endsAt[channel] === was) this.endsAt[channel] = end;
        handle.setLoop?.(on);
      },
    };
  }

  halt(channel: AudioChannel): void {
    this.endsAt[channel] = undefined;
    this.inner.halt(channel);
  }

  isDone(channel: AudioChannel): boolean {
    if (!this.nominal()) return this.inner.isDone(channel);
    const end = this.endsAt[channel];
    return end === undefined || ticksAt(this.now()) >= end;
  }

  setChannelVolume(channel: AudioChannel, volume: number): void {
    this.inner.setChannelVolume(channel, volume);
  }

  setSuspended(on: boolean): void {
    this.inner.setSuspended(on);
  }

  setMuted(on: boolean): void {
    this.inner.setMuted?.(on);
  }
}

export class NullAudioSink implements AudioSink {
  calls: RecordedPlay[] = [];
  /** last master gain set per channel — tests assert the volume plumbing */
  channelVolume: Record<AudioChannel, number> = { sound: 1, voice: 1, theme: 0.6 };
  /** the call holding each channel: what a halt or the next play ends */
  private holding: Partial<Record<AudioChannel, RecordedPlay>> = {};

  setChannelVolume(channel: AudioChannel, volume: number): void {
    this.channelVolume[channel] = Math.max(0, Math.min(1, volume));
  }

  /**
   * A channel carries one sound at a time unless the caller asked to overlap —
   * {@link WebAudioSink.play} halts the channel before it starts, which cuts
   * whatever was there. This sink models that, because a test sink that doesn't
   * cannot see the whole class of bug where one sound ends another: a line cut by
   * the next line, a bed cut by an effect that happens to share its channel. It
   * recorded a tidy list of plays in which nothing ever ended, and every question
   * about being cut short came back "no".
   */
  play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle {
    const call: RecordedPlay = {
      channel,
      seconds: audio.samples.length / audio.sampleRate,
      loop: !!opts?.loop,
      volume: opts?.volume ?? 1,
      pan: opts?.pan ?? 0,
      stopped: false,
      displaced: false,
    };
    if (!opts?.overlap) {
      this.endHolder(channel);
      this.holding[channel] = call;
    }
    this.calls.push(call);
    return {
      get done() {
        return !call.loop || call.stopped || call.displaced;
      },
      stop: () => (call.stopped = true),
      place: (volume, pan) => {
        call.volume = volume;
        call.pan = pan;
      },
      setLoop: (on) => {
        call.loop = on;
      },
    };
  }

  /** channels halted, in order — tests assert that a stop actually reached the
   *  sink (a looping play would otherwise outlive whatever started it) */
  halts: AudioChannel[] = [];
  halt(channel: AudioChannel): void {
    this.halts.push(channel);
    this.endHolder(channel);
  }

  /** the channel is being taken away from whoever holds it */
  private endHolder(channel: AudioChannel): void {
    const held = this.holding[channel];
    if (held && !held.stopped) held.displaced = true;
    delete this.holding[channel];
  }

  isDone(): boolean {
    return true;
  }

  /** whether the world is frozen — recorded, not acted on: this sink's plays
   *  are already instantaneous. */
  suspended = false;
  setSuspended(on: boolean): void {
    this.suspended = on;
  }

  /** recorded so a suite can assert the switch reached the sink */
  muted = false;
  setMuted(on: boolean): void {
    this.muted = on;
  }
}

/** browser sink; construct after a user gesture (AudioContext autoplay policy) */
export class WebAudioSink implements AudioSink {
  private readonly ctx: AudioContext;
  private readonly gains: Record<AudioChannel, GainNode>;
  private playing: Partial<Record<AudioChannel, { src: AudioBufferSourceNode; done: boolean }>> = {};

  /** true while the page is hidden or frozen; see {@link followPageLifecycle} */
  private pageHidden = false;
  private stopFollowing: (() => void) | null = null;

  constructor(ctx?: AudioContext) {
    this.ctx = ctx ?? new AudioContext();
    this.gains = {
      sound: this.ctx.createGain(),
      voice: this.ctx.createGain(),
      theme: this.ctx.createGain(),
    };
    this.gains.theme.gain.value = 0.6;
    for (const g of Object.values(this.gains)) g.connect(this.ctx.destination);
    this.followPageLifecycle();
  }

  /**
   * Go quiet when the page does.
   *
   * An AudioContext is not tied to the page's animation clock: the frame loop
   * stops the moment a tab is backgrounded, but a looping theme keeps playing —
   * on a phone, the music followed you out of the browser and went on over
   * whatever you did next, because nothing here ever suspended the context. It
   * survives navigation too, since a page swiped away goes into the back/forward
   * cache alive rather than being torn down.
   *
   * Suspending is the right lever rather than halting the channels: it freezes
   * the context clock, so nothing "ends" while away and the theme picks up mid-bar
   * on return, which is what coming back to a game that was merely paused should
   * sound like. Both signals are needed — `pagehide` is what iOS delivers when the
   * page is frozen, and `visibilitychange` covers a tab switch that never hides
   * the page.
   */
  private followPageLifecycle(): void {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const hide = (): void => {
      this.pageHidden = true;
      void this.ctx.suspend().catch(() => {});
    };
    const show = (): void => {
      this.pageHidden = false;
      // ...unless the game itself is frozen: coming back to a tab must not
      // start the music under a modal that is still up.
      if (!this.gameSuspended) void this.ctx.resume().catch(() => {});
    };
    const onVisibility = (): void => (document.hidden ? hide() : show());
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    this.stopFollowing = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }

  /** drop the page listeners and the context (a sink being replaced) */
  async dispose(): Promise<void> {
    this.stopFollowing?.();
    this.stopFollowing = null;
    for (const channel of Object.keys(this.playing) as AudioChannel[]) this.halt(channel);
    await this.ctx.close().catch(() => {});
  }

  /**
   * What the GAME asked for, kept apart from what is audible.
   *
   * The gain node carries the product of this and the mute, so a script writing
   * a volume while muted changes what unmuting will restore and nothing else.
   * Seeded with the same defaults the nodes are built with, theme included.
   */
  private wanted: Record<AudioChannel, number> = { sound: 1, voice: 1, theme: 0.6 };
  private muted = false;

  setChannelVolume(channel: AudioChannel, volume: number): void {
    this.wanted[channel] = Math.max(0, Math.min(1, volume));
    this.gains[channel].gain.value = this.muted ? 0 : this.wanted[channel];
  }

  setMuted(on: boolean): void {
    this.muted = on;
    for (const channel of Object.keys(this.gains) as AudioChannel[]) {
      this.gains[channel].gain.value = on ? 0 : this.wanted[channel];
    }
  }

  /**
   * The world is frozen (a host modal owns the screen). Suspending the context
   * is the same lever the page-hidden path takes, and for the same reason: it
   * stops the context clock, so nothing *ends* while the game is not running
   * and the theme picks up mid-bar. That is what the original does by accident
   * — see {@link AudioSink.setSuspended}.
   */
  private gameSuspended = false;
  setSuspended(on: boolean): void {
    this.gameSuspended = on;
    if (on) void this.ctx.suspend().catch(() => {});
    else if (!this.pageHidden) void this.ctx.resume().catch(() => {});
  }

  play(channel: AudioChannel, audio: DecodedAudio, opts?: PlayOpts): PlayHandle {
    if (!opts?.overlap) this.halt(channel);
    const channels = opts?.stereoGains?.length ?? 1;
    const buffer = this.ctx.createBuffer(channels, audio.samples.length, audio.sampleRate);
    for (let c = 0; c < channels; c++) {
      const samples = new Float32Array(audio.samples);
      const gain = opts?.stereoGains?.[c] ?? 1;
      if (gain !== 1) for (let i = 0; i < samples.length; i++) samples[i] *= gain;
      buffer.copyToChannel(samples, c);
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = !!opts?.loop;
    if (opts?.loop && opts.loopStart && opts.loopStart < buffer.duration) {
      src.loopStart = opts.loopStart;
      src.loopEnd = buffer.duration;
    }
    let head: AudioNode = src;
    // a play given a place at all gets both nodes, so it can be moved later
    const placed = opts?.volume !== undefined || opts?.pan !== undefined;
    let gain: GainNode | null = null;
    // the balance (PlayOpts.pan): one gain per ear into a stereo merger, as
    // TI.EXE's mixer scales the left and right halves (0x424b90) — a
    // StereoPannerNode's equal-power law is not what any of the engines does
    let ears: [GainNode, GainNode] | null = null;
    const setEars = (pan: number) => {
      const p = Math.max(-1, Math.min(1, pan));
      if (!ears) return;
      ears[0].gain.value = p > 0 ? 1 - p : 1;
      ears[1].gain.value = p < 0 ? 1 + p : 1;
    };
    if (placed || (opts?.volume !== undefined && opts.volume < 1)) {
      gain = this.ctx.createGain();
      gain.gain.value = Math.max(0, Math.min(1, opts?.volume ?? 1));
      head.connect(gain);
      head = gain;
    }
    if (placed || opts?.pan) {
      const merger = this.ctx.createChannelMerger(2);
      ears = [this.ctx.createGain(), this.ctx.createGain()];
      // a stereo source's ears are its own channels; a mono one feeds both
      const split = this.ctx.createChannelSplitter(2);
      head.connect(split);
      split.connect(ears[0], 0);
      split.connect(ears[1], channels > 1 ? 1 : 0);
      ears[0].connect(merger, 0, 0);
      ears[1].connect(merger, 0, 1);
      setEars(opts?.pan ?? 0);
      head = merger;
    }
    head.connect(this.gains[channel]);
    const entry = { src, done: false };
    src.onended = () => (entry.done = true);
    src.start();
    if (!opts?.overlap) this.playing[channel] = entry;
    // unblock a context the autoplay policy parked — but NOT one suspended
    // because the page is away or the world is frozen, or a sound started by
    // some timer that outlived the frame loop would wake the whole mix back up
    // in the background.
    if (!this.pageHidden && !this.gameSuspended && this.ctx.state === "suspended") void this.ctx.resume();
    return {
      get done() {
        return entry.done;
      },
      stop: () => {
        if (!entry.done) {
          try {
            src.stop();
          } catch {
            /* already stopped */
          }
          entry.done = true;
        }
      },
      place: (volume, pan) => {
        if (gain) gain.gain.value = Math.max(0, Math.min(1, volume));
        setEars(pan);
      },
      setLoop: (on) => {
        src.loop = on;
      },
    };
  }

  halt(channel: AudioChannel): void {
    const p = this.playing[channel];
    if (p && !p.done) {
      try {
        p.src.stop();
      } catch {
        /* already stopped */
      }
    }
    delete this.playing[channel];
  }

  isDone(channel: AudioChannel): boolean {
    const p = this.playing[channel];
    return !p || p.done;
  }
}

/** open audio banks + decoded-sound cache; resolves names across all banks */
export class AudioLibrary {
  private readonly banks = new Map<string, { file: DFContainerFile; bank: AudioBank }>();
  private readonly cache = new Map<string, DecodedAudio>();
  /** a bank has just been opened, with its one-shot sounds' names — the session's captions hook in here */
  onBankOpened?: (name: string, sounds: string[]) => void;

  openBank(name: string, data: Uint8Array): boolean {
    const key = name.toLowerCase();
    if (this.banks.has(key)) return true;
    try {
      const file = readContainerFile(data);
      const bank = readAudioBank(file);
      this.banks.set(key, { file, bank });
      this.onBankOpened?.(key, [...bank.singles.keys()]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A bank is named by the FILE it was opened from *and* by the track name
   * inside it, and the scripts use both.
   *
   * Measured over TAOOT's shipped banks: 27 of 92 disagree. Every `.11k` low-memory
   * song calls itself the `.trk` it stands in for (`sink1.11k` → "sink1.trk"),
   * the radio's three stations are all "bedrad1.trk", the three gossip banks are
   * all "gossip", and — the one that broke the ending — `pnarend.trk` and
   * `bnarend.trk` are both "narend.trk". So NAREND.STG's
   * `opentrackfile("pnarend.trk"); playnewtheme("narend.trk")` names the file to
   * open and the TRACK to play, and a lookup by file name alone finds nothing:
   * the closing narration played in silence, under whatever the sinking had
   * left running. Same for `closetrackfile("gossip")` (GANG.CST) and
   * `opentrackfile("sink0.11k"); playnewtheme("sink0.trk")` (BOOTFILE).
   */
  /** the FILE a bank or track name resolves to — TAOOT's three radio stations all call their track "bedrad1.trk" */
  bankOf(name: string): string | null {
    return this.find(name)?.key ?? null;
  }

  private find(name: string): { key: string; entry: { file: DFContainerFile; bank: AudioBank } } | null {
    const want = name.toLowerCase();
    const direct = this.banks.get(want);
    if (direct) return { key: want, entry: direct };
    for (const [key, entry] of this.banks) {
      if (entry.bank.trackName.toLowerCase() === want) return { key, entry };
    }
    return null;
  }

  /** the track name a bank calls itself, whichever of its two names is asked */
  trackNameOf(name: string): string | null {
    return this.find(name)?.entry.bank.trackName.toLowerCase() ?? null;
  }

  /** whether an open bank calls itself this, by its track name alone (DreamFactory 5's `themeexists`) */
  hasTrackName(name: string): boolean {
    const want = name.toLowerCase();
    for (const { bank } of this.banks.values()) if (bank.trackName.toLowerCase() === want) return true;
    return false;
  }

  /**
   * Told the one-shot names of every bank as it closes. DreamFactory 5 frees
   * each cricket playing one of them there (RedJack.exe 0x447250 calls
   * stopcricket for each sound of the closing bank), and the session sets this
   * for a v5 title only: TI.EXE keeps a cricket until a script stops it.
   */
  onSoundsClosed?: (names: string[]) => void;

  /** close by file name or track name; the file names actually dropped */
  closeBank(name: string): string[] {
    const want = name.toLowerCase();
    const dropped: string[] = [];
    const entry = this.banks.get(want);
    if (entry) {
      this.banks.delete(want);
      dropped.push(want);
      this.forget(want, entry.bank.trackName);
      this.onSoundsClosed?.([...entry.bank.singles.keys()]);
    } else {
      for (const [key, e] of this.banks) {
        if (e.bank.trackName.toLowerCase() !== want) continue;
        this.banks.delete(key);
        dropped.push(key);
        this.forget(key, e.bank.trackName);
        this.onSoundsClosed?.([...e.bank.singles.keys()]);
      }
    }
    return dropped;
  }

  /** drop a closed bank's decodes — an unloaded bank must go quiet, see sound() */
  private forget(bankKey: string, trackName: string): void {
    for (const k of this.cache.keys()) {
      if (k.startsWith(`${bankKey}|`)) this.cache.delete(k);
    }
    this.cache.delete(`theme:${trackName}`);
    this.loopLengths.delete(`lengths:${bankKey}`);
  }

  get bankNames(): string[] {
    return [...this.banks.keys()];
  }

  /** one-shot sound identifiers in a named bank (countsounds/indextosound) */
  soundNames(bankName: string): string[] {
    return [...(this.find(bankName)?.entry.bank.singles.keys() ?? [])];
  }

  /**
   * A sound's 1-based record number in a Dust bank: its place in the `.SND`'s
   * name table, one-shots first (readSndFileFrom numbers each chunk's
   * `containerLoc` so). 0 when the bank or the sound is not open.
   */
  soundRecordV1(bankName: string, sound: string): number {
    return this.find(bankName)?.entry.bank.singles.get(sound.toLowerCase())?.containerLoc ?? 0;
  }

  /**
   * Look up a one-shot in a bank's `singles` map: try the exact lowercased name
   * first (DreamFactory 5 banks such as My Disney Kitchen's store 1,126 of 1,374
   * identifiers with a literal `.wav` suffix, e.g. `click1.wav`), and fall back
   * to stripping a trailing `.wav` for earlier scripts that append `.wav` to
   * suffixless bank entries.
   */
  private static singleKey(bank: AudioBank, identifier: string): string | null {
    const exact = identifier.toLowerCase();
    if (bank.singles.has(exact)) return exact;
    if (exact.endsWith(".wav")) {
      const bare = exact.slice(0, -4);
      if (bank.singles.has(bare)) return bare;
    }
    return null;
  }

  /**
   * A DreamFactory 1 sound's channel PRIORITY, the dword at +0x39 of its
   * record: `bank index << 16 | record number`, renumbered at every
   * `opentrackfile` (0x407e50) — a bank opened later outranks, and within a
   * bank the later record. 0 when no open bank has the sound. The bank is the
   * first that has it, as {@link sound} finds it.
   */
  soundPriorityV1(identifier: string): number {
    let i = 0;
    for (const { bank } of this.banks.values()) {
      const key = AudioLibrary.singleKey(bank, identifier);
      if (key !== null) return (i << 16) | bank.singles.get(key)!.containerLoc;
      i++;
    }
    return 0;
  }

  /**
   * A DreamFactory 4 sound's channel priority, the record's +0 (TI.EXE; tl.exe
   * +0x39): its 1-based place among its file's sound records, set as the file is
   * read (TI.EXE 0x414ff6), with the file's place in the open list in the high
   * word, renumbered whenever the list changes (0x44dfb0; tl.exe 0x4148b3). 0
   * when no open bank has the sound.
   */
  soundPriorityV4(identifier: string): number {
    let i = 0;
    for (const { bank } of this.banks.values()) {
      const key = AudioLibrary.singleKey(bank, identifier);
      if (key !== null) {
        let r = 0;
        for (const name of bank.singles.keys()) {
          r++;
          if (name === key) return (i << 16) | r;
        }
      }
      i++;
    }
    return 0;
  }

  /** open banks that carry looping music (counttracks/indextotrack) */
  trackNames(): string[] {
    return [...this.banks.entries()].filter(([, b]) => b.bank.loopChunks.length).map(([k]) => k);
  }

  /**
   * A bank's loop table for the save writer: the records in table order
   * (container location + identifier) and the 1-based play order over them.
   * The save's playing/looping lists must mirror these record for record —
   * TI.EXE's post-load resume walks the bank's tables, not the save's counts
   * (see SavePatch.theme in df/savegame-patch.ts) — so the writer takes them from
   * the bank itself rather than inventing records.
   */
  loopTable(name: string): { chunks: { index: number; name: string }[]; order: number[] } | null {
    const found = this.find(name);
    if (!found) return null;
    const tables = readBankTables(found.entry.file);
    return {
      chunks: tables.loopRecords.map((r) => ({ index: r.containerLoc, name: r.identifier })),
      order: tables.loopOrder,
    };
  }

  /**
   * Find a one-shot sound by identifier in any OPEN bank.
   *
   * The cache is keyed by bank as well as by name, and that is the whole point:
   * keyed by name alone it would answer for banks that have been closed, and a decode
   * is not a licence to keep playing something the game has unloaded. Measured
   * at TAOOT's ending — the boat deck's `party1`..`party5` crowd murmurs are
   * positional crickets (makecricket) that nothing stops, and DECKBD2's closeset
   * closes the bank they come from, so they SHOULD fall silent when the ship is
   * left — and out of a name-only cache they would still be decoded, talking
   * over debris.mov and the closing narration.
   */
  /**
   * A one-shot's chunk as it is stored, header and all, by its exact name in any
   * open bank — what DreamFactory 5's `soundexists` and `soundticks` read
   * (RedJack.exe 0x448700, 0x448440).
   */
  soundChunk(identifier: string): Uint8Array | null {
    const key = identifier.toLowerCase();
    for (const { file, bank } of this.banks.values()) {
      const ref = bank.singles.get(key);
      if (ref) return file.containers[ref.containerLoc]?.data ?? null;
    }
    return null;
  }

  sound(identifier: string): DecodedAudio | null {
    for (const [bankKey, { file, bank }] of this.banks) {
      const key = AudioLibrary.singleKey(bank, identifier);
      if (key === null) continue;
      const ref = bank.singles.get(key)!;
      const ck = `${bankKey}|${key}`;
      const hit = this.cache.get(ck);
      if (hit) return hit;
      const audio = decodeAudioContainer(file.containers[ref.containerLoc].data);
      this.cache.set(ck, audio);
      return audio;
    }
    return null;
  }

  /**
   * Play a bank's loops in another order — DreamFactory 5's `themeorder`, whose
   * list is 1-based into the loop records as the stored order is. False when no
   * bank of that name is open or the list names none of its loops.
   */
  setThemeOrder(bankName: string, order: number[]): boolean {
    const hit = this.find(bankName);
    if (!hit) return false;
    const records = readBankTables(hit.entry.file).loopRecords;
    const chunks = order.map((o) => records[o - 1]?.containerLoc).filter((c): c is number => c !== undefined);
    if (!chunks.length) return false;
    hit.entry.bank.loopChunks = chunks;
    this.cache.delete(`theme:${hit.entry.bank.trackName}`);
    return true;
  }

  /**
   * The NAME of the loop chunk a v1 theme is on, `seconds` into it — the
   * order goes round to its start (DF.EXE links the last record to the first,
   * 0x406f1f) — or null when the bank has no named loops. What DF.EXE's
   * `currenttheme(1)` answers (0x429d2e: the playing record's +0x45).
   */
  themeChunkAt(bankName: string, seconds: number): string | null {
    const hit = this.find(bankName);
    const names = hit?.entry.bank.loopNames;
    if (!hit || !names?.length) return null;
    const key = `lengths:${hit.key}`;
    let lengths = this.loopLengths.get(key);
    if (!lengths) {
      lengths = hit.entry.bank.loopChunks.map((loc) => {
        const a = decodeAudioContainer(hit.entry.file.containers[loc].data);
        return a.samples.length / a.sampleRate;
      });
      this.loopLengths.set(key, lengths);
    }
    const total = lengths.reduce((a, b) => a + b, 0);
    if (Number.isNaN(total) || total <= 0) return names[0];
    let t = ((seconds % total) + total) % total;
    for (let i = 0; i < lengths.length; i++) {
      if (t < lengths[i]) return names[i];
      t -= lengths[i];
    }
    return names.at(-1) ?? null;
  }
  private readonly loopLengths = new Map<string, number[]>();

  /** concatenated loop-chunk music of a bank (for playtheme) */
  theme(bankName?: string): DecodedAudio | null {
    const candidates = bankName
      ? [this.find(bankName)?.entry].filter((x) => !!x)
      : [...this.banks.values()];
    for (const b of candidates) {
      if (!b?.bank.loopChunks.length) continue;
      const cacheKey = `theme:${b.bank.trackName}`;
      const hit = this.cache.get(cacheKey);
      if (hit) return hit;
      const parts = b.bank.loopChunks.map((loc) => decodeAudioContainer(b.file.containers[loc].data));
      // A bank's loop chunks are not all at one rate, and the concatenation can
      // only be played at one — so bring them all UP to the highest rather than
      // labelling the join with it and leaving the slower chunks to play at
      // double speed. TAOOT's bedrad1.trk, the bedsit radio, is the loud case: two of
      // its fifteen chunks are 11025 in English and NINE are in German, which
      // is why the German announcer was the one who sounded like a chipmunk.
      const rate = Math.max(...parts.map((p) => p.sampleRate));
      const resampled = parts.map((p) => resampleTo(p.samples, p.sampleRate, rate));
      const total = resampled.reduce((a, s) => a + s.length, 0);
      const samples = new Float32Array(total);
      let off = 0;
      for (const s of resampled) {
        samples.set(s, off);
        off += s.length;
      }
      const audio = { sampleRate: rate, samples };
      this.cache.set(cacheKey, audio);
      return audio;
    }
    return null;
  }
}
