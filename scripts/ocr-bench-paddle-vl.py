"""Offline JSON Lines benchmark worker for PaddleOCR-VL.

The layout model runs on Paddle CPU from a local directory; block recognition goes to a
local mlx_vlm.server. argv: layout model dir, VLM model dir (also the served model id),
server URL, server pid, scratch dir, PaddleOCRVL pipeline_version (v1.6 or v1.8), layout
model name (PP-DocLayoutV3 or PP-DocLayoutV4). Each reply carries the raw parsing_res_list,
the per-request finish reasons and token counts, and macOS memory counters for this process
and the server.
"""
import ctypes
import http.client
import json
import os
from pathlib import Path
import resource
import sys
import time
from urllib.parse import urlsplit

_libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
_RUSAGE_INFO_V4 = 4


def footprint(pid):
    """Return resident, current and lifetime-maximum physical footprint bytes of pid."""
    buf = (ctypes.c_uint64 * 64)()
    if _libproc.proc_pid_rusage(int(pid), _RUSAGE_INFO_V4, ctypes.byref(buf)) != 0:
        return None
    # rusage_info_v4: 16-byte uuid, then uint64 fields; resident_size is field 6,
    # phys_footprint 7, lifetime_max_phys_footprint 28.
    return dict(resident=buf[2 + 6], footprint=buf[2 + 7], lifetimeMaxFootprint=buf[2 + 28])


def mlx_peak_bytes(server_url):
    """Return the server's MLX peak allocation; mx.get_peak_memory is never reset, so it covers the server lifetime."""
    url = urlsplit(server_url)
    connection = http.client.HTTPConnection(url.hostname, url.port, timeout=10)
    try:
        connection.request("GET", "/v1/metrics")
        metrics = json.loads(connection.getresponse().read())
    finally:
        connection.close()
    values = [r.get("peak_memory_gb") or 0 for r in [metrics.get("latest") or {}, *(metrics.get("recent") or [])]]
    return round(max(values) * 1e9)


def serve():
    replies = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    layout_dir, model_dir, server_url, server_pid, scratch, pipeline_version, layout_model = sys.argv[1:8]
    pipeline = None
    calls = []
    for raw in sys.stdin:
        request_id = None
        try:
            req = json.loads(raw)
            request_id = req["id"]
            path = Path(req["image"])
            if not path.is_absolute() or not path.is_file():
                raise ValueError("需要本机图像")
            start = time.monotonic()
            cold = pipeline is None
            if cold:
                import openai.resources.chat.completions as completions
                original = completions.AsyncCompletions.create

                async def create(self, *args, **kwargs):
                    response = await original(self, *args, **kwargs)
                    usage = response.usage.model_dump() if response.usage else {}
                    calls.append(dict(finish=response.choices[0].finish_reason, maxTokens=kwargs.get("max_tokens"),
                                      tokens=usage.get("completion_tokens"), promptTokens=usage.get("prompt_tokens"),
                                      peakMemoryGB=usage.get("peak_memory")))
                    return response

                completions.AsyncCompletions.create = create
                from PIL import Image, ImageOps
                from paddleocr import PaddleOCRVL
                if not Path(layout_dir, "inference.pdiparams").is_file() or not Path(model_dir, "model.safetensors").is_file():
                    raise ValueError("PaddleOCR-VL 或版面模型的权重缺失")
                pipeline = PaddleOCRVL(pipeline_version=pipeline_version, layout_detection_model_name=layout_model,
                                       layout_detection_model_dir=layout_dir, vl_rec_backend="mlx-vlm-server",
                                       vl_rec_server_url=server_url, vl_rec_api_model_name=model_dir,
                                       use_doc_orientation_classify=False, use_doc_unwarping=False,
                                       use_chart_recognition=req["chart"], device="cpu")
            with Image.open(path) as source:
                image = ImageOps.exif_transpose(source).convert("RGBA")
            width, height = image.size
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            white = Image.new("RGB", image.size, "white")
            white.paste(image, mask=image.getchannel("A"))
            page = Path(scratch, "page.png")
            white.save(page)
            calls.clear()
            result = pipeline.predict(str(page))[0]
            data = result.json["res"]
            markdown = result.markdown.get("markdown_texts", "")
            reply = dict(id=request_id, width=width, height=height, inputWidth=white.width, inputHeight=white.height,
                         text=markdown if isinstance(markdown, str) else "\n\n".join(markdown),
                         parsing=[{k: b.get(k) for k in ("block_label", "block_content", "block_bbox", "block_order")}
                                  for b in data["parsing_res_list"]],
                         calls=list(calls), ms=round((time.monotonic()-start)*1000), cold=cold,
                         peakRssBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                         peakMlxBytes=mlx_peak_bytes(server_url),
                         worker=footprint(os.getpid()), server=footprint(server_pid))
        except Exception as error:
            reply = dict(id=request_id, error=f"{type(error).__name__}: {error}")
        print(json.dumps(reply, ensure_ascii=False, allow_nan=False), file=replies)


if __name__ == "__main__":
    serve()
