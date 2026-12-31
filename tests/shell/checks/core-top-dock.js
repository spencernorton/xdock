// timeout: 45
// monitors: 2
// A dock at the top that never hides leaves room for the panel, on the monitor
// with the panel, and can be measured when its monitor is already gone.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function run(t) {
    t.settings.set_enum('dock-position', 0);
    t.settings.set_boolean('dock-fixed', true);
    t.settings.set_boolean('multi-monitor', true);
    await t.until(() => t.manager.getDockByMonitor(1)?.getDockState() === 2, 'two docks');
    await t.wait(500);
    const {layoutManager, panel} = Main;
    const top = index => t.manager.getDockByMonitor(index)._box.get_transformed_position()[1];
    t.equal([top(0), top(1)], [panel.height, 0], 'the first dock is under the panel');

    const slider = t.manager.getDockByMonitor(0)._slider;
    const height = slider.get_preferred_height(-1)[1];
    const {monitors} = layoutManager;

    // The panel's place counts, not its offset within its own box.
    const {panelBox} = layoutManager;
    const [moved] = monitors;
    layoutManager.monitors = [{index: 0, x: 0, y: 40, width: moved.width, height: moved.height}, monitors[1]];
    panelBox.y = 40;
    slider.queue_relayout();
    const movedHeight = slider.get_preferred_height(-1)[1];
    panelBox.y = 0;

    layoutManager.monitors = [];
    try {
        slider.queue_relayout();
        t.equal(slider.get_preferred_height(-1)[1], height - panel.height,
            'no room for a panel without a monitor');
        slider.allocate(slider.get_allocation_box());
    } finally {
        layoutManager.monitors = monitors;
    }
    t.equal(movedHeight, height, 'room for the panel wherever the monitor is');
}
