# Questify Completer for Sunbird

> [!WARNING]
> **This plugin is vibecoded.** It was written with an AI model, tested against a fake
> Discord server (not the real one), and has not been reviewed by the Sunbird or Equicord
> developers. **Using it could get your Discord account warned or banned.** Discord has
> been acting against accounts that complete quests with plugins and scripts since 2026.
> Read the code, use an account you can afford to lose, and use it at your own risk.

Auto-completes Discord quests in [Sunbird](https://sunbird.tools/), the client mod for
Discord's native Phoenix client, on **desktop and phones**. It started as a port of
[Equicord's Questify](https://equicord.org/plugins/Questify) and covers video, game and
activity quests, with a three-row Quests board (Orb totals, ETAs, claim, queue), a now-playing progress panel and a `/quests` command.

Sunbird's bundled `questify` plugin only notifies you about quests and hides them. This one
finishes them. The two can run side by side.

## Install

You need Sunbird installed first ([sunbird.tools](https://sunbird.tools/)). Then pick one:

**A. Add this repo as a plugin repository (gets updates).**
In Discord, open **Settings → Sunbird**, add a plugin repository, and enter:

```
pyoid/sunbird-questify-completer
```

Sunbird reads the latest release's `external.json`, checks the download's SHA-256, and
updates the plugin from here when a new release comes out.

**B. Install from a link.**
In **Settings → Sunbird**, install a plugin from a URL and paste:

```
https://raw.githubusercontent.com/pyoid/sunbird-questify-completer/main/questify-completer.js
```

**C. Install from a file.**
Download `questify-completer.js` from the
[latest release](https://github.com/pyoid/sunbird-questify-completer/releases/latest), then
in **Settings → Sunbird** install a plugin from a file and pick it.

**Then:**
1. Turn **Questify Completer** on and open its page.
2. Turn on **I understand the risk**. Until you do, it tracks quests in read-only mode; automation stays disabled.
3. Pick your **Quest types**. Only video is on by default.
4. Open Discord's Quests page, press the **Quests** button, or use `/quests refresh` to retrieve the latest quest list.

It asks for two permissions, which the plugin page lists:
- `discord`: quest API calls, made as you through the client's own session.
- `http`: only for activity-achievement quests (see below). It only ever fetches
  `https://<numeric app id>.discordsays.com/.proxy/acf/…`, checked before every request.

Updating from a copy that asked for fewer permissions? Sunbird refuses that kind of update,
so remove the old plugin and install again.

## What it completes

| Quest | How | Default |
|---|---|---|
| Watch video (desktop / mobile) | `video-progress`, never ahead of the real time since you accepted | on |
| Play a game (desktop, Xbox, PlayStation) | heartbeats as the quest's game. **Usually only counts on Discord for Windows** (see Known limits); elsewhere the plugin stops after 3 minutes and says why | off |
| Play an activity | heartbeats anchored to one of your real DMs | off |
| Activity achievement | reports progress to the activity's own server (below) | off |
| Stream | **not automated.** Discord checks for a real Go Live with a viewer, so no plugin can fake it | — |

Quests run one at a time in the selected priority order. **Time Priority** puts earliest-expiring quests first.
**Orb Value** prioritizes Orb rewards, highest first, breaking ties by earliest expiry. Discord's rate limits are respected,
including the lockout on accepting quests, which is remembered across restarts. Automation stops when you
lock the plugin or turn it off. An account switch cancels the active run, resets account-scoped state, and refreshes
the newly active account. Responses are checked against the active account before their
quest data is used. Read-only quest tracking remains available while automation is locked.

**Several accounts signed in?** Discord on desktop keeps every signed-in account connected,
and the plugin can see all of their quest traffic. It only uses quest data stamped with the
account in front, ignores the rest, and fetches its own list when it can't tell. If a
quest reply ever comes back for a different account (for example, in the second before
Sunbird announces a switch), it stops at once.

### Activity achievements

Discord lets an activity's own server report quest progress. For these quests the plugin:

1. notes which apps you've already authorized,
2. authorizes the activity's app on your account (`identify applications.entitlements`),
3. gets a proxy ticket (age-gated or delisted activities stop here, with a message),
4. signs in to `<app id>.discordsays.com` and reports the quest target,
5. **removes the authorization again**, unless you had authorized that app before. This
   still runs after a failure or Stop, and never after an account switch. If it can't, you
   get a notification pointing to Settings → Authorized Apps.

Equicord needs a native Electron module for step 4, because Discord's desktop page blocks
`discordsays.com`. Sunbird's `fetch` is native, so it works directly, phones included.

## Known limits

**Game quests mostly only count on Windows.** Discord appears to credit desktop-game
heartbeats only from Discord for Windows with the game running. Tools that make them work
elsewhere do one of two things, and this plugin does neither:

- **Launch a fake `.exe` named after the game** (what Equibop's QuestRunner does), so
  Discord's own game detection sees it. Sunbird plugins can't write or launch programs,
  and dropping disguised executables on people's machines isn't something this plugin
  will do.
- **Pretend to be Discord on Windows** with your account token (what the "web session"
  option in some other plugins does). Sunbird deliberately never gives plugins your token,
  so this would mean asking you to paste it, which is how accounts get stolen. A phone or
  Linux machine claiming to be Windows is also easier for Discord to spot, not harder.

Instead, if Discord answers game heartbeats but doesn't count them, the plugin stops
after 3 minutes, closes the session, and moves the quest to **Needs you** with the reason.

**A 401 stops everything.** If Discord ever answers a quest request with 401
(unauthorized), the plugin stops all automation and sends nothing more until you press
Refresh or Start. Other quest plugins have logged people out by carrying on after one.

**"os error 12150" on Windows** came from v3.1.0 and earlier sending an empty header,
which Windows' HTTP stack rejects. Fixed in 3.1.1.

**Quests from another account after switching** (shown as done or claimable when they
weren't) came from 3.1.1 and earlier trusting every account's quest list. Fixed in 3.1.2.

## The Quests board

Open it from the **Quests button in the chat header**, a notification, the plugin's settings,
or `/quests board`. It's laid out in three rows, in this order:

```
🔮 1,000 Orbs in tracked quests
🎁 1 ready to claim   ·   ⚡ 2 queued or active   ·   ✋ 1 need attention
⏱️ Estimated remaining queue time: 3m
[Refresh] [Stop all]

🎁  READY TO CLAIM  ·  1           300 Orbs waiting for you
   ✅ Finished one        🔮 300 Orbs                                [Claim]

⚡  QUEUE  ·  2                     700 Orbs on the way
   ▶️ Video A             🔮 500 Orbs · 🎬 Video · ⏰ ends in 23h 59m
                          ▰▱▱▱▱▱▱▱▱▱▱▱  5% · 1m 59s left            [Stop] [Skip]
   ⏳ Video B             🔮 200 Orbs · 🎬 Video · ends in 1d 23h
                          Up next · ~1m 3s                          [Stop] [Skip]

✋  NEEDS YOU  ·  1
   • Stream it  —  stream quest: use a real Go Live session with a viewer
```

- **Ready to claim:** finished quests and what they pay, with **Claim** or **Claim all**.
- **Queue:** what's running and what's next, with the reward, type, deadline, a progress bar
  or place in line, and time left. **Start / Stop / Retry / Accept & start / Skip** per quest.
- **Needs you:** quests the plugin can't do, each with the reason in plain words: stream
  quests, types you've turned off, filtered rewards, ones you skipped (with **Unskip**).

The header totals the Orbs you'd get from everything claimable and queued (the Nitro figure
if your account is boosted), the time until everything queued is done, and the Orbs you've
claimed with the plugin so far.

**Claiming and captchas.** Pressing Claim closes the board until the claim settles, so
nothing covers anything Discord shows. If Discord asks for a captcha, the plugin doesn't try
to answer it: the board stays closed, you're told to claim that quest on Discord's own Quests
page, and the reason stays on its card.

Discord's own quest tiles and DM-list rows can't be given buttons: Phoenix only lets plugins
hide those rows, not add to them. So the board lives behind the chat header button.

**Now-playing panel (desktop).** While a quest runs, a panel above your account shows it
with a real progress bar, its reward and what's queued, plus Board and Stop buttons. It's gone
when nothing runs.

**`/quests`** `board`, `status`, `refresh`, `run`, `stop`, `claim`, `start <quest>`, `skip <quest>`,
`unskip <quest>`.

## Settings

| Setting | Default | |
|---|---|---|
| I understand the risk | off | Master switch. Turning it off stops everything. |
| Auto-complete | on | Off means manual: press Start on the board. |
| Auto-accept quests | off | Also accept quests you haven't. Waits out Discord's lockout. |
| Quest types | Video | Video / Games / Activities. |
| Quest list priority | Time Priority | Time Priority or Orb Value. |
| Show claimed quests | off | Include quests Discord reports as already claimed. |
| Rewards | all | Orbs, collectibles, in-game items, codes, Nitro trials. |
| Video pace | Real-time | Catch up only speeds up quests you accepted a while ago. |
| Claim rewards automatically | off | A captcha means you claim it yourself, and you're told. |
| Check for new quests every | 30 min | 0 disables periodic polling; Discord quest-list responses and manual refresh can still update tracking. |
| Quests button in the chat header | on | Green while a quest runs, gold when there's something to claim. |
| Now-playing panel (desktop) | on | Progress bar above your account, only while a quest runs. |
| Notifications | on | Finishes and failures. Tapping one opens the board. |

## Tests

```bash
node test/harness.js questify-completer.js
```

The harness runs the plugin against a mock Sunbird runtime, a fake quest server, a fake
activity backend and a fake clock: 47 scenarios covering the plugin header (parsed the way
Sunbird reads it), pacing against a simulated "too fast" check, queue order, game
heartbeats, the activity flow and its cleanup, the board's rows, Orb totals and ETAs,
claiming (including captchas), Windows' empty-header quirk, heartbeats Discord ignores, halting on a 401, several signed-in accounts, the header button, the now-playing panel, mobile, stop,
unload, account switches and rate limits. CI runs it on
every push. The fake servers model Discord's rules as other completers document them, so a
pass means the logic does what it's meant to, not that Discord will accept it.

## Releasing

Bump `@version` in `questify-completer.js`, then:

```bash
node tools/make-index.js        # writes dist/external.json with the plugin's SHA-256
gh release create vX.Y.Z questify-completer.js dist/external.json --title "vX.Y.Z"
```

## Credits

- [Equicord's Questify](https://github.com/EtorixDev/questify) by Etorix, the original this ports.
- [aamiaa's quest completer](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
  and [nyxxbit/discord-quest-completer](https://github.com/nyxxbit/discord-quest-completer),
  whose write-ups document how each quest type is validated.
- [Sunbird](https://github.com/sunbird-tools/sunbird) for the plugin runtime.

Not affiliated with Discord, Sunbird or Equicord.

## License

[GPL-3.0-or-later](LICENSE), like the Vencord/Equicord plugins it's based on.
