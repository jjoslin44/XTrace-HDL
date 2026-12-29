// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

// Test covergroup extends of an embedded covergroup (IEEE 1800-2023 19.4.1)

`define stop $stop
`define checkp(gotv,expv) do if ($sformatf("%0.2f", gotv) != (expv)) begin $write("%%Error: %s:%0d:  got=%0.2f exp=%s\n", `__FILE__,`__LINE__, (gotv), (expv)); `stop; end while(0);

class Base;
  bit [1:0] a;
  bit [1:0] b;
  covergroup cg;
    cp_a: coverpoint a;
    cp_b: coverpoint b;
  endgroup
  function new;
    cg = new;
  endfunction
endclass

class Derived extends Base;
  bit c;
  // Keeps cp_a, replaces cp_b, adds cp_c
  covergroup extends cg;
    cp_b: coverpoint b {
      bins lo = {0};
      bins hi = {3};
    }
    cp_c: coverpoint c;
  endgroup
  function new;
    super.new();
    cg = new;
  endfunction
endclass

class Derived2 extends Derived;
  // Extends an extended covergroup: everything of Derived, and a cross
  covergroup extends cg;
    ac: cross cp_a, cp_c;
  endgroup
  function new;
    super.new();
    cg = new;
  endfunction
endclass

module t;
  initial begin
    automatic Base base = new;
    automatic Derived derived = new;
    automatic Derived2 derived2 = new;
    for (int i = 0; i < 4; i++) begin
      base.a = 2'(i);
      base.b = 2'(i);
      base.cg.sample();
      derived.a = 2'(i);
      derived.b = 2'(i / 2);
      derived.c = 1'b0;
      derived.cg.sample();
      derived2.a = 2'(i);
      derived2.b = 2'(i);
      derived2.c = 1'(i);
      derived2.cg.sample();
    end
    `checkp(base.cg.cp_a.get_inst_coverage(), "100.00");
    `checkp(base.cg.cp_b.get_inst_coverage(), "100.00");
    `checkp(derived.cg.cp_a.get_inst_coverage(), "100.00");
    `checkp(derived.cg.cp_b.get_inst_coverage(), "50.00");  // lo only
    `checkp(derived.cg.cp_c.get_inst_coverage(), "50.00");
    `checkp(derived2.cg.cp_b.get_inst_coverage(), "100.00");
    `checkp(derived2.cg.cp_c.get_inst_coverage(), "100.00");
    `checkp(derived2.cg.ac.get_inst_coverage(), "50.00");  // 4 of 8
    $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
