"""Offline JSON Lines benchmark worker for the approved LightOnOCR 0.8B model."""
import json
import os
from pathlib import Path
import resource
import sys
import time


def serve():
    replies = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    model = None
    for raw in sys.stdin:
        request_id = None
        try:
            req = json.loads(raw)
            request_id = req["id"]
            path = Path(req["image"])
            if not path.is_absolute() or not path.is_file() or req["mode"] not in ("grounding", "plain"):
                raise ValueError("需要本机图像和 grounding/plain 模式")
            start = time.monotonic()
            cold = model is None
            if cold:
                import mlx.core as mx
                from mlx_vlm import load, generate
                from mlx_vlm.prompt_utils import apply_chat_template
                from mlx_vlm.utils import load_config
                from PIL import Image, ImageOps
                directory = sys.argv[1]
                if not Path(directory, "model.safetensors").is_file():
                    raise ValueError("官方 0.8B 权重缺失")
                model, processor = load(directory)
                config = load_config(directory)
            mx.random.seed(42)
            mx.reset_peak_memory()
            with Image.open(path) as source:
                image = ImageOps.exif_transpose(source).convert("RGBA")
            width, height = image.size
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            white = Image.new("RGB", image.size, "white")
            white.paste(image, mask=image.getchannel("A"))
            prompt = "grounding" if req["mode"] == "grounding" else ""
            template = apply_chat_template(processor, config, prompt, num_images=1, enable_thinking=False)
            result = generate(model, processor, template, [white], temperature=req["temperature"],
                              top_p=req["topP"], max_tokens=req["maxTokens"], verbose=False)
            text = result if isinstance(result, str) else result.text
            reply = dict(id=request_id, width=width, height=height, text=text,
                         ms=round((time.monotonic()-start)*1000), cold=cold,
                         peakRssBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                         peakMlxBytes=mx.get_peak_memory(), tokens=getattr(result, "generation_tokens", None))
        except Exception as error:
            # The host shows only the exception type to the model; the message may contain local paths.
            reply = dict(id=request_id, error=f"{type(error).__name__}: {error}")
        print(json.dumps(reply, ensure_ascii=False, allow_nan=False), file=replies)


if __name__ == "__main__":
    serve()
