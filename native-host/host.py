"""Native messaging host: lets the extension summarize with the local Claude
Code CLI, which uses the user's Claude subscription.

Protocol: each message is a 4-byte native-endian length followed by UTF-8 JSON.
The browser starts this process per sendNativeMessage call.
"""
import json
import os
import re
import struct
import subprocess
import sys
import tempfile

CLAUDE_BIN = os.environ.get("CLAUDE_BIN", "claude")
TIMEOUT_S = 240
MODEL_RE = re.compile(r"^[A-Za-z0-9._\-\[\]]{1,64}$")


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("=I", raw_len)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


def send_message(obj):
    data = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("=I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def run_claude(args, stdin_text=""):
    # Empty scratch cwd, no tools, no MCP servers, no user settings: the chat
    # text is untrusted, so the model must not be able to act on anything.
    # Claude Code finds its login in the macOS Keychain by user name, and
    # browsers may start this host without USER set.
    env = dict(os.environ)
    if not env.get("USER"):
        import pwd
        env["USER"] = env["LOGNAME"] = pwd.getpwuid(os.getuid()).pw_name
    with tempfile.TemporaryDirectory(prefix="wa-superpowers-") as cwd:
        return subprocess.run(
            [CLAUDE_BIN, *args],
            env=env,
            input=stdin_text,
            capture_output=True,
            text=True,
            timeout=TIMEOUT_S,
            cwd=cwd,
        )


def summarize(msg):
    model = msg.get("model") or "sonnet"
    if not MODEL_RE.match(model):
        return {"ok": False, "error": f"invalid model name: {model!r}"}
    args = [
        "-p",
        "--model", model,
        "--tools", "",
        "--strict-mcp-config",
        "--setting-sources", "",
        "--no-session-persistence",
        "--output-format", "text",
        "--system-prompt", msg.get("system") or "Summarize the chat.",
    ]
    proc = run_claude(args, msg.get("prompt") or "")
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()[-800:]
        return {"ok": False, "error": f"claude exited {proc.returncode}: {err}"}
    return {"ok": True, "summary": proc.stdout.strip()}


def main():
    msg = read_message()
    if msg is None:
        return
    try:
        if msg.get("type") == "ping":
            proc = run_claude(["--version"])
            reply = {"ok": proc.returncode == 0, "version": proc.stdout.strip(), "error": proc.stderr.strip()}
        elif msg.get("type") == "summarize":
            reply = summarize(msg)
        else:
            reply = {"ok": False, "error": "unknown message type"}
    except FileNotFoundError:
        reply = {"ok": False, "error": f"claude CLI not found at {CLAUDE_BIN}"}
    except subprocess.TimeoutExpired:
        reply = {"ok": False, "error": f"claude timed out after {TIMEOUT_S}s"}
    except Exception as e:  # report anything else to the extension
        reply = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    send_message(reply)


if __name__ == "__main__":
    main()
