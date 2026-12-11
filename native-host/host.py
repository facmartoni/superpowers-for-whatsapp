"""Native messaging host: lets the extension use the local Claude Code CLI,
which uses the user's Claude subscription.

Protocol: each message is a 4-byte native-endian length followed by UTF-8 JSON.
The browser starts this process for each request. A request with
"stream": true gets {"type": "delta", "text": ...} messages while the model
writes, then one {"type": "done", ...} message.
"""
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import threading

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


def claude_env():
    # Claude Code finds its login in the macOS Keychain by user name, and
    # browsers may start this host without USER set.
    env = dict(os.environ)
    if not env.get("USER"):
        import pwd
        env["USER"] = env["LOGNAME"] = pwd.getpwuid(os.getuid()).pw_name
    return env


def claude_args(msg, output_format):
    model = msg.get("model") or "sonnet"
    if not MODEL_RE.match(model):
        raise ValueError(f"invalid model name: {model!r}")
    # No MCP servers, no user settings, and no tools except an optional
    # WebSearch: the chat text is untrusted, so the model must not be able to
    # act on anything. WebFetch stays off because a prompt injection could
    # send chat text to any URL.
    tools = "WebSearch" if msg.get("web_search") else ""
    args = [
        "-p",
        "--model", model,
        "--tools", tools,
        "--strict-mcp-config",
        "--setting-sources", "",
        "--no-session-persistence",
        "--system-prompt", msg.get("system") or "Summarize the chat.",
        "--output-format", output_format,
    ]
    if tools:
        args += ["--allowedTools", tools]
    if output_format == "stream-json":
        args += ["--include-partial-messages", "--verbose"]
    return args


def ping():
    proc = subprocess.run(
        [CLAUDE_BIN, "--version"], env=claude_env(), capture_output=True, text=True, timeout=30
    )
    return {"ok": proc.returncode == 0, "version": proc.stdout.strip(), "error": proc.stderr.strip()}


def complete(msg):
    """One-shot request: returns the whole text."""
    with tempfile.TemporaryDirectory(prefix="wa-superpowers-") as cwd:
        proc = subprocess.run(
            [CLAUDE_BIN, *claude_args(msg, "text")],
            env=claude_env(),
            input=msg.get("prompt") or "",
            capture_output=True,
            text=True,
            timeout=TIMEOUT_S,
            cwd=cwd,
        )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()[-800:]
        return {"ok": False, "error": f"claude exited {proc.returncode}: {err}"}
    return {"ok": True, "summary": proc.stdout.strip()}


def stream(msg):
    """Streaming request: sends text deltas, returns the final message."""
    with tempfile.TemporaryDirectory(prefix="wa-superpowers-") as cwd:
        proc = subprocess.Popen(
            [CLAUDE_BIN, *claude_args(msg, "stream-json")],
            env=claude_env(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
        )
        timer = threading.Timer(TIMEOUT_S, proc.kill)
        timer.start()
        try:
            proc.stdin.write(msg.get("prompt") or "")
            proc.stdin.close()
            parts, result = [], None
            for line in proc.stdout:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get("type") == "stream_event":
                    e = ev.get("event") or {}
                    d = e.get("delta") or {}
                    block = e.get("content_block") or {}
                    if e.get("type") == "content_block_start" and block.get("type") == "tool_use":
                        # Text before a search is narration ("Let me look
                        # that up"); the answer comes after.
                        parts = []
                        send_message({"type": "reset", "status": "Searching the web…"})
                    elif e.get("type") == "content_block_delta" and d.get("type") == "text_delta":
                        parts.append(d.get("text", ""))
                        send_message({"type": "delta", "text": d.get("text", "")})
                elif ev.get("type") == "result":
                    result = ev
            proc.wait()
            err = proc.stderr.read().strip()[-800:]
        finally:
            timer.cancel()
            # The browser closes the pipe when the user closes the box:
            # writing then fails, and claude must not keep running.
            if proc.poll() is None:
                proc.kill()
    if result is None and proc.returncode != 0:
        if proc.returncode == -9:
            return {"type": "done", "ok": False, "error": f"claude timed out after {TIMEOUT_S}s"}
        return {"type": "done", "ok": False, "error": f"claude exited {proc.returncode}: {err}"}
    if result and result.get("is_error"):
        return {"type": "done", "ok": False, "error": str(result.get("result") or err or "claude error")}
    text = (result or {}).get("result") or "".join(parts)
    return {"type": "done", "ok": True, "summary": text.strip()}


def main():
    msg = read_message()
    if msg is None:
        return
    streaming = bool(msg.get("stream"))
    try:
        if msg.get("type") == "ping":
            reply = ping()
        elif msg.get("type") == "summarize":
            reply = stream(msg) if streaming else complete(msg)
        else:
            reply = {"ok": False, "error": "unknown message type"}
    except FileNotFoundError:
        reply = {"ok": False, "error": f"claude CLI not found at {CLAUDE_BIN}"}
    except subprocess.TimeoutExpired:
        reply = {"ok": False, "error": f"claude timed out after {TIMEOUT_S}s"}
    except Exception as e:  # report anything else to the extension
        reply = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    if streaming:
        reply.setdefault("type", "done")
    send_message(reply)


if __name__ == "__main__":
    main()
