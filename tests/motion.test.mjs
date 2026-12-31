import assert from 'node:assert/strict';

import {
    DockMotionController,
    DockMotionRequestResult,
    DockMotionState,
    DockMotionTarget,
    IndicatorTransition,
    ATTENTION_BOUNCE_DUTY,
    planAttentionBounce,
    planDockTransition,
    planIndicatorTransition
} from '../motion.js';

const FULL_DURATION = 200;
let assertions = 0;

function equal(actual, expected, message) {
    assert.equal(actual, expected, message);
    assertions++;
}

function deepEqual(actual, expected, message) {
    assert.deepEqual(actual, expected, message);
    assertions++;
}

class FakeClock {
    constructor() {
        this.now = 0;
        this._nextId = 1;
        this._timers = new Map();
        this._cancelled = new Map();
    }

    schedule(delay, callback) {
        const id = this._nextId++;
        this._timers.set(id, {
            id,
            due: this.now + delay,
            callback,
        });
        return id;
    }

    cancel(id) {
        const timer = this._timers.get(id);
        if (timer) {
            this._cancelled.set(id, timer.callback);
            this._timers.delete(id);
        }
    }

    advance(duration) {
        const targetTime = this.now + duration;

        while (true) {
            const nextTimer = [...this._timers.values()]
                .filter(timer => timer.due <= targetTime)
                .sort((first, second) =>
                    first.due - second.due || first.id - second.id)[0];
            if (!nextTimer)
                break;

            this._timers.delete(nextTimer.id);
            this.now = nextTimer.due;
            nextTimer.callback();
        }

        this.now = targetTime;
    }

    fireCancelled(id) {
        this._cancelled.get(id)?.();
    }
}

function createHarness({
    initialState = DockMotionState.HIDDEN,
    initialProgress = DockMotionTarget.HIDDEN,
    scheduleError = null,
    cancelError = null,
    stopError = null,
} = {}) {
    const clock = new FakeClock();
    const transitions = [];
    const cancelledTimers = [];
    const stateChanges = [];
    const startEffects = [];
    const terminalEffects = [];
    let progress = initialProgress;
    let activeTransition = null;
    let stopCount = 0;

    const controller = new DockMotionController({
        initialState,
        getProgress: () => progress,
        hasActiveTransition: () => activeTransition !== null,
        startTransition: (plan, onComplete) => {
            const transition = {plan, onComplete};
            transitions.push(transition);
            activeTransition = transition;

            if (plan.completeImmediately) {
                progress = plan.targetProgress;
                activeTransition = null;
                onComplete();
            }
        },
        stopTransition: () => {
            activeTransition = null;
            stopCount++;
            if (stopError)
                throw stopError;
        },
        scheduleDelay: (delay, callback) => {
            if (scheduleError)
                throw scheduleError;
            return clock.schedule(delay, callback);
        },
        cancelDelay: id => {
            cancelledTimers.push(id);
            if (cancelError)
                throw cancelError;
            clock.cancel(id);
        },
        onStateChanged: state => stateChanges.push(state),
        onTransitionStart: plan => startEffects.push(plan.targetProgress),
        onTransitionComplete: plan => terminalEffects.push(plan.targetProgress),
    });

    return {
        controller,
        clock,
        transitions,
        cancelledTimers,
        stateChanges,
        startEffects,
        terminalEffects,
        get progress() {
            return progress;
        },
        set progress(value) {
            progress = value;
        },
        get stopCount() {
            return stopCount;
        },
        complete(index) {
            const transition = transitions[index];
            if (activeTransition === transition) {
                progress = transition.plan.targetProgress;
                activeTransition = null;
            }
            transition.onComplete();
        },
        invokeCompletion(index) {
            transitions[index].onComplete();
        },
    };
}

for (const [progress, expectedDuration] of [
    [0.1, 20],
    [0.5, 100],
    [0.9, 180],
]) {
    const reverseToHidden = planDockTransition({
        currentProgress: progress,
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
    });
    equal(reverseToHidden.duration, expectedDuration);

    const reverseToShown = planDockTransition({
        currentProgress: 1 - progress,
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    equal(reverseToShown.duration, expectedDuration);
}

const reducedMotion = planDockTransition({
    currentProgress: 0.5,
    targetProgress: DockMotionTarget.SHOWN,
    fullDuration: FULL_DURATION,
    animationsEnabled: false,
});
equal(reducedMotion.duration, 0);
equal(reducedMotion.completeImmediately, true);

const zeroDuration = planDockTransition({
    currentProgress: 0.5,
    targetProgress: DockMotionTarget.HIDDEN,
    fullDuration: 0,
});
equal(zeroDuration.duration, 0);
equal(zeroDuration.completeImmediately, true);

const showing = planDockTransition({
    currentProgress: 0.5,
    targetProgress: DockMotionTarget.SHOWN,
    fullDuration: FULL_DURATION,
});
equal(showing.activeState, DockMotionState.SHOWING);
equal(showing.completedState, DockMotionState.SHOWN);
equal(showing.completeImmediately, false);

const hiding = planDockTransition({
    currentProgress: 0.5,
    targetProgress: DockMotionTarget.HIDDEN,
    fullDuration: FULL_DURATION,
});
equal(hiding.activeState, DockMotionState.HIDING);
equal(hiding.completedState, DockMotionState.HIDDEN);

{
    const harness = createHarness();
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.progress = 0.5;
    const result = harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });

    equal(result, DockMotionRequestResult.DELAYED);
    equal(harness.controller.state, DockMotionState.SHOWING);
    equal(harness.transitions.length, 1,
        'a hide grace period must not replace the active reveal');

    harness.clock.advance(100);
    harness.progress = 0.8;
    harness.clock.advance(100);

    equal(harness.transitions.length, 2);
    equal(harness.transitions[1].plan.targetProgress, DockMotionTarget.HIDDEN);
    equal(harness.transitions[1].plan.duration, 160,
        'the delayed leg must use progress sampled when its timer fires');
    equal(harness.controller.state, DockMotionState.HIDING);
}

{
    const harness = createHarness();
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.progress = 0.4;
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });
    const result = harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });

    equal(result, DockMotionRequestResult.DEDUPLICATED);
    equal(harness.controller.hasPendingHide, false);
    deepEqual(harness.cancelledTimers, [1]);
    harness.clock.advance(200);
    harness.clock.fireCancelled(1);
    equal(harness.transitions.length, 1,
        're-entry and a stale timer callback must not start a hide');
    equal(harness.controller.state, DockMotionState.SHOWING);
}

{
    const harness = createHarness();
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.progress = 0.6;
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });
    const result = harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 0,
    });

    equal(result, DockMotionRequestResult.STARTED);
    equal(harness.controller.hasPendingHide, false);
    equal(harness.transitions.length, 2);
    equal(harness.transitions[1].plan.duration, 120);
    equal(harness.controller.state, DockMotionState.HIDING);
    harness.clock.fireCancelled(1);
    equal(harness.transitions.length, 2,
        'a superseded delayed callback must be generation-guarded');
}

{
    const harness = createHarness();
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.progress = 0.4;
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
    });

    harness.invokeCompletion(0);
    equal(harness.controller.state, DockMotionState.HIDING);
    deepEqual(harness.terminalEffects, [],
        'a stale transition completion must not run terminal effects');

    harness.complete(1);
    equal(harness.controller.state, DockMotionState.HIDDEN);
    deepEqual(harness.terminalEffects, [DockMotionTarget.HIDDEN]);
}

{
    const harness = createHarness();
    const first = harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    const duplicate = harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });

    equal(first, DockMotionRequestResult.STARTED);
    equal(duplicate, DockMotionRequestResult.DEDUPLICATED);
    equal(harness.transitions.length, 1);
    deepEqual(harness.startEffects, [DockMotionTarget.SHOWN]);
}

{
    const harness = createHarness({initialProgress: 0.25});
    const result = harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
        animationsEnabled: false,
    });

    equal(result, DockMotionRequestResult.STARTED);
    equal(harness.transitions[0].plan.duration, 0);
    equal(harness.controller.state, DockMotionState.SHOWN,
        'synchronous completion must leave the terminal state installed');
    equal(harness.controller.targetProgress, null);
    deepEqual(harness.startEffects, [DockMotionTarget.SHOWN]);
    deepEqual(harness.terminalEffects, [DockMotionTarget.SHOWN]);

    const duplicate = harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    equal(duplicate, DockMotionRequestResult.DEDUPLICATED);
    equal(harness.transitions.length, 1);
}

{
    const harness = createHarness({
        initialState: DockMotionState.SHOWN,
        initialProgress: DockMotionTarget.SHOWN,
    });
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });
    harness.controller.cancel();
    harness.clock.fireCancelled(1);

    equal(harness.stopCount, 1);
    equal(harness.controller.hasPendingHide, false);
    equal(harness.transitions.length, 0);
}

{
    const scheduleError = new Error('delay scheduling failed');
    const harness = createHarness({
        initialState: DockMotionState.SHOWN,
        initialProgress: DockMotionTarget.SHOWN,
        scheduleError,
    });

    assert.throws(() => harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    }), error => error === scheduleError);
    assertions++;
    equal(harness.controller.hasPendingHide, false,
        'a scheduling failure must roll back pending ownership');
}

{
    const cancelError = new Error('delay cancellation failed');
    const harness = createHarness({cancelError});
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.progress = 0.5;
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });

    assert.throws(() => harness.controller.cancel(), error => error === cancelError);
    assertions++;
    equal(harness.controller.hasPendingHide, false);
    equal(harness.stopCount, 1,
        'an active transition must still be stopped after delay cancellation fails');
    harness.clock.advance(200);
    equal(harness.transitions.length, 1,
        'a timer left by failed cancellation must remain generation-inert');
}

{
    const cancelError = new Error('delay cancellation failed');
    const stopError = new Error('transition cancellation failed');
    const harness = createHarness({cancelError, stopError});
    harness.controller.request({
        targetProgress: DockMotionTarget.SHOWN,
        fullDuration: FULL_DURATION,
    });
    harness.controller.request({
        targetProgress: DockMotionTarget.HIDDEN,
        fullDuration: FULL_DURATION,
        delay: 200,
    });

    assert.throws(() => harness.controller.cancel(), error =>
        error instanceof AggregateError &&
        error.errors[0] === cancelError &&
        error.errors[1] === stopError);
    assertions++;
    equal(harness.stopCount, 1,
        'both cancellation resources must be attempted');
}

{
    const plan = (wasVisible, running) =>
        planIndicatorTransition({wasVisible, running});

    assert.equal(plan(false, true), IndicatorTransition.REVEAL);
    assertions++;

    // Stopping is a HIDE -- instant, not a fade. St.DrawingArea clears its surface on
    // every invalidation whether or not the handler draws -- measured, with the
    // draw suppressed and the actor pinned opaque, the dot still vanished -- so
    // there is nothing left to fade out of. If someone adds a CONCEAL here
    // later, this is the assertion that should stop them.
    assert.equal(plan(true, false), IndicatorTransition.HIDE);
    assertions++;

    // update() also runs for colour and theme changes, so a same-state update
    // must not restart the fade.
    assert.equal(plan(true, true), IndicatorTransition.REPAINT);
    assertions++;
    assert.equal(plan(false, false), IndicatorTransition.REPAINT);
    assertions++;

    // The flag starts undefined on an indicator built before its area exists,
    // so the comparison must be loose about falsiness.
    assert.equal(plan(undefined, true), IndicatorTransition.REVEAL);
    assertions++;
    assert.equal(plan(undefined, false), IndicatorTransition.REPAINT);
    assertions++;

    // REPAINT must stay distinct from HIDE: the caller relies on it to leave
    // the opacity and any running transition alone, so a same-state update
    // cannot cut a reveal short.
    assert.notEqual(IndicatorTransition.REPAINT, IndicatorTransition.HIDE);
    assertions++;
}

{
    // Rests for five sixths of the cycle. This is the whole difference between
    // an icon asking for attention every few seconds and one that vibrates
    // continuously, so it is asserted rather than left to the shape.
    assert.equal(planAttentionBounce(0), 0);
    assertions++;
    assert.equal(planAttentionBounce(ATTENTION_BOUNCE_DUTY), 0);
    assertions++;
    for (const p of [0.2, 0.5, 0.9, 1]) {
        assert.equal(planAttentionBounce(p), 0,
            `progress ${p} is past the duty cycle and must be at rest`);
        assertions++;
    }

    // Two hops, the second clearly smaller: one hop reads as a twitch, and
    // equal hops read as a vibration.
    const first = planAttentionBounce(ATTENTION_BOUNCE_DUTY * 0.25);
    const trough = planAttentionBounce(ATTENTION_BOUNCE_DUTY * 0.5);
    const second = planAttentionBounce(ATTENTION_BOUNCE_DUTY * 0.75);
    assert.ok(first > 0.5, `first hop should be tall, got ${first}`);
    assertions++;
    assert.ok(trough < 0.05, `hops must return to the ground, got ${trough}`);
    assertions++;
    assert.ok(second > 0.1 && second < first / 2,
        `second hop should be a fraction of the first, got ${second} vs ${first}`);
    assertions++;

    // Never leaves the icon displaced, and never inverts.
    for (let i = 0; i <= 100; i++) {
        const v = planAttentionBounce(i / 100);
        assert.ok(v >= 0 && v <= 1, `bounce out of range at ${i / 100}: ${v}`);
    }
    assertions++;

    assert.equal(planAttentionBounce(NaN), 0);
    assertions++;
    assert.equal(planAttentionBounce(-1), 0);
    assertions++;
}

console.log(`motion: ${assertions} assertions passed`);
