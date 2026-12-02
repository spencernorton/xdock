// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// @ts-check

import {
    createSpring,
    isSpringSettled,
    snapSpring,
    stepSpring,
} from './stripSprings.js';
import {
    computeStripLayout,
    resolveDropIndex,
} from './stripLayout.js';

/**
 * Single reactive state store & pluggable slot registry for the dock strip.
 *
 * Owns:
 * - Ordered typed slots (`app`, `separator`, `location`, `custom` via providers)
 *   with continuous spring `presence` (enter/exit)
 * - Discriminated-union drag state machine (`idle | dragging | landing | settling`)
 *   with a virtual `dropGap` spring (zero fake placeholder actors)
 * - Magnification pointer + influence springs + freeze/hold tokens
 *
 * 100% pure ESM with zero GNOME Shell/Clutter dependencies.
 */

export const SlotKind = Object.freeze({
    APP: 'app',
    SEPARATOR: 'separator',
    LOCATION: 'location',
    CUSTOM: 'custom',
});

/**
 * @typedef {import('./stripSprings.js').SpringState} SpringState
 * @typedef {import('./stripLayout.js').StripLayoutResult} StripLayoutResult
 */

/**
 * @typedef {object} StripSlotDescriptor
 * @property {string} id stable unique key
 * @property {string} kind one of SlotKind
 * @property {boolean} [favorite] whether in reorderable favorites zone
 * @property {boolean} [magnifiable] whether slot magnifies on hover
 * @property {number} restSize resting axis size in px
 * @property {number} [marginStart] non-scaling start margin in px
 * @property {number} [marginEnd] non-scaling end margin in px
 * @property {unknown} [meta] caller payload (e.g. app/actor metadata)
 */

/**
 * @typedef {object} StripSlot
 * @property {string} id
 * @property {string} kind
 * @property {boolean} favorite
 * @property {boolean} magnifiable
 * @property {number} restSize
 * @property {number} marginStart
 * @property {number} marginEnd
 * @property {SpringState} presence
 * @property {boolean} removing
 * @property {unknown} meta
 */

/**
 * @typedef {{kind: 'idle'}
 *   | {kind: 'dragging', appId: string, sourceFavIndex: number, isExternal: boolean, hoverIndex: number}
 *   | {kind: 'landing', appId: string, targetFavIndex: number}
 *   | {kind: 'settling'}} DragState
 */

/**
 * @typedef {object} SlotProvider
 * @property {string} id provider id
 * @property {'before-favorites'|'after-favorites'|'end'} [section] insertion zone
 * @property {() => StripSlotDescriptor[]} getSlots returns current slot descriptors
 */

const PRESENCE_EPSILON_POS = 0.002;
const PRESENCE_EPSILON_VEL = 0.02;
const GAP_EPSILON_POS = 0.5;
const GAP_EPSILON_VEL = 10.0;
const POINTER_EPSILON_POS = 0.125;
const POINTER_EPSILON_VEL = 0.5;
const INFLUENCE_EPSILON_POS = 0.001;
const INFLUENCE_EPSILON_VEL = 0.01;

export class StripStore {
    constructor() {
        /** @type {StripSlot[]} */
        this.slots = [];
        /** @type {Map<string, StripSlot>} */
        this._byId = new Map();
        /** @type {SlotProvider[]} */
        this._providers = [];

        /** @type {DragState} */
        this.drag = {kind: 'idle'};
        /** @type {number} */
        this.dropGapIndex = -1;
        /** @type {SpringState} */
        this.dropGapWidth = createSpring(0);
        /** @type {number} */
        this._dropGapTargetWidth = 0;

        /** @type {boolean} */
        this.pointerInside = false;
        /** @type {number} */
        this.pointerTargetAxis = NaN;
        /** @type {SpringState} */
        this.pointerAxis = createSpring(NaN);
        /** @type {SpringState} */
        this.influence = createSpring(0);

        /** @type {Set<unknown>} */
        this.holds = new Set();
        /** @type {string | null} */
        this._landingAppId = null;
    }

    /**
     * Register an extensible slot provider (e.g. folders, widgets, locations).
     *
     * @param {SlotProvider} provider slot provider descriptor
     */
    registerSlotProvider(provider) {
        this.unregisterSlotProvider(provider.id);
        this._providers.push(provider);
    }

    /**
     * Remove a previously registered slot provider.
     *
     * @param {string} providerId provider identifier
     */
    unregisterSlotProvider(providerId) {
        const idx = this._providers.findIndex(p => p.id === providerId);
        if (idx >= 0)
            this._providers.splice(idx, 1);
    }

    /**
     * Collect descriptors from registered providers for a section.
     *
     * @param {'before-favorites'|'after-favorites'|'end'} section section key
     * @returns {StripSlotDescriptor[]}
     */
    getProviderSlots(section) {
        const result = [];
        for (const provider of this._providers) {
            if ((provider.section ?? 'end') === section)
                result.push(...provider.getSlots());
        }
        return result;
    }

    /**
     * Reconcile the strip's ordered slots against `desiredDescriptors`.
     *
     * Existing slots keep their spring state (no flicker). New slots either
     * start at presence 0 (springing in) or presence 1 (instant, or when
     * consuming the active virtual drop gap on a landing drop!). Removed slots
     * either spring out (`removing = true`) or prune immediately.
     *
     * @param {StripSlotDescriptor[]} desiredDescriptors target ordered slots
     * @param {object} [options] reconcile options
     * @param {boolean} [options.animate] whether additions/removals animate
     * @returns {{added: StripSlot[], removing: StripSlot[], pruned: StripSlot[]}}
     */
    reconcileSlots(desiredDescriptors, {animate = true} = {}) {
        const desiredIds = new Set(desiredDescriptors.map(d => d.id));
        /** @type {StripSlot[]} */
        const added = [];
        /** @type {StripSlot[]} */
        const removing = [];
        /** @type {StripSlot[]} */
        const pruned = [];

        // Track currently existing slots that are leaving.
        /** @type {Map<string, StripSlot[]>} */
        const exitingAfterSlot = new Map();
        /** @type {string | null} */
        let lastSurvivingId = null;

        for (const slot of this.slots) {
            if (desiredIds.has(slot.id)) {
                lastSurvivingId = slot.id;
                continue;
            }
            const isLandingMove = this._landingAppId !== null &&
                slot.id === `app:${this._landingAppId}`;
            if (!animate || isLandingMove || slot.kind === SlotKind.SEPARATOR ||
                slot.presence.value <= PRESENCE_EPSILON_POS) {
                this._byId.delete(slot.id);
                pruned.push(slot);
            } else {
                slot.removing = true;
                slot.presence.target = 0;
                removing.push(slot);
                const bucketKey = lastSurvivingId ?? '';
                const list = exitingAfterSlot.get(bucketKey) ?? [];
                list.push(slot);
                exitingAfterSlot.set(bucketKey, list);
            }
        }

        /** @type {StripSlot[]} */
        const nextSlots = [];
        const leadingExiting = exitingAfterSlot.get('') ?? [];
        nextSlots.push(...leadingExiting);

        let consumedLandingGap = false;

        for (const desc of desiredDescriptors) {
            let slot = this._byId.get(desc.id);
            const isLanding = this._landingAppId !== null &&
                desc.id === `app:${this._landingAppId}`;

            if (slot) {
                slot.kind = desc.kind;
                slot.favorite = Boolean(desc.favorite);
                slot.magnifiable = desc.magnifiable ?? (desc.kind !== SlotKind.SEPARATOR);
                slot.restSize = desc.restSize;
                slot.marginStart = desc.marginStart ?? 0;
                slot.marginEnd = desc.marginEnd ?? 0;
                slot.meta = desc.meta;
                slot.removing = false;
                if (!animate || isLanding)
                    snapSpring(slot.presence, 1);
                else
                    slot.presence.target = 1;
            } else {
                const startPresence = !animate || isLanding ||
                    desc.kind === SlotKind.SEPARATOR ? 1 : 0;
                const created = {
                    id: desc.id,
                    kind: desc.kind,
                    favorite: Boolean(desc.favorite),
                    magnifiable: desc.magnifiable ?? (desc.kind !== SlotKind.SEPARATOR),
                    restSize: desc.restSize,
                    marginStart: desc.marginStart ?? 0,
                    marginEnd: desc.marginEnd ?? 0,
                    presence: createSpring(startPresence),
                    removing: false,
                    meta: desc.meta,
                };
                if (startPresence < 1)
                    created.presence.target = 1;
                slot = created;
                this._byId.set(created.id, created);
                added.push(created);
            }

            if (isLanding && this.dropGapIndex >= 0)
                consumedLandingGap = true;

            nextSlots.push(slot);
            const trailing = exitingAfterSlot.get(desc.id);
            if (trailing)
                nextSlots.push(...trailing);
        }

        // Atomic handoff: once the landing slot enters the strip at full
        // presence, collapse the virtual gap in the exact same frame so total
        // strip width stays completely continuous (0 px jump, 0 bulge).
        if (consumedLandingGap) {
            this.dropGapIndex = -1;
            this._dropGapTargetWidth = 0;
            snapSpring(this.dropGapWidth, 0);
        }

        this.slots = nextSlots;
        return {added, removing, pruned};
    }

    /**
     * Update resting sizes of all active slots (e.g. after icon-size change).
     *
     * @param {(slot: StripSlot) => (number | {
     *   restSize: number, marginStart?: number, marginEnd?: number
     * })} sizeForSlot size resolver
     */
    updateSlotSizes(sizeForSlot) {
        for (const slot of this.slots) {
            const measured = sizeForSlot(slot);
            if (typeof measured === 'number') {
                if (Number.isFinite(measured) && measured > 0)
                    slot.restSize = measured;
            } else if (measured && Number.isFinite(measured.restSize) && measured.restSize > 0) {
                slot.restSize = measured.restSize;
                slot.marginStart = measured.marginStart ?? 0;
                slot.marginEnd = measured.marginEnd ?? 0;
            }
        }
    }

    /**
     * Enter dragging state and freeze magnification cleanly at rest.
     *
     * @param {object} params drag-begin metadata
     * @param {string} params.appId dragged app id
     * @param {number} [params.sourceFavIndex] favorite index if already pinned (-1 if external)
     * @param {boolean} [params.isExternal] true if dragged from launcher/overview
     */
    beginDrag({appId, sourceFavIndex = -1, isExternal = true}) {
        this._landingAppId = null;
        this.drag = {
            kind: 'dragging',
            appId,
            sourceFavIndex,
            isExternal,
            hoverIndex: -1,
        };
        this.holds.add('drag');
        this.resetMagnify();
    }

    /**
     * Update hover position during a drag over the strip.
     *
     * @param {object} params drag hover geometry
     * @param {number} params.pointerAxis pointer coordinate relative to strip start
     * @param {number} params.spacing CSS slot spacing
     * @param {boolean} params.rtl horizontal RTL flag
     * @param {number} params.gapWidth target gap width in px (typically slot width)
     * @param {boolean} [params.animate] whether gap eases or snaps
     * @returns {number} resolved logical insertion index, or -1 if no drop slot
     */
    updateDragHover({pointerAxis, spacing, rtl, gapWidth, animate = true}) {
        if (this.drag.kind !== 'dragging')
            return -1;

        const nextIndex = resolveDropIndex({
            slots: this.slots,
            pointerAxis,
            spacing,
            rtl,
            draggedFavIndex: this.drag.sourceFavIndex,
            dropGapIndex: this.dropGapIndex,
            dropGapWidth: this.dropGapWidth.value,
        });

        this.drag.hoverIndex = nextIndex;
        if (nextIndex >= 0) {
            const movedIndex = this.dropGapIndex >= 0 && this.dropGapIndex !== nextIndex;
            this.dropGapIndex = nextIndex;
            this._dropGapTargetWidth = gapWidth;
            // Moving an already-open gap to a new slot preserves open width;
            // first entry springs smoothly from 0 -> gapWidth.
            if (!animate || movedIndex)
                snapSpring(this.dropGapWidth, gapWidth);
            else
                this.dropGapWidth.target = gapWidth;
        } else {
            this._dropGapTargetWidth = 0;
            if (!animate) {
                this.dropGapIndex = -1;
                snapSpring(this.dropGapWidth, 0);
            } else {
                this.dropGapWidth.target = 0;
            }
        }
        return nextIndex;
    }

    /**
     * Clear drag hover when pointer leaves the dock during a drag.
     *
     * @param {boolean} [animate] whether to spring the gap shut
     */
    clearDragHover(animate = true) {
        if (this.drag.kind === 'dragging')
            this.drag.hoverIndex = -1;
        this._dropGapTargetWidth = 0;
        if (!animate) {
            this.dropGapIndex = -1;
            snapSpring(this.dropGapWidth, 0);
        } else {
            this.dropGapWidth.target = 0;
        }
    }

    /**
     * Commit a drop at the current virtual gap index, transitioning to
     * `landing` so the incoming favorite consumes the gap atomically on
     * reconcile.
     *
     * @param {string} appId dropped app id
     * @returns {{accepted: boolean, insertIndex: number}}
     */
    commitDrop(appId) {
        if (this.drag.kind !== 'dragging' || this.drag.hoverIndex < 0)
            return {accepted: false, insertIndex: -1};

        const insertIndex = this.drag.hoverIndex;
        this._landingAppId = appId;
        this.holds.add('landing');
        this.drag = {
            kind: 'landing',
            appId,
            targetFavIndex: insertIndex,
        };
        return {accepted: true, insertIndex};
    }

    /**
     * Mark the landing drop animation complete and release landing hold.
     */
    finishLanding() {
        this._landingAppId = null;
        this.holds.delete('landing');
        if (this.drag.kind === 'landing')
            this.drag = {kind: 'idle'};
        // Safety: ensure no stale virtual gap survives if favorites didn't change.
        if (this.dropGapIndex >= 0) {
            this.dropGapIndex = -1;
            this._dropGapTargetWidth = 0;
            snapSpring(this.dropGapWidth, 0);
        }
    }

    /**
     * End or cancel a drag gesture. If no drop was committed, smoothly close
     * any open virtual gap via `settling` before releasing `'drag'` hold.
     *
     * @param {object} [options] end options
     * @param {boolean} [options.cancelled] true if drag was cancelled
     * @param {boolean} [options.animate] whether remaining gap closes smoothly
     */
    endDrag({cancelled = false, animate = true} = {}) {
        if (this.drag.kind === 'landing' && !cancelled) {
            this.holds.delete('drag');
            return;
        }

        this._landingAppId = null;
        this.holds.delete('landing');
        this._dropGapTargetWidth = 0;
        if (!animate || this.dropGapWidth.value <= GAP_EPSILON_POS) {
            this.dropGapIndex = -1;
            snapSpring(this.dropGapWidth, 0);
            this.drag = {kind: 'idle'};
            this.holds.delete('drag');
        } else {
            this.dropGapWidth.target = 0;
            this.drag = {kind: 'settling'};
            // Keep 'drag' hold until virtual gap finishes closing so
            // magnification cannot race a closing gap.
        }
    }

    /**
     * Hold magnification at its current state (open popup menu, launcher, etc.).
     *
     * @param {unknown} reason hold token
     */
    holdMagnify(reason) {
        this.holds.add(reason);
    }

    /**
     * Release a magnification hold token.
     *
     * @param {unknown} reason hold token
     * @returns {boolean} true if all holds are now released
     */
    releaseMagnify(reason) {
        this.holds.delete(reason);
        return this.holds.size === 0;
    }

    /**
     * Update pointer target along the strip axis.
     *
     * @param {boolean} inside whether pointer is inside dock hover region
     * @param {number} [axis] pointer coordinate relative to resting strip start
     */
    setPointer(inside, axis = NaN) {
        this.pointerInside = Boolean(inside);
        if (this.pointerInside && Number.isFinite(axis)) {
            this.pointerTargetAxis = axis;
            if (!Number.isFinite(this.pointerAxis.value) || this.influence.value === 0)
                snapSpring(this.pointerAxis, axis);
        }
    }

    /**
     * Reset magnification immediately to rest.
     */
    resetMagnify() {
        this.pointerInside = false;
        this.pointerTargetAxis = NaN;
        snapSpring(this.pointerAxis, NaN);
        snapSpring(this.influence, 0);
    }

    /**
     * Advance all active springs by `dtMs` and prune fully exited slots.
     *
     * Returns `{active, pruned}`: `active` is `false` once every spring has
     * settled (so the compositor frame clock can stop cleanly for 0 idle frames).
     *
     * @param {object} params frame step parameters
     * @param {number} params.dtMs frame delta in milliseconds
     * @param {number} [params.magnifyDurationMs] magnification spring duration (<= 0 snaps)
     * @param {number} [params.slotDurationMs] enter/exit & gap spring duration (<= 0 snaps)
     * @returns {{active: boolean, pruned: StripSlot[]}}
     */
    step({dtMs, magnifyDurationMs = 125, slotDurationMs = 200}) {
        let active = false;
        /** @type {StripSlot[]} */
        const pruned = [];

        // 1. Slot enter/exit presence springs.
        for (let i = this.slots.length - 1; i >= 0; i--) {
            const slot = this.slots[i];
            const target = slot.removing ? 0 : 1;
            const moving = stepSpring(
                slot.presence, target, slotDurationMs, dtMs,
                PRESENCE_EPSILON_POS, PRESENCE_EPSILON_VEL
            );
            if (moving) {
                active = true;
            } else if (slot.removing && slot.presence.value <= PRESENCE_EPSILON_POS) {
                this.slots.splice(i, 1);
                this._byId.delete(slot.id);
                pruned.push(slot);
            }
        }

        // 2. Virtual drop-gap spring (slightly tighter settling constant so the
        // gap closes cleanly within the nominal slotDurationMs budget).
        if (this.dropGapIndex >= 0 || this.dropGapWidth.value > 0) {
            const gapDurationMs = slotDurationMs > 0 ? slotDurationMs * 0.72 : 0;
            const gapMoving = stepSpring(
                this.dropGapWidth, this._dropGapTargetWidth, gapDurationMs, dtMs,
                GAP_EPSILON_POS, GAP_EPSILON_VEL
            );
            if (gapMoving) {
                active = true;
            } else if (this._dropGapTargetWidth === 0) {
                this.dropGapIndex = -1;
                snapSpring(this.dropGapWidth, 0);
                if (this.drag.kind === 'settling') {
                    this.drag = {kind: 'idle'};
                    this.holds.delete('drag');
                }
            }
        }

        // 3. Magnification influence & pointer springs (paused while held).
        if (this.holds.size === 0) {
            const targetInfluence = this.pointerInside ? 1 : 0;
            const infMoving = stepSpring(
                this.influence, targetInfluence, magnifyDurationMs, dtMs,
                INFLUENCE_EPSILON_POS, INFLUENCE_EPSILON_VEL
            );
            if (infMoving)
                active = true;

            if (this.pointerInside && Number.isFinite(this.pointerTargetAxis)) {
                const ptrMoving = stepSpring(
                    this.pointerAxis, this.pointerTargetAxis, magnifyDurationMs, dtMs,
                    POINTER_EPSILON_POS, POINTER_EPSILON_VEL
                );
                if (ptrMoving)
                    active = true;
            } else if (this.influence.value === 0) {
                snapSpring(this.pointerAxis, NaN);
            }
        }

        return {active, pruned};
    }

    /**
     * Check whether any spring currently needs another frame tick.
     *
     * @returns {boolean}
     */
    needsFrame() {
        for (const slot of this.slots) {
            const target = slot.removing ? 0 : 1;
            if (!isSpringSettled(slot.presence, target, PRESENCE_EPSILON_POS, PRESENCE_EPSILON_VEL))
                return true;
        }
        if ((this.dropGapIndex >= 0 || this.dropGapWidth.value > 0) &&
            !isSpringSettled(this.dropGapWidth, this._dropGapTargetWidth, GAP_EPSILON_POS, GAP_EPSILON_VEL))
            return true;
        if (this.holds.size === 0) {
            const targetInf = this.pointerInside ? 1 : 0;
            if (!isSpringSettled(this.influence, targetInf, INFLUENCE_EPSILON_POS, INFLUENCE_EPSILON_VEL))
                return true;
            if (this.pointerInside && Number.isFinite(this.pointerTargetAxis) &&
                !isSpringSettled(this.pointerAxis, this.pointerTargetAxis,
                    POINTER_EPSILON_POS, POINTER_EPSILON_VEL))
                return true;
        }
        return false;
    }

    /**
     * Compute the current closed-form 1D layout snapshot from store state.
     *
     * @param {object} config layout options
     * @param {number} [config.spacing] CSS inter-item spacing
     * @param {boolean} [config.rtl] horizontal RTL flag
     * @param {number} [config.anchor] growth anchor in [0, 1]
     * @param {number} [config.maxTotal] max total length along axis
     * @param {boolean} [config.magnifyEnabled] whether magnification is enabled
     * @param {number} [config.maxScale] max magnification scale
     * @param {number} [config.rangeFactor] magnification reach factor
     * @param {number} [config.pitch] explicit pitch override
     * @returns {StripLayoutResult}
     */
    computeLayout({
        spacing = 0,
        rtl = false,
        anchor = 0.5,
        maxTotal = Infinity,
        magnifyEnabled = false,
        maxScale = 1,
        rangeFactor = 2.5,
        pitch = 0,
    } = {}) {
        return computeStripLayout({
            slots: this.slots,
            spacing,
            rtl,
            anchor,
            maxTotal,
            pointer: {
                axis: this.pointerAxis.value,
                influence: this.influence.value,
            },
            magnify: {
                enabled: magnifyEnabled,
                maxScale,
                rangeFactor,
                pitch,
            },
            dropGap: {
                index: this.dropGapIndex,
                width: this.dropGapWidth.value,
            },
        });
    }
}
