// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state tracing: VCD shows X bits of masked signals.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define STRINGIFY(x) `"x`"
module sub(input logic [3:0] i, output logic [3:0] o);
  assign o = ~i;
endmodule
module t;
  logic a, b;
  logic [7:0] v;
  logic [3:0] so;
  logic [69:0] wide;
  logic [7:0] cnt;
  logic clk = 0;
  sub u(.i(v[3:0]), .o(so));
  logic rst = 0;
  always_ff @(posedge clk) if (rst) cnt <= 0; else cnt <= cnt + 1;
  initial begin
    $dumpfile(`STRINGIFY(`TEST_DUMPFILE)); $dumpvars;
    #5 a = 0;
    #5 v = 8'b1x0x_0011;
    #5 v = 8'h12; b = a & 1'bx;
    #5 wide = '0; wide[65] = 1'bx;
    #5 clk = 1; #5 clk = 0;
    #5 rst = 1;
    #5 clk = 1; #5 clk = 0;
    #5 $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
