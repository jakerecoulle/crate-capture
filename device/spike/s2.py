"""Drive the S2 spike device over UDP/OSC (stdlib only).

  python3 device/spike/s2.py ping   [--engine v8|js]
  python3 device/spike/s2.py insert PATH BPM DOWNBEAT NAME [COLOR] [--engine v8|js]
  python3 device/spike/s2.py selftest [--engine v8|js]

Sends OSC "/<engine> <cmd> args..." to 127.0.0.1:47011 (device [udpreceive]),
then prints every "/s2/log" line the device sends back to 47012 until a
SUMMARY line arrives (or --timeout). Lines are also appended to --out.
"""

import argparse
import socket
import struct
import sys
import time


def _pad(b: bytes) -> bytes:
    return b + b"\x00" * (4 - len(b) % 4)


def osc_encode(addr: str, *args) -> bytes:
    tags, data = ",", b""
    for a in args:
        if isinstance(a, float):
            tags += "f"; data += struct.pack(">f", a)
        elif isinstance(a, int):
            tags += "i"; data += struct.pack(">i", a)
        else:
            tags += "s"; data += _pad(str(a).encode("utf-8"))
    return _pad(addr.encode()) + _pad(tags.encode()) + data


def osc_decode(pkt: bytes):
    def rd_str(i):
        j = pkt.index(b"\x00", i)
        return pkt[i:j].decode("utf-8", "replace"), (j + 4) & ~3
    addr, i = rd_str(0)
    if i >= len(pkt):
        return addr, []
    tags, i = rd_str(i)
    out = []
    for t in tags[1:]:
        if t == "s":
            s, i = rd_str(i); out.append(s)
        elif t == "i":
            out.append(struct.unpack(">i", pkt[i:i + 4])[0]); i += 4
        elif t == "f":
            out.append(struct.unpack(">f", pkt[i:i + 4])[0]); i += 4
    return addr, out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["ping", "insert", "selftest"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--engine", default="v8", choices=["v8", "js"])
    ap.add_argument("--timeout", type=float, default=20.0)
    ap.add_argument("--summaries", type=int, default=None, help="SUMMARY lines to wait for")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()

    rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    rx.bind(("127.0.0.1", 47012))
    rx.settimeout(0.5)
    args = []
    if a.cmd == "insert":
        path, bpm, db, name = a.args[:4]
        args = [path, float(bpm), float(db), name] + ([int(a.args[4], 0)] if len(a.args) > 4 else [])
    socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(
        osc_encode("/" + a.engine, a.cmd, *args), ("127.0.0.1", 47011))

    want = a.summaries if a.summaries is not None else {"ping": 0, "insert": 1, "selftest": 2}[a.cmd]
    seen, got_any, t0 = 0, False, time.time()
    out = open(a.out, "a") if a.out else None
    while time.time() - t0 < a.timeout:
        try:
            pkt, _ = rx.recvfrom(65536)
        except socket.timeout:
            if a.cmd == "ping" and got_any:
                break
            continue
        addr, vals = osc_decode(pkt)
        line = " ".join(str(v) for v in vals) if addr == "/s2/log" else f"{addr} {vals}"
        print(line, flush=True)
        if out:
            out.write(line + "\n"); out.flush()
        got_any = True
        if "SUMMARY" in line:
            seen += 1
            if seen >= want:
                break
    if not got_any:
        print("no reply from device (is S2Spike.amxd loaded on a track in Live?)", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
