// DESCRIPTION: Verilator: Verilog Test module
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

class Base;
  bit a;
endclass

class NoBase;
  covergroup extends cg_missing;
  endgroup
endclass

class Derived extends Base;
  covergroup extends cg_missing;
  endgroup
endclass

module t;
endmodule
