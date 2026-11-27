import base64
import os
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
from huggingface_hub import hf_hub_download
from PIL import Image, UnidentifiedImageError
from tensorflow.keras.models import load_model

from app.domain.classes import MAX_UPLOAD_BYTES

LESION_CLASSES = (
    {"channel": 4, "name": "Microaneurismas", "short_name": "MA"},
    {"channel": 3, "name": "Hemorragias", "short_name": "HE"},
    {"channel": 1, "name": "Exudados duros", "short_name": "EX"},
    {"channel": 2, "name": "Exudados blandos", "short_name": "SE"},
)


def resolve_segmenter_path() -> Path:
    repo_id = os.getenv("RETINA_SEGMENTER_REPO", "").strip()
    filename = os.getenv("RETINA_SEGMENTER_FILENAME", "ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5")
    if repo_id:
        return Path(hf_hub_download(repo_id=repo_id, filename=filename, token=os.getenv("HF_TOKEN") or None))
    configured = os.getenv("RETINA_SEGMENTER_PATH", "").strip()
    path = Path(configured).expanduser() if configured else Path(__file__).resolve().parents[3] / filename
    if not path.is_absolute():
        path = Path.cwd() / path
    if not path.is_file():
        raise FileNotFoundError(f"Lesion segmentation model not found: {path}")
    return path


class KerasLesionSegmenter:
    """U-Net adapter using the training script preprocessing (BGR, 512, /255)."""

    def __init__(self, model_path: Path):
        self._model = load_model(model_path, compile=False)
        shape = self._model.input_shape
        self._height, self._width = int(shape[1]), int(shape[2])
        self._channels = int(self._model.output_shape[-1])
        if self._channels != len(LESION_CLASSES) + 1:
            raise ValueError(f"Expected background plus four lesion channels, got {self._model.output_shape}.")
        self._lock = Lock()

    @classmethod
    def from_environment(cls) -> "KerasLesionSegmenter":
        return cls(resolve_segmenter_path())

    def predict(self, image_bytes: bytes) -> dict:
        try:
            with Image.open(BytesIO(image_bytes)) as source:
                image = source.convert("RGB")
                original_size = image.size
                resized = image.resize((self._width, self._height), Image.Resampling.NEAREST)
                # The original pipeline reads via OpenCV, so preserve its BGR channel order.
                array = np.asarray(resized, dtype=np.uint8)[:, :, ::-1].copy()
                batch = np.expand_dims(array.astype(np.float32) / 255.0, axis=0)
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise ValueError("Could not decode the uploaded image.") from exc
        with self._lock:
            output = self._model.predict(batch, verbose=0)[0]
        masks = []
        for lesion_class in LESION_CLASSES:
            channel = lesion_class["channel"]
            binary = (output[:, :, channel] > 0.3).astype(np.uint8) * 255
            # Keep model-resolution masks compact; the browser scales them over the source image.
            mask = Image.fromarray(binary, mode="L")
            buffer = BytesIO()
            mask.save(buffer, format="PNG", optimize=True)
            masks.append({"channel": channel, **lesion_class, "mask_png_base64": base64.b64encode(buffer.getvalue()).decode("ascii"), "positive_pixels": int(np.count_nonzero(binary))})
        return {"masks": masks, "width": original_size[0], "height": original_size[1], "threshold": 0.3}

