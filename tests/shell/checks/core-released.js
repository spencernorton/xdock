// timeout: 40
// Every lock takes the dock down and every unlock builds a new one. The old
// dock manager must be gone then, with everything that hangs from it.
import System from 'system';

const ROUNDS = 4;

export async function run(t) {
    const old = [];
    for (let i = 0; i < ROUNDS; i++) {
        old.push(new WeakRef(t.manager));
        t.extension.stateObj.disable();
        // eslint-disable-next-line no-await-in-loop -- one round after the other
        await t.wait(150);
        t.extension.stateObj.enable();
        // eslint-disable-next-line no-await-in-loop -- one round after the other
        await t.until(() => t.dock?.dash.getAppIcons().length, 'the dock to be back');
    }

    const held = () => {
        System.gc();
        return old.filter(ref => ref.deref()).length;
    };
    // Something still under way may hold the last one for a moment.
    await t.until(() => held() === 0, 'the old dock managers to be released', 12000)
        .catch(() => t.equal(held(), 0, `dock managers still held after ${ROUNDS} rounds`));
}
