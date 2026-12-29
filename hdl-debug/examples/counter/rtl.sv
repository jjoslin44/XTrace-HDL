module adder #(parameter W = 8) (
  input  logic [W-1:0] a,
  input  logic [W-1:0] b,
  output logic [W-1:0] sum
);
  assign sum = a + b;
endmodule

module counter #(parameter W = 8) (
  input  logic         clk,
  input  logic         rst,
  input  logic         en,
  output logic [W-1:0] count
);
  logic [W-1:0] next;
  adder #(.W(W)) u_add (.a(count), .b(W'(1)), .sum(next));
  always_ff @(posedge clk) begin
    if (rst) count <= '0;
    else if (en) count <= next;
  end
endmodule

module top (
  input logic clk,
  input logic rst
);
  logic       en;
  logic [7:0] c0, c1;
  logic       wrap;
  counter #(.W(8)) u_cnt0 (.clk, .rst, .en(1'b1), .count(c0));
  counter #(.W(8)) u_cnt1 (.clk, .rst, .en(en),   .count(c1));
  assign wrap = (c0 == 8'hff);
  always_comb en = wrap | c0[0];
endmodule
