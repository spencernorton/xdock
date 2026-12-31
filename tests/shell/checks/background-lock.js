import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {A, Manager, scope} from '../checks@xdock.test/background.js';

export async function run(t) {
    const manager = new Manager(scope);
    const {uuid} = t.extension;
    try {
        await t.until(() => t.icon(`${A}.desktop`)?.backgroundRunning, 'service found');
        t.equal(manager.subscriptions, 1, 'one subscription');
        Main.extensionManager.disableExtension(uuid);
        await t.until(() => !t.manager && manager.subscriptions === 0, 'unsubscribed on lock');
        Main.extensionManager.enableExtension(uuid);
        await t.until(() => t.dock && t.icon(`${A}.desktop`)?.backgroundRunning, 'fresh snapshot on unlock');
        t.equal(manager.subscriptions, 1, 'no duplicate subscriptions');
        t.equal(manager.lists, 2, 'one snapshot per enable');
        manager.change(scope, false);
        await t.until(() => !t.icon(`${A}.desktop`).backgroundRunning, 'new subscription works');
    } finally {
        manager.close();
    }
}
