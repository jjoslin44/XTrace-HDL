module tb;
  logic clk = 0, rst = 1;
  top dut (.clk, .rst);
  always #5 clk = ~clk;
  initial begin
    $dumpfile("wave.vcd");
    $dumpvars(0, tb);
    #22 rst = 0;
    #3000 $finish;
  end
endmodule
