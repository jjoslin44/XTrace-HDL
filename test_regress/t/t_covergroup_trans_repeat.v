// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain
// SPDX-FileCopyrightText: 2026 Wilson Snyder
// SPDX-License-Identifier: CC0-1.0

// Test repetition in transition bins (IEEE 1800-2023 19.5.2.1): consecutive [*N], [*M:N],
// [*M:$], goto [->N], [->M:N], and nonconsecutive [=N], on a pseudo-random sample stream.
// The expected counts in the .out file were checked against a regular expression model:
// a bin counts each sample that ends a match of its sequence.

module t;
  covergroup cg with function sample (bit [2:0] v);
    cp: coverpoint v {
      bins c3 = (1 [* 3]);  // 111
      bins c2_3 = (2 => 1 [* 2: 3] => 3);  // 21{2,3}3
      bins cinf = (4 => 5 [* 2: $]);  // 455+
      bins copt = (3 => 4 [* 0: 1] => 5);  // 34?5
      bins cmulti = (0, 1 [* 2] => 3);  // [01]{2}3
      bins g2 = (1 => 2 [-> 2] => 3);  // 1([^2]*2){2}3
      bins g12 = (6 [-> 1: 2] => 7);  // ([^6]*6){1,2}7
      bins n2 = (1 => 2 [= 2] => 3);  // 1([^2]*2){2}[^2]*3
      bins n1end = (5 => 0 [= 1]);  // 5[^0]*0[^0]*
      bins arr[] = (7 [* 2]), (7 => 0 [-> 1]);  // 77, 7[^0]*0
    }
  endgroup
  cg cg_inst = new;

  int unsigned seed = 1;
  bit [2:0] tail[] = '{2, 1, 1, 3, 2, 1, 1, 1, 3, 2, 1, 1, 1, 1, 3};

  initial begin
    for (int i = 0; i < 2000; ++i) begin
      seed = seed * 1103515245 + 12345;
      cg_inst.sample(3'(seed >> 16));
    end
    // c2_3 matches 2113 and 21113, but not 211113
    foreach (tail[i]) cg_inst.sample(tail[i]);
    $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
