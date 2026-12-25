-- A file that is an extra of its title (a trailer, a featurette, a deleted scene) rather than the film or an episode.
-- Null for the film or episode itself. Set by the scanner from the folder the file is in or how its name ends.
alter table file add column if not exists extra text;
-- ponytail: work_file_stats still counts extras, so a title with only a trailer shows as having a file.
-- Leave extras out of that trigger when someone keeps trailers for films they do not have.
