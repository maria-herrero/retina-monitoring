from contextlib import asynccontextmanager
import logging
import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes import router
from app.infrastructure.keras_classifier import (
    KerasRetinopathyClassifier,
    ModelNotConfigured,
)
from app.infrastructure.keras_lesion_segmenter import KerasLesionSegmenter
from app.infrastructure.keras_vessel_analyzer import KerasVesselAnalyzer

logger = logging.getLogger("retinalab")


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.classifier = None
    app.state.model_error = None
    app.state.segmenter = None
    app.state.segmenter_error = None
    app.state.vessel_analyzer = None
    app.state.vessel_analyzer_error = None
    try:
        app.state.classifier = KerasRetinopathyClassifier.from_environment()
        logger.info("ResNet50 classifier loaded.")
    except ModelNotConfigured as exc:
        app.state.model_error = str(exc)
        logger.warning("%s", exc)
    try:
        app.state.segmenter = KerasLesionSegmenter.from_environment()
        logger.info("U-Net lesion segmenter loaded.")
    except Exception as exc:
        app.state.segmenter_error = str(exc)
        logger.exception("U-Net lesion segmenter could not be loaded.")
    try:
        app.state.vessel_analyzer = KerasVesselAnalyzer.from_environment()
        logger.info("Pix2pix vessel segmentation checkpoint loaded.")
    except Exception as exc:
        app.state.vessel_analyzer_error = str(exc)
        logger.exception("Vessel segmentation model could not be loaded.")
    yield


app = FastAPI(
    title="RetinaLab Demo API",
    description="Five-class diabetic-retinopathy model inference for a demo prototype.",
    version="0.1.0",
    lifespan=lifespan,
)

origins = [
    origin.strip()
    for origin in os.getenv(
        "RETINA_ALLOWED_ORIGINS",
        "http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:8000",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)
app.include_router(router)
