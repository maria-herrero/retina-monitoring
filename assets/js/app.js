(() => {
  'use strict';
  const $ = (selector) => document.querySelector(selector);
  const canvas = $('#imageCanvas');
  const ctx = canvas.getContext('2d');
  const stage = $('#stage');
  const visits = [
    { name: 'Visita 1 · inicial' },
    { name: 'Visita 2 · control' },
    { name: 'Visita 3 · seguimiento' }
  ];
  const lesionTypes = [
    { name: 'Microaneurismas', singular: 'Microaneurisma', short: 'MA', color: '#ff7078' },
    { name: 'Hemorragias', singular: 'Hemorragia', short: 'HE', color: '#9f1838' },
    { name: 'Exudados duros', singular: 'Exudado duro', short: 'EX', color: '#f2c94c' },
    { name: 'Exudados blandos', singular: 'Exudado blando', short: 'SE', color: '#38b978' }
  ];
  const lesionHistoryKey = 'retinalab-lesion-counts-v2';
  let image = null, currentFile = null, fileUrl = null, latestPrediction = null, zoom = 1, panX = 0, panY = 0;
  let showLesionLayer = false, showVesselLayer = false, tool = 'pan', annotations = [], modelMasks = [], maskTintCanvases = [], maskUndoStack = [], lesionComponents = [];
  let vesselTintCanvas = null, latestVesselResult = null;
  let brightness = 100, contrast = 100, opacity = 70, pointer = null, selected = 0, latestSegmentation = null, apiSupportsSegmentation = null, apiSupportsVessels = null;
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  function makeDemo() {
    let vessels = '';
    for (let i = 0; i < 32; i += 1) {
      const a = i * Math.PI * 2 / 32;
      const x = 300 + Math.cos(a) * (i % 3 ? 220 : 260);
      const y = 300 + Math.sin(a) * (i % 3 ? 220 : 260);
      vessels += `<path d="M300 300 Q${300 + Math.cos(a) * 100} ${300 + Math.sin(a) * 100} ${x} ${y}" stroke="${i % 4 ? '#a96159' : '#d88b72'}" stroke-width="${i % 3 ? 1.7 : 3}" opacity=".72" fill="none"/>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><defs><radialGradient id="r"><stop stop-color="#f2c18e"/><stop offset=".48" stop-color="#c76f55"/><stop offset=".82" stop-color="#763f42"/><stop offset="1" stop-color="#241f2a"/></radialGradient><radialGradient id="v"><stop stop-color="#fff3c5" stop-opacity=".5"/><stop offset="1" stop-color="#f6d7ae" stop-opacity="0"/></radialGradient></defs><rect width="600" height="600" fill="#101416"/><circle cx="300" cy="300" r="278" fill="url(#r)"/><ellipse cx="300" cy="300" rx="245" ry="220" fill="url(#v)"/>${vessels}<circle cx="414" cy="267" r="26" fill="#efd09d" opacity=".83"/></svg>`;
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const demo = new Image();
    demo.onload = () => { URL.revokeObjectURL(url); image = demo; fit(); };
    demo.src = url;
    $('#imageTag').textContent = 'IMAGEN SINTÉTICA DE EJEMPLO';
    $('#fileMeta').textContent = 'Ejemplo generado por código';
    $('#dropPrompt').classList.add('hidden');
  }

  function resize(c, context) {
    const rect = c.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(rect.width * ratio));
    const height = Math.max(1, Math.round(rect.height * ratio));
    if (c.width !== width || c.height !== height) {
      c.width = width; c.height = height;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    return { width: rect.width, height: rect.height };
  }

  function fit() {
    if (!image) return;
    const size = resize(canvas, ctx);
    zoom = Math.min(size.width / image.width, size.height / image.height) * .94;
    panX = 0; panY = 0;
    $('#zoomLabel').textContent = `${Math.round(zoom * 100)}%`;
    draw();
  }

  function draw() {
    const { width, height } = resize(canvas, ctx);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0c1112'; ctx.fillRect(0, 0, width, height);
    if (!image) return;
    const w = image.width * zoom, h = image.height * zoom;
    const x = (width - w) / 2 + panX, y = (height - h) / 2 + panY;
    ctx.save();
    ctx.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
    ctx.drawImage(image, x, y, w, h);
    ctx.filter = 'none';
    if (showVesselLayer && vesselTintCanvas) { ctx.save(); ctx.globalAlpha = opacity / 100; ctx.drawImage(vesselTintCanvas, x, y, w, h); ctx.restore(); }
    if (showLesionLayer && maskTintCanvases.length) drawModelMasks(x, y, w, h);
    ctx.restore();
    $('#dimsTag').textContent = `${image.width} × ${image.height}`;
  }

  function syncLayerControls() {
    const active = showLesionLayer || showVesselLayer;
    const reset = $('[data-layer-reset]');
    reset.classList.toggle('active', !active);
    reset.setAttribute('aria-pressed', String(!active));
    document.querySelectorAll('[data-layer-toggle]').forEach(button => {
      const visible = button.dataset.layerToggle === 'lesions' ? showLesionLayer : showVesselLayer;
      button.classList.toggle('active', visible);
      button.setAttribute('aria-pressed', String(visible));
      button.disabled = button.dataset.layerToggle === 'lesions' ? !modelMasks.length : !vesselTintCanvas;
    });
  }

  function rebuildTintCanvases() {
    maskTintCanvases = modelMasks.map((mask, index) => {
      const tinted = document.createElement('canvas');
      tinted.width = mask.width; tinted.height = mask.height;
      const tctx = tinted.getContext('2d');
      tctx.drawImage(mask, 0, 0);
      const pixels = tctx.getImageData(0, 0, tinted.width, tinted.height);
      const hex=lesionTypes[index].color.slice(1),rgb=[parseInt(hex.slice(0,2),16),parseInt(hex.slice(2,4),16),parseInt(hex.slice(4,6),16)];
      for(let i=0;i<pixels.data.length;i+=4){const alpha=pixels.data[i];pixels.data[i]=rgb[0];pixels.data[i+1]=rgb[1];pixels.data[i+2]=rgb[2];pixels.data[i+3]=alpha;}
      tctx.putImageData(pixels,0,0);
      return tinted;
    });
  }

  function drawModelMasks(x, y, w, h) {
    ctx.save(); ctx.globalAlpha = opacity / 100;
    maskTintCanvases.forEach(mask => ctx.drawImage(mask, x, y, w, h));
    ctx.restore();
    if($('#showLesionLabels').checked)drawLesionLabels(x,y,w,h);
  }

  function drawLesionLabels(x,y,w,h) {
    ctx.save();ctx.font='600 13px system-ui';ctx.textBaseline='middle';
    lesionComponents.forEach((components,classIndex)=>components.forEach((component,index)=>{
      const text=`${lesionTypes[classIndex].singular} ${index+1}`,tx=x+w*component.x,ty=y+h*component.y,tw=ctx.measureText(text).width+12;
      ctx.fillStyle='#11191be8';ctx.strokeStyle=lesionTypes[classIndex].color;ctx.lineWidth=1.2;ctx.beginPath();ctx.roundRect(tx-tw/2,ty-11,tw,22,5);ctx.fill();ctx.stroke();ctx.fillStyle='#f5faf7';ctx.textAlign='center';ctx.fillText(text,tx,ty);
    }));ctx.restore();
  }

  function getMaskStats(mask) {
    const {width,height}=mask,data=mask.getContext('2d').getImageData(0,0,mask.width,mask.height).data;
    const total=width*height,visited=new Uint8Array(total),stack=new Uint32Array(total),components=[];let lesionPixels=0;
    for(let start=0;start<total;start++){
      if(visited[start]||data[start*4]===0)continue;
      visited[start]=1;let top=0;stack[top++]=start;let count=0,sumX=0,sumY=0;
      while(top){const p=stack[--top],px=p%width,py=(p/width)|0;count++;sumX+=px;sumY+=py;
        for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){if(!dx&&!dy)continue;const nx=px+dx,ny=py+dy;if(nx<0||ny<0||nx>=width||ny>=height)continue;const n=ny*width+nx;if(!visited[n]&&data[n*4]>0){visited[n]=1;stack[top++]=n;}}
      }
      lesionPixels+=count;components.push({x:(sumX/count)/width,y:(sumY/count)/height,pixels:count});
    }
    return {count:components.length,area_percent:Number((100*lesionPixels/total).toFixed(2)),components};
  }

  function renderVisitCounts() {
    let history=[];try{history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');}catch(_){history=[];}
    const rows=visits.map((visit,i)=>{const record=history[i];return `<tr><th>${visit.name}<small>${record?.date||'Sin fecha'}</small></th>${lesionTypes.map((type,k)=>`<td>${record?.counts?.[k]??'—'}</td>`).join('')}</tr>`;}).join('');
    $('#visitLesionCounts').innerHTML=`<table class="lesion-history"><thead><tr><th>Visita</th>${lesionTypes.map(type=>`<th><i style="--lesion-color:${type.color}"></i>${type.short}<small>${type.name}</small></th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
    drawTrend();
  }

  function updateSegmentationSummary() {
    if(!modelMasks.length)return;
    const stats=modelMasks.map(getMaskStats);lesionComponents=stats.map(item=>item.components);
    const counts=stats.map(item=>item.count),areas=stats.map(item=>item.area_percent);
    latestSegmentation={counts,areas,threshold:latestSegmentation?.threshold??0.3};
    const details=lesionTypes.map((type,index)=>`<div class="lesion-stat"><i style="--lesion-color:${type.color}"></i><b>${type.short}</b><span>${type.name}</span><strong>${counts[index]}</strong><small>${areas[index].toFixed(2)}% área · ${counts[index]} ${counts[index]===1?'lesión':'lesiones'}</small></div>`).join('');
    $('#analysisResult').innerHTML=`<h3>Lesiones segmentadas y etiquetadas</h3><div class="lesion-stats">${details}</div><p class="result-detail">Conteo aproximado por componentes conectados · corrige las máscaras con el pincel.</p>`;
    try{const history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');history[selected]={...history[selected],counts,areas,updated_at:new Date().toISOString()};localStorage.setItem(lesionHistoryKey,JSON.stringify(history));}catch(_){$('#saveState').textContent='No se pudo guardar el conteo local';}
    renderVisitCounts();
    draw();
  }

  function maskBrush(point, erase) {
    const index = Number($('#maskClass').value), mask = modelMasks[index];
    if (!mask) return;
    const mctx = mask.getContext('2d');
    const displayWidth = image.width * zoom;
    const radius = (Number($('#brushSize').value) / 2) * mask.width / displayWidth;
    mctx.save(); mctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
    mctx.fillStyle = '#fff'; mctx.strokeStyle = '#fff'; mctx.lineWidth = Math.max(1, radius * 2);
    mctx.lineCap = 'round'; mctx.lineJoin = 'round';
    if (!pointer?.lastMaskPoint) {
      mctx.beginPath(); mctx.arc(point.x * mask.width, point.y * mask.height, radius, 0, Math.PI * 2); mctx.fill();
    } else {
      mctx.beginPath(); mctx.moveTo(pointer.lastMaskPoint.x * mask.width, pointer.lastMaskPoint.y * mask.height); mctx.lineTo(point.x * mask.width, point.y * mask.height); mctx.stroke();
    }
    mctx.restore();
    if (pointer) pointer.lastMaskPoint = point;
    rebuildTintCanvases(); draw();
  }

  function toImagePoint(event) {
    const rect=stage.getBoundingClientRect(),size={width:rect.width,height:rect.height};
    const w=image.width*zoom,h=image.height*zoom,x=(size.width-w)/2+panX,y=(size.height-h)/2+panY;
    return {x:clamp((event.clientX-rect.left-x)/w,0,1),y:clamp((event.clientY-rect.top-y)/h,0,1),inside:event.clientX>=rect.left+x&&event.clientX<=rect.left+x+w&&event.clientY>=rect.top+y&&event.clientY<=rect.top+y+h};
  }

  function loadFile(file) {
    const error = $('#loadError'); error.textContent = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { error.textContent = 'El archivo no parece ser una imagen.'; return; }
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    fileUrl = URL.createObjectURL(file);
    const next = new Image();
    next.onload = () => {
      image = next; currentFile = file; latestPrediction=null;latestSegmentation=null;latestVesselResult=null;vesselTintCanvas=null;showLesionLayer=false;showVesselLayer=false;annotations=[];modelMasks=[];maskTintCanvases=[];maskUndoStack=[];lesionComponents=[];$('#modelPrediction').classList.add('hidden');$('#reportBtn').disabled=true;$('#reportStatus').textContent='Ejecuta al menos un modelo para habilitar el informe.';$('#analysisResult').innerHTML='<div class="result-empty">Ejecuta los modelos para analizar esta imagen.</div>';$('#vesselResult').innerHTML='<div class="result-empty">La máscara vascular y los biomarcadores aparecerán aquí.</div>';$('#vesselStatus').textContent='Imagen cargada; ya puedes segmentar los vasos.';$('#dropPrompt').classList.add('hidden');syncLayerControls();
      $('#imageTag').textContent = 'IMAGEN LOCAL · SOLO NAVEGADOR';
      $('#fileMeta').textContent = `${file.name} · ${(file.size / 1048576).toFixed(2)} MB`;
      $('#segmentStatus').textContent = 'Imagen cargada; ya puedes ejecutar los modelos.';
      fit();
    };
    next.onerror = () => { error.textContent = 'No se pudo abrir la imagen. Prueba con JPG, PNG o WEBP.'; URL.revokeObjectURL(fileUrl); fileUrl = null; };
    next.src = fileUrl;
  }

  function clearImage() {
    if (fileUrl) { URL.revokeObjectURL(fileUrl); fileUrl = null; }
    image = null; currentFile=null;latestPrediction=null;latestSegmentation=null;latestVesselResult=null;vesselTintCanvas=null;showLesionLayer=false;showVesselLayer=false;annotations=[];modelMasks=[];maskTintCanvases=[];maskUndoStack=[];lesionComponents=[];$('#modelPrediction').classList.add('hidden');$('#reportBtn').disabled=true;$('#reportStatus').textContent='Ejecuta al menos un modelo para habilitar el informe.';$('#dropPrompt').classList.remove('hidden'); $('#imageTag').textContent = 'SIN IMAGEN';syncLayerControls();
    $('#dimsTag').textContent = ''; $('#fileMeta').textContent = 'Sin imagen cargada';
    $('#analysisResult').innerHTML = '<div class="result-empty">Carga una imagen para comenzar.</div>';
    $('#vesselResult').innerHTML = '<div class="result-empty">La máscara vascular y los biomarcadores aparecerán aquí.</div>';$('#vesselStatus').textContent='Carga una retinografía para empezar.';
    draw();
  }

  function drawTrend() {
    const c = $('#trendCanvas'), g = c.getContext('2d'), { width: w, height: h } = resize(c, g);
    const pad = { l: 34, r: 16, t: 14, b: 22 }, cw = w-pad.l-pad.r, ch = h-pad.t-pad.b;
    let history=[];try{history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');}catch(_){}
    const maxCount=Math.max(2,...history.filter(Boolean).flatMap(record=>record.counts||[]));
    g.clearRect(0,0,w,h);g.font='11px system-ui';g.textAlign='right';
    [0,.5,1].forEach(f=>{const yy=pad.t+ch*f;g.strokeStyle='#2d3c3d';g.beginPath();g.moveTo(pad.l,yy);g.lineTo(w-pad.r,yy);g.stroke();g.fillStyle='#a6b7af';g.fillText(String(Math.round(maxCount*(1-f))),pad.l-6,yy+4);});
    const xs=visits.map((_,i)=>pad.l+cw*i/(visits.length-1));
    visits.forEach((_,i)=>{g.fillStyle='#a6b7af';g.textAlign='center';g.fillText(`V${i+1}`,xs[i],h-5);});
    lesionTypes.forEach((type,classIndex)=>{let started=false;g.beginPath();history.forEach((record,i)=>{if(!record||!record.counts)return;const y=pad.t+ch*(1-record.counts[classIndex]/maxCount);if(!started){g.moveTo(xs[i],y);started=true;}else g.lineTo(xs[i],y);});g.strokeStyle=type.color;g.lineWidth=2.4;g.stroke();history.forEach((record,i)=>{if(!record||!record.counts)return;const y=pad.t+ch*(1-record.counts[classIndex]/maxCount);g.fillStyle=type.color;g.beginPath();g.arc(xs[i],y,i===selected?4.5:3.2,0,Math.PI*2);g.fill();});});
  }

  function updateVisit() {
    selected = Number($('#visitSelect').value);
    clearImage();$('#segmentStatus').textContent=`Visita seleccionada: ${visits[selected].name}. Carga su retinografía para analizarla.`;
    try{const history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');$('#visitDate').value=history[selected]?.date||'';}catch(_){$('#visitDate').value='';}
    try { $('#notesInput').value = localStorage.getItem(`retinalab-note-${selected}`) || ''; } catch (_) { $('#notesInput').value = ''; }
    renderVisitCounts();
  }

  function getApiBase() {
    return (window.RETINA_API_BASE_URL || '').trim().replace(/\/$/, '');
  }

  function setApiBase(nextUrl) {
    const clean = (nextUrl || '').trim().replace(/\/$/, '');
    if (!clean || clean === getApiBase()) return false;
    window.RETINA_API_BASE_URL = clean;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('api') !== clean) {
        url.searchParams.set('api', clean);
        window.history.replaceState(null, '', url.toString());
      }
    } catch (_) {}
    return true;
  }

  async function discoverLocalApi() {
    if (!['localhost', '127.0.0.1'].includes(window.location.hostname)) return false;
    try {
      const resp = await fetch(`./backend/.runtime/local-api.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) return false;
      const info = await resp.json();
      const candidate = (info?.api_url || '').trim().replace(/\/$/, '');
      if (!candidate || candidate === getApiBase()) return false;
      const probe = await fetch(`${candidate}/openapi.json`, { cache: 'no-store' });
      if (!probe.ok) return false;
      return setApiBase(candidate);
    } catch (_) {
      return false;
    }
  }

  async function postModelRequest(path, form) {
    let apiBase = getApiBase();
    try {
      const response = await fetch(`${apiBase}${path}`, { method: 'POST', body: form });
      if (response.status === 404 && await discoverLocalApi()) {
        await checkApi();
        apiBase = getApiBase();
        return await fetch(`${apiBase}${path}`, { method: 'POST', body: form });
      }
      return response;
    } catch (err) {
      if (await discoverLocalApi()) {
        await checkApi();
        apiBase = getApiBase();
        return await fetch(`${apiBase}${path}`, { method: 'POST', body: form });
      }
      throw err;
    }
  }

  async function predictWithModel() {
    const button=$('#predictBtn'),status=$('#apiStatus'),result=$('#modelPrediction');
    if(!getApiBase())await discoverLocalApi();
    const apiBase=getApiBase();
    if(!apiBase){status.textContent='Abre la página con ?api=<URL-HTTPS-del-túnel> o configura assets/js/config.js.';return;}
    if(!currentFile){status.textContent='Carga una foto local antes de solicitar la predicción.';return;}
    button.disabled=true;status.textContent='Enviando imagen al modelo…';result.classList.add('hidden');
    const form=new FormData();form.append('file',currentFile,currentFile.name);
    try{
      const response=await postModelRequest('/api/v1/predictions/diabetic-retinopathy',form);
      const body=await response.json();if(!response.ok)throw new Error(body.detail||`Error HTTP ${response.status}`);
      latestPrediction=body;
      const ordered=[...body.probabilities].sort((a,b)=>b.probability-a.probability);
      result.innerHTML=`<h3>Predicción del modelo ResNet50</h3><p class="prediction-class">${escapeHtml(body.predicted_class)}</p><div class="probability-list">${ordered.map(item=>`<div><span>${escapeHtml(item.label)}</span><b>${(item.probability*100).toFixed(1)}%</b><i><em style="width:${Math.max(0,Math.min(100,item.probability*100))}%"></em></i></div>`).join('')}</div><p class="prediction-notice">${escapeHtml(body.notice)}</p>`;
      result.classList.remove('hidden');status.textContent='Predicción recibida del backend.';$('#reportBtn').disabled=false;$('#reportStatus').textContent='Informe disponible con los resultados ejecutados.';
    }catch(error){status.textContent=`No se pudo obtener la predicción: ${error.message}`;}
    finally{button.disabled=false;}
  }

  async function segmentWithModel() {
    const button=$('#segmentBtn'), status=$('#segmentStatus');
    if(!getApiBase()||apiSupportsSegmentation!==true)await checkApi();
    const apiBase=getApiBase();
    if(!apiBase){status.textContent='API no configurada. Abre la web con la URL del backend.';return;}
    if(apiSupportsSegmentation===false){status.textContent='La API conectada es antigua y no tiene la ruta U-Net. Reinicia Start-Demo.ps1.';return;}
    if(!currentFile){status.textContent='Carga una imagen local primero.';return;}
    button.disabled=true;status.textContent='U-Net está generando las máscaras…';
    const form=new FormData();form.append('file',currentFile,currentFile.name);
    try{
      const response=await postModelRequest('/api/v1/segmentations/diabetic-retinopathy-lesions',form);
      const body=await response.json();if(!response.ok)throw new Error(body.detail||`Error HTTP ${response.status}`);
      if(body.masks.length!==lesionTypes.length)throw new Error(`El modelo devolvió ${body.masks.length} máscaras; se esperaban cuatro clases.`);
      modelMasks=await Promise.all(body.masks.map(item=>new Promise((resolve,reject)=>{
        const maskImage=new Image();maskImage.onload=()=>{const mask=document.createElement('canvas');mask.width=maskImage.naturalWidth;mask.height=maskImage.naturalHeight;mask.getContext('2d').drawImage(maskImage,0,0);resolve(mask);};maskImage.onerror=reject;maskImage.src=`data:image/png;base64,${item.mask_png_base64}`;
      })));
      maskUndoStack=[];
      rebuildTintCanvases();showLesionLayer=true;syncLayerControls();draw();
      $('#maskLegend').innerHTML=lesionTypes.map(type=>`<i style="background:${type.color}"></i>${type.name}`).join(' · ');
      latestSegmentation={threshold:body.threshold};updateSegmentationSummary();
      status.textContent=`Máscaras generadas · ${body.width} × ${body.height}. Puedes refinarlas con el pincel.`;$('#reportBtn').disabled=false;$('#reportStatus').textContent='Informe disponible con ResNet50, U-Net y/o pix2pix si se ejecutaron.';
    }catch(error){status.textContent=error.message==='Not Found'?'La API conectada no incluye U-Net. Reinicia Start-Demo.ps1.':`No se pudo segmentar: ${error.message}`;}
    finally{button.disabled=false;}
  }

  async function segmentVessels() {
    const button=$('#vesselBtn'), status=$('#vesselStatus');
    if(!getApiBase()||apiSupportsVessels!==true)await checkApi();
    const apiBase=getApiBase();
    if(!apiBase){status.textContent='API no configurada. Abre la web con la URL del backend.';return;}
    if(apiSupportsVessels===false){status.textContent='La API conectada no incluye el modelo vascular. Reinicia Start-Demo.ps1.';return;}
    if(!currentFile){status.textContent='Carga una retinografía primero.';return;}
    button.disabled=true;status.textContent='Pix2pix está segmentando la red vascular y calculando métricas…';
    const form=new FormData();form.append('file',currentFile,currentFile.name);
    try{
      const response=await postModelRequest('/api/v1/segmentations/vessels',form);
      const body=await response.json();if(!response.ok)throw new Error(body.detail||`Error HTTP ${response.status}`);
      const maskImage=new Image();
      await new Promise((resolve,reject)=>{maskImage.onload=resolve;maskImage.onerror=reject;maskImage.src=`data:image/png;base64,${body.mask_png_base64}`;});
      vesselTintCanvas=document.createElement('canvas');vesselTintCanvas.width=maskImage.naturalWidth;vesselTintCanvas.height=maskImage.naturalHeight;
      const vctx=vesselTintCanvas.getContext('2d');vctx.drawImage(maskImage,0,0);const pixels=vctx.getImageData(0,0,vesselTintCanvas.width,vesselTintCanvas.height);for(let i=0;i<pixels.data.length;i+=4){const a=pixels.data[i];pixels.data[i]=255;pixels.data[i+1]=255;pixels.data[i+2]=255;pixels.data[i+3]=a;}vctx.putImageData(pixels,0,0);
      latestVesselResult={model:body.model,threshold:body.threshold_uint8,biomarkers:body.biomarkers,width:body.width,height:body.height};
      const labels={area_percent:['Área vascular','%'],vessel_density_percent:['Densidad vascular','%'],skeleton_length_px:['Longitud del esqueleto','px'],estimated_mean_width_px:['Calibre medio estimado','px'],endpoints:['Extremos',''],bifurcations:['Bifurcaciones',''],perimeter_px:['Perímetro','px'],mean_tortuosity:['Tortuosidad media','índice'],median_tortuosity:['Tortuosidad mediana','índice'],mean_branch_angle_degrees:['Ángulo medio de ramificación','°']};
      const cards=Object.entries(labels).map(([key,[label,unit]])=>{const value=body.biomarkers[key];return `<div class="biomarker"><span>${label}</span><strong>${value===null||value===undefined?'—':value}</strong><small>${unit}</small></div>`;}).join('');
      $('#vesselResult').innerHTML=`<div class="biomarker-grid">${cards}</div><p class="result-detail">Máscara ${body.mask_width} × ${body.mask_height} · umbral de salida uint8 ≥ ${body.threshold_uint8} · ${escapeHtml(body.biomarkers.calibration)}</p><p class="prediction-notice">${escapeHtml(body.biomarkers.method_note)}</p>`;
      showVesselLayer=true;syncLayerControls();draw();status.textContent='Segmentación completada; activa o combina la capa de vasos con las lesiones.';$('#reportBtn').disabled=false;$('#reportStatus').textContent='Informe disponible con ResNet50, U-Net y/o pix2pix si se ejecutaron.';
    }catch(error){status.textContent=error.message==='Not Found'?'La API no incluye la ruta vascular. Reinicia Start-Demo.ps1.':`No se pudo segmentar la red vascular: ${error.message}`;}
    finally{button.disabled=false;}
  }

  async function checkApi(allowDiscover = true) {
    const status=$('#apiStatus');
    if(!getApiBase()&&allowDiscover)await discoverLocalApi();
    let base=getApiBase();
    if(!base)return;
    status.textContent='Comprobando API…';
    try{
      let [response,docsResponse]=await Promise.all([fetch(`${base}/api/health`,{cache:'no-store'}),fetch(`${base}/openapi.json`,{cache:'no-store'})]);
      if((!response.ok||!docsResponse.ok)&&allowDiscover&&await discoverLocalApi()){
        base=getApiBase();
        [response,docsResponse]=await Promise.all([fetch(`${base}/api/health`,{cache:'no-store'}),fetch(`${base}/openapi.json`,{cache:'no-store'})]);
      }
      const health=await response.json();
      const docs=docsResponse.ok?await docsResponse.json():null;
      if(docs?.paths){
        apiSupportsSegmentation=Boolean(docs.paths['/api/v1/segmentations/diabetic-retinopathy-lesions']);
        apiSupportsVessels=Boolean(docs.paths['/api/v1/segmentations/vessels']);
        if((!apiSupportsSegmentation||!apiSupportsVessels)&&allowDiscover&&await discoverLocalApi()){
          return await checkApi(false);
        }
      }else{
        apiSupportsSegmentation=null;apiSupportsVessels=null;
      }
      status.textContent=`API · ResNet50 ${health.model_loaded?'listo':'no disponible'} · U-Net ${health.segmenter_loaded?'listo':'no disponible'} · vasos ${health.vessel_model_loaded?'listo':'no disponible'}${apiSupportsVessels===false?' · API antigua':''}`;
    }catch(_){
      if(allowDiscover&&await discoverLocalApi())return await checkApi(false);
      apiSupportsSegmentation=null;apiSupportsVessels=null;
      status.textContent='API no disponible · comprueba la URL o inicia Start-Demo.ps1.';
    }
  }

  function escapeHtml(text) { return String(text).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char])); }
  function captureReportSnapshot(layerLabel, includeLesions = false, includeVessels = false) {
    if (!image || !image.width || !image.height) return null;
    try {
      const maxDim = 640;
      const scale = Math.min(1, maxDim / Math.max(image.width, image.height));
      const w = Math.max(1, Math.round(image.width * scale));
      const h = Math.max(1, Math.round(image.height * scale));
      const off = document.createElement('canvas');
      off.width = w; off.height = h;
      const octx = off.getContext('2d');
      octx.fillStyle = '#0c1112';
      octx.fillRect(0, 0, w, h);
      octx.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
      octx.drawImage(image, 0, 0, w, h);
      octx.filter = 'none';
      if (includeVessels && vesselTintCanvas) {
        octx.save(); octx.globalAlpha = opacity / 100;
        octx.drawImage(vesselTintCanvas, 0, 0, w, h);
        octx.restore();
      }
      if (includeLesions && maskTintCanvases.length) {
        octx.save(); octx.globalAlpha = opacity / 100;
        maskTintCanvases.forEach((m) => octx.drawImage(m, 0, 0, w, h));
        octx.restore();
      }
      const dataUrl = off.toDataURL('image/jpeg', 0.86);
      const b64 = dataUrl.split(',')[1];
      if (!b64) return null;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return { bytes, width: w, height: h, layerLabel };
    } catch (_) {
      return null;
    }
  }

  function captureReportSnapshots() {
    const snapshots = [];
    const original = captureReportSnapshot('Retinografía original');
    if (original) snapshots.push(original);
    if (latestSegmentation && maskTintCanvases.length) {
      const lesions = captureReportSnapshot('Segmentación U-Net · lesiones', true, false);
      if (lesions) snapshots.push(lesions);
    }
    if (latestVesselResult && vesselTintCanvas) {
      const vessels = captureReportSnapshot('Segmentación pix2pix · vasos', false, true);
      if (vessels) snapshots.push(vessels);
    }
    if (latestSegmentation && latestVesselResult && maskTintCanvases.length && vesselTintCanvas) {
      const combined = captureReportSnapshot('Superposición combinada · lesiones + vasos', true, true);
      if (combined) snapshots.push(combined);
    }
    return snapshots;
  }

  function prepareReport() {
    if(!latestPrediction&&!modelMasks.length&&!latestVesselResult)return;
    if(!window.RetinaPdfReport){$('#reportStatus').textContent='No se pudo cargar el generador PDF.';return;}
    let history=[];try{history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');}catch(_){}
    window.RetinaPdfReport.download({
      reportDate:new Date().toLocaleDateString('es-ES'),
      reportImage:$('#fileMeta').textContent,
      annotationsCount:annotations.length,
      visitName:visits[selected].name,
      visitDate:$('#visitDate').value||history[selected]?.date||null,
      snapshots:captureReportSnapshots(),
      prediction:latestPrediction,
      segmentation:latestSegmentation,
      vessel:latestVesselResult,
      lesionTypes,
      visits,
      history,
      note:$('#notesInput').value
    },`retinalab-informe-visita-${selected+1}.pdf`);
    $('#reportStatus').textContent='Informe generado con los modelos ejecutados e imágenes independientes de las capas disponibles.';
  }

  $('#fileInput').addEventListener('change', event => { loadFile(event.target.files[0]); event.target.value = ''; });
  stage.addEventListener('dragenter', event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); stage.classList.add('file-dragging'); } });
  stage.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect='copy'; stage.classList.add('file-dragging'); } });
  stage.addEventListener('dragleave', event => { if (!stage.contains(event.relatedTarget)) stage.classList.remove('file-dragging'); });
  stage.addEventListener('drop', event => { if (event.dataTransfer.files.length) { event.preventDefault(); stage.classList.remove('file-dragging'); loadFile(event.dataTransfer.files[0]); } });
  $('#zoomIn').addEventListener('click', () => setZoom(zoom * 1.2));
  $('#zoomOut').addEventListener('click', () => setZoom(zoom / 1.2));
  function setZoom(value) { if (!image) return; zoom = clamp(value, .12, 7); $('#zoomLabel').textContent = `${Math.round(zoom*100)}%`; draw(); }
  $('#fitBtn').addEventListener('click', fit); $('#clearBtn').addEventListener('click', clearImage);
  stage.addEventListener('pointerdown', event => {
    if (!image) return;
    const point=toImagePoint(event); if(!point.inside)return;
    if(tool==='brush-add'||tool==='brush-erase'){const index=Number($('#maskClass').value),mask=modelMasks[index];if(!mask){$('#segmentStatus').textContent='Ejecuta primero la segmentación U-Net.';return;}maskUndoStack.push({index,pixels:mask.getContext('2d').getImageData(0,0,mask.width,mask.height)});if(maskUndoStack.length>10)maskUndoStack.shift();annotations.push({tipo:tool,clase:lesionTypes[index].name});pointer={lastMaskPoint:null};stage.setPointerCapture(event.pointerId);maskBrush(point,tool==='brush-erase');return;}
    pointer = {x:event.clientX,y:event.clientY,px:panX,py:panY}; stage.setPointerCapture(event.pointerId); stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', event => {
    if(pointer&&(tool==='brush-add'||tool==='brush-erase')){const point=toImagePoint(event);if(point.inside)maskBrush(point,tool==='brush-erase');return;}
    if (pointer) { panX=pointer.px+event.clientX-pointer.x; panY=pointer.py+event.clientY-pointer.y; draw(); }
  });
  stage.addEventListener('pointerup', () => { if(pointer&&(tool==='brush-add'||tool==='brush-erase'))updateSegmentationSummary();pointer=null; stage.classList.remove('dragging'); });
  document.querySelectorAll('[data-tool]').forEach(button=>button.addEventListener('click',()=>{tool=button.dataset.tool;stage.dataset.tool=tool;document.querySelectorAll('[data-tool]').forEach(item=>item.classList.toggle('active',item===button));}));
  stage.addEventListener('pointercancel',()=>{pointer=null;stage.classList.remove('dragging');draw();});
  $('#undoAnnotation').addEventListener('click',()=>{const previous=maskUndoStack.pop();if(previous&&modelMasks[previous.index]){modelMasks[previous.index].getContext('2d').putImageData(previous.pixels,0,0);annotations.pop();rebuildTintCanvases();updateSegmentationSummary();}draw();});
  $('#clearAnnotations').addEventListener('click',()=>{annotations=[];maskUndoStack=[];modelMasks.forEach(mask=>mask.getContext('2d').clearRect(0,0,mask.width,mask.height));rebuildTintCanvases();updateSegmentationSummary();draw();});
  $('#brushSize').addEventListener('input',event=>{$('#brushSizeOut').value=`${event.target.value} px`;});
  $('[data-layer-reset]').addEventListener('click',()=>{showLesionLayer=false;showVesselLayer=false;syncLayerControls();draw();});
  document.querySelectorAll('[data-layer-toggle]').forEach(button=>button.addEventListener('click',()=>{if(button.dataset.layerToggle==='lesions')showLesionLayer=!showLesionLayer;else showVesselLayer=!showVesselLayer;syncLayerControls();draw();}));
  $('#showLesionLabels').addEventListener('change',draw);
  [['brightness','brightnessOut','brightness'],['contrast','contrastOut','contrast'],['opacity','opacityOut','opacity']].forEach(([id,out,key]) => $(`#${id}`).addEventListener('input',event=>{window[key]=Number(event.target.value);$(`#${out}`).value=`${event.target.value}%`;if(key==='opacity')opacity=Number(event.target.value);else if(key==='brightness')brightness=Number(event.target.value);else contrast=Number(event.target.value);draw();}));
  $('#visitSelect').innerHTML = visits.map((visit,i)=>`<option value="${i}">${visit.name}</option>`).join('');
  $('#trendLegend').innerHTML=lesionTypes.map(type=>`<span><i style="background:${type.color}"></i>${type.short}</span>`).join('');
  $('#visitSelect').addEventListener('change', updateVisit);
  $('#visitDate').addEventListener('change',()=>{try{const history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');history[selected]={...history[selected],date:$('#visitDate').value||null};localStorage.setItem(lesionHistoryKey,JSON.stringify(history));renderVisitCounts();}catch(_){$('#saveState').textContent='No se pudo guardar la fecha local';}});
  $('#predictBtn').addEventListener('click', predictWithModel);
  $('#segmentBtn').addEventListener('click', segmentWithModel);
  $('#vesselBtn').addEventListener('click', segmentVessels);
  $('#reportBtn').addEventListener('click', prepareReport);
  $('#saveBtn').addEventListener('click', () => { try { localStorage.setItem(`retinalab-note-${selected}`, $('#notesInput').value); $('#saveState').textContent='Guardado en este navegador'; } catch (_) { $('#saveState').textContent='No se pudo guardar localmente'; } });
  $('#exportBtn').addEventListener('click', () => {
    let history=[];try{history=JSON.parse(localStorage.getItem(lesionHistoryKey)||'[]');}catch(_){}
    const visit=visits[selected], data={proyecto:'RetinaLab Demo',aviso:'Prototipo experimental; no usar para diagnóstico ni decisiones clínicas.',caso:'DEMO-024',visita:visit.name,fecha:$('#visitDate').value||null,prediccion_resnet50:latestPrediction,segmentacion_unet:latestSegmentation?{modelo:'ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5',conteos:Object.fromEntries(lesionTypes.map((type,i)=>[type.name,latestSegmentation.counts[i]])),areas_porcentaje:Object.fromEntries(lesionTypes.map((type,i)=>[type.name,latestSegmentation.areas[i]])),umbral:latestSegmentation.threshold}:null,segmentacion_vasos:latestVesselResult,seguimiento_por_visita:visits.map((visit,i)=>({visita:visit.name,fecha:history[i]?.date||null,conteos:history[i]?.counts?Object.fromEntries(lesionTypes.map((type,k)=>[type.name,history[i].counts[k]])):null})),anotaciones:annotations,nota:$('#notesInput').value,imagen:image?$('#fileMeta').textContent:null,exportado_en:new Date().toISOString()};
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download=`retinalab-demo-visita-${selected+1}.json`;a.click();URL.revokeObjectURL(url);
  });
  [['brightness','brightnessOut'],['contrast','contrastOut'],['opacity','opacityOut']].forEach(([id,out])=>{$(`#${out}`).value=`${$(`#${id}`).value}%`;});
  window.addEventListener('resize',()=>{draw();drawTrend();});
  window.addEventListener('focus',()=>{checkApi();});
  makeDemo(); updateVisit(); checkApi();
})();
