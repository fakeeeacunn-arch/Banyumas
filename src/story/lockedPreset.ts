/**
 * Locked Signature Engine Preset — preserves every hallmark of the storytelling animation
 * (color palette, 2.5D relief math, Bezier morph timing, camera curves, Joni mascot persona,
 * Gemini Puck TTS voice/style, and subtitle choreography) regardless of which StoryPack is loaded.
 */
export const LOCKED_PRESET = {
  canvas: {
    width: 1000,
    height: 720,
    viewBox: '0 0 1000 720',
    baseFitWidth: 820,
    baseFitHeight: 620,
    minScale: 0.45,
    cameraCenterYRatio: 0.48,
  },
  timings: {
    focusDelayMs: 160,
    morphDurationMs: 1350,
    narrationDelayMorphMs: 280,
    narrationDelayStaticMs: 180,
    eraAdvanceDelayMs: 280,
    normalEraTailHoldMs: 320,
    finalEraTailHoldMs: 1200,
    cameraPanDurationMs: 780,
    milestoneRatio: 0.72,
    fallbackCharsPerMs: 60,
    fallbackMinDurationMs: 5200,
  },
  easings: {
    cameraCss: 'cubic-bezier(0.16, 1, 0.3, 1)',
    cameraControlPoints: [0.16, 1, 0.3, 1] as const,
  },
  voice: {
    voiceName: 'Puck',
    style:
      'Energetic, enthusiastic, upbeat young Indonesian male tour guide and storyteller! Speak with bright vocal energy, lively dynamic pitch variation, crisp neutral standard Indonesian pronunciation, and excited emphasis on key historical facts. Always pronounce all numbers and years clearly in standard Indonesian.',
    mascotName: 'Joni',
    mascotRole: 'Pemandu Wisata',
  },
  companionVoice: {
    voiceName: 'Fenrir',
    style:
      'High-energy, super enthusiastic, cheerful young male companion from Purwokerto, Banyumas! Deliver lines with spirited excitement, punchy upbeat reactions, and an authentic, clear Banyumasan Ngapak accent—crisp expressive consonant articulation in natural everyday Indonesian without forcing full Javanese vocabulary. Read the Indonesian text verbatim and pronounce all numbers and years clearly in standard Indonesian.',
    mascotName: 'Mas Men',
    mascotRole: 'Si Mendoan Banyumas',
  },
  palette: {
    seaTop: '#103f54',
    seaMid: '#092635',
    seaAbyss: '#041118',
    gold: '#ffd23f',
    coral: '#ff5a5f',
    emerald: '#34d399',
    sky: '#38bdf8',
    externalFill: '#153140',
    mergedFill: '#1b3e50',
    neighborFill: '#0b222e',
    neighborStroke: 'rgba(125,211,252,0.22)',
    neighborHighlightFill: '#132d3b',
    neighborHighlightStroke: 'rgba(255,90,95,0.34)',
    riverStroke: '#7dd3fc',
    progressGradient: 'linear-gradient(90deg, #38bdf8, #34d399, #ffd23f, #ff5a5f)',
  },
  burstPalettes: {
    default: ['#ffd23f', '#34d399', '#38bdf8', '#ffffff'],
    transfer: ['#ff5a5f', '#fda4af', '#ffd23f', '#ffffff'],
  },
} as const;

export function getMascotVoiceProfile(speaker?: 'joni' | 'maslum') {
  return speaker === 'maslum' ? LOCKED_PRESET.companionVoice : LOCKED_PRESET.voice;
}
