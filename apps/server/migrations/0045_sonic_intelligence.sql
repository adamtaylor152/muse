-- Milestone 5 (Own Your Algorithm — Sonic Intelligence):
-- Extends audio_analysis with normalized acoustic mood/energy features and optional local CLAP/AudioMuse-AI embeddings.

alter table audio_analysis
  add column if not exists energy real,
  add column if not exists danceability real,
  add column if not exists valence real,
  add column if not exists sonic_embedding real[],
  add column if not exists sonic_provider text not null default 'builtin';

create index if not exists idx_audio_analysis_bpm_energy
  on audio_analysis (bpm, energy)
  where bpm is not null or energy is not null;
