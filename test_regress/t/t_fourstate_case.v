// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state case/casez/casex, ==?, and edges involving X.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define CHECK(cond) if (!(cond)) begin $display("%%Error: line %0d: %s", `__LINE__, `"cond`"); errors++; end
module t;
  int errors = 0;
  logic [1:0] s;
  logic [3:0] r, rz, rx;
  logic rst_n;           // starts X
  logic clk = 0;
  logic [3:0] q;
  logic b;
  int pos_count = 0, neg_count = 0;
  logic e;               // starts X
  always @(posedge e) pos_count++;
  always @(negedge e) neg_count++;
  // Async reset: X->0 is a negedge
  always_ff @(posedge clk or negedge rst_n) if (!rst_n) q <= 0; else q <= q + 1;
  always_comb begin
    case (s)
      2'b00: r = 1;
      2'b1x: r = 2;      // matches only an X in bit 0 with 1 in bit 1
      2'b01: r = 3;
      default: r = 4'hf;
    endcase
    casez (s)
      2'b1?: rz = 1;
      2'b00: rz = 2;
      default: rz = 4'hf;
    endcase
    // verilator lint_off CASEX
    casex (s)
      // verilator lint_on CASEX
      2'b01: rx = 1;
      2'b10: rx = 2;
      default: rx = 4'hf;
    endcase
  end
  initial begin
    #1;
    // s = xx
    `CHECK(r === 4'hf)
    `CHECK(rz === 4'hf)    // x is not a wildcard in casez
    `CHECK(rx === 4'h1)    // casex: x matches anything: first item
    s = 2'b1x; #1;
    `CHECK(r === 4'h2)
    `CHECK(rz === 4'h1)    // bit 0 is a wildcard in the item
    `CHECK(rx === 4'h2)    // 2'b10 matches 1x (01 does not: bit 1 differs)
    s = 2'b01; #1;
    `CHECK(r === 4'h3)
    `CHECK(rz === 4'hf)
    `CHECK(rx === 4'h1)
    s = 2'b00; #1;
    `CHECK(r === 4'h1)
    `CHECK(rz === 4'h2)
    // ==?
    b = (s ==? 2'b0x);     `CHECK(b === 1'b1)
    s = 2'bx0; #1;
    b = (s ==? 2'b0x);     `CHECK(b === 1'bx)
    b = (s ==? 2'bx1);     `CHECK(b === 1'b0)
    b = (s ==? 2'bxx);     `CHECK(b === 1'b1)
    // Edges with X
    e = 0; #1;             // X -> 0: negedge
    `CHECK(neg_count == 1)
    `CHECK(pos_count == 0)
    e = 1'bx; #1;          // 0 -> X: posedge
    `CHECK(pos_count == 1)
    e = 1; #1;             // X -> 1: posedge
    `CHECK(pos_count == 2)
    e = 1'bx; #1;          // 1 -> X: negedge
    `CHECK(neg_count == 2)
    e = 0; #1;             // X -> 0: negedge
    `CHECK(neg_count == 3)
    `CHECK(pos_count == 2)
    // Async reset from X
    `CHECK($isunknown(q))
    rst_n = 0; #1;
    `CHECK(q === 4'd0)
    rst_n = 1; #1;
    clk = 1; #1; clk = 0; #1;
    `CHECK(q === 4'd1)
    if (errors == 0) $write("*-* All Finished *-*\n");
    else $display("%0d errors", errors);
    $finish;
  end
endmodule
