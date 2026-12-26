/**
 * Computed variable names in `global` / `local` / `dumpglobal` / `dumplocal` /
 * `permanent`, and stray-operator typos in expressions.
 *
 *   npx vitest run engine/tests/decl-computed-names.ts
 *
 * Read out of MDKitchen.exe (My Disney Kitchen, DreamFactory 5):
 * - 0x412970 (declare) and 0x412ac0 (drop) take a variable token literally only
 *   when the next token is neither an operator (8000..8014) nor `(` (0x410600).
 *   Otherwise the expression is evaluated (0x4106d0) and must yield a string
 *   (0x4105b0, error 0xe otherwise).
 * - A stray binary operator where an operand belongs — My Disney Kitchen's
 *   `MAC.shop` #52 has `if (-1 = = substring (View, "55"))` — raises error 0xe
 *   when execution reaches it (0x411250 -> 0x41ab12), so it costs only that
 *   statement and not the whole container.
 */
import { expect, test } from "vitest";
import { assembleScript, compileScript } from "@dreamfactory/engine/df/script-asm";
import type { Token } from "@dreamfactory/engine/df/script";
import { NullAudioSink } from "@dreamfactory/engine/runtime/audio";
import { ScriptError, ScriptInstance } from "@dreamfactory/engine/runtime/interp";
import { parseScript } from "@dreamfactory/engine/runtime/parser";
import { GameSession } from "@dreamfactory/engine/runtime/session";

function session(v5: boolean): GameSession {
  const s = new GameSession(() => null, new NullAudioSink());
  s.onLog = () => {};
  s.isV5 = v5;
  return s;
}

async function run(source: string, v5: boolean, s = session(v5), me = "oven", args: (number | string)[] = []) {
  const inst = s.instanceFrom(compileScript(source), "t")!;
  return (await s.interp.runHandler(inst, "go", args, { me, target: "" })).value;
}

const errorOf = (source: string, v5: boolean, s = session(v5), args: (number | string)[] = []) =>
  run(source, v5, s, "oven", args).then(
    () => null,
    (e: unknown) => (e instanceof ScriptError ? e.code : (e as Error).message),
  );

const body = (...lines: string[]) => ["code go ()", ...lines.map((l) => `\t${l}`), "endcode", ""].join("\n");

test("wrapped declaration lists survive loading and run with literal names", async () => {
  for (const v5 of [false, true]) {
    const s = session(v5);
    const source = body(
      "global (a, b)",
      "a = 2",
      "b = 3",
      "local (a, b)",
      "a = 7",
      "b = 9",
      "dumplocal (a, b)",
      "local total",
      "total = a + b",
      "dumpglobal (a, b)",
      "return (total)",
    );
    expect(await run(source, v5, s)).toBe(5);
    expect(s.interp.globals.has("a")).toBe(false);
    expect(s.interp.globals.has("b")).toBe(false);
  }
});

test("the older engines keep a single wrapped variable name literal", async () => {
  const s = session(false);
  await run(body("global (song)", 'song = "theme"', "global theme", "dumpglobal (song)"), false, s);
  expect(s.interp.globals.has("song")).toBe(false);
  expect(s.interp.globals.has("theme")).toBe(true);
});

test("an argument comma or a comma after the closing parenthesis does not wrap a declaration list", async () => {
  const s = session(true);
  const source = [
    "code mk (leftpart, rightpart)",
    "\treturn (leftpart @ rightpart)",
    "endcode",
    body('global (mk ("one", "two") @ "three"), also', 'global ("more"), lastone'),
  ].join("\n");
  await run(source, true, s);
  for (const name of ["onetwothree", "also", "more", "lastone"]) expect(s.interp.globals.has(name)).toBe(true);
});

test('`global "q" @ me` declares the computed global name at runtime', async () => {
  const s = session(true);
  await run(body(`global "q" @ me`), true, s, "micro");
  expect(s.interp.globals.has("qmicro")).toBe(true);
  expect(s.interp.globals.get("qmicro")).toBe(0);
});

test('`dumpglobal ("name")` and `dumpglobal "q" @ me` drop the computed global', async () => {
  const s = session(true);
  s.interp.globals.set("GAloop", 7);
  s.interp.globals.set("qmicro", 3);
  await run(body(`dumpglobal ("GAloop")`, `dumpglobal "q" @ me`), true, s, "micro");
  expect(s.interp.globals.has("GAloop")).toBe(false);
  expect(s.interp.globals.has("qmicro")).toBe(false);
});

test("`dumpglobal (oldtheme)` drops the global named by oldtheme's value, not oldtheme itself", async () => {
  const s = session(true);
  s.interp.globals.set("oldtheme", "pirate");
  s.interp.globals.set("pirate", 1);
  await run(body("dumpglobal (oldtheme)"), true, s);
  expect(s.interp.globals.has("pirate")).toBe(false);
  expect(s.interp.globals.get("oldtheme")).toBe("pirate");
});

test("0x410600 rule: bare var is literal, var + operator or var + `(` is evaluated", async () => {
  const s = session(true);
  const src = [
    "code mk (n)",
    '\treturn ("dyn" @ n)',
    "endcode",
    "code go ()",
    '\tlocal p',
    '\tp = "pre_"',
    "\tglobal plain, p @ me, mk (1)",
    "endcode",
    "",
  ].join("\n");
  const script = parseScript(assembleScript(src));
  const decl = script.codes.get("go")!.body[2];
  expect(decl.t).toBe("decl");
  if (decl.t === "decl") {
    expect(decl.names[0]).toBe("plain");
    expect(typeof decl.names[1]).toBe("object");
    expect(typeof decl.names[2]).toBe("object");
  }
  await run(src, true, s, "bowl");
  expect(s.interp.globals.has("plain")).toBe(true);
  expect(s.interp.globals.has("pre_bowl")).toBe(true);
  expect(s.interp.globals.has("dyn1")).toBe(true);
});

test("an array declaration `global arr [ 10 ]` still takes `arr` as a literal name", () => {
  const tokens = assembleScript(body("global arr lbrk 10 rbrk")).map((t) => {
    if (t.kind === "var" && t.name === "lbrk") return { kind: "op", id: 4033, name: "[" } as const;
    if (t.kind === "var" && t.name === "rbrk") return { kind: "op", id: 4034, name: "]" } as const;
    return t;
  });
  const script = parseScript(tokens);
  expect(script.codes.get("go")!.body[0]).toEqual({ t: "decl", kind: "global", names: ["arr"] });
});

test("a computed declaration name that is not a string raises error 0xe (0x4105b0), and stops the list", async () => {
  for (const v5 of [true, false]) {
    const s = session(v5);
    expect(await errorOf(body('global "first", 5, "second"'), v5, s)).toBe(0xe);
    expect(s.interp.globals.has("first")).toBe(true);
    expect(s.interp.globals.has("second")).toBe(false);
  }
});

test("computed names work for `local` and `dumplocal` in both v4 and v5, and `dumppermanent` clears permanents", async () => {
  for (const v5 of [true, false]) {
    const s = session(v5);
    // In v5, after dumplocal removes the local shadow `x`, reading `x` resolves
    // to the global `x` rather than re-creating a local `x = 0`.
    const res = await run(
      body(
        "global x",
        "x = 77",
        'local "x"',
        "x = 42",
        "local before",
        "before = x",
        'dumplocal ("x")',
        "return (before * 100 + x)",
      ),
      v5,
      s,
    );
    expect(res).toBe(4277);

    // dumppermanent (DF5 opcode 4031) removes the variable from both globals and permanents
    if (v5) {
      const toks: Token[] = [
        { kind: "op", id: 4001, name: "code" }, { kind: "var", name: "go" },
        { kind: "op", id: 4018, name: "(" }, { kind: "op", id: 4019, name: ")" },
        { kind: "break", indent: 1 },
        { kind: "op", id: 4030, name: "permanent" }, { kind: "str", value: "keep" },
        { kind: "break", indent: 1 },
        { kind: "op", id: 4031, name: "dumppermanent" },
        { kind: "op", id: 4018, name: "(" }, { kind: "str", value: "keep" }, { kind: "op", id: 4019, name: ")" },
        { kind: "break", indent: 0 },
        { kind: "op", id: 4004, name: "endcode" },
        { kind: "break", indent: 0 },
      ];
      const inst = new ScriptInstance("perm", parseScript(toks));
      await s.interp.runHandler(inst, "go", [], { me: "oven", target: "" });
      expect(s.interp.globals.has("keep")).toBe(false);
      expect(s.interp.permanents.has("keep")).toBe(false);
    }
  }
});

test("`dumpglobal` leaves a permanent alone, and `dumppermanent` leaves a plain global alone", async () => {
  // MDKitchen.exe keeps globals and permanents in separate blocks; each command
  // looks only in its own.
  const s = session(true);
  const decl = (id: number, name: string, value: string): Token[] => [
    { kind: "op", id, name }, { kind: "str", value }, { kind: "break", indent: 1 },
  ];
  const toks: Token[] = [
    { kind: "op", id: 4001, name: "code" }, { kind: "var", name: "go" },
    { kind: "op", id: 4018, name: "(" }, { kind: "op", id: 4019, name: ")" },
    { kind: "break", indent: 1 },
    ...decl(4030, "permanent", "Keep"),
    ...decl(4002, "global", "plain"),
    ...decl(4029, "dumpglobal", "keep"),
    ...decl(4031, "dumppermanent", "plain"),
    { kind: "op", id: 4004, name: "endcode" },
    { kind: "break", indent: 0 },
  ];
  await s.interp.runHandler(new ScriptInstance("perm", parseScript(toks)), "go", [], { me: "oven", target: "" });
  expect(s.interp.globals.has("keep")).toBe(true);
  expect(s.interp.permanents.has("keep")).toBe(true);
  expect(s.interp.globals.has("plain")).toBe(true);
});

test("stray operator typo (`if (-1 = = …)`) keeps the container and raises 0xe only when reached", async () => {
  // MAC.shop #52's exact shape: a typo inside one branch, with more branches
  // and later handlers in the same script container.
  const src = [
    "code FrostsScaleSet (s)",
    "\tif (550 = s)",
    '\t\tif (-1 = = 1)',
    "\t\t\treturn (1)",
    "\t\tendif",
    "\t\treturn (2)",
    "\telse",
    "\t\treturn (3)",
    "\tendif",
    "endcode",
    "",
    "code After ()",
    "\treturn (99)",
    "endcode",
    "",
  ].join("\n");
  const script = parseScript(assembleScript(src));
  expect([...script.codes.keys()]).toEqual(["frostsscaleset", "after"]);

  for (const v5 of [true, false]) {
    const s = session(v5);
    const inst = new ScriptInstance("t", script);
    // the other branch and the later handler run untouched
    expect((await s.interp.runHandler(inst, "FrostsScaleSet", [100], { me: "t", target: "" })).value).toBe(3);
    expect((await s.interp.runHandler(inst, "After", [], { me: "t", target: "" })).value).toBe(99);
    // reaching the typo raises 0xe (MDKitchen.exe 0x411250 -> 0x41ab12)
    await expect(s.interp.runHandler(inst, "FrostsScaleSet", [550], { me: "t", target: "" })).rejects.toMatchObject({
      code: 0xe,
    });
  }
});

test("a handler missing `()` keeps the container and raises error 2 only when called", async () => {
  // foodsources.shop #83: `code knifeback` without `()` ahead of `whereishome ()`
  const src = [
    "code knifeback",
    "\treturn (1)",
    "endcode",
    "",
    "code whereishome ()",
    '\treturn ("shelf7")',
    "endcode",
    "",
  ].join("\n");
  const script = parseScript(assembleScript(src));
  expect([...script.codes.keys()]).toEqual(["knifeback", "whereishome"]);

  for (const v5 of [true, false]) {
    const s = session(v5);
    const inst = new ScriptInstance("t", script);
    expect((await s.interp.runHandler(inst, "whereishome", [], { me: "t", target: "" })).value).toBe("shelf7");
    await expect(s.interp.runHandler(inst, "knifeback", [], { me: "t", target: "" })).rejects.toMatchObject({
      code: 2,
    });
  }
});

test("a stray operator at statement start is still a parse error", () => {
  expect(() => parseScript(assembleScript("= 1\n"))).toThrow("unexpected operator");
});
