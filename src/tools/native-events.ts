import { Type } from 'typebox';

export const NATIVE_EVENTS_NOTE = 'Set use_native_events=true only rarely, when CDP input does not work (e.g. the site ignores or detects CDP-dispatched events): it sends real OS-level mouse/keyboard events and moves the real mouse and keyboard.';

export function useNativeEventsSchema() {
  return Type.Optional(Type.Boolean({
    default: false,
    description: 'Send real OS-level (native system) mouse/keyboard events through python-input-control instead of CDP. Use RARELY, only when CDP input does not work (e.g. the site ignores or detects CDP-dispatched events). Requires the user to enable Python input in the extension options; otherwise the call fails with E_NATIVE_INPUT_DISABLED. The tab is brought to the front and must stay active and visible while this runs. It moves the real mouse and keyboard.',
  }));
}
