from app.application.ports import RetinopathyClassifier


class PredictRetinopathy:
    def __init__(self, classifier: RetinopathyClassifier) -> None:
        self._classifier = classifier

    def execute(self, image_bytes: bytes) -> list[float]:
        return self._classifier.predict(image_bytes)
