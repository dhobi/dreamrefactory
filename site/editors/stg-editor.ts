/**
 * Stage Editor (stages.html) — the fifth of the browser editors over the DF
 * library, for the screens that are not rooms: load a .STG "stage" (upload,
 * drag-and-drop, or pick one from the dev server's gamefiles manifest) — the UI
 * band (MAIN.STG), the inventory (INVEN1/2.STG), the deck plan (MAP.STG), a
 * mini-game board (BLKJACK.STG) — take it apart into its flats, each flat's
 * full-screen art and its clickable regions, the scripts and the palette, edit
 * what is editable, and export the repacked file.
 *
 * Editable: every flat's name, every region's name and rectangle, and any flat's
 * art via PNG round-trip. Reading is the same code path the game uses
 * (readStgFile/readStgRegions/decodeFrame); writing is the patches in
 * engine/src/df/stg.ts plus encodeFrame/writeContainerFile, so an untouched load
 * exports the file it read (see taoot/tests/auto/stg-editor.ts).
 */
import { FrameBuffer, decodeFrame, encodeFrame, indexedToRGBA, paletteToRGBA } from "@dreamfactory/engine/df/image";
import { decodeFrameV5, frameSizeV5, isKeyFrameV5, isV5Frame, paletteV5 } from "@dreamfactory/engine/df/image-v5";
import { byExtension, chosenSource, encodingOf, filesIn, listSources, V5_READ_ONLY, isV5File } from "./sources";
import { DEFAULT_ENCODING, type DfEncoding } from "@dreamfactory/engine/df/text";
import {
  $,
  appendScripts,
  artSizes,
  EditLog,
  exportContainerFile,
  fillSwatches,
  indexPixels,
  installEditorPage,
  readImage,
  regionRow,
  savePng,
  serverNote,
  serverRow,
  wireFileOpen,
  wirePngImport,
} from "./editor-kit";
import { t, formatNumber } from "@dreamfactory/chrome/locales";
import {
  FLAT_NAME_FIELD,
  REGION_NAME_FIELD,
  StgFile,
  StgRegion,
  decodeTiledV5,
  isV5Tile,
  patchFlatName,
  patchRegionName,
  patchRegionRect,
  readStgFile,
  readStgRegions,
} from "@dreamfactory/engine/df/stg";


const landing = $("landing");
const editor = $("editor");
const statusEl = $("status");
const dirtyEl = $("dirty");

// --- editor state -----------------------------------------------------------

interface FlatImage {
  pixels: Uint8Array;
  width: number;
  height: number;
  /** byte offset of this container's Z layer, or -1 — kept so a PNG import can
   *  carry it over unchanged (flats do not normally have one) */
  zOffset: number;
  /** a v5 flat's own palette (a STEP carries one); a v1/v4 flat uses the stage's */
  palette?: Uint8ClampedArray;
  /** a v5 tiled flat's joined true-colour RGBA (each tile carries its own palette) */
  rgba?: Uint8ClampedArray;
}

let stg: StgFile | null = null;
/** the code page the chosen tree's text is in — what a script's player-facing strings decode with */
let encoding: DfEncoding = DEFAULT_ENCODING;
let fileName = "stage.stg";
let palette: Uint8ClampedArray = new Uint8ClampedArray(1024);
/** decoded flat art by frame container location */
const imageCache = new Map<number, FlatImage>();
/** the selected flat's regions, parsed once and edited in place */
let regions: StgRegion[] = [];
/** human-readable notes of every edit, shown next to the export button */
const edits = new EditLog(dirtyEl);
let flatIdx = 0;
/** the region row the pointer is on, highlighted in the overlay */
let hoveredRegion = -1;
let showRegions = true;

function log(text: string): void {
  statusEl.textContent = text;
}

const flat = () => stg!.flats[flatIdx];

// --- loading ----------------------------------------------------------------

/** a DreamFactory 5 file, open read-only (see `isV5File`) */
let readOnly = false;

function loadStg(bytes: Uint8Array, name: string): void {
  let parsed: StgFile;
  try {
    parsed = readStgFile(bytes);
  } catch (e) {
    log(t("common.notReadable", { ext: ".stg", message: (e as Error).message }));
    return;
  }
  stg = parsed;
  fileName = name;
  // and the export button says which extension it will WRITE, which is the one
  // this file came in as: a v1 `.flt`/`.prp` round-trips as itself
  $("exportBtn").textContent = t("stages.export", { ext: /\.[a-z0-9]+$/i.exec(name)?.[0]?.toLowerCase() ?? "" });
  palette = paletteToRGBA(parsed.paletteRaw, 256);
  imageCache.clear();
  edits.clear();
  // a v5 file reads but cannot be written yet (sources.ts)
  readOnly = isV5File(bytes);
  dirtyEl.textContent = readOnly ? V5_READ_ONLY : "";
  // a button that refuses when pressed is worse than one that says so first
  ($("exportBtn") as HTMLButtonElement).disabled = readOnly;
  flatIdx = 0;
  hoveredRegion = -1;

  landing.style.display = "none";
  editor.style.display = "flex";
  $("fileName").textContent = name;
  log("");
  buildFlatSelect();
  refresh();
}

wireFileOpen(async (f) => loadStg(new Uint8Array(await f.arrayBuffer()), f.name));

/** dev-server mode: offer every .stg in the gamefiles manifest */
async function initServerStages(): Promise<void> {
  // Only the chosen EDITION's copies: an install with six of them holds six
  // `bedsit1.set`, and listing all six lists the same room six times under
  // names that cannot be told apart. The edition row at the top of the page is
  // what chooses, and it is the same choice the game reads (taoot/src/editions.ts).
  const source = chosenSource(await listSources());
  if (!source) return; // production / no dev server: upload only
  encoding = encodingOf(source);
  // `.flt` as well: DreamFactory 1's name for a stage. Its container-0 header IS
  // at different offsets, and both the reader and the patches take their tables
  // from the file's own version tag (`C0_BY_VERSION`, `FLAT_BY_VERSION`), so an
  // edit lands on the byte the name came out of. Dust ships 20 of them.
  const stages = filesIn(source, byExtension(".stg", ".flt", ".stag"));
  if (!stages.length) return;
  const wrap = $("serverStages");
  serverNote(wrap, t("common.pickFromGamefiles"));
  serverRow(wrap, {
    source,
    files: stages,
    rowClass: "stages",
    buttonClass: "stage",
    log,
    open: (bytes, f) => loadStg(bytes, f.base),
  });
}
const serverListed = initServerStages();

$("closeBtn").addEventListener("click", () => {
  if (!edits.mayDiscard()) return;
  stg = null;
  edits.clear();
  imageCache.clear();
  editor.style.display = "none";
  landing.style.display = "block";
});

// --- flat art ---------------------------------------------------------------

/**
 * Decode a flat's image — over the flat before it in the table.
 *
 * A flat can be a DELTA that keeps the pixels of the one drawn before it: an
 * animated stage plays its flats in order, and the game decodes each over the
 * screen it is on (StageController.flatImage). Decoded onto a blank buffer, a
 * delta shows only what it changed and the rest is palette index 0 — white on
 * the v5 stage of #441, black on Timelapse. The table order is the play order,
 * so seeding from the previous flat is what the game shows; a flat that writes
 * every pixel comes out the same whatever it was seeded with, and a v5 one that
 * says it does (isKeyFrameV5) is not seeded at all.
 */
function imageAt(loc: number): FlatImage | null {
  if (!stg) return null;
  let img = imageCache.get(loc) ?? null;
  if (!img) {
    const data = stg.file.containers[loc]?.data;
    if (!data) return null;
    try {
      if (stg.version === 5 && isV5Tile(data)) {
        const owner = stg.flats.find((f) => f.locationFrame === loc);
        const tiled = decodeTiledV5(stg.file, data, owner?.width ?? stg.screen.width, owner?.height ?? stg.screen.height);
        img = {
          pixels: new Uint8Array(0),
          width: tiled.width,
          height: tiled.height,
          zOffset: -1,
          rgba: tiled.rgba,
        };
        imageCache.set(loc, img);
        return img;
      }
      const fb = new FrameBuffer();
      const v5 = isV5Frame(data);
      const under = v5 && isKeyFrameV5(data) ? null : previousImage(loc, data, v5);
      if (under && !under.rgba) {
        fb.ensure(under.width, under.height);
        fb.pixels.set(under.pixels);
      }
      const d = v5 ? decodeFrameV5(data, fb) : decodeFrame(data, fb);
      img = {
        pixels: fb.pixels.slice(0, d.width * d.height),
        width: d.width,
        height: d.height,
        zOffset: d.zOffset,
        ...(v5 ? { palette: paletteV5(data) } : {}),
      };
    } catch {
      return null;
    }
    imageCache.set(loc, img);
  }
  return img;
}

/**
 * The picture a flat's art is drawn over: the flat before it, if that is the
 * same size. The size is the art's own header's, not the flat record's — on the
 * delta flats of #441 the record says 253×399 for a 640×480 picture.
 */
function previousImage(loc: number, data: Uint8Array, v5: boolean): FlatImage | null {
  const flats = stg?.flats ?? [];
  const i = flats.findIndex((f) => f.locationFrame === loc);
  if (i < 1) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = v5 ? frameSizeV5(data) : { width: view.getInt16(2, true), height: view.getInt16(0, true) };
  const under = imageAt(flats[i - 1].locationFrame);
  return under?.width === size.width && under.height === size.height ? under : null;
}

function imageToCanvas(img: FlatImage, canvas: HTMLCanvasElement): void {
  canvas.width = Math.max(1, img.width);
  canvas.height = Math.max(1, img.height);
  const ctx = canvas.getContext("2d")!;
  if (!img.width || !img.height) return;
  const data = ctx.createImageData(img.width, img.height);
  if (img.rgba) data.data.set(img.rgba);
  else indexedToRGBA(img.pixels, img.width, img.height, img.palette ?? palette, data.data);
  ctx.putImageData(data, 0, 0);
}

// --- preview ----------------------------------------------------------------

function renderPreview(): void {
  if (!stg) return;
  const canvas = $<HTMLCanvasElement>("preview");
  const f = flat();
  const img = f ? imageAt(f.locationFrame) : null;
  if (img) imageToCanvas(img, canvas);
  else {
    canvas.width = stg.screen.width;
    canvas.height = stg.screen.height;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (!f) {
    $("previewInfo").innerHTML = t("stages.noFlats");
    drawOverlay();
    return;
  }
  let art = t("stages.previewNoImage");
  if (img) {
    const z = img.zOffset >= 0 ? t("stages.previewZLayer") : "";
    art =
      t("stages.previewImage", {
        w: img.width,
        h: img.height,
        bytes: formatNumber(stg.file.containers[f.locationFrame]?.data.length ?? 0),
      }) + z;
  }
  $("previewInfo").innerHTML =
    t("stages.previewFlat", { name: f.name, loc: f.locationFrame }) +
    art +
    t("stages.previewScript", {
      script: f.locationScript,
      logic: f.locationClickLogic,
      cond: f.condition,
      w: f.width,
      h: f.height,
    }) +
    `<br>${t("counts.clickableRegions", { n: regions.length })}`;
  drawOverlay();
}

/** the flat's clickable regions, over the picture */
function drawOverlay(): void {
  const preview = $<HTMLCanvasElement>("preview");
  const canvas = $<HTMLCanvasElement>("overlay");
  canvas.width = preview.width;
  canvas.height = preview.height;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!showRegions) return;
  ctx.font = '9px "Courier New", monospace';
  ctx.textBaseline = "top";
  regions.forEach((r, i) => {
    const w = r.right - r.left;
    const h = r.bottom - r.top;
    ctx.strokeStyle = i === hoveredRegion ? "#e4f0fc" : "#60c0f0";
    ctx.lineWidth = 1;
    ctx.strokeRect(r.left + 0.5, r.top + 0.5, w, h);
    const label = r.name || `#${i}`;
    ctx.fillStyle = "rgba(0,6,15,0.78)";
    ctx.fillRect(r.left + 1, r.top + 1, ctx.measureText(label).width + 4, 11);
    ctx.fillStyle = i === hoveredRegion ? "#e4f0fc" : "#b4d8f0";
    ctx.fillText(label, r.left + 3, r.top + 2);
  });
}

$("regionBtn").addEventListener("click", () => {
  showRegions = !showRegions;
  $("regionBtn").classList.toggle("on", showRegions);
  drawOverlay();
});
$("regionBtn").classList.add("on");

// --- rendering --------------------------------------------------------------

function refresh(): void {
  if (!stg) return;
  const f = flat();
  regions = f ? readStgRegions(stg.file.containers[f.locationClickLogic]?.data ?? new Uint8Array(0), stg.version) : [];
  buildFileBar();
  buildFlatFields();
  buildRegions();
  buildScripts();
  buildPalette();
  renderPreview();
}

function buildFileBar(): void {
  const s = stg!;
  const withArt = s.flats.filter((f) => f.locationFrame).length;
  $("fileStats").textContent =
    `${t("counts.containers", { n: s.file.containers.length })} · ` +
    `${t("counts.flats", { n: s.flats.length })} ` +
    t("counts.withArt", { n: withArt });
}

function buildFlatSelect(): void {
  const sel = $<HTMLSelectElement>("flatSel");
  sel.replaceChildren();
  stg!.flats.forEach((f, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = `${i} ${f.name || "(unnamed)"}`;
    sel.appendChild(o);
  });
  sel.value = String(flatIdx);
  sel.onchange = () => {
    flatIdx = Number(sel.value);
    hoveredRegion = -1;
    refresh();
  };
}

function buildFlatFields(): void {
  const f = flat();
  const name = $<HTMLInputElement>("flatName");
  name.value = f?.name ?? "";
  name.maxLength = FLAT_NAME_FIELD;
  name.title =
    t("stages.flatNameTitle", { max: FLAT_NAME_FIELD });
  name.onchange = () => {
    if (!f || name.value === f.name) return;
    const stored = patchFlatName(stg!, flatIdx, name.value);
    name.value = stored;
    name.classList.add("edited");
    edits.mark(t("stages.flatNameEdit", { i: flatIdx, name: stored }));
    log(
      t("stages.flatRenamed", { i: flatIdx, name: stored }),
    );
    buildFlatSelect();
    renderPreview();
  };
  // the SIZE THIS FILE DECLARES, not a default: an STG header carries it (v4 at
  // 0x28, v1 at 0x1c — `StgFile.screen`), and it is 640×480 on Timelapse where the
  // engine's own default is 512×384. The old constant put Titanic's numbers in a
  // sentence sitting directly above this file's own record saying otherwise.
  $("stageInfo").innerHTML = t("stages.stageInfo", {
    loc: stg?.mainScriptLocation ?? 0,
    w: stg?.screen.width ?? 0,
    h: stg?.screen.height ?? 0,
  });
}

function buildRegions(): void {
  const wrap = $("regions");
  wrap.replaceChildren();
  const f = flat();
  let info = "";
  if (f) {
    info =
      t("stages.regionsIn", { n: regions.length, name: f.name }) +
      (f.locationClickLogic ? t("stages.regionsLogic", { loc: f.locationClickLogic }) : "") +
      t("stages.regionsRects");
  }
  $("regionsInfo").textContent = info;
  if (!regions.length) {
    const empty = document.createElement("span");
    empty.className = "dim";
    empty.textContent = f?.locationClickLogic
      ? t("stages.noRegionsInLogic")
      : t("stages.noClickLogic");
    wrap.appendChild(empty);
    return;
  }

  regions.forEach((r, i) => {
    const row = regionRow(i, (h) => {
      hoveredRegion = h;
      drawOverlay();
    });

    const name = document.createElement("input");
    name.type = "text";
    name.className = "ident";
    name.value = r.name;
    name.maxLength = REGION_NAME_FIELD;
    name.title = t("stages.regionNameTitle", { max: REGION_NAME_FIELD });
    name.onchange = () => {
      if (!f || name.value === r.name) return;
      const stored = patchRegionName(stg!, f, r, name.value);
      name.value = stored;
      name.classList.add("edited");
      edits.mark(`region ${i} name → ${stored}`);
      buildScripts();
      drawOverlay();
    };
    row.appendChild(name);

    const meta = document.createElement("span");
    meta.className = "meta grow";
    const showSize = (): void => {
      meta.textContent =
        `${Math.max(0, r.right - r.left)}×${Math.max(0, r.bottom - r.top)}px · script @${r.script}`;
    };
    showSize();

    const fields: Record<string, HTMLInputElement> = {};
    for (const [key, label, value] of [
      ["left", "x", r.left],
      ["top", "y", r.top],
      ["right", "→x", r.right],
      ["bottom", "→y", r.bottom],
    ] as const) {
      const wrapper = document.createElement("label");
      wrapper.className = "meta";
      wrapper.textContent = label + " ";
      const input = document.createElement("input");
      input.type = "number";
      input.className = "num";
      input.step = "1";
      input.value = String(value);
      fields[key] = input;
      input.onchange = () => {
        if (!f) return;
        patchRegionRect(stg!, f, r, {
          top: Number(fields.top.value) || 0,
          left: Number(fields.left.value) || 0,
          bottom: Number(fields.bottom.value) || 0,
          right: Number(fields.right.value) || 0,
        });
        input.classList.add("edited");
        edits.mark(`region ${r.name || i} → ${r.left},${r.top}–${r.right},${r.bottom}`);
        showSize();
        drawOverlay();
      };
      wrapper.appendChild(input);
      row.appendChild(wrapper);
    }

    row.appendChild(meta);

    wrap.appendChild(row);
  });
}

function buildScripts(): void {
  const wrap = $("scripts");
  wrap.replaceChildren();
  const s = stg!;
  const f = flat();
  const entries: { label: string; loc: number }[] = [
    { label: t("stages.mainScriptLabel"), loc: s.mainScriptLocation },
  ];
  for (const other of s.flats) {
    if (other.locationScript) {
      entries.push({ label: t("stages.flatScriptLabel", { name: other.name }), loc: other.locationScript });
    }
  }
  for (const r of regions) {
    if (r.script) {
      entries.push({ label: `region “${r.name}” (${f?.name ?? flatIdx})`, loc: r.script });
    }
  }
  appendScripts(wrap, entries, s.file.containers, encoding);
}

function buildPalette(): void {
  fillSwatches($("palette"), palette);
  $("paletteInfo").textContent =
    t("stages.paletteInfo");
}

// --- PNG round trip ---------------------------------------------------------

const baseName = (): string => fileName.replace(/\.stg$/i, "").toLowerCase();

$("pngExportBtn").addEventListener("click", () => {
  const f = flat();
  const img = f ? imageAt(f.locationFrame) : null;
  if (!img) return;
  const c = document.createElement("canvas");
  imageToCanvas(img, c);
  savePng(c, `${baseName()}.${f.name || flatIdx}.png`);
});

wirePngImport((file) => {
  void importPng(file);
});

/**
 * Replace a flat's art with an image file: pixels are matched to the stage's
 * palette (nearest RGB over all 256 entries — a flat, unlike a room view, uses
 * the whole table) and re-encoded self-contained, which is what the codec needs
 * anyway since nothing delta-codes against a flat.
 */
async function importPng(file: File): Promise<void> {
  const f = flat();
  if (!stg || !f) return;
  const old = imageAt(f.locationFrame);
  const img = await readImage(file, log);
  if (!img) return;
  const pixels = indexPixels(img, palette);

  const container = stg.file.containers[f.locationFrame];
  const sameSize = old?.width === img.width && old.height === img.height;
  const zBlock = sameSize && old.zOffset >= 0 ? container.data.subarray(old.zOffset) : undefined;
  const data = encodeFrame(pixels, img.width, img.height, zBlock);
  stg.file.containers[f.locationFrame] = { id: container.id, data };
  // every flat after it may be drawn over it
  imageCache.clear();
  edits.mark(t("stages.artEdit", { loc: f.locationFrame, file: file.name }));
  log(
    t("stages.artReplaced", {
      name: f.name,
      ...artSizes(file, img, data, container.data),
    }) +
      (old && !sameSize
        ? t("stages.artSizeWarn", {
            w: old.width,
            h: old.height,
            sw: stg?.screen.width ?? 0,
            sh: stg?.screen.height ?? 0,
          })
        : ""),
  );
  renderPreview();
}

// --- export -----------------------------------------------------------------

$("exportBtn").addEventListener("click", () => {
  if (!stg) return;
  if (readOnly) {
    log(V5_READ_ONLY);
    return;
  }
  // sanity: the export must read back as a stage
  exportContainerFile(stg.file, readStgFile, fileName, edits.notes, log);
});

void installEditorPage();
await serverListed;
