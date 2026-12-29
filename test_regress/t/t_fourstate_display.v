// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state formatted output: %b %o %h %x %d show X digits.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

module t;
  logic [7:0] v, k;
  logic [3:0] w;
  logic b;
  logic [69:0] wide;
  logic signed [7:0] sv;
  string s;
  initial begin
    $display("[%b] [%h] [%d] [%0d] [%o] [%x] [%b]", v, v, v, v, v, w, b);
    v = 8'b1010_x1x0; k = 8'h5a; sv = -3;
    $display("[%b] [%h] [%d] [%0d] [%o] [%5d] [%10b]", v, v, v, v, v, v, v);
    $display("[%b] [%h] [%d] [%0d] [%o] [%d]", k, k, k, k, k, sv);
    v = {4'hx, 4'h3};
    $display("[%h] [%H] [%b]", v, v, v);
    s = $sformatf("%b/%h", w, v);
    $display("[%s]", s);
    $display("B", v, w);
    // Wider than 64 bits
    wide = {6'b10x1x0, 64'h0123_4567_89ab_cdef};
    wide[35:32] = 4'bxx01;
    $display("[%h] [%0h] [%o] [%b]", wide, wide, wide, wide);
    $write("*-* All Finished *-*\n");
    $finish;
  end
endmodule
