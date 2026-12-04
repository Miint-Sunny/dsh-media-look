"""Run mlx_vlm.server for PaddleOCR-VL (PaddleOCR-VL-1.8 by default) with a per-start API key, until the parent process goes away.

The first stdin line is the API key the parent chose for this start: 64 lowercase hexadecimal
characters. It is appended to this process's own sys.argv as --api-key, so mlx_vlm.server rejects
requests without "Authorization: Bearer <key>"; the command line that ps shows keeps the original
arguments. After that the parent holds the write end of stdin: when the parent exits without
stopping this process, stdin reaches end of file and this process exits instead of keeping the
weights in memory and the loopback port open. The other arguments are passed to mlx_vlm.server
unchanged.
"""
import os
import re
import runpy
import sys
import threading


def exit_with_parent():
    sys.stdin.buffer.read()
    os._exit(0)


if __name__ == "__main__":
    key = sys.stdin.buffer.readline().strip().decode("ascii", "replace")
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        print("stdin 的第一行必须是 64 位十六进制口令", file=sys.stderr)
        sys.exit(2)
    sys.argv += ["--api-key", key]
    threading.Thread(target=exit_with_parent, daemon=True).start()
    runpy.run_module("mlx_vlm.server", run_name="__main__", alter_sys=True)
