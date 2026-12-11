-- Milestone 2 (Audiophile Audio Engine): EBU R128 / ReplayGain loudness analysis,
-- Sweet Fade intro/outro cue points, BPM/key metadata, and 200-bar waveform peaks.

create table if not exists audio_analysis (
  file_id         uuid primary key references file (id) on delete cascade,
  track_lufs      real,
  track_peak_db   real,
  track_gain_db   real,
  album_lufs      real,
  album_gain_db   real,
  album_peak_db   real,
  loudness_range  real,
  bpm             real,
  musical_key     text,
  intro_end_sec   real,
  outro_start_sec real,
  duration_sec    real,
  waveform_peaks  smallint[],
  file_mtime      timestamptz,
  analyzed_at     timestamptz not null default now()
);

create index if not exists idx_audio_analysis_analyzed on audio_analysis (analyzed_at desc);
