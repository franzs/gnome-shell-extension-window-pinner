# Window Pinner

Moves **new** windows of configured applications to a fixed monitor and/or
workspace. Windows are only moved, never resized. Windows you move by hand
afterwards stay where you put them.

## Install (GNOME 50/51, Wayland)

Download `window-pinner@franzs.github.com-v<version>.shell-extension.zip`
from the [latest release](../../releases/latest), then:

```bash
gnome-extensions install --force window-pinner@franzs.github.com-v<version>.shell-extension.zip
# Wayland can't restart the shell: log out and back in, then
gnome-extensions enable window-pinner@franzs.github.com
```

To build the ZIP from a checkout instead, run `.github/scripts/pack.sh`; it
writes the ZIP to `dist/`.

### Disable conflicting extensions

Other extensions that move new windows fight with Window Pinner over where a
window ends up. Disable them when you use Window Pinner:

| Extension                                                                             | UUID                                                          |
|---------------------------------------------------------------------------------------|---------------------------------------------------------------|
| [Auto Move Windows](https://extensions.gnome.org/extension/16/auto-move-windows/)     | `auto-move-windows@gnome-shell-extensions.gcampax.github.com` |
| [Smart Auto Move](https://extensions.gnome.org/extension/4736/smart-auto-move/)       | `smart-auto-move@khimaros.com`                                |
| [Smart Auto Move NG](https://extensions.gnome.org/extension/8149/smart-auto-move-ng/) | `SmartAutoMoveNG@lauinger-clan.de`                            |

```bash
gnome-extensions disable auto-move-windows@gnome-shell-extensions.gcampax.github.com
gnome-extensions disable smart-auto-move@khimaros.com
gnome-extensions disable SmartAutoMoveNG@lauinger-clan.de
```

Disabling an extension that isn't installed just prints an error and does no
harm. You can also turn them off in the Extensions app.

## Releases

Every merge to `main` publishes a GitHub release `v<version>`, where
`<version>` is the `version` field in `metadata.json`. If a release for that
version already exists, nothing is published, so bump `version` in the branch
you want to release. Pull requests to `main` are checked with
[shexli](https://gitlab.gnome.org/Infrastructure/extensions-web/-/tree/master/shexli).

## Configure

Create `~/.config/window-pinner/rules.json`. The file is reloaded
automatically when you save it, so there's no need to log out after changes.

```json
{
  "debug": true,
  "switchToWorkspace": false,
  "rules": [
    { "wmClass": "org.gnome.Terminal", "monitor": "DP-2" },
    { "wmClass": "org.mozilla.firefox", "monitor": "primary", "workspace": 3, "switchToWorkspace": true },
    { "wmClass": "net.thunderbird.Thunderbird", "monitor": "primary", "workspace": 4 }
  ]
}
```

Here a new Firefox window takes you along to workspace 3, while Thunderbird
opens on workspace 4 in the background.

Rules are checked top to bottom; the **first** matching rule wins.

### Global options

| Key                 | Values                                                                                  |
|---------------------|-----------------------------------------------------------------------------------------|
| `debug`             | `true` to log every new window and the monitor layout (default `false`)                 |
| `switchToWorkspace` | `true` to switch to the target workspace of a moved window (default `false`), see below |

### Matching (at least one is required, all given ones must match)

| Key       | Matches                                                                      |
|-----------|------------------------------------------------------------------------------|
| `wmClass` | WM class / Wayland app id, case-insensitive (e.g. `firefox`)                 |
| `appId`   | GNOME's app id, i.e. the .desktop file name (e.g. `firefox.desktop`)         |
| `title`   | JavaScript regular expression tested against the window title at first frame |

### Targets (at least one is required)

| Key         | Values                                                                                         |
|-------------|------------------------------------------------------------------------------------------------|
| `monitor`   | `"primary"`, a connector name like `"DP-2"` / `"HDMI-1"`, or Mutter's monitor index (0, 1, …) |
| `workspace` | Workspace number, **starting at 1**                                                            |
| `center`    | `true` to center the window on the target monitor (optional)                                   |

With "Workspaces on primary display only", windows on the secondary monitor
are on all workspaces, so `workspace` is ignored for them.

Use a fixed number of workspaces (Settings → Multitasking); with dynamic
workspaces a target workspace may not exist yet at login, and the rule's
workspace part is then skipped.

### Rule options

| Key                 | Values                                                                    |
|---------------------|---------------------------------------------------------------------------|
| `switchToWorkspace` | `true` or `false`; overrides the global `switchToWorkspace` for this rule |

With `switchToWorkspace`, moving a new window to its `workspace` also switches
you to that workspace and focuses the window, so a freshly launched app doesn't
seem to disappear. This happens only once per window: if you switch away right
after launching the app, you stay where you are. It has no effect on rules
without `workspace`, or on windows that are on all workspaces.

## Finding the right values

Set `"debug": true` and watch the log while opening the app:

```bash
journalctl -f -o cat /usr/bin/gnome-shell | grep window-pinner
```

Each new window is logged with its `wmClass`, `appId`, title, monitor and
workspace; monitors are listed with index, size and position on config load.

Connected monitor connector names:

```bash
for s in /sys/class/drm/card*-*/status; do
  [ "$(cat "$s")" = connected ] && basename "$(dirname "$s")" | sed 's/^card[0-9]*-//'
done
```

## How it works

On `window-created` the extension waits for the window's first frame. By
then the app id is known and Mutter has finished its own placement. It then
moves the window to the target monitor with `move_frame()` (same size, same
offset, clamped into the work area; maximized/fullscreen windows use
`move_to_monitor()` so they stay maximized) and finally changes the workspace.
Dialogs, transient and skip-taskbar windows are ignored.

## License

Window Pinner is free software: you can redistribute it and/or modify it
under the terms of the GNU General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option)
any later version. See [LICENSE](LICENSE) for the full text.
