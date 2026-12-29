// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

// Test cross bins selected by a function returning CrossQueueType (IEEE 1800-2023 19.6.1.4)

`define stop $stop
`define checkp(gotv,expv) do if ($sformatf("%0.2f", gotv) != (expv)) begin $write("%%Error: %s:%0d:  got=%0.2f exp=%s\n", `__FILE__,`__LINE__, (gotv), (expv)); `stop; end while(0);

module t;
  logic [1:0] a, b;
  bit [2:0] c;

  covergroup cg;
    cp_a: coverpoint a;
    cp_b: coverpoint b;
    cp_c: coverpoint c {
      bins lo = {[0 : 3]};
      bins hi = {[4 : 7]};
    }
    ab: cross cp_a, cp_b {
      // The diagonal, of the first n values
      function CrossQueueType diag(int n);
        for (int i = 0; i < n; i++) diag.push_back('{2'(i), 2'(i)});
      endfunction
      bins d = diag(4);
      bins d2 = diag(2);
      bins off = !binsof(cp_a) intersect {0};
      ignore_bins none = diag(0);
    }
    ac: cross cp_a, cp_c {
      function CrossQueueType pairs();
        CrossValType v;
        v.cp_a = 1;
        v.cp_c = 5;
        pairs.push_back(v);
        pairs.push_back('{2, 6});  // Both in the same bin tuple as '{2, 5}'
        pairs.push_back('{2, 5});
      endfunction
      bins p = pairs();
    }
  endgroup

  cg the_cg = new;
  cg other_cg = new;

  initial begin
    a = 0; b = 0; c = 0; the_cg.sample();
    a = 1; b = 1; c = 5; the_cg.sample();
    a = 2; b = 3; c = 1; the_cg.sample();
    a = 3; b = 0; c = 0; other_cg.sample();
    // ab: bins d, d2, off, and auto bins of the tuples none selects, (0,1) (0,2) (0,3)
    `checkp(the_cg.ab.get_inst_coverage(), "50.00");  // d, d2, off
    `checkp(other_cg.ab.get_inst_coverage(), "16.67");  // off
    // ac: bin p of (1,hi) and (2,hi), and 6 auto bins
    `checkp(the_cg.ac.get_inst_coverage(), "42.86");  // p, (0,lo), (2,lo)
    `checkp(other_cg.ac.get_inst_coverage(), "14.29");  // (3,lo)
    $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
