(() => {
  'use strict';

  const PAGE_W = 595.28;
  const PAGE_H = 841.89;
  const MARGIN = 40;
  const CONTENT_W = PAGE_W - MARGIN * 2;
  const BOTTOM_LIMIT = 64;

  const WIN_ANSI_EXTRA = new Map([
    [0x20AC, 0x80],
    [0x2026, 0x85],
    [0x2013, 0x96],
    [0x2014, 0x97],
  ]);

  function toWinAnsiBytes(text) {
    const out = [];
    const str = String(text ?? '');
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 0x20 && code <= 0x7E) {
        if (code === 0x28 || code === 0x29 || code === 0x5C) out.push(0x5C);
        out.push(code);
      } else if (code >= 0xA0 && code <= 0xFF) {
        out.push(code);
      } else if (WIN_ANSI_EXTRA.has(code)) {
        out.push(WIN_ANSI_EXTRA.get(code));
      } else if (code === 0x09 || code === 0x0A || code === 0x0D) {
        out.push(0x20);
      } else {
        out.push(0x2D);
      }
    }
    return out;
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i += 1) {
      out[i] = str.charCodeAt(i) & 0xFF;
    }
    return out;
  }

  function concatBytes(chunks) {
    let total = 0;
    chunks.forEach((c) => { total += c.length; });
    const result = new Uint8Array(total);
    let offset = 0;
    chunks.forEach((c) => {
      result.set(c, offset);
      offset += c.length;
    });
    return result;
  }

  function estimateCharWidth(ch, size, bold) {
    if ('ilI.,:;\'!| '.includes(ch)) return size * 0.28;
    if ('fjrt()-/'.includes(ch)) return size * 0.36;
    if ('mwMW@%'.includes(ch)) return size * (bold ? 0.86 : 0.80);
    if (ch >= 'A' && ch <= 'Z') return size * (bold ? 0.68 : 0.64);
    return size * (bold ? 0.56 : 0.52);
  }

  function estimateWidth(text, size, bold) {
    let total = 0;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i += 1) {
      total += estimateCharWidth(s[i], size, bold);
    }
    return total;
  }

  function wrapLines(text, maxWidth, size, bold = false) {
    const paragraphs = String(text ?? '').split(/\r?\n/);
    const lines = [];
    paragraphs.forEach((para) => {
      const trimmed = para.trim();
      if (!trimmed) {
        lines.push('');
        return;
      }
      const words = trimmed.split(/\s+/);
      let current = '';
      words.forEach((word) => {
        const candidate = current ? `${current} ${word}` : word;
        if (estimateWidth(candidate, size, bold) <= maxWidth) {
          current = candidate;
        } else {
          if (current) lines.push(current);
          if (estimateWidth(word, size, bold) <= maxWidth) {
            current = word;
          } else {
            let chunk = '';
            for (const ch of word) {
              if (estimateWidth(chunk + ch, size, bold) > maxWidth && chunk) {
                lines.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            current = chunk;
          }
        }
      });
      if (current) lines.push(current);
    });
    return lines.length ? lines : [''];
  }

  function truncateText(text, maxWidth, size, bold = false) {
    let label = String(text ?? '—');
    while (label.length > 3 && estimateWidth(label, size, bold) > maxWidth) {
      label = `${label.slice(0, -4)}...`;
    }
    return label;
  }

  function pdfColor(hex) {
    const clean = hex.replace('#', '');
    const r = (parseInt(clean.slice(0, 2), 16) / 255).toFixed(3);
    const g = (parseInt(clean.slice(2, 4), 16) / 255).toFixed(3);
    const b = (parseInt(clean.slice(4, 6), 16) / 255).toFixed(3);
    return `${r} ${g} ${b}`;
  }

  function buildPdfDocument(data) {
    const pageOpsList = [];
    const reportSnapshots = (data.snapshots || (data.snapshot ? [data.snapshot] : []))
      .filter((snapshot) => snapshot && snapshot.bytes && snapshot.width && snapshot.height);
    const coverSnapshot = reportSnapshots[0] || null;
    let ops = [];
    let y = PAGE_H - MARGIN;

    const pushTo = (targetOps, chunk) => {
      targetOps.push(typeof chunk === 'string' ? asciiBytes(chunk) : chunk);
    };
    const pushOp = (chunk) => pushTo(ops, chunk);

    function newPage(isContinuation = true) {
      if (ops.length) pageOpsList.push(ops);
      ops = [];
      y = PAGE_H - MARGIN;
      if (isContinuation) {
        drawText('RETINALAB · UNIDAD DE IMAGEN RETINIANA', MARGIN, y - 9, 8.5, { bold: true, color: '#1b5571' });
        drawText(`Caso DEMO-024 · ${data.visitName}`, MARGIN + CONTENT_W, y - 9, 8.5, { color: '#5c6f7b', align: 'right' });
        drawLine(MARGIN, y - 15, MARGIN + CONTENT_W, y - 15, '#c9d7e0', 0.8);
        y -= 26;
      }
    }

    function ensureSpace(heightNeeded) {
      if (y - heightNeeded < BOTTOM_LIMIT) newPage(true);
    }

    function drawRect(x, topY, w, h, fillHex, strokeHex = null, lineWidth = 0.75, target = ops) {
      const bottomY = topY - h;
      pushTo(target, 'q\n');
      if (fillHex) pushTo(target, `${pdfColor(fillHex)} rg\n`);
      if (strokeHex) pushTo(target, `${pdfColor(strokeHex)} RG\n${lineWidth} w\n`);
      pushTo(target, `${x.toFixed(2)} ${bottomY.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re `);
      if (fillHex && strokeHex) pushTo(target, 'B\n');
      else if (fillHex) pushTo(target, 'f\n');
      else pushTo(target, 'S\n');
      pushTo(target, 'Q\n');
    }

    function drawCircle(cx, cy, r, fillHex, target = ops) {
      const k = 0.5522847498 * r;
      pushTo(target, `q\n${pdfColor(fillHex)} rg\n`);
      pushTo(target, `${(cx + r).toFixed(2)} ${cy.toFixed(2)} m\n`);
      pushTo(target, `${(cx + r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx + k).toFixed(2)} ${(cy + r).toFixed(2)} ${cx.toFixed(2)} ${(cy + r).toFixed(2)} c\n`);
      pushTo(target, `${(cx - k).toFixed(2)} ${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx - r).toFixed(2)} ${cy.toFixed(2)} c\n`);
      pushTo(target, `${(cx - r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx - k).toFixed(2)} ${(cy - r).toFixed(2)} ${cx.toFixed(2)} ${(cy - r).toFixed(2)} c\n`);
      pushTo(target, `${(cx + k).toFixed(2)} ${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx + r).toFixed(2)} ${cy.toFixed(2)} c\nf\nQ\n`);
    }

    function drawLine(x1, y1, x2, y2, strokeHex = '#cfdbe3', lineWidth = 0.75, target = ops) {
      pushTo(target, `q\n${pdfColor(strokeHex)} RG\n${lineWidth} w\n${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S\nQ\n`);
    }

    function drawText(text, x, baselineY, size, opts = {}, target = ops) {
      const { bold = false, color = '#162836', align = 'left' } = opts;
      let tx = x;
      if (align === 'right') tx = x - estimateWidth(text, size, bold);
      else if (align === 'center') tx = x - estimateWidth(text, size, bold) / 2;
      const fontRef = bold ? '/F2' : '/F1';
      pushTo(target, `BT\n${fontRef} ${size} Tf\n${pdfColor(color)} rg\n1 0 0 1 ${tx.toFixed(2)} ${baselineY.toFixed(2)} Tm\n(`);
      pushTo(target, new Uint8Array(toWinAnsiBytes(text)));
      pushTo(target, ') Tj\nET\n');
    }

    function drawSectionHeader(num, title, subtitle = '') {
      ensureSpace(38);
      y -= 8;
      drawRect(MARGIN, y, 20, 16, '#154d6b');
      drawText(num, MARGIN + 10, y - 11.5, 8.5, { bold: true, color: '#ffffff', align: 'center' });
      drawText(title, MARGIN + 27, y - 12, 11.5, { bold: true, color: '#0f2c3f' });
      if (subtitle) {
        drawText(subtitle, MARGIN + CONTENT_W, y - 11.5, 8.5, { color: '#5c7280', align: 'right' });
      }
      drawLine(MARGIN, y - 20, MARGIN + CONTENT_W, y - 20, '#bfd0db', 0.9);
      y -= 27;
    }

    function drawParagraph(text, size = 9.5, color = '#324856', bold = false) {
      const lines = wrapLines(text, CONTENT_W, size, bold);
      const lineH = size * 1.45;
      lines.forEach((line) => {
        ensureSpace(lineH);
        if (line) drawText(line, MARGIN, y - size, size, { bold, color });
        y -= lineH;
      });
    }

    function drawTable(headers, rows, colRatios, aligns = [], opts = {}) {
      const { rowH = 20, headH = 22, fontSize = 9, colorDots = null, barCol = -1 } = opts;
      const colWidths = colRatios.map((r) => r * CONTENT_W);

      const drawHeaderRow = () => {
        drawRect(MARGIN, y, CONTENT_W, headH, '#e8eff4', '#c7d6e0', 0.6);
        let cx = MARGIN;
        headers.forEach((h, idx) => {
          const al = aligns[idx] || 'left';
          const tx = al === 'right' ? cx + colWidths[idx] - 8 : cx + 8;
          drawText(h, tx, y - 14.5, fontSize, { bold: true, color: '#14384f', align: al });
          cx += colWidths[idx];
        });
        y -= headH;
      };

      ensureSpace(headH + rowH);
      drawHeaderRow();

      rows.forEach((row, rIdx) => {
        if (y - rowH < BOTTOM_LIMIT) {
          newPage(true);
          drawHeaderRow();
        }
        drawRect(MARGIN, y, CONTENT_W, rowH, rIdx % 2 === 1 ? '#f6f9fb' : '#ffffff');
        drawLine(MARGIN, y - rowH, MARGIN + CONTENT_W, y - rowH, '#dce5eb', 0.5);
        let cx = MARGIN;
        row.forEach((cell, idx) => {
          if (idx === barCol && typeof cell === 'number') {
            const barMaxW = colWidths[idx] - 16;
            const barY = y - 12.5;
            drawRect(cx + 8, barY + 5, barMaxW, 6, '#e2ebf0');
            const fillW = Math.max(1.5, Math.min(barMaxW, barMaxW * cell));
            drawRect(cx + 8, barY + 5, fillW, 6, rIdx === 0 ? '#186a8c' : '#6aa2ba');
          } else {
            const al = aligns[idx] || 'left';
            let padL = 8;
            if (idx === 0 && colorDots && colorDots[rIdx]) {
              drawCircle(cx + 12, y - rowH / 2, 3.2, colorDots[rIdx]);
              padL = 21;
            }
            const tx = al === 'right' ? cx + colWidths[idx] - 8 : cx + padL;
            const maxCellW = colWidths[idx] - padL - 8;
            const label = truncateText(cell, maxCellW, fontSize, idx === 0 && opts.boldFirst);
            drawText(label, tx, y - 13.5, fontSize, {
              bold: Boolean(idx === 0 && opts.boldFirst),
              color: '#1b2e3b',
              align: al,
            });
          }
          cx += colWidths[idx];
        });
        y -= rowH;
      });
      y -= 8;
    }

    // ======================== HOSPITAL HEADER ========================
    drawRect(MARGIN, y, CONTENT_W, 56, '#0f2c3f');
    drawRect(MARGIN, y - 56, CONTENT_W, 3.5, '#2b8cad');
    drawText('SERVICIO DE OFTALMOLOGÍA · UNIDAD DE IMAGEN RETINIANA', MARGIN + 14, y - 18, 8.5, { bold: true, color: '#9ed2e6' });
    drawText('INFORME DE ANÁLISIS DE RETINOGRAFÍA', MARGIN + 14, y - 37, 15, { bold: true, color: '#ffffff' });
    drawText('Sistema experimental de apoyo al cribado · RetinaLab', MARGIN + 14, y - 49, 8.5, { color: '#c4d8e4' });

    drawText(`CASO: DEMO-024`, MARGIN + CONTENT_W - 14, y - 19, 9, { bold: true, color: '#ffffff', align: 'right' });
    drawText(`Emisión: ${data.reportDate}`, MARGIN + CONTENT_W - 14, y - 33, 8.5, { color: '#d7e6ef', align: 'right' });
    drawText('Uso: Investigación', MARGIN + CONTENT_W - 14, y - 46, 8, { color: '#9ed2e6', align: 'right' });
    y -= 68;

    // ======================== STUDY METADATA & FUNDUS SNAPSHOT ========================
    const hasSnapshot = Boolean(coverSnapshot);
    const imgBoxW = hasSnapshot ? 154 : 0;
    const infoW = hasSnapshot ? CONTENT_W - imgBoxW - 12 : CONTENT_W;
    const blockH = 112;

    drawRect(MARGIN, y, infoW, blockH, '#f5f8fa', '#cbd9e2', 0.75);
    drawText('DATOS DEL ESTUDIO', MARGIN + 10, y - 15, 8.5, { bold: true, color: '#154d6b' });
    drawLine(MARGIN + 10, y - 20, MARGIN + infoW - 10, y - 20, '#d6e2ea', 0.6);

    const metaRows = [
      ['Paciente / Caso:', 'DEMO-024 (caso de demostración)'],
      ['Visita evaluada:', `${data.visitName}${data.visitDate ? ` (${data.visitDate})` : ''}`],
      ['Imagen analizada:', data.reportImage],
      ['Modalidad:', 'Retinografía digital · fondo de ojo'],
      ['Anotaciones manuales:', `${data.annotationsCount} trazos de revisión`],
    ];
    metaRows.forEach(([k, v], idx) => {
      const ry = y - 34 - idx * 15.5;
      drawText(k, MARGIN + 10, ry, 8.8, { bold: true, color: '#334d5c' });
      drawText(truncateText(v, infoW - 122, 8.8), MARGIN + 114, ry, 8.8, { color: '#172936' });
    });

    if (hasSnapshot) {
      const ix = MARGIN + infoW + 12;
      drawRect(ix, y, imgBoxW, blockH, '#0d151a', '#b6c8d4', 0.8);
      const padImg = 6;
      const maxW = imgBoxW - padImg * 2;
      const maxH = blockH - 22;
      const scale = Math.min(maxW / coverSnapshot.width, maxH / coverSnapshot.height);
      const drawW = coverSnapshot.width * scale;
      const drawH = coverSnapshot.height * scale;
      const imgX = ix + (imgBoxW - drawW) / 2;
      const imgBottomY = y - 6 - drawH - (maxH - drawH) / 2;
      pushOp(`q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${imgX.toFixed(2)} ${imgBottomY.toFixed(2)} cm\n/Im1 Do\nQ\n`);
      drawText(
        truncateText(`Capa: ${coverSnapshot.layerLabel}`, imgBoxW - 10, 7.5),
        ix + imgBoxW / 2,
        y - blockH + 5.5,
        7.5,
        { color: '#c4d5df', align: 'center' }
      );
    }
    y -= blockH + 12;

    // ======================== EXECUTIVE KPI SUMMARY ========================
    const kpiW = (CONTENT_W - 16) / 3;
    const kpiH = 52;
    const topProb = data.prediction
      ? [...data.prediction.probabilities].sort((a, b) => b.probability - a.probability)[0]
      : null;
    const totalLesions = data.segmentation
      ? data.segmentation.counts.reduce((acc, n) => acc + n, 0)
      : null;
    const totalArea = data.segmentation
      ? data.segmentation.areas.reduce((acc, n) => acc + n, 0).toFixed(2)
      : null;

    const kpis = [
      {
        label: 'GRADO RETINOPATÍA',
        value: data.prediction ? data.prediction.predicted_class : 'No evaluado',
        sub: topProb ? `Confianza softmax: ${(topProb.probability * 100).toFixed(1)} %` : 'Modelo ResNet50 sin ejecutar',
        accent: '#186a8c',
      },
      {
        label: 'LESIONES U-NET',
        value: totalLesions !== null ? `${totalLesions} detectadas` : 'No evaluado',
        sub: totalArea !== null ? `Área afectada total: ${totalArea} %` : 'Segmentación U-Net sin ejecutar',
        accent: '#277a63',
      },
      {
        label: 'VASCULATURA PIX2PIX',
        value: data.vessel ? `${data.vessel.biomarkers.area_percent} % área` : 'No evaluado',
        sub: data.vessel ? `Tortuosidad: ${data.vessel.biomarkers.mean_tortuosity ?? '—'} · Bif.: ${data.vessel.biomarkers.bifurcations ?? '—'}` : 'Modelo vascular sin ejecutar',
        accent: '#4a5d82',
      },
    ];

    kpis.forEach((kpi, idx) => {
      const kx = MARGIN + idx * (kpiW + 8);
      drawRect(kx, y, kpiW, kpiH, '#ffffff', '#ccd9e2', 0.7);
      drawRect(kx, y, kpiW, 3.2, kpi.accent);
      drawText(kpi.label, kx + 9, y - 14, 7.8, { bold: true, color: '#566d7c' });
      drawText(truncateText(kpi.value, kpiW - 18, 11.5, true), kx + 9, y - 30, 11.5, { bold: true, color: '#0f2c3f' });
      drawText(truncateText(kpi.sub, kpiW - 18, 8), kx + 9, y - 43, 8, { color: '#586e7b' });
    });
    y -= kpiH + 10;

    // ======================== 01. RESNET50 ========================
    drawSectionHeader('01', 'Clasificación de Retinopatía Diabética', 'Modelo ResNet50');
    if (data.prediction) {
      const ordered = [...data.prediction.probabilities].sort((a, b) => b.probability - a.probability);
      const probRows = ordered.map((p) => [
        p.label,
        p.probability,
        `${(p.probability * 100).toFixed(2)} %`,
      ]);
      drawTable(
        ['Categoría clínica (escala de 5 grados)', 'Distribución softmax', 'Probabilidad'],
        probRows,
        [0.48, 0.34, 0.18],
        ['left', 'left', 'right'],
        { barCol: 1, boldFirst: true }
      );
    } else {
      drawParagraph('No se ejecutó la clasificación automática con ResNet50 para esta imagen.', 9.5, '#596e7a');
      y -= 4;
    }

    // ======================== 02. U-NET LESIONS ========================
    drawSectionHeader('02', `Cuantificación de Lesiones Retinianas`, `Modelo U-Net · ${data.visitName}`);
    if (data.segmentation) {
      const segRows = data.lesionTypes.map((type, idx) => [
        type.name,
        type.short,
        String(data.segmentation.counts[idx]),
        `${data.segmentation.areas[idx].toFixed(2)} %`,
      ]);
      drawTable(
        ['Tipo de lesión', 'Sigla', 'Conteo', 'Área relativa'],
        segRows,
        [0.48, 0.14, 0.18, 0.20],
        ['left', 'right', 'right', 'right'],
        { colorDots: data.lesionTypes.map((t) => t.color), boldFirst: true }
      );
      drawParagraph(
        `Parámetros de segmentación: umbral de activación U-Net = ${data.segmentation.threshold}. Conteo estimado por componentes conectados sobre la máscara revisada.`,
        8.5,
        '#556b78'
      );
      y -= 4;
    } else {
      drawParagraph('No se ejecutó la segmentación de lesiones con U-Net para esta imagen.', 9.5, '#596e7a');
      y -= 4;
    }

    // ======================== 03. VASCULATURE ========================
    drawSectionHeader('03', 'Biomarcadores Morfométricos Vasculares', data.vessel ? data.vessel.model : 'Pix2pix');
    if (data.vessel) {
      const b = data.vessel.biomarkers || {};
      const fmt = (v, unit = '') => (v === null || v === undefined ? '—' : `${v}${unit ? ` ${unit}` : ''}`);
      const vesselPairs = [
        ['Área vascular', fmt(b.area_percent, '%'), 'Tortuosidad media', fmt(b.mean_tortuosity)],
        ['Densidad vascular', fmt(b.vessel_density_percent, '%'), 'Tortuosidad mediana', fmt(b.median_tortuosity)],
        ['Longitud del esqueleto', fmt(b.skeleton_length_px, 'px'), 'Ángulo medio ramificación', fmt(b.mean_branch_angle_degrees, '°')],
        ['Calibre medio estimado', fmt(b.estimated_mean_width_px, 'px'), 'Ángulos evaluados', fmt(b.branch_angle_samples)],
        ['Bifurcaciones', fmt(b.bifurcations), 'Extremos terminales', fmt(b.endpoints)],
        ['Perímetro vascular', fmt(b.perimeter_px, 'px'), 'Calibración espacial', fmt(b.calibration)],
      ];
      drawTable(
        ['Parámetro geométrico', 'Medición', 'Parámetro geométrico', 'Medición'],
        vesselPairs,
        [0.31, 0.19, 0.31, 0.19],
        ['left', 'right', 'left', 'right'],
        { rowH: 19, fontSize: 8.5 }
      );
      if (b.method_note) {
        drawParagraph(b.method_note, 8.5, '#556b78');
      }
      y -= 4;
    } else {
      drawParagraph('No se ejecutó el análisis vascular con pix2pix para esta imagen.', 9.5, '#596e7a');
      y -= 4;
    }

    // ======================== 04. LONGITUDINAL FOLLOW-UP ========================
    drawSectionHeader('04', 'Evolución Longitudinal por Visita', 'Registro de seguimiento');
    const visitHeaders = ['Visita', 'Fecha', ...data.lesionTypes.map((t) => t.short), 'Total'];
    const visitRows = data.visits.map((v, i) => {
      const rec = data.history[i];
      const counts = data.lesionTypes.map((_, k) => rec?.counts?.[k]);
      const hasCounts = counts.every((c) => typeof c === 'number');
      const total = hasCounts ? String(counts.reduce((a, b) => a + b, 0)) : '—';
      return [
        v.name,
        rec?.date || 'Sin fecha',
        ...counts.map((c) => (c ?? '—')),
        total,
      ];
    });
    drawTable(
      visitHeaders,
      visitRows,
      [0.34, 0.18, 0.09, 0.09, 0.09, 0.09, 0.12],
      ['left', 'left', 'right', 'right', 'right', 'right', 'right'],
      { boldFirst: true }
    );

    // ======================== 05. CLINICAL NOTES ========================
    drawSectionHeader('05', 'Observaciones y Comentarios');
    const noteText = (data.note || '').trim() || 'Sin observaciones registradas para esta visita.';
    const noteLines = wrapLines(noteText, CONTENT_W - 20, 9.5, false);
    const noteBoxH = Math.max(36, noteLines.length * 14 + 16);
    ensureSpace(noteBoxH + 10);
    drawRect(MARGIN, y, CONTENT_W, noteBoxH, '#f6f9fb', '#ccd9e2', 0.7);
    noteLines.forEach((line, idx) => {
      if (line) drawText(line, MARGIN + 10, y - 17 - idx * 14, 9.5, { color: '#1b2e3b' });
    });
    y -= noteBoxH + 12;

    reportSnapshots.slice(1).forEach((snapshot, idx) => {
      const imageIndex = idx + 1;
      newPage(true);
      drawSectionHeader(`A${idx + 1}`, snapshot.layerLabel, `Imagen independiente ${idx + 1} de ${reportSnapshots.length - 1}`);
      const maxW = CONTENT_W - 12;
      const maxH = Math.max(200, Math.min(610, y - BOTTOM_LIMIT - 70));
      const scale = Math.min(maxW / snapshot.width, maxH / snapshot.height);
      const drawW = snapshot.width * scale;
      const drawH = snapshot.height * scale;
      const boxH = drawH + 32;
      const topY = y - 8;
      drawRect(MARGIN, topY, CONTENT_W, boxH, '#10191f', '#b6c8d4', 0.8);
      const imageX = MARGIN + (CONTENT_W - drawW) / 2;
      const imageBottomY = topY - 16 - drawH;
      pushOp(`q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${imageX.toFixed(2)} ${imageBottomY.toFixed(2)} cm\n/Im${imageIndex + 1} Do\nQ\n`);
      drawText(snapshot.layerLabel, MARGIN + CONTENT_W / 2, topY - boxH + 8, 8, { color: '#ffffff', align: 'center' });
      y = topY - boxH - 16;
    });

    if (ops.length) pageOpsList.push(ops);

    // ======================== HOSPITAL FOOTER ON EVERY PAGE ========================
    const totalPages = pageOpsList.length;
    pageOpsList.forEach((pageOps, idx) => {
      const fy = 46;
      drawLine(MARGIN, fy, MARGIN + CONTENT_W, fy, '#bfd0db', 0.7, pageOps);
      drawText(
        'AVISO DE INVESTIGACIÓN: Documento generado por el prototipo experimental RetinaLab. No emitido por un centro sanitario; no constituye diagnóstico médico.',
        MARGIN,
        fy - 11,
        7.5,
        { color: '#5c6e7a' },
        pageOps
      );
      drawText(
        `Página ${idx + 1} de ${totalPages}`,
        MARGIN + CONTENT_W,
        fy - 22,
        8,
        { bold: true, color: '#2b4d63', align: 'right' },
        pageOps
      );
      drawText(
        `RetinaLab · Caso DEMO-024 · ${data.reportDate}`,
        MARGIN,
        fy - 22,
        7.5,
        { color: '#718490' },
        pageOps
      );
    });

    const pageStreams = pageOpsList.map((list) => concatBytes(list));
    return serializePdf(pageStreams, reportSnapshots);
  }

  function serializePdf(pageStreams, snapshots) {
    const objects = [];
    const images = (snapshots || []).filter((snapshot) => snapshot && snapshot.bytes && snapshot.bytes.length);
    const firstPageObjId = 5 + images.length;
    const pageCount = pageStreams.length;
    const kidsRefs = [];
    for (let i = 0; i < pageCount; i += 1) {
      kidsRefs.push(`${firstPageObjId + i * 2} 0 R`);
    }

    objects.push(asciiBytes('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
    objects.push(asciiBytes(`2 0 obj\n<< /Type /Pages /Kids [${kidsRefs.join(' ')}] /Count ${pageCount} >>\nendobj\n`));
    objects.push(asciiBytes('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n'));
    objects.push(asciiBytes('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n'));

    images.forEach((snapshot, idx) => {
      objects.push(concatBytes([
        asciiBytes(`${5 + idx} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${snapshot.width} /Height ${snapshot.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${snapshot.bytes.length} >>\nstream\n`),
        snapshot.bytes,
        asciiBytes('\nendstream\nendobj\n'),
      ]));
    });

    const xobjectEntries = images.map((_, idx) => `/Im${idx + 1} ${5 + idx} 0 R`).join(' ');
    const xobjectResource = images.length ? ` /XObject << ${xobjectEntries} >>` : '';
    pageStreams.forEach((streamBytes, idx) => {
      const pageId = firstPageObjId + idx * 2;
      const contentId = pageId + 1;
      objects.push(asciiBytes(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjectResource} >> /Contents ${contentId} 0 R >>\nendobj\n`
      ));
      objects.push(concatBytes([
        asciiBytes(`${contentId} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`),
        streamBytes,
        asciiBytes('\nendstream\nendobj\n'),
      ]));
    });

    const header = asciiBytes('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    const parts = [header];
    const offsets = [0];
    let pos = header.length;

    objects.forEach((objBytes) => {
      offsets.push(pos);
      parts.push(objBytes);
      pos += objBytes.length;
    });

    const xrefOffset = pos;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \r\n`;
    for (let i = 1; i <= objects.length; i += 1) {
      xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \r\n`;
    }
    const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    parts.push(asciiBytes(xref + trailer));
    return concatBytes(parts);
  }

  window.RetinaPdfReport = {
    build: buildPdfDocument,
    download(data, filename) {
      const bytes = buildPdfDocument(data);
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename || 'retinalab-informe.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
})();
