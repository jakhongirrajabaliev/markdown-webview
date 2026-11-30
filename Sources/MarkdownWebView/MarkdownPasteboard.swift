import Foundation
import WebKit

#if canImport(UIKit)
    import UIKit
#elseif canImport(AppKit)
    import AppKit
#endif

#if !os(visionOS)
    /// Copies markdown to the pasteboard as formatted text.
    ///
    /// A plain `UIPasteboard.general.string = markdown` pastes the raw markdown (`###`, `**`, `|`)
    /// into Notes, Mail or Pages. `MarkdownPasteboard` renders the markdown with the same
    /// engine as `MarkdownWebView` and writes three representations at once:
    ///
    /// - `public.html` – headings, bold/italic, lists and tables for apps that read HTML;
    /// - `public.rtf` – the same formatting for apps that only read rich text;
    /// - plain text – the markdown source, unchanged, for plain-text fields.
    @available(macOS 11.0, iOS 14.0, *)
    public enum MarkdownPasteboard {
        /// Copies `markdown` to the general pasteboard.
        ///
        /// The plain text is written immediately; the formatted representations replace it as
        /// soon as the markdown is rendered (a few milliseconds once the renderer is warm).
        /// Call on the main thread. `completion` is called on the main thread with `true` when
        /// the formatted text was written, `false` when only the plain text could be.
        public static func copy(_ markdown: String, completion: ((Bool) -> Void)? = nil) {
            precondition(Thread.isMainThread, "MarkdownPasteboard.copy must be called on the main thread")
            writePlainText(markdown)
            let changeCount = pasteboardChangeCount
            html(from: markdown) { html in
                // Something else was copied while the markdown was rendering: leave it alone.
                guard let html, pasteboardChangeCount == changeCount else {
                    completion?(false)
                    return
                }
                write(html: html, plainText: markdown)
                completion?(true)
            }
        }

        /// Renders `markdown` to an HTML fragment (`<h1>`, `<strong>`, `<table>`, ...).
        /// Call on the main thread; `completion` is called on the main thread, with `nil` on failure.
        public static func html(from markdown: String, completion: @escaping (String?) -> Void) {
            precondition(Thread.isMainThread, "MarkdownPasteboard.html must be called on the main thread")
            MarkdownHTMLRenderer.shared.render(markdown, completion: completion)
        }

        /// Loads the renderer ahead of time so the first `copy` is instant. Optional.
        public static func warmUp() {
            MarkdownHTMLRenderer.shared.load()
        }

        // MARK: - Pasteboard

        private static var pasteboardChangeCount: Int {
            #if os(macOS)
                return NSPasteboard.general.changeCount
            #else
                return UIPasteboard.general.changeCount
            #endif
        }

        private static func writePlainText(_ text: String) {
            #if os(macOS)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            #else
                UIPasteboard.general.string = text
            #endif
        }

        private static func write(html fragment: String, plainText: String) {
            // The charset is declared in the markup: readers such as NSAttributedString
            // otherwise decode HTML data as Latin-1 and break emoji and non-English text.
            let htmlDocument = "<meta charset=\"utf-8\">" + fragment
            let rtf = rtfData(fromHTML: fragment)

            #if os(macOS)
                let pasteboard = NSPasteboard.general
                pasteboard.clearContents()
                pasteboard.setString(htmlDocument, forType: .html)
                if let rtf { pasteboard.setData(rtf, forType: .rtf) }
                pasteboard.setString(plainText, forType: .string)
            #else
                var item: [String: Any] = ["public.utf8-plain-text": plainText]
                if let htmlData = htmlDocument.data(using: .utf8) {
                    item["public.html"] = htmlData
                }
                if let rtf { item["public.rtf"] = rtf }
                UIPasteboard.general.setItems([item])
            #endif
        }

        /// RTF for apps that don't read HTML. The system font is set explicitly because the
        /// HTML importer falls back to Times.
        private static func rtfData(fromHTML fragment: String) -> Data? {
            let styled = """
                <meta charset="utf-8">
                <style>
                body { font-family: -apple-system, 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 16px; }
                code, pre { font-family: Menlo, Courier, monospace; }
                table { border-collapse: collapse; }
                th, td { border: 1px solid #c8c8c8; padding: 4px 8px; text-align: left; }
                </style>
                <body>\(fragment)</body>
                """
            guard let data = styled.data(using: .utf8),
                let attributed = try? NSAttributedString(
                    data: data,
                    options: [
                        .documentType: NSAttributedString.DocumentType.html,
                        .characterEncoding: String.Encoding.utf8.rawValue,
                    ],
                    documentAttributes: nil)
            else { return nil }
            return try? attributed.data(
                from: NSRange(location: 0, length: attributed.length),
                documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf])
        }
    }

    /// An off-screen web view that turns markdown into HTML with the bundled markdown-it,
    /// so the pasteboard gets exactly what `MarkdownWebView` shows.
    @available(macOS 11.0, iOS 14.0, *)
    final class MarkdownHTMLRenderer: NSObject, WKNavigationDelegate {
        static let shared = MarkdownHTMLRenderer()

        private var webView: WKWebView?
        private var isReady = false
        private var pending: [(markdown: String, completion: (String?) -> Void)] = []

        func load() {
            guard webView == nil else { return }
            let configuration = WKWebViewConfiguration()
            configuration.processPool = MarkdownWebView.sharedProcessPool
            // The page reports to these handlers while rendering; nothing listens here.
            let controller = WKUserContentController()
            for name in ["sizeChangeHandler", "renderedContentHandler", "copyToPasteboard"] {
                controller.add(IgnoredMessageHandler(), name: name)
            }
            configuration.userContentController = controller
            let webView = WKWebView(
                frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: configuration)
            webView.navigationDelegate = self
            self.webView = webView
            isReady = false
            webView.loadHTMLString(
                MarkdownWebView.precompiledHTML.replacingOccurrences(
                    of: "CUSTOM_STYLE_PLACEHOLDER", with: ""),
                baseURL: nil)
        }

        func render(_ markdown: String, completion: @escaping (String?) -> Void) {
            load()
            if isReady {
                evaluate(markdown, completion: completion)
            } else {
                pending.append((markdown, completion))
            }
        }

        private func evaluate(_ markdown: String, completion: @escaping (String?) -> Void) {
            guard let webView,
                let base64 = markdown.data(using: .utf8)?.base64EncodedString()
            else {
                completion(nil)
                return
            }
            webView.callAsyncJavaScript(
                "return window.renderMarkdownToHTMLBase64Encoded(content);",
                arguments: ["content": base64], in: nil, in: .page
            ) { result in
                DispatchQueue.main.async {
                    switch result {
                    case .success(let value): completion(value as? String)
                    case .failure: completion(nil)
                    }
                }
            }
        }

        private func flush(succeeded: Bool) {
            let waiting = pending
            pending = []
            for request in waiting {
                if succeeded {
                    evaluate(request.markdown, completion: request.completion)
                } else {
                    request.completion(nil)
                }
            }
        }

        private func reset() {
            webView = nil
            isReady = false
            flush(succeeded: false)
        }

        func webView(_: WKWebView, didFinish _: WKNavigation!) {
            isReady = true
            flush(succeeded: true)
        }

        func webView(_: WKWebView, didFail _: WKNavigation!, withError _: Error) { reset() }

        func webView(
            _: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError _: Error
        ) { reset() }

        /// The web content process was killed (memory pressure): reload on the next request.
        func webViewWebContentProcessDidTerminate(_: WKWebView) { reset() }
    }

    private final class IgnoredMessageHandler: NSObject, WKScriptMessageHandler {
        func userContentController(_: WKUserContentController, didReceive _: WKScriptMessage) {}
    }
#endif
