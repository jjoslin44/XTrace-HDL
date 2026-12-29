// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain
// SPDX-FileCopyrightText: 2026 Wilson Snyder
// SPDX-License-Identifier: CC0-1.0

module t;
  int n = 2;
  covergroup cg with function sample (bit [2:0] v);
    cp: coverpoint v {
      bins nonconst = (1 => 2 [* n]);
      bins negative = (1 => 2 [-> -1]);
      bins backward = (1 => 2 [= 3: 2]);
      bins huge = (1 => 2 [* 2000]);
    }
  endgroup
  cg cg_inst = new;
endmodule
