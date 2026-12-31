// timeout: 60
// Preferences window opens cleanly in GJS, and its rows write their settings, on the headless Wayland session.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export async function run(t) {
    // Avoid exiting right after Shell startup.
    await t.wait(1500);

    const script = GLib.build_filenamev([GLib.get_user_data_dir(), 'open-prefs.mjs']);
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    const typelibPaths = [
        '/usr/lib/gnome-shell/girepository-1.0',
        '/usr/lib/gnome-shell',
        '/usr/lib64/gnome-shell/girepository-1.0',
        '/usr/lib/x86_64-linux-gnu/gnome-shell',
        GLib.getenv('GI_TYPELIB_PATH'),
    ].filter(Boolean).join(':');
    const libPaths = [
        '/usr/lib/gnome-shell',
        '/usr/lib64/gnome-shell',
        '/usr/lib/x86_64-linux-gnu/gnome-shell',
        GLib.getenv('LD_LIBRARY_PATH'),
    ].filter(Boolean).join(':');
    launcher.setenv('GI_TYPELIB_PATH', typelibPaths, true);
    launcher.setenv('LD_LIBRARY_PATH', libPaths, true);
    const proc = launcher.spawnv(['gjs', '-m', script, t.extension.path]);

    const result = await new Promise((resolve, reject) => {
        proc.communicate_utf8_async(null, null, (source, res) => {
            try {
                const [, stdout, stderr] = source.communicate_utf8_finish(res);
                resolve({
                    ok: source.get_successful(),
                    status: source.get_exit_status(),
                    stdout: stdout ?? '',
                    stderr: stderr ?? '',
                });
            } catch (error) {
                reject(error);
            }
        });
    });

    t.check(result.ok,
        `preferences window process failed (exit ${result.status}): ${result.stderr}`);
    t.check(result.stdout.includes('PREFS-OK'),
        `preferences window did not report success: stdout=${result.stdout} stderr=${result.stderr}`);
    t.check(!/(JS ERROR|CRITICAL|TypeError|ReferenceError|SyntaxError)/.test(result.stderr),
        `preferences window logged errors: ${result.stderr}`);
}
