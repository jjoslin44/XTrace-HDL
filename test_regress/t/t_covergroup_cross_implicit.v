// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

// Test crosses of items that name no coverpoint: implicit coverpoints of variables
// (IEEE 1800-2023 19.6), and of hierarchical references (non-standard)

`define stop $stop
`define checkp(gotv,expv) do if ($sformatf("%0.2f", gotv) != (expv)) begin $write("%%Error: %s:%0d:  got=%0.2f exp=%s\n", `__FILE__,`__LINE__, (gotv), (expv)); `stop; end while(0);

module sub;
  bit s;
endmodule

module t;
  sub u_sub ();
  logic [1:0] a;
  bit b;

  covergroup cg;
    cp_a: coverpoint a;
    ab: cross cp_a, b;  // Implicit coverpoint 'b'
    // verilator lint_off NONSTD
    as: cross a, u_sub.s;  // Implicit coverpoints 'a' and 'u_sub.s'
    // verilator lint_on NONSTD
  endgroup

  cg the_cg = new;

  initial begin
    for (int i = 0; i < 4; i++) begin
      a = 2'(i);
      b = i[0];
      u_sub.s = i[1];
      the_cg.sample();
    end
    `checkp(the_cg.cp_a.get_inst_coverage(), "100.00");
    `checkp(the_cg.b.get_inst_coverage(), "100.00");
    `checkp(the_cg.a.get_inst_coverage(), "100.00");
    `checkp(the_cg.ab.get_inst_coverage(), "50.00");  // 4 of 8
    `checkp(the_cg.as.get_inst_coverage(), "50.00");  // 4 of 8
    $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
