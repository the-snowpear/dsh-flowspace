"""FlowSpace managed Python pack runner: UTF-8 JSON-RPC over stdin/stdout."""
import os
import sys
import json
import uuid
import asyncio
import inspect
import importlib.util
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

# Keep a private protocol descriptor before authored modules can print.
_protocol = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1, newline="\n")
os.dup2(2, 1)
sys.stdout = sys.stderr
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
_write_lock = threading.Lock()
_pending_lock = threading.Lock()
_pending = {}
_handle_lock = threading.Lock()
_handles = {}
_calls = {}
_sessions = {}
_pack_id = None
_process_id = None
_definitions = {}
_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="flowspace-call")



_memory_job = None


def apply_memory_limit(limit_mb):
    """Apply the manifest memory budget to this managed process before loading pack code."""
    global _memory_job
    limit_bytes = int(limit_mb) * 1024 * 1024
    if limit_bytes <= 0:
        raise RuntimeError("Python memory limit must be positive")
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        class BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]
        class IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                         "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]
        class ExtendedLimits(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters),
                        ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel.CreateJobObjectW.restype = wintypes.HANDLE
        kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel.SetInformationJobObject.restype = wintypes.BOOL
        kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.CreateJobObjectW(None, None)
        if not handle:
            raise OSError(ctypes.get_last_error(), "Cannot create Python memory job")
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x100  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
        limits.ProcessMemoryLimit = limit_bytes
        if not kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.get_last_error()
            kernel.CloseHandle(handle)
            raise OSError(error, "Cannot configure Python memory limit")
        if not kernel.AssignProcessToJobObject(handle, kernel.GetCurrentProcess()):
            error = ctypes.get_last_error()
            kernel.CloseHandle(handle)
            raise OSError(error, "Cannot apply Python memory limit to native managed process")
        _memory_job = handle
    else:
        import resource
        _, hard = resource.getrlimit(resource.RLIMIT_AS)
        ceiling = limit_bytes if hard == resource.RLIM_INFINITY else min(limit_bytes, hard)
        resource.setrlimit(resource.RLIMIT_AS, (ceiling, ceiling))


def emit(value):
    encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    with _write_lock:
        _protocol.write(encoded + "\n")
        _protocol.flush()


class Signal:
    def __init__(self):
        self._cancelled = threading.Event()
        self.reason = None

    @property
    def aborted(self):
        return self._cancelled.is_set()

    def cancel(self, reason="Call cancelled"):
        self.reason = reason
        self._cancelled.set()

    def throw_if_aborted(self):
        if self.aborted:
            raise RuntimeError(self.reason or "Call cancelled")

    throwIfAborted = throw_if_aborted


def rpc(method, params, signal):
    signal.throw_if_aborted()
    rpc_id = "python-" + uuid.uuid4().hex
    item = {"ready": threading.Event(), "result": None, "error": None}
    with _pending_lock:
        _pending[rpc_id] = item
    try:
        emit({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params})
        while not item["ready"].wait(0.05):
            signal.throw_if_aborted()
        if item["error"] is not None:
            error = item["error"]
            raise RuntimeError(error.get("message", str(error)) if isinstance(error, dict) else str(error))
        return item["result"]
    finally:
        with _pending_lock:
            _pending.pop(rpc_id, None)


class CapabilityNamespace:
    def __init__(self, context, prefix):
        self.context = context
        self.prefix = prefix

    def invoke(self, method, **params):
        return self.context._request(self.prefix + "." + method, params)


class State(CapabilityNamespace):
    def get(self, scope, key):
        return self.invoke("get", scope=scope, key=key)

    def put(self, scope, key, value):
        return self.invoke("put", scope=scope, key=key, value=value)

    def delete(self, scope, key):
        return self.invoke("delete", scope=scope, key=key)


class Variables(CapabilityNamespace):
    def get(self, name):
        return self.invoke("get", name=name)

    def set(self, name, value, operation=None):
        return self.invoke("set", name=name, value=value, **({"operation": operation} if operation else {}))


class Files(CapabilityNamespace):
    def read(self, locator_or_path, options=None):
        return self.invoke("read", locatorOrPath=locator_or_path, **(options or {}))

    def write(self, locator_or_path, content, options=None):
        return self.invoke("write", locatorOrPath=locator_or_path, content=content, **(options or {}))

    def open_read_path(self, locator_or_path):
        return self.invoke("openReadPath", locatorOrPath=locator_or_path)

    openReadPath = open_read_path


class Http(CapabilityNamespace):
    def fetch(self, url, options=None, **kwargs):
        return self.invoke("fetch", url=url, **(options or {}), **kwargs)


class Connections(CapabilityNamespace):
    def fetch(self, connection_key, options=None, **kwargs):
        values = {**(options or {}), **kwargs}
        values["pathOrUrl"] = values.get("path", values.get("url", values.get("pathOrUrl")))
        return self.invoke("fetch", connectionKey=connection_key, **values)


class Llm(CapabilityNamespace):
    def complete(self, request=None, **kwargs):
        return self.invoke("complete", **(request or {}), **kwargs)


class Messages(CapabilityNamespace):
    def peers(self):
        return self.invoke("peers")

    def send(self, request=None, **kwargs):
        return self.invoke("send", **(request or {}), **kwargs)

    def set_availability(self, availability):
        return self.invoke("setAvailability", availability=availability)

    setAvailability = set_availability


class Handles:
    def __init__(self, context):
        self.context = context

    def register(self, custom_type, value, summary=None):
        if not self.context.run_id:
            raise RuntimeError("Handles require a running workflow")
        result = self.context._request("ctx.handles.register", {
            "runId": self.context.run_id, "customType": custom_type,
            **({"summary": summary} if summary else {}),
        })
        handle_id = result["handleId"]
        token = {"kind": "handle", "handleId": handle_id, "customType": custom_type,
                 **({"summary": summary} if summary else {})}
        with _handle_lock:
            _handles[handle_id] = {"value": value, "customType": custom_type,
                                   "packId": _pack_id, "processId": _process_id, "runId": self.context.run_id}
        return token

    def get(self, token):
        with _handle_lock:
            record = _handles.get(token.get("handleId")) if isinstance(token, dict) else None
        if not record or token.get("kind") != "handle" or token.get("customType") != record["customType"]:
            raise RuntimeError("Handle is unknown, released, or has another type")
        if record["packId"] != _pack_id or record["processId"] != _process_id:
            raise RuntimeError("Handle belongs to a different pack process")
        if self.context.run_id and record["runId"] != self.context.run_id:
            raise RuntimeError("Handle belongs to a different run")
        return record["value"]


class PackContext:
    def __init__(self, request, signal, session_token=None):
        self.call_id = request.get("callId")
        self.run_id = request.get("runId")
        self.session_token = session_token
        self.signal = signal
        self.state = State(self, "ctx.state")
        self.vars = Variables(self, "ctx.vars")
        self.files = Files(self, "ctx.files")
        self.http = Http(self, "ctx.http")
        self.connection = Connections(self, "ctx.connection")
        self.llm = Llm(self, "ctx.llm")
        self.messages = Messages(self, "ctx.messages")
        self.handles = Handles(self)

    def _request(self, method, params):
        identity = {"sessionToken": self.session_token} if self.session_token else {"callId": self.call_id}
        return rpc(method, {**params, **identity}, self.signal)

    def log(self, level, message):
        return self._request("ctx.log", {"level": level, "message": str(message)})

    def progress(self, ratio, detail=None):
        return self._request("ctx.progress", {"ratio": ratio, **({"detail": detail} if detail is not None else {})})


def call_handler(handler, request, context):
    result = handler(request, context)
    return asyncio.run(result) if inspect.isawaitable(result) else result


def dispose_handle(handle_id):
    with _handle_lock:
        record = _handles.pop(handle_id, None)
    if record:
        value = record["value"]
        close = getattr(value, "dispose", None) or getattr(value, "close", None)
        if callable(close):
            result = close()
            if inspect.isawaitable(result):
                asyncio.run(result)
    return {"ok": True}


def dispatch(method, params):
    global _pack_id, _process_id, _definitions
    if method == "pack.init":
        _pack_id = params["packId"]
        _process_id = params["processId"]
        apply_memory_limit(params.get("memoryLimitMb", 256))
        directory = os.path.realpath(params["packDir"])
        entry = os.path.realpath(os.path.join(directory, params["entry"]))
        if os.path.commonpath([directory, entry]) != directory:
            raise RuntimeError("Python entry escapes its staged pack directory")
        # Keep standard and installed libraries ahead of authored modules.
        sys.path.append(directory)
        spec = importlib.util.spec_from_file_location("_flowspace_pack_" + uuid.uuid4().hex, entry)
        if spec is None or spec.loader is None:
            raise RuntimeError("Cannot load Python pack entry")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _definitions = getattr(module, "NODES", None)
        if not isinstance(_definitions, dict):
            raise RuntimeError("Python packs must expose a NODES mapping")
        faces = {}
        for name, definition in _definitions.items():
            if inspect.isclass(definition):
                definition = definition()
                _definitions[name] = definition
            faces[name] = [face for face in ("run", "tool", "read", "check", "poll", "webhook", "manual", "sample", "options", "actions", "message", "migrate")
                           if callable(definition.get(face) if isinstance(definition, dict) else getattr(definition, face, None))]
        return {"ok": True, "facesByNode": faces}
    if method == "handle.dispose":
        return dispose_handle(params["handleId"])
    if method == "pack.shutdown":
        for token, state in list(_sessions.items()):
            state["signal"].cancel("Pack shutdown")
        for call in list(_calls.values()):
            call.cancel("Pack shutdown")
        for handle_id in list(_handles):
            dispose_handle(handle_id)
        return {"ok": True}
    session = _sessions.get(params.get("sessionToken")) if method == "message.close" else None
    definition = session["definition"] if session else _definitions.get(params.get("flowType"))
    if definition is None and method == "message.close":
        return {"ok": True}
    if definition is None:
        raise RuntimeError("Unknown Python node type: " + str(params.get("flowType")))
    if method == "message.open":
        token = params["sessionToken"]
        signal = Signal()
        context = PackContext(params, signal, token)
        _sessions[token] = {"signal": signal, "definition": definition, "request": params, "context": context}
        handler = definition.get("messageOpen") if isinstance(definition, dict) else getattr(definition, "message_open", None) or getattr(definition, "messageOpen", None)
        if callable(handler):
            call_handler(handler, params, context)
        return {"ok": True}
    if method == "message.close":
        token = params["sessionToken"]
        state = _sessions.pop(token, None)
        if state:
            handler = definition.get("messageClose") if isinstance(definition, dict) else getattr(definition, "message_close", None) or getattr(definition, "messageClose", None)
            if callable(handler):
                call_handler(handler, params, state["context"])
            state["signal"].cancel("Message session closed")
        return {"ok": True}
    face = method.removeprefix("node.")
    if face == "action":
        face = "actions"
    handler = definition.get(face) if isinstance(definition, dict) else getattr(definition, face, None)
    if not callable(handler):
        raise RuntimeError("Python node face is not implemented: " + face)
    call_id = params.get("callId", uuid.uuid4().hex)
    signal = Signal()
    _calls[call_id] = signal
    try:
        context = PackContext(params, signal)
        if face == "read":
            del context.handles
        if face == "migrate":
            result = handler(params)
            return asyncio.run(result) if inspect.isawaitable(result) else result
        result = call_handler(handler, params, context)
        if face == "run" and inspect.isasyncgen(result):
            async def consume():
                last = None
                async for part in result:
                    signal.throw_if_aborted()
                    if part is not None:
                        last = part
                        context._request("ctx.yield", {"result": part})
                return last
            return asyncio.run(consume())
        return result
    finally:
        _calls.pop(call_id, None)


def handle_request(message):
    request_id = message.get("id")
    method = message["method"]
    try:
        result = dispatch(method, message.get("params") or {})
        if request_id is not None:
            emit({"jsonrpc": "2.0", "id": request_id, "result": result})
    except BaseException as error:
        if request_id is not None:
            emit({"jsonrpc": "2.0", "id": request_id,
                  "error": {"code": -32000, "message": type(error).__name__ + ": " + str(error)}})


def main():
    # Dedicated reader remains responsive while handlers synchronously await Host capabilities.
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if "method" not in message:
            with _pending_lock:
                item = _pending.get(message.get("id"))
            if item:
                item["result"] = message.get("result")
                item["error"] = message.get("error")
                item["ready"].set()
            continue
        if message["method"] == "call.cancel":
            signal = _calls.get((message.get("params") or {}).get("callId"))
            if signal:
                signal.cancel()
            if "id" in message:
                emit({"jsonrpc": "2.0", "id": message["id"], "result": {"ok": True}})
            continue
        _pool.submit(handle_request, message)
    for signal in list(_calls.values()):
        signal.cancel("Host pipe closed")
    for state in list(_sessions.values()):
        state["signal"].cancel("Host pipe closed")
    _pool.shutdown(wait=True)


if __name__ == "__main__":
    main()
