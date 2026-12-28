"""Read local PNG requests from stdin and return one JSON record per page."""
import json
import math
import os
from pathlib import Path
import sys
import time

current = None
pipeline = None


def pipeline_for(lang, model):
    global current, pipeline
    engine = os.environ["MEDIA_LOOK_OCR_ENGINE"]
    names = (("PP-OCRv5_mobile_det", "korean_PP-OCRv5_mobile_rec") if lang == "ko"
             else (f"PP-OCRv6_{model}_det", f"PP-OCRv6_{model}_rec"))
    if current == names:
        return pipeline
    base = Path(os.environ["PADDLE_PDX_CACHE_HOME"]) / "official_models"
    suffix = "_onnx" if engine == "onnxruntime" else ""
    dirs = [base / (name + suffix) for name in names]
    for directory in dirs:
        if not (directory / ("inference.onnx" if suffix else "inference.pdiparams")).is_file():
            raise ValueError(f"缺少本机模型 {directory.name}，需经用户批准后，按插件 README 的“本机 OCR 和版面解析”一节，在插件目录中运行 scripts/install-ocr.mjs --install")
    from paddleocr import PaddleOCR
    pipeline = current = None
    pipeline = PaddleOCR(engine=engine, device="cpu", text_detection_model_name=names[0],
                         text_detection_model_dir=str(dirs[0]), text_recognition_model_name=names[1],
                         text_recognition_model_dir=str(dirs[1]), use_doc_orientation_classify=False,
                         use_doc_unwarping=False, use_textline_orientation=False)
    current = names
    return pipeline


def recognize(request):
    started = time.monotonic()
    lang, model = request["lang"], request["model"]
    path = Path(request["image"])
    if not path.is_absolute() or not path.is_file():
        raise ValueError("只接受本地 PNG 文件")
    if lang not in ("auto", "zh", "en", "ja", "fr", "de", "it", "ko") or model not in ("small", "medium"):
        raise ValueError("不支持的 OCR 语言或模型")
    from PIL import Image
    import numpy as np
    with Image.open(path, formats=("PNG",)) as source:
        width, height = source.size
        rgba = source.convert("RGBA")
        page = Image.new("RGB", source.size, "white")
        page.paste(rgba, mask=rgba.getchannel("A"))
    scale = min(1.0, math.sqrt(int(os.environ["MEDIA_LOOK_OCR_PIXELS"]) / (width * height)))
    if scale < 1:
        page = page.resize((max(1, int(width*scale)), max(1, int(height*scale))), Image.Resampling.LANCZOS)
    blank = all(lo == hi for lo, hi in page.getextrema())
    lines = []
    if not blank:
        bgr = np.ascontiguousarray(np.asarray(page)[:, :, ::-1])
        result, = pipeline_for(lang, model).predict(bgr)
        for text, score, poly in zip(result["rec_texts"], result["rec_scores"], result["rec_polys"], strict=True):
            if not text.strip():
                continue
            if len(poly) != 4:
                raise ValueError("识别结果没有四点文字框")
            box = []
            for x, y in poly:
                box.extend([min(width, max(0, round(float(x) * width/page.width))),
                            min(height, max(0, round(float(y) * height/page.height)))])
            lines.append(dict(text=text, score=float(score), box=box))
    return dict(width=width, height=height, lines=lines, blank=blank, ms=round((time.monotonic()-started)*1000))


if __name__ == "__main__":
    # Libraries and native runtimes may print directly to fd 1. Reserve a separate fd for JSON.
    replies = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    for raw in sys.stdin:
        req_id = None
        try:
            req = json.loads(raw)
            req_id = req["id"]
            reply = json.dumps(dict(id=req_id, **recognize(req)), ensure_ascii=False, allow_nan=False)
        except Exception as error:
            # The host shows only the exception type to the model; the message may contain local paths.
            reply = json.dumps(dict(id=req_id, error=f"{type(error).__name__}: {error}"), ensure_ascii=False)
        print(reply, file=replies)
