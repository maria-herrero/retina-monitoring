# RetinaLab Demo

Visor ligero para retinografías con backend FastAPI. ResNet50 clasifica cinco grados, U-Net segmenta cuatro tipos de lesión y pix2pix segmenta vasos y calcula biomarcadores geométricos aproximados. Permite combinar las capas de lesión y vasos, retocar las lesiones, comparar conteos por visita y exportar un informe PDF con resultados e imágenes separados por modelo.

## Ejecutar en Windows

Desde PowerShell, en la raíz del repositorio:

```powershell
powershell -ExecutionPolicy Bypass -File .\Start-Demo.ps1 -LocalOnly -OpenBrowser
```

El lanzador requiere los pesos `ResNet50.h5`, `ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5` y el checkpoint vascular `ckpt-2.index` + `ckpt-2.data-00000-of-00001` en la raíz. Para instalar dependencias en la primera ejecución añade `-InstallDependencies`. La URL local se imprime al iniciar. Para apagar API y visor ejecuta `.\Stop-Demo.ps1`.

## Publicar la interfaz en GitHub Pages

El workflow de GitHub Actions publica el frontend estático al hacer push a `main` (o manualmente desde Actions). En el repositorio, configura **Settings → Pages → Build and deployment → GitHub Actions**. La web quedará en `https://<usuario>.github.io/<repositorio>/`.

GitHub Pages solo publica la interfaz. Para ejecutar ResNet50, U-Net y pix2pix desde esa web, configura `?api=https://<api-publica>` o la URL base en `assets/js/config.js`; el backend FastAPI debe estar funcionando con los tres modelos y permitir CORS para el dominio Pages. El enlace local de `Start-Demo.ps1 -LocalOnly` solo funciona en tu ordenador y un Cloudflare Quick Tunnel es temporal. Sin una API activa la interfaz abre, pero las acciones de análisis muestran que no hay backend conectado.

## Modelos y privacidad

Los pesos y shards de checkpoint están excluidos de Git mediante `.gitignore`: los checkpoints actuales ocupan más de 1,3 GB en conjunto, además de los modelos `.h5`. Guarda esos artefactos fuera del repositorio. FastAPI procesa la imagen en memoria y no la guarda. Las tres salidas son experimentales y no tienen uso diagnóstico. U-Net usa entrada BGR de 512 × 512, valores divididos por 255 y cuatro canales de lesión tras el fondo, con umbral 0,3. El mapa configurado es canal 1→EX, 2→SE, 3→HE y 4→MA. Pix2pix usa entrada RGB de 512 × 512 normalizada a [-1, 1], restaura también las variables rastreadas por el optimizador de `ckpt-2`, y crea la máscara conforme al ejemplo vascular (uint8 ≥100, modo mediana y proporción de aspecto de la imagen). Las métricas se calculan sobre esa máscara; las longitudes y calibres son píxeles, sin calibración física.

La interfaz estática usa HTML, CSS y JavaScript nativos. Detalles de API y túnel opcional: [backend/README.md](backend/README.md).

