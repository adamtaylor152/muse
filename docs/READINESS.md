# Ready for 1.0?

What has been shown to work, how, and what has not. The version is still 0.10; making it 1.0 is the owner's decision.
Films and shows no longer play in Muse 360, so what was here about players, converting and casting is gone.
Last checked 2026-12-25.

## Shown to work

| What | How |
| --- | --- |
| A clean install | By hand on 2026-12-24, with `main` as it was that day: the image, an empty database, first run in a browser and through the API, a library of generated clips, a scan, and a profile with a rating limit. Not repeated since the video player was taken out. |
| Backup and restore | The same day, both ways: from the Settings page, and with `pg_restore` into an empty database. Sign-ins still worked afterwards. |
| Upgrading from 0.9 and 0.10 | Automated (`upgrade-from-0-9.test.ts`). Both releases have the same database. Every table is filled, the upgrade is run, every row is compared, and old sign-ins, keys and limits are used. The background work after an upgrade is not part of it. |
| Limits and permissions | Automated, and each change was reviewed separately for ways round them. What is known to be open is listed in [SECURITY.md](SECURITY.md#knowingly-left-open). |

## Not shown to work

| What | Why it matters |
| --- | --- |
| Real routers | Opening a port is tested against a pretend router. Real ones differ. |
| Real phones and their apps | The API is tested as an app would use it. No app has been run against it. |
| A clean install on an Intel or AMD server | The image was walked through on an Apple silicon machine only. |
| Load, and large libraries on slow disks | The earlier load test measured playing video and went with it. |
| Weeks of running | Nothing has been left on for longer than a test. |

## Waiting on things outside this repository

| What | Whose |
| --- | --- |
| The phone apps | Their own projects. |
| The cloud address service, which gives a server a name and certificate for use away from home | Its own project. |
| The legal review of licences, ffmpeg's included | The owner. |

## Before the version is changed

- [ ] Remote access tried behind at least two makes of router
- [ ] One app played music, downloaded and signed out on a real device
- [ ] A clean install on an Intel or AMD server
- [ ] An upgrade of a copy of a real 0.10 library, with the background work left to finish
- [ ] The legal review finished
- [ ] The changelog dated and the release notes read by the owner
