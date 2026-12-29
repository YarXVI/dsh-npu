"""AMD OGA hybrid 本机服务；设备分工由原始 AMD 模型图决定，不改写 provider。"""
import argparse
import contextlib
import importlib
import importlib.metadata
import ipaddress
import json
import math
import os
from pathlib import Path
import select
import socket
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 2 * 1024 * 1024
READ_TIMEOUT = 15
GENERATION_TIMEOUT = 180
AMD_PACKAGE = "onnxruntime-genai-directml-ryzenai"
VERSION_NOTE = "请使用配套 AMD SDK / OGA wheel / hybrid 模型包；Ryzen AI 1.8 对应 Python 3.12、AMD OGA 0.14.0 和 1.8 模型，不可用普通 onnxruntime-genai 替代。"
DLL_NAMES = {"onnx_custom_ops.dll", "onnxruntime_providers_ryzenai.dll"}


class ApiError(Exception):
    def __init__(self, message, status=400, code="invalid_request_error"):
        super().__init__(message)
        self.status = status
        self.code = code


def local_path(raw):
    text = str(raw)
    if not text or any(ord(c) < 32 or ord(c) == 127 for c in text) or text.startswith(("\\\\", "//")):
        raise ValueError("必须使用不含控制字符的本机路径，拒绝 UNC")
    candidate = Path(text)
    if not candidate.is_absolute():
        raise ValueError("必须使用绝对路径")
    result = candidate.resolve(strict=True)
    if str(result).startswith(("\\\\", "//")):
        raise ValueError("真实路径不能指向 UNC")
    return result


def model_file(root, relative):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute() or ":" in relative or "\\" in relative:
        raise ValueError("模型文件必须是模型目录内的相对路径")
    result = local_path(root / relative)
    if not result.is_relative_to(root) or not result.is_file():
        raise ValueError("模型文件或符号链接越过模型目录")
    return result


def read_json(file):
    if file.stat().st_size > MAX_BODY:
        raise ValueError("模型 JSON 文件超过 2MB")
    return json.loads(file.read_text(encoding="utf-8"))


def inspect_model(model_dir):
    root = local_path(model_dir)
    if not root.is_dir():
        raise ValueError("模型路径不是目录")
    config = read_json(model_file(root, "genai_config.json"))
    model = config.get("model", {})
    session = model.get("decoder", {}).get("session_options", {})
    providers = session.get("provider_options", [])
    if not isinstance(providers, list):
        raise ValueError("provider_options 必须为数组")
    ryzen = next((p["RyzenAI"] for p in providers if isinstance(p, dict)
                  and isinstance(p.get("RyzenAI"), dict)
                  and any(k.startswith("hybrid_opt_") for k in p["RyzenAI"])), None)
    legacy = (session.get("custom_ops_library") == "onnx_custom_ops.dll"
              and session.get("custom_allocator") == "shared_d3d_xrt"
              and session.get("config_entries", {}).get("hybrid_opt_max_seq_length"))
    if ryzen is None and not legacy:
        raise ValueError("不是 AMD hybrid 模型：纯 CPU、DirectML 或 NPU 配置不能作为 NPU prefill + iGPU decode")
    opts = ryzen if ryzen is not None else session["config_entries"]
    limits = [model.get("context_length"), opts.get("hybrid_opt_max_seq_length")]
    for limit in limits:
        if isinstance(limit, bool) or not str(limit).isdigit() or int(limit) < 2:
            raise ValueError("缺少有效的 context_length 或 hybrid_opt_max_seq_length")
    model_file(root, model["decoder"].get("filename"))
    external = opts.get("external_data_file") or session.get("external_data_file")
    if external:
        model_file(root, external)
    return {"root": root, "config": config, "modelId": root.name,
            "contextWindow": min(int(v) for v in limits),
            "configFormat": "ryzenai-provider" if ryzen is not None else "legacy-custom-ops"}


def load_template(root):
    if (root / "chat_template.jinja").exists():
        file = model_file(root, "chat_template.jinja")
        if file.stat().st_size > MAX_BODY:
            raise ValueError("聊天模板超过 2MB")
        template = file.read_text(encoding="utf-8")
    elif (root / "tokenizer_config.json").exists():
        template = read_json(model_file(root, "tokenizer_config.json")).get("chat_template")
        if isinstance(template, dict):
            template = template.get("default")
        elif isinstance(template, list):
            template = next((t.get("template") for t in template if isinstance(t, dict) and t.get("name") == "default"), None)
    else:
        template = None
    if not isinstance(template, str) or not template.strip():
        raise ApiError("模型未提供默认 chat_template；请使用配套模型包，不会猜测或手拼聊天模板", 501, "unsupported_chat_template")
    return template


def check_runtime(model_dir):
    info = inspect_model(model_dir)
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError(f"当前 Python {sys.version_info.major}.{sys.version_info.minor} 不属于已核验的 AMD OGA Python 3.12 环境。{VERSION_NOTE}")
    try:
        distribution = importlib.metadata.distribution(AMD_PACKAGE)
    except importlib.metadata.PackageNotFoundError as error:
        raise RuntimeError(f"未安装 AMD 专用 {AMD_PACKAGE}。{VERSION_NOTE}") from error
    roots = []
    sdk = os.environ.get("RYZEN_AI_INSTALLATION_PATH")
    if sdk:
        root = local_path(sdk)
        roots.extend([root / "deployment", root / "LLM" / "lib"])
    files = distribution.files or []
    dlls = [Path(distribution.locate_file(f)).resolve() for f in files if Path(str(f)).name.lower() in DLL_NAMES]
    for root in roots:
        if root.is_dir():
            dlls.extend(root / name for name in DLL_NAMES)
    dlls = [p for p in dlls if p.is_file()]
    if not dlls:
        raise RuntimeError("未找到 AMD hybrid DLL（onnx_custom_ops.dll / onnxruntime_providers_ryzenai.dll）；请核对 SDK 与 AMD wheel。")
    handles = []
    if hasattr(os, "add_dll_directory"):
        for parent in dict.fromkeys(p.parent for p in dlls):
            handles.append(os.add_dll_directory(str(parent)))
    try:
        og = importlib.import_module("onnxruntime_genai")
        module = Path(og.__file__).resolve()
        owned = {Path(distribution.locate_file(f)).resolve() for f in files if str(f).replace("\\", "/").startswith("onnxruntime_genai/")}
        if module not in owned:
            raise RuntimeError("导入的 onnxruntime_genai 不属于已安装的 AMD wheel，拒绝通用包或同名模块冒充")
        for name in ("Model", "Tokenizer", "GeneratorParams", "Generator"):
            if not hasattr(og, name):
                raise RuntimeError(f"AMD OGA API 缺少 {name}；{VERSION_NOTE}")
    except Exception:
        for handle in handles:
            handle.close()
        raise
    # DLL 搜索句柄必须保持存活直到 native 模型被释放。
    info.update({"og": og, "dllHandles": handles, "version": distribution.version,
                 "dlls": [str(p) for p in dlls]})
    return info


class Runtime:
    def __init__(self, info):
        self.info = info
        self.og = info["og"]
        self.lock = threading.Lock()
        self.ready = False
        self.model = self.og.Model(str(info["root"]))
        device = getattr(self.model, "device_type", "")
        device = device() if callable(device) else device
        self.device = str(device).lower()
        if not self.device or self.device == "cpu":
            raise RuntimeError("AMD OGA 模型未确认使用非 CPU 设备，拒绝宣称 hybrid 已就绪")
        self.tokenizer = self.og.Tokenizer(self.model)
        self.ready = True

    def status(self):
        return {"ready": self.ready, "loaded": self.ready, "backend": "amd-hybrid", "mode": "oga-hybrid",
                "model": self.info["modelId"], "contextWindow": self.info["contextWindow"],
                "device": self.device, "version": self.info.get("version", ""),
                "hardwareVerified": False,
                "verification": "模型已加载；设备分工由 AMD hybrid 模型图声明，未进行 NPU/iGPU 性能计数器实测。"}

    def prepare(self, body, chat):
        if not isinstance(body, dict):
            raise ApiError("请求必须为 JSON 对象")
        allowed = {"model", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p", "n", "user", "messages" if chat else "prompt"}
        unsupported = set(body) - allowed
        if unsupported:
            raise ApiError(f"尚未实现的参数：{', '.join(sorted(unsupported))}", 501, "unsupported_parameter")
        if body.get("model") != self.info["modelId"]:
            raise ApiError("model 必须严格匹配 /v1/models 返回的模型 ID", 404, "model_not_found")
        if type(body.get("n", 1)) is not int or body.get("n", 1) != 1:
            raise ApiError("仅支持 n=1")
        if type(body.get("stream", False)) is not bool:
            raise ApiError("stream 必须为布尔值")
        stream_options = body.get("stream_options", {})
        if not isinstance(stream_options, dict) or set(stream_options) - {"include_usage"} or type(stream_options.get("include_usage", False)) is not bool:
            raise ApiError("stream_options 仅支持 include_usage 布尔值")
        if "stream_options" in body and not body.get("stream", False):
            raise ApiError("stream_options 仅适用于流式请求")
        temperature = body.get("temperature", 1.0)
        top_p = body.get("top_p", 1.0)
        for name, value, low, high in (("temperature", temperature, 0, 2), ("top_p", top_p, 0, 1)):
            if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high or (name == "top_p" and value == 0):
                raise ApiError(f"{name} 超出有效范围")
        if "max_tokens" in body and "max_completion_tokens" in body:
            raise ApiError("max_tokens 与 max_completion_tokens 不能同时提供")
        requested = body.get("max_tokens", body.get("max_completion_tokens"))
        if requested is not None and (type(requested) is not int or requested < 1):
            raise ApiError("max_tokens 必须为正整数")
        if chat:
            messages = body.get("messages")
            if not isinstance(messages, list) or not messages:
                raise ApiError("messages 必须为非空数组")
            for message in messages:
                if not isinstance(message, dict) or set(message) - {"role", "content"}:
                    raise ApiError("消息仅支持 role 和纯文本 content；tools/images 等尚未实现", 501)
                if message.get("role") not in ("system", "user", "assistant") or not isinstance(message.get("content"), str):
                    raise ApiError("仅支持 system/user/assistant 纯文本消息；tools/images 尚未实现", 501)
            apply = getattr(self.tokenizer, "apply_chat_template", None)
            if not callable(apply):
                raise ApiError(f"当前 AMD OGA 缺少 tokenizer.apply_chat_template。{VERSION_NOTE}", 501, "unsupported_chat_template")
            template = load_template(self.info["root"])
            try:
                prompt = apply(template, json.dumps(messages, ensure_ascii=False), tools=None, add_generation_prompt=True)
            except (TypeError, RuntimeError, ValueError) as error:
                raise ApiError(f"AMD OGA 聊天模板 API/模型包不兼容：{error}。{VERSION_NOTE}", 501, "unsupported_chat_template") from error
        else:
            prompt = body.get("prompt")
            if not isinstance(prompt, str) or not prompt:
                raise ApiError("prompt 必须为非空字符串，不支持批量或 token 数组")
        tokens = self.tokenizer.encode(prompt)
        count = len(tokens)
        available = self.info["contextWindow"] - count
        if count < 1 or available < 1:
            raise ApiError("输入为空或已占满模型上下文", 400, "context_length_exceeded")
        maximum = requested if requested is not None else min(256, available)
        if maximum > available:
            raise ApiError(f"输入 {count} + 输出 {maximum} 超过上下文 {self.info['contextWindow']}", 400, "context_length_exceeded")
        params = self.og.GeneratorParams(self.model)
        options = {"max_length": count + maximum, "do_sample": temperature > 0, "num_beams": 1, "num_return_sequences": 1}
        if temperature > 0:
            options.update(temperature=temperature, top_p=top_p)
        params.set_search_options(**options)
        generator = self.og.Generator(self.model, params)
        try:
            generator.append_tokens(tokens)
            stream = self.tokenizer.create_stream()
        except Exception:
            close = getattr(generator, "close", None)
            if callable(close):
                close()
            raise
        return {"generator": generator, "params": params, "decoder": stream, "promptTokens": count,
                "maxTokens": maximum, "includeUsage": stream_options.get("include_usage", False)}


class OgaHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, address, runtime):
        host, _ = address
        if not ipaddress.ip_address(host).is_loopback:
            raise ValueError("OGA 服务只能绑定回环地址")
        if ":" in host:
            self.address_family = socket.AF_INET6
        self.runtime = runtime
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "AMD-OGA"

    def setup(self):
        super().setup()
        self.connection.settimeout(READ_TIMEOUT)
        self.started = False
        self.is_sse = False

    def log_message(self, _format, *_args):
        pass

    def json_response(self, status, value):
        data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.started = True
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def error_response(self, error):
        value = {"error": {"message": str(error), "type": error.code, "code": error.code}}
        if self.is_sse:
            self.event(value)
        elif not self.started:
            self.json_response(error.status, value)

    def event(self, value):
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, allow_nan=False)
        self.wfile.write(f"data: {text}\n\n".encode("utf-8"))
        self.wfile.flush()

    def do_GET(self):
        try:
            runtime = self.server.runtime
            req_path = self.path.split("?", 1)[0]
            if req_path == "/health":
                self.json_response(200 if runtime.ready else 503, runtime.status())
            elif req_path == "/v1/models":
                if not runtime.ready:
                    raise ApiError("模型尚未加载", 503, "model_not_ready")
                self.json_response(200, {"object": "list", "backend": "amd-hybrid", "mode": "oga-hybrid", "data": [{
                    "id": runtime.info["modelId"], "object": "model", "created": 0, "owned_by": "amd-oga",
                    "context_window": runtime.info["contextWindow"]}]})
            else:
                raise ApiError("未知接口", 404)
        except ApiError as error:
            self.error_response(error)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True

    def read_body(self):
        if self.headers.get("Origin"):
            raise ApiError("OGA 内部服务不接受浏览器跨域调用，请通过宿主代理", 403)
        if self.headers.get("Transfer-Encoding"):
            raise ApiError("不支持 Transfer-Encoding 请求体", 400)
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not (lengths[0].isascii() and lengths[0].isdigit()):
            raise ApiError("必须提供唯一有效的 Content-Length", 411)
        length = int(lengths[0])
        if length > MAX_BODY:
            raise ApiError("请求体不得超过 2MB", 413)
        if self.headers.get_content_type() != "application/json":
            raise ApiError("Content-Type 必须为 application/json", 415)
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise ApiError("请求体不完整")
        try:
            return json.loads(raw, parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
        except (ValueError, UnicodeDecodeError, RecursionError) as error:
            raise ApiError("请求体不是有效的 JSON") from error

    def disconnected(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            if not readable:
                return False
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def do_POST(self):
        runtime = self.server.runtime
        acquired = False
        prepared = None
        generator = None
        try:
            req_path = self.path.split("?", 1)[0]
            if req_path not in ("/v1/chat/completions", "/v1/completions"):
                raise ApiError("尚未实现此接口（包括 embeddings）", 501, "unsupported_endpoint")
            body = self.read_body()
            if not runtime.ready:
                raise ApiError("模型尚未加载", 503, "model_not_ready")
            acquired = runtime.lock.acquire(blocking=False)
            if not acquired:
                raise ApiError("模型正在处理另一请求，请稍后重试", 429, "model_busy")
            deadline = time.monotonic() + GENERATION_TIMEOUT
            chat = req_path == "/v1/chat/completions"
            prepared = runtime.prepare(body, chat)
            generator = prepared["generator"]
            streaming = body.get("stream", False)
            common = {"id": ("chatcmpl-" if chat else "cmpl-") + uuid.uuid4().hex,
                      "object": "chat.completion.chunk" if chat and streaming else "chat.completion" if chat else "text_completion",
                      "created": int(time.time()), "model": runtime.info["modelId"],
                      "backend": "amd-hybrid", "mode": "oga-hybrid"}
            if time.monotonic() >= deadline:
                raise ApiError("生成超时（native 调用仅能在返回后检查期限）", 504, "generation_timeout")
            if streaming:
                self.started = True
                self.is_sse = True
                self.close_connection = True
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                if chat:
                    self.event({**common, "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}]})
            parts = []
            count = 0
            last_token = None
            eos = runtime.info["config"]["model"].get("eos_token_id", [])
            eos = eos if isinstance(eos, list) else [eos]
            while count < prepared["maxTokens"] and not generator.is_done():
                if self.disconnected():
                    return
                if time.monotonic() >= deadline:
                    raise ApiError("生成超时（native 调用不能被 Python 安全抢断）", 504, "generation_timeout")
                generator.generate_next_token()
                if time.monotonic() >= deadline:
                    raise ApiError("生成超时（native 调用不能被 Python 安全抢断）", 504, "generation_timeout")
                next_tokens = generator.get_next_tokens()
                if len(next_tokens) != 1:
                    raise RuntimeError("AMD OGA 返回了非单序列 token")
                last_token = int(next_tokens[0])
                count += 1
                text = "" if last_token in eos else prepared["decoder"].decode(last_token)
                if text:
                    if streaming:
                        payload = {"delta": {"content": text}} if chat else {"text": text, "logprobs": None}
                        self.event({**common, "choices": [{"index": 0, **payload, "finish_reason": None}]})
                    else:
                        parts.append(text)
            finish = "stop" if last_token in eos or count < prepared["maxTokens"] else "length"
            usage = {"prompt_tokens": prepared["promptTokens"], "completion_tokens": count,
                     "total_tokens": prepared["promptTokens"] + count}
            if streaming:
                payload = {"delta": {}} if chat else {"text": "", "logprobs": None}
                self.event({**common, "choices": [{"index": 0, **payload, "finish_reason": finish}]})
                if prepared["includeUsage"]:
                    self.event({**common, "choices": [], "usage": usage})
                self.event("[DONE]")
            else:
                payload = {"message": {"role": "assistant", "content": "".join(parts)}} if chat else {"text": "".join(parts), "logprobs": None}
                self.json_response(200, {**common, "choices": [{"index": 0, **payload, "finish_reason": finish}], "usage": usage})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except TimeoutError:
            try:
                self.error_response(ApiError("读取或写入请求超时", 408, "request_timeout"))
            except OSError:
                pass
        except Exception as error:
            try:
                self.error_response(error if isinstance(error, ApiError) else ApiError(f"AMD OGA 推理失败：{error}", 500, "inference_error"))
            except OSError:
                pass
        finally:
            try:
                if prepared is not None:
                    close = getattr(generator, "close", None)
                    if callable(close):
                        close()
                    prepared.clear()
                    generator = None
            finally:
                if acquired:
                    runtime.lock.release()


@contextlib.contextmanager
def native_stdout_to_stderr():
    sys.stdout.flush()
    saved = os.dup(1)
    try:
        os.dup2(2, 1)
        with contextlib.redirect_stdout(sys.stderr):
            yield
    finally:
        sys.stderr.flush()
        os.dup2(saved, 1)
        os.close(saved)


def main():
    parser = argparse.ArgumentParser(description="AMD OGA hybrid 回环服务")
    parser.add_argument("--model", required=True)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check:
        report = {"ready": False, "installed": False, "loaded": False, "hardwareVerified": False,
                  "backend": "amd-hybrid", "mode": "oga-hybrid", "versionNote": VERSION_NOTE}
        try:
            with native_stdout_to_stderr():
                info = check_runtime(args.model)
            report.update(ready=True, installed=True, version=info["version"], modelId=info["modelId"],
                          contextWindow=info["contextWindow"], reason="依赖与 hybrid 配置检查通过；未加载模型、未做硬件推理验证。")
        except Exception as error:
            report["reason"] = str(error)
        print(json.dumps(report, ensure_ascii=False))
        return 0 if report["ready"] else 1
    try:
        if not ipaddress.ip_address(args.host).is_loopback or not 0 <= args.port <= 65535:
            raise ValueError("仅允许回环 IP 地址和 0-65535 端口")
        info = check_runtime(args.model)
        runtime = Runtime(info)
        with OgaHTTPServer((args.host, args.port), runtime) as server:
            print(json.dumps({**runtime.status(), "port": server.server_port}, ensure_ascii=False), flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        return 0
    except Exception as error:
        print(f"AMD OGA 启动失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
