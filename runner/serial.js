// A USB board from the browser (S-343): a stand-in for pyserial's `serial` module, so a sketch written for the desktop
// (`import serial`, `serial.Serial(PORT, 115200)`, `link.write(...)`) runs in the runner unchanged. funground has no hardware
// commands (the maintainer resists new names on core APIs), so nothing here is funground's.
//
// The worker (worker.js) imports this file only when a run's code imports `serial`, and installs the Python module below as
// `serial`. Web Serial is a page API that needs the learner's click, so the worker never opens a port itself: it posts
// `serial` messages and the page that hosts the runner opens the port (Play: site_src/play/board.js), by way of runner.js's
// `onSerial` and `serial()`.
//
//   worker -> page   {type: "serial", action: "open", baudrate}    the sketch made a Serial: ask for a board
//                    {type: "serial", action: "write", bytes}      bytes for the board (fire and forget; the page queues them
//                                                                  until the port is open)
//                    {type: "serial", action: "close"}             the sketch closed it
//                    {type: "serial", action: "unavailable", reason}   a Serial was made where no board can be reached; the
//                                                                  sketch gets SerialException(reason)
//   page -> worker   {type: "serial", action: "status", available, reason}   can this page reach a board at all? (sent before a run)
//                    {type: "serial", action: "data", bytes}       what the board sent; the sketch's readline() reads it
//
// Reading never waits: a Python frame cannot pause for the page, so readline() returns a whole line when one has arrived and
// b"" otherwise, whatever the timeout. A sketch that polls in draw() (the usual shape) reads every line in time.

export const PYTHON = String.raw`
"""serial: a stand-in for pyserial in funground's browser runner (S-343).

Serial(port, baudrate) asks the page for a USB board: the port name is ignored (the learner picks the board in the
browser). write() sends bytes; readline() and read() never wait: they give what the board has sent so far."""

import _funground_board as _board
from pyodide.ffi import to_js as _to_js

__all__ = ["Serial", "SerialException", "SerialTimeoutException", "PARITY_NONE", "STOPBITS_ONE", "EIGHTBITS"]

PARITY_NONE, STOPBITS_ONE, EIGHTBITS = "N", 1, 8


class SerialException(OSError):
    """The board cannot be reached: this browser has no Web Serial, or the port closed."""


class SerialTimeoutException(SerialException):
    pass


class Serial:
    """A link to a USB board through the page (Web Serial). Opens at once when a port is given, as pyserial does."""

    def __init__(self, port=None, baudrate=9600, timeout=None, **settings):
        self.port = port
        self.baudrate = baudrate
        self.timeout = timeout
        self.is_open = False
        if port is not None:
            self.open()

    @property
    def name(self):
        return self.port

    def open(self):
        problem = _board.open(int(self.baudrate))
        if problem:
            raise SerialException(str(problem))
        self.is_open = True

    def _check_open(self):
        if not self.is_open:
            raise SerialException("Attempting to use a port that is not open")

    def write(self, data):
        self._check_open()
        if isinstance(data, str):
            raise TypeError("unicode strings are not supported, please encode to bytes: " + repr(data))
        data = bytes(data)
        _board.write(_to_js(data))
        return len(data)

    def readline(self, size=-1):
        """A whole line (ending in b"\\n") when the board has sent one, else b"". It never waits."""
        self._check_open()
        return _board.readline(size).to_bytes()

    def read(self, size=1):
        """Up to size bytes of what the board has sent so far (b"" when nothing has come). It never waits."""
        self._check_open()
        return _board.read(size).to_bytes()

    def read_all(self):
        return self.read(self.in_waiting)

    @property
    def in_waiting(self):
        return int(_board.waiting())

    def reset_input_buffer(self):
        _board.read(self.in_waiting)

    def reset_output_buffer(self):
        pass

    def flush(self):
        pass

    def close(self):
        if self.is_open:
            self.is_open = False
            _board.close()

    def __enter__(self):
        if not self.is_open:
            self.open()
        return self

    def __exit__(self, *exc):
        self.close()

    def __repr__(self):
        return f"Serial<port={self.port!r}, baudrate={self.baudrate}, open={self.is_open}> (in the browser)"
`;

// What a run imports: `import serial`, `import serial as s`, `from serial import Serial`. (A word in a comment or a string can
// make it true; that only installs the stand-in, which a file that never imports it does not see.)
const IMPORTS_SERIAL = /^\s*(?:import\s+serial\b|from\s+serial(?:\.\w+)?\s+import\b)/m;

export function importsSerial(sources) {
  return sources.some((source) => IMPORTS_SERIAL.test(source));
}

const NO_PAGE = "This page cannot reach a USB board.";

// The board as the worker sees it: the page's status, the bytes the board has sent, and the Python module.
export function createBoard(post) {
  let status = { available: false, reason: NO_PAGE };    // until the page says otherwise (a host without a board says nothing)
  let buffer = new Uint8Array(0);
  let open = false;
  const take = (count) => {
    const part = buffer.slice(0, count);
    buffer = buffer.slice(count);
    return part;
  };
  const bridge = {
    open(baudrate) {
      if (!status.available) {
        post({ type: "serial", action: "unavailable", reason: status.reason || NO_PAGE });   // so the page can say why too
        return status.reason || NO_PAGE;
      }
      open = true;
      post({ type: "serial", action: "open", baudrate });
      return null;
    },
    write(bytes) {
      const copy = new Uint8Array(bytes);
      post({ type: "serial", action: "write", bytes: copy }, [copy.buffer]);
    },
    readline(size) {
      const end = buffer.indexOf(10);
      if (end < 0) return new Uint8Array(0);
      return take(size >= 0 ? Math.min(size, end + 1) : end + 1);
    },
    read(size) { return take(Math.max(0, size)); },
    waiting() { return buffer.length; },
    close() {
      open = false;
      post({ type: "serial", action: "close" });
    },
  };
  return {
    bridge,
    install(py) {
      py.registerJsModule("_funground_board", bridge);
      const module = py.pyimport("types").ModuleType("serial");
      module.__file__ = "<browser serial>";
      py.runPython(PYTHON, { globals: module.__dict__, filename: "<browser serial>" });
      py.pyimport("sys").modules.set("serial", module);
      module.destroy();
    },
    // A message from the page.
    message({ action, available, reason, bytes }) {
      if (action === "status") status = { available: available === true, reason: typeof reason === "string" ? reason : NO_PAGE };
      else if (action === "data" && open && bytes) {
        const joined = new Uint8Array(buffer.length + bytes.byteLength);
        joined.set(buffer);
        joined.set(new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength), buffer.length);
        buffer = joined;
      }
    },
    // A new run: nothing of the last run's board is left.
    reset() {
      buffer = new Uint8Array(0);
      open = false;
    },
  };
}
