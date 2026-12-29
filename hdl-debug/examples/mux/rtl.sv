module mux_reg (
  input  logic       clk,
  input  logic       rst_n,
  input  logic [1:0] sel,
  input  logic [3:0] a,
  input  logic [3:0] b,
  output logic [3:0] y,
  output logic [3:0] q
);
  always_comb begin
    case (sel)
      2'd0:       y = a;
      2'd1, 2'd2: y = b;
      default:    y = 4'h0;
    endcase
  end
  always_ff @(posedge clk or negedge rst_n)
    if (!rst_n) q <= '0;
    else        q <= y;
endmodule
