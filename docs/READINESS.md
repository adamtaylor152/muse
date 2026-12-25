# Ready for 1.0?

What has been shown to work, how, and what has not. The version is still 0.10; making it 1.0 is the owner's decision.
Last checked 2026-12-25.

## Shown to work

| What | How |
| --- | --- |
| A clean install | By hand on 2026-12-24, with `main` as it was that day: the image, an empty database, first run in a browser and through the API, a library of generated clips, a scan, direct play, a converted stream made by the image's own ffmpeg, subtitles, scrub previews, a profile with a rating limit, and a TV signed in by code. |
| Backup and restore | The same day, both ways: from the Settings page, and with `pg_restore` into an empty database. Sign-ins and a paired TV still worked afterwards. |
| Upgrading from 0.9 and 0.10 | Automated (`upgrade-from-0-9.test.ts`). Both releases have the same database. Every table is filled, the upgrade is run, every row is compared, and old sign-ins, keys and limits are used. The background work after an upgrade is not part of it. |
| Load | Automated (`load.test.ts`): 8 people, 200 browse and 200 play requests a round, more conversions than allowed. Open files (26, then 28) and memory (38, then 39 MB) stayed level over five rounds. This is minutes of work, not weeks. |
| Conversions clean up | Automated: seeks, quality changes and abandoned streams leave no ffmpeg and no files. |
| Limits and permissions | Automated, and each change was reviewed separately for ways round them. What is known to be open is listed in [SECURITY.md](SECURITY.md#knowingly-left-open). |
| Hardware converting on a Mac | By hand on an Apple silicon Mac (VideoToolbox). |

## Not shown to work

| What | Why it matters |
| --- | --- |
| NVIDIA, Intel and AMD graphics chips | Detection, the self-test and the fall back to software are tested, but nothing has been converted on a real one. |
| Real routers | Opening a port is tested against a pretend router. Real ones differ. |
| Real TVs, phones and their apps | The API is tested as an app would use it. No app has been run against it. |
| Chromecast and AirPlay | Tested up to the point where a real device takes over. |
| A clean install on an Intel or AMD server | The image was walked through on an Apple silicon machine only. |
| Large libraries on slow disks | The load test has 300 titles. |
| Weeks of running | Nothing has been left on for longer than a test. |

## Waiting on things outside this repository

| What | Whose |
| --- | --- |
| The TV and phone apps | Their own projects. |
| The cloud address service, which gives a server a name and certificate for use away from home | Its own project. |
| The legal review of licences, ffmpeg's included | The owner. |

## Before the version is changed

- [ ] A film converted on at least one NVIDIA and one Intel or AMD chip
- [ ] Remote access tried behind at least two makes of router
- [ ] One app played, downloaded and signed out on a real device
- [ ] A film cast to a real Chromecast and a real AirPlay screen
- [ ] A clean install on an Intel or AMD server
- [ ] An upgrade of a copy of a real 0.10 library, with the background work left to finish
- [ ] The legal review finished
- [ ] The changelog dated and the release notes read by the owner
