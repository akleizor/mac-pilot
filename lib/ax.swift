// mac-ax: the Accessibility driver behind mac-ops. Each call is one short process:
// it reads the app's window fresh, resolves its target and acts, so no state is kept
// between calls. Presses, value sets and app-targeted key events leave the pointer,
// keyboard focus and front app alone. The Accessibility grant belongs to the app that
// launched it (the terminal or agent app).
import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit
import Vision

let KIND: [String: String] = [
  "AXButton": "CLICK", "AXCheckBox": "CLICK", "AXRadioButton": "CLICK", "AXPopUpButton": "CLICK",
  "AXMenuButton": "CLICK", "AXLink": "CLICK", "AXMenuItem": "CLICK", "AXDisclosureTriangle": "CLICK",
  "AXRow": "CLICK", "AXTextField": "TYPE_TEXT", "AXTextArea": "TYPE_TEXT", "AXComboBox": "TYPE_TEXT",
]
// 80 items / 1500 nodes hid most of a big Electron app; these reach its deep panels
let MAX_NODES = 40000, MAX_ITEMS = 250
let FIELDS = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXEnabled",
              "AXSelected", "AXPlaceholderValue", "AXChildren"]

struct Item: Codable {
  var ref: String, role: String, label: String, kind: String
  var value: String? = nil, state: String? = nil, selected: Bool? = nil
}
struct Dump: Codable { var app: String, window: String, items: [Item], context: [String], locked: Bool? = nil, others: [String]? = nil }

func fail(_ msg: String) -> Never { print(msg); exit(1) }

func clean(_ v: AnyObject?) -> String {
  guard let s = v as? String else { return "" }
  return s.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}

func element(_ v: AnyObject?) -> AXUIElement? {
  guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}

// One round trip for every field a node needs; a missing attribute comes back as an AXError value.
func attrs(_ el: AXUIElement) -> [String: AnyObject] {
  var out: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(el, FIELDS as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &out) == .success,
        let values = out as? [AnyObject] else { return [:] }
  var d: [String: AnyObject] = [:]
  for (name, v) in zip(FIELDS, values) {
    if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { continue }
    d[name] = v
  }
  return d
}

func children(_ el: AXUIElement) -> [AXUIElement] { (attr(el, "AXChildren") as? [AXUIElement]) ?? [] }

// text of descendants: the label of an unlabeled row or button
func innerText(_ el: AXUIElement, _ depth: Int) -> String {
  if depth > 4 { return "" }
  let parts = children(el).map { c -> String in
    clean(attr(c, "AXRole")) == "AXStaticText" ? clean(attr(c, "AXValue")) : innerText(c, depth + 1)
  }.filter { !$0.isEmpty }
  return String(parts.joined(separator: " ").prefix(80))
}

// exact name or bundle id only: a looser match once resolved "System Settings" to another app
func findApp(_ name: String) -> NSRunningApplication? {
  // a pid reaches a process that owns no app entry, such as the open panel service drawn inside System Settings
  if let pid = pid_t(name) { return NSRunningApplication(processIdentifier: pid) }
  return NSWorkspace.shared.runningApplications.first { $0.localizedName == name || $0.bundleIdentifier == name }
}

func appRoot(_ name: String) -> (NSRunningApplication, AXUIElement) {
  guard let app = findApp(name) else { fail("no running app named \(name)") }
  let root = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(root, 3)
  return (app, root)
}

// dialogs such as SecurityAgent's password prompt have no focused or main window.
// MAC_WINDOW=x,y,w,h picks the window with that frame instead (the agent's own browser window).
func window(_ root: AXUIElement) -> AXUIElement? {
  if let want = ProcessInfo.processInfo.environment["MAC_WINDOW"] {
    let n = want.split(separator: ",").compactMap { Double($0) }
    guard n.count == 4 else { fail("MAC_WINDOW is not x,y,w,h") }
    return ((attr(root, "AXWindows") as? [AXUIElement]) ?? []).first { w in
      guard let f = frame(w) else { return false }
      return abs(f.minX - n[0]) < 3 && abs(f.minY - n[1]) < 3 && abs(f.width - n[2]) < 3 && abs(f.height - n[3]) < 3
    }
  }
  // MAC_WINDOW_TITLE (mac --window TITLE): the window with that exact title, else the one title containing it
  if let want = ProcessInfo.processInfo.environment["MAC_WINDOW_TITLE"] {
    let all = (attr(root, "AXWindows") as? [AXUIElement]) ?? []
    if let w = all.first(where: { clean(attr($0, "AXTitle")) == want }) { return w }
    let hits = all.filter { clean(attr($0, "AXTitle")).lowercased().contains(want.lowercased()) }
    if hits.count == 1 { return hits[0] }
    fail(hits.isEmpty ? "no window titled \(want)" : "\(hits.count) windows match \(want)")
  }
  return element(attr(root, "AXFocusedWindow")) ?? element(attr(root, "AXMainWindow"))
    ?? (attr(root, "AXWindows") as? [AXUIElement])?.first
}

// windows: the focused or main window first, then the app's other windows (a prompt or panel)
func windows(_ root: AXUIElement) -> [AXUIElement] {
  guard let first = window(root) else { return [] }
  return [first] + ((attr(root, "AXWindows") as? [AXUIElement]) ?? []).filter { !CFEqual($0, first) }
}

func read(_ name: String, window pick: AXUIElement? = nil) -> (NSRunningApplication, Dump, [AXUIElement], AXUIElement) {
  let (app, root) = appRoot(name)
  guard let win = pick ?? window(root) else { fail("\(app.localizedName ?? name) has no window") }
  var waitForWeb = false
  if sky(app) {
    keepAwake(win)
    waitForWeb = enableWeb(root)
  }
  var items: [Item] = [], els: [AXUIElement] = [], context: [String] = [], seen = 0, web = false
  func walk(_ el: AXUIElement, _ depth: Int) {
    seen += 1
    if seen > MAX_NODES || depth > 40 || items.count >= MAX_ITEMS { return }
    let a = attrs(el)
    let role = clean(a["AXRole"])
    if role == "AXWebArea" { web = true }
    if role == "AXStaticText", context.count < 60 {
      let t = clean(a["AXValue"])
      if !t.isEmpty { context.append(t) }
    }
    let enabled = (a["AXEnabled"] as? Bool) != false
    // a disabled password field stays listed: 1Password's lock screen shows one while Touch ID waits
    if let kind = KIND[role], enabled || clean(a["AXSubrole"]) == "AXSecureTextField" {
      var label = clean(a["AXTitle"]).isEmpty ? clean(a["AXDescription"]) : clean(a["AXTitle"])
      if kind == "TYPE_TEXT", label.isEmpty { label = clean(a["AXPlaceholderValue"]) }
      if label.isEmpty { label = innerText(el, 0) }
      if !label.isEmpty || kind == "TYPE_TEXT" {
        els.append(el)
        let sub = clean(a["AXSubrole"])
        var it = Item(ref: String(els.count), role: String((sub.isEmpty ? role : sub).dropFirst(2)),
                      label: label.isEmpty ? "(unlabeled field)" : label, kind: kind)
        let value = clean(a["AXValue"])
        // a password field's value is never printed: dumps land in agent transcripts
        if kind == "TYPE_TEXT", !value.isEmpty { it.value = sub == "AXSecureTextField" ? "(filled)" : String(value.prefix(80)) }
        if !enabled { it.state = "disabled" }
        if role == "AXCheckBox" { it.state = (a["AXValue"] as? NSNumber)?.intValue == 1 ? "on" : "off" }
        if (a["AXSelected"] as? Bool) == true { it.selected = true }
        items.append(it)
        if role == "AXRow" || role == "AXButton" { return } // a row's children repeat its label
      }
    }
    for c in (a["AXChildren"] as? [AXUIElement]) ?? [] { walk(c, depth + 1) }
  }
  walk(win, 0)
  // Chromium builds its page tree a moment after accessibility is switched on
  for _ in 0..<10 where waitForWeb && !web {
    usleep(200_000)
    items = []; els = []; context = []; seen = 0
    walk(win, 0)
  }
  // while the screen is locked the window attributes return the app element: reads work, mouse input does not
  let locked = clean(attr(win, "AXRole")) == "AXApplication" || screenLocked()
  return (app, Dump(app: app.localizedName ?? name, window: clean(attr(win, "AXTitle")), items: items, context: context,
                    locked: locked ? true : nil), els, win)
}

// target resolves a label (exact, then unique substring) among controls of `kind`,
// or the @N of the last dump, given as the label and role it had then (`was`),
// against this fresh read: gone or ambiguous is refused, never guessed.
func target(_ d: Dump, _ spec: String, kind: String, was: (String, String)?) -> Item {
  switch find(d, spec, kind: kind, was: was) { case .success(let it): return it; case .failure(let e): fail(e.msg) }
}
struct Miss: Error { let msg: String }

// resolve finds a label in the main window, then in the app's other windows (a prompt such
// as 1Password's "Access Requested" is its own window); an @N names the main window only.
func resolve(_ name: String, _ spec: String, kind: String) -> (NSRunningApplication, Dump, [AXUIElement], AXUIElement, Item) {
  var first: Miss?
  let (_, root) = appRoot(name)
  for (i, w) in windows(root).enumerated() where i == 0 || was == nil {
    let (app, d, els, win) = read(name, window: w)
    switch find(d, spec, kind: kind, was: was) {
    case .success(let it): return (app, d, els, win, it)
    case .failure(let e): if first == nil { first = e }
    }
  }
  fail(first?.msg ?? "\(name) has no window")
}

func find(_ d: Dump, _ spec: String, kind: String, was: (String, String)?) -> Result<Item, Miss> {
  let match: (Item) -> Bool
  var pool = d.items
  if let (label, role) = was { // @N is its own slot: matching label + role alone failed when three buttons shared a label
    guard let n = Int(spec.dropFirst()), n >= 1, n <= d.items.count, d.items[n - 1].label == label, d.items[n - 1].role == role
    else { return .failure(Miss(msg: "\(spec) no longer names \"\(label)\" [\(role)] (screen changed?); run mac dump")) }
    return .success(d.items[n - 1])
  } else {
    pool = pool.filter { $0.kind == kind }
    let exact = pool.filter { $0.label == spec }
    if exact.count == 1 { return .success(exact[0]) }
    let low = spec.lowercased()
    match = exact.count > 1 ? { $0.label == spec } : { $0.label.lowercased().contains(low) }
  }
  let hits = pool.filter(match)
  if hits.count == 1 { return .success(hits[0]) }
  if hits.isEmpty { return .failure(Miss(msg: "nothing matches \(spec) (screen changed?); run mac dump")) }
  let names = hits.prefix(6).map { "\"\($0.label)\" [\($0.role)]" }.joined(separator: ", ")
  return .failure(Miss(msg: "\(spec) matches \(hits.count): \(names); run mac dump and use its @N"))
}

// ---------- keyboard ----------
let KEYCODES: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
  "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
  "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
  "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
  ".": 47, "`": 50, "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
  "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
  "left": 123, "right": 124, "down": 125, "up": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118,
  "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]
let MODS: [String: CGEventFlags] = [
  "cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift, "alt": .maskAlternate,
  "option": .maskAlternate, "opt": .maskAlternate, "ctrl": .maskControl, "control": .maskControl,
  "fn": .maskSecondaryFn,
]

func keyStroke(_ combo: String, pid: pid_t?) -> Bool { // pid nil: a HID-level key to whatever is in front
  var flags = CGEventFlags(), code: CGKeyCode?
  for part in combo.lowercased().split(separator: "+").map(String.init) {
    if let m = MODS[part] { flags.insert(m) } else { code = KEYCODES[part] }
  }
  guard let code else { return false }
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
    e.flags = flags
    if let pid { e.postToPid(pid) } else { e.post(tap: .cghidEventTap) }
  }
  return true
}

// typeText posts the text as Unicode key events: to one app, or globally (pid nil),
// where they go to whatever has keyboard focus.
func typeText(_ text: String, pid: pid_t?) {
  var chunks: [[UniChar]] = [[]] // up to 20 UTF-16 units per event, never splitting a character
  for ch in text {
    let u = Array(String(ch).utf16)
    if chunks[chunks.count - 1].count + u.count > 20 { chunks.append([]) }
    chunks[chunks.count - 1] += u
  }
  for units in chunks where !units.isEmpty {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)!
      e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      if let pid { e.postToPid(pid) } else { e.post(tap: .cghidEventTap) }
    }
    usleep(20_000)
  }
}

// ---------- background input for Chromium/Electron (private SkyLight) ----------
// Chromium ignores AX presses and drops app-targeted events unless its window is active.
// The recipe is open-computer-use's sky_click/sky_key (github.com/iFurySt/open-computer-use,
// MIT, Copyright (c) 2026 Leo; after Cua and yabai): make the app active without raising it, stamp the window into
// every event, post through SkyLight and the public path. A missing symbol fails the call.
let SKYLIGHT = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
let APPSVC = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)
func sym<T>(_ lib: UnsafeMutableRawPointer?, _ name: String, _: T.Type) -> T? {
  guard let lib, let p = dlsym(lib, name) else { return nil }
  return unsafeBitCast(p, to: T.self)
}
let slPostToPid = sym(SKYLIGHT, "SLEventPostToPid", (@convention(c) (pid_t, UnsafeMutableRawPointer?) -> Void).self)
let slSetField = sym(SKYLIGHT, "SLEventSetIntegerValueField", (@convention(c) (UnsafeMutableRawPointer?, UInt32, Int64) -> Void).self)
let slSetWindowLocation = sym(SKYLIGHT, "CGEventSetWindowLocation", (@convention(c) (UnsafeMutableRawPointer?, Double, Double) -> Void).self)
let slPostRecord = sym(SKYLIGHT, "SLPSPostEventRecordTo", (@convention(c) (UnsafeRawPointer?, UnsafePointer<UInt8>?) -> Int32).self)
let slConnection = sym(SKYLIGHT, "SLSMainConnectionID", (@convention(c) () -> UInt32).self)
let slOcclusion = sym(SKYLIGHT, "SLSPackagesEnableWindowOcclusionNotifications", (@convention(c) (UInt32, CGWindowID, UInt8, UnsafeMutablePointer<UInt8>?) -> Int32).self)
let slCapture = sym(SKYLIGHT, "SLSHWCaptureWindowList", (@convention(c) (UInt32, UnsafePointer<CGWindowID>, Int32, UInt32) -> Unmanaged<CFArray>?).self)
let getPSN = sym(APPSVC, "GetProcessForPID", (@convention(c) (pid_t, UnsafeMutableRawPointer?) -> Int32).self)
let axWindowID = sym(APPSVC, "_AXUIElementGetWindow", (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)

// sky: the app is built on Chromium (Electron, CEF, Chrome), so it needs the SkyLight path
func sky(_ app: NSRunningApplication) -> Bool {
  guard let dir = app.bundleURL?.appendingPathComponent("Contents/Frameworks").path,
        let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return false }
  // a Chromium renderer helper marks it whatever the framework is called (Dia and Arc ship "ArcCore")
  let renderer = { (d: String) in ((try? FileManager.default.contentsOfDirectory(atPath: d)) ?? []).contains { $0.hasSuffix(" (Renderer).app") } }
  return renderer(dir) || names.contains { $0.hasPrefix("Electron Framework") || $0.hasPrefix("Chromium Embedded Framework")
    || ($0.hasSuffix(" Framework.framework") && ($0.contains("Chrome") || $0.contains("Chromium"))) || renderer("\(dir)/\($0)/Helpers") }
}

// inWeb: the control sits in a web area, where an AX press is often ignored
func inWeb(_ el: AXUIElement) -> Bool {
  var cur: AXUIElement? = el
  for _ in 0..<40 {
    guard let c = cur else { return false }
    if clean(attr(c, "AXRole")) == "AXWebArea" { return true }
    cur = element(attr(c, "AXParent"))
  }
  return false
}

// enableWeb switches on a Chromium app's page accessibility, which it otherwise builds only
// for a visible window: Electron takes AXManualAccessibility, Chrome AXEnhancedUserInterface
// (it reports an error but turns on). True when it was off, so the caller waits for the tree.
func enableWeb(_ root: AXUIElement) -> Bool {
  for name in ["AXManualAccessibility", "AXEnhancedUserInterface"] {
    if (attr(root, name) as? Bool) == true { return false }
    if AXUIElementSetAttributeValue(root, name as CFString, kCFBooleanTrue) == .success { return true }
  }
  return (attr(root, "AXEnhancedUserInterface") as? Bool) == true
}

func screenLocked() -> Bool {
  ((CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool) == true
}

func windowID(_ win: AXUIElement) -> CGWindowID? {
  var wid: CGWindowID = 0
  guard let axWindowID, axWindowID(win, &wid) == .success, wid != 0 else { return nil }
  return wid
}

func frame(_ el: AXUIElement) -> CGRect? {
  var p = CGPoint.zero, s = CGSize.zero
  guard let pv = attr(el, "AXPosition"), let sv = attr(el, "AXSize"),
        AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
  return CGRect(origin: p, size: s)
}

// keepAwake: once macOS marks a Chromium window hidden (covered, or on another Desktop) the
// page stops taking input and drops out of the AX tree. Turning off its occlusion
// notifications while it is visible pins it awake from then on; done while it is hidden it
// would pin it asleep. A window covered on this Desktop is moved, never raised, until its corner
// shows at the edge of the screen, pinned, and moved back: that corner shows for a moment.
func keepAwake(_ win: AXUIElement) {
  guard let wid = windowID(win), let slConnection, let slOcclusion else { return }
  let mark = FileManager.default.temporaryDirectory.appendingPathComponent("mac-awake-\(wid)").path // window ids reset on reboot, as does this folder
  if FileManager.default.fileExists(atPath: mark) { return }
  let pin = { var prev: UInt8 = 0; _ = slOcclusion(slConnection(), wid, 0, &prev); FileManager.default.createFile(atPath: mark, contents: nil) }
  if visible(wid) { return pin() }
  // one move per window: if it does not wake, later calls leave it put instead of flickering it each time
  let tried = mark + ".tried"
  guard !FileManager.default.fileExists(atPath: tried), onDesktop(wid), let home = frame(win), let corner = uncovered(wid) else { return }
  FileManager.default.createFile(atPath: tried, contents: nil)
  let move = { (p: CGPoint) in var q = p; if let v = AXValueCreate(.cgPoint, &q) { AXUIElementSetAttributeValue(win, "AXPosition" as CFString, v) } }
  move(corner)
  for _ in 0..<50 where !visible(wid) { usleep(10_000) }
  if visible(wid) { usleep(150_000); pin() } // Chromium wakes a beat after macOS reports it visible
  move(home.origin)
}

func onDesktop(_ wid: CGWindowID) -> Bool {
  ((CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]) ?? [])
    .contains { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid }
}

// coverers: frames of app windows and panels above wid. The Dock, menu bar and sidebar utilities
// sit at layer 20+ with full-screen, mostly transparent windows that hide nothing.
func coverers(_ wid: CGWindowID) -> [CGRect] {
  ((CGWindowListCopyWindowInfo(.optionOnScreenAboveWindow, wid) as? [[String: Any]]) ?? [])
    .filter { (($0[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1) > 0 && (($0[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) < 20 }
    .compactMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
}

// uncovered: where to put the window's top-left corner so that only an 80x80 square of it
// shows, on no other window: the screens' bottom-right corners first, so that any flash of
// the window happens at the edge of the screen, the rest of it off screen
func uncovered(_ wid: CGWindowID) -> CGPoint? {
  let above = coverers(wid)
  let mainH = NSScreen.screens.first?.frame.height ?? 0
  for s in NSScreen.screens {
    let f = s.visibleFrame, top = mainH - f.maxY // AppKit's bottom-left origin to CG's top-left
    for y in stride(from: top + f.height - 80, through: top, by: -40) {
      for x in stride(from: f.maxX - 80, through: f.minX, by: -40) {
        let pts = [0, 40, 79].flatMap { dx in [0, 40, 79].map { dy in CGPoint(x: x + CGFloat(dx), y: y + CGFloat(dy)) } }
        if !pts.contains(where: { p in above.contains { $0.contains(p) } }) { return CGPoint(x: x, y: y) }
      }
    }
  }
  return nil
}

// visible: the window is on this Desktop and some of a 5x5 grid of its points is not under another window
func visible(_ wid: CGWindowID) -> Bool {
  let rect = { (w: [String: Any]) -> CGRect? in
    (w[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } }
  guard let onScreen = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]],
        let me = onScreen.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid }),
        let r = rect(me) else { return false }
  let above = coverers(wid)
  let mainH = NSScreen.screens.first?.frame.height ?? 0
  let screens = NSScreen.screens.map { CGRect(x: $0.frame.minX, y: mainH - $0.frame.maxY, width: $0.frame.width, height: $0.frame.height) }
  // only the on-screen part counts: a window parked mostly off screen shows just its corner
  let shown = screens.map { $0.intersection(r) }.filter { !$0.isNull }
  for s in shown { for i in 0..<5 { for j in 0..<5 {
    let p = CGPoint(x: s.minX + s.width * (CGFloat(i) + 0.5) / 5, y: s.minY + s.height * (CGFloat(j) + 0.5) / 5)
    if !above.contains(where: { $0.contains(p) }) { return true }
  } } }
  return false
}

func usable(_ app: NSRunningApplication) {
  if screenLocked() { fail("the screen is locked: reads still work, but mouse input and screenshots cannot") }
  if app.isHidden { fail("\(app.localizedName ?? "app") is hidden; unhide it first") }
  guard slPostToPid != nil, slSetField != nil, slSetWindowLocation != nil, slPostRecord != nil, getPSN != nil
  else { fail("this macOS lacks the SkyLight functions background input needs") }
}

func record(_ wid: CGWindowID, _ bytes: [Int: UInt8]) -> [UInt8] {
  var r = [UInt8](repeating: 0, count: 0xF8)
  r[0x04] = 0xF8
  for i in 0..<4 { r[0x3C + i] = UInt8(truncatingIfNeeded: wid >> (8 * UInt32(i))) } // window id, little-endian
  for (i, v) in bytes { r[i] = v }
  return r
}

// activeWhile runs body with the app active (and for keys its window key) without raising it.
func activeWhile(_ app: NSRunningApplication, _ wid: CGWindowID, keys: Bool, settle: useconds_t, _ body: () -> Void) {
  usable(app)
  let pid = app.processIdentifier
  if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { body(); return }
  var psn = [UInt8](repeating: 0, count: 8)
  guard psn.withUnsafeMutableBytes({ getPSN!(pid, $0.baseAddress) }) == 0 else { fail("no process serial number for \(pid)") }
  let post = { (r: [UInt8]) in _ = psn.withUnsafeBytes { p in r.withUnsafeBufferPointer { slPostRecord!(p.baseAddress, $0.baseAddress) } } }
  post(record(wid, [0x08: 0x0D, 0x8A: 1]))
  usleep(10_000)
  if keys {
    var r = record(wid, [0x3A: 0x10])
    for i in 0x20..<0x30 { r[i] = 0xFF }
    for kind: UInt8 in [1, 2] { r[0x08] = kind; post(r) }
    usleep(60_000) // at 20 ms the first keystroke was dropped
  }
  body()
  usleep(settle) // Chromium's renderer takes the last event before the app goes inactive
  post(record(wid, [0x08: 0x0D, 0x8A: 2]))
}

// Gesture is what skyMouse posts at window-local points.
enum Gesture { case click, double, right, drag(to: CGPoint), scroll(dy: Int32, dx: Int32) }

// skyMouse posts a mouse gesture to the window without moving the pointer or raising it:
// moved(target), a primer down/up at (-1,-1), then the gesture, every event stamped with
// the window (SLEventSetIntegerValueField) and posted through SkyLight and the public path.
// Waits are open-computer-use's calibrated ones (delay scale 0.2): zero waits drop clicks.
func skyMouse(_ app: NSRunningApplication, _ win: AXUIElement, at local: CGPoint, _ g: Gesture, mods: CGEventFlags = []) {
  guard let wid = windowID(win), let wf = frame(win) else { fail("no window frame (screen locked?)") }
  var ends = [local]
  if case .drag(let to) = g { ends.append(to) }
  for p in ends where !(p.x >= 0 && p.y >= 0 && p.x < wf.width && p.y < wf.height) {
    fail("\(Int(p.x)),\(Int(p.y)) is outside the \(Int(wf.width))x\(Int(wf.height)) window")
  }
  let pid = app.processIdentifier, src = CGEventSource(stateID: .hidSystemState)
  let group = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)
  let primer = CGPoint(x: -1, y: -1)
  // type, window-local point, clickState, phase, wait (µs)
  var steps: [(CGEventType, CGPoint, Int64, Int64, useconds_t)] = [
    (.mouseMoved, local, 0, 2, 3_000), (.leftMouseDown, primer, 1, 1, 200), (.leftMouseUp, primer, 1, 2, 20_000),
  ]
  switch g {
  case .click: steps += [(.leftMouseDown, local, 1, 3, 200), (.leftMouseUp, local, 1, 3, 0)]
  case .double: steps += [(.leftMouseDown, local, 1, 3, 200), (.leftMouseUp, local, 1, 3, 16_000),
                          (.leftMouseDown, local, 2, 3, 200), (.leftMouseUp, local, 2, 3, 0)]
  case .right: steps += [(.rightMouseDown, local, 1, 3, 200), (.rightMouseUp, local, 1, 3, 0)]
  case .drag(let to):
    steps.append((.leftMouseDown, local, 1, 3, 50_000)) // clears the drag threshold, or it reads as a click
    let n = min(max(Int((hypot(to.x - local.x, to.y - local.y) / 10).rounded(.up)), 12), 30)
    for i in 1...n {
      let t = CGFloat(i) / CGFloat(n)
      steps.append((.leftMouseDragged, CGPoint(x: local.x + (to.x - local.x) * t, y: local.y + (to.y - local.y) * t), 1, 3, 4_000))
    }
    steps.append((.leftMouseUp, to, 1, 3, 0))
  case .scroll: break
  }
  activeWhile(app, wid, keys: false, settle: 20_000) {
    var prev = local
    let stamp = { (e: CGEvent, w: CGPoint, clicks: Int64, phase: Int64, button: Int64) in
      let ref = Unmanaged.passUnretained(e).toOpaque()
      let mouse: [(UInt32, Int64)] = [(0, phase), (1, clicks), (3, button), (7, 3), (58, group)]
      let fields: [(UInt32, Int64)] = [(40, Int64(pid)), (51, Int64(wid)), (91, Int64(wid)), (92, Int64(wid))]
      for (f, v) in (e.type == .scrollWheel ? [] : mouse) + fields { slSetField!(ref, f, v) }
      slSetWindowLocation!(ref, w.x, w.y)
      slPostToPid!(pid, ref)
      if e.type != .rightMouseDown, e.type != .rightMouseUp { e.postToPid(pid) } // both paths fired the context menu twice
    }
    let screen = { (w: CGPoint) in w == primer ? primer : CGPoint(x: wf.minX + w.x, y: wf.minY + w.y) }
    for (type, w, clicks, phase, wait) in steps {
      let right = type == .rightMouseDown || type == .rightMouseUp
      let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: screen(w), mouseButton: right ? .right : .left)!
      if type == .leftMouseDragged { // macOS reads the per-step delta, not the position, to see a drag
        let dx = Int64((w.x - prev.x).rounded()), dy = Int64((w.y - prev.y).rounded())
        e.setIntegerValueField(.mouseEventDeltaX, value: dx); e.setIntegerValueField(.mouseEventDeltaY, value: dy)
        e.setDoubleValueField(.mouseEventDeltaX, value: Double(dx)); e.setDoubleValueField(.mouseEventDeltaY, value: Double(dy))
      }
      prev = w
      if w != primer { e.flags = mods } // cmd-click, shift-drag and the like
      stamp(e, w, clicks, phase, right ? 1 : 0)
      usleep(wait)
    }
    if case .scroll(let dy, let dx) = g {
      let e = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)!
      e.location = screen(local)
      stamp(e, local, 0, 0, 0)
    }
  }
}

// record captures one window's own pixels to a movie, so other windows on top do not
// show; the window must be on screen (this Desktop), as macOS composites nothing else.
final class Done: NSObject, SCRecordingOutputDelegate {
  let sem = DispatchSemaphore(value: 0); var error: Error?
  func recordingOutputDidFinishRecording(_ o: SCRecordingOutput) { sem.signal() }
  func recordingOutput(_ o: SCRecordingOutput, didFailWithError e: Error) { error = e; sem.signal() }
}
func record(_ wid: CGWindowID, _ url: URL, _ secs: Double) {
  let started = DispatchSemaphore(value: 0), done = Done()
  var failure: String?, stream: SCStream?
  Task {
    do {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      guard let w = content.windows.first(where: { $0.windowID == wid }) else { failure = "the window is not shareable"; started.signal(); return }
      let cfg = SCStreamConfiguration()
      let scale = NSScreen.main?.backingScaleFactor ?? 2
      cfg.width = Int(w.frame.width * scale); cfg.height = Int(w.frame.height * scale)
      cfg.minimumFrameInterval = CMTime(value: 1, timescale: 30); cfg.showsCursor = false
      let s = SCStream(filter: SCContentFilter(desktopIndependentWindow: w), configuration: cfg, delegate: nil)
      let rc = SCRecordingOutputConfiguration(); rc.outputURL = url; rc.outputFileType = .mov
      try s.addRecordingOutput(SCRecordingOutput(configuration: rc, delegate: done))
      try await s.startCapture()
      stream = s
    } catch { failure = "\(error.localizedDescription) (Screen Recording permission?)" }
    started.signal()
  }
  started.wait()
  if let failure { fail(failure) }
  Thread.sleep(forTimeInterval: secs)
  Task { try? await stream?.stopCapture() }
  if done.sem.wait(timeout: .now() + 10) == .timedOut { fail("the recording did not finish") }
  if let e = done.error { fail(e.localizedDescription) }
  print("recorded \(Int(secs)) s to \(url.path)")
}

// toApp delivers app-targeted keys; a Chromium app drops them unless its window is active and key.
func toApp(_ app: NSRunningApplication, _ body: () -> Void) {
  guard sky(app) else { return body() }
  let root = AXUIElementCreateApplication(app.processIdentifier)
  guard let win = window(root), let wid = windowID(win) else { fail("\(app.localizedName ?? "app") has no window for keys") }
  activeWhile(app, wid, keys: true, settle: 10_000, body)
}

// inFront is the --front path for what background input cannot reach: macOS password
// boxes (Passwords, Keychain) and controls missing from Accessibility. It brings the app to
// the front, refuses unless it really is in front, runs body with HID-level events, then
// hands the front back to the app that had it.
func inFront(_ app: NSRunningApplication, _ body: () -> Void) {
  let pid = app.processIdentifier, before = NSWorkspace.shared.frontmostApplication
  let isFront = { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }
  if !isFront() {
    app.unhide(); app.activate()
    for _ in 0..<100 where !isFront() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02)) }
    if !isFront(), let id = app.bundleIdentifier { // activate() often fails from a background process
      Process.launchedProcess(launchPath: "/usr/bin/open", arguments: ["-b", id]).waitUntilExit()
      for _ in 0..<100 where !isFront() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02)) }
    }
    guard isFront() else { fail("\(app.localizedName ?? "app") did not come to the front; nothing sent") }
  }
  // the app being front is not enough: its window must be main and key, or keys go nowhere
  let root = AXUIElementCreateApplication(pid)
  AXUIElementSetAttributeValue(root, "AXFrontmost" as CFString, kCFBooleanTrue)
  if let w = window(root) {
    AXUIElementPerformAction(w, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(w, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  }
  usleep(400_000) // its key window settles after activation
  body()
  usleep(300_000)
  if let b = before, b.processIdentifier != pid {
    b.activate()
    if NSWorkspace.shared.frontmostApplication != b, let id = b.bundleIdentifier {
      Process.launchedProcess(launchPath: "/usr/bin/open", arguments: ["-b", id]).waitUntilExit()
    }
  }
}

// hidClick clicks a window-local point with a real mouse event, then puts the pointer back.
func hidClick(_ win: AXUIElement, at local: CGPoint, _ g: Gesture, mods: CGEventFlags = []) {
  guard let wf = frame(win) else { fail("no window frame (screen locked?)") }
  guard local.x >= 0, local.y >= 0, local.x < wf.width, local.y < wf.height else {
    fail("\(Int(local.x)),\(Int(local.y)) is outside the \(Int(wf.width))x\(Int(wf.height)) window")
  }
  let p = CGPoint(x: wf.minX + local.x, y: wf.minY + local.y), home = CGEvent(source: nil)?.location
  let src = CGEventSource(stateID: .hidSystemState)
  let (down, up, button): (CGEventType, CGEventType, CGMouseButton) =
    { if case .right = g { return (.rightMouseDown, .rightMouseUp, .right) }; return (.leftMouseDown, .leftMouseUp, .left) }()
  var clicks: [Int64] = [1]
  if case .double = g { clicks = [1, 2] }
  CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(50_000)
  for n in clicks {
    for t in [down, up] {
      let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: button)!
      e.setIntegerValueField(.mouseEventClickState, value: n)
      e.flags = mods
      e.post(tap: .cghidEventTap)
      usleep(30_000)
    }
  }
  if let home { CGWarpMouseCursorPosition(home) }
}

// shortcut presses the menu item bound to a cmd combo: a background Chromium app drops
// synthetic cmd keys, but its menu bar still takes an AX press.
func shortcut(_ app: NSRunningApplication, _ combo: String) -> Bool {
  let parts = combo.lowercased().split(separator: "+").map(String.init)
  guard parts.contains(where: { MODS[$0] == .maskCommand }), let key = parts.last, key.count == 1 else { return false }
  var want = 0 // AXMenuItemCmdModifiers: shift 1, option 2, control 4 (cmd implied)
  for p in parts { switch MODS[p] { case .maskShift?: want |= 1; case .maskAlternate?: want |= 2; case .maskControl?: want |= 4; default: break } }
  func find(_ el: AXUIElement, _ depth: Int) -> AXUIElement? {
    if depth > 6 { return nil }
    for c in children(el) {
      if clean(attr(c, "AXRole")) == "AXMenuItem", (attr(c, "AXEnabled") as? Bool) != false,
         clean(attr(c, "AXMenuItemCmdChar")).lowercased() == key,
         ((attr(c, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue ?? 0) == want { return c }
      if let hit = find(c, depth + 1) { return hit }
    }
    return nil
  }
  guard let bar = element(attr(AXUIElementCreateApplication(app.processIdentifier), "AXMenuBar")),
        let item = find(bar, 0) else { return false }
  return AXUIElementPerformAction(item, "AXPress" as CFString) == .success
}

// shot captures one window's backing store, even covered or on another Desktop (needs Screen Recording).
func shot(_ app: NSRunningApplication, _ win: AXUIElement, _ path: String) {
  if screenLocked() { fail("the screen is locked: screenshots cannot work") }
  guard var wid = windowID(win), let slConnection, let slCapture else { fail("window capture is unavailable") }
  guard let arr = slCapture(slConnection(), &wid, 1, 0x800)?.takeRetainedValue(), CFArrayGetCount(arr) > 0
  else { fail("capture returned nothing: grant Screen Recording to the app running mac") }
  let img = unsafeBitCast(CFArrayGetValueAtIndex(arr, 0), to: CGImage.self)
  guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, "public.png" as CFString, 1, nil)
  else { fail("cannot write \(path)") }
  CGImageDestinationAddImage(dest, img, nil)
  guard CGImageDestinationFinalize(dest) else { fail("cannot write \(path)") }
  let w = frame(win)?.size ?? .zero
  print("saved \(img.width)x\(img.height) \(path) (window \(Int(w.width))x\(Int(w.height)) points)")
}

// ocr reads apps with no AX tree (WeChat 4.x): it captures the app's on-screen windows,
// runs on-device Vision text recognition, and prints each line's centre in points local
// to the target window (popups such as a search dropdown included), ready for click --at.
func ocr(_ app: NSRunningApplication, _ win: AXUIElement) {
  if screenLocked() { fail("the screen is locked: capture cannot work") }
  guard let wf = frame(win), let main = windowID(win), let slConnection, let slCapture else { fail("window capture is unavailable") }
  let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
  // the target first, then the app's other windows that overlap it, front to back, any
  // layer: a search dropdown or menu floats above the normal layer (WeChat's is layer 3)
  var wins: [(CGWindowID, CGRect)] = [(main, wf)]
  for w in info where (w["kCGWindowOwnerPID"] as? pid_t) == app.processIdentifier {
    guard let id = w["kCGWindowNumber"] as? CGWindowID, id != main,
          let b = w["kCGWindowBounds"] as? [String: CGFloat], let x = b["X"], let y = b["Y"], let ww = b["Width"], let h = b["Height"]
    else { continue }
    let r = CGRect(x: x, y: y, width: ww, height: h)
    if r.intersects(wf) { wins.append((id, r)) }
  }
  var any = false
  for (i, (id, r)) in wins.enumerated() {
    var wid = id
    guard let arr = slCapture(slConnection(), &wid, 1, 0x800)?.takeRetainedValue(), CFArrayGetCount(arr) > 0 else {
      if i == 0 { fail("capture returned nothing: grant Screen Recording to the app running mac") }
      continue
    }
    let img = unsafeBitCast(CFArrayGetValueAtIndex(arr, 0), to: CGImage.self)
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate; req.usesLanguageCorrection = false
    req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    try? VNImageRequestHandler(cgImage: img).perform([req])
    let lines = (req.results ?? []).compactMap { o -> String? in
      guard let t = o.topCandidates(1).first?.string else { return nil }
      let b = o.boundingBox // normalised, origin bottom-left
      let x = Int(r.minX - wf.minX + b.midX * r.width), y = Int(r.minY - wf.minY + (1 - b.midY) * r.height)
      return "\(x),\(y)\t\(t)"
    }
    if lines.isEmpty { continue }
    if i > 0 { print("-- another window of the app, over the target (same coordinates):") }
    lines.forEach { print($0) }; any = true
  }
  if !any { print("(no text found)") }
}

// ---------- actions ----------
// press clicks a control: an AX press for native controls, the SkyLight click at its centre for Chromium ones.
func press(_ app: NSRunningApplication, _ win: AXUIElement, _ el: AXUIElement) {
  if sky(app) || inWeb(el) {
    guard let f = frame(el), let wf = frame(win) else { fail("the control has no frame (screen locked?)") }
    return skyMouse(app, win, at: CGPoint(x: f.midX - wf.minX, y: f.midY - wf.minY), .click)
  }
  var names: CFArray?
  AXUIElementCopyActionNames(el, &names)
  if ((names as? [String]) ?? []).contains("AXPress") { AXUIElementPerformAction(el, "AXPress" as CFString) }
  else { AXUIElementSetAttributeValue(el, "AXSelected" as CFString, kCFBooleanTrue) } // sidebar and list rows select
}

func setValue(_ el: AXUIElement, _ text: String) -> Bool {
  AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
  return AXUIElementSetAttributeValue(el, "AXValue" as CFString, text as CFString) == .success
}

func menu(_ name: String, _ path: String) {
  let (_, root) = appRoot(name)
  guard var cur = element(attr(root, "AXMenuBar")) else { fail("\(name) has no menu bar") }
  for part in path.split(separator: ">").map({ $0.trimmingCharacters(in: .whitespaces) }) {
    var kids = children(cur)
    if clean(attr(cur, "AXRole")) != "AXMenuBar" { // an item's entries sit in its AXMenu child
      kids = kids.first { clean(attr($0, "AXRole")) == "AXMenu" }.map(children) ?? []
    }
    guard let next = kids.first(where: { clean(attr($0, "AXTitle")) == part }) else { fail("no enabled menu item \(path)") }
    cur = next
  }
  if (attr(cur, "AXEnabled") as? Bool) == false { fail("no enabled menu item \(path)") }
  AXUIElementPerformAction(cur, "AXPress" as CFString)
  print("chose \(path)")
}

// apps lists running apps that have a window, so a dialog's owner
// (SecurityAgent, UserNotificationCenter, coreautha) can be found by name.
func apps() {
  let all = NSWorkspace.shared.runningApplications
  var rows = [String?](repeating: nil, count: all.count)
  let lock = NSLock()
  DispatchQueue.concurrentPerform(iterations: all.count) { i in // one slow app no longer adds to every other
    let el = AXUIElementCreateApplication(all[i].processIdentifier)
    AXUIElementSetMessagingTimeout(el, 0.3) // one hung app must not stall the whole list
    guard let wins = attr(el, "AXWindows") as? [AXUIElement], !wins.isEmpty else { return }
    let titles = wins.prefix(3).map { clean(attr($0, "AXTitle")) }.joined(separator: " / ")
    let row = "\(all[i].localizedName ?? "-") | \(all[i].bundleIdentifier ?? "-") | \(titles)"
    lock.lock(); rows[i] = row; lock.unlock()
  }
  print(rows.compactMap { $0 }.sorted().joined(separator: "\n"))
}

// ---------- command line ----------
// watch APP: print one line each time APP opens a window, the moment macOS says so (an AX
// window-created notification), never by polling: a 3 s sweep per job kept tccd's queue full
// (2026-11-19). A relaunched APP is observed again; an hourly rescan covers a lost observer.
func watchPrompts() -> Never {
  let name = args.first ?? "UserNotificationCenter"
  setvbuf(stdout, nil, _IOLBF, 0)
  var observer: AXObserver?  // held so the observer outlives observe()
  func announce() { print("window"); fflush(stdout) }
  func observe() {
    observer = nil
    guard let app = findApp(name) else { return }
    let pid = app.processIdentifier
    var obs: AXObserver?
    guard AXObserverCreate(pid, { _, _, _, _ in print("window"); fflush(stdout) }, &obs) == .success, let obs else { return }
    AXObserverAddNotification(obs, AXUIElementCreateApplication(pid), kAXWindowCreatedNotification as CFString, nil)
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
    observer = obs
    if ((attr(AXUIElementCreateApplication(pid), "AXWindows") as? [AXUIElement]) ?? []).count > 0 { announce() }
  }
  NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didLaunchApplicationNotification,
                                                    object: nil, queue: .main) { n in
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    if app?.localizedName == name || app?.bundleIdentifier == name { observe() }
  }
  Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { _ in observe() }
  observe()
  print("watching \(name)"); fflush(stdout)
  RunLoop.main.run()
  exit(0)
}

var args = Array(CommandLine.arguments.dropFirst())
func take(_ flag: String, count: Int = 1) -> [String]? {
  guard let i = args.firstIndex(of: flag), i + count < args.count else { return nil }
  let v = Array(args[(i + 1)...(i + count)])
  args.removeSubrange(i...(i + count))
  return v
}
func stdinText() -> String { String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? "" }

// a busy app answers within 3 s or the call fails, instead of blocking for the system default
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 3)
let cmd = args.isEmpty ? "" : args.removeFirst()
if cmd == "watch" { watchPrompts() }  // never returns
if cmd == "trusted" {
  let prompt = args.contains("--prompt")
  print(AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": prompt] as CFDictionary) ? "granted" : "not granted")
  exit(0)
}
if cmd == "running" { // "up" only with a window to work in: a running app with none needs a launch to reopen one
  let a = args.first.flatMap(findApp)
  print(a.map { !((attr(AXUIElementCreateApplication($0.processIdentifier), "AXWindows") as? [AXUIElement]) ?? []).isEmpty } == true ? "up" : "down"); exit(0)
}
if cmd == "launch", !args.isEmpty { // launch APP [extra open arguments]
  // Most apps activate themselves when they open a window, `open -g` or not. Watch the front
  // every 10 ms and hand it straight back to the app the user was in.
  let before = NSWorkspace.shared.frontmostApplication
  let old = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  // --app takes a bundle id too: `open -a` knows only names, `open -b` knows ids
  let byId = NSWorkspace.shared.urlForApplication(withBundleIdentifier: args[0]) != nil
  p.arguments = ["-g", byId ? "-b" : "-a", args[0]] + args.dropFirst()
  // the app keeps this environment for life: start it with the Dock's, not the calling agent's
  let env = ProcessInfo.processInfo.environment
  p.environment = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING"]
    .reduce(into: ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]) { $0[$1] = env[$1] }
  do { try p.run() } catch { fail("cannot launch \(args[0])") }
  var up: Date?
  for _ in 0..<800 { // 8 s
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
    if !p.isRunning, p.terminationStatus != 0 { fail("cannot launch \(args[0]): open found no such app") }
    // any change of front in these 1.5 s is the launch (`open -a "Visual Studio Code"` runs as "Code")
    if let b = before, let f = NSWorkspace.shared.frontmostApplication, f != b {
      b.activate()
      if NSWorkspace.shared.frontmostApplication != b, let id = b.bundleIdentifier { // activate() often fails from a background process
        Process.launchedProcess(launchPath: "/usr/bin/open", arguments: ["-b", id]).waitUntilExit()
      }
    }
    let launched = NSWorkspace.shared.runningApplications.filter { $0.localizedName == args[0] || $0.bundleIdentifier == args[0] || !old.contains($0.processIdentifier) }
    if up == nil, launched.contains(where: { !((attr(AXUIElementCreateApplication($0.processIdentifier), "AXWindows") as? [AXUIElement]) ?? []).isEmpty }) { up = Date() }
    if let u = up, Date().timeIntervalSince(u) > 1.5 { break } // apps take the front a moment after their first window
  }
  print(up == nil ? "down" : "up"); exit(0)
}
if cmd == "behind", !args.isEmpty { // behind CMD ARGS: run it, and hand back the front if it takes it
  let before = NSWorkspace.shared.frontmostApplication
  let p = Process(), out = Pipe()
  p.executableURL = URL(fileURLWithPath: args[0]); p.arguments = Array(args.dropFirst()); p.standardOutput = out
  do { try p.run() } catch { fail("cannot run \(args[0])") }
  var ended: Date?
  for _ in 0..<1000 { // 10 s
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
    if let b = before, let f = NSWorkspace.shared.frontmostApplication, f != b {
      b.activate()
      if NSWorkspace.shared.frontmostApplication != b, let id = b.bundleIdentifier {
        Process.launchedProcess(launchPath: "/usr/bin/open", arguments: ["-b", id]).waitUntilExit()
      }
    }
    if ended == nil, !p.isRunning { ended = Date() }
    if let e = ended, Date().timeIntervalSince(e) > 1 { break } // an app takes the front a moment after its window opens
  }
  FileHandle.standardOutput.write(out.fileHandleForReading.readDataToEndOfFile())
  exit(p.isRunning ? 1 : p.terminationStatus)
}
if cmd == "awake", args.count == 1 { // keep a browser's pages running at full speed (see keepAwake)
  let (app, root) = appRoot(args[0])
  // a hidden app (cmd+H) has no window on screen, so every page reports hidden and is throttled:
  // unhide puts its windows back where they were without making it the front app
  if app.isHidden { app.unhide(); for _ in 0..<50 where app.isHidden { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01)) } }
  if sky(app), let win = window(root) { keepAwake(win) }
  exit(0)
}
if cmd == "front" { print(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""); exit(0) }
if !AXIsProcessTrusted() {
  fail("Accessibility is not granted to the app running mac; run mac setup")
}
let was = take("--was", count: 2).map { ($0[0], $0[1]) }
func pt(_ v: [String]?) -> CGPoint? {
  guard let v else { return nil }
  let n = v[0].split(separator: ",").compactMap { Double($0) }
  if n.count != 2 { fail("\(v[0]) is not X,Y") }
  return CGPoint(x: n[0], y: n[1])
}
let at = pt(take("--at")), to = pt(take("--to"))
let lines = take("--lines").flatMap { Int32($0[0]) } ?? 5
let right = args.contains("--right"), double = args.contains("--double")
let front = args.contains("--front") // real input with the app in front: see inFront
let submit = args.contains("--submit") // type --front: press Return after the text
args.removeAll { $0 == "--right" || $0 == "--double" || $0 == "--front" || $0 == "--submit" }
let gesture: Gesture = right ? .right : double ? .double : .click
var mods = CGEventFlags() // --mods cmd+shift on click and drag
for m in (take("--mods")?[0] ?? "").lowercased().split(separator: "+") {
  guard let f = MODS[String(m)] else { fail("unknown modifier \(m)") }
  mods.insert(f)
}

// centre resolves a target (label or @N) to its window-local centre point.
func centre(_ app: String, _ spec: String, kind: String) -> (NSRunningApplication, AXUIElement, CGPoint, Item) {
  let (a, _, els, win, it) = resolve(app, spec, kind: kind)
  guard let f = frame(els[Int(it.ref)! - 1]), let wf = frame(win) else { fail("\(spec) has no frame (screen locked?)") }
  return (a, win, CGPoint(x: f.midX - wf.minX, y: f.midY - wf.minY), it)
}
func appWindow(_ app: String) -> (NSRunningApplication, AXUIElement) {
  let (a, root) = appRoot(app)
  guard let win = window(root) else { fail("\(app) has no window") }
  if sky(a) { keepAwake(win) }
  return (a, win)
}
let keys = args.contains("--keys")
args.removeAll { $0 == "--keys" }

switch (cmd, args.count) {
case ("apps", _): apps()
case ("path", 1): // the app's bundle, running or not, for the other ways in (AppleScript, URL schemes, CLIs)
  guard let u = findApp(args[0])?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: args[0])
    ?? NSWorkspace.shared.urlForApplication(toOpen: URL(fileURLWithPath: "/Applications/\(args[0]).app")) else { fail("no app named \(args[0])") }
  print(u.path)
case ("pid", 1): // the one identity behind a name, bundle id or pid, for the action lease
  guard let a = findApp(args[0]) else { fail("no running app named \(args[0])") }
  print(a.processIdentifier)
case ("dump", 1):
  var (app, d, _, win) = read(args[0])
  // name the app's other windows (a prompt, a panel): `click LABEL` reaches them, `--window` dumps one
  let others = ((attr(AXUIElementCreateApplication(app.processIdentifier), "AXWindows") as? [AXUIElement]) ?? [])
    .filter { !CFEqual($0, win) }.map { clean(attr($0, "AXTitle")) }.filter { !$0.isEmpty }
  if !others.isEmpty { d.others = others }
  print(String(data: try! JSONEncoder().encode(d), encoding: .utf8)!)
case ("click", 1): // canvases (charts, maps) have no controls: a window-local point, then confirm with shot
  guard let at else { fail("click needs a target, or --at X,Y (window-local points)") }
  let (app, win) = appWindow(args[0])
  if front { inFront(app) { hidClick(win, at: at, gesture, mods: mods) } }
  else { skyMouse(app, win, at: at, gesture, mods: mods) }
  print("\(right ? "right-" : double ? "double-" : "")clicked at \(Int(at.x)),\(Int(at.y))")
case ("click", 2) where front: // a control background presses don't reach: a real click at its centre
  let (app, win, p, it) = centre(args[0], args[1], kind: "CLICK")
  inFront(app) { hidClick(win, at: p, gesture, mods: mods) }
  print("\(right ? "right-" : double ? "double-" : "")clicked \(it.role) \"\(it.label)\" (in front)")
case ("click", 2) where right || double || !mods.isEmpty: // AX has no right, double or modified press: the gesture at the control's centre
  let (app, win, p, it) = centre(args[0], args[1], kind: "CLICK")
  skyMouse(app, win, at: p, gesture, mods: mods)
  print("\(right ? "right-" : double ? "double-" : "")clicked \(it.role) \"\(it.label)\"")
case ("drag", 1):
  guard let at, let to else { fail("drag needs --at X,Y --to X,Y (window-local points)") }
  let (app, win) = appWindow(args[0])
  skyMouse(app, win, at: at, .drag(to: to), mods: mods)
  print("dragged \(Int(at.x)),\(Int(at.y)) to \(Int(to.x)),\(Int(to.y))")
case ("scroll", 2), ("scroll", 3): // scroll APP up|down|left|right [TARGET], --lines N (default 5)
  let dir = args[1]
  guard ["up", "down", "left", "right"].contains(dir) else { fail("scroll up|down|left|right") }
  if args.count == 3 { // bring a control into view: an AX action, so it works on any app in the background
    let (_, d, els, _) = read(args[0])
    let it = target(d, args[2], kind: "CLICK", was: was)
    var names: CFArray?
    AXUIElementCopyActionNames(els[Int(it.ref)! - 1], &names)
    if ((names as? [String]) ?? []).contains("AXScrollToVisible") {
      AXUIElementPerformAction(els[Int(it.ref)! - 1], "AXScrollToVisible" as CFString)
      print("scrolled \(it.role) \"\(it.label)\" into view"); exit(0)
    }
  }
  let (app, win, p): (NSRunningApplication, AXUIElement, CGPoint)
  if args.count == 3 { let c = centre(args[0], args[2], kind: "CLICK"); (app, win, p) = (c.0, c.1, c.2) }
  else {
    (app, win) = appWindow(args[0])
    guard let f = frame(win) else { fail("no window frame (screen locked?)") }
    p = at ?? CGPoint(x: f.width / 2, y: f.height / 2)
  }
  if sky(app), at == nil, args.count == 2 {
    // a background Chromium page ignores synthetic wheel events; arrow keys scroll its focused scroller
    toApp(app) { for _ in 0..<lines { _ = keyStroke(dir, pid: app.processIdentifier); usleep(5_000) } }
    print("scrolled \(dir) \(lines) lines (arrow keys)"); exit(0)
  }
  let n = dir == "up" || dir == "left" ? lines : -lines
  skyMouse(app, win, at: p, dir == "up" || dir == "down" ? .scroll(dy: n, dx: 0) : .scroll(dy: 0, dx: n))
  print("scrolled \(dir) \(lines) lines at \(Int(p.x)),\(Int(p.y))")
case ("record", 3): // record APP FILE.mov SECONDS: one window, even covered (ScreenCaptureKit)
  let (_, win) = appWindow(args[0])
  guard let wid = windowID(win), let secs = Double(args[2]) else { fail("record APP FILE.mov SECONDS") }
  record(wid, URL(fileURLWithPath: args[1]), secs)
case ("shot", 2):
  let (app, root) = appRoot(args[0])
  guard let win = window(root) else { fail("\(args[0]) has no window") }
  shot(app, win, args[1])
case ("ocr", 1):
  let (app, root) = appRoot(args[0])
  guard let win = window(root) else { fail("\(args[0]) has no window") }
  ocr(app, win)
case ("click", 2):
  let (app, _, els, win, it) = resolve(args[0], args[1], kind: "CLICK")
  press(app, win, els[Int(it.ref)! - 1])
  print("clicked \(it.role) \"\(it.label)\"")
case ("type", 1): // type into whatever has focus in APP (e.g. after click --at on a canvas or empty-AX app)
  let (app, _) = appRoot(args[0])
  let text = stdinText()
  if front { inFront(app) { typeText(text, pid: nil); if submit { usleep(100_000); _ = keyStroke("return", pid: nil) } } }
  else { toApp(app) { typeText(text, pid: app.processIdentifier) } }
  print("typed into \(args[0])")
case ("type", 2): // the text arrives on stdin, never on a command line
  let (app, _, els, _, it) = resolve(args[0], args[1], kind: "TYPE_TEXT")
  let el = els[Int(it.ref)! - 1], text = stdinText()
  if front {
    // macOS password boxes take only real keys, typed into the focused field of the front app
    inFront(app) {
      AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
      _ = keyStroke("cmd+a", pid: nil); _ = keyStroke("delete", pid: nil)
      typeText(text, pid: nil)
      if submit { usleep(100_000); _ = keyStroke("return", pid: nil) } // same front session: a second call loses the field
    }
  } else if keys {
    // Apple's sign-in sheets are drawn by another process and ignore an AX value and
    // app-targeted keys; global keys go wherever focus is, so the app must be in front.
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    else { fail("\(args[0]) is not in front; keys not sent") }
    _ = setValue(el, "")
    typeText(text, pid: nil)
  } else if !setValue(el, text) { toApp(app) { typeText(text, pid: app.processIdentifier) } } // some web views refuse a value
  print("typed into \(it.role) \"\(it.label)\"")
case ("act", 3): // flow: act APP REF OP --was LABEL ROLE; the ref must still name the same control
  let (app, d, els, win) = read(args[0])
  if args[2] == "PRESS_ENTER" { toApp(app) { _ = keyStroke("return", pid: app.processIdentifier) }; print("ok"); exit(0) }
  guard let n = Int(args[1]), n >= 1, n <= d.items.count, let (label, role) = was,
        d.items[n - 1].label == label, d.items[n - 1].role == role
  else { fail("stale ref \(args[1])") }
  if args[2] == "TYPE_TEXT" {
    let text = stdinText()
    if !setValue(els[n - 1], text) { toApp(app) { typeText(text, pid: app.processIdentifier) } }
  } else { press(app, win, els[n - 1]) }
  print("ok")
case ("key", 2):
  let (app, _) = appRoot(args[0])
  var known = true
  if front { inFront(app) { known = keyStroke(args[1], pid: nil) } }
  else if !(sky(app) && shortcut(app, args[1])) { toApp(app) { known = keyStroke(args[1], pid: app.processIdentifier) } }
  guard known else { fail("unknown key in \(args[1])") }
  print("pressed \(args[1])")
case ("menu", 2): menu(args[0], args[1])
default:
  fail("usage: mac-ax dump|click|drag|scroll|type|act|key|menu|shot|ocr APP ... | apps | running APP | front | trusted [--prompt]")
}
