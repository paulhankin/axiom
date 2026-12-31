# Axiom Language Specification

**Version:** 0.1-draft.9
**File extension:** `.ax`
**Status:** Working draft. Everything here may change. Open questions are
[GitHub issues](https://github.com/paulhankin/axiom/issues).

---

## Table of Contents

0. [Conventions](#0-conventions)
1. [Design Mandate](#1-design-mandate)
2. [Lexical Structure](#2-lexical-structure)
3. [Grammar](#3-grammar)
4. [Modules, Names and Scopes](#4-modules-names-and-scopes)
5. [Types](#5-types)
6. [Conversions](#6-conversions)
7. [Expressions](#7-expressions)
8. [Statements](#8-statements)
9. [Functions and Methods](#9-functions-and-methods)
10. [Generics](#10-generics)
11. [Errors](#11-errors)
12. [Memory Model](#12-memory-model)
13. [SIMD](#13-simd)
14. [Targets and ABI](#14-targets-and-abi)
15. [Standard Library Core](#15-standard-library-core)
16. [Toolchain and Agent Diagnostic Interface](#16-toolchain-and-agent-diagnostic-interface)
17. [Testing](#17-testing)
18. [Complete Example](#18-complete-example)
- [Appendix A: Builtin Functions](#appendix-a-builtin-functions)
- [Appendix B: Trap Conditions](#appendix-b-trap-conditions)

---

## 0. Conventions

- **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are used as in RFC 2119.
- A **compile error** means a conforming implementation rejects the program with a
  diagnostic. Every compile error has a stable code (§16.3).
- A **trap** ends execution immediately and deterministically. In WebAssembly it is the
  `unreachable` instruction or a native WASM trap. A trap is *defined behavior*: its
  cause and location are part of the program's meaning (§12.7, Appendix B).
- An **unspecified value** is some bit pattern of the correct type, chosen by the
  implementation and possibly different between runs. Reading one is **not** undefined
  behavior, and a compiler MUST NOT assume it never happens. (This is the difference from
  C's "indeterminate value" and the poison values of compilers' intermediate
  representations.)
- **Implementation-defined** behavior is documented by each implementation and fixed
  for a given target (for example, the width of `usize`).
- There is **no undefined behavior** in a program that keeps the two rules of §12.1: a
  raw pointer stays inside its object, and memory is not used after it is freed. Such a
  program has one meaning for each input, apart from the explicitly listed unspecified
  values and implementation-defined choices.

Grammar uses EBNF: `::=` is a definition, `|` is alternation, `?` means optional, `*` means
zero or more, `+` means one or more, `( )` groups, and `"x"` is a literal token.

---

## 1. Design Mandate

Axiom is a systems language that compiles to native code (x86-64 and AArch64) and to
WebAssembly. It is designed for programs that machine agents write, read and repair.
Each principle below is paired with the concrete rules that enforce it.

| Principle | Enforced by |
|---|---|
| **Zero hidden control flow** | No exceptions, destructors, operator overloading, implicit calls, getters, or implicit allocation. The only non-local exits are `return`, `break`, `continue`, postfix `!`, `catch … return`, and traps. `defer` is written out at the point where it is registered. |
| **Context-compact grammar** | The grammar is LL(1) and context-free. Parsing never needs a symbol table. There are no macros, no preprocessor, and no user-defined operators. Each construct has exactly one canonical surface form, enforced by `axiom fmt`. |
| **Every operation checked or defined, but for two rules** | Arithmetic, shifts, casts, slices, arrays and every other operation have defined results or trap, except where a program breaks one of two rules it must keep itself (§12.1): an access through a raw pointer stays inside the object the pointer came from, and memory is not used after it is freed, through a pointer or a slice. On WebAssembly the damage of breaking them stays inside the module's memory, and on native targets it is undefined behavior. Breaking the first takes `unsafe` (§12.9), and the compiler rejects the breaks of the second that it can see (§12.1); the address sanitizer (§16.8) catches the rest at run time. Compilers MUST NOT optimize on any other assumption. |
| **First-class SIMD** | Vector types of 128, 256 and 512 bits are primitives. WebAssembly's semantics are the reference semantics, on every target. |
| **Explicit allocation** | No language construct allocates. Heap memory comes from one global allocator, `std/mem` (§15.1), through calls you can see (`mem.alloc`, `mem.free`); `defer` releases it. |

A secondary principle is **locality of reasoning**. The meaning of a line of code should
follow from that line and the declarations it names. This is why Axiom forbids shadowing
(§4.4), forbids silently discarding results (§8.2), and allows only the short, closed list
of implicit conversions in §6.1.

---

## 2. Lexical Structure

### 2.1 Source text

Source files are UTF-8. A byte-order mark is a compile error (`E0001`). Non-ASCII
characters may appear only inside comments and string literals. Line terminators are
`\n` or `\r\n`. Bytes that are not well-formed UTF-8, and a `\r` not followed by `\n`,
are `E0007`.

### 2.2 Whitespace and comments

Whitespace (space, tab, line terminators) separates tokens and is otherwise ignored.
Tabs are allowed, but `axiom fmt` emits spaces.

- `// …` runs to the end of the line.
- `/// …` is a *doc comment* and attaches to the declaration that follows it.
- There are no block comments. (One comment form makes source easy to scan and to strip.)

### 2.3 Identifiers

```
IDENT ::= [A-Za-z_][A-Za-z0-9_]*      (but not a keyword or reserved type name, and not "_")
```

A lone `_` is the **discard token** (§8.2). It is not an identifier.

### 2.4 Keywords

```
and          as           break        catch        const        continue
defer        else         enum         errdefer     error        export
extern       false        fn           for          host         if
import       in           infer        inline       let          loop
match        mut          noalias      nocopy       not          or
part         pub          return       Self         struct       test
threadlocal  true         undefined    union        unsafe       while
```

**Reserved type names.** These lex as keywords:

```
u8  u16  u32  u64  usize   i8  i16  i32  i64  isize   f32  f64   bool  void
i8x16  u8x16  i16x8   u16x8   i32x4   u32x4   i64x2  u64x2  f32x4   f64x2  v128
i8x32  u8x32  i16x16  u16x16  i32x8   u32x8   i64x4  u64x4  f32x8   f64x4  v256
i8x64  u8x64  i16x32  u16x32  i32x16  u32x16  i64x8  u64x8  f32x16  f64x8  v512
```

**Reserved constraint names** (§10.5): `Eq`, `Ord`, `Num`, `Int`, `SignedInt`,
`UnsignedInt`, `Float`, `FloatVector`, `IntVector`, `Vector`. These may not be declared as
identifiers.

**Reserved for future use:** `async`, `await`, `comptime`, `impl`, `interface`,
`null`, `trait`, `type`, `yield`.

### 2.5 Literals

```
INT_LIT    ::= DEC | "0x" HEX+ | "0b" BIN+ | "0o" OCT+     (digits may be separated by "_")
DEC        ::= [0-9] ( "_"? [0-9] )*
FLOAT_LIT  ::= DEC "." DEC ( [eE] [+-]? DEC )?  |  DEC [eE] [+-]? DEC
STRING_LIT ::= '"' ( CHAR | ESCAPE )* '"'
CHAR_LIT   ::= "'" ( ASCII_CHAR | ESCAPE ) "'"
ESCAPE     ::= "\n" | "\r" | "\t" | "\0" | "\\" | "\"" | "\'" | "\x" HEX HEX | "\u{" HEX+ "}"
```

- A `_` separator stands only between two digits: `1_000` and `0xff_ff`, but not `1__0`,
  `10_`, `0x_ff`, `1_.5` or `1e_3` (`E0005`).
- A float literal MUST have digits on both sides of the `.`. This means `0..n` lexes as
  `0` `..` `n`, with no special case needed.
- A number literal has at most 120 characters, not counting `_` separators or a `0x`,
  `0b` or `0o` prefix (`E0005` otherwise).
- A character literal has type `u8`, holds exactly one character and must be ASCII (`''`,
  or a `\u{…}` escape above `0x7F`, is `E0004`).
- A string literal has type `[]u8`. Its bytes are the UTF-8 encoding of its contents,
  stored in static read-only data. The slice does not include a terminator, but a NUL
  byte always follows the literal in memory, so `"text".ptr` is a valid C string
  (§14.5).
- A leading `-` is never part of a literal. It is the unary minus operator (§7.5).

### 2.6 Operators and punctuation

The lexer uses **maximal munch**. The complete token set is:

```
+   -   *   /   %   +%  -%  *%
&   |   ^   ~   <<  >>
==  !=  <   <=  >   >=
=   +=  -=  *=  /=  %=  +%= -%= *%= &=  |=  ^=  <<= >>=
!   ?   ??  .   ..  ... ,   :   ;   =>  @
(   )   {   }   [   ]
```

Maximal munch means that `f()!=x` lexes as `f()` `!=` `x`. To propagate an error and then
compare, write `(f()!) == x` or add whitespace: `f()! == x`. The formatter always emits
the spaced form.

A **builtin name** `@` IDENT is a single token (for example `@splat`).

---

## 3. Grammar

The grammar is LL(1). Each alternative can be chosen from the next token alone. There is
one principled exception, which still needs no symbol table: builtin argument lists
(§3.6), where the builtin's fixed signature decides whether an argument position holds a
type or an expression. Builtins are a closed, language-defined set, so their signatures
are effectively part of the grammar.

Expressions, types and blocks nest at most 1000 levels deep (`E0110`), so that no
compiler pass runs out of stack on a program. Each operand, unary operator, pair of
parentheses, type constructor and block is a level, and a chain built from a sequence
of binary operators (`a + b + c`) or of postfix operations (`a.b().c[i]`) is one
level for each operator or operation.

### 3.1 Module structure

```ebnf
Module        ::= TopDecl* EOF

TopDecl       ::= ImportDecl
                | ErrorDecl
                | "pub"? Item
                | "pub"? ExternDecl
                | "export" FnDecl
                | "export" "let" "mut"? IDENT ":" Type "=" Expr ";"   (* §14.5.6 *)
                | "@borrows" ";"                                      (* §12.10 *)

Item          ::= StructDecl | UnionDecl | EnumDecl | FnDecl | ConstDecl | GlobalDecl

ImportDecl    ::= "import" ( STRING_LIT "as" IDENT ";"
                           | "part" STRING_LIT ";"
                           | "host" STRING_LIT? "{" HostFnDecl* "}" )
HostFnDecl    ::= "fn" IDENT "(" ParamList? ")" Type ";"

ExternDecl    ::= "extern" STRING_LIT STRING_LIT? "{" ( ExternFnDecl | ExternData )* "}"   (* §14.5 *)
ExternFnDecl  ::= "fn" IDENT "(" ExternParams? ")" Type ";"
ExternData    ::= "let" "mut"? IDENT ":" Type ";"                  (* an object C defines, §14.5.6 *)
ExternParams  ::= Param ( "," Param )* ( "," "..." )?

ErrorDecl     ::= "error" "{" ErrorNames "}"                       (* names, §11.1 *)
                | "error" IDENT "{" ErrorNames "}"                 (* a named error set, §11.3 *)
                | "error" IDENT "=" ErrorTerm ( "|" ErrorTerm )* ";"
ErrorNames    ::= IDENT ( "," IDENT )* ","?
ErrorTerm     ::= "{" ErrorNames "}" | IDENT ( "." IDENT )?

ConstDecl     ::= "const" IDENT ":" Type "=" Expr ";"
GlobalDecl    ::= "threadlocal"? "let" "mut"? IDENT ":" Type "=" Expr ";"
```

`part` and `threadlocal` are reserved keywords (§2.4). `ImportDecl` and `GlobalDecl`
are strictly LL(1) (`import part` includes another source file into the current module,
§4.1). `TopDecl` left-factors leading `"pub"` and `"export"` so one token after either
keyword selects the declaration form.

### 3.2 Aggregates and functions

```ebnf
StructDecl    ::= "nocopy"? "struct" IDENT GenericParams? "{" FieldList? MethodDecl* "}"
FieldList     ::= Field ( "," Field )* ","?
Field         ::= "pub"? IDENT ":" Type

UnionDecl     ::= "nocopy"? "union" IDENT GenericParams? "{" Variant ( "," Variant )* ","? MethodDecl* "}"
Variant       ::= IDENT ( ":" Type )?

EnumDecl      ::= "enum" IDENT ( ":" PrimType )? "{" Member ( "," Member )* ","? MethodDecl* "}"
Member        ::= IDENT ( "=" "-"? ( INT_LIT | CHAR_LIT ) )?

MethodDecl    ::= "pub"? FnDecl

FnDecl        ::= "unsafe"? "inline"? "fn" IDENT GenericParams? "(" ParamList? ")" Type FromClause? KeepsClause? FnAttr? Block   (* §9.5 *)
FromClause    ::= "from" ( "(" ")" | FromParam ( "," FromParam )* )          (* §12.10 *)
FromParam     ::= "*" ( IDENT | "self" ) | ( IDENT | "self" ) ( "." IDENT )?
KeepsClause   ::= "keeps" Kept ( "," Kept )*
Kept          ::= ClauseParam ( "in" ( IDENT | "self" ) )?
ClauseParam   ::= "*"? ( IDENT | "self" )
FnAttr        ::= ( "@features" | "@multiversion" ) "(" STRING_LIT ( "," STRING_LIT )* ","? ")"   (* §13.4 *)
ParamList     ::= Param ( "," Param )* ","?
Param         ::= "noalias"? IDENT ":" Type

GenericParams ::= "[" GenericParam ( "," GenericParam )* ","? "]"
GenericParam  ::= IDENT ( ":" Constraint )? | "const" IDENT ":" Type | "error" IDENT
Constraint    ::= "Eq" | "Ord" | "Num" | "Int" | "SignedInt" | "UnsignedInt" | "Float"
                | ( "FloatVector" | "IntVector" | "Vector" ) "[" Type "]"
```

The trailing-comma forms and aggregate bodies are strictly LL(1). Because `inline` is a
reserved keyword (§2.4) and never an `IDENT`, variants and enum members (`IDENT`) are
disjoint from `MethodDecl` (`pub`, `unsafe`, `inline`, `fn`): after a `,`, `IDENT` begins another
variant or member, while `pub`, `unsafe`, `inline`, `fn`, or `}` ends the list. In a struct body,
`Field` (`pub`, `IDENT`) and `MethodDecl` (`pub`, `unsafe`, `inline`, `fn`) share only `pub`,
which is resolved by left-factoring: at `{` or after a `,`, `IDENT` begins a `Field`,
`fn`, `inline` or `unsafe` begins `MethodDecl*`, `}` ends the body, and after consuming `pub`, the
next token alone selects a field (`IDENT`) or a method (`fn`, `inline` or `unsafe`). Likewise
`nocopy` and `noalias` are reserved keywords: `Param` chooses on `noalias` vs `IDENT`,
and left-factoring `nocopy` lets the single token after it (`struct` vs `union`) select
`StructDecl` or `UnionDecl`.

### 3.3 Types

```ebnf
Type          ::= "?" Type                          (* optional *)
                | "!" Type                          (* error union *)
                | NamedType "!" Type                (* error union of a named or generic error set, §11.3 *)
                | "{" ErrorNames "}" ( "!" Type )?  (* inline error set or error union, §11.3 *)
                | "infer" "!" Type                  (* inferred return error set, §11.3 *)
                | "*" "mut"? Type                   (* raw pointer *)
                | "[" "]" "mut"? Type               (* slice *)
                | "[" ArrayLen "]" Type             (* array *)
                | "fn" "(" TypeList? ")" Type       (* function pointer *)
                | "struct" "{" FieldList? "}"       (* anonymous struct *)
                | "error"
                | "Self"
                | PrimType
                | NamedType

NamedType     ::= IDENT ( "." ( IDENT GenericArgs? | "[" GenericArgList "]" ) )? ( "." IDENT GenericArgs? )?
GenericArgs   ::= "." "[" GenericArgList "]"
GenericArgList::= GenericArg ( "," GenericArg )* ","?
GenericArg    ::= Type | INT_LIT

ArrayLen      ::= Expr                              (* a constant expression, §5.5 *)
TypeList      ::= Type ( "," Type )* ","?
PrimType      ::= (any reserved type name, §2.4)
```

`NamedType` accepts `Name`, `module.Name`, `Name.[Args]`, `module.Name.[Args]`, and in
generic arguments associated functions/methods such as `Type.method`, `module.Type.method`,
or `Type.[Args].method.[MArgs]`. After the `.`, the next token (`IDENT` or `[`) decides
which form it is. `infer` is a reserved keyword (§2.4), so `infer!Type` is selected on
the single token `infer` with strictly LL(1) parsing, and is valid only as the return
type of a private (`fn`, non-`pub`, non-`export`, non-`extern`) non-host function
(§11.3).

### 3.4 Statements

```ebnf
Block         ::= "{" Stmt* "}"

Stmt          ::= LetStmt
                | IfStmt | WhileStmt | LoopStmt | ForStmt | MatchStmt
                | ReturnStmt | BreakStmt | ContinueStmt
                | DeferStmt | DiscardStmt
                | Block | "unsafe" Block             (* §12.9 *)
                | ExprStmt

LetStmt       ::= "let" "mut"? IDENT ( ":" Type )? "=" ( "undefined" | Expr ) ";"
ExprStmt      ::= Expr ( AssignOp Expr )? ";"
DiscardStmt   ::= "_" "=" Expr ";"
AssignOp      ::= "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "+%=" | "-%=" | "*%="
                | "&=" | "|=" | "^=" | "<<=" | ">>="

IfStmt        ::= "if" ( Expr | "let" Patterns "=" Expr ) Block ( "else" ( IfStmt | Block ) )?
WhileStmt     ::= Label? "while" ( Expr | "let" Patterns "=" Expr ) Block
LoopStmt      ::= Label? "loop" Block
ForStmt       ::= Label? "for" ( "&" "mut"? )? IDENT "in" Expr ( ".." Expr )? Block
Label         ::= IDENT ":"
MatchStmt     ::= "match" Expr "{" MatchArm* "}"
MatchArm      ::= ( Patterns | "else" ) "=>" Block
Patterns      ::= Pattern ( "," Pattern )*
Pattern       ::= "." IDENT ( "(" IDENT ")" )?      (* union variant *)
                | "error" "." IDENT                 (* error value *)
                | "-"? INT_LIT | CHAR_LIT | "true" | "false"

ReturnStmt    ::= "return" Expr? ";"
BreakStmt     ::= "break" IDENT? ";"
ContinueStmt  ::= "continue" IDENT? ";"
DeferStmt     ::= ( "defer" | "errdefer" ) ( Block | ExprStmt )
```

Assignment and expression statements share one production because both begin with an
expression. Whether the left-hand side is assignable is checked afterwards (§7.2). This
is the standard LL(1) factoring. So is `unsafe` at the start of a statement: the token
after it, `{` or `(`, selects a block or an expression. In `LetStmt`, `undefined` is a reserved keyword (§2.4)
recognized only immediately after `=`, keeping the choice between `undefined` and `Expr`
strictly LL(1).

### 3.5 Expressions

```ebnf
Expr          ::= BinExpr ( "catch" Handler | "??" OptHandler )?
Handler       ::= ( "|" IDENT "|" )?
                  ( "return" Expr? | "break" IDENT? | "continue" IDENT? | Block | BinExpr )
OptHandler    ::= "return" Expr? | "break" IDENT? | "continue" IDENT? | Block | BinExpr

BinExpr       ::= UnaryExpr ( BinOp UnaryExpr )*
BinOp         ::= "*" | "/" | "%" | "*%"
                | "+" | "-" | "+%" | "-%"
                | "<<" | ">>" | "&" | "|" | "^"
                | "==" | "!=" | "<" | "<=" | ">" | ">="
                | "and" | "or"

UnaryExpr     ::= ( "-" | "-%" | "~" | "not" | "&" "mut"? ) UnaryExpr
                | PostfixExpr

PostfixExpr   ::= PrimaryExpr PostfixOp*
PostfixOp     ::= "." ( IDENT | "*" | "{" FieldInits "}" | "[" GenericArgList "]" )
                | "(" ArgList? ")"
                | "[" IndexOrSlice "]"
                | "!"
IndexOrSlice  ::= Expr ( ".." Expr? )?
                | ".." Expr?

PrimaryExpr   ::= IDENT | "Self"
                | INT_LIT | FLOAT_LIT | STRING_LIT | CHAR_LIT | "true" | "false"
                | "(" Expr ")"
                | "unsafe" "(" Expr ")"             (* §12.9 *)
                | "." "{" FieldInits "}"           (* struct literal, type from context *)
                | "." "none"                        (* empty optional, type from context *)
                | "." "some" "(" Expr ")"           (* populated optional *)
                | "[" "]"                           (* empty slice literal, type from context *)
                | "[" Expr ( ";" Expr | ( "," Expr )* ","? ) "]"   (* array literal *)
                | "error" "." IDENT
                | BuiltinCall

FieldInits    ::= ( FieldInit ( "," FieldInit )* ","? )?
FieldInit     ::= IDENT ":" Expr
ArgList       ::= Expr ( "," Expr )* ","?
```

`BinExpr` is parsed as a flat sequence, and the tree is then built by the partial-order
rules in §7.4. The flat parse is LL(1). Building the tree is a deterministic
post-pass that needs no symbol information.

**Why struct literals are `T.{ … }` and not `T { … }`.** A bare `IDENT {` is ambiguous in
positions such as `if x == Point { … }`. It is unclear whether the `{` starts a struct
literal or the `if` body. Rust resolves this with context-sensitive restrictions. Axiom
avoids the problem at the token level: a struct literal always begins with `.{`.

### 3.6 Builtin calls

```ebnf
BuiltinCall   ::= BUILTIN "(" BuiltinArgs? ")"
BuiltinArgs   ::= BuiltinArg ( "," BuiltinArg )* ","?
BuiltinArg    ::= Type | Expr        (* chosen by the builtin's signature, Appendix A *)
```

An unknown builtin name is a compile error (`E0120`) raised by the parser.

---

## 4. Modules, Names and Scopes

### 4.1 Modules

A module is an entry `.ax` file together with any part files it includes via `import part`
(by default, a single `.ax` file). `import "path.ax" as name;` binds `name` to that
module's `pub` declarations. Paths are relative to the importing file, with `/` between
their parts on every host: an absolute path (`/a/b.ax`, `C:/a/b.ax`) or one containing `\`
or a NUL byte is `E0218`.
A path beginning with `std/` resolves to the standard library, for example
`import "std/mem" as mem;`, and one beginning with `lib/` to the libraries released with it,
for example `import "lib/encoding/csv" as csv;`: the directory named `lib` beside the
standard library's (so `lib/` beside `std/` in a release and in the source tree; the
compiler finds the standard library from `--std=<dir>`, else `AXIOM_STD`, else next to its
executable). The standard library (`std/`, the core) is what every program and the compiler
itself build on: it imports only itself. The libraries (`lib/`: protocols, formats,
compression, cryptography, text processing, graphics and audio) may import the standard
library and each other. A path beginning with `pkg:` names a module of another package
(§4.6). The rest of a `std/` or `lib/` path, and of a `pkg:name/` path, may not have a `..`
part, so that it stays inside the library or the package's `src` (`E0218`). An import of a
module that has left the standard library (for the libraries, or `crypto/md5`, `sha1`,
`sha2`, `sha3` and `random`, which are `std/hash/...` and `std/os/random`) is `E0211` with a
machine fix that imports it where it is. The `.ax` extension may be left out. A path that doesn't resolve to a readable file
is `E0211`.

A module in a directory named `internal`, or below one, may be imported only by modules in
the tree rooted at that directory's parent, as in Go: `a/b/internal/c.ax` by `a/b/x.ax` or
`a/b/d/y.ax`, not by `a/z.ax`. Any other import of it is `E0219`. The rule applies to the
standard library and the libraries too, so `lib/x/internal/...` can be imported only from
`lib/x`, and `std/internal/...` (the runtime among it) only from `std` and from `lib`, which
is released with it.

Inter-module import cycles are a compile error (`E0210`) in v0.1.

**Multi-file modules (`import part`).** A module's entry file may split its implementation
across multiple `.ax` files using `import part "sub.ax";`:

```ebnf
ImportDecl ::= "import" ( STRING_LIT "as" IDENT ";"
                        | "part" STRING_LIT ";"
                        | "host" STRING_LIT? "{" HostFnDecl* "}" )
```

`part` is a reserved keyword (§2.4) with strictly LL(1) parsing directly after `import`,
and `import part` paths follow the same path-resolution rules relative to the entry file
(`E0218`, `E0211`, `E0219`).

- **Entry file only:** Only a module's entry file may declare `import part`. Using
  `import part` inside a part file, or importing a part file directly via
  `import "part.ax" as name;`, is a compile error (`E0221`).
- **Single ownership:** A file MUST NOT be claimed as a part more than once in the same
  module or claimed by more than one module (`E0222`).
- **Shared module namespace:** All parts of a module belong to the same module namespace.
  Top-level declarations (including module-private types, functions, constants, globals,
  and named or inline error declarations) and private struct/union fields or private methods
  are shared across the entry file and all its parts, and functions/types in different
  parts may mutually call or reference one another without triggering `E0210`. Duplicate
  top-level names across files of the same module remain `E0201`.
- **File-scoped imports:** `import "path" as alias;` declarations are scoped to the
  individual `.ax` file in which they appear, so each part explicitly declares its own
  imports and remains locally self-contained; different files of the same module may bind
  different aliases or bind the same alias to different modules.

### 4.2 Visibility

- `pub` makes a top-level item, a method, or a struct field visible to importing modules.
- Named struct fields without `pub` are private to their declaring module; accessing or
  constructing a non-`pub` field from another module is `E0203`. Anonymous struct
  (`struct { ... }`) fields and union variants remain visible wherever their type is
  visible.
- `export` makes a function a WebAssembly export (§14.2). An exported function is not
  automatically `pub`.

### 4.3 Declaration order

Top-level declarations may appear in any order. Name resolution has two steps: first
collect the names of all top-level items in all modules, then check function bodies in a
single pass. No forward declarations or header files are needed.

Inside a block, a local is visible from the statement after its `let` to the end of the
block.

### 4.4 No shadowing

A local variable or parameter MUST NOT have the same name as any of the following
(`E0204`):

- another local that is in scope,
- a parameter of the enclosing function,
- a top-level item of the current module,
- an import alias.

This rule removes a whole class of "which `x` is this?" misreadings. The diagnostic
suggests a fresh name.

### 4.5 `Self`

Inside a `struct` or `union` body, `Self` refers to the enclosing type, both as a type and
as an expression-level namespace (for example `Self.init(…)` or `Self.{ … }`).

### 4.6 Packages

A **package** is a directory with a `axiom.toml` manifest and its sources under `src/`.
Packages are the unit of distribution and of dependency management. Modules stay the unit
of naming and visibility: a package adds no new visibility level, and whatever a
package's modules mark `pub` is visible to modules that import them.

```
geometry/
  axiom.toml
  src/
    lib.ax            # entry module: import "pkg:geometry"
    shapes/circle.ax  # import "pkg:geometry/shapes/circle"
```

`axiom new <name>` creates this layout, with a manifest, an entry module and a test.

#### 4.6.1 The manifest

The manifest is written in a small subset of TOML: `[section]` headers, `key = "string"`
pairs, inline tables `{ key = "string", ... }`, and `#` comments. No other TOML syntax
is accepted.

```toml
[package]
name = "geometry"          # required: lower-case letters, digits and '_', not starting with a digit
version = "0.1.0"          # optional; informational
axiom = "0.1"              # optional: the oldest compiler that builds the package
entry = "src/lib.ax"       # optional; default src/lib.ax if it exists, otherwise src/main.ax
c-sources = "csrc"         # optional: a directory of C translation units of the program

[dependencies]
vecmath = { path = "../vecmath" }
json = { git = "https://example.com/json.git", rev = "3f1c2a9d0e5b7c4a8f6e2d1b0c9a8e7f6d5c4b3a" }
```

- An unknown section, an unknown key, a malformed line, an invalid name, or a duplicate
  dependency is `E0215`.
- `c-sources` names a directory of the package (relative to it); every `.c` file in it,
  at any depth, is a C translation unit of a program that uses the package, compiled by
  the compiler's C front end (docs/c.md, "C and Axiom in one program"). One that is not
  a directory of the package is `E0215`.
- `axiom` names the oldest compiler version that builds the package (`a`, `a.b` or
  `a.b.c`; a value that is not a version is `E0215`). A compiler older than that
  (`axiom version`) refuses the package with `E0220`.
- A dependency's key is the name it is imported by. It MUST equal the `name` in the
  dependency's own manifest (`E0215`). Packages can't be renamed on import.
- A **path** dependency is a directory, relative to the manifest's directory. A missing
  directory, or one without a manifest, is `E0217`.
- A **git** dependency MUST pin a commit with `rev`, its full hash of 40 or 64 lower-case
  hex digits (`E0215`). Branches and version ranges
  aren't accepted, so a manifest names exactly one version of each source and builds are
  reproducible without a lock file. The toolchain clones the repository once per
  `(url, rev)` into a cache directory: `$AXIOM_CACHE`, else
  `$XDG_CACHE_HOME/axiom`, else `~/.cache/axiom`, else (with no `HOME`) a new private
  directory for the run. A clone or checkout that fails is
  `E0216`. A cached checkout is never updated in place, because its `rev` can't change.

#### 4.6.2 Imports and visibility between packages

- `import "pkg:name" as x;` imports package `name`'s entry module.
  `import "pkg:name/sub/mod" as y;` imports `src/sub/mod.ax` of that package.
- A module may import `pkg:` names only for its **own package** and the package's
  **direct dependencies**. Anything else is `E0214`, including a dependency of a
  dependency, and a `pkg:` import from a file that isn't in any package. A dependency
  that's needed must be listed, so each manifest is a complete list of what the package
  uses.
- A module belongs to the package whose manifest is in the nearest directory above it.
  The search stops at a directory that anyone may write to (such as `/tmp`): a manifest
  there could have been put there by anyone.
- Relative and `std/` imports work as in §4.1, inside packages too.

#### 4.6.3 One source per name

A build uses **at most one package per name** (`E0213`). If two dependencies (directly
or through other packages) bring in different directories or commits that are both
called `util`, the build fails and names both manifests. v0.1 has no version resolution:
the author settles the conflict by pointing every manifest at the same source.

Dependency cycles between packages are allowed by the manifest rules, but an import
cycle between their modules is still `E0210`.

#### 4.6.4 Building and testing packages

- `axiom build|check|test <dir>`, or no path at all (meaning the current directory),
  works on the package in `<dir>`. `build` compiles the entry module. By default the
  output is named after the package.
- `axiom test <dir>` loads **every** `.ax` file under the package's `src/`, so tests in
  modules that the entry module doesn't import still run. Only the root package's tests
  run; its dependencies' tests don't (§17).
- Modules, not packages, are the unit of compilation, and they are compiled and cached
  separately (§16.7). Generics monomorphize across packages as they do within one.
  Distributing precompiled packages is future work ([#36](https://github.com/paulhankin/axiom/issues/36)).

---

## 5. Types

### 5.1 Integers

| Type | Size (bytes) | Range |
|---|---|---|
| `u8`, `i8` | 1 | 0…2⁸−1, −2⁷…2⁷−1 |
| `u16`, `i16` | 2 | 0…2¹⁶−1, −2¹⁵…2¹⁵−1 |
| `u32`, `i32` | 4 | 0…2³²−1, −2³¹…2³¹−1 |
| `u64`, `i64` | 8 | 0…2⁶⁴−1, −2⁶³…2⁶³−1 |
| `usize`, `isize` | target | 4 bytes on `wasm32`, 8 bytes on `wasm64` and 64-bit native |

Signed integers are two's complement. All integers are little-endian in memory.
Alignment equals size.

### 5.2 Floating point

`f32` and `f64` are IEEE 754-2019 binary32 and binary64 (§7.7 gives the arithmetic
rules). Alignment equals size.

### 5.3 `bool`

`bool` occupies one byte: `0` is `false` and `1` is `true`. Loading a `bool` from memory
whose byte is any other value yields `true` (a **normalizing load**), so a corrupted byte
cannot become UB.

### 5.4 `void`

`void` is the zero-size type. A function returning `void` produces no value. `*void` and
`*mut void` are opaque pointers that MUST be converted with `@ptr_cast` before they can be
dereferenced. `void` cannot be the type of a local, field or array element.

### 5.5 Arrays: `[N]T`

An array holds `N` contiguous `T` values. `N` is a constant expression of an integer type,
evaluated by the compiler (§7.6): an integer literal, a `const`, or an expression of
those such as `[MAX_DEPTH + 1]u64`; or a `const` generic parameter by itself (§10.2).
`N` ≥ 0. Arrays are **value types**: assignment and argument passing copy
all elements. Size is `N * size_of(T)` and alignment is `align_of(T)`. `a.len` is the
constant `N` (type `usize`).

**Largest object.** No type may be larger than the target's largest object:
2³¹ − 1 bytes on 32-bit targets (`wasm32`) and 2⁴⁷ bytes (128 TiB) on 64-bit ones, so
that every size and offset fits in an `isize`. An array's length is limited the same
way. An array, struct, union or error union type that is larger, written anywhere or
made by instantiating a generic type, is a compile error (`E0473`) at the type or at
the declaration of the struct or union; one that only instantiating a generic function
makes (`G.[N]` in the body of `fn f[const N: usize]`) is reported where the non-generic
code that the instantiation comes from names the instance (`f.[0x2000_0001](…)`).
The program's globals together, laid out one after another, each at its alignment,
are limited the same way (`E0473` at the first global that does not fit), so that on
`wasm32` they leave room in its 4 GiB memory for the stack and the heap. A function
whose locals need more stack than a frame may hold is `E0473` too (§12.2). Sizes are
computed exactly: they never wrap.

### 5.6 Slices: `[]T` and `[]mut T`

A slice is a fat pointer `{ ptr: *T, len: usize }` with that exact layout (pointer first).
The fields `.ptr` and `.len` are readable but not assignable. Every index `s[i]` is
bounds-checked and traps when `i >= s.len` (§7.8). Through a `[]T`, elements are read-only.
Through a `[]mut T`, they are readable and writable. An empty slice literal `[]` takes its
slice type from context (`E0502` otherwise) and produces a length-0 slice whose `.ptr` is
`@ptr_from_int(*T, @align_of(T))` (non-zero, preserving the `?[]T` niche).

### 5.7 Raw pointers: `*T` and `*mut T`

A raw pointer is the address of a byte in memory (§12.1). It has the same size as `usize`.
Pointers are **non-nullable in the type system**: the language has no `null` literal. The
only operations on pointers are:

- dereference: `p.*`, which is a place expression and is writable only for `*mut T`
- field access with one level of auto-deref: `p.field` means `p.*.field` (§7.9)
- method calls (§9.3)
- `==` and `!=`
- the conversion builtins `@int_from_ptr`, `@ptr_from_int`, `@ptr_cast`, and
  `@slice_from_ptr`
- the offset builtins `@ptr_add` and `@ptr_sub`
- the cache hints `@prefetch` and `@prefetch_write`

There is no pointer arithmetic operator. `@ptr_add(p, n)`, with `p` a `*T` or `*mut T`
and `n` a `usize`, is the pointer `n` elements of `T` past `p`, of the same type as `p`:
the address `@int_from_ptr(p) + n * @size_of(T)` (C's `p + n`, Rust's `p.add(n)`).
`@ptr_sub(p, n)` is the pointer `n` elements before `p` (Rust's `p.sub(n)`). `T` must
not be `void`. Neither ever traps: each is the program's promise that the result stays
inside the object `p` points into (a global, a local, an array, or one block from the
allocator), or just past its end. Compilers rely on the promise to fold constant offsets
into addressing (on WebAssembly, `v128.load offset=16` rather than an add and an overflow
check). The promise is not checked. A result outside the object is a logic bug, like a
wrong `@ptr_from_int` address, but with a weaker guarantee: code compiled on the promise
may have moved or merged the accesses, so loads and stores through it break the access
rule (§12.1) and comparisons with it give unspecified results.

```axiom
let row = unsafe(@ptr_add(base, r * 8));          // base: *f32x4, after checking the matrix's length
acc = acc + unsafe(@ptr_add(row, 1)).* * x;       // the second f32x4 of the row
```

For an offset in bytes, or one that may leave the object, use
`@ptr_from_int(*T, @int_from_ptr(p) + k)`, which is checked arithmetic on the address.

`@prefetch(p)`, with `p` any pointer, is a hint that the program will soon read the
memory at `p`: native compilers start loading its cache line into every level of the
cache (x86 `prefetcht0`, Arm `prfm pldl1keep`). It has no other effect. `p` is evaluated,
but nothing is read: whatever `p` is (past the end of memory, freed, misaligned), it never
traps, and it may compile to nothing (WebAssembly has no prefetch instruction).

```axiom
for i in @as(usize, 0)..n {
    @prefetch(&table[bucket(keys[i])]);   // start the loads, then look the keys up
}
```

`@prefetch_write(p)` is the same hint for memory the program will soon write: native
compilers fetch the line ready to be modified, so that the store that follows does not
have to ask the other cores for it again (x86 `prefetchw` where the function's extensions
include `prfchw` (§13.4), else `prefetcht0`; Arm `prfm pstl1keep`). It reads and writes
nothing, never traps, and may compile to nothing, exactly as `@prefetch` does.

### 5.8 SIMD vectors

| 128 bits | 256 bits | 512 bits | Lane type |
|---|---|---|---|
| `i8x16`, `u8x16` | `i8x32`, `u8x32` | `i8x64`, `u8x64` | 8-bit integer |
| `i16x8`, `u16x8` | `i16x16`, `u16x16` | `i16x32`, `u16x32` | 16-bit integer |
| `i32x4`, `u32x4` | `i32x8`, `u32x8` | `i32x16`, `u32x16` | 32-bit integer |
| `i64x2`, `u64x2` | `i64x4`, `u64x4` | `i64x8`, `u64x8` | 64-bit integer |
| `f32x4` | `f32x8` | `f32x16` | f32 |
| `f64x2` | `f64x4` | `f64x8` | f64 |
| `v128` | `v256` | `v512` | raw bits (no lane interpretation) |

A vector type's size and alignment are its width in bytes: 16, 32 or 64. Every operator and
builtin of §13 applies to every width, lane by lane, with the same results. Where a target's
registers are narrower (WebAssembly, AArch64's Advanced SIMD, x86-64 without AVX), a wider
vector is computed in 128-bit pieces. See §13.

### 5.9 Structs

```axiom
struct Vec2 {
    x: f32,
    y: f32,

    pub fn length_sq(self: Vec2) f32 {
        return (self.x * self.x) + (self.y * self.y);
    }
}
```

**Layout (deterministic).** Fields are laid out **in declaration order**. Each field's
offset is the previous field's end, rounded up to that field's alignment. The struct's
alignment is the largest field alignment, or 1 if there are no fields. Its size is the
end of the last field rounded up to the struct's alignment. The compiler MUST NOT reorder
fields or add padding beyond this rule. The contents of padding bytes are unspecified.
A struct (or union) larger than the target's largest object is rejected (§5.5, `E0473`).

Anonymous struct types `struct { … }` follow the same rules. Two anonymous struct types are
the same type when their field names and field types match exactly, in the same order.

**`nocopy` types.** A `nocopy struct` or `nocopy union` (`nocopy` is a reserved keyword,
§2.4, left-factored before `struct` and `union` for strictly LL(1) parsing) forbids
implicit bitwise copying from places so that owning containers and address-pinned
synchronization types cannot be accidentally aliased or double-freed. `nocopy` propagates
structurally through value containment: any struct, union, array (`[N]T`), optional
(`?T`), or error union (`!T`) containing a `nocopy` type by value is also `nocopy`. Raw
pointers (`*T`, `*mut T`) and slices (`[]T`, `[]mut T`) are always copyable.

- Rvalues (calls, struct/union/array literals, `@swap(&mut a, &mut b)`, `.some(x)`, `catch`,
  `??`, and `e!` on an rvalue) may produce `nocopy` values freely.
- A bare local variable `v` (a parameter too) is *moved* where its value is used: `return v;`,
  `let b = v;`, `dst = v;`, a by-value argument `f(v)` or `self`, struct literal fields
  `S.{ f: v }`, union variant constructors `U.V(v)`, array literals `[v]`, `.some(v)`, the
  fallback of `catch` and `??`, and the operators that unwrap it: `v catch …`, `v ?? …` and `v!`.
  Any later read, address-take (`&v`, `&mut v`), method call, or second move of `v` before
  direct reassignment (`v = …;`) is `E0709`. So is a use of `v` in another argument of the call
  it is moved into, such as `f(&mut v, v)`.
- A `defer` that uses `v` must not run once `v` was moved: leaving its scope while `v` is moved,
  and not assigned since, is `E0709` at the move. An `errdefer` runs only where the scope is
  left by an error, so `errdefer v.deinit(); … return v;` is right, and
  `errdefer v.deinit(); let s = S.{ b: v }; g()!;` is not. An error in the expression that `v`
  is moved into, before it has its value (`return S.{ b: v, n: g()! };`), leaves `v` where it
  was. A deferred statement may itself move `v`; it is moved then for the defers that run after
  it, and after the scope.
- What points into a local that is moved, or came from it, cannot be used after (`E0711`, §12.1).
- An *owner* is a value of a `nocopy` type with a method that releases it: `deinit`, or, in a
  type without one, `close`, `join`, `free`, `destroy` or `detach`. Nothing releases an owner
  implicitly. A path that leaves the scope of a local owner (by an error too) and has neither
  released it, moved it nor left it to a `defer` or `errdefer` is a warning, `W0714`, as is
  assigning to an owner that was not released, and dropping the owner a call returns
  (`make()!.len()`, `_ = make()!;`). In a test and in `main`, a path that ends with an error is
  not reported. The check follows locals, not fields, and does not see every leak. An owner whose
  memory something else has by now is given to `mem.forget`, which releases nothing.
- Copying a `nocopy` value from any other place (including `for x in s`, `match u`, `[e; N]`
  with `N > 1`, or `return s.f` / `return p.*`) is `E0708` (use pointers `*T`/`*mut T`, `for &x`/`for &mut x`,
  `match &u`, `.clone()`, or `@swap(&mut a, &mut b)`). So is `@mem_copy` between slices of a
  `nocopy` type, and `@mem_set` with a value of one.
- A generic body is checked once, for every type its parameters may stand for (§10.5), so a copy in
  it of a value that holds a `T` is no error there. Using the function with a `nocopy` type for
  that `T` is: `v.get(0)` on a `Vec.[String]` is `E0708`, where `v.get_ptr(0)`,
  `v.items()[0].len()` and `v.pop()` are not. The function copies `T` if it copies such a value
  from a place, uses a local of such a type again after giving it away, or uses a function that
  copies with it. Giving a local away once is no copy.
- `unsafe(...)` (§12.9) around such a copy in a generic body, a `@mem_copy`, or the use of a
  copying function says that it is a move: the place it was read from is not used as the value's
  owner again.

### 5.10 Tagged unions

```axiom
pub union Shape {
    Circle: struct { radius: f32 },
    Rect:   struct { width: f32, height: f32 },
    Empty,
}
```

A union value holds exactly one variant. A variant without a `: Type` carries no payload.
Unions are the only form of polymorphism. Axiom has no vtables, inheritance, or interfaces.

**Layout.**

1. Tag type: `u8` if the union has ≤ 256 variants, otherwise `u16`. Unions with more than
   65 536 variants are rejected.
2. Tag values are assigned `0, 1, 2, …` in declaration order.
3. The tag is at offset 0.
4. The payload is at offset `round_up(size_of(tag), A)`, where `A` is the largest payload
   alignment.
5. Size is `round_up(payload_offset + largest_payload_size, max(A, align_of(tag)))`.

If a union is inspected by `match` and its tag holds an out-of-range value, which can only
happen after writing through raw pointers, the program traps (`T0007`).

### 5.11 Function pointer types: `fn(T1, T2) R`

A function pointer is a value that refers to a top-level function or method. Axiom has no
closures and no captured environment. A named function used as a value has function-pointer
type. On WASM, the value is a table index of type `u32` (§14.3). Calling an invalid function
pointer traps (`T0009`), which follows WASM `call_indirect` semantics.

### 5.12 Error unions: `!T`

`!T` holds either a value of type `T` or a value of type `error` (§11). Its layout is exactly
`struct { code: u16, value: T }`. `code == 0` means success. When `code ≠ 0`, the contents
of `value` are unspecified. `S!T`, for a named error set `S` (§11.3), has the same layout
and holds only the errors of `S`.

### 5.13 Optional types: `?T`

`?T` holds either a value of type `T` (`.some(v)`) or nothing (`.none`). `T` cannot be
`void` (`E0404`). `.none` takes its `?T` type from context (`E0502` without context);
`.some(v)` takes its inner type from context or from `v` itself.

`?T` has a deterministic layout with niche optimization:

- `?*T`, `?*mut T`, and `?fn(…)`: pointer size and alignment; bit pattern `0` is `.none`.
- `?bool`: 1 byte (`0` = `false`, `1` = `true`, `2` = `.none`).
- `?[]T` and `?[]mut T`: two words (`{ ptr, len }`); `.ptr == 0` is `.none` (valid
  slices, including `[]`, use non-zero aligned pointers).
- All other `?T` (including `??T`): `struct { has: bool, value: T }`.

### 5.14 The `error` type

`error` is a 16-bit code. Code 0 is reserved and never names an error. Every name declared
in any `error { … }` block in the program is assigned a distinct non-zero code (§11.1).
A named error set `S` (§11.3) is also a type: an `error` that holds only the errors of `S`.

### 5.14 Enums

```axiom
pub enum Align: u8 {
    START,
    END,
    LEFT = 5,
    RIGHT,

    pub fn is_side(self: Align) bool {
        return (self == Align.LEFT) or (self == Align.RIGHT);
    }
}
```

An enum is a distinct type whose values are its **members**, named constants of an integer
**representation**. `Align.START` is a member (with a module: `text.Align.START`). Enums
name one choice among several: an alignment, a mode, a kind. A set of bit flags stays a
plain integer, because the flags combine with `|`.

- **Values.** A member without `= value` is one more than the member before it, and the
  first is `0`. Values must be distinct (`E0309`), and an enum has at least one member
  (`E0304`).
- **Representation.** `enum Name: T` stores members as the integer type `T` (`E0308` for
  any other type; `E0503` if a value does not fit). Without `: T`, it is the smallest of
  `u8`, `u16`, `u32`, `u64` that holds every value, or of `i8` … `i64` if one is negative.
  Size and alignment are those of the representation, so an enum can stand in a struct
  laid out for a file format or a C API.
- **Operations.** `==` and `!=` between two values of the same enum (§7.3), and `match`
  with `.MEMBER` arms (§8.6). Nothing else: no arithmetic, no ordering, no integer
  literal in place of a member, and `@as`, `@int_cast`, `@truncate` and `@bit_cast` do not
  apply. An enum satisfies `Eq` (§10.5).
- **Conversions.** `@int_from_enum(x)` is the member's value, in the representation type.
  `@enum_from_int(E, n)` takes any integer and gives the member whose value is `n`; it
  traps (`T0007`) if there is none, and a constant `n` that names no member is `E0826`.
- **Methods** are declared inside the braces, after the members, as in structs (§9.2).
- **Constants.** `const DEFAULT: Align = Align.LEFT;` is allowed, and members are constant
  expressions in global initializers.

Only writes through raw pointers can give an enum a value that is not a member. A `match`
without `else` on such a value traps (`T0007`), as for unions (§5.10).

---

## 6. Conversions

### 6.1 Implicit conversions (the complete list)

The following are the **only** conversions the compiler performs without being asked:

1. **Untyped literal typing.** An integer, float or character literal takes the type the
   context expects. An integer literal's value must be exactly representable (`E0503`
   otherwise). A float literal is rounded to the nearest value of the target float type
   (ties to even), so `let x: f32 = 0.1;` is valid. An expression of untyped literals takes
   the type as a whole: its float literals are rounded to it and its operations rounded as
   at run time (§7.7), so `let y: f32 = 16777216.0 + 1.0 + 1.0;` is 16777216 (an integer
   part such as `7 / 2` is evaluated exactly, as integers, first).
2. **Mutability weakening.** `[]mut T → []T`, `*mut T → *T`, `?[]mut T → ?[]T`, and `?*mut T → ?*T`.
3. **Optional wrapping.** A `T` converts implicitly to `?T` (when the target is `?T`, including `.some` wrapping).
4. **Error-union wrapping.** A `T` or an `error` converts to `!T` in a `return` statement,
   an assignment, or an argument passed to a `!T` parameter.

If an untyped literal has no contextual type, the compiler reports an error (`E0502`,
"cannot infer type of literal") and suggests an annotation. For example, `let x = 0;` is an
error, while `let x: u32 = 0;` and `let x = n + 1;` (where `n: u32`) are fine.

### 6.2 Explicit conversions

All other conversions use builtins (Appendix A):

| Builtin | Meaning | Failure |
|---|---|---|
| `@as(T, x)` | Lossless numeric widening (for example `u8 → u32`, `i16 → i64`, `u32 → i64`, `f32 → f64`), and `bool` to any integer type (`false` is 0, `true` is 1) | A conversion that can lose information is a compile error (`E0510`) |
| `@int_cast(T, x)` | Integer-to-integer conversion, checked at runtime | Traps if the value is out of range (`T0004`) |
| `@truncate(T, x)` | Integer-to-integer conversion keeping the low bits. To a type at least as wide, the value is first extended by `x`'s type (sign-extended if it is signed, zero-extended if not), then read as `T`: `@truncate(u32, @as(i8, -2))` is `0xFFFFFFFE` | Never fails |
| `@int_from_float(T, x)` | Truncates toward zero and **saturates** | Never fails. NaN becomes 0 (matches WASM `trunc_sat`) |
| `@float_from_int(T, x)` | Rounds to nearest, ties to even | Never fails |
| `@float_cast(T, x)` | `f64 → f32` with round-to-nearest-even | Never fails |
| `@bit_cast(T, x)` | Reinterprets bits. Sizes must match | Size mismatch is a compile error (`E0512`) |
| `@int_from_enum(x)` | An enum member's value, in the representation type (§5.14) | Never fails |
| `@enum_from_int(E, n)` | The member of enum `E` whose value is `n` | Traps if there is none (`T0007`) |
| `@int_from_ptr(p)` | Address as `usize` | Never fails |
| `@ptr_from_int(P, n)` | `usize` to pointer type `P` | Never fails. Any address is valid to form; what it may access is §12.1's rule |
| `@ptr_cast(P, p)` | Changes the pointee type | Never fails. Alignment is not semantic (§12.5) |

---

## 7. Expressions

### 7.1 Evaluation order

Evaluation is strictly **left to right**. This applies to:

- the operands of a binary operator, where the left is fully evaluated before the right,
- function and builtin arguments,
- field initializers, which are evaluated in written order (and must be written in
  declaration order, §7.10),
- array literal elements,
- the index expression, which is evaluated after the indexed expression.

For an assignment `lhs op= rhs`, the place `lhs` is evaluated first (including any index
bounds checks), then `rhs` is evaluated, and then the store happens.

### 7.2 Places

A **place** is an expression that denotes a memory location:

- a local or global variable,
- `p.*` where `p` is a pointer,
- `e.f` where `e` is a place or a pointer,
- `e[i]` where `e` is an array place, a slice, or a pointer to an array.

A place is **mutable** if it is any of the following:

- a `let mut` variable,
- a field or element of a mutable place,
- `p.*` or `p.f` where `p: *mut T`,
- `s[i]` where `s: []mut T`.

Immutability is **transitive through field projection**: projecting a field of pointer or
slice type (`*mut U`, `[]mut U`, or an optional, error-union, or array containing one)
through an immutable pointer (`*S`) or immutable slice (`[]S`) weakens `*mut U` to `*U`
and `[]mut U` to `[]U` (§7.9). Using such a weakened value where a mutable pointer or
slice is required is `E0707`.

The left-hand side of an assignment must be a mutable place (`E0701`).

### 7.3 Operators

| Family | Operators | Operand types | Notes |
|---|---|---|---|
| **M**ultiplicative | `*` `/` `%` `*%` | int, float (`%` int only) | `/` and `%` trap on divisor 0. Integer `*` traps on overflow, `*%` wraps (§7.6) |
| **A**dditive | `+` `-` `+%` `-%` | int, float | Integer `+` and `-` trap on overflow (§7.6). The `%`-suffixed forms always wrap, int only |
| **S**hift | `<<` `>>` | int; the count may be any unsigned int | §7.6 |
| **B**itwise | `&` `\|` `^` | int, SIMD int, `v128` | each operator is its own family: `&`, `\|`, `^` |
| **C**omparison | `==` `!=` `<` `<=` `>` `>=` | int, float; `==`/`!=` also on bool, pointer, error, fn pointer, enum | result `bool` |
| Logical-**and** | `and` | bool | short-circuit |
| Logical-**or** | `or` | bool | short-circuit |

The logical operators are the keywords `and`, `or` and `not`. That leaves `!` to error
propagation (`e!`) and error-union types (`!T`), with no lexical ambiguity between them.

Both operands of a binary operator must have the **same type**, after literal typing
(`E0412` otherwise), except that `==` and `!=` between `*mut T` and `*T` coerce `*mut T`
to `*T`. Axiom has no implicit widening, and mixed `u32 + u64` is an error.

Structs, unions, arrays and slices do not support `==`. Compare them field by field or
with `@mem_eq` (Appendix A).

### 7.4 Operator precedence: a partial order

Axiom does not use a total precedence table. Precedence is a **partial order**. The
relationships everyone agrees on are defined. Any other combination of operators must be
**parenthesized**, and otherwise it is a compile error (`E0150`, with a machine-applicable
fix that inserts the parentheses).

**Ordering relation** (read `X > Y` as "X binds tighter than Y"):

```
M > A > C
S > C,   & > C,   | > C,   ^ > C
C > and, C > or
```

The relation is transitive, so every arithmetic, shift, and bitwise operator binds
tighter than `and` and `or`. `and` and `or` are **unordered** with respect to each other.

**Associativity.**

- **M**, **A**, `&`, `|`, `^`, `and`, and `or` are left-associative within their own
  family. For example, `a - b + c` is `(a - b) + c`.
- **S** does not chain. `a << b << c` is `E0150`.
- **C** is non-associative. `a < b < c` is `E0150`.

**The rule.** Build the tree from the flat operator sequence by precedence climbing with
these levels: M = 5; A, S, `&`, `|`, `^` = 4; C = 3; `and` = 2; `or` = 1. Operators on the
same level are left-associative. Then, for every binary node whose unparenthesized operand
is itself a binary node, one of the following must hold:

- the operand's operator binds tighter than the node's operator in the partial order, or
- both operators are in the same chainable family.

If neither holds, the program is rejected with `E0150`.

| Expression | Result |
|---|---|
| `a + b * c` | `a + (b * c)` |
| `i < chunks * 4` | `i < (chunks * 4)` |
| `x > 0 and y > 0` | `(x > 0) and (y > 0)` |
| `a + b & c` | **E0150**: `+` and `&` are unordered |
| `x & mask == 0` | `(x & mask) == 0`. Unlike C, `&` binds tighter than `==`, so the classic C bug cannot occur |
| `a << 2 + 1` | **E0150**: `<<` and `+` are unordered |
| `a or b == c` | `a or (b == c)` |
| `a and b or c` | **E0150**: `and` and `or` are unordered ([#22](https://github.com/paulhankin/axiom/issues/22)) |
| `a < b == c` | **E0150** |

Unary operators bind tighter than all binary operators. Postfix operators bind tighter
than unary operators: `-a.b` is `-(a.b)`, and `&a[i]` is `&(a[i])`.

### 7.5 Unary operators

| Operator | Operand | Meaning |
|---|---|---|
| `-x` | signed int, float, SIMD (float or signed int lanes) | Negation. For integers, `-MIN` overflows: it traps by default, and `-%x` wraps to `MIN` (§7.6) |
| `-%x` | signed or unsigned int, SIMD int | Wrapping negation, in every overflow mode |
| `~x` | int, SIMD int, `v128` | Bitwise NOT |
| `not x` | bool | Logical NOT |
| `&x` | any value | Address, of type `*T` |
| `&mut x` | mutable place | Address, of type `*mut T` |

Applying `-` to an unsigned type, or a vector of unsigned lanes, is a compile error (`E0520`).
Use `-%` or subtract from 0.

`&x` of a place is the place's address. `&x` of any other value (a call's result, an
arithmetic result, a literal) materializes the value in a hidden local of the enclosing
function, and is that local's address: `f(&cfg.with_threads(2))` passes the builder's
result by pointer. The local lives until the function returns, so the pointer stays
valid for the rest of the function. `&mut` of a temporary is a compile error (`E0703`).

### 7.6 Integer arithmetic semantics

**Overflow traps.** `+`, `-`, `*` and unary `-` on integers, the compound assignments
built from them (`+=`, `-=`, `*=`), `MIN / -1` and `@abs(MIN)` trap (`T0002`) when the
mathematical result is not representable in the type. For example, with `x: u8 = 250`,
`x + 10` traps; with `m: i32 = @min_value(i32)`, `-m`, `m * -1`, `m / -1`, `@abs(m)` and
`m - 1` trap. This is the meaning in every build, at every optimization level, on every
target.

**Wrapping is spelled.** `+%`, `-%`, `*%` and unary `-%` compute their result **modulo
2ⁿ**, where `n` is the bit width: the result is the one value of the type congruent to
the mathematical result (`x +% 10` is `4`; `-%m`, `m *% -1` and `m -% 1` are `m`, `m` and
`@max_value(i32)`). They wrap in every overflow mode, so code that relies on wrapping
(hashes, checksums, random number generators) says so. Use `@add_checked`, `@sub_checked` and `@mul_checked` (which
return `error.Overflow`) where an overflow must be detected, for example in sizes computed
from untrusted input, and `@add_sat`, `@sub_sat` and `@mul_sat` to clamp (Appendix A).

**Overflow modes.** A build may ask for another overflow mode with a compiler flag
(§16.1). They are aids for migrating and measuring, not the language's meaning:

- `trap` (the default): as above.
- `wrap` (`--overflow=wrap`): `+`, `-`, `*`, unary `-`, `MIN / -1` and `@abs(MIN)`
  wrap, as their `%` spellings do (`@abs(MIN)` and `MIN / -1` are `MIN`). A program
  that overflows nowhere behaves the same in both modes.
- `report` (`--overflow=report`): as `wrap`, but the first time an operation that `trap`
  checks overflows at a source location, the program writes one line naming the location
  and the code (`file:line:col: integer overflow (T0002), wrapped: a + b`) to its
  standard error, or appends it to the file that the environment variable
  `AXIOM_OVERFLOW_LOG` names, and goes on with the wrapped value. One run of a test
  suite so finds every site that overflows, to spell with `%` where the wrap is intended
  or to fix.

In every mode, the `%`-suffixed operators, the `@atomic_*` arithmetic and integer vector
arithmetic (§13.1) wrap, and the `_sat` and `_checked` builtins behave as their names say.
The overflow mode is the **only** way build configuration can change a program's meaning,
and only for a program whose arithmetic overflows. Optimization level (`-O0`…`-O3`) MUST
NOT change observable behavior.

Why trap by default: an unintended overflow is a wrong answer that goes on silently,
and a trap names the place. The check costs little where the processor has an overflow
flag, and an optimizer leaves out the checks that the ranges of the operands show cannot
fail (a counter below its limit, a difference of ordered values); measured over the
compiler and its benchmarks the cost is within a few percent. A reduction written with `+` is
harder to vectorize, as the trap depends on the order of the additions: an optimizer can do it
only where it can tell that none of them overflowed (a sum of elements narrower than 64 bits), so
a loop that may wrap is written with `+%`. Trapping
in debug builds and wrapping or saturating in release builds was rejected because tested
and shipped programs would differ. A C program (§14.5) keeps C's arithmetic: the overflow
mode does not apply to it.

**Division.** `/` truncates toward zero. `%` gives a result with the sign of the dividend,
so `a == (a / b) * b + (a % b)` (with wrapping arithmetic, this holds for `MIN / -1` too).
A divisor of 0 traps (`T0003`) in **every** mode. `MIN % -1` is `0`.

**Shifts.** A shift has its mathematical meaning for **every** count, including counts at or
above the bit width. Let `x` have `n` bits and let the count be `k`:

- `x << k` is `x · 2ᵏ` reduced modulo `2ⁿ`: bits shifted out of the top are discarded.
  When `k ≥ n` the result is `0`. `<<` never traps, in any overflow mode.
- For unsigned `x`, `x >> k` is `⌊x / 2ᵏ⌋`, so `k ≥ n` gives `0`.
- For signed `x`, `x >> k` is the arithmetic shift `⌊x / 2ᵏ⌋`, which rounds toward −∞. When
  `k ≥ n` the result is `0` if `x ≥ 0` and `-1` if `x < 0`.

For example, with `x: u32 = 0xFFFF_FFFF`, `x << 40` is `0` and `x >> 40` is `0`.

The count may be any **unsigned** integer type, independently of `x`'s type. This is the
one exception to the same-type rule in §7.3. An untyped literal count is typed as `u32`. A
signed count is a compile error (`E0525`); converting it explicitly makes the negative case
visible.

*Codegen note:* WebAssembly's `i32.shl` family takes the count modulo the width. When `k` is
not a constant known to be less than `n`, the compiler emits a compare-and-select.

**Constant evaluation.** An integer operation whose operands are all constants is
evaluated by the compiler: in a `const` initializer or an array length, and anywhere else
(`A + 100` for a `const A: u8 = 200`). There, an overflow of `+`, `-`, `*`, unary `-` or
a conversion to the expression's type is a compile error (`E0530`) in every mode: an
expression that always overflows is almost certainly a mistake, and the check costs
nothing. Write the `%`-suffixed operators (`A +% 100`) to wrap a constant on purpose.

### 7.7 Floating-point semantics

- IEEE 754 round-to-nearest-ties-to-even is used for all operations.
- Division by zero produces ±∞ or NaN, per IEEE. It does not trap.
- **No contraction.** `a * b + c` MUST NOT be fused into an FMA. Use `@fma` to request one.
- **No reassociation.** Algebraic rewrites that could change a result are forbidden.
  Axiom has no fast-math flag.
- **NaN payloads** of results are unspecified, as in WebAssembly §4.3.3. NaN-ness itself
  is deterministic.
- Comparisons follow IEEE: any comparison with NaN is `false`, except `!=`, which is `true`.
- `%` is not defined for floats. Use `@rem`.

### 7.8 Indexing and slicing

- `a[i]`: `a` is an array, a slice, or a pointer to an array. `i` must be `usize`
  (`E0540`). The program traps if `i >= len` (`T0001`).
- `a[lo..hi]`, `a[lo..]`, `a[..hi]`, `a[..]` produce a slice. The bounds are `usize`.
  An omitted `lo` is 0 and an omitted `hi` is `len`. The program traps unless
  `lo <= hi <= len` (`T0001`).
- The slice of an array must be taken from a place, and it points into that place. The
  slice is `[]mut T` if the place is mutable and `[]T` otherwise.
- Slicing a slice keeps its mutability.

### 7.9 Field access

`e.f` reads field `f`. If `e` has type `*T` or `*mut T` with `T` a struct, `e.f` means
`e.*.f`. This is the only automatic dereference in the language, and it goes exactly one
level deep. `e.len` and `e.ptr` on slices and `e.len` on arrays are built-in fields.

If the base of a struct field access is reached through an immutable pointer (`*S`) or
immutable slice (`[]S`), any `*mut U` or `[]mut U` inside the field's type (directly or
within `?`, `!`, or `[N]`) weakens to `*U` or `[]U`. Obtaining `*mut U` or `[]mut U`
through such a field requires a mutable base (`*mut S`, `[]mut S`, or a direct local
binding). Failing to satisfy a `*mut` or `[]mut` expectation because of this weakening is
`E0707`.

### 7.10 Struct literals

- `T.{ f1: e1, f2: e2 }` constructs a struct of type `T`.
- `.{ … }` constructs a struct whose type comes from the context (a declared `let` type, a
  parameter type, a return type, a field type, or a union payload). Without such a
  context it is `E0503`.
- **Every** field must be given, **in declaration order** (`E0410`, fixable). There are no
  default field values.

### 7.11 Union construction

- `U.Variant(payload)` constructs a variant that has a payload.
- `U.Variant` constructs a variant without one.
- `E.MEMBER` is a member of enum `E` (§5.14).
- The payload expression is typed by the variant, so `.{ … }` works:
  `Shape.Circle(.{ radius: 1.0 })`.

### 7.12 Error propagation `e!` and `catch`

`e!` requires `e: !T` and produces a `T`. If `e` holds an error, the enclosing function
runs its pending `defer`s (§8.8) and returns that error. The enclosing function must itself
return some `!U` (`E0610`).

`e catch H` requires `e: !T` and handles the error with `H`:

| Handler form | Result |
|---|---|
| `catch fallback` | If `e` holds an error, the result is `fallback`, which must have type `T` |
| `catch return x` / `catch break` / `catch continue` | Leaves the function or loop on error |
| `catch { … }` | If `T` is `void`, the block may complete normally, and execution continues after the expression. Otherwise the block MUST NOT complete normally, because there is no value to produce: every path ends in `return`, `break`, `continue`, or `@trap()` (`E0612`) |
| `catch \|err\| …` | Binds the `error` value to `err` in the handler |

`catch` applies to the whole `BinExpr` on its left, so `a + f() catch 0` is `E0150`.
Write `a + (f() catch 0)`.

### 7.13 Optional unwrapping `??`

`e ?? H` requires `e: ?T` (`E0614` otherwise) and evaluates to `T`. If `e` is `.some(v)`,
the result is `v` and `H` is not evaluated. If `e` is `.none`, `H` runs:

| Handler form | Result |
|---|---|
| `?? fallback` | Evaluates to `fallback`, which must have type `T` |
| `?? return x` / `?? break` / `?? continue` | Leaves the function or enclosing loop |
| `?? { … }` | Block must not complete normally (`return`, `break`, `continue`, or `@trap()`, `E0612`) |

Like `catch`, `??` applies to the whole `BinExpr` on its left, so `a + opt ?? 0` is `E0150`;
write `a + (opt ?? 0)`.

### 7.14 Calls

- `f(a, b)` calls a function or function pointer.
- `Module.f(…)` and `Type.f(…)` call qualified functions.
- `x.m(…)` is a method call (§9.3).
- The argument count and types must match exactly (§6.1 for the allowed conversions).

---

## 8. Statements

### 8.1 `let`

`let` introduces an immutable binding and `let mut` a mutable one. Every binding has an
initializer. The type annotation may be omitted when the initializer's type can be
determined (§6.1).

A local's initializer may instead be `undefined`, which leaves its bytes unspecified until
they are written, as memory from the allocator (§12.3): a buffer filled before it is read
need not be cleared first.

```axiom
let mut rows: [64]usize = undefined;   // only rows[0..n] are written, and read
```

`undefined` is a reserved keyword (§2.4) allowed only as the whole initializer of a local
`let` (parsed strictly LL(1) after `=`, §3.4). The binding must be `let mut` (`E0413`: it
could never be written) and must have a type annotation (`E0414`). Only a variable of
**plain data**, integers, floats and vectors and arrays and structs of them, is left
with unspecified bytes:
reading them before they are written gives unspecified values, never poison (§12.3);
an implementation may give them any values, zeroes included (it may zero a variable
small enough to be kept in registers). A variable whose type holds anything else (a
slice, pointer or function pointer, a `bool`, enum, union or error union, at any depth)
is zero-initialized, whatever its size: bytes left on the stack never become a value
the program did not make.

### 8.2 Expression statements and discards

An expression statement's value must be `void`. Discarding any other value is a compile
error (`E0620`). To throw a value away deliberately, write `_ = f();`.

Discarding an error union with `_ =` is also rejected (`E0621`). Handle it with `!` or
`catch` first. This makes it impossible to ignore an error silently.

### 8.3 `if`

The condition must be `bool`; Axiom has no truthiness. Braces are required. `else if`
chains are written as `else if …`.

`if let P = e { A } else { B }` tests `e` against the patterns `P` of a `match` arm
(§8.6): it is exactly `match e { P => { A } else => { B } }`, so the scrutinee and the
patterns follow the rules of `match`, and a binding `.Variant(x)` or `.some(x)` is in
scope in `A` only. The `else` part is optional, and may be another `if` or `if let`.

```axiom
if let .Circle(c) = shape {
    total += c.radius;
}
if let .some(v) = opt {
    total += v;
}
```

### 8.4 `while` and `loop`

`while cond { … }` evaluates `cond` before each iteration. `loop { … }` repeats until it
reaches a `break` or `return`.

`while let P = e { A }` evaluates `e` before each iteration and tests it against the
patterns `P`, as `if let` does (§8.3): it is exactly
`loop { match e { P => { A } else => { break; } } }`. The loop ends the first time `e`
does not match; a binding is in scope in `A` only, and `break` and `continue` in `A`
apply to the loop (a label names it, as for `while`). It is how an iterator (§15.3) is
driven; the call to `next` is written out:

```axiom
let mut lines = str.lines(text);
while let .some(line) = lines.next() {
    count += 1;
}
while let .some(ev) = events.next()! {   // a fallible iterator: E!?T
    handle(ev);
}
```

### 8.5 `for`

`for` has two forms:

1. `for i in lo..hi { … }` evaluates `lo` then `hi` **once** before the loop. Both must have
   the same integer type, which becomes the type of `i`. The body runs for
   `i = lo, lo+1, …, hi−1`. If `lo >= hi`, the body never runs. Inside the body, `i` is
   immutable.
2. `for x in s { … }`, `for &x in s { … }`, and `for &mut x in s { … }` evaluate `s` (an
   array or slice) once and iterate over its elements in order without bounds checks.
   - `for x in s` binds `x: T` to a copy of each element (rejected with `E0708` when `T` is
     `nocopy`).
   - `for &x in s` binds `x: *T` pointing to each element in place (with zero copying).
   - `for &mut x in s` binds `x: *mut T` pointing to each element; `s` must be `[]mut T`
     or a mutable array place (`E0701` / `E0704` otherwise).
   By-reference `for &` / `for &mut` is not allowed on ranges `lo..hi` (`E0706`).

`for` makes no call: it does not drive an iterator (a value with a `next` method,
§15.3), which is written `while let .some(x) = it.next() { … }` (§8.4). A `for` over
one is `E0412`, with a fix that writes that loop: `machine` when the operand is a
mutable variable or a pointer to the iterator (or a field of one) and `next` cannot
fail, otherwise a suggestion, which first declares a `let mut` variable for an operand
that is not such a place.

`break` and `continue` apply to the innermost loop, unless they name a label. A loop
may be labeled, `rows: for r in 0..n { … }`, and `break rows;` or `continue rows;`
(also after `catch`) leaves or restarts that loop from any loop nested in it,
running the pending `defer`s of every loop body left on the way (§8.8). A label is
visible only inside its loop; an inner loop may reuse an enclosing label, and then the
name means the inner loop. Naming no enclosing loop is `E0605`.

### 8.6 `match`

The scrutinee of a `match` must be a union, an optional `?T`, a pointer `*U` or `*mut U`
(where `U` is a union or `?T`), an enum, an integer (character patterns are allowed for
`u8`), `bool`, or `error`.

- **Union**: each arm is `.Variant` or `.Variant(name)`. `name` binds a copy of the
  payload (matching a `nocopy` union or optional place by value with a payload binding is
  `E0708`; match `&u` or `&mut u` instead).
- **Optional (`?T`)**: each arm is `.none` or `.some` / `.some(name)`. `name` binds a
  copy of the payload.
- **Pointer to union or optional (`*U`, `*mut U`)**: arms use the same `.Variant` / `.none`
  / `.some` patterns as `U`, and a payload binding `.Variant(p)` or `.some(p)` binds
  `p: *Payload` (for `*U`) or `p: *mut Payload` (for `*mut U`) pointing directly into the
  scrutinee without copying.
- **Enum**: each arm is `.MEMBER`.
- **Integer**, `bool`, or `error`: each arm is a literal or `error.Name`.
- An arm may list several patterns, separated by commas: `.Sat, .Sun => { … }`. It is
  taken when any of them matches. Such an arm cannot bind a payload (`E0635`), and
  `else` stands alone.
- Arms are tested in order. Each pattern may appear at most once (`E0631`).
- The match must be **exhaustive** (`E0630`). A union, optional, or enum match must list
  every variant (`.none` and `.some` for `?T`) or end with `else`, and so must a match on
  a named error set (§11.3): every error of the set. Integer and `error` matches always
  need `else`.
- An arm body is a block. Axiom has no fall-through.

```axiom
fn area(s: Shape) f32 {
    match s {
        .Circle(c) => { return 3.14159265 * c.radius * c.radius; }
        .Rect(r)   => { return r.width * r.height; }
        .Empty     => { return 0.0; }
    }
}
```

### 8.7 `return`, `break`, `continue`

- `return` with no value is allowed only in a `void` or `!void` function. Such functions
  may also finish by reaching the end of the body; for `!void`, that means success.
- A non-`void` function must `return` on every path (`E0601`). Control-flow analysis
  treats `match`, `if`/`else`, `loop` without `break`, and `@trap()` precisely.

### 8.8 `defer`

`defer S` registers `S` to run when control leaves the **enclosing block**. This includes
normal completion, `return`, `break`, `continue`, `e!` propagation, and `catch return`.

- Deferred statements run in **reverse** order of registration.
- `S` runs with the variable values as they are at exit time. Variables are referenced,
  not captured by value.
- `S` MUST NOT contain `return`, `break`, `continue` that exits `S`, `!`, or a `catch` with
  a leaving handler (`E0640`). A deferred statement cannot change where control goes.
- A `defer` inside a loop body runs at the end of **each** iteration.
- On a **trap**, deferred statements do **not** run.

`errdefer S` registers `S` to run only when control leaves the enclosing block **by
returning an error** from the function: `e!` propagation, `catch return`, or a `return`
whose value is an error, which is decided at run time. Normal completion, `break`,
`continue` and a successful `return` skip it. It is for undoing partial work when a
function fails partway:

```axiom
fn make() !*Pair {
    let p = mem.alloc.[Pair](1)!;
    errdefer unsafe(mem.free(p));          // only if the next line fails
    p[0].buf = mem.alloc.[u8](64)!;
    return &p[0];
}
```

`errdefer` and `defer` statements run in one reverse sequence, and the rules above
apply to both. `errdefer` is a compile error in a function whose return type is not an
error union (`E0641`).

---

## 9. Functions and Methods

### 9.1 Declarations

```axiom
fn name(p1: T1, p2: T2) R { … }
```

- The return type is **mandatory**. Use `void` when there is no value.
- Parameters are immutable bindings. To modify one, copy it into a `let mut`.
- Arguments are passed **by value**, including structs and arrays. To share, pass a
  pointer or a slice.
- Recursion is allowed. Stack exhaustion traps (`T0008`). Native stacks end in a guard
  page. On WebAssembly, frames that live in linear memory (locals whose address is
  taken, large aggregates) are checked on entry against the thread's stack limit,
  since running past the end of a linear-memory stack would otherwise go unnoticed.
  How deep calls can go depends on the target and the optimization level: at `-O2`
  and above, native code leaves a function's frame before a call whose result it
  returns straight away, when the call keeps no record for stack traces (with
  `--stack-traces=off`; §16.4.1) and nothing of the frame is the callee's, so such a
  chain of calls (mutual recursion, say) does not use up the stack.

### 9.2 Methods

A function declared inside a `struct`, `union` or `enum` body is an **associated function**, called
as `Type.name(…)`. If its first parameter is named `self` and has type `Self`, `*Self`, or
`*mut Self`, it is also a **method**.

### 9.3 Method call desugaring

For `x.m(args)`, where `x` has type `T` or is a pointer to `T`, and `T.m` has a `self`
parameter of type `P`:

| `x` is | `P` is `Self` | `P` is `*Self` | `P` is `*mut Self` |
|---|---|---|---|
| a value `T` | `T.m(x, args)` | `T.m(&x, args)` (a temporary `x` gets a hidden local, §7.5) | `T.m(&mut x, args)`: `x` must be a mutable place |
| `*T` | `T.m(x.*, args)` | `T.m(x, args)` | `E0702` |
| `*mut T` | `T.m(x.*, args)` | `T.m(x, args)` | `T.m(x, args)` |

This table is the whole of method-call sugar. Axiom has no multi-level auto-deref, no
`&mut` of temporaries, and no trait lookup.

### 9.4 Function pointers

Using a function name as a value (without a call) produces a function-pointer value.
Calling through it is written like any other call: `a.alloc_fn(a.ctx, n, 8)`. This is a
field access followed by a call, not a method call, because `alloc_fn` is a field.

### 9.5 Inline functions

```axiom
inline fn bit(x: u64, k: u32) u64 { return (x >> k) & 1; }
```

`inline` is a reserved keyword (§2.4) placed directly before `fn`, so function and method
declarations parse strictly LL(1) (§3.2). A function (or method) declared `inline` is
**always inlined** where the compiler inlines at all (at `-O2` and above): every direct
call it can see the body of is replaced by the function's body, whatever its size, so a
small helper called with constant arguments costs what the same code written out would,
the way macros or `#[inline(always)]` are used elsewhere. At `-O0` and `-O1` a call to it
is an ordinary call. It changes no behavior: traps, overflow checks and stack traces are
the same.

- An inline function cannot be recursive, directly or through other inline functions
  (`E0314`, reported at each call on the cycle). Recursion through a function that is not
  inline is allowed.
- It cannot be `export`ed, and cannot have `@features` or `@multiversion` (`E0313`).
- A direct call compiles it with its caller's processor extensions (§13.4): called from a
  function with `@features`, or from a version of a `@multiversion` function, its body is
  compiled for those extensions too, and `@target_has` inside it answers for them. Used as
  a value, it has the build's extensions.
- It may be generic, and it may be used as a value (§9.4); a call through a function
  pointer is an ordinary call.
- Stack traces (§16.4.1) keep its frames. A direct call to it does not record its call
  site; the site is passed to the inlined body, which records it only on the paths that
  need it, before a trap or before calling a function that is not inline. On every other
  path the call costs nothing. (With frame tables, §16.4.1, nothing is recorded at run
  time at all: the inlined code's frames come from the table.) A fault that is not a check (an out-of-bounds raw pointer
  access, say) inside an inlined body is reported as if it were in the caller.
- With separate compilation (§16.7), a call from another module to a non-generic inline
  function is an ordinary call of its own module's copy (unless the call needs other
  processor extensions, above, which compiles a copy in the calling module); a generic
  one is instantiated, and inlined, in every module that uses it.

---

## 10. Generics

### 10.1 Overview

Functions, structs and unions may take **compile-time parameters**. These are either type
parameters or integer constant parameters. Generics are **monomorphized**: each distinct
set of arguments produces its own specialized copy, as if the programmer had written that
copy out by hand. At run time there is no type information, boxing, vtable or dispatch.
Axiom has no compile-time code execution. Instantiation is pure substitution.

```axiom
fn max[T: Ord](a: T, b: T) T {
    if a > b {
        return a;
    }
    return b;
}

pub struct List[T] {
    items: []mut T,
    len: usize,

    pub fn init(capacity: usize) !Self {
        let items = mem.alloc.[T](capacity)!;
        return Self.{ items: items, len: 0 };
    }

    pub fn push(self: *mut Self, x: T) !void {
        if self.len == self.items.len {
            return error.OutOfMemory;
        }
        self.items[self.len] = x;
        self.len += 1;
    }

    pub fn get(self: *Self, i: usize) T {
        return self.items[..self.len][i];
    }
}

fn demo() !void {
    let mut xs = List.[u32].init(16)!;
    xs.push(7)!;
    let a = max(xs.get(0), 3);       // T deduced as u32 from the first argument
    let b = max.[f64](1.5, 2.0);     // explicit type argument
}
```

### 10.2 Generic parameters

```ebnf
GenericParams ::= "[" GenericParam ( "," GenericParam )* ","? "]"
GenericParam  ::= IDENT ( ":" Constraint )?        (* type parameter *)
                | "const" IDENT ":" Type           (* integer or function constant parameter *)
                | "error" IDENT                    (* error-set parameter, §11.3 *)
Constraint    ::= "Eq" | "Ord" | "Num" | "Int" | "SignedInt" | "UnsignedInt" | "Float"
                | ( "FloatVector" | "IntVector" | "Vector" ) "[" Type "]"
```

A parameter list may follow the name of a `fn`, a `struct` or a `union`. The parameters
are in scope in the signature and the body, and also in every field, variant and method of
a generic type. A method of a generic type may declare its own additional parameters, as
in `fn map[U](…)`. Earlier parameters in the same list are in scope in later parameters'
types and vector lane constraints, so one list may write:

```axiom
struct Map[K, V, const HASH: fn(K) u64, const EQ: fn(K, K) bool] { … }
fn dot[S: Float, V: FloatVector[S]](a: []S, b: []S) S { … }
fn retry[error E, T](attempts: i32, f: fn() E!T) E!T { … }
```

A `const` parameter must have either an integer type or a function pointer type `fn(…) R`
(`E0471`). Inside the body, an integer `const` parameter is a constant of that type (usable
both as a value and as an array length, e.g. `[N]f32`), and a function `const` parameter
behaves as a value of its `fn(…) R` type that calls directly to the instantiated function.
An `error` parameter (`[error E]`, `[T, error E]`) binds an error-set parameter usable as
`E` or `E!T`; it is instantiated with an error set (named, inline, or `error`) or deduced
from error-set and error-union arguments (§11.3).

### 10.3 Applying generic arguments: `Name.[Args]`

```ebnf
GenericArgs   ::= "." "[" GenericArg ( "," GenericArg )* ","? "]"
GenericArg    ::= Type | INT_LIT
```

Generic arguments are written the same way in **type and expression position**:

```axiom
let xs: List.[u32] = List.[u32].init(alloc, 16)!;
let p = max.[i64](a, b);
let v: Grid.[f32, 4] = …;
let mut m = Map.[u64, u32, hash_u64, eq_u64].init();
```

**Why `.[`.** In expression position, `Name[` already means indexing and `Name<` already
means less-than. The sequence `.[` is unused, so it keeps the grammar LL(1). It also joins
the existing "dot introduces a special postfix form" family (`.{`, `.*`). Using the same
spelling everywhere means there is one canonical form.

A constant argument is:
- for an integer `const` parameter: an integer literal or the name of an integer `const`,
  including an enclosing integer `const` parameter;
- for a function `const` parameter: the name of a function (`f`, `mod.f`), an instantiated
  generic function (`f.[Args]`, `mod.f.[Args]`), an associated function or method
  (`T.m`, `mod.T.m`, `T.[Args].m`), or an enclosing `const` function parameter.

All argument forms parse as a `Type` (via `NamedType`) or `INT_LIT` and are resolved
during semantic analysis, so the parser still needs no symbol table. Arbitrary expressions
are not allowed as constant arguments; declare a `const` or `fn` for them.

Other rules:

- A generic type must always be fully applied. Writing a bare `List` as a type is
  `E0460`.
- Inside a generic type's body, `Self` is the instantiated type.
- A generic function used as a value must be instantiated first: `max.[u32]` is a
  function pointer, but `max` alone is `E0466`.
- `export fn` and host imports cannot be generic (`E0466`).

### 10.4 Argument deduction

When calling a generic **function**, the argument list may be omitted if every parameter can
be deduced from the argument types:

- Each argument type is matched **structurally** against its parameter type. No implicit
  conversions are applied during matching, with one exception: mutability weakening. For
  example, `[]T` matches `[]mut u32` with `T = u32`.
- Untyped literals do not contribute to deduction. If a parameter could only be deduced
  from literals, the program is rejected with `E0463`. For example, `max(1, 2)` is
  rejected; write `max.[u32](1, 2)`.
- Conflicting deductions are `E0464`. For example, `max(x_u32, y_u64)` deduces two
  different `T`s, and there is no widening to reconcile them.
- The return type and the surrounding context **never** influence deduction.
- Deduction is all-or-nothing: either every argument is given explicitly, or none is.
- For methods, the enclosing type's parameters come from the receiver's type. The method's
  own parameters are deduced from its arguments, or given explicitly:
  `alloc.alloc.[T](n)`.

Types (as opposed to functions) are never deduced. `List.[u32]` must always be written in
full.

### 10.5 Constraints

A generic body is **type-checked once, at its definition**, against the constraints of its
parameters. Any operation on a `T` that the constraint does not permit is a compile error in
the generic itself (`E0461`), even if no instantiation ever uses it. At an instantiation site,
the compiler checks only that the arguments satisfy the constraints (`E0462`).

This means that an error can never surface *inside* a library generic because of the type
argument a caller chose. This is a key property for agents: the error is always reported at
the line the agent wrote.

v0.1 has a closed set of builtin constraints. User-defined constraints are future work
([#25](https://github.com/paulhankin/axiom/issues/25)).

| Constraint | Satisfied by | Additionally permits on values of `T` |
|---|---|---|
| *(none)* | any type except `void` | copy, assign, pass, return; `&`/`&mut`; using `T` in fields, arrays, slices and pointers; `@size_of(T)`, `@align_of(T)` |
| `Eq` | integers, floats, `bool`, pointers, `error`, function pointers, enums | `==`, `!=` |
| `Ord` | integers, floats | everything `Eq` permits; `<` `<=` `>` `>=`; `@min`, `@max` |
| `Num` | integers, floats | everything `Ord` permits; binary `+` `-` `*` `/` |
| `Int` | all integer types | everything `Num` permits; `%`; `+%` `-%` `*%`; shifts; bitwise; `@clz` and similar; `@int_cast`/`@truncate` to or from `T`; `@min_value(T)`/`@max_value(T)` |
| `SignedInt` | `i8` … `i64`, `isize` | everything `Int` permits; unary `-`; `@abs` |
| `UnsignedInt` | `u8` … `u64`, `usize` | everything `Int` permits |
| `Float` | `f32`, `f64` | everything `Num` permits; unary `-`; `@sqrt`, `@floor` and the other float builtins |
| `FloatVector[S]` | float vector types with lane type `S` (`f32x4` … `f32x16`, `f64x2` … `f64x8`) | binary `+` `-` `*` `/`; unary `-`; `@min`, `@max`, `@abs`, `@sqrt`, `@floor`, `@ceil`, `@trunc`, `@nearest`, `@fma`; `@load(T, s)` and `@store(s, v)`; `@load_partial(T, s)` and `@store_partial(s, v)`; `@splat(x)` from `S`; `@reduce_add(v) -> S`; `@dot(a, b) -> S`; `@lanes(T) -> usize` |
| `IntVector[S]` | integer vector types with lane type `S` (`i8x16`/`u8x16` … `i64x8`/`u64x8`) | binary `+` `-` `+%` `-%` `&` `\|` `^` (`*`/`*%` if `S` is concrete non-8-bit); unary `~` (unary `-` if `S` is signed); shifts `<<` `>>`; `@clz`, `@ctz`, `@popcount`; `@min`/`@max` (if non-64-bit), `@abs` (if signed); `@load(T, s)` and `@store(s, v)`; `@load_partial(T, s)` and `@store_partial(s, v)`; `@splat(x)` from `S`; `@reduce_add(v) -> S`; `@lanes(T) -> usize` |
| `Vector[S]` | any lane-typed vector with lane type `S` | binary `+` `-` (and op variants valid for every `S`); `@load(T, s)` and `@store(s, v)`; `@load_partial(T, s)` and `@store_partial(s, v)`; `@splat(x)` from `S`; `@reduce_add(v) -> S`; `@lanes(T) -> usize` |

In `FloatVector[S]`, `IntVector[S]`, and `Vector[S]`, `S` may be a concrete scalar type or an
earlier generic type parameter in the same list (subject to `S` guaranteeing valid lane
types for the constraint: `Float` for `FloatVector[S]`, an integer constraint for
`IntVector[S]`, `Num`/`Int`/`Float` for `Vector[S]`).

A `const` function parameter `const F: fn(…) R` is definition-site checked against its
exact function signature; calling `F(…)` checks arguments and return type directly against
that signature (`E0461` if wrong), and instantiation rejects any function whose signature
does not match after substituting earlier generic arguments (`E0462`).

**Literals in generic code.** An untyped literal is accepted as a value of type `T` only if
it is representable in **every** type that satisfies `T`'s constraint:

| Constraint | Literals accepted |
|---|---|
| `Num`, `Int` | integers `0` … `127` |
| `SignedInt` | integers `-128` … `127` |
| `UnsignedInt` | integers `0` … `255` |
| `Float` | any float literal, and integers exactly representable in `f32` |
| `FloatVector[S]`, `IntVector[S]`, `Vector[S]` | `@splat(x)` takes a value or literal valid for `S` |

A vector generic parameter knows its lane type `S` and queries its compile-time lane count
with `@lanes(V)` (and byte width with `@size_of(V)`). For example, the same reduction works
at any float width:

```axiom
fn dot[S: Float, V: FloatVector[S]](a: []S, b: []S) S {
    let n = @lanes(V);
    let mut acc: V = @splat(0.0);
    let mut i: usize = 0;
    while i < a.len {
        let va = @load_partial(V, a[i..]);
        let vb = @load_partial(V, b[i..]);
        acc += va * vb;
        i += n;
    }
    return @reduce_add(acc);
}
```

For other values, convert explicitly, for example `@int_cast(T, @as(u32, 1000))`. This
conversion traps at run time if `T` cannot hold the value.

Semantics such as overflow behavior, NaN rules and shift behavior are those of the concrete
instantiated type.

### 10.6 Monomorphization

- **Identity.** Two instantiations are the same when all their arguments are identical:
  types by structural identity (§5), integer constants by value, and `const` functions by
  resolved function declaration and generic arguments. `List.[u32]` written in two
  different modules is a single type. Calls to a `const` function generic parameter lower to
  direct calls (enabling full inlining).
- **Layout.** A generic type's layout is determined after substitution, by the rules in §5.
- **Code.** Each distinct instantiation of a function is emitted exactly once per program.
  Its debug and symbol name is its canonical spelling, for example `max.[u32]`.
- **Termination.** Instantiation nesting deeper than 64 levels is `E0465`. An example that
  would otherwise never terminate is `f.[T]` calling `f.[List.[T]]`.

### 10.7 Deliberately absent

Axiom generics have no specialization, overloading, variadic parameters, default
arguments, higher-kinded parameters, compile-time execution, or dynamic dispatch. There are
three ways to make code vary in behavior rather than in type:

- pass a `const` function generic argument, as in
  `fn sort[T, const LESS: fn(T, T) bool](xs: []mut T) void` (zero-overhead direct/inlined calls),
- pass a function pointer explicitly at runtime, as in
  `fn sort_dyn[T](items: []mut T, less: fn(T, T) bool) void`, or
- dispatch over a tagged union with `match`.

---

## 11. Errors

### 11.1 Declaring errors

```axiom
error { OutOfMemory, DimensionMismatch, InvalidInput }
```

Error names form one **program-wide** set. A name may be declared in more than one module;
all declarations of the same name refer to the same error. Using `error.X` where `X` is not
declared anywhere in the program is `E0650`, which catches typos.

Codes are assigned deterministically: all declared names are sorted by byte value and
numbered starting at 1. Codes therefore depend on the whole program, so modules that
are compiled separately refer to them by name, and they are fixed at link time (§16.7). `@error_name(e)` returns the name as a `[]u8`. For an unknown code
it returns `"<unknown>"`.

### 11.2 Returning and handling errors

```axiom
fn parse_digit(c: u8) !u32 {
    if (c < '0') or (c > '9') {
        return error.InvalidInput;
    }
    return @as(u32, c - '0');
}

fn sum_digits(s: []u8) !u32 {
    let mut total: u32 = 0;
    for c in s {
        total += parse_digit(c)!;
    }
    return total;
}
```

Errors are ordinary values. Axiom has no stack unwinding and no exception tables, and it
does not capture stack traces implicitly. (Debug builds MAY record error return traces,
§16.4.)

### 11.3 Error sets

A **named error set** says which errors a function can return, so that its callers can
handle each one:

```axiom
pub error FileError { NotFound, PermissionDenied }
error ConfigError = FileError | { SyntaxError };   // the union of sets and names

fn open(path: []u8) FileError!File { … }

fn load(path: []u8) ConfigError!Config {
    let f = open(path)!;   // every FileError is a ConfigError
    …
}

fn describe(e: ConfigError) []u8 {
    match e {                                    // no else: every error of the set
        error.NotFound         => { return "missing"; }
        error.PermissionDenied => { return "not allowed"; }
        error.SyntaxError      => { return "malformed"; }
    }
}
```

- `error S { A, B }` declares the error names `A` and `B` (as `error { A, B }` does) and a
  set `S` holding them. `error S = T | U | { C };` declares a set holding the errors of the
  sets `T` and `U` and the names in braces. A set is a name of its module, visible to
  importers when `pub` (`mod.S`). A set that includes itself, directly or not, or a name
  that is not an error set, is `E0654`.
- `S` is a type: an `error` holding only the errors of `S`. `S!T` is an error union of `S`
  (§5.12); it has the same representation as `!T`, so sets cost nothing at run time.
- `error.X` where a value of `S` or `S!T` is expected must name an error of `S` (`E0652`).
  So must each `error.X` arm of a `match` on an `S`, and each comparison with one.
- An error of set `A` may be used where one of set `B` is expected when `B` holds every
  error of `A`, and anywhere an `error` is expected. An `error` (any error) cannot become
  an `S`: `match` on it to choose (`E0653`).
- `x!` on an `A!T` in a function returning `B!U` needs `B` to hold every error of `A`; on a
  `!T`, the function must return `!U` (`E0653`). `catch |e|` on an `S!T` binds `e` as an `S`.
- Error unions widen: an `A!T` converts to `!T`, and to `B!T` where `B` holds every error
  of `A`; a function pointer `fn(P) A!T` converts so to `fn(P) !T` and `fn(P) B!T`. They do
  not narrow: a `!T` cannot become an `S!T`, since it may hold any error (`E0653`); handle
  the others with `catch`.
- Errors of different sets compare by their codes, with `==`, `!=` and `@expect_eq`.

**Inline anonymous error sets.** `{ A, B }` and `{ OutOfMemory }!void` write an error set
directly in type position without declaring a separate named set:

```axiom
fn push_byte(b: u8) { OutOfMemory }!void { … }
fn parse(e: { BadHeader, Truncated }) []u8 {
    match e {                                    // no else: exhaustive over { BadHeader, Truncated }
        error.BadHeader => { return "header"; }
        error.Truncated => { return "eof"; }
    }
}
```

- Every error name mentioned in an inline set is entered into the program's global error
  table (§11.1), even with no separate `error { … }` declaration.
- Inline error sets are structural, order-insensitive, and deduplicated: `{ A, B }`,
  `{ B, A }`, and `{ A, B, A }` are the exact same type, and `{ A, B }!T` and `{ B, A }!T`
  are interchangeable in variables, parameters, returns, and function-pointer types.
- Widening and matching follow member-subset inclusion across inline sets, named sets, and
  open `error` / `!T`: `{ A }` fits `{ A, B }`, fits any named set such as `FileError` that
  contains `A`, and fits `error` (and likewise `{ A }!T` widens to `{ A, B }!T`,
  `FileError!T`, and `!T`). A named set and an inline set with the exact same members convert
  in both directions. Standalone inline sets support exhaustive `match` without `else`.

**Error-set generic parameters.** Functions and types may parameterize over an error set
with `error E` in their generic parameter list:

```axiom
fn retry[error E, T](attempts: i32, f: fn() E!T) E!T { … }
```

- Instantiation accepts any error set (`retry.[IoErr, i32](…)`, `retry.[{ Bad }, i32](…)`,
  or `retry.[error, i32](…)`). Supplying a non-error type such as `retry.[i32, i32]` is
  `E0654`.
- Argument deduction deduces `E` from error-set and error-union arguments: an argument of
  type `S` or `S!T` deduces `E = S`, and an open `error` or `!T` deduces `E = error`.
- Inside the generic body, `E` is opaque and cannot be assumed to fit inside or equal any
  closed error set: assigning or returning `E` or `E!T` as `{ A }` or `S`, or using `!` on
  `E!T` inside a function returning a closed set, is `E0653`, and `match` over `E` requires
  an `else` arm (`E0630`).

**Private return inference (`infer!T`) and dead-error warnings (`W0655`).**

- `pub`, `export`, and `extern` functions must declare explicit error sets so
  separate-compilation module interfaces (§16.7) never depend on function bodies.
- `infer` is a reserved keyword (§2.4) with strictly LL(1) parsing in type position
  (`infer!T`, §3.3). `infer!T` is valid **only** as the return type of a private (`fn`,
  non-`pub`, non-`export`, non-`extern`) non-host function; using `infer!T` anywhere else
  (including `pub fn`, `export fn`, `extern fn`, host imports, parameters, fields, or
  local annotations) is `E0654`. The compiler infers the closed set of errors the body
  can return or propagate via `!`, and callers receive that closed set (allowing
  exhaustive `match` without `else` and subset widening).
- A concrete non-generic function declaring an inline error set `{ … }!T` whose body can
  never return or propagate one or more of its listed errors emits warning `W0655` with a
  fix narrowing the inline error set.

---

## 12. Memory Model

### 12.1 Objects, pointers and the access rule

Memory holds **objects**: globals and string literals, locals whose address is taken,
blocks from the allocator (§12.4), pages from `@memory_grow`, and memory that C code or the
host hands over. Within an object, memory is plain bytes:

- A load of `k` bytes at address `a` reads the bytes from `a` up to `a + k` as
  little-endian, and a store writes them. Any type may be read from any bytes: **type punning** through
  `@ptr_cast` is defined. Loads of `bool` normalize (§5.3), and invalid union tags trap at
  `match` (§5.10).
- Misaligned accesses are defined (§12.5).
- There is no strict-aliasing rule: compilers MUST NOT assume that two pointers do not
  alias because of their types, and two pointers into one object may alias freely.

A pointer is the address of a byte, the size of `usize`. It **comes from** an object
when it is made from that object: by `&` (or a slice of it), as a slice's `.ptr`, from
the allocator, or from such a pointer by `@ptr_add`, `@ptr_sub` or `@ptr_cast`. A
pointer made from an integer (`@ptr_from_int`) comes from any object whose address the
program has **exposed**: stored in memory, passed to or returned from a function, or
converted to an integer with `@int_from_ptr`.

**The access rule.** A load or store through a pointer touches only the object the
pointer comes from, and only while that object exists: a global or string literal
always, a local until its function returns, an allocator block until it is freed. Nothing
writes a `let` global (one without `mut`) or a string literal.

Compilers rely on the rule, and on nothing else. They may assume that accesses through
pointers from different objects do not overlap, that a local whose address is never
exposed is reached only through the function's own pointers to it, that what the
allocator returns is a new object no earlier pointer points into, and that constant data
does not change.

The checked operations keep the first half of the rule, and not the second. Indexing and
slicing (§7.8), `@load` and `@store` on slices, `@mem_copy`, `@mem_set` and `@mem_eq`, and
`for` over a slice all trap before they reach outside the object a slice comes from,
given a slice that some operation made (not one torn by a data race, §12.8.2). Nothing
checks that the object still exists. So a program must keep two rules itself:

1. **A raw pointer stays inside its object.** A pointer moved outside its object by
   `@ptr_add` (§5.7) or made from a wrong address, or a slice made by `@slice_from_ptr`
   with the wrong length, breaks it.
2. **Memory is not used after it is freed**, through a pointer or a slice: a slice of an
   allocator block kept after `mem.free`, or after a container moved its buffer (a
   `Vec` that grew), or a pointer to a local kept after its function returned.

The address sanitizer (`--sanitize=address`, §16.8), on by default in `axiom test`,
catches most breaks of the second rule, and of the first within the heap.

The compiler holds a program to both as far as it can tell:

- What can break the first needs `unsafe` (§12.9), so a program without it keeps that rule.
- A pointer to a local that outlives its function is an error (`E0710`, §12.2).
- A local slice or pointer used after the memory it points into was freed, or may have
  moved, is an error (`E0711`). It was given to a function that frees it (`mem.free`, or one
  that calls it), or another local was, that it was copied or sliced from or that was copied
  or sliced from it (`let b = a[1..]; unsafe(mem.free(a)); b[0]`), or it came from a container that
  has since been given to a function that frees or moves the memory of the same field (`let
  xs = v.items(); v.push(x)!; xs[0]`), in a loop's earlier iteration too. What the functions
  called do is worked out as for `E0710`. A function that only may do it counts, so there
  are errors where nothing moved: `unsafe` around the use, or around the value where the
  pointer is taken, allows them. The `unsafe` in `unsafe(mem.free(p))` is for the release
  alone: that `p` was freed already is still the error there. A field of a local is followed as a local is, until
  something may have written it (`unsafe(mem.free(b.bytes)); b.bytes[0]`). What a `defer`
  does counts at the end of its scope and at each `return`: `defer unsafe(mem.free(a)); return a;` is
  the error.
- A pointer that was stored is followed to where it is: a field of a local, a container
  that a function put it in (`v.push(b)!; unsafe(mem.free(b)); v.get(0)[0]`), an object that a call
  made of it (`let n = mem.create(Node.{ view: b })!`), or a global. The error is where it is read again, or where the container is
  given to a function that reads through what it holds. A copy of a field is stale once a
  function frees or moves that field's memory (`let d = b.data; b.grow()!; d[0]`).
- Elements that were freed, all of them by a loop (`for x in v.items() { unsafe(mem.free(x)); }`)
  or one at a number or a local index (`unsafe(mem.free(xs[i]))`), are the error where one is read
  through or freed again (`xs[i][0]`). Freeing one says nothing about the others, and an
  assignment to an element, or a function that may change the container, ends what is known
  of them.
- Globals are followed from one function to another by what each function does with them,
  itself or through those it calls. A slice of a global container is stale after a call of a
  function that frees or moves that container's memory (`let s = G.items(); grow_g()!; s[0]`).
  A pointer that a function stored in a global, itself or through a call (`set_view(b)`),
  and that is stale when a function that reads the global is called, or when the function
  that stored it ends, is the error there. If some function leaves a global pointing into
  another (`g_line = g_text.items()`), one that frees the second's memory and then reads the
  first is the error too, whichever function ran before.
- A call of a function value may do what any function of its type that the program uses as
  a value does.
- A pointer given to a function beside what it points into (`f(&mut v, v.get_ptr(0))`) is
  the error if that function may use it after it frees or moves the memory.
- A pointer to a union's payload, from `match &mut v` or `if let`, used after `v` was
  assigned to, or given to a function as `*mut`, is that error too: the payload could now be
  another type's.

The second rule isn't fully checked. The compiler doesn't follow a pointer in another
thread, nor elements that were freed under a condition or at an index that is computed, nor
every pointer that is kept in linked structures.
Those breaks are the program's to avoid, and the sanitizer's to find. Code in C (§14.5.5)
can break either. What happens when a rule is broken depends on the target:

- **WebAssembly.** All memory is the module's one linear memory, `M[0 .. size)`. An
  access that reaches past `size` traps (`T0005`). Any other access reads or writes
  whatever bytes are at that address, which may belong to another object, the stack or
  the allocator: the results are unspecified from then on, and since the compiler relied
  on the rule they need not match a naive reading of the code. But the damage stays in
  linear memory. Code, return addresses and the host are outside it, and calls through
  function pointers are checked, so control flow is never hijacked.
- **Native targets.** Pointers are machine addresses (§14.5.5), and accesses through
  them are not checked. Breaking a rule is **undefined behavior**: an access may reach
  another object, the allocator's own data, or the native stack with its return
  addresses, and so may change anything the process does. An access to unmapped memory
  (address 0 among it) stops the program with a crash report and a stack trace (§16.4);
  in a test binary it is reported as `T0005`.

A parameter declared `noalias` (§3.2; `noalias` is a reserved keyword, §2.4, parsed
strictly LL(1)) says of pointers and slices (`*T`, `*mut T`, `[]T`, `[]mut T`) that, while
the function runs, the memory the parameter points at doesn't overlap what any other
pointer or slice parameter of the same call points at, and compilers rely on it. Two
parameters that are not `mut` may overlap all the same: nothing is written through either.
The function checks it as it starts: a call whose arguments overlap, one of the two a `mut`
pointer or slice, traps with `T0012`. An
`unsafe fn` (§12.9) has no such check: there it is a promise its caller makes, and breaking
it is undefined behavior as any other breach of the access rule is. Nor do the private
functions of `std` and `lib`, except under `--sanitize=address`.

There is no null: address 0 is not an object on any target. A pointer from C that may be
NULL is checked with `std/c.is_null` (§14.5.4). `--sanitize=address` (§16.8) finds the
commonest breaches of the rule, use after free and accesses outside a heap block, and
traps on them with `T0012`.

### 12.2 Where values live

| | WebAssembly | Native targets |
|---|---|---|
| Globals and string literals | data segments of linear memory, all of them writable | the executable's data sections. `let` globals and string literals are read-only (a write faults), except, on Linux and macOS, constants that hold addresses, which the loader relocates |
| Locals whose address is never taken | WebAssembly locals or registers; no pointer reaches them | registers or the stack frame; no pointer reaches them |
| Locals whose address is taken (`&x`, `&mut x`, a slice of an array local, an implicit `&` in a method call) | the thread's stack in linear memory (the main thread's is the lowest 1 MiB) | the native stack frame |
| Allocator blocks and `@memory_grow` pages | linear memory | one region of address space, reserved at the first `@memory_grow` (up to 1 TiB) |
| Memory from C or the host | linear memory, which C code linked into the module shares | anywhere in the process |

After a function returns, its locals' storage is reused, and a pointer or slice to one
of them dangles. Returning, or storing into a global or parameter-reachable place, a
pointer or slice derived from a local variable (including parameters) is a compile
error (`E0710`). Within each function body, the compiler tracks local-origin pointers
and slices across `&`/`&mut` places (`&x`, `&mut x.f`, `&a[i]`), array slicing
(`a[..]`, `a[lo..hi]`), slice sub-slicing (`s[lo..hi]`), `let` bindings, assignments,
field projections, and struct, array, optional (`?T`), and error-union (`!T`) literals.

The same is an error where the pointer gets out through calls: a function that returns
one of its arguments or part of it, stores one through another, or keeps one in a global,
called with a pointer to a local. No annotation says so; the compiler works out what each
function of the program does with its parameters from its body, and for a call through a
function value, from the functions of that type that the program uses as values (through a
generic parameter, from those given for it). The rule
is about where a pointer may go, on any path and in any order: a pointer that is stored
where the caller could reach it and taken out again before the function returns is an
error too. Where the program knows that the pointer isn't used afterwards, `unsafe`
(§12.9) around the call, the `return` value or the assignment allows it:

```axiom
fn first(s: []u8) []u8 {
    return s[0..1];
}

fn bad() []u8 {
    let buf: [4]u8 = [1, 2, 3, 4];
    return first(buf[..]);  // error E0710: this may point into local 'buf'
}
```

This is worked out once the program has no other error. What a C or host function keeps
isn't known, nor a pointer that is made from an integer: calling the one and making the
other are themselves `unsafe`. Storage that a program allocates and frees isn't followed
this way (§12.1). `--sanitize=address` (§16.8) finds at run time what `unsafe` hides here.

A function's frame, its locals and the temporaries the compiler makes for it, may
take at most 1 GiB (2³⁰ bytes) on every target; a function that needs more is a
compile error (`E0473`). Each frame is checked against the stack before it is used:
on native targets its pages are touched in order from the top, so that the guard page
below the stack is never stepped over; on WebAssembly a frame that would reach below
the thread's stack limit traps (`T0008`).

### 12.3 No uninitialized values

Every local and global has an initializer. Memory obtained from the allocator, and a
local of plain data initialized with `undefined` (§8.1), has unspecified contents but
is never "poison". A local of any other type initialized with `undefined` is zeroed.

### 12.4 Allocation

No language construct allocates heap memory: there is no implicit allocation. Heap
memory comes from the global allocator in `std/mem` (§15.1), which every part of a program
shares, like `malloc` in C or the global allocator in Rust and C++. Allocation is an
ordinary call:

```axiom
let buf = mem.alloc.[u32](1024)!;   // []mut u32
defer unsafe(mem.free(buf));                 // T deduced from the argument
```

The allocator takes memory from the system with `@memory_grow` and can give it back with
`@memory_discard` (Appendix A). Code that calls `@memory_grow` itself gets pages the
allocator never touches.

There is one allocator rather than an allocator parameter on every container and every
function that allocates. Such a parameter spreads through every API, and choosing among
allocators is a decision agents get wrong more often than they gain from it. Allocation
still stays explicit: it is always a call, never a language construct.

### 12.5 Alignment

Alignment affects **layout only**. Misaligned loads and stores are defined, as in
WebAssembly, and may simply be slower. `@ptr_cast` and `@cast_slice` therefore never trap
on alignment. `@align_of(T)` reports the natural alignment used for layout.

### 12.6 Concurrency

Programs may run several threads over the same memory. §12.8 defines threads,
the memory model, and atomics.

### 12.7 Traps

A trap stops the program **immediately**, including every other thread (§12.8):

- `defer` blocks do not run.
- The host observes the trap (in JavaScript, a `WebAssembly.RuntimeError`).
- The trap site maps to a trap code, a source span and a stack trace (§16.4).

Appendix B lists every trap condition.

---

### 12.8 Threads and concurrency

This section defines shared-memory concurrency. The design follows from three facts:

- WebAssembly, the reference semantics, has shared memories, atomic instructions and
  `wait`/`notify`, but no instruction that creates a thread. Hosts create threads by
  instantiating the module again on the same memory.
- The mandate forbids hidden control flow and undefined behavior.
- The language has no borrow checker, and v0.1 does not add one.

#### 12.8.1 Decisions

| # | Decision | Reason |
|---|---|---|
| 1 | **Threads are a library, not syntax.** `std/thread` creates threads through the host ABI (§12.8.5). The language adds only atomic builtins. | Matches WebAssembly, where thread creation is a host operation. Keeps the language small. |
| 2 | **A data race on plain data is not undefined behavior.** A read that races with a write returns, for each byte, a value some store wrote to that byte. Tearing is permitted (§12.8.2), so a race on a slice, union or error union can make one no store wrote, and through it reach outside an object. | Keeps the zero-UB rule for numbers without a borrow checker or `Send`/`Sync` traits. This is WebAssembly's memory model, applied everywhere, just as §12.1 applies WebAssembly's bounds model. Making every slice and union access single-copy atomic would cost every program, for programs that share them without synchronization. |
| 3 | **Only sequentially consistent atomics.** There are no memory-order parameters. | Every WebAssembly atomic is sequentially consistent. SC is the model people and agents reason about correctly, and weaker orderings are a common source of subtle bugs. The cost is some performance on weakly ordered native CPUs. Relaxed orderings may come later ([#27](https://github.com/paulhankin/axiom/issues/27)). |
| 4 | **Atomics are builtins on pointers to integers** (`@atomic_add(&mut x, 1)`), not special types. | Any integer in memory can be accessed atomically, as in WebAssembly. `std/sync.Atomic[T]` wraps them for convenience. |
| 5 | **`wait`/`notify` operate on 32-bit integers only.** | Linux futexes, the native implementation, are 32-bit, and WebAssembly has `wait32`. 64-bit waiting would behave differently on different targets. |
| 6 | **No `async`/`await`, no coroutines.** | An `await` is a suspension point that looks like an ordinary expression, which is hidden control flow. Blocking calls on threads are explicit. |
| 7 | **A trap in any thread terminates the whole program.** | A trap means the program's state is no longer trustworthy. Letting other threads continue would let them observe that state. |
| 8 | **Deadlock is not an error.** A thread blocked forever is simply blocked. | Detecting it would require a runtime scheduler. |
| 9 | **Thread-local globals, mutable only** (`threadlocal let mut`, §12.8.6). | Per-thread state (an allocator cache, a random generator, a log buffer) otherwise has to be threaded through every call or locked. An immutable thread-local would just be a constant. |

#### 12.8.2 Memory model

- All threads share all memory (§12.1, §12.2). Each thread has its own stack.
  Locals whose address is never taken are private to their thread.
- **Atomic operations** (§12.8.3) on the same location are *sequentially consistent*.
  All threads observe them in a single total order that is consistent with each
  thread's program order. An atomic operation, together with every access that comes
  before it in the same thread, happens-before any operation that observes its effect.
- **Non-atomic accesses.** If a non-atomic access conflicts with another access to an
  overlapping location (at least one is a write) and neither happens-before the other,
  the accesses *race*. A racing read returns, for each byte, the value written by some
  store to that byte that does not happen-after the read. Different bytes of one read
  may come from different stores (tearing). A racing write stores its bytes, and
  bytes of racing writes may interleave. Nothing else is affected, and a race on
  plain data (integers, floats, vectors, and arrays and structs of them) is never
  undefined behavior. This is the WebAssembly threads memory model.
- **Races on values that hold a slice or a tag.** A slice is two words, and a tagged
  union or error union is a tag and a payload, so a racing read can tear one into a
  value no store wrote: one slice's `.ptr` with another's `.len`, or one variant's tag
  with another's payload. Indexing such a slice is checked against the wrong length,
  so a race on a slice, union or error union (or an array or struct holding one) can
  reach memory outside the object, breaking the access rule (§12.1) as a raw pointer
  can. Share such values between threads only through a lock or other
  synchronization (std/sync), or as integers updated with atomics.
- **Races the compiler reports.** In a program that starts threads, a mutable global that
  two of them, or a thread and the code that runs until something waits for it, may use at
  the same time, where one use is a write and they hold no lock in common, is an error (`E0715`) if
  what is used can hold a pointer, a slice or a union, and a warning (`W0715`) if it is
  plain data. So is what `lib/net/http`'s handlers do with the context they are given, as
  the server runs them on several threads. Threads are those of `std/thread` and
  `std/thread/pool`; they are waited for by `join`, `Pool.wait`, `WaitGroup.wait`,
  `Channel.recv` and the like, or in a loop that reads an atomic. To repair one, hold a
  `Mutex` for both uses, use atomics, or make the global `threadlocal`. `unsafe` around a use
  says that something else keeps them apart, as does making the thread's function an
  `unsafe fn` for all it uses. The uses must hold the same lock: two that each hold another
  are a race. Elements of an array race if both uses are of the same constant index, or one
  is of all the elements, by a loop or as a whole; at other indices they are taken to be
  shared out among the threads. What is reached through a pointer given to `thread.spawn` or
  `Pool.run`, itself or in a struct, is looked at in the same way, always as the warning: the
  `unsafe` that such a call needs has said that it is kept apart. Not every race is found: a
  lock that the compiler can't tell apart from the right one is taken to be it.
- **Implementation obligation.** A conforming implementation MUST NOT perform
  optimizations that are sound only if the program has no races, such as rematerializing
  a single read into two separate loads or inventing speculative stores. Coalescing
  redundant reads or keeping values in registers between synchronization points is valid,
  because every read still observes some value written by a store that did not
  happen-after it.
- `@fence()` is a sequentially consistent fence. Ordinary code does not need it,
  because every atomic operation is already sequentially consistent.

#### 12.8.3 Atomic builtins

`p` is a pointer to an integer type (`*T` for reads, `*mut T` for writes). `T` may be
8, 16, 32 or 64 bits, or a generic `T: Int`. By default every operation is sequentially
consistent (`"seq_cst"`).

The load, store, read-modify-write, `@atomic_cas`, and `@fence` builtins accept an
optional trailing string-literal memory order: `"relaxed"`, `"acquire"`, `"release"`,
`"acq_rel"`, or `"seq_cst"` (checked at compile time; unknown orders or invalid
operation/order pairs produce `E0830`):

- `@atomic_load(p)` / `@atomic_load(p, order)`: `"relaxed"`, `"acquire"`, `"seq_cst"`.
- `@atomic_store(p, v)` / `@atomic_store(p, v, order)`: `"relaxed"`, `"release"`, `"seq_cst"`.
- `@atomic_add` … `@atomic_max` `(p, v)` / `(…, order)`: all five orders.
- `@atomic_cas(p, expected, desired)` / `(…, order)`: all five orders; the failure
  ordering is the load part of `order` (`"seq_cst"` -> `"seq_cst"`, `"acq_rel"` ->
  `"acquire"`, `"acquire"` -> `"acquire"`, `"release"` -> `"relaxed"`, `"relaxed"` ->
  `"relaxed"`).
- `@fence()` / `@fence(order)`: `"relaxed"`, `"acquire"`, `"release"`, `"acq_rel"`,
  `"seq_cst"` (`"relaxed"` is a no-op).

| Builtin | Result |
|---|---|
| `@atomic_load(p [, order])` | `T` |
| `@atomic_store(p, v [, order])` | `void` |
| `@atomic_add`, `_sub`, `_and`, `_or`, `_xor`, `_xchg`, `_min`, `_max` `(p, v [, order])` | the **previous** value. `add` and `sub` wrap: they never trap, in any overflow mode |
| `@atomic_cas(p, expected, desired [, order])` | the previous value. The exchange happened iff it equals `expected` |
| `@atomic_wait(p, expected, timeout_ns: i64)` | `u32`: `0` woken by a notify, `1` the value was not `expected`, `2` timed out. A negative timeout waits forever. `p: *i32` or `*u32` only |
| `@atomic_notify(p, count: u32)` | `u32`: the number of threads woken. `p: *i32` or `*u32` only. `0xFFFF_FFFF` wakes all |
| `@fence([order])` | `void` |

The address must be aligned to `@size_of(T)`, otherwise the program traps (`T0010`),
as in WebAssembly. Alignment is otherwise not semantic (§12.5), so this is the one
place it matters.

`@atomic_wait` blocks only when the value at `p` equals `expected`, checked atomically
with going to sleep. `@atomic_notify` wakes up to `count` threads waiting on `p`.
Together they are the building block for every blocking primitive in `std/sync`.
Some hosts forbid blocking on the main thread (browsers do); there `@atomic_wait`
traps (`T0000`). On a single-threaded WebAssembly program, whose memory is not
shared, `@atomic_wait` also traps. Programs that never block don't notice either.

#### 12.8.4 Threads

`std/thread`:

- `spawn(alloc, f, arg) !Thread[T]` runs `f(arg)` on a new thread. `arg: T` is copied.
  To share data, pass a pointer, and synchronize access to it: that takes `unsafe` (§12.9).
- `Thread.join()` waits for `f` to return and releases the thread's resources;
  `Thread.is_finished()` says whether it has (then `join` does not wait).
- `exit()` ends the calling thread at once, if `spawn` started it, as the return of
  its function would (its `join` returns); the functions it leaves run no `defer`. On
  any other thread (the main thread) it returns and does nothing.
- `parallel_for(alloc, n, threads, body, ctx)` splits `0..n` into disjoint ranges,
  runs `body(ctx, lo, hi)` for each in parallel, and returns when all are done. Bodies
  that write only inside their own range cannot race.
- `cpu_count()` and `sleep_ms(ms)`.

`std/sync`: `Atomic[T: Int]`, `Mutex`, `WaitGroup`, and `Channel[T]` (bounded,
multi-producer, multi-consumer, closable).

When `main` returns, the program ends, even if other threads are still running. This
matches C and most hosts.

#### 12.8.5 Host ABI and the WebAssembly mapping

Threads use host functions from module `"axiom"`:

| Function | Meaning |
|---|---|
| `ax_thread_spawn(entry: fn(*mut void) void, arg: *mut void, stack_top: usize, exited: *mut u32) i32` | start a thread running `entry(arg)`; a negative result means failure. When the thread has returned from `entry` and no longer uses its stack, the host stores `1` to `*exited` and notifies it (so the stack can be freed) |
| `ax_thread_stack_size() usize` | the stack size the program must allocate for a new thread, or `0` if the host provides stacks (native) |
| `ax_thread_exit()` | end the calling thread, which `ax_thread_spawn` started, as the return of its `entry` would (`*exited` is set); on another thread (the main thread), return at once |
| `ax_cpu_count() u32`, `ax_sleep_ns(ns: u64)` | |
| `ax_exit(code: i32)` | end the program, every thread of it, with status `code`, at once, from any thread; it does not return |

On WebAssembly, a program that uses threads is linked with a **shared, imported**
memory. The compiler also exports `axiom_thread_start(entry, arg, stack_top)`. The
host runs a new thread by instantiating the module again on the same memory, in a
Web Worker or node worker, and calling that export. The export switches the new
instance's stack pointer to `stack_top` and calls `entry(arg)`. Data segments are
initialized only once, by the first instance. Programs that never spawn threads
keep an unshared memory and need no worker support.

On WebAssembly, pointers and sizes (`usize`, `isize`, `*T`) are `i32`s on wasm32 and
`i64`s on wasm64, in the host functions' signatures as in the program's own.

**Ending the program.** `ax_exit` ends the whole program from whichever thread calls it,
while the others run or wait. A host where a thread cannot end the process itself (node
and browser workers: node's `process.exit` on a worker ends that worker alone) must
arrange it: `std/internal/runtime/host.mjs` runs every thread of a threaded program on a
worker, the main thread too, and keeps node's main thread free as their supervisor,
which ends the process as soon as any thread asks (and does for them what only node's
main thread may: change the working directory, set the terminal's mode). The C
library's `exit`, `_Exit`, `quick_exit` and `abort` end through it.

**Memory growth.** Memory that one thread adds with `memory.grow` (the allocator's
`@memory_grow`) is usable by every thread that the growth happens-before (§12.8.2).
An engine may instead keep, per instance, the size of the memory as that thread last
saw it, check some accesses against it (atomic and bulk-memory instructions; on
memory64, all of them), and update it only some time after another thread grew the
memory, so that such an access traps as out of bounds. `memory.grow` by 0 pages
brings the calling instance's view up to date. Code compiled with the atomics
extension keeps each thread's view current itself:

- after each `memory.grow` that succeeds, it raises the pointer-sized word
  `__axiom_memory_pages` (in linear memory, placed by the linker after the data) to the
  memory's size in pages, before anything in the new pages can be published;
- after each atomic operation that can observe another thread's writes (an atomic
  load, read-modify-write or compare-exchange, `wait`, a fence), it compares that word
  with its own `memory.size` and, if the word is larger, grows the memory by 0. Every
  access that happens after another thread's growth is ordered after such an operation
  (a host function that hands over memory, as `ax_thread_spawn` does, does so before
  the new instance is made);
- before an atomic or bulk-memory access that reaches beyond its `memory.size` (memory
  reached through a pointer read in a race), it grows the memory by 0.

A host needs nothing for this beyond the WebAssembly semantics. Its own functions must
read a memory's current buffer at each call (in JavaScript, `memory.buffer`, never a
buffer or view kept from an earlier call), as memory may have grown in between. One
case is not covered: on an engine that checks plain (non-atomic) accesses against the
stale view too (memory64 under some engines), a plain access through a pointer that
was read in a race, with nothing ordering it after the growth, can trap until the
thread's view catches up.

On native targets, threads are POSIX threads, and `wait`/`notify` are futexes (Linux).

#### 12.8.6 Thread-local globals

```axiom
threadlocal let mut calls: u64 = 0;
pub threadlocal let mut seed: [4]u64 = [1, 2, 3, 4];
```

A module-level `let mut` marked `threadlocal` has one copy per thread. Each thread's
copy starts with the initializer's value, whatever other threads have done to theirs,
and lives as long as the thread. The main thread's copy is the one it starts with.
Otherwise a thread-local is an ordinary global: it is read, assigned and passed by
address (`&mut calls`) in the same way, and a pointer to it may be given to another
thread, which then accesses the first thread's copy. Such a pointer dangles once its
thread has ended (§12.1).

A thread-local must be `mut` (E0354). `threadlocal` is a reserved keyword (§2.4), valid
only before a module-level `let` (after optional `pub`, parsed strictly LL(1) in
`GlobalDecl`, §3.1).

Implementation: native code uses the platform's thread-local storage (ELF TLS, the
initial-exec model). On WebAssembly, where each thread is a separate instance, the
program's thread-locals form one block. The main thread uses a static copy. The
`axiom_thread_start` export (§12.8.5) copies the initial values to the top of the new
thread's stack and records the copy's address in a WebAssembly global, which every
access consults. With separate compilation (§16.7), this block's layout is part of
every module's cache key.

### 12.9 `unsafe`

Some operations are safe only if the program keeps a promise that nothing checks.
`unsafe` marks where a program makes one, so that a reader, and `axiom audit`
([`docs/cli.md`](cli.md)), can find every such place.

These operations need `unsafe`:

- the raw-pointer builtins `@ptr_add`, `@ptr_sub`, `@ptr_from_int`, `@ptr_cast` and
  `@slice_from_ptr`, which can make a pointer or slice that breaks the access rule (§12.1);
- `@bit_cast` to a pointer or function pointer from another type;
- `@cast_slice` to elements that are not plain numbers, or, for a mutable slice, from
  such elements. Plain numbers are integers, floats and vectors, and arrays and structs of
  them; a type parameter is not known to be one;
- `@memory_discard`, which drops the contents of memory that may be in use;
- `mem.alloc`, `mem.alloc_aligned` and `mem.new` for a type that is not
  plain numbers (or `bool`s), as their memory has unspecified contents, which could be
  forged pointers. `mem.alloc_zeroed`, `mem.alloc_zeroed_aligned`, `mem.new_zeroed` and
  `mem.create` don't;
- calling a function of an `extern "C"` block, or taking it as a value: its code is not
  checked;
- any use of a variable of an `extern "C"` block: C code decides what it holds;
- `thread.spawn`, `Pool.submit` and `Pool.run` with a value whose type can hold a pointer or
  a slice, and `thread.parallel_for`, as nothing checks that what is shared outlives the
  thread, or that the threads don't race for a pointer or a slice (§12.8.2). Plain values,
  copied to the thread, need no mark;
- calling an `unsafe fn`, or taking it as a value or a generic argument: `mem.free`,
  `mem.realloc` and `mem.destroy`, say (§15.1).

They have it in either form:

- **`unsafe { ... }`** is a block: a statement, and a scope as any block is.
- **`unsafe(e)`** is `e` in parentheses: the same value, and the same place if `e` is one.

```axiom
let row = unsafe(@ptr_add(base, r * 8));      // r is below the row count
unsafe(@ptr_add(p, 1)).* = 0;
unsafe {
    let s = @slice_from_ptr(p, n);
    clear(s);
}
```

**`unsafe fn`** declares a function whose caller has a promise to keep, which its
documentation should state. Its body is checked as any other's: the operations in it that
need `unsafe` are marked there too. An `unsafe fn` may be `pub` and `inline`, a method or
generic, and may not be `export`ed. A function pointer's type does not say that the
function is unsafe, so taking the value is what needs `unsafe`, and calling it does not.

`unsafe` also allows what the compiler can't tell is safe about how long a pointer is
used: a pointer to a local that gets out through a call (§12.2), and one used after memory
may have moved (§12.1). And it allows a generic function, or `@mem_copy`, to move `nocopy`
values out of a place (§5.9). It changes nothing else: everything that is checked elsewhere
(types, bounds, overflow, `nocopy`) is checked in it.

- One of these operations outside `unsafe` is an error (`E0712`).
- `--allow-unmarked` makes it one only for an `unsafe fn`, for a program written before
  `unsafe` that is being changed over, and `--warn=W0712` then warns of the others. It also
  turns off `E0710` through calls and makes `E0711` a warning, as they are for the modules
  of `std` and `lib` in every build.
- An `unsafe` that holds nothing that needs one is a warning (`W0713`), as is an outer one
  when all that needs it is in an inner one.

### 12.10 The borrowing rules (`@borrows;`)

The checks of §12.1 and §12.2 report the mistakes they see. A module that says `@borrows;` asks for
more: each of its functions must show that no pointer or slice it uses is dangling, and
what the compiler cannot follow is an error, `E0716`. The rules hold for the whole module, its
parts included. A function is checked from the signatures of what it calls, not their bodies.

```axiom
@borrows;
import "std/str" as strs;

struct Names {
    first: []u8,
}

fn set(t: *mut Names, s: []u8) void keeps s {
    t.first = s;
}

fn before(a: []u8, b: []u8) []u8 from a {
    return a[..strs.index_of(a, b) ?? a.len];
}
```

- A *view* is a pointer or slice, or a value that holds one. An *owner* is a `nocopy` struct:
  the memory its `*mut` and `[]mut` fields point to is its own.
- A view into an owner's memory ends when the owner may change: a `*mut` to it is passed to a
  function, or it is assigned, swapped or moved. Take the view again after the change. A view
  into a local ends with the local's block, and one into memory given to `mem.free`,
  `mem.destroy` or `mem.realloc` ends there. Using a view that ended is the error.
- A view into the memory of an `Arena` of `std/collections/arena` lasts until the arena's `deinit`:
  allocating more leaves it, and so does whatever else happens to the struct that has the arena.
  Such a struct may hold views into its own arena, and they go where it is moved to. Only a method
  named `deinit` may end the arena of something it was given.
- In one call, an argument that may change an owner and another that is a view into it are an error.
- A view is not stored in a global.
- A call's result points into `self`, or in a function without one into any argument, as far as the
  types allow. A function whose result does something else says so. A pointer to something new
  that holds a view it was given (`fn open(c: *Config) !*mut Conn from c`) can be used and changed
  without that ending views into `c`, but not once `c` is gone.
- An argument is not stored in what another one points to, unless the signature says so, or
  the type of what it is stored in has the argument's type parameter (`push(self: *mut Vec.[T], x: T)`).

The clauses come after the return type, `from` first:

- `from a, b`: the result points only into what the parameters `a` and `b` point to. `*a` is what
  the views held there point to: the elements of a `[][]u8`. `from ()`: into none of them, as
  memory that the function allocated. `from self.ar`, for a field `ar` that is an `Arena` or a
  pointer to one: into the memory of that arena.
- `keeps s in t`: the function may store `s` in what `t` points to. Without `in`, that is the
  first parameter that is a `*mut` or a `[]mut`. `keeps *xs` stores only what the views in `xs` point to.

A name that is no parameter is `E0717`. `from` and `keeps` are ordinary names everywhere else.
The clauses are allowed in every module, and checked in those that say `@borrows;`. Their callers
rely on them. Of a function in another module that says neither, and of a function value, the
rules assume that it stores and returns whatever its types allow.

`unsafe(...)` (§12.9) is trusted: write it around the view or the call that the rules do not follow,
such as the next node of a list whose nodes are freed one by one. A `mem.free` in it still ends the
views into its argument.

These are not covered:

- memory shared between threads, which has its own checks (§12.8.2);
- what an `unsafe` hides, and elements that a function frees through a slice it was given;
- code in modules that do not say `@borrows;`, except for the assumption above. Most of `std` and
  nearly all of `lib` says it; the modules that the compiler itself is built from do not yet.

### 12.11 Kernels

A *kernel* is a function that a program runs for many elements at once, on the processor's threads
or a GPU, through `std/par`:

```axiom
struct Saxpy { a: f32, x: []f32 }

fn saxpy(c: *Saxpy, i: usize, y: *mut f32) void {
    y.* += c.a * c.x[i];
}

par.each.[Saxpy, f32, saxpy](&mut dev, &c, ys)!;
```

It is an ordinary function: nothing marks it, and a program may call it itself. A function becomes a
kernel by being given to `@kernel(F)`, where `F` is a `const` generic parameter of the function that
`@kernel` is in; `std/par` does that with the functions it is given. (Anything else is `E0831`.)
Which device runs it is decided when the program runs, so every build checks that both could. Neither a
kernel nor what it calls may (`E0832`, at the program's use of `std/par`, with the calls that lead to
the reason):

- allocate or free memory;
- call a function outside Axiom (`extern "C"`, or the host's), so no input or output;
- read or write a mutable or `threadlocal` global (constants and immutable globals are fine);
- call through a function value (a `const` generic function is fine);
- call itself, directly or through others;
- use vectors, atomics, `@error_name`, `@expect_eq`, or the processor instructions of §13.5.

Code that a target condition (§13.4) excludes when the architecture is `nvptx64` does not count:
`if not @target_arch("nvptx64") { … }` holds what only the processor's version does.

A kernel's parameters are values without pointers; the output, a `*mut T` or `[]mut T` whose elements hold
no pointers; and a context, a `*C` that it only reads. A context holds numbers, `bool`s, enums, structs
and arrays (of at most 64 elements if they hold slices), and slices `[]T` of elements without pointers. Other
types are `E0833`.

Memory accesses in a GPU's version must be aligned to their size, unlike elsewhere (§12.5): one that
`unsafe` code makes otherwise has no defined result there. Slices given to `std/par` may be anywhere, since
a GPU gets copies; a `par.Buf` is memory of the device's own, which stays there from kernel to kernel.

`@kernel(F)` gives a `[]u8`: the kernel's code for NVIDIA GPUs, as PTX text; it is empty in a WebAssembly
program. The code gives the same results as the processor's: floating-point operations round as §7 says and
are never fused, overflow and bounds are checked, and a run that traps records its number and ends.
`@kernel_views(C)` gives a
`[]u32`: for each slice in a `C`, its offset and the size of its elements. `@kernel_index()` is the number of
the run on a GPU, and 0 elsewhere. They are for `std/par`; programs use that.

## 13. SIMD

### 13.1 Operators on vectors

| Operator | Float vectors | Integer vectors | `v128` |
|---|---|---|---|
| `+` `-` `*` | lane-wise IEEE | lane-wise, wrapping in every overflow mode (`*` not for 8-bit lanes; WASM has no `i8x16.mul`). `@add_sat`/`@sub_sat` saturate | no |
| `/` | lane-wise IEEE | no | no |
| `+%` `-%` `*%` | no | the same as `+` `-` `*` | no |
| `&` `\|` `^` `~` | no | yes | yes |
| `<<` `>>` | no | an unsigned count: a scalar for every lane, or a vector of the same shape with one count per lane (`v << w`: lane i shifted by `w[i]`). The §7.6 semantics apply per lane (`k ≥` lane width gives `0` or sign fill) | no |
| unary `-` | yes | signed lanes, wrapping; `-%` on any lanes | no |
| `==` `<` … | no. Use `@lanes_eq`, `@lanes_lt`, … | no | no |

Integer vector arithmetic wraps, unlike scalar arithmetic (§7.6), in every overflow
mode: checking every lane would be expensive, and WebAssembly and most processors have no lane-wise overflow flags. `+%`, `-%` and
`*%` on integer vectors mean the same as `+`, `-` and `*`.

Scalars are **never** broadcast implicitly. Write `@splat(x)`.

### 13.2 Vector builtins

Appendix A has full signatures.

- Construction: `@splat`, `@vec` (from lane values).
- Lanes: `@lanes(V)` (compile-time lane count as `usize`), `@extract_lane`, `@replace_lane`.
  The lane index must be a constant expression.
- Memory: `@load(V, s)` / `@store(s, v)`. `s` is a slice, and the program traps if
  `s.len * size_of(elem)` is less than the vector's size (`T0006`).
  `@load_partial(V, s)` reads lanes `0..min(s.len, n)` of an `n`-lane vector from a slice
  of its lane type, the others zero, and `@store_partial(s, v)` writes those lanes: neither
  touches memory past `s`, so a loop over vectors needs no scalar loop for its tail. x86
  does them with masked moves.
- Rearrangement: `@shuffle(a, b, [i0, …])` takes constant indices into the lanes of `a`
  then `b`; their count sets the result's lanes (any count making a 128-, 256- or 512-bit
  vector), so `@shuffle(a, zero, [0, …, 7, 8, …, 8])` widens an `f32x8` to an `f32x16`
  with zeros and `@shuffle(a, a, [8, …, 15])` takes the high half of an `f32x16`.
  `@swizzle(a, idx)`
  takes runtime indices: `a` is a vector of any lanes and `idx` an integer vector with as
  many lanes of the same width, taken as unsigned; lane i of the result is `a[idx[i]]`, or
  0 when `idx[i]` is not a lane of `a`. `@swizzle2(a, b, idx)` is the same over the `2n`
  lanes of `a` then `b`, so a table of 32 `f32` is two `f32x16` (x86: `vpermps`,
  `vpermt2ps`, and their kin for other lane widths; elsewhere byte lookups such as
  `i8x16.swizzle`, `pshufb` and `tbl`).
- Comparison: `@lanes_eq`, `@lanes_ne`, `@lanes_lt`, `@lanes_le`, `@lanes_gt`,
  `@lanes_ge`. Each returns an all-ones or all-zeros integer vector of the same shape.
- Selection and tests: `@select(mask, a, b)`, `@any_true`, `@all_true`, `@bitmask`.
- Reductions: `@reduce_add(v)` and `@dot(a, b)`. For floats, the association order is
  fixed as **folding the halves**: the high half is added to the low half, lane `i` plus
  lane `i + n/2`, and so on until one lane is left. For 4 lanes that is
  `(l0 + l2) + (l1 + l3)`, for 2 lanes `l0 + l1`, and for 16 lanes lanes `8..16` onto
  `0..8`, then `4..8` onto `0..4`, `2..4` onto `0..2` and lane 1 onto lane 0 (the order
  of x86's `_mm512_reduce_add_ps`). The result is therefore deterministic across targets,
  and it is the shortest sequence on every machine (no horizontal adds).
- Lane-wise math: `@min`, `@max`, `@abs`, `@sqrt`, `@floor`, `@ceil`, `@trunc`,
  `@nearest`, `@fma`; on integer vectors `@clz`, `@ctz` and `@popcount`.
- Conversions: `@float_from_int(F, v)` and `@int_from_float(I, v)` convert lane by lane
  between vectors of the same lane count, with the scalar rules (round to nearest;
  truncate and saturate, NaN to 0).
- Lane width: `@widen_low(v)` and `@widen_high(v)` take the low or high half of the lanes
  of an integer vector with 8-, 16- or 32-bit lanes and extend each to twice its width,
  sign- or zero-extended by the lane type, keeping the vector's size: `u8x16 → u16x8`,
  `i32x8 → i64x4` (WebAssembly's `extend_low`/`extend_high`, x86's `pmovsx`/`pmovzx`).
  `@narrow(T, a, b)` is the reverse: `a` and `b` are integer vectors of one type with
  16-, 32- or 64-bit lanes, and `T` an integer vector with twice as many lanes of half the
  width; the result holds the lanes of `a` then those of `b`, each saturated to `T`'s
  lane range, the source lanes read by their own type. So `@narrow(u8x16, a, b)` of two
  `i16x8` clamps each lane to `0..255` (WebAssembly's `i8x16.narrow_i16x8_u`, x86's
  `packuswb`), and of two `u16x8` clamps it to `..255`.

### 13.3 Native targets

On native targets, vector types lower to the processor's vector registers (SSE2/AVX/AVX-512
or NEON), in pieces where a type is wider than they are. The semantics are the WASM SIMD
semantics, including saturation behavior and NaN rules, except that shift counts follow
§7.6 rather than WASM's modulo rule. The compiler inserts fix-ups wherever host
instructions differ.

A 256- or 512-bit vector is passed to and returned from a function in memory, like a
struct larger than 32 bytes: the caller passes the address of a copy, and a result is
written through an address the caller passes. So functions compiled for different
processor extensions (§13.4) agree on how such vectors arrive. Only 128-bit vectors may
cross the export and import boundary (§14.2).

### 13.4 Processor extensions

A build targets an architecture and a set of **processor extensions** the code may use,
chosen with `--cpu` and `--features` (§16.1). An extension changes how operations are
lowered, never what a program computes: every operator and builtin of §13.1-13.2 has the
same result with or without one. Extensions have the names `--features` takes:

| Architecture | Extensions |
|---|---|
| `x86_64` (SSE2 is the baseline) | `sse3`, `ssse3`, `sse4.1`, `sse4.2`, `popcnt`, `lzcnt`, `bmi`, `bmi2`, `avx`, `avx2`, `fma`, `cx16`, `aes`, `pclmul`, `sha`, `f16c`, `movbe`, `adx`, `avx512f`, `avx512cd`, `avx512bw`, `avx512dq`, `avx512vl`, `avx512ifma`, `avx512vbmi`, `avx512vbmi2`, `avx512vnni`, `avx512bitalg`, `avx512vpopcntdq`, `avx512bf16`, `avx512fp16`, `gfni`, `vaes`, `vpclmulqdq`, `avxvnni`, `sha512`, `sm3`, `sm4`, `avx10.1`, `prfchw` |
| `aarch64` (FP and Advanced SIMD are the baseline) | `lse`, `rcpc`, `dotprod`, `cssc`, `aes` (with PMULL), `sha2` (SHA-1 and SHA-256), `sha3`, `sha512`, `sm4` (SM3 and SM4), `crc`, `rdm`, `fp16`, `fhm`, `bf16`, `i8mm`, `sve`, `sve2`, `dit`, `sme`, `sme2`, `sme2p1`, `sve2p1`, `sme-f64f64`, `sme-i16i64`, `sme-f16f16`, `b16b16` |
| `wasm32`, `wasm64` | `simd128`, `bulk-memory`, `nontrapping-fptoint`, `sign-ext`, `mutable-globals`, `atomics`, `multivalue`, `relaxed-simd`, `tail-call`, `exception-handling` |

An extension implies those it builds on (`avx2` implies `avx`, which implies `sse4.2`, and
so on; `avx512bw` implies `avx512f`, which implies `avx2`, `fma` and `f16c`), and removing
one with `--features=-x` removes the extensions that need it.

**Target conditions.** These builtins are constant `bool`s:

- `@target_has("ext")`: whether the code being compiled may use extension `ext`, that is,
  the build's extensions plus those of the enclosing function (`@features`, or the version
  of a `@multiversion` function being compiled, and for an `inline` function, those of the
  function it is inlined into, §9.5). A function that is not inline has the build's
  extensions whichever function calls it. `ext` is a string literal naming an
  extension of any architecture (`E0827` otherwise); another architecture's extension is
  simply absent.
- `@target_arch("x86_64")`: the architecture, one of `wasm32`, `wasm64`, `x86_64`, `aarch64`,
  or `nvptx64`: a kernel's code for a GPU (§12.11).
- `@target_os("linux")`: the operating system of a native target, one of `linux`, `macos`,
  `windows`, or `none` for WebAssembly (`os.system()` in std/os is the run-time answer:
  under WebAssembly, the host's).

A **target condition** is one of these, `true` or `false`, or `not`, `and` and `or` of target
conditions (with parentheses). An `if` whose condition is a target condition compiles only
the branch the condition selects. The other branch is still parsed and type-checked, but no
code is generated for it, and it may use builtins that the code is not compiled for (below).
So a portable fallback costs nothing where the faster path applies:

```axiom
fn crc32c(crc: u32, data: []u8) u32 {
    if @target_arch("x86_64") and @target_has("sse4.2") {
        return crc32c_hw(crc, data);    // uses @x86_crc32c
    }
    return crc32c_table(crc, data);
}
```

**Run-time detection.** `@cpu_has("ext")` is a `bool`: whether the processor running the
program has extension `ext`. It is the constant `true` where `@target_has("ext")` is (and
then also counts as a target condition), and always `false` under WebAssembly, where
programs cannot ask. Otherwise it asks std/os/cpu (`cpu.features()`, detected once:
`cpuid` on x86-64, the system on AArch64). Every build includes std/os/cpu for this.

**Functions compiled for more extensions.** A function declared with an attribute after
its return type is compiled for extensions the build does not assume:

- `fn f(...) T @features("ext,ext") { ... }` compiles the body with these extensions added.
  A call checks the processor first and traps with `T0013` if it lacks one (the check
  disappears where the build already has them). Call it after `@cpu_has`, or from a
  function with the same extensions.
- `fn f(...) T @multiversion("ext,ext", "ext", ...) { ... }` compiles the body once for
  each listed set of extensions, and once for the build's own. A call runs the first
  version, in the order listed, whose extensions the processor has, and the build's own
  version otherwise. Within each version, `@target_has` answers for that version.

Each string is a comma-separated list of extensions (a leading `+` is allowed). A set
naming an extension of another architecture describes no version on this target: such a
`@multiversion` version is left out, and an `@features` function always traps. A function
has at most one attribute (`E0829`, as for an unknown attribute, no sets or an empty set).
Every version is shown under the function's name in stack traces and profiles. The
versions share one calling convention: a value passes between functions compiled for
different extensions as it does between any two functions.

**Builtins that need an extension.** Builtins that stand for one processor's instructions
(`@x86_*`, `@arm_*`) exist only where the architecture and extensions they need are
available: using one in code that is compiled (not in a branch a target condition rules
out) for a target or function without them is `E0828`.

| Builtin | Needs | Result |
|---|---|---|
| `@x86_cpuid(leaf, subleaf)` | `x86_64` | `u32x4`: `eax`, `ebx`, `ecx`, `edx` of the `cpuid` instruction |
| `@x86_xgetbv(xcr)` | `x86_64` | `u64`: the extended control register (`xgetbv`; only when `cpuid` reports OSXSAVE) |

The cryptographic instructions of §13.5 are builtins of this kind.

**Start-up check.** A native program built for more than the architecture's baseline (any
`--cpu` but the baseline, including the default `--target=native`, which means this
machine's processor) checks the processor before `main` and exits with status 1 and a
message naming the missing extensions, instead of failing on an unsupported instruction:

```
axiom: this program was built for processors with extensions this one lacks (--cpu=x86-64-v4); missing: avx512f avx512cd avx512bw avx512dq avx512vl
```

### 13.5 Processor instructions for cryptography

These builtins are single instructions of one architecture: AES rounds, carry-less
multiplication, SHA rounds and message schedules, and CRC steps. Each needs its
architecture and extension (`E0828`, §13.4), so they appear under a target condition or
in a function with `@features` or `@multiversion`, next to a portable fallback. Their
results are exactly those of the instruction (Intel's and Arm's manuals define them).
Operand types are checked (`E0812`); an immediate must be a constant in range (`E0820`).

In the table, `B` is `u8x16`, `D` is `u32x4`, `Q` is `u64x2`, and `V` is any 128-bit
integer vector (the result has its type).

| Builtin | Needs | Signature | Instruction |
|---|---|---|---|
| `@x86_aesenc(s, k)`, `@x86_aesenclast`, `@x86_aesdec`, `@x86_aesdeclast` | `x86_64`, `aes` | `B, B → B` (also `u8x32`, `u8x64`: each 128-bit part) | one AES round (`aesenc`, ...) |
| `@x86_aesimc(k)` | `x86_64`, `aes` | `B → B` | InvMixColumns of a round key |
| `@x86_aeskeygenassist(k, rcon)` | `x86_64`, `aes` | `B, const u8 → B` | key expansion assist |
| `@x86_clmul(a, b, imm)` | `x86_64`, `pclmul` | `Q, Q, const u8 → Q` (also `u64x4`, `u64x8`) | 64×64 → 128-bit carry-less product of the halves `imm` selects: bit 0 for `a`, bit 4 for `b` (`pclmulqdq`) |
| `@x86_sha1rnds4(abcd, e, f)` | `x86_64`, `sha` | `D, D, const 0..3 → D` | four SHA-1 rounds with function `f` |
| `@x86_sha1nexte(a, b)`, `@x86_sha1msg1`, `@x86_sha1msg2` | `x86_64`, `sha` | `D, D → D` | SHA-1 E and message schedule |
| `@x86_sha256rnds2(cdgh, abef, wk)` | `x86_64`, `sha` | `D, D, D → D` | two SHA-256 rounds (the words in the low half of `wk`) |
| `@x86_sha256msg1(a, b)`, `@x86_sha256msg2` | `x86_64`, `sha` | `D, D → D` | SHA-256 message schedule |
| `@x86_crc32c(crc, x)` | `x86_64`, `sse4.2` | `u32, u8/u16/u32/u64 → u32` | CRC-32C of `x`'s bytes (reflected, not inverted: `crc32`) |
| `@arm_aese(s, k)`, `@arm_aesd` | `aarch64`, `aes` | `B, B → B` | AddRoundKey, SubBytes, ShiftRows (or their inverses) |
| `@arm_aesmc(s)`, `@arm_aesimc` | `aarch64`, `aes` | `B → B` | MixColumns (or its inverse) |
| `@arm_pmull(a, b)`, `@arm_pmull2` | `aarch64`, `aes` | `Q, Q → Q` | carry-less product of the low (`pmull2`: high) halves |
| `@arm_sha1c(abcd, e, wk)`, `@arm_sha1p`, `@arm_sha1m` | `aarch64`, `sha2` | `D, u32, D → D` | four SHA-1 rounds: choose, parity, majority |
| `@arm_sha1h(e)` | `aarch64`, `sha2` | `u32 → u32` | rotate left by 30 |
| `@arm_sha1su0(a, b, c)`, `@arm_sha1su1(a, b)` | `aarch64`, `sha2` | `D, D, D → D`; `D, D → D` | SHA-1 message schedule |
| `@arm_sha256h(abcd, efgh, wk)`, `@arm_sha256h2(efgh, abcd, wk)` | `aarch64`, `sha2` | `D, D, D → D` | four SHA-256 rounds |
| `@arm_sha256su0(a, b)`, `@arm_sha256su1(a, b, c)` | `aarch64`, `sha2` | `D, D → D`; `D, D, D → D` | SHA-256 message schedule |
| `@arm_sha512h(a, b, c)`, `@arm_sha512h2` | `aarch64`, `sha512` | `Q, Q, Q → Q` | two SHA-512 rounds |
| `@arm_sha512su0(a, b)`, `@arm_sha512su1(a, b, c)` | `aarch64`, `sha512` | `Q, Q → Q`; `Q, Q, Q → Q` | SHA-512 message schedule |
| `@arm_eor3(a, b, c)` | `aarch64`, `sha3` | `V, V, V → V` | `a ^ b ^ c` |
| `@arm_bcax(a, b, c)` | `aarch64`, `sha3` | `V, V, V → V` | `a ^ (b & ~c)` |
| `@arm_rax1(a, b)` | `aarch64`, `sha3` | `Q, Q → Q` | `a ^ @rotl(b, 1)` in each lane |
| `@arm_xar(a, b, k)` | `aarch64`, `sha3` | `Q, Q, const 0..63 → Q` | `@rotr(a ^ b, k)` in each lane |
| `@arm_crc32(crc, x)`, `@arm_crc32c` | `aarch64`, `crc` | `u32, u8/u16/u32/u64 → u32` | CRC-32 (or CRC-32C) of `x`'s bytes, reflected, not inverted |

The 256- and 512-bit forms of `@x86_aesenc` and its kin and of `@x86_clmul` act on each
128-bit part. They are single instructions where the build has `vaes` (or `vpclmulqdq`),
and one instruction per part otherwise. On AArch64 `@x86_*` builtins do not exist, and on
x86-64 `@arm_*` ones do not, so code for both architectures keeps each under its own
target condition:

```axiom
fn crc32c_step(crc: u32, x: u64) u32 @multiversion("sse4.2", "crc") {
    if @target_arch("x86_64") and @target_has("sse4.2") {
        return @x86_crc32c(crc, x);
    }
    if @target_arch("aarch64") and @target_has("crc") {
        return @arm_crc32c(crc, x);
    }
    return crc32c_table(crc, x);
}
```

The standard library uses them in std/hash (`sha1`, `sha2`, `sha3`, `crc`), and the
libraries in lib/crypto/aes_gcm, with the portable code where they are absent.

---

## 14. Targets and ABI

### 14.1 Targets

| Target | `usize` | Notes |
|---|---|---|
| `wasm32-freestanding` | 32 | No WASI and no imports except those declared |
| `wasm64-freestanding` | 64 | memory64 |
| native (`x86_64-*`, `aarch64-*`) | 64 | Allocator memory is a region of address space reserved at the first `@memory_grow` (up to 1 TiB) with no access, so that reserving it costs no memory; its 64 KiB pages are committed (made read-write) as it grows, and `@memory_grow` fails when the system cannot commit them. Pointers are machine addresses, and accesses through them are not checked (§12.1) |
| `aarch64-macos` (also `aarch64-apple-darwin`, `macos`) | 64 | Apple silicon, macOS 11 or later. A position-independent Mach-O executable linked against `libSystem` and given an ad-hoc code signature, so it runs without Xcode. Memory is as for native. C code, objects and `-l` libraries are linked by the compiler's own Mach-O linker (docs/c.md, "Objects and libraries"; its C output built and checked, not yet run on a Mac). Not yet supported: `axiom test` and `axiom profile` for this target |
| `x86_64-macos` (also `x86_64-apple-darwin`) | 64 | An Intel Mac, macOS 11 or later. As `aarch64-macos`, with the x86-64 System V calling convention. Builds; not yet run on a real system |
| `aarch64-windows` (also `aarch64-pc-windows-msvc`) | 64 | Windows on ARM64. As `x86_64-windows`, with the Windows ARM64 calling convention (AAPCS64, but every argument of a variadic function in `x0`-`x7` and then the stack, floating-point ones as their bits). `axiom test` and `axiom profile` run only on Windows on ARM64. Builds; not yet run on a real system |
| `x86_64-windows` (also `x86_64-pc-windows-msvc`, `windows`) | 64 | Windows 10 or later on x86-64. A position-independent PE32+ console executable importing from the system's DLLs (`kernel32`, `ntdll`, `ws2_32`, `bcrypt`); no C runtime is needed. Memory is as for native. `axiom test` runs each test in a process of its own (Windows cannot fork), on other systems under a Windows compatibility layer when one is installed. Debug symbols (function names and line tables; with `-g` also types and variables) go in `<out>.pdb` (`--pdb=off`: none). `--icon=<file.ico>` builds an icon into the executable's resources. C code, objects and `-l` libraries are linked by the compiler's own PE linker (docs/c.md, "Objects and libraries") |

Linux is the native operating system. `--target=native` on a Mac means
`aarch64-macos` (or on an Intel Mac `x86_64-macos`), and on Windows `x86_64-windows`
(or `aarch64-windows` on ARM64); elsewhere they are cross targets,
so a Linux host can build Mac and Windows executables. On macOS for Apple silicon,
variadic C arguments are passed on the stack (Apple's arm64 ABI); on an Intel Mac the
calling convention is x86-64 System V's; on both a thread-local global (§12.8.6)
lives in a per-thread block whose address is kept in a pthread key (the default,
`--macos-tls=fast`; `--macos-tls=platform`, which objects and libraries imply, uses the
platform's thread-local variables instead, and has not yet been run: docs/cli.md). On Windows,
every function uses the Windows x64 calling convention (four register arguments,
shadow space, `rsi`, `rdi` and `xmm6`-`xmm15` preserved), or on ARM64 the Windows ARM64
one, and thread-locals are the image's TLS directory. An `extern "C" "name"` block (§14.5.1) names the DLL its
functions come from (`name.dll`) rather than a library to link. A program can ask which system it runs on with `os.system()`
(std/os); paths on Windows may begin with a drive (`C:/`), which `path.is_abs`
recognizes there.

### 14.2 Exports

`export fn` produces a WebAssembly export with the same name. Parameter and return types
must be one of the following (`E0801` otherwise):

- `bool`,
- an integer type (8-bit and 16-bit types are passed as `i32`, zero- or sign-extended),
- `f32`, `f64`,
- `usize`/`isize`,
- a pointer,
- a function pointer (a table index on WebAssembly) whose own parameter and return types
  are allowed here (C calls it with its calling convention),
- a 128-bit SIMD type,
- `void` as the return type.

Exported functions MUST NOT return `!T`. Handle errors before the export boundary. The
module exports its linear memory as `"memory"`.

### 14.3 Imports

```axiom
import host "env" {
    fn console_log(ptr: *u8, len: usize) void;
}
```

This declares WASM function imports from module `"env"`, which is the default if the string
is omitted. They are called like normal functions. Imported functions use the same type
restrictions as exports.

### 14.4 Function tables

Every function used as a value is placed in table 0. A function pointer is its index
(`u32`). Calling through a pointer uses `call_indirect` with a signature check, so a bad
index or wrong signature traps (`T0009`).

---

### 14.5 C foreign function interface

Axiom calls C, and C calls Axiom, with no glue code on either side.

#### 14.5.1 Calling C

```axiom
extern "C" {
    fn strlen(s: *u8) usize;
    fn snprintf(buf: *mut u8, n: usize, fmt: *u8, ...) i32;
    fn qsort(base: *mut void, n: usize, size: usize, cmp: fn(*void, *void) i32) void;
}

extern "C" "m" {          // optional second string: a library to link (-lm)
    fn cos(x: f64) f64;
}
```

- The ABI string must be `"C"` (`E0306`). The functions are ordinary C symbols,
  resolved by the linker. `pub extern "C" { … }` makes them visible to importing
  modules.
- On **native targets** they link against object files, libraries and libc as usual.
  A native program that declares no C functions of its own needs no C library: the
  toolchain then links a static executable that makes system calls
  directly (§15.2).
- On **WebAssembly** they link against C compiled for the same wasm target. C code
  and Axiom code share the linear memory, the stack and the function table, so
  pointers mean the same thing on both sides. Freestanding wasm has no system C
  library: C units built with the program have the compiler's own (docs/c.md, "The C
  library").
- `...` declares a **variadic** function. It is allowed only in `extern "C"`
  (`E0307`), and only after at least one fixed parameter. The variadic arguments
  undergo C's default argument promotions, and Axiom requires them to already have
  a promoted type. They must be `i32`, `u32`, `i64`, `u64`, `isize`, `usize`, `f64`,
  a pointer or a function pointer (`E0824`, with a fix that inserts the `@as`).
  Untyped literals become `i32` (or `i64` if they don't fit) and `f64`.

#### 14.5.2 Calling Axiom from C

Every `export fn` is a C function with the same name. The one exception is `main` on
WebAssembly, which C code cannot call. The compiler
writes a C header for them with `--emit-header=<path>`. The header contains:

- a prototype for every export, using `<stdint.h>` types and `const` for immutable
  pointers, and an `extern` declaration of every exported object (§14.5.6);
- a definition of every struct reachable from those signatures, with a
  `_Static_assert` on its size;
- a check of the target's pointer size, because layouts are target-specific.

It compiles as C11 and as C++.

An object from `--emit=obj` is in the target's format (ELF on Linux, Mach-O on macOS,
COFF on Windows). On Linux it also holds the few machine-code stubs through which the
runtime makes system calls, which the compiler's own linker otherwise adds, so a C
program links it with nothing else: `cc main.c lib.o`. On macOS and Windows such an
object (one with Axiom code: the runtime) is linked by the compiler's linkers. A shared
library (`--emit=shared`) holds C units only: the runtime is an executable's.

#### 14.5.3 Types at the boundary

| Axiom | C |
|---|---|
| `i8` … `i64`, `u8` … `u64` | `int8_t` … `uint64_t` (`int` is `i32` on every supported target) |
| `isize`, `usize` | `ptrdiff_t` / `long`, `size_t` / `unsigned long` |
| `f32`, `f64`, `bool` | `float`, `double`, `bool` |
| `*T`, `*mut T`, `?*T`, `?*mut T` | `const T *`, `T *` (`*void` / `?*void` is `const void *`, `.none` is `NULL`) |
| `fn(A, B) R`, `?fn(A, B) R` | `R (*)(A, B)` (`.none` is `NULL`) |
| SIMD types | `__attribute__((vector_size(16)))` vectors |

**Structs cross the boundary by pointer, and by value.** Axiom's struct layout rules
(§5.9) are C's natural layout rules, so a `*Point` is a valid `Point *` in C. The
header's `_Static_assert`s check this. A struct may also be a parameter or the result
of an `extern "C"` function or an `export fn` (not of an `import host` function, nor
of a function type, `E0801`): it is passed as the target's C calling convention passes
the C structure of the same members, in registers or in memory, both ways. Each of its
members must be a boundary type of the table (but `void` and a SIMD type), a struct of
such members, or an array of one (`E0801`: a slice, a union or an error union is not
one). A variadic C function takes no struct (`E0801`), and an `extern "C"` function
that takes or returns one can only be called: it is not a function value (`E0801`).

Slices, error unions, tagged unions and `error` can't appear in boundary signatures
directly. Inside structs that cross by pointer, a slice appears in C as `struct { const
T *ptr; size_t len; }`. Tagged and error unions appear as opaque byte arrays of the
right size and alignment, since C has no equivalent.

**Small integers and `bool`** are sign- or zero-extended as C requires, on every
function and every indirect call. Any Axiom function whose signature uses only
boundary types can therefore be passed to C as a callback, with no annotation.

#### 14.5.4 NULL and C strings

- Axiom pointers are non-nullable, but C returns NULL. Check pointers that come from
  C with `std/c.is_null` / `is_null_void`. Axiom never checks for NULL implicitly.
- `std/c` provides `from_cstr` (a C string viewed as `[]u8`), `to_cstr` (a copy with a
  NUL terminator) and `null_ptr`.
- Because a NUL follows every string literal (§2.5), `"%d\n".ptr` can be passed directly
  as a C format string.

#### 14.5.5 The safety boundary

The zero-undefined-behavior guarantee covers Axiom code. **C code, and whatever it
does to memory, is outside it.** A C function that writes out of bounds or frees memory
twice can corrupt the Axiom program, just as it could corrupt any C program. The
`extern "C"` block is the visible marker of that boundary.

- On WebAssembly, the damage is confined to the module's linear memory, like
  everything else.
- On native targets, Axiom's pointers are machine addresses, which is what makes them
  interchangeable with C at no cost, and C code can damage anything in the process, as
  an Axiom access that breaks §12.1's rule can.

#### 14.5.6 Objects at the boundary

```axiom
extern "C" {
    let mut errno_copy: i32;      // an object C defines, which Axiom may assign
    let table: [256]u8;           // one Axiom only reads
}

export let mut ax_count: u64 = 0;    // an object C code may use, as `ax_count`
export let ax_version: u32 = 3;      // `extern const uint32_t ax_version;`
```

- A `let` in an `extern "C"` block declares an object that C code defines, under
  its name; it has no initializer (`E0100`). Axiom code reads it, and if it is
  `mut` assigns it, as any module-level `let` (§3.1), with no synchronization: C's other uses of it
  are C's. `pub` makes it visible to importing modules.
- `export let` defines a global whose symbol is its name, which C code declares
  `extern` (the header from `--emit-header` does, `const` when it is not `mut`). It is
  generated whether or not Axiom code uses it.
- The type of either is a boundary type (§14.5.3) other than `void`, a struct whose
  members are, or an array of one (`E0801`). Neither is `threadlocal`.
- On WebAssembly the object is in the linear memory, which C and Axiom share; an
  `extern "C"` object that nothing in the module defines is a link error (memory
  cannot be imported by name).

## 15. Standard Library Core

Only the parts that the language semantics depend on are specified here.

### 15.1 `std/mem`: the global allocator

```axiom
pub fn alloc[T](n: usize) ![]mut T          // contents unspecified
pub fn alloc_zeroed[T](n: usize) ![]mut T   // every byte 0
pub unsafe fn free[T](s: []mut T) void
pub unsafe fn realloc[T](s: []mut T, n: usize) ![]mut T
pub fn dup[T](s: []T) ![]mut T
pub fn alloc_aligned[T](n: usize, align: usize) ![]mut T          // at a multiple of align
pub fn alloc_zeroed_aligned[T](n: usize, align: usize) ![]mut T
pub fn dup_aligned[T](s: []T, align: usize) ![]mut T
pub fn new[T]() !*mut T                    // one value, contents unspecified
pub fn new_zeroed[T]() !*mut T             // one value, every byte 0
pub fn create[T](v: T) !*mut T             // one value, initialized to v
pub unsafe fn destroy[T](p: *mut T) void   // frees a value from new, new_zeroed or create
pub fn alloc_bytes(size: usize) usize        // 0 if there is no memory (or size is 0)
pub fn alloc_aligned_bytes(size: usize, align: usize) usize
pub unsafe fn free_bytes(p: usize, size: usize) void
pub unsafe fn realloc_bytes(p: usize, old: usize, size: usize) usize
pub nocopy struct Box[T] { ... }             // one value, freed by its deinit
pub nocopy struct Buf[T] { ... }             // a slice, freed by its deinit
pub fn in_use() usize                        // bytes allocated and not freed
pub fn stats() Stats                         // counters: bytes in use, mapped, retained, ...
pub fn enable_threads() void
pub fn thread_exit() void
```

These are ordinary functions (§10), not builtins. The rules:

- **Freeing is `unsafe`.** Nothing proves that no other pointer to the memory is used
  afterwards, or that it is freed once, so `free`, `realloc`, `destroy`, `free_bytes` and
  `realloc_bytes` need `unsafe` (§12.9): `defer unsafe(mem.free(buf));`.
- **`Box` and `Buf`** own their memory, as `Vec` and `String` do, and need no `unsafe` to
  free it: `mem.Box.[T].init(v)` holds one value (`ptr`, `view`), `mem.Buf.[T].init(n)` a
  slice of zeroed ones (`items`, `items_mut`, `len`), `mem.Buf.[T].dup(s)` a copy of a slice
  and `mem.Buf.[T].empty()` nothing. They are `nocopy` (§5.9), and a second `deinit` does
  nothing. `unsafe(mem.Buf.[T].own(s))` and `unsafe(mem.Box.[T].own(p))` take over memory
  from the functions above. `b.take()`, and `f()!.release()` for the result of a call, give
  the slice back, to be freed with `free`.
- **Results.** Functions of `std` and `lib` that return new memory return it in a `Buf`:
  `let mut text = fs.read_file(p)!; defer text.deinit();`, and then `text.items()`.
- **Sized free.** `free` takes the slice that `alloc` (or `realloc`) returned, so the
  allocator knows the size without storing it. Freeing memory that did not come from the
  allocator, or with the wrong size, traps (`T0000`) where the allocator can tell: always
  for an address outside its spans and blocks, and for a large block freed twice. Other
  double frees corrupt its state, so that later blocks may overlap, and break the access
  rule (§12.1).
- **Failure.** `alloc`, `realloc`, `dup`, `new` and `create` return `error.OutOfMemory` when the
  system has no more memory or the byte count overflows. `realloc` leaves the old slice
  valid when it fails.
- **Alignment.** Memory is aligned to 16 bytes, enough for every type (§12.5). The
  `_aligned` functions ask for more: `align` is a power of two up to 4096 (anything else
  traps), and the memory starts at a multiple of it, for data read with wide vector loads
  (64 bytes for `f32x16`) or by the page. It is freed with `free` like any other;
  `realloc` keeps only the usual 16.
- **Zero sizes.** `alloc.[T](0)` returns an empty slice that owns no memory; freeing it
  does nothing.
- **Threads.** The allocator is safe to use from every thread. `std/thread` calls
  `enable_threads` before starting the program's second thread, and `thread_exit` on
  each thread it started when the thread's function returns; code that starts threads
  another way (from C) must call `enable_threads` first, and `thread_exit` on each such
  thread before it ends.

The design is not normative: objects up to 8 KiB are rounded up to one of 32 size classes
and carved from 64 KiB spans, one class per span, with no per-object header; larger ones are
blocks of 4 KiB units that merge with free neighbours. A single-threaded program never
locks; with threads, each thread uses one of up to 32 heaps (the least used when it first
allocates), each with its own lock, and keeps a cache of free small objects per size class
that it refills from its heap and flushes to their heaps in batches, so that most
allocations and frees take no lock. Freed memory is reused; free memory that stays unused
for about ten seconds is returned to the system with `@memory_discard`, gradually, and
past a budget large free blocks are returned at once.

A program that wants arena or pool allocation writes it on top of `mem.alloc`: an arena is
a struct that takes large blocks from `mem.alloc` and hands out pieces of them.

### 15.2 Other modules and the host ABI

The rest of the standard library, listed in `std/README.md`, is ordinary Axiom code. It adds no language rules. Operating-system
services are reached through host functions imported from module `"axiom"` (the
*Axiom host ABI*). Implementations exist for node (`std/internal/runtime/host.mjs`) and for native
programs (`native.ax` for Linux, `darwin.ax` for macOS and `windows.ax` for Windows, in `std/internal/runtime/`). A program that uses only the language and `std/mem`, `vec`,
`hash`, `map` and `matrix` needs no host at all.

One host function has no counterpart on WebAssembly: `ax_fork() i32` copies the
process, returning 0 in the copy and the copy's handle (for `ax_proc_wait`) in the
original, or a negative error where the host cannot copy a process (node returns
`-38`). The compiler uses it to compile modules in parallel (§16.7), and
compiles the program as one unit where it is missing. std does not use it.

The compiler itself uses only the host ABI and std, so it builds for every
target, WebAssembly included: `node std/internal/runtime/host.mjs axiom.wasm -- build app.ax`
produces the same bytes as the native compiler.

The Axiom runtime uses no C library. It reaches the kernel through system calls
(`std/internal/runtime/linux.ax`), starts threads with `clone` and sets up their thread-local
storage itself, starts processes with `fork` and `execve` (searching `PATH` itself), and resolves host names from `/etc/hosts` and by DNS queries to the
servers in `/etc/resolv.conf`. So a native program built by the toolchain
is a static executable with no dynamic loader, C code and the compiler's own C library
included, unless it uses a shared library (the system's C library among them: a C
function that neither the program nor the compiler's C library defines), in which case
the compiler's linker links it dynamically against those (docs/c.md, "Objects and
libraries").

### 15.3 Iterators

The standard library's iterators have one protocol. An iterator is a struct with a
method

```axiom
pub fn next(self: *mut Self) ?T      // or E!?T, if producing an item can fail
```

that returns the next item, and `.none` when there are no more (and after that). The
end is never an error, a sentinel value or a `bool`. The loop that drives one is
`while let` (§8.4); `for` makes no call, so it does not drive an iterator (§8.5):

```axiom
let mut it = str.split(line, ",");
while let .some(field) = it.next() {
    ...
}
let mut r = tar.Reader.init(bytes);
while let .some(entry) = r.next()! {     // fails with the archive's TarError
    ...
}
```

The collections' iterators give entries of pointers into the collection, so nothing is
copied: `Map`, `Lru` and `TreeMap` (and their `Dyn` forms) give
`map.Entry.[K, V]`, with `key: *K` and `value: *mut V` (a value may be changed
through it; adding or removing entries while iterating is not allowed), from `iter`,
which takes `*mut Self`; `Set` and `Map.keys` give `*K`. A cursor that is read
through its fields, such as the HTML and Markdown tree walkers, names its step
`advance`, not `next`. The test suite checks that every public method named `next`
in the library has one of the two signatures.

---

## 16. Toolchain and Agent Diagnostic Interface

### 16.1 Commands

```
axiom build <file.ax | package dir> --target=<t> [-O0..-O3] [--overflow=trap|wrap|report] -o <out>
axiom check <file.ax | package dir>              # parse and type-check only; no codegen
axiom test  <file.ax | package dir> [--filter=text] [--timeout=ms] [--show-output]   # run test blocks (§17)
axiom fmt   <file.ax|dir>... [--check] [--stdout]   # canonical layout (§16.5)
axiom profile <file.ax | package dir> [-- args]  # sampling profiler (§16.6)
axiom new   <name>                               # create a package skeleton (§4.6)
axiom doc   <std | module[.item] | dir> [--search=text]   # signatures and documentation (§16.10)
axiom audit [<file.ax | package dir>] [--all]    # the operations that need `unsafe`, by package (§12.9)
axiom cache [path|size|clean]                    # the compiled-module cache (§16.7)
axiom lsp                                        # the language server, over standard input and output
axiom version                                    # the compiler's version
axiom update [<version> | latest | head]         # replace the toolchain with another version
```

Every command accepts `--format=human` (the default) or `--format=agent-json` (§16.2)
and `--std=<dir>`. `--target` names a target of §14; `--cpu` and `--features` select
processor extensions (§13.4); `--sanitize=address` is §16.8 (`axiom test`'s default),
`--coverage` §16.9. `--overflow` selects the
overflow mode (§7.6): `trap`, the default, is the language's meaning: every `+`, `-`,
`*`, unary `-`, `MIN / -1` and `@abs` on integers traps (`T0002`) on overflow; `wrap`
wraps them; `report` wraps and reports
each site that overflowed once. The remaining options
(output kinds, linking with C, Windows subsystems and icons, the module cache's
settings, environment variables, exit codes) are the compiler's own and are listed in
[`docs/cli.md`](cli.md); this specification defines the interfaces tools rely on: the
diagnostics (§16.2, §16.3), the trap reports (§16.4), canonical formatting (§16.5), the
profiler's output (§16.6), the cache's semantics (§16.7), documentation (§16.10) and the
test report (§17.2).

- Compiler output is **deterministic**. The same inputs and flags produce byte-identical
  outputs and diagnostics.
- Diagnostics go to stderr in human mode, as `file:line:col: error[E0412]: message`,
  with the source line and a caret, and notes and fixes indented below.
- Diagnostics are sorted by file, then by start byte, then by code.

### 16.2 JSON output

With `--format=agent-json`, the command writes **one** JSON object to **stdout** and nothing
else. (Progress and log text, if any, go to stderr.) Exit codes are:

- `0`: success, possibly with warnings
- `1`: the program has errors
- `2`: invalid invocation or internal compiler error

```json
{
  "schema": "axiom-diagnostics/1",
  "status": "error",
  "diagnostics": [
    {
      "code": "E0412",
      "severity": "error",
      "message": "type mismatch in SIMD operation: expected f32x4, found f32",
      "file": "dot_product.ax",
      "span": {
        "start_line": 56, "start_col": 15, "end_line": 56, "end_col": 24,
        "start_byte": 1873, "end_byte": 1882
      },
      "context": "acc = acc + va;",
      "expected": "f32x4",
      "found": "f32",
      "notes": [
        {
          "message": "`va` declared here with type f32",
          "file": "dot_product.ax",
          "span": { "start_line": 54, "start_col": 13, "end_line": 54, "end_col": 15,
                    "start_byte": 1790, "end_byte": 1792 }
        }
      ],
      "fixes": [
        {
          "description": "broadcast the scalar to all lanes",
          "applicability": "machine",
          "edits": [
            { "file": "dot_product.ax",
              "start_byte": 1880, "end_byte": 1882,
              "replacement": "@splat(va)" }
          ]
        }
      ]
    }
  ]
}
```

**Field rules:**

| Field | Rule |
|---|---|
| `schema` | Versioned. Adding fields is non-breaking. Removing or renaming a field bumps the version |
| `status` | `"ok"` or `"error"` |
| `severity` | `"error"`, `"warning"`, or `"note"` |
| `span` | Lines and columns are **1-based**. Columns count Unicode scalar values. Byte offsets are **0-based** and `end_byte` is exclusive. Tools should prefer byte offsets |
| `expected` / `found` | Present for type errors. Types are printed in canonical source syntax |
| `fixes[].applicability` | `"machine"`: applying every edit yields a program without this diagnostic, and the fix does not change intended semantics. `"suggestion"`: plausible, needs review. `"placeholder"`: the edit contains `<…>` holes that must be filled in |
| `fixes[].edits` | Non-overlapping byte-range replacements, applied together atomically |

**Syntax errors.** A declaration (a function, a method, or another top-level declaration)
with a syntax error is *poisoned*. What follows the error in it was parsed from a guess, so:

- the parser reports at most one `E0100` in it;
- its body (a function's, or a global's initializer) is not checked; its signature is, so
  code that uses it is checked as usual (an editor's questions other than the
  diagnostics, such as completion, still see the body's types);
- no diagnostic inside it has a fix.

When the parser cannot find where the statement with the error ends, it resumes at the next
token in column 1 that starts a top-level declaration; a keyword that only starts a
declaration (`fn`, `pub`, `struct`, ...) first on its line inside a block ends the block,
as a `}` is missing there.

**Idioms of other languages.** A form that another language spells differently (`!x`, `&&`,
`i++`, `fn f() -> T`, `x as T`, `Vec<T>`, ...) is reported by its own code (`E0160` to
`E0180`), whose message names the Axiom form. Where the rewrite is certain, it comes with a
`machine` fix, and the declaration is checked as if the Axiom form had been written, so
that the mistake costs one error. The forms whose rewrite needs a choice (the conditional
operator, a C-style `for`, `if` or `match` as an expression) have a note instead, and
poison their declaration.

**Nearest names.** With `E0202` (an unknown name, or one a module does not declare) and
`E0404` (a field or method a type does not have), a note names each of the closest names
there are (three at most, the closest first) with its signature. When exactly one is
within two edits (insertions, deletions or substitutions of a byte) of the name written,
the diagnostic has a `suggestion` fix that writes it.

### 16.3 Diagnostic codes

Codes are stable. A code's meaning is never reused for something else.

| Range | Category |
|---|---|
| `E00xx` | Lexical |
| `E01xx` | Syntax (including `E0150` operator mixing) |
| `E02xx` | Names, modules, visibility, shadowing |
| `E03xx` | Declarations and items |
| `E04xx` | Types |
| `E05xx` | Literals, operators, conversions |
| `E06xx` | Control flow, returns, errors, discards |
| `E07xx` | Places, mutability, pointers |
| `E08xx` | ABI, exports, imports, SIMD, builtins |
| `Wxxxx` | Warnings, with ranges that mirror the `E` ranges. A warning does not fail a build; one that is off by default is turned on with `--warn=<code>` |
| `Txxxx` | Runtime traps (Appendix B) |

The registry. It lists every code the compiler emits, and the test suite checks that
it does (and that each is asserted by a test):

| Code | Meaning |
|---|---|
| E0001 | Byte-order mark in source |
| E0002 | Unexpected character, or `@` not followed by a builtin name |
| E0003 | Reserved word used |
| E0004 | Invalid character literal |
| E0005 | Malformed number literal, one longer than 120 characters, or one that does not fit in 64 bits |
| E0006 | Malformed escape sequence in a string or character literal |
| E0007 | Source text that is not UTF-8, or a `\r` not followed by `\n` |
| E0100 | Syntax error: unexpected token |
| E0104 | A reserved name (a keyword or primitive type name) used as a name |
| E0110 | Expressions, types and blocks nested more than 1000 levels deep (§3) |
| E0120 | Unknown builtin |
| E0150 | Operators require parentheses (§7.4) |
| E0160 | `!x` for `not x` |
| E0161 | `&&` or `\|\|` for `and` or `or` |
| E0162 | A struct literal `T{ ... }`, without the `.` of `T.{ ... }` |
| E0163 | `->` or `:` before a function's return type |
| E0164 | `x++` or `x--` (or before `x`) for `x += 1` or `x -= 1` |
| E0165 | The conditional operator `c ? a : b` |
| E0166 | `x as T` for `@as(T, x)` (or `@int_cast(T, x)`, when it may not fit) |
| E0167 | `try f()` or `f()?` for `f()!` |
| E0168 | `null`, `None`, `Some(x)`, `Ok(x)` or `Err(e)` for `.none`, `.some(x)`, `x` or `e` |
| E0169 | `::` for `.` |
| E0170 | `var x` or `mut x` for `let mut x` |
| E0171 | `.len()` on a slice or array, whose `len` is a field |
| E0172 | `if` or `match` used as an expression |
| E0173 | A C-style `for (init; cond; step)` |
| E0174 | An inclusive range `lo..=hi` for `lo..hi + 1` |
| E0175 | A prefix `*p` for `p.*` |
| E0176 | Generic parameters or arguments in angle brackets: `fn id<T>`, `Vec<T>` |
| E0177 | Generic arguments without the `.` of `Name.[T]`: `Name[T]` |
| E0178 | A string in single quotes |
| E0179 | `+` on two slices or arrays (`str.concat` joins strings) |
| E0180 | `const Name = enum { ... }` (or `struct`, `union`) for `enum Name { ... }` |
| E0201 | Name already declared in this module |
| E0202 | Unknown module, type or name |
| E0203 | Item, method, or field is not public |
| E0204 | Shadowing |
| E0205 | `Self` outside a struct or union |
| E0206 | A reserved constraint name (`Ord`, `Num`, …) used as a generic parameter |
| E0210 | Import cycle |
| E0211 | Imported module not found |
| E0213 | Two different packages with the same name in one build |
| E0214 | `pkg:` import of a package that isn't a dependency (or outside any package) |
| E0215 | Invalid `axiom.toml` |
| E0216 | Git dependency can't be fetched |
| E0217 | Package directory or manifest missing |
| E0218 | Import path absolute or containing `\` or a NUL byte, or a `std/` or `pkg:` path with a `..` part |
| E0219 | Import of an `internal` module from outside its parent's tree (§4.1) |
| E0220 | A package needs a newer compiler (`axiom` in its manifest, §4.6) |
| E0221 | Direct import of a module part file, or `import part` inside a part file (§4.1) |
| E0222 | Part file claimed by more than one module, or listed twice (§4.1) |
| E0301 | Missing return type |
| E0304 | Union or enum without variants (members) |
| E0305 | `self` parameter with a type other than `Self`, `*Self` or `*mut Self` |
| E0306 | Unknown ABI in `extern` (only `"C"`) |
| E0307 | `...` outside `extern "C"`, or with no fixed parameter |
| E0308 | Enum representation is not an integer type |
| E0309 | Two enum members with the same value |
| E0311 | Unknown trap code in `expect trap(...)` |
| E0312 | Duplicate test name in a module |
| E0313 | `inline` on an exported function, or with `@features` / `@multiversion` (§9.5) |
| E0314 | Recursion through inline functions (§9.5) |
| E0315 | `noalias` on a parameter whose type is not a pointer or slice (§3.2, §12.1) |
| E0350 | A `const`, global or array-repeat count that is not a constant expression |
| E0351 | A `const` whose value depends on itself |
| E0352 | A `const` of a type other than integer, float, bool, enum or struct |
| E0353 | A `const` union value with a payload (not supported yet) |
| E0354 | Thread-local global without `mut` |
| E0355 | A function called in its own signature (a parameter's type, say), directly or through others |
| E0400 | A type expected, found an integer, an expression or a constant |
| E0401 | Nested error union `!!T` |
| E0403 | A struct or union that contains itself by value |
| E0404 | An element, parameter or field of type `void`; a field, method or member a type does not have |
| E0405 | A value expected, found a type, module or function |
| E0406 | Calling something that is not a function |
| E0407 | Indexing a value that is not an array, slice or pointer to array |
| E0408 | Struct literal of a non-struct type |
| E0409 | A variable or binding of type `void` |
| E0410 | Struct literal fields missing or out of order |
| E0412 | Type mismatch |
| E0413 | `undefined` initializer on an immutable `let` |
| E0414 | `undefined` initializer without a type annotation |
| E0420 | Wrong number of arguments |
| E0421 | Method call on a function without a `self` parameter |
| E0460 | Generic type used without arguments |
| E0461 | Operation not permitted by the parameter's constraint |
| E0462 | Generic argument does not satisfy the constraint |
| E0463 | Cannot deduce generic argument (only literals, or not in any parameter type) |
| E0464 | Conflicting deductions for a generic parameter |
| E0465 | Instantiation depth limit exceeded |
| E0466 | Generic used where a concrete function is required (value, `export`, import) |
| E0467 | Wrong number of generic arguments |
| E0468 | Generic arguments given to something that is not generic |
| E0469 | Generic arguments given twice |
| E0470 | Unknown or invalid constraint |
| E0471 | A `const` generic parameter of an invalid type (must be an integer or function type) |
| E0472 | Array length or `const` argument that is not a non-negative integer constant |
| E0473 | Type larger than the target's largest object (§5.5), the globals together larger than that, or a function's locals larger than a frame may be (§12.2) |
| E0502 | Cannot infer type of literal |
| E0503 | Literal out of range for type, or untyped `.{}` with no context |
| E0510 | `@as` conversion is lossy |
| E0512 | `@bit_cast` size mismatch |
| E0513 | Operator applied to an operand of the wrong type |
| E0520 | Unary `-` on unsigned type |
| E0521 | `%` on floats (use `@rem`) |
| E0525 | Signed shift count |
| E0530 | Overflow in constant evaluation |
| E0531 | Division by zero in a constant expression |
| E0540 | Index is not `usize` |
| E0541 | A constant index out of bounds |
| E0601 | Missing return |
| E0602 | `return` without a value in a function that returns one |
| E0603 | `return` with a value in a `void` function |
| E0604 | `break` or `continue` outside of a loop |
| E0605 | `break` or `continue` names a label of no enclosing loop |
| E0610 | `!` used in a function that does not return `!T` |
| E0611 | `!` or `catch` on a value that is not an error union |
| E0612 | `catch` block completes normally |
| E0613 | `catch <value>` on `!void` |
| E0614 | `'??'` on a value that is not an optional (`?T`) |
| E0620 | Non-`void` result discarded |
| E0621 | Error union discarded with `_ =` |
| E0622 | Discarding a `void` expression |
| E0630 | Non-exhaustive `match` |
| E0631 | Duplicate `match` pattern |
| E0632 | Unknown field, variant or member |
| E0633 | Binding a payload from a variant or enum member that has none |
| E0634 | A pattern that cannot match the scrutinee's type |
| E0635 | A `match` arm with several patterns binds a payload |
| E0640 | Control flow leaves a `defer` |
| E0641 | `errdefer` in a function that cannot return an error |
| E0650 | Undeclared error name |
| E0651 | Too many error names (more than 65535) |
| E0652 | `error.X` is not in the error set expected (§11.3) |
| E0653 | An error, or an error union, that may not be in the error set expected, or `!` that could pass one on (§11.3) |
| E0654 | An error set that includes itself, a non-error-set type used as an error set, or invalid `infer!T` (§11.3) |
| E0701 | Assignment to an immutable place |
| E0702 | `*mut Self` method called through `*T` |
| E0703 | Mutable address of a temporary (`&mut`, or a `*mut Self` method on one) |
| E0704 | Slicing a temporary array |
| E0705 | Dereferencing `*void` or a non-pointer |
| E0706 | A pointer operation that needs `*mut`, or assignment to a non-place |
| E0707 | Cannot obtain `*mut` or `[]mut` through an immutable place |
| E0708 | Cannot copy or repeat a `nocopy` value from a place (§5.9) |
| E0709 | Use of a moved `nocopy` local variable, by a later `defer` too (§5.9) |
| E0710 | Returning or storing into a global or caller-reachable place a pointer or slice derived from a local variable (§12.2) |
| E0711 | A slice or pointer used after the memory it points into was freed, or may have moved (§12.1) |
| E0712 | An operation that needs `unsafe` outside it: a raw-pointer builtin, a C function or variable, an `unsafe fn`, uninitialized memory for a type that may hold pointers, or a thread given pointers (§12.9) |
| E0715 | A global that can hold a pointer or union, or such a part of an HTTP handler's context, that threads use at the same time without the same lock, one of them writing it (§12.8.2) |
| E0716 | A view that may be used after what it points into is gone or changed, or that goes where the signature does not say, in a module that says `@borrows;` (§12.10) |
| E0717 | A `from` or `keeps` clause names something that is not a parameter, or `from p.field` a field that is not an `Arena` (§12.10) |
| E0801 | Type not allowed at the export or import boundary |
| E0802 | Export name used more than once |
| E0810 | Comparing vectors with `==` or `<` (use `@lanes_eq`, …) |
| E0811 | Division of integer vectors, or multiplication of 8-bit lanes |
| E0812 | A vector builtin applied to a non-vector |
| E0820 | A lane index that is not constant or out of range, or `@splat` without a type from context |
| E0821 | `@offset_of` misuse |
| E0822 | An enum or integer builtin applied to the wrong type |
| E0823 | Invalid atomic operand (not a pointer to an integer, or not 32-bit for wait/notify) |
| E0824 | C variadic argument without a promoted type |
| E0825 | `@expect_eq` operand type cannot be compared |
| E0826 | `@enum_from_int` of a constant that is no member |
| E0827 | Unknown processor extension, architecture or operating system name (§13.4) |
| E0828 | Builtin used in code not compiled for the architecture or extensions it needs (§13.4) |
| E0829 | Invalid function attribute (`@features`, `@multiversion`) or module attribute (`@borrows`) |
| E0830 | Invalid atomic memory order or invalid operation/order combination (§12.8.3) |
| E0831 | `@kernel` given something other than a `const` generic parameter that is a function (§12.11) |
| E0832 | A kernel, or a function it calls, does what a GPU cannot (§12.11) |
| E0833 | A type that a kernel's context, output or parameter cannot have (§12.11) |
| E9001 | Invalid invocation: unknown option, unexpected argument, missing input |
| E9002 | Unknown target, processor or extension |
| E9003 | A tool the command needs is missing (node, cc, the native runtime) |
| E9004 | Linking failed, or is not supported for the target |
| E9005 | Cannot create the output or package files |
| E9006 | The test runner or profiler failed |
| E9007 | Internal failure: code generation or formatting |
| E9008 | `axiom update` failed: no such release, a download that fails or does not match its checksum, a checkout that cannot be moved or built |
| W0320 | A public item, or a public method of a public type, without a `///` comment. Off by default: `--warn=W0320` turns it on, for the modules whose tests would run (§17.2) |
| W0601 | Unreachable statement |
| W0631 | Unreachable `match` arm after `else` |
| W0655 | An inline error set contains errors the function can never return (§11.3) |
| W0711 | `E0711` in a module of `std` or `lib`, or with `--allow-unmarked`, where it is a warning. `--no-warn=W0711` turns it off |
| W0712 | `E0712` where `--allow-unmarked` allows it (§12.9). Off by default: `--warn=W0712` turns it on, for the modules whose tests would run (§17.2) |
| W0713 | An `unsafe` that holds nothing that needs one (§12.9), in the modules whose tests would run (§17.2) |
| W0714 | A local that owns something (§5.9) and that some path of its function neither releases nor moves on, or a call's owning result that is dropped, in the program's own modules. `--no-warn=W0714` turns it off |
| W0715 | As `E0715` for plain data, whose races lose updates but break no memory (§12.8.2), and for what a pointer given to a thread reaches, and in place of it in modules of `std` and `lib` and with `--allow-unmarked`. `--no-warn=W0715` turns it off |

### 16.4 Runtime trap reporting and stack traces

Every trap site carries a constant **site record**: trap code, source file, byte span,
line, column, the text of the failing expression, and the name of the enclosing
function. Before trapping, the program stores the record's address in a trap-info
block, together with the compared values for `@expect_eq`.

- On WebAssembly the block is reachable through the export `axiom_trap_info`.
- On native targets it is passed to the weak hook `ax_on_trap`.

Traps raised by the engine or the OS rather than by a check are mapped to their codes:
out-of-bounds memory is `T0005`, stack exhaustion `T0008`, and a bad `call_indirect`
`T0009`.

#### 16.4.1 Stack traces

Every trap and crash is reported with a **stack trace**:

```
axiom: trap T0001 (index out of bounds): xs[i] at main.ax:4:12
stack trace (innermost first):
  at get (main.ax:4:12)
  at sum (main.ax:10:14)
  at main (main.ax:29:12)
```

The trace is built from a **shadow stack**, not by unwinding the machine stack:

- Each thread has a small record: a call depth, a ring of the innermost 256
  call-site records, and a ring of 32 error-return records.
- Each call writes its call-site record (location, calling function, called
  function) at `depth % 256` and increments `depth`. When the call returns, `depth`
  goes back to its old value. No code runs at function entry or exit, and
  inlining does not remove frames. A call to an `inline` function writes its record
  only when a trap or another call inside it needs it (§9.5).
- After a trap, the frames are still in place, because nothing unwinds them. A host
  reads them through the export `axiom_shadow_stack()` (WebAssembly) or the third
  argument of `ax_on_trap` (native).
- Faults that aren't checks also get a trace: an engine trap on WebAssembly, or
  `SIGSEGV`, `SIGBUS` or `SIGFPE` on native targets, which the native runtime catches
  on an alternate signal stack. Stack exhaustion is reported as `T0008` on both
  targets.
- Consecutive identical frames are collapsed ("the frame above repeats N more
  times"). Frames beyond the ring's 256 entries are counted, not shown.

Why a shadow stack, when WebAssembly engines and native debuggers can already walk
stacks:

1. **Portability.** It works the same on every engine and OS and needs no debug
   information in the binary.
2. **Exact source locations.** A call site is recorded as an Axiom source span, not
   as a machine address that must be mapped back to source.
3. **It doubles as the profiler's stack sampler** (§16.6).

The cost is three stores and one load per call (none for a call to an `inline`
function). On call-heavy microbenchmarks (for
example, a naive recursive Fibonacci) it roughly doubles run time. On typical code it
is within measurement noise. Stack traces are on by default, and
`--stack-traces=off` removes the instrumentation.

**Frame tables.** Native code can be walked, so on every native target (x86-64 and
AArch64 Linux, macOS, Windows) the compiler builds the same records without a shadow
stack, and calls cost nothing:

- Every function keeps a frame pointer, and the executable has a table (the section
  `axiom_rets`) that maps the return address of each call to its call-site record,
  followed by the records of the calls inlined around it: calls to `inline` functions
  and the ones the optimizer inlined. The compiler keeps them with each call as it
  inlines. (On x86-64 a leaf function, whose only calls are traps, has no frame: the
  table marks such functions, and the walk finds their return addresses on the stack.)
- A trap walks the frame-pointer chain from the trap's own frame, a crash from the
  interrupted one, and looks each return address up. The frames fill the thread's
  shadow-stack record (its calls and depth) as the stores would have, so the report,
  `ax_on_trap`'s third argument and the test runner's frames are the same. Error-return
  traces (§16.4.2) still use the record's ring.
- The differences: a fault that is not a check (a raw pointer access, say) inside a
  function the optimizer inlined is reported in the function it was inlined into, and
  frames outside a callback from C code compiled without frame pointers can be missing
  (C code built with the program, `--link=file.c`, keeps them).
- Keeping frame pointers costs a register and a push and pop per function, and the
  table 16 bytes per call. A recursive Fibonacci runs in about a third of the time it
  takes with the shadow stack, the same as with `--stack-traces=off` to within noise.
- `axiom profile` (§16.6) and `--sanitize=address` (§16.8) builds, which read the
  records while the program runs, keep the shadow stack, as does WebAssembly.

Traces are diagnostics only: whether they are on never changes a program's
behavior. Record contents and layouts are toolchain ABI, not language semantics.

#### 16.4.2 Error return traces

Every `return` of an error value and every `!` that propagates an error appends a
site to the thread's error-return ring. A `catch` that handles an error clears the
ring. When a test fails because it returned an error, the trace shows where the
error started and the path it took:

```
FAIL parse config (1 ms)
     config.ax:40:6: error test returned error.BadSyntax
     error return trace (oldest first):
       lexer.ax:88:13 in next_token: return error.BadSyntax;
       config.ax:21:17 in parse: let t = lex.next_token()!;
       config.ax:41:9 in test "parse config": _ = parse(text)!;
```

### 16.5 Canonical formatting

`axiom fmt` defines the single canonical layout. It rewrites each file given (every `.ax`
file under a directory) in place; `--check` changes nothing and instead lists the files that
are not canonical, exiting with status 1 if there are any; `--stdout` prints the result. A
file with a syntax error is reported (with the usual diagnostics) and left alone. Running
`fmt` twice changes nothing. Agents SHOULD run `axiom fmt` before diffing or committing.

The layout is rebuilt from the tokens. The only things kept from the input's layout are
comments, blank lines between statements and declarations, trailing commas, and the line
breaks of a statement that has comments inside it. Two programs that are equal after
formatting are the same program.

- **Blocks.** Four spaces per level, one statement per line, `{` at the end of the line
  that opens the block and `}` on a line of its own (or before `else`). An empty block is
  `{}`. Several blank lines become one; a block has none at its start or end.
- **Declarations.** One struct field or union variant per line, each followed by a comma.
  The functions of `extern` and `import host` blocks one per line. Error sets and
  anonymous struct types stay on one line: `error { NotFound, Empty }`,
  `struct { x: f32, y: f32 }`.
- **Spacing.** Binary and assignment operators, `=>`, keywords and `:` (after) are spaced;
  prefix operators (`-x`, `not x`, `&mut x`, `*T`, `!T`, `[]u8`), `.`, `..`, calls,
  indexing and postfix `!` are not. Struct literals are `.{ a: 1 }` and `.{}`; array
  literals and argument lists are `[1, 2]` and `f(a, b)`; a capture is `catch |e|`.
- **Match arms.** An arm whose block is one statement without a nested block goes on one
  line if it fits: `.Circle(c) => { return c.r; }`. The `=>` of consecutive one-line arms
  line up.
- **Long lines.** A line longer than 120 columns is broken after `and` or `or` (when one is
  no deeper in brackets than every `,`), otherwise after the last `,` that fits, otherwise
  after another binary operator. The next line starts just inside the bracket the break
  is in; outside any bracket, after the leading `if `, `while `, `return ` (and so on) or
  the first `= `, or four columns in. If lining up with the bracket would leave too little
  room, the break goes right after the bracket and the next line is indented four more.
- **Trailing commas.** A bracketed list written with a trailing comma is laid out one item
  per line, the closing bracket on a line of its own. Without one, items fill lines.
- **Comments.** A comment on a line of its own is indented like the code that follows it.
  Trailing comments on a run of consecutive lines (of about the same length, at the same
  depth) line up two spaces after the longest line. A comment-only line indented past the
  code, right after a line with a trailing comment, continues that comment and lines up
  with it.

`axiom fmt` also tidies imports. Each run of consecutive `import "…" as name;` lines is
sorted by path; a duplicate import and an unused one are removed, except an import of a
package (`pkg:`) or of a module that has tests (importing it runs them, §17); and a
standard library module that the file uses as `name.x`, where `name` is declared nowhere,
is imported: `std/name`, or `std/group/name` when that is the only module of that name one
directory down (`vec` is `std/collections/vec`); failing that, outside the standard
library, a library module the same way (`lib/name`, `lib/group/name`: `csv` is
`lib/encoding/csv`). Inside the standard library or the libraries the import is a relative
path.

### 16.6 Profiling

```
axiom profile <file.ax> | <package dir> [--target=wasm32|native] [-O0..-O3]
                 [--rate=<hz>] [--folded=<path>] [--format=human|agent-json]
                 [-- <program arguments>]
```

`axiom profile` builds the program, runs its `main`, and reports where the time went.
Arguments after `--` are passed to the program, and its standard input is the
profiler's (so `axiom profile cmd/axiom/src/main.ax --allow-unmarked -- build app.ax -O2` profiles the
compiler).
It is a **sampling profiler**. About `--rate` times a second (default 999) it copies the
running thread's shadow stack (§16.4.1), so every sample is an exact source-level call
path. It is not an estimate from machine addresses.

```
profile: 340 samples at 999 Hz (wall time, 0.34 s)

  self%  total%  function
   99.4    99.4  spin
    0.6   100.0  main
    0.0    99.4  work

 total%  call site
   99.4  hot.ax:18:12  work -> spin
   99.4  hot.ax:22:8  main -> work

folded stacks: hot.folded (for flamegraph.pl, inferno or speedscope)
```

- **self%** counts the samples in which the function was the innermost frame. **total%**
  counts the samples in which it was anywhere on the stack, each sample counted once
  even under recursion.
- **call sites** attributes inclusive time to each call expression, so you can see
  which calls inside a function are expensive, not just which functions are.
- **Folded stacks** (`main;work;spin 338`, one line per distinct stack) are written to
  `--folded` (default `<name>.folded`). They are the input format of common flame
  graph tools.
- With `--format=agent-json`, stdout holds one `axiom-profile/1` object with
  `samples`, `hz`, `clock`, `seconds`, `functions` (`name`, `self`, `total`, and their
  percentages), `call_sites` (`file`, `line`, `col`, `caller`, `callee`, `total`,
  `context`) and `folded`. The program's own output goes to stderr.

How samples are taken:

| Target | Clock | Mechanism | Threads |
|---|---|---|---|
| native | process CPU time | a POSIX CPU-clock timer delivers `SIGPROF`, and the handler copies the interrupted thread's shadow stack (`std/internal/runtime/profile.ax`). Timer overruns weight each sample, so coarse kernel ticks don't skew totals | all threads |
| x86_64-windows | process CPU time | a sampler thread credits each thread the cycles it ran (`QueryThreadCycleTime`) at every tick; a thread with a period's worth is suspended and its shadow stack copied (`std/internal/runtime/profile_windows.ax`). Each sample is weighted by the periods it stands for, and waiting threads are not sampled | all threads |
| wasm32 | wall-clock time | the program runs on a shared memory, and a worker thread reads the main thread's shadow stack while it runs (`std/internal/runtime/profile_worker.mjs`) | main thread only |

Profile builds are otherwise identical to ordinary builds with stack traces on (the
default), except that they always use the shadow stack (also where ordinary builds use
frame tables, §16.4.1), that shadow-stack stores are volatile, so optimization can't remove
them, and that calls to `inline` functions (§9.5) record their call sites like any other,
so time spent in them is attributed to them. A program's behavior never depends on
whether it is being profiled.

Limitations in v0.1:

- Time is attributed to functions and call sites, not to individual lines inside the
  innermost function. For that, build with `-g` (§16.1) and use a native profiler.
- On WebAssembly, only the main thread is sampled.
- Stacks deeper than 256 calls lose their outermost frames. These samples are
  counted and reported as truncated.

### 16.7 Separate compilation

Each **module** is a compilation unit. A build type-checks the whole program (sema is
fast), then:

1. Compiles each module to an object file. The object holds the module's non-generic
   functions and methods, plus link-once copies of the generic instances the module
   uses.
2. Generates a small per-program **link unit**. It holds the global variables, the
   error codes and the error-name table, runtime state (the trap-info block, shadow
   stacks, and the native heap), and the host and test exports.
3. Links everything.

Module objects are cached in `<cache>/obj/`, where `<cache>` is `$AXIOM_CACHE`,
`$XDG_CACHE_HOME/axiom` or `~/.cache/axiom`. The cache key hashes everything the
object depends on:

- the compiler binary;
- the code-generation options (target, `-O`, overflow mode, stack traces, profiling,
  test mode);
- the module's sources (its entry file and all its parts) and paths;
- recursively, the **interface keys** of the modules it imports: the sources of a module's
  entry file and all its parts without the bodies of its non-generic, non-inline functions
  and methods (which importers reach by name, through their signatures; `inline` functions
  passed as `const` function generic arguments retain their bodies in the interface key),
  their paths, and the interface keys of all imports across the entry file and its parts
  in turn;
- on WebAssembly, the layout of the program's thread-locals (§12.8.6): their order,
  sizes and alignments.

Editing a module (its entry file or any of its parts) recompiles it; editing its interface
(anything but the body of a non-generic, non-inline function) also recompiles every module
that imports it, directly or indirectly. Nothing else is recompiled. Missing objects are compiled in parallel. The
toolchain's C runtime (`std/internal/runtime/*.c`) is compiled once per content and cached the
same way. `--verbose` reports how many modules were compiled and how many came from
the cache.

The cache is kept under a size limit, `$AXIOM_CACHE_LIMIT` (a number of bytes, or one
with a `k`, `m` or `g` suffix; `0` for no limit; 2 GiB by default). A build that
reuses an object marks it as used (its modification time), and after a build that
leaves the cache over the limit, the least recently used objects are removed until
it fits, except objects used or written within the last hour: a build running at
the same time keeps the objects it found, and a build that loses an object to another
process recompiles it. `axiom cache size` reports the cache's directory, the number of
objects, their size and the limit; `axiom cache path` prints the directory; `axiom
cache clean` empties it.

What makes modules independent:

| Program-wide fact | How units agree on it |
|---|---|
| Error codes (§11.1) | Module objects load `axiom.errcode.<Name>` from the link unit. A `match` on errors becomes a chain of comparisons. Adding an error name anywhere renumbers every code without invalidating any cached object |
| `@error_name` | One function in the link unit, next to the table |
| Globals | Defined in the link unit (initializers may contain error codes) and referenced by name |
| Thread-locals on WebAssembly | One block, defined in the link unit; each module's code addresses fields of it, so its layout is in every cache key |
| Generic instances | Defined link-once by every unit that uses them, under names built from module-qualified types, so the linker keeps one copy |
| Private functions | Externally visible under their module-qualified names, because another unit's generic instance may call them |
| Source locations in site records (§16.4) | A stable hash of the file's path, not a per-build file number |

**When it is used.** Separate compilation is the default for executables at `-O0` and
`-O1`. Those are the edit–build–test builds, where only changed modules are recompiled.
At `-O2` and `-O3` the default is still one whole-program unit, so functions can be
inlined across modules. `--units=module|program` overrides the default. Emitting a
single object or IR file (`--emit=obj|ir`) always uses one unit.

A program means the same whatever the unit mode. The test suite runs in both modes.

One observable difference: in module mode every non-generic function is compiled,
not only the reachable ones. So on native targets an `extern "C"` function that is
declared but never called must still exist at link time.

---

### 16.8 The address sanitizer

Slices, arrays and integer arithmetic are checked by the language itself (Appendix B),
so the errors a sanitizer adds are those of memory *lifetime*: using memory after it is
freed, freeing it twice or with the wrong size, reaching outside an allocation through a
pointer made from an address, and never freeing it. `--sanitize=address` (accepted by
`build`, `test` and `profile`) checks for them. `axiom test` builds with it unless given
`--sanitize=none`: a program that keeps the rules of §12.1 behaves the same either way,
so tests still test what ships. It applies on every target the tests run on, and to
Axiom code only (§14.5.5); for a C program, or an Axiom program with C units,
`axiom test` builds without it, and `--sanitize=address` given
explicitly is refused for C sources as for `build`.

- The global allocator (`std/mem`) puts a header before each allocation and a redzone
  after it, and keeps *shadow memory*: one byte per 8 bytes of heap, saying how many of
  them may be used or why they may not (redzone, freed).
- The compiler checks every load and store through a pointer or slice, `@mem_copy`,
  `@mem_set`, `@mem_eq`, `@load`, `@store`, the atomics, and `for` over a slice,
  against the shadow memory. An access to memory that is not allocated traps with
  `T0012` at the access, after a report on stderr of what was accessed and where it was
  allocated and freed:

  ```
  axiom: AddressSanitizer: heap-use-after-free: 4-byte access at 0x1100c4: 4 bytes inside a 16-byte allocation at 0x1100c0, freed
  freed:
    at main (uaf.ax:20:5)
  allocated:
    at make (uaf.ax:13:14)
    at main (uaf.ax:19:14)
  axiom: trap T0012 (memory error): xs[1] at uaf.ax:21:27
  ```

- Freed memory is kept poisoned in a quarantine (64 MiB; 16 MiB in a test, since tests
  run in parallel) before the allocator reuses it, so late uses of it are caught for a
  while. `realloc` always moves.
- `free` checks its argument: a double free, a size other than the allocation's, or
  memory the allocator did not hand out traps with `T0012`.
- When `main` returns, the allocations never freed are reported as leaks, and the exit
  status becomes 23 if it was 0. Memory kept on purpose until the end can be excluded:
  allocations made between `mem.leaks_ignored(true)` and `mem.leaks_ignored(false)`
  are not reported. In a test binary (`axiom test`, unless `--sanitize=none`), where
  each test runs in a process or instance of its own, a test that passes but leaves
  allocations unfreed fails with the code `leak`, and the report is its output. A use
  after free or another memory error fails the test with `T0012`, and a test's default
  time limit is 30 s instead of 10 s.

The allocator and the runtime are not instrumented. Under `--sanitize=address`,
address-taken local arrays, structs, and unions are allocated in an ASan stack
quarantine frame and poisoned on function exit, trapping indirect stack use-after-return
(such as a local-derived pointer or slice returned through a call) with `T0012`
(`stack-use-after-return`). Other memory that is not from the heap (globals, scalar
locals, memory from `@memory_grow`) is not checked. Allocation sites come from
the shadow stack (which sanitizer builds keep also where other builds use frame tables,
§16.4.1), so they need `--stack-traces=on` (the default). Each checked access
looks its shadow byte up inline and calls into `std/mem.ax` only when that test fails, so
programs typically run three to four times slower, and use more memory. In code,
`@sanitize_address()` is a constant: whether the program is being built with the
sanitizer.

### 16.9 Coverage for fuzzing

`--coverage=afl` (accepted by `build`, `test` and `profile`; `--coverage=none` is the
default) builds a program a coverage-guided fuzzer can run, in the coverage map
protocol such fuzzers use. It is supported for native Linux targets (`x86_64`,
`aarch64`, and `native` on Linux); for other targets it is an error (`E9001`).

- After optimization, the compiler adds an edge counter at the start of every basic
  block of every function but the runtime's (`std/internal/runtime/`): with `cur` the
  block's number below 65536, `map[cur ^ prev] += 1` (wrapping, a byte per entry), then
  `prev = cur >> 1`. A block's number is a hash of its function's symbol and its
  position in the function, so the same build gives the same numbers. The counters do
  not change what the optimizer does to the program's own code.
- The map is the runtime's own 64 KiB until the program starts. Before the program's
  `main` (§14), the coverage runtime (`std/internal/runtime/coverage.ax`) attaches the
  shared memory named by the environment variable `__AFL_SHM_ID`, if set, as the map;
  then, if a fork server listens on file descriptors 198 and 199 (a 4-byte hello on 199
  succeeds), it serves it: for each 4-byte request on 198 it forks a child, which runs
  the program, and replies with the child's process id and then its wait status. Run
  outside a fuzzer, an instrumented program behaves as the uninstrumented one.

Programs and their tests run slower: a few instructions per block, typically 1.3 to 2
times the time. `prev` is one per program, not per thread, so
the edges of threads running at the same time mix.

### 16.10 Documentation

`axiom doc` prints the signatures and documentation of modules and their items
([`docs/cli.md`](cli.md) lists its forms: `std`, a module such as `std/str`, an item
such as `std/str.split` or `std/collections/vec.Vec.push`, `pkg:<name>`, a file, a
directory, and `--search=<text>`). It parses the modules it reads and does not check
them, so it documents a module that does not compile as far as it parses.

- **Documentation.** An item's documentation is the `///` comment lines just above it.
  A field's or a variant's is that, or the `//` comment after it on its line. A
  **module's summary** is the first comment block of its file: the `//` lines (not
  `///`) from its first line that is not blank, without lines that are only `=` or `-`
  and without a leading `<path>.ax - `.
- **Items.** The public declarations of the module's file and its part files: functions,
  structs, unions, enums, error sets, constants and globals, and the public methods of
  types. Signatures are printed as written, on one line, without bodies. A function
  that returns a named error set has the set's names (and those of the sets it
  includes) listed; `!T` is "any".
- **Modules.** Those under a directory are its `.ax` files at any depth, but part files
  and those under a directory named `internal` (§4.1) or `testdata`.

With `--format=agent-json`, stdout holds one object. Its schema is `axiom-doc/1`, with
the field rules of §16.2; a failure is an `axiom-diagnostics/1` object. One of:

```json
{"schema":"axiom-doc/1","status":"ok","modules":[
  {"name":"std/str","file":"std/str.ax","summary":"byte strings: comparing, searching, ..."}]}
{"schema":"axiom-doc/1","status":"ok","module":{"name":"std/str","file":"std/str.ax",
  "summary":"<the whole summary>","items":[<item>, ...]}}
{"schema":"axiom-doc/1","status":"ok","item":<item, in full>}
{"schema":"axiom-doc/1","status":"ok","query":"split","items":[<item, with "module">, ...]}
```

An item is `{"name", "kind", "signature", "summary", "file", "line"}`: `kind` is `fn`,
`method`, `struct`, `union`, `enum`, `error`, `const` or `global`; `summary` is the
documentation's first sentence; a method has `type` (its type's name), a type
`methods` (items). In full, an item also has `module`, `doc` (the whole
documentation), and as they apply `errors` (`{"kind", "set", "names"}`, with `kind`
one of `set`, `inline`, `any`, `inferred` and `param`, a generic error parameter),
`names` (an error set's), `fields` and `variants` (`{"name", "type" or "value", "doc",
"line"}`) and `private_fields` (how many fields are not public).

## 17. Testing

### 17.1 Test blocks and assertions

```axiom
test "parse accepts digits" {
    @expect_eq(parse_u64("42")!, 42);
    @expect(parse_u64("7")! < 10);      // any bool expression
}

test "indexing past the end traps" expect trap(T0001) {
    let xs: [2]u8 = [1, 2];
    let i: usize = 5;
    _ = xs[i];
}
```

- `test "name" Block` is a top-level declaration. Its body is checked like a function
  returning `!void`, so `!` propagates errors out of it. Tests can use the module's
  private items.
- Test names must be unique within a module (`E0312`). Tests are not names: they can't
  be called or referenced.
- Tests are **type-checked in every build** but compiled only by `axiom test`. A
  broken test fails the build, so tests never rot silently. They add nothing to
  normal outputs.
- A test **passes** if its body completes. It **fails** if it returns an error, traps,
  or doesn't finish within the timeout.
- `expect trap` inverts this: the test must trap. `expect trap(Tnnnn)` requires that
  specific trap code (`E0311` for an unknown code). Traps are defined behavior (§12.7),
  so they are testable.
- `@expect(cond)` traps with `T0011` when `cond` is false.
- `@expect_eq(a, b)` traps with `T0011` when `a != b`, and records both values. It
  compares integers, floats, `bool`, `error`, enums, pointers, and `[]u8` by content
  (`E0825` for other types). Both builtins also work outside tests, as assertions
  that stay on in every build.

### 17.2 Running tests

```
axiom test file.ax|<package dir> [--target=wasm32|native] [--filter=text] [--timeout=ms] [--show-output] [--sanitize=address|none] [--format=agent-json]
```

- **The sanitizer.** Tests are built with the address sanitizer (§16.8) unless
  `--sanitize=none` is given, where it applies, so a test that uses memory after
  freeing it fails with `T0012`, and one that leaks fails with `leak`.

- **Which tests run.** The tests in `file.ax`, plus those of the modules it imports that
  belong to the same package as `file.ax`, or, outside packages, that are not standard
  library modules. Given a package directory, the tests of every module in the package
  (§4.6.4). Dependencies' tests don't run. Running `axiom test std/collections/vec.ax`
  tests a standard library module.
- **Isolation.** Each test runs in isolation: a fresh WebAssembly instance in its own
  worker, or a forked process on native targets. A trap, a hang or corrupted memory
  can't affect other tests. Independent tests run in parallel. A trap in a thread the
  test started ends the test as its own trap would (`expect trap` applies to it).
- **Output.** Each test's output (stdout and stderr) is captured and reported with it:
  under a failing test's report, and under every test's with `--show-output` (the JSON
  format always has it).
- **Exit status.** `0` if every selected test passed, `1` if any failed, `2` if the tests
  could not be built or run. Compile errors are reported as diagnostics (§16.2).

With `--format=agent-json`, stdout holds one object:

```json
{"schema":"axiom-tests/1","status":"fail","passed":3,"failed":1,"tests":[
  {"name":"parse accepts digits","file":"parse.ax","status":"fail","duration_ms":4,
   "failure":{"code":"T0011","message":"expected equal values, left: 41, right: 42: @expect_eq(...)",
              "file":"parse.ax","span":{"start_line":2,"start_col":5,"end_line":2,"end_col":36,
              "start_byte":40,"end_byte":71},"context":"@expect_eq(parse_u64(\"42\")!, 42);"},
   "output":""}]}
```

`failure.code` is one of:

- a trap code (`T0000` to `T0013`);
- `error`: the test returned an error, and the message names it;
- `leak`: the test passed and left allocations unfreed (with the sanitizer, §16.8);
- `no_trap`: an `expect trap` test completed;
- `timeout`.

The span points at the failing expression, or at the test's name when there is no more
precise location.

## 18. Complete Example

`examples/dot_product/dot_product.ax`:

```axiom
// =============================================================================
// File: dot_product.ax
// Build: axiom build dot_product.ax --target=wasm32-freestanding -O3 -o engine.wasm
// =============================================================================

import "std/mem" as mem;

import host "env" {
    fn console_log(ptr: *u8, len: usize) void;
}

error { DimensionMismatch }

// -----------------------------------------------------------------------------
// SIMD dot product
// -----------------------------------------------------------------------------
pub fn dot_product_simd(a: []f32, b: []f32) !f32 {
    if a.len != b.len {
        return error.DimensionMismatch;
    }

    let n = a.len;
    let chunks = n / 4;
    let mut acc: f32x4 = @splat(0.0);

    let mut i: usize = 0;
    while i < chunks * 4 {
        let va = @load(f32x4, a[i..i + 4]);
        let vb = @load(f32x4, b[i..i + 4]);
        acc = acc + va * vb;
        i += 4;
    }

    // Pairwise horizontal sum: (l0 + l1) + (l2 + l3)
    let mut total = @reduce_add(acc);

    // Scalar tail
    while i < n {
        total += a[i] * b[i];
        i += 1;
    }

    return total;
}

// -----------------------------------------------------------------------------
// Exports
// -----------------------------------------------------------------------------
export fn compute(length: usize) f32 {
    let vec_a = mem.alloc.[f32](length) catch return -1.0;
    defer unsafe(mem.free(vec_a));
    let vec_b = mem.alloc.[f32](length) catch return -1.0;
    defer unsafe(mem.free(vec_b));

    for i in 0..length {
        vec_a[i] = 1.5;
        vec_b[i] = 2.0;
    }

    let result = dot_product_simd(vec_a, vec_b) catch return -2.0;

    let msg = "dot product computed";
    console_log(msg.ptr, msg.len);

    return result;
}
```

---

## Appendix A: Builtin Functions

Builtins are how Axiom reaches what other languages leave to inline assembly. There is no
inline assembly, nor inline WebAssembly: an escape hatch into one instruction set weakens
every guarantee around it and has to be translated on every other target, while a builtin
is portable and type-checked.

In the table, `T` and `V` denote **type** arguments. `S` denotes any integer type and `F`
any float type. `Vec` denotes any SIMD type. A **const** argument must be a constant
expression.

### A.1 Types and layout

| Builtin | Signature | Notes |
|---|---|---|
| `@size_of(T)` | `usize` | |
| `@align_of(T)` | `usize` | |
| `@offset_of(T, field)` | `usize` | `field` is an identifier |
| `@min_value(T)` / `@max_value(T)` | `T` | integer T |

### A.2 Conversions

See §6.2: `@as`, `@int_cast`, `@truncate`, `@int_from_float`, `@float_from_int`,
`@float_cast`, `@bit_cast`, `@int_from_enum`, `@enum_from_int`, `@int_from_ptr`,
`@ptr_from_int`, `@ptr_cast`.

### A.3 Slices and memory

| Builtin | Signature | Notes |
|---|---|---|
| `@ptr_add(p, n)` / `@ptr_sub(p, n)` | `*T, usize → *T` (`*mut T → *mut T`) | `n` elements of `T` past (before) `p`. Never traps; the result must stay in `p`'s object (§5.7) |
| `@slice_from_ptr(p, n)` | `*T, usize → []T` (`*mut T → []mut T`) | No check at creation. The slice's accesses are bounds-checked against `n`, so `p` and `n` must describe memory of one object (§12.1) |
| `@prefetch(p)` | `*T → void` (or `*mut T`) | A hint that `p`'s memory will be read soon; no other effect, never traps (§5.7). Nothing on WebAssembly |
| `@prefetch_write(p)` | `*T → void` (or `*mut T`) | A hint that `p`'s memory will be written soon; no other effect, never traps (§5.7). Nothing on WebAssembly |
| `@cast_slice(T, s)` | `[]U → []T` (keeps mutability) | Traps `T0006` if `s.len * size_of(U)` is not a multiple of `size_of(T)` |
| `@mem_copy(dst, src)` | `[]mut T, []T → void` | Traps `T0006` if lengths differ. Overlap is allowed (memmove semantics) |
| `@swap(a, b)` | `*mut T, *mut T → void` | Exchanges the values at `a` and `b` in place (works for `nocopy` types) |
| `@mem_set(dst, v)` | `[]mut T, T → void` | |
| `@mem_eq(a, b)` | `[]T, []T → bool` | Bytewise. Lengths may differ, in which case the result is `false` |
| `@volatile_load(p)` | `*T → T` | Reads memory at `p` without load elimination, reordering across other volatile operations, or constant folding |
| `@volatile_store(p, v)` | `*mut T, T → void` | Writes `v` to `p` without dead-store elimination or reordering across other volatile operations |
| `@volatile_zero(s)` | `[]mut T → void` | Zeroes every byte of `s` without dead-store elimination (for wiping secrets before freeing or returning) |
| `@memory_size()` | `→ usize` | In 64 KiB pages |
| `@memory_grow(pages)` | `usize → !usize` | Returns the previous size, or `error.OutOfMemory` |
| `@memory_discard(addr, len)` | `usize, usize → void` | The whole 64 KiB pages in `[addr, addr + len)` that `@memory_grow` handed out may be returned to the system; their bytes become unspecified (on native targets they read as zero). Pages outside that region (the stack, globals, code, memory from C) are left alone, and so is all of a range that misses it. WebAssembly memory cannot shrink, so there it does nothing |

### A.4 Scalar integer and float

| Builtin | Notes |
|---|---|
| `@clz(x)`, `@ctz(x)`, `@popcount(x)` | Return the same type as `x`; lane-wise on integer vectors |
| `@rotl(x, k)`, `@rotr(x, k)` | `k` is taken modulo the width |
| `@add_sat(a, b)`, `@sub_sat(a, b)`, `@mul_sat(a, b)` | Saturating, in every overflow mode. Also lane-wise on 8/16-bit integer vectors (add/sub only) |
| `@add_checked`, `@sub_checked`, `@mul_checked` | Returns `!T`, with `error.Overflow`, in every mode |
| `@mul_wide(a, b)` | `T, T → struct { lo: T, hi: T }` for any integer `T` (double-width product) |
| `@mul_high(a, b)` | `T, T → T` for any integer `T` (high half of the double-width product) |
| `@add_carry(a, b, cin)` | `T, T, u8 → struct { value: T, carry: u8 }` for unsigned `T` (`cin & 1` in, `0`/`1` out) |
| `@sub_borrow(a, b, bin)` | `T, T, u8 → struct { value: T, borrow: u8 }` for unsigned `T` (`bin & 1` in, `0`/`1` out) |
| `@div_wide(hi, lo, d)` | `T, T, T → struct { quo: T, rem: T }` for unsigned `T`; traps `T0003` if `d == 0` or `hi >= d` |
| `@min(a, b)`, `@max(a, b)` | Floats: a NaN operand gives NaN, and `-0.0 < +0.0` (WASM semantics) |
| `@abs(x)` | Integer `@abs(MIN)` overflows (§7.6): it traps by default, and is `MIN` under `--overflow=wrap`. Lane-wise on vectors, where it always wraps |
| `@sqrt`, `@floor`, `@ceil`, `@trunc`, `@nearest`, `@fma(a, b, c)`, `@copysign(a, b)` | Floats |
| `@rem(a, b)` | Floats: `a - n * b`, where `n` is `a / b` truncated toward zero, computed exactly (C's `fmod`): the result is exact, and a zero has the sign of `a`. NaN if `a` is infinite or NaN or `b` is zero or NaN; `a` if `b` is infinite |

### A.5 SIMD

| Builtin | Signature |
|---|---|
| `@splat(x)` | Scalar to `Vec`, with the type taken from context |
| `@vec(V, l0, l1, …)` | Construct a vector from exactly `lanes(V)` lane values |
| `@lanes(V)` | Compile-time constant lane count of `V` as `usize` |
| `@extract_lane(v, const i)` | `Vec → lane` |
| `@replace_lane(v, const i, x)` | `Vec → Vec` |
| `@load(V, s)` / `@store(s, v)` | Slice-checked load/store of the vector's size (§13.2) |
| `@load_partial(V, s)` / `@store_partial(s, v)` | The first `min(s.len, lanes)` lanes, from or to a slice of the lane type; the rest of a load is zero (§13.2) |
| `@shuffle(a, b, const [i0, …])` | Two-input lane shuffle; the result has as many lanes as indices (128, 256 or 512 bits). Indices must be in range (`E0820`) |
| `@swizzle(a, idx)` | Runtime indices (an integer vector of the same shape, unsigned) into the whole vector, of any lanes. Out-of-range indices give 0 (WASM semantics) |
| `@swizzle2(a, b, idx)` | `@swizzle` over the lanes of `a` then `b` |
| `@lanes_eq/ne/lt/le/gt/ge(a, b)` | Produce a mask vector |
| `@select(mask, a, b)` | Bitwise select |
| `@any_true(v)`, `@all_true(v)` | `→ bool` |
| `@bitmask(v)` | `→ u32`, one bit per lane (`u64` for 64 lanes) |
| `@reduce_add(v)` | Halves folded (§13.2). Integer lanes wrap |
| `@dot(a, b)` | Float vectors: `@reduce_add(a * b)`. `i16` lanes: WASM `i32x4.dot_i16x8_s`, giving half as many `i32` lanes; lane `i` is `a[2i] * b[2i] + a[2i+1] * b[2i+1]` in `i32`, which wraps only when both products are `-32768 * -32768`. One instruction per register on x86 (`pmaddwd`) and WebAssembly. `i8` lanes, or `u8` lanes by `i8` lanes as many (a multiple of 4): a quarter as many `i32` lanes; lane `i` is the sum of `a[4i+k] * b[4i+k]` for `k` from 0 to 3, which never wraps |
| `@widen_low(v)`, `@widen_high(v)` | Integer `Vec` of 8-, 16- or 32-bit lanes → half its lanes, twice as wide, extended by the lane type (§13.2) |
| `@narrow(T, a, b)` | `Vec, Vec → T`: the lanes of `a` then `b`, saturated to `T`'s narrower lanes (§13.2) |

### A.6 Atomics

See §12.8.3: `@atomic_load`, `@atomic_store`, `@atomic_add`, `@atomic_sub`,
`@atomic_and`, `@atomic_or`, `@atomic_xor`, `@atomic_xchg`, `@atomic_min`,
`@atomic_max`, `@atomic_cas`, `@atomic_wait`, `@atomic_notify`, `@fence`.

### A.7 Control

| Builtin | Notes |
|---|---|
| `@trap()` | Diverges and traps with `T0000`. Usable where any type is expected |
| `@black_box(x)` | `T → T` | Returns `x` as an opaque value: prevents constant folding, dead-code elimination, and branch conversion across the call |
| `@error_name(e)` | `error → []u8` |
| `@expect(cond)` | Traps with `T0011` if `cond` is false (§17.1) |
| `@expect_eq(a, b)` | Traps with `T0011` if `a != b`, recording both values (§17.1) |
| `@memory_error()` | Diverges and traps with `T0012`: how `std/mem` reports a bad `free` under the address sanitizer (§16.8) |
| `@sanitize_address()` | `→ bool`, a constant: whether the build uses `--sanitize=address` (§16.8) |

### A.8 Processor extensions

See §13.4 and §13.5.

| Builtin | Notes |
|---|---|
| `@target_has("ext")` | `→ bool`, a constant: the code may use extension `ext` |
| `@target_arch("arch")` | `→ bool`, a constant: `wasm32`, `wasm64`, `x86_64`, `aarch64` or `nvptx64` |
| `@kernel(F)`, `@kernel_views(C)`, `@kernel_index()` | For `std/par` (§12.11) |
| `@target_os("os")` | `→ bool`, a constant: `linux`, `macos`, `windows` or `none` (WebAssembly) |
| `@cpu_has("ext")` | `→ bool`: the running processor has extension `ext` |
| `@x86_cpuid(leaf, subleaf)` | `u32, u32 → u32x4`; needs `x86_64` |
| `@x86_xgetbv(xcr)` | `u32 → u64`; needs `x86_64` |
| `@x86_aesenc(s, k)`, `@x86_aesenclast`, `@x86_aesdec`, `@x86_aesdeclast`, `@x86_aesimc`, `@x86_aeskeygenassist` | AES rounds and key expansion; need `x86_64`, `aes` (§13.5) |
| `@x86_clmul(a, b, imm)` | carry-less multiplication; needs `x86_64`, `pclmul` (§13.5) |
| `@x86_sha1rnds4`, `@x86_sha1nexte`, `@x86_sha1msg1`, `@x86_sha1msg2`, `@x86_sha256rnds2`, `@x86_sha256msg1`, `@x86_sha256msg2` | SHA-1 and SHA-256; need `x86_64`, `sha` (§13.5) |
| `@x86_crc32c(crc, x)` | CRC-32C; needs `x86_64`, `sse4.2` (§13.5) |
| `@arm_aese`, `@arm_aesd`, `@arm_aesmc`, `@arm_aesimc`, `@arm_pmull`, `@arm_pmull2` | AES and carry-less multiplication; need `aarch64`, `aes` (§13.5) |
| `@arm_sha1c`, `@arm_sha1p`, `@arm_sha1m`, `@arm_sha1h`, `@arm_sha1su0`, `@arm_sha1su1`, `@arm_sha256h`, `@arm_sha256h2`, `@arm_sha256su0`, `@arm_sha256su1` | SHA-1 and SHA-256; need `aarch64`, `sha2` (§13.5) |
| `@arm_sha512h`, `@arm_sha512h2`, `@arm_sha512su0`, `@arm_sha512su1` | SHA-512; need `aarch64`, `sha512` (§13.5) |
| `@arm_eor3`, `@arm_bcax`, `@arm_rax1`, `@arm_xar` | SHA-3; need `aarch64`, `sha3` (§13.5) |
| `@arm_crc32(crc, x)`, `@arm_crc32c(crc, x)` | CRC-32 and CRC-32C; need `aarch64`, `crc` (§13.5) |

---

## Appendix B: Trap Conditions

This is the complete list of runtime traps. Each has a stable code.

| Code | Condition |
|---|---|
| `T0000` | `@trap()` or WASM `unreachable` |
| `T0001` | Index or slice bounds violation |
| `T0002` | Integer overflow of `+`, `-`, `*`, unary `-`, `MIN / -1` or `@abs` (§7.6), in the default `trap` overflow mode |
| `T0003` | Integer division or remainder by zero |
| `T0004` | `@int_cast` value out of range |
| `T0005` | Linear-memory access out of bounds |
| `T0006` | Length precondition failed (`@load`, `@store`, `@cast_slice`, `@mem_copy`) |
| `T0007` | Invalid union tag or enum value at `match`; `@enum_from_int` of a value that is no member |
| `T0008` | Stack exhaustion |
| `T0009` | Invalid function pointer or signature mismatch (`call_indirect`) |
| `T0010` | Misaligned atomic access (§12.8.3) |
| `T0011` | Expectation failed: `@expect` / `@expect_eq` (§17.1) |
| `T0012` | Memory error found by the address sanitizer (§16.8); arguments for `noalias` parameters that overlap, one of them `mut` (§12.1) |
| `T0013` | A function compiled for processor extensions the running processor lacks (`@features`, §13.4) |

Nothing else traps. The only undefined behavior is an access that breaks the rule of §12.1
on a native target.
