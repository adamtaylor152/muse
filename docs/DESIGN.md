# How Muse 360 looks, and why

The rules every page of the web app follows. They were set in Settings first and then taken to the rest of the app. Follow them when you add or change a page; where an older page differs, the rules win.

## Principles

1. **Artwork carries the colour.** The page around it is quiet: near-black surfaces, white text, hairlines.
2. **Lines, not boxes.** Group things with a heading, space and a hairline. No cards inside cards, and no row of equal tiles where a list says it better.
3. **One filled button.** The main action of a panel is filled, the rest are outlined, and actions inside a row are plain text.
4. **Say it in words.** Status is a dot with a word beside it, never colour alone. Empty and failed states say what happened and what to do next.
5. **No decoration that means nothing.** No gradients on controls, no glass, no glow, no icon for the sake of an icon. The brand gradient is for the logo and the one main action.

## Tokens

They are at the top of `apps/web/src/app.css`. Use them rather than new values.

| What | Values |
| :--- | :--- |
| Type sizes | 11, 12, 13, 14, 15, 17, 20, 24 and 28 px. Page title 28, section 17, label 13, text 14 to 15. |
| Corners | 6 px for controls, 10 for blocks inside a page, 14 for containers, round for chips and faces. |
| Surfaces | `--bg`, then `--surface-1` to `--surface-3`. |
| Lines | `--hairline`, and `--hairline-strong` for the edge of a control. |
| Status | `--available`, `--pending`, `--wanted`, `--problem`. A colour-blind friendly set replaces them under **Settings → Your account**. |

## Words

- Plain language and sentence case, for labels, headings and buttons alike.
- Name a thing by what it does for the person, not by how it is built.
- A button says what happens, and the message afterwards uses the same word.
- One line of help under a setting, and only where the label is not enough.
- Examples and demo data use open or made-up works.

## Settings pages

Every page is listed in `apps/web/src/settings/pages.ts` with its group, its name and one line that says what it is for. The menu, the search box and the phone list all read that file, so a new page is one entry there and its body.

- A setting is a row: the label and its help on the left, the control on the right, a hairline between rows. `SettingRow` and `SettingSwitch` in `settings-primitives.tsx` draw it and tie the help to the control for screen readers.
- Settings few people need sit under **Advanced**, closed. Search opens it when the match is inside.
- Links to parts of the page appear, for admins, when it has three or more.
- A page that cannot load says what failed and offers to try again.

## Phones, keyboards and motion

- Check every page at 375 pixels wide. Nothing scrolls sideways, and a table becomes labelled lines.
- Touch targets are larger with a finger than with a pointer.
- Everything works from the keyboard, focus is always visible, and opening a page or dialog moves focus into it.
- Movement answers something the person did, and stops when their system asks for reduced motion.

## Before you call it done

Open the page in the [seeded preview](DEMO.md), on a desktop and at phone width, with a full library and with nothing in it. Compare it with the pages beside it.
