..
   Github doesn't render images unless absolute URL
   Do not know of a conditional tag, "only: github" nor "github display" works
   SPDX-FileCopyrightText: 2003-2026 Wilson Snyder
   SPDX-License-Identifier: LGPL-3.0-only OR Artistic-2.0

About This Fork
===============

This repository is `Verilator <https://verilator.org>`_ (5.055-devel) with additions for
debugging, plus **HDL Debug**, a VS Code extension for browsing a design and cross-probing
between its source and its waveforms. Everything needed is in this repository: build it once
and use ``bin/verilator`` from here. The upstream Verilator README follows this section.

What is added:

* **Four-state simulation** (``--fourstate``, experimental): X values propagate through
  operators, ``case``/``casez``/``casex``, ``==?``, ports, tasks, functions, arrays, structs
  and interfaces; uninitialized ``logic`` starts as X; ``$display`` prints ``x``/``X`` and VCD
  and FST traces show X. Z is treated as X. What remains two-state is listed in
  `docs/fourstate-plan.md <docs/fourstate-plan.md>`_.
* **Functional coverage**: covergroup ``extends``, transition bins with repetition
  (``[*N]``, ``[->N]``, ``[=N]``), cross bins selected by a function returning a
  ``CrossQueueType``, and cross items that name a variable or ``a.b`` member directly.
* **A bundled z3** (``solver/z3``, MIT license) for constrained randomization, so z3 does not
  need installing. ``make`` replaces it with the system z3 when that is newer.
* **HDL Debug** (`hdl-debug/ <hdl-debug/README.md>`_): design hierarchy, driver and load
  tracing (also through time, at the waveform cursor), values inline in the source, and
  waveforms in `VaporView <https://github.com/Lramseyer/vaporview>`_ in a tab group below the
  source, or in GTKWave.

Quick Start (Ubuntu or WSL)
---------------------------

1. Install the build tools::

     sudo apt-get install git help2man perl python3 make autoconf g++ flex bison ccache \
       libfl2 libfl-dev zlib1g zlib1g-dev
     # Optional: gtkwave (waves in GTKWave, and fst2vcd for FST dumps in VaporView)

2. Build (``--with-solver`` makes randomization use the bundled z3)::

     git clone https://github.com/jjoslin44/VerilatorBased-VCS-Debug.git
     cd VerilatorBased-VCS-Debug
     autoconf
     ./configure --with-solver="$PWD/solver/z3 --in"
     make -j$(nproc)

   Use ``$PWD/bin/verilator``, or add ``$PWD/bin`` to your ``PATH``. The repository's own
   history is upstream Verilator's, so ``git clone --depth 1`` is enough to use it.

3. Simulate with four-state values::

     bin/verilator --binary --fourstate --trace-vcd -Wno-FUTURE top.sv
     ./obj_dir/Vtop

4. Install HDL Debug and VaporView in VS Code::

     python3 hdl-debug/tools/package.py
     code --install-extension hdl-debug/hdl-debug-*.vsix
     code --install-extension lramseyer.vaporview

   Set the VS Code setting ``hdlDebug.verilatorPath`` to this repository's
   ``bin/verilator``, then open a folder with an ``hdl-debug.json`` (``HDL Debug: Load
   Design`` offers to create one). ``hdl-debug/examples/counter`` is ready to open. See
   `hdl-debug/README.md <hdl-debug/README.md>`_.

----

|badge1| |badge2| |badge3| |badge4| |badge5|

|badge7| |badge8|

.. |badge1| image:: https://img.shields.io/badge/Website-Verilator.org-181717.svg
   :target: https://verilator.org

.. |badge2| image:: https://img.shields.io/badge/License-LGPL%20v3-blue.svg
   :target: https://www.gnu.org/licenses/lgpl-3.0

.. |badge3| image:: https://img.shields.io/badge/License-Artistic%202.0-0298c3.svg
   :target: https://opensource.org/licenses/Artistic-2.0

.. |badge4| image:: https://repology.org/badge/tiny-repos/verilator.svg?header=distro%20packages
   :target: https://repology.org/project/verilator/versions

.. |badge5| image:: https://img.shields.io/docker/pulls/verilator/verilator
   :target: https://hub.docker.com/r/verilator/verilator

.. |badge7| image:: https://img.shields.io/github/actions/workflow/status/verilator/verilator/regression.yml?branch=master&label=regression
   :target: https://github.com/verilator/verilator/actions/workflows/regression.yml

.. |badge8| image:: https://img.shields.io/github/actions/workflow/status/verilator/verilator/rtlmeter.yml?branch=master&event=schedule&label=benchmarks
   :target: https://verilator.github.io/verilator-rtlmeter-results

Welcome to Verilator
====================

.. list-table::

   - - **Welcome to Verilator, the fastest Verilog/SystemVerilog simulator.**
          - Accepts Verilog or SystemVerilog, including UVM
          - Performs lint code-quality checks
          - Compiles into multithreaded C++, or SystemC
          - Creates JSON to front-end your own tools
     - |Logo|
   - - |verilator multithreaded performance|
     - **Fast**
          - Outperforms many closed-source commercial simulators
          - Single- and multithreaded output models
   - - **Widely Used**
          - Wide industry and academic deployment
          - Out-of-the-box support from Arm and RISC-V vendor IP
          - Over 700 contributors
     - |verilator usage|
   - - |verilator community|
     - **Community Driven & Openly Licensed**
          - Guided by the `CHIPS Alliance`_ and `Linux Foundation`_
          - Open, and free as in both speech and beer
          - More simulation for your verification budget
   - - **Commercial Support Available**
          - Commercial support contracts
          - Design support contracts
          - Enhancement contracts
     - |verilator support|

What Verilator Does
===================

Verilator is invoked with parameters similar to GCC or Synopsys's VCS. It
"Verilates" the specified Verilog or SystemVerilog code by reading it,
performing lint checks, and optionally inserting assertion checks and
coverage-analysis points. It outputs single- or multithreaded .cpp and .h
files, the "Verilated" code.

Verilator can automatically generate a simulator executable (using
``--binary``), or users can write their own C++/SystemC wrapper to
instantiate the model. The resulting Verilated executable performs the
design simulation. Verilator also supports linking Verilator-generated
libraries, optionally encrypted, into other simulators.

Verilator supports all design constructs, most verification constructs
including UVM, intra-assignment delays (e.g, `#10`), and events.
Tristate-bus (`z`) and unknowns (`x`) are handled in limited contexts, in a
special manor for performance. It currently may not be the best choice if
you are expecting a full-featured replacement for a closed-source Verilog
simulator, performing SDF annotation, or mixed-signal simulation. However,
if you are looking for a path to migrate SystemVerilog to C++/SystemC, or
want high-speed simulation, Verilator is the tool for you.

Performance
===========

Verilator does not directly translate Verilog HDL to C++ or SystemC.
Rather, Verilator compiles your code into a much faster optimized and
optionally thread-partitioned model, which is in turn wrapped inside a
C++/SystemC module. The results are a compiled Verilog model that executes
even on a single thread over 10x faster than standalone SystemC, and on a
single thread is about 100 times faster than interpreted Verilog simulators
such as `Icarus Verilog`_. Another 2-10x speedup might be gained from
multithreading (yielding 200-1000x total over interpreted simulators).

Verilator has typically similar or better performance versus closed-source
Verilog simulators (e.g., Aldec Riviera-Pro, Cadence Incisive/NC-Verilog,
Mentor ModelSim/Questa, Synopsys VCS, VTOC, and Pragmatic CVer/CVC). But,
Verilator is open-sourced, so you can spend on computes rather than
licenses. Thus, Verilator gives you the best simulation cycles/dollar.

Installation & Documentation
============================

For more information:

- `Verilator installation and package directory structure
  <https://verilator.org/install>`_

- `Verilator manual (HTML) <https://verilator.org/verilator_doc.html>`_, or
  `Verilator manual (PDF) <https://verilator.org/verilator_doc.pdf>`_

- `Subscribe to Verilator announcements
  <https://github.com/verilator/verilator-announce>`_

- `Verilator forum <https://verilator.org/forum>`_

- `Verilator issues <https://verilator.org/issues>`_

Support
=======

Verilator is a community project, guided by the `CHIPS Alliance`_ under the
`Linux Foundation`_.

We appreciate and welcome your contributions in whatever form; please see
`Contributing to Verilator
<https://github.com/verilator/verilator/blob/master/docs/CONTRIBUTING.rst>`_.
Thanks to our `Contributors and Sponsors
<https://verilator.org/guide/latest/contributors.html>`_.

Verilator also supports and encourages commercial support models and
organizations; please see `Verilator Commercial Support
<https://verilator.org/verilator_commercial_support>`_.

Related Projects
================

- `Cocotb <https://www.cocotb.org/>`_ - A coroutine-based cosimulation
  library for writing testbenches in Python which officially supports
  Verilator.

- `GTKwave <https://gtkwave.sourceforge.net/>`_ - Waveform viewer for
  Verilator traces.

- `Icarus Verilog`_ - Icarus is a highly-featured interpreted Verilog
  simulator. If Verilator does not support your needs, perhaps Icarus may.

- `Surfer <https://surfer-project.org/>`_ - Web or offline waveform viewer
  for Verilator traces.

Open License
============

Verilator is Copyright 2003-2026 by Wilson Snyder. (Report bugs to
`Verilator Issues <https://verilator.org/issues>`_.)

Verilator is free software; you can redistribute it and/or modify it under
the terms of either the GNU Lesser General Public License Version 3 or the
Perl Artistic License Version 2.0. See the documentation for more details.

.. _chips alliance: https://chipsalliance.org

.. _icarus verilog: https://steveicarus.github.io/iverilog

.. _linux foundation: https://www.linuxfoundation.org

.. |Logo| image:: https://www.veripool.org/img/verilator_256_200_min.png

.. |verilator multithreaded performance| image:: https://www.veripool.org/img/verilator_multithreaded_performance_bg-min.png

.. |verilator usage| image:: https://www.veripool.org/img/verilator_usage_400x200-min.png

.. |verilator community| image:: https://www.veripool.org/img/verilator_community_400x125-min.png

.. |verilator support| image:: https://www.veripool.org/img/verilator_support_400x125-min.png
