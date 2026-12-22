/**
 * Normalized adapter event types shared across Sleeper, ESPN, and Manual sources.
 */

export type AdapterPlatform = 'espn' | 'sleeper' | 'manual';

export interface DraftPickEvent {
  draftId: string;
  pickNo: number;
  round: number;
  teamSlot: number;
  catalogPlayerId: number | null;
  rawPlayerName?: string;
  rawPos?: string;
  rawTeam?: string;
  isKeeper: boolean;
  source: 'sleeper' | 'espn-dom' | 'espn-ws' | 'manual';
  timestampMs: number;
}
