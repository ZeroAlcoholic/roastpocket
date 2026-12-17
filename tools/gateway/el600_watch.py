"""Log every valid EL600 register through the gateway and print each change.

    python el600_watch.py 600            # watch for 600 s, 1 sweep per second
Writes data/watch-<timestamp>.csv and prints a per-register summary.
"""
import os
import socket
import struct
import sys
import time

BLOCKS = [(0, 16), (16, 16), (32, 8), (256, 9)]  # 263 is a comm-buffer artifact, excluded from change reports
SKIP = {263}
secs = float(sys.argv[1]) if len(sys.argv) > 1 else 300
s = socket.create_connection(("127.0.0.1", 5020), timeout=3)


def recvn(n):
    d = b""
    while len(d) < n:
        c = s.recv(n - len(d))
        if not c:
            raise ConnectionError("gateway closed")
        d += c
    return d


def read(addr, n):
    s.sendall(struct.pack(">HHHBBHH", 1, 0, 6, 1, 3, addr, n))
    _, _, ln, _ = struct.unpack(">HHHB", recvn(7))
    pdu = recvn(ln - 1)
    if pdu[0] & 0x80:
        raise IOError(f"exception {pdu[1]} at {addr}")
    return struct.unpack(">" + "H" * n, pdu[2:])


def sweep():
    v = {}
    for a, n in BLOCKS:
        for i, x in enumerate(read(a, n)):
            v[a + i] = x
    return v


out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "data", time.strftime("watch-%Y%m%d-%H%M%S.csv"))
first = prev = sweep()
keys = sorted(first)
lo, hi, nchg = dict(first), dict(first), {k: 0 for k in keys}
t0 = time.time()
print(time.strftime("%H:%M:%S"), "start; r257 =", first[257], flush=True)
with open(out, "w") as f:
    f.write("time," + ",".join(f"r{k}" for k in keys) + "\n")
    while time.time() - t0 < secs:
        cur = sweep()
        f.write(time.strftime("%H:%M:%S") + "," + ",".join(str(cur[k]) for k in keys) + "\n")
        f.flush()
        for k in keys:
            if cur[k] != prev[k] and k not in SKIP:
                nchg[k] += 1
                print(time.strftime("%H:%M:%S"), f"r{k}: {prev[k]} -> {cur[k]}", flush=True)
            lo[k], hi[k] = min(lo[k], cur[k]), max(hi[k], cur[k])
        prev = cur
        time.sleep(1.0)
print("--- summary ---")
moved = [k for k in keys if nchg[k] and k not in SKIP]
print("registers that moved:", ", ".join(f"r{k} ({nchg[k]}x, {lo[k]}..{hi[k]})" for k in moved) or "none")
print("registers that never moved:", len([k for k in keys if not nchg[k] and k not in SKIP]), "of", len(keys) - len(SKIP))
print("csv:", os.path.abspath(out))
