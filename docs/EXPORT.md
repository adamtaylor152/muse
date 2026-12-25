# The export file

One JSON file with a household's accounts, history, ratings and playlists, written so that any other app can read it.
Muse 360 makes it but does not read it back: to move or restore Muse 360 itself, use a [backup](OPERATIONS.md).

| Who | Where | What is in it |
|---|---|---|
| Anyone | Settings → Your account → Your data, or `GET /api/me/export` | You, and the profiles on your account |
| Admins | Settings → Backup → Move to another app, or `GET /api/export` | Everyone, and what belongs to nobody (`shared`) |

## Shape

```json
{
  "format": "household-media-export",
  "version": 1,
  "exportedAt": "2026-12-25T18:00:00.000Z",
  "people": [{
    "name": "ann", "email": "ann@example.test", "profileOf": null, "admin": false, "ratingLimit": null,
    "history": [{ "item": {}, "startedAt": "", "stoppedAt": "", "playedMs": 0, "positionMs": 0, "durationMs": 0, "finished": true }],
    "watched": [{ "item": {}, "watched": true, "watchedAt": "", "positionMs": 0, "durationMs": 0, "updatedAt": "" }],
    "ratings": [{ "item": {}, "rating": 9, "ratedAt": "" }],
    "watchlist": [{ "item": {}, "addedAt": "" }],
    "playlists": [{ "kind": "video", "name": "Weekend", "createdAt": "", "updatedAt": "", "items": [] }],
    "likes": [{ "item": {}, "rating": 4, "likedAt": "" }]
  }],
  "shared": { "history": [], "playlists": [], "likes": [] }
}
```

- **`people`**: `profileOf` is the name of the account a managed profile belongs to, and null for an account. Accounts
  come before profiles. `ratingLimit` is a US rating (`PG`) or a country's (`GB:12`).
- **`history`**: each play, oldest first. `finished` says whether it was played to the end.
- **`watched`**: where each person is now with a film or episode. `positionMs` is where to resume; 0 is the start.
  Someone can mark a title unwatched and still have plays of it in `history`.
- **`ratings`** are 1 to 10. A like's `rating` is 1 to 5, or null when it was only liked.
- **`playlists`**: `kind` is `video` or `music`, and `items` are in order. A music playlist also has `description`.
- **`shared`**: what belongs to nobody: what was played and made while there were no accounts, and the music playlists of
  people since removed. Always empty in a person's own export.
- Times are ISO 8601 in UTC, durations are milliseconds, and any value may be null.

## Items

An item is named by its title and its public ids, so it can be matched to another library. `ids` has any of `tmdb`,
`imdb`, `tvdb` and `musicbrainz`, and is empty when Muse 360 has none for it: often for a single episode, whose `show` then has
them. TMDB numbers films and shows separately, so read `ids.tmdb` together with `type`. A track's `musicbrainz` is its
recording when that is known, otherwise its track on one release.

```json
{ "type": "movie", "title": "Big Buck Bunny", "year": 2008, "ids": { "tmdb": "10378" } }
{ "type": "show", "title": "Paper Boats", "year": 2020, "ids": {} }
{ "type": "episode", "show": { "title": "Paper Boats", "year": 2020, "ids": {} }, "season": 1, "episode": 2, "title": "Harbour", "ids": {} }
{ "type": "track", "title": "Night Drive", "artist": "Echo Bay", "album": "Neon Coast", "ids": {} }
```

A like can also be of type `album`, `artist` or `playlist`.

## What is left out

- Passwords, PINs, API keys, sign-in tokens and linked Plex, Jellyfin and other accounts. People choose a new password.
- Library access, blocked tags and allowed hours. **Set a child's limits again** wherever you take the file; only the
  rating limit is in it.
- Plays by people on a media server who have no account in Muse 360.
- Collections, requests, settings and file locations.
- For someone with limits: every title they may not see, plays matched to no title, and their watchlist. An admin's
  export of everyone has them.

## Reading it

Check `format` and `version` first. Later versions may add fields without changing `version`, so ignore any you do not
know; `version` changes when a field changes meaning or goes away. The file is written as it is sent: if a download was
cut short it is not valid JSON, so reject it and import none of it.
