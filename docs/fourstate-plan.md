# Four-state simulation (local fork plan)

Verilator is a two-state simulator: `V3Unknown` replaces every X/Z with 0/1 (`--x-assign`,
`--x-initial`). Upstream has a placeholder `--fourstate` flag and has prepared types, but no
four-state simulation. This fork adds it under `--fourstate`.

## Design: dual-rail lowering

Each four-state signal `v` gets a hidden two-state companion `v__Vx` of the same width: its X
mask, where 1 means that bit is unknown. The value rail is the original signal; under X bits
its value is don't-care.

A new pass, `V3FourState`, runs after `V3LiftExpr` (every expression is then pure, so it can be
cloned) and before `V3Unknown`. It rewrites the design so that everything after it stays
two-state: the code generator, the scheduler and the optimizations need no changes.

- **Signals.** Module-level packed four-state variables and ports get a mask. Ports of the
  module under the top wrapper are driven from C++, so they are known and get none.
- **Initial X.** Masks start all ones, so a signal reads X until something assigns it. An
  initializer (`logic a = 0`) is an assignment and clears it.
- **Assignments.** `lhs = rhs` also assigns `lhs__Vx = X(rhs)`, before the value for a blocking
  assignment, as X(rhs) reads the old values. X(rhs) follows IEEE 1800-2023 11.4:
  - `~a`: X(a). `a & b`: X unless one side is a known 0. `a | b`: X unless one side is a
    known 1. `^`: either X.
  - Arithmetic, relational, shifts by an unknown amount: any X makes the whole result X.
  - `==`, `!=`: X, unless known bits already differ.
  - `!`, `&&`, `||`, reductions: by known-true / known-false of the operands.
  - `c ? a : b` with c X: the bits where a and b agree and are known; the rest X.
  - Selects, concatenations, extends: the masks move with the bits.
  - Anything else (function calls, system functions): assumed known.
- **Control.** `if`, loop conditions: X is false (11.4.7, 12.4). `case` with an X expression
  matches no known item, so it takes the default.
- **Four-state comparisons.** `===`, `!==` compare masks and known values; `$isunknown` is the
  OR of the mask.
- **Instances.** Each port with a mask gets a mask port; each instance connects it, to the
  mask of the input expression or the mask of the output signal.

## Milestones

1. **Core lowering** (above), checked by self-checking tests with `$isunknown` and `===`.
1. **Waveforms.** VCD and FST show `x` from the masks.
1. **Printing.** `$display` `%b`/`%h`/`%o` print `x`; `%d` prints `x` for an unknown value.
1. **Coverage of the language.** Unpacked arrays and memories, structs, function and task
   arguments and locals, interfaces, hierarchical references, `casex`/`casez`/`==?`/`inside`,
   edges involving X (`0 -> x` is a posedge), Z as a distinct value (from `V3Tristate`).
1. **Performance.** Skip masks of signals proven known; simplify mask logic.

## Limits

Milestones 1 to 4 are done except Z as a distinct value. What stays two-state, or is approximate:

- Z is X: a `case`/`casez` item `?` or `z` compared with an X expression bit is not a wildcard
  (`t_case_x`, `t_case_cond_item`); tristate nets show `x` where Z is expected.
- A variable gets no mask, so reads as known, when it is written in a way a mask cannot follow:
  through an unpacked slice, a concatenation target, a system task output (`$sscanf`, ...), a
  class method or virtual interface, an output of a task that is not lowered (class methods,
  DPI, virtual or constructor methods, `ref` arguments, functions called in a sensitivity list),
  or a modport expression into a nested interface.
- Arrays and memories are not traced with X; `$readmem` marks the whole memory known;
  `case ... inside` takes the default for an X expression rather than matching item by item.
- An operation on unpacked values (`==` of arrays) or an expression with side effects is
  two-state.
- `--coverage-fsm` finds no state machines (warns).
- Simulation is IEEE four-state, so tests that rely on two-state start values differ: an
  uninitialized counter stays X (`t_case_unique_overlap`), and an initial block that reads at
  time 0 another block's initial value or a continuously computed net may see X
  (`t_func_dotted_*`, `t_interface_param_dependency`). `@(v)` wakes on `x -> 0`.
  `+verilator+rand+reset` does not apply: an uninitialized `logic` is X
  (`t_unpacked_reset_bulk`).
- `%p` prints an X bit as 0.
- A write through a variable index V3Width truncates (`wto[bitn*32+:8]` of 32 bits) wraps as it
  does two-state; with X data the wrap shows (`t_select_plus_mul_pow2`).
- V3Case statistics and table optimizations count fewer cases: a case whose expression may be X
  runs under `if (|expr__Vx) ... else case`.

## Status

Milestone 1 works: `test_regress/t/t_fourstate_lower*.py` (one per `--x-assign` mode) check X
through operators, `===`/`$isunknown`, ports, flops with and without reset, `if`/`case` with an X
condition, and 20-term `&`/`|` chains. Implementation notes:

- Inserting a statement before the one being visited makes the visitor revisit that spot, so each
  lowered statement is marked (`user2`) to be lowered once.
- A mask used twice in a parent mask (`&`, `|`, `==`, `?:`, ...) is stored in a `__Vxtmp`
  temporary when large, so mask logic grows linearly with expression depth, not exponentially.
- `V3Const` no longer folds `if (c) x = a; else x = b;` into `x = c ? a : b` while `c` is
  four-state: an X condition takes the else branch but merges both sides of `?:`.

Milestones 2 to 4 (December 2026):

- Waveforms: each masked signal gets an `IS_XMASK` RTMD sibling; VCD writes `x` bits, FST an
  `x` string, SAIF counts X as 0.
- Printing: `%b`/`%o`/`%h`/`%x`/`%d` print `x` (all bits of a digit unknown) or `X` (some),
  padded unless `%0`; `VL_XDIGITS_{Q,W}` in `verilated_funcs.h` forms the digits.
- Language: `case`/`casez`/`casex` and `==?` by IEEE rules, X edges (`0 -> x` is a posedge),
  unpacked arrays (an X index reads X), packed structs and enums, interfaces and packages,
  hierarchical references and modport expressions, task and function arguments, results and
  locals. Bits a variable select reads past the end of a vector are X, bit by bit.
- Cases: one whose items are constants stays an `AstCase` (V3Case lint, `unique` checks and
  tables) under `if (|expr__Vx) <X path> else case`; the `if` is marked so V3Active sees no
  latch on the X path. Only a case with X items that are not constants becomes an if-else chain.
- Ports: a constant output port has a mask; an output without one drives a known mask.
  Variables driven continuously (an `assign`, an instance output) do not start X, so a constant
  driver still folds.
- Size: `===`/`!==` and `$isunknown` results are known (no mask of their own). `t_math_pow`
  generates 4.1 MB of C++ (1.2 MB two-state; 54 MB before these changes).
- `t_fourstate_*` (15 tests) pass.
- Regression sample with `--fourstate` (1,087 `t_case`, `t_inst`, `t_func`, `t_interface`, `t_mem`,
  `t_assign`, `t_display`, `t_sel`, `t_math`, `t_param`, `t_struct`, `t_enum`, `t_always`,
  `t_gen`, `t_unpacked`, `t_array` tests): 1,060 pass. The rest are the limits above, V3Case
  statistics goldens, and environment failures (sanitizers under a memory limit, FST without lz4).
