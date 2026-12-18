# SPDX-License-Identifier: GPL-3.0-or-later
"""Claude Bridge: ponte local entre o Claude Code e o Blender.

Parte fixa da extensão: conexão TCP com o servidor da ponte (127.0.0.1), fila executada na thread
principal do Blender, trava de escrita (lista de arquivos liberados), diálogo Permitir/Negar e painel
na barra lateral (N > Claude). Os comandos ficam em handlers.py, enviados pelo servidor a cada conexão
(hot reload), então mudar um comando não exige reinstalar a extensão.
"""

import json
import os
import queue
import socket
import sys
import threading
import time
import traceback

import bpy

HOST = "127.0.0.1"
PORT = int(os.environ.get("BLENDER_BRIDGE_PORT", "47655"))
VERSION = "0.1.0"
ASK_TIMEOUT_S = 90

_inbox = queue.Queue()
_state = {
    "sock": None,
    "connected": False,
    "stop": False,
    "thread": None,
    "handlers": {},
    "handlers_error": None,
    "deferred": {},  # request_id -> (msg_id, created_at)
    "bridge_new": False,  # arquivo sem título criado pela ponte (liberado até ser trocado)
    "log": [],
}
_send_lock = threading.Lock()


# ---------------------------------------------------------------- utilidades
def _log(text):
    line = time.strftime("%H:%M:%S ") + str(text)
    _state["log"].append(line)
    del _state["log"][:-30]
    print("[Claude Bridge]", text)


def _send(msg):
    s = _state["sock"]
    if not s:
        return False
    data = (json.dumps(msg, ensure_ascii=False, default=str) + "\n").encode("utf-8")
    try:
        with _send_lock:
            s.sendall(data)
        return True
    except OSError:
        return False


def _allow_file():
    if os.environ.get("BLENDER_BRIDGE_ALLOW_FILE"):  # testes usam um arquivo próprio
        return os.environ["BLENDER_BRIDGE_ALLOW_FILE"]
    d = bpy.utils.user_resource("CONFIG", create=True)
    return os.path.join(d, "claude_bridge_allowed.json")


def allowed_list():
    try:
        with open(_allow_file(), "r", encoding="utf-8") as f:
            v = json.load(f)
        return v if isinstance(v, list) else []
    except (OSError, ValueError):
        return []


def _write_allowed(lst):
    with open(_allow_file(), "w", encoding="utf-8") as f:
        json.dump(sorted(set(lst)), f, indent=1)


def add_release(path):
    if path:
        lst = allowed_list()
        if path not in lst:
            lst.append(path)
            _write_allowed(lst)


def revoke(path):
    lst = [p for p in allowed_list() if p != path]
    _write_allowed(lst)


def current_path():
    return bpy.path.abspath(bpy.data.filepath) if bpy.data.filepath else ""


def is_released():
    p = current_path()
    if not p:
        return bool(_state["bridge_new"])
    return p in allowed_list()


def window_context(area_type="VIEW_3D"):
    """Contexto (window, area, region) para operadores que precisam de janela. None em modo sem interface."""
    wm = bpy.context.window_manager
    if not wm or not wm.windows:
        return None
    for win in wm.windows:
        for area in win.screen.areas:
            if area_type is None or area.type == area_type:
                region = next((r for r in area.regions if r.type == "WINDOW"), None)
                return {"window": win, "screen": win.screen, "area": area, "region": region}
    win = wm.windows[0]
    return {"window": win, "screen": win.screen}


class BridgeError(Exception):
    """Erro esperado (validação, trava, arquivo inexistente): volta ao Claude sem traceback."""


class Deferred:
    """Resposta que chega depois (ex.: diálogo Permitir). O handler devolve Deferred(request_id)."""

    def __init__(self, request_id):
        self.request_id = request_id


# ---------------------------------------------------------------- diálogo Permitir / Negar
_pending_ask = {}  # request_id -> {"path":..., "action":...}


def ask_release(action):
    """Abre o diálogo Permitir/Negar para o arquivo atual. Devolve Deferred (ou resultado imediato)."""
    p = current_path()
    if not p:
        return {"project": None, "released": False, "asked": False, "error": "arquivo sem título: salve antes de liberar"}
    if p in allowed_list():
        return {"project": p, "released": True, "asked": False}
    if bpy.app.background or window_context(None) is None:
        return {"project": p, "released": False, "asked": False, "error": "Blender sem interface: não há como perguntar"}
    rid = "ask%d" % int(time.time() * 1000)
    _pending_ask[rid] = {"path": p, "action": action}
    ctx = window_context(None)
    with bpy.context.temp_override(**ctx):
        bpy.ops.claude_bridge.confirm("INVOKE_DEFAULT", request_id=rid)
    return Deferred(rid)


def _resolve(rid, result):
    ent = _state["deferred"].pop(rid, None)
    if ent:
        _send({"type": "result", "id": ent[0], "ok": True, "result": result})


class CLAUDEBRIDGE_OT_confirm(bpy.types.Operator):
    bl_idname = "claude_bridge.confirm"
    bl_label = "Claude quer alterar este arquivo"
    bl_options = {"INTERNAL"}

    request_id: bpy.props.StringProperty()

    def invoke(self, context, event):
        return context.window_manager.invoke_props_dialog(self, width=520, confirm_text="Permitir", cancel_default=True)

    def draw(self, context):
        info = _pending_ask.get(self.request_id, {})
        col = self.layout.column()
        col.label(text="O Claude quer ALTERAR o arquivo:")
        col.label(text=info.get("path", "?"))
        col.label(text="Ação: %s" % info.get("action", "?"))
        col.separator()
        col.label(text="Permitir alterações neste arquivo (até revogar no painel N > Claude)?")

    def execute(self, context):
        info = _pending_ask.pop(self.request_id, None)
        if info:
            add_release(info["path"])
            _log("liberado: %s" % info["path"])
            _resolve(self.request_id, {"project": info["path"], "released": True, "asked": True})
        return {"FINISHED"}

    def cancel(self, context):
        info = _pending_ask.pop(self.request_id, None)
        if info:
            _resolve(self.request_id, {"project": info["path"], "released": False, "asked": True})


# ---------------------------------------------------------------- handlers (hot reload)
class Bridge:
    """API que a extensão oferece aos handlers (handlers.py)."""

    Deferred = Deferred
    Error = BridgeError
    version = VERSION

    def __init__(self):
        self.log = _log
        self.allowed_list = allowed_list
        self.add_release = add_release
        self.revoke = revoke
        self.current_path = current_path
        self.is_released = is_released
        self.ask_release = ask_release
        self.window_context = window_context

    @property
    def bridge_new(self):
        return _state["bridge_new"]

    @bridge_new.setter
    def bridge_new(self, v):
        _state["bridge_new"] = bool(v)

    @property
    def background(self):
        return bool(bpy.app.background)


BRIDGE = Bridge()


def _load_handlers(source):
    ns = {"__name__": "claude_bridge_handlers", "bpy": bpy, "BRIDGE": BRIDGE}
    try:
        exec(compile(source, "handlers.py", "exec"), ns)
        handlers = ns["make_handlers"](BRIDGE)
        _state["handlers"] = handlers
        _state["handlers_error"] = None
        _log("handlers carregados (%d comandos)" % len(handlers))
        _send({"type": "handlers_loaded", "count": len(handlers)})
    except Exception as e:  # noqa: BLE001
        _state["handlers_error"] = "%s: %s" % (type(e).__name__, e)
        _log("ERRO ao carregar handlers: %s" % _state["handlers_error"])
        _send({"type": "handlers_loaded", "count": len(_state["handlers"]), "error": _state["handlers_error"]})


def _dispatch(msg):
    mid, cmd, args = msg.get("id"), msg.get("cmd"), msg.get("args") or {}
    fn = _state["handlers"].get(cmd)
    if cmd == "quit" and bpy.app.background:
        _state["stop"] = True
        return _send({"type": "result", "id": mid, "ok": True, "result": {"quit": True}})
    if cmd == "ping":
        return _send({"type": "result", "id": mid, "ok": True, "result": {"pong": True, "version": VERSION}})
    if not fn:
        err = "comando desconhecido: %s" % cmd
        if _state["handlers_error"]:
            err += " (handlers com erro: %s)" % _state["handlers_error"]
        return _send({"type": "result", "id": mid, "ok": False, "error": err})
    try:
        res = fn(args)
        if isinstance(res, Deferred):
            _state["deferred"][res.request_id] = (mid, time.time())
            return
        _send({"type": "result", "id": mid, "ok": True, "result": res})
    except BridgeError as e:
        _send({"type": "result", "id": mid, "ok": False, "error": str(e)})
    except Exception as e:  # noqa: BLE001
        tb = traceback.format_exc(limit=6)
        _send({"type": "result", "id": mid, "ok": False, "error": "%s: %s\n%s" % (type(e).__name__, e, tb)})


def process_inbox(max_items=1):
    """Executa mensagens pendentes na thread principal. Devolve quantas processou."""
    n = 0
    while n < max_items:
        try:
            msg = _inbox.get_nowait()
        except queue.Empty:
            break
        n += 1
        t = msg.get("type")
        if t == "load_handlers":
            _load_handlers(msg.get("source", ""))
        elif t == "call":
            _dispatch(msg)
    # pedidos de liberação esquecidos: nega (o diálogo pode continuar aberto; se Permitir depois, só libera)
    now = time.time()
    for rid, (mid, at) in list(_state["deferred"].items()):
        if now - at > ASK_TIMEOUT_S:
            info = _pending_ask.get(rid, {})
            _resolve(rid, {"project": info.get("path"), "released": False, "asked": True, "timeout": True})
    return n


def _timer():
    if _state["stop"]:
        return None
    process_inbox(max_items=1)
    return 0.05


# ---------------------------------------------------------------- conexão (thread)
def _net_loop():
    while not _state["stop"]:
        try:
            s = socket.create_connection((HOST, PORT), timeout=3)
            s.settimeout(None)
            _state["sock"] = s
            _state["connected"] = True
            _send({
                "type": "hello", "role": "app", "app": "blender",
                "version": bpy.app.version_string, "plugin": VERSION, "background": bool(bpy.app.background),
            })
            _log("conectado em %s:%d" % (HOST, PORT))
            buf = b""
            while not _state["stop"]:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if line.strip():
                        try:
                            _inbox.put(json.loads(line.decode("utf-8")))
                        except ValueError:
                            pass
        except OSError:
            pass
        if _state["connected"]:
            _log("desconectado")
        _state["connected"] = False
        _state["sock"] = None
        for _ in range(30):
            if _state["stop"]:
                break
            time.sleep(0.1)


def start():
    if _state["thread"] and _state["thread"].is_alive():
        return
    _state["stop"] = False
    th = threading.Thread(target=_net_loop, name="claude_bridge_net", daemon=True)
    _state["thread"] = th
    th.start()
    if not bpy.app.background and not bpy.app.timers.is_registered(_timer):
        bpy.app.timers.register(_timer, first_interval=0.5, persistent=True)


def stop():
    _state["stop"] = True
    s = _state["sock"]
    if s:
        try:
            s.shutdown(socket.SHUT_RDWR)
            s.close()
        except OSError:
            pass
    if bpy.app.timers.is_registered(_timer):
        bpy.app.timers.unregister(_timer)


def run_background(until_stop=True):
    """Modo sem interface (blender -b --python ...): processa a fila num laço até o comando 'quit'."""
    start()
    while not _state["stop"]:
        if not process_inbox(max_items=5):
            time.sleep(0.02)
    time.sleep(0.2)


@bpy.app.handlers.persistent
def _on_load_post(*_args):
    _state["bridge_new"] = False


# ---------------------------------------------------------------- painel (N > Claude)
class CLAUDEBRIDGE_OT_release_current(bpy.types.Operator):
    bl_idname = "claude_bridge.release_current"
    bl_label = "Liberar arquivo atual"
    bl_description = "Permite que o Claude altere o arquivo .blend aberto (até revogar)"

    def execute(self, context):
        p = current_path()
        if not p:
            self.report({"WARNING"}, "Salve o arquivo antes de liberar")
            return {"CANCELLED"}
        add_release(p)
        return {"FINISHED"}


class CLAUDEBRIDGE_OT_revoke(bpy.types.Operator):
    bl_idname = "claude_bridge.revoke"
    bl_label = "Revogar"
    bl_options = {"INTERNAL"}
    path: bpy.props.StringProperty()

    def execute(self, context):
        revoke(self.path)
        return {"FINISHED"}


class CLAUDEBRIDGE_OT_reconnect(bpy.types.Operator):
    bl_idname = "claude_bridge.reconnect"
    bl_label = "Reconectar"

    def execute(self, context):
        stop()
        time.sleep(0.2)
        start()
        return {"FINISHED"}


class CLAUDEBRIDGE_PT_panel(bpy.types.Panel):
    bl_label = "Claude Bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Claude"

    def draw(self, context):
        lay = self.layout
        ok = _state["connected"]
        lay.label(text=("Conectado" if ok else "Desconectado") + " (porta %d)" % PORT, icon="LINKED" if ok else "UNLINKED")
        if _state["handlers_error"]:
            lay.label(text="Handlers com erro", icon="ERROR")
        lay.operator("claude_bridge.reconnect", icon="FILE_REFRESH")
        box = lay.box()
        p = current_path()
        box.label(text="Arquivo atual: " + (os.path.basename(p) if p else "(sem título)"))
        box.label(text="Liberado para o Claude" if is_released() else "Não liberado", icon="UNLOCKED" if is_released() else "LOCKED")
        box.operator("claude_bridge.release_current", icon="UNLOCKED")
        lst = allowed_list()
        if lst:
            col = lay.column(align=True)
            col.label(text="Liberados:")
            for path in lst[-12:]:
                row = col.row(align=True)
                row.label(text=os.path.basename(path))
                row.operator("claude_bridge.revoke", text="", icon="X").path = path


_classes = (
    CLAUDEBRIDGE_OT_confirm,
    CLAUDEBRIDGE_OT_release_current,
    CLAUDEBRIDGE_OT_revoke,
    CLAUDEBRIDGE_OT_reconnect,
    CLAUDEBRIDGE_PT_panel,
)


def register():
    for c in _classes:
        bpy.utils.register_class(c)
    if _on_load_post not in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.append(_on_load_post)
    if not bpy.app.background:
        start()


def unregister():
    stop()
    if _on_load_post in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.remove(_on_load_post)
    for c in reversed(_classes):
        bpy.utils.unregister_class(c)
