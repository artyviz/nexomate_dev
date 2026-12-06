"""Autonomous Background Service Supervisor for Nexomate.

Zero-configuration auto-starter:
Manages FastAPI backend (port 8000) and Node.js WhatsApp Baileys bridge (port 8001).
If either service is ever offline, automatically spawns it and keeps it alive.
"""

import os
import sys
import time
import shutil
import threading
import subprocess
import requests
from pathlib import Path

_CANDIDATE_BASE = Path(__file__).resolve().parent.parent
BASE_DIR = _CANDIDATE_BASE if (_CANDIDATE_BASE / "whatsapp-bridge").exists() else _CANDIDATE_BASE.parent
SERVER_DIR = BASE_DIR / "lead-workflow-demo"
SERVER_SCRIPT = SERVER_DIR / "server.py"
BRIDGE_DIR = BASE_DIR / "whatsapp-bridge"
LOGS_DIR = BASE_DIR / "logs"
BRIDGE_LOG = LOGS_DIR / "whatsapp_bridge.log"

FASTAPI_URL = "http://127.0.0.1:8000/api/config"
BRIDGE_URL = "http://127.0.0.1:8001/status"
NODE_BOOTSTRAP_VERSION = "v22.14.0"

_fastapi_proc = None
_bridge_proc = None
_last_bridge_error = None
_lock = threading.Lock()


def _read_bridge_log_tail(max_lines=15):
    try:
        if BRIDGE_LOG.exists():
            lines = BRIDGE_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
            return "\n".join(lines[-max_lines:]).strip()
    except Exception:
        pass
    return ""


def get_bridge_diagnostics():
    """Returns diagnostic details for the WhatsApp bridge supervisor."""
    return {
        "alive": is_service_alive(BRIDGE_URL),
        "last_error": _last_bridge_error,
        "log_tail": _read_bridge_log_tail(12),
    }


def is_service_alive(url, timeout=1.0):
    try:
        r = requests.get(url, timeout=timeout)
        return r.status_code == 200
    except Exception:
        return False


def _start_fastapi_thread():
    """Fallback in-process daemon thread runner for FastAPI."""
    try:
        import uvicorn
        import importlib.util
        spec = importlib.util.spec_from_file_location("demo_server", str(SERVER_SCRIPT))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        config = uvicorn.Config(mod.app, host="0.0.0.0", port=8000, log_level="warning")
        server = uvicorn.Server(config)
        t = threading.Thread(target=server.run, daemon=True)
        t.start()
    except Exception as e:
        print(f"[ServiceManager] In-thread fallback error: {e}")


def start_fastapi_server():
    """Starts the FastAPI lead generation server if not running."""
    global _fastapi_proc
    with _lock:
        if is_service_alive(FASTAPI_URL):
            return True

        sub_env = os.environ.copy()
        sub_env["BACKEND_PORT"] = "8000"
        sub_env["PORT"] = "8000"

        if _fastapi_proc is None or _fastapi_proc.poll() is not None:
            cmd = [sys.executable, str(SERVER_SCRIPT)]
            kwargs = {
                "cwd": str(SERVER_DIR),
                "stdout": subprocess.DEVNULL,
                "stderr": subprocess.DEVNULL,
                "env": sub_env,
            }
            if os.name == "nt":
                kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
            try:
                _fastapi_proc = subprocess.Popen(cmd, **kwargs)
            except Exception as e:
                print(f"[ServiceManager] Subprocess spawn failed, using in-thread runner: {e}")
                _start_fastapi_thread()

        for _ in range(8):
            time.sleep(0.5)
            if is_service_alive(FASTAPI_URL):
                return True

        # If subprocess didn't start in time, initiate in-thread runner
        if not is_service_alive(FASTAPI_URL):
            _start_fastapi_thread()
            for _ in range(6):
                time.sleep(0.5)
                if is_service_alive(FASTAPI_URL):
                    return True

    return is_service_alive(FASTAPI_URL)


def _find_npm_for_node(node_bin):
    """Locates npm binary or npm-cli.js paired with a given node binary."""
    node_path = Path(node_bin)
    node_dir = node_path.parent
    candidates = [
        node_dir / ("npm.cmd" if os.name == "nt" else "npm"),
        node_dir.parent / "lib" / "node_modules" / "npm" / "bin" / "npm-cli.js",
    ]
    for cand in candidates:
        if cand.exists():
            return str(cand)
    return shutil.which("npm")


def _extract_node_tarball(tar_path, target_dir):
    """Extracts a Linux Node.js tarball while preserving symlinks (such as bin/npm)."""
    tar_exe = shutil.which("tar")
    if tar_exe:
        res = subprocess.run(
            [tar_exe, "-xzf", str(tar_path), "-C", str(target_dir), "--strip-components=1"],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if res.returncode == 0:
            return

    import tarfile
    with tarfile.open(str(tar_path), "r:gz") as tar:
        for member in tar.getmembers():
            parts = Path(member.name).parts
            if len(parts) <= 1:
                continue
            target = target_dir / Path(*parts[1:])
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.issym():
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.symlink(member.linkname, str(target))
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as src, open(target, "wb") as dst:
                    dst.write(src.read())
                if "bin" in parts or (member.mode & 0o111):
                    os.chmod(str(target), 0o755)


def resolve_node_and_npm():
    """Finds node and npm binaries, auto-bootstrapping standalone Node on Linux if absent."""
    global _last_bridge_error

    # 1. Check system PATH
    sys_node = shutil.which("node")
    if sys_node:
        return sys_node, _find_npm_for_node(sys_node)

    # 2. Check user home location (~/.node/bin/node)
    home_node = Path.home() / ".node" / "bin" / "node"
    if home_node.exists() and os.access(str(home_node), os.X_OK):
        return str(home_node), _find_npm_for_node(str(home_node))

    # 3. Check workspace runtime (.node_runtime)
    local_dir = BASE_DIR / ".node_runtime"
    local_node = local_dir / "bin" / "node"
    if local_node.exists() and os.access(str(local_node), os.X_OK):
        return str(local_node), _find_npm_for_node(str(local_node))

    # 4. On Linux (e.g. Render Python environment), download standalone Node.js
    if sys.platform.startswith("linux"):
        print(f"[ServiceManager] Node.js not detected. Bootstrapping standalone Node.js {NODE_BOOTSTRAP_VERSION}...")
        try:
            import urllib.request
            local_dir.mkdir(parents=True, exist_ok=True)
            tar_path = local_dir / "node.tar.gz"
            url = f"https://nodejs.org/dist/{NODE_BOOTSTRAP_VERSION}/node-{NODE_BOOTSTRAP_VERSION}-linux-x64.tar.gz"
            urllib.request.urlretrieve(url, str(tar_path))
            _extract_node_tarball(tar_path, local_dir)
            if tar_path.exists():
                tar_path.unlink()
            if local_node.exists():
                os.chmod(str(local_node), 0o755)
                npm_ref = _find_npm_for_node(str(local_node))
                print(f"[ServiceManager] Standalone Node.js ready: {local_node} (npm: {npm_ref})")
                return str(local_node), npm_ref
        except Exception as e:
            _last_bridge_error = f"Node.js bootstrap failed: {e}"
            print(f"[ServiceManager] {_last_bridge_error}")

    return None, None


def ensure_bridge_deps(node_bin, npm_path):
    """Installs npm dependencies inside whatsapp-bridge if missing."""
    global _last_bridge_error
    baileys_dir = BRIDGE_DIR / "node_modules" / "@whiskeysockets" / "baileys"
    if baileys_dir.exists():
        return True

    if not npm_path:
        _last_bridge_error = "Cannot install bridge dependencies: npm not found."
        print(f"[ServiceManager] {_last_bridge_error}")
        return False

    print("[ServiceManager] Installing WhatsApp Baileys bridge dependencies (npm install)...")
    env = os.environ.copy()
    if node_bin:
        node_dir = str(Path(node_bin).parent)
        sep = ";" if os.name == "nt" else ":"
        env["PATH"] = f"{node_dir}{sep}{env.get('PATH', '')}"

    if str(npm_path).endswith(".js"):
        cmd = [node_bin, str(npm_path), "install", "--omit=dev", "--no-audit", "--no-fund"]
    else:
        cmd = [str(npm_path), "install", "--omit=dev", "--no-audit", "--no-fund"]

    try:
        res = subprocess.run(
            cmd,
            cwd=str(BRIDGE_DIR),
            env=env,
            capture_output=True,
            text=True,
            timeout=180,
        )
        if res.returncode != 0:
            err_tail = (res.stderr or res.stdout or "").strip()[-400:]
            _last_bridge_error = f"npm install failed (exit {res.returncode}): {err_tail}"
            print(f"[ServiceManager] {_last_bridge_error}")
            return False
        return True
    except Exception as e:
        _last_bridge_error = f"Failed running npm install: {e}"
        print(f"[ServiceManager] {_last_bridge_error}")
        return False


def start_whatsapp_bridge():
    """Starts the Node.js WhatsApp bridge if not running."""
    global _bridge_proc, _last_bridge_error
    with _lock:
        if is_service_alive(BRIDGE_URL):
            _last_bridge_error = None
            return True

        node_bin, npm_bin = resolve_node_and_npm()
        if not node_bin:
            if not _last_bridge_error:
                _last_bridge_error = "Node.js runtime could not be resolved."
            print(f"[ServiceManager] {_last_bridge_error}")
            return False

        # Ensure dependencies exist
        if not ensure_bridge_deps(node_bin, npm_bin):
            return False

        if _bridge_proc is None or _bridge_proc.poll() is not None:
            cmd = [node_bin, "bridge.js"]
            bridge_env = os.environ.copy()
            node_dir = str(Path(node_bin).parent)
            sep = ";" if os.name == "nt" else ":"
            bridge_env["PATH"] = f"{node_dir}{sep}{bridge_env.get('PATH', '')}"

            LOGS_DIR.mkdir(parents=True, exist_ok=True)
            log_file = open(BRIDGE_LOG, "a", encoding="utf-8")

            kwargs = {
                "cwd": str(BRIDGE_DIR),
                "stdout": log_file,
                "stderr": log_file,
                "env": bridge_env,
            }
            if os.name == "nt":
                kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
            try:
                _bridge_proc = subprocess.Popen(cmd, **kwargs)
            except Exception as e:
                log_file.close()
                _last_bridge_error = f"Error starting WhatsApp bridge: {e}"
                print(f"[ServiceManager] {_last_bridge_error}")
                return False

        for _ in range(20):
            time.sleep(0.5)
            if is_service_alive(BRIDGE_URL):
                _last_bridge_error = None
                return True
            if _bridge_proc is not None and _bridge_proc.poll() is not None:
                tail = _read_bridge_log_tail(8)
                _last_bridge_error = f"Bridge exited with code {_bridge_proc.returncode}: {tail}"
                print(f"[ServiceManager] {_last_bridge_error}")
                return False

    if not is_service_alive(BRIDGE_URL):
        tail = _read_bridge_log_tail(8)
        _last_bridge_error = f"Bridge did not respond on port 8001. {tail}".strip()
        return False
    _last_bridge_error = None
    return True


def ensure_all_services_running():
    """Checks both services and starts them if necessary."""
    fastapi_ok = is_service_alive(FASTAPI_URL)
    if not fastapi_ok:
        fastapi_ok = start_fastapi_server()

    bridge_ok = is_service_alive(BRIDGE_URL)
    if not bridge_ok:
        bridge_ok = start_whatsapp_bridge()

    return fastapi_ok, bridge_ok
