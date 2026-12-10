-- Individual songs (tracks) as first-class library works, wantlist items, exclusions, and smart collections.

alter table work drop constraint if exists work_kind_check;
alter table work add constraint work_kind_check check (kind in ('movie', 'series', 'artist', 'album', 'track'));

alter table music_watchlist_item drop constraint if exists music_watchlist_item_kind_check;
alter table music_watchlist_item add constraint music_watchlist_item_kind_check check (kind in ('artist', 'album', 'track'));

alter table music_list_subscription_item drop constraint if exists music_list_subscription_item_kind_check;
alter table music_list_subscription_item add constraint music_list_subscription_item_kind_check check (kind in ('artist', 'album', 'track'));

alter table music_list_exclusion drop constraint if exists music_list_exclusion_kind_check;
alter table music_list_exclusion add constraint music_list_exclusion_kind_check check (kind in ('artist', 'album', 'track'));

alter table smart_collection drop constraint if exists smart_collection_media_type_check;
alter table smart_collection add constraint smart_collection_media_type_check check (media_type in ('movie', 'series', 'album', 'track'));
