// Telix for the Mac menu bar.
//
// A Telix icon in the menu bar. Click it to open telix.tech in a popover: this
// Mac becomes one of your Telix devices (pair it with a six-digit code), and you
// can drop files, send text and ask AI from there. Right-click (or Control-click)
// for a menu: the status of a Telix node on this Mac, if one is installed, open
// telix.tech in the browser, start at login, and quit.
//
// Build with ./build.sh (needs the Xcode command line tools: xcode-select --install).
// MIT licence, copyright Psybr Ltd.

import AppKit
import ServiceManagement
import WebKit

let telixURL = URL(string: "https://telix.tech")!
let healthURL = URL(string: "http://127.0.0.1:7070/health")!

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate,
    WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate
{
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let popover = NSPopover()
    private var webView: WKWebView!
    private let menu = NSMenu()
    private let nodeItem = NSMenuItem(title: "Node: checking…", action: nil, keyEquivalent: "")
    private var loginItem: NSMenuItem!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()  // keeps this device's Telix key between launches
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 680), configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.load(URLRequest(url: telixURL))

        let vc = NSViewController()
        vc.view = webView
        popover.contentViewController = vc
        popover.contentSize = NSSize(width: 420, height: 680)
        popover.behavior = .transient

        if let button = statusItem.button {
            let img = NSImage(systemSymbolName: "point.3.connected.trianglepath.dotted",
                              accessibilityDescription: "Telix")
            img?.isTemplate = true
            button.image = img
            button.action = #selector(clicked(_:))
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        nodeItem.isEnabled = false
        menu.addItem(nodeItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Open telix.tech in Browser", action: #selector(openInBrowser), keyEquivalent: "o").target = self
        menu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        loginItem = menu.addItem(withTitle: "Start at Login", action: #selector(toggleLogin), keyEquivalent: "")
        loginItem.target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Telix", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.delegate = self
    }

    @objc private func clicked(_ sender: NSStatusBarButton) {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            statusItem.menu = menu
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        } else if popover.isShown {
            popover.performClose(nil)
        } else {
            popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    // MARK: menu

    func menuWillOpen(_ menu: NSMenu) {
        loginItem.state = SMAppService.mainApp.status == .enabled ? .on : .off
        nodeItem.title = "Node: checking…"
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { data, _, error in
            var title = "Node: not installed on this Mac"
            if error == nil, let data,
               let h = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let name = h["name"] as? String ?? "this Mac"
                let links = h["links"] as? Int ?? 0
                title = links > 0 ? "Node \(name): online, \(links) links" : "Node \(name): offline"
            }
            DispatchQueue.main.async { self.nodeItem.title = title }
        }.resume()
    }

    @objc private func openInBrowser() { NSWorkspace.shared.open(telixURL) }
    @objc private func reload() { webView.reload() }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() }
            else { try SMAppService.mainApp.register() }
        } catch {
            NSSound.beep()
        }
    }

    // MARK: web view

    // Links that leave telix.tech open in the browser.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { return decisionHandler(.download) }
        if let url = action.request.url, action.navigationType == .linkActivated,
           url.host != telixURL.host {
            NSWorkspace.shared.open(url)
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    // "Choose file" on the page.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    // Received drops saved to Downloads.
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        var dest = dir.appendingPathComponent(suggestedFilename)
        let base = dest.deletingPathExtension().lastPathComponent
        let ext = dest.pathExtension
        var n = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            n += 1
            dest = dir.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
        }
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {}
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)  // menu bar only, no Dock icon
app.run()
