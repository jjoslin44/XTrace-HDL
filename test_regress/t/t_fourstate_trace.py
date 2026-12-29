#!/usr/bin/env python3
# DESCRIPTION: Verilator: Verilog Test driver/expect definition
#
# This program is free software; you can redistribute it and/or modify it
# under the terms of either the GNU Lesser General Public License Version 3
# or the Perl Artistic License Version 2.0.
# SPDX-License-Identifier: LGPL-3.0-only OR Artistic-2.0

import vltest_bootstrap

test.scenarios('vlt')

test.compile(verilator_flags2=['--binary', '--trace-vcd', '--fourstate', '-Wno-FUTURE'])

test.execute(check_finished=True)

vcd = test.obj_dir + "/simx.vcd"
# Unassigned signals start X, scalars without 'b'
test.file_grep(vcd, r'^bxxxxxxxx \S+$')
test.file_grep(vcd, r'^x\S+$')
# Partly X vector, then known
test.file_grep(vcd, r'^b1x0x0011 \S+$')
test.file_grep(vcd, r'^b00010010 \S+$')
# Through a port: ~i of 4'b0011
test.file_grep(vcd, r'^b1100 \S+$')
# Wide value with one X bit
test.file_grep(vcd, r'^b0000x0{65} \S+$')
# A flop without reset stays X until reset
test.file_grep(vcd, r'^b00000000 \S+$')

test.passes()
