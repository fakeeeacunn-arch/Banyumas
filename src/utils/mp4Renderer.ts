import { ACTIVE_STORY, DISTRICTS, ERAS } from '../story/activeStory';
import { LOCKED_PRESET, getMascotVoiceProfile } from '../story/lockedPreset';
import { MascotPose, MascotSpeaker, Point, StoryDistrict, StoryEra } from '../story/types';
import {
  buildOrganicPolygonPath2D,
  buildSeamCubicChain,
  easeCinematicRiver,
  edgeKey,
  evalGrowingCubicSeamPath2D,
} from './bezierMorph';
import { SubtitleWordEmphasis, getSubtitleWordEmphasis } from './hookHighlight';
import { computeOpeningAndClosingLayout } from './mascotPlacement';
import { SentenceTiming } from './sound';

export interface MascotRenderPos {
  x: number;
  y: number;
  angle: number | null;
  lookX: number;
  lookY: number;
  scale?: number;
}

export interface RenderFrameState {
  globalTimeSec: number;
  eraIndex: number;
  prevEraIndex: number;
  eraLocalMs: number;
  morphEased: number;
  isMorphingNow: boolean;
  hasBoundaryMorph: boolean;
  showCallouts: boolean;
  calloutElapsedMs: number;
  narrationProgress: number;
  narrationAmplitude: number;
  isTalking: boolean;
  sentenceTimings: SentenceTiming[];
  activeSentenceIndex: number;
  activeSentence: SentenceTiming;
  localProgress: number;
  activeWordLimit: number;
  cameraFocus: { cx: number; cy: number; zoom: number };
  activeTargetPoint: Point;
  activeFocusIds?: string[];
  activeFocusColor?: string | null;
  focusWeights?: Record<string, number>;
  mascotPos: MascotRenderPos;
  masLumPos?: MascotRenderPos;
  hasDialogue?: boolean;
  activeSpeaker?: MascotSpeaker;
  joniPose?: MascotPose;
  masLumPose?: MascotPose;
  isOpeningShout: boolean;
  isClosingSungkem: boolean;
  closingElapsedMs: number;
  particles: SparkleParticle[];
}

export interface SparkleParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  color: string;
  alpha: number;
  decay: number;
}

const DISTRICT_BY_ID = new Map(DISTRICTS.map((d) => [d.id, d]));
const SORTED_DISTRICTS = [...DISTRICTS].sort((a, b) => a.labelPos[1] - b.labelPos[1]);

function hexToRgb(color: string): [number, number, number] {
  if (color.startsWith('#')) {
    const clean = color.replace('#', '');
    const num = parseInt(clean, 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }
  const match = color.match(/\d+/g);
  if (match && match.length >= 3) {
    return [Number(match[0]), Number(match[1]), Number(match[2])];
  }
  return [14, 165, 233];
}

function lerpHex(hexA: string, hexB: string, t: number): string {
  if (t <= 0) return hexA;
  if (t >= 1) return hexB;
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  return `rgb(${Math.round(r1 + (r2 - r1) * t)}, ${Math.round(g1 + (g2 - g1) * t)}, ${Math.round(b1 + (b2 - b1) * t)})`;
}

function darkenColor(color: string, factor: number): string {
  const [r, g, b] = hexToRgb(color);
  return `rgb(${Math.round(r * factor)}, ${Math.round(g * factor)}, ${Math.round(b * factor)})`;
}

function getElevationFactor(dist: StoryDistrict): number {
  const latNorm = Math.min(1, Math.max(0, (dist.labelPos[1] - 195) / 365));
  const zoneBoost =
    dist.zone === 'Pegunungan Selatan' ? 0.24 : dist.zone === 'Dataran Tengah' ? 0.08 : 0;
  return Math.min(1, latNorm * 0.78 + zoneBoost);
}

function getDistrictStateAtEra(dist: StoryDistrict, idx: number) {
  const isSplit = dist.splitEra === undefined || idx >= dist.splitEra;
  const isAutonomous = dist.autonomyEra === undefined || idx >= dist.autonomyEra;
  const isTransferred = dist.exTerritoryEra !== undefined && idx >= dist.exTerritoryEra;
  const parent = dist.parentId ? DISTRICT_BY_ID.get(dist.parentId) : undefined;
  const fill = isTransferred
    ? LOCKED_PRESET.palette.externalFill
    : !isAutonomous
      ? LOCKED_PRESET.palette.mergedFill
      : isSplit
        ? dist.color
        : parent?.color ?? dist.color;
  return { isSplit, isAutonomous, isTransferred, fill };
}

function findDistrictRevealOrigin(
  dist: StoryDistrict,
  era: StoryEra,
): { origin: Point; maxRadius: number } {
  const ptSet = new Set(dist.pts.map((p) => `${p[0]},${p[1]}`));
  let origin: Point = dist.labelPos;
  for (const seam of era.splitSeams) {
    const match = seam.points.find((sp) => ptSet.has(`${sp[0]},${sp[1]}`));
    if (match) {
      origin = match;
      break;
    }
  }
  let maxRadius = 40;
  for (const pt of dist.pts) {
    const d = Math.hypot(pt[0] - origin[0], pt[1] - origin[1]);
    if (d > maxRadius) maxRadius = d;
  }
  return { origin, maxRadius: maxRadius + 16 };
}

/** Evaluates CSS cubic-bezier(p1x, p1y, p2x, p2y) accurately for smooth camera/target motion */
export function cubicBezierEase(t: number, p1x = 0.22, p1y = 1, p2x = 0.36, p2y = 1): number {
  const x = Math.max(0, Math.min(1, t));
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  const sampleX = (u: number) =>
    3 * (1 - u) * (1 - u) * u * p1x + 3 * (1 - u) * u * u * p2x + u * u * u;
  const sampleDX = (u: number) =>
    3 * (1 - u) * (1 - u) * p1x + 6 * (1 - u) * u * (p2x - p1x) + 3 * u * u * (1 - p2x);
  const sampleY = (u: number) =>
    3 * (1 - u) * (1 - u) * u * p1y + 3 * (1 - u) * u * u * p2y + u * u * u;

  let u = x;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - x;
    const dx = sampleDX(u);
    if (Math.abs(err) < 1e-5 || Math.abs(dx) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / dx));
  }
  return sampleY(u);
}

export function computeMapTransform(
  width: number,
  height: number,
  focus: { cx: number; cy: number; zoom: number },
) {
  const isPortrait = height > width;
  const { minScale } = LOCKED_PRESET.canvas;
  const baseFitWidth = isPortrait ? 740 : LOCKED_PRESET.canvas.baseFitWidth;
  const baseFitHeight = isPortrait ? 740 : LOCKED_PRESET.canvas.baseFitHeight;
  const cameraCenterYRatio = isPortrait ? 0.44 : LOCKED_PRESET.canvas.cameraCenterYRatio;
  const baseScale = Math.min(width / baseFitWidth, height / baseFitHeight);
  const scale = Math.max(minScale, baseScale * focus.zoom);
  const tx = width / 2 - focus.cx * scale;
  const ty = height * cameraCenterYRatio - focus.cy * scale;
  return { tx, ty, scale };
}

type OffscreenCanvasLike = HTMLCanvasElement | OffscreenCanvas;
type OffscreenCanvasFactory = (width: number, height: number) => OffscreenCanvasLike | null;

let customOffscreenCanvasFactory: OffscreenCanvasFactory | null = null;

export function setMp4OffscreenCanvasFactory(factory: OffscreenCanvasFactory | null): void {
  customOffscreenCanvasFactory = factory;
  viewportLayerCache = null;
  mapStaticLayersCache = null;
  settledEraDistrictsCache = null;
  softCloudSprite = undefined;
  targetRingBaseSprite = undefined;
  settledHeaderCache.clear();
  subtitleLayoutCache.clear();
  calloutSpriteCache.clear();
}

function createCacheCanvas(width: number, height: number): OffscreenCanvasLike | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (customOffscreenCanvasFactory) {
    return customOffscreenCanvasFactory(w, h);
  }
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(w, h);
  }
  return null;
}

function getCacheCtx(canvas: OffscreenCanvasLike): CanvasRenderingContext2D | null {
  return canvas.getContext('2d') as unknown as CanvasRenderingContext2D | null;
}

interface StaticPathCache {
  mascot: {
    armSleeve: Path2D;
    hand: Path2D;
    sash: Path2D;
    jacket: Path2D;
    lapel: Path2D;
    collar: Path2D;
    sweat: Path2D;
    browL: Path2D;
    browR: Path2D;
    sungkemEyeL: Path2D;
    sungkemEyeR: Path2D;
    eyeSparkleCentered: Path2D;
    nose: Path2D;
    blangkonCrown: Path2D;
    blangkonPleats: Path2D;
    blangkonDiamonds: Path2D;
    blangkonBand: Path2D;
    blangkonStitch: Path2D;
    iketFlapL: Path2D;
    iketFlapR: Path2D;
    shoutArmL: Path2D;
    shoutArmR: Path2D;
    shoutPalmL: Path2D;
    shoutPalmR: Path2D;
    sungkemSleeveL: Path2D;
    sungkemSleeveR: Path2D;
    sungkemPalms: Path2D;
  };
  maslum: {
    armSleeve: Path2D;
    hand: Path2D;
    fillingBase: Path2D;
    body: Path2D;
    foldSeam: Path2D;
    foldHighlight: Path2D;
    scarf: Path2D;
    scarfTail: Path2D;
    sweat: Path2D;
    browL: Path2D;
    browR: Path2D;
    sungkemEyeL: Path2D;
    sungkemEyeR: Path2D;
    iketanFlapL: Path2D;
    iketanKnot: Path2D;
    iketanCrown: Path2D;
    iketanPleats: Path2D;
    iketanDiamonds: Path2D;
    iketanBand: Path2D;
    shoutArmL: Path2D;
    shoutArmR: Path2D;
    shoutPalmL: Path2D;
    shoutPalmR: Path2D;
    sungkemSleeveL: Path2D;
    sungkemSleeveR: Path2D;
    sungkemPalms: Path2D;
  };
  compass: {
    ne: Path2D;
    sw: Path2D;
    se: Path2D;
    nw: Path2D;
    n: Path2D;
    s: Path2D;
    e: Path2D;
    w: Path2D;
  };
}

let cachedStaticPaths: StaticPathCache | null = null;

function getStaticPaths(): StaticPathCache {
  if (cachedStaticPaths) return cachedStaticPaths;
  cachedStaticPaths = {
    mascot: {
      armSleeve: new Path2D('M 23 -5 L 47 -4.2 L 47 4.2 L 23 5 Z'),
      hand: new Path2D(
        'M 47 -3.4 L 54 -2.8 C 57.5 -2.4 58.5 -0.8 58.5 0 C 58.5 0.8 57.5 2.4 54 2.8 L 47 3.4 Z',
      ),
      sash: new Path2D('M 25 94 Q 50 100 75 94 L 73 101 Q 50 106 27 101 Z'),
      jacket: new Path2D('M 23 95 C 23 78 32 71 50 71 C 68 71 77 78 77 95 Q 50 100 23 95 Z'),
      lapel: new Path2D('M 41 72 L 54 79 L 54 96'),
      collar: new Path2D('M 38 70.5 Q 50 75.5 62 70.5 L 60 76 Q 50 80.5 40 76 Z'),
      sweat: new Path2D(
        'M 73.5 34.5 C 76.4 39.2 77.2 42.4 74.6 44.2 C 72.2 45.6 69.8 43.4 70.8 40.5 Z',
      ),
      browL: new Path2D('M 33.5 38.2 Q 39 35 44.5 37.8'),
      browR: new Path2D('M 55.5 37.8 Q 61 35 66.5 38.2'),
      sungkemEyeL: new Path2D('M 33.6 46.8 Q 39 40.8 44.4 46.8'),
      sungkemEyeR: new Path2D('M 55.6 46.8 Q 61 40.8 66.4 46.8'),
      eyeSparkleCentered: new Path2D('M 0 -2.2 L 0.6 -0.6 L 2.2 0 L 0.6 0.6 L 0 2.2 L -0.6 0.6 L -2.2 0 L -0.6 -0.6 Z'),
      nose: new Path2D('M 48.8 50.8 Q 50 52.8 51.4 51.6'),
      blangkonCrown: new Path2D(
        'M 19.5 35.5 C 20 21 32 14 50 9 C 68 14 80 21 80.5 35.5 Q 50 28 19.5 35.5 Z',
      ),
      blangkonPleats: new Path2D('M 50 10 L 50 29 M 34 18.5 L 42 29 M 66 18.5 L 58 29'),
      blangkonDiamonds: new Path2D(
        'M 35 22.5 L 39 18.5 L 43 22.5 L 39 26.5 Z M 46 20 L 50 16 L 54 20 L 50 24 Z M 57 22.5 L 61 18.5 L 65 22.5 L 61 26.5 Z',
      ),
      blangkonBand: new Path2D(
        'M 19.5 34.5 Q 50 26.5 80.5 34.5 L 79 39.2 Q 50 32 21 39.2 Z',
      ),
      blangkonStitch: new Path2D('M 24 33 Q 50 27.2 76 33'),
      iketFlapL: new Path2D('M 21.5 27 Q 11.5 22 12.5 34 L 22 35 Z'),
      iketFlapR: new Path2D('M 78.5 27 Q 88.5 22 87.5 34 L 78 35 Z'),
      shoutArmL: new Path2D(
        'M 23.5 85.5 C 12.5 79 11 66 17.5 56.5 L 25 60 C 21 67 22.5 74.5 28 77.5 Z',
      ),
      shoutArmR: new Path2D(
        'M 76.5 85.5 C 87.5 79 89 66 82.5 56.5 L 75 60 C 79 67 77.5 74.5 72 77.5 Z',
      ),
      shoutPalmL: new Path2D(
        'M 18.2 57.5 C 15.8 51.5 17.8 45.2 21.8 45.4 C 24.4 45.5 26 49 25.6 54.5 L 24.2 58.6 Z',
      ),
      shoutPalmR: new Path2D(
        'M 81.8 57.5 C 84.2 51.5 82.2 45.2 78.2 45.4 C 75.6 45.5 74 49 74.4 54.5 L 75.8 58.6 Z',
      ),
      sungkemSleeveL: new Path2D(
        'M 22.5 83.5 Q 28 93.5 44.5 86.5 L 46.2 79.2 Q 33.5 82.5 26 75.5 Z',
      ),
      sungkemSleeveR: new Path2D(
        'M 77.5 83.5 Q 72 93.5 55.5 86.5 L 53.8 79.2 Q 66.5 82.5 74 75.5 Z',
      ),
      sungkemPalms: new Path2D(
        'M 50 65.5 C 46.2 67.2 44.2 74.5 45.2 83.2 L 50 86.2 L 54.8 83.2 C 55.8 74.5 53.8 67.2 50 65.5 Z',
      ),
    },
    maslum: {
      armSleeve: new Path2D('M 25 -4.8 L 49 -4 L 49 4 L 25 4.8 Z'),
      hand: new Path2D(
        'M 49 -3.3 L 57 -2.7 C 60.5 -2.3 61.5 -0.8 61.5 0 C 61.5 0.8 60.5 2.3 57 2.7 L 49 3.3 Z',
      ),
      fillingBase: new Path2D('M 25.5 81.5 Q 50 93.5 74.5 81.5 L 70 90 Q 50 100 30 90 Z'),
      body: new Path2D(
        'M 50 24 C 70 24 84 38 84 58 C 84 78 70 92 50 92 C 30 92 16 78 16 58 C 16 38 30 24 50 24 Z',
      ),
      foldSeam: new Path2D('M 16.8 63.5 Q 50 56.5 83.2 65.5 L 81.6 72 Q 50 64 18.4 70.5 Z'),
      foldHighlight: new Path2D('M 21 63.5 Q 50 57 79 65.5'),
      scarf: new Path2D('M 18.5 70.5 Q 50 79 81.5 70.5 L 78.5 77 Q 50 85 21.5 77 Z'),
      scarfTail: new Path2D('M 62 75 L 70 85 L 65 87 L 58 77 Z'),
      sweat: new Path2D(
        'M 71.5 36.5 C 74.4 41.2 75.2 44.4 72.6 46.2 C 70.2 47.6 67.8 45.4 68.8 42.5 Z',
      ),
      browL: new Path2D('M 33.5 39.8 Q 39 36.5 44.5 39.5'),
      browR: new Path2D('M 55.5 39.5 Q 61 36.5 66.5 39.8'),
      sungkemEyeL: new Path2D('M 33.6 47.8 Q 39 41.8 44.4 47.8'),
      sungkemEyeR: new Path2D('M 55.6 47.8 Q 61 41.8 66.4 47.8'),
      iketanFlapL: new Path2D('M 25.5 27.5 Q 15.5 23 16.5 33 L 25.5 34 Z'),
      iketanKnot: new Path2D('M 74.5 27.5 Q 84.5 23 83.5 33 L 74.5 34 Z'),
      iketanCrown: new Path2D(
        'M 24.5 34 C 25 21 35 14.5 50 10 C 65 14.5 75 21 75.5 34 Q 50 28 24.5 34 Z',
      ),
      iketanPleats: new Path2D('M 50 11 L 50 28.5 M 37 19.5 L 43.5 28.5 M 63 19.5 L 56.5 28.5'),
      iketanDiamonds: new Path2D(
        'M 35 23 L 38.5 19.5 L 42 23 L 38.5 26.5 Z M 46.5 20.5 L 50 17 L 53.5 20.5 L 50 24 Z M 58 23 L 61.5 19.5 L 65 23 L 61.5 26.5 Z',
      ),
      iketanBand: new Path2D('M 23.5 33 Q 50 26.2 76.5 33 L 75 37.8 Q 50 31.5 25 37.8 Z'),
      shoutArmL: new Path2D(
        'M 22 76 C 11 70 9.5 58 16.5 50.5 L 23.5 54 C 20 60 21.5 66.5 26 70 Z',
      ),
      shoutArmR: new Path2D(
        'M 78 76 C 89 70 90.5 58 83.5 50.5 L 76.5 54 C 80 60 78.5 66.5 74 70 Z',
      ),
      shoutPalmL: new Path2D(
        'M 17 51.5 C 14.5 45.5 16.5 40 20.5 40.2 C 23 40.3 24.5 43.8 24.2 49 L 22.8 52.8 Z',
      ),
      shoutPalmR: new Path2D(
        'M 83 51.5 C 85.5 45.5 83.5 40 79.5 40.2 C 77 40.3 75.5 43.8 75.8 49 L 77.2 52.8 Z',
      ),
      sungkemSleeveL: new Path2D('M 21 76 Q 27 87.5 44.5 81.5 L 46.2 74.5 Q 32.5 77.5 24.5 70.5 Z'),
      sungkemSleeveR: new Path2D('M 79 76 Q 73 87.5 55.5 81.5 L 53.8 74.5 Q 67.5 77.5 75.5 70.5 Z'),
      sungkemPalms: new Path2D(
        'M 50 62.5 C 46.2 64.2 44.2 71.5 45.2 79.8 L 50 82.8 L 54.8 79.8 C 55.8 71.5 53.8 64.2 50 62.5 Z',
      ),
    },
    compass: {
      ne: new Path2D('M 50 50 L 67 33 L 54 48 Z'),
      sw: new Path2D('M 50 50 L 33 67 L 46 52 Z'),
      se: new Path2D('M 50 50 L 67 67 L 48 54 Z'),
      nw: new Path2D('M 50 50 L 33 33 L 52 46 Z'),
      n: new Path2D('M 50 15 L 54.5 46 L 50 50 L 45.5 46 Z'),
      s: new Path2D('M 50 85 L 54.5 54 L 50 50 L 45.5 54 Z'),
      e: new Path2D('M 85 50 L 54 54.5 L 50 50 L 54 45.5 Z'),
      w: new Path2D('M 15 50 L 46 54.5 L 50 50 L 46 45.5 Z'),
    },
  };
  return cachedStaticPaths;
}

interface MapGeometries {
  neighbors: { p: Path2D; label: string; labelPos: Point; highlight: boolean }[];
  seaWavesA: { p: Path2D; stroke: string; width: number }[];
  seaWavesB: { p: Path2D; stroke: string; width: number }[];
  contours: { p: Path2D; stroke: string; width: number }[];
  rivers: { p: Path2D; width: number }[];
  storyLandClip: Path2D;
  staticDistrictPaths: Map<string, Path2D>;
  spacedSeaText: string;
  bottomWaveBack: Path2D;
  bottomWaveBackLine: Path2D;
  bottomWaveFront: Path2D;
  bottomWaveFrontLine: Path2D;
}

let cachedMapGeometries: MapGeometries | null = null;

function getMapGeometries(): MapGeometries {
  if (cachedMapGeometries) return cachedMapGeometries;

  const staticDistrictPaths = new Map<string, Path2D>();
  const storyLandClip = new Path2D();
  for (const dist of SORTED_DISTRICTS) {
    const p = buildOrganicPolygonPath2D(dist.pts, new Set(), 0);
    staticDistrictPaths.set(dist.id, p);
    storyLandClip.addPath(p);
  }

  cachedMapGeometries = {
    neighbors: ACTIVE_STORY.neighbors.map((n) => ({
      p: new Path2D(n.pathD),
      label: n.label,
      labelPos: n.labelPos,
      highlight: n.tone === 'highlight',
    })),
    seaWavesA: ACTIVE_STORY.seaWavesA.map((w) => ({
      p: new Path2D(w.d),
      stroke: w.stroke,
      width: w.width,
    })),
    seaWavesB: ACTIVE_STORY.seaWavesB.map((w) => ({
      p: new Path2D(w.d),
      stroke: w.stroke,
      width: w.width,
    })),
    contours: ACTIVE_STORY.contours.map((c) => ({
      p: new Path2D(c.d),
      stroke: c.stroke,
      width: c.width,
    })),
    rivers: ACTIVE_STORY.rivers.map((r) => ({
      p: new Path2D(r.d),
      width: r.width,
    })),
    storyLandClip,
    staticDistrictPaths,
    spacedSeaText: ACTIVE_STORY.seaLabel.text.split('').join(' ').replace(/   /g, '   '),
    bottomWaveBack: new Path2D(
      'M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86 L1440,180 L0,180 Z',
    ),
    bottomWaveBackLine: new Path2D(
      'M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86',
    ),
    bottomWaveFront: new Path2D(
      'M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100 L1440,180 L0,180 Z',
    ),
    bottomWaveFrontLine: new Path2D(
      'M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100',
    ),
  };
  return cachedMapGeometries;
}

interface ViewportLayerCache {
  key: string;
  backdrop: OffscreenCanvasLike | null;
  vignetteTop: OffscreenCanvasLike | null;
  vignetteTopH: number;
  vignetteBottom: OffscreenCanvasLike | null;
  vignetteBottomH: number;
  compass: OffscreenCanvasLike | null;
  compassX: number;
  compassY: number;
  compassSize: number;
  footerScrim: OffscreenCanvasLike | null;
  footerScrimH: number;
  waveBack: OffscreenCanvasLike | null;
  waveFront: OffscreenCanvasLike | null;
  waveW: number;
  waveH: number;
  hookBanner: OffscreenCanvasLike | null;
  hookBannerW: number;
  hookBannerH: number;
  heroTitle: OffscreenCanvasLike | null;
  heroTitleW: number;
  heroTitleH: number;
  closingCta: OffscreenCanvasLike | null;
  closingCtaW: number;
  closingCtaH: number;
  barGrad: CanvasGradient | null;
}

let viewportLayerCache: ViewportLayerCache | null = null;

interface MapStaticLayersCache {
  scale: number;
  neighbors: OffscreenCanvasLike | null;
  coastalHalo: OffscreenCanvasLike | null;
  landOverlay: OffscreenCanvasLike | null;
  riversOverlay: OffscreenCanvasLike | null;
  landAndRivers: OffscreenCanvasLike | null;
}

let mapStaticLayersCache: MapStaticLayersCache | null = null;

interface SettledEraDistrictsCache {
  key: string;
  canvas: OffscreenCanvasLike;
  liftYs: Map<string, number>;
}

let settledEraDistrictsCache: SettledEraDistrictsCache | null = null;
let softCloudSprite: OffscreenCanvasLike | null | undefined = undefined;
let targetRingBaseSprite: OffscreenCanvasLike | null | undefined = undefined;

interface CalloutSpriteEntry {
  canvas: OffscreenCanvasLike;
  logicalW: number;
  logicalH: number;
}

const calloutSpriteCache = new Map<string, CalloutSpriteEntry>();

function getSoftCloudSprite(): OffscreenCanvasLike | null {
  if (softCloudSprite !== undefined) return softCloudSprite;
  const size = 192;
  const r = size / 2;
  const c = createCacheCanvas(size, size);
  if (c) {
    const gctx = getCacheCtx(c);
    if (gctx) {
      const cg = gctx.createRadialGradient(r, r, 0, r, r, r);
      cg.addColorStop(0, 'rgba(224,242,254,0.08)');
      cg.addColorStop(0.65, 'rgba(224,242,254,0.03)');
      cg.addColorStop(1, 'rgba(224,242,254,0)');
      gctx.fillStyle = cg;
      gctx.beginPath();
      gctx.arc(r, r, r, 0, Math.PI * 2);
      gctx.fill();
      softCloudSprite = c;
      return softCloudSprite;
    }
  }
  softCloudSprite = null;
  return null;
}

function getTargetRingBaseSprite(): OffscreenCanvasLike | null {
  if (targetRingBaseSprite !== undefined) return targetRingBaseSprite;
  const logical = 64;
  const scale = 2;
  const c = createCacheCanvas(logical * scale, logical * scale);
  if (c) {
    const tctx = getCacheCtx(c);
    if (tctx) {
      tctx.scale(scale, scale);
      tctx.translate(logical / 2, logical / 2);
      tctx.fillStyle = 'rgba(255, 210, 63, 0.16)';
      tctx.beginPath();
      tctx.arc(0, 0, 28, 0, Math.PI * 2);
      tctx.fill();

      tctx.save();
      tctx.globalAlpha = 0.85;
      tctx.strokeStyle = '#ffffff';
      tctx.lineWidth = 1.6;
      tctx.setLineDash([4, 3]);
      tctx.beginPath();
      tctx.arc(0, 0, 13, 0, Math.PI * 2);
      tctx.stroke();
      tctx.restore();

      tctx.fillStyle = '#ffd23f';
      tctx.strokeStyle = '#071e29';
      tctx.lineWidth = 1.3;
      tctx.beginPath();
      tctx.arc(0, 0, 3.6, 0, Math.PI * 2);
      tctx.fill();
      tctx.stroke();

      targetRingBaseSprite = c;
      return targetRingBaseSprite;
    }
  }
  targetRingBaseSprite = null;
  return null;
}

const ctxGradientCache = new WeakMap<
  CanvasRenderingContext2D,
  {
    beskapGrad: CanvasGradient;
    blangkonGrad: CanvasGradient;
    skinGrad: CanvasGradient;
    shimmerGrad: CanvasGradient;
    lumpiaBodyGrad: CanvasGradient;
    lumpiaFoldGrad: CanvasGradient;
    iketanBatikGrad: CanvasGradient;
    daunBawangGrad: CanvasGradient;
  }
>();

function getCtxGradients(ctx: CanvasRenderingContext2D) {
  let cached = ctxGradientCache.get(ctx);
  if (cached) return cached;

  const beskapGrad = ctx.createLinearGradient(23, 71, 77, 100);
  beskapGrad.addColorStop(0, '#1b4358');
  beskapGrad.addColorStop(1, '#091f2c');

  const blangkonGrad = ctx.createLinearGradient(20, 10, 80, 38);
  blangkonGrad.addColorStop(0, '#945a37');
  blangkonGrad.addColorStop(1, '#4e2b18');

  const skinGrad = ctx.createRadialGradient(43, 38, 2, 50, 46.5, 30);
  skinGrad.addColorStop(0, '#ffe5cc');
  skinGrad.addColorStop(1, '#f0ba8e');

  const shimmerGrad = ctx.createLinearGradient(140, 140, 820, 610);
  shimmerGrad.addColorStop(0, 'rgba(255,210,63,0.95)');
  shimmerGrad.addColorStop(0.5, 'rgba(255,255,255,0.95)');
  shimmerGrad.addColorStop(1, 'rgba(52,211,153,0.95)');

  const lumpiaBodyGrad = ctx.createLinearGradient(25, 24, 76, 94);
  lumpiaBodyGrad.addColorStop(0, '#ffe19e');
  lumpiaBodyGrad.addColorStop(0.48, '#e89a38');
  lumpiaBodyGrad.addColorStop(1, '#a65214');

  const lumpiaFoldGrad = ctx.createLinearGradient(20, 58, 80, 72);
  lumpiaFoldGrad.addColorStop(0, '#f3b255');
  lumpiaFoldGrad.addColorStop(1, '#94430d');

  const iketanBatikGrad = ctx.createLinearGradient(22, 11, 78, 36);
  iketanBatikGrad.addColorStop(0, '#854724');
  iketanBatikGrad.addColorStop(1, '#3d1e0e');

  const daunBawangGrad = ctx.createLinearGradient(20, 70, 80, 84);
  daunBawangGrad.addColorStop(0, '#34d399');
  daunBawangGrad.addColorStop(1, '#059669');

  cached = {
    beskapGrad,
    blangkonGrad,
    skinGrad,
    shimmerGrad,
    lumpiaBodyGrad,
    lumpiaFoldGrad,
    iketanBatikGrad,
    daunBawangGrad,
  };
  ctxGradientCache.set(ctx, cached);
  return cached;
}

export function releaseMp4RendererCaches(): void {
  viewportLayerCache = null;
  mapStaticLayersCache = null;
  settledEraDistrictsCache = null;
  softCloudSprite = undefined;
  targetRingBaseSprite = undefined;
  settledHeaderCache.clear();
  subtitleLayoutCache.clear();
  calloutSpriteCache.clear();
}

function getMapStaticLayers(mapScale: number): MapStaticLayersCache {
  if (mapStaticLayersCache && mapStaticLayersCache.scale === mapScale) {
    return mapStaticLayersCache;
  }

  const geom = getMapGeometries();
  const SCALE = mapScale;
  const cw = Math.round(1000 * SCALE);
  const ch = Math.round(720 * SCALE);

  let neighbors: OffscreenCanvasLike | null = createCacheCanvas(cw, ch);
  if (neighbors) {
    const nctx = getCacheCtx(neighbors);
    if (nctx) {
      nctx.scale(SCALE, SCALE);
      nctx.lineJoin = 'round';
      nctx.lineWidth = 1.5;
      for (const n of geom.neighbors) {
        nctx.fillStyle = n.highlight
          ? LOCKED_PRESET.palette.neighborHighlightFill
          : LOCKED_PRESET.palette.neighborFill;
        nctx.strokeStyle = n.highlight
          ? LOCKED_PRESET.palette.neighborHighlightStroke
          : LOCKED_PRESET.palette.neighborStroke;
        nctx.fill(n.p);
        nctx.stroke(n.p);
      }
      nctx.font = '800 11px "Plus Jakarta Sans", sans-serif';
      nctx.textAlign = 'center';
      for (const n of geom.neighbors) {
        nctx.fillStyle = n.highlight ? 'rgba(253,164,175,0.8)' : 'rgba(148,197,219,0.55)';
        nctx.fillText(n.label, n.labelPos[0], n.labelPos[1]);
      }
    } else {
      neighbors = null;
    }
  }

  let coastalHalo: OffscreenCanvasLike | null = createCacheCanvas(cw, ch);
  if (coastalHalo) {
    const hctx = getCacheCtx(coastalHalo);
    if (hctx) {
      hctx.scale(SCALE, SCALE);
      hctx.translate(0, 1.5);
      hctx.lineJoin = 'round';
      hctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
      hctx.lineWidth = 10;
      for (const dist of SORTED_DISTRICTS) {
        hctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
      }
      hctx.strokeStyle = 'rgba(255, 210, 63, 0.12)';
      hctx.lineWidth = 3.2;
      for (const dist of SORTED_DISTRICTS) {
        hctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
      }
    } else {
      coastalHalo = null;
    }
  }

  let landOverlay: OffscreenCanvasLike | null = createCacheCanvas(cw, ch);
  if (landOverlay) {
    const lctx = getCacheCtx(landOverlay);
    if (lctx) {
      lctx.scale(SCALE, SCALE);
      lctx.translate(0, -3.8);
      lctx.clip(geom.storyLandClip);
      const sheen = lctx.createLinearGradient(230, 140, 770, 620);
      sheen.addColorStop(0, 'rgba(255, 248, 220, 0.09)');
      sheen.addColorStop(0.48, 'rgba(255, 255, 255, 0)');
      sheen.addColorStop(1, 'rgba(4, 17, 24, 0.08)');
      lctx.fillStyle = sheen;
      lctx.fillRect(120, 140, 760, 480);
      lctx.lineCap = 'round';
      lctx.lineJoin = 'round';
      for (const c of geom.contours) {
        lctx.strokeStyle = c.stroke;
        lctx.lineWidth = c.width;
        lctx.stroke(c.p);
      }
      lctx.font = '700 6.8px "JetBrains Mono", monospace';
      lctx.textAlign = 'center';
      lctx.lineWidth = 1.4;
      lctx.strokeStyle = 'rgba(48, 22, 6, 0.65)';
      lctx.fillStyle = 'rgba(245, 206, 118, 0.62)';
      for (const e of ACTIVE_STORY.elevationLabels) {
        lctx.strokeText(e.label, e.x, e.y);
        lctx.fillText(e.label, e.x, e.y);
      }
    } else {
      landOverlay = null;
    }
  }

  let riversOverlay: OffscreenCanvasLike | null = createCacheCanvas(cw, ch);
  if (riversOverlay) {
    const rctx = getCacheCtx(riversOverlay);
    if (rctx) {
      rctx.scale(SCALE, SCALE);
      rctx.translate(0, -3.2);
      rctx.globalAlpha = 0.48;
      rctx.strokeStyle = '#7dd3fc';
      rctx.lineCap = 'round';
      for (const r of geom.rivers) {
        rctx.lineWidth = r.width;
        rctx.stroke(r.p);
      }
    } else {
      riversOverlay = null;
    }
  }

  let landAndRivers: OffscreenCanvasLike | null = null;
  if (landOverlay && riversOverlay) {
    landAndRivers = createCacheCanvas(cw, ch);
    if (landAndRivers) {
      const lrCtx = getCacheCtx(landAndRivers);
      if (lrCtx) {
        lrCtx.drawImage(landOverlay as CanvasImageSource, 0, 0);
        lrCtx.drawImage(riversOverlay as CanvasImageSource, 0, 0);
      } else {
        landAndRivers = null;
      }
    }
  }

  mapStaticLayersCache = { scale: SCALE, neighbors, coastalHalo, landOverlay, riversOverlay, landAndRivers };
  return mapStaticLayersCache;
}

const settledHeaderCache = new Map<string, OffscreenCanvasLike>();

interface CachedSubtitleWord {
  word: string;
  idx: number;
  width: number;
  emphasis: SubtitleWordEmphasis;
}

interface CachedSubtitleLayout {
  lines: CachedSubtitleWord[][];
  spaceW: number;
  subMaxW: number;
  subLeft: number;
  fontSize: number;
  lineHeight: number;
  baseFont: string;
  boldFont: string;
  subBarGrad: CanvasGradient | null;
}

const subtitleLayoutCache = new Map<string, CachedSubtitleLayout>();

export interface EraMorphPrecomputed {
  activeEdges: Set<string>;
  edgeSeedMap: Map<string, number>;
  districtHasActiveEdge: Set<string>;
  specs: Map<
    string,
    {
      prevState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      nextState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      isSplittingHere: boolean;
      startElev: number;
      endElev: number;
      origin: Point;
      maxRadius: number;
    }
  >;
}

export function precomputeEraMorph(eraIndex: number, prevEraIndex: number): EraMorphPrecomputed {
  const era = ERAS[eraIndex];
  const activeEdges = new Set<string>();
  const edgeSeedMap = new Map<string, number>();

  era.splitSeams.forEach((seam) => {
    for (let i = 0; i < seam.points.length - 1; i++) {
      const key = edgeKey(seam.points[i], seam.points[i + 1]);
      activeEdges.add(key);
      edgeSeedMap.set(key, i % 2 === 0 ? 1 : -1);
    }
  });

  const districtHasActiveEdge = new Set<string>();
  SORTED_DISTRICTS.forEach((dist) => {
    for (let i = 0; i < dist.pts.length; i++) {
      const a = dist.pts[i];
      const b = dist.pts[(i + 1) % dist.pts.length];
      if (activeEdges.has(edgeKey(a, b))) {
        districtHasActiveEdge.add(dist.id);
        break;
      }
    }
  });

  const specs = new Map<
    string,
    {
      prevState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      nextState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      isSplittingHere: boolean;
      startElev: number;
      endElev: number;
      origin: Point;
      maxRadius: number;
    }
  >();

  for (const dist of SORTED_DISTRICTS) {
    const prevState = getDistrictStateAtEra(dist, prevEraIndex);
    const nextState = getDistrictStateAtEra(dist, eraIndex);
    const isSplittingHere = !prevState.isSplit && nextState.isSplit;
    const parent = dist.parentId ? DISTRICT_BY_ID.get(dist.parentId) : undefined;
    const startElev =
      !prevState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
    const endElev =
      !nextState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
    const { origin, maxRadius } = isSplittingHere
      ? findDistrictRevealOrigin(dist, era)
      : { origin: dist.labelPos, maxRadius: 80 };

    specs.set(dist.id, {
      prevState,
      nextState,
      isSplittingHere,
      startElev,
      endElev,
      origin,
      maxRadius,
    });
  }

  return { activeEdges, edgeSeedMap, districtHasActiveEdge, specs };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function drawNarratorMascotCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  sizePx: number,
  timeSec: number,
  talking: boolean,
  amplitude: number,
  pointingAngle: number | null,
  lookX: number,
  lookY: number,
  pose: MascotPose = 'point',
) {
  const isSungkem = pose === 'sungkem';
  const isShout = pose === 'shout';
  const amp = talking ? Math.min(1, Math.max(0, amplitude)) : isShout ? 0.55 : 0;
  const lx = isSungkem || isShout ? 0 : Math.max(-1, Math.min(1, lookX));
  const ly = isSungkem ? 0.28 : isShout ? -0.15 : Math.max(-1, Math.min(1, lookY));

  const floatPhase = (timeSec % 3.2) / 3.2;
  const floatWave = Math.sin(floatPhase * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const sungkemWave = Math.sin(((timeSec % 2.4) / 2.4) * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const shoutPhase = ((timeSec % 0.44) / 0.44) * Math.PI * 2;
  const shoutJump = isShout ? (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * -9.5 : 0;
  const shoutTiltDeg = isShout ? Math.sin(shoutPhase) * 6.2 : 0;
  const shoutJitterX = isShout ? Math.sin(shoutPhase) * -2.8 : 0;
  const shoutPopScale = isShout ? 1 + (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * 0.065 : 1;

  const floatY = isShout ? shoutJump : isSungkem ? 3 * sungkemWave : -7 * floatWave;
  const floatRot = isShout
    ? (shoutTiltDeg * Math.PI) / 180
    : isSungkem
      ? (4.5 * sungkemWave * Math.PI) / 180
      : ((-3 + 6 * floatWave) * Math.PI) / 180;

  ctx.save();
  ctx.translate(x + shoutJitterX, y + floatY);
  ctx.rotate(floatRot);
  ctx.scale(shoutPopScale, shoutPopScale);

  // Map 100x108 viewBox onto sizePx x (sizePx * 1.08)
  const scale = sizePx / 100;
  ctx.translate(-sizePx / 2, -(sizePx * 1.08) / 2);
  ctx.scale(scale, scale);

  const { beskapGrad, blangkonGrad, skinGrad } = getCtxGradients(ctx);
  const paths = getStaticPaths().mascot;

  // Pointing arm (hidden during sungkem and shout poses, or when pointingAngle is null)
  if (!isSungkem && !isShout && pointingAngle !== null && Number.isFinite(pointingAngle)) {
    const nudge = Math.sin((timeSec / 0.85) * Math.PI * 2) * 2.25 + 2.25;
    ctx.save();
    ctx.translate(50, 76);
    ctx.rotate((pointingAngle * Math.PI) / 180);
    ctx.translate(nudge, 0);

    ctx.save();
    ctx.strokeStyle = 'rgba(255,210,63,0.72)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(56, 0);
    ctx.lineTo(78, 0);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.fill(paths.armSleeve);
    ctx.stroke(paths.armSleeve);

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(45, -4.2);
    ctx.lineTo(45, 4.2);
    ctx.stroke();

    ctx.fillStyle = '#fbd1a7';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;
    ctx.fill(paths.hand);
    ctx.stroke(paths.hand);

    ctx.fillStyle = '#ffd23f';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(58.5, 0, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Torso
  ctx.save();
  ctx.translate(lx * 0.9, ly * 0.6);
  ctx.fillStyle = '#7c4a2d';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.2;
  ctx.fill(paths.sash);
  ctx.stroke(paths.sash);

  ctx.fillStyle = beskapGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.fill(paths.jacket);
  ctx.stroke(paths.jacket);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.75)';
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.stroke(paths.lapel);

  ctx.fillStyle = '#0a2330';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.6;
  ctx.fill(paths.collar);
  ctx.stroke(paths.collar);

  ctx.fillStyle = '#ffd23f';
  for (const cy of [81, 87, 93]) {
    ctx.beginPath();
    ctx.arc(50, cy, 1.7, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Banyumasan Side Iket Ear-Flaps (replaces Solo mondolan)
  const headCheerY = (isSungkem ? 3.4 : isShout ? -2.2 : 0) - amp * (isShout ? 2.0 : 1.4);
  ctx.save();
  ctx.translate(-lx * 4.4, ly * 1.4 + (isShout ? -4.5 : 0));
  ctx.fillStyle = '#5c341d';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.fill(paths.iketFlapL);
  ctx.stroke(paths.iketFlapL);
  ctx.fill(paths.iketFlapR);
  ctx.stroke(paths.iketFlapR);
  ctx.restore();

  // Ears
  ctx.save();
  ctx.translate(-lx * 1.4, ly * 0.9 + headCheerY * 0.7);
  ctx.fillStyle = '#f0ba8e';
  ctx.strokeStyle = '#071e29';
  ctx.lineWidth = 2;
  for (const ex of [20.5, 79.5]) {
    ctx.beginPath();
    ctx.arc(ex, 48, 5.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();

  // Head base
  ctx.save();
  ctx.translate(lx * 1.7, ly * 1.3 + headCheerY);
  ctx.fillStyle = skinGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.ellipse(50, 46.5, 28.5, 26.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Face features
  ctx.save();
  ctx.translate(lx * 5.1, ly * 3.9 + headCheerY * 0.85);

  const blushOpacity = (isSungkem ? 0.56 : isShout ? 0.62 : 0.42) + amp * 0.32;
  const blushScale = 1 + amp * 0.14;
  for (const [cx, lines] of [
    [32.5, [[30.5, 54.8, 32, 52.4], [33.2, 54.8, 34.7, 52.4]]],
    [67.5, [[65.3, 54.8, 66.8, 52.4], [68, 54.8, 69.5, 52.4]]],
  ] as [number, number[][]][]) {
    ctx.save();
    ctx.globalAlpha = blushOpacity;
    ctx.translate(cx, 53.5);
    ctx.scale(blushScale, blushScale);
    ctx.translate(-cx, -53.5);
    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(cx, 53.5, 5.8, 3.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = 0.9;
    ctx.lineCap = 'round';
    for (const [x1, y1, x2, y2] of lines) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Cartoon sweat drop on temple during shocked scream
  if (isShout) {
    ctx.fillStyle = '#7dd3fc';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.fill(paths.sweat);
    ctx.stroke(paths.sweat);
  }

  // Eyebrows
  const eyebrowLift = isShout ? -5.2 - amp * 2.4 : -amp * 2.8;
  const eyebrowBounce = ((isShout ? 18 : amp * 4.5) * Math.PI) / 180;
  ctx.save();
  ctx.translate(0, eyebrowLift);
  ctx.strokeStyle = '#3d2112';
  ctx.lineWidth = isShout ? 2.6 : 2.3;
  ctx.lineCap = 'round';
  ctx.save();
  ctx.translate(39, 37);
  ctx.rotate(-eyebrowBounce);
  ctx.translate(-39, -37);
  ctx.stroke(paths.browL);
  ctx.restore();
  ctx.save();
  ctx.translate(61, 37);
  ctx.rotate(eyebrowBounce);
  ctx.translate(-61, -37);
  ctx.stroke(paths.browR);
  ctx.restore();
  ctx.restore();

  // Wide bulging shock eyes (shout), warm closed smiling eyes (sungkem), or blinking eyes
  if (isSungkem) {
    ctx.save();
    ctx.strokeStyle = '#2d170c';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.stroke(paths.sungkemEyeL);
    ctx.stroke(paths.sungkemEyeR);
    ctx.restore();
  } else if (isShout) {
    ctx.save();
    for (const ex of [38.5, 61.5]) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#071e29';
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.ellipse(ex, 44.8, 6.6, 7.4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#071e29';
      ctx.beginPath();
      ctx.arc(ex, 45.2, 1.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(ex + 2.1, 42.4, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  } else {
    const blinkCycle = (timeSec % 4) / 4;
    const blinkScaleY =
      blinkCycle > 0.92 ? 1 - 0.9 * Math.sin(((blinkCycle - 0.92) / 0.08) * Math.PI) : 1;
    ctx.save();
    ctx.translate(50, 46.2);
    ctx.scale(1, blinkScaleY);
    ctx.translate(-50, -46.2);

    ctx.fillStyle = '#ffffff';
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.ellipse(ex, 46.2, 5.2, 5.9, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.save();
    ctx.translate(lx * 1.9, ly * 1.5);
    ctx.fillStyle = '#071e29';
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.arc(ex, 46.6, 3.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#ffffff';
    for (const ex of [40.3, 62.3]) {
      ctx.beginPath();
      ctx.arc(ex, 44.9, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#bae6fd';
    for (const ex of [37.6, 59.6]) {
      ctx.beginPath();
      ctx.arc(ex, 48.2, 0.7, 0, Math.PI * 2);
      ctx.fill();
    }

    const sparkleScale = (talking ? 0.85 + amp * 0.55 : 0.45) * 0.62;
    const sparkleOpacity = talking ? 0.55 + amp * 0.45 : 0.25;
    ctx.globalAlpha = sparkleOpacity;
    ctx.fillStyle = '#fffbeb';
    for (const ex of [39, 61]) {
      ctx.save();
      ctx.translate(ex, 44.8);
      ctx.scale(sparkleScale, sparkleScale);
      ctx.fill(paths.eyeSparkleCentered);
      ctx.restore();
    }
    ctx.restore();
    ctx.restore();
  }

  // Nose
  ctx.strokeStyle = '#c98b5b';
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.stroke(paths.nose);

  // Screaming giant mouth (shout) OR Expressive Mouth
  if (isShout) {
    const rx = 7.2 + amp * 2.1;
    const ry = 5.4 + amp * 3.5;
    ctx.save();
    ctx.fillStyle = '#071e29';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(50, 61.2, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(50 - rx * 0.68, 61.2 - ry * 0.56);
    ctx.quadraticCurveTo(50, 61.2 - ry * 0.88, 50 + rx * 0.68, 61.2 - ry * 0.56);
    ctx.lineTo(50 + rx * 0.52, 61.2 - ry * 0.34);
    ctx.lineTo(50 - rx * 0.52, 61.2 - ry * 0.34);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(50, 61.2 + ry * 0.42, rx * 0.56, ry * 0.36, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else {
    const mouthDrop = (isSungkem ? 61.2 : 59.5) + amp * 4.2;
    const mouthWidthOffset = amp * 1.3;
    const talkPulse = talking && amp > 0.04 ? Math.sin((timeSec / 0.14) * Math.PI) * 0.5 + 0.5 : 0;
    const mouthScaleY = 1 + amp * (0.14 + talkPulse * 0.58);
    const mouthScaleX = 1 + amp * (0.03 - talkPulse * 0.09);

    ctx.save();
    ctx.translate(50, 57.5);
    ctx.scale(mouthScaleX, mouthScaleY);
    ctx.translate(-50, -57.5);
    const leftX = 42.2 - mouthWidthOffset;
    const rightX = 57.8 + mouthWidthOffset;
    ctx.beginPath();
    ctx.moveTo(leftX, 56.2);
    ctx.quadraticCurveTo(50, mouthDrop, rightX, 56.2);
    if (amp > 0.14) {
      ctx.quadraticCurveTo(50, 55.2, leftX, 56.2);
      ctx.closePath();
      ctx.fillStyle = '#071e29';
      ctx.fill();
    }
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore(); // end face features

  // Banyumasan Folded Iket Kepala on Joni (jumps upward in shock!)
  const blangkonShiftY = ly * 1.9 + headCheerY * 1.1 + (isShout ? -6.2 - amp * 2.6 : 0);
  const blangkonTilt =
    (((isShout ? -14.5 : isSungkem ? -4.2 : -7.5) + lx * 4.2 + amp * (isShout ? 2.8 : 1.2)) *
      Math.PI) /
    180;
  ctx.save();
  ctx.translate(lx * 2.7, blangkonShiftY);
  ctx.translate(50, 35);
  ctx.rotate(blangkonTilt);
  ctx.translate(-50, -35);

  ctx.fillStyle = blangkonGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.fill(paths.blangkonCrown);
  ctx.stroke(paths.blangkonCrown);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.3)';
  ctx.lineWidth = 1.2;
  ctx.lineCap = 'round';
  ctx.stroke(paths.blangkonPleats);

  ctx.fillStyle = 'rgba(255, 210, 63, 0.34)';
  ctx.fill(paths.blangkonDiamonds);

  ctx.fillStyle = '#63361e';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.4;
  ctx.fill(paths.blangkonBand);
  ctx.stroke(paths.blangkonBand);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.55)';
  ctx.lineWidth = 1;
  ctx.stroke(paths.blangkonStitch);

  ctx.fillStyle = '#ffd23f';
  ctx.strokeStyle = '#4e2b18';
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.arc(50, 30.8, 2.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Crisp comic shock starburst lines + ?! (zero radial glow)
  if (isShout) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(15, 22);
    ctx.lineTo(7, 14);
    ctx.moveTo(85, 22);
    ctx.lineTo(93, 14);
    ctx.stroke();

    ctx.strokeStyle = '#ff5a5f';
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.moveTo(21, 12);
    ctx.lineTo(17, 3);
    ctx.moveTo(79, 12);
    ctx.lineTo(83, 3);
    ctx.stroke();

    ctx.font = '900 16px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 3.2;
    ctx.strokeText('?!', 88, 6);
    ctx.fillStyle = '#ff5a5f';
    ctx.fillText('?!', 88, 6);
    ctx.restore();
  } else {
    ctx.font = '700 12px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23f';
    ctx.fillText('✦', 84, 17);
    ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
    ctx.fillStyle = 'rgba(186,230,253,0.78)';
    ctx.fillText('✦', 16, 22);
  }

  // Heboh Hands-on-Cheeks Shock Beskap Arms (😱)
  if (isShout) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;

    ctx.fill(paths.shoutArmL);
    ctx.stroke(paths.shoutArmL);
    ctx.fill(paths.shoutArmR);
    ctx.stroke(paths.shoutArmR);

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(17.5, 56.5);
    ctx.lineTo(25, 60);
    ctx.moveTo(82.5, 56.5);
    ctx.lineTo(75, 60);
    ctx.stroke();

    ctx.fillStyle = '#ffe0c2';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.9;
    ctx.fill(paths.shoutPalmL);
    ctx.stroke(paths.shoutPalmL);
    ctx.fill(paths.shoutPalmR);
    ctx.stroke(paths.shoutPalmR);
    ctx.restore();
  }

  // Javanese Sungkem Sleeves & Pressed Sembah Palms in Front of Chest
  if (isSungkem) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;

    ctx.fill(paths.sungkemSleeveL);
    ctx.stroke(paths.sungkemSleeveL);
    ctx.fill(paths.sungkemSleeveR);
    ctx.stroke(paths.sungkemSleeveR);

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.1;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(44.2, 86.5);
    ctx.lineTo(46.2, 79.2);
    ctx.moveTo(55.8, 86.5);
    ctx.lineTo(53.8, 79.2);
    ctx.stroke();

    ctx.fillStyle = '#ffe0c2';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.9;
    ctx.fill(paths.sungkemPalms);
    ctx.stroke(paths.sungkemPalms);

    ctx.strokeStyle = '#c98b5b';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(50, 66.6);
    ctx.lineTo(50, 85.2);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

function drawMasLumMascotCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  sizePx: number,
  timeSec: number,
  talking: boolean,
  amplitude: number,
  pointingAngle: number | null,
  lookX: number,
  lookY: number,
  pose: MascotPose = 'point',
) {
  const isSungkem = pose === 'sungkem';
  const isShout = pose === 'shout';
  const amp = talking ? Math.min(1, Math.max(0, amplitude)) : isShout ? 0.55 : 0;
  const lx = isSungkem || isShout ? 0 : Math.max(-1, Math.min(1, lookX));
  const ly = isSungkem ? 0.28 : isShout ? -0.15 : Math.max(-1, Math.min(1, lookY));

  const floatPhase = ((timeSec + 0.55) % 3.2) / 3.2;
  const floatWave = Math.sin(floatPhase * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const sungkemWave = Math.sin(((timeSec % 2.4) / 2.4) * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const shoutPhase = ((timeSec % 0.44) / 0.44) * Math.PI * 2;
  const shoutJump = isShout ? (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * -9.5 : 0;
  const shoutTiltDeg = isShout ? Math.sin(shoutPhase) * 6.2 : 0;
  const shoutJitterX = isShout ? Math.sin(shoutPhase) * -2.8 : 0;
  const shoutPopScale = isShout ? 1 + (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * 0.065 : 1;

  const floatY = isShout ? shoutJump : isSungkem ? 3 * sungkemWave : -7 * floatWave;
  const floatRot = isShout
    ? (shoutTiltDeg * Math.PI) / 180
    : isSungkem
      ? (4.5 * sungkemWave * Math.PI) / 180
      : ((-3 + 6 * floatWave) * Math.PI) / 180;

  ctx.save();
  ctx.translate(x + shoutJitterX, y + floatY);
  ctx.rotate(floatRot);
  ctx.scale(shoutPopScale, shoutPopScale);

  const scale = sizePx / 100;
  ctx.translate(-sizePx / 2, -(sizePx * 1.08) / 2);
  ctx.scale(scale, scale);

  const { lumpiaBodyGrad, lumpiaFoldGrad, iketanBatikGrad, daunBawangGrad } = getCtxGradients(ctx);
  const staticPaths = getStaticPaths();
  const paths = staticPaths.maslum;
  const eyeSparkle = staticPaths.mascot.eyeSparkleCentered;

  // Ground shadow ellipse
  ctx.fillStyle = 'rgba(2, 9, 16, 0.44)';
  ctx.beginPath();
  ctx.ellipse(50, 102, isShout ? 18 : 22, isShout ? 3.4 : 4.2, 0, 0, Math.PI * 2);
  ctx.fill();

  // Animated crispy round mendoan pointing arm
  if (!isSungkem && !isShout && pointingAngle !== null && Number.isFinite(pointingAngle)) {
    const nudge = Math.sin((timeSec / 0.85) * Math.PI * 2) * 2.25 + 2.25;
    ctx.save();
    ctx.translate(50, 72);
    ctx.rotate((pointingAngle * Math.PI) / 180);
    ctx.translate(nudge, 0);

    ctx.save();
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.78)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(59, 0);
    ctx.lineTo(80, 0);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#eab347';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.1;
    ctx.lineJoin = 'round';
    ctx.fill(paths.armSleeve);
    ctx.stroke(paths.armSleeve);

    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(47, -4);
    ctx.lineTo(47, 4);
    ctx.stroke();

    ctx.fillStyle = '#fef3c7';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;
    ctx.fill(paths.hand);
    ctx.stroke(paths.hand);

    ctx.fillStyle = '#ffd23f';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(61.5, 0, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  const headCheerY = (isSungkem ? 3.4 : isShout ? -2.2 : 0) - amp * (isShout ? 2.0 : 1.4);

  // Golden Round (Bulat) Tempe Mendoan Banyumas Body with Creamy Tempeh Rim & Daun Bawang Flecks
  ctx.save();
  ctx.translate(lx * 1.7, ly * 1.3 + headCheerY);

  ctx.fillStyle = '#fef3c7';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.35;
  ctx.lineJoin = 'round';
  ctx.fill(paths.fillingBase);
  ctx.stroke(paths.fillingBase);

  ctx.fillStyle = lumpiaBodyGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.fill(paths.body);
  ctx.stroke(paths.body);

  ctx.save();
  ctx.globalAlpha = 0.86;
  ctx.fillStyle = lumpiaFoldGrad;
  ctx.strokeStyle = '#854210';
  ctx.lineWidth = 1.25;
  ctx.fill(paths.foldSeam);
  ctx.stroke(paths.foldSeam);
  ctx.restore();

  ctx.strokeStyle = 'rgba(255, 248, 212, 0.58)';
  ctx.lineWidth = 1.15;
  ctx.lineCap = 'round';
  ctx.stroke(paths.foldHighlight);

  // Sliced green daun bawang (scallion) flecks embedded in round mendoan batter
  ctx.save();
  ctx.strokeStyle = '#064e3b';
  ctx.lineWidth = 0.6;
  for (const [fx, fy, rx, ry, rotDeg, color] of [
    [26.5, 68.5, 2.3, 1.2, -24, '#22c55e'],
    [73, 67.5, 2.3, 1.2, 28, '#34d399'],
    [36, 83.5, 2.4, 1.2, 18, '#22c55e'],
    [64, 82.5, 2.2, 1.15, -22, '#34d399'],
  ] as [number, number, number, number, number, string][]) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(fx, fy, rx, ry, (rotDeg * Math.PI) / 180, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.fillStyle = '#fde68a';
  ctx.globalAlpha = 0.72;
  ctx.beginPath();
  ctx.arc(27, 79, 1.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#9a4b10';
  ctx.globalAlpha = 0.52;
  ctx.beginPath();
  ctx.arc(72, 78, 1.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Fresh Emerald Daun Bawang Scarf Knot curved around round waist
  ctx.lineJoin = 'round';
  ctx.fillStyle = daunBawangGrad;
  ctx.strokeStyle = '#071e29';
  ctx.lineWidth = 1.6;
  ctx.fill(paths.scarf);
  ctx.stroke(paths.scarf);

  ctx.fillStyle = '#34d399';
  ctx.lineWidth = 1.4;
  ctx.fill(paths.scarfTail);
  ctx.stroke(paths.scarfTail);

  ctx.fillStyle = '#ffd23f';
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.arc(60, 76, 3.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Expressive Face centered on the Round Mendoan
  ctx.save();
  ctx.translate(lx * 5.1, ly * 3.9 + headCheerY * 0.85);

  const blushOpacity = (isSungkem ? 0.56 : isShout ? 0.62 : 0.42) + amp * 0.32;
  const blushScale = 1 + amp * 0.14;
  for (const cx of [31.5, 68.5]) {
    ctx.save();
    ctx.globalAlpha = blushOpacity;
    ctx.translate(cx, 54.5);
    ctx.scale(blushScale, blushScale);
    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(0, 0, 5.5, 3.5, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  if (isShout) {
    ctx.fillStyle = '#7dd3fc';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.fill(paths.sweat);
    ctx.stroke(paths.sweat);
  }

  // Eyebrows
  const eyebrowLift = isShout ? -5.2 - amp * 2.4 : -amp * 2.8;
  const eyebrowBounce = ((isShout ? 18 : amp * 4.5) * Math.PI) / 180;
  ctx.save();
  ctx.translate(0, eyebrowLift);
  ctx.strokeStyle = '#4a2109';
  ctx.lineWidth = isShout ? 2.7 : 2.4;
  ctx.lineCap = 'round';
  ctx.save();
  ctx.translate(39, 38.8);
  ctx.rotate(-eyebrowBounce);
  ctx.translate(-39, -38.8);
  ctx.stroke(paths.browL);
  ctx.restore();
  ctx.save();
  ctx.translate(61, 38.8);
  ctx.rotate(eyebrowBounce);
  ctx.translate(-61, -38.8);
  ctx.stroke(paths.browR);
  ctx.restore();
  ctx.restore();

  // Eyes
  if (isSungkem) {
    ctx.save();
    ctx.strokeStyle = '#3b1906';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.stroke(paths.sungkemEyeL);
    ctx.stroke(paths.sungkemEyeR);
    ctx.restore();
  } else if (isShout) {
    ctx.save();
    for (const ex of [38.5, 61.5]) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#071e29';
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.ellipse(ex, 46.2, 6.4, 7.1, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#071e29';
      ctx.beginPath();
      ctx.arc(ex, 46.6, 1.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(ex + 2.1, 43.8, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  } else {
    const blinkCycle = ((timeSec + 1.3) % 4) / 4;
    const blinkScaleY =
      blinkCycle > 0.92 ? 1 - 0.9 * Math.sin(((blinkCycle - 0.92) / 0.08) * Math.PI) : 1;
    ctx.save();
    ctx.translate(50, 47.2);
    ctx.scale(1, blinkScaleY);
    ctx.translate(-50, -47.2);

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.1;
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.ellipse(ex, 47.2, 5.1, 5.7, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.save();
    ctx.translate(lx * 1.9, ly * 1.5);
    ctx.fillStyle = '#071e29';
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.arc(ex, 47.6, 3.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#ffffff';
    for (const ex of [40.3, 62.3]) {
      ctx.beginPath();
      ctx.arc(ex, 45.9, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }

    const sparkleScale = (talking ? 0.85 + amp * 0.55 : 0.45) * 0.62;
    const sparkleOpacity = talking ? 0.55 + amp * 0.45 : 0.25;
    ctx.globalAlpha = sparkleOpacity;
    ctx.fillStyle = '#fffbeb';
    for (const ex of [39, 61]) {
      ctx.save();
      ctx.translate(ex, 45.8);
      ctx.scale(sparkleScale, sparkleScale);
      ctx.fill(eyeSparkle);
      ctx.restore();
    }
    ctx.restore();
    ctx.restore();
  }

  // Mouth
  if (isShout) {
    const rx = 7.2 + amp * 2.1;
    const ry = 5.4 + amp * 3.5;
    ctx.save();
    ctx.fillStyle = '#071e29';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(50, 61, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(50 - rx * 0.68, 61 - ry * 0.56);
    ctx.quadraticCurveTo(50, 61 - ry * 0.88, 50 + rx * 0.68, 61 - ry * 0.56);
    ctx.lineTo(50 + rx * 0.52, 61 - ry * 0.34);
    ctx.lineTo(50 - rx * 0.52, 61 - ry * 0.34);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(50, 61 + ry * 0.42, rx * 0.56, ry * 0.36, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else {
    const lumMouthY = isSungkem ? 59.5 : 56.8;
    const lumMouthDrop = (isSungkem ? 63.8 : 61.5) + amp * 4.2;
    const mouthWidthOffset = amp * 1.3;
    const talkPulse = talking && amp > 0.04 ? Math.sin((timeSec / 0.14) * Math.PI) * 0.5 + 0.5 : 0;
    const mouthScaleY = 1 + amp * (0.14 + talkPulse * 0.58);
    const mouthScaleX = 1 + amp * (0.03 - talkPulse * 0.09);

    ctx.save();
    ctx.translate(50, 58);
    ctx.scale(mouthScaleX, mouthScaleY);
    ctx.translate(-50, -58);
    const leftX = 42.2 - mouthWidthOffset;
    const rightX = 57.8 + mouthWidthOffset;
    ctx.beginPath();
    ctx.moveTo(leftX, lumMouthY);
    ctx.quadraticCurveTo(50, lumMouthDrop, rightX, lumMouthY);
    if (amp > 0.14) {
      ctx.quadraticCurveTo(50, lumMouthY - 1, leftX, lumMouthY);
      ctx.closePath();
      ctx.fillStyle = '#071e29';
      ctx.fill();
    }
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore(); // end face features

  // Expressive Iket Kepala Banyumasan Fitted to Round Mendoan Crown
  const blangkonShiftY = ly * 1.9 + headCheerY * 1.1 + (isShout ? -6.2 - amp * 2.6 : 0);
  const blangkonTilt =
    (((isShout ? -14.5 : isSungkem ? -4.2 : 6.5) + lx * 4.2 + amp * (isShout ? 2.8 : 1.2)) *
      Math.PI) /
    180;
  ctx.save();
  ctx.translate(lx * 2.7, blangkonShiftY);
  ctx.translate(50, 32);
  ctx.rotate(blangkonTilt);
  ctx.translate(-50, -32);

  ctx.lineJoin = 'round';
  ctx.fillStyle = '#5e2f16';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.5;
  ctx.fill(paths.iketanFlapL);
  ctx.stroke(paths.iketanFlapL);
  ctx.fill(paths.iketanKnot);
  ctx.stroke(paths.iketanKnot);

  ctx.fillStyle = iketanBatikGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2;
  ctx.fill(paths.iketanCrown);
  ctx.stroke(paths.iketanCrown);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.32)';
  ctx.lineWidth = 1.2;
  ctx.lineCap = 'round';
  ctx.stroke(paths.iketanPleats);

  ctx.fillStyle = 'rgba(255, 210, 63, 0.36)';
  ctx.fill(paths.iketanDiamonds);

  ctx.fillStyle = '#6e381c';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.4;
  ctx.fill(paths.iketanBand);
  ctx.stroke(paths.iketanBand);

  ctx.fillStyle = '#34d399';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(50, 30.8, 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Comic Shock Starburst + ?! OR Sparkles
  if (isShout) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(15, 22);
    ctx.lineTo(7, 14);
    ctx.moveTo(85, 22);
    ctx.lineTo(93, 14);
    ctx.stroke();

    ctx.strokeStyle = '#ff5a5f';
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.moveTo(21, 12);
    ctx.lineTo(17, 3);
    ctx.moveTo(79, 12);
    ctx.lineTo(83, 3);
    ctx.stroke();

    ctx.font = '900 16px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 3.2;
    ctx.strokeText('?!', 13, 7);
    ctx.fillStyle = '#ff5a5f';
    ctx.fillText('?!', 13, 7);
    ctx.restore();
  } else {
    ctx.font = '700 11.5px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#34d399';
    ctx.fillText('✦', 84, 17);
    ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
    ctx.fillStyle = 'rgba(255, 210, 63, 0.82)';
    ctx.fillText('✦', 16, 22);
  }

  // Panicked Hands-on-Cheeks Pose
  if (isShout) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = '#e89a38';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;
    ctx.fill(paths.shoutArmL);
    ctx.stroke(paths.shoutArmL);
    ctx.fill(paths.shoutArmR);
    ctx.stroke(paths.shoutArmR);

    ctx.fillStyle = '#ffe19e';
    ctx.lineWidth = 1.9;
    ctx.fill(paths.shoutPalmL);
    ctx.stroke(paths.shoutPalmL);
    ctx.fill(paths.shoutPalmR);
    ctx.stroke(paths.shoutPalmR);
    ctx.restore();
  }

  // Sungkem Closing Pose
  if (isSungkem) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = '#e89a38';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;
    ctx.fill(paths.sungkemSleeveL);
    ctx.stroke(paths.sungkemSleeveL);
    ctx.fill(paths.sungkemSleeveR);
    ctx.stroke(paths.sungkemSleeveR);

    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 2.1;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(44.2, 81.5);
    ctx.lineTo(46.2, 74.5);
    ctx.moveTo(55.8, 81.5);
    ctx.lineTo(53.8, 74.5);
    ctx.stroke();

    ctx.fillStyle = '#ffe19e';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.9;
    ctx.fill(paths.sungkemPalms);
    ctx.stroke(paths.sungkemPalms);

    ctx.strokeStyle = '#9a4b10';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(50, 63.6);
    ctx.lineTo(50, 81.8);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

function drawCompassRoseAtOrigin(ctx: CanvasRenderingContext2D, size: number) {
  const cp = getStaticPaths().compass;
  const s = size / 100;

  ctx.save();
  ctx.globalAlpha = 0.8;
  ctx.scale(s, s);

  ctx.save();
  ctx.strokeStyle = 'rgba(186,230,253,0.22)';
  ctx.lineWidth = 0.9;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.arc(50, 50, 38, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = 'rgba(186,230,253,0.18)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.arc(50, 50, 27, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(186,230,253,0.25)';
  ctx.fill(cp.ne);
  ctx.fill(cp.sw);
  ctx.fillStyle = 'rgba(186,230,253,0.2)';
  ctx.fill(cp.se);
  ctx.fill(cp.nw);

  ctx.fillStyle = 'rgba(255,210,63,0.88)';
  ctx.fill(cp.n);
  ctx.fillStyle = 'rgba(186,230,253,0.34)';
  ctx.fill(cp.s);
  ctx.fill(cp.e);
  ctx.fill(cp.w);

  ctx.fillStyle = '#071e29';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(50, 50, 2.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.font = '700 8px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = '#ffd23f';
  ctx.fillText('U', 50, 10.5);
  ctx.font = '600 7px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = 'rgba(186,230,253,0.55)';
  ctx.fillText('T', 92, 52.5);
  ctx.fillText('S', 50, 95);
  ctx.fillText('B', 8, 52.5);

  ctx.restore();
}

function drawSeaBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number, uiScale: number) {
  const seaGrad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.3,
    0,
    width * 0.5,
    height * 0.3,
    Math.max(width, height) * 0.85,
  );
  seaGrad.addColorStop(0, '#103f54');
  seaGrad.addColorStop(0.56, '#092635');
  seaGrad.addColorStop(1, '#041118');
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, 0, width, height);

  const northGlow = ctx.createRadialGradient(
    width * 0.48,
    height * 0.24,
    0,
    width * 0.48,
    height * 0.24,
    Math.max(width, height) * 0.52,
  );
  northGlow.addColorStop(0, 'rgba(56, 189, 248, 0.14)');
  northGlow.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = northGlow;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.strokeStyle = 'rgba(186, 230, 253, 0.028)';
  ctx.lineWidth = 1;
  const gridStep = 46 * uiScale;
  ctx.beginPath();
  for (let gx = 0; gx < width; gx += gridStep) {
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, height);
  }
  for (let gy = 0; gy < height; gy += gridStep) {
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
  }
  ctx.stroke();
  ctx.restore();
}

function getViewportCache(width: number, height: number, uiScale: number): ViewportLayerCache {
  const key = `${width}x${height}`;
  if (viewportLayerCache && viewportLayerCache.key === key) {
    return viewportLayerCache;
  }

  // Clear dimension-dependent caches when switching export layout or resolution
  settledHeaderCache.clear();
  subtitleLayoutCache.clear();

  const geom = getMapGeometries();
  const isPortrait = height > width;

  // 1. Backdrop cache
  let backdrop = createCacheCanvas(width, height);
  if (backdrop) {
    const bctx = getCacheCtx(backdrop);
    if (bctx) {
      drawSeaBackdrop(bctx, width, height, uiScale);
    } else {
      backdrop = null;
    }
  }

  // 2. Split Vignette strips cache (stronger portrait reading shelf behind top header + bottom scrim)
  const vignetteTopH = Math.ceil(height * (isPortrait ? 0.27 : 0.22));
  let vignetteTop = createCacheCanvas(width, vignetteTopH);
  if (vignetteTop) {
    const vctx = getCacheCtx(vignetteTop);
    if (vctx) {
      const vig = vctx.createLinearGradient(0, 0, 0, vignetteTopH);
      vig.addColorStop(0, isPortrait ? 'rgba(3, 10, 15, 0.96)' : 'rgba(4, 13, 19, 0.85)');
      if (isPortrait) {
        vig.addColorStop(0.55, 'rgba(3, 11, 17, 0.82)');
        vig.addColorStop(0.84, 'rgba(4, 13, 19, 0.28)');
      }
      vig.addColorStop(1, 'rgba(4, 13, 19, 0)');
      vctx.fillStyle = vig;
      vctx.fillRect(0, 0, width, vignetteTopH);
    } else {
      vignetteTop = null;
    }
  }

  const vignetteBottomH = Math.ceil(height * 0.28);
  let vignetteBottom = createCacheCanvas(width, vignetteBottomH);
  if (vignetteBottom) {
    const vctx = getCacheCtx(vignetteBottom);
    if (vctx) {
      const vig = vctx.createLinearGradient(0, 0, 0, vignetteBottomH);
      vig.addColorStop(0, 'rgba(4, 13, 19, 0)');
      vig.addColorStop(1, 'rgba(4, 13, 19, 0.92)');
      vctx.fillStyle = vig;
      vctx.fillRect(0, 0, width, vignetteBottomH);
    } else {
      vignetteBottom = null;
    }
  }

  // 3. Compass rose cache
  const compassSize = Math.round((isPortrait ? 52 : 72) * uiScale);
  const compassX = width - Math.round((isPortrait ? 22 : 41) * uiScale) - compassSize;
  const compassY = Math.round((isPortrait ? 54 : 48) * uiScale);
  let compass = createCacheCanvas(compassSize, compassSize);
  if (compass) {
    const cctx = getCacheCtx(compass);
    if (cctx) {
      drawCompassRoseAtOrigin(cctx, compassSize);
    } else {
      compass = null;
    }
  }

  // 4. Footer scrim cache
  const footerScrimH = Math.ceil((isPortrait ? 336 : 228) * uiScale);
  let footerScrim = createCacheCanvas(width, footerScrimH);
  if (footerScrim) {
    const fctx = getCacheCtx(footerScrim);
    if (fctx) {
      const footerGrad = fctx.createLinearGradient(0, 0, 0, footerScrimH);
      footerGrad.addColorStop(0, 'rgba(3, 13, 20, 0)');
      footerGrad.addColorStop(0.35, 'rgba(3, 13, 20, 0.82)');
      footerGrad.addColorStop(1, 'rgba(2, 8, 13, 0.98)');
      fctx.fillStyle = footerGrad;
      fctx.fillRect(0, 0, width, footerScrimH);
    } else {
      footerScrim = null;
    }
  }

  // 5. Bottom sea waves cache
  const waveW = Math.ceil(width * 1.12);
  const waveH = Math.ceil(height * 0.24);
  let waveBack = createCacheCanvas(waveW, waveH);
  if (waveBack) {
    const wbCtx = getCacheCtx(waveBack);
    if (wbCtx) {
      wbCtx.scale(waveW / 1440, waveH / 180);
      const wgBack = wbCtx.createLinearGradient(0, 0, 0, 180);
      wgBack.addColorStop(0, 'rgba(56,189,248,0.11)');
      wgBack.addColorStop(0.55, 'rgba(12,74,110,0.16)');
      wgBack.addColorStop(1, 'rgba(4,17,24,0.24)');
      wbCtx.fillStyle = wgBack;
      wbCtx.fill(geom.bottomWaveBack);
      wbCtx.strokeStyle = 'rgba(186,230,253,0.18)';
      wbCtx.lineWidth = 1.2;
      wbCtx.stroke(geom.bottomWaveBackLine);
    } else {
      waveBack = null;
    }
  }

  let waveFront = createCacheCanvas(waveW, waveH);
  if (waveFront) {
    const wfCtx = getCacheCtx(waveFront);
    if (wfCtx) {
      wfCtx.scale(waveW / 1440, waveH / 180);
      const wgFront = wfCtx.createLinearGradient(0, 0, 0, 180);
      wgFront.addColorStop(0, 'rgba(125,211,252,0.12)');
      wgFront.addColorStop(0.48, 'rgba(7,89,133,0.2)');
      wgFront.addColorStop(1, 'rgba(3,11,16,0.32)');
      wfCtx.fillStyle = wgFront;
      wfCtx.fill(geom.bottomWaveFront);
      wfCtx.strokeStyle = 'rgba(125,211,252,0.22)';
      wfCtx.lineWidth = 1.4;
      wfCtx.stroke(geom.bottomWaveFrontLine);
    } else {
      waveFront = null;
    }
  }

  // 6. Opening Hook Banner cache
  const hookBannerW = Math.ceil(Math.min(isPortrait ? 560 * uiScale : 468 * uiScale, width - 48 * uiScale));
  const hookBannerH = Math.ceil(54 * uiScale);
  let hookBanner: OffscreenCanvasLike | null = null;
  if (ACTIVE_STORY.intro.hookLine) {
    const pad = Math.ceil(4 * uiScale);
    hookBanner = createCacheCanvas(hookBannerW + pad * 2, hookBannerH + pad * 2);
    if (hookBanner) {
      const hctx = getCacheCtx(hookBanner);
      if (hctx) {
        hctx.fillStyle = 'rgba(6, 24, 34, 0.94)';
        hctx.strokeStyle = 'rgba(255, 210, 63, 0.55)';
        hctx.lineWidth = 1.5 * uiScale;
        drawRoundedRect(hctx, pad, pad, hookBannerW, hookBannerH, 12 * uiScale);
        hctx.fill();
        hctx.stroke();

        hctx.textAlign = 'center';
        hctx.textBaseline = 'top';
        if (ACTIVE_STORY.intro.hookTag) {
          const spacedTag = ACTIVE_STORY.intro.hookTag
            .toUpperCase()
            .split('')
            .join(' ')
            .replace(/   /g, '   ');
          hctx.font = `700 ${(10 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
          hctx.fillStyle = '#ff8589';
          hctx.fillText(spacedTag, pad + hookBannerW / 2, pad + 9 * uiScale);
        }

        hctx.font = `800 ${((isPortrait ? 15.5 : 16.5) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
        hctx.fillStyle = '#ffd23f';
        hctx.fillText(ACTIVE_STORY.intro.hookLine, pad + hookBannerW / 2, pad + 25 * uiScale);
      } else {
        hookBanner = null;
      }
    }
  }

  // 6b. Opening Large Hero Title Banner ("SEJARAH WILAYAH BANYUMAS") above Shouting Mascots
  const heroTitleW = Math.ceil(Math.min(isPortrait ? 580 * uiScale : 620 * uiScale, width - 48 * uiScale));
  const heroTitleH = Math.ceil((isPortrait ? 78 : 82) * uiScale);
  const heroPad = Math.ceil(8 * uiScale);
  let heroTitle: OffscreenCanvasLike | null = createCacheCanvas(
    heroTitleW + heroPad * 2,
    heroTitleH + heroPad * 2,
  );
  if (heroTitle) {
    const htCtx = getCacheCtx(heroTitle);
    if (htCtx) {
      htCtx.fillStyle = 'rgba(4, 19, 28, 0.9)';
      htCtx.strokeStyle = 'rgba(255, 210, 63, 0.6)';
      htCtx.lineWidth = 1.6 * uiScale;
      drawRoundedRect(htCtx, heroPad, heroPad, heroTitleW, heroTitleH, 16 * uiScale);
      htCtx.fill();
      htCtx.stroke();

      htCtx.textAlign = 'center';
      htCtx.textBaseline = 'top';
      const spacedEyebrow = ACTIVE_STORY.intro.eyebrow
        .toUpperCase()
        .split('')
        .join(' ')
        .replace(/   /g, '   ');
      htCtx.font = `700 ${((isPortrait ? 10.5 : 11) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      htCtx.fillStyle = '#34d399';
      htCtx.fillText(spacedEyebrow, heroPad + heroTitleW / 2, heroPad + 11 * uiScale);

      const heroFontPx = (isPortrait ? 27 : 31) * uiScale;
      htCtx.font = `900 ${heroFontPx.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      htCtx.fillStyle = 'rgba(0,0,0,0.65)';
      htCtx.fillText(
        'SEJARAH WILAYAH BANYUMAS',
        heroPad + heroTitleW / 2,
        heroPad + 28 * uiScale + 2 * uiScale,
      );
      htCtx.fillStyle = '#ffd23f';
      htCtx.fillText('SEJARAH WILAYAH BANYUMAS', heroPad + heroTitleW / 2, heroPad + 28 * uiScale);

      const lineW = 96 * uiScale;
      const lineGrad = htCtx.createLinearGradient(
        heroPad + heroTitleW / 2 - lineW / 2,
        0,
        heroPad + heroTitleW / 2 + lineW / 2,
        0,
      );
      lineGrad.addColorStop(0, 'rgba(255, 210, 63, 0)');
      lineGrad.addColorStop(0.5, '#ffd23f');
      lineGrad.addColorStop(1, 'rgba(255, 210, 63, 0)');
      htCtx.fillStyle = lineGrad;
      htCtx.fillRect(
        heroPad + heroTitleW / 2 - lineW / 2,
        heroPad + heroTitleH - 12 * uiScale,
        lineW,
        2.2 * uiScale,
      );
    } else {
      heroTitle = null;
    }
  }

  // 7. Closing CTA Bar cache
  const closingCtaW = Math.ceil(Math.min(372 * uiScale, width - 48 * uiScale));
  const closingCtaH = Math.ceil(34 * uiScale);
  const ctaPad = Math.ceil(4 * uiScale);
  let closingCta = createCacheCanvas(closingCtaW + ctaPad * 2, closingCtaH + ctaPad * 2);
  if (closingCta) {
    const cctx = getCacheCtx(closingCta);
    if (cctx) {
      cctx.fillStyle = 'rgba(6, 24, 34, 0.92)';
      cctx.strokeStyle = 'rgba(255, 210, 63, 0.5)';
      cctx.lineWidth = 1.4 * uiScale;
      drawRoundedRect(cctx, ctaPad, ctaPad, closingCtaW, closingCtaH, 10 * uiScale);
      cctx.fill();
      cctx.stroke();

      cctx.font = `700 ${(13 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      cctx.textAlign = 'center';
      cctx.textBaseline = 'middle';
      cctx.fillStyle = '#ffd23f';
      cctx.fillText(
        '♥ Like   ·   + Follow   ·   Komen Daerahmu!',
        ctaPad + closingCtaW / 2,
        ctaPad + closingCtaH / 2 + 0.5 * uiScale,
      );
    } else {
      closingCta = null;
    }
  }

  viewportLayerCache = {
    key,
    backdrop,
    vignetteTop,
    vignetteTopH,
    vignetteBottom,
    vignetteBottomH,
    compass,
    compassX,
    compassY,
    compassSize,
    footerScrim,
    footerScrimH,
    waveBack,
    waveFront,
    waveW,
    waveH,
    hookBanner,
    hookBannerW,
    hookBannerH,
    heroTitle,
    heroTitleW,
    heroTitleH,
    closingCta,
    closingCtaW,
    closingCtaH,
    barGrad: null,
  };
  return viewportLayerCache;
}

export function renderMp4Frame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  state: RenderFrameState,
  precomputedEras: EraMorphPrecomputed[],
): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.setLineDash([]);

  const era = ERAS[state.eraIndex];
  const precomputed = precomputedEras[state.eraIndex];
  const geom = getMapGeometries();
  const { tx, ty, scale } = computeMapTransform(width, height, state.cameraFocus);
  const zoomFactor = Math.min(1, Math.max(0, (state.cameraFocus.zoom - 1.04) / 0.62));
  const isPortrait = height > width;
  const uiScale = isPortrait ? width / 720 : width / 1280;
  const mapLayerScale = width >= 1920 ? 2 : 1.5;
  const vpCache = getViewportCache(width, height, uiScale);
  const mapLayers = getMapStaticLayers(mapLayerScale);
  const ctxGrads = getCtxGradients(ctx);

  // 1. Deep Sea Backdrop + Northern Sunlight Illumination + Grid (cached)
  if (vpCache.backdrop) {
    ctx.drawImage(vpCache.backdrop as CanvasImageSource, 0, 0);
  } else {
    drawSeaBackdrop(ctx, width, height, uiScale);
  }

  // 2. Map Camera Space (1000x720 -> Viewport)
  ctx.save();
  ctx.translate(tx, ty);
  ctx.scale(scale, scale);

  const activeFocusIdsList =
    state.activeFocusIds !== undefined ? state.activeFocusIds : era.highlightIds;
  const activeFocusSet = new Set(activeFocusIdsList);
  const getFocusWeight = (id: string): number => {
    if (state.focusWeights && state.focusWeights[id] !== undefined) {
      return state.focusWeights[id];
    }
    return activeFocusSet.has(id) ? 1 : 0;
  };

  let hasTransitioningFocus = false;
  if (state.focusWeights) {
    for (const dist of SORTED_DISTRICTS) {
      const w = state.focusWeights[dist.id] ?? 0;
      if (w > 0.005 && w < 0.995) {
        hasTransitioningFocus = true;
        break;
      }
    }
  }

  const eased = state.morphEased;
  const isSettledFrame =
    !state.isMorphingNow && (eased <= 0.001 || eased >= 0.999) && !hasTransitioningFocus;
  const settledPhase = eased >= 0.999 ? 1 : 0;

  // Draw neighbors right away only when not using combined settled map blit
  if (!isSettledFrame) {
    if (mapLayers.neighbors) {
      ctx.drawImage(mapLayers.neighbors as CanvasImageSource, 0, 0, 1000, 720);
    } else {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineWidth = 1.5;
      for (const n of geom.neighbors) {
        ctx.fillStyle = n.highlight
          ? LOCKED_PRESET.palette.neighborHighlightFill
          : LOCKED_PRESET.palette.neighborFill;
        ctx.strokeStyle = n.highlight
          ? LOCKED_PRESET.palette.neighborHighlightStroke
          : LOCKED_PRESET.palette.neighborStroke;
        ctx.fill(n.p);
        ctx.stroke(n.p);
      }

      ctx.font = '800 11px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      for (const n of geom.neighbors) {
        ctx.fillStyle = n.highlight ? 'rgba(253,164,175,0.8)' : 'rgba(148,197,219,0.55)';
        ctx.fillText(n.label, n.labelPos[0], n.labelPos[1]);
      }
      ctx.restore();
    }
  }

  const drawDistrictsPass = (
    targetCtx: CanvasRenderingContext2D,
    passEased: number,
    isMorphingPass: boolean,
    flexAmt: number,
    outRuntime: Map<string, { path2d: Path2D; liftY: number }>,
    outLiftYs: Map<string, number>,
  ) => {
    for (const dist of SORTED_DISTRICTS) {
      const spec = precomputed.specs.get(dist.id)!;
      const { prevState, nextState, isSplittingHere, startElev, endElev, origin, maxRadius } = spec;
      const touchesSeam = precomputed.districtHasActiveEdge.has(dist.id);

      const path2d =
        touchesSeam && Math.abs(flexAmt) > 0.002
          ? buildOrganicPolygonPath2D(
              dist.pts,
              precomputed.activeEdges,
              flexAmt,
              precomputed.edgeSeedMap,
            )
          : geom.staticDistrictPaths.get(dist.id)!;

      const isGainingAutonomy = !prevState.isAutonomous && nextState.isAutonomous;
      const waveOffset = isGainingAutonomy
        ? Math.max(0, Math.min(0.28, ((dist.labelPos[0] - 190) / 560) * 0.28))
        : 0;
      const localEased = isGainingAutonomy
        ? easeCinematicRiver(Math.max(0, Math.min(1, (passEased - waveOffset) / (1 - waveOffset))))
        : passEased;

      const splitAlpha =
        prevState.isSplit === nextState.isSplit
          ? nextState.isSplit
            ? 1
            : 0
          : prevState.isSplit
            ? 1 - localEased
            : localEased;

      const autonomyAlpha =
        prevState.isAutonomous === nextState.isAutonomous
          ? nextState.isAutonomous
            ? 1
            : 0
          : prevState.isAutonomous
            ? 1 - localEased
            : localEased;

      const transferredAlpha =
        prevState.isTransferred === nextState.isTransferred
          ? nextState.isTransferred
            ? 1
            : 0
          : prevState.isTransferred
            ? 1 - localEased
            : localEased;

      const directFocusW = getFocusWeight(dist.id);
      const inheritsParentSlot = Boolean(dist.parentId && !nextState.isSplit);
      const inheritedParentFocusW = inheritsParentSlot ? getFocusWeight(dist.parentId!) : 0;
      const rawFocusW = Math.max(directFocusW, inheritedParentFocusW);
      const focusW =
        (splitAlpha > 0.25 || inheritsParentSlot) && (!state.hasBoundaryMorph || localEased >= 0.2)
          ? rawFocusW
          : 0;

      const currentElev = startElev + (endElev - startElev) * localEased;
      const statusReliefScale = (1 - transferredAlpha * 0.52) * (0.5 + 0.5 * autonomyAlpha);
      const liftY = (1.4 + currentElev * 6.2) * statusReliefScale + 4.8 * focusW;
      const shadowDx = 1.6 + currentElev * 4.2 + 2.2 * focusW;
      const shadowDy = 2.6 + currentElev * 6.0 + 4.4 * focusW;

      outRuntime.set(dist.id, { path2d, liftY });
      outLiftYs.set(dist.id, liftY);

      const baseFill = isSplittingHere
        ? prevState.fill
        : lerpHex(prevState.fill, nextState.fill, localEased);
      const effectiveFill =
        state.activeFocusColor && focusW > 0.005
          ? lerpHex(baseFill, state.activeFocusColor, focusW * 0.92)
          : baseFill;
      const cliffSourceFill = isSplittingHere
        ? lerpHex(prevState.fill, nextState.fill, localEased)
        : baseFill;
      const effectiveCliffSource =
        state.activeFocusColor && focusW > 0.005
          ? lerpHex(cliffSourceFill, state.activeFocusColor, focusW * 0.92)
          : cliffSourceFill;
      const cliffColor = darkenColor(effectiveCliffSource, 0.41);

      let strokeColor = `rgba(255,255,255,${(0.92 * splitAlpha).toFixed(2)})`;
      let strokeWidth = 1.5;

      if (isSplittingHere) {
        strokeColor = prevState.fill;
        strokeWidth = 1.2;
      } else if (splitAlpha < 0.05) {
        strokeColor = effectiveFill;
        strokeWidth = 1.2;
      } else if (focusW > 0.45) {
        strokeColor = LOCKED_PRESET.palette.gold;
        strokeWidth = 1.5 + 1.15 * focusW;
      } else if (era.highlightIds.includes(dist.id) && localEased > 0.25 && localEased < 0.99) {
        strokeColor = LOCKED_PRESET.palette.gold;
        strokeWidth = 2.4;
      } else if (transferredAlpha > 0.35) {
        strokeColor = `rgba(255, 90, 95, ${(0.38 + 0.16 * transferredAlpha).toFixed(2)})`;
        strokeWidth = 1.4;
      } else if (autonomyAlpha < 0.99) {
        const sr = Math.round(148 + (255 - 148) * autonomyAlpha);
        const sg = Math.round(197 + (255 - 197) * autonomyAlpha);
        const sb = Math.round(219 + (255 - 219) * autonomyAlpha);
        const sa = 0.38 + 0.54 * splitAlpha * autonomyAlpha;
        strokeColor = `rgba(${sr}, ${sg}, ${sb}, ${sa.toFixed(2)})`;
        strokeWidth = 1.25 + 0.25 * autonomyAlpha;
      } else {
        strokeColor = `rgba(255,255,255,${(0.92 * splitAlpha).toFixed(2)})`;
      }

      // Shadow (smoothly blended across morph completion + delineation focus lift)
      targetCtx.save();
      targetCtx.translate(shadowDx, shadowDy);
      const morphShadow = 0.18 + currentElev * 0.2;
      const settledShadow = 0.26 + currentElev * 0.34;
      const shadowBlend = isMorphingPass ? Math.max(0, (passEased - 0.8) / 0.2) : 1;
      const baseShadowOpacity =
        morphShadow + (settledShadow - morphShadow) * shadowBlend + 0.16 * focusW;
      targetCtx.fillStyle = `rgba(2, 9, 16, ${Math.min(0.76, baseShadowOpacity).toFixed(2)})`;
      targetCtx.fill(path2d);
      targetCtx.restore();

      // Cliff
      targetCtx.save();
      targetCtx.translate(0, Math.max(0.5, 1.8 - liftY * 0.2));
      targetCtx.globalAlpha = 0.94;
      targetCtx.fillStyle = cliffColor;
      targetCtx.fill(path2d);
      targetCtx.restore();

      // Raised base polygon + Delineation Outer Halo
      targetCtx.save();
      targetCtx.translate(0, -liftY);
      const restOpacity = 0.88 + 0.04 * autonomyAlpha * (1 - transferredAlpha);
      const highlightBoost = Math.max(
        0.08 * focusW,
        era.highlightIds.includes(dist.id)
          ? 0.06 * Math.min(1, Math.max(0, (localEased - 0.2) / 0.3))
          : 0,
      );
      targetCtx.globalAlpha = Math.min(0.98, restOpacity + highlightBoost);
      targetCtx.fillStyle = effectiveFill;
      targetCtx.fill(path2d);

      if (focusW > 0.02 && !isSplittingHere && splitAlpha >= 0.05) {
        targetCtx.save();
        targetCtx.globalAlpha = 0.36 * focusW;
        targetCtx.strokeStyle = '#ffd23f';
        targetCtx.lineWidth = 5.4;
        targetCtx.lineJoin = 'round';
        targetCtx.stroke(path2d);
        targetCtx.restore();
      }

      targetCtx.globalAlpha = 1;
      targetCtx.strokeStyle = strokeColor;
      targetCtx.lineWidth = strokeWidth;
      targetCtx.lineJoin = 'round';
      if (transferredAlpha > 0.5 || autonomyAlpha < 0.45) {
        targetCtx.setLineDash([5, 3]);
      }
      targetCtx.stroke(path2d);
      targetCtx.restore();

      // Radial clipped color reveal for splitting child district
      if (isSplittingHere && localEased > 0.015) {
        const revealSpan = Math.min(1, Math.max(0, (localEased - 0.05) / 0.9));
        const revealEase = 1 - Math.pow(1 - revealSpan, 3);
        const radius = maxRadius * revealEase;

        targetCtx.save();
        targetCtx.beginPath();
        targetCtx.arc(origin[0], origin[1], Math.max(0.1, radius), 0, Math.PI * 2);
        targetCtx.clip();
        targetCtx.translate(0, -liftY);
        targetCtx.globalAlpha = nextState.isTransferred ? 0.88 : 0.94;
        const effectiveRevealFill =
          state.activeFocusColor && focusW > 0.005
            ? lerpHex(nextState.fill, state.activeFocusColor, focusW * 0.92)
            : nextState.fill;
        targetCtx.fillStyle = effectiveRevealFill;
        targetCtx.fill(path2d);
        targetCtx.globalAlpha = 1;
        targetCtx.strokeStyle =
          focusW > 0.45
            ? LOCKED_PRESET.palette.gold
            : nextState.isTransferred
              ? `rgba(255, 90, 95, ${(0.54 * Math.min(1, localEased * 1.15)).toFixed(2)})`
              : `rgba(255,255,255,${(0.92 * Math.min(1, localEased * 1.15)).toFixed(2)})`;
        targetCtx.lineWidth = focusW > 0.45 ? 2.6 : nextState.isTransferred ? 1.4 : 1.5;
        targetCtx.lineJoin = 'round';
        if (nextState.isTransferred) {
          targetCtx.setLineDash([5, 3]);
        }
        targetCtx.stroke(path2d);
        targetCtx.restore();
      }
    }
  };

  const districtRuntimeCache = new Map<string, { path2d: Path2D; liftY: number }>();
  let settledLiftYs: Map<string, number> | null = null;
  let usedSettledBlit = false;

  if (isSettledFrame) {
    const activeFocusKey = [...activeFocusSet].sort().join(',');
    const cacheKey = `${mapLayerScale}:${state.eraIndex}:${state.prevEraIndex}:${settledPhase}:${activeFocusKey}:${state.activeFocusColor ?? ''}`;
    if (!settledEraDistrictsCache || settledEraDistrictsCache.key !== cacheKey) {
      const cw = Math.round(1000 * mapLayerScale);
      const ch = Math.round(720 * mapLayerScale);
      const bakedCanvas = createCacheCanvas(cw, ch);
      if (bakedCanvas) {
        const bctx = getCacheCtx(bakedCanvas);
        if (bctx) {
          bctx.scale(mapLayerScale, mapLayerScale);
          if (mapLayers.neighbors) {
            bctx.drawImage(mapLayers.neighbors as CanvasImageSource, 0, 0, 1000, 720);
          } else {
            bctx.save();
            bctx.lineJoin = 'round';
            bctx.lineWidth = 1.5;
            for (const n of geom.neighbors) {
              bctx.fillStyle = n.highlight
                ? LOCKED_PRESET.palette.neighborHighlightFill
                : LOCKED_PRESET.palette.neighborFill;
              bctx.strokeStyle = n.highlight
                ? LOCKED_PRESET.palette.neighborHighlightStroke
                : LOCKED_PRESET.palette.neighborStroke;
              bctx.fill(n.p);
              bctx.stroke(n.p);
            }
            bctx.font = '800 11px "Plus Jakarta Sans", sans-serif';
            bctx.textAlign = 'center';
            for (const n of geom.neighbors) {
              bctx.fillStyle = n.highlight ? 'rgba(253,164,175,0.8)' : 'rgba(148,197,219,0.55)';
              bctx.fillText(n.label, n.labelPos[0], n.labelPos[1]);
            }
            bctx.restore();
          }
          if (mapLayers.coastalHalo) {
            bctx.drawImage(mapLayers.coastalHalo as CanvasImageSource, 0, 0, 1000, 720);
          } else {
            bctx.save();
            bctx.translate(0, 1.5);
            bctx.lineJoin = 'round';
            bctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
            bctx.lineWidth = 10;
            for (const dist of SORTED_DISTRICTS) {
              bctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
            }
            bctx.strokeStyle = 'rgba(255, 210, 63, 0.12)';
            bctx.lineWidth = 3.2;
            for (const dist of SORTED_DISTRICTS) {
              bctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
            }
            bctx.restore();
          }
          const liftYs = new Map<string, number>();
          drawDistrictsPass(bctx, settledPhase, false, 0, new Map(), liftYs);
          settledEraDistrictsCache = { key: cacheKey, canvas: bakedCanvas, liftYs };
        }
      }
    }

    if (settledEraDistrictsCache && settledEraDistrictsCache.key === cacheKey) {
      ctx.drawImage(settledEraDistrictsCache.canvas as CanvasImageSource, 0, 0, 1000, 720);
      settledLiftYs = settledEraDistrictsCache.liftYs;
      usedSettledBlit = true;
    } else if (mapLayers.neighbors) {
      ctx.drawImage(mapLayers.neighbors as CanvasImageSource, 0, 0, 1000, 720);
    }
  }

  // Sea label & animated waves (drawn above neighbors sea-top)
  ctx.save();
  ctx.font = '800 14px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(186,230,253,0.45)';
  ctx.fillText(geom.spacedSeaText, ACTIVE_STORY.seaLabel.x, ACTIVE_STORY.seaLabel.y);

  const wavePhaseA = Math.sin((state.globalTimeSec / 6.5) * Math.PI * 2);
  ctx.save();
  ctx.translate(2 + wavePhaseA * 16, -1.5 - wavePhaseA * 1.5);
  ctx.globalAlpha = 0.35 + wavePhaseA * 0.1;
  ctx.lineCap = 'round';
  for (const w of geom.seaWavesA) {
    ctx.strokeStyle = w.stroke;
    ctx.lineWidth = w.width;
    ctx.stroke(w.p);
  }
  ctx.restore();

  const wavePhaseB = Math.sin((state.globalTimeSec / 8) * Math.PI * 2);
  ctx.save();
  ctx.translate(-wavePhaseB * 16, wavePhaseB * 1.5);
  ctx.globalAlpha = 0.29 - wavePhaseB * 0.09;
  ctx.lineCap = 'round';
  for (const w of geom.seaWavesB) {
    ctx.strokeStyle = w.stroke;
    ctx.lineWidth = w.width;
    ctx.stroke(w.p);
  }
  ctx.restore();
  ctx.restore();

  const flexAmount =
    state.hasBoundaryMorph && eased > 0 && eased < 1
      ? Math.sin(eased * Math.PI) * (1 - eased * 0.16)
      : 0;

  if (!usedSettledBlit) {
    // Coastal continental-shelf halo behind Batang landmass (cached 2x)
    if (mapLayers.coastalHalo) {
      ctx.drawImage(mapLayers.coastalHalo as CanvasImageSource, 0, 0, 1000, 720);
    } else {
      ctx.save();
      ctx.translate(0, 1.5);
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 10;
      for (const dist of SORTED_DISTRICTS) {
        ctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
      }
      ctx.strokeStyle = 'rgba(255, 210, 63, 0.12)';
      ctx.lineWidth = 3.2;
      for (const dist of SORTED_DISTRICTS) {
        ctx.stroke(geom.staticDistrictPaths.get(dist.id)!);
      }
      ctx.restore();
    }

    drawDistrictsPass(
      ctx,
      eased,
      state.isMorphingNow,
      flexAmount,
      districtRuntimeCache,
      new Map(),
    );
  }

  // Golden Shimmer Borders on Delineated Active Districts
  const shimmerOffset = -((state.globalTimeSec / 3.6) * 120);
  for (const dist of SORTED_DISTRICTS) {
    const spec = precomputed.specs.get(dist.id)!;
    const focusW = getFocusWeight(dist.id);
    const showShimmer =
      focusW > 0.35 &&
      (!state.hasBoundaryMorph || eased >= 0.72) &&
      (spec.nextState.isSplit || eased < 0.8);
    if (!showShimmer) continue;

    const path2d =
      districtRuntimeCache.get(dist.id)?.path2d ?? geom.staticDistrictPaths.get(dist.id)!;
    const liftY = districtRuntimeCache.get(dist.id)?.liftY ?? settledLiftYs?.get(dist.id) ?? 2;

    ctx.save();
    ctx.translate(0, -liftY);
    ctx.globalAlpha = 0.78 * focusW;
    ctx.strokeStyle = ctxGrads.shimmerGrad;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([24, 96]);
    ctx.lineDashOffset = shimmerOffset;
    ctx.stroke(path2d);
    ctx.restore();
  }

  const hasVisibleSeams = state.isMorphingNow && eased > 0.002 && eased < 1;

  if (!hasVisibleSeams && mapLayers.landAndRivers) {
    ctx.drawImage(mapLayers.landAndRivers as CanvasImageSource, 0, 0, 1000, 720);
  } else {
    // Topographic Contours + Directional Sunlit Landmass Sheen (cached 2x)
    if (mapLayers.landOverlay) {
      ctx.drawImage(mapLayers.landOverlay as CanvasImageSource, 0, 0, 1000, 720);
    } else {
      ctx.save();
      ctx.translate(0, -3.8);
      ctx.clip(geom.storyLandClip);
      const sheen = ctx.createLinearGradient(230, 140, 770, 620);
      sheen.addColorStop(0, 'rgba(255, 248, 220, 0.09)');
      sheen.addColorStop(0.48, 'rgba(255, 255, 255, 0)');
      sheen.addColorStop(1, 'rgba(4, 17, 24, 0.08)');
      ctx.fillStyle = sheen;
      ctx.fillRect(120, 140, 760, 480);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const c of geom.contours) {
        ctx.strokeStyle = c.stroke;
        ctx.lineWidth = c.width;
        ctx.stroke(c.p);
      }
      ctx.font = '700 6.8px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(48, 22, 6, 0.65)';
      ctx.fillStyle = 'rgba(245, 206, 118, 0.62)';
      for (const e of ACTIVE_STORY.elevationLabels) {
        ctx.strokeText(e.label, e.x, e.y);
        ctx.fillText(e.label, e.x, e.y);
      }
      ctx.restore();
    }

    // Growing Cubic Bezier River Split Seams
    if (hasVisibleSeams) {
      const growRatio = Math.min(1, eased * 1.16);
      const fadeOut =
        eased > 0.78 ? Math.max(0, 1 - (eased - 0.78) / 0.22) : Math.min(1, eased * 5);

      ctx.save();
      ctx.translate(0, -3.5);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (const seam of era.splitSeams) {
        const chain = buildSeamCubicChain(seam.points, flexAmount, precomputed.edgeSeedMap);
        const { path: seamPath, tip } = evalGrowingCubicSeamPath2D(chain, growRatio);
        if (!seamPath) continue;

        ctx.save();
        ctx.globalAlpha = fadeOut * 0.44;
        ctx.strokeStyle = seam.color;
        ctx.lineWidth = 7;
        ctx.stroke(seamPath);
        ctx.restore();

        ctx.save();
        ctx.globalAlpha = fadeOut;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.6;
        ctx.stroke(seamPath);
        ctx.restore();

        if (tip) {
          const tipFade = growRatio < 0.96 ? fadeOut : fadeOut * (1 - (growRatio - 0.96) / 0.04);
          ctx.save();
          ctx.globalAlpha = Math.max(0, tipFade);
          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = seam.color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(tip[0], tip[1], 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      }
      ctx.restore();
    }

    // Rivers (cached 2x)
    if (mapLayers.riversOverlay) {
      ctx.drawImage(mapLayers.riversOverlay as CanvasImageSource, 0, 0, 1000, 720);
    } else {
      ctx.save();
      ctx.translate(0, -3.2);
      ctx.globalAlpha = 0.48;
      ctx.strokeStyle = '#7dd3fc';
      ctx.lineCap = 'round';
      for (const r of geom.rivers) {
        ctx.lineWidth = r.width;
        ctx.stroke(r.p);
      }
      ctx.restore();
    }
  }

  // Drifting Clouds (using pre-rendered sprite; zero per-frame createRadialGradient)
  const cloudSprite = getSoftCloudSprite();
  const drawSoftCloud = (cx: number, cy: number, rx: number, ry: number, period: number, offset: number) => {
    const p = ((state.globalTimeSec + offset) % period) / period;
    const dx = -80 + 240 * p;
    const alpha = p < 0.15 ? p / 0.15 : p > 0.85 ? (1 - p) / 0.15 : 1;
    if (cloudSprite) {
      ctx.globalAlpha = alpha;
      ctx.drawImage(cloudSprite as CanvasImageSource, cx + dx - rx, cy - ry, rx * 2, ry * 2);
    } else {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(cx + dx, cy);
      ctx.scale(1, ry / rx);
      const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
      cg.addColorStop(0, 'rgba(224,242,254,0.08)');
      cg.addColorStop(0.65, 'rgba(224,242,254,0.03)');
      cg.addColorStop(1, 'rgba(224,242,254,0)');
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  };
  ctx.save();
  for (const cloud of ACTIVE_STORY.cloudAnchors) {
    drawSoftCloud(cloud.cx, cloud.cy, cloud.rx, cloud.ry, cloud.period, cloud.offset);
    drawSoftCloud(
      cloud.cx + 36,
      cloud.cy + 7,
      Math.round(cloud.rx * 0.68),
      Math.round(cloud.ry * 0.72),
      cloud.period,
      cloud.offset,
    );
  }
  ctx.restore();

  // District Labels
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  for (const dist of SORTED_DISTRICTS) {
    const spec = precomputed.specs.get(dist.id)!;
    const { prevState, nextState } = spec;
    const labelOpacity =
      prevState.isSplit === nextState.isSplit
        ? nextState.isSplit
          ? 1
          : 0
        : nextState.isSplit
          ? Math.max(0, (eased - 0.32) / 0.68)
          : Math.max(0, 1 - eased * 1.4);

    if (labelOpacity <= 0.01) continue;

    const isGainingAutonomy = !prevState.isAutonomous && nextState.isAutonomous;
    const waveOffset = isGainingAutonomy
      ? Math.max(0, Math.min(0.28, ((dist.labelPos[0] - 190) / 560) * 0.28))
      : 0;
    const localEased = isGainingAutonomy
      ? easeCinematicRiver(Math.max(0, Math.min(1, (eased - waveOffset) / (1 - waveOffset))))
      : eased;

    const autonomyAlpha =
      prevState.isAutonomous === nextState.isAutonomous
        ? nextState.isAutonomous
          ? 1
          : 0
        : prevState.isAutonomous
          ? 1 - localEased
          : localEased;

    const isTransferred =
      nextState.isTransferred && (prevState.isTransferred || localEased > 0.55);
    const isMerged = autonomyAlpha < 0.55;
    const baseScale = dist.labelScale ?? 0.9;
    const adaptiveFontSize = 9.8 * (baseScale + (1.02 - baseScale) * zoomFactor);
    const liftY = districtRuntimeCache.get(dist.id)?.liftY ?? settledLiftYs?.get(dist.id) ?? 2;

    let rawLabelX = dist.labelPos[0];
    let rawLabelY = dist.labelPos[1];
    if (dist.labelPosBeforeSplit) {
      const childSpec = precomputed.specs.get(dist.labelPosBeforeSplit.childId);
      const childRatio = childSpec
        ? childSpec.prevState.isSplit === childSpec.nextState.isSplit
          ? childSpec.nextState.isSplit
            ? 1
            : 0
          : childSpec.nextState.isSplit
            ? eased
            : 1 - eased
        : 1;
      rawLabelX =
        dist.labelPosBeforeSplit.pos[0] +
        (dist.labelPos[0] - dist.labelPosBeforeSplit.pos[0]) * childRatio;
      rawLabelY =
        dist.labelPosBeforeSplit.pos[1] +
        (dist.labelPos[1] - dist.labelPosBeforeSplit.pos[1]) * childRatio;
    }

    ctx.globalAlpha = labelOpacity * (isMerged ? 0.82 : 1);
    ctx.font = `800 ${adaptiveFontSize.toFixed(2)}px "Plus Jakarta Sans", sans-serif`;
    ctx.lineWidth = 2.5;
    ctx.strokeStyle =
      isTransferred || isMerged ? 'rgba(6, 24, 34, 0.95)' : 'rgba(255, 255, 255, 0.94)';
    ctx.fillStyle = isTransferred ? '#fda4af' : isMerged ? '#cbd5e1' : '#061822';
    ctx.strokeText(dist.name, rawLabelX, rawLabelY - liftY);
    ctx.fillText(dist.name, rawLabelX, rawLabelY - liftY);
  }
  ctx.restore();

  // Glowing Spotlight Target Ring (static halo/dashed ring/center pre-baked into sprite)
  const targetBaseSprite = getTargetRingBaseSprite();
  ctx.save();
  ctx.translate(state.activeTargetPoint[0], state.activeTargetPoint[1] - 4);
  if (targetBaseSprite) {
    ctx.drawImage(targetBaseSprite as CanvasImageSource, -32, -32, 64, 64);
  } else {
    ctx.fillStyle = 'rgba(255, 210, 63, 0.16)';
    ctx.beginPath();
    ctx.arc(0, 0, 28, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(0, 0, 13, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#ffd23f';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(0, 0, 3.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  const pulseCycle = (state.globalTimeSec % 2.1) / 2.1;
  const pulseEase = cubicBezierEase(pulseCycle, 0.16, 1, 0.3, 1);
  const ringScale = 0.76 + (1.62 - 0.76) * pulseEase;
  const ringAlpha = pulseEase < 0.7 ? 0.9 - (pulseEase / 0.7) * 0.74 : 0.16 * (1 - (pulseEase - 0.7) / 0.3);
  ctx.save();
  ctx.scale(ringScale, ringScale);
  ctx.globalAlpha = Math.max(0, ringAlpha);
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(0, 0, 22, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  ctx.restore();

  // Callout Speech Bubbles (map space, pre-baked sprites at 2x resolution)
  if (
    state.showCallouts &&
    !(state.eraIndex === 0 && state.activeSentenceIndex === 0) &&
    era.callouts.length > 0
  ) {
    const popT = Math.min(1, state.calloutElapsedMs / 620);
    const popEase = cubicBezierEase(popT, 0.22, 1, 0.36, 1);
    const midEase = cubicBezierEase(0.58, 0.22, 1, 0.36, 1);
    const popScale =
      popT < 0.58
        ? 0.78 + (1.035 - 0.78) * (popEase / Math.max(0.001, midEase))
        : 1.035 - 0.035 * ((popT - 0.58) / 0.42);
    const popAlpha = Math.min(1, popT / 0.35);

    for (const c of era.callouts) {
      const spriteKey = `${c.id}:${c.tone}:${c.text}`;
      let entry = calloutSpriteCache.get(spriteKey);
      if (!entry) {
        ctx.save();
        ctx.font = '800 11.5px "Plus Jakarta Sans", sans-serif';
        const textW = ctx.measureText(c.text).width;
        ctx.restore();
        const boxW = textW + 24;
        const boxH = 26;
        const pad = 4;
        const logicalW = boxW + pad * 2;
        const logicalH = boxH + 4 + pad * 2;
        const s = 2;
        const spriteCanvas = createCacheCanvas(Math.ceil(logicalW * s), Math.ceil(logicalH * s));
        if (spriteCanvas) {
          const sctx = getCacheCtx(spriteCanvas);
          if (sctx) {
            sctx.scale(s, s);
            sctx.translate(logicalW / 2, pad + boxH / 2);
            const bg = c.tone === 'coral' ? '#ff5a5f' : c.tone === 'emerald' ? '#34d399' : '#ffd23f';
            const fg = c.tone === 'coral' ? '#ffffff' : c.tone === 'emerald' ? '#041017' : '#071e29';

            sctx.fillStyle = '#071e29';
            drawRoundedRect(sctx, -boxW / 2, -boxH / 2 + 4, boxW, boxH, 12);
            sctx.fill();

            sctx.fillStyle = bg;
            sctx.strokeStyle = '#071e29';
            sctx.lineWidth = 2;
            drawRoundedRect(sctx, -boxW / 2, -boxH / 2, boxW, boxH, 12);
            sctx.fill();
            sctx.stroke();

            sctx.font = '800 11.5px "Plus Jakarta Sans", sans-serif';
            sctx.textAlign = 'center';
            sctx.textBaseline = 'middle';
            sctx.fillStyle = fg;
            sctx.fillText(c.text, 0, 0.5);

            entry = { canvas: spriteCanvas, logicalW, logicalH };
            calloutSpriteCache.set(spriteKey, entry);
          }
        }
      }

      if (entry) {
        ctx.save();
        ctx.globalAlpha = popAlpha;
        ctx.translate(c.x, c.y - 13);
        ctx.scale(popScale, popScale);
        ctx.drawImage(
          entry.canvas as CanvasImageSource,
          -entry.logicalW / 2,
          -17,
          entry.logicalW,
          entry.logicalH,
        );
        ctx.restore();
      } else {
        ctx.save();
        ctx.font = '800 11.5px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const textW = ctx.measureText(c.text).width;
        const boxW = textW + 24;
        const boxH = 26;
        const bg = c.tone === 'coral' ? '#ff5a5f' : c.tone === 'emerald' ? '#34d399' : '#ffd23f';
        const fg = c.tone === 'coral' ? '#ffffff' : c.tone === 'emerald' ? '#041017' : '#071e29';
        ctx.globalAlpha = popAlpha;
        ctx.translate(c.x, c.y - boxH / 2);
        ctx.scale(popScale, popScale);
        ctx.fillStyle = '#071e29';
        drawRoundedRect(ctx, -boxW / 2, -boxH / 2 + 4, boxW, boxH, 12);
        ctx.fill();
        ctx.fillStyle = bg;
        ctx.strokeStyle = '#071e29';
        ctx.lineWidth = 2;
        drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 12);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = fg;
        ctx.fillText(c.text, 0, 0.5);
        ctx.restore();
      }
    }
  }

  ctx.restore(); // End Map Camera Transform

  // 3. Atmospheric Viewport Layers (Bottom Sea Waves cached + Split Vignette Strips)
  ctx.save();
  const waveH = height * 0.24;
  const waveBaseY = height - waveH;
  const swayB = Math.sin((state.globalTimeSec / 14.5) * Math.PI * 2);
  const bx = (-0.06 + 0.022 * swayB) * width;
  const by = waveBaseY + (1 - swayB) * 3 * uiScale;
  if (vpCache.waveBack) {
    ctx.drawImage(vpCache.waveBack as CanvasImageSource, bx, by);
  } else {
    ctx.save();
    ctx.translate(bx, by);
    ctx.scale((width * 1.12) / 1440, waveH / 180);
    const wgBack = ctx.createLinearGradient(0, 0, 0, 180);
    wgBack.addColorStop(0, 'rgba(56,189,248,0.11)');
    wgBack.addColorStop(0.55, 'rgba(12,74,110,0.16)');
    wgBack.addColorStop(1, 'rgba(4,17,24,0.24)');
    ctx.fillStyle = wgBack;
    ctx.fill(geom.bottomWaveBack);
    ctx.strokeStyle = 'rgba(186,230,253,0.18)';
    ctx.lineWidth = 1.2;
    ctx.stroke(geom.bottomWaveBackLine);
    ctx.restore();
  }

  const swayA = Math.sin((state.globalTimeSec / 11) * Math.PI * 2);
  const fx = (-0.06 - 0.025 * swayA) * width;
  const fy = waveBaseY + (1 + swayA) * 2.5 * uiScale;
  if (vpCache.waveFront) {
    ctx.drawImage(vpCache.waveFront as CanvasImageSource, fx, fy);
  } else {
    ctx.save();
    ctx.translate(fx, fy);
    ctx.scale((width * 1.12) / 1440, waveH / 180);
    const wgFront = ctx.createLinearGradient(0, 0, 0, 180);
    wgFront.addColorStop(0, 'rgba(125,211,252,0.12)');
    wgFront.addColorStop(0.48, 'rgba(7,89,133,0.2)');
    wgFront.addColorStop(1, 'rgba(3,11,16,0.32)');
    ctx.fillStyle = wgFront;
    ctx.fill(geom.bottomWaveFront);
    ctx.strokeStyle = 'rgba(125,211,252,0.22)';
    ctx.lineWidth = 1.4;
    ctx.stroke(geom.bottomWaveFrontLine);
    ctx.restore();
  }

  // Split Vignette strips (cached)
  if (vpCache.vignetteTop && vpCache.vignetteBottom) {
    ctx.drawImage(vpCache.vignetteTop as CanvasImageSource, 0, 0);
    ctx.drawImage(
      vpCache.vignetteBottom as CanvasImageSource,
      0,
      height - vpCache.vignetteBottomH,
    );
  } else {
    const vig = ctx.createLinearGradient(0, 0, 0, height);
    vig.addColorStop(0, 'rgba(4, 13, 19, 0.85)');
    vig.addColorStop(0.22, 'rgba(4, 13, 19, 0)');
    vig.addColorStop(0.72, 'rgba(4, 13, 19, 0)');
    vig.addColorStop(1, 'rgba(4, 13, 19, 0.9)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();

  // 4. Sparkle Particles (batched without per-particle save/restore)
  if (state.particles.length > 0) {
    for (const p of state.particles) {
      if (p.alpha <= 0.01) continue;
      ctx.globalAlpha = Math.max(0, p.alpha);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // 5. Floating Map-Roaming Dual Mascots: Mas Lum & Joni (Companion behind, Active Speaker in Spotlight)
  const activeSpeaker: MascotSpeaker = state.activeSpeaker ?? 'joni';
  const joniPose: MascotPose =
    state.joniPose ?? (state.isClosingSungkem ? 'sungkem' : state.isOpeningShout ? 'shout' : 'point');
  const masLumPose: MascotPose =
    state.masLumPose ??
    (state.isClosingSungkem
      ? 'sungkem'
      : state.isOpeningShout && activeSpeaker === 'maslum'
        ? 'shout'
        : 'point');
  const baseMascotPx = (state.isOpeningShout ? 88 : state.isClosingSungkem ? 84 : 74) * uiScale;

  const drawJoni = () => {
    const jScale = state.mascotPos.scale ?? 1;
    drawNarratorMascotCanvas(
      ctx,
      state.mascotPos.x,
      state.mascotPos.y,
      baseMascotPx * jScale,
      state.globalTimeSec,
      state.isTalking && (!state.hasDialogue || activeSpeaker === 'joni'),
      !state.hasDialogue || activeSpeaker === 'joni' ? state.narrationAmplitude : 0,
      state.mascotPos.angle,
      state.mascotPos.lookX,
      state.mascotPos.lookY,
      joniPose,
    );
  };

  const drawMasLum = () => {
    if (!state.hasDialogue || !state.masLumPos) return;
    const mScale = state.masLumPos.scale ?? 1;
    drawMasLumMascotCanvas(
      ctx,
      state.masLumPos.x,
      state.masLumPos.y,
      baseMascotPx * mScale,
      state.globalTimeSec,
      state.isTalking && activeSpeaker === 'maslum',
      activeSpeaker === 'maslum' ? state.narrationAmplitude : 0,
      state.masLumPos.angle,
      state.masLumPos.lookX,
      state.masLumPos.lookY,
      masLumPose,
    );
  };

  if (state.hasDialogue && state.masLumPos) {
    if (activeSpeaker === 'maslum') {
      drawJoni();
      drawMasLum();
    } else {
      drawMasLum();
      drawJoni();
    }
  } else {
    drawJoni();
  }

  const openCloseLayout = computeOpeningAndClosingLayout({
    width,
    height,
    isPortrait,
    uiScale,
    hasHeaderButtons: false,
  });

  // 5a-0. Opening Large Hero Title Banner ("SEJARAH WILAYAH BANYUMAS") strictly at the opening turn
  if (state.eraIndex === 0 && state.activeSentenceIndex === 0) {
    const heroInT = Math.min(1, Math.max(0, state.eraLocalMs / 340));
    const heroOut =
      state.localProgress > 0.84 ? Math.max(0, 1 - (state.localProgress - 0.84) / 0.16) : 1;
    const heroEase =
      cubicBezierEase(heroInT, ...LOCKED_PRESET.easings.cameraControlPoints) * heroOut;
    if (heroEase > 0.01) {
      const boxW = vpCache.heroTitleW;
      const boxH = vpCache.heroTitleH;
      const boxX = (width - boxW) / 2;
      const titleCenterY = openCloseLayout.heroTitleCenterY;
      const boxY = titleCenterY - boxH / 2 + 10 * (1 - heroInT) * uiScale;
      const heroPad = Math.ceil(8 * uiScale);

      if (vpCache.heroTitle) {
        ctx.save();
        ctx.globalAlpha = heroEase;
        ctx.drawImage(vpCache.heroTitle as CanvasImageSource, boxX - heroPad, boxY - heroPad);
        ctx.restore();
      } else {
        ctx.save();
        ctx.globalAlpha = heroEase;
        ctx.fillStyle = 'rgba(4, 19, 28, 0.9)';
        ctx.strokeStyle = 'rgba(255, 210, 63, 0.6)';
        ctx.lineWidth = 1.6 * uiScale;
        drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 16 * uiScale);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.font = `700 ${((isPortrait ? 10.5 : 11) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
        ctx.fillStyle = '#34d399';
        ctx.fillText(ACTIVE_STORY.intro.eyebrow.toUpperCase(), width / 2, boxY + 11 * uiScale);

        ctx.font = `900 ${((isPortrait ? 27 : 31) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
        ctx.fillStyle = '#ffd23f';
        ctx.fillText('SEJARAH WILAYAH BANYUMAS', width / 2, boxY + 28 * uiScale);
        ctx.restore();
      }
    }
  }

  // 5a. Opening Mystery Hook Banner above Subtitles (strictly first turn, pre-cached sprite)
  if (state.eraIndex === 0 && state.activeSentenceIndex === 0 && ACTIVE_STORY.intro.hookLine) {
    const hookT = Math.min(1, Math.max(0, state.eraLocalMs / 340));
    const hookOut =
      state.localProgress > 0.84 ? Math.max(0, 1 - (state.localProgress - 0.84) / 0.16) : 1;
    const hookEase =
      cubicBezierEase(hookT, ...LOCKED_PRESET.easings.cameraControlPoints) * hookOut;
    if (hookEase > 0.01) {
      const boxW = vpCache.hookBannerW;
      const boxH = vpCache.hookBannerH;
      const boxX = (width - boxW) / 2;
      const boxY = openCloseLayout.hookBannerCenterY - boxH / 2 + 10 * (1 - hookT) * uiScale;

      if (vpCache.hookBanner) {
        const pad = Math.ceil(4 * uiScale);
        ctx.save();
        ctx.globalAlpha = hookEase;
        ctx.drawImage(vpCache.hookBanner as CanvasImageSource, boxX - pad, boxY - pad);
        ctx.restore();
      } else {
        ctx.save();
        ctx.globalAlpha = hookEase;
        ctx.fillStyle = 'rgba(6, 24, 34, 0.94)';
        ctx.strokeStyle = 'rgba(255, 210, 63, 0.55)';
        ctx.lineWidth = 1.5 * uiScale;
        drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 12 * uiScale);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        if (ACTIVE_STORY.intro.hookTag) {
          const spacedTag = ACTIVE_STORY.intro.hookTag
            .toUpperCase()
            .split('')
            .join(' ')
            .replace(/   /g, '   ');
          ctx.font = `700 ${(10 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
          ctx.fillStyle = '#ff8589';
          ctx.fillText(spacedTag, width / 2, boxY + 9 * uiScale);
        }

        ctx.font = `800 ${((isPortrait ? 15.5 : 16.5) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
        ctx.fillStyle = '#ffd23f';
        ctx.fillText(ACTIVE_STORY.intro.hookLine, width / 2, boxY + 25 * uiScale);
        ctx.restore();
      }
    }
  }

  // 5b. Closing Like · Follow · Comment Prompt Bar above Subtitles (pre-cached sprite)
  if (state.isClosingSungkem) {
    const ctaT = Math.min(1, Math.max(0, state.closingElapsedMs / 550));
    const ctaEase = cubicBezierEase(ctaT, ...LOCKED_PRESET.easings.cameraControlPoints);
    if (ctaEase > 0.01) {
      const boxW = vpCache.closingCtaW;
      const boxH = vpCache.closingCtaH;
      const boxX = (width - boxW) / 2;
      const boxY = openCloseLayout.closingCtaCenterY - boxH / 2 + 10 * (1 - ctaEase) * uiScale;

      if (vpCache.closingCta) {
        const ctaPad = Math.ceil(4 * uiScale);
        ctx.save();
        ctx.globalAlpha = ctaEase;
        ctx.drawImage(vpCache.closingCta as CanvasImageSource, boxX - ctaPad, boxY - ctaPad);
        ctx.restore();
      } else {
        ctx.save();
        ctx.globalAlpha = ctaEase;
        ctx.fillStyle = 'rgba(6, 24, 34, 0.92)';
        ctx.strokeStyle = 'rgba(255, 210, 63, 0.5)';
        ctx.lineWidth = 1.4 * uiScale;
        drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 10 * uiScale);
        ctx.fill();
        ctx.stroke();

        ctx.font = `700 ${(13 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#ffd23f';
        ctx.fillText('♥ Like   ·   + Follow   ·   Komen Daerahmu!', width / 2, boxY + boxH / 2 + 0.5 * uiScale);
        ctx.restore();
      }
    }
  }

  // 6. Top Progress Hairline Bar
  const progressFraction = (state.eraIndex + 1) / ERAS.length;
  ctx.fillStyle = 'rgba(255,255,255,0.1)';
  ctx.fillRect(0, 0, width, 3 * uiScale);
  if (!vpCache.barGrad) {
    const bg = ctx.createLinearGradient(0, 0, width, 0);
    bg.addColorStop(0, '#38bdf8');
    bg.addColorStop(0.35, '#34d399');
    bg.addColorStop(0.7, '#ffd23f');
    bg.addColorStop(1, '#ff5a5f');
    vpCache.barGrad = bg;
  }
  ctx.fillStyle = vpCache.barGrad;
  ctx.fillRect(0, 0, width * progressFraction, 3 * uiScale);

  // 7. Top-Right Compass Rose (cached)
  if (vpCache.compass) {
    ctx.drawImage(
      vpCache.compass as CanvasImageSource,
      vpCache.compassX,
      vpCache.compassY,
    );
  } else {
    ctx.save();
    ctx.translate(vpCache.compassX, vpCache.compassY);
    drawCompassRoseAtOrigin(ctx, vpCache.compassSize);
    ctx.restore();
  }

  const drawEditorialHeader = (
    targetCtx: CanvasRenderingContext2D,
    alpha: number,
    slideYOffset: number,
    useShadowBlur: boolean,
  ) => {
    targetCtx.save();
    targetCtx.globalAlpha = alpha;
    const hx = (isPortrait ? 26 : 28) * uiScale;
    const hy = ((isPortrait ? 56 : 26) + slideYOffset) * uiScale;
    targetCtx.textAlign = 'left';
    targetCtx.textBaseline = 'top';
    targetCtx.lineJoin = 'round';

    const metaFont = `600 ${((isPortrait ? 12.5 : 12) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
    const badgeFont = `700 ${((isPortrait ? 12 : 12) * uiScale).toFixed(1)}px "JetBrains Mono", monospace`;
    const metaMaxW = width - hx - vpCache.compassSize - (isPortrait ? 38 : 56) * uiScale;
    const metaPrefix = `Geografi · ${ACTIVE_STORY.geoHeaderLabel}`;

    targetCtx.font = metaFont;
    const prefixW = targetCtx.measureText(`${metaPrefix} · `).width;
    targetCtx.font = badgeFont;
    const badgeW = targetCtx.measureText(era.badge).width;

    const wrapBadge = isPortrait && prefixW + badgeW > metaMaxW;

    const drawStrokedText = (
      txt: string,
      txPos: number,
      tyPos: number,
      fillColor: string,
      strokePx: number,
    ) => {
      targetCtx.save();
      targetCtx.lineWidth = strokePx;
      targetCtx.strokeStyle = 'rgba(2, 9, 15, 0.94)';
      targetCtx.strokeText(txt, txPos, tyPos);
      targetCtx.restore();
      targetCtx.fillStyle = fillColor;
      targetCtx.fillText(txt, txPos, tyPos);
    };

    targetCtx.font = metaFont;
    if (wrapBadge) {
      drawStrokedText(metaPrefix, hx, hy, 'rgba(186, 230, 253, 0.96)', 2.4 * uiScale);
      targetCtx.font = badgeFont;
      drawStrokedText(era.badge, hx, hy + 18 * uiScale, '#6ee7b7', 2.4 * uiScale);
    } else {
      drawStrokedText(`${metaPrefix} · `, hx, hy, 'rgba(186, 230, 253, 0.94)', 2.2 * uiScale);
      targetCtx.font = badgeFont;
      drawStrokedText(era.badge, hx + prefixW, hy, '#6ee7b7', 2.2 * uiScale);
    }

    const titleY = hy + (wrapBadge ? 38 : 22) * uiScale;
    const titleFontPx = (isPortrait ? 31 : 36) * uiScale;
    targetCtx.font = `800 ${titleFontPx.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
    if (useShadowBlur) {
      targetCtx.shadowColor = 'rgba(0,0,0,0.88)';
      targetCtx.shadowBlur = 12 * uiScale;
      targetCtx.shadowOffsetY = 3 * uiScale;
    } else {
      targetCtx.fillStyle = 'rgba(0,0,0,0.75)';
      targetCtx.fillText(era.year, hx, titleY + 2 * uiScale);
    }
    drawStrokedText(era.year, hx, titleY, '#ffd23f', 3.6 * uiScale);
    const yearW = targetCtx.measureText(era.year).width;

    if (useShadowBlur) {
      targetCtx.shadowBlur = 7 * uiScale;
    }
    targetCtx.font = `700 ${((isPortrait ? 13.5 : 14) * uiScale).toFixed(1)}px "JetBrains Mono", monospace`;
    const countLabel = `${era.districtCount} Kecamatan Aktif`;
    const countW = targetCtx.measureText(countLabel).width;
    const inlineCountX = hx + yearW + 12 * uiScale;
    const maxHeaderRowW = width - hx - vpCache.compassSize - (isPortrait ? 36 : 56) * uiScale;
    let subtitleStartY = titleY + (isPortrait ? 40 : 46) * uiScale;
    if (isPortrait && yearW + 12 * uiScale + countW > maxHeaderRowW) {
      drawStrokedText(countLabel, hx, titleY + 35 * uiScale, '#f1f5f9', 2.6 * uiScale);
      subtitleStartY = titleY + 57 * uiScale;
    } else {
      drawStrokedText(
        countLabel,
        inlineCountX,
        titleY + (isPortrait ? 13 : 17) * uiScale,
        '#f1f5f9',
        2.6 * uiScale,
      );
    }

    if (useShadowBlur) {
      targetCtx.shadowColor = 'rgba(0,0,0,0.95)';
      targetCtx.shadowBlur = 9 * uiScale;
      targetCtx.shadowOffsetY = 2 * uiScale;
    }
    targetCtx.font = `${isPortrait ? 600 : 500} ${((isPortrait ? 15 : 14) * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
    const subtitleMaxW = isPortrait ? width - hx * 2 : width - hx - 110 * uiScale;
    const subWords = era.subtitle.split(/\s+/).filter(Boolean);
    let subLine = '';
    let subLineIdx = 0;
    const drawSubLine = (textLine: string, idx: number) => {
      const ly = subtitleStartY + idx * (isPortrait ? 21 : 19) * uiScale;
      if (!useShadowBlur) {
        targetCtx.fillStyle = 'rgba(0,0,0,0.82)';
        targetCtx.fillText(textLine, hx, ly + 1.5 * uiScale);
      }
      drawStrokedText(textLine, hx, ly, 'rgba(248, 250, 252, 0.98)', (isPortrait ? 3.2 : 2.6) * uiScale);
    };
    for (const sw of subWords) {
      const candidate = subLine ? `${subLine} ${sw}` : sw;
      if (subLine && targetCtx.measureText(candidate).width > subtitleMaxW) {
        drawSubLine(subLine, subLineIdx);
        subLine = sw;
        subLineIdx += 1;
      } else {
        subLine = candidate;
      }
    }
    if (subLine) {
      drawSubLine(subLine, subLineIdx);
    }
    targetCtx.restore();
  };

  // 8. Top-Left Editorial Header with Smooth Cinematic Glide (pre-cached with shadowBlur to eliminate pop & per-frame wrapping)
  const headerT = Math.min(1, Math.max(0, state.eraLocalMs / 460));
  const headerEase = cubicBezierEase(headerT, ...LOCKED_PRESET.easings.cameraControlPoints);

  const hKey = `${width}x${height}:${state.eraIndex}`;
  let hCanvas = settledHeaderCache.get(hKey) ?? null;
  if (!hCanvas) {
    const maxH = Math.ceil((isPortrait ? 290 : 210) * uiScale);
    hCanvas = createCacheCanvas(width, maxH);
    if (hCanvas) {
      const hctx = getCacheCtx(hCanvas);
      if (hctx) {
        drawEditorialHeader(hctx, 1, 0, true);
        settledHeaderCache.set(hKey, hCanvas);
      } else {
        hCanvas = null;
      }
    }
  }

  if (hCanvas) {
    if (headerT >= 1) {
      ctx.drawImage(hCanvas as CanvasImageSource, 0, 0);
    } else if (headerEase > 0.01) {
      ctx.save();
      ctx.globalAlpha = headerEase;
      ctx.drawImage(hCanvas as CanvasImageSource, 0, 8 * (1 - headerEase) * uiScale);
      ctx.restore();
    }
  } else {
    drawEditorialHeader(ctx, headerEase, 8 * (1 - headerEase), false);
  }

  // 9. Bottom Cinematic Word-by-Word Karaoke Subtitles
  ctx.save();
  if (vpCache.footerScrim) {
    ctx.drawImage(
      vpCache.footerScrim as CanvasImageSource,
      0,
      height - vpCache.footerScrimH,
    );
  } else {
    const footerScrimH = vpCache.footerScrimH;
    const footerGrad = ctx.createLinearGradient(0, height - footerScrimH, 0, height);
    footerGrad.addColorStop(0, 'rgba(3, 13, 20, 0)');
    footerGrad.addColorStop(0.35, 'rgba(3, 13, 20, 0.82)');
    footerGrad.addColorStop(1, 'rgba(2, 8, 13, 0.98)');
    ctx.fillStyle = footerGrad;
    ctx.fillRect(0, height - footerScrimH, width, footerScrimH);
  }

  const subKey = `${width}x${height}:${state.eraIndex}:${state.activeSentenceIndex}`;
  let subLayout = subtitleLayoutCache.get(subKey);
  if (!subLayout) {
    const subMaxW = isPortrait
      ? width - 92 * uiScale
      : Math.min(768 * uiScale, width - 64 * uiScale);
    const subLeft = isPortrait ? 32 * uiScale : (width - subMaxW) / 2;
    const fontSize = (isPortrait ? 20 : 21) * uiScale;
    const lineHeight = fontSize * 1.48;
    const baseFont = `600 ${fontSize.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
    const boldFont = `800 ${fontSize.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;

    ctx.font = baseFont;
    const words = state.activeSentence.words;
    const spaceW = ctx.measureText(' ').width;
    const lines: CachedSubtitleWord[][] = [[]];
    let curLineW = 0;

    words.forEach((word, idx) => {
      const emphasis = getSubtitleWordEmphasis(word, state.eraIndex, state.activeSentenceIndex);
      const displayWord =
        emphasis === 'hook-alert' && state.eraIndex === 0 && state.activeSentenceIndex <= 1
          ? word.toUpperCase()
          : word;
      ctx.font = emphasis !== 'normal' ? boldFont : baseFont;
      const w = ctx.measureText(displayWord).width;
      const needed = curLineW === 0 ? w : spaceW + w;
      if (curLineW > 0 && curLineW + needed > subMaxW) {
        lines.push([{ word: displayWord, idx, width: w, emphasis }]);
        curLineW = w;
      } else {
        lines[lines.length - 1].push({ word: displayWord, idx, width: w, emphasis });
        curLineW += needed;
      }
    });

    const subBarGrad = ctx.createLinearGradient(subLeft, 0, subLeft + subMaxW, 0);
    subBarGrad.addColorStop(0, 'rgba(52,211,153,0.9)');
    subBarGrad.addColorStop(0.5, '#ffd23f');
    subBarGrad.addColorStop(1, 'rgba(56,189,248,0.9)');

    subLayout = {
      lines,
      spaceW,
      subMaxW,
      subLeft,
      fontSize,
      lineHeight,
      baseFont,
      boldFont,
      subBarGrad,
    };
    subtitleLayoutCache.set(subKey, subLayout);
  }

  const { lines, spaceW, subMaxW, subLeft, lineHeight, baseFont, boldFont, subBarGrad } =
    subLayout;

  const bottomPad = (isPortrait ? 148 : 66) * uiScale;
  const barY = height - bottomPad;
  const textBottomY = barY - 14 * uiScale;
  const textTopY = textBottomY - lines.length * lineHeight;
  const kickerY = textTopY - 22 * uiScale;

  // Kicker (Dynamic active speaker: Joni or Mas Lum)
  const voiceProfile = getMascotVoiceProfile(activeSpeaker);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 ${(11 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.fillStyle =
    activeSpeaker === 'maslum' ? 'rgba(255, 210, 63, 0.9)' : 'rgba(186, 230, 253, 0.78)';
  ctx.fillText(`${voiceProfile.mascotName} · ${voiceProfile.mascotRole}`, subLeft, kickerY);

  // Karaoke words with Hook Keyword Emphasis (fast crisp drop shadow, zero per-frame blur)
  const dropOffsetY = 1.6 * uiScale;
  lines.forEach((line, lIdx) => {
    let cursorX = subLeft;
    const ly = textTopY + lIdx * lineHeight;
    line.forEach((token, wPos) => {
      const spoken = token.idx < state.activeWordLimit;
      const isCurrentWord = token.idx === state.activeWordLimit - 1 && state.isTalking;

      ctx.font = token.emphasis !== 'normal' || isCurrentWord ? boldFont : baseFont;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.fillText(token.word, cursorX, ly + dropOffsetY);

      if (isCurrentWord) {
        ctx.fillStyle = token.emphasis === 'hook-alert' ? '#ff9a9e' : '#ffe680';
      } else if (spoken) {
        ctx.fillStyle =
          token.emphasis === 'hook-alert'
            ? '#ff8589'
            : token.emphasis === 'hook-gold'
              ? '#ffd23f'
              : '#ffffff';
      } else {
        ctx.fillStyle =
          token.emphasis === 'hook-alert'
            ? 'rgba(255, 133, 137, 0.7)'
            : token.emphasis === 'hook-gold'
              ? 'rgba(255, 210, 63, 0.65)'
              : 'rgba(226, 232, 240, 0.45)';
      }
      ctx.fillText(token.word, cursorX, ly);

      cursorX += token.width + (wPos < line.length - 1 ? spaceW : 0);
    });
  });

  // Segmented sentence progress hairlines
  const segCount = Math.max(1, state.sentenceTimings.length);
  const segGap = 6 * uiScale;
  const segW = (subMaxW - segGap * (segCount - 1)) / segCount;
  const segH = 2.2 * uiScale;

  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  for (let sIdx = 0; sIdx < segCount; sIdx++) {
    const sx = subLeft + sIdx * (segW + segGap);
    ctx.fillRect(sx, barY, segW, segH);
  }

  ctx.fillStyle = subBarGrad || '#ffd23f';
  for (let sIdx = 0; sIdx < segCount; sIdx++) {
    const sx = subLeft + sIdx * (segW + segGap);
    const fill =
      sIdx < state.activeSentenceIndex
        ? 1
        : sIdx === state.activeSentenceIndex
          ? state.localProgress
          : 0;
    if (fill > 0) {
      ctx.fillRect(sx, barY, segW * fill, segH);
    }
  }

  ctx.restore();
}
