"""Stdio MCP for the logged-in Linux user's services and accessible desktop."""
import os
from pathlib import Path
import sys
import re
import subprocess

import gi
from mcp.server.fastmcp import FastMCP

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib

# Python isolated mode omits the script directory. Import only our adjacent module.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import admin_request
sys.path.pop(0)

mcp = FastMCP("linux")
mcp.tool(name="admin_request")(admin_request.request)
mcp.tool(name="admin_status")(admin_request.status)
Atspi.init()
Atspi.set_timeout(1000, 2500)


@mcp.tool()
def service(unit: str, action: str = "status", system: bool = False) -> str:
    """Inspect a system or user service. Start, stop or restart only user services."""
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,180}\.service", unit):
        raise ValueError("Use a single exact .service name")
    cmd = ["/usr/bin/systemctl", "--no-pager", "--no-ask-password"]
    if not system:
        cmd.append("--user")
    if action == "status":
        cmd += ["show", "--property=Id,LoadState,ActiveState,SubState,MainPID,NRestarts"]
    elif action in ("start", "restart", "stop") and not system and unit != "thecast-opencode.service":
        cmd += [action]
    else:
        raise ValueError("Unsupported service operation")
    result = subprocess.run(cmd + [unit], capture_output=True, text=True, timeout=12)
    if result.returncode:
        raise RuntimeError("Service command failed with code " + str(result.returncode))
    return result.stdout.strip() or "OK"


def applications():
    desktop = Atspi.get_desktop(0)
    for i in range(desktop.get_child_count()):
        try:
            item = desktop.get_child_at_index(i)
            pid = item.get_process_id()
            if pid > 0 and os.stat(f"/proc/{pid}").st_uid == os.getuid():
                yield pid, item
        except (OSError, AttributeError, GLib.Error):
            continue


@mcp.tool()
def desktop_apps() -> list[dict]:
    """List accessible GNOME applications and their process IDs, without window contents."""
    return [{"pid": pid, "app": app.get_name()[:100], "windows": app.get_child_count()}
            for pid, app in applications()]


def resolve(pid, path):
    app = next((a for p, a in applications() if p == pid), None)
    if not app or app.get_name().lower() in ("gnome-shell", "gnome shell", "gdm", "polkit-gnome-authentication-agent-1"):
        raise ValueError("Select an accessible user application")
    if path and not re.fullmatch(r"[0-9]{1,5}(/[0-9]{1,5}){0,30}", path):
        raise ValueError("Use a path from desktop_view")
    item = app
    for index in path.split("/") if path else []:
        item = item.get_child_at_index(int(index))
        if not item or item.get_role() == Atspi.Role.PASSWORD_TEXT:
            raise ValueError("Element unavailable")
    return item


@mcp.tool()
def desktop_view(pid: int, path: str = "", depth: int = 5) -> list[dict]:
    """Read accessible UI labels, roles and actions under one user app or element."""
    items = []

    def walk(item, key, level):
        if not item or len(items) >= 120 or item.get_role() == Atspi.Role.PASSWORD_TEXT:
            return
        actions = [item.get_action_name(i) for i in range(min(8, item.get_n_actions()))] if item.is_action() else []
        items.append({"path": key, "role": item.get_role_name(), "name": item.get_name()[:140],
                      "actions": actions, "editable": item.is_editable_text()})
        if level > 0:
            for i in range(min(120, item.get_child_count())):
                if len(items) >= 120:
                    break
                walk(item.get_child_at_index(i), f"{key}/{i}" if key else str(i), level - 1)

    walk(resolve(pid, path), path, min(10, depth))
    return items


@mcp.tool()
def desktop_action(pid: int, path: str, name: str, action: str, text: str = "") -> bool:
    """Invoke a listed action or set_text on a matching editable element. Re-read after changes."""
    item = resolve(pid, path)
    if not path or item.get_name()[:140] != name:
        raise ValueError("Element changed, read desktop_view again")
    if action == "set_text" and item.is_editable_text() and len(text) <= 10000:
        return item.set_text_contents(text)
    if item.is_action():
        for i in range(item.get_n_actions()):
            if item.get_action_name(i) == action:
                return item.do_action(i)
    raise ValueError("Action unavailable")


if __name__ == "__main__":
    mcp.run(transport="stdio")
