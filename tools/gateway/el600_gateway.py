"""Rolltech EL600 Modbus TCP <-> RTU gateway (Windows, no third-party packages).

The roaster's USB port is a WCH CH340 serial adapter. With WCH driver 3.8+ the
SetCommState call fails intermittently with error 31, which makes pyserial (and
therefore Artisan) unable to open the port. This gateway opens the port through
the raw Win32 API, retries the configuration until the driver accepts it, and
exposes the controller as a Modbus TCP server that Artisan (or any phone/tablet
Modbus TCP client on the LAN) can poll.

    python el600_gateway.py                     # COM3 -> 127.0.0.1:5020
    python el600_gateway.py --bind 0.0.0.0      # also reachable from the LAN
"""
import argparse
import ctypes
import socket
import socketserver
import struct
import threading
import time
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
GENERIC_RW = 0xC0000000
OPEN_EXISTING = 3
INVALID_HANDLE = wintypes.HANDLE(-1).value


class DCB(ctypes.Structure):
    _fields_ = [("DCBlength", wintypes.DWORD), ("BaudRate", wintypes.DWORD), ("Flags", wintypes.DWORD),
                ("wReserved", wintypes.WORD), ("XonLim", wintypes.WORD), ("XoffLim", wintypes.WORD),
                ("ByteSize", ctypes.c_ubyte), ("Parity", ctypes.c_ubyte), ("StopBits", ctypes.c_ubyte),
                ("XonChar", ctypes.c_char), ("XoffChar", ctypes.c_char), ("ErrorChar", ctypes.c_char),
                ("EofChar", ctypes.c_char), ("EvtChar", ctypes.c_char), ("wReserved1", wintypes.WORD)]


class COMMTIMEOUTS(ctypes.Structure):
    _fields_ = [(n, wintypes.DWORD) for n in ("RI", "RM", "RC", "WM", "WC")]


k32.CreateFileW.restype = wintypes.HANDLE
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
for fn in ("GetCommState", "SetCommState"):
    getattr(k32, fn).argtypes = [wintypes.HANDLE, ctypes.POINTER(DCB)]
k32.SetCommTimeouts.argtypes = [wintypes.HANDLE, ctypes.POINTER(COMMTIMEOUTS)]
k32.PurgeComm.argtypes = [wintypes.HANDLE, wintypes.DWORD]
k32.CloseHandle.argtypes = [wintypes.HANDLE]
k32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
k32.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]


def crc16(data: bytes) -> bytes:
    c = 0xFFFF
    for b in data:
        c ^= b
        for _ in range(8):
            c = (c >> 1) ^ 0xA001 if c & 1 else c >> 1
    return struct.pack("<H", c)


def request_error(uid: int, pdu: bytes) -> int:
    """Return a Modbus exception code, or zero for a supported EL600 read."""
    if not pdu:
        return 3
    if pdu[0] != 3:
        return 1
    if uid != 1:
        return 0x0B
    if len(pdu) != 5:
        return 3
    address, count = struct.unpack(">HH", pdu[1:])
    for first, last, limit in ((0, 39, 16), (64, 72, 9), (256, 264, 9)):
        if first <= address <= last:
            return 0 if 1 <= count <= limit and address + count <= last + 1 else 3
    return 2


def valid_reply(frame: bytes, reply: bytes) -> bool:
    """FC03 replies echo the station and byte count, but not the address."""
    if len(reply) < 5 or reply[0] != frame[0]:
        return False
    if reply[1] == 0x83:
        return len(reply) == 5 and crc16(reply[:-2]) == reply[-2:]
    size = 2 * int.from_bytes(frame[4:6], "big")
    return (reply[1] == 3 and reply[2] == size and len(reply) == size + 5
            and crc16(reply[:-2]) == reply[-2:])


class RtuPort:
    """Raw Win32 serial port that tolerates the CH340 driver's SetCommState failures."""

    def __init__(self, port: str, baud: int):
        self.port, self.baud = port, baud
        self.h = None
        self.lock = threading.Lock()
        self.ok = self.fail = 0

    def _set(self, baud: int) -> bool:
        d = DCB()
        d.DCBlength = ctypes.sizeof(DCB)
        k32.GetCommState(self.h, ctypes.byref(d))
        d.BaudRate, d.ByteSize, d.Parity, d.StopBits = baud, 8, 0, 0
        d.Flags = 0x1011  # binary, DTR on, RTS on, no flow control
        return bool(k32.SetCommState(self.h, ctypes.byref(d)))

    def open(self):
        self.close()
        h = k32.CreateFileW("\\\\.\\" + self.port, GENERIC_RW, 0, None, OPEN_EXISTING, 0, None)
        if h == INVALID_HANDLE or h is None:
            raise OSError(ctypes.get_last_error(), f"cannot open {self.port}: {ctypes.FormatError(ctypes.get_last_error())}")
        self.h = h
        for _ in range(12):
            if self._set(self.baud):
                break
            # the driver only accepts a real change: step to another rate, then retry
            self._set(4800 if self.baud == 9600 else 9600)
            time.sleep(0.06)
        else:
            self.close()
            raise OSError(31, f"{self.port}: driver refused {self.baud} baud after 12 attempts")
        t = COMMTIMEOUTS(0xFFFFFFFF, 0, 0, 0, 1000)  # non-blocking reads
        if not k32.SetCommTimeouts(self.h, ctypes.byref(t)):
            error = ctypes.get_last_error()
            self.close()
            raise OSError(error, "SetCommTimeouts failed")
        time.sleep(0.15)

    def close(self):
        if self.h:
            k32.CloseHandle(self.h)
            self.h = None

    def _read_now(self) -> bytes:
        buf = ctypes.create_string_buffer(512)
        n = wintypes.DWORD(0)
        if k32.ReadFile(self.h, buf, 512, ctypes.byref(n), None):
            return buf.raw[: n.value]
        raise OSError(ctypes.get_last_error(), "ReadFile failed")

    def transact(self, frame: bytes, timeout: float = 0.4) -> bytes:
        """Send a validated read. Reject invalid input and return b'' on transport failure."""
        if len(frame) != 8 or request_error(frame[0], frame[1:-2]) or crc16(frame[:-2]) != frame[-2:]:
            raise ValueError("invalid EL600 read request")
        with self.lock:
            for attempt in range(2):
                try:
                    if not self.h:
                        self.open()
                    if not k32.PurgeComm(self.h, 0xF):
                        raise OSError(ctypes.get_last_error(), "PurgeComm failed")
                    n = wintypes.DWORD(0)
                    if not k32.WriteFile(self.h, frame, len(frame), ctypes.byref(n), None):
                        raise OSError(ctypes.get_last_error(), "WriteFile failed")
                    if n.value != len(frame):
                        raise OSError("incomplete RTU write")
                    acc, t0, last = b"", time.perf_counter(), None
                    while time.perf_counter() - t0 < timeout:
                        chunk = self._read_now()
                        if chunk:
                            acc += chunk
                            last = time.perf_counter()
                            if valid_reply(frame, acc):
                                self.ok += 1
                                return acc
                            if len(acc) >= 5 + 2 * int.from_bytes(frame[4:6], "big"):
                                break
                        elif last and time.perf_counter() - last > 0.03:
                            break
                        else:
                            time.sleep(0.001)
                    self.fail += 1
                    return b""
                except OSError:
                    self.close()  # unplugged or driver hiccup: reopen once
                    if attempt:
                        self.fail += 1
                        return b""
                    time.sleep(0.5)
        return b""


class Handler(socketserver.BaseRequestHandler):
    def _recv(self, n: int) -> bytes:
        data = b""
        while len(data) < n:
            chunk = self.request.recv(n - len(data))
            if not chunk:
                return b""
            data += chunk
        return data

    def handle(self):
        rtu: RtuPort = self.server.rtu
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        print(f"client connected  {self.client_address[0]}:{self.client_address[1]}", flush=True)
        try:
            while True:
                hdr = self._recv(7)
                if not hdr:
                    break
                tid, pid, length, uid = struct.unpack(">HHHB", hdr)
                if pid != 0 or not 2 <= length <= 254:
                    break
                pdu = self._recv(length - 1)
                if not pdu:
                    break
                adu = bytes([uid]) + pdu
                error = request_error(uid, pdu)
                if error:
                    self.request.sendall(struct.pack(">HHHB", tid, 0, 3, uid) + bytes([pdu[0] | 0x80, error]))
                    continue
                reply = rtu.transact(adu + crc16(adu))
                if reply:
                    out = reply[1:-2]  # strip unit id and CRC
                else:
                    out = bytes([pdu[0] | 0x80, 0x0B])  # gateway target failed to respond
                self.request.sendall(struct.pack(">HHHB", tid, 0, len(out) + 1, uid) + out)
        except (ConnectionError, OSError):
            pass
        print(f"client disconnected {self.client_address[0]} (rtu ok={rtu.ok} fail={rtu.fail})", flush=True)


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    ap = argparse.ArgumentParser(description="Rolltech EL600 Modbus TCP <-> RTU gateway")
    ap.add_argument("--com", default="COM3")
    ap.add_argument("--baud", type=int, default=19200)
    ap.add_argument("--bind", default="127.0.0.1", help="use 0.0.0.0 to serve the LAN")
    ap.add_argument("--port", type=int, default=5020)
    a = ap.parse_args()

    rtu = RtuPort(a.com, a.baud)
    rtu.open()
    probe = bytes([1, 3, 1, 1, 0, 1])
    r = rtu.transact(probe + crc16(probe))
    bt = f"{int.from_bytes(r[3:5], 'big') / 10:.1f} C" if len(r) == 7 else "unavailable"
    print(f"{a.com} open at {a.baud} 8N1; bean temp register 257 = {bt}", flush=True)
    with Server((a.bind, a.port), Handler) as srv:
        srv.rtu = rtu
        print(f"Modbus TCP listening on {a.bind}:{a.port}  (Ctrl+C to stop)", flush=True)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
    rtu.close()


if __name__ == "__main__":
    main()
