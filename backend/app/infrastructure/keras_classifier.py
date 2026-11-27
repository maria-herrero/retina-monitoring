import os
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
from huggingface_hub import hf_hub_download
from PIL import Image, UnidentifiedImageError
from tensorflow.keras.models import load_model

from app.domain.classes import MODEL_INPUT_SIZE


class ModelNotConfigured(RuntimeError):
    pass


class InvalidImage(ValueError):
    pass


def resolve_model_path() -> Path:
    repo_id = os.getenv("RETINA_MODEL_REPO", "").strip()
    if repo_id:
        filename = os.getenv("RETINA_MODEL_FILENAME", "ResNet50.h5")
        downloaded = hf_hub_download(
            repo_id=repo_id,
            filename=filename,
            token=os.getenv("HF_TOKEN") or None,
        )
        return Path(downloaded)

    configured_path = os.getenv("RETINA_MODEL_PATH", "").strip()
    if configured_path:
        path = Path(configured_path).expanduser()
        if not path.is_absolute():
            path = Path.cwd() / path
    else:
        repository_root = Path(__file__).resolve().parents[3]
        path = repository_root / "ResNet50.h5"

    if not path.is_file():
        raise ModelNotConfigured(
            "Model file not found. Set RETINA_MODEL_PATH or RETINA_MODEL_REPO."
        )
    return path


class KerasRetinopathyClassifier:
    def __init__(self, model_path: Path) -> None:
        self._model = load_model(model_path, compile=False)
        input_shape = self._model.input_shape
        output_shape = self._model.output_shape
        if input_shape[1:] != (MODEL_INPUT_SIZE[1], MODEL_INPUT_SIZE[0], 3):
            raise ValueError(f"Expected RGB input at 512x512, got {input_shape}.")
        if output_shape[-1] != 5:
            raise ValueError(f"Expected five class scores, got {output_shape}.")
        self._lock = Lock()

    @classmethod
    def from_environment(cls) -> "KerasRetinopathyClassifier":
        return cls(resolve_model_path())

    def predict(self, image_bytes: bytes) -> list[float]:
        try:
            with Image.open(BytesIO(image_bytes)) as image:
                image = image.convert("RGB")
                image = image.resize(MODEL_INPUT_SIZE, Image.Resampling.NEAREST)
                array = np.asarray(image, dtype=np.float32) / 255.0
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise InvalidImage("Could not decode the uploaded image.") from exc

        batch = np.expand_dims(array, axis=0)
        with self._lock:
            scores = self._model.predict(batch, verbose=0)[0]
        return [float(value) for value in scores]
