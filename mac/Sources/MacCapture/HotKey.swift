// A global hotkey with Carbon's RegisterEventHotKey: works from any app and needs no Accessibility permission.
// Default ⌃⌥S (Chrome's extension uses ⌃⇧S, so the two never clash).
import Carbon.HIToolbox

final class HotKey {
  private var ref: EventHotKeyRef?
  private var handler: EventHandlerRef?
  private let action: () -> Void
  private(set) var registered = false

  init(keyCode: Int = kVK_ANSI_S, modifiers: Int = controlKey | optionKey, action: @escaping () -> Void) {
    self.action = action
    var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    let me = Unmanaged.passUnretained(self).toOpaque()
    InstallEventHandler(GetApplicationEventTarget(), { _, _, userData in
      guard let userData else { return OSStatus(eventNotHandledErr) }
      let hk = Unmanaged<HotKey>.fromOpaque(userData).takeUnretainedValue()
      DispatchQueue.main.async { hk.action() }
      return noErr
    }, 1, &spec, me, &handler)
    let id = EventHotKeyID(signature: OSType(0x4D434150), id: 1)   // "MCAP"
    registered = RegisterEventHotKey(UInt32(keyCode), UInt32(modifiers), id, GetApplicationEventTarget(), 0, &ref) == noErr
  }

  deinit {
    if let ref { UnregisterEventHotKey(ref) }
    if let handler { RemoveEventHandler(handler) }
  }
}
