/** We split out type definitions, because they can't be exported from WASM. */

import { Arguments } from "./arguments";
import { Gas } from "./gas";
import { Status } from "./interpreter";
import { Memory } from "./memory";
import { Access } from "./memory-page";
import { Program } from "./program";
import { Registers } from "./registers";
export class InitialPage {
  address: u32 = 0;
  length: u32 = 0;
  access: Access = Access.None;
}

export class InitialChunk {
  address: u32 = 0;
  data: u8[] = [];
}

export class VmRunOptions {
  logs: boolean = false;
  dumpMemory: boolean = false;
}

export class VmInput {
  pc: u32 = 0;
  gas: Gas = u64(0);

  constructor(
    public readonly program: Program,
    public readonly memory: Memory,
    public readonly registers: Registers,
  ) {}
}

export class VmPause {
  status: Status = Status.OK;
  exitCode: u32 = 0;
  pc: u32 = 0;
  nextPc: u32 = 0;
  gas: Gas = u64(0);
  registers: u64[] = [];
}

export class VmOutput {
  status: Status = Status.OK;
  exitCode: u32 = 0;
  pc: u32 = 0;
  gas: Gas = u64(0);
  result: u8[] = [];
  registers: u64[] = [];
  memory: InitialChunk[] = [];
}

/** Basic block boundary and gas cost entry in a disassembled program. */
export class DisassembledBlock {
  /** 0-based basic block index. */
  index: u32 = 0;
  /**
   * Starting program counter (byte offset in `code`) of the basic block.
   * This is always the `pc` of an actual instruction: blocks split at the
   * next instruction after a terminating one. That can differ from
   * `getBlockGasCosts`, whose positions come from `BasicBlocks` and are
   * capped at `terminator pc + 1 + skip` with `skip` capped at 25, so a
   * gap of more than 24 bytes after a terminating instruction reports the
   * capped position (inside the gap) there instead of this instruction.
   */
  pc: u32 = 0;
  /** Exclusive end byte offset in `code` (`lastInstruction.pc + lastInstruction.length`). */
  endPc: u32 = 0;
  /** Number of instructions in this basic block. */
  instructionCount: u32 = 0;
  /** Total gas cost of this basic block. */
  gas: Gas = u64(0);
}

/** Single decoded PVM instruction in a disassembled program. */
export class DisassembledInstruction {
  /** Program counter (byte offset in `code`). */
  pc: u32 = 0;
  /** Instruction byte length from the bitmask (`code.subarray(pc, pc + length)` gives exact raw bytes). */
  length: u32 = 0;
  /** Raw opcode byte (`code[pc]`). */
  opcode: u8 = 0;
  /** Instruction mnemonic (e.g. `"ADD_IMM_64"`, `"LOAD_IMM_64"`, `"INVALID"`). */
  name: string = "";
  /** Argument encoding kind (`Arguments` enum). */
  argKind: Arguments = Arguments.Zero;
  /**
   * Gray Paper register `r_A` (`0..12`).
   * Used by `OneRegOneImm`, `OneRegOneExtImm`, `OneRegTwoImm`, `OneRegOneImmOneOff`,
   * `TwoReg` (source), `TwoRegOneImm`, `TwoRegOneOff`, `TwoRegTwoImm`, and `ThreeReg` (first source).
   */
  regA: u8 = 0;
  /**
   * Gray Paper register `r_B` (`0..12`).
   * Used by `TwoRegOneImm`, `TwoRegOneOff`, `TwoRegTwoImm`, and `ThreeReg` (second source).
   */
  regB: u8 = 0;
  /**
   * Gray Paper destination register `r_D` (`0..12`).
   * Used by `TwoReg` and `ThreeReg`.
   */
  regD: u8 = 0;
  /**
   * First 32-bit sign-extended immediate (`v_X`).
   * For unsigned 32-bit contexts (addresses, `ECALLI` index), convert via `imm >>> 0`.
   * Used by `OneImm`, `TwoImm`, `OneRegOneImm`, `OneRegTwoImm`, `OneRegOneImmOneOff`, `TwoRegOneImm`, and `TwoRegTwoImm`.
   */
  imm: i32 = 0;
  /**
   * Second 32-bit sign-extended immediate (`v_Y`).
   * For unsigned 32-bit contexts, convert via `imm2 >>> 0`.
   * Used by `TwoImm`, `OneRegTwoImm`, and `TwoRegTwoImm`.
   */
  imm2: i32 = 0;
  /**
   * 64-bit extended immediate (`v_X` for `LOAD_IMM_64`).
   * Used by `OneRegOneExtImm`.
   */
  extImm: u64 = u64(0);
  /**
   * Signed PC-relative branch/jump offset.
   * Used by `OneOff`, `OneRegOneImmOneOff`, and `TwoRegOneOff`.
   */
  offset: i32 = 0;
  /**
   * Resolved branch/jump target PC (`u32(pc + offset)`).
   * Used by `OneOff`, `OneRegOneImmOneOff`, and `TwoRegOneOff`.
   */
  targetPc: u32 = 0;
  /** Per-instruction gas cost. */
  gas: u32 = 0;
  /** Whether this instruction terminates a basic block. */
  isTerminating: boolean = false;
  /** 0-based basic block index (matching `DisassembledProgram.blocks[blockIndex]`). */
  blockIndex: u32 = 0;
  /**
   * Whether this instruction starts a basic block (`BasicBlocks.isStart(pc)`).
   * Note this can be `false` for the first instruction of a block when a gap
   * of more than 24 bytes follows a terminating instruction: `BasicBlocks`
   * marks the capped `pc + 1 + skip` position (see `DisassembledBlock.pc`),
   * while `blockIndex` still starts a new block at this instruction.
   */
  isBlockStart: boolean = false;
}

/** Structured disassembly output for a PVM program. */
export class DisassembledProgram {
  /** Program metadata bytes (empty when `HasMetadata.No`). */
  metadata: Uint8Array = new Uint8Array(0);
  /** Deblobbed program code bytes. */
  code: Uint8Array = new Uint8Array(0);
  /** Dynamic jump table target PCs. */
  jumpTable: u32[] = [];
  /** Decoded instructions in program order. */
  instructions: DisassembledInstruction[] = [];
  /** Basic block boundaries and gas costs in program order. */
  blocks: DisassembledBlock[] = [];
}
