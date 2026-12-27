#!/usr/bin/env node

import * as assert from "node:assert";
import * as releaseWasm from "../build/release.js";
import * as releaseInline from "../build/release-inline.js";
// @ts-expect-error: portable bundle has no TS declarations for direct import
import * as portableJs from "../dist/build/js/portable-bundle.js";

type StructuredDisassembly = ReturnType<typeof releaseWasm.disassembleStructured>;

interface DisassembleTarget {
  name: string;
  // biome-ignore lint/suspicious/noExplicitAny: WASM and portable modules have distinct generated TS types
  mod: any;
}

function encodeVarU32(value: number): number[] {
  if (value < 0x80) {
    return [value];
  }
  throw new Error(`Test helper only supports varU32 < 128, got ${value}`);
}

function buildProgramBlob(code: number[], instructionOffsets: number[], jumpTable: number[] = [], jumpItemLen = 0) {
  const out: number[] = [...encodeVarU32(jumpTable.length), jumpItemLen, ...encodeVarU32(code.length)];
  for (const target of jumpTable) {
    let v = target;
    for (let b = 0; b < jumpItemLen; b++) {
      out.push(v & 0xff);
      v >>>= 8;
    }
  }
  out.push(...code);
  const mask = new Array<number>(Math.ceil(code.length / 8)).fill(0);
  for (const off of instructionOffsets) {
    mask[off >> 3] |= 1 << (off & 7);
  }
  out.push(...mask);
  return out;
}

function wrapWithMetadata(metadata: number[], payload: number[]): number[] {
  return [...encodeVarU32(metadata.length), ...metadata, ...payload];
}

function wrapAsSpi(programBlob: number[], roData: number[] = [], rwData: number[] = []): number[] {
  const len = programBlob.length;
  return [
    roData.length & 0xff,
    (roData.length >> 8) & 0xff,
    (roData.length >> 16) & 0xff,
    rwData.length & 0xff,
    (rwData.length >> 8) & 0xff,
    (rwData.length >> 16) & 0xff,
    1,
    0, // heapPages = 1
    0x00,
    0x10,
    0x00, // stackSize = 4096
    ...roData,
    ...rwData,
    len & 0xff,
    (len >> 8) & 0xff,
    (len >> 16) & 0xff,
    (len >> 24) & 0xff,
    ...programBlob,
  ];
}

function runSuite({ name, mod }: DisassembleTarget): StructuredDisassembly {
  const { Arguments, HasMetadata, InputKind, disassembleStructured, getBlockGasCosts } = mod;

  // Verify Arguments enum exports
  assert.strictEqual(Arguments.Zero, 0, `${name}: Arguments.Zero`);
  assert.strictEqual(Arguments.OneImm, 1, `${name}: Arguments.OneImm`);
  assert.strictEqual(Arguments.TwoImm, 2, `${name}: Arguments.TwoImm`);
  assert.strictEqual(Arguments.OneOff, 3, `${name}: Arguments.OneOff`);
  assert.strictEqual(Arguments.OneRegOneImm, 4, `${name}: Arguments.OneRegOneImm`);
  assert.strictEqual(Arguments.OneRegOneExtImm, 5, `${name}: Arguments.OneRegOneExtImm`);
  assert.strictEqual(Arguments.OneRegTwoImm, 6, `${name}: Arguments.OneRegTwoImm`);
  assert.strictEqual(Arguments.OneRegOneImmOneOff, 7, `${name}: Arguments.OneRegOneImmOneOff`);
  assert.strictEqual(Arguments.TwoReg, 8, `${name}: Arguments.TwoReg`);
  assert.strictEqual(Arguments.TwoRegOneImm, 9, `${name}: Arguments.TwoRegOneImm`);
  assert.strictEqual(Arguments.TwoRegOneOff, 10, `${name}: Arguments.TwoRegOneOff`);
  assert.strictEqual(Arguments.TwoRegTwoImm, 11, `${name}: Arguments.TwoRegTwoImm`);
  assert.strictEqual(Arguments.ThreeReg, 12, `${name}: Arguments.ThreeReg`);

  // Build program exercising all 13 Arguments variants + 64-bit max extImm + unsigned address + negative offsets
  const code: number[] = [];
  const offsets: number[] = [];
  const pushInst = (...bytes: number[]) => {
    offsets.push(code.length);
    code.push(...bytes);
  };

  pushInst(1); // 0: FALLTHROUGH (Zero)
  pushInst(10, 0x05); // 1: ECALLI 5 (OneImm)
  pushInst(32, 0x04, 0x00, 0x00, 0xff, 0xfe, 0xff); // 3: STORE_IMM_U32 addr=0xfeff0000, val=-1 (TwoImm)
  pushInst(40, 0xf6); // 10: JUMP -10 -> targetPc=0 (OneOff)
  pushInst(51, 0x07, 0xfe); // 12: LOAD_IMM r7, -2 (OneRegOneImm)
  pushInst(20, 0x03, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff); // 15: LOAD_IMM_64 r3, 0xffffffffffffffff (OneRegOneExtImm)
  pushInst(73, 0x14, 0xf0, 0x02, 0x01); // 25: STORE_IMM_IND_U64 r4, -16, 0x0102 (OneRegTwoImm)
  pushInst(81, 0x12, 0xf9, 0xee); // 30: BRANCH_EQ_IMM r2, -7, -18 -> targetPc=12 (OneRegOneImmOneOff)
  pushInst(100, 0x52); // 34: MOVE_REG rD=2, rA=5 (TwoReg)
  pushInst(149, 0x94, 0xf8); // 36: ADD_IMM_64 rA=4, rB=9, -8 (TwoRegOneImm)
  pushInst(172, 0x83, 0xfb); // 39: BRANCH_LT_U rA=3, rB=8, -5 -> targetPc=34 (TwoRegOneOff)
  pushInst(180, 0x72, 0x02, 0x00, 0x01, 0xfc); // 42: LOAD_IMM_JUMP_IND rA=2, rB=7, 0x100, -4 (TwoRegTwoImm)
  pushInst(201, 0x61, 0x09); // 48: SUB_64 rD=9, rA=1, rB=6 (ThreeReg)
  pushInst(254); // 51: INVALID opcode 254 (Zero)
  pushInst(0); // 52: TRAP (Zero)

  const blob = buildProgramBlob(code, offsets, [12, 34, 48], 2);
  const res = disassembleStructured(blob, InputKind.Generic, HasMetadata.No);

  assert.ok(res.metadata instanceof Uint8Array, `${name}: metadata is Uint8Array`);
  assert.strictEqual(res.metadata.length, 0, `${name}: empty metadata`);
  assert.ok(res.code instanceof Uint8Array, `${name}: code is Uint8Array`);
  assert.deepStrictEqual(Array.from(res.code), code, `${name}: deblobbed code bytes`);
  assert.deepStrictEqual(Array.from(res.jumpTable), [12, 34, 48], `${name}: jumpTable`);
  assert.strictEqual(res.instructions.length, 15, `${name}: instruction count`);

  // Verify raw slice via code.subarray(pc, pc + length) covers every instruction seamlessly
  let covered = 0;
  for (const inst of res.instructions) {
    assert.strictEqual(inst.pc, covered, `${name}: contiguous pc`);
    const slice = res.code.subarray(inst.pc, inst.pc + inst.length);
    assert.strictEqual(slice[0], inst.opcode, `${name}: slice[0] === opcode`);
    covered += inst.length;
  }
  assert.strictEqual(covered, code.length, `${name}: full code coverage`);

  // Spot-check key semantic fields
  const storeImm = res.instructions[2];
  assert.strictEqual(storeImm.argKind, Arguments.TwoImm);
  assert.strictEqual(storeImm.imm >>> 0, 0xfeff0000, `${name}: unsigned address via >>> 0`);
  assert.strictEqual(storeImm.imm2, -1, `${name}: signed imm2`);

  const jump = res.instructions[3];
  assert.strictEqual(jump.offset, -10);
  assert.strictEqual(jump.targetPc, 0);

  const loadImm64 = res.instructions[5];
  assert.strictEqual(loadImm64.argKind, Arguments.OneRegOneExtImm);
  assert.strictEqual(loadImm64.regA, 3);
  assert.strictEqual(typeof loadImm64.extImm, "bigint", `${name}: extImm is bigint`);
  assert.strictEqual(loadImm64.extImm, 0xffff_ffff_ffff_ffffn, `${name}: full 64-bit extImm`);

  const moveReg = res.instructions[8];
  assert.strictEqual(moveReg.regA, 5, `${name}: TwoReg regA (source)`);
  assert.strictEqual(moveReg.regD, 2, `${name}: TwoReg regD (dest)`);

  const addImm = res.instructions[9];
  assert.strictEqual(addImm.regA, 4, `${name}: TwoRegOneImm regA`);
  assert.strictEqual(addImm.regB, 9, `${name}: TwoRegOneImm regB`);
  assert.strictEqual(addImm.imm, -8);

  const branchLt = res.instructions[10];
  assert.strictEqual(branchLt.regA, 3, `${name}: TwoRegOneOff regA (lhs)`);
  assert.strictEqual(branchLt.regB, 8, `${name}: TwoRegOneOff regB (rhs)`);
  assert.strictEqual(branchLt.offset, -5);
  assert.strictEqual(branchLt.targetPc, 34);

  const loadImmJumpInd = res.instructions[11];
  assert.strictEqual(loadImmJumpInd.regA, 2);
  assert.strictEqual(loadImmJumpInd.regB, 7);
  assert.strictEqual(loadImmJumpInd.imm, 0x100);
  assert.strictEqual(loadImmJumpInd.imm2, -4);

  const sub64 = res.instructions[12];
  assert.strictEqual(sub64.regA, 1);
  assert.strictEqual(sub64.regB, 6);
  assert.strictEqual(sub64.regD, 9);

  const invalid = res.instructions[13];
  assert.strictEqual(invalid.opcode, 254);
  assert.strictEqual(invalid.name, "INVALID");
  assert.strictEqual(invalid.argKind, Arguments.Zero);

  // Verify block gas types are bigint and match instruction counts
  assert.strictEqual(res.blocks.length, 6, `${name}: block count`);
  for (const block of res.blocks) {
    assert.strictEqual(typeof block.gas, "bigint", `${name}: block.gas is bigint`);
  }
  assert.strictEqual(res.blocks[5].instructionCount, 3, `${name}: last block has SUB_64 + INVALID + TRAP`);
  assert.strictEqual(res.blocks[5].gas, 3n, `${name}: last block gas`);

  // Verify SPI + HasMetadata.Yes
  const meta = [0x01, 0x02, 0x03];
  const spiWithMeta = wrapWithMetadata(meta, wrapAsSpi(blob, [0xaa], [0xbb]));
  const spiRes = disassembleStructured(spiWithMeta, InputKind.SPI, HasMetadata.Yes);
  assert.deepStrictEqual(Array.from(spiRes.metadata), meta, `${name}: SPI metadata`);
  assert.deepStrictEqual(Array.from(spiRes.code), code, `${name}: SPI code`);
  assert.strictEqual(spiRes.instructions.length, 15, `${name}: SPI instruction count`);

  // Verify empty program
  const emptyRes = disassembleStructured([0, 0, 0], InputKind.Generic, HasMetadata.No);
  assert.strictEqual(emptyRes.code.length, 0, `${name}: empty code`);
  assert.strictEqual(emptyRes.instructions.length, 0, `${name}: empty instructions`);
  assert.strictEqual(emptyRes.blocks.length, 0, `${name}: empty blocks`);

  // Verify truncated trailing bytes do not throw
  const truncRes = disassembleStructured(
    buildProgramBlob([20, 0x02, 0x11, 0x22], [0]),
    InputKind.Generic,
    HasMetadata.No,
  );
  assert.strictEqual(truncRes.instructions.length, 1);
  assert.strictEqual(truncRes.instructions[0].extImm, 0x2211n);

  // Verify backward offset wraparound and >24-byte skip gap parity across WASM & portable JS
  const wrapRes = disassembleStructured(buildProgramBlob([40, 0xfc], [0]), InputKind.Generic, HasMetadata.No);
  assert.strictEqual(wrapRes.instructions[0].offset, -4, `${name}: wrap offset`);
  assert.strictEqual(wrapRes.instructions[0].targetPc, 0xffff_fffc, `${name}: wrap targetPc`);

  const gapCode = new Array<number>(32).fill(0);
  gapCode[31] = 50; // JUMP_IND
  const gapRes = disassembleStructured(buildProgramBlob(gapCode, [0, 31]), InputKind.Generic, HasMetadata.No);
  assert.strictEqual(gapRes.blocks.length, 2, `${name}: gap blocks`);
  assert.strictEqual(gapRes.blocks[0].gas, 1n, `${name}: gap block 0 gas`);
  assert.strictEqual(gapRes.instructions[1].blockIndex, 1, `${name}: gap inst 1 blockIndex`);
  assert.strictEqual(gapRes.instructions[1].isBlockStart, false, `${name}: gap inst 1 isBlockStart`);

  // Verify getBlockGasCosts returns unpacked block gas matching structured blocks (Generic + SPI)
  const genericGasCosts = getBlockGasCosts(blob, InputKind.Generic, HasMetadata.No);
  const spiGasCosts = getBlockGasCosts(spiWithMeta, InputKind.SPI, HasMetadata.Yes);
  const expectedGasCosts = res.blocks.map((b: { pc: number; gas: bigint }) => ({ pc: b.pc, gas: b.gas }));
  assert.deepStrictEqual(
    genericGasCosts.map((c: { pc: number; gas: bigint }) => ({ pc: c.pc, gas: c.gas })),
    expectedGasCosts,
    `${name}: Generic getBlockGasCosts matches blocks`,
  );
  assert.deepStrictEqual(
    spiGasCosts.map((c: { pc: number; gas: bigint }) => ({ pc: c.pc, gas: c.gas })),
    expectedGasCosts,
    `${name}: SPI getBlockGasCosts matches blocks`,
  );

  console.log(`PASS: disassembleStructured (${name})`);
  return res;
}

const inlineMod = await releaseInline.instantiate();
const wasmOut = runSuite({ name: "release-wasm", mod: releaseWasm });
const inlineOut = runSuite({ name: "release-inline", mod: inlineMod });
const portableOut = runSuite({ name: "portable-js", mod: portableJs });

// Normalize class instances to plain objects so we assert 100% parity across WASM, inline WASM, and portable JS
const normalize = (p: StructuredDisassembly) => ({
  metadata: Array.from(p.metadata),
  code: Array.from(p.code),
  jumpTable: Array.from(p.jumpTable),
  instructions: p.instructions.map((i) => ({ ...i })),
  blocks: p.blocks.map((b) => ({ ...b })),
});

assert.deepStrictEqual(normalize(inlineOut), normalize(wasmOut), "inline WASM matches release WASM");
assert.deepStrictEqual(normalize(portableOut), normalize(wasmOut), "portable JS matches release WASM");
console.log("PASS: parity across release-wasm, release-inline, and portable-js");
