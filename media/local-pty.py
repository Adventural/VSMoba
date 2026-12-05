#!/usr/bin/env python3
"""Minimal PTY bridge used by vsmoba for local terminals.

Node spawns this script with pipes:
  argv[1] = shell, argv[2] = cols, argv[3] = rows
  fd 3    = resize control channel ("cols,rows\\n")
stdin/stdout carry the terminal byte stream.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

shell = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("SHELL", "/bin/zsh")
cols = int(sys.argv[2]) if len(sys.argv) > 2 else 80
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 24

pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvpe(shell, [shell, "-l"], os.environ)
    except Exception:
        os._exit(127)


def set_size(columns, lines):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", lines, columns, 0, 0))


set_size(cols, rows)

control = os.fdopen(3, "rb", buffering=0)


def on_term(signum, frame):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    os._exit(0)


signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, signal.SIG_IGN)

while True:
    try:
        readable, _, _ = select.select([fd, 0, control], [], [])
    except InterruptedError:
        continue
    except (OSError, ValueError):
        break

    if fd in readable:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        try:
            os.write(1, data)
        except (BrokenPipeError, OSError):
            break

    if 0 in readable:
        try:
            data = os.read(0, 65536)
        except OSError:
            break
        if not data:
            try:
                os.write(fd, b"\x04")
            except OSError:
                pass
            break
        try:
            os.write(fd, data)
        except OSError:
            break

    if control in readable:
        line = control.readline()
        if not line:
            control.close()
            control = None
        else:
            try:
                columns, lines = line.decode("utf-8").strip().split(",")
                set_size(int(columns), int(lines))
            except Exception:
                pass

try:
    os.waitpid(pid, 0)
except OSError:
    pass
