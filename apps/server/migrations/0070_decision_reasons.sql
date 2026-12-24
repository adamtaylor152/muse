-- Why a native playback session is not direct play: the reason codes of the playback decision behind the converted
-- stream it plays (container, audio-codec, video-codec, bitrate-limit, quality, ...). Empty for direct play.
alter table playback_session add column decision_reasons text[] not null default '{}';
