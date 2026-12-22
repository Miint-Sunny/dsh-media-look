"""JSON Lines worker for PaddleOCR-VL page parsing.

PP-DocLayoutV3 runs on Paddle CPU from a local directory; block recognition goes to the local
mlx_vlm.server. argv: PP-DocLayoutV3 directory, PaddleOCR-VL model directory (PaddleOCR-VL-1.8 by
default; also the model id the server reports), server URL http://127.0.0.1:<port>/v1, scratch
directory for page images, startup seconds.

PaddleOCR 3.7.0 does not know pipeline_version "v1.8", so the worker keeps "v1.6" for
PaddleOCR-VL-1.8 as well: the 1.8 release changes only the weights, and PaddleOCR 3.8.0's "v1.8"
pipeline sends the same block prompts and per-block token limit (docs/research/21). The server
loads the weights from the model directory.

The first stdin line is the server's API key for this start, 64 lowercase hexadecimal characters;
every request to the server carries it as "Authorization: Bearer <key>". PaddleX is imported and the
pipeline is built before the first page request is read, while the server is still loading its
weights. The first page waits until /health reports this model; the deadline is the startup seconds
counted from this process's start.

Page request per line after the key: {"id", "image", "maxEdge", "chart", "maxBlockTokens"}, where
image is an absolute local file. Reply per line: {"id", "width", "height", "inputWidth", "inputHeight", "parsing",
"calls", "ms", "cold"}, plus "startup" on the first page, or {"id", "error"}. The worker keeps
serving after an error and exits when stdin closes.
"""
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit
import uuid

STARTED = time.monotonic()


class ServerNotReady(Exception):
    """The server did not report the expected model on /health before the startup deadline."""


class WrongServer(Exception):
    """The process on the port rejects this start's key or reports a different model, so it is not the server started for this worker."""


def elapsed_ms(since):
    return round((time.monotonic() - since) * 1000)


def parse_arguments(argv):
    if len(argv) != 5:
        raise ValueError("需要 5 个参数：版面模型目录、PaddleOCR-VL 模型目录、服务地址、临时目录和启动秒数")
    layout_dir, model_dir, server_url, scratch, startup = argv
    if not all(Path(path).is_absolute() for path in (layout_dir, model_dir, scratch)):
        raise ValueError("目录必须是绝对路径")
    if not Path(scratch).is_dir():
        raise ValueError("临时目录不存在")
    url = urlsplit(server_url)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or url.port is None or url.path != "/v1" \
            or url.query or url.fragment or url.username or url.password:
        raise ValueError("服务地址必须是 http://127.0.0.1:端口/v1")
    seconds = float(startup)
    if not seconds > 0:
        raise ValueError("启动秒数必须是正数")
    return layout_dir, model_dir, server_url, url, scratch, seconds


def read_key():
    key = sys.stdin.readline().strip()
    if not re.fullmatch(r"[0-9a-f]{64}", key):
        raise ValueError("stdin 的第一行必须是 64 位十六进制口令")
    return key


def build_pipeline(layout_dir, model_dir, server_url, key, calls):
    """Build the PaddleX pipeline; its OpenAI client sends key as the bearer token, and every block request appends its finish reason and token counts to calls."""
    import openai.resources.chat.completions as completions

    original = completions.AsyncCompletions.create

    async def create(self, *args, **kwargs):
        response = await original(self, *args, **kwargs)
        usage = response.usage
        calls.append(dict(finish=response.choices[0].finish_reason, tokens=usage.completion_tokens if usage else None,
                          maxTokens=kwargs.get("max_tokens")))
        return response

    completions.AsyncCompletions.create = create
    from paddleocr import PaddleOCRVL
    return PaddleOCRVL(pipeline_version="v1.6", layout_detection_model_name="PP-DocLayoutV3",
                       layout_detection_model_dir=layout_dir, vl_rec_backend="mlx-vlm-server",
                       vl_rec_server_url=server_url, vl_rec_api_model_name=model_dir, vl_rec_api_key=key,
                       use_doc_orientation_classify=False, use_doc_unwarping=False, device="cpu")


def wait_for_server(url, model_dir, deadline, key):
    """Return once /health reports model_dir; mlx_vlm.server listens only after its weights are loaded and answers 401 to a wrong key."""
    while True:
        connection = http.client.HTTPConnection(url.hostname, url.port, timeout=5)
        try:
            connection.request("GET", "/health", headers={"Authorization": "Bearer " + key})
            response = connection.getresponse()
            body = response.read()
            if response.status == 401:
                raise WrongServer("端口上的服务拒绝了本次启动的口令")
            if response.status == 200:
                loaded = json.loads(body).get("loaded_model")
                if loaded == model_dir:
                    return
                if loaded is not None:
                    raise WrongServer("端口上的服务加载的不是这个模型目录")
        except (OSError, http.client.HTTPException, ValueError, AttributeError):
            pass  # Not listening yet, or the reply is not a JSON object; poll again until the deadline.
        finally:
            connection.close()
        if time.monotonic() > deadline:
            raise ServerNotReady("服务在启动时限内未就绪")
        time.sleep(0.25)


def validate_request(req):
    image = req.get("image")
    if not isinstance(image, str) or not Path(image).is_absolute() or not Path(image).is_file():
        raise ValueError("image 必须是本机图像文件的绝对路径")
    edge, tokens = req.get("maxEdge"), req.get("maxBlockTokens")
    if type(edge) is not int or not 256 <= edge <= 8192:
        raise ValueError("maxEdge 必须是 256–8192 的整数")
    if type(tokens) is not int or tokens < 1:
        raise ValueError("maxBlockTokens 必须是正整数")
    if type(req.get("chart")) is not bool:
        raise ValueError("chart 必须是布尔值")


def parse_page(pipeline, req, scratch, calls):
    from PIL import Image, ImageOps
    with Image.open(req["image"]) as source:
        width, height = source.size
        orientation = source.getexif().get(274, 1)
        # 已转正且为 RGB 白底且边长未超限时直接传原图，跳过二次 RGBA 转换和临时 PNG 重编码。
        if orientation == 1 and source.mode == "RGB" and max(width, height) <= req["maxEdge"]:
            input_width, input_height = width, height
            calls.clear()
            result = pipeline.predict(req["image"], use_chart_recognition=req["chart"],
                                      max_new_tokens=req["maxBlockTokens"])[0]
        else:
            image = ImageOps.exif_transpose(source).convert("RGBA")
            width, height = image.size
            image.thumbnail((req["maxEdge"], req["maxEdge"]), Image.Resampling.LANCZOS)
            white = Image.new("RGB", image.size, "white")
            white.paste(image, mask=image.getchannel("A"))
            input_width, input_height = white.width, white.height
            page = Path(scratch, uuid.uuid4().hex + ".png")
            try:
                white.save(page)
                calls.clear()
                result = pipeline.predict(str(page), use_chart_recognition=req["chart"],
                                          max_new_tokens=req["maxBlockTokens"])[0]
            finally:
                page.unlink(missing_ok=True)
    parsing = [{field: block.get(field) for field in ("block_label", "block_content", "block_bbox", "block_order")}
               for block in result.json["res"]["parsing_res_list"]]
    return dict(width=width, height=height, inputWidth=input_width, inputHeight=input_height,
                parsing=parsing, calls=list(calls))


def serve():
    replies = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    try:
        layout_dir, model_dir, server_url, url, scratch, startup = parse_arguments(sys.argv[1:])
        key = read_key()
    except ValueError as error:
        print("参数无效：" + str(error), file=sys.stderr)
        sys.exit(2)
    calls = []
    pipeline = startup_error = built_ms = ready_ms = None
    try:
        pipeline = build_pipeline(layout_dir, model_dir, server_url, key, calls)
        built_ms = elapsed_ms(STARTED)
    except Exception as error:  # Every request reports it; the host then stops both processes.
        startup_error = error
    for raw in sys.stdin:
        request_id = None
        try:
            req = json.loads(raw)
            if not isinstance(req, dict) or not isinstance(req.get("id"), str):
                raise ValueError("请求必须是带字符串 id 的 JSON 对象")
            request_id = req["id"]
            validate_request(req)
            if startup_error is not None:
                raise startup_error
            start = time.monotonic()
            cold = ready_ms is None
            if cold:
                wait_for_server(url, model_dir, STARTED + startup, key)
                ready_ms = elapsed_ms(STARTED)
            reply = parse_page(pipeline, req, scratch, calls)
            reply.update(id=request_id, ms=elapsed_ms(start), cold=cold)
            if cold:
                reply["startup"] = dict(pipelineMs=built_ms, readyMs=ready_ms)
        except Exception as error:
            reply = dict(id=request_id, error=f"{type(error).__name__}: {error}")
        print(json.dumps(reply, ensure_ascii=False, allow_nan=False), file=replies)
    replies.flush()
    # Skip interpreter teardown: PaddleX registers an atexit handler that waits for its pending block
    # requests, and every reply is already flushed.
    os._exit(0)


if __name__ == "__main__":
    serve()
