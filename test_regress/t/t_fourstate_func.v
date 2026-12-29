// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state through function and task arguments, return values and locals.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define CHECK(cond) if (!(cond)) begin $display("%%Error: line %0d: %s", `__LINE__, `"cond`"); errors++; end
package util;
  function automatic logic [3:0] swap2(input logic [3:0] v);
    return {v[1:0], v[3:2]};
  endfunction
endpackage
module t;
  int errors = 0;
  logic [3:0] a, b, c, d, e, w;
  logic [3:0] cw;
  function automatic logic [3:0] inc(input logic [3:0] x);
    logic [3:0] tmp;
    tmp = x + 1;
    return tmp;
  endfunction
  function automatic logic [3:0] mask_lo(input logic [3:0] x);
    return x & 4'b0011;
  endfunction
  function automatic logic [3:0] fresh();
    logic [3:0] never_set;
    return never_set;
  endfunction
  function automatic logic [3:0] twice(input logic [3:0] x);
    return inc(inc(x));
  endfunction
  task automatic setit(output logic [3:0] o, input logic [3:0] i);
    o = ~i;
  endtask
  assign cw = mask_lo(w);
  initial begin
    #1;
    b = inc(a);              `CHECK(b === 4'bxxxx)
    a = 4'd5;
    b = inc(a);              `CHECK(b === 4'd6)
    a = 4'b1x10;
    c = mask_lo(a);          `CHECK(c === 4'b0010)
    a = 4'b10x0;
    c = mask_lo(a);          `CHECK(c === 4'b00x0)
    setit(d, a);             `CHECK(d === 4'b01x1)
    setit(d, 4'h0);          `CHECK(d === 4'hf)
    e = fresh();             `CHECK($isunknown(e))
    e = twice(4'd3);         `CHECK(e === 4'd5)
    e = twice(4'bx000);      `CHECK(e === 4'bxxxx)
    e = util::swap2(4'b1x01); `CHECK(e === 4'b011x)
    `CHECK($isunknown(cw))
    w = 4'b0x01; #1;
    `CHECK(cw === 4'b0001)
    w = 4'b00x1; #1;
    `CHECK(cw === 4'b00x1)
    if (errors == 0) $write("*-* All Finished *-*\n");
    else $display("%0d errors", errors);
    $finish;
  end
endmodule
