import { BANYUMAS_STORY } from './banyumasStory';
import { StoryPack } from './types';

/**
 * Single switchboard for the active story.
 * Swap this constant to any other StoryPack to reuse the exact locked animation,
 * mascot choreography, voice, subtitle choreography, and MP4 export template.
 */
export const ACTIVE_STORY: StoryPack = BANYUMAS_STORY;

export const DISTRICTS = ACTIVE_STORY.districts;
export const ERAS = ACTIVE_STORY.eras;
