from fastapi import APIRouter, File, HTTPException, Request, UploadFile, status
from pydantic import BaseModel
import logging
from starlette.concurrency import run_in_threadpool

from app.application.predict_retinopathy import PredictRetinopathy
from app.domain.classes import CLASS_NAMES, DEMO_NOTICE, MAX_UPLOAD_BYTES
from app.infrastructure.keras_classifier import InvalidImage
from app.infrastructure.keras_lesion_segmenter import LESION_CLASSES

router = APIRouter(prefix="/api", tags=["retinal-image-analysis"])


class ClassProbability(BaseModel):
    label: str
    probability: float


class PredictionResponse(BaseModel):
    task: str
    model: str
    predicted_class: str
    probabilities: list[ClassProbability]
    notice: str


@router.get("/health")
def health(request: Request) -> dict[str, str | bool]:
    available = request.app.state.classifier is not None
    return {
        "status": "ok" if available else "model_not_configured",
        "model_loaded": available,
        "segmenter_loaded": request.app.state.segmenter is not None,
        "vessel_model_loaded": request.app.state.vessel_analyzer is not None,
    }


@router.post(
    "/v1/predictions/diabetic-retinopathy",
    response_model=PredictionResponse,
)
async def predict_diabetic_retinopathy(
    request: Request,
    file: UploadFile = File(...),
) -> PredictionResponse:
    if not request.app.state.classifier:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=request.app.state.model_error or "Model is not configured.",
        )
    if file.content_type and not file.content_type.startswith("image/"):
        raise HTTPException(status_code=415, detail="Upload an image file.")

    image_bytes = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(image_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds the 12 MB limit.")
    if not image_bytes:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")

    try:
        scores = PredictRetinopathy(request.app.state.classifier).execute(image_bytes)
    except InvalidImage as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # Keep framework details out of the public response.
        logging.getLogger("retinalab").exception("Retinopathy inference failed")
        raise HTTPException(status_code=500, detail="Model inference failed.") from exc

    if len(scores) != len(CLASS_NAMES):
        raise HTTPException(status_code=500, detail="Model output must contain five classes.")
    probabilities = [
        ClassProbability(label=label, probability=score)
        for label, score in zip(CLASS_NAMES, scores)
    ]
    best = max(probabilities, key=lambda item: item.probability)
    return PredictionResponse(
        task="diabetic-retinopathy-grading",
        model="ResNet50.h5",
        predicted_class=best.label,
        probabilities=probabilities,
        notice=DEMO_NOTICE,
    )


@router.post("/v1/segmentations/diabetic-retinopathy-lesions")
async def segment_diabetic_retinopathy_lesions(
    request: Request,
    file: UploadFile = File(...),
) -> dict:
    segmenter = request.app.state.segmenter
    if segmenter is None:
        raise HTTPException(status_code=503, detail=request.app.state.segmenter_error or "U-Net model is not configured.")
    if file.content_type and not file.content_type.startswith("image/"):
        raise HTTPException(status_code=415, detail="Upload an image file.")
    image_bytes = await file.read(MAX_UPLOAD_BYTES + 1)
    if not image_bytes:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")
    if len(image_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds the 12 MB limit.")
    try:
        result = await run_in_threadpool(segmenter.predict, image_bytes)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logging.getLogger("retinalab").exception("Lesion segmentation failed")
        raise HTTPException(status_code=500, detail="Lesion segmentation failed.") from exc
    return {
        "task": "diabetic-retinopathy-lesion-segmentation",
        "model": "ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5",
        "lesion_classes": list(LESION_CLASSES),
        "notice": "Salida experimental del modelo U-Net; revisar y editar antes de exportar.",
        **result,
    }


@router.post("/v1/segmentations/vessels")
async def segment_vessels(request: Request, file: UploadFile = File(...)) -> dict:
    analyzer = request.app.state.vessel_analyzer
    if analyzer is None:
        raise HTTPException(status_code=503, detail=request.app.state.vessel_analyzer_error or "Vessel model is not configured.")
    if file.content_type and not file.content_type.startswith("image/"):
        raise HTTPException(status_code=415, detail="Upload an image file.")
    image_bytes = await file.read(MAX_UPLOAD_BYTES + 1)
    if not image_bytes:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")
    if len(image_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds the 12 MB limit.")
    try:
        result = await run_in_threadpool(analyzer.predict, image_bytes)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logging.getLogger("retinalab").exception("Vessel segmentation failed")
        raise HTTPException(status_code=500, detail="Vessel segmentation failed.") from exc
    return {
        "task": "retinal-vessel-segmentation-and-biomarkers",
        "model": "pix2pix generator · checkpoint ckpt-2",
        "notice": "Máscara y biomarcadores experimentales; unidades en píxeles y sin validación clínica.",
        **result,
    }
