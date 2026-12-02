import {Clutter, GObject, St} from './dependencies/gi.js';
import {Main} from './dependencies/shell/ui.js';
import {AnimationUtils} from './dependencies/shell/misc.js';

import {Utils} from './imports.js';
import {animationsEnabled} from './animationSettings.js';
import {planDropArcFrame} from './iconMotion.js';

const DROP_DURATION = 250;

// Shell's DND searches with PickMode.ALL. Exclude the whole subtree so even
// a second drag can pick through a settling icon.
const DropLayer = GObject.registerClass(
class DropLayer extends Clutter.Actor {
    vfunc_pick() {}
});

export class IconDropAnimation {
    #layer = null;
    #layerDestroyId = 0;
    #timeline = null;
    #dockIcon = null;
    #onStopped = null;

    start(actor, getDestination, {drawer = false, onStopped = null} = {}) {
        this.cancel();
        if (!animationsEnabled() || actor?.get_parent() !== Main.uiGroup)
            return false;

        const duration = Math.round(AnimationUtils.adjustAnimationTime(DROP_DURATION));
        const [width, height] = actor.get_size();
        const paintedWidth = width * actor.scale_x;
        if (duration <= 0 || paintedWidth <= 0 || height <= 0)
            return false;

        // Motion and release can arrive together before Clutter reallocates
        // the drag sprite. Use its current position and pivot directly.
        const [actorX, actorY] = actor.get_position();
        const [pivotX, pivotY] = actor.get_pivot_point();
        const startX = actorX + actor.translation_x + width * (pivotX + (0.5 - pivotX) * actor.scale_x);
        const startY = actorY + actor.translation_y + height * (pivotY + (0.5 - pivotY) * actor.scale_y);
        const side = Utils.getPosition();
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const layer = new DropLayer({name: 'xdock-icon-drop', x: startX, y: startY});
        const timeline = new Clutter.Timeline({actor: layer, duration});
        this.#layer = layer;
        this.#timeline = timeline;
        this.#onStopped = onStopped;
        this.#layerDestroyId = layer.connect('destroy', () => {
            this.#layer = null;
            this.#layerDestroyId = 0;
            this.#finish();
        });

        // An accepting target can take ownership of the drag sprite. Giving
        // it a new parent lets Shell finish the gesture and release its grab
        // while the exact same image keeps moving.
        actor.remove_all_transitions();
        Main.uiGroup.add_child(layer);
        Main.uiGroup.remove_child(actor);
        layer.add_child(actor);
        actor.set_position(actorX - startX, actorY - startY);

        timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_CUBIC);
        timeline.connect('new-frame', () => {
            if (!animationsEnabled()) {
                this.cancel();
                return;
            }

            const destination = getDestination();
            // The dock's native favorites update and relayout may still be
            // queued. Keep the release pose until the actual slot is ready.
            if (!destination?.mapped || !destination.has_allocation())
                return;

            const {origin, size} = destination.get_transformed_extents();
            const frame = planDropArcFrame({
                progress: timeline.get_progress(),
                startX,
                startY,
                endX: origin.x + size.width / 2,
                endY: origin.y + size.height / 2,
                paintedWidth,
                destWidth: size.width,
                drawer,
                side,
                scaleFactor,
            });
            layer.set_translation(frame.tx, frame.ty, 0);
            layer.set_scale(frame.scale, frame.scale);

            // The drawer absorbs the thumbnail. On the dock, blend into the
            // real icon near the end and leave its running indicator alone.
            layer.opacity = frame.layerOpacity;
            if (!drawer)
                this.blendDockIcon(destination, frame.dockFade);
        });
        timeline.connect('completed', () => this.cancel());
        timeline.start();
        return true;
    }

    ensureDockIconHidden(icon) {
        if (this.#timeline && icon && this.#dockIcon?.actor !== icon)
            this.blendDockIcon(icon, 0);
    }

    blendDockIcon(icon, fade = 0) {
        if (this.#dockIcon?.actor !== icon) {
            this.#restoreDockIcon();
            const opacity = icon.opacity > 0 ? icon.opacity : 255;
            const destroyId = icon.connect('destroy', () => {
                this.#dockIcon = null;
            });
            this.#dockIcon = {actor: icon, opacity, destroyId};
        }
        icon.opacity = Math.round(this.#dockIcon.opacity * fade);
    }

    #restoreDockIcon() {
        if (!this.#dockIcon)
            return;

        const {actor, opacity, destroyId} = this.#dockIcon;
        this.#dockIcon = null;
        actor.disconnect(destroyId);
        actor.opacity = opacity;
    }

    #finish() {
        const timeline = this.#timeline;
        const onStopped = this.#onStopped;
        this.#timeline = null;
        this.#onStopped = null;
        timeline?.stop();
        this.#restoreDockIcon();
        onStopped?.();
    }

    cancel() {
        if (!this.#timeline && !this.#layer)
            return;

        const layer = this.#layer;
        if (layer) {
            if (this.#layerDestroyId) {
                layer.disconnect(this.#layerDestroyId);
                this.#layerDestroyId = 0;
            }
            this.#layer = null;
            layer.destroy();
        }
        this.#finish();
    }
}
