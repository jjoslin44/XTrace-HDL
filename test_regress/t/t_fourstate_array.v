// DESCRIPTION: Verilator: Verilog Test module
//
// Four-state unpacked arrays and memories.
//
// This file ONLY is placed under the Creative Commons Public Domain.
// SPDX-License-Identifier: CC0-1.0

`define CHECK(cond) if (!(cond)) begin $display("%%Error: line %0d: %s", `__LINE__, `"cond`"); errors++; end
module t;
  int errors = 0;
  logic [7:0] mem [0:3];
  logic [7:0] rom [0:2];
  logic [3:0] grid [2][3];
  logic [1:0] idx;
  logic [7:0] d;
  logic clk = 0;
  logic [1:0] waddr;
  logic [7:0] wdata;
  logic we = 0;
  always_ff @(posedge clk) if (we) mem[waddr] <= wdata;
  initial begin
    #1;
    `CHECK($isunknown(mem[0]))
    `CHECK($isunknown(grid[1][2]))
    mem[1] = 8'h55;
    `CHECK(mem[1] === 8'h55)
    `CHECK($isunknown(mem[2]))
    mem[2] = 8'b1x0x_0000;
    `CHECK(mem[2] === 8'b1x0x_0000)
    idx = 1;
    d = mem[idx];   `CHECK(d === 8'h55)
    idx = 2'bx1;
    d = mem[idx];   `CHECK(d === 8'hxx)
    mem[3][4] = 1'b1;
    `CHECK(mem[3] === 8'bxxx1xxxx)
    grid[1][2] = 4'h7;
    `CHECK(grid[1][2] === 4'h7)
    `CHECK($isunknown(grid[1][1]))
    $readmemh("t/t_fourstate_array.mem", rom);
    `CHECK(rom[2] === 8'h0c)
    // Write through a flop
    waddr = 0; wdata = 8'h9a; we = 1;
    #1 clk = 1; #1 clk = 0;
    `CHECK(mem[0] === 8'h9a)
    if (errors == 0) $write("*-* All Finished *-*\n");
    else $display("%0d errors", errors);
    $finish;
  end
endmodule
