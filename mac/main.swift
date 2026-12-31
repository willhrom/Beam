// Beam for Mac: a menu-bar app that keeps the Beam web app running in the background,
// so other devices can send to this Mac at any time. Files are saved to Downloads, or a folder picked in Settings.
import Cocoa
import WebKit
import UserNotifications
import ServiceManagement
import UniformTypeIdentifiers
import CryptoKit
import IOKit
import IOKit.ps

// Hand-made layers draw at 1x unless told otherwise, which looks soft on Retina screens and
// blurs further while a ring grows. Draw them at the sharpest screen's density, with headroom
// for how far the layer is scaled up when it animates.
func sharpen(_ layer: CALayer, grows: CGFloat = 1) {
  let density = NSScreen.screens.map { $0.backingScaleFactor }.max() ?? 2
  layer.contentsScale = density * max(1, grows)
}

let serverURL = URL(string: "__BEAM_URL__")!
let usingLocalPages = LocalPages.available

/// Beam's own page: the copy built into the app, or (for an app built without one) the server's.
func isBeamPage(_ o: WKSecurityOrigin) -> Bool {
  usingLocalPages ? o.protocol == LocalPages.scheme : o.host == serverURL.host
}
let repo = "__REPO__"

/// Keeps Beam up to date: checks the latest release every few hours, downloads it in the
/// background, and swaps it in (a quick relaunch) when no transfer is running.
final class Updater {
  weak var app: AppDelegate?
  var ready: URL?          // the new Beam.app, unpacked and waiting
  var readyVersion = 0
  var checking = false
  static var current: Int { Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0") ?? 0 }

  init(_ app: AppDelegate) { self.app = app }

  func start() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { self.check(loud: false) }
    Timer.scheduledTimer(withTimeInterval: 6 * 3600, repeats: true) { _ in self.check(loud: false) }
    Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in self.tryApply() }
  }

  // A check the user asked for gets an on-screen answer (notifications may be turned off for Beam);
  // background checks stay quiet unless an update is actually being installed.
  var loudPending = false
  func say(_ text: String, loud: Bool) {
    guard loud else { return }
    DispatchQueue.main.async {
      NSApp.activate(ignoringOtherApps: true)
      let a = NSAlert()
      a.messageText = "Beam"
      a.informativeText = text
      a.runModal()
    }
  }

  // Always ask GitHub fresh: a cached answer would hide a new release.
  let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    c.timeoutIntervalForRequest = 30
    c.timeoutIntervalForResource = 15 * 60
    return URLSession(configuration: c)
  }()

  func check(loud: Bool) {
    if checking { if loud { loudPending = true; say("Already checking for updates.", loud: true) }; return }
    guard !repo.hasPrefix("__"),
          let url = URL(string: "https://github.com/\(repo)/releases/download/mac/mac.json") else {
      say("This copy of Beam wasn't built with an update address.", loud: loud); return
    }
    checking = true
    session.dataTask(with: url) { data, response, error in
      DispatchQueue.main.async {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard error == nil, status == 200, let data = data,
              let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = j["version"] as? Int, let zip = (j["url"] as? String).flatMap(URL.init(string:)),
              let sha = (j["sha256"] as? String)?.lowercased() else {
          self.checking = false
          let why = error != nil ? "Couldn't reach GitHub." : status != 200 ? "GitHub answered \(status)." : "The update information was unreadable."
          self.say("Couldn't check for updates right now. \(why)", loud: loud)
          return
        }
        if version <= Updater.current || version <= self.readyVersion {
          self.checking = false
          self.say(version <= Updater.current ? "Beam is up to date (version 1.0.\(Updater.current))." : "An update is ready and will install shortly.", loud: loud)
          return
        }
        self.download(zip, sha: sha, version: version, loud: loud)   // keeps `checking` on until it finishes
      }
    }.resume()
  }

  func download(_ zip: URL, sha: String, version: Int, loud: Bool) {
    if loud { say("Downloading version 1.0.\(version)…", loud: true) }
    session.downloadTask(with: zip) { file, response, _ in
      let fail: (String) -> Void = { why in
        DispatchQueue.main.async { self.checking = false; self.say("Couldn't download the update: \(why) It'll try again later.", loud: loud) }
      }
      guard let file = file, (response as? HTTPURLResponse)?.statusCode == 200,
            let data = try? Data(contentsOf: file, options: .mappedIfSafe) else { return fail("the download didn't finish.") }
      let got = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard got == sha else { return fail("the file was damaged.") }
      // Unpack next to the installed app (same disk), so the swap is a simple rename.
      let fm = FileManager.default
      let installed = Bundle.main.bundleURL
      guard let work = try? fm.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: installed, create: true) else {
        return fail("there's no room to unpack it next to Beam.")
      }
      let zipCopy = work.appendingPathComponent("Beam-mac.zip")
      try? fm.removeItem(at: zipCopy)
      guard (try? fm.copyItem(at: file, to: zipCopy)) != nil else { return fail("it couldn't be saved.") }
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
      p.arguments = ["-x", "-k", zipCopy.path, work.path]
      guard (try? p.run()) != nil else { return fail("it couldn't be unpacked.") }
      p.waitUntilExit()
      let newApp = work.appendingPathComponent("Beam.app")
      guard p.terminationStatus == 0, fm.fileExists(atPath: newApp.path) else { return fail("it couldn't be unpacked.") }
      DispatchQueue.main.async {
        self.checking = false
        self.ready = newApp
        self.readyVersion = version
        self.loudPending = self.loudPending || loud
        self.tryApply()
      }
    }.resume()
  }

  /// Swap in the new version once nothing is being sent or received, then relaunch.
  func tryApply() {
    guard let newApp = ready, let app = app else { return }
    if app.busy {
      if loudPending { loudPending = false; say("The update is downloaded and will install as soon as the current transfer finishes.", loud: true) }
      return
    }
    let installed = Bundle.main.bundleURL
    let loud = loudPending
    guard FileManager.default.isWritableFile(atPath: installed.deletingLastPathComponent().path) else {
      ready = nil; readyVersion = 0; loudPending = false
      // Always worth saying: without this the Mac would silently never update.
      app.notify(tag: "update", title: "Beam", body: "Move Beam to your Applications folder so it can update itself.", request: false)
      say("Beam can't update itself where it is now. Move Beam to your Applications folder, open it from there, and check again.", loud: loud)
      return
    }
    do {
      _ = try FileManager.default.replaceItemAt(installed, withItemAt: newApp)
    } catch {
      ready = nil; readyVersion = 0; loudPending = false
      say("Couldn't install the update: \(error.localizedDescription)", loud: loud)
      return
    }
    ready = nil
    let relaunch = Process()
    relaunch.executableURL = URL(fileURLWithPath: "/bin/sh")
    relaunch.arguments = ["-c", "sleep 1; /usr/bin/open \"\(installed.path)\""]
    try? relaunch.run()
    NSApp.terminate(nil)
  }
}

/// A small card in the lower-right corner of the screen showing a transfer's progress
/// while Beam's window isn't in front. It never takes focus; clicking it opens Beam.
final class ProgressPopup {
  final class Card: NSVisualEffectView {
    var onClick: (() -> Void)?
    override func mouseDown(with event: NSEvent) { onClick?() }
  }

  let panel: NSPanel
  let card: Card
  // The status badge is drawn by Beam (a disc plus a plain glyph), not an SF "….circle.fill" symbol:
  // symbol images carry their own padding and baseline offset, so their circle never sat exactly in the
  // middle of the breathing halo. Disc and halo now share one centre by construction.
  let badge = NSView()
  let disc = CAShapeLayer()
  let icon = NSImageView()
  let haloView = NSView()
  let halo = CAShapeLayer()
  let title = NSTextField(labelWithString: "")
  let detail = NSTextField(labelWithString: "")
  let percent = NSTextField(labelWithString: "")
  // A slim custom bar, so it can glide and shimmer.
  let barView = NSView()
  let fill = CALayer()
  let shine = CAGradientLayer()
  var hideWork: DispatchWorkItem?
  var shownState = ""
  var showing = false
  var gen = 0
  /// Height taken by requests waiting in the same corner; this card sits below them.
  var stackAbove: () -> CGFloat = { 0 }
  var glideUntil = Date.distantPast
  var calm: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  let blue = NSColor(red: 0.36, green: 0.78, blue: 1, alpha: 1)

  init(onClick: @escaping () -> Void) {
    let w: CGFloat = 324, h: CGFloat = 78
    panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    panel.level = .statusBar
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    panel.appearance = NSAppearance(named: .darkAqua)

    card = Card(frame: NSRect(x: 0, y: 0, width: w, height: h))
    card.material = .hudWindow
    card.blendingMode = .behindWindow
    card.state = .active
    card.wantsLayer = true
    card.layer?.cornerRadius = 14
    card.layer?.masksToBounds = true

    // A soft ring that breathes around the icon while data moves.
    haloView.frame = NSRect(x: 4, y: 20, width: 54, height: 54)
    haloView.wantsLayer = true
    halo.frame = CGRect(x: 10, y: 10, width: 34, height: 34)
    halo.path = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: 34, height: 34), transform: nil)
    halo.fillColor = nil
    halo.lineWidth = 1.6
    halo.strokeColor = blue.cgColor
    halo.opacity = 0
    sharpen(halo, grows: 1.45)
    haloView.layer?.addSublayer(halo)

    badge.frame = NSRect(x: 14, y: 30, width: 34, height: 34)   // centre (31, 47), the same as the halo's
    badge.wantsLayer = true
    disc.frame = badge.bounds
    disc.path = CGPath(ellipseIn: badge.bounds, transform: nil)
    disc.fillColor = blue.cgColor
    sharpen(disc)
    badge.layer?.addSublayer(disc)
    icon.frame = badge.bounds.insetBy(dx: 7, dy: 7)
    icon.imageScaling = .scaleProportionallyDown
    icon.imageAlignment = .alignCenter
    icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 14, weight: .bold)
    icon.contentTintColor = .white
    badge.addSubview(icon)
    title.frame = NSRect(x: 60, y: 46, width: w - 60 - 62, height: 18)
    title.font = .systemFont(ofSize: 13, weight: .semibold)
    title.lineBreakMode = .byTruncatingMiddle
    percent.frame = NSRect(x: w - 62, y: 46, width: 48, height: 17)
    percent.alignment = .right
    percent.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    percent.textColor = .secondaryLabelColor
    detail.frame = NSRect(x: 60, y: 28, width: w - 74, height: 16)
    detail.font = .systemFont(ofSize: 12)
    detail.textColor = .secondaryLabelColor
    detail.lineBreakMode = .byTruncatingTail

    barView.frame = NSRect(x: 60, y: 13, width: w - 74, height: 4)
    barView.wantsLayer = true
    barView.layer?.backgroundColor = NSColor(white: 1, alpha: 0.1).cgColor
    barView.layer?.cornerRadius = 2
    barView.layer?.masksToBounds = true
    fill.frame = CGRect(x: 0, y: 0, width: 0, height: 4)
    fill.cornerRadius = 2
    fill.backgroundColor = blue.cgColor
    fill.masksToBounds = true
    shine.colors = [NSColor(white: 1, alpha: 0).cgColor, NSColor(white: 1, alpha: 0.6).cgColor, NSColor(white: 1, alpha: 0).cgColor]
    shine.startPoint = CGPoint(x: 0, y: 0.5)
    shine.endPoint = CGPoint(x: 1, y: 0.5)
    shine.frame = CGRect(x: -46, y: 0, width: 46, height: 4)
    fill.addSublayer(shine)
    sharpen(fill); sharpen(shine)
    barView.layer?.addSublayer(fill)

    let parts: [NSView] = [haloView, badge, title, percent, detail, barView]
    for part in parts { card.addSubview(part) }
    panel.contentView = card
    card.onClick = { [weak self] in
      self?.slideAway()
      onClick()
    }
  }

  func target() -> NSRect {
    let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
    let size = panel.frame.size
    return NSRect(x: area.maxX - size.width - 16, y: area.maxY - 12 - size.height - stackAbove(), width: size.width, height: size.height)
  }

  /// Requests above came or went: glide to the new spot.
  func restack() {
    guard showing else { return }
    let to = target()
    if calm { panel.setFrame(to, display: true); return }
    glideUntil = Date().addingTimeInterval(0.35)
    NSAnimationContext.runAnimationGroup { ctx in
      ctx.duration = 0.32
      ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
      panel.animator().setFrame(to, display: true)
      panel.animator().alphaValue = 1
    }
  }

  func set(show: Bool, title newTitle: String, detail newDetail: String, pct: Double, state: String, dir: String, hold: Int) {
    hideWork?.cancel()
    let ended = state == "done" || state == "failed"
    if !show || (ended && hold <= 0) {
      slideAway()
      return
    }
    var fraction = max(0, min(1, pct.isFinite ? pct : 0))
    if state == "done" { fraction = 1 }
    title.stringValue = newTitle
    detail.stringValue = newDetail
    percent.stringValue = ended ? "" : "\(Int(fraction * 100))%"
    let symbol = state == "done" ? "checkmark" : state == "failed" ? "exclamationmark"
      : state == "paused" ? "pause.fill" : dir == "out" ? "arrow.up" : "arrow.down"
    icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
    let tint: NSColor = state == "done" ? .systemGreen : state == "failed" ? .systemRed : state == "paused" ? .systemGray : blue
    CATransaction.begin()
    CATransaction.setAnimationDuration(calm ? 0 : 0.25)
    disc.fillColor = tint.cgColor
    halo.strokeColor = tint.cgColor
    CATransaction.commit()

    // The bar glides to its new length.
    CATransaction.begin()
    CATransaction.setAnimationDuration(calm ? 0 : 0.35)
    CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeOut))
    fill.frame = CGRect(x: 0, y: 0, width: barView.bounds.width * CGFloat(fraction), height: 4)
    fill.backgroundColor = tint.cgColor
    CATransaction.commit()
    shine.frame = CGRect(x: -46, y: 0, width: 46, height: 4)

    let active = state == "active"
    if active && !calm {
      if shine.animation(forKey: "sweep") == nil {
        let sweep = CABasicAnimation(keyPath: "position.x")
        sweep.fromValue = -23
        sweep.toValue = barView.bounds.width + 23
        sweep.duration = 1.3
        sweep.repeatCount = .infinity
        shine.add(sweep, forKey: "sweep")
      }
      if halo.animation(forKey: "breathe") == nil {
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 1
        grow.toValue = 1.45
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.7
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [grow, fade]
        group.duration = 1.6
        group.repeatCount = .infinity
        halo.add(group, forKey: "breathe")
      }
    } else {
      shine.removeAnimation(forKey: "sweep")
      halo.removeAnimation(forKey: "breathe")
    }

    if state != shownState {
      if state == "done" || state == "failed" { pop(badge) }
      if state == "failed" { shake() }
      shownState = state
    }

    let to = target()
    if !showing {
      showing = true
      gen += 1
      if calm {
        panel.setFrame(to, display: true)
        panel.alphaValue = 1
        panel.orderFrontRegardless()
      } else {
        // Slide down from just above the corner and fade in, with a little overshoot.
        panel.alphaValue = 0
        panel.setFrame(to.offsetBy(dx: 0, dy: 26), display: true)
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
          ctx.duration = 0.42
          ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.34, 1.45, 0.64, 1)
          panel.animator().setFrame(to, display: true)
          panel.animator().alphaValue = 1
        }
      }
    } else if panel.frame.origin != to.origin && panel.alphaValue >= 1 && Date() > glideUntil {
      panel.setFrame(to, display: true)
    }
    if ended {
      let work = DispatchWorkItem { [weak self] in self?.slideAway() }
      hideWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(500, hold)), execute: work)
    }
  }

  /// Slide up a little and fade out.
  func slideAway() {
    hideWork?.cancel()
    guard showing else { return }
    showing = false
    shownState = ""
    gen += 1
    let mine = gen
    // Nothing to animate once it's gone.
    shine.removeAnimation(forKey: "sweep")
    halo.removeAnimation(forKey: "breathe")
    if calm { panel.orderOut(nil); return }
    let from = panel.frame
    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.24
      ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
      panel.animator().setFrame(from.offsetBy(dx: 0, dy: 18), display: true)
      panel.animator().alphaValue = 0
    }, completionHandler: { [weak self] in
      guard let self = self, self.gen == mine else { return }
      self.panel.orderOut(nil)
      self.panel.alphaValue = 1
    })
  }

  /// The icon pops: shrinks, overshoots, settles. (View layers scale from their corner, so scale around the middle by hand.)
  func pop(_ v: NSView) {
    guard !calm, let layer = v.layer else { return }
    let c = CGPoint(x: v.bounds.midX, y: v.bounds.midY)
    func scaled(_ k: CGFloat) -> NSValue {
      var t = CATransform3DMakeTranslation(c.x, c.y, 0)
      t = CATransform3DScale(t, k, k, 1)
      t = CATransform3DTranslate(t, -c.x, -c.y, 0)
      return NSValue(caTransform3D: t)
    }
    let a = CAKeyframeAnimation(keyPath: "transform")
    a.values = [scaled(0.5), scaled(1.22), scaled(0.94), scaled(1)]
    a.keyTimes = [0, 0.45, 0.75, 1]
    a.duration = 0.55
    a.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeInEaseOut), CAMediaTimingFunction(name: .easeOut)]
    layer.add(a, forKey: "pop")
  }

  func shake() {
    guard !calm, let layer = card.layer else { return }
    let a = CAKeyframeAnimation(keyPath: "transform.translation.x")
    a.values = [0, -8, 8, -6, 6, -3, 3, 0]
    a.duration = 0.45
    layer.add(a, forKey: "shake")
  }
}

/// "Someone wants to send you something" cards. While Beam's window isn't in front, each request
/// slides in from the top-right corner with Accept and Decline, and stays until it's answered
/// (or the sender gives up). Several requests stack downwards.
///
/// Layout (same as the Windows card and the web sheet): who's sending (their device in a gradient disc
/// with a slow ripple), what (a tile coloured by kind of file, with the name and size), then the answers.
final class RequestCards: NSObject {
  final class Card {
    let tag: String
    let panel: NSPanel
    var answered = false
    init(tag: String, panel: NSPanel) { self.tag = tag; self.panel = panel }
  }

  /// A rounded, flat button that lights up under the pointer. Primary = Beam blue; otherwise quiet,
  /// turning red on hover (it's Decline).
  final class PillButton: NSButton {
    var primary = false
    var hovering = false { didSet { look() } }
    override var isHighlighted: Bool { didSet { look() } }
    let blue = NSColor(red: 0.18, green: 0.42, blue: 1, alpha: 1)
    let red = NSColor(red: 1, green: 0.48, blue: 0.48, alpha: 1)

    func setUp(title: String, symbol: String, primary: Bool) {
      self.primary = primary
      self.title = title
      isBordered = false
      wantsLayer = true
      layer?.cornerRadius = 9
      layer?.masksToBounds = false
      image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
      symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 11, weight: .bold)
      imagePosition = .imageLeading
      imageHugsTitle = true
      focusRingType = .none
      look()
    }

    func look() {
      let fg: NSColor = primary ? .white : (hovering ? red : NSColor(white: 0.93, alpha: 1))
      attributedTitle = NSAttributedString(string: " " + title, attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: fg])
      contentTintColor = fg
      guard let l = layer else { return }
      if primary {
        let base = hovering ? NSColor(red: 0.29, green: 0.5, blue: 1, alpha: 1) : blue
        l.backgroundColor = (isHighlighted ? base.blended(withFraction: 0.15, of: .black) ?? base : base).cgColor
        l.borderWidth = 0
        l.shadowColor = blue.cgColor
        l.shadowOpacity = hovering ? 0.55 : 0.35
        l.shadowRadius = hovering ? 9 : 6
        l.shadowOffset = CGSize(width: 0, height: -2)
      } else {
        l.backgroundColor = (hovering ? red.withAlphaComponent(isHighlighted ? 0.16 : 0.09) : NSColor(white: 1, alpha: isHighlighted ? 0.1 : 0.05)).cgColor
        l.borderWidth = 1
        l.borderColor = (hovering ? red.withAlphaComponent(0.45) : NSColor(white: 1, alpha: 0.12)).cgColor
      }
    }

    override func updateTrackingAreas() {
      super.updateTrackingAreas()
      for a in trackingAreas { removeTrackingArea(a) }
      addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
  }

  var cards: [Card] = []
  let onAnswer: (String, String) -> Void
  let onOpen: () -> Void
  var calm: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  let blue = NSColor(red: 0.36, green: 0.78, blue: 1, alpha: 1)
  let beamBlue = NSColor(red: 0.18, green: 0.42, blue: 1, alpha: 1)
  let w: CGFloat = 368, h: CGFloat = 140, gap: CGFloat = 10

  init(onAnswer: @escaping (String, String) -> Void, onOpen: @escaping () -> Void) {
    self.onAnswer = onAnswer
    self.onOpen = onOpen
    super.init()
  }

  func has(_ tag: String) -> Bool { cards.contains { $0.tag == tag } }

  /// Room the waiting requests take up in the corner, and a call when that changes.
  var stackHeight: CGFloat { CGFloat(cards.count) * (h + gap) }
  var onStackChange: (() -> Void)?

  func slot(_ i: Int) -> NSRect {
    let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
    return NSRect(x: area.maxX - w - 16, y: area.maxY - 12 - h - CGFloat(i) * (h + gap), width: w, height: h)
  }

  static func deviceSymbol(_ kind: String) -> String {
    switch kind {
    case "android", "iphone", "phone": return "iphone"
    case "ipad", "tablet": return "ipad"
    case "mac", "chromebook", "laptop": return "laptopcomputer"
    case "windows", "desktop", "allinone": return "desktopcomputer"
    case "mini": return "macmini"
    case "studio": return "macstudio"
    case "tower": return "macpro.gen3"
    default: return "globe"
    }
  }

  /// Glyph and colour for a kind of file (the page sends `kind`, see fileKind() in app.js).
  static func kindLook(_ kind: String) -> (String, NSColor) {
    switch kind {
    case "photo": return ("photo", NSColor(red: 0.36, green: 0.78, blue: 1, alpha: 1))
    case "video": return ("video", NSColor(red: 0.71, green: 0.61, blue: 1, alpha: 1))
    case "audio": return ("music.note", NSColor(red: 1, green: 0.62, blue: 0.42, alpha: 1))
    case "doc": return ("doc.text", NSColor(red: 0.56, green: 0.69, blue: 1, alpha: 1))
    case "archive": return ("archivebox", NSColor(red: 1, green: 0.82, blue: 0.4, alpha: 1))
    case "folder": return ("folder", NSColor(red: 0.29, green: 0.87, blue: 0.6, alpha: 1))
    case "text": return ("text.alignleft", NSColor(red: 0.71, green: 0.76, blue: 0.84, alpha: 1))
    case "link": return ("link", NSColor(red: 0.36, green: 0.78, blue: 1, alpha: 1))
    case "many": return ("doc.on.doc", NSColor(red: 0.56, green: 0.69, blue: 1, alpha: 1))
    default: return ("doc", NSColor(red: 0.71, green: 0.76, blue: 0.84, alpha: 1))
    }
  }

  func label(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
    let l = NSTextField(labelWithString: text)
    l.font = .systemFont(ofSize: size, weight: weight)
    l.textColor = color
    l.lineBreakMode = .byTruncatingTail
    l.maximumNumberOfLines = 1
    return l
  }

  /// `info` is the page's notify message: from, device, what, kind, size, mine (all optional).
  func show(tag: String, title: String, body: String, info: [String: Any] = [:]) {
    if has(tag) { return }
    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    panel.level = .statusBar
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    panel.appearance = NSAppearance(named: .darkAqua)
    panel.becomesKeyOnlyIfNeeded = true

    let v = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: w, height: h))
    v.material = .hudWindow
    v.blendingMode = .behindWindow
    v.state = .active
    v.wantsLayer = true
    v.layer?.cornerRadius = 16
    v.layer?.masksToBounds = true
    v.layer?.borderWidth = 1
    v.layer?.borderColor = blue.withAlphaComponent(0.3).cgColor

    // A faint blue wash from the top-left corner, so the card glows instead of sitting flat.
    let wash = NSView(frame: v.bounds)
    wash.wantsLayer = true
    let g = CAGradientLayer()
    g.frame = wash.bounds
    g.colors = [blue.withAlphaComponent(0.14).cgColor, NSColor.clear.cgColor]
    g.startPoint = CGPoint(x: 0, y: 1)
    g.endPoint = CGPoint(x: 0.7, y: 0.2)
    sharpen(g)
    wash.layer?.addSublayer(g)
    v.addSubview(wash)

    let m: CGFloat = 16
    let from = (info["from"] as? String) ?? ""
    let rich = !from.isEmpty

    // Who: the sender's device in a gradient disc, with a slow ripple while the card waits.
    let d: CGFloat = 44
    let discFrame = NSRect(x: m, y: h - m - d, width: d, height: d)
    let who = NSView(frame: discFrame.insetBy(dx: -16, dy: -16))
    who.wantsLayer = true
    let local = CGRect(x: 16, y: 16, width: d, height: d)
    if !calm {
      for i in 0..<2 {
        let wave = CAShapeLayer()
        wave.frame = local
        wave.path = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: d, height: d), transform: nil)
        wave.fillColor = nil
        wave.strokeColor = blue.cgColor
        wave.lineWidth = 1.4
        wave.opacity = 0
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 1
        grow.toValue = 1.6
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.5
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [grow, fade]
        group.duration = 2.4
        group.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        group.repeatCount = .infinity
        group.beginTime = CACurrentMediaTime() + 0.5 + Double(i) * 1.2
        group.fillMode = .backwards
        wave.add(group, forKey: "wave")
        sharpen(wave, grows: 1.6)
        who.layer?.addSublayer(wave)
      }
    }
    let discLayer = CAGradientLayer()
    discLayer.frame = local
    discLayer.cornerRadius = d / 2
    discLayer.colors = [beamBlue.cgColor, blue.cgColor]
    discLayer.startPoint = CGPoint(x: 0, y: 1)
    discLayer.endPoint = CGPoint(x: 1, y: 0)
    discLayer.borderWidth = 1
    discLayer.borderColor = NSColor(white: 1, alpha: 0.28).cgColor
    sharpen(discLayer)
    who.layer?.addSublayer(discLayer)
    let devIcon = NSImageView(frame: NSRect(x: local.minX + 11, y: local.minY + 11, width: d - 22, height: d - 22))
    devIcon.image = NSImage(systemSymbolName: Self.deviceSymbol((info["device"] as? String) ?? ""), accessibilityDescription: nil)
      ?? NSImage(systemSymbolName: "desktopcomputer", accessibilityDescription: nil) // older macOS without the newer symbols
    devIcon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 17, weight: .medium)
    devIcon.imageScaling = .scaleProportionallyDown
    devIcon.contentTintColor = .white
    who.addSubview(devIcon)
    v.addSubview(who)

    let left = m + d + 14, textW = w - left - m
    if rich {
      let mine = (info["mine"] as? Bool) ?? false
      let name = label(from, size: 14, weight: .semibold)
      name.frame = NSRect(x: left, y: h - m - 19, width: textW, height: 19)
      let sub = label(mine ? "One of your devices · wants to send you" : "wants to send you", size: 12,
                      color: mine ? NSColor(red: 0.29, green: 0.87, blue: 0.6, alpha: 0.85) : .secondaryLabelColor)
      sub.frame = NSRect(x: left, y: h - m - 37, width: textW, height: 16)

      // What: a tile with a glyph coloured by kind, the name, and the size on the right.
      let (glyph, tint) = Self.kindLook((info["kind"] as? String) ?? "")
      let chip = NSView(frame: NSRect(x: left - 2, y: h - m - 74, width: textW + 2, height: 30))
      chip.wantsLayer = true
      chip.layer?.cornerRadius = 8
      chip.layer?.backgroundColor = NSColor(white: 1, alpha: 0.055).cgColor
      chip.layer?.borderWidth = 1
      chip.layer?.borderColor = NSColor(white: 1, alpha: 0.09).cgColor
      let gbox = NSView(frame: NSRect(x: 4, y: 4, width: 22, height: 22))
      gbox.wantsLayer = true
      gbox.layer?.cornerRadius = 6
      gbox.layer?.backgroundColor = tint.withAlphaComponent(0.16).cgColor
      let gi = NSImageView(frame: gbox.bounds.insetBy(dx: 4, dy: 4))
      gi.image = NSImage(systemSymbolName: glyph, accessibilityDescription: nil)
      gi.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
      gi.imageScaling = .scaleProportionallyDown
      gi.contentTintColor = tint
      gbox.addSubview(gi)
      chip.addSubview(gbox)
      let sizeText = (info["size"] as? String) ?? ""
      let size = label(sizeText, size: 11.5, color: .secondaryLabelColor)
      size.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
      size.alignment = .right
      size.sizeToFit()
      let sw = sizeText.isEmpty ? 0 : size.frame.width
      size.frame = NSRect(x: chip.frame.width - 8 - sw, y: 7, width: sw, height: 16)
      var what = (info["what"] as? String) ?? ""
      if what.hasPrefix("the folder \"") { what = String(what.dropFirst(12)) }
      what = what.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
      let whatLabel = label(what, size: 12.5, weight: .medium)
      whatLabel.lineBreakMode = .byTruncatingMiddle
      whatLabel.frame = NSRect(x: 34, y: 7, width: chip.frame.width - 34 - 12 - sw, height: 16)
      chip.addSubview(whatLabel)
      chip.addSubview(size)
      for part in [name, sub, chip] as [NSView] { v.addSubview(part) }
    } else {
      // An older page sent just a sentence: show it as before.
      let t = NSTextField(wrappingLabelWithString: title)
      t.frame = NSRect(x: left, y: h - m - 38, width: textW, height: 38)
      t.font = .systemFont(ofSize: 13, weight: .semibold)
      t.maximumNumberOfLines = 2
      t.lineBreakMode = .byTruncatingTail
      let b = label(body, size: 11.5, color: .secondaryLabelColor)
      b.frame = NSRect(x: left, y: h - m - 58, width: textW, height: 16)
      v.addSubview(t)
      v.addSubview(b)
    }

    let bw: CGFloat = 100, bh: CGFloat = 32
    let accept = PillButton(frame: NSRect(x: w - m - bw, y: 14, width: bw, height: bh))
    accept.setUp(title: "Accept", symbol: "arrow.down", primary: true)
    accept.keyEquivalent = "\r"
    let decline = PillButton(frame: NSRect(x: w - m - bw - 8 - bw, y: 14, width: bw, height: bh))
    decline.setUp(title: "Decline", symbol: "xmark", primary: false)
    let open = NSButton(title: "Open Beam", target: nil, action: nil)
    open.isBordered = false
    open.font = .systemFont(ofSize: 12, weight: .medium)
    open.contentTintColor = blue
    open.frame = NSRect(x: m - 4, y: 19, width: 84, height: 22)

    for part in [decline, accept, open] as [NSView] { v.addSubview(part) }
    panel.contentView = v
    let card = Card(tag: tag, panel: panel)
    accept.target = self; accept.action = #selector(tapped(_:)); accept.identifier = NSUserInterfaceItemIdentifier("accept|" + tag)
    decline.target = self; decline.action = #selector(tapped(_:)); decline.identifier = NSUserInterfaceItemIdentifier("decline|" + tag)
    open.target = self; open.action = #selector(tapped(_:)); open.identifier = NSUserInterfaceItemIdentifier("open|" + tag)
    cards.append(card)
    onStackChange?()

    // Slide in from the right edge and fade up, with one soft overshoot.
    let to = slot(cards.count - 1)
    if calm {
      panel.setFrame(to, display: true)
      panel.orderFrontRegardless()
    } else {
      panel.alphaValue = 0
      panel.setFrame(to.offsetBy(dx: 48, dy: 0), display: true)
      panel.orderFrontRegardless()
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.42
        ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 1.25, 0.5, 1)
        panel.animator().setFrame(to, display: true)
        panel.animator().alphaValue = 1
      }
    }
    NSSound(named: "Glass")?.play()
  }

  @objc func tapped(_ sender: NSButton) {
    let parts = (sender.identifier?.rawValue ?? "").split(separator: "|", maxSplits: 1).map(String.init)
    guard parts.count == 2 else { return }
    let (what, tag) = (parts[0], parts[1])
    if what == "open" { onOpen(); close(tag); return }
    if let c = cards.first(where: { $0.tag == tag }) { c.answered = true }
    onAnswer(tag, what)
    close(tag)
  }

  /// Slides a card away (answered, cancelled, timed out or handled in Beam's window) and moves the rest up.
  func close(_ tag: String) {
    guard let i = cards.firstIndex(where: { $0.tag == tag }) else { return }
    let card = cards.remove(at: i)
    onStackChange?()
    let p = card.panel
    if calm { p.orderOut(nil) } else {
      let from = p.frame
      NSAnimationContext.runAnimationGroup({ ctx in
        ctx.duration = 0.22
        ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
        p.animator().setFrame(from.offsetBy(dx: 56, dy: 0), display: true)
        p.animator().alphaValue = 0
      }, completionHandler: { p.orderOut(nil) })
    }
    for (j, c) in cards.enumerated() {
      let to = slot(j)
      if calm { c.panel.setFrame(to, display: true) } else {
        NSAnimationContext.runAnimationGroup { ctx in
          ctx.duration = 0.32
          ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
          c.panel.animator().setFrame(to, display: true)
        }
      }
    }
  }

}

/// Drop folders: watches chosen folders and hands newly saved files to the page, which sends them to
/// that folder's device. Files stay where they are; Beam remembers what it already sent.
final class DropFolders {
  struct Folder: Codable { var path: String; var to: String; var toName: String }
  var folders: [Folder] = []
  var sent = Set<String>()                 // "path|size|modified" already sent (or there when the folder was added)
  var lastLook: [String: String] = [:]     // path -> key at the previous look: unchanged twice in a row = done saving
  var inFlight: [String: (keys: [String], paths: [String], folder: String)] = [:]
  var busy = Set<String>()
  var retryAfter: [String: Date] = [:]
  var timer: Timer?
  weak var app: AppDelegate?
  static let skip: Set<String> = ["tmp", "part", "crdownload", "download", "partial", "icloud", "sb"]

  init() {
    if let data = UserDefaults.standard.data(forKey: "dropFolders"), let f = try? JSONDecoder().decode([Folder].self, from: data) { folders = f }
    sent = Set(UserDefaults.standard.stringArray(forKey: "dropSent") ?? [])
  }

  func save() {
    UserDefaults.standard.set(try? JSONEncoder().encode(folders), forKey: "dropFolders")
    var list = Array(sent)
    if list.count > 20000 { list = Array(list.suffix(20000)) }
    UserDefaults.standard.set(list, forKey: "dropSent")
  }

  func start() {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.tick() }
  }

  /// The files directly inside a folder (not hidden, not half-downloaded), with a key that changes if the file does.
  func files(in dir: String) -> [(url: URL, key: String)] {
    let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
    guard let items = try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: dir), includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) else { return [] }
    var out: [(URL, String)] = []
    for f in items {
      guard let v = try? f.resourceValues(forKeys: Set(keys)), v.isRegularFile == true else { continue }
      if Self.skip.contains(f.pathExtension.lowercased()) || f.lastPathComponent.hasPrefix("~$") { continue }
      let mod = Int((v.contentModificationDate ?? Date()).timeIntervalSince1970)
      out.append((f, "\(f.path)|\(v.fileSize ?? 0)|\(mod)"))
    }
    return out
  }

  func add(path: String, to: String, toName: String) {
    for f in files(in: path) { sent.insert(f.key) } // what's already there isn't sent
    folders.removeAll { $0.path == path }
    folders.append(Folder(path: path, to: to, toName: toName))
    save()
    report()
  }

  func remove(path: String) {
    folders.removeAll { $0.path == path }
    save()
    report()
  }

  func report() {
    guard let app = app else { return }
    let list = folders.map { ["path": $0.path, "name": URL(fileURLWithPath: $0.path).lastPathComponent, "to": $0.to, "toName": $0.toName] }
    if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) {
      app.js("beamNative.dropFolders(\(json))")
    }
  }

  func tick() {
    guard let app = app, app.pageReady else { return }
    for f in folders {
      if let r = retryAfter[f.path], r > Date() { continue }
      var ready: [(url: URL, key: String)] = []
      for file in files(in: f.path) {
        if sent.contains(file.key) || busy.contains(file.url.path) { continue }
        if lastLook[file.url.path] == file.key { ready.append(file) } else { lastLook[file.url.path] = file.key }
        if ready.count >= 500 { break }
      }
      guard !ready.isEmpty else { continue }
      let batch = UUID().uuidString
      inFlight[batch] = (ready.map { $0.key }, ready.map { $0.url.path }, f.path)
      for r in ready { busy.insert(r.url.path) }
      var list: [[String: Any]] = []
      for (u, _) in ready {
        let fid = UUID().uuidString
        app.shared[fid] = u
        let size = (try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let type = UTType(filenameExtension: u.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        list.append(["fid": fid, "name": u.lastPathComponent, "size": size, "type": type, "path": ""])
      }
      if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) {
        app.js("beamNative.dropSend(\(json), \(app.q(f.to)), \(app.q(batch)), \(app.q(URL(fileURLWithPath: f.path).lastPathComponent)))")
      }
    }
  }

  /// The page says how a batch went. Sent (or declined): never send those files again. Otherwise try again in a minute.
  func done(batch: String, result: String) {
    guard let b = inFlight.removeValue(forKey: batch) else { return }
    for p in b.paths { busy.remove(p) }
    if result == "done" || result == "declined" {
      sent.formUnion(b.keys)
      save()
    } else {
      retryAfter[b.folder] = Date().addingTimeInterval(60)
    }
  }
}

/// Synced folders: one folder kept the same on two of my computers. Both apps watch their copy
/// (subfolders too) and send new or changed files to the other. Nothing is ever deleted; when both
/// changed, the newer file wins. A ledger of "size|modified" per file keeps files from bouncing back.
final class SyncFolders {
  struct Sync: Codable { var id: String; var name: String; var path: String; var peer: String; var peerName: String; var active: Bool }
  var syncs: [Sync] = []
  var ledger: [String: [String: String]] = [:]   // sync id -> relative path -> key last sent or received
  var lastLook: [String: String] = [:]
  var busy = Set<String>()
  var inFlight: [String: (sid: String, rels: [String], keys: [String])] = [:]
  var retryAfter: [String: Date] = [:]
  var dirty = Set<String>(), pending = Set<String>()
  var lastFull: [String: Date] = [:]
  var stream: FSEventStreamRef?
  var timer: Timer?
  weak var app: AppDelegate?

  init() {
    if let data = UserDefaults.standard.data(forKey: "syncFolders"), let f = try? JSONDecoder().decode([Sync].self, from: data) { syncs = f }
    for x in syncs { ledger[x.id] = UserDefaults.standard.dictionary(forKey: "syncLedger." + x.id) as? [String: String] ?? [:] }
  }

  func save(ledgerOf sid: String? = nil) {
    UserDefaults.standard.set(try? JSONEncoder().encode(syncs), forKey: "syncFolders")
    if let sid = sid { UserDefaults.standard.set(ledger[sid] ?? [:], forKey: "syncLedger." + sid) }
  }

  func start() {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.tick() }
    watch()
  }

  /// Ask macOS to say when anything inside the synced folders changes.
  func watch() {
    if let st = stream { FSEventStreamStop(st); FSEventStreamInvalidate(st); FSEventStreamRelease(st); stream = nil }
    let paths = syncs.map { $0.path }
    guard !paths.isEmpty else { return }
    var ctx = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(), retain: nil, release: nil, copyDescription: nil)
    let cb: FSEventStreamCallback = { _, info, n, raw, _, _ in
      guard let info = info else { return }
      let me = Unmanaged<SyncFolders>.fromOpaque(info).takeUnretainedValue()
      let changed = (unsafeBitCast(raw, to: NSArray.self) as? [String]) ?? []
      me.touched(changed.isEmpty ? nil : changed)
    }
    guard let st = FSEventStreamCreate(nil, cb, &ctx, paths as CFArray, FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 1.0,
                                       FSEventStreamCreateFlags(kFSEventStreamCreateFlagUseCFTypes | kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer)) else { return }
    FSEventStreamSetDispatchQueue(st, .main)
    FSEventStreamStart(st)
    stream = st
  }

  func touched(_ paths: [String]?) {
    for x in syncs {
      if let paths = paths, !paths.contains(where: { $0 == x.path || $0.hasPrefix(x.path + "/") || x.path.hasPrefix($0) }) { continue }
      dirty.insert(x.id)
    }
  }

  /// Whether this file is just as it was when it last synced (so a newer copy from the other side can replace it).
  func unchanged(sid: String, rel: String, url: URL) -> Bool {
    guard let v = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]), let l = ledger[sid]?[rel] else { return false }
    return l == Self.key(v.fileSize ?? 0, v.contentModificationDate ?? Date())
  }

  func report() {
    guard let app = app else { return }
    let list = syncs.map { ["id": $0.id, "name": $0.name, "path": $0.path, "peer": $0.peer, "peerName": $0.peerName, "active": $0.active] as [String: Any] }
    if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) { app.js("beamNative.syncs(\(json))") }
  }

  static func key(_ size: Int, _ mod: Date) -> String { "\(size)|\(Int(mod.timeIntervalSince1970))" }

  /// Every file in the folder and its subfolders (no hidden, temporary or half-written files), by relative path.
  func walk(_ root: String) -> [(rel: String, url: URL, key: String, mtime: Date, changed: Date)] {
    let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .attributeModificationDateKey]
    let base = URL(fileURLWithPath: root).standardizedFileURL
    guard let en = FileManager.default.enumerator(at: base, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
    var out: [(String, URL, String, Date, Date)] = []
    for case let f as URL in en {
      if en.level > 20 { en.skipDescendants(); continue }
      guard let v = try? f.resourceValues(forKeys: Set(keys)), v.isRegularFile == true else { continue }
      if DropFolders.skip.contains(f.pathExtension.lowercased()) || f.lastPathComponent.hasPrefix("~$") { continue }
      let full = f.standardizedFileURL.path
      guard full.hasPrefix(base.path + "/") else { continue }
      let mod = v.contentModificationDate ?? Date()
      // "changed" is when the file last changed on this Mac: dragging in a replacement keeps the file's
      // old modified date, but its status-change time is now.
      out.append((String(full.dropFirst(base.path.count + 1)), f, Self.key(v.fileSize ?? 0, mod), mod, max(mod, v.attributeModificationDate ?? mod)))
      if out.count >= 50000 { break }
    }
    return out
  }

  func tick() {
    guard let app = app, app.pageReady else { return }
    for x in syncs where x.active {
      if let r = retryAfter[x.id], r > Date() { continue }
      if inFlight.values.contains(where: { $0.sid == x.id }) { continue }   // one batch at a time per folder
      // Only look through the folder when macOS says something in it changed (or files are still
      // settling, or a batch needs another go), plus a full check every 5 minutes just in case.
      let due = Date().timeIntervalSince(lastFull[x.id] ?? .distantPast) > 300
      guard dirty.contains(x.id) || pending.contains(x.id) || due else { continue }
      dirty.remove(x.id); pending.remove(x.id)
      if due { lastFull[x.id] = Date() }
      var isDir: ObjCBool = false
      guard FileManager.default.fileExists(atPath: x.path, isDirectory: &isDir), isDir.boolValue else { continue }
      let known = ledger[x.id] ?? [:]
      var ready: [(rel: String, url: URL, key: String, mtime: Date, changed: Date)] = []
      for f in walk(x.path) {
        let look = x.id + "|" + f.rel
        if known[f.rel] == f.key || busy.contains(look) { lastLook.removeValue(forKey: look); continue }
        if lastLook[look] == f.key { ready.append(f) } else { lastLook[look] = f.key; pending.insert(x.id) }   // unchanged twice in a row: done saving
        if ready.count >= 500 { pending.insert(x.id); break }
      }
      guard !ready.isEmpty else { continue }
      let batch = UUID().uuidString
      inFlight[batch] = (x.id, ready.map { $0.rel }, ready.map { $0.key })
      var list: [[String: Any]] = []
      for f in ready {
        busy.insert(x.id + "|" + f.rel)
        let fid = UUID().uuidString
        app.shared[fid] = f.url
        let size = (try? f.url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let type = UTType(filenameExtension: f.url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let dir = (f.rel as NSString).deletingLastPathComponent
        list.append(["fid": fid, "name": f.url.lastPathComponent, "size": size, "type": type, "path": dir,
                     "mtime": Int(f.mtime.timeIntervalSince1970 * 1000), "ctime": Int(f.changed.timeIntervalSince1970 * 1000)])
      }
      if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) {
        app.js("beamNative.syncSend(\(json), \(app.q(x.peer)), \(app.q(batch)), \(app.q(x.id)))")
      }
    }
  }

  func done(batch: String, result: String) {
    guard let b = inFlight.removeValue(forKey: batch) else { return }
    for r in b.rels { busy.remove(b.sid + "|" + r) }
    if result == "done" {
      var l = ledger[b.sid] ?? [:]
      for (r, k) in zip(b.rels, b.keys) { l[r] = k }
      ledger[b.sid] = l
      save(ledgerOf: b.sid)
    } else {
      retryAfter[b.sid] = Date().addingTimeInterval(result == "offline" ? 20 : result == "declined" ? 600 : 60)
      pending.insert(b.sid)
    }
  }

  func sync(_ id: String) -> Sync? { syncs.first { $0.id == id } }

  func add(_ x: Sync) {
    syncs.removeAll { $0.id == x.id }
    syncs.append(x)
    ledger[x.id] = ledger[x.id] ?? [:]
    save(ledgerOf: x.id)
    report()
    watch()
    dirty.insert(x.id)
  }

  func activate(id: String, peer: String) {
    guard let i = syncs.firstIndex(where: { $0.id == id && $0.peer == peer }) else { return }
    syncs[i].active = true
    save()
    report()
    dirty.insert(id)
  }

  func remove(id: String) {
    syncs.removeAll { $0.id == id }
    ledger.removeValue(forKey: id)
    UserDefaults.standard.removeObject(forKey: "syncLedger." + id)
    save()
    report()
    watch()
  }

  /// A file arrived and was saved into the folder: remember it so it isn't sent straight back.
  func received(sid: String, rel: String, url: URL) {
    guard let v = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]) else { return }
    var l = ledger[sid] ?? [:]
    l[rel] = Self.key(v.fileSize ?? 0, v.contentModificationDate ?? Date())
    ledger[sid] = l
    save(ledgerOf: sid)
  }
}

/// The key WebKit uses to lock the page's saved keys (this Mac's sign-in). Kept in a private file
/// in Beam's Application Support folder, readable only by this Mac user, so nothing ever has to
/// ask the keychain (and no password prompt can appear). Beam's earlier keychain copy, if it can
/// be read without asking, is moved over so this Mac stays signed in.
enum MasterKey {
  static var cached: Data?

  static var dir: URL {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Beam", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return dir
  }
  static var file: URL { dir.appendingPathComponent("webcrypto.key") }

  /// Writes a file in Beam's folder that only this Mac user can read.
  static func writePrivate(_ data: Data, name: String) {
    let url = dir.appendingPathComponent(name)
    do {
      try data.write(to: url, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    } catch { NSLog("Beam: couldn't save \(name): \(error)") }
  }

  static func get() -> Data? {
    if let k = cached { return k }
    if let k = try? Data(contentsOf: file), k.count == 16 { cached = k; return k }
    var key = quietKeychainRead() ?? Data()
    if key.count != 16 {
      key = Data(count: 16)
      guard key.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }) == errSecSuccess else { return nil }
    }
    do {
      try key.write(to: file, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    } catch { NSLog("Beam: couldn't save the WebCrypto key: \(error)") }
    cached = key
    return key
  }

  /// The copy the previous version kept in the keychain, only if it can be read without any prompt.
  static func quietKeychainRead() -> Data? {
    SecKeychainSetUserInteractionAllowed(false)
    defer { SecKeychainSetUserInteractionAllowed(true) }
    let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.beam.mac.webcrypto",
                            kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
    var out: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data, d.count == 16 else { return nil }
    return d
  }
}

/// A see-through strip over the top of the window: drag it to move the window, double-click to zoom
/// (or minimize, following the "double-click a window's title bar" setting).
final class DragStrip: NSView {
  override func mouseDown(with e: NSEvent) {
    guard let w = window else { return }
    if e.clickCount == 2 {
      let action = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?["AppleActionOnDoubleClick"] as? String
      if action == "Minimize" { w.miniaturize(nil) } else if action != "None" { w.zoom(nil) }
      return
    }
    w.performDrag(with: e)
  }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// What lets a transfer carry on after Beam or the Mac restarts: which files each outgoing transfer is
/// sending, and where each half-received file is. Kept in Beam's own folder (resume.json, readable only by
/// this Mac user); anything older than two days is dropped.
enum ResumeStore {
  struct Files: Codable { var srcs: [String?]; var at: Double }
  struct Part: Codable { var path: String; var at: Double }
  struct Store: Codable { var files: [String: Files] = [:]; var partials: [String: Part] = [:] }
  static var cache: Store?
  static var now: Double { Date().timeIntervalSince1970 * 1000 }

  static func load() -> Store {
    if let c = cache { return c }
    var s = Store()
    if let data = try? Data(contentsOf: MasterKey.dir.appendingPathComponent("resume.json")),
       let x = try? JSONDecoder().decode(Store.self, from: data) { s = x }
    let cut = now - 2 * 86_400_000
    s.files = s.files.filter { $0.value.at >= cut }
    s.partials = s.partials.filter { $0.value.at >= cut }
    cache = s
    return s
  }
  static func save(_ s: Store) {
    cache = s
    if let data = try? JSONEncoder().encode(s) { MasterKey.writePrivate(data, name: "resume.json") }
  }
  static func keepFiles(_ tid: String, _ srcs: [String?]) { var s = load(); s.files[tid] = Files(srcs: srcs, at: now); save(s) }
  static func files(_ tid: String) -> [String?]? { load().files[tid]?.srcs }
  static func forgetFiles(_ tid: String) { var s = load(); if s.files.removeValue(forKey: tid) != nil { save(s) } }
  static func keepPartial(_ id: String, _ path: String) { var s = load(); s.partials[id] = Part(path: path, at: now); save(s) }
  static func partial(_ id: String) -> String? { load().partials[id]?.path }
  static func forgetPartial(_ id: String) { var s = load(); if s.partials.removeValue(forKey: id) != nil { save(s) } }
}

/// Beam's screens, built into the app (Contents/Resources/web, copied from web/ when the app is built).
/// The window shows them from beam-app://beam/ so it opens and works without the internet; only the
/// connection to Beam's server (and the transfers themselves) go over the network.
final class LocalPages: NSObject, WKURLSchemeHandler {
  static let scheme = "beam-app"
  static let page = URL(string: "beam-app://beam/index.html?app=mac")!
  static var root: URL? { Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true).standardizedFileURL }
  static var available: Bool {
    guard let r = root else { return false }
    return FileManager.default.fileExists(atPath: r.appendingPathComponent("index.html").path)
  }
  static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8",
                      "svg": "image/svg+xml", "png": "image/png", "woff2": "font/woff2", "json": "application/json", "txt": "text/plain; charset=utf-8"]

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    guard let url = task.request.url, let root = Self.root else { task.didFailWithError(URLError(.badURL)); return }
    var path = url.path
    while path.hasPrefix("/") { path.removeFirst() }
    if path.isEmpty { path = "index.html" }
    let file = root.appendingPathComponent(path).standardizedFileURL
    // Only files inside the app's web folder.
    guard !path.contains(".."), file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else {
      if let r = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/plain"]) {
        task.didReceive(r); task.didReceive(Data("Not found".utf8)); task.didFinish()
      } else { task.didFailWithError(URLError(.fileDoesNotExist)) }
      return
    }
    let port = serverURL.port.map { ":\($0)" } ?? ""
    let host = (serverURL.host ?? "") + port
    let origin = "\(serverURL.scheme ?? "https")://\(host)"
    let ws = (serverURL.scheme == "http" ? "ws://" : "wss://") + host
    let headers = [
      "Content-Type": Self.types[file.pathExtension.lowercased()] ?? "application/octet-stream",
      "Content-Length": String(data.count),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      // The same rules the server's copy has, plus permission to talk to the server.
      "Content-Security-Policy": "default-src 'self'; connect-src 'self' \(origin) \(ws) blob:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'",
    ]
    guard let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
      task.didFailWithError(URLError(.cannotParseResponse)); return
    }
    task.didReceive(r)
    task.didReceive(data)
    task.didFinish()
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// Lets the page read a shared Finder file piece by piece (so big videos never load all at once).
final class FileReader: NSObject, WKScriptMessageHandlerWithReply {
  weak var app: AppDelegate?
  init(_ app: AppDelegate) { self.app = app }
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
    guard m.frameInfo.isMainFrame, isBeamPage(m.frameInfo.securityOrigin),
          let d = m.body as? [String: Any], let fid = d["fid"] as? String, let url = app?.shared[fid],
          let off = (d["off"] as? NSNumber)?.uint64Value, let len = (d["len"] as? NSNumber)?.intValue, len > 0, len <= 8 << 20
    else { replyHandler(nil, "bad request"); return }
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        try h.seek(toOffset: off)
        let data = try h.read(upToCount: len) ?? Data()
        let b64 = data.base64EncodedString()
        DispatchQueue.main.async { replyHandler(b64, nil) }
      } catch {
        DispatchQueue.main.async { replyHandler(nil, "read failed") }
      }
    }
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKUIDelegate,
  WKNavigationDelegate, UNUserNotificationCenterDelegate, NSDraggingDestination {
  var shared: [String: URL] = [:]   // files handed to Beam from Finder, by id
  var busy = false                   // a transfer is running (don't restart for an update)
  lazy var updater = Updater(self)
  lazy var popup = ProgressPopup(onClick: { [weak self] in self?.showWindow() })
  let drops = DropFolders()
  let syncer = SyncFolders()
  var syncSaves: [String: (sid: String, rel: String, final: URL, mtime: Double, ctime: Double)] = [:]
  lazy var requests = RequestCards(
    onAnswer: { [weak self] tag, what in
      guard let self = self else { return }
      self.js("beamNative.action(\(self.q(tag)), \(self.q(what)))")
    },
    onOpen: { [weak self] in self?.showWindow() })
  var pendingShare: [URL] = []
  var pageReady = false
  var statusItem: NSStatusItem!
  var window: NSWindow!
  var web: WKWebView!
  var saves: [String: (handle: FileHandle, url: URL)] = [:]
  var savedPaths = Set<String>()
  var activity: NSObjectProtocol?
  var online = false
  var loginItem: NSMenuItem!

  func applicationDidFinishLaunching(_ n: Notification) {
    // Stop macOS from napping the app, so it stays reachable.
    activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "Stay reachable for Beam")
    popup.stackAbove = { [weak self] in self?.requests.stackHeight ?? 0 }
    requests.onStackChange = { [weak self] in self?.popup.restack() }
    buildMainMenu()
    buildWindow()
    buildStatusItem()
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    let accept = UNNotificationAction(identifier: "accept", title: "Accept", options: [])
    let decline = UNNotificationAction(identifier: "decline", title: "Decline", options: [.destructive])
    center.setNotificationCategories([UNNotificationCategory(identifier: "request", actions: [accept, decline], intentIdentifiers: [], options: [])])
    center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    if !UserDefaults.standard.bool(forKey: "launchedBefore") {
      UserDefaults.standard.set(true, forKey: "launchedBefore")
      try? SMAppService.mainApp.register()
      showWindow()
    }
    updateLoginItem()
    // Finder: right-click → Services (or Quick Actions) → "Send with Beam"
    NSApp.servicesProvider = self
    NSUpdateDynamicServices()
    updater.start()
    drops.app = self
    drops.start()
    syncer.app = self
    syncer.start()
  }

  // MARK: - Sending files from Finder

  /// Finder → Services → "Send with Beam"
  @objc func sendFiles(_ pboard: NSPasteboard, userData: String?, error: AutoreleasingUnsafeMutablePointer<NSString?>) {
    let urls = pboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    share(urls)
  }

  /// Finder → Open With → Beam, or files dropped on the app
  func application(_ application: NSApplication, open urls: [URL]) { share(urls) }

  // Files dropped on the menu bar icon
  func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { .copy }
  func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation { .copy }
  func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    share(urls)
    return !urls.isEmpty
  }

  func share(_ urls: [URL]) {
    // Folders are sent as their files, each tagged with its path inside the folder.
    var files: [(URL, String)] = []
    let fm = FileManager.default
    for u in urls {
      let v = try? u.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey])
      if v?.isRegularFile == true { files.append((u, "")) }
      else if v?.isDirectory == true, let e = fm.enumerator(at: u, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles]) {
        let baseLen = u.deletingLastPathComponent().path.count + 1
        for case let f as URL in e {
          if files.count >= 5000 { break }
          guard (try? f.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
          let rel = String(f.deletingLastPathComponent().path.dropFirst(baseLen))
          files.append((f, rel))
        }
      }
    }
    guard !files.isEmpty else { return }
    showWindow()
    if !pageReady { pendingShare += urls; return }
    var list: [[String: Any]] = []
    for (u, rel) in files {
      let fid = UUID().uuidString
      shared[fid] = u
      let size = (try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
      let type = UTType(filenameExtension: u.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
      // src: where it is on this Mac, so the page can ask for it again after a restart (see keepFiles).
      list.append(["fid": fid, "name": u.lastPathComponent, "size": size, "type": type, "path": rel, "src": u.standardizedFileURL.path])
    }
    if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) {
      js("beamNative.share(\(json))")
    }
  }

  // WebKit keeps the page's saved encryption keys locked with a "WebCrypto Master Key" in the
  // keychain, and its own item asks for the Mac password every time Beam starts. Beam hands WebKit
  // that key itself instead, from a keychain item Beam owns (which never prompts).
  @objc(_webCryptoMasterKeyForWebView:)
  func webCryptoMasterKey(_ webView: WKWebView) -> Data? { MasterKey.get() }
  @objc(_webCryptoMasterKeyForWebView:completionHandler:)
  func webCryptoMasterKey(_ webView: WKWebView, completionHandler: @escaping (Data?) -> Void) { completionHandler(MasterKey.get()) }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    pageReady = true
    if !pendingShare.isEmpty {
      let p = pendingShare
      pendingShare = []
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.share(p) }
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    showWindow()
    return true
  }

  // MARK: - UI

  func buildMainMenu() {
    // Needed so copy/paste work in text fields even though the app has no menu bar of its own.
    let main = NSMenu()
    let appItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    appMenu.addItem(withTitle: "Quit Beam", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    main.addItem(appItem)
    let editItem = NSMenuItem()
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit
    main.addItem(editItem)
    NSApp.mainMenu = main
  }

  /// This Mac's model as Apple names it ("Mac Studio (2022)", "MacBook Pro (14-inch, 2021)"), the same name
  /// Screen Sharing and System Information show. Apple silicon Macs keep it in the device tree; Intel Macs
  /// only have an identifier like "iMac20,1", which is turned into "iMac".
  static func machineModel() -> String {
    let entry = IORegistryEntryFromPath(kIOMainPortDefault, "IODeviceTree:/product")
    if entry != 0 {
      defer { IOObjectRelease(entry) }
      if let raw = IORegistryEntryCreateCFProperty(entry, "product-name" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue(),
         let data = raw as? Data,
         let name = String(data: data, encoding: .utf8)?.replacingOccurrences(of: "\0", with: "").trimmingCharacters(in: .whitespaces),
         !name.isEmpty { return clean(name) }
    }
    var size = 0
    sysctlbyname("hw.model", nil, &size, nil, 0)
    guard size > 0 else { return "" }
    var buf = [CChar](repeating: 0, count: size)
    sysctlbyname("hw.model", &buf, &size, nil, 0)
    let id = String(cString: buf)
    let family = String(id.prefix { $0.isLetter })
    let names = ["MacBookPro": "MacBook Pro", "MacBookAir": "MacBook Air", "MacBook": "MacBook", "iMac": "iMac", "iMacPro": "iMac Pro", "Macmini": "Mac mini", "MacPro": "Mac Pro"]
    return names[family] ?? ""
  }

  /// Keeps only plain characters, so the name is safe to hand to the page.
  private static func clean(_ s: String) -> String {
    String(s.filter { $0.isLetter || $0.isNumber || " (),.-".contains($0) }.prefix(40))
  }

  /// What this Mac physically is: laptop (MacBook), allinone (iMac), mini, studio, tower (Mac Pro),
  /// going by its model name, or by whether it has a built-in battery if the name doesn't say.
  static func machineForm() -> String {
    let m = machineModel().lowercased()
    if m.contains("macbook") { return "laptop" }
    if m.hasPrefix("imac") { return "allinone" }
    if m.contains("mac mini") { return "mini" }
    if m.contains("mac studio") { return "studio" }
    if m.contains("mac pro") { return "tower" }
    return hasBattery() ? "laptop" : "desktop"
  }

  /// True if this Mac has a built-in battery (a MacBook).
  static func hasBattery() -> Bool {
    guard let blob = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          let arr = IOPSCopyPowerSourcesList(blob)?.takeRetainedValue() else { return false }
    for src in (arr as NSArray) {
      guard let desc = IOPSGetPowerSourceDescription(blob, src as AnyObject)?.takeUnretainedValue() else { continue }
      if ((desc as NSDictionary)["Type"] as? String) == "InternalBattery" { return true }
    }
    return false
  }

  /// This Mac's IPv4 addresses on its local networks.
  static func lanAddresses() -> [String] {
    var out: [String] = []
    var head: UnsafeMutablePointer<ifaddrs>? = nil
    guard getifaddrs(&head) == 0 else { return out }
    defer { freeifaddrs(head) }
    var next = head
    while let p = next {
      next = p.pointee.ifa_next
      guard let addr = p.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
      let flags = Int32(bitPattern: p.pointee.ifa_flags)
      guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }
      var host = [CChar](repeating: 0, count: 256)
      guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
      let ip = String(cString: host)
      if !ip.hasPrefix("169.254.") && !out.contains(ip) { out.append(ip) }
    }
    return out
  }

  func buildWindow() {
    let config = WKWebViewConfiguration()
    // Tell the page what this Mac is, before any of its code runs, so other devices show the right icon.
    let serverBase = serverURL.absoluteString.hasSuffix("/") ? String(serverURL.absoluteString.dropLast()) : serverURL.absoluteString
    config.userContentController.addUserScript(WKUserScript(source: "window.beamForm = \"\(Self.machineForm())\"; window.beamModel = \"\(Self.machineModel())\"; window.beamServer = \"\(serverBase)\";", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    if usingLocalPages { config.setURLSchemeHandler(LocalPages(), forURLScheme: LocalPages.scheme) }
    config.userContentController.add(self, name: "beam")
    config.userContentController.addScriptMessageHandler(FileReader(self), contentWorld: .page, name: "beamFile")
    config.websiteDataStore = .default()
    // Let transfers use this Mac's real local address. By default WebKit hides it, which can push transfers
    // between two computers on the same network onto the relay. Skipped if this macOS doesn't have the setting.
    let hideAddresses = NSSelectorFromString("_setICECandidateFilteringEnabled:")
    if config.preferences.responds(to: hideAddresses) { _ = config.preferences.perform(hideAddresses, with: nil) } // nil = off
    if #available(macOS 14.0, *) {
      config.preferences.inactiveSchedulingPolicy = .none // keep running while hidden
    }
    web = WKWebView(frame: NSRect(x: 0, y: 0, width: 440, height: 680), configuration: config)
    web.uiDelegate = self
    web.navigationDelegate = self
    web.setValue(false, forKey: "drawsBackground")
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 680),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                      backing: .buffered, defer: false)
    window.title = "Beam"
    window.titlebarAppearsTransparent = true
    window.backgroundColor = NSColor(red: 0.059, green: 0.086, blue: 0.149, alpha: 1)
    window.appearance = NSAppearance(named: .darkAqua)
    window.isReleasedWhenClosed = false
    window.minSize = NSSize(width: 340, height: 480)
    window.delegate = self
    // The page fills the title bar, so a see-through strip along the top lets the window be dragged
    // (and double-clicked to zoom) like any other Mac window.
    let box = NSView(frame: web.frame)
    web.autoresizingMask = [.width, .height]
    box.addSubview(web)
    let strip = DragStrip(frame: NSRect(x: 0, y: web.frame.height - 32, width: web.frame.width, height: 32))
    strip.autoresizingMask = [.width, .minYMargin]
    box.addSubview(strip)
    window.contentView = box
    window.center()
    window.setFrameAutosaveName("BeamMain")
    web.load(URLRequest(url: usingLocalPages ? LocalPages.page : URL(string: serverURL.absoluteString + "/?app=mac")!))
  }

  func buildStatusItem() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let b = statusItem.button {
      let img = NSImage(systemSymbolName: "dot.radiowaves.left.and.right", accessibilityDescription: "Beam")
      img?.isTemplate = true
      b.image = img
      b.appearsDisabled = true
    }
    let menu = NSMenu()
    menu.addItem(withTitle: "Open Beam", action: #selector(openFromMenu), keyEquivalent: "")
    menu.addItem(.separator())
    loginItem = menu.addItem(withTitle: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
    menu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "")
    menu.addItem(withTitle: "Check for Updates…", action: #selector(checkUpdates), keyEquivalent: "")
    let ver = menu.addItem(withTitle: "Version 1.0.\(Updater.current)", action: nil, keyEquivalent: "")
    ver.isEnabled = false
    menu.addItem(.separator())
    menu.addItem(withTitle: "Quit Beam", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    for item in menu.items where item.action != #selector(NSApplication.terminate(_:)) { item.target = self }
    statusItem.menu = menu
    // Accept files dropped onto the menu bar icon.
    statusItem.button?.window?.registerForDraggedTypes([.fileURL])
    statusItem.button?.window?.delegate = self
  }

  @objc func openFromMenu() { showWindow() }
  @objc func reload() { web.reload() }
  @objc func checkUpdates() { updater.check(loud: true) }

  @objc func toggleLogin() {
    do {
      if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
    } catch {
      SMAppService.openSystemSettingsLoginItems()
    }
    updateLoginItem()
  }

  func updateLoginItem() {
    loginItem?.state = SMAppService.mainApp.status == .enabled ? .on : .off
  }

  func showWindow() {
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }

  // Closing the window only hides it; Beam keeps running in the menu bar.
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard sender === window else { return true }
    window.orderOut(nil)
    return false
  }

  // MARK: - Web page permissions

  func isOurs(_ url: URL?) -> Bool {
    guard let u = url else { return false }
    if usingLocalPages { return u.scheme == LocalPages.scheme }
    return u.scheme == serverURL.scheme && u.host == serverURL.host
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = action.request.url
    if url?.scheme == "blob" || url?.scheme == "about" || isOurs(url) {
      decisionHandler(.allow)
    } else {
      if let u = url, ["http", "https", "mailto"].contains(u.scheme ?? "") { NSWorkspace.shared.open(u) }
      decisionHandler(.cancel)
    }
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let u = action.request.url, ["http", "https"].contains(u.scheme ?? "") { NSWorkspace.shared.open(u) }
    return nil
  }

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    NSApp.activate(ignoringOtherApps: true)
    panel.begin { r in completionHandler(r == .OK ? panel.urls : nil) }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { retryLoad() }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { retryLoad() }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { pageReady = false; webView.reload() }

  func retryLoad() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
      guard let self = self, !self.online else { return }
      self.web.reload()
    }
  }

  // MARK: - Bridge from the page

  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    guard m.frameInfo.isMainFrame, isBeamPage(m.frameInfo.securityOrigin),
          let d = m.body as? [String: Any], let op = d["op"] as? String else { return }
    let id = d["id"] as? String ?? ""
    switch op {
    case "status":
      online = d["online"] as? Bool ?? false
      busy = d["busy"] as? Bool ?? false
      statusItem.button?.appearsDisabled = !online
      statusItem.button?.toolTip = online ? "Beam — \(d["peers"] as? Int ?? 0) devices nearby" : "Beam — connecting…"
    case "progress":
      // Beam's own window already shows progress when it's in front.
      let inFront = window.isVisible && NSApp.isActive && window.isKeyWindow
      popup.set(show: (d["show"] as? Bool ?? false) && !inFront,
                title: d["title"] as? String ?? "", detail: d["detail"] as? String ?? "",
                pct: (d["pct"] as? NSNumber)?.doubleValue ?? 0,
                state: d["state"] as? String ?? "active", dir: d["dir"] as? String ?? "in",
                hold: (d["hold"] as? NSNumber)?.intValue ?? 0)
    case "notify":
      let tag = d["tag"] as? String ?? "", title = d["title"] as? String ?? "Beam", body = d["body"] as? String ?? ""
      let request = d["actions"] as? Bool ?? false
      let inFront = window.isVisible && NSApp.isActive && window.isKeyWindow
      if request && !inFront {
        // Beam's own drop-down card, with buttons that are always visible.
        requests.show(tag: tag, title: title, body: body, info: d)
      } else if !(request && inFront) {
        notify(tag: tag, title: title, body: body, request: request)
      }
    case "unnotify":
      if let tag = d["tag"] as? String {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [tag])
        requests.close(tag)
      }
    case "openUrl":
      // A link from one of my own devices: open it in the default browser (web links only).
      if let str = d["url"] as? String, let u = URL(string: str), ["http", "https"].contains(u.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(u) }
    case "show":
      showWindow()
    case "saveBegin":
      if let sid = d["sync"] as? String, !sid.isEmpty {
        startSyncSave(id: id, sid: sid, name: d["name"] as? String ?? "file", path: d["path"] as? String ?? "",
                      mtime: (d["mtime"] as? NSNumber)?.doubleValue ?? 0, ctime: (d["ctime"] as? NSNumber)?.doubleValue ?? 0)
      } else {
        startSave(id: id, name: d["name"] as? String ?? "file", path: d["path"] as? String ?? "")
        // keep: remember where this half-received file is, so it can continue after a restart.
        if (d["keep"] as? Bool) == true, let s = saves[id] { ResumeStore.keepPartial(id, s.url.path) }
      }
    case "saveResume":
      // Open a half-received file again and go on writing at its end (cut back to what the page knows
      // it received). Tells the page how much is there; -1 if the file is gone.
      let upTo = (d["off"] as? NSNumber)?.uint64Value ?? 0
      guard let p = ResumeStore.partial(id), FileManager.default.fileExists(atPath: p),
            let h = try? FileHandle(forWritingTo: URL(fileURLWithPath: p)) else { js("beamNative.resumed(\(q(id)), -1)"); break }
      do {
        if try h.seekToEnd() > upTo { try h.truncate(atOffset: upTo) }
        let end = try h.seekToEnd()
        saves[id] = (h, URL(fileURLWithPath: p))
        js("beamNative.resumed(\(q(id)), \(end))")
      } catch {
        try? h.close()
        js("beamNative.resumed(\(q(id)), -1)")
      }
    case "keepFiles":
      // The page is sending these files: remember them (only files Beam was handed), so they can be
      // opened again after a restart. Anything unexpected: don't keep this transfer at all.
      guard let tid = d["tid"] as? String, !tid.isEmpty, tid.count <= 64, let arr = d["srcs"] as? [Any] else { break }
      let handed = Set(shared.values.map { $0.standardizedFileURL.path })
      var srcs: [String?] = []
      var ok = true
      for x in arr {
        guard let p = x as? String else { srcs.append(nil); continue }
        let path = URL(fileURLWithPath: p).standardizedFileURL.path
        if !handed.contains(path) || !FileManager.default.fileExists(atPath: path) { ok = false; break }
        srcs.append(path)
      }
      if ok { ResumeStore.keepFiles(tid, srcs) }
    case "forgetFiles":
      if let tid = d["tid"] as? String { ResumeStore.forgetFiles(tid) }
    case "reopen":
      // Hand the page the files of an interrupted transfer again (null where one is gone).
      let tid = d["tid"] as? String ?? ""
      var list: [Any] = []
      for p in ResumeStore.files(tid) ?? [] {
        guard let p = p, let v = try? URL(fileURLWithPath: p).resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), v.isRegularFile == true else {
          list.append(NSNull())
          continue
        }
        let u = URL(fileURLWithPath: p)
        let fid = UUID().uuidString
        shared[fid] = u
        let type = UTType(filenameExtension: u.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        list.append(["fid": fid, "name": u.lastPathComponent, "size": v.fileSize ?? 0, "type": type, "path": "", "src": p])
      }
      if let data = try? JSONSerialization.data(withJSONObject: list), let json = String(data: data, encoding: .utf8) {
        js("beamNative.reopened(\(q(tid)), \(json))")
      }
    case "saveChunk":
      guard let s = saves[id], let b64 = d["b64"] as? String, let data = Data(base64Encoded: b64) else { return }
      do { try s.handle.write(contentsOf: data) } catch { abortSave(id: id); js("beamNative.saveFailed(\(q(id)))") }
    case "saveEnd":
      ResumeStore.forgetPartial(id)
      guard let s = saves.removeValue(forKey: id) else { return }
      try? s.handle.close()
      if let ss = syncSaves.removeValue(forKey: id) {
        let path = finishSyncSave(temp: s.url, ss)
        savedPaths.insert(path.standardizedFileURL.path)
        js("beamNative.saved(\(q(id)), \(q(path.path)))")
        return
      }
      savedPaths.insert(s.url.standardizedFileURL.path)
      js("beamNative.saved(\(q(id)), \(q(s.url.path)))")
    case "saveAbort":
      abortSave(id: id)
    case "reveal":
      // Only files Beam saved itself, in Downloads or the chosen folder (past or present).
      if let p = d["path"] as? String {
        let u = URL(fileURLWithPath: p).standardizedFileURL
        if savedPaths.contains(u.path) || u.path.hasPrefix(downloadsDir().path + "/") || u.path.hasPrefix(saveRoot().path + "/") { NSWorkspace.shared.activateFileViewerSelecting([u]) }
      }
    case "getBoot":
      // This Mac's login key and the page's settings copy, kept in Beam's own folder (only this Mac user can read them).
      let idStr = (try? String(contentsOf: MasterKey.dir.appendingPathComponent("identity.jwk"), encoding: .utf8)) ?? ""
      let kvStr = (try? String(contentsOf: MasterKey.dir.appendingPathComponent("settings.json"), encoding: .utf8)) ?? ""
      let idJs = idStr.isEmpty ? "null" : q(idStr), kvJs = kvStr.isEmpty ? "null" : q(kvStr)
      js("beamNative.boot({identity: \(idJs), kv: \(kvJs)})")
    case "saveIdentity", "saveKv":
      let isId = op == "saveIdentity"
      let text = (isId ? d["jwk"] : d["kv"]) as? String ?? ""
      guard !text.isEmpty, text.utf8.count < 512 * 1024, (try? JSONSerialization.jsonObject(with: Data(text.utf8))) != nil else { break }
      MasterKey.writePrivate(Data(text.utf8), name: isId ? "identity.jwk" : "settings.json")
    case "getSyncs":
      syncer.report()
    case "syncStart":
      // This computer picks the folder; the page then asks the other computer to make its copy.
      let sid = d["sid"] as? String ?? UUID().uuidString, peer = d["peer"] as? String ?? "", peerName = d["peerName"] as? String ?? "your other computer"
      let panel = NSOpenPanel()
      panel.canChooseDirectories = true
      panel.canChooseFiles = false
      panel.canCreateDirectories = true
      panel.prompt = "Sync This Folder"
      panel.message = "Choose a folder to sync"
      NSApp.activate(ignoringOtherApps: true)
      panel.begin { r in
        guard r == .OK, let u = panel.url else { return }
        let p = u.standardizedFileURL.path
        self.syncer.add(SyncFolders.Sync(id: sid, name: u.lastPathComponent, path: p, peer: peer, peerName: peerName, active: false))
        self.js("beamNative.syncPicked(\(self.q(sid)), \(self.q(u.lastPathComponent)))")
      }
    case "syncJoin":
      // The other computer asked: choose where this copy lives. Beam makes (or reuses) a folder with the same name there.
      let sid = d["sid"] as? String ?? "", peer = d["peer"] as? String ?? "", peerName = d["peerName"] as? String ?? "your other computer"
      let name = safeName(d["name"] as? String ?? "Synced folder")
      let panel = NSOpenPanel()
      panel.canChooseDirectories = true
      panel.canChooseFiles = false
      panel.canCreateDirectories = true
      panel.prompt = "Keep It Here"
      panel.message = "Choose where to keep the synced folder"
      panel.directoryURL = saveRoot()
      NSApp.activate(ignoringOtherApps: true)
      panel.begin { r in
        guard r == .OK, let u = panel.url?.standardizedFileURL else { self.js("beamNative.syncReady(\(self.q(sid)), false)"); return }
        let folder = u.lastPathComponent == name ? u : u.appendingPathComponent(name)
        do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        catch { self.js("beamNative.syncReady(\(self.q(sid)), false)"); return }
        self.syncer.add(SyncFolders.Sync(id: sid, name: name, path: folder.path, peer: peer, peerName: peerName, active: true))
        self.js("beamNative.syncReady(\(self.q(sid)), true)")
      }
    case "syncActivate":
      syncer.activate(id: d["id"] as? String ?? "", peer: d["peer"] as? String ?? "")
    case "syncRemove":
      syncer.remove(id: d["id"] as? String ?? "")
    case "syncCheck":
      // The other computer asks which of its files we need. Same file already here: no (and remember it,
      // so it isn't sent back). Ours is newer: no (ours goes the other way). Otherwise: yes.
      let sid = d["sid"] as? String ?? "", n = d["n"] as? String ?? "", from = d["from"] as? String ?? ""
      var need: [Int] = []
      if let x = syncer.sync(sid), x.peer == from {
        let root = URL(fileURLWithPath: x.path, isDirectory: true).standardizedFileURL
        for (i, e) in (d["q"] as? [[String: Any]] ?? []).enumerated() {
          let parts = (e["p"] as? String ?? "").split(separator: "/").map(String.init).filter { !$0.isEmpty && $0 != "." && $0 != ".." }.map { safeName($0) }
          guard !parts.isEmpty else { continue }
          let rel = parts.joined(separator: "/")
          let url = root.appendingPathComponent(rel)
          let size = (e["s"] as? NSNumber)?.intValue ?? -1, incoming = ((e["m"] as? NSNumber)?.doubleValue ?? 0) / 1000
          let theirChange = max(incoming, ((e["c"] as? NSNumber)?.doubleValue ?? 0) / 1000)
          guard insideSync(url, root: root) else { continue }
          guard let v = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .attributeModificationDateKey]), v.isRegularFile == true,
                let mine = v.contentModificationDate?.timeIntervalSince1970 else { need.append(i); continue }
          if v.fileSize == size && abs(mine - incoming) <= 2 { syncer.received(sid: sid, rel: rel, url: url); continue }   // already the same
          // Unchanged here since the last sync: take theirs (even if its date is older, like a replacement
          // dragged in). Changed on both sides: whichever changed last wins.
          if syncer.unchanged(sid: sid, rel: rel, url: url) { need.append(i); continue }
          let myChange = max(mine, v.attributeModificationDate?.timeIntervalSince1970 ?? mine)
          if myChange > theirChange + 1 { continue }
          need.append(i)
        }
      }
      js("beamNative.syncNeed(\(q(n)), \(q(from)), \(q(sid)), \(need))")
    case "syncDone":
      syncer.done(batch: d["batch"] as? String ?? "", result: d["result"] as? String ?? "failed")
    case "getDropFolders":
      drops.report()
    case "dropAdd":
      let to = d["to"] as? String ?? "", toName = d["toName"] as? String ?? "device"
      let panel = NSOpenPanel()
      panel.canChooseDirectories = true
      panel.canChooseFiles = false
      panel.canCreateDirectories = true
      panel.prompt = "Watch This Folder"
      panel.message = "New files saved here will be sent to \(toName)"
      NSApp.activate(ignoringOtherApps: true)
      panel.begin { r in
        if r == .OK, let u = panel.url { self.drops.add(path: u.standardizedFileURL.path, to: to, toName: toName) }
      }
    case "dropRemove":
      if let p = d["path"] as? String { drops.remove(path: p) }
    case "dropDone":
      drops.done(batch: d["batch"] as? String ?? "", result: d["result"] as? String ?? "failed")
    case "getVersion":
      js("beamNative.appVersion('1.0.\(Updater.current)')")
    case "checkUpdates":
      updater.check(loud: true)
    case "lanIps":
      let ips = Self.lanAddresses().map { q($0) }.joined(separator: ",")
      js("beamNative.lanIps([\(ips)])")
    case "getSaveDir":
      sendSaveDir()
    case "pickSaveDir":
      let panel = NSOpenPanel()
      panel.canChooseDirectories = true
      panel.canChooseFiles = false
      panel.canCreateDirectories = true
      panel.allowsMultipleSelection = false
      panel.prompt = "Save Here"
      panel.message = "Choose where Beam saves the files you receive"
      panel.directoryURL = saveRoot()
      NSApp.activate(ignoringOtherApps: true)
      panel.begin { r in
        if r == .OK, let u = panel.url {
          let p = u.standardizedFileURL.path
          if p == self.downloadsDir().path { UserDefaults.standard.removeObject(forKey: "saveDir") }
          else { UserDefaults.standard.set(p, forKey: "saveDir") }
        }
        self.sendSaveDir()
      }
    case "resetSaveDir":
      UserDefaults.standard.removeObject(forKey: "saveDir")
      sendSaveDir()
    default:
      break
    }
  }

  /// One safe path component: no slashes, no leading dots, never "." or "..".
  func safeName(_ s: String) -> String {
    var n = (s as NSString).lastPathComponent.replacingOccurrences(of: ":", with: "_").replacingOccurrences(of: "/", with: "_")
    // Invisible direction and zero-width characters can disguise "evil.app" as "evil-app.png".
    n = n.replacingOccurrences(of: "[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}]", with: "", options: .regularExpression)
    while n.hasPrefix(".") { n.removeFirst() }
    return n.isEmpty ? "file" : n
  }

  func downloadsDir() -> URL { FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0].standardizedFileURL }

  /// The folder picked in Settings, or Downloads. If the picked folder is gone
  /// (a drive that's unplugged, a folder that was deleted) files land in Downloads instead.
  func saveRoot() -> URL {
    if let p = UserDefaults.standard.string(forKey: "saveDir") {
      var isDir: ObjCBool = false
      if FileManager.default.fileExists(atPath: p, isDirectory: &isDir), isDir.boolValue, FileManager.default.isWritableFile(atPath: p) {
        return URL(fileURLWithPath: p, isDirectory: true)
      }
    }
    return downloadsDir()
  }

  func sendSaveDir() {
    let root = saveRoot()
    let isDefault = root.path == downloadsDir().path
    let home = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
    var shown = root.path
    if shown.hasPrefix(home + "/") { shown = "~" + shown.dropFirst(home.count) }
    let missing = isDefault && UserDefaults.standard.string(forKey: "saveDir") != nil
    let label = missing ? "Downloads, because the chosen folder isn't available" : isDefault ? "Downloads" : shown
    js("beamNative.saveDir(\(q(root.path)), \(q(label)), \(isDefault && !missing))")
  }

  /// `path` is the folder inside the transfer this file belongs to ("Trip/Day 1"), recreated under the save folder.
  func startSave(id: String, name: String, path: String) {
    let downloads = saveRoot()
    var folder = downloads
    for part in path.split(separator: "/").map(String.init).filter({ !$0.isEmpty && $0 != "." && $0 != ".." }).prefix(20) {
      folder = folder.appendingPathComponent(safeName(part))
    }
    if folder != downloads { try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
    let safe = safeName(name)
    let base = (safe as NSString).deletingPathExtension, ext = (safe as NSString).pathExtension
    var url = folder.appendingPathComponent(safe)
    var n = 2
    while FileManager.default.fileExists(atPath: url.path) {
      url = folder.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
      n += 1
    }
    guard FileManager.default.createFile(atPath: url.path, contents: nil), let h = try? FileHandle(forWritingTo: url) else {
      js("beamNative.saveFailed(\(q(id)))")
      return
    }
    saves[id] = (h, url)
  }

  /// A file for a synced folder: written next to its place as a hidden temp file, then put in place
  /// when it's complete (unless the copy here changed more recently).
  /// The folder (after following any links) is still inside the synced folder.
  func insideSync(_ url: URL, root: URL) -> Bool {
    let r = root.resolvingSymlinksInPath().path
    let p = url.deletingLastPathComponent().resolvingSymlinksInPath().path
    return p == r || p.hasPrefix(r + "/")
  }

  func startSyncSave(id: String, sid: String, name: String, path: String, mtime: Double, ctime: Double) {
    guard let x = syncer.sync(sid) else { js("beamNative.saveFailed(\(q(id)))"); return }
    let root = URL(fileURLWithPath: x.path, isDirectory: true).standardizedFileURL
    var folder = root
    var parts: [String] = []
    for part in path.split(separator: "/").map(String.init).filter({ !$0.isEmpty && $0 != "." && $0 != ".." }).prefix(20) {
      let p = safeName(part); parts.append(p); folder = folder.appendingPathComponent(p)
    }
    let safe = safeName(name)
    parts.append(safe)
    do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } catch { js("beamNative.saveFailed(\(q(id)))"); return }
    guard insideSync(folder.appendingPathComponent(safe), root: root) else { js("beamNative.saveFailed(\(q(id)))"); return }
    let temp = folder.appendingPathComponent(".\(safe).\(id.prefix(8)).beam-part")
    guard FileManager.default.createFile(atPath: temp.path, contents: nil), let h = try? FileHandle(forWritingTo: temp) else {
      js("beamNative.saveFailed(\(q(id)))")
      return
    }
    saves[id] = (h, temp)
    syncSaves[id] = (sid, parts.joined(separator: "/"), folder.appendingPathComponent(safe), mtime, ctime)
  }

  func finishSyncSave(temp: URL, _ ss: (sid: String, rel: String, final: URL, mtime: Double, ctime: Double)) -> URL {
    let fm = FileManager.default
    let incoming = ss.mtime > 0 ? Date(timeIntervalSince1970: ss.mtime / 1000) : Date()
    let theirChange = max(incoming.timeIntervalSince1970, ss.ctime / 1000)
    // Changed here too while this was on its way, and more recently: keep ours (it goes the other way next).
    if fm.fileExists(atPath: ss.final.path), !syncer.unchanged(sid: ss.sid, rel: ss.rel, url: ss.final),
       let v = try? ss.final.resourceValues(forKeys: [.contentModificationDateKey, .attributeModificationDateKey]),
       let mine = v.contentModificationDate?.timeIntervalSince1970,
       max(mine, v.attributeModificationDate?.timeIntervalSince1970 ?? mine) > theirChange + 1 {
      try? fm.removeItem(at: temp)
      return ss.final
    }
    do {
      if fm.fileExists(atPath: ss.final.path) { _ = try fm.replaceItemAt(ss.final, withItemAt: temp) }
      else { try fm.moveItem(at: temp, to: ss.final) }
    } catch {
      try? fm.removeItem(at: temp)
      return ss.final
    }
    try? fm.setAttributes([.modificationDate: incoming], ofItemAtPath: ss.final.path)
    syncer.received(sid: ss.sid, rel: ss.rel, url: ss.final)
    return ss.final
  }

  func abortSave(id: String) {
    syncSaves.removeValue(forKey: id)
    let kept = ResumeStore.partial(id)
    ResumeStore.forgetPartial(id)
    if let s = saves.removeValue(forKey: id) {
      try? s.handle.close()
      try? FileManager.default.removeItem(at: s.url)
      return
    }
    // A half-received file from before a restart that won't be finished: remove it (only one Beam made).
    if let p = kept { try? FileManager.default.removeItem(atPath: p) }
  }

  func js(_ code: String) { web.evaluateJavaScript(code, completionHandler: nil) }

  func q(_ s: String) -> String {
    let data = try? JSONSerialization.data(withJSONObject: [s], options: [])
    let arr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
    return String(arr.dropFirst().dropLast())
  }

  // MARK: - Notifications

  func notify(tag: String, title: String, body: String, request: Bool) {
    let c = UNMutableNotificationContent()
    c.title = title
    c.body = body
    c.sound = .default
    c.userInfo = ["tag": tag]
    if request { c.categoryIdentifier = "request" }
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: tag, content: c, trigger: nil))
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    DispatchQueue.main.async { done(self.window.isKeyWindow ? [] : [.banner, .sound]) }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler done: @escaping () -> Void) {
    let tag = response.notification.request.content.userInfo["tag"] as? String ?? ""
    DispatchQueue.main.async {
      switch response.actionIdentifier {
      case "accept": self.js("beamNative.action(\(self.q(tag)), 'accept')")
      case "decline": self.js("beamNative.action(\(self.q(tag)), 'decline')")
      default: self.showWindow()
      }
      done()
    }
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
