"""Adapter for the pix2pix vessel checkpoint and approximate vessel biomarkers."""
import base64
import os
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
import tensorflow as tf
from huggingface_hub import hf_hub_download
from PIL import Image, ImageFilter, UnidentifiedImageError
from scipy import ndimage
from skimage.morphology import skeletonize

IMAGE_SIZE = 512
# vessel_biomarkers_application.py thresholds the uint8 RGB output at 100.
THRESHOLD_UINT8 = 100


def downsample(filters: int, size: int, apply_batchnorm: bool = True):
    result = tf.keras.Sequential()
    result.add(tf.keras.layers.Conv2D(filters, size, strides=2, padding="same", kernel_initializer=tf.random_normal_initializer(0., .02), use_bias=False))
    if apply_batchnorm:
        result.add(tf.keras.layers.BatchNormalization())
    result.add(tf.keras.layers.LeakyReLU())
    return result


def upsample(filters: int, size: int, apply_dropout: bool = False):
    result = tf.keras.Sequential()
    result.add(tf.keras.layers.Conv2DTranspose(filters, size, strides=2, padding="same", kernel_initializer=tf.random_normal_initializer(0., .02), use_bias=False))
    result.add(tf.keras.layers.BatchNormalization())
    if apply_dropout:
        result.add(tf.keras.layers.Dropout(.5))
    result.add(tf.keras.layers.ReLU())
    return result


def make_generator():
    inputs = tf.keras.layers.Input(shape=[IMAGE_SIZE, IMAGE_SIZE, 3])
    down_stack = [downsample(f, 4, apply_batchnorm=(i != 0)) for i, f in enumerate([64, 128, 256, 512, 512, 512, 512, 512])]
    up_stack = [upsample(f, 4, apply_dropout=(i < 3)) for i, f in enumerate([512, 512, 512, 512, 256, 128, 64])]
    last = tf.keras.layers.Conv2DTranspose(3, 4, strides=2, padding="same", kernel_initializer=tf.random_normal_initializer(0., .02), activation="tanh")
    x = inputs
    skips = []
    for down in down_stack:
        x = down(x)
        skips.append(x)
    for up, skip in zip(up_stack, reversed(skips[:-1])):
        x = up(x)
        x = tf.keras.layers.Concatenate()([x, skip])
    return tf.keras.Model(inputs=inputs, outputs=last(x))


def resolve_checkpoint() -> str:
    repo_id = os.getenv("RETINA_VESSEL_REPO", "").strip()
    if repo_id:
        index = hf_hub_download(repo_id=repo_id, filename="ckpt-2.index", token=os.getenv("HF_TOKEN") or None)
        data = hf_hub_download(repo_id=repo_id, filename="ckpt-2.data-00000-of-00001", token=os.getenv("HF_TOKEN") or None)
        if Path(index).parent != Path(data).parent:
            raise FileNotFoundError("The vessel checkpoint files must be in the same folder.")
        return str(Path(index).with_suffix(""))
    prefix = os.getenv("RETINA_VESSEL_CHECKPOINT_PREFIX", "").strip()
    candidate = Path(prefix).expanduser() if prefix else Path(__file__).resolve().parents[3] / "ckpt-2"
    if not candidate.is_absolute():
        candidate = Path.cwd() / candidate
    if not Path(f"{candidate}.index").is_file() or not Path(f"{candidate}.data-00000-of-00001").is_file():
        raise FileNotFoundError(f"Vessel checkpoint not found: {candidate} (expected .index and .data shard).")
    return str(candidate)


class KerasVesselAnalyzer:
    def __init__(self, checkpoint_prefix: str):
        self._generator = make_generator()
        self._generator(tf.zeros((1, IMAGE_SIZE, IMAGE_SIZE, 3)), training=False)
        self._restore_generator_weights(checkpoint_prefix)
        self._lock = Lock()

    def _restore_generator_weights(self, checkpoint_prefix: str) -> None:
        # This checkpoint was saved with a different Keras optimizer layout:
        # trainable kernels live under generator_optimizer/_trainable_variables,
        # and BatchNorm moving stats under generator/_operations. TF 2.15's
        # optimizer cannot bind that list using Checkpoint.restore(), so match
        # tensors explicitly and fail closed on any count/shape mismatch.
        reader = tf.train.load_checkpoint(checkpoint_prefix)
        shape_map = reader.get_variable_to_shape_map()
        trainable_keys = sorted(
            (key for key in shape_map if key.startswith("generator_optimizer/_trainable_variables/") and key.endswith("/.ATTRIBUTES/VARIABLE_VALUE")),
            key=lambda key: int(key.split("/")[2]),
        )
        trainables = self._generator.trainable_variables
        if len(trainable_keys) != len(trainables):
            raise ValueError(f"Checkpoint generator trainables mismatch: {len(trainable_keys)} tensors vs {len(trainables)} model variables.")
        for key, variable in zip(trainable_keys, trainables):
            if tuple(shape_map[key]) != tuple(variable.shape):
                raise ValueError(f"Checkpoint shape mismatch for {variable.name}: {shape_map[key]} vs {tuple(variable.shape)}.")
            variable.assign(reader.get_tensor(key))

        moving_keys = [
            key for key in shape_map
            if key.startswith("generator/_operations/")
            and key.endswith("/.ATTRIBUTES/VARIABLE_VALUE")
            and ("/moving_mean/" in key or "/moving_variance/" in key)
        ]
        moving_keys.sort(key=lambda key: (
            int(key.split("/")[2]),
            0 if "/moving_mean/" in key else 1,
        ))
        non_trainables = self._generator.non_trainable_variables
        if len(moving_keys) != len(non_trainables):
            raise ValueError(f"Checkpoint BatchNorm mismatch: {len(moving_keys)} tensors vs {len(non_trainables)} model variables.")
        for key, variable in zip(moving_keys, non_trainables):
            if tuple(shape_map[key]) != tuple(variable.shape):
                raise ValueError(f"Checkpoint shape mismatch for {variable.name}: {shape_map[key]} vs {tuple(variable.shape)}.")
            variable.assign(reader.get_tensor(key))

    @classmethod
    def from_environment(cls):
        return cls(resolve_checkpoint())

    def predict(self, image_bytes: bytes) -> dict:
        try:
            with Image.open(BytesIO(image_bytes)) as source:
                image = source.convert("RGB")
                original_size = image.size
                resized = image.resize((IMAGE_SIZE, IMAGE_SIZE), Image.Resampling.NEAREST)
                batch = np.asarray(resized, dtype=np.float32)[None, ...] / 127.5 - 1.
        except (UnidentifiedImageError, OSError, ValueError) as exc:
            raise ValueError("No se pudo decodificar la imagen.") from exc
        with self._lock:
            output = self._generator(batch, training=False).numpy()[0]
        # Match the example app: tanh -> uint8 RGB -> threshold each channel
        # at 100 -> grayscale. Any positive grayscale pixel is a vessel pixel.
        output_uint8 = np.clip((output + 1.) * 127.5, 0, 255).astype(np.uint8)
        binary_rgb = np.where(output_uint8 >= THRESHOLD_UINT8, 255, 0).astype(np.uint8)
        mask_image = Image.fromarray(binary_rgb, mode="RGB").convert("L").filter(ImageFilter.ModeFilter(size=2))
        # Return the model mask with the source image aspect ratio. The example
        # GUI also restores that ratio before displaying or measuring the mask.
        source_width, source_height = original_size
        if source_width >= source_height:
            target_size = (IMAGE_SIZE, max(1, round(IMAGE_SIZE * source_height / source_width)))
        else:
            target_size = (max(1, round(IMAGE_SIZE * source_width / source_height)), IMAGE_SIZE)
        mask_image = mask_image.resize(target_size, Image.Resampling.NEAREST)
        mask = np.asarray(mask_image, dtype=np.uint8) > 0
        biomarkers = extract_biomarkers(mask)
        png = BytesIO()
        Image.fromarray(mask.astype(np.uint8) * 255, mode="L").save(png, format="PNG", optimize=True)
        return {
            "mask_png_base64": base64.b64encode(png.getvalue()).decode("ascii"),
            "width": original_size[0], "height": original_size[1],
            "mask_width": target_size[0], "mask_height": target_size[1],
            "threshold_uint8": THRESHOLD_UINT8, "biomarkers": biomarkers,
        }


def extract_biomarkers(mask: np.ndarray) -> dict:
    """Calculate image-space geometry; physical units need image calibration."""
    binary = np.asarray(mask, dtype=bool)
    total = binary.size
    skel = skeletonize(binary)
    length = int(skel.sum())
    area = int(binary.sum())
    padded = np.pad(skel.astype(np.uint8), 1)
    neighbors = sum(padded[1 + dy:1 + dy + skel.shape[0], 1 + dx:1 + dx + skel.shape[1]] for dy in (-1, 0, 1) for dx in (-1, 0, 1) if dx or dy)
    endpoints = int(np.count_nonzero(skel & (neighbors == 1)))
    junction_pixels = skel & (neighbors >= 3)
    junction_labels, junction_count = ndimage.label(junction_pixels, structure=np.ones((3, 3), dtype=np.uint8))
    # Compress each multi-pixel junction into one center for stable angle estimates.
    branch_angles = []
    for label_id in range(1, junction_count + 1):
        points = np.argwhere(junction_labels == label_id)
        cy, cx = points.mean(axis=0)
        nearby = []
        for y, x in points:
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    ny, nx = y + dy, x + dx
                    if (dx or dy) and 0 <= ny < skel.shape[0] and 0 <= nx < skel.shape[1] and skel[ny, nx] and not junction_labels[ny, nx]:
                        vec = np.array([nx - cx, ny - cy], dtype=float)
                        norm = np.linalg.norm(vec)
                        if norm:
                            nearby.append(vec / norm)
        # Deduplicate near-parallel pixels from a single branch by angular bins.
        directions = []
        for vector in nearby:
            angle = np.arctan2(vector[1], vector[0])
            if all(abs(np.angle(np.exp(1j * (angle - old)))) > np.deg2rad(25) for old in directions):
                directions.append(angle)
        for i in range(len(directions)):
            for j in range(i + 1, len(directions)):
                branch_angles.append(float(np.rad2deg(abs(np.angle(np.exp(1j * (directions[i] - directions[j])))))) )
    # Trace skeleton arcs between endpoints/junctions and estimate arc/chord ratio.
    tortuosities = _trace_tortuosity(skel, neighbors)
    perimeter = float(ndimage.sum(ndimage.binary_erosion(binary) ^ binary))
    return {
        "area_percent": round(100 * area / total, 3),
        "vessel_density_percent": round(100 * length / total, 3),
        "skeleton_length_px": length,
        "estimated_mean_width_px": round(area / length, 2) if length else 0,
        "endpoints": endpoints,
        "bifurcations": int(junction_count),
        "perimeter_px": round(perimeter, 1),
        "mean_tortuosity": round(float(np.mean(tortuosities)), 4) if tortuosities else None,
        "median_tortuosity": round(float(np.median(tortuosities)), 4) if tortuosities else None,
        "mean_branch_angle_degrees": round(float(np.mean(branch_angles)), 2) if branch_angles else None,
        "branch_angle_samples": len(branch_angles),
        "calibration": "px; sin escala física",
        "method_note": "Biomarcadores geométricos aproximados calculados sobre la máscara binaria; requieren validación clínica.",
    }


def _trace_tortuosity(skel: np.ndarray, neighbors: np.ndarray) -> list[float]:
    ys, xs = np.nonzero(skel)
    nodes = set(zip(ys.tolist(), xs.tolist()))
    critical = {(y, x) for y, x in nodes if neighbors[y, x] != 2}
    visited = set()
    values = []
    directions = [(-1,-1),(-1,0),(-1,1),(0,-1),(0,1),(1,-1),(1,0),(1,1)]
    for start in critical:
        for dy, dx in directions:
            nxt = (start[0] + dy, start[1] + dx)
            edge = (start, nxt) if start < nxt else (nxt, start)
            if nxt not in nodes or edge in visited:
                continue
            visited.add(edge)
            prev, current = start, nxt
            arc = np.hypot(dy, dx)
            limit = 4096
            while current not in critical and limit:
                limit -= 1
                candidates = [(current[0]+ay, current[1]+ax) for ay,ax in directions if (current[0]+ay,current[1]+ax) in nodes and (current[0]+ay,current[1]+ax) != prev]
                if not candidates:
                    break
                following = candidates[0]
                edge = (current, following) if current < following else (following, current)
                if edge in visited:
                    break
                visited.add(edge)
                arc += np.hypot(following[0]-current[0], following[1]-current[1])
                prev, current = current, following
            chord = np.hypot(current[0]-start[0], current[1]-start[1])
            if chord >= 2 and arc >= chord:
                values.append(float(arc / chord))
    return values
