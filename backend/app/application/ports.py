from typing import Protocol


class RetinopathyClassifier(Protocol):
    def predict(self, image_bytes: bytes) -> list[float]:
        """Return probabilities in the documented five-class order."""
