import { toNum, toStr } from "../interp";
import { calcTurn, degDiff, degMask, degToSimple, simpleToDeg } from "../maze";
import { packPoint, pointX, pointY } from "../point";
import { BuiltinCtx } from "./context";
import { overrideOnV5 } from "./command-rules";

/**
 * DreamFactory 5's room commands: the camera, the exits, the walk and the
 * angle arithmetic every RedJack room's main script is written in. They act on
 * the open room ({@link GameSession.maze}) and answer 0 without one — the same
 * as the commands of a set that is not open.
 *
 * The angles are 2²⁴ths of a turn; see engine/src/runtime/maze.ts.
 */
export function registerMazeBuiltins(ctx: BuiltinCtx): void {
  const { session, r } = ctx;
  const maze = () => session.maze;

  r("simpletodeg", (_i, [d]) => simpleToDeg(toNum(d ?? 0)));
  r("degtosimple", (_i, [d]) => degToSimple(toNum(d ?? 0)));
  r("degmask", (_i, [d]) => degMask(toNum(d ?? 0)));
  r("degdiff", (_i, [a, b]) => degDiff(toNum(a ?? 0), toNum(b ?? 0)));
  r("calcturn", (_i, [cur, target, step]) => calcTurn(toNum(cur ?? 0), toNum(target ?? 0), toNum(step ?? 0)));

  // camerapitch () / camerapitch (p), camerafov () / camerafov (f)
  r("camerapitch", (_i, [p]) => {
    const m = maze();
    if (!m) return 0;
    if (p === undefined) return m.pitch;
    m.setPitch(toNum(p));
  });
  r("camerafov", (_i, [f]) => {
    const m = maze();
    if (!m) return 0;
    if (f === undefined) return m.fov;
    m.setFov(toNum(f));
  });

  r("countexits", (_i, [scene]) => maze()?.exits(toStr(scene ?? "")).length ?? 0);
  r("indextoexit", (_i, [scene, i, what]) =>
    maze()?.exitField(toStr(scene ?? ""), toNum(i ?? 0), toNum(what ?? 1)) ?? 0,
  );
  r("nearexit", (_i, [scene, deg]) => maze()?.nearExit(toStr(scene ?? ""), toNum(deg ?? 0)) ?? 0);
  r("nodescroll", (_i, [head, pitch, fov, step]) => {
    const m = maze();
    if (!m) return 0;
    return m.nodeScroll(toNum(head ?? 0), toNum(pitch ?? 0), toNum(fov ?? 0), toNum(step ?? 0)) ? 1 : 0;
  });
  r("launchexit", async (_i, [scene, i]) => {
    await maze()?.launchExit(toStr(scene ?? ""), toNum(i ?? 0));
  });

  // pointinquad (name, point): is the point inside that quad as it is drawn now?
  r("pointinquad", (_i, [name, pt]) => {
    const m = maze();
    const n = toStr(name ?? "").toLowerCase();
    const q = m?.sett.quads.find((x) => x.name.toLowerCase() === n);
    if (!m || !q) return 0;
    const p = toNum(pt ?? 0);
    return m.quadAt(pointX(p), pointY(p), m.size.width, m.size.height) === q ? 1 : 0;
  });

  // nodequality (depth, detail, filter): the renderer's quality. Only the detail
  // is honoured — see MazeRuntime.detail
  r("nodequality", (_i, [, detail]) => {
    const m = maze();
    if (m && detail !== undefined) {
      const d = toNum(detail);
      if (d !== m.detail) {
        m.detail = d;
        m.onChange();
      }
    }
    return 0;
  });
  // the debugging hook a shift-click opens the script editor with
  r("quadscript", () => 0);

  // sysparam (n): the engine's own settings. v5 put it at 16026, which is v4's
  // `propspeed`, and the decoder does not know which engine a script is for —
  // so a v5 game's `propspeed (7)` lands here (see DF5_OPCODES). Jump table in
  // MDKitchen.exe 0x4174b0..0x417608: 1 = 64 (loop slots), 2/3 = 16, 4 = 200
  // (prop limit, `glPropLimit`), 7 = pointer button, 8/9 = desktop width/height
  // (0x410450 -> GetSystemMetrics SM_CXSCREEN / SM_CYSCREEN: 640x480 here),
  // 10 = screen depth (`doublebuffer`, builtins/df5.ts, 32 until asked), 11 = 0.
  const sysparam = (n: number): number => {
    switch (n) {
      case 1: return 64;
      case 2:
      case 3: return 16;
      case 4: return 200;
      case 7: return session.pointerButton;
      case 8: return 640;
      case 9: return 480;
      case 10: return session.screenDepth;
      default: return 0;
    }
  };
  r("sysparam", (_i, [n]) => sysparam(toNum(n ?? 0)));
  // roadahead (scene, view): v4 asks the set's transitions (scene.ts); a v5
  // room answers the film ahead of a scene's view
  overrideOnV5(session, ctx.interp, "roadahead", () => (_i, args) =>
    maze()?.roadAhead(toStr(args[0] ?? ""), toStr(args[1] ?? "")) ?? 0,
  );
  // cameraxyz (axis) and scenexyz (scene, axis): a v5 room's camera and places
  // are points in its own units (engine/src/df/sett.ts), which the scripts put
  // props on and turn them to — `propxyz (me, scenexyz ("scene10", 1), …)`,
  // `calcdeg (propxyz (me, 1), propxyz (me, 2), cameraxyz (1), cameraxyz (2))`
  const axisOf = (pt: { x: number; y: number; z: number }, axis: number): number => {
    switch (axis) {
      case 1: return pt.x;
      case 2: return pt.y;
      case 3: return pt.z;
      case 4: return packPoint(pt.x, pt.y);
      default: return 0;
    }
  };
  for (const name of ["cameraxyz", "playerxyz"]) {
    overrideOnV5(session, ctx.interp, name, (v4) => (i, args, call, frame) => {
      const cam = maze()?.camera();
      return cam ? axisOf(cam, toNum(args[0] ?? 1)) : v4(i, args, call, frame);
    });
  }
  overrideOnV5(session, ctx.interp, "scenexyz", (v4) => (i, args, call, frame) => {
    const m = maze();
    if (!m) return v4(i, args, call, frame);
    const n = toStr(args[0] ?? "");
    const at = m.findNode(n) ?? m.findScene(n);
    return at ? axisOf(at, toNum(args[1] ?? 1)) : 0;
  });
  overrideOnV5(session, ctx.interp, "propspeed", () => (_i, args) => sysparam(toNum(args[0] ?? 0)));
}
