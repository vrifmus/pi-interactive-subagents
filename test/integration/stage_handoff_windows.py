"""Test Pi handoff in an isolated Zellij session with a Windows PowerShell default shell."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from winpty import PtyProcess


def wait(fn, label, timeout=22):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if value := fn():
                return value
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        time.sleep(0.25)
    raise RuntimeError(f"Timed out: {label}")


def run(root, kit):
    evidence = root / "terminal.log"
    work = root / "work"
    work.mkdir()
    agent = root / "agent"
    (agent / "agents").mkdir(parents=True)
    (agent / "extensions").mkdir()
    (agent / "settings.json").write_text(json.dumps({"tuiMode": "fullscreen"}), encoding="utf-8")
    shutil.copyfile(kit / "agent/agents/stage.md", agent / "agents/stage.md")
    provider = agent / "extensions/stage-fixture.ts"
    shutil.copyfile(Path(__file__).with_name("stage-handoff-provider.ts"), provider)
    probe = Path(__file__).with_name("stage-handoff-probe.ts").resolve()
    data = root / "zellij-data"
    config = root / "zellij-config"
    data.mkdir()
    config.mkdir()

    zellij, bash = shutil.which("zellij"), shutil.which("bash")
    powershell = shutil.which("powershell.exe")
    assert zellij and bash and powershell
    shadow = root / "shadow-path"
    shadow.mkdir()
    # Stand in for a WSL launcher without requiring a WSL distribution.
    shutil.copyfile(Path(os.environ["SystemRoot"]) / "System32" / "where.exe", shadow / "bash.exe")
    sid = "pi-stage-handoff-" + uuid.uuid4().hex[:8]
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("ZELLIJ", "PI_SUBAGENT", "PI_SESSION", "PI_STAGE", "PI_CODING_AGENT"))
           and key not in ("TMUX", "CMUX_SOCKET_PATH", "WEZTERM_UNIX_SOCKET")}
    env.update(PI_CODING_AGENT_DIR=str(agent), PI_SUBAGENT_MUX="zellij", PI_STAGE_AUTO_HANDOFF="1")
    env["PATH"] = str(shadow) + os.pathsep + env["PATH"]
    pty = PtyProcess.spawn([zellij, "--data-dir", str(data), "--config-dir", str(config), "--session", sid,
                            "options", "--default-shell", powershell, "--session-serialization", "false",
                            "--web-server", "false", "--show-startup-tips", "false", "--show-release-notes", "false",
                            "--show-setup-screen", "false"], cwd=str(work), env=env, dimensions=(43, 150))

    def drain():
        with evidence.open("w", encoding="utf-8") as log:
            try:
                while pty.isalive():
                    log.write(pty.read(16384))
                    log.flush()
            except (EOFError, OSError):
                pass

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()

    def zj(*args, check=True):
        return subprocess.run([zellij, "--session", sid, *args], env=env, cwd=work, capture_output=True,
                              encoding="utf-8", errors="replace", timeout=8, check=check).stdout

    def pane_geometry():
        return {str(p["id"]): p for p in json.loads(zj("action", "list-panes", "--all", "--json")) if not p["is_plugin"]}

    def panes():
        return set(pane_geometry())

    def screen(pid):
        return zj("action", "dump-screen", "--full", "--pane-id", pid)

    def enter(pid, command):
        zj("action", "write-chars", "--pane-id", pid, command)
        time.sleep(0.35)
        zj("action", "write", "--pane-id", pid, "13")

    def event(name, probe_name=None):
        log = work / "events.jsonl"
        return next((e for line in log.read_text(encoding="utf-8").splitlines()
                     if (e := json.loads(line))["event"] == name and e.get("probe") == probe_name), None)

    parent_session = work / "parent.jsonl"

    def deliveries():
        return [e for line in parent_session.read_text(encoding="utf-8").splitlines()
                if (e := json.loads(line)).get("type") == "custom_message"]

    def sidecar(child, kind):
        return Path(str(child) + ".stage-" + kind)

    try:
        neighbor = next(iter(wait(panes, "left shell")))
        zj("action", "new-pane", "--direction", "right", "--name", "Parent Pi")
        parent_pane = next(iter(wait(lambda: panes() - {neighbor}, "parent shell")))
        zj("action", "focus-pane-id", parent_pane)
        wait(lambda: "PS " in screen(parent_pane), "PowerShell prompt")
        timestamp = "2000-01-01T00:00:00.000Z"
        parent_session.write_text(json.dumps({"type": "session", "version": 3, "id": str(uuid.uuid4()),
                                              "timestamp": timestamp, "cwd": str(work)}) + "\n" +
                                  json.dumps({"type": "message", "id": "0b4b1e01", "parentId": None,
                                              "timestamp": timestamp, "message": {"role": "user", "timestamp": 0,
                                              "content": [{"type": "text", "text": "synthetic parent seed"}]}}) + "\n",
                                  encoding="utf-8")
        pty.write(f"pi --session '{parent_session.as_posix()}' --no-extensions --no-skills "
                  f"-e '{probe.as_posix()}' -e '{provider.as_posix()}' --model stage-fixture/local\r")
        assert wait(lambda: event("ready"), "parent Pi")["validProfile"]
        time.sleep(1)

        def launch(name):
            before = panes()
            enter(parent_pane, "/stage-probe " + name)
            wait(lambda: event("placement", name), "placement menu")
            time.sleep(0.4)
            pty.write("\x1b[B")
            time.sleep(0.3)
            pty.write("\r")
            result = wait(lambda: event("launched", name) or event("error", name), "launch")
            assert result.get("details", {}).get("status") == "started", "stage launch failed"
            child_session = Path(result["details"]["sessionFile"])
            child_pane = next(iter(wait(lambda: panes() - before, "child pane")))
            wait(lambda: "STAGE-FIXTURE-END" in screen(child_pane), "child Pi fixture answer")
            geometry = pane_geometry()
            parent, child, left = (geometry[pid] for pid in (parent_pane, child_pane, neighbor))
            assert child["pane_x"] == parent["pane_x"] != left["pane_x"], "stage did not stack on parent Pi"
            assert parent["is_suppressed"] or parent["is_collapsed"], "parent did not yield to the child stack pane"
            assert not left["is_suppressed"] and not left["is_collapsed"], "left pane should stay expanded"
            assert child["title"] == "Stage-" + name, "stage title was replaced by the launcher command"
            assert "PI_SUBAGENT_AUTO_EXIT" not in Path(result["details"]["launchScriptFile"]).read_text(encoding="utf-8")
            assert "synthetic parent seed" not in child_session.read_text(encoding="utf-8")
            time.sleep(0.5)
            return child_session, child_pane

        child, pid = launch("confirm")
        print("PASS: child Pi launches from PowerShell in the parent pane's stack", flush=True)
        def get_menu():
            visible = zj("action", "dump-screen", "--pane-id", pid)
            return visible if "Передать итог и завершить этап" in visible else None

        def menu(manual=True):
            if manual:
                enter(pid, "/stage-finish")
            rendered = wait(get_menu, "completion menu")
            title = "Предпросмотр итога"
            assert title in rendered
            before, preview = rendered.rsplit(title, 1)
            assert "┌" in before.splitlines()[-2], "preview has no top border"
            assert "├" in preview and "└" in preview, "preview has no action separator or bottom border"
            assert "Скопировать итог" in preview
            assert "STAGE-FIXTURE-BEGIN" in preview and "STAGE-FIXTURE-END" in preview
            assert "**STAGE-FIXTURE-BEGIN:**" not in preview, "preview rendered raw Markdown"
            assert "→ Вернуться к этапу" in preview

        assert not get_menu(), "ordinary answer must not open the preview"
        enter(pid, "Заверши этап")
        menu(manual=False)
        assert not deliveries() and not sidecar(child, "approved").exists() and pid in panes()
        assert pane_geometry()[pid]["title"] == "Stage-confirm"
        Path(str(child) + ".exit").write_text('{"type":"ping","message":"unapproved"}', encoding="utf-8")
        print("PASS: named stage automatically opens a Markdown preview only after stage_ready", flush=True)
        pty.write("\x1b")
        wait(lambda: not get_menu(), "Escape returns to editor")
        assert pid in panes() and not deliveries() and not sidecar(child, "approved").exists()
        print("PASS: native preview in Pi; Escape neither sends nor closes", flush=True)
        menu()
        pty.write("\r")
        wait(lambda: not get_menu(), "default Enter returns to editor")
        assert pid in panes() and not deliveries() and not sidecar(child, "approved").exists()
        print("PASS: default Enter neither sends nor closes", flush=True)

        delay = work / "delay-receipt"
        delay.touch()
        menu()
        pty.write("\x1b[B")
        time.sleep(0.35)
        pty.write("\r")
        wait(sidecar(child, "approved").exists, "approved outbox")
        wait(lambda: "Получение не подтверждено" in screen(pid), "receipt timeout notice", timeout=16)
        assert pid in panes() and not deliveries() and not sidecar(child, "exited").exists()
        print("PASS: approval without receipt leaves child Pi and pane open", flush=True)
        delay.unlink()
        wait(sidecar(child, "received").exists, "technical receipt")
        received = deliveries()
        assert len(received) == 1 and received[0]["customType"] == "stage_handoff_result"
        assert received[0]["content"].endswith("**STAGE-FIXTURE-BEGIN:** 17 + 25 = 42.\n\nSTAGE-FIXTURE-END: no changes.")
        wait(sidecar(child, "exited").exists, "graceful exit after receipt")
        wait(lambda: pid not in panes(), "pane closes after exit")
        wait(lambda: "Подтверждённый итог этапа" in screen(parent_pane), "visible parent result")
        assert len(deliveries()) == 1
        print("PASS: confirmation → persistent and visible parent result → Pi exit → pane close; no second action", flush=True)

        child, pid = launch("quit")
        enter(pid, "/stage-fixture-quit")
        wait(sidecar(child, "exited").exists, "unapproved Pi exit")
        time.sleep(1)
        assert pid in panes() and len(deliveries()) == 1 and not sidecar(child, "approved").exists()
        zj("action", "close-pane", "--pane-id", pid)
        wait(lambda: pid not in panes(), "cleanup exited pane")
        child, pid = launch("close")
        zj("action", "close-pane", "--pane-id", pid)
        wait(lambda: pid not in panes(), "external pane close")
        time.sleep(1)
        assert len(deliveries()) == 1 and not sidecar(child, "approved").exists()
        print("PASS: exiting Pi or externally closing the pane without approval cannot deliver the result", flush=True)

        def real_launch_result():
            for line in parent_session.read_text(encoding="utf-8").splitlines():
                msg = json.loads(line).get("message", {})
                if msg.get("toolCallId") == "fixture-subagent":
                    return msg

        before = panes()
        enter(parent_pane, "Launch real stage")
        def real_placement():
            rendered = screen(parent_pane)
            return rendered if "Как открыть чат этапа" in rendered else None

        placement = wait(real_placement, "real tool placement")
        if "Стек (по умолчанию)" not in placement:
            pty.write("\x1b[B")
        time.sleep(0.35)
        pty.write("\r")
        launched = wait(real_launch_result, "real subagent tool result")
        assert launched.get("details", {}).get("status") == "started", "real subagent tool did not launch"
        child = Path(launched["details"]["sessionFile"])
        pid = next(iter(wait(lambda: panes() - before, "real tool child pane")))
        wait(lambda: "STAGE-FIXTURE-END" in screen(pid), "real tool child answer")
        enter(pid, "Prepare long stage draft")
        wait(lambda: "Можно завершить этап?" in screen(pid), "workflow question in transcript")
        enter(pid, "/stage-finish")

        def preview_text():
            visible = get_menu()
            return visible.rsplit("Предпросмотр итога", 1)[-1] if visible else ""

        first_page = wait(preview_text, "first page of the long preview")
        assert "STAGE-FIXTURE-BEGIN" in first_page and "STAGE-FIXTURE-END" not in first_page
        assert "PgUp/PgDn: 1–" in first_page
        pty.write("\x1b[6~")
        wait(lambda: preview_text() and "PgUp/PgDn: 1–" not in preview_text(), "PageDown scrolls only preview")
        for _ in range(20):
            if "STAGE-FIXTURE-END" in preview_text():
                break
            pty.write("\x1b[6~")
            time.sleep(0.15)
        last_page = preview_text()
        assert "STAGE-FIXTURE-END" in last_page and "Можно завершить этап?" not in last_page
        for _ in range(20):
            if "STAGE-FIXTURE-BEGIN" in preview_text():
                break
            pty.write("\x1b[5~")
            time.sleep(0.15)
        assert "PgUp/PgDn: 1–" in preview_text() and "STAGE-FIXTURE-BEGIN" in preview_text()
        pty.write("\x1b")
        wait(lambda: not get_menu(), "Escape closes long preview")
        pty.write("\x1b[5~")
        wait(lambda: "Можно завершить этап?" not in screen(pid), "PageUp scrolls transcript after Escape")
        pty.write("\x1b[6~")
        wait(lambda: "Можно завершить этап?" in screen(pid), "PageDown scrolls transcript after Escape")

        enter(pid, "/stage-finish")
        wait(preview_text, "reopen long preview")
        pty.write("\x1b[B")
        time.sleep(0.35)
        pty.write("\r")
        wait(sidecar(child, "approved").exists, "real tool approved outbox")
        wait(sidecar(child, "received").exists, "real tool receipt after parent turn settles")
        wait(lambda: pid not in panes(), "real tool pane closes after receipt")
        assert len(deliveries()) == 2 and parent_pane in panes()
        assert deliveries()[-1]["content"].endswith("STAGE-FIXTURE-END: no changes.")
        assert "Можно завершить этап?" not in deliveries()[-1]["content"]
        print("PASS: fullscreen paging stays inside preview; workflow question stays outside the delivered result", flush=True)
        print("PASS: model-invoked subagent delivers the approved result exactly once", flush=True)
    finally:
        zj("kill-session", sid, check=False)
        zj("delete-session", sid, check=False)
        pty.close()
        reader.join(timeout=3)


if __name__ == "__main__":
    kit_path = Path(os.environ["PI_STAGE_KIT"])
    with tempfile.TemporaryDirectory(prefix="pi-stage-handoff-") as directory:
        run(Path(directory), kit_path)
