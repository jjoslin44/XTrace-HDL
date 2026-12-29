// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state lowering (--fourstate, milestone 1): X propagation through operators, ports,
// flops, if/case, and deep expressions.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define CHECK(cond) if (!(cond)) begin $display("%%Error: line %0d: %s", `__LINE__, `"cond`"); errors++; end

module sub(input logic [3:0] i, output logic [3:0] o);
  assign o = ~i;
endmodule

module t;
  int errors = 0;
  logic a, b, k0, k1;        // a, b start X
  logic [3:0] v, w, so;
  logic [3:0] cnt;           // flop with no reset: stays X
  logic [3:0] rcnt;          // flop with reset
  logic clk = 0, rst = 1;
  logic [19:0] deep;
  logic deep_and, deep_or;
  logic [1:0] sel;
  logic [3:0] cres;

  sub u_sub(.i(v), .o(so));

  always_ff @(posedge clk) cnt <= cnt + 1;
  always_ff @(posedge clk) if (rst) rcnt <= 0; else rcnt <= rcnt + 1;

  // Deep chains: mask logic must stay linear in size
  assign deep_and = deep[0] & deep[1] & deep[2] & deep[3] & deep[4] & deep[5] & deep[6]
                  & deep[7] & deep[8] & deep[9] & deep[10] & deep[11] & deep[12] & deep[13]
                  & deep[14] & deep[15] & deep[16] & deep[17] & deep[18] & deep[19];
  assign deep_or = deep[0] | deep[1] | deep[2] | deep[3] | deep[4] | deep[5] | deep[6]
                 | deep[7] | deep[8] | deep[9] | deep[10] | deep[11] | deep[12] | deep[13]
                 | deep[14] | deep[15] | deep[16] | deep[17] | deep[18] | deep[19];

  always_comb begin
    case (sel)
      2'd0: cres = 4'h1;
      2'd1: cres = 4'h2;
      default: cres = 4'hf;
    endcase
  end

  initial begin
    #1;
    // Uninitialized signals are X
    `CHECK($isunknown(a))
    `CHECK(a === 1'bx)
    `CHECK(!(a === 1'b0))
    `CHECK($isunknown(v))
    `CHECK($isunknown(so))
    k0 = 0; k1 = 1;
    // AND/OR truth tables
    b = a & k0;  `CHECK(b === 1'b0)
    b = a & k1;  `CHECK(b === 1'bx)
    b = a | k1;  `CHECK(b === 1'b1)
    b = a | k0;  `CHECK(b === 1'bx)
    b = a ^ k0;  `CHECK(b === 1'bx)
    b = ~a;      `CHECK(b === 1'bx)
    b = !a;      `CHECK(b === 1'bx)
    b = a && k0; `CHECK(b === 1'b0)
    b = a || k1; `CHECK(b === 1'b1)
    b = a && k1; `CHECK(b === 1'bx)
    // Explicit x constant
    b = 1'bx;    `CHECK($isunknown(b))
    b = 1'b0;    `CHECK(b === 1'b0)
    `CHECK(!$isunknown(b))
    // Vectors: bitwise masks
    v = 4'b10x1;
    `CHECK(v === 4'b10x1)
    `CHECK(v !== 4'b1001)
    w = v & 4'b0011;  `CHECK(w === 4'b00x1)
    w = v | 4'b0010;  `CHECK(w === 4'b1011)
    w = v + 1;        `CHECK(w === 4'bxxxx)
    `CHECK((v == 4'b0000) === 1'b0)   // known bits differ
    `CHECK((v == 4'b1001) === 1'bx)
    w = {v[1:0], 2'b01}; `CHECK(w === 4'bx101)
    // Conditional with X select
    w = a ? 4'b1100 : 4'b1010; `CHECK(w === 4'b1xx0)
    // if with X condition takes else
    if (a) w = 4'h1; else w = 4'h2;
    `CHECK(w === 4'h2)
    // Port propagation (continuous)
    #1;
    `CHECK(so === 4'b01x0)
    v = 4'b1010; #1;
    `CHECK(so === 4'b0101)
    // case on X takes default
    `CHECK(cres === 4'hf)
    sel = 2'd1; #1;
    `CHECK(cres === 4'h2)
    sel = 2'bx1; #1;
    `CHECK(cres === 4'hf)
    // Deep chains
    `CHECK(deep_and === 1'bx)
    deep = 20'hfffff; deep[7] = 1'bx; #1;
    `CHECK(deep_and === 1'bx)
    `CHECK(deep_or === 1'b1)
    deep[3] = 1'b0; #1;
    `CHECK(deep_and === 1'b0)
    deep = 20'h0; deep[11] = 1'bx; #1;
    `CHECK(deep_or === 1'bx)
    // Flops
    repeat (2) begin #5 clk = 1; #5 clk = 0; end
    rst = 0;
    repeat (3) begin #5 clk = 1; #5 clk = 0; end
    `CHECK($isunknown(cnt))
    `CHECK(rcnt === 4'd3)
    if (errors == 0) $write("*-* All Finished *-*\n");
    else $display("%0d errors", errors);
    $finish;
  end
endmodule
