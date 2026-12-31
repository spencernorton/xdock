// Consumes a Mutter ScreenCast virtual stream over PipeWire so Mutter creates
// and keeps the virtual monitor alive until this process exits.
import GLib from 'gi://GLib';
import Gst from 'gi://Gst';

Gst.init(null);

const [nodeId, width, height] = ARGV;
const pipeline = Gst.parse_launch(
    `pipewiresrc path=${nodeId} do-timestamp=true ! ` +
    `video/x-raw,width=${width},height=${height} ! fakesink sync=false`
);
const loop = GLib.MainLoop.new(null, false);
const bus = pipeline.get_bus();
bus.add_signal_watch();
bus.connect('message::error', () => loop.quit());
bus.connect('message::eos', () => loop.quit());
pipeline.set_state(Gst.State.PLAYING);
loop.run();
pipeline.set_state(Gst.State.NULL);
