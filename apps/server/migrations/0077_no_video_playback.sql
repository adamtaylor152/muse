-- Muse 360 no longer plays video itself. Its history, positions and preferences stay (a person can take them elsewhere);
-- what was still running or waiting for the player ends here.
update playback_session set stopped_at = updated_at where stopped_at is null;
delete from job where kind in ('analyze-video', 'reap-playback') and status in ('queued', 'running');
