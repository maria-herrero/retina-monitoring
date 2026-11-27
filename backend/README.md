# Backend FastAPI

El backend sirve tres inferencias en memoria:

- `POST /api/v1/predictions/diabetic-retinopathy`: clasificador ResNet50, cinco probabilidades.
- `POST /api/v1/segmentations/diabetic-retinopathy-lesions`: U-Net multiclase; devuelve cuatro máscaras PNG compactas (MA, HE, EX, SE) para superponer, etiquetar y editar en el navegador.
- `POST /api/v1/segmentations/vessels`: generador pix2pix y checkpoint `ckpt-2`; devuelve una máscara vascular y métricas geométricas aproximadas.
- `GET /api/health`: disponibilidad de los tres modelos.

## Prueba local en Windows

Desde la raíz del proyecto:

```powershell
powershell -ExecutionPolicy Bypass -File .\Start-Demo.ps1 -LocalOnly -OpenBrowser
```

En la primera ejecución, añade `-InstallDependencies`. Se necesitan Python 3.10/3.11 x64 y los pesos `ResNet50.h5` y `ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5` en la raíz. El lanzador escoge puertos libres, carga ambos modelos y muestra la URL local. Usa `.\Stop-Demo.ps1` para apagar los procesos.

El orden de canales de segmentación configurado es canal 1→EX, 2→SE, 3→HE y 4→MA; las cuentas guardadas usan las etiquetas corregidas.

## Variables para despliegue

El modelo vascular usa `RETINA_VESSEL_CHECKPOINT_PREFIX` (prefijo local, por defecto `ckpt-2` en la raíz) o `RETINA_VESSEL_REPO` para descargar `ckpt-2.index` y `ckpt-2.data-00000-of-00001` desde Hugging Face Hub. El checkpoint consta de shards grandes y está excluido de Git; aloja ambos archivos juntos en almacenamiento de modelos. Para restaurarlo se cargan tanto las variables del generador como las variables rastreadas por el optimizador del entrenamiento. La máscara sigue el ejemplo `vessel_biomarkers_application.py`: salida tanh a RGB uint8, umbral 100 y conversión a binario. Instala `scipy` y `scikit-image` con `-InstallDependencies` para calcular biomarcadores. Las métricas son aproximadas en píxeles y requieren validación.

- `RETINA_MODEL_PATH`, `RETINA_MODEL_REPO`, `RETINA_MODEL_FILENAME` configuran ResNet50.
- `RETINA_SEGMENTER_PATH`, `RETINA_SEGMENTER_REPO`, `RETINA_SEGMENTER_FILENAME` configuran U-Net.
- `HF_TOKEN` permite descargar pesos de un repositorio privado de Hugging Face Hub.
- `RETINA_ALLOWED_ORIGINS` contiene los orígenes web permitidos, separados por comas.

Los pesos están excluidos de Git. Para alojarlos fuera del repositorio de código puedes usar un repositorio privado de modelos de Hugging Face y configurar ambos repositorios/nombres de archivo y el token como secretos del servicio. GitHub Pages solo aloja el frontend; para usar inferencia desde ahí hace falta una API accesible por HTTPS y CORS configurado. El Quick Tunnel de Cloudflare es temporal y expone la API a Internet mientras esté activo.

La clasificación y segmentación son experimentales y no constituyen un dispositivo diagnóstico. La API no guarda la imagen, pero una API publicada recibe el archivo durante la inferencia; usa solo imágenes de prueba y no datos identificables.
