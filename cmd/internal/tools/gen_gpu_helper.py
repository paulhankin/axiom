#!/usr/bin/env python3
"""Generates std/internal/par/helper_code.ax, the machine code of the process
that calls NVIDIA's driver for a Linux program (std/internal/par/helper.ax),
from the assembly below, with LLVM's assembler (llvm-mc):

    python3 cmd/internal/tools/gen_gpu_helper.py > std/internal/par/helper_code.ax && axiom fmt std/internal/par

The process starts as any C program does: _start gives main to
__libc_start_main, the first of the functions whose addresses the dynamic linker
puts in the table at GOT. main keeps its standard input and output for the
program's messages and gives whatever else writes to them its standard error. Then,
until its input ends, it reads a message (at most 4096 bytes), which is a list of
calls of 96 bytes: a function's place in the table, and 11 arguments. It makes the
calls in order, up to the first whose result (32 bits of it) is not 0, and answers
with 16 bytes: how many calls gave 0, and the last result. main uses no memory but
its stack.
"""
import re
import subprocess
import sys

GOT = 0x410200

X64 = """
    xorl %ebp, %ebp
    movq %rdx, %r9
    popq %rsi
    movq %rsp, %rdx
    andq $-16, %rsp
    pushq %rax
    pushq %rsp
    xorl %r8d, %r8d
    xorl %ecx, %ecx
    leaq main(%rip), %rdi
    movl $GOT, %eax
    callq *(%rax)
    hlt
main:                        # (rsp is 8 below a multiple of 16)
    subq $4168, %rsp         # 0: arguments 7 to 11; 48: the answer; 64: the message
    xorl %edi, %edi
    movl $32, %eax           # dup(0)
    syscall
    movl %eax, %r14d
    movl $1, %edi
    movl $32, %eax           # dup(1)
    syscall
    movl %eax, %r15d
    movl $2, %edi
    movl $1, %esi
    movl $33, %eax           # dup2(2, 1)
    syscall
next:
    movl %r14d, %edi
    leaq 64(%rsp), %rsi
    movl $4096, %edx
    xorl %eax, %eax          # read
    syscall
    testq %rax, %rax
    jle done
    leaq 64(%rsp), %rbx      # the call
    leaq (%rbx,%rax), %r13   # the message's end
    xorl %r12d, %r12d        # calls that gave 0
    xorl %eax, %eax
one:
    leaq 96(%rbx), %rcx
    cmpq %r13, %rcx
    ja answer
    movq 56(%rbx), %rax
    movq %rax, (%rsp)
    movq 64(%rbx), %rax
    movq %rax, 8(%rsp)
    movq 72(%rbx), %rax
    movq %rax, 16(%rsp)
    movq 80(%rbx), %rax
    movq %rax, 24(%rsp)
    movq 88(%rbx), %rax
    movq %rax, 32(%rsp)
    movq 8(%rbx), %rdi
    movq 16(%rbx), %rsi
    movq 24(%rbx), %rdx
    movq 32(%rbx), %rcx
    movq 40(%rbx), %r8
    movq 48(%rbx), %r9
    movq (%rbx), %r10
    xorl %eax, %eax
    callq *GOT(,%r10,8)
    testl %eax, %eax
    jne answer
    incq %r12
    addq $96, %rbx
    jmp one
answer:
    movq %r12, 48(%rsp)
    movq %rax, 56(%rsp)
    movl %r15d, %edi
    leaq 48(%rsp), %rsi
    movl $16, %edx
    movl $1, %eax            # write
    syscall
    jmp next
done:
    xorl %edi, %edi
    movl $231, %eax          # exit_group
    syscall
"""

A64 = """
    mov x29, #0
    mov x30, #0
    mov x5, x0
    ldr x1, [sp]
    add x2, sp, #8
    mov x6, sp
    adr x0, main
    mov x3, #0
    mov x4, #0
    movz x16, #GOT_LO
    movk x16, #GOT_HI, lsl #16
    ldr x16, [x16]
    blr x16
    brk #0
main:
    sub sp, sp, #64          // 0: arguments 9 to 11; 32: the answer; 64: the message
    sub sp, sp, #1, lsl #12
    mov x0, #0
    mov x8, #23              // dup(0)
    svc #0
    mov w23, w0
    mov x0, #1
    mov x8, #23              // dup(1)
    svc #0
    mov w24, w0
    mov x0, #2
    mov x1, #1
    mov x2, #0
    mov x8, #24              // dup3(2, 1, 0)
    svc #0
    movz x22, #GOT_LO
    movk x22, #GOT_HI, lsl #16
next:
    mov w0, w23
    add x1, sp, #64
    mov x2, #4096
    mov x8, #63              // read
    svc #0
    cmp x0, #0
    b.le done
    add x19, sp, #64         // the call
    add x20, x19, x0         // the message's end
    mov x21, #0              // calls that gave 0
    mov x0, #0
one:
    add x9, x19, #96
    cmp x9, x20
    b.hi answer
    ldp x9, x10, [x19, #72]
    stp x9, x10, [sp]
    ldr x9, [x19, #88]
    str x9, [sp, #16]
    ldp x0, x1, [x19, #8]
    ldp x2, x3, [x19, #24]
    ldp x4, x5, [x19, #40]
    ldp x6, x7, [x19, #56]
    ldr x9, [x19]
    ldr x16, [x22, x9, lsl #3]
    blr x16
    cbnz w0, answer
    add x21, x21, #1
    add x19, x19, #96
    b one
answer:
    stp x21, x0, [sp, #32]
    mov w0, w24
    add x1, sp, #32
    mov x2, #16
    mov x8, #64              // write
    svc #0
    b next
done:
    mov x0, #0
    mov x8, #94              // exit_group
    svc #0
"""


def assemble(triple, text):
    text = text.replace('GOT_LO', hex(GOT & 0xFFFF)).replace('GOT_HI', hex(GOT >> 16)).replace('GOT', hex(GOT))
    p = subprocess.run(['llvm-mc', '--triple=' + triple, '--filetype=obj'], input=text.encode(), capture_output=True)
    if p.returncode != 0:
        sys.exit(p.stderr.decode())
    d = subprocess.run(['llvm-objdump', '-d', '-'], input=p.stdout, capture_output=True, check=True).stdout.decode()
    if triple.startswith('aarch64'):
        ws = re.findall(r'^\s*[0-9a-f]+: ([0-9a-f]{8})\b', d, re.M)
        return b''.join(int(w, 16).to_bytes(4, 'little') for w in ws)
    return bytes(int(b, 16) for m in re.findall(r'^\s*[0-9a-f]+: ((?:[0-9a-f]{2} )+)', d, re.M) for b in m.split())


def table(name, code):
    return 'pub let %s: [%d]u8 = [%s];' % (name, len(code), ', '.join('0x%02x' % b for b in code))


print('''// Generated by cmd/internal/tools/gen_gpu_helper.py, whose assembly this is; do not edit.
//
// The code of the process that calls a GPU's driver for a program (helper.ax).

@borrows;

/// Where the code expects the table of the functions it calls.
pub const TABLE: u64 = 0x%x;

%s

%s''' % (GOT, table('X86_64', assemble('x86_64-linux-gnu', X64)), table('AARCH64', assemble('aarch64-linux-gnu', A64))))
