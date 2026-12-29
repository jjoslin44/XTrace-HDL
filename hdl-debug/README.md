# HDL Debug

A VS Code extension for debugging SystemVerilog designs: browse the design hierarchy, trace
what drives a signal and what it feeds, and cross-probe between the source and the waveform.
[Verilator](https://verilator.org) reads the design. The waves show in
[VaporView](https://github.com/Lramseyer/vaporview), in a tab group below the source, or in
[GTKWave](https://gtkwave.sourceforge.net), in its own window.

## Features

- **Hierarchy view.** The elaborated instance tree. Click an instance to make it the *scope*
  and open its module's source.
- **Waves below the source.** With VaporView, **Open Waves** splits the editor area: the source
  on top, the waves in a tab group below. **Terminal Beside Waves** (the terminal button on the
  waves tab) opens a terminal as another tab of that group, and **Toggle Maximized Waves**
  (`Ctrl+Alt+J`) lets the waves fill the editor area and gives the source its share back.
  New terminals open there too with the VS Code setting
  `"terminal.integrated.defaultLocation": "editor"`.
- **Signals view.** The scope's ports and signals, with each one's value at the waveform cursor.
- **Driver/load tracing.** Right-click a signal, or press `Ctrl+Alt+D` / `Ctrl+Alt+L`, to list
  the statements and port connections that drive it or read it. Each is a link to the source.
  Expand a signal in the trace to keep following it through modules and ports. Signals that
  only guard a statement are marked *(control)* or *(clock)*.
- **Tracing through time.** With waves open, a trace is taken at the waveform cursor. For each driver
  it shows whether it set the value: **active** (it ran when the signal last changed),
  *inactive*, *overridden* by a later statement of the same block, or *unknown*. A clocked
  statement counts as active when one of its clock edges came at that change and its `if`/`case`
  conditions held just before the edge. An active driver's inputs are shown at the time it read
  them, so expanding the trace steps back through the run: `count = h05 since 115ps` ← line 19
  (inputs at 114ps) ← `next = h05` ← `u_add.sum` ← `a = h04 since 95ps`. The pulse button on a
  traced signal moves the waveform cursor to that change. **Retrace at Cursor** redoes the trace
  after you move the cursor.
- **Source to waves.** `Ctrl+Alt+W` on a signal adds it to the waves and selects it there. On an
  instance name, it adds all of that instance's signals.
- **Waves to source.** Select a signal in the waves (in GTKWave, its signal tree or wave pane),
  and the editor jumps to its declaration.
- **Values in the source.** As you move the waveform cursor, the source lines of the scope's
  module show the values of the signals they name. Hover a signal for its type, value, and
  driver and load counts.

## Setup

1. Describe the design in an `hdl-debug.json` next to it (`HDL Debug: Load Design` offers to
   create one):

   ```json
   {
     "top": "tb",
     "sources": ["rtl.sv", "tb.sv"],
     "args": ["+incdir+include"],
     "filelist": "files.f",
     "wave": "wave.vcd",
     "verilator": "/home/you/verilator/verilator/bin/verilator"
   }
   ```

   `filelist`, `args` and `verilator` are optional. Without `verilator`, the setting
   `hdlDebug.verilatorPath` is used. The design is read with `--json-only`, so it doesn't need
   to build.

1. Simulate with tracing on (`--trace-vcd` or `--trace-fst`, plus `$dumpfile`/`$dumpvars`).
   The waveform may come from a testbench around the design: HDL Debug finds where the design
   sits in it.

1. Open the HDL Debug view in the activity bar and choose **Open Waves**. The setting
   `hdlDebug.waveViewer` picks the viewer: `auto` (VaporView when it is installed, else
   GTKWave), `vaporview` or `gtkwave`.

After you edit the RTL, choose **Reload Design**. After you re-run the simulation, run
**HDL Debug: Reload Waves**.

## How it works

- `lib/designdb.js` runs `verilator --json-only` and builds the hierarchy, the signals, and the
  drivers and loads of each one, from the statements that write and read it, the conditions
  that guard them, and the port connections between modules.
- `lib/gtkwave.js` runs `gtkwave -W` and sends it Tcl on stdin. Replies carry a request ID.
  The extension polls the cursor and the selected traces every 300 ms, and GTKWave pushes
  selections in its signal tree through a Tcl callback.
- `lib/vaporview.js` opens the dump in VaporView and drives it through its commands, and
  follows its cursor and selection through its events. VaporView moves a viewer into the
  focused editor group when a command targets it, so each command focuses the viewer in its
  own group first, then gives focus back to the editor.
- `lib/wavedata.js` reads the dump's signal names and value changes, which VaporView's API
  does not give, for values and tracing through time: VCD directly, FST through `fst2vcd`.
- `lib/wavemap.js` maps design signals to waveform names.
- `extension.js` contains the views, commands, hover and inline values.

## Development

No build step: it's plain JavaScript on VS Code's own Node.

```bash
node test/designdb.test.js   # design database and tracing
node test/wavemap.test.js    # design <-> waveform names
node test/activedriver.test.js  # active drivers from the examples' waveforms
node test/smoke.test.js      # the extension against a stub of the vscode API
node test/vaporview.test.js  # VaporView bridge against a stub of VS Code and VaporView
node test/gtkwave.test.js    # GTKWave bridge (opens a GTKWave window)
python3 tools/package.py     # builds hdl-debug-<version>.vsix
code --install-extension hdl-debug-<version>.vsix --force
```

The tests read `examples/counter` and `examples/mux` (a `case` and an asynchronous reset).
Their waveforms come from simulating each example:

```bash
cd examples/counter   # or examples/mux
verilator --binary --timing --trace-vcd --top-module tb rtl.sv tb.sv && ./obj_dir/Vtb
```

## Limits

- Active-driver detection evaluates common operators. A condition it can't evaluate (a function
  call, an X value, a signal missing from the waveform) shows the driver as *unknown*.
  `initial` blocks are always *unknown*, as their timing isn't in the waveform.
- A value written again unchanged leaves no change in the waveform, so the trace shows the
  driver of the last *change*.
- Driver/load tracing works on whole signals: a statement that writes one bit of a bus counts
  as a driver of the whole bus.
- Class-based testbench code (UVM) is not traced. Modules, interfaces' signals and ports are.
- With VaporView, the dump is read a second time by HDL Debug, all of it in memory; a very
  large dump takes a while to open and a lot of memory.
- VaporView can't read your color theme when VS Code runs in WSL or over SSH, and says so
  once; its waves then use its default colors. Its `shiki-service` helper extension fixes that.
- Inline values show for the scope's module only. With several instances of a module, choose
  the instance with the scope.
