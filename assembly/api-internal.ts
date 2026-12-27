import {
  DisassembledBlock,
  DisassembledInstruction,
  DisassembledProgram,
  InitialChunk,
  InitialPage,
  VmInput,
  VmOutput,
  VmRunOptions,
} from "./api-types";
import { Args, Arguments, RELEVANT_ARGS } from "./arguments";
import { INSTRUCTIONS, Instruction, MISSING_INSTRUCTION } from "./instructions";
import { Inst } from "./instructions/utils";
import { Interpreter, Status } from "./interpreter";
import { IntMath } from "./math";
import { MaybePageFault, Memory, MemoryBuilder } from "./memory";
import { Access, PAGE_SIZE, RESERVED_MEMORY } from "./memory-page";
import { portable } from "./portable";
import { decodeArguments, Program, resolveArguments } from "./program";

function lookupInstruction(opcode: u8): Instruction {
  return opcode >= <u8>INSTRUCTIONS.length ? MISSING_INSTRUCTION : INSTRUCTIONS[opcode];
}

function fillInstructionArgs(inst: DisassembledInstruction, kind: Arguments, args: Args, pc: u32): void {
  switch (kind) {
    case Arguments.Zero:
      break;
    case Arguments.OneImm:
      inst.imm = i32(args.a);
      break;
    case Arguments.TwoImm:
      inst.imm = i32(args.a);
      inst.imm2 = i32(args.b);
      break;
    case Arguments.OneOff: {
      const offset = i32(args.a);
      inst.offset = offset;
      inst.targetPc = u32(i32(pc) + offset);
      break;
    }
    case Arguments.OneRegOneImm:
      inst.regA = u8(Inst.reg(u64(args.a)));
      inst.imm = i32(args.b);
      break;
    case Arguments.OneRegOneExtImm:
      inst.regA = u8(Inst.reg(u64(args.a)));
      inst.extImm = portable.u64_add(u64(portable.asU32(args.b)), u64(portable.asU32(args.c)) << u64(32));
      break;
    case Arguments.OneRegTwoImm:
      inst.regA = u8(Inst.reg(u64(args.a)));
      inst.imm = i32(args.b);
      inst.imm2 = i32(args.c);
      break;
    case Arguments.OneRegOneImmOneOff: {
      inst.regA = u8(Inst.reg(u64(args.a)));
      inst.imm = i32(args.b);
      const offset = i32(args.c);
      inst.offset = offset;
      inst.targetPc = u32(i32(pc) + offset);
      break;
    }
    case Arguments.TwoReg:
      // arguments.ts stores highNibble (r_A, source) in args.a and lowNibble (r_D, dest) in args.b
      inst.regA = u8(Inst.reg(u64(args.a)));
      inst.regD = u8(Inst.reg(u64(args.b)));
      break;
    case Arguments.TwoRegOneImm:
      // arguments.ts stores highNibble (r_B) in args.a and lowNibble (r_A) in args.b
      inst.regA = u8(Inst.reg(u64(args.b)));
      inst.regB = u8(Inst.reg(u64(args.a)));
      inst.imm = i32(args.c);
      break;
    case Arguments.TwoRegOneOff: {
      // arguments.ts stores highNibble (r_B) in args.a and lowNibble (r_A) in args.b
      inst.regA = u8(Inst.reg(u64(args.b)));
      inst.regB = u8(Inst.reg(u64(args.a)));
      const offset = i32(args.c);
      inst.offset = offset;
      inst.targetPc = u32(i32(pc) + offset);
      break;
    }
    case Arguments.TwoRegTwoImm:
      // arguments.ts stores highNibble (r_B) in args.a and lowNibble (r_A) in args.b
      inst.regA = u8(Inst.reg(u64(args.b)));
      inst.regB = u8(Inst.reg(u64(args.a)));
      inst.imm = i32(args.c);
      inst.imm2 = i32(args.d);
      break;
    case Arguments.ThreeReg:
      // arguments.ts stores highNibble(b0) (r_B) in args.a, lowNibble(b0) (r_A) in args.b, lowNibble(b1) (r_D) in args.c
      inst.regA = u8(Inst.reg(u64(args.b)));
      inst.regB = u8(Inst.reg(u64(args.a)));
      inst.regD = u8(Inst.reg(u64(args.c)));
      break;
  }
}

export function disassembleProgram(p: Program, metadata: Uint8Array): DisassembledProgram {
  const result = new DisassembledProgram();

  const metaCopy = new Uint8Array(metadata.length);
  metaCopy.set(metadata, 0);
  result.metadata = metaCopy;

  const len = p.code.length;
  const codeCopy = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    codeCopy[i] = portable.staticArrayAt(p.code, i);
  }
  result.code = codeCopy;

  const jumpsLen = p.jumpTable.jumps.length;
  const jumpTable = new Array<u32>(jumpsLen);
  for (let i = 0; i < jumpsLen; i++) {
    const target = portable.staticArrayAt(p.jumpTable.jumps, i);
    jumpTable[i] = target >= u64(0x1_0000_0000) ? u32(0xffff_ffff) : u32(target);
  }
  result.jumpTable = jumpTable;

  const instructions: DisassembledInstruction[] = [];
  const blocks: DisassembledBlock[] = [];
  let currentBlock: DisassembledBlock | null = null;

  const argsRes = new Args();
  for (let i: i32 = 0; i < len; i++) {
    if (!p.mask.isInstruction(i)) {
      continue;
    }

    const pc = u32(i);
    const opcode = portable.staticArrayAt(p.code, pc);
    const iData = lookupInstruction(opcode);
    const skipBytes = p.mask.skipBytesToNextInstruction(pc);
    const remaining = u32(len) - pc;
    const length = IntMath.minU32(1 + skipBytes, remaining);
    const args = decodeArguments(argsRes, iData.kind, p.code, i + 1, skipBytes);

    const isBlockStart = p.basicBlocks.isStart(pc);
    if (currentBlock === null || isBlockStart) {
      const block = new DisassembledBlock();
      block.index = u32(blocks.length);
      block.pc = pc;
      block.endPc = pc + length;
      block.instructionCount = 1;
      block.gas = u64(iData.gas);
      blocks.push(block);
      currentBlock = block;
    } else {
      currentBlock.endPc = pc + length;
      currentBlock.instructionCount += 1;
      currentBlock.gas = portable.u64_add(currentBlock.gas, u64(iData.gas));
    }

    const inst = new DisassembledInstruction();
    inst.pc = pc;
    inst.length = length;
    inst.opcode = opcode;
    inst.name = iData.name;
    inst.argKind = iData.kind;
    inst.gas = iData.gas;
    inst.isTerminating = iData.isTerminating;
    inst.blockIndex = currentBlock.index;
    inst.isBlockStart = isBlockStart;
    fillInstructionArgs(inst, iData.kind, args, pc);
    instructions.push(inst);

    i += i32(skipBytes);
  }

  result.instructions = instructions;
  result.blocks = blocks;
  return result;
}

export function getAssembly(p: Program): string {
  const len = p.code.length;
  if (len === 0) {
    return "<seems that there is no code>";
  }

  let v = "";
  const argsRes = new Args();
  for (let i = 0; i < len; i++) {
    if (!p.mask.isInstruction(i)) {
      continue;
    }

    const instruction = portable.staticArrayAt(p.code, i);
    const iData = lookupInstruction(instruction);

    v += "\n";
    v += `${i}: `;
    v += iData.name;
    v += `(${instruction})`;

    const skipBytes = p.mask.skipBytesToNextInstruction(i);
    const args = decodeArguments(argsRes, iData.kind, p.code, i + 1, skipBytes);
    const argsArray = [args.a, args.b, args.c, args.d];
    const relevantArgs = RELEVANT_ARGS[iData.kind];
    for (let j = 0; j < relevantArgs; j++) {
      v += ` ${argsArray[j]}, `;
    }
    i += skipBytes;
  }
  return v;
}

export function buildMemory(builder: MemoryBuilder, pages: InitialPage[], chunks: InitialChunk[]): Memory {
  let sbrkIndex = RESERVED_MEMORY;

  for (let i = 0; i < pages.length; i++) {
    const initPage = pages[i];
    builder.setData(initPage.access, initPage.address, new Uint8Array(initPage.length));
    // find the highest writeable page and set the sbrk index to the end of that range.
    if (initPage.access === Access.Write) {
      const pageEnd = initPage.address + initPage.length;
      sbrkIndex = pageEnd < sbrkIndex ? sbrkIndex : pageEnd;
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    const initChunk = chunks[i];
    // access should not matter now, since we created the pages already.
    const data = new Uint8Array(initChunk.data.length);
    for (let j = 0; j < data.length; j++) {
      data[j] = initChunk.data[j];
    }
    builder.setData(Access.None, initChunk.address, data);
    // consider initialized chunk lengths when setting sbrk index
    const chunkEnd = initChunk.address + initChunk.data.length;
    sbrkIndex = chunkEnd < sbrkIndex ? sbrkIndex : chunkEnd;
  }

  return builder.build(sbrkIndex);
}

/** Initialize new VM for execution. */
export function vmInit(input: VmInput): Interpreter {
  const int = new Interpreter(input.program, input.registers, input.memory);
  int.nextPc = input.pc;
  int.gas.set(input.gas);
  return int;
}

/** Initialize & run & destroy a VM in a single go. */
export function vmRunOnce(input: VmInput, options: VmRunOptions): VmOutput {
  const int = vmInit(input);
  vmExecute(int, options.logs);
  return vmDestroy(int, options.dumpMemory);
}

export function vmExecute(int: Interpreter, logs: boolean = false): void {
  let isOk = true;
  const argsRes = new Args();

  for (;;) {
    if (!isOk) {
      if (logs)
        console.log(`REGISTERS (final) = [${int.registers.map((x: u64) => `${x} (0x${x.toString(16)})`).join(", ")}]`);
      if (logs) console.log(`Finished with status: ${int.status}`);
      if (logs) console.log(`Exit code: ${int.exitCode}`);
      break;
    }

    if (logs) console.log(`PC = ${int.pc}`);
    if (logs) console.log(`GAS = ${int.gas.get()}`);
    if (logs) console.log(`STATUS = ${int.status}`);
    if (logs) console.log(`REGISTERS = [${int.registers.map((x: u64) => `${x} (0x${x.toString(16)})`).join(", ")}]`);

    if (logs && int.pc < u32(int.program.code.length)) {
      const instruction = int.program.code[int.pc];
      const iData = instruction >= <u8>INSTRUCTIONS.length ? MISSING_INSTRUCTION : INSTRUCTIONS[instruction];
      const skipBytes = int.program.mask.skipBytesToNextInstruction(int.pc);
      const args = resolveArguments(argsRes, iData.kind, int.program.code, int.pc + 1, skipBytes, int.registers);
      if (args !== null) {
        console.log(`ARGUMENTS:
  ${args.a} (${args.decoded.a}) = 0x${u64(args.a).toString(16)},
  ${args.b} (${args.decoded.b}) = 0x${u64(args.b).toString(16)},
  ${args.c} (${args.decoded.c}) = 0x${u64(args.c).toString(16)},
  ${args.d} (${args.decoded.d}) = 0x${u64(args.d).toString(16)}`);
      }
    }

    isOk = int.nextSteps();
  }
}

/** Destroy a running VM and consume the output. */
export function vmDestroy(int: Interpreter, dumpMemory: boolean = false): VmOutput {
  const output = new VmOutput();
  output.status = int.status;
  output.registers = int.registers.slice(0);
  output.pc = int.pc;
  output.gas = int.gas.get();
  if (dumpMemory) {
    output.memory = getOutputChunks(int.memory);
  }
  output.exitCode = int.exitCode;
  output.result = readResult(int);

  int.memory.free();
  return output;
}

function readResult(int: Interpreter): u8[] {
  if (int.status !== Status.HALT) {
    return [];
  }

  // JAM return convention
  const ptr_start = u32(int.registers[7] & u64(0xffff_ffff));
  const ptr_end = u32(int.registers[8] & u64(0xffff_ffff));

  // invalid output result
  if (ptr_start >= ptr_end) {
    return [];
  }

  // attempt to read the output memory (up to 1MB)
  const totalLength = ptr_end - ptr_start;
  if (totalLength > 1_024 * 1_024) {
    return [];
  }

  const result = new Uint8Array(totalLength);
  const faultRes = new MaybePageFault();
  int.memory.bytesRead(faultRes, ptr_start, result, 0);
  // we couldn't access the mem - i.e. no output
  if (faultRes.isFault) {
    return [];
  }

  // copy the Uint8Array to a regular array
  const out = new Array<u8>(totalLength);
  for (let i: u32 = 0; i < totalLength; i++) {
    out[i] = result[i];
  }
  return out;
}

function getOutputChunks(memory: Memory): InitialChunk[] {
  const chunks: InitialChunk[] = [];
  // @ts-ignore: AS returns T[], JS returns iterator - asArray handles both
  const pages: u32[] = portable.asArray<u32>(memory.pages.keys());
  let currentChunk: InitialChunk | null = null;
  for (let i = 0; i < pages.length; i++) {
    const pageIdx = pages[i];
    const page = memory.pages.get(pageIdx);

    // skip empty pages
    if (page.raw.page === null) {
      continue;
    }

    for (let n = 0; n < page.raw.data.length; n++) {
      const v = page.raw.data[n];
      if (v !== 0) {
        if (currentChunk !== null) {
          currentChunk.data.push(v);
        } else {
          currentChunk = new InitialChunk();
          currentChunk.address = pageIdx * PAGE_SIZE + n;
          currentChunk.data = [v];
        }
      } else if (currentChunk !== null) {
        chunks.push(currentChunk);
        currentChunk = null;
      }
    }
  }
  if (currentChunk !== null) {
    chunks.push(currentChunk);
  }
  return chunks;
}
