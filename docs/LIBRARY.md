# Looking after your library

How Muse 360 groups, scans and presents what you own, and how to put right what it gets wrong. [Getting started](GETTING_STARTED.md) covers adding your first folders. Unless a section says otherwise, these pages are for admins.

## Libraries

A library is a named group of folders of one kind: films, shows or music. A title belongs to the library its folder is in. The first folder of each kind makes a library for it: **Movies**, **TV shows** or **Music**. Add more under **Settings → Libraries**, for example Family films or Documentaries, and give each its own folders.

What a library holds cannot be changed after it is made. To remove one, move its folders to another library first. To keep someone out of a library altogether, set what they can see under **Settings → People**: that covers search, Home, statistics and playing, not only the library's own page.

### Options

Each library has its own choices, under **Options** beside its name. They are preferences, not permissions.

| Option | What it does |
| :--- | :--- |
| **Show on Home** | Its titles appear in Recently added, in the Films and Shows rows and among suggestions. What someone is part way through, episodes coming up and collections stay on Home either way. |
| **Show in search** | When off, the search box and Muse 360's own apps leave its titles out. They are still there when you browse the library. |
| **Look for new files** | As files change and in the regular scan, in the regular scan only, or only when you scan by hand. |
| **Seek and chapter pictures** | When to make the small pictures over the seek bar: with the background task, as soon as a file is added as well, or never. |
| **Find intros and credits** | The same three choices for a library of shows. It listens to a season's episodes for the parts they share, for **Skip intro** and the next episode. |

Changing an option removes nothing that was already made.

### Building Home from your libraries

**Build Home from your libraries**, at the foot of the same page, applies to everyone. On, the featured titles and the rows on Home come from what you have. Off, Home also shows what is trending, popular and coming soon elsewhere.

## Folders and scanning

**Settings → Folders** lists every folder, how many titles it holds and how much space the whole library uses. **Settings → Dashboard** shows what is left on each folder's disk. Muse 360 watches the folders and adds a new file soon after it has finished copying. It also scans them all on a schedule, for changes it was not told about, such as on a network share. **Scan now** scans one folder at once.

Scanning never deletes a file of yours. If a library folder cannot be read, or is completely empty because its disk is away, a scan changes nothing. If only some title folders are missing or unreadable, those titles stay in the library but show as having no file until a later scan finds them again.

### When the background work runs

**Settings → Health and tasks → Background tasks** lists the main things Muse 360 does on its own. Most can be given a schedule in place of their usual interval:

- **every so many hours**;
- **once a day** at a time you pick, on the server's clock;
- **between two times**, in place of once a day, for long work such as making seek pictures. It stops at the end time and carries on the next day;
- **only when started by hand**, except for the two checks playback and downloads rely on: reading the tracks in your files, and checking connections and folders.

A server that was off at the chosen time runs a once-a-day task if it is back within the hour, and otherwise the next day; a task with an end time starts whenever the server is back before then. Some tasks, such as checking downloads, have a fixed schedule. Making seek pictures and finding intros and credits wait while anyone is watching, unless an admin starts them.

## Putting a title right

Open the film or show and choose **Edit details** under **Your copy**.

- **Match it to something else.** Search the catalogue and pick the right entry.
- **Refresh** what the catalogue says about it.
- **Change what is shown:** the title, year, overview, poster and backdrop. What you type is kept through every refresh and every new match until you choose to use the catalogue's again. A poster you picked stays when the title is matched again.
- **Move to another title**, beside a file, sends it to the film or show it belongs to. Muse 360 moves the file into that title's folder and names it like the others. It refuses, and changes nothing, when that title already has a copy or a file for that episode.

## Extras

Trailers, featurettes and deleted scenes kept beside a title are listed under **Extras** on its page. [Getting started](GETTING_STARTED.md#2-playing-something) lists the folder names and file endings Muse 360 knows. Playing an extra does not mark the title as watched and is left out of the history.

## Collections

A collection groups films and shows for the whole household. **More → Collections** shows them all. There are three kinds:

- **Made by hand.** An admin chooses **New collection**, then **Edit** to add titles, set the order and write a description. The order is the one you set, or by title, year or newest addition.
- **Filled by rules.** Kept up to date from what is in the library, and shown while in season.
- **From a list you follow,** when that list is set to be kept as a collection. It holds the titles of the list that are in the library.

**Play** starts the first title that has a file, with the rest queued behind it; the queue is in the player's menu. People see only the titles they are allowed to see, and a collection with nothing for them is not shown to them. Admins also see the empty ones made by hand, to fill them.

Collections made by hand stay in Muse 360. Those filled by rules or from a list are also kept up to date on your connected servers.

## Playlists

A playlist is your own running order of films and episodes, and only you see it. Everyone has their own, under the **Playlists** tab beside Collections. **Add to** on a film or show, or on an episode you have, puts it on a playlist; a show plays whatever is next for you. Reorder or remove items on the playlist's page.

## Your Home

Under **Settings → Home**, each person chooses which rows their Home shows and in what order. The choice follows them to every device they sign in on, and changes nobody else's. **Use the usual rows** goes back to the start.

| Row | What it holds |
| :--- | :--- |
| Continue watching | Films and episodes you stopped part way through. |
| Up next | The next episode of each show you follow, with the day it airs. |
| Picked for you | Titles chosen from what you have watched and rated. |
| Downloading | What is on its way into the library now. |
| Your watchlist | What you saved to watch later. |
| Not watched yet | Titles in the library you have not seen, closest to your taste first. |
| Collections | The collections on this server, each opening its own page. |
| Trending and popular | Lists you follow, and what is trending outside the library. |
| Recently added | The newest films, shows and music in the library. |
| Films, Shows | Twenty of each from the library, newest first. |
| Top rated films | The best rated films outside the library. |
| Browse by genre | The genres in the library, each opening a filtered list. |
| Coming soon | Films out soon, and more lists to explore. |

A row with nothing in it is left off until it has something to show. Collections is off until you turn it on, and so are Films and Shows unless Home is built from your libraries. The rows from outside the library are offered only while **Build Home from your libraries** is off.

## Moving in from Plex, Jellyfin or Emby

Connect the server under **Settings → Plex and Jellyfin**, then open **Settings → Move from another app** and choose **Check what will change**. Checking changes nothing. The report lists each part, what would be added or updated, and what would be left out and why. Untick what you do not want, then bring it in.

| Part | What comes over |
| :--- | :--- |
| Libraries and folders | Libraries of the same name and kind, with the folders Muse 360 can read. |
| People | The people on the server, linked to the person who is already here when it is clearly the same one. A name that clashes is left out and reported. |
| Library access | Which libraries each person may see. It is set once, for people who are new or still see every library; a limit you set here is never loosened. Plex's label limits do not come over. Keep this part ticked when you bring people in, or new people start with what new accounts get. |
| Watched and resume points | What each linked person has watched, and where they stopped. |
| Ratings and favourites | Each person's own, where they have not rated the title here. |
| Collections | With the titles Muse 360 has matched. |
| Playlists | Each person's own video playlists. |

Plex shows a person's playlists and ratings only to that person, so those come over once they have signed in to Muse 360 with Plex. The report names who has not.

Muse 360 only reads the other server: nothing on it is added, changed or removed, and it keeps working as before. Bringing it in again adds only what is new, and collections and playlists you have since changed here are left as they are. [INTEGRATIONS.md](INTEGRATIONS.md#from-a-connected-plex-jellyfin-or-emby-server-appsserversrcmigrationts) has the exact rules.
