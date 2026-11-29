import { MapCallout, MascotSpeaker, Point } from '../story/types';

export interface ViewportRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OpeningClosingLayout {
  headerBottom: number;
  footerTop: number;
  heroTitleCenterY: number;
  openingMascotY: number;
  hookBannerCenterY: number;
  closingCtaCenterY: number;
  closingMascotY: number;
  duoSpread: number;
}

export interface MascotTransformState {
  x: number;
  y: number;
  angle: number | null;
  lookX: number;
  lookY: number;
  scale: number;
}

export interface DuoMascotPlacement {
  joni: MascotTransformState;
  maslum: MascotTransformState;
}

export function computeOpeningAndClosingLayout(params: {
  width: number;
  height: number;
  isPortrait: boolean;
  uiScale: number;
  hasHeaderButtons: boolean;
}): OpeningClosingLayout {
  const { width, height, isPortrait, uiScale, hasHeaderButtons } = params;
  const s = uiScale;

  // Safe vertical envelope below top-left editorial header (+ control bar in live DOM)
  const headerBottom = hasHeaderButtons
    ? isPortrait
      ? 234 * s
      : 192 * s
    : isPortrait
      ? 214 * s
      : 152 * s;

  // Safe vertical envelope above bottom speaker kicker + karaoke subtitle + progress bar
  const footerTop = height - (isPortrait ? (hasHeaderButtons ? 236 : 292) : 172) * s;

  const duoSpread = (isPortrait ? (width < 640 && !hasHeaderButtons ? 48 : 50) : 64) * s;

  // Opening Stack (top -> bottom): Hero Title -> Shouting Mascots -> Hook Banner
  // Designed so Hero Title (~82px tall), Shouting Mascots (~118px span with shout badge/jump),
  // and Hook Banner (~58px tall) never collide with header, footer, or each other.
  const hookBannerCenterY = Math.max(headerBottom + 190 * s, footerTop - 38 * s);
  let openingMascotY = hookBannerCenterY - 90 * s;
  let heroTitleCenterY = openingMascotY - 118 * s;

  const minHeroCenterY = headerBottom + 48 * s;
  if (heroTitleCenterY < minHeroCenterY) {
    // Tight viewport height fallback: compress stack smoothly without touching header or footer
    const avail = Math.max(180 * s, hookBannerCenterY - 30 * s - (headerBottom + 44 * s));
    heroTitleCenterY = headerBottom + 44 * s;
    openingMascotY = heroTitleCenterY + avail * 0.52;
  }

  // Closing Stack (top -> bottom): Sungkem Mascots -> Like/Follow/Komen CTA Bar
  const closingCtaCenterY = Math.max(headerBottom + 120 * s, footerTop - 30 * s);
  const closingMascotY = Math.max(headerBottom + 56 * s, closingCtaCenterY - 82 * s);

  return {
    headerBottom,
    footerTop,
    heroTitleCenterY,
    openingMascotY,
    hookBannerCenterY,
    closingCtaCenterY,
    closingMascotY,
    duoSpread,
  };
}

function circleRectOverlapArea(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rect: ViewportRect,
): number {
  const ox = Math.max(0, Math.min(cx + rx, rect.right) - Math.max(cx - rx, rect.left));
  const oy = Math.max(0, Math.min(cy + ry, rect.bottom) - Math.max(cy - ry, rect.top));
  return ox * oy;
}

export function computeDuoMascotPlacement(params: {
  width: number;
  height: number;
  isPortrait: boolean;
  uiScale: number;
  hasHeaderButtons: boolean;
  mapTransform: { tx: number; ty: number; scale: number };
  targetPoint: Point;
  activeSpeaker: MascotSpeaker;
  callouts: MapCallout[];
  hasDialogue?: boolean;
}): DuoMascotPlacement {
  const {
    width,
    height,
    isPortrait,
    uiScale: s,
    hasHeaderButtons,
    mapTransform,
    targetPoint,
    activeSpeaker,
    callouts,
    hasDialogue = true,
  } = params;

  const targetScreenX = targetPoint[0] * mapTransform.scale + mapTransform.tx;
  const targetScreenY = targetPoint[1] * mapTransform.scale + mapTransform.ty;

  // Protected HUD exclusion rectangles (with generous breathing margin)
  const headerBottom = hasHeaderButtons
    ? isPortrait
      ? 238 * s
      : 196 * s
    : isPortrait
      ? 216 * s
      : 156 * s;
  const headerRight = isPortrait ? width : Math.min(width, 670 * s);
  const headerRect: ViewportRect = {
    left: 0,
    top: 0,
    right: headerRight,
    bottom: headerBottom,
  };

  const compassRect: ViewportRect = {
    left: width - (isPortrait ? 118 : 138) * s,
    top: 0,
    right: width,
    bottom: (isPortrait ? 128 : 144) * s,
  };

  const footerTop = height - (isPortrait ? (hasHeaderButtons ? 236 : 292) : 172) * s;
  const footerRect: ViewportRect = {
    left: 0,
    top: footerTop,
    right: width,
    bottom: height,
  };

  // Projected map callout bubble rectangles (bottom-center anchored at (c.x, c.y))
  const calloutRects: ViewportRect[] = callouts.map((c) => {
    const cx = c.x * mapTransform.scale + mapTransform.tx;
    const cy = c.y * mapTransform.scale + mapTransform.ty;
    const boxW = Math.max(108, c.text.length * 7.6 + 34) * mapTransform.scale;
    const boxH = 34 * mapTransform.scale;
    return {
      left: cx - boxW * 0.5 - 14 * s,
      top: cy - boxH - 14 * s,
      right: cx + boxW * 0.5 + 14 * s,
      bottom: cy + 12 * s,
    };
  });

  const primaryRadiusX = 52 * s;
  const primaryRadiusY = 54 * s;
  const companionRadiusX = 44 * s;
  const companionRadiusY = 46 * s;

  const minX = 52 * s;
  const maxX = Math.max(minX + 10, width - 52 * s);
  const minY = (isPortrait ? 248 : 112) * s;
  const maxY = Math.max(minY + 30, footerTop - 46 * s);

  const clampX = (x: number) => Math.max(minX, Math.min(maxX, x));
  const clampY = (y: number) => Math.max(minY, Math.min(maxY, y));

  const placeLeftPref = targetScreenX > width * 0.46;
  const placeAbovePref = targetScreenY > height * 0.44;
  const sxDir = placeLeftPref ? -1 : 1;
  const syDir = placeAbovePref ? -1 : 1;

  // Ordered candidate offsets around targetScreen + safe open-sky/margin fallbacks
  const candidateOffsets: [number, number][] = [
    [sxDir * 106 * s, syDir * 82 * s],
    [sxDir * 124 * s, syDir * 36 * s],
    [sxDir * 94 * s, -syDir * 86 * s],
    [-sxDir * 106 * s, syDir * 82 * s],
    [-sxDir * 124 * s, syDir * 36 * s],
    [-sxDir * 100 * s, -syDir * 84 * s],
    [0, syDir * 118 * s],
    [0, -syDir * 118 * s],
    [sxDir * 156 * s, 0],
    [-sxDir * 156 * s, 0],
    [sxDir * 138 * s, syDir * 126 * s],
    [-sxDir * 138 * s, syDir * 126 * s],
  ];

  const primaryCandidates: { x: number; y: number; prefOrder: number }[] = candidateOffsets.map(
    ([ox, oy], idx) => ({
      x: clampX(targetScreenX + ox),
      y: clampY(targetScreenY + oy),
      prefOrder: idx,
    }),
  );

  // Add open-corner safe fallbacks so even dense callouts/headers always leave a clean zero-overlap zone
  const safeGridX = [width * 0.16, width * 0.5, width * 0.84];
  const safeGridY = [
    Math.max(minY, headerBottom + 56 * s),
    (Math.max(minY, headerBottom + 50 * s) + maxY) * 0.5,
    maxY - 6 * s,
  ];
  let gridIdx = candidateOffsets.length;
  for (const gy of safeGridY) {
    for (const gx of safeGridX) {
      primaryCandidates.push({ x: clampX(gx), y: clampY(gy), prefOrder: gridIdx++ });
    }
  }

  const scoreSingle = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    avoidRingRadius: number,
  ): number => {
    let penalty = 0;
    penalty += circleRectOverlapArea(cx, cy, rx, ry, headerRect) * 14;
    penalty += circleRectOverlapArea(cx, cy, rx, ry, compassRect) * 14;
    penalty += circleRectOverlapArea(cx, cy, rx, ry, footerRect) * 16;
    for (const cr of calloutRects) {
      penalty += circleRectOverlapArea(cx, cy, rx, ry, cr) * 12;
    }

    const ringDist = Math.hypot(cx - targetScreenX, cy - targetScreenY);
    if (ringDist < avoidRingRadius) {
      const deficit = avoidRingRadius - ringDist;
      penalty += deficit * deficit * 4.5;
    }
    return penalty;
  };

  let bestScore = Number.POSITIVE_INFINITY;
  let bestPrimary = { x: primaryCandidates[0].x, y: primaryCandidates[0].y };
  let bestCompanion = { x: clampX(primaryCandidates[0].x + 76 * s), y: primaryCandidates[0].y };

  for (const pc of primaryCandidates) {
    const pPenalty = scoreSingle(pc.x, pc.y, primaryRadiusX, primaryRadiusY, 64 * s);
    const distScore = Math.hypot(pc.x - targetScreenX, pc.y - targetScreenY) * 0.12;
    const prefScore = pc.prefOrder * 4.5;

    if (!hasDialogue) {
      const total = pPenalty + distScore + prefScore;
      if (total < bestScore) {
        bestScore = total;
        bestPrimary = { x: pc.x, y: pc.y };
        bestCompanion = { x: pc.x, y: pc.y };
      }
      continue;
    }

    const outerDir = pc.x > targetScreenX ? 1 : -1;
    const compOffsets: [number, number][] = [
      [outerDir * 78 * s, syDir * 14 * s],
      [outerDir * 78 * s, -syDir * 18 * s],
      [-outerDir * 78 * s, syDir * 14 * s],
      [-outerDir * 78 * s, -syDir * 18 * s],
      [outerDir * 60 * s, syDir * 58 * s],
      [outerDir * 60 * s, -syDir * 58 * s],
      [0, syDir * 78 * s],
      [0, -syDir * 78 * s],
    ];

    for (let ci = 0; ci < compOffsets.length; ci++) {
      const [cox, coy] = compOffsets[ci];
      const cx = Math.max(46 * s, Math.min(width - 46 * s, pc.x + cox));
      const cy = clampY(pc.y + coy);

      const cPenalty = scoreSingle(cx, cy, companionRadiusX, companionRadiusY, 56 * s);
      const duoDist = Math.hypot(cx - pc.x, cy - pc.y);
      const sepPenalty = duoDist < 70 * s ? (70 * s - duoDist) * (70 * s - duoDist) * 18 : 0;
      const total = pPenalty + cPenalty + sepPenalty + distScore + prefScore + ci * 2.5;

      if (total < bestScore) {
        bestScore = total;
        bestPrimary = { x: pc.x, y: pc.y };
        bestCompanion = { x: cx, y: cy };
      }
    }
  }

  const dx = targetScreenX - bestPrimary.x;
  const dy = targetScreenY - bestPrimary.y;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const dist = Math.hypot(dx, dy);
  const intensity = Math.min(1, dist / (120 * s));

  const cdx = targetScreenX - bestCompanion.x;
  const cdy = targetScreenY - bestCompanion.y;
  const cDist = Math.hypot(cdx, cdy);
  const cInt = Math.min(1, cDist / (120 * s));

  const primaryEntry: MascotTransformState = {
    x: bestPrimary.x,
    y: bestPrimary.y,
    angle,
    lookX: dist > 1 ? (dx / dist) * intensity : 0,
    lookY: dist > 1 ? (dy / dist) * intensity : 0,
    scale: 1,
  };
  const companionEntry: MascotTransformState = {
    x: bestCompanion.x,
    y: bestCompanion.y,
    angle: null,
    lookX: cDist > 1 ? (cdx / cDist) * cInt : 0,
    lookY: cDist > 1 ? (cdy / cDist) * cInt : 0,
    scale: 0.84,
  };

  return hasDialogue && activeSpeaker === 'maslum'
    ? { maslum: primaryEntry, joni: companionEntry }
    : { joni: primaryEntry, maslum: companionEntry };
}
