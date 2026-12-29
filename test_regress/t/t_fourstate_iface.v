// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state interfaces, packages, packed structs, enums, hierarchical references.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define CHECK(cond) if (!(cond)) begin $display("%%Error: line %0d: %s", `__LINE__, `"cond`"); errors++; end
package pkg;
  logic [3:0] pv;
endpackage
interface bus_if;
  logic [7:0] data;
  logic valid;
  modport src(output data, valid);
  modport dst(input data, valid);
endinterface
module producer(bus_if.src b, input logic [7:0] d);
  assign b.data = d;
endmodule
module consumer(bus_if.dst b, output logic [7:0] q);
  assign q = b.data ^ 8'h0f;
endmodule
module leaf;
  logic [3:0] hidden;
endmodule
module t;
  int errors = 0;
  typedef struct packed { logic [3:0] hi; logic [3:0] lo; } pair_t;
  typedef enum logic [1:0] { IDLE, RUN, DONE } state_t;
  pair_t p;
  state_t st;
  bus_if bus();
  logic [7:0] d, q;
  producer u_p(.b(bus), .d(d));
  consumer u_c(.b(bus), .q(q));
  leaf u_leaf();
  initial begin
    #1;
    `CHECK($isunknown(p))
    p.lo = 4'h3;
    `CHECK(p.lo === 4'h3)
    `CHECK(p.hi === 4'hx)
    `CHECK($isunknown(st))
    st = RUN;
    `CHECK(st === RUN)
    `CHECK($isunknown(bus.data))
    `CHECK($isunknown(q))
    d = 8'b1010_x0x0; #1;
    `CHECK(bus.data === 8'b1010_x0x0)
    `CHECK(q === 8'b1010_x1x1)
    `CHECK($isunknown(bus.valid))
    bus.valid = 1; #1;
    `CHECK(bus.valid === 1'b1)
    `CHECK($isunknown(pkg::pv))
    pkg::pv = 4'b00x1;
    `CHECK(pkg::pv === 4'b00x1)
    `CHECK($isunknown(u_leaf.hidden))
    u_leaf.hidden = 4'h5;
    `CHECK(u_leaf.hidden === 4'h5)
    if (errors == 0) $write("*-* All Finished *-*\n");
    else $display("%0d errors", errors);
    $finish;
  end
endmodule
