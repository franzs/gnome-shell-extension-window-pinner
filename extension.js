// Window Pinner - moves new windows of configured apps to a fixed monitor
// and workspace. Rules: ~/.config/window-pinner/rules.json
// Windows are only moved, never resized.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const LOG_PREFIX = '[window-pinner]';
const CONFIG_DIR = 'window-pinner';
const CONFIG_NAME = 'rules.json';
const RELOAD_DELAY_MS = 300;
// After the first frame, re-check a new window's placement at these times (ms).
const SETTLE_CHECKS_MS = [150, 400, 800, 1500, 2500];
const MAX_CORRECTIONS = 5;

export default class WindowPinnerExtension extends Extension {
    enable() {
        this._rules = [];
        this._debug = false;
        this._switchToWorkspace = false;
        this._sources = new Set();      // GLib source ids to remove on disable
        this._tracked = new Map();      // Meta.Window -> {actor, firstFrameId, unmanagedId}
        this._settling = new Map();     // Meta.Window -> placement state while settling

        this._configFile = Gio.File.new_for_path(GLib.build_filenamev(
            [GLib.get_user_config_dir(), CONFIG_DIR, CONFIG_NAME]));
        this._cancellable = new Gio.Cancellable();
        this._loadSerial = 0;
        this._loadConfig();

        // Reload the rules automatically when the file changes.
        this._fileMonitor = this._configFile.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._fileMonitorId = this._fileMonitor.connect('changed',
            () => this._scheduleReload());

        this._windowCreatedId = global.display.connect('window-created',
            (_display, win) => this._onWindowCreated(win, 0));
        this._enteredMonitorId = global.display.connect('window-entered-monitor',
            (_display, monitor, win) => this._onWindowEnteredMonitor(monitor, win));
    }

    disable() {
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }
        if (this._enteredMonitorId) {
            global.display.disconnect(this._enteredMonitorId);
            this._enteredMonitorId = 0;
        }
        if (this._fileMonitor) {
            this._fileMonitor.disconnect(this._fileMonitorId);
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        for (const win of [...this._tracked.keys()])
            this._untrack(win);
        for (const win of [...this._settling.keys()])
            this._stopSettling(win);
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._reloadId = 0;
        this._rules = [];
        this._configFile = null;
    }

    // ---------- helpers ----------

    _log(msg) {
        console.log(`${LOG_PREFIX} ${msg}`);
    }

    _dbg(msg) {
        if (this._debug)
            this._log(msg);
    }

    _addSource(id) {
        this._sources.add(id);
        return id;
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        return this._addSource(id);
    }

    _idle(fn) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        return this._addSource(id);
    }

    // ---------- configuration ----------

    _scheduleReload() {
        // Editors often save in several steps; wait until things settle.
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._sources.delete(this._reloadId);
        }
        this._reloadId = this._timeout(RELOAD_DELAY_MS, () => {
            this._reloadId = 0;
            this._loadConfig();
        });
    }

    _loadConfig() {
        const file = this._configFile;
        const path = file.get_path();
        // Only the most recently started load may apply its result.
        const serial = ++this._loadSerial;
        const cancellable = this._cancellable;

        file.load_contents_async(cancellable, (_file, result) => {
            let config;
            try {
                const [, bytes] = file.load_contents_finish(result);
                config = JSON.parse(new TextDecoder().decode(bytes));
            } catch (e) {
                if (cancellable.is_cancelled() || serial !== this._loadSerial)
                    return;  // extension was disabled or a newer load started
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    this._rules = [];
                    this._log(`no config file at ${path}, nothing to do`);
                    return;
                }
                this._configError(`could not read ${path}: ${e.message}`);
                return;  // keep the previous rules
            }
            if (cancellable.is_cancelled() || serial !== this._loadSerial)
                return;
            this._applyConfig(config, path);
        });
    }

    _applyConfig(config, path) {
        const rules = [];
        const list = Array.isArray(config?.rules) ? config.rules : [];
        list.forEach((r, i) => {
            const rule = this._parseRule(r, i);
            if (rule)
                rules.push(rule);
        });

        this._rules = rules;
        this._debug = config?.debug === true;
        this._switchToWorkspace = config?.switchToWorkspace === true;
        this._log(`loaded ${rules.length} rule(s) from ${path}`);
        if (this._debug)
            this._logMonitors();
    }

    _parseRule(r, i) {
        const where = `rule #${i + 1}`;
        if (typeof r !== 'object' || r === null) {
            this._configError(`${where} is not an object, ignored`);
            return null;
        }
        if (!r.wmClass && !r.appId && !r.title) {
            this._configError(`${where} needs "wmClass", "appId" or "title", ignored`);
            return null;
        }
        if (r.monitor === undefined && r.workspace === undefined) {
            this._configError(`${where} needs "monitor" and/or "workspace", ignored`);
            return null;
        }
        if (r.workspace !== undefined &&
            !(Number.isInteger(r.workspace) && r.workspace >= 1)) {
            this._configError(`${where}: "workspace" must be a whole number >= 1, ignored`);
            return null;
        }
        if (r.switchToWorkspace !== undefined && typeof r.switchToWorkspace !== 'boolean') {
            this._configError(`${where}: "switchToWorkspace" must be true or false, ignored`);
            return null;
        }
        let titleRe = null;
        if (r.title) {
            try {
                titleRe = new RegExp(r.title);
            } catch (e) {
                this._configError(`${where}: invalid "title" regex: ${e.message}`);
                return null;
            }
        }
        return {
            wmClass: r.wmClass ? String(r.wmClass).toLowerCase() : null,
            appId: r.appId ? String(r.appId) : null,
            titleRe,
            monitor: r.monitor,
            workspace: r.workspace,
            center: r.center === true,
            // undefined = use the global setting
            switchToWorkspace: r.switchToWorkspace,
        };
    }

    _configError(msg) {
        console.warn(`${LOG_PREFIX} ${msg}`);
        try {
            Main.notifyError('Window Pinner', msg);
        } catch (_e) {
            // notifications are only a convenience
        }
    }

    _logMonitors() {
        const n = global.display.get_n_monitors();
        const primary = global.display.get_primary_monitor();
        for (let i = 0; i < n; i++) {
            const g = global.display.get_monitor_geometry(i);
            this._log(`monitor ${i}: ${g.width}x${g.height} at ${g.x},${g.y}` +
                `${i === primary ? ' (primary)' : ''}`);
        }
    }

    // ---------- window handling ----------

    _onWindowCreated(win, attempt) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL)
            return;

        const actor = win.get_compositor_private();
        if (!actor) {
            // Very rare; try again shortly.
            if (attempt < 5)
                this._idle(() => this._onWindowCreated(win, attempt + 1));
            return;
        }

        // Wait for the first frame: by then the app id / WM class is set
        // and Mutter has done its own initial placement, so we don't race it.
        const firstFrameId = actor.connect('first-frame', () => {
            this._untrack(win);
            try {
                this._handleWindow(win);
            } catch (e) {
                console.error(e, `${LOG_PREFIX} error while handling window`);
            }
        });
        const unmanagedId = win.connect('unmanaged', () => this._untrack(win));
        this._tracked.set(win, {actor, firstFrameId, unmanagedId});
    }

    _untrack(win) {
        const t = this._tracked.get(win);
        if (!t)
            return;
        this._tracked.delete(win);
        try {
            t.actor.disconnect(t.firstFrameId);
        } catch (_e) {}
        try {
            win.disconnect(t.unmanagedId);
        } catch (_e) {}
    }

    _describe(win) {
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        return {
            wmClass: win.get_wm_class() ?? '',
            wmClassInstance: win.get_wm_class_instance() ?? '',
            appId: app?.get_id() ?? '',
            title: win.get_title() ?? '',
        };
    }

    _findRule(info) {
        const cls = info.wmClass.toLowerCase();
        const inst = info.wmClassInstance.toLowerCase();
        return this._rules.find(r =>
            (!r.wmClass || r.wmClass === cls || r.wmClass === inst) &&
            (!r.appId || r.appId === info.appId) &&
            (!r.titleRe || r.titleRe.test(info.title))) ?? null;
    }

    _handleWindow(win) {
        if (win.get_transient_for() || win.is_skip_taskbar())
            return;

        const info = this._describe(win);
        this._dbg(`new window: wmClass="${info.wmClass}" ` +
            `wmClassInstance="${info.wmClassInstance}" appId="${info.appId}" ` +
            `title="${info.title}" monitor=${win.get_monitor()} ` +
            `workspace=${(win.get_workspace()?.index() ?? -1) + 1}`);

        const rule = this._findRule(info);
        if (!rule)
            return;

        let target = -1;
        if (rule.monitor !== undefined) {
            target = this._resolveMonitor(rule.monitor);
            if (target < 0) {
                this._log(`monitor ${JSON.stringify(rule.monitor)} not found, ` +
                    `leaving "${info.wmClass}" on its monitor`);
            }
        }

        // Keep an eye on the window for a short while: apps (Firefox restoring
        // several windows, for example) may still move or maximize the window
        // after its first frame, which can put it back on another monitor.
        const st = {
            rule,
            name: info.wmClass,
            target,
            follow: rule.switchToWorkspace ?? this._switchToWorkspace,
            switchDone: false,
            corrections: 0,
            checkQueued: false,
            inFlight: false,    // a move we requested hasn't arrived yet
        };
        st.unmanagedId = win.connect('unmanaged', () => this._stopSettling(win));
        this._settling.set(win, st);

        if (target >= 0 && (target !== win.get_monitor() || rule.center)) {
            st.inFlight = true;
            this._moveToMonitor(win, target, rule.center);
            this._dbg(`moved "${st.name}" to monitor ${target}`);
        }

        // Workspace step once Mutter has updated the window's state.
        this._queueCheck(win, false);

        const last = SETTLE_CHECKS_MS.length - 1;
        SETTLE_CHECKS_MS.forEach((ms, i) => this._timeout(ms, () => {
            this._check(win, true);
            if (i === last)
                this._stopSettling(win);
        }));
    }

    _onWindowEnteredMonitor(monitor, win) {
        const st = this._settling.get(win);
        if (!st)
            return;
        st.inFlight = false;
        // Entering the target monitor: apply the workspace rule.
        // Entering any other monitor: something moved it away, correct it.
        this._queueCheck(win, st.target >= 0 && monitor !== st.target);
    }

    _queueCheck(win, allowCorrection) {
        const st = this._settling.get(win);
        if (!st || st.checkQueued)
            return;
        st.checkQueued = true;
        this._idle(() => {
            st.checkQueued = false;
            this._check(win, allowCorrection);
        });
    }

    _check(win, allowCorrection) {
        const st = this._settling.get(win);
        if (!st || !win.get_compositor_private())
            return;

        if (st.target >= 0 && win.get_monitor() !== st.target) {
            if (!allowCorrection)
                return;  // a move is probably still in flight; a later check handles it
            if (st.inFlight) {
                // Give our last move one more check interval to arrive.
                st.inFlight = false;
                return;
            }
            if (st.corrections >= MAX_CORRECTIONS) {
                this._log(`"${st.name}" keeps leaving monitor ${st.target}, giving up`);
                this._stopSettling(win);
                return;
            }
            st.corrections++;
            this._log(`"${st.name}" ended up on monitor ${win.get_monitor()}, ` +
                `moving it back to monitor ${st.target} (correction ${st.corrections})`);
            st.inFlight = true;
            this._moveToMonitor(win, st.target, false);
            return;  // workspace is handled once it has arrived
        }

        if (st.rule.workspace !== undefined)
            this._applyWorkspace(win, st);
    }

    _stopSettling(win) {
        const st = this._settling.get(win);
        if (!st)
            return;
        this._settling.delete(win);
        try {
            win.disconnect(st.unmanagedId);
        } catch (_e) {}
    }

    _resolveMonitor(spec) {
        const n = global.display.get_n_monitors();
        if (spec === 'primary')
            return global.display.get_primary_monitor();
        if (Number.isInteger(spec))
            return spec >= 0 && spec < n ? spec : -1;
        if (typeof spec === 'string') {
            // A connector name such as "DP-1" or "HDMI-1".
            try {
                const idx = global.backend.get_monitor_manager()
                    .get_monitor_for_connector(spec);
                return idx >= 0 && idx < n ? idx : -1;
            } catch (e) {
                this._log(`could not look up connector "${spec}": ${e.message}`);
            }
        }
        return -1;
    }

    _moveToMonitor(win, target, center) {
        if (win.is_fullscreen() || win.is_maximized()) {
            // Keeps the maximized/fullscreen state on the new monitor.
            win.move_to_monitor(target);
            return;
        }

        // Move only - keep the window's size exactly as it is.
        const frame = win.get_frame_rect();
        const from = win.get_work_area_current_monitor();
        const to = win.get_work_area_for_monitor(target);

        let x, y;
        if (center) {
            x = to.x + Math.floor((to.width - frame.width) / 2);
            y = to.y + Math.floor((to.height - frame.height) / 2);
        } else {
            // Same offset from the work area's top-left corner as before.
            x = to.x + (frame.x - from.x);
            y = to.y + (frame.y - from.y);
        }

        // Keep it inside the target work area if it fits; if the window
        // is bigger than the work area, align it to the top-left corner.
        x = Math.max(to.x, Math.min(x, to.x + Math.max(0, to.width - frame.width)));
        y = Math.max(to.y, Math.min(y, to.y + Math.max(0, to.height - frame.height)));

        win.move_frame(true, x, y);
    }

    _applyWorkspace(win, st) {
        const name = st.name;
        const number = st.rule.workspace;
        if (win.is_on_all_workspaces()) {
            // e.g. on a secondary monitor with "workspaces on primary only".
            this._dbg(`"${name}" is on all workspaces, workspace rule skipped`);
            return;
        }
        const wm = global.workspace_manager;
        const index = number - 1;
        if (index >= wm.get_n_workspaces()) {
            if (!st.workspaceWarned) {
                st.workspaceWarned = true;
                this._log(`workspace ${number} does not exist ` +
                    `(only ${wm.get_n_workspaces()}), leaving "${name}" where it is`);
            }
            return;
        }
        if (win.get_workspace()?.index() !== index) {
            win.change_workspace_by_index(index, false);
            this._dbg(`moved "${name}" to workspace ${number}`);
        }

        // Decide about following only once per window, so that switching
        // away right after launching an app isn't undone.
        if (st.follow && !st.switchDone) {
            st.switchDone = true;
            if (wm.get_active_workspace_index() !== index) {
                // Switch to the window's workspace and give it focus, so a
                // freshly launched app doesn't seem to "disappear".
                const time = global.display.get_current_time_roundtrip();
                wm.get_workspace_by_index(index).activate_with_focus(win, time);
                this._dbg(`switched to workspace ${number} for "${name}"`);
            }
        }
    }
}
