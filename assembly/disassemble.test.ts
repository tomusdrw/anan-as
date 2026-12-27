import { DisassembledBlock } from "./api-types";
import { Arguments, disassemble, disassembleStructured, getBlockGasCosts, HasMetadata, InputKind } from "./api-utils";
import { encodeVarU32 } from "./codec";
import { Assert, Test, test } from "./test";

function assertBlock(
  assert: Assert,
  block: DisassembledBlock,
  index: u32,
  pc: u32,
  endPc: u32,
  instructionCount: u32,
  gas: u64,
): void {
  const prefix = `b${index}`;
  assert.isEqual(block.index, index, `${prefix}.index`);
  assert.isEqual(block.pc, pc, `${prefix}.pc`);
  assert.isEqual(block.endPc, endPc, `${prefix}.endPc`);
  assert.isEqual(block.instructionCount, instructionCount, `${prefix}.count`);
  assert.isEqual(block.gas, gas, `${prefix}.gas`);
}

/** Build a Generic PVM blob from code bytes, instruction start offsets, and optional jump table. */
function buildProgramBlob(code: u8[], instructionOffsets: u32[], jumpTable: u32[] = [], jumpItemLen: u8 = 0): u8[] {
  const out: u8[] = [];
  const jtLenBytes = encodeVarU32(u64(jumpTable.length));
  for (let i = 0; i < jtLenBytes.length; i++) {
    out.push(jtLenBytes[i]);
  }
  out.push(jumpItemLen);

  const codeLenBytes = encodeVarU32(u64(code.length));
  for (let i = 0; i < codeLenBytes.length; i++) {
    out.push(codeLenBytes[i]);
  }

  for (let i = 0; i < jumpTable.length; i++) {
    let val = jumpTable[i];
    for (let b: u8 = 0; b < jumpItemLen; b++) {
      out.push(u8(val & 0xff));
      val >>= 8;
    }
  }

  for (let i = 0; i < code.length; i++) {
    out.push(code[i]);
  }

  const maskLen = i32((code.length + 7) / 8);
  const mask = new Array<u8>(maskLen);
  for (let i = 0; i < maskLen; i++) {
    mask[i] = 0;
  }
  for (let i = 0; i < instructionOffsets.length; i++) {
    const off = instructionOffsets[i];
    mask[off >> 3] |= u8(u32(1) << (off & 7));
  }
  for (let i = 0; i < maskLen; i++) {
    out.push(mask[i]);
  }
  return out;
}

function wrapWithMetadata(metadata: u8[], payload: u8[]): u8[] {
  const out: u8[] = [];
  const metaLen = encodeVarU32(u64(metadata.length));
  for (let i = 0; i < metaLen.length; i++) {
    out.push(metaLen[i]);
  }
  for (let i = 0; i < metadata.length; i++) {
    out.push(metadata[i]);
  }
  for (let i = 0; i < payload.length; i++) {
    out.push(payload[i]);
  }
  return out;
}

function wrapAsSpi(programBlob: u8[], roData: u8[] = [], rwData: u8[] = []): u8[] {
  const out: u8[] = [];
  // roLength (u24)
  out.push(u8(roData.length & 0xff));
  out.push(u8((roData.length >> 8) & 0xff));
  out.push(u8((roData.length >> 16) & 0xff));
  // rwLength (u24)
  out.push(u8(rwData.length & 0xff));
  out.push(u8((rwData.length >> 8) & 0xff));
  out.push(u8((rwData.length >> 16) & 0xff));
  // heapPages (u16) = 1
  out.push(1);
  out.push(0);
  // stackSize (u24) = 0x1000
  out.push(0x00);
  out.push(0x10);
  out.push(0x00);
  // roMem, rwMem
  for (let i = 0; i < roData.length; i++) out.push(roData[i]);
  for (let i = 0; i < rwData.length; i++) out.push(rwData[i]);
  // codeLength (u32)
  const len = u32(programBlob.length);
  out.push(u8(len & 0xff));
  out.push(u8((len >> 8) & 0xff));
  out.push(u8((len >> 16) & 0xff));
  out.push(u8((len >> 24) & 0xff));
  // code blob
  for (let i = 0; i < programBlob.length; i++) out.push(programBlob[i]);
  return out;
}

export const TESTS: Test[] = [
  test("should decode all 13 Arguments variants with exact semantics", () => {
    const code: u8[] = [];
    const offsets: u32[] = [];

    // 0: Zero -> FALLTHROUGH (1)
    offsets.push(u32(code.length));
    code.push(1);

    // 1: OneImm -> ECALLI (10), imm = 42
    offsets.push(u32(code.length));
    code.push(10);
    code.push(42);

    // 3: TwoImm -> STORE_IMM_U32 (32), lX=2 (0x02), imm=0x1234 (0x34, 0x12), imm2=-5 (0xfb)
    offsets.push(u32(code.length));
    code.push(32);
    code.push(0x02);
    code.push(0x34);
    code.push(0x12);
    code.push(0xfb);

    // 8: OneOff -> JUMP (40), offset = -8 (0xf8) -> targetPc = 0
    offsets.push(u32(code.length));
    code.push(40);
    code.push(0xf8);

    // 10: OneRegOneImm -> LOAD_IMM (51), regA=7 (low), imm=-1 (0xff)
    offsets.push(u32(code.length));
    code.push(51);
    code.push(0x07);
    code.push(0xff);

    // 13: OneRegOneExtImm -> LOAD_IMM_64 (20), regA=3, extImm=0xdead_beef_cafe_babe
    offsets.push(u32(code.length));
    code.push(20);
    code.push(0x03);
    code.push(0xbe);
    code.push(0xba);
    code.push(0xfe);
    code.push(0xca);
    code.push(0xef);
    code.push(0xbe);
    code.push(0xad);
    code.push(0xde);

    // 23: OneRegTwoImm -> STORE_IMM_IND_U64 (73), regA=4 (low), lX=1 (high=1 -> 0x14), imm=-16 (0xf0), imm2=0x0102
    offsets.push(u32(code.length));
    code.push(73);
    code.push(0x14);
    code.push(0xf0);
    code.push(0x02);
    code.push(0x01);

    // 28: OneRegOneImmOneOff -> BRANCH_EQ_IMM (81), regA=2 (low), lX=1 (high=1 -> 0x12), imm=-7 (0xf9), offset=-18 (0xee) -> targetPc=10
    offsets.push(u32(code.length));
    code.push(81);
    code.push(0x12);
    code.push(0xf9);
    code.push(0xee);

    // 32: TwoReg -> MOVE_REG (100), byte=0x52 -> regD=2 (low, dest), regA=5 (high, src)
    offsets.push(u32(code.length));
    code.push(100);
    code.push(0x52);

    // 34: TwoRegOneImm -> ADD_IMM_64 (149), byte=0x94 -> regA=4 (low, dest), regB=9 (high, src), imm=-8 (0xf8)
    offsets.push(u32(code.length));
    code.push(149);
    code.push(0x94);
    code.push(0xf8);

    // 37: TwoRegOneOff -> BRANCH_LT_U (172), byte=0x83 -> regA=3 (low, lhs), regB=8 (high, rhs), offset=-5 (0xfb) -> targetPc=32
    offsets.push(u32(code.length));
    code.push(172);
    code.push(0x83);
    code.push(0xfb);

    // 40: TwoRegTwoImm -> LOAD_IMM_JUMP_IND (180), byte0=0x72 -> regA=2 (low), regB=7 (high), byte1=0x02 (lX=2), imm=0x0100, imm2=-4 (0xfc)
    offsets.push(u32(code.length));
    code.push(180);
    code.push(0x72);
    code.push(0x02);
    code.push(0x00);
    code.push(0x01);
    code.push(0xfc);

    // 46: ThreeReg -> SUB_64 (201), byte0=0x61 -> regA=1 (low, lhs), regB=6 (high, rhs), byte1=0x09 -> regD=9 (dest)
    offsets.push(u32(code.length));
    code.push(201);
    code.push(0x61);
    code.push(0x09);

    // 49: Zero -> TRAP (0)
    offsets.push(u32(code.length));
    code.push(0);

    const blob = buildProgramBlob(code, offsets, [10, 32, 46], 2);
    const res = disassembleStructured(blob, InputKind.Generic, HasMetadata.No);

    const assert = new Assert();
    assert.isEqual(res.metadata.length, 0, "empty metadata");
    assert.isEqual(res.code.length, code.length, "code length");
    assert.isArrayEqual<u32>(res.jumpTable, [10, 32, 46], "jumpTable");
    assert.isEqual(res.instructions.length, 14, "instruction count");

    // 0: FALLTHROUGH (Zero)
    const i0 = res.instructions[0];
    assert.isEqual(i0.pc, 0, "i0.pc");
    assert.isEqual(i0.length, 1, "i0.length");
    assert.isEqual(i0.opcode, 1, "i0.opcode");
    assert.isEqual(i0.name, "FALLTHROUGH", "i0.name");
    assert.isEqual(i0.argKind, Arguments.Zero, "i0.argKind");
    assert.isEqual(i0.isTerminating, true, "i0.isTerminating");
    assert.isEqual(i0.blockIndex, 0, "i0.blockIndex");
    assert.isEqual(i0.isBlockStart, true, "i0.isBlockStart");

    // 1: ECALLI (OneImm)
    const i1 = res.instructions[1];
    assert.isEqual(i1.pc, 1, "i1.pc");
    assert.isEqual(i1.length, 2, "i1.length");
    assert.isEqual(i1.name, "ECALLI", "i1.name");
    assert.isEqual(i1.argKind, Arguments.OneImm, "i1.argKind");
    assert.isEqual(i1.imm, 42, "i1.imm");
    assert.isEqual(i1.blockIndex, 1, "i1.blockIndex");
    assert.isEqual(i1.isBlockStart, true, "i1.isBlockStart");

    // 2: STORE_IMM_U32 (TwoImm)
    const i2 = res.instructions[2];
    assert.isEqual(i2.pc, 3, "i2.pc");
    assert.isEqual(i2.length, 5, "i2.length");
    assert.isEqual(i2.name, "STORE_IMM_U32", "i2.name");
    assert.isEqual(i2.argKind, Arguments.TwoImm, "i2.argKind");
    assert.isEqual(i2.imm, 0x1234, "i2.imm");
    assert.isEqual(i2.imm2, -5, "i2.imm2");
    assert.isEqual(i2.blockIndex, 1, "i2.blockIndex");
    assert.isEqual(i2.isBlockStart, false, "i2.isBlockStart");

    // 3: JUMP (OneOff, negative offset)
    const i3 = res.instructions[3];
    assert.isEqual(i3.pc, 8, "i3.pc");
    assert.isEqual(i3.length, 2, "i3.length");
    assert.isEqual(i3.name, "JUMP", "i3.name");
    assert.isEqual(i3.argKind, Arguments.OneOff, "i3.argKind");
    assert.isEqual(i3.offset, -8, "i3.offset");
    assert.isEqual(i3.targetPc, 0, "i3.targetPc");
    assert.isEqual(i3.isTerminating, true, "i3.isTerminating");
    assert.isEqual(i3.blockIndex, 1, "i3.blockIndex");

    // 4: LOAD_IMM (OneRegOneImm)
    const i4 = res.instructions[4];
    assert.isEqual(i4.pc, 10, "i4.pc");
    assert.isEqual(i4.length, 3, "i4.length");
    assert.isEqual(i4.name, "LOAD_IMM", "i4.name");
    assert.isEqual(i4.argKind, Arguments.OneRegOneImm, "i4.argKind");
    assert.isEqual(i4.regA, 7, "i4.regA");
    assert.isEqual(i4.imm, -1, "i4.imm");
    assert.isEqual(i4.blockIndex, 2, "i4.blockIndex");
    assert.isEqual(i4.isBlockStart, true, "i4.isBlockStart");

    // 5: LOAD_IMM_64 (OneRegOneExtImm)
    const i5 = res.instructions[5];
    assert.isEqual(i5.pc, 13, "i5.pc");
    assert.isEqual(i5.length, 10, "i5.length");
    assert.isEqual(i5.name, "LOAD_IMM_64", "i5.name");
    assert.isEqual(i5.argKind, Arguments.OneRegOneExtImm, "i5.argKind");
    assert.isEqual(i5.regA, 3, "i5.regA");
    assert.isEqual(i5.extImm, u64(0xdead_beef_cafe_babe), "i5.extImm");

    // 6: STORE_IMM_IND_U64 (OneRegTwoImm)
    const i6 = res.instructions[6];
    assert.isEqual(i6.pc, 23, "i6.pc");
    assert.isEqual(i6.length, 5, "i6.length");
    assert.isEqual(i6.name, "STORE_IMM_IND_U64", "i6.name");
    assert.isEqual(i6.argKind, Arguments.OneRegTwoImm, "i6.argKind");
    assert.isEqual(i6.regA, 4, "i6.regA");
    assert.isEqual(i6.imm, -16, "i6.imm");
    assert.isEqual(i6.imm2, 0x0102, "i6.imm2");

    // 7: BRANCH_EQ_IMM (OneRegOneImmOneOff)
    const i7 = res.instructions[7];
    assert.isEqual(i7.pc, 28, "i7.pc");
    assert.isEqual(i7.length, 4, "i7.length");
    assert.isEqual(i7.name, "BRANCH_EQ_IMM", "i7.name");
    assert.isEqual(i7.argKind, Arguments.OneRegOneImmOneOff, "i7.argKind");
    assert.isEqual(i7.regA, 2, "i7.regA");
    assert.isEqual(i7.imm, -7, "i7.imm");
    assert.isEqual(i7.offset, -18, "i7.offset");
    assert.isEqual(i7.targetPc, 10, "i7.targetPc");
    assert.isEqual(i7.isTerminating, true, "i7.isTerminating");

    // 8: MOVE_REG (TwoReg)
    const i8 = res.instructions[8];
    assert.isEqual(i8.pc, 32, "i8.pc");
    assert.isEqual(i8.length, 2, "i8.length");
    assert.isEqual(i8.name, "MOVE_REG", "i8.name");
    assert.isEqual(i8.argKind, Arguments.TwoReg, "i8.argKind");
    assert.isEqual(i8.regA, 5, "i8.regA (source)");
    assert.isEqual(i8.regD, 2, "i8.regD (dest)");
    assert.isEqual(i8.blockIndex, 3, "i8.blockIndex");
    assert.isEqual(i8.isBlockStart, true, "i8.isBlockStart");

    // 9: ADD_IMM_64 (TwoRegOneImm)
    const i9 = res.instructions[9];
    assert.isEqual(i9.pc, 34, "i9.pc");
    assert.isEqual(i9.length, 3, "i9.length");
    assert.isEqual(i9.name, "ADD_IMM_64", "i9.name");
    assert.isEqual(i9.argKind, Arguments.TwoRegOneImm, "i9.argKind");
    assert.isEqual(i9.regA, 4, "i9.regA (r_A, dest)");
    assert.isEqual(i9.regB, 9, "i9.regB (r_B, src)");
    assert.isEqual(i9.imm, -8, "i9.imm");

    // 10: BRANCH_LT_U (TwoRegOneOff)
    const i10 = res.instructions[10];
    assert.isEqual(i10.pc, 37, "i10.pc");
    assert.isEqual(i10.length, 3, "i10.length");
    assert.isEqual(i10.name, "BRANCH_LT_U", "i10.name");
    assert.isEqual(i10.argKind, Arguments.TwoRegOneOff, "i10.argKind");
    assert.isEqual(i10.regA, 3, "i10.regA (lhs)");
    assert.isEqual(i10.regB, 8, "i10.regB (rhs)");
    assert.isEqual(i10.offset, -5, "i10.offset");
    assert.isEqual(i10.targetPc, 32, "i10.targetPc");

    // 11: LOAD_IMM_JUMP_IND (TwoRegTwoImm)
    const i11 = res.instructions[11];
    assert.isEqual(i11.pc, 40, "i11.pc");
    assert.isEqual(i11.length, 6, "i11.length");
    assert.isEqual(i11.name, "LOAD_IMM_JUMP_IND", "i11.name");
    assert.isEqual(i11.argKind, Arguments.TwoRegTwoImm, "i11.argKind");
    assert.isEqual(i11.regA, 2, "i11.regA");
    assert.isEqual(i11.regB, 7, "i11.regB");
    assert.isEqual(i11.imm, 0x0100, "i11.imm");
    assert.isEqual(i11.imm2, -4, "i11.imm2");
    assert.isEqual(i11.blockIndex, 4, "i11.blockIndex");
    assert.isEqual(i11.isBlockStart, true, "i11.isBlockStart");

    // 12: SUB_64 (ThreeReg)
    const i12 = res.instructions[12];
    assert.isEqual(i12.pc, 46, "i12.pc");
    assert.isEqual(i12.length, 3, "i12.length");
    assert.isEqual(i12.name, "SUB_64", "i12.name");
    assert.isEqual(i12.argKind, Arguments.ThreeReg, "i12.argKind");
    assert.isEqual(i12.regA, 1, "i12.regA (lhs)");
    assert.isEqual(i12.regB, 6, "i12.regB (rhs)");
    assert.isEqual(i12.regD, 9, "i12.regD (dest)");
    assert.isEqual(i12.blockIndex, 5, "i12.blockIndex");
    assert.isEqual(i12.isBlockStart, true, "i12.isBlockStart");

    // 13: TRAP (Zero)
    const i13 = res.instructions[13];
    assert.isEqual(i13.pc, 49, "i13.pc");
    assert.isEqual(i13.length, 1, "i13.length");
    assert.isEqual(i13.name, "TRAP", "i13.name");
    assert.isEqual(i13.blockIndex, 5, "i13.blockIndex");
    assert.isEqual(i13.isBlockStart, false, "i13.isBlockStart");

    // Basic blocks verification
    assert.isEqual(res.blocks.length, 6, "blocks count");
    assertBlock(assert, res.blocks[0], 0, 0, 1, 1, u64(1));
    assertBlock(assert, res.blocks[1], 1, 1, 10, 3, u64(3));
    assertBlock(assert, res.blocks[2], 2, 10, 32, 4, u64(4));
    assertBlock(assert, res.blocks[3], 3, 32, 40, 3, u64(3));
    assertBlock(assert, res.blocks[4], 4, 40, 46, 1, u64(1));
    assertBlock(assert, res.blocks[5], 5, 46, 50, 2, u64(2));

    return assert;
  }),

  test("should clamp register indices > 12 to 12", () => {
    // MOVE_REG (100) with 0xfe -> regA=12, regD=12; SUB_64 (201) with [0xfe, 0x0d] -> regA=12, regB=12, regD=12
    const blob = buildProgramBlob([100, 0xfe, 201, 0xfe, 0x0d], [0, 2]);
    const res = disassembleStructured(blob, InputKind.Generic, HasMetadata.No);

    const assert = new Assert();
    assert.isEqual(res.instructions.length, 2, "count");
    assert.isEqual(res.instructions[0].regA, 12, "move regA clamped");
    assert.isEqual(res.instructions[0].regD, 12, "move regD clamped");
    assert.isEqual(res.instructions[1].regA, 12, "sub regA clamped");
    assert.isEqual(res.instructions[1].regB, 12, "sub regB clamped");
    assert.isEqual(res.instructions[1].regD, 12, "sub regD clamped");
    return assert;
  }),

  test("should handle Generic and SPI with and without metadata", () => {
    const progBlob = buildProgramBlob([200, 0x87, 0x09], [0]); // ADD_64 r7, r8 -> r9
    const meta: u8[] = [0xde, 0xad, 0xbe, 0xef];

    const genericWithMeta = wrapWithMetadata(meta, progBlob);
    const spiNoMeta = wrapAsSpi(progBlob, [0xab, 0xcd], [0x12, 0x34]);
    const spiWithMeta = wrapWithMetadata(meta, spiNoMeta);

    const r1 = disassembleStructured(genericWithMeta, InputKind.Generic, HasMetadata.Yes);
    const r2 = disassembleStructured(spiNoMeta, InputKind.SPI, HasMetadata.No);
    const r3 = disassembleStructured(spiWithMeta, InputKind.SPI, HasMetadata.Yes);

    const assert = new Assert();
    assert.isEqual(r1.metadata.length, 4, "r1 meta len");
    assert.isEqual(r1.metadata[0], 0xde, "r1 meta[0]");
    assert.isEqual(r1.metadata[3], 0xef, "r1 meta[3]");
    assert.isEqual(r1.instructions.length, 1, "r1 inst count");
    assert.isEqual(r1.instructions[0].name, "ADD_64", "r1 name");
    assert.isEqual(r1.instructions[0].regA, 7, "r1 regA");
    assert.isEqual(r1.instructions[0].regB, 8, "r1 regB");
    assert.isEqual(r1.instructions[0].regD, 9, "r1 regD");

    assert.isEqual(r2.metadata.length, 0, "r2 meta len");
    assert.isEqual(r2.instructions.length, 1, "r2 inst count");
    assert.isEqual(r2.instructions[0].name, "ADD_64", "r2 name");
    assert.isEqual(r2.instructions[0].regA, 7, "r2 regA");

    assert.isEqual(r3.metadata.length, 4, "r3 meta len");
    assert.isEqual(r3.metadata[1], 0xad, "r3 meta[1]");
    assert.isEqual(r3.instructions.length, 1, "r3 inst count");
    assert.isEqual(r3.instructions[0].name, "ADD_64", "r3 name");
    assert.isEqual(r3.instructions[0].regD, 9, "r3 regD");

    // Existing text disassemble stays working for SPI + metadata
    const text = disassemble(spiWithMeta, InputKind.SPI, HasMetadata.Yes);
    assert.isEqual(text.includes("0xdeadbeef"), true, "text has metadata");
    assert.isEqual(text.includes("ADD_64"), true, "text has ADD_64");
    return assert;
  }),

  test("should handle empty code, unknown opcodes, and truncated trailing bytes", () => {
    const assert = new Assert();

    // 1. Empty code
    const emptyBlob: u8[] = [0, 0, 0];
    const emptyRes = disassembleStructured(emptyBlob, InputKind.Generic, HasMetadata.No);
    assert.isEqual(emptyRes.code.length, 0, "empty code");
    assert.isEqual(emptyRes.instructions.length, 0, "empty instructions");
    assert.isEqual(emptyRes.blocks.length, 0, "empty blocks");
    assert.isEqual(emptyRes.jumpTable.length, 0, "empty jumpTable");
    assert.isEqual(getBlockGasCosts(emptyBlob, InputKind.Generic, HasMetadata.No).length, 0, "empty gas costs");

    // 2. Unknown opcodes (2 in gap, 255 >= INSTRUCTIONS.length) followed by TRAP (0)
    const unknownBlob = buildProgramBlob([2, 255, 0], [0, 1, 2]);
    const unknownRes = disassembleStructured(unknownBlob, InputKind.Generic, HasMetadata.No);
    assert.isEqual(unknownRes.instructions.length, 3, "unknown count");
    assert.isEqual(unknownRes.instructions[0].opcode, 2, "u0 opcode");
    assert.isEqual(unknownRes.instructions[0].name, "INVALID", "u0 name");
    assert.isEqual(unknownRes.instructions[0].argKind, Arguments.Zero, "u0 argKind");
    assert.isEqual(unknownRes.instructions[1].opcode, 255, "u1 opcode");
    assert.isEqual(unknownRes.instructions[1].name, "INVALID", "u1 name");
    assert.isEqual(unknownRes.instructions[2].name, "TRAP", "u2 name");

    // 3. Truncated LOAD_IMM_64 (only 3 arg bytes instead of 9)
    const truncExt = buildProgramBlob([20, 0x05, 0xaa, 0xbb], [0]);
    const truncExtRes = disassembleStructured(truncExt, InputKind.Generic, HasMetadata.No);
    assert.isEqual(truncExtRes.instructions.length, 1, "truncExt count");
    assert.isEqual(truncExtRes.instructions[0].length, 4, "truncExt length");
    assert.isEqual(truncExtRes.instructions[0].regA, 5, "truncExt regA");
    assert.isEqual(truncExtRes.instructions[0].extImm, u64(0xbbaa), "truncExt zero-padded extImm");

    // 4. Truncated TwoImm claiming lX=4 with 0 remaining bytes
    const truncTwoImm = buildProgramBlob([30, 0x04], [0]);
    const truncTwoImmRes = disassembleStructured(truncTwoImm, InputKind.Generic, HasMetadata.No);
    assert.isEqual(truncTwoImmRes.instructions.length, 1, "truncTwoImm count");
    assert.isEqual(truncTwoImmRes.instructions[0].length, 2, "truncTwoImm length");
    assert.isEqual(truncTwoImmRes.instructions[0].imm, 0, "truncTwoImm imm");
    assert.isEqual(truncTwoImmRes.instructions[0].imm2, 0, "truncTwoImm imm2");

    // 5. Truncated ThreeReg missing second byte
    const truncThreeReg = buildProgramBlob([201, 0x61], [0]);
    const truncThreeRegRes = disassembleStructured(truncThreeReg, InputKind.Generic, HasMetadata.No);
    assert.isEqual(truncThreeRegRes.instructions.length, 1, "truncThreeReg count");
    assert.isEqual(truncThreeRegRes.instructions[0].regA, 1, "truncThreeReg regA");
    assert.isEqual(truncThreeRegRes.instructions[0].regB, 6, "truncThreeReg regB");
    assert.isEqual(truncThreeRegRes.instructions[0].regD, 0, "truncThreeReg regD");

    return assert;
  }),

  test("should match basic block boundaries and gas costs on real multi-block program", () => {
    const raw: u8[] = [
      0, 0, 33, 51, 8, 1, 51, 9, 1, 40, 3, 0, 149, 119, 255, 81, 7, 12, 100, 138, 200, 152, 8, 100, 169, 40, 243, 100,
      135, 51, 8, 51, 9, 1, 50, 0, 73, 147, 82, 213, 0,
    ];
    const res = disassembleStructured(raw, InputKind.Generic, HasMetadata.No);
    const assert = new Assert();

    assert.isEqual(res.blocks.length, 6, "6 basic blocks");
    assert.isEqual(res.blocks[0].pc, 0, "b0 pc");
    assert.isEqual(res.blocks[0].gas, u64(3), "b0 gas");
    assert.isEqual(res.blocks[1].pc, 8, "b1 pc");
    assert.isEqual(res.blocks[1].gas, u64(1), "b1 gas");
    assert.isEqual(res.blocks[2].pc, 9, "b2 pc");
    assert.isEqual(res.blocks[2].gas, u64(2), "b2 gas");
    assert.isEqual(res.blocks[3].pc, 15, "b3 pc");
    assert.isEqual(res.blocks[3].gas, u64(4), "b3 gas");
    assert.isEqual(res.blocks[4].pc, 24, "b4 pc");
    assert.isEqual(res.blocks[4].gas, u64(4), "b4 gas");
    assert.isEqual(res.blocks[5].pc, 31, "b5 pc");
    assert.isEqual(res.blocks[5].gas, u64(1), "b5 gas");

    // Verify sum of instruction counts across blocks equals total instructions
    let totalCount: u32 = 0;
    for (let i = 0; i < res.blocks.length; i++) {
      totalCount += res.blocks[i].instructionCount;
    }
    assert.isEqual(totalCount, u32(res.instructions.length), "sum of block instructionCounts");

    // Verify getBlockGasCosts matches block pc/gas for both Generic and SPI
    const genericCosts = getBlockGasCosts(raw, InputKind.Generic, HasMetadata.No);
    const spiCosts = getBlockGasCosts(wrapAsSpi(raw), InputKind.SPI, HasMetadata.No);
    assert.isEqual(genericCosts.length, res.blocks.length, "generic getBlockGasCosts length");
    assert.isEqual(spiCosts.length, res.blocks.length, "spi getBlockGasCosts length");
    for (let i = 0; i < res.blocks.length; i++) {
      assert.isEqual(genericCosts[i].pc, res.blocks[i].pc, `generic cost[${i}].pc`);
      assert.isEqual(genericCosts[i].gas, res.blocks[i].gas, `generic cost[${i}].gas`);
      assert.isEqual(spiCosts[i].pc, res.blocks[i].pc, `spi cost[${i}].pc`);
      assert.isEqual(spiCosts[i].gas, res.blocks[i].gas, `spi cost[${i}].gas`);
    }
    return assert;
  }),

  test("should handle >24-byte skip gap, jump table overflow clamping, and negative targetPc wraparound", () => {
    const assert = new Assert();

    // 1. >24-byte skip gap after terminating TRAP (pc 0, 30 zero bytes, JUMP_IND at pc 31)
    const gapCode = new Array<u8>(32);
    for (let i = 0; i < 32; i++) gapCode[i] = 0;
    gapCode[0] = 0; // TRAP (terminating)
    gapCode[31] = 50; // JUMP_IND
    const gapBlob = buildProgramBlob(gapCode, [0, 31]);
    const gapRes = disassembleStructured(gapBlob, InputKind.Generic, HasMetadata.No);

    assert.isEqual(gapRes.instructions.length, 2, "gap instructions count");
    assert.isEqual(gapRes.instructions[0].pc, 0, "gap i0 pc");
    assert.isEqual(gapRes.instructions[0].length, 26, "gap i0 length capped at MAX_SKIP + 2");
    assert.isEqual(gapRes.instructions[0].blockIndex, 0, "gap i0 blockIndex");
    assert.isEqual(gapRes.instructions[0].isBlockStart, true, "gap i0 isBlockStart");
    assert.isEqual(gapRes.instructions[1].pc, 31, "gap i1 pc");
    assert.isEqual(gapRes.instructions[1].length, 1, "gap i1 length");
    assert.isEqual(gapRes.instructions[1].blockIndex, 1, "gap i1 starts new block after terminated block");
    assert.isEqual(gapRes.instructions[1].isBlockStart, false, "gap i1 not a valid BasicBlocks jump target");
    assert.isEqual(gapRes.blocks.length, 2, "gap blocks count");
    assertBlock(assert, gapRes.blocks[0], 0, 0, 26, 1, u64(1));
    assertBlock(assert, gapRes.blocks[1], 1, 31, 32, 1, u64(1));

    // `getBlockGasCosts` intentionally diverges here: `BasicBlocks` caps
    // the next start at pc 0 + 1 + 25 (MAX_SKIP + 1), inside the gap,
    // instead of the next actual instruction at pc 31. Gas per block agrees.
    const gapCosts = getBlockGasCosts(gapBlob, InputKind.Generic, HasMetadata.No);
    assert.isEqual(gapCosts.length, 2, "gap getBlockGasCosts count");
    assert.isEqual(gapCosts[0].pc, 0, "gap cost[0] pc");
    assert.isEqual(gapCosts[0].gas, u64(1), "gap cost[0] gas");
    assert.isEqual(gapCosts[1].pc, 26, "gap cost[1] pc capped at 0 + 1 + MAX_SKIP + 1");
    assert.isEqual(gapCosts[1].gas, u64(1), "gap cost[1] gas");

    // 2. Jump table entry >= 2^32 is clamped to 0xffff_ffff instead of wrapping to 0
    const overflowBlob: u8[] = [
      1, // jumpTableLength = 1
      5, // jumpItemLen = 5 bytes
      1, // codeLength = 1
      0x00,
      0x00,
      0x00,
      0x00,
      0x01, // 0x1_0000_0000
      0, // TRAP
      1, // mask
    ];
    const overflowRes = disassembleStructured(overflowBlob, InputKind.Generic, HasMetadata.No);
    assert.isArrayEqual<u32>(overflowRes.jumpTable, [u32(0xffff_ffff)], "clamped overflowing jump table entry");

    // 3. Backward branch offset wraparound mod 2^32 (pc=0, offset=-4 -> targetPc=0xffff_fffc)
    const wrapBlob = buildProgramBlob([40, 0xfc], [0]);
    const wrapRes = disassembleStructured(wrapBlob, InputKind.Generic, HasMetadata.No);
    assert.isEqual(wrapRes.instructions[0].offset, -4, "wrap offset");
    assert.isEqual(wrapRes.instructions[0].targetPc, u32(0xffff_fffc), "wrap targetPc");

    return assert;
  }),
];
