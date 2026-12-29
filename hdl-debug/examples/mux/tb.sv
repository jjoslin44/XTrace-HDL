module tb;
  logic clk = 0, rst_n = 0;
  logic [1:0] sel = 0;
  logic [3:0] a = 4'h3, b = 4'h9;
  logic [3:0] y, q;
  mux_reg dut (.*);
  always #5 clk = ~clk;
  initial begin
    $dumpfile("wave.vcd");
    $dumpvars(0, tb);
    #12 rst_n = 1;
    #20 sel = 1;   // t=32
    #20 sel = 3;   // t=52
    #20 sel = 2;   // t=72
    #20 rst_n = 0; // t=92: asynchronous reset between clock edges
    #10 $finish;
  end
endmodule
